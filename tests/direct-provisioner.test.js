'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDirectProvisioner,
  createProvisionerAuthenticator,
  createProductionProvisioner,
  deterministicRequestId,
  validateTemplate,
} = require('../cloud-functions/webhook-handler/provisioning/direct-provisioner');
const { createAllocationRecovery } = require('../cloud-functions/webhook-handler/recovery/allocation-recovery');
const { createProvisionerDeployment } = require('../controller-entry');

const KEY = 'a'.repeat(64);
const TOKEN = '11111111-2222-3333-4444-555555555555';
const NAME = 'runner-example-repo-' + 'a'.repeat(24);
const PROJECT = 'example-project';
const ZONE = 'us-central1-a';
const SUBNET = 'https://www.googleapis.com/compute/v1/projects/example-project/regions/us-central1/subnetworks/runner-workers';
const WORKER_SA = 'worker@example-project.iam.gserviceaccount.com';
const WORKER_UID = '123456789012345678901';
const CONTROLLER_UID = '222222222222222222222';
const BROKER_URL = 'https://controller.example/bootstrap';
const PROVISIONER_URL = 'https://us-central1-example-project.cloudfunctions.net/runner-provisioner';
const NOW = 1_700_000_000_000;
const EXPIRES = NOW + 600_000;

function makeRes() {
  return {
    code: 0,
    body: null,
    headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(n) { this.code = n; return this; },
    json(b) { this.body = b; return this; },
  };
}

function makeFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial));
  const refFor = path => ({
    path,
    doc: id => refFor(`${path}/${id}`),
  });
  return {
    docs,
    collection: name => ({ doc: id => refFor(`${name}/${id}`) }),
    async runTransaction(fn) {
      const tx = {
        get: async ref => ({
          exists: docs.has(ref.path),
          data: () => docs.get(ref.path),
        }),
        set: (ref, data) => { docs.set(ref.path, data); },
        update: (ref, data) => { docs.set(ref.path, { ...(docs.get(ref.path) || {}), ...data }); },
      };
      return fn(tx);
    },
  };
}

