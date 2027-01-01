'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');
const {
  createGitHubAppRunnerAdapter,
  resolveEffectiveRunnerGroupId,
} = require('../cloud-functions/webhook-handler/admission/github-app-runner-adapter');
const { createWebhookRuntime } = require('../cloud-functions/webhook-handler/admission/webhook-runtime');
const { readInfrastructureConfiguration } = require('../cloud-functions/webhook-handler/runtime/infrastructure-config');
const { createAllocationBootstrapBroker } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-broker');
const { identity } = require('../cloud-functions/webhook-handler/admission/job-identity');

const PROJECT = 'example-project';
const ORG_LOGIN = 'acme-org';
const ORG_ID = 987654321;
const SECRET_PRIMARY = `projects/${PROJECT}/secrets/primary-webhook/versions/1`;
const SECRET_ALT = `projects/${PROJECT}/secrets/alt-webhook/versions/1`;
const KEY_PRIMARY = `projects/${PROJECT}/secrets/primary-key/versions/1`;
const WORKER_SA = `runner-worker@${PROJECT}.iam.gserviceaccount.com`;
const BUILD_SA = `runner-prov@${PROJECT}.iam.gserviceaccount.com`;
const CTRL_SA = `runner-ctrl@${PROJECT}.iam.gserviceaccount.com`;
const WORKER_UID = '123456789012345678901';
const BROKER_URL = `https://us-central1-${PROJECT}.cloudfunctions.net/runner-controller/bootstrap`;
const LABELS = ['self-hosted', 'linux', 'x64', 'gcp-org'];
const FAST_PROFILE = {
  name: 'fast',
  instanceTemplateName: 'runner-fast-tpl',
  routingLabel: 'gcp-fast',
  requiredRunnerLabels: ['self-hosted', 'gcp-fast'],
  registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
  maxRunnerVms: 4,
  runnersPerVm: 4,
  zones: ['us-central1-a'],
  architecture: 'x64',
  runnerGroupId: '42',
};
const ORG_ALLOWLIST = [
  { owner: ORG_LOGIN, repo: 'repo-one', repositoryId: '1001', webhookSecretVersion: SECRET_PRIMARY },
  { owner: ORG_LOGIN, repo: 'repo-two', repositoryId: '1002', webhookSecretVersion: SECRET_ALT },
];

function baseEnv(extra = {}) {
  return {
    GOOGLE_CLOUD_PROJECT: PROJECT,
    DEFAULT_ZONE: 'us-central1-a',
    INSTANCE_TEMPLATE_NAME: 'runner-template-1',
    MAX_RUNNER_VMS: '4',
    RUNNERS_PER_VM: '1',
    FIRESTORE_DATABASE_ID: 'runner-state',
    VM_CREATION_TIMEOUT_SECONDS: '600',
    GITHUB_WEBHOOK_SECRET_VERSION: SECRET_PRIMARY,
    GITHUB_APP_PRIVATE_KEY_VERSION: KEY_PRIMARY,
    GITHUB_APP_ID: '111111',
    GITHUB_APP_INSTALLATION_ID: '222222',
    GITHUB_REPOSITORY_ID: '1001',
    RUNNER_GROUP_ID: '7',
    JIT_RELEASE_WINDOW_MS: '60000',
    GITHUB_REPO_OWNER: ORG_LOGIN,
    GITHUB_REPO_NAME: 'repo-one',
    CLOUDBUILD_SERVICE_ACCOUNT: BUILD_SA,
    CONTROLLER_SERVICE_ACCOUNT: CTRL_SA,
    WORKER_SERVICE_ACCOUNT: WORKER_SA,
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID: WORKER_UID,
    BUILDER_IMAGE: 'example.invalid/builder@sha256:' + 'a'.repeat(64),
    ALLOCATION_BROKER_URL: BROKER_URL,
    RUNNER_LABELS_JSON: JSON.stringify(LABELS),
    REQUIRED_RUNNER_LABELS_B64: Buffer.from(JSON.stringify(['self-hosted', 'gcp-org'])).toString('base64'),
    RUNNER_ROUTING_LABEL: 'gcp-org',
    PROVISIONER_URL: `https://us-central1-${PROJECT}.cloudfunctions.net/runner-provisioner`,
    ...extra,
  };
}

function orgEnv(extra = {}) {
  return baseEnv({
    GITHUB_ORG_LOGIN: ORG_LOGIN,
    GITHUB_ORG_ID: String(ORG_ID),
    ORG_ADMISSION_MODE: 'explicit_allowlist',
    ORG_RUNNER_REGISTRATION: 'true',
    ...extra,
  });
}

function fakeFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  const makeRef = p => ({
    path: p,
    async get() {
      const data = docs.get(p);
      return { exists: data !== undefined, data: () => (data === undefined ? undefined : structuredClone(data)) };
    },
    async set(val, opts) {
      if (opts?.merge && docs.has(p)) docs.set(p, { ...docs.get(p), ...structuredClone(val) });
      else docs.set(p, structuredClone(val));
    },
    async update(val) {
      docs.set(p, { ...(docs.get(p) || {}), ...structuredClone(val) });
    },
  });
  return {
    docs,
    doc: makeRef,
    collection: name => ({ doc: id => makeRef(`${name}/${id}`) }),
    async runTransaction(fn) {
      const pending = [];
      const tx = {
        get: ref => ref.get(),
        set: (ref, val, opts) => pending.push(() => ref.set(val, opts)),
        update: (ref, val) => pending.push(() => ref.update(val)),
      };
      const result = await fn(tx);
      for (const op of pending) await op();
      return result;
    },
  };
}

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
    json(b) { this.body = b; return this; },
  };
}

function sign(raw, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
}

