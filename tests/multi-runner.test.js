'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { identity, slotRunnerName } = require('../cloud-functions/webhook-handler/job-identity');
const { coordinator } = require('../cloud-functions/webhook-handler/provisioning-state');
const { createAllocationBootstrapStore } = require('../cloud-functions/webhook-handler/allocation-bootstrap-store');
const { createAllocationBootstrapBroker } = require('../cloud-functions/webhook-handler/allocation-bootstrap-broker');
const { createBootstrapHttpHandler } = require('../cloud-functions/webhook-handler/bootstrap-http');
const { createActualJobAssociation } = require('../cloud-functions/webhook-handler/actual-job-association');
const { createAllocationRecovery } = require('../cloud-functions/webhook-handler/allocation-recovery');
const { createWorkerControl } = require('../cloud-functions/webhook-handler/worker-control');
const { createRetirementController } = require('../cloud-functions/cleanup-function/retirement-controller');
const { createLifecycleDispatcher } = require('../cloud-functions/cleanup-function/lifecycle-dispatcher');
const { createWebhookRuntime } = require('../cloud-functions/webhook-handler/webhook-runtime');

function makeStore(initial = {}) {
  const data = structuredClone(initial);
  const snap = key => ({ exists: Object.hasOwn(data, key), data: () => structuredClone(data[key]) });
  const ref = key => ({ key, async get() { return snap(key); }, async set(v) { data[key] = structuredClone(v); } });
  const firestore = {
    collection: name => ({ doc: id => ref(`${name}/${id}`) }),
    doc: path => ref(path),
    async runTransaction(fn) {
      const writes = [];
      const res = await fn({
        get: async r => snap(r.key),
        set: (r, value, opts) => writes.push([r.key, structuredClone(value), opts]),
        update: (r, value) => writes.push([r.key, structuredClone(value), { merge: true }]),
      });
      for (const [key, value, opts] of writes) {
        data[key] = opts?.merge ? { ...data[key], ...value } : value;
      }
      return res;
    },
  };
  return { data, firestore, pool: () => JSON.parse(data['provisioning_pools/global'].entries) };
}

const jobEvent = (jobId, runId = '100') => ({
  action: 'queued',
  verifiedWebhook: true,
  repo_owner: 'example',
  repo_name: 'repo',
  run_id: String(runId),
  job_id: String(jobId),
  run_attempt: '1',
  labels: ['self-hosted', 'fixture-route'],
});

const baseCfg = {
  project: 'example-project',
  zone: 'us-central1-a',
  repositoryOwner: 'example',
  repositoryName: 'repo',
  workerServiceAccountEmail: 'worker@example-project.iam.gserviceaccount.com',
  workerServiceAccountUniqueId: '123456789012345678901',
  brokerUrl: 'https://controller.example.invalid/bootstrap',
  bootstrapTTLms: 600000,
  registeredLabels: ['self-hosted', 'fixture-route'],
  routingLabel: 'fixture-route',
};

test('slotRunnerName preserves single-runner name and bounds multi-runner names to 63 chars', () => {
  assert.equal(slotRunnerName('fixture-worker', 0, 1), 'fixture-worker');
  assert.equal(slotRunnerName('fixture-worker', 0, 2), 'fixture-worker-s0');
  assert.equal(slotRunnerName('fixture-worker', 15, 16), 'fixture-worker-s15');
  const maxVm = 'runner-' + 'a'.repeat(31) + '-' + 'b'.repeat(24);
  assert.equal(maxVm.length, 63);
  const slotName = slotRunnerName(maxVm, 12, 16);
  assert.ok(slotName.length <= 63);
  assert.match(slotName, /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/);
  assert.ok(slotName.endsWith('-' + 'b'.repeat(24) + '-s12'));
  assert.throws(() => slotRunnerName('fixture-worker', 2, 2));
  assert.throws(() => slotRunnerName('fixture-worker', 0, 17));
  assert.throws(() => slotRunnerName('INVALID', 0, 2));
});

