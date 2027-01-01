'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readInfrastructureConfiguration } = require('../cloud-functions/webhook-handler/runtime/infrastructure-config');
const { createWorkerControl } = require('../cloud-functions/webhook-handler/worker-control/worker-control');
const { createAllocationBootstrapStore } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-store');
const { createAllocationBootstrapBroker } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-broker');
const { createAllocationRecovery } = require('../cloud-functions/webhook-handler/recovery/allocation-recovery');
const { createScheduledRecovery } = require('../cloud-functions/webhook-handler/recovery/scheduled-recovery');
const { createRetirementController } = require('../cloud-functions/cleanup-function/retirement-controller');
const { fixture } = require('./fixtures/lifecycle-fixture');

const VALID_ENV = {
  GOOGLE_CLOUD_PROJECT: 'example-project',
  DEFAULT_ZONE: 'us-central1-a',
  INSTANCE_TEMPLATE_NAME: 'one-job-template',
  MAX_RUNNER_VMS: '2',
  FIRESTORE_DATABASE_ID: 'runner-state',
  VM_CREATION_TIMEOUT_SECONDS: '600',
  GITHUB_WEBHOOK_SECRET_VERSION: 'projects/example-project/secrets/webhook/versions/1',
  BUILDER_IMAGE: 'gcr.io/example-project/builder@sha256:' + 'a'.repeat(64),
  WORKER_SERVICE_ACCOUNT: 'worker@example-project.iam.gserviceaccount.com',
  WORKER_SERVICE_ACCOUNT_UNIQUE_ID: '123456789012345678901',
  ALLOCATION_BROKER_URL: 'https://controller.example/bootstrap',
  PROVISIONER_URL: 'https://us-central1-example-project.cloudfunctions.net/runner-provisioner',
};

test('infrastructure-config parses RUNNER_ZONES_JSON, defaults to [DEFAULT_ZONE], and rejects invalid lists', () => {
  assert.deepEqual(readInfrastructureConfiguration(VALID_ENV).RUNNER_ZONES, ['us-central1-a']);
  const multi = readInfrastructureConfiguration({
    ...VALID_ENV,
    RUNNER_ZONES_JSON: JSON.stringify(['us-central1-a', 'us-central1-b', 'us-central1-c']),
  });
  assert.deepEqual(multi.RUNNER_ZONES, ['us-central1-a', 'us-central1-b', 'us-central1-c']);

  for (const bad of [
    '{not-json',
    '[]',
    JSON.stringify(['us-central1-a', 'us-central1-a']),
    JSON.stringify(['us-central1-a', 'europe-west1-b']),
    JSON.stringify(['invalid-zone']),
    JSON.stringify(Array.from({ length: 9 }, (_, i) => `us-central1-${String.fromCharCode(97 + i)}`)),
  ]) {
    assert.throws(() => readInfrastructureConfiguration({ ...VALID_ENV, RUNNER_ZONES_JSON: bad }), /Invalid RUNNER_ZONES_JSON/);
  }
});