function orgPayload({
  action = 'queued',
  orgId = ORG_ID,
  orgLogin = ORG_LOGIN,
  ownerId = ORG_ID,
  ownerLogin = ORG_LOGIN,
  ownerType = 'Organization',
  repoName = 'repo-one',
  repoId = 1001,
  isPrivate = true,
  visibility = 'private',
  archived = false,
  jobId = 10,
  runId = 20,
  labels = ['self-hosted', 'linux', 'x64', 'gcp-org'],
  omitOrganization = false,
} = {}) {
  const payload = {
    action,
    repository: {
      id: repoId,
      name: repoName,
      private: isPrivate,
      ...(visibility !== undefined && visibility !== null ? { visibility } : {}),
      archived,
      owner: { id: ownerId, login: ownerLogin, type: ownerType },
    },
    workflow_job: { id: jobId, run_id: runId, run_attempt: 1, labels, head_branch: 'main' },
  };
  if (!omitOrganization) {
    payload.organization = { id: orgId, login: orgLogin };
  }
  return payload;
}

test('infrastructure-config omits org keys when disabled, rejects all_org_private_repos, and validates org config', () => {
  const disabled = readInfrastructureConfiguration(baseEnv());
  assert.equal(Object.hasOwn(disabled, 'GITHUB_ORG_LOGIN'), false);
  assert.equal(Object.hasOwn(disabled, 'GITHUB_ORG_ID'), false);
  assert.equal(Object.hasOwn(disabled, 'ORG_ADMISSION_MODE'), false);
  assert.equal(Object.hasOwn(disabled, 'ORG_RUNNER_REGISTRATION'), false);

  const explicitDefault = readInfrastructureConfiguration(baseEnv({
    GITHUB_ORG_LOGIN: ORG_LOGIN,
    GITHUB_ORG_ID: String(ORG_ID),
  }));
  assert.equal(explicitDefault.GITHUB_ORG_LOGIN, ORG_LOGIN);
  assert.equal(explicitDefault.GITHUB_ORG_ID, ORG_ID);
  assert.equal(explicitDefault.ORG_ADMISSION_MODE, 'explicit_allowlist');
  assert.equal(Object.hasOwn(explicitDefault, 'ORG_RUNNER_REGISTRATION'), false);

  const explicitFalse = readInfrastructureConfiguration(baseEnv({
    ORG_ADMISSION_MODE: 'explicit_allowlist',
    ORG_RUNNER_REGISTRATION: 'false',
  }));
  assert.equal(Object.hasOwn(explicitFalse, 'GITHUB_ORG_LOGIN'), false);

  const full = readInfrastructureConfiguration(orgEnv());
  assert.equal(full.ORG_ADMISSION_MODE, 'explicit_allowlist');
  assert.equal(full.ORG_RUNNER_REGISTRATION, true);

  for (const [patch, re] of [
    [{ GITHUB_ORG_LOGIN: ORG_LOGIN }, /both be set or both omitted/],
    [{ GITHUB_ORG_ID: String(ORG_ID) }, /both be set or both omitted/],
    [{ GITHUB_ORG_LOGIN: 'bad org', GITHUB_ORG_ID: String(ORG_ID) }, /Invalid GITHUB_ORG_LOGIN/],
    [{ GITHUB_ORG_LOGIN: ORG_LOGIN, GITHUB_ORG_ID: '0' }, /Invalid GITHUB_ORG_ID/],
    [{ GITHUB_ORG_LOGIN: ORG_LOGIN, GITHUB_ORG_ID: '9007199254740992' }, /Invalid GITHUB_ORG_ID/],
    [{ GITHUB_ORG_LOGIN: ORG_LOGIN, GITHUB_ORG_ID: String(ORG_ID), ORG_ADMISSION_MODE: 'public' }, /Invalid ORG_ADMISSION_MODE/],
    [{ GITHUB_ORG_LOGIN: ORG_LOGIN, GITHUB_ORG_ID: String(ORG_ID), ORG_ADMISSION_MODE: 'all_org_private_repos' }, /not enabled/],
    [{ ORG_ADMISSION_MODE: 'all_org_private_repos' }, /not enabled/],
    [{ ORG_RUNNER_REGISTRATION: 'true' }, /requires GITHUB_ORG_LOGIN and GITHUB_ORG_ID/],
    [{ GITHUB_ORG_LOGIN: ORG_LOGIN, GITHUB_ORG_ID: String(ORG_ID), ORG_RUNNER_REGISTRATION: 'yes' }, /Invalid ORG_RUNNER_REGISTRATION/],
  ]) {
    assert.throws(() => readInfrastructureConfiguration(baseEnv(patch)), re);
  }
});

test('createWebhookRuntime fails closed if injected config specifies all_org_private_repos', () => {
  const cfg = {
    ...readInfrastructureConfiguration(orgEnv()),
    ORG_ADMISSION_MODE: 'all_org_private_repos',
  };
  assert.throws(
    () => createWebhookRuntime({
      environment: orgEnv(),
      infrastructureConfig: cfg,
      clients: {
        firestore: fakeFirestore({ 'provisioning_pools/global': { entries: '{}' } }),
        compute: { aggregatedListAsync: async function* () {}, get: async () => { throw new Error('nf'); } },
        secretManager: { accessSecretVersion: async () => [{ payload: { data: Buffer.from('secret-123456') } }] },
      },
    }),
    /Unsupported ORG_ADMISSION_MODE/
  );
});

