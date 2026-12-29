'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createProvisionerDispatcher } = require('../cloud-functions/webhook-handler/provisioning/provisioner-dispatcher');
const { BuildNotSubmitted } = require('../cloud-functions/webhook-handler/provisioning/provisioning-state');

const ALLOC = { key: 'a'.repeat(64), name: 'runner-example-repo-' + 'a'.repeat(24) };
const TOKEN = '11111111-2222-3333-4444-555555555555';
const EVENT = {
  repo_owner: 'example',
  repo_name: 'repo',
  run_id: '10',
  job_id: '20',
  run_attempt: '1',
  labels: ['self-hosted', 'linux', 'x64', 'gcp-one-job'],
};
const BASE = {
  project: 'example-project',
  zone: 'us-central1-a',
  instanceTemplate: 'runner-tpl',
  firestoreDatabaseId: 'autoscaler-state',
  maxRunnerVms: 2,
  runnersPerVm: 1,
  builderImage: 'gcr.io/example-project/builder@sha256:' + 'b'.repeat(64),
  cloudBuildServiceAccount: 'provisioner@example-project.iam.gserviceaccount.com',
  workerServiceAccount: 'worker@example-project.iam.gserviceaccount.com',
  workerServiceAccountUniqueId: '123456789012345678901',
  brokerUrl: 'https://controller.example/bootstrap',
  allowedOwner: 'example',
  allowedRepo: 'repo',
  registeredLabels: ['self-hosted', 'linux', 'x64', 'gcp-one-job'],
  requiredLabels: ['self-hosted', 'gcp-one-job'],
  routingLabel: 'gcp-one-job',
  provisionerUrl: 'https://us-central1-example-project.cloudfunctions.net/runner-provisioner',
  controllerServiceAccount: 'controller@example-project.iam.gserviceaccount.com',
  authorizeDemand: async () => true,
};

test('dispatcher rejects invalid transport or missing direct config', () => {
  assert.throws(() => createProvisionerDispatcher({ ...BASE, transport: 'invalid' }), /Invalid provisioning transport/);
  assert.throws(() => createProvisionerDispatcher({ ...BASE, transport: 'cloud_run_direct', provisionerUrl: 'http://insecure' }), /PROVISIONER_URL/);
  assert.throws(() => createProvisionerDispatcher({
    ...BASE, transport: 'cloud_run_direct',
    cloudTasksQueuePath: 'projects/example-project/locations/us-central1/queues/runner-provisioning',
    controllerServiceAccount: undefined,
  }), /CONTROLLER_SERVICE_ACCOUNT/);
});

test('dispatcher requires reservation metadata and re-verifies repository authority before dispatch', async () => {
  const dispatcher = createProvisionerDispatcher({ ...BASE, transport: 'cloud_run_direct' });
  await assert.rejects(() => dispatcher.dispatch('example', 'repo', 'main', null, TOKEN, EVENT), /Durable reservation required/);
  const denying = createProvisionerDispatcher({ ...BASE, transport: 'cloud_run_direct', authorizeDemand: async () => false });
  await assert.rejects(() => denying.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT), error => error instanceof BuildNotSubmitted);
  const throwing = createProvisionerDispatcher({ ...BASE, transport: 'cloud_run_direct', authorizeDemand: async () => { throw new Error('boom'); } });
  await assert.rejects(() => throwing.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT), error => error instanceof BuildNotSubmitted);
});

test('dispatcher enqueues idempotent Cloud Tasks OIDC job and handles 409 duplicate', async () => {
  const calls = [];
  let status = 200;
  const dispatcher = createProvisionerDispatcher({
    ...BASE,
    transport: 'cloud_run_direct',
    cloudTasksQueuePath: 'projects/example-project/locations/us-central1/queues/runner-provisioning',
    authClient: { getAccessToken: async () => ({ token: 'synthetic-access-token' }) },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: status >= 200 && status < 300, status, json: async () => ({}) };
    },
  });
  const first = await dispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT, { bootstrapExpiresAtMs: 9999999999999, zone: 'us-central1-a', runnersPerVm: 1 });
  assert.equal(first.transport, 'cloud_run_direct');
  assert.match(first.metadata.build.id, /^direct:prov-/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://cloudtasks.googleapis.com/v2/projects/example-project/locations/us-central1/queues/runner-provisioning/tasks');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.task.httpRequest.oidcToken.serviceAccountEmail, BASE.controllerServiceAccount);
  assert.equal(body.task.httpRequest.oidcToken.audience, BASE.provisionerUrl);
  const inner = JSON.parse(Buffer.from(body.task.httpRequest.body, 'base64').toString('utf8'));
  assert.equal(inner.allocationKey, ALLOC.key);
  assert.equal(inner.token, TOKEN);
  assert.equal(inner.bootstrapExpiresAtMs, 9999999999999);

  status = 409;
  const dup = await dispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT, { bootstrapExpiresAtMs: 9999999999999 });
  assert.equal(dup.duplicate, true);
});

