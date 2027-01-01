'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  createRepositoryScope,
  parseAllowedRepositories,
} = require('../cloud-functions/shared-domain/allocation-domain');
const { createWebhookRuntime } = require('../cloud-functions/webhook-handler/admission/webhook-runtime');
const { readInfrastructureConfiguration, validateConfiguration } = require('../cloud-functions/webhook-handler/runtime/infrastructure-config');
const { createActualJobAssociation } = require('../cloud-functions/webhook-handler/worker-control/actual-job-association');
const { createAllocationBootstrapStore } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-store');
const { createAllocationBootstrapBroker } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-broker');
const { terminalProof } = require('../cloud-functions/cleanup-function/allocation-lifecycle');
const { coordinator } = require('../cloud-functions/webhook-handler/provisioning/provisioning-state');
const { createDirectProvisioner } = require('../cloud-functions/webhook-handler/provisioning/direct-provisioner');
const { identity } = require('../cloud-functions/webhook-handler/admission/job-identity');

const PROJECT = 'example-project';
const SECRET_PRIMARY = `projects/${PROJECT}/secrets/primary-webhook/versions/1`;
const SECRET_SECONDARY = `projects/${PROJECT}/secrets/secondary-webhook/versions/1`;
const KEY_PRIMARY = `projects/${PROJECT}/secrets/primary-key/versions/1`;
const KEY_SECONDARY = `projects/${PROJECT}/secrets/secondary-key/versions/1`;
const WORKER_SA = `runner-worker@${PROJECT}.iam.gserviceaccount.com`;
const BUILD_SA = `runner-prov@${PROJECT}.iam.gserviceaccount.com`;
const CTRL_SA = `runner-ctrl@${PROJECT}.iam.gserviceaccount.com`;
const WORKER_UID = '123456789012345678901';
const BROKER_URL = `https://us-central1-${PROJECT}.cloudfunctions.net/runner-controller/bootstrap`;
const LABELS = ['self-hosted', 'linux', 'x64', 'gcp-runner'];

function baseEnv(extra = {}) {
  return {
    GOOGLE_CLOUD_PROJECT: PROJECT,
    DEFAULT_ZONE: 'us-central1-a',
    INSTANCE_TEMPLATE_NAME: 'runner-template-1',
    MAX_RUNNER_VMS: '2',
    RUNNERS_PER_VM: '1',
    FIRESTORE_DATABASE_ID: 'runner-state',
    VM_CREATION_TIMEOUT_SECONDS: '600',
    GITHUB_WEBHOOK_SECRET_VERSION: SECRET_PRIMARY,
    GITHUB_APP_PRIVATE_KEY_VERSION: KEY_PRIMARY,
    GITHUB_APP_ID: '111111',
    GITHUB_APP_INSTALLATION_ID: '222222',
    GITHUB_REPOSITORY_ID: '333333',
    RUNNER_GROUP_ID: '1',
    JIT_RELEASE_WINDOW_MS: '60000',
    GITHUB_REPO_OWNER: 'org-one',
    GITHUB_REPO_NAME: 'repo-one',
    CLOUDBUILD_SERVICE_ACCOUNT: BUILD_SA,
    CONTROLLER_SERVICE_ACCOUNT: CTRL_SA,
    WORKER_SERVICE_ACCOUNT: WORKER_SA,
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID: WORKER_UID,
    BUILDER_IMAGE: 'example.invalid/builder@sha256:' + 'a'.repeat(64),
    ALLOCATION_BROKER_URL: BROKER_URL,
    RUNNER_LABELS_JSON: JSON.stringify(LABELS),
    REQUIRED_RUNNER_LABELS_B64: Buffer.from(JSON.stringify(['self-hosted', 'gcp-runner'])).toString('base64'),
    RUNNER_ROUTING_LABEL: 'gcp-runner',
    PROVISIONER_URL: `https://us-central1-${PROJECT}.cloudfunctions.net/runner-provisioner`,
    ...extra,
  };
}

function multiRepoList() {
  return [
    {
      owner: 'org-one',
      repo: 'repo-one',
      repositoryId: '333333',
      appId: '111111',
      installationId: '222222',
      runnerGroupId: '1',
      privateKeyVersion: KEY_PRIMARY,
      webhookSecretVersion: SECRET_PRIMARY,
    },
    {
      owner: 'personal',
      repo: 'repo-two',
      repositoryId: '444444',
      appId: '555555',
      installationId: '666666',
      runnerGroupId: '1',
      privateKeyVersion: KEY_SECONDARY,
      webhookSecretVersion: SECRET_SECONDARY,
    },
    {
      owner: 'personal',
      repo: 'repo-three',
      repositoryId: '777777',
    },
  ];
}

function fakeFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  const makeRef = path => ({
    path,
    async get() {
      const data = docs.get(path);
      return { exists: data !== undefined, data: () => (data === undefined ? undefined : structuredClone(data)) };
    },
    async set(val, opts) {
      if (opts?.merge && docs.has(path)) docs.set(path, { ...docs.get(path), ...structuredClone(val) });
      else docs.set(path, structuredClone(val));
    },
    async update(val) {
      docs.set(path, { ...(docs.get(path) || {}), ...structuredClone(val) });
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
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
    json(b) { this.body = b; return this; },
  };
  return res;
}

function sign(raw, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
}

test('parseAllowedRepositories defaults to primary repo and validates multi-repo entries', () => {
  const single = parseAllowedRepositories(baseEnv());
  assert.equal(single.length, 1);
  assert.equal(single[0].owner, 'org-one');
  assert.equal(single[0].repositoryId, 333333);

  const multi = parseAllowedRepositories(baseEnv({ ALLOWED_REPOS_JSON: JSON.stringify(multiRepoList()) }));
  assert.equal(multi.length, 3);
  assert.equal(multi[1].appId, 555555);
  assert.equal(multi[2].appId, 111111); // inherits primary defaults

  const scope = createRepositoryScope(multi);
  assert.equal(scope.includes('PERSONAL', 'REPO-TWO'), true);
  assert.equal(scope.includes('other', 'repo'), false);
  assert.deepEqual(scope.uniqueWebhookSecretVersions(), [SECRET_PRIMARY, SECRET_SECONDARY]);
  assert.equal(createRepositoryScope(scope), scope);

  const cfg = readInfrastructureConfiguration(baseEnv({ ALLOWED_REPOS_JSON: JSON.stringify(multiRepoList()) }));
  assert.equal(cfg.ALLOWED_REPOSITORIES.length, 3);
  validateConfiguration(baseEnv({ ALLOWED_REPOS_JSON: JSON.stringify(multiRepoList()) }), cfg);

  for (const bad of [
    'not-json',
    '[]',
    '{}',
    JSON.stringify([null]),
    JSON.stringify([{ owner: 'bad owner', repo: 'b', repositoryId: '1' }]),
    JSON.stringify([{ owner: 'a', repo: 'b', repositoryId: '1' }, { owner: 'A', repo: 'B', repositoryId: '2' }]),
    JSON.stringify([{ owner: 'a', repo: 'b', repositoryId: '1' }, { owner: 'c', repo: 'd', repositoryId: '1' }]),
    JSON.stringify([{ owner: 'org-one', repo: 'repo-one', repositoryId: '333333', privateKeyVersion: 'projects/other-project/secrets/k/versions/1' }]),
    JSON.stringify([{ owner: 'org-one', repo: 'repo-one', repositoryId: '333333', webhookSecretVersion: 'projects/other-project/secrets/w/versions/1' }]),
    JSON.stringify([{ owner: 'org-one', repo: 'repo-one', repositoryId: '333333', appId: 'bad' }]),
    JSON.stringify([{ owner: 'org-one', repo: 'repo-one', repositoryId: '333333', installationId: '0' }]),
    JSON.stringify([{ owner: 'org-one', repo: 'repo-one', repositoryId: '333333', runnerGroupId: '0' }]),
    JSON.stringify([{ owner: 'org-one', repo: 'repo-one', repositoryId: '0' }]),
    JSON.stringify([{ owner: 'personal', repo: 'repo-two', repositoryId: '444444' }]),
    JSON.stringify([{ owner: 'org-one', repo: 'repo-one' }, { owner: 'personal', repo: 'repo-two' }]),
    JSON.stringify([
      { owner: 'org-one', repo: 'repo-one', repositoryId: '333333', webhookSecretVersion: SECRET_PRIMARY },
      ...Array.from({ length: 16 }, (_, i) => ({
        owner: 'org', repo: `r-${i}`, repositoryId: String(1000 + i),
        webhookSecretVersion: `projects/${PROJECT}/secrets/ws-${i}/versions/1`,
      })),
    ]),
  ]) {
    assert.throws(() => parseAllowedRepositories(baseEnv({ ALLOWED_REPOS_JSON: bad })));
  }
  assert.throws(() => parseAllowedRepositories({ ...baseEnv(), GOOGLE_CLOUD_PROJECT: '' }));
  assert.throws(() => parseAllowedRepositories({ ...baseEnv(), GITHUB_REPO_OWNER: undefined }));
  assert.throws(() => parseAllowedRepositories(baseEnv({ GITHUB_APP_ID: undefined })));
  assert.throws(() => parseAllowedRepositories(baseEnv({ GITHUB_APP_INSTALLATION_ID: undefined })));
  assert.throws(() => parseAllowedRepositories(baseEnv({ RUNNER_GROUP_ID: undefined })));
  assert.throws(() => parseAllowedRepositories(baseEnv({ GITHUB_APP_PRIVATE_KEY_VERSION: undefined })));
  assert.throws(() => parseAllowedRepositories(baseEnv({ GITHUB_WEBHOOK_SECRET_VERSION: undefined })));
  assert.throws(() => createRepositoryScope([]));
  assert.throws(() => createRepositoryScope([{ owner: 'a', repo: 'b' }, { owner: 'A', repo: 'B' }]));
  assert.throws(() => createRepositoryScope([null]));
  assert.equal(scope.find(null, 'repo'), null);
});

test('createControllerProfile accepts ALLOWED_REPOS_JSON and resolves per-repo scope', async () => {
  const { createControllerProfile } = require('../cloud-functions/webhook-handler/runtime/controller-profile');
  const env = baseEnv({ ALLOWED_REPOS_JSON: JSON.stringify(multiRepoList()) });
  const cfg = readInfrastructureConfiguration(env);
  const profile = createControllerProfile({
    infrastructureConfig: cfg,
    firestore: fakeFirestore({ 'provisioning_pools/global': { entries: '{}' } }),
    compute: { get: async () => [], stop: async () => {}, delete: async () => {} },
    cloudBuild: { getBuild: async () => [] },
    environment: env,
    registeredLabels: LABELS,
    runnerAdapter: {
      inspectOwnedRunner: async () => ({ status: 'absent' }),
      listRunnerPage: async () => ({ total_count: 0, runners: [] }),
      deregisterOwnedRunner: async () => ({ status: 'absent' }),
    },
    provisioning: { provision: async () => 'waiting' },
    isEligible: async () => false,
  });
  assert.ok(profile.retirement);
  assert.ok(profile.dispatcher);
  assert.ok(profile.bootstrap);
});

test('webhook enforces per-repo webhook secret binding and rejects cross-app secret confusion', async () => {
  const secretValues = {
    [SECRET_PRIMARY]: 'primary-secret-value-123456',
    [SECRET_SECONDARY]: 'secondary-secret-value-987654',
  };
  const verifiedRepos = [];
  const firestore = fakeFirestore({ 'provisioning_pools/global': { entries: '{}' } });
  const env = baseEnv({ ALLOWED_REPOS_JSON: JSON.stringify(multiRepoList()) });
  const runtime = createWebhookRuntime({
    environment: env,
    clients: {
      firestore,
      authClient: { getIdToken: async () => 'synthetic-oidc-token' },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ operationName: 'op-1' }) }),
      compute: { aggregatedListAsync: async function* () {}, get: async () => { const e = new Error('nf'); e.code = 5; throw e; } },
      secretManager: { accessSecretVersion: async ({ name }) => [{ payload: { data: Buffer.from(secretValues[name]) } }] },
      verifyPrivateRepository: async repoConfig => { verifiedRepos.push(`${repoConfig.owner}/${repoConfig.repo}`); return true; },
    },
  });

  // 1. Unknown signature rejected before JSON parse
  const rawBad = Buffer.from('{invalid-json');
  const resBad = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: rawBad,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd0', 'x-hub-signature-256': sign(rawBad, 'wrong-secret') },
  }, resBad);
  assert.equal(resBad.statusCode, 401);

  // 2. Cross-app secret confusion: personal/repo-two signed with org-one secret MUST be 401
  const crossPayload = Buffer.from(JSON.stringify({
    action: 'queued',
    repository: { id: 444444, private: true, owner: { login: 'personal' }, name: 'repo-two' },
    workflow_job: { id: 10, run_id: 20, run_attempt: 1, labels: ['self-hosted', 'linux', 'x64', 'gcp-runner'], head_branch: 'main' },
  }));
  const resCross = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: crossPayload,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd1', 'x-hub-signature-256': sign(crossPayload, secretValues[SECRET_PRIMARY]) },
  }, resCross);
  assert.equal(resCross.statusCode, 401);

  // 3. Valid personal/repo-two signed with its own secondary secret passes authorizeDemand
  assert.equal(await runtime.authorizeDemand({
    repo_owner: 'personal', repo_name: 'repo-two', repo_id: 444444, repo_private: true,
    verifiedWebhook: true, labels: ['self-hosted', 'gcp-runner'],
  }), true);
  assert.deepEqual(verifiedRepos, ['personal/repo-two']);

  // 4. Outside-scope repo signed with valid secret returns 200 ignored
  const outsidePayload = Buffer.from(JSON.stringify({
    action: 'queued',
    repository: { id: 999999, private: true, owner: { login: 'stranger' }, name: 'other' },
    workflow_job: { id: 11, run_id: 21, run_attempt: 1, labels: ['self-hosted', 'gcp-runner'] },
  }));
  const resOut = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: outsidePayload,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd2', 'x-hub-signature-256': sign(outsidePayload, secretValues[SECRET_PRIMARY]) },
  }, resOut);
  assert.equal(resOut.statusCode, 200);
  assert.equal(resOut.body, 'Repository outside configured scope');
});

