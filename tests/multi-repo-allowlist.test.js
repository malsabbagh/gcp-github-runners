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
    JSON.stringify([{ owner: 'a', repo: 'b', repositoryId: '1', privateKeyVersion: 'projects/other-project/secrets/k/versions/1' }]),
    JSON.stringify([{ owner: 'a', repo: 'b', repositoryId: '1', webhookSecretVersion: 'projects/other-project/secrets/w/versions/1' }]),
    JSON.stringify([{ owner: 'a', repo: 'b', repositoryId: '1', appId: 'bad' }]),
    JSON.stringify([{ owner: 'a', repo: 'b', repositoryId: '1', installationId: '0' }]),
    JSON.stringify([{ owner: 'a', repo: 'b', repositoryId: '1', runnerGroupId: '0' }]),
    JSON.stringify([{ owner: 'a', repo: 'b', repositoryId: '0' }]),
    JSON.stringify([{ owner: 'a', repo: 'b' }]),
    JSON.stringify(Array.from({ length: 17 }, (_, i) => ({
      owner: 'org', repo: `r-${i}`, repositoryId: String(1000 + i),
      webhookSecretVersion: `projects/${PROJECT}/secrets/ws-${i}/versions/1`,
    }))),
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
      cloudBuild: { createBuild: async () => [{ metadata: { build: { id: 'b1' } } }], getBuild: async () => [{ id: 'b1', projectId: PROJECT, status: 'WORKING' }] },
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