test('resolveEffectiveRunnerGroupId enforces profile > repoEntry > default precedence', () => {
  assert.equal(resolveEffectiveRunnerGroupId({
    profile: { runnerGroupId: 42 },
    repoEntry: { runnerGroupId: 12 },
    defaultRunnerGroupId: 7,
  }), 42);
  assert.equal(resolveEffectiveRunnerGroupId({
    profile: { runnerGroupId: '43' },
    repoEntry: { runnerGroupId: 12 },
    defaultRunnerGroupId: 7,
  }), 43);
  assert.equal(resolveEffectiveRunnerGroupId({
    profile: {},
    repoEntry: { runnerGroupId: 12 },
    defaultRunnerGroupId: 7,
  }), 12);
  assert.equal(resolveEffectiveRunnerGroupId({
    profile: null,
    repoEntry: null,
    defaultRunnerGroupId: 7,
  }), 7);
  assert.equal(resolveEffectiveRunnerGroupId({
    profile: { runnerGroupId: 0 },
    repoEntry: { runnerGroupId: 12 },
    defaultRunnerGroupId: 7,
  }), null);
  assert.equal(resolveEffectiveRunnerGroupId({
    profile: { runnerGroupId: '0' },
    repoEntry: { runnerGroupId: 12 },
    defaultRunnerGroupId: 7,
  }), null);
  assert.equal(resolveEffectiveRunnerGroupId({
    profile: { runnerGroupId: '9007199254740992' },
    repoEntry: null,
    defaultRunnerGroupId: 7,
  }), null);
  assert.equal(resolveEffectiveRunnerGroupId({}), null);
});

test('github-app-runner-adapter switches all 4 runner methods and auth in lockstep for org vs repo mode', async () => {
  const now = 1700000000000;
  async function runSuite(isOrgMode, extraAdapterOpts = {}) {
    const authCalls = [];
    const requests = [];
    const factoryArgs = [];
    let runnerPresent = true;
    const adapter = await createGitHubAppRunnerAdapter({
      appId: 111,
      installationId: 222,
      repositoryId: 1001,
      repositoryOwner: ORG_LOGIN,
      repositoryName: 'repo-one',
      runnerGroupId: 7,
      jitReleaseWindowMs: 60000,
      clock: () => now,
      privateKeyProvider: async () => 'k'.repeat(80),
      orgRunnerRegistration: isOrgMode,
      ...(isOrgMode ? { orgLogin: ORG_LOGIN, orgId: ORG_ID } : {}),
      ...extraAdapterOpts,
      octokitFactory: async opts => {
        factoryArgs.push(opts);
        return {
          async auth(arg) {
            authCalls.push(arg);
            return {
              tokenType: 'installation',
              permissions: isOrgMode
                ? { organization_self_hosted_runners: 'write' }
                : { administration: 'write' },
            };
          },
          async request(route, params) {
            requests.push({ route, params });
            if (route === 'GET /repos/{owner}/{repo}') {
              return {
                data: {
                  id: 1001,
                  full_name: `${ORG_LOGIN}/repo-one`,
                  private: true,
                  visibility: 'private',
                  archived: false,
                  owner: { id: ORG_ID, login: ORG_LOGIN, type: 'Organization' },
                },
              };
            }
            if (route.endsWith('/generate-jitconfig')) {
              return {
                data: {
                  runner: { id: 55, name: params.name },
                  encoded_jit_config: 'QUJD',
                  expires_at: new Date(now + 120000).toISOString(),
                },
              };
            }
            if (route.endsWith('/registration-token')) {
              return { data: { token: 'reg-tok', expires_at: new Date(now + 120000).toISOString() } };
            }
            if (route.endsWith('/actions/runners')) {
              return {
                data: {
                  total_count: 1,
                  runners: [{ id: 55, name: 'worker-1', busy: false, labels: LABELS.map(name => ({ name })) }],
                },
              };
            }
            if (route.startsWith('DELETE ')) {
              runnerPresent = false;
              return { status: 204, data: {} };
            }
            if (route.endsWith('/actions/runners/{runner_id}')) {
              if (!runnerPresent) throw Object.assign(new Error('nf'), { status: 404 });
              return {
                data: {
                  id: 55,
                  name: 'worker-1',
                  busy: false,
                  labels: LABELS.map(name => ({ name })),
                },
              };
            }
            throw new Error(`Unexpected route: ${route}`);
          },
        };
      },
    });

    const jit = await adapter.mintJit({
      runnerName: 'worker-1',
      labels: LABELS,
      bootstrapExpiresAtMs: now + 300000,
    });
    assert.equal(jit.runnerId, 55);
    const reg = await adapter.mintRegistration();
    assert.equal(reg.token, 'reg-tok');
    const page = await adapter.listRunnerPage({ page: 1, perPage: 100 });
    assert.equal(page.total_count, 1);
    const insp = await adapter.inspectOwnedRunner({ runnerId: 55, expectedName: 'worker-1', expectedLabels: LABELS });
    assert.deepEqual(insp, { status: 'present', busy: false });
    const del = await adapter.deregisterOwnedRunner({ runnerId: 55, expectedName: 'worker-1', expectedLabels: LABELS });
    assert.deepEqual(del, { status: 'absent' });

    return { authCalls, requests, factoryArgs };
  }

  const repoRun = await runSuite(false, { repoRunnerGroupId: 15, defaultRunnerGroupId: 7 });
  assert.equal(Object.hasOwn(repoRun.factoryArgs[0], 'orgRunnerRegistration'), false);
  for (const call of repoRun.authCalls) {
    assert.deepEqual(call, {
      type: 'installation',
      repositoryIds: [1001],
      permissions: { administration: 'write' },
    });
  }
  const repoRoutes = repoRun.requests.map(r => r.route).filter(r => r !== 'GET /repos/{owner}/{repo}');
  assert.deepEqual(repoRoutes, [
    'POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig',
    'POST /repos/{owner}/{repo}/actions/runners/registration-token',
    'GET /repos/{owner}/{repo}/actions/runners',
    'GET /repos/{owner}/{repo}/actions/runners/{runner_id}',
    'GET /repos/{owner}/{repo}/actions/runners/{runner_id}',
    'DELETE /repos/{owner}/{repo}/actions/runners/{runner_id}',
    'GET /repos/{owner}/{repo}/actions/runners/{runner_id}',
  ]);
  const repoJitReq = repoRun.requests.find(r => r.route.endsWith('/generate-jitconfig'));
  assert.equal(repoJitReq.params.runner_group_id, 15);

  const orgRun = await runSuite(true, { profileRunnerGroupId: 42, repoRunnerGroupId: 15, defaultRunnerGroupId: 7 });
  assert.equal(orgRun.factoryArgs[0].orgRunnerRegistration, true);
  assert.equal(orgRun.factoryArgs[0].orgLogin, ORG_LOGIN);
  assert.equal(orgRun.factoryArgs[0].orgId, ORG_ID);
  for (const call of orgRun.authCalls) {
    assert.deepEqual(call, {
      type: 'installation',
      permissions: { organization_self_hosted_runners: 'write' },
    });
    assert.equal(Object.hasOwn(call, 'repositoryIds'), false);
  }
  const orgRoutes = orgRun.requests.map(r => r.route).filter(r => r !== 'GET /repos/{owner}/{repo}');
  assert.deepEqual(orgRoutes, [
    'POST /orgs/{org}/actions/runners/generate-jitconfig',
    'POST /orgs/{org}/actions/runners/registration-token',
    'GET /orgs/{org}/actions/runners',
    'GET /orgs/{org}/actions/runners/{runner_id}',
    'GET /orgs/{org}/actions/runners/{runner_id}',
    'DELETE /orgs/{org}/actions/runners/{runner_id}',
    'GET /orgs/{org}/actions/runners/{runner_id}',
  ]);
  const orgJitReq = orgRun.requests.find(r => r.route.endsWith('/generate-jitconfig'));
  assert.equal(orgJitReq.params.runner_group_id, 42);
  assert.equal(orgJitReq.params.org, ORG_LOGIN);
  assert.equal(Object.hasOwn(orgJitReq.params, 'repo'), false);
});