test('multi-runner coordinator never reuses a warm VM across distinct repositories', async () => {
  const eventA = { repo_owner: 'org-one', repo_name: 'repo-one', run_id: 1, job_id: 100, run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const eventB = { repo_owner: 'personal', repo_name: 'repo-two', run_id: 2, job_id: 200, run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const idA = identity(eventA);
  const now = 1700000000000;
  const firestore = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
          repoOwner: 'org-one', repoName: 'repo-one',
          slotIndex: 0, runnersPerVm: 4, runnerName: `${idA.name}-s0`,
          token: '11111111-1111-4111-8111-111111111111',
          state: 'active', zone: 'us-central1-a', project: PROJECT,
          instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: true,
        },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
  });
  const builds = [];
  const coord = coordinator({
    firestore,
    project: PROJECT,
    zone: 'us-central1-a',
    limit: 2,
    runnersPerVm: 4,
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    cloudBuild: { createBuild: async () => [], getBuild: async () => [] },
    compute: {
      aggregatedListAsync: async function* () {
        yield ['zones/us-central1-a', { instances: [{ name: idA.name, id: '98765', creationTimestamp: '2026-01-01T00:00:00.000Z', status: 'RUNNING' }] }];
      },
      get: async () => { const e = new Error('nf'); e.code = 5; throw e; },
    },
    createBuild: async ev => { builds.push(`${ev.repo_owner}/${ev.repo_name}`); return { metadata: { build: { id: 'b-new' } } }; },
  });

  // Repo B must launch its own VM rather than reusing Repo A's warm slot!
  const outcome = await coord.provision(eventB);
  assert.equal(outcome, 'pending');
  assert.deepEqual(builds, ['personal/repo-two']);
});

test('bootstrap, association, lifecycle proof, and direct provisioner enforce multi-repo scope', async () => {
  const allowed = multiRepoList();
  const event = {
    repo_owner: 'personal', repo_name: 'repo-two', run_id: '22', job_id: '33', run_attempt: '1',
    labels: ['self-hosted', 'gcp-runner'],
  };
  const alloc = identity(event);
  const now = 1700000000000;
  const token = '22222222-2222-4222-8222-222222222222';
  const entry = {
    name: alloc.name, token, state: 'active', zone: 'us-central1-a', project: PROJECT,
    instanceId: '54321', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: false,
  };
  const firestore = fakeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [alloc.key]: entry }) },
    [`job_provisioning/${alloc.key}`]: { done: false, state: 'pending', event: JSON.stringify(event) },
  });

  // Bootstrap store + broker forward repositoryOwner/repositoryName to mintJit
  const store = createAllocationBootstrapStore({
    firestore, project: PROJECT, zone: 'us-central1-a',
    repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: allowed,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    registeredLabels: LABELS, routingLabel: 'gcp-runner', clock: () => now,
  });
  let mintedFor = null;
  const broker = createAllocationBootstrapBroker({
    store, jitProviderLifetimeQualified: true, clock: () => now,
    newClaimId: () => '33333333-3333-4333-8333-333333333333',
    verifyIdentity: async () => ({
      project: PROJECT, zone: 'us-central1-a', name: alloc.name, instanceId: '54321',
      incarnation: '2026-01-01T00:00:00.000Z', serviceAccountEmail: WORKER_SA,
      serviceAccountUniqueId: WORKER_UID, checkedAtMs: now, expiresAtMs: now + 60000,
    }),
    github: {
      async mintJit(input) {
        mintedFor = `${input.repositoryOwner}/${input.repositoryName}`;
        return {
          encodedJitConfig: 'QUJD', runnerId: 77, runnerName: input.runnerName,
          releaseBeforeMs: now + 30000, providerExpiresAtMs: now + 60000,
        };
      },
    },
  });
  const ex = await broker.exchange({
    allocationKey: alloc.key, reservationToken: token,
    repositoryOwner: 'personal', repositoryName: 'repo-two',
    runId: '22', jobId: '33', attempt: '1', instanceId: '54321',
  }, 'assertion');
  assert.equal(ex.ok, true);
  assert.equal(mintedFor, 'personal/repo-two');

  // Actual job association accepts personal/repo-two and completes terminalProof
  const assoc = createActualJobAssociation({
    firestore, repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: allowed, clock: () => now,
  });
  const obs = await assoc.observe({
    ...event, action: 'completed', verifiedWebhook: true, runner_id: 77, runner_name: alloc.name,
  });
  assert.equal(obs.status, 'completed');
  const poolAfter = JSON.parse(firestore.docs.get('provisioning_pools/global').entries);
  const jobAfter = firestore.docs.get(`job_provisioning/${alloc.key}`);
  assert.equal(terminalProof({ key: alloc.key, entry: poolAfter[alloc.key], job: jobAfter }, 'org-one', 'repo-one', allowed), true);
  // Single-repo default rejects personal/repo-two
  assert.equal(terminalProof({ key: alloc.key, entry: poolAfter[alloc.key], job: jobAfter }, 'org-one', 'repo-one'), false);

  // Direct provisioner accepts personal/repo-two and rejects stranger/other
  const provDb = fakeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [alloc.key]: { ...entry, state: 'submitting' } }) },
    [`job_provisioning/${alloc.key}`]: { done: false, state: 'pending', event: JSON.stringify(event) },
  });
  const prov = createDirectProvisioner({
    firestore: provDb,
    project: PROJECT,
    instanceTemplateName: 'tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'org-one',
    repositoryName: 'repo-one',
    allowedRepositories: allowed,
    authenticate: async () => ({ verified: true }),
    clock: () => now,
    instanceTemplates: {
      get: async () => [{
        selfLink: `projects/${PROJECT}/global/instanceTemplates/tpl`,
        properties: {
          serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
          networkInterfaces: [{ subnetwork: `projects/${PROJECT}/regions/us-central1/subnetworks/sub` }],
          scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE' },
          disks: [{ boot: true, autoDelete: true }],
          metadata: { items: [{ key: 'runner-count', value: '1' }, { key: 'worker-profile', value: 'trusted-private-one-job' }] },
        },
      }],
    },
    compute: {
      insert: async () => [{ name: 'op-1' }],
      get: async () => [{
        name: alloc.name, status: 'RUNNING', id: '54321', creationTimestamp: '2026-01-01T00:00:00.000Z',
        networkInterfaces: [{ subnetwork: `projects/${PROJECT}/regions/us-central1/subnetworks/sub` }],
        serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
        metadata: { items: [{ key: 'allocation-key', value: alloc.key }, { key: 'reservation-token', value: token }] },
      }],
    },
  });
  const rReject = fakeRes();
  await prov.handle({
    method: 'POST',
    body: {
      allocationKey: alloc.key, token, name: alloc.name, zone: 'us-central1-a', project: PROJECT,
      repoOwner: 'stranger', repoName: 'other', runId: '22', jobId: '33', runAttempt: '1',
      runnersPerVm: 1, bootstrapExpiresAtMs: now + 600000, attempt: '1',
    },
  }, rReject);
  assert.equal(rReject.statusCode, 400);

  const rOk = fakeRes();
  await prov.handle({
    method: 'POST',
    body: {
      allocationKey: alloc.key, token, name: alloc.name, zone: 'us-central1-a', project: PROJECT,
      repoOwner: 'personal', repoName: 'repo-two', runId: '22', jobId: '33', runAttempt: '1',
      runnersPerVm: 1, bootstrapExpiresAtMs: now + 600000, attempt: '1',
    },
  }, rOk);
  assert.equal(rOk.statusCode, 200);
});