test('coordinator packs jobs onto free slots of active multi-runner VM before launching new VM', async () => {
  const db = makeStore();
  const live = new Set();
  const builds = [];
  let now = 100000;
  const ctrl = coordinator({
    firestore: db.firestore,
    cloudBuild: {},
    compute: {
      async *aggregatedListAsync() {
        yield ['zones/us-central1-a', {
          instances: [...live].map(n => ({
            name: n.split('/')[1],
            id: '101',
            creationTimestamp: '2026-10-05T00:00:00.000Z',
            status: 'RUNNING',
          })),
        }];
      },
    },
    project: baseCfg.project,
    zone: baseCfg.zone,
    limit: 2,
    runnersPerVm: 2,
    workerServiceAccountEmail: baseCfg.workerServiceAccountEmail,
    workerServiceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
    brokerUrl: baseCfg.brokerUrl,
    clock: () => now,
    createBuild: async (event, allocation, token) => {
      builds.push({ event, allocation, token });
      return { metadata: { build: { id: `build-${builds.length}` } } };
    },
  });

  // Job 1 launches VM 1 at slot 0.
  assert.equal(await ctrl.provision(jobEvent(1)), 'pending');
  assert.equal(builds.length, 1);
  const k1 = identity(jobEvent(1)).key;
  const vm1 = db.pool()[k1].name;
  assert.equal(db.pool()[k1].slotIndex, 0);
  assert.equal(db.pool()[k1].runnersPerVm, 2);
  assert.equal(db.pool()[k1].runnerName, slotRunnerName(vm1, 0, 2));

  // Simulate VM 1 becoming active with authoritative incarnation.
  const entries = db.pool();
  entries[k1] = { ...entries[k1], state: 'active', instanceId: '101', instanceCreationTimestamp: '2026-10-05T00:00:00.000Z' };
  db.data['provisioning_pools/global'].entries = JSON.stringify(entries);
  live.add(`${baseCfg.zone}/${vm1}`);

  // Job 2 packs onto VM 1 slot 1 with NO new Cloud Build / VM launch.
  assert.equal(await ctrl.provision(jobEvent(2)), 'active');
  assert.equal(builds.length, 1);
  const k2 = identity(jobEvent(2)).key;
  assert.equal(db.pool()[k2].name, vm1);
  assert.equal(db.pool()[k2].slotIndex, 1);
  assert.equal(db.pool()[k2].reusedVm, true);
  assert.equal(db.pool()[k2].hostAllocationKey, k1);
  assert.equal(db.pool()[k2].runnerName, slotRunnerName(vm1, 1, 2));
  assert.notEqual(db.pool()[k2].token, db.pool()[k1].token);

  // Job 3 launches VM 2 (since VM 1's 2 slots are full).
  assert.equal(await ctrl.provision(jobEvent(3)), 'pending');
  assert.equal(builds.length, 2);
  const k3 = identity(jobEvent(3)).key;
  const vm2 = db.pool()[k3].name;
  assert.notEqual(vm2, vm1);
  assert.equal(db.pool()[k3].slotIndex, 0);

  // Job 4 hits VM capacity ceiling (2 VMs) while VM 2 is still pending.
  assert.equal(await ctrl.provision(jobEvent(4)), 'capacity');
  assert.equal(builds.length, 2);
});

test('coordinator never reuses consumed slot index or retiring VM', async () => {
  const db = makeStore();
  const k1 = identity(jobEvent(1)).key;
  const vm1 = identity(jobEvent(1)).name;
  db.data['provisioning_pools/global'] = {
    entries: JSON.stringify({
      [k1]: {
        name: vm1, vmName: vm1, hostAllocationKey: k1, slotIndex: 1, runnersPerVm: 2,
        consumedSlotIndices: [0],
        runnerName: slotRunnerName(vm1, 1, 2),
        token: '00000000-0000-4000-8000-000000000001',
        state: 'active', zone: baseCfg.zone, project: baseCfg.project,
        instanceId: '101', instanceCreationTimestamp: '2026-10-05T00:00:00.000Z',
        workerServiceAccountEmail: baseCfg.workerServiceAccountEmail,
        workerServiceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
        brokerUrl: baseCfg.brokerUrl, bootstrapExpiresAtMs: 700000,
      },
    }),
  };
  const builds = [];
  const ctrl = coordinator({
    firestore: db.firestore,
    cloudBuild: {},
    compute: {
      async *aggregatedListAsync() {
        yield ['zones/us-central1-a', {
          instances: [{
            name: vm1,
            id: '101',
            creationTimestamp: '2026-10-05T00:00:00.000Z',
            status: 'RUNNING',
          }],
        }];
      },
    },
    project: baseCfg.project,
    zone: baseCfg.zone,
    limit: 2,
    runnersPerVm: 2,
    workerServiceAccountEmail: baseCfg.workerServiceAccountEmail,
    workerServiceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
    brokerUrl: baseCfg.brokerUrl,
    clock: () => 100000,
    createBuild: async () => { builds.push(1); return { metadata: { build: { id: 'b2' } } }; },
  });
  // Both slot 0 (consumed) and slot 1 (occupied) are unavailable -> launches new VM!
  assert.equal(await ctrl.provision(jobEvent(2)), 'pending');
  assert.equal(builds.length, 1);
  assert.equal(db.pool()[identity(jobEvent(2)).key].slotIndex, 0);
  assert.notEqual(db.pool()[identity(jobEvent(2)).key].name, vm1);
});