test('github-app-runner-adapter org mode fails closed on bad org config, permissions, visibility, archive, or owner mismatch', async () => {
  const baseOpts = {
    appId: 111,
    installationId: 222,
    repositoryId: 1001,
    repositoryOwner: ORG_LOGIN,
    repositoryName: 'repo-one',
    runnerGroupId: 7,
    jitReleaseWindowMs: 60000,
    privateKeyProvider: async () => 'k'.repeat(80),
    orgRunnerRegistration: true,
    orgLogin: ORG_LOGIN,
    orgId: ORG_ID,
    octokitFactory: async () => ({
      auth: async () => ({ tokenType: 'installation', permissions: { organization_self_hosted_runners: 'write' } }),
      request: async () => ({ data: {} }),
    }),
  };

  for (const override of [
    { orgRunnerRegistration: 'true' },
    { orgLogin: undefined },
    { orgLogin: 'different-org' },
    { orgId: 0 },
    { profileRunnerGroupId: 0 },
  ]) {
    await assert.rejects(() => createGitHubAppRunnerAdapter({ ...baseOpts, ...override }), /BOOTSTRAP_UNAVAILABLE/);
  }

  const wrongPerm = await createGitHubAppRunnerAdapter({
    ...baseOpts,
    octokitFactory: async () => ({
      auth: async () => ({ tokenType: 'installation', permissions: { administration: 'write' } }),
      request: async () => { throw new Error('must not request'); },
    }),
  });
  await assert.rejects(() => wrongPerm.verifyPrivateRepository(), /BOOTSTRAP_UNAVAILABLE/);

  for (const repoPatch of [
    { visibility: 'internal' },
    { visibility: 'public' },
    { visibility: undefined },
    { archived: true },
    { owner: { id: 999, login: ORG_LOGIN, type: 'Organization' } },
    { owner: { id: ORG_ID, login: 'other-org', type: 'Organization' } },
    { owner: { id: ORG_ID, login: ORG_LOGIN, type: 'User' } },
  ]) {
    const adapter = await createGitHubAppRunnerAdapter({
      ...baseOpts,
      octokitFactory: async () => ({
        auth: async () => ({ tokenType: 'installation', permissions: { organization_self_hosted_runners: 'write' } }),
        request: async () => ({
          data: {
            id: 1001,
            full_name: `${ORG_LOGIN}/repo-one`,
            private: true,
            visibility: 'private',
            archived: false,
            owner: { id: ORG_ID, login: ORG_LOGIN, type: 'Organization' },
            ...repoPatch,
          },
        }),
      }),
    });
    assert.equal(await adapter.verifyPrivateRepository(), false);
  }
});