test('webhook stays available for primary repo when a secondary secret fetch fails, and fails closed when all fail', async () => {
  const secretValues = { [SECRET_PRIMARY]: 'primary-secret-value-123456' };
  const firestore = fakeFirestore({ 'provisioning_pools/global': { entries: '{}' } });
  const env = baseEnv({ ALLOWED_REPOS_JSON: JSON.stringify(multiRepoList()) });
  let failAll = false;
  const runtime = createWebhookRuntime({
    environment: env,
    clients: {
      firestore,
      authClient: { getIdToken: async () => 'synthetic-oidc-token' },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ operationName: 'op-1' }) }),
      compute: { aggregatedListAsync: async function* () {}, get: async () => { const e = new Error('nf'); e.code = 5; throw e; } },
      secretManager: {
        accessSecretVersion: async ({ name }) => {
          if (failAll || name === SECRET_SECONDARY) throw new Error('secret-manager-unavailable');
          return [{ payload: { data: Buffer.from(secretValues[name]) } }];
        },
      },
      verifyPrivateRepository: async () => true,
    },
  });

  // Secondary secret outage must not deny primary-repo webhooks (still HMAC-first).
  const primaryPayload = Buffer.from(JSON.stringify({
    action: 'queued',
    repository: { id: 333333, private: true, owner: { login: 'org-one' }, name: 'repo-one' },
    workflow_job: { id: 101, run_id: 201, run_attempt: 1, labels: ['self-hosted', 'linux', 'x64', 'gcp-runner'], head_branch: 'main' },
  }));
  const resPrimary = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: primaryPayload,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-sec-outage', 'x-hub-signature-256': sign(primaryPayload, secretValues[SECRET_PRIMARY]) },
  }, resPrimary);
  assert.notEqual(resPrimary.statusCode, 401);
  assert.notEqual(resPrimary.statusCode, 500);

  // If zero secrets load, fail closed with 500.
  failAll = true;
  const resAllDown = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: primaryPayload,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-all-down', 'x-hub-signature-256': sign(primaryPayload, secretValues[SECRET_PRIMARY]) },
  }, resAllDown);
  assert.equal(resAllDown.statusCode, 500);
});

test('broker rejects mintJit when claimed allocation omits repositoryOwner/repositoryName', async () => {
  const now = 1700000000000;
  let mintCalled = false;
  const store = {
    readBootstrapAllocation: async () => ({ allocationKey: 'a'.repeat(64) }),
    claimBootstrap: async () => ({
      allocationKey: 'a'.repeat(64), instanceId: '54321', incarnation: '2026-01-01T00:00:00.000Z',
      name: 'runner-1', registeredLabels: LABELS, bootstrapExpiresAtMs: now + 60000, claimedAtMs: now,
    }),
    recordBootstrapMintEvidence: async () => {},
    commitBootstrapReceipt: async () => { throw new Error('should not commit'); },
  };
  const broker = createAllocationBootstrapBroker({
    store, jitProviderLifetimeQualified: true, clock: () => now,
    verifyIdentity: async () => ({ instanceId: '54321' }),
    github: { async mintJit() { mintCalled = true; throw new Error('should not mint'); } },
  });
  const res = await broker.exchange({
    allocationKey: 'a'.repeat(64), reservationToken: '22222222-2222-4222-8222-222222222222',
    repositoryOwner: 'personal', repositoryName: 'repo-two',
    runId: '1', jobId: '2', attempt: '1', instanceId: '54321',
  }, 'assertion');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'BOOTSTRAP_BINDING_REJECTED');
  assert.equal(mintCalled, false);
});

test('recovery rejects mismatched entry repoOwner/repoName and coordinator supports legacy entries lacking them', async () => {
  const { createAllocationRecovery } = require('../cloud-functions/webhook-handler/recovery/allocation-recovery');
  const eventA = { repo_owner: 'org-one', repo_name: 'repo-one', run_id: 1, job_id: 100, run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const eventB = { repo_owner: 'personal', repo_name: 'repo-two', run_id: 2, job_id: 200, run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const idA = identity(eventA);
  const now = 1700000000000;

  // Recovery mismatch between entry.repoOwner/repoName and event.repo_owner/repo_name fails closed.
  const recDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: {
          name: idA.name, token: '11111111-1111-4111-8111-111111111111',
          state: 'pending', zone: 'us-central1-a', project: PROJECT,
          repoOwner: 'personal', repoName: 'repo-two',
        },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'pending', event: JSON.stringify(eventA) },
  });
  const recovery = createAllocationRecovery({
    firestore: recDb,
    compute: { get: async () => { const e = new Error('nf'); e.code = 5; throw e; } },
    cloudBuild: { getBuild: async () => [] },
    project: PROJECT, zone: 'us-central1-a',
    repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: multiRepoList(),
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, bootstrapTTLms: 600000, registeredLabels: LABELS, routingLabel: 'gcp-runner',
    clock: () => now,
  });
  const recRes = await recovery.hydrateAllocation(idA.key);
  assert.equal(recRes.status, 'preserved');
  assert.equal(recRes.reason, 'binding-or-state-unverified');

  // In single-repo mode, a legacy untagged multi-runner anchor remains eligible for same-repo warm reuse.
  const legacyDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
          slotIndex: 0, runnersPerVm: 4, runnerName: `${idA.name}-s0`,
          token: '11111111-1111-4111-8111-111111111111',
          state: 'active', zone: 'us-central1-a', project: PROJECT,
          instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: true,
        },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
  });
  const builds = [];
  const makeCoord = (db, extra = {}) => coordinator({
    firestore: db, project: PROJECT, zone: 'us-central1-a', limit: 2, runnersPerVm: 4,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, clock: () => now,
    cloudBuild: { createBuild: async () => [], getBuild: async () => [] },
    compute: {
      aggregatedListAsync: async function* () {
        yield ['zones/us-central1-a', { instances: [{ name: idA.name, id: '98765', creationTimestamp: '2026-01-01T00:00:00.000Z', status: 'RUNNING' }] }];
      },
      get: async () => { const e = new Error('nf'); e.code = 5; throw e; },
    },
    createBuild: async ev => { builds.push(`${ev.repo_owner}/${ev.repo_name}`); return { metadata: { build: { id: 'b-new' } } }; },
    ...extra,
  });
  const eventA2 = { repo_owner: 'org-one', repo_name: 'repo-one', run_id: 1, job_id: 101, run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  assert.equal(await makeCoord(legacyDb).provision(eventA2), 'active');
  assert.deepEqual(builds, []);
  const legacyReused = JSON.parse(legacyDb.docs.get('provisioning_pools/global').entries)[identity(eventA2).key];
  assert.equal(legacyReused.reusedVm, true);
  assert.equal(legacyReused.hostAllocationKey, idA.key);

  // In multi-repo mode, untagged legacy anchors fail closed and launch a fresh VM.
  const multiUntaggedDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
          slotIndex: 0, runnersPerVm: 4, runnerName: `${idA.name}-s0`,
          token: '11111111-1111-4111-8111-111111111111',
          state: 'active', zone: 'us-central1-a', project: PROJECT,
          instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: true,
        },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
  });
  const allowed = multiRepoList();
  assert.equal(await makeCoord(multiUntaggedDb, { allowedRepositories: allowed }).provision(eventB), 'pending');
  assert.deepEqual(builds, ['personal/repo-two']);

  // Partial repo field or missing tenant IDs also fail closed in multi-repo mode.
  const partialDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
          repoOwner: 'org-one',
          slotIndex: 0, runnersPerVm: 4, runnerName: `${idA.name}-s0`,
          token: '11111111-1111-4111-8111-111111111111',
          state: 'active', zone: 'us-central1-a', project: PROJECT,
          instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: true,
        },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
  });
  builds.length = 0;
  assert.equal(await makeCoord(partialDb, { allowedRepositories: allowed }).provision(eventA2), 'pending');
  assert.deepEqual(builds, ['org-one/repo-one']);

  // Same-repo + same-installation packs and stamps full tenant affinity fields;
  // mismatched installationId/appId/repositoryId fails closed and launches a fresh VM.
  const sameTenantDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
          repoOwner: 'org-one', repoName: 'repo-one',
          repositoryId: 333333, appId: 111111, installationId: 222222,
          slotIndex: 0, runnersPerVm: 4, runnerName: `${idA.name}-s0`,
          token: '11111111-1111-4111-8111-111111111111',
          state: 'active', zone: 'us-central1-a', project: PROJECT,
          instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: true,
        },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
  });
  builds.length = 0;
  assert.equal(await makeCoord(sameTenantDb, { allowedRepositories: allowed }).provision(eventA2), 'active');
  assert.deepEqual(builds, []);
  const packedEntry = JSON.parse(sameTenantDb.docs.get('provisioning_pools/global').entries)[identity(eventA2).key];
  assert.equal(packedEntry.repoOwner, 'org-one');
  assert.equal(packedEntry.repoName, 'repo-one');
  assert.equal(packedEntry.repositoryId, 333333);
  assert.equal(packedEntry.appId, 111111);
  assert.equal(packedEntry.installationId, 222222);

  for (const fieldPatch of [{ installationId: 999999 }, { appId: 999999 }, { repositoryId: 999999 }]) {
    const driftDb = fakeFirestore({
      'provisioning_pools/global': {
        entries: JSON.stringify({
          [idA.key]: {
            name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
            repoOwner: 'org-one', repoName: 'repo-one',
            repositoryId: 333333, appId: 111111, installationId: 222222,
            ...fieldPatch,
            slotIndex: 0, runnersPerVm: 4, runnerName: `${idA.name}-s0`,
            token: '11111111-1111-4111-8111-111111111111',
            state: 'active', zone: 'us-central1-a', project: PROJECT,
            instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
            workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
            brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: true,
          },
        }),
      },
      [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
    });
    builds.length = 0;
    assert.equal(await makeCoord(driftDb, { allowedRepositories: allowed }).provision(eventA2), 'pending');
    assert.deepEqual(builds, ['org-one/repo-one']);
  }

  // Asymmetric tenant field (entry has appId, target lacks appId) and missing tenant fields in multi-repo mode fail closed.
  const missingIdDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
          repoOwner: 'org-one', repoName: 'repo-one',
          slotIndex: 0, runnersPerVm: 4, runnerName: `${idA.name}-s0`,
          token: '11111111-1111-4111-8111-111111111111',
          state: 'active', zone: 'us-central1-a', project: PROJECT,
          instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: true,
        },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
  });
  builds.length = 0;
  assert.equal(await makeCoord(missingIdDb, { allowedRepositories: allowed }).provision(eventA2), 'pending');
  assert.deepEqual(builds, ['org-one/repo-one']);

  const asymDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
          repoOwner: 'org-one', repoName: 'repo-one',
          appId: 111111,
          slotIndex: 0, runnersPerVm: 4, runnerName: `${idA.name}-s0`,
          token: '11111111-1111-4111-8111-111111111111',
          state: 'active', zone: 'us-central1-a', project: PROJECT,
          instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000, creationStarted: true,
        },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
  });
  builds.length = 0;
  assert.equal(await makeCoord(asymDb).provision(eventA2), 'pending');
  assert.deepEqual(builds, ['org-one/repo-one']);
});