test('bootstrap store, broker, and HTTP route issue distinct per-slot JIT configs and reject cross-slot requests', async () => {
  const db = makeStore();
  let now = 100000;
  const ev0 = jobEvent(10), ev1 = jobEvent(11);
  const k0 = identity(ev0).key, k1 = identity(ev1).key;
  const vm = identity(ev0).name;
  const tok0 = '00000000-0000-4000-8000-000000000010';
  const tok1 = '00000000-0000-4000-8000-000000000011';
  const incarnation = '2026-10-05T00:00:00.000Z';
  const common = {
    name: vm, vmName: vm, hostAllocationKey: k0, runnersPerVm: 2, state: 'active',
    zone: baseCfg.zone, project: baseCfg.project, instanceId: '501',
    instanceCreationTimestamp: incarnation,
    workerServiceAccountEmail: baseCfg.workerServiceAccountEmail,
    workerServiceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
    brokerUrl: baseCfg.brokerUrl, bootstrapExpiresAtMs: 200000,
  };
  db.data['provisioning_pools/global'] = {
    entries: JSON.stringify({
      [k0]: { ...common, slotIndex: 0, runnerName: slotRunnerName(vm, 0, 2), token: tok0 },
      [k1]: { ...common, slotIndex: 1, runnerName: slotRunnerName(vm, 1, 2), token: tok1, reusedVm: true },
    }),
  };
  db.data[`job_provisioning/${k0}`] = { done: false, state: 'active', event: JSON.stringify(ev0) };
  db.data[`job_provisioning/${k1}`] = { done: false, state: 'active', event: JSON.stringify(ev1) };

  const store = createAllocationBootstrapStore({ ...baseCfg, firestore: db.firestore, clock: () => now });
  const minted = [];
  let claimSeq = 0;
  const broker = createAllocationBootstrapBroker({
    store,
    jitProviderLifetimeQualified: true,
    clock: () => now,
    newClaimId: () => `00000000-0000-4000-8000-00000000002${++claimSeq}`,
    verifyIdentity: async () => ({
      project: baseCfg.project, zone: baseCfg.zone, name: vm, instanceId: '501',
      incarnation, serviceAccountEmail: baseCfg.workerServiceAccountEmail,
      serviceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
      checkedAtMs: now, expiresAtMs: 300000,
    }),
    github: {
      async mintJit(input) {
        minted.push(input);
        return {
          encodedJitConfig: `jit_${input.runnerName}`,
          runnerId: 100 + minted.length,
          runnerName: input.runnerName,
          releaseBeforeMs: 190000,
          providerExpiresAtMs: null,
        };
      },
    },
  });

  const handler = createBootstrapHttpHandler({ broker, transportGuard: () => true });
  const invoke = async (op, body) => {
    const rawBody = Buffer.from(JSON.stringify(body));
    const res = { statusCode: 0, body: null, set() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await handler({
      method: 'POST', rawBody, body,
      is: () => true,
      get: name => name.toLowerCase() === 'authorization' ? 'Bearer ' + 'a'.repeat(80) :
        name.toLowerCase() === 'x-bootstrap-operation' ? op : undefined,
    }, res);
    return res;
  };

  // Slot 1 discovers its assignment via authenticated slot-readiness.
  const disc = await invoke('slot-readiness', { vmName: vm, instanceId: '501', slotIndex: 1 });
  assert.equal(disc.statusCode, 200);
  assert.equal(disc.body.ready, true);
  assert.equal(disc.body.allocationKey, k1);
  assert.equal(disc.body.slotIndex, 1);

  // Unassigned slot 2 returns ready: false.
  const empty = await invoke('slot-readiness', { vmName: vm, instanceId: '501', slotIndex: 2 });
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.body.ready, false);

  // Cross-slot exchange is rejected!
  const bad = await invoke('exchange', {
    allocationKey: k0, reservationToken: tok0, repositoryOwner: 'example', repositoryName: 'repo',
    runId: '100', jobId: '10', attempt: '1', instanceId: '501', slotIndex: 1,
  });
  assert.equal(bad.statusCode, 409);

  // Valid exchange for slot 0 and slot 1 produces distinct JIT configs & runner names!
  const ex0 = await invoke('exchange', {
    allocationKey: k0, reservationToken: tok0, repositoryOwner: 'example', repositoryName: 'repo',
    runId: '100', jobId: '10', attempt: '1', instanceId: '501', slotIndex: 0,
  });
  const ex1 = await invoke('exchange', {
    allocationKey: k1, reservationToken: tok1, repositoryOwner: 'example', repositoryName: 'repo',
    runId: '100', jobId: '11', attempt: '1', instanceId: '501', slotIndex: 1,
  });
  assert.equal(ex0.statusCode, 200);
  assert.equal(ex1.statusCode, 200);
  assert.equal(ex0.body.runnerName, slotRunnerName(vm, 0, 2));
  assert.equal(ex1.body.runnerName, slotRunnerName(vm, 1, 2));
  assert.notEqual(ex0.body.runnerId, ex1.body.runnerId);
  assert.notEqual(ex0.body.encodedJitConfig, ex1.body.encodedJitConfig);
  assert.equal(minted.length, 2);

  // Replay on slot 1 is rejected.
  const replay = await invoke('exchange', {
    allocationKey: k1, reservationToken: tok1, repositoryOwner: 'example', repositoryName: 'repo',
    runId: '100', jobId: '11', attempt: '1', instanceId: '501', slotIndex: 1,
  });
  assert.equal(replay.statusCode, 409);
});