test('dispatcher sends direct OIDC HTTP request and maps definitive vs ambiguous errors', async () => {
  let response = { ok: true, status: 200, json: async () => ({ operationName: 'op-123', requestId: 'req-456' }) };
  const calls = [];
  const dispatcher = createProvisionerDispatcher({
    ...BASE,
    transport: 'cloud_run_direct',
    authClient: { getIdToken: async aud => `oidc-for-${aud}` },
    fetchImpl: async (url, init) => { calls.push({ url, init }); return response; },
  });
  const res = await dispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT, { bootstrapExpiresAtMs: 9999999999999 });
  assert.equal(res.metadata.build.id, 'direct:op-123');
  assert.equal(res.requestId, 'req-456');
  assert.equal(calls[0].init.headers.Authorization, `Bearer oidc-for-${BASE.provisionerUrl}`);

  response = { ok: true, status: 200, json: async () => ({}) };
  await assert.rejects(
    () => dispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT, { bootstrapExpiresAtMs: 9999999999999 }),
    /unexpected response shape/,
  );

  for (const [status, expectedCode] of [[400, 3], [401, 16], [403, 7], [412, 9], [429, 8]]) {
    response = { ok: false, status, json: async () => ({}) };
    await assert.rejects(() => dispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT, {}), err => err.code === expectedCode);
  }
  response = { ok: false, status: 503, json: async () => ({}) };
  await assert.rejects(() => dispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT, {}), err => err.code === undefined);
});

test('dispatcher cloud_build_legacy mode preserves chunked SHA-256 build submission', async () => {
  let submitted;
  const dispatcher = createProvisionerDispatcher({
    ...BASE,
    transport: 'cloud_build_legacy',
    runnersPerVm: 4,
    pilotWorkerMaxRuntimeSeconds: 300,
    registeredLabels: () => BASE.registeredLabels,
    requiredLabels: () => BASE.requiredLabels,
    cloudBuild: { createBuild: async input => { submitted = input; return [{ metadata: { build: { id: 'build-1' } } }]; } },
  });
  const op = await dispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT);
  assert.equal(op.metadata.build.id, 'build-1');
  assert.equal(submitted.projectId, 'example-project');
  assert.ok(submitted.build.steps[0].env.includes('RUNNERS_PER_VM=4'));
  assert.ok(submitted.build.steps[0].env.includes('PILOT_WORKER_MAX_RUNTIME_SECONDS=300'));
});

test('dispatcher supports string access token, distinct payload task names, and fails cleanly without fetch', async () => {
  const noFetch = createProvisionerDispatcher({ ...BASE, transport: 'cloud_run_direct', fetchImpl: null });
  await assert.rejects(() => noFetch.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT), /HTTP fetch unavailable/);
  const seen = [];
  const taskDispatcher = createProvisionerDispatcher({
    ...BASE,
    transport: 'cloud_run_direct',
    cloudTasksQueuePath: 'projects/example-project/locations/us-central1/queues/runner-provisioning',
    authClient: { getAccessToken: async () => 'string-token' },
    fetchImpl: async (_url, init) => {
      seen.push(JSON.parse(init.body).task.name);
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await taskDispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT, { bootstrapExpiresAtMs: 1111, runnersPerVm: 1 });
  await taskDispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT, { bootstrapExpiresAtMs: 2222, runnersPerVm: 1 });
  assert.notEqual(seen[0], seen[1]);
  const dispatcher = createProvisionerDispatcher({
    ...BASE,
    transport: 'cloud_run_direct',
    cloudTasksQueuePath: 'projects/example-project/locations/us-central1/queues/runner-provisioning',
    authClient: { getAccessToken: async () => 'string-token' },
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
  });
  await assert.rejects(() => dispatcher.dispatch('example', 'repo', 'main', ALLOC, TOKEN, EVENT), err => err.code === 7);
});