test('lifecycle dispatcher and retirement controller fail closed when multi-repo event is missing or malformed', async () => {
  const { createLifecycleDispatcher } = require('../cloud-functions/cleanup-function/lifecycle-dispatcher');
  const { createRetirementController } = require('../cloud-functions/cleanup-function/retirement-controller');
  const key = 'b'.repeat(64);
  const token = '44444444-4444-4444-8444-444444444444';
  const claimId = '55555555-5555-4555-8555-555555555555';
  const now = 1700000000000;
  const bound = {
    key, token, name: 'runner-miss', zone: 'us-central1-a', project: PROJECT,
    instanceId: '12345', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
    claimId, runnerId: 77, runnerName: 'runner-miss', labels: LABELS,
  };
  const entry = {
    ...bound,
    bootstrap: { version: 1, state: 'issued', claimId, runnerId: 77, runnerName: 'runner-miss', runnerLabels: LABELS, expiresAtMs: now + 60000 },
    runnerIdentity: { id: 77, name: 'runner-miss', labels: LABELS },
    lifecycle: { drain: { version: 1, state: 'requested', sideEffectsEnabled: false, binding: bound, actualCompletion: 'done' } },
  };
  const firestore = fakeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [key]: entry }) },
    [`job_provisioning/${key}`]: {
      done: true, state: 'completed', event: '{not-json',
      bootstrap: JSON.stringify(entry.bootstrap),
      lifecycle: JSON.stringify(entry.lifecycle),
      actualCompletion: 'done',
    },
  });
  let listCalled = 0;
  const runnerAdapter = {
    listRunnerPage: async () => { listCalled++; return { total_count: 0, runners: [] }; },
    inspectOwnedRunner: async () => ({ status: 'absent' }),
    deregisterOwnedRunner: async () => ({ status: 'absent' }),
  };
  const compute = {
    get: async () => [{
      id: '12345', name: 'runner-miss', status: 'RUNNING', creationTimestamp: '2026-01-01T00:00:00.000Z',
      zone: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/us-central1-a`,
      selfLink: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/us-central1-a/instances/runner-miss`,
      labels: { purpose: 'github-runner' },
      metadata: { items: [{ key: 'allocation-key', value: key }, { key: 'reservation-token', value: token }] },
    }],
    stop: async () => {},
    delete: async () => {},
  };
  const allowed = multiRepoList();
  const dispatcher = createLifecycleDispatcher({
    firestore, compute, runnerAdapter, workerControl: async () => {},
    projectId: PROJECT, repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: allowed,
    dispatchEnabled: true, workerDrainQualified: true, workerStopQualified: true, approvedQuiescence: true,
    clock: () => now,
  });
  const req = {
    key, token, name: 'runner-miss', zone: 'us-central1-a', project: PROJECT,
    instanceId: '12345', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
    claimId, phase: 'drain',
  };
  const dRes = await dispatcher.dispatchIntent(req);
  assert.equal(dRes.status, 'preserved');
  assert.equal(listCalled, 0);

  const retirement = createRetirementController({
    firestore, compute, runnerAdapter,
    projectId: PROJECT, repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: allowed,
    approvedQuiescence: true, workerStopQualified: true,
  });
  const rRes = await retirement.retireAllocation(req);
  assert.equal(rRes.status, 'preserved');
  assert.equal(listCalled, 0);
});