test('org webhook admission keeps HMAC first and rejects org/owner mismatch, internal/public, and archived repos', async () => {
  const secretValue = 'org-webhook-secret-value-123456';
  const firestore = fakeFirestore({ 'provisioning_pools/global': { entries: '{}' } });
  const dispatched = [];
  const runtime = createWebhookRuntime({
    environment: orgEnv(),
    clients: {
      firestore,
      authClient: { getIdToken: async () => 'synthetic-oidc-token' },
      fetchImpl: async (_url, init) => { dispatched.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ operationName: 'op-1' }) }; },
      compute: { aggregatedListAsync: async function* () {}, get: async () => { const e = new Error('nf'); e.code = 5; throw e; } },
      secretManager: { accessSecretVersion: async () => [{ payload: { data: Buffer.from(secretValue) } }] },
      verifyPrivateRepository: async () => true,
    },
  });

  // HMAC strictly before JSON parse
  const rawInvalid = Buffer.from('{bad-json');
  const resHmac = fakeRes();
  await runtime.webhookHandler({
    method: 'POST',
    rawBody: rawInvalid,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-hmac', 'x-hub-signature-256': sign(rawInvalid, 'wrong') },
  }, resHmac);
  assert.equal(resHmac.statusCode, 401);

  for (const [label, body, expectedBody] of [
    ['org id mismatch', orgPayload({ orgId: 12345 }), 'Repository not eligible for new demand'],
    ['org login mismatch', orgPayload({ orgLogin: 'evil-org' }), 'Repository not eligible for new demand'],
    ['owner id mismatch', orgPayload({ ownerId: 12345 }), 'Repository not eligible for new demand'],
    ['owner login mismatch', orgPayload({ ownerLogin: 'evil-org' }), 'Repository outside configured scope'],
    ['owner type User', orgPayload({ ownerType: 'User' }), 'Repository not eligible for new demand'],
    ['private false', orgPayload({ isPrivate: false }), 'Repository not eligible for new demand'],
    ['internal visibility', orgPayload({ visibility: 'internal' }), 'Repository not eligible for new demand'],
    ['public visibility', orgPayload({ visibility: 'public' }), 'Repository not eligible for new demand'],
    ['missing visibility', orgPayload({ visibility: null }), 'Repository not eligible for new demand'],
    ['archived repo', orgPayload({ archived: true }), 'Repository not eligible for new demand'],
    ['missing repo id', orgPayload({ repoId: 0 }), 'Repository not eligible for new demand'],
  ]) {
    const raw = Buffer.from(JSON.stringify(body));
    const res = fakeRes();
    await runtime.webhookHandler({
      method: 'POST',
      rawBody: raw,
      headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': `d-${label}`, 'x-hub-signature-256': sign(raw, secretValue) },
    }, res);
    assert.equal(res.statusCode, 200, label);
    assert.equal(res.body, expectedBody, label);
  }
  assert.equal(dispatched.length, 0);
  assert.equal(firestore.docs.size, 1);

  assert.equal(await runtime.authorizeDemand({
    repo_owner: ORG_LOGIN, repo_name: 'repo-one', repo_id: 1001, repo_private: true,
    repo_visibility: 'internal', repo_archived: false, repo_owner_id: ORG_ID, repo_org_id: ORG_ID,
    verifiedWebhook: true, labels: ['self-hosted', 'gcp-org'],
  }), false);
  assert.equal(await runtime.authorizeDemand({
    repo_owner: ORG_LOGIN, repo_name: 'repo-one', repo_id: 1001, repo_private: true,
    repo_visibility: 'private', repo_archived: true, repo_owner_id: ORG_ID, repo_org_id: ORG_ID,
    verifiedWebhook: true, labels: ['self-hosted', 'gcp-org'],
  }), false);
  assert.equal(await runtime.authorizeDemand({
    repo_owner: ORG_LOGIN, repo_name: 'repo-unlisted', repo_id: 9999, repo_private: true,
    repo_visibility: 'private', repo_archived: false, repo_owner_id: ORG_ID, repo_org_id: ORG_ID,
    verifiedWebhook: true, labels: ['self-hosted', 'gcp-org'],
  }), false);
});

test('explicit_allowlist org mode enforces per-repo secret binding, concrete repository.id, and never shares a VM across two org repos', async () => {
  const secretValues = {
    [SECRET_PRIMARY]: 'primary-secret-value-123456',
    [SECRET_ALT]: 'alt-secret-value-987654',
  };
  const firestore = fakeFirestore({ 'provisioning_pools/global': { entries: '{}' } });
  const dispatched = [];
  const liveInstances = new Map();
  const runtime = createWebhookRuntime({
    environment: orgEnv({
      RUNNERS_PER_VM: '4',
      MAX_RUNNER_VMS: '4',
      ALLOWED_REPOS_JSON: JSON.stringify(ORG_ALLOWLIST),
    }),
    clients: {
      firestore,
      authClient: { getIdToken: async () => 'synthetic-oidc-token' },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        dispatched.push(body);
        const pool = JSON.parse(firestore.docs.get('provisioning_pools/global').entries);
        const entry = pool[body.allocationKey];
        entry.state = 'active';
        entry.instanceId = String(50000 + dispatched.length);
        entry.instanceCreationTimestamp = '2026-01-01T00:00:00.000Z';
        entry.creationStarted = true;
        firestore.docs.set('provisioning_pools/global', { entries: JSON.stringify(pool) });
        liveInstances.set(`${entry.zone}/${entry.name}`, {
          name: entry.name, id: entry.instanceId, creationTimestamp: entry.instanceCreationTimestamp, status: 'RUNNING',
        });
        return { ok: true, status: 200, json: async () => ({ operationName: `op-${dispatched.length}` }) };
      },
      compute: {
        aggregatedListAsync: async function* () {
          yield ['zones/us-central1-a', { instances: [...liveInstances.values()] }];
        },
        get: async () => { const e = new Error('nf'); e.code = 5; throw e; },
      },
      secretManager: { accessSecretVersion: async ({ name }) => [{ payload: { data: Buffer.from(secretValues[name]) } }] },
      verifyPrivateRepository: async () => true,
    },
  });

  // Unlisted org repo strictly rejected (fail-closed)
  const rawUnlisted = Buffer.from(JSON.stringify(orgPayload({ repoName: 'repo-other', repoId: 3003 })));
  const resUnlisted = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: rawUnlisted,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-un', 'x-hub-signature-256': sign(rawUnlisted, secretValues[SECRET_PRIMARY]) },
  }, resUnlisted);
  assert.equal(resUnlisted.statusCode, 200);
  assert.equal(resUnlisted.body, 'Repository outside configured scope');

  // Cross-app secret confusion -> 401
  const rawTwo = Buffer.from(JSON.stringify(orgPayload({ repoName: 'repo-two', repoId: 1002, jobId: 50, runId: 60 })));
  const resCross = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: rawTwo,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-x', 'x-hub-signature-256': sign(rawTwo, secretValues[SECRET_PRIMARY]) },
  }, resCross);
  assert.equal(resCross.statusCode, 401);

  // Mismatched repository.id for allowlisted repo -> rejected
  const rawMismatch = Buffer.from(JSON.stringify(orgPayload({ repoName: 'repo-two', repoId: 9999 })));
  const resMismatch = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: rawMismatch,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-mm', 'x-hub-signature-256': sign(rawMismatch, secretValues[SECRET_ALT]) },
  }, resMismatch);
  assert.equal(resMismatch.statusCode, 200);
  assert.equal(resMismatch.body, 'Repository not eligible for new demand');

  // Repo one (id 1001) launches VM #1
  const rawOne = Buffer.from(JSON.stringify(orgPayload({ repoName: 'repo-one', repoId: 1001, jobId: 10, runId: 20 })));
  const resOne = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: rawOne,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-1', 'x-hub-signature-256': sign(rawOne, secretValues[SECRET_PRIMARY]) },
  }, resOne);
  assert.equal(resOne.statusCode, 202);
  assert.equal(dispatched.length, 1);

  // Repo two (id 1002) MUST NOT share VM #1 — launches VM #2
  const resTwo = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: rawTwo,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-2', 'x-hub-signature-256': sign(rawTwo, secretValues[SECRET_ALT]) },
  }, resTwo);
  assert.equal(resTwo.statusCode, 202);
  assert.equal(dispatched.length, 2);
  assert.notEqual(dispatched[0].name, dispatched[1].name);

  const poolAfter = JSON.parse(firestore.docs.get('provisioning_pools/global').entries);
  assert.equal(poolAfter[dispatched[0].allocationKey].repositoryId, 1001);
  assert.equal(poolAfter[dispatched[1].allocationKey].repositoryId, 1002);

  // Second job on repo-two reuses VM #2 slot 1
  const rawTwo2 = Buffer.from(JSON.stringify(orgPayload({ repoName: 'repo-two', repoId: 1002, jobId: 51, runId: 60 })));
  const resTwo2 = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: rawTwo2,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-2b', 'x-hub-signature-256': sign(rawTwo2, secretValues[SECRET_ALT]) },
  }, resTwo2);
  assert.equal(resTwo2.statusCode, 200);
  assert.equal(dispatched.length, 2);
});