test('worker-control accepts fallback zone and shutdownReason, preserves 8-key ack, and logs telemetry without secrets', async () => {
  const f = fixture();
  f.acknowledgeLifecycle();
  const e = f.getEntry();
  e.zone = 'us-central1-b';
  delete e.lifecycle.stop;
  e.lifecycle.drain.dispatch.state = 'consumed';
  e.lifecycle.drain.dispatch.binding.zone = 'us-central1-b';
  delete e.lifecycle.drain.dispatch.acknowledgement;
  f.setEntry(e);
  f.job.lifecycle = JSON.stringify(e.lifecycle);

  const record = e.lifecycle.drain.dispatch;
  const op = { version: 1, dispatchId: record.dispatchId, phase: 'drain', binding: record.binding, evidenceSha256: record.evidenceSha256 };
  const worker = {
    allocationKey: f.key, reservationToken: f.entry.token,
    repositoryOwner: f.event.repo_owner, repositoryName: f.event.repo_name,
    runId: '10', jobId: '20', attempt: '1', instanceId: '12345', runnerId: 77,
    runnerName: f.name, incarnation: f.entry.instanceCreationTimestamp,
  };
  const cfg = {
    PROJECT_ID: 'example-project',
    DEFAULT_ZONE: 'us-central1-a',
    RUNNER_ZONES: ['us-central1-a', 'us-central1-b'],
    WORKER_SERVICE_ACCOUNT: 'worker@example-project.iam.gserviceaccount.com',
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID: '123456789012345678901',
  };
  const identity = {
    instanceId: '12345', incarnation: f.entry.instanceCreationTimestamp,
    project: cfg.PROJECT_ID, zone: 'us-central1-b', name: f.name,
    serviceAccountEmail: cfg.WORKER_SERVICE_ACCOUNT,
    serviceAccountUniqueId: cfg.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
    checkedAtMs: 100, expiresAtMs: 1000,
  };
  const logs = [];
  const control = createWorkerControl({
    firestore: f.firestore,
    verifyIdentity: async () => identity,
    infrastructureConfig: cfg,
    repositoryOwner: f.event.repo_owner,
    repositoryName: f.event.repo_name,
    enabled: true,
    clock: () => 200,
    logger: entry => logs.push(entry),
  });
  const mkRes = () => ({ statusCode: 0, body: null, set() { return this; }, status(n) { this.statusCode = n; return this; }, json(b) { this.body = b; return this; } });
  const call = async (route, body) => {
    const res = mkRes();
    await control.handle({
      path: `/bootstrap/worker-control/${route}`,
      originalUrl: `/bootstrap/worker-control/${route}`,
      method: 'POST',
      get: () => 'Bearer ' + 'a'.repeat(80),
      is: () => true,
      body,
      rawBody: Buffer.from(JSON.stringify(body)),
    }, res);
    return res;
  };

  assert.equal(await control.requestDrain(op), null);
  assert.equal((await call('ack', { worker, operation: op, state: 'drained', shutdownReason: 'bad_reason' })).statusCode, 400);
  const res = await call('ack', { worker, operation: op, state: 'drained', shutdownReason: 'spot_preempted' });
  assert.equal(res.statusCode, 200);

  const ack = await control.inspectOperation(op);
  assert.equal(Object.keys(ack).length, 8);
  assert.equal(Object.hasOwn(ack, 'shutdownReason'), false);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], {
    event: 'worker_control_ack',
    allocationId: f.key,
    runnersPerVm: 1,
    slotIndex: 0,
    zone: 'us-central1-b',
    phase: 'drain',
    shutdownReason: 'spot_preempted',
  });
});

test('bootstrap store and recovery accept configured fallback zone and broker emits latency metric without JIT secret', async () => {
  const f = fixture();
  const e = f.getEntry();
  e.zone = 'us-central1-c';
  e.state = 'active';
  e.workerServiceAccountEmail = 'worker@example-project.iam.gserviceaccount.com';
  e.workerServiceAccountUniqueId = '123456789012345678901';
  e.bootstrapExpiresAtMs = 1_700_000_600_000;
  e.brokerUrl = 'https://controller.example/bootstrap';
  delete e.demandDone;
  delete e.bootstrap;
  delete f.job.bootstrap;
  f.job.done = false;
  f.job.state = 'active';
  f.setEntry(e);

  let now = e.bootstrapExpiresAtMs - 10000;
  const store = createAllocationBootstrapStore({
    firestore: f.firestore,
    project: 'example-project',
    zone: 'us-central1-a',
    zones: ['us-central1-a', 'us-central1-b', 'us-central1-c'],
    repositoryOwner: f.event.repo_owner,
    repositoryName: f.event.repo_name,
    workerServiceAccountEmail: e.workerServiceAccountEmail,
    workerServiceAccountUniqueId: e.workerServiceAccountUniqueId,
    registeredLabels: ['self-hosted', 'private-one-job'],
    routingLabel: 'private-one-job',
    clock: () => now,
  });
  const req = {
    allocationKey: f.key, reservationToken: e.token,
    repositoryOwner: f.event.repo_owner, repositoryName: f.event.repo_name,
    runId: '10', jobId: '20', attempt: '1', instanceId: e.instanceId,
  };
  const alloc = await store.readBootstrapAllocation(req);
  assert.equal(alloc.zone, 'us-central1-c');

  const logs = [];
  const broker = createAllocationBootstrapBroker({
    store,
    verifyIdentity: async () => ({
      project: 'example-project', zone: 'us-central1-c', name: e.name,
      instanceId: e.instanceId, incarnation: e.instanceCreationTimestamp,
      serviceAccountEmail: e.workerServiceAccountEmail,
      serviceAccountUniqueId: e.workerServiceAccountUniqueId,
      checkedAtMs: now - 100, expiresAtMs: now + 60000,
    }),
    github: {
      mintJit: async () => ({
        runnerId: 99, runnerName: e.name, encodedJitConfig: 'super-secret-jit',
        releaseBeforeMs: now + 30000, providerExpiresAtMs: null,
      }),
    },
    clock: () => { now += 10; return now; },
    jitProviderLifetimeQualified: true,
    logger: entry => logs.push(entry),
  });
  const exchanged = await broker.exchange(req, 'assertion');
  assert.equal(exchanged.ok, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, 'bootstrap_issued');
  assert.equal(logs[0].zone, 'us-central1-c');
  assert.equal(JSON.stringify(logs[0]).includes('super-secret-jit'), false);

  const recovery = createAllocationRecovery({
    firestore: f.firestore,
    compute: { get: async () => { const err = new Error('not found'); err.code = 5; throw err; } },
    cloudBuild: { getBuild: async () => [{ id: 'b1', projectId: 'example-project', status: 'FAILURE' }] },
    project: 'example-project',
    zone: 'us-central1-a',
    zones: ['us-central1-a', 'us-central1-c'],
    repositoryOwner: f.event.repo_owner,
    repositoryName: f.event.repo_name,
    workerServiceAccountEmail: e.workerServiceAccountEmail,
    workerServiceAccountUniqueId: e.workerServiceAccountUniqueId,
    brokerUrl: e.brokerUrl,
    bootstrapTTLms: 600000,
    registeredLabels: ['self-hosted', 'private-one-job'],
    routingLabel: 'private-one-job',
    identity: () => ({ key: f.key, name: e.name }),
    clock: () => now,
  });
  const recOut = await recovery.hydrateAllocation(f.key);
  assert.equal(recOut.status, 'absent');
});