test('bootstrap store enforces multi-repo and per-installation VM tenant affinity', async () => {
  const allowed = multiRepoList();
  const eventA = { repo_owner: 'org-one', repo_name: 'repo-one', run_id: '1', job_id: '100', run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const eventA2 = { repo_owner: 'org-one', repo_name: 'repo-one', run_id: '1', job_id: '101', run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const eventB = { repo_owner: 'personal', repo_name: 'repo-two', run_id: '2', job_id: '200', run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const idA = identity(eventA);
  const idA2 = identity(eventA2);
  const idB = identity(eventB);
  const now = 1700000000000;
  const tokA = '11111111-1111-4111-8111-111111111111';
  const tokB = '22222222-2222-4222-8222-222222222222';
  const common = {
    name: idA.name, vmName: idA.name, hostAllocationKey: idA.key,
    runnersPerVm: 4, state: 'active', zone: 'us-central1-a', project: PROJECT,
    instanceId: '98765', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 600000,
  };
  const makeStore = db => createAllocationBootstrapStore({
    firestore: db, project: PROJECT, zone: 'us-central1-a',
    repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: allowed,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    registeredLabels: LABELS, routingLabel: 'gcp-runner', clock: () => now,
  });

  // 1. Valid same-repo, same-installation pair succeeds for readSlotAssignment and readBootstrapAllocation.
  const okDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: { ...common, slotIndex: 0, token: tokA, repoOwner: 'org-one', repoName: 'repo-one', repositoryId: 333333, appId: 111111, installationId: 222222 },
        [idA2.key]: { ...common, slotIndex: 1, token: tokB, reusedVm: true, repoOwner: 'org-one', repoName: 'repo-one', repositoryId: 333333, appId: 111111, installationId: 222222 },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
    [`job_provisioning/${idA2.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA2) },
  });
  const okStore = makeStore(okDb);
  const slotOk = await okStore.readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 });
  assert.equal(slotOk.allocationKey, idA2.key);
  const readOk = await okStore.readBootstrapAllocation({
    allocationKey: idA2.key, reservationToken: tokB, repositoryOwner: 'org-one', repositoryName: 'repo-one',
    runId: '1', jobId: '101', attempt: '1', instanceId: '98765', slotIndex: 1,
  });
  assert.equal(readOk.allocationKey, idA2.key);

  // 2. Cross-repo sibling on the same VM is rejected in both readSlotAssignment and claimBootstrap.
  const crossDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA.key]: { ...common, slotIndex: 0, token: tokA, repoOwner: 'org-one', repoName: 'repo-one', repositoryId: 333333, appId: 111111, installationId: 222222 },
        [idB.key]: { ...common, slotIndex: 1, token: tokB, reusedVm: true, repoOwner: 'personal', repoName: 'repo-two', repositoryId: 444444, appId: 555555, installationId: 666666 },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
    [`job_provisioning/${idB.key}`]: { done: false, state: 'active', event: JSON.stringify(eventB) },
  });
  const crossStore = makeStore(crossDb);
  assert.equal(await crossStore.readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 }), null);
  await assert.rejects(() => crossStore.claimBootstrap({
    allocationKey: idB.key, reservationToken: tokB, repositoryOwner: 'personal', repositoryName: 'repo-two',
    runId: '2', jobId: '200', attempt: '1', instanceId: '98765', slotIndex: 1,
  }, {
    project: PROJECT, zone: 'us-central1-a', name: idA.name, instanceId: '98765',
    incarnation: '2026-01-01T00:00:00.000Z', serviceAccountEmail: WORKER_SA,
    serviceAccountUniqueId: WORKER_UID, checkedAtMs: now, expiresAtMs: now + 60000,
  }, '33333333-3333-4333-8333-333333333333'), { code: 'BOOTSTRAP_BINDING_REJECTED' });

  // 3. Mismatched hostAllocationKey job doc repo, missing host doc, untagged entry, and mismatched installationId all reject.
  const badHostDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA2.key]: { ...common, slotIndex: 1, token: tokB, reusedVm: true, repoOwner: 'org-one', repoName: 'repo-one', repositoryId: 333333, appId: 111111, installationId: 222222 },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventB) },
    [`job_provisioning/${idA2.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA2) },
  });
  assert.equal(await makeStore(badHostDb).readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 }), null);

  const missingHostDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA2.key]: { ...common, slotIndex: 1, token: tokB, reusedVm: true, repoOwner: 'org-one', repoName: 'repo-one', repositoryId: 333333, appId: 111111, installationId: 222222 },
      }),
    },
    [`job_provisioning/${idA2.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA2) },
  });
  assert.equal(await makeStore(missingHostDb).readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 }), null);

  const corruptHostDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA2.key]: { ...common, slotIndex: 1, token: tokB, reusedVm: true, repoOwner: 'org-one', repoName: 'repo-one', repositoryId: 333333, appId: 111111, installationId: 222222 },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: '{bad-json' },
    [`job_provisioning/${idA2.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA2) },
  });
  assert.equal(await makeStore(corruptHostDb).readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 }), null);

  const untaggedDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA2.key]: { ...common, slotIndex: 1, token: tokB, reusedVm: true },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
    [`job_provisioning/${idA2.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA2) },
  });
  assert.equal(await makeStore(untaggedDb).readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 }), null);

  const wrongInstallDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA2.key]: { ...common, slotIndex: 1, token: tokB, reusedVm: true, repoOwner: 'org-one', repoName: 'repo-one', repositoryId: 333333, appId: 111111, installationId: 999999 },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
    [`job_provisioning/${idA2.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA2) },
  });
  assert.equal(await makeStore(wrongInstallDb).readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 }), null);

  const missingInstallDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idA2.key]: { ...common, slotIndex: 1, token: tokB, reusedVm: true, repoOwner: 'org-one', repoName: 'repo-one', repositoryId: 333333, appId: 111111 },
      }),
    },
    [`job_provisioning/${idA.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA) },
    [`job_provisioning/${idA2.key}`]: { done: false, state: 'active', event: JSON.stringify(eventA2) },
  });
  assert.equal(await makeStore(missingInstallDb).readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 }), null);

  // Single-repo scope with defined tenant IDs also fails closed when entry omits installationId.
  const singleStore = createAllocationBootstrapStore({
    firestore: missingInstallDb, project: PROJECT, zone: 'us-central1-a',
    repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: [allowed[0]],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    registeredLabels: LABELS, routingLabel: 'gcp-runner', clock: () => now,
  });
  assert.equal(await singleStore.readSlotAssignment({ vmName: idA.name, instanceId: '98765', slotIndex: 1 }), null);
});

test('recovery, retirement, and lifecycle dispatcher reject reused multi-runner VMs with mismatched repo metadata or tenant IDs', async () => {
  const { createAllocationRecovery } = require('../cloud-functions/webhook-handler/recovery/allocation-recovery');
  const { createLifecycleDispatcher } = require('../cloud-functions/cleanup-function/lifecycle-dispatcher');
  const { createRetirementController } = require('../cloud-functions/cleanup-function/retirement-controller');
  const allowed = multiRepoList();
  const eventA = { repo_owner: 'org-one', repo_name: 'repo-one', run_id: '1', job_id: '100', run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const eventB = { repo_owner: 'personal', repo_name: 'repo-two', run_id: '2', job_id: '200', run_attempt: '1', labels: ['self-hosted', 'gcp-runner'] };
  const idA = identity(eventA);
  const idB = identity(eventB);
  const now = 1700000000000;
  const tokB = '66666666-6666-4666-8666-666666666666';
  const claimId = '77777777-7777-4777-8777-777777777777';
  const runnerName = `${idA.name}-s1`;
  const zoneLink = `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/us-central1-a`;

  const mismatchedVm = () => [{
    id: '12345', name: idA.name, status: 'RUNNING', creationTimestamp: '2026-01-01T00:00:00.000Z',
    zone: zoneLink, selfLink: `${zoneLink}/instances/${idA.name}`,
    labels: { purpose: 'github-runner' },
    scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE', automaticRestart: false },
    serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
    networkInterfaces: [{ networkIP: '10.0.0.2', network: 'net', subnetwork: 'sub' }],
    metadata: {
      items: [
        { key: 'allocation-key', value: idA.key },
        { key: 'vm-id', value: idA.name },
        { key: 'worker-profile', value: 'trusted-private-multi-runner' },
        { key: 'runner-count', value: '4' },
        { key: 'repo-owner', value: 'org-one' },
        { key: 'repo-name', value: 'repo-one' },
        { key: 'bootstrap-expires-at-ms', value: String(now + 600000) },
      ],
    },
  }];

  // 1. Recovery rejects mismatched tenant IDs and reused VM with wrong repo-owner/repo-name metadata.
  const recIdDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idB.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key, reusedVm: true,
          slotIndex: 1, runnersPerVm: 4, runnerName, token: tokB,
          repoOwner: 'personal', repoName: 'repo-two', installationId: 999999,
          state: 'pending', zone: 'us-central1-a', project: PROJECT,
        },
      }),
    },
    [`job_provisioning/${idB.key}`]: { done: false, state: 'pending', event: JSON.stringify(eventB) },
  });
  const recId = createAllocationRecovery({
    firestore: recIdDb, compute: { get: mismatchedVm }, cloudBuild: { getBuild: async () => [] },
    project: PROJECT, zone: 'us-central1-a', repositoryOwner: 'org-one', repositoryName: 'repo-one',
    allowedRepositories: allowed, workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, bootstrapTTLms: 600000, registeredLabels: LABELS, routingLabel: 'gcp-runner', clock: () => now,
  });
  assert.deepEqual(await recId.hydrateAllocation(idB.key), { status: 'preserved', reason: 'binding-or-state-unverified' });

  // Missing tenant ID in multi-repo mode also fails closed.
  const recMissingIdDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idB.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key, reusedVm: true,
          slotIndex: 1, runnersPerVm: 4, runnerName, token: tokB,
          repoOwner: 'personal', repoName: 'repo-two',
          state: 'pending', zone: 'us-central1-a', project: PROJECT,
          bootstrapExpiresAtMs: now + 600000,
        },
      }),
    },
    [`job_provisioning/${idB.key}`]: { done: false, state: 'pending', event: JSON.stringify(eventB) },
  });
  const recMissingId = createAllocationRecovery({
    firestore: recMissingIdDb, compute: { get: mismatchedVm }, cloudBuild: { getBuild: async () => [] },
    project: PROJECT, zone: 'us-central1-a', repositoryOwner: 'org-one', repositoryName: 'repo-one',
    allowedRepositories: allowed, workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, bootstrapTTLms: 600000, registeredLabels: LABELS, routingLabel: 'gcp-runner', clock: () => now,
  });
  assert.deepEqual(await recMissingId.hydrateAllocation(idB.key), { status: 'preserved', reason: 'binding-or-state-unverified' });

  const recMetaDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idB.key]: {
          name: idA.name, vmName: idA.name, hostAllocationKey: idA.key, reusedVm: true,
          slotIndex: 1, runnersPerVm: 4, runnerName, token: tokB,
          repoOwner: 'personal', repoName: 'repo-two',
          repositoryId: 444444, appId: 555555, installationId: 666666,
          state: 'pending', zone: 'us-central1-a', project: PROJECT,
          bootstrapExpiresAtMs: now + 600000,
        },
      }),
    },
    [`job_provisioning/${idB.key}`]: { done: false, state: 'pending', event: JSON.stringify(eventB) },
  });
  const recMeta = createAllocationRecovery({
    firestore: recMetaDb, compute: { get: mismatchedVm }, cloudBuild: { getBuild: async () => [] },
    project: PROJECT, zone: 'us-central1-a', repositoryOwner: 'org-one', repositoryName: 'repo-one',
    allowedRepositories: allowed, workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, bootstrapTTLms: 600000, registeredLabels: LABELS, routingLabel: 'gcp-runner', clock: () => now,
  });
  assert.deepEqual(await recMeta.hydrateAllocation(idB.key), { status: 'preserved', reason: 'binding-or-state-unverified' });

  // 2. Retirement and lifecycle dispatcher reject reused multi-runner VM whose metadata repo disagrees.
  const bound = {
    key: idB.key, token: tokB, name: idA.name, zone: 'us-central1-a', project: PROJECT,
    instanceId: '12345', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
    claimId, runnerId: 88, runnerName, labels: LABELS,
  };
  const bootstrap = { version: 1, state: 'issued', claimId, runnerId: 88, runnerName, runnerLabels: LABELS, expiresAtMs: now + 60000 };
  const completion = {
    verifiedWebhook: true, runnerId: 88, runnerName, jobId: '200', runId: '2', runAttempt: '1',
    repositoryOwner: 'personal', repositoryName: 'repo-two',
  };
  const lifecycle = {
    drain: { version: 1, state: 'requested', sideEffectsEnabled: false, binding: bound, actualCompletion: JSON.stringify(completion) },
  };
  const lifeDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idB.key]: {
          ...bound, vmName: idA.name, hostAllocationKey: idA.key, reusedVm: true,
          slotIndex: 1, runnersPerVm: 4, runnerName,
          repoOwner: 'personal', repoName: 'repo-two',
          state: 'active', demandDone: true, bootstrap, runnerIdentity: { id: 88, name: runnerName, labels: LABELS },
          lifecycle,
        },
      }),
    },
    [`job_provisioning/${idB.key}`]: {
      done: true, state: 'completed', event: JSON.stringify(eventB),
      bootstrap: JSON.stringify(bootstrap), completion: JSON.stringify(completion),
      lifecycle: JSON.stringify(lifecycle),
    },
  });
  let listCalls = 0;
  const runnerAdapter = {
    listRunnerPage: async () => { listCalls++; return { total_count: 0, runners: [] }; },
    inspectOwnedRunner: async () => ({ status: 'absent' }),
    deregisterOwnedRunner: async () => ({ status: 'absent' }),
  };
  const req = {
    key: idB.key, token: tokB, name: idA.name, zone: 'us-central1-a', project: PROJECT,
    instanceId: '12345', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z', claimId,
  };
  const dispatcher = createLifecycleDispatcher({
    firestore: lifeDb, compute: { get: mismatchedVm }, runnerAdapter, workerControl: async () => {},
    projectId: PROJECT, repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: allowed,
    dispatchEnabled: true, workerDrainQualified: true, workerStopQualified: true, approvedQuiescence: true, clock: () => now,
  });
  const dRes = await dispatcher.dispatchIntent({ ...req, phase: 'drain' });
  assert.equal(dRes.status, 'preserved');
  assert.equal(listCalls, 0);

  const retirement = createRetirementController({
    firestore: lifeDb, compute: { get: mismatchedVm, stop: async () => {}, delete: async () => {} }, runnerAdapter,
    projectId: PROJECT, repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: allowed,
    approvedQuiescence: true, workerStopQualified: true,
  });
  const rRes = await retirement.requestDrain(req);
  assert.equal(rRes.status, 'preserved');
  assert.equal(rRes.reason, 'instance_changed_or_starting');
  assert.equal(listCalls, 0);

  // Positive regression: matching reused multi-runner VM metadata succeeds in requestDrain.
  const lifeOkDb = fakeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [idB.key]: {
          ...bound, vmName: idA.name, hostAllocationKey: idA.key, reusedVm: true,
          slotIndex: 1, runnersPerVm: 4, runnerName,
          repoOwner: 'personal', repoName: 'repo-two',
          state: 'active', demandDone: true, bootstrap, runnerIdentity: { id: 88, name: runnerName, labels: LABELS },
        },
      }),
    },
    [`job_provisioning/${idB.key}`]: {
      done: true, state: 'completed', event: JSON.stringify(eventB),
      bootstrap: JSON.stringify(bootstrap), completion: JSON.stringify(completion),
    },
  });
  const matchingVm = () => {
    const [vm] = mismatchedVm();
    vm.metadata.items = vm.metadata.items.map(item =>
      item.key === 'repo-owner' ? { key: 'repo-owner', value: 'personal' }
        : item.key === 'repo-name' ? { key: 'repo-name', value: 'repo-two' }
          : item);
    return [vm];
  };
  const retirementOk = createRetirementController({
    firestore: lifeOkDb, compute: { get: matchingVm, stop: async () => {}, delete: async () => {} }, runnerAdapter,
    projectId: PROJECT, repositoryOwner: 'org-one', repositoryName: 'repo-one', allowedRepositories: allowed,
    approvedQuiescence: true, workerStopQualified: true,
  });
  const rOk = await retirementOk.requestDrain(req);
  assert.deepEqual(rOk, { status: 'intent_recorded', phase: 'drain', sideEffectsEnabled: false });
  assert.equal(listCalls, 1);
});

test('webhook-runtime and infrastructure-config enforce per-repository allowedProfiles ACLs', async () => {
  const fastProfile = {
    name: 'fast',
    instanceTemplateName: 'runner-fast-tpl',
    routingLabel: 'gcp-fast',
    requiredRunnerLabels: ['self-hosted', 'gcp-fast'],
    registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
    maxRunnerVms: 2,
    runnersPerVm: 2,
    zones: ['us-central1-a'],
    architecture: 'x64',
  };
  const heavyProfile = {
    name: 'heavy',
    instanceTemplateName: 'runner-heavy-tpl',
    routingLabel: 'gcp-heavy',
    requiredRunnerLabels: ['self-hosted', 'gcp-heavy'],
    registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-heavy'],
    maxRunnerVms: 2,
    runnersPerVm: 1,
    zones: ['us-central1-a'],
    architecture: 'x64',
  };
  const reposWithAcl = [
    { ...multiRepoList()[0], allowedProfiles: ['default', 'fast'] },
    { ...multiRepoList()[1], allowedProfiles: ['fast'] },
    { ...multiRepoList()[2] },
  ];
  const env = baseEnv({
    PROVISIONING_TRANSPORT: 'cloud_run_direct',
    PROVISIONER_URL: `https://us-central1-${PROJECT}.cloudfunctions.net/runner-provisioner`,
    ALLOWED_REPOS_JSON: JSON.stringify(reposWithAcl),
    RUNNER_PROFILES_JSON: JSON.stringify([fastProfile, heavyProfile]),
  });
  const cfg = readInfrastructureConfiguration(env);
  validateConfiguration(env, cfg);

  // Unknown profile referenced in allowedProfiles fails fast at startup validation.
  const badAclEnv = baseEnv({
    PROVISIONING_TRANSPORT: 'cloud_run_direct',
    PROVISIONER_URL: `https://us-central1-${PROJECT}.cloudfunctions.net/runner-provisioner`,
    ALLOWED_REPOS_JSON: JSON.stringify([{ ...multiRepoList()[0], allowedProfiles: ['unknown'] }]),
    RUNNER_PROFILES_JSON: JSON.stringify([fastProfile]),
  });
  assert.throws(
    () => validateConfiguration(badAclEnv, readInfrastructureConfiguration(badAclEnv)),
    /Invalid allowedProfiles entry 'unknown'/
  );

  // Multi-profile admission enforces allowedProfiles before Firestore reservation.
  const secretValues = {
    [SECRET_PRIMARY]: 'primary-secret-value-123456',
    [SECRET_SECONDARY]: 'secondary-secret-value-987654',
  };
  const firestore = fakeFirestore();
  const runtime = createWebhookRuntime({
    environment: env,
    clients: {
      firestore,
      cloudBuild: { createBuild: async () => [], getBuild: async () => [] },
      compute: { aggregatedListAsync: async function* () {}, get: async () => { const e = new Error('nf'); e.code = 5; throw e; } },
      secretManager: { accessSecretVersion: async ({ name }) => [{ payload: { data: Buffer.from(secretValues[name]) } }] },
      verifyPrivateRepository: async () => true,
    },
  });

  // personal/repo-two allows only 'fast'.
  assert.equal(runtime.eligible({ repo_owner: 'personal', repo_name: 'repo-two', labels: ['self-hosted', 'gcp-fast'] }), true);
  assert.equal(runtime.eligible({ repo_owner: 'personal', repo_name: 'repo-two', labels: ['self-hosted', 'gcp-runner'] }), false);
  assert.equal(runtime.eligible({ repo_owner: 'personal', repo_name: 'repo-two', labels: ['self-hosted', 'gcp-heavy'] }), false);
  assert.equal(await runtime.authorizeDemand({
    repo_owner: 'personal', repo_name: 'repo-two', repo_id: 444444, repo_private: true,
    verifiedWebhook: true, labels: ['self-hosted', 'gcp-heavy'],
  }), false);

  // org-one/repo-one allows 'default' and 'fast', denies 'heavy'.
  assert.equal(runtime.eligible({ repo_owner: 'org-one', repo_name: 'repo-one', labels: ['self-hosted', 'gcp-runner'] }), true);
  assert.equal(runtime.eligible({ repo_owner: 'org-one', repo_name: 'repo-one', labels: ['self-hosted', 'gcp-heavy'] }), false);

  // personal/repo-three omits allowedProfiles so all profiles are allowed.
  assert.equal(runtime.eligible({ repo_owner: 'personal', repo_name: 'repo-three', labels: ['self-hosted', 'gcp-heavy'] }), true);

  // Denied webhook fails closed with zero Firestore writes.
  const deniedPayload = Buffer.from(JSON.stringify({
    action: 'queued',
    repository: { id: 444444, private: true, owner: { login: 'personal' }, name: 'repo-two' },
    workflow_job: { id: 99, run_id: 88, run_attempt: 1, labels: ['self-hosted', 'gcp-heavy'], head_branch: 'main' },
  }));
  const deniedRes = fakeRes();
  await runtime.webhookHandler({
    method: 'POST', rawBody: deniedPayload,
    headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'd-acl-deny', 'x-hub-signature-256': sign(deniedPayload, secretValues[SECRET_SECONDARY]) },
  }, deniedRes);
  assert.equal(deniedRes.statusCode, 200);
  assert.equal(firestore.docs.has('provisioning_pools/global'), false);
});