test('webhook-runtime wires profile runnerGroupId and org adapter options through verifyPrivateRepository', async () => {
  const seen = [];
  const origLoad = Module._load;
  const adapterPath = require.resolve('../cloud-functions/webhook-handler/admission/github-app-runner-adapter');
  const webhookPath = require.resolve('../cloud-functions/webhook-handler/admission/webhook-runtime');
  delete require.cache[webhookPath];
  Module._load = function (request, parent, isMain) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (resolved === adapterPath) {
      return {
        createSecretManagerPrivateKeyProvider: () => async () => 'k'.repeat(80),
        createGitHubAppRunnerAdapter: async opts => {
          seen.push(opts);
          return { verifyPrivateRepository: async () => true };
        },
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    const { createWebhookRuntime: createIsolatedRuntime } = require(webhookPath);
    const runtime = createIsolatedRuntime({
      environment: orgEnv({ RUNNER_PROFILES_JSON: JSON.stringify([FAST_PROFILE]) }),
      clients: {
        firestore: fakeFirestore({ 'provisioning_pools/global': { entries: '{}' } }),
        compute: { aggregatedListAsync: async function* () {}, get: async () => { throw new Error('nf'); } },
        secretManager: { accessSecretVersion: async () => [{ payload: { data: Buffer.from('k'.repeat(80)) } }] },
      },
    });
    const ok = await runtime.authorizeDemand({
      repo_owner: ORG_LOGIN,
      repo_name: 'repo-one',
      repo_id: 1001,
      repo_private: true,
      repo_visibility: 'private',
      repo_archived: false,
      repo_owner_id: ORG_ID,
      repo_org_id: ORG_ID,
      verifiedWebhook: true,
      labels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
    });
    assert.equal(ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].runnerGroupId, 42);
    assert.equal(seen[0].orgRunnerRegistration, true);
    assert.equal(seen[0].orgLogin, ORG_LOGIN);
    assert.equal(seen[0].orgId, ORG_ID);
  } finally {
    Module._load = origLoad;
    delete require.cache[webhookPath];
  }
});

test('broker forwards profileName to github.mintJit only when present', async () => {
  const now = 1700000000000;
  const calls = [];
  for (const profileName of [undefined, 'fast']) {
    const broker = createAllocationBootstrapBroker({
      jitProviderLifetimeQualified: true,
      clock: () => now,
      newClaimId: () => '33333333-3333-4333-8333-333333333333',
      store: {
        readBootstrapAllocation: async () => ({ allocationKey: 'a'.repeat(64) }),
        claimBootstrap: async () => ({
          allocationKey: 'a'.repeat(64),
          repositoryOwner: ORG_LOGIN,
          repositoryName: 'repo-one',
          name: 'runner-1',
          registeredLabels: LABELS,
          bootstrapExpiresAtMs: now + 60000,
          claimedAtMs: now,
          ...(profileName ? { profileName } : {}),
        }),
        recordBootstrapMintEvidence: async () => {},
        commitBootstrapReceipt: async () => ({ allocationKey: 'a'.repeat(64), instanceId: '54321', incarnation: '2026-01-01T00:00:00.000Z' }),
      },
      verifyIdentity: async () => ({ instanceId: '54321' }),
      github: {
        async mintJit(input) {
          calls.push(input);
          return { encodedJitConfig: 'QUJD', runnerId: 77, runnerName: input.runnerName, releaseBeforeMs: now + 30000, providerExpiresAtMs: now + 60000 };
        },
      },
    });
    const out = await broker.exchange({
      allocationKey: 'a'.repeat(64),
      reservationToken: '22222222-2222-4222-8222-222222222222',
      repositoryOwner: ORG_LOGIN,
      repositoryName: 'repo-one',
      runId: '1',
      jobId: '2',
      attempt: '1',
      instanceId: '54321',
    }, 'assertion');
    assert.equal(out.ok, true);
  }
  assert.equal(Object.hasOwn(calls[0], 'profileName'), false);
  assert.equal(calls[1].profileName, 'fast');
});