function makeTemplate(overrides = {}) {
  return {
    selfLink: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/global/instanceTemplates/runner-tpl`,
    properties: {
      serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
      networkInterfaces: [{ subnetwork: SUBNET }],
      metadata: {
        items: [
          { key: 'runner-count', value: '1' },
          { key: 'worker-profile', value: 'trusted-private-one-job' },
          { key: 'enable-oslogin', value: 'true' },
        ],
      },
      scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE' },
      disks: [{ boot: true, autoDelete: true }],
      ...overrides,
    },
  };
}

function makePayload(overrides = {}) {
  return {
    allocationKey: KEY,
    token: TOKEN,
    name: NAME,
    zone: ZONE,
    project: PROJECT,
    repoOwner: 'example',
    repoName: 'repo',
    runId: '10',
    jobId: '20',
    runAttempt: '1',
    runnersPerVm: 1,
    bootstrapExpiresAtMs: EXPIRES,
    attempt: '1',
    ...overrides,
  };
}

test('deterministicRequestId produces stable RFC 4122 UUIDv5 and validates inputs', () => {
  const first = deterministicRequestId(KEY, TOKEN, '1');
  const second = deterministicRequestId(KEY, TOKEN, '1');
  const other = deterministicRequestId(KEY, TOKEN, '2');
  assert.equal(first, second);
  assert.notEqual(first, other);
  assert.match(first, /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.throws(() => deterministicRequestId('bad', TOKEN, '1'), /PROVISIONER_REQUEST_ID_INVALID/);
});

test('provisioner authenticator enforces exact OIDC issuer, audience, subject, lifetime and optional queue header', async () => {
  const nowSec = Math.floor(NOW / 1000);
  let claims = { iss: 'https://accounts.google.com', aud: PROVISIONER_URL, sub: CONTROLLER_UID, iat: nowSec - 10, exp: nowSec + 60 };
  const auth = createProvisionerAuthenticator({
    audience: PROVISIONER_URL,
    controllerSubject: CONTROLLER_UID,
    expectedQueueName: 'runner-provisioning',
    clock: () => NOW,
    verifyToken: async () => claims,
  });
  const req = (hdrs = {}) => ({ get: k => hdrs[k.toLowerCase()] });
  const good = { authorization: 'Bearer aaa.bbb.ccc', 'x-cloudtasks-queuename': 'runner-provisioning' };
  assert.equal((await auth(req(good))).verified, true);
  assert.equal(await auth(req({ authorization: 'Bearer aaa.bbb.ccc', 'x-cloudtasks-queuename': 'wrong' })), null);
  assert.equal(await auth(req({ authorization: 'Basic xyz', 'x-cloudtasks-queuename': 'runner-provisioning' })), null);
  claims = { ...claims, sub: '999999999999999999999' };
  assert.equal(await auth(req(good)), null);
  claims = { iss: 'https://accounts.google.com', aud: PROVISIONER_URL, sub: CONTROLLER_UID, iat: nowSec - 10, exp: nowSec + 4000 };
  assert.equal(await auth(req(good)), null);
  claims = { iss: 'https://accounts.google.com', aud: PROVISIONER_URL, sub: CONTROLLER_UID, iat: nowSec - 10, exp: nowSec + 60, nbf: nowSec + 5 };
  assert.equal(await auth(req(good)), null);

  const invalidCfg = createProvisionerAuthenticator({ audience: 'http://bad', controllerSubject: CONTROLLER_UID, verifyToken: async () => claims });
  assert.equal(await invalidCfg(req(good)), null);
});

test('validateTemplate rejects tampered SA, scopes, public NIC, subnetwork, secrets, profile, Spot and pilot duration', () => {
  const opts = { workerServiceAccount: WORKER_SA, runnersPerVm: 1 };
  assert.equal(validateTemplate(makeTemplate(), opts).expectedProfile, 'trusted-private-one-job');
  const multi = makeTemplate({ metadata: { items: [{ key: 'runner-count', value: '4' }, { key: 'worker-profile', value: 'trusted-private-multi-runner' }] } });
  assert.equal(validateTemplate(multi, { workerServiceAccount: WORKER_SA, runnersPerVm: 4 }).expectedProfile, 'trusted-private-multi-runner');
  for (const bad of [
    {},
    makeTemplate({ serviceAccounts: [{ email: 'other@example-project.iam.gserviceaccount.com', scopes: [] }] }),
    makeTemplate({ serviceAccounts: [{ email: WORKER_SA, scopes: ['https://www.googleapis.com/auth/cloud-platform'] }] }),
    makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [{}] }] }),
    makeTemplate({ networkInterfaces: [{ subnetwork: 'not-a-subnetwork' }] }),
    makeTemplate({ metadata: { items: [{ key: 'github-token', value: 'nope' }] } }),
    makeTemplate({ metadata: { items: [{ key: 'runner-count', value: '2' }, { key: 'worker-profile', value: 'trusted-private-one-job' }] } }),
    makeTemplate({ scheduling: { provisioningModel: 'STANDARD', instanceTerminationAction: 'DELETE' } }),
    makeTemplate({ disks: [{ boot: true, autoDelete: false }] }),
  ]) {
    assert.throws(() => validateTemplate(bad, opts), /PROVISIONER_TEMPLATE_INVALID/);
  }
  assert.throws(() => validateTemplate(makeTemplate(), { ...opts, pilotWorkerMaxRuntimeSeconds: 300 }), /PROVISIONER_TEMPLATE_INVALID/);
  const pilot = makeTemplate({ scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE', maxRunDuration: { seconds: '300', nanos: 0 } } });
  assert.equal(validateTemplate(pilot, { ...opts, pilotWorkerMaxRuntimeSeconds: 300 }).expectedProfile, 'trusted-private-one-job');
});

test('direct provisioner inserts with deterministic requestId, preserves subnetwork, hydrates active instance and handles idempotency', async () => {
  const entry = {
    name: NAME, token: TOKEN, state: 'pending', zone: ZONE, project: PROJECT,
    bootstrapExpiresAtMs: EXPIRES, creationStarted: false,
  };
  const fs = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  let insertCalls = 0;
  let lastInsert;
  let instanceStatus = 'RUNNING';
  const compute = {
    insert: async req => { insertCalls++; lastInsert = req; return [{ name: 'op-zone-1' }]; },
    get: async () => [{
      id: '987654321',
      name: NAME,
      creationTimestamp: '2026-12-29T12:00:00.000Z',
      status: instanceStatus,
      networkInterfaces: [{ subnetwork: SUBNET }],
      serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
      metadata: { items: [{ key: 'allocation-key', value: KEY }, { key: 'reservation-token', value: TOKEN }] },
    }],
  };
  const provisioner = createDirectProvisioner({
    firestore: fs,
    compute,
    instanceTemplates: { get: async () => [makeTemplate()] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });

  const methodRes = makeRes();
  await provisioner.handle({ method: 'GET' }, methodRes);
  assert.equal(methodRes.code, 405);

  const badJsonRes = makeRes();
  await provisioner.handle({ method: 'POST', rawBody: Buffer.from('{bad') }, badJsonRes);
  assert.equal(badJsonRes.code, 400);

  const bigRes = makeRes();
  await provisioner.handle({ method: 'POST', rawBody: Buffer.alloc(70000, 'a') }, bigRes);
  assert.equal(bigRes.code, 413);

  const badReqRes = makeRes();
  await provisioner.handle({ method: 'POST', body: makePayload({ project: 'other' }) }, badReqRes);
  assert.equal(badReqRes.code, 400);

  const res = makeRes();
  await provisioner.handle({ method: 'POST', rawBody: Buffer.from(JSON.stringify(makePayload())) }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.state, 'active');
  assert.equal(res.body.operationName, 'op-zone-1');
  assert.equal(insertCalls, 1);
  assert.equal(lastInsert.requestId, deterministicRequestId(KEY, TOKEN, '1'));
  assert.equal(lastInsert.instanceResource.networkInterfaces[0].subnetwork, SUBNET);
  assert.equal(lastInsert.instanceResource.serviceAccounts[0].email, WORKER_SA);
  assert.deepEqual(lastInsert.instanceResource.labels, {
    purpose: 'github-runner',
    managed_by: 'gcp-github-runners',
    gh_profile: 'default',
    gh_arch: 'x64',
    gh_runners_per_vm: '1',
    allocation: KEY.slice(0, 40),
    gh_owner: 'example',
    gh_repo: 'repo',
  });
  const stored = JSON.parse(fs.docs.get('provisioning_pools/global').entries)[KEY];
  assert.equal(stored.state, 'active');
  assert.equal(stored.instanceId, '987654321');
  assert.equal(stored.creationStarted, true);

  // Already active rejects duplicate insertion attempt.
  const dupActive = makeRes();
  await provisioner.handle({ method: 'POST', body: makePayload() }, dupActive);
  assert.equal(dupActive.code, 409);

  // Idempotent retry when still pending with matching requestId + ALREADY_EXISTS.
  const fs2 = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [KEY]: { ...entry, creationStarted: true, provisionerRequestId: deterministicRequestId(KEY, TOKEN, '1') },
      }),
    },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  instanceStatus = 'PROVISIONING';
  const p2 = createDirectProvisioner({
    firestore: fs2,
    compute: {
      insert: async () => { const e = new Error('exists'); e.code = 6; throw e; },
      get: async () => [{
        status: 'PROVISIONING',
        metadata: { items: [{ key: 'allocation-key', value: KEY }, { key: 'reservation-token', value: TOKEN }] },
      }],
    },
    instanceTemplates: { get: async () => [makeTemplate()] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const idemRes = makeRes();
  await p2.handle({ method: 'POST', body: makePayload() }, idemRes);
  assert.equal(idemRes.code, 200);
  assert.equal(idemRes.body.state, 'pending');

  // Pending instance with operationName records operationName without transitioning to active.
  const fs3 = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  const p3 = createDirectProvisioner({
    firestore: fs3,
    compute: {
      insert: async () => [{ latestResponse: { name: 'op-pending-1' } }],
      get: async () => [{ status: 'PROVISIONING' }],
    },
    instanceTemplates: { get: async () => [makeTemplate()] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const pendRes = makeRes();
  await p3.handle({ method: 'POST', body: makePayload() }, pendRes);
  assert.equal(pendRes.code, 200);
  assert.equal(pendRes.body.state, 'pending');
  assert.equal(JSON.parse(fs3.docs.get('provisioning_pools/global').entries)[KEY].operationName, 'op-pending-1');

  // Non-fatal compute.get failure still returns 200 PROVISIONER_ACCEPTED.
  const fs4 = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  const p4 = createDirectProvisioner({
    firestore: fs4,
    compute: {
      insert: async () => [{ name: 'op-get-fail' }],
      get: async () => { throw new Error('temporary read error'); },
    },
    instanceTemplates: { get: async () => [makeTemplate({ selfLink: undefined })] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    pilotWorkerMaxRuntimeSeconds: 300,
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const badPilotRes = makeRes();
  await p4.handle({ method: 'POST', body: makePayload() }, badPilotRes);
  assert.equal(badPilotRes.code, 412);

  // Mismatched provisionerRequestId rejects idempotent retry.
  const fs5 = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [KEY]: { ...entry, creationStarted: true, provisionerRequestId: 'different-id' },
      }),
    },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  const p5 = createDirectProvisioner({
    firestore: fs5,
    compute: { insert: async () => [{ name: 'op-never' }], get: async () => [{}] },
    instanceTemplates: { get: async () => [makeTemplate()] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const mismatchRes = makeRes();
  await p5.handle({ method: 'POST', body: makePayload() }, mismatchRes);
  assert.equal(mismatchRes.code, 409);

  // Missing entry in empty pool rejects with 409; non-boolean creationStarted rejects with 409.
  const fs6 = makeFirestore({});
  const p6 = createDirectProvisioner({
    firestore: fs6,
    compute: {},
    instanceTemplates: { get: async () => [makeTemplate()] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const emptyRes = makeRes();
  await p6.handle({ method: 'POST', body: makePayload() }, emptyRes);
  assert.equal(emptyRes.code, 409);

  // Non-fatal compute.get failure with valid template still returns 200.
  const fs7 = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  const p7 = createDirectProvisioner({
    firestore: fs7,
    compute: {
      insert: async () => [{ name: 'op-get-fail' }],
      get: async () => { throw new Error('temporary read error'); },
    },
    instanceTemplates: { get: async () => [makeTemplate()] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const getFailRes = makeRes();
  await p7.handle({ method: 'POST', body: makePayload() }, getFailRes);
  assert.equal(getFailRes.code, 200);
  assert.equal(getFailRes.body.state, 'pending');
});

test('direct provisioner marks terminal failure on template tamper and preserves reservation on Compute failure', async () => {
  const entry = {
    name: NAME, token: TOKEN, state: 'pending', zone: ZONE, project: PROJECT,
    bootstrapExpiresAtMs: EXPIRES, creationStarted: false,
  };
  const fs = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  const unauthProvisioner = createDirectProvisioner({
    firestore: fs,
    compute: {},
    instanceTemplates: {},
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => null,
    clock: () => NOW,
  });
  const unauthRes = makeRes();
  await unauthProvisioner.handle({ method: 'POST', body: makePayload() }, unauthRes);
  assert.equal(unauthRes.code, 401);

  const badTplProvisioner = createDirectProvisioner({
    firestore: fs,
    compute: { insert: async () => { throw new Error('must not call'); } },
    instanceTemplates: { get: async () => [makeTemplate({ networkInterfaces: [{ subnetwork: 'bad' }] })] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const badTplRes = makeRes();
  await badTplProvisioner.handle({ method: 'POST', body: makePayload() }, badTplRes);
  assert.equal(badTplRes.code, 412);
  const afterTpl = JSON.parse(fs.docs.get('provisioning_pools/global').entries)[KEY];
  assert.equal(afterTpl.creationStarted, false);
  assert.equal(afterTpl.provisionerTerminalFailure, true);

  // Ambiguous Compute insert error preserves entry with creationStarted: true.
  const fs2 = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  const failProvisioner = createDirectProvisioner({
    firestore: fs2,
    compute: { insert: async () => { throw new Error('transient'); } },
    instanceTemplates: { get: async () => [makeTemplate()] },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const failRes = makeRes();
  await failProvisioner.handle({ method: 'POST', body: makePayload() }, failRes);
  assert.equal(failRes.code, 502);
  assert.equal(JSON.parse(fs2.docs.get('provisioning_pools/global').entries)[KEY].creationStarted, true);
});

test('createProductionProvisioner and controller-entry lazy registration work with injected clients', () => {
  const sentinel = { handle() {} };
  assert.equal(createProvisionerDeployment({ a: 1 }, { provisionerFactory: () => sentinel }), sentinel);
  const prod = createProductionProvisioner({
    environment: {
      GOOGLE_CLOUD_PROJECT: PROJECT,
      INSTANCE_TEMPLATE_NAME: 'runner-tpl',
      WORKER_SERVICE_ACCOUNT: WORKER_SA,
      WORKER_SERVICE_ACCOUNT_UNIQUE_ID: WORKER_UID,
      ALLOCATION_BROKER_URL: BROKER_URL,
      GITHUB_REPO_OWNER: 'example',
      GITHUB_REPO_NAME: 'repo',
      PROVISIONER_URL: PROVISIONER_URL,
      CLOUD_TASKS_QUEUE_PATH: `projects/${PROJECT}/locations/us-central1/queues/runner-provisioning`,
      CONTROLLER_SERVICE_ACCOUNT_UNIQUE_ID: CONTROLLER_UID,
      PILOT_WORKER_MAX_RUNTIME_SECONDS: '300',
    },
    clients: { firestore: makeFirestore(), compute: {}, instanceTemplates: {} },
    verifyToken: async () => ({}),
  });
  assert.equal(typeof prod.handle, 'function');
  const entry = require('../controller-entry');
  const { getFunction } = require('@google-cloud/functions-framework/testing');
  assert.equal(getFunction('provisionerHttp'), entry.provisionerHttp);
});

test('allocation recovery handles direct: buildId conservatively', async () => {
  const baseEntry = {
    name: NAME, token: TOKEN, state: 'pending', zone: ZONE, project: PROJECT,
    buildId: 'direct:req-123', creationStarted: false,
  };
  const job = {
    done: false,
    state: 'pending',
    event: JSON.stringify({
      repo_owner: 'example', repo_name: 'repo', run_id: '10', job_id: '20', run_attempt: '1',
      labels: ['self-hosted', 'gcp-one-job'],
    }),
  };
  const mkRecovery = (entryPatch, getError = { code: 5 }) => {
    const fs = makeFirestore({
      'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: { ...baseEntry, ...entryPatch } }) },
      [`job_provisioning/${KEY}`]: job,
    });
    const rec = createAllocationRecovery({
      firestore: fs,
      compute: { get: async () => { throw getError; } },
      cloudBuild: { getBuild: async () => { throw new Error('must not call Cloud Build for direct:'); } },
      project: PROJECT,
      zone: ZONE,
      repositoryOwner: 'example',
      repositoryName: 'repo',
      workerServiceAccountEmail: WORKER_SA,
      workerServiceAccountUniqueId: WORKER_UID,
      brokerUrl: BROKER_URL,
      bootstrapTTLms: 600000,
      registeredLabels: ['self-hosted', 'linux', 'x64', 'gcp-one-job'],
      routingLabel: 'gcp-one-job',
      identity: () => ({ key: KEY, name: NAME }),
      clock: () => NOW,
    });
    return { rec, fs };
  };

  // Without provisionerTerminalFailure, direct: remains charged.
  const preserved = mkRecovery({});
  assert.equal((await preserved.rec.recoverAbsentAllocation(KEY)).status, 'preserved');
  // With creationStarted=true even if provisionerTerminalFailure is set, remains charged.
  const startedPreserved = mkRecovery({
    creationStarted: true,
    provisionerTerminalFailure: true,
    provisionerTransport: 'cloud_run_direct',
  });
  assert.equal((await startedPreserved.rec.recoverAbsentAllocation(KEY)).status, 'preserved');
  // With wrong/missing provisionerTransport, remains charged.
  const wrongTransport = mkRecovery({
    provisionerTerminalFailure: true,
    provisionerTransport: 'cloud_build_legacy',
  });
  assert.equal((await wrongTransport.rec.recoverAbsentAllocation(KEY)).status, 'preserved');
  // With explicit provisionerTerminalFailure + cloud_run_direct + creationStarted=false + absent GET, releases cleanly.
  const released = mkRecovery({ provisionerTerminalFailure: true, provisionerTransport: 'cloud_run_direct' });
  assert.equal((await released.rec.recoverAbsentAllocation(KEY)).status, 'released');
});

test('direct provisioner falls back across runnerZones on Spot stockout and persists winning zone', async () => {
  const entry = {
    name: NAME, token: TOKEN, state: 'pending', zone: 'us-central1-a', project: PROJECT,
    bootstrapExpiresAtMs: EXPIRES, creationStarted: false,
  };
  const fs = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  const attempted = [];
  const requestIds = [];
  const logs = [];
  const origLog = console.log;
  console.log = msg => logs.push(msg);
  try {
    const provisioner = createDirectProvisioner({
      firestore: fs,
      compute: {
        insert: async req => {
          attempted.push(req.zone);
          requestIds.push(req.requestId);
          if (req.zone === 'us-central1-a') throw new Error('ZONE_RESOURCE_POOL_EXHAUSTED');
          return [{ name: 'op-zone-b' }];
        },
        get: async req => [{
          id: '1234567',
          name: NAME,
          creationTimestamp: '2026-12-29T12:00:00.000Z',
          status: 'RUNNING',
          networkInterfaces: [{ subnetwork: SUBNET }],
          serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
          metadata: { items: [{ key: 'allocation-key', value: KEY }, { key: 'reservation-token', value: TOKEN }] },
        }],
      },
      instanceTemplates: { get: async () => [makeTemplate()] },
      project: PROJECT,
      instanceTemplateName: 'runner-tpl',
      workerServiceAccount: WORKER_SA,
      workerServiceAccountUniqueId: WORKER_UID,
      brokerUrl: BROKER_URL,
      repositoryOwner: 'example',
      repositoryName: 'repo',
      runnerZones: ['us-central1-a', 'us-central1-b'],
      authenticate: async () => ({ verified: true }),
      clock: () => NOW,
    });
    const res = makeRes();
    await provisioner.handle({ method: 'POST', body: makePayload() }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.state, 'active');
    assert.equal(res.body.zone, 'us-central1-b');
    assert.deepEqual(attempted, ['us-central1-a', 'us-central1-b']);
    assert.notEqual(requestIds[0], requestIds[1]);
    assert.equal(res.body.requestId, requestIds[1]);
    assert.equal(JSON.parse(fs.docs.get('provisioning_pools/global').entries)[KEY].zone, 'us-central1-b');
    assert.ok(logs.some(l => l.includes('zone_stockout_fallback') && l.includes('us-central1-b')));
  } finally {
    console.log = origLog;
  }
});

test('direct provisioner merges static template labels safely, forwards optional IDs, and enforces profile ACLs', async () => {
  const entry = {
    name: NAME, token: TOKEN, state: 'pending', zone: ZONE, project: PROJECT,
    bootstrapExpiresAtMs: EXPIRES, creationStarted: false,
  };
  const fs = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  let lastInsert;
  let tplCalls = 0;
  const prov = createDirectProvisioner({
    firestore: fs,
    compute: {
      insert: async req => { lastInsert = req; return [{ name: 'op-labels-1' }]; },
      get: async () => [{ status: 'PROVISIONING' }],
    },
    instanceTemplates: {
      get: async () => {
        tplCalls++;
        return [makeTemplate({
          labels: { 'Cost.Center': 'Eng', purpose: 'spoofed', gh_owner: 'attacker', non_string: 123 },
        })];
      },
    },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    allowedRepositories: [
      { owner: 'example', repo: 'repo', allowedProfiles: ['default'] },
      { owner: 'restricted', repo: 'repo', allowedProfiles: ['fast'] },
    ],
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });

  // Invalid optional IDs rejected with 400.
  const badRepoIdRes = makeRes();
  await prov.handle({ method: 'POST', body: makePayload({ repositoryId: '0' }) }, badRepoIdRes);
  assert.equal(badRepoIdRes.code, 400);
  const badInstallIdRes = makeRes();
  await prov.handle({ method: 'POST', body: makePayload({ installationId: 'abc' }) }, badInstallIdRes);
  assert.equal(badInstallIdRes.code, 400);

  // Repo denied for requested profile returns 403 and marks terminal failure before template fetch.
  const deniedRes = makeRes();
  await prov.handle({ method: 'POST', body: makePayload({ repoOwner: 'restricted' }) }, deniedRes);
  assert.equal(deniedRes.code, 403);
  assert.equal(deniedRes.body.code, 'PROVISIONER_PROFILE_DENIED');
  assert.equal(tplCalls, 0);
  assert.equal(JSON.parse(fs.docs.get('provisioning_pools/global').entries)[KEY].provisionerTerminalFailure, true);

  // Allowed repo succeeds, forwards repositoryId/installationId, and preserves reserved labels.
  const fs2 = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  const prov2 = createDirectProvisioner({
    firestore: fs2,
    compute: {
      insert: async req => { lastInsert = req; return [{ name: 'op-labels-2' }]; },
      get: async () => [{ status: 'PROVISIONING' }],
    },
    instanceTemplates: {
      get: async () => [makeTemplate({
        labels: { 'Cost.Center': 'Eng', purpose: 'spoofed', gh_owner: 'attacker', non_string: 123 },
      })],
    },
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    allowedRepositories: [{ owner: 'example', repo: 'repo', allowedProfiles: ['default'] }],
    authenticate: async () => ({ verified: true }),
    clock: () => NOW,
  });
  const okRes = makeRes();
  await prov2.handle({ method: 'POST', body: makePayload({ repositoryId: '111222', installationId: '333444' }) }, okRes);
  assert.equal(okRes.code, 200);
  assert.equal(lastInsert.instanceResource.labels['cost-center'], 'eng');
  assert.equal(Object.hasOwn(lastInsert.instanceResource.labels, 'non_string'), false);
  assert.equal(lastInsert.instanceResource.labels.purpose, 'github-runner');
  assert.equal(lastInsert.instanceResource.labels.gh_owner, 'example');
  assert.equal(lastInsert.instanceResource.labels.gh_repo_id, 'id-111222');
  assert.equal(lastInsert.instanceResource.labels.gh_install_id, 'id-333444');
});

test('direct_standard_ephemeral validates Standard ephemeral template, inserts accessConfigs, hydrates natIP and rejects invalid mode', async () => {
  const stdAccessConfig = { type: 'ONE_TO_ONE_NAT', networkTier: 'STANDARD' };
  const opts = { workerServiceAccount: WORKER_SA, runnersPerVm: 1, workerEgressMode: 'direct_standard_ephemeral' };
  assert.equal(
    validateTemplate(makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [stdAccessConfig] }] }), opts).expectedProfile,
    'trusted-private-one-job'
  );
  assert.equal(
    validateTemplate(makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [{ name: 'External NAT', ...stdAccessConfig }] }] }), opts).expectedProfile,
    'trusted-private-one-job'
  );
  for (const bad of [
    makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET }] }),
    makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [{ type: 'ONE_TO_ONE_NAT', networkTier: 'PREMIUM' }] }] }),
    makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [{ ...stdAccessConfig, natIP: '34.120.1.5' }] }] }),
    makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [{ type: 'OTHER', networkTier: 'STANDARD' }] }] }),
    makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [stdAccessConfig, stdAccessConfig] }] }),
    makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [stdAccessConfig], ipv6AccessConfigs: [{}] }] }),
  ]) {
    assert.throws(() => validateTemplate(bad, opts), /PROVISIONER_TEMPLATE_INVALID/);
  }
  assert.throws(() => validateTemplate(makeTemplate(), { ...opts, workerEgressMode: 'bad_mode' }), /PROVISIONER_TEMPLATE_INVALID/);
  assert.throws(() => createDirectProvisioner({
    firestore: makeFirestore(),
    compute: {},
    instanceTemplates: {},
    project: PROJECT,
    instanceTemplateName: 'runner-tpl',
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    repositoryOwner: 'example',
    repositoryName: 'repo',
    workerEgressMode: 'bad_mode',
  }), /PROVISIONER_EGRESS_MODE_INVALID/);

  const futureExpires = Date.now() + 600_000;
  const entry = {
    name: NAME, token: TOKEN, state: 'pending', zone: ZONE, project: PROJECT,
    bootstrapExpiresAtMs: futureExpires, creationStarted: false,
  };
  const fs = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [KEY]: entry }) },
    [`job_provisioning/${KEY}`]: { done: false, state: 'pending' },
  });
  let lastInsert;
  const prov = createProductionProvisioner({
    environment: {
      GOOGLE_CLOUD_PROJECT: PROJECT,
      INSTANCE_TEMPLATE_NAME: 'runner-tpl',
      WORKER_SERVICE_ACCOUNT: WORKER_SA,
      WORKER_SERVICE_ACCOUNT_UNIQUE_ID: WORKER_UID,
      ALLOCATION_BROKER_URL: BROKER_URL,
      GITHUB_REPO_OWNER: 'example',
      GITHUB_REPO_NAME: 'repo',
      PROVISIONER_URL,
      CONTROLLER_SERVICE_ACCOUNT_UNIQUE_ID: CONTROLLER_UID,
      WORKER_EGRESS_MODE: 'direct_standard_ephemeral',
    },
    clients: {
      firestore: fs,
      compute: {
        insert: async req => { lastInsert = req; return [{ name: 'op-std-nat' }]; },
        get: async () => [{
          id: '123456789',
          name: NAME,
          creationTimestamp: '2026-12-29T12:00:00.000Z',
          status: 'RUNNING',
          networkInterfaces: [{
            subnetwork: SUBNET,
            accessConfigs: [{ name: 'External NAT', type: 'ONE_TO_ONE_NAT', networkTier: 'STANDARD', natIP: '34.120.1.5' }],
          }],
          serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
          metadata: { items: [{ key: 'allocation-key', value: KEY }, { key: 'reservation-token', value: TOKEN }] },
        }],
      },
      instanceTemplates: {
        get: async () => [makeTemplate({ networkInterfaces: [{ subnetwork: SUBNET, accessConfigs: [stdAccessConfig] }] })],
      },
    },
    verifyToken: async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      return { iss: 'https://accounts.google.com', aud: PROVISIONER_URL, sub: CONTROLLER_UID, iat: nowSec - 5, exp: nowSec + 60 };
    },
  });
  const res = makeRes();
  await prov.handle({
    method: 'POST',
    get: k => (k.toLowerCase() === 'authorization' ? 'Bearer aaa.bbb.ccc' : undefined),
    body: makePayload({ bootstrapExpiresAtMs: futureExpires }),
  }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.state, 'active');
  assert.deepEqual(lastInsert.instanceResource.networkInterfaces, [{
    subnetwork: SUBNET,
    accessConfigs: [{ name: 'External NAT', type: 'ONE_TO_ONE_NAT', networkTier: 'STANDARD' }],
  }]);
});