test('scheduled recovery emits stuck_allocation_recovery log when absent allocation releases', async () => {
  const f = fixture();
  const docs = new Map([
    ['provisioning_pools/global', f.pool],
    [`job_provisioning/${f.key}`, f.job],
  ]);
  const fs = {
    collection: name => ({ doc: id => ({ path: `${name}/${id}` }) }),
    runTransaction: async body => body({
      get: async ref => ({ exists: docs.has(ref.path), data: () => docs.get(ref.path) }),
      set: (ref, data) => docs.set(ref.path, data),
    }),
  };
  const logs = [];
  const scheduler = createScheduledRecovery({
    firestore: fs,
    enabled: true,
    authenticateInvocation: async () => ({ verified: true, audience: 'https://controller.example', subject: '222222222222', role: 'scheduler' }),
    expectedAudience: 'https://controller.example',
    adminSubject: '111111111111',
    schedulerSubject: '222222222222',
    recovery: {
      hydrateAllocation: async () => ({ status: 'absent' }),
      recoverAbsentAllocation: async () => ({ status: 'released' }),
    },
    logger: entry => logs.push(entry),
  });
  const out = await scheduler.runScheduled({});
  assert.equal(out.status, 'completed');
  assert.deepEqual(logs, [{ event: 'stuck_allocation_recovery', allocationId: f.key, outcome: 'released' }]);
});

test('retirement controller deletes instance using persisted fallback entry.zone', async () => {
  const f = fixture();
  f.acknowledgeLifecycle();
  const e = f.getEntry();
  e.zone = 'us-central1-b';
  e.lifecycle.drain.binding.zone = 'us-central1-b';
  e.lifecycle.drain.dispatch.binding.zone = 'us-central1-b';
  e.lifecycle.drain.dispatch.acknowledgement.binding.zone = 'us-central1-b';
  e.lifecycle.stop.binding.zone = 'us-central1-b';
  e.lifecycle.stop.dispatch.binding.zone = 'us-central1-b';
  e.lifecycle.stop.dispatch.acknowledgement.binding.zone = 'us-central1-b';
  f.setEntry(e);
  f.job.lifecycle = JSON.stringify(e.lifecycle);
  const zonesSeen = [];
  const compute = {
    get: async req => {
      zonesSeen.push(`get:${req.zone}`);
      const err = new Error('not found');
      err.code = 5;
      throw err;
    },
    delete: async req => { zonesSeen.push(`delete:${req.zone}`); },
    stop: async req => { zonesSeen.push(`stop:${req.zone}`); },
  };
  const controller = createRetirementController({
    firestore: f.firestore,
    compute,
    runnerAdapter: {
      listRunnerPage: async () => ({ total_count: 0, runners: [] }),
      inspectOwnedRunner: async () => ({ status: 'absent' }),
      deregisterOwnedRunner: async () => ({ status: 'absent' }),
    },
    projectId: 'example-project',
    repositoryOwner: f.event.repo_owner,
    repositoryName: f.event.repo_name,
    approvedQuiescence: true,
    workerStopQualified: true,
  });
  const retired = await controller.retireAllocation({
    key: f.key, token: e.token, name: e.name, zone: 'us-central1-b',
    project: 'example-project', instanceId: e.instanceId,
    instanceCreationTimestamp: e.instanceCreationTimestamp, claimId: e.bootstrap.claimId,
  });
  assert.equal(retired.status, 'retired');
  assert.ok(zonesSeen.length > 0 && zonesSeen.every(z => z.endsWith(':us-central1-b')));
});