test('controller-profile keeps bootstrap mintJit and all 3 runner methods in lockstep for org mode and profile runnerGroupId', async () => {
  const seenAdapterOpts = [];
  const seenRoutes = [];
  let capturedAdapter = null;
  const origLoad = Module._load;
  const adapterPath = require.resolve('../cloud-functions/webhook-handler/admission/github-app-runner-adapter');
  const profilePath = require.resolve('../cloud-functions/webhook-handler/runtime/controller-profile');
  const verifierPath = require.resolve('../cloud-functions/webhook-handler/bootstrap/managed-instance-verifier');
  const retirementPath = require.resolve('../cloud-functions/cleanup-function/retirement-controller');
  const smPath = require.resolve('@google-cloud/secret-manager');
  const realAdapterModule = require(adapterPath);
  const now = Date.now();
  const event = {
    repo_owner: ORG_LOGIN,
    repo_name: 'repo-one',
    run_id: '10',
    job_id: '20',
    run_attempt: '1',
    labels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
  };
  const alloc = identity(event);
  const token = '22222222-2222-4222-8222-222222222222';
  const entry = {
    name: alloc.name,
    vmName: alloc.name,
    hostAllocationKey: alloc.key,
    repoOwner: ORG_LOGIN,
    repoName: 'repo-one',
    repositoryId: 1001,
    appId: 111111,
    installationId: 222222,
    slotIndex: 0,
    runnersPerVm: 4,
    runnerName: `${alloc.name}-s0`,
    profileName: 'fast',
    instanceTemplateName: 'runner-fast-tpl',
    token,
    state: 'active',
    zone: 'us-central1-a',
    project: PROJECT,
    instanceId: '54321',
    instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    bootstrapExpiresAtMs: now + 600000,
    creationStarted: true,
  };
  delete require.cache[profilePath];
  Module._load = function (request, parent, isMain) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (resolved === adapterPath) {
      return {
        createSecretManagerPrivateKeyProvider: () => async () => 'k'.repeat(80),
        createGitHubAppRunnerAdapter: async opts => {
          seenAdapterOpts.push(opts);
          return realAdapterModule.createGitHubAppRunnerAdapter({
            ...opts,
            octokitFactory: async () => ({
              async auth() {
                return {
                  tokenType: 'installation',
                  permissions: opts.orgRunnerRegistration
                    ? { organization_self_hosted_runners: 'write' }
                    : { administration: 'write' },
                };
              },
              async request(route, params) {
                seenRoutes.push({ route, params });
                if (route === 'GET /repos/{owner}/{repo}') {
                  return {
                    data: {
                      id: 1001,
                      full_name: `${ORG_LOGIN}/repo-one`,
                      private: true,
                      visibility: 'private',
                      archived: false,
                      owner: { id: ORG_ID, login: ORG_LOGIN, type: 'Organization' },
                    },
                  };
                }
                if (route.endsWith('/generate-jitconfig')) {
                  return {
                    data: {
                      runner: { id: 88, name: params.name },
                      encoded_jit_config: 'QUJD',
                      expires_at: new Date(now + 120000).toISOString(),
                    },
                  };
                }
                if (route.endsWith('/actions/runners')) {
                  return { data: { total_count: 0, runners: [] } };
                }
                throw Object.assign(new Error('nf'), { status: 404 });
              },
            }),
          });
        },
      };
    }
    if (resolved === verifierPath) {
      return {
        createGoogleManagedInstanceVerifier: () => async () => ({
          project: PROJECT,
          zone: 'us-central1-a',
          name: alloc.name,
          instanceId: '54321',
          incarnation: '2026-01-01T00:00:00.000Z',
          serviceAccountEmail: WORKER_SA,
          serviceAccountUniqueId: WORKER_UID,
          checkedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60000,
        }),
      };
    }
    if (resolved === retirementPath) {
      return {
        createRetirementController: opts => {
          capturedAdapter = opts.runnerAdapter;
          return opts;
        },
      };
    }
    if (resolved === smPath) {
      return { SecretManagerServiceClient: class {} };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    const { createControllerProfile } = require(profilePath);
    const env = orgEnv({ RUNNER_PROFILES_JSON: JSON.stringify([FAST_PROFILE]) });
    const cfg = readInfrastructureConfiguration(env);
    const firestore = fakeFirestore({
      'provisioning_pools/global': { entries: JSON.stringify({ [alloc.key]: entry }) },
      [`job_provisioning/${alloc.key}`]: { done: false, state: 'active', event: JSON.stringify(event) },
    });
    const profile = createControllerProfile({
      infrastructureConfig: cfg,
      firestore,
      compute: { get: async () => [], stop: async () => {}, delete: async () => {} },
      cloudBuild: { getBuild: async () => [] },
      environment: env,
      registeredLabels: LABELS,
      transportGuard: async () => true,
      jitProviderLifetimeQualified: true,
    });

    // Real POST /bootstrap routes mintJit through lockstep org-scoped adapter with profile runnerGroupId 42
    const bootBody = {
      allocationKey: alloc.key,
      reservationToken: token,
      repositoryOwner: ORG_LOGIN,
      repositoryName: 'repo-one',
      runId: '10',
      jobId: '20',
      attempt: '1',
      instanceId: '54321',
      slotIndex: 0,
    };
    const bootHeaders = {
      authorization: `Bearer ${'j'.repeat(80)}`,
      'content-type': 'application/json',
      'x-bootstrap-operation': 'exchange',
    };
    const resBoot = fakeRes();
    await profile.bootstrap.handle({
      method: 'POST',
      headers: bootHeaders,
      get: k => bootHeaders[k.toLowerCase()],
      is: t => t === 'application/json',
      rawBody: Buffer.from(JSON.stringify(bootBody)),
      body: bootBody,
    }, resBoot);
    assert.equal(resBoot.statusCode, 200, JSON.stringify(resBoot.body));
    assert.equal(resBoot.body.ok, true);
    assert.equal(resBoot.body.runnerId, 88);

    const jitCall = seenRoutes.find(r => r.route.endsWith('/generate-jitconfig'));
    assert.equal(jitCall.route, 'POST /orgs/{org}/actions/runners/generate-jitconfig');
    assert.equal(jitCall.params.org, ORG_LOGIN);
    assert.equal(jitCall.params.runner_group_id, 42);

    // Other 3 runner methods reuse the EXACT same org-scoped adapter instance
    assert.ok(capturedAdapter);
    await capturedAdapter.inspectOwnedRunner({
      repositoryOwner: ORG_LOGIN, repositoryName: 'repo-one', profileName: 'fast',
      runnerId: 88, expectedName: entry.runnerName, expectedLabels: FAST_PROFILE.registeredRunnerLabels,
    });
    await capturedAdapter.listRunnerPage({
      repositoryOwner: ORG_LOGIN, repositoryName: 'repo-one', profileName: 'fast', page: 1, perPage: 100,
    });
    await capturedAdapter.deregisterOwnedRunner({
      repositoryOwner: ORG_LOGIN, repositoryName: 'repo-one', profileName: 'fast',
      runnerId: 88, expectedName: entry.runnerName, expectedLabels: FAST_PROFILE.registeredRunnerLabels,
    });
    assert.equal(seenAdapterOpts.length, 1);
    assert.equal(seenAdapterOpts[0].runnerGroupId, 42);
    assert.equal(seenAdapterOpts[0].orgRunnerRegistration, true);
    assert.equal(seenAdapterOpts[0].orgLogin, ORG_LOGIN);
    assert.equal(seenAdapterOpts[0].orgId, ORG_ID);

    // Unknown repo or unknown profile fails closed
    await assert.rejects(
      () => capturedAdapter.inspectOwnedRunner({ repositoryOwner: 'stranger', repositoryName: 'other' }),
      /CONTROLLER_PROFILE_INVALID/
    );
    await assert.rejects(
      () => capturedAdapter.inspectOwnedRunner({ repositoryOwner: ORG_LOGIN, repositoryName: 'repo-one', profileName: 'nonexistent' }),
      /CONTROLLER_PROFILE_INVALID/
    );

    // Lockstep bootstrap guard paths (rejected transport, unqualified, invalid broker URL)
    const resDenied = fakeRes();
    await createControllerProfile({
      infrastructureConfig: cfg,
      firestore,
      compute: { get: async () => [], stop: async () => {}, delete: async () => {} },
      cloudBuild: { getBuild: async () => [] },
      environment: env,
      registeredLabels: LABELS,
      transportGuard: async () => false,
      jitProviderLifetimeQualified: true,
    }).bootstrap.handle({ method: 'POST', headers: {} }, resDenied);
    assert.equal(resDenied.statusCode, 403);

    const resUnqual = fakeRes();
    await createControllerProfile({
      infrastructureConfig: cfg,
      firestore,
      compute: { get: async () => [], stop: async () => {}, delete: async () => {} },
      cloudBuild: { getBuild: async () => [] },
      environment: env,
      registeredLabels: LABELS,
      transportGuard: async () => true,
      jitProviderLifetimeQualified: false,
    }).bootstrap.handle({ method: 'POST', headers: {} }, resUnqual);
    assert.equal(resUnqual.statusCode, 503);

    assert.throws(() => createControllerProfile({
      infrastructureConfig: { ...cfg, ALLOCATION_BROKER_URL: 'http://insecure.invalid/bootstrap' },
      firestore,
      compute: { get: async () => [], stop: async () => {}, delete: async () => {} },
      cloudBuild: { getBuild: async () => [] },
      environment: env,
      registeredLabels: LABELS,
      transportGuard: async () => true,
      jitProviderLifetimeQualified: true,
    }));

    assert.throws(() => createControllerProfile({
      infrastructureConfig: { ...cfg, ALLOCATION_BROKER_URL: undefined },
      firestore,
      compute: { get: async () => [], stop: async () => {}, delete: async () => {} },
      cloudBuild: { getBuild: async () => [] },
      environment: env,
      registeredLabels: LABELS,
      transportGuard: async () => true,
      jitProviderLifetimeQualified: true,
    }));

    assert.throws(() => createControllerProfile({
      infrastructureConfig: { ...cfg, ALLOCATION_BROKER_URL: 'https://user:pass@example.invalid/bootstrap' },
      firestore,
      compute: { get: async () => [], stop: async () => {}, delete: async () => {} },
      cloudBuild: { getBuild: async () => [] },
      environment: env,
      registeredLabels: LABELS,
      transportGuard: async () => true,
      jitProviderLifetimeQualified: true,
    }));

    // Missing FIRESTORE_DATABASE_ID fails closed inside lockstep bootstrap.handle -> 503
    const resMissingDb = fakeRes();
    await createControllerProfile({
      infrastructureConfig: { ...cfg, FIRESTORE_DATABASE_ID: undefined },
      firestore,
      compute: { get: async () => [], stop: async () => {}, delete: async () => {} },
      cloudBuild: { getBuild: async () => [] },
      environment: env,
      registeredLabels: LABELS,
      transportGuard: async () => true,
      jitProviderLifetimeQualified: true,
    }).bootstrap.handle({ method: 'POST', headers: {} }, resMissingDb);
    assert.equal(resMissingDb.statusCode, 503);
  } finally {
    Module._load = origLoad;
    delete require.cache[profilePath];
  }
});