test('multi-slot association, worker-control, recovery, dispatcher, and retirement gate VM stop/delete until last slot', async () => {
  const db = makeStore();
  const ev0 = jobEvent(20), ev1 = jobEvent(21);
  const k0 = identity(ev0).key, k1 = identity(ev1).key;
  const vm = identity(ev0).name;
  const r0 = slotRunnerName(vm, 0, 2), r1 = slotRunnerName(vm, 1, 2);
  const tok0 = '00000000-0000-4000-8000-000000000100';
  const tok1 = '00000000-0000-4000-8000-000000000101';
  const claim0 = '00000000-0000-4000-8000-000000000200';
  const claim1 = '00000000-0000-4000-8000-000000000201';
  const incarnation = '2026-10-05T00:00:00.000Z';
  const labels = ['self-hosted', 'fixture-route'];
  const boot0 = { version: 1, state: 'issued', claimId: claim0, runnerId: 70, runnerName: r0, runnerLabels: labels, expiresAtMs: 700000, issuedAtMs: 100000, releaseBeforeMs: 190000, providerExpiresAtMs: null };
  const boot1 = { version: 1, state: 'issued', claimId: claim1, runnerId: 71, runnerName: r1, runnerLabels: labels, expiresAtMs: 700000, issuedAtMs: 100000, releaseBeforeMs: 190000, providerExpiresAtMs: null };
  const common = {
    name: vm, vmName: vm, hostAllocationKey: k0, runnersPerVm: 2, state: 'active',
    zone: baseCfg.zone, project: baseCfg.project, instanceId: '900',
    instanceCreationTimestamp: incarnation,
    workerServiceAccountEmail: baseCfg.workerServiceAccountEmail,
    workerServiceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
    brokerUrl: baseCfg.brokerUrl, bootstrapExpiresAtMs: 700000,
  };
  db.data['provisioning_pools/global'] = {
    entries: JSON.stringify({
      [k0]: { ...common, slotIndex: 0, runnerName: r0, token: tok0, bootstrap: boot0, runnerIdentity: { id: 70, name: r0, labels } },
      [k1]: { ...common, slotIndex: 1, runnerName: r1, token: tok1, reusedVm: true, bootstrap: boot1, runnerIdentity: { id: 71, name: r1, labels } },
    }),
  };
  db.data[`job_provisioning/${k0}`] = { done: false, state: 'active', event: JSON.stringify(ev0), bootstrap: JSON.stringify(boot0) };
  db.data[`job_provisioning/${k1}`] = { done: false, state: 'active', event: JSON.stringify(ev1), bootstrap: JSON.stringify(boot1) };

  // Actual-job association distinguishes sibling slots cleanly on the shared VM.
  const assoc = createActualJobAssociation({ firestore: db.firestore, repositoryOwner: 'example', repositoryName: 'repo', clock: () => 120000 });
  assert.equal((await assoc.observe({ ...ev0, action: 'completed', runner_id: 70, runner_name: r0 })).status, 'completed');
  assert.equal((await assoc.observe({ ...ev1, action: 'completed', runner_id: 71, runner_name: r1 })).status, 'completed');

  const zoneLink = `https://www.googleapis.com/compute/v1/projects/${baseCfg.project}/zones/${baseCfg.zone}`;
  let vmStatus = 'RUNNING';
  const computeCalls = [];
  const vmObj = () => ({
    selfLink: `${zoneLink}/instances/${vm}`, zone: zoneLink, name: vm, id: '900',
    status: vmStatus, creationTimestamp: incarnation,
    labels: { purpose: 'github-runner' },
    scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE', automaticRestart: false },
    serviceAccounts: [{ email: baseCfg.workerServiceAccountEmail, scopes: [] }],
    networkInterfaces: [{ networkIP: '10.0.0.2', network: 'net', subnetwork: 'sub' }],
    metadata: {
      items: [
        { key: 'allocation-key', value: k0 }, { key: 'reservation-token', value: tok0 },
        { key: 'repo-owner', value: 'example' }, { key: 'repo-name', value: 'repo' },
        { key: 'run-id', value: '100' }, { key: 'job-id', value: '20' }, { key: 'run-attempt', value: '1' },
        { key: 'vm-id', value: vm }, { key: 'allocation-broker-url', value: baseCfg.brokerUrl },
        { key: 'runner-count', value: '2' }, { key: 'worker-profile', value: 'trusted-private-multi-runner' },
        { key: 'bootstrap-expires-at-ms', value: '700000' },
      ],
    },
  });
  const compute = {
    async get() {
      if (vmStatus === 'ABSENT') throw Object.assign(new Error('not found'), { code: 5 });
      return [vmObj()];
    },
    async stop() { computeCalls.push('stop'); vmStatus = 'TERMINATED'; },
    async delete() { computeCalls.push('delete'); vmStatus = 'ABSENT'; },
  };
  let runners = [
    { id: 70, name: r0, busy: false, labels: labels.map(name => ({ name })) },
    { id: 71, name: r1, busy: true, labels: labels.map(name => ({ name })) },
  ];
  const runnerAdapter = {
    async listRunnerPage() { return { total_count: runners.length, runners }; },
    async inspectOwnedRunner({ runnerId }) {
      const row = runners.find(r => r.id === runnerId);
      return row ? { status: 'present', busy: row.busy } : { status: 'absent' };
    },
    async deregisterOwnedRunner({ runnerId }) {
      runners = runners.filter(r => r.id !== runnerId);
      return { status: 'absent' };
    },
  };

  // Recovery verifies multi-runner metadata and reused slot hostAllocationKey!
  const recovery = createAllocationRecovery({
    ...baseCfg, firestore: db.firestore, compute, cloudBuild: { getBuild: async () => [{}] },
    clock: () => 120000,
  });
  assert.equal((await recovery.hydrateAllocation(k1)).reason, 'receipt-or-association-present');

  // Retire slot 0 while slot 1 is still active and busy!
  const retirement = createRetirementController({
    firestore: db.firestore, compute, runnerAdapter,
    projectId: baseCfg.project, repositoryOwner: 'example', repositoryName: 'repo',
    approvedQuiescence: true, workerStopQualified: true,
  });
  const req0 = { key: k0, token: tok0, name: vm, zone: baseCfg.zone, project: baseCfg.project, instanceId: '900', instanceCreationTimestamp: incarnation, claimId: claim0 };
  const req1 = { key: k1, token: tok1, name: vm, zone: baseCfg.zone, project: baseCfg.project, instanceId: '900', instanceCreationTimestamp: incarnation, claimId: claim1 };

  const res0 = await retirement.retireAllocation(req0);
  assert.deepEqual(res0, { status: 'slot_retired', sharedVmRetained: true });
  assert.deepEqual(computeCalls, []); // MUST NOT stop or delete shared VM!
  assert.equal(runners.length, 1);
  assert.equal(runners[0].id, 71);
  assert.deepEqual(db.pool()[k1].consumedSlotIndices, [0]); // Slot 0 permanently consumed!

  // Now slot 1 finishes. Dispatch drain + stop through worker-control with slotIndex!
  runners[0].busy = false;
  assert.deepEqual(await retirement.requestDrain(req1), { status: 'intent_recorded', phase: 'drain', sideEffectsEnabled: false });
  const workerControl = createWorkerControl({
    firestore: db.firestore,
    verifyIdentity: async () => ({
      instanceId: '900', incarnation, project: baseCfg.project, zone: baseCfg.zone, name: vm,
      serviceAccountEmail: baseCfg.workerServiceAccountEmail,
      serviceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
      checkedAtMs: 120000, expiresAtMs: 300000,
    }),
    infrastructureConfig: {
      PROJECT_ID: baseCfg.project, DEFAULT_ZONE: baseCfg.zone,
      WORKER_SERVICE_ACCOUNT: baseCfg.workerServiceAccountEmail,
      WORKER_SERVICE_ACCOUNT_UNIQUE_ID: baseCfg.workerServiceAccountUniqueId,
    },
    repositoryOwner: 'example', repositoryName: 'repo',
    enabled: true, clock: () => 120000,
  });
  const dispatcher = createLifecycleDispatcher({
    firestore: db.firestore, compute, runnerAdapter, workerControl,
    projectId: baseCfg.project, repositoryOwner: 'example', repositoryName: 'repo',
    dispatchEnabled: true, workerDrainQualified: true, workerStopQualified: true,
    approvedQuiescence: true, clock: () => 120000,
  });
  // Dispatch drain leaves ack pending until worker submits slotIndex-matched ack.
  assert.equal((await dispatcher.dispatchIntent({ ...req1, phase: 'drain' })).status, 'preserved');
  const drainOp = db.pool()[k1].lifecycle.drain.dispatch;
  const envelope = { version: 1, dispatchId: drainOp.dispatchId, phase: 'drain', binding: drainOp.binding, evidenceSha256: drainOp.evidenceSha256 };
  const workerBody = {
    allocationKey: k1, reservationToken: tok1, repositoryOwner: 'example', repositoryName: 'repo',
    runId: '100', jobId: '21', attempt: '1', instanceId: '900', runnerId: 71, runnerName: r1,
    incarnation, slotIndex: 1,
  };
  const callWc = async (route, body) => {
    const rawBody = Buffer.from(JSON.stringify(body));
    const res = { statusCode: 0, body: null, set() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await workerControl.handle({ path: `/bootstrap/worker-control/${route}`, originalUrl: `/bootstrap/worker-control/${route}`, method: 'POST', get: () => 'Bearer ' + 'a'.repeat(80), is: () => true, body, rawBody }, res);
    return res;
  };
  // Wrong slotIndex is rejected!
  assert.equal((await callWc('poll', { ...workerBody, slotIndex: 0 })).statusCode, 409);
  assert.equal((await callWc('ack', { worker: workerBody, operation: envelope, state: 'drained' })).statusCode, 200);
  // Last slot with vmStatus TERMINATED can now retire & delete the VM!
  vmStatus = 'TERMINATED';
  const res1 = await retirement.retireAllocation(req1);
  assert.deepEqual(res1, { status: 'retired' });
  assert.deepEqual(computeCalls, ['delete']);
  assert.deepEqual(db.pool(), {});
});

test('webhook-runtime passes RUNNERS_PER_VM to Cloud Build only when > 1', async () => {
  const db = makeStore();
  const builds = [];
  const env = {
    GOOGLE_CLOUD_PROJECT: 'example-project', DEFAULT_ZONE: 'us-central1-a',
    INSTANCE_TEMPLATE_NAME: 'fixture-template', MAX_RUNNER_VMS: '2', RUNNERS_PER_VM: '4',
    FIRESTORE_DATABASE_ID: 'runner-state', VM_CREATION_TIMEOUT_SECONDS: '600',
    GITHUB_WEBHOOK_SECRET_VERSION: 'projects/example-project/secrets/hook/versions/1',
    BUILDER_IMAGE: 'registry.example.invalid/builder@sha256:' + 'a'.repeat(64),
    WORKER_SERVICE_ACCOUNT: 'worker@example-project.iam.gserviceaccount.com',
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID: '123456',
    ALLOCATION_BROKER_URL: 'https://controller.example.invalid/bootstrap',
    GITHUB_REPOSITORY_ID: '1', GITHUB_REPO_OWNER: 'example', GITHUB_REPO_NAME: 'repo',
    CLOUDBUILD_SERVICE_ACCOUNT: 'builder@example-project.iam.gserviceaccount.com',
    RUNNER_ROUTING_LABEL: 'fixture-route',
    RUNNER_LABELS_JSON: JSON.stringify(['self-hosted', 'fixture-route']),
    REQUIRED_RUNNER_LABELS: JSON.stringify(['self-hosted', 'fixture-route']),
  };
  const runtime = createWebhookRuntime({
    environment: env,
    clients: {
      cloudBuild: { async createBuild(input) { builds.push(input); return [{ metadata: { build: { id: 'b1' } } }]; }, async getBuild() { return [{}]; } },
      compute: { async *aggregatedListAsync() {}, async get() { throw Object.assign(Error('not found'), { code: 5 }); } },
      secretManager: { async accessSecretVersion() { return [{ payload: { data: Buffer.from('secret') } }]; } },
      firestore: db.firestore,
      verifyPrivateRepository: async () => true,
    },
  });
  const ev = jobEvent(50);
  await runtime.createVMInstance('example', 'repo', 'main', identity(ev), '00000000-0000-4000-8000-000000000050', { ...ev, repo_id: 1, repo_private: true });
  assert.equal(builds.length, 1);
  assert.ok(builds[0].build.steps[0].env.includes('RUNNERS_PER_VM=4'));
});

test('coordinator fails closed and launches new VM when live VM identity mismatches anchor', async () => {
  for (const liveInstance of [
    { id: '999', creationTimestamp: '2026-10-05T00:00:00.000Z', status: 'RUNNING' },
    { id: '101', creationTimestamp: '2026-10-05T00:05:00.000Z', status: 'RUNNING' },
    { id: '101', creationTimestamp: '2026-10-05T00:00:00.000Z', status: 'STOPPING' },
    {},
  ]) {
    const db = makeStore();
    const ev1 = jobEvent(71);
    const k1 = identity(ev1).key;
    const vm1 = identity(ev1).name;
    db.data['provisioning_pools/global'] = {
      entries: JSON.stringify({
        [k1]: {
          name: vm1, vmName: vm1, hostAllocationKey: k1, slotIndex: 0, runnersPerVm: 2,
          runnerName: slotRunnerName(vm1, 0, 2),
          token: '00000000-0000-4000-8000-000000000701',
          state: 'active', zone: baseCfg.zone, project: baseCfg.project,
          instanceId: '101', instanceCreationTimestamp: '2026-10-05T00:00:00.000Z',
          workerServiceAccountEmail: baseCfg.workerServiceAccountEmail,
          workerServiceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
          brokerUrl: baseCfg.brokerUrl, bootstrapExpiresAtMs: 700000,
        },
      }),
    };
    const builds = [];
    const ctrl = coordinator({
      firestore: db.firestore,
      cloudBuild: {},
      compute: {
        async *aggregatedListAsync() {
          yield ['zones/us-central1-a', { instances: [{ name: vm1, ...liveInstance }] }];
        },
      },
      project: baseCfg.project,
      zone: baseCfg.zone,
      limit: 2,
      runnersPerVm: 2,
      workerServiceAccountEmail: baseCfg.workerServiceAccountEmail,
      workerServiceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
      brokerUrl: baseCfg.brokerUrl,
      clock: () => 100000,
      createBuild: async () => { builds.push(1); return { metadata: { build: { id: 'b-new' } } }; },
    });
    assert.equal(await ctrl.provision(jobEvent(72)), 'pending');
    assert.equal(builds.length, 1);
    const k2 = identity(jobEvent(72)).key;
    assert.notEqual(db.pool()[k2].name, vm1);
    assert.equal(db.pool()[k2].slotIndex, 0);
  }
});

test('reverse-order multi-slot retirement (slot 1 first, then slot 0) and missing bootstrap archive fail closed', async () => {
  const db = makeStore();
  const ev0 = jobEvent(80), ev1 = jobEvent(81);
  const k0 = identity(ev0).key, k1 = identity(ev1).key;
  const vm = identity(ev0).name;
  const r0 = slotRunnerName(vm, 0, 2), r1 = slotRunnerName(vm, 1, 2);
  const tok0 = '00000000-0000-4000-8000-000000000800';
  const tok1 = '00000000-0000-4000-8000-000000000801';
  const claim0 = '00000000-0000-4000-8000-000000000900';
  const claim1 = '00000000-0000-4000-8000-000000000901';
  const incarnation = '2026-10-05T00:00:00.000Z';
  const labels = ['self-hosted', 'fixture-route'];
  const boot0 = { version: 1, state: 'issued', claimId: claim0, runnerId: 80, runnerName: r0, runnerLabels: labels, expiresAtMs: 700000, issuedAtMs: 100000, releaseBeforeMs: 190000, providerExpiresAtMs: null };
  const boot1 = { version: 1, state: 'issued', claimId: claim1, runnerId: 81, runnerName: r1, runnerLabels: labels, expiresAtMs: 700000, issuedAtMs: 100000, releaseBeforeMs: 190000, providerExpiresAtMs: null };
  const common = {
    name: vm, vmName: vm, hostAllocationKey: k0, runnersPerVm: 2, state: 'active',
    zone: baseCfg.zone, project: baseCfg.project, instanceId: '950',
    instanceCreationTimestamp: incarnation,
    workerServiceAccountEmail: baseCfg.workerServiceAccountEmail,
    workerServiceAccountUniqueId: baseCfg.workerServiceAccountUniqueId,
    brokerUrl: baseCfg.brokerUrl, bootstrapExpiresAtMs: 700000,
  };
  db.data['provisioning_pools/global'] = {
    entries: JSON.stringify({
      [k0]: { ...common, slotIndex: 0, runnerName: r0, token: tok0, bootstrap: boot0, runnerIdentity: { id: 80, name: r0, labels } },
      [k1]: { ...common, slotIndex: 1, runnerName: r1, token: tok1, reusedVm: true, bootstrap: boot1, runnerIdentity: { id: 81, name: r1, labels } },
    }),
  };
  db.data[`job_provisioning/${k0}`] = { done: false, state: 'active', event: JSON.stringify(ev0), bootstrap: JSON.stringify(boot0) };
  db.data[`job_provisioning/${k1}`] = { done: false, state: 'active', event: JSON.stringify(ev1), bootstrap: JSON.stringify(boot1) };

  const assoc = createActualJobAssociation({ firestore: db.firestore, repositoryOwner: 'example', repositoryName: 'repo', clock: () => 120000 });
  assert.equal((await assoc.observe({ ...ev0, action: 'completed', runner_id: 80, runner_name: r0 })).status, 'completed');
  assert.equal((await assoc.observe({ ...ev1, action: 'completed', runner_id: 81, runner_name: r1 })).status, 'completed');

  const zoneLink = `https://www.googleapis.com/compute/v1/projects/${baseCfg.project}/zones/${baseCfg.zone}`;
  let vmStatus = 'RUNNING';
  const computeCalls = [];
  const compute = {
    async get() {
      if (vmStatus === 'ABSENT') throw Object.assign(new Error('not found'), { code: 5 });
      return [{
        selfLink: `${zoneLink}/instances/${vm}`, zone: zoneLink, name: vm, id: '950',
        status: vmStatus, creationTimestamp: incarnation,
        labels: { purpose: 'github-runner' },
        scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE', automaticRestart: false },
        serviceAccounts: [{ email: baseCfg.workerServiceAccountEmail, scopes: [] }],
        networkInterfaces: [{ networkIP: '10.0.0.2', network: 'net', subnetwork: 'sub' }],
        metadata: {
          items: [
            { key: 'allocation-key', value: k0 }, { key: 'reservation-token', value: tok0 },
            { key: 'repo-owner', value: 'example' }, { key: 'repo-name', value: 'repo' },
            { key: 'run-id', value: '100' }, { key: 'job-id', value: '80' }, { key: 'run-attempt', value: '1' },
            { key: 'vm-id', value: vm }, { key: 'allocation-broker-url', value: baseCfg.brokerUrl },
            { key: 'runner-count', value: '2' }, { key: 'worker-profile', value: 'trusted-private-multi-runner' },
            { key: 'bootstrap-expires-at-ms', value: '700000' },
          ],
        },
      }];
    },
    async stop() { computeCalls.push('stop'); vmStatus = 'TERMINATED'; },
    async delete() { computeCalls.push('delete'); vmStatus = 'ABSENT'; },
  };
  let runners = [
    { id: 80, name: r0, busy: false, labels: labels.map(name => ({ name })) },
    { id: 81, name: r1, busy: false, labels: labels.map(name => ({ name })) },
  ];
  const runnerAdapter = {
    async listRunnerPage() { return { total_count: runners.length, runners }; },
    async inspectOwnedRunner({ runnerId }) {
      const row = runners.find(r => r.id === runnerId);
      return row ? { status: 'present', busy: row.busy } : { status: 'absent' };
    },
    async deregisterOwnedRunner({ runnerId }) {
      runners = runners.filter(r => r.id !== runnerId);
      return { status: 'absent' };
    },
  };
  const retirement = createRetirementController({
    firestore: db.firestore, compute, runnerAdapter,
    projectId: baseCfg.project, repositoryOwner: 'example', repositoryName: 'repo',
    approvedQuiescence: true, workerStopQualified: true,
  });
  const req0 = { key: k0, token: tok0, name: vm, zone: baseCfg.zone, project: baseCfg.project, instanceId: '950', instanceCreationTimestamp: incarnation, claimId: claim0 };
  const req1 = { key: k1, token: tok1, name: vm, zone: baseCfg.zone, project: baseCfg.project, instanceId: '950', instanceCreationTimestamp: incarnation, claimId: claim1 };

  // Missing bootstrap returns preserved cleanly without throwing.
  delete db.data[`job_provisioning/${k1}`].bootstrap;
  const preserved = await retirement.retireAllocation(req1);
  assert.deepEqual(preserved, { status: 'preserved', reason: 'missing_terminal_ownership_proof' });
  assert.ok(db.pool()[k1]);

  // Restore bootstrap on slot 1, retire slot 1 first while slot 0 remains.
  db.data[`job_provisioning/${k1}`].bootstrap = JSON.stringify(boot1);
  const res1 = await retirement.retireAllocation(req1);
  assert.deepEqual(res1, { status: 'slot_retired', sharedVmRetained: true });
  assert.deepEqual(computeCalls, []);
  assert.deepEqual(db.pool()[k0].consumedSlotIndices, [1]);

  // Now retire slot 0 (last remaining slot) after VM stops -> deletes VM and clears pool.
  vmStatus = 'TERMINATED';
  const res0 = await retirement.retireAllocation(req0);
  assert.deepEqual(res0, { status: 'retired' });
  assert.deepEqual(computeCalls, ['delete']);
  assert.deepEqual(db.pool(), {});
});
