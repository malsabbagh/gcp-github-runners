'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {identity, slotRunnerName} = require('../../cloud-functions/webhook-handler/admission/job-identity');
const {coordinator} = require('../../cloud-functions/webhook-handler/provisioning/provisioning-state');
const {createAllocationBootstrapStore} = require('../../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-store');
const {createAllocationBootstrapBroker} = require('../../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-broker');
const {createActualJobAssociation, validatedActualCompletion} = require('../../cloud-functions/webhook-handler/worker-control/actual-job-association');
const {createAllocationRecovery} = require('../../cloud-functions/webhook-handler/recovery/allocation-recovery');
const {createWaitingRecovery} = require('../../cloud-functions/webhook-handler/recovery/waiting-recovery');
const {createScheduledRecovery} = require('../../cloud-functions/webhook-handler/recovery/scheduled-recovery');
const {createWorkerControl} = require('../../cloud-functions/webhook-handler/worker-control/worker-control');
const {createRetirementController} = require('../../cloud-functions/cleanup-function/retirement-controller');
const {createLifecycleDispatcher} = require('../../cloud-functions/cleanup-function/lifecycle-dispatcher');
const {knownReceipt, binding} = require('../../cloud-functions/cleanup-function/allocation-lifecycle');

const BACKEND = process.env.ACCEPTANCE_BACKEND || 'in-memory';
const PROJECT = 'demo-gcp-runner-local';
const DATABASE = 'runner-local-state';
const ZONE = 'us-central1-a';
const OWNER = 'example';
const REPO = 'fixture';
const ROUTE_LABEL = 'fixture-route';
const LABELS = ['self-hosted', ROUTE_LABEL];
const WORKER_SA = `worker@${PROJECT}.iam.gserviceaccount.com`;
const WORKER_UID = '123456789012345678901';
const BROKER_URL = 'https://controller.synthetic.invalid/bootstrap';
const ADMIN_UID = '999999999999999999999';
const SCHEDULER_UID = '888888888888888888888';

if (!['in-memory', 'emulator'].includes(BACKEND)) {
  throw Error(`Unsupported ACCEPTANCE_BACKEND: ${BACKEND}`);
}
if (BACKEND === 'emulator' && (
  process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18080' ||
  process.env.GOOGLE_CLOUD_PROJECT !== PROJECT ||
  process.env.FIRESTORE_DATABASE_ID !== DATABASE
)) {
  throw Error('Explicit synthetic loopback emulator target required');
}

function createInMemoryFirestore() {
  const store = new Map();
  let chain = Promise.resolve();
  const snap = path => ({
    exists: store.has(path),
    id: path.split('/').pop(),
    ref: docRef(path),
    data: () => (store.has(path) ? structuredClone(store.get(path)) : undefined),
  });
  function docRef(path) {
    return {
      path,
      id: path.split('/').pop(),
      async get() { return snap(path); },
      async set(data, opts) {
        if (opts?.merge && store.has(path)) {
          store.set(path, {...structuredClone(store.get(path)), ...structuredClone(data)});
        } else {
          store.set(path, structuredClone(data));
        }
      },
      async update(data) {
        if (!store.has(path)) throw Object.assign(Error('not found'), {code: 5});
        store.set(path, {...structuredClone(store.get(path)), ...structuredClone(data)});
      },
      async delete() { store.delete(path); },
    };
  }
  function makeQuery(collectionName, filters = [], order = null, after = null, limitCount = null) {
    return {
      where(field, op, value) { return makeQuery(collectionName, [...filters, {field, op, value}], order, after, limitCount); },
      orderBy(field, direction = 'asc') { return makeQuery(collectionName, filters, {field, direction}, after, limitCount); },
      startAfter(cursorVal) { return makeQuery(collectionName, filters, order, cursorVal, limitCount); },
      limit(n) { return makeQuery(collectionName, filters, order, after, n); },
      _execute() {
        const prefix = `${collectionName}/`;
        let rows = [];
        for (const [path, value] of store.entries()) {
          if (!path.startsWith(prefix) || path.slice(prefix.length).includes('/')) continue;
          const id = path.slice(prefix.length);
          const match = filters.every(f => {
            const actual = value[f.field];
            if (f.op === '==') return actual === f.value;
            if (f.op === '!=') return actual !== f.value;
            throw Error(`Unsupported query operator: ${f.op}`);
          });
          if (match) rows.push({path, id, data: value});
        }
        if (order) {
          const dir = order.direction === 'desc' ? -1 : 1;
          rows.sort((a, b) => {
            const av = order.field === '__name__' ? a.id : a.data[order.field];
            const bv = order.field === '__name__' ? b.id : b.data[order.field];
            return av < bv ? -dir : av > bv ? dir : 0;
          });
          if (after !== null && after !== undefined) {
            const afterKey = typeof after === 'object' && after.id ? after.id : after;
            rows = rows.filter(r => {
              const rv = order.field === '__name__' ? r.id : r.data[order.field];
              return dir === 1 ? rv > afterKey : rv < afterKey;
            });
          }
        }
        if (Number.isSafeInteger(limitCount)) rows = rows.slice(0, limitCount);
        const docs = rows.map(r => snap(r.path));
        return {docs, empty: docs.length === 0, size: docs.length};
      },
      async get() { return this._execute(); },
    };
  }
  return {
    doc: path => docRef(path),
    collection(name) {
      return {
        doc: id => docRef(`${name}/${id}`),
        where: (f, op, v) => makeQuery(name).where(f, op, v),
        orderBy: (f, d) => makeQuery(name).orderBy(f, d),
        limit: n => makeQuery(name).limit(n),
        async get() { return makeQuery(name).get(); },
      };
    },
    runTransaction(fn) {
      const pending = chain.then(async () => {
        const writes = [];
        const tx = {
          async get(target) {
            if (typeof target._execute === 'function') return target._execute();
            return snap(target.path);
          },
          async getAll(...refs) { return Promise.all(refs.map(r => snap(r.path))); },
          create(ref, data) {
            writes.push(() => {
              if (store.has(ref.path)) throw Object.assign(Error('already exists'), {code: 6});
              store.set(ref.path, structuredClone(data));
            });
          },
          set(ref, data, opts) {
            writes.push(() => {
              if (opts?.merge && store.has(ref.path)) {
                store.set(ref.path, {...structuredClone(store.get(ref.path)), ...structuredClone(data)});
              } else {
                store.set(ref.path, structuredClone(data));
              }
            });
          },
          update(ref, data) {
            writes.push(() => {
              if (!store.has(ref.path)) throw Object.assign(Error('not found'), {code: 5});
              store.set(ref.path, {...structuredClone(store.get(ref.path)), ...structuredClone(data)});
            });
          },
          delete(ref) { writes.push(() => { store.delete(ref.path); }); },
        };
        const result = await fn(tx);
        const backup = new Map(store);
        try {
          for (const apply of writes) apply();
        } catch (err) {
          store.clear();
          for (const [k, v] of backup.entries()) store.set(k, v);
          throw err;
        }
        return result;
      });
      chain = pending.catch(() => {});
      return pending;
    },
    async terminate() {},
  };
}

let db;
if (BACKEND === 'emulator') {
  const {Firestore} = require('@google-cloud/firestore');
  db = new Firestore({projectId: PROJECT, databaseId: DATABASE});
} else {
  db = createInMemoryFirestore();
}

const poolRef = () => db.doc('provisioning_pools/global');
const jobRef = key => db.doc(`job_provisioning/${key}`);
const cursorRef = name => db.doc(`provisioning_cursors/${name}`);

async function clean() {
  for (const name of ['job_provisioning', 'provisioning_pools', 'provisioning_cursors']) {
    const rows = await db.collection(name).get();
    await Promise.all(rows.docs.map(d => d.ref.delete()));
  }
}

async function readPool() {
  const snap = await poolRef().get();
  if (!snap.exists) return {};
  return JSON.parse(snap.data().entries);
}

async function readJob(key) {
  const snap = await jobRef(key).get();
  return snap.exists ? snap.data() : null;
}

const makeEvent = (jobId, {runId = '100', attempt = '1', action = 'queued', verifiedWebhook = true, labels = LABELS} = {}) => ({
  repo_owner: OWNER,
  repo_name: REPO,
  run_id: String(runId),
  job_id: String(jobId),
  run_attempt: String(attempt),
  action,
  verifiedWebhook,
  labels: [...labels],
});

const baseProfile = () => ({
  project: PROJECT,
  zone: ZONE,
  repositoryOwner: OWNER,
  repositoryName: REPO,
  workerServiceAccountEmail: WORKER_SA,
  workerServiceAccountUniqueId: WORKER_UID,
  brokerUrl: BROKER_URL,
  bootstrapTTLms: 600000,
  registeredLabels: [...LABELS],
  routingLabel: ROUTE_LABEL,
});

function createFakeCompute(nowRef) {
  const vms = new Map();
  let nextId = 10001;
  const calls = [];
  const compute = {
    vms,
    calls,
    createFromAllocation(allocation, key, {runnersPerVm = 1, creationIso} = {}) {
      const id = String(nextId++);
      const created = creationIso || new Date(nowRef()).toISOString();
      const base = `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/${ZONE}`;
      const meta = {
        'allocation-key': key,
        'reservation-token': allocation.token,
        'repo-owner': allocation.repoOwner || OWNER,
        'repo-name': allocation.repoName || REPO,
        'run-id': String(allocation.runId || '100'),
        'job-id': String(allocation.jobId || '1'),
        'run-attempt': String(allocation.runAttempt || '1'),
        'vm-id': allocation.name,
        'allocation-broker-url': BROKER_URL,
        'runner-count': String(runnersPerVm),
        'worker-profile': runnersPerVm > 1 ? 'trusted-private-multi-runner' : 'trusted-private-one-job',
        'bootstrap-expires-at-ms': String(nowRef() + 600000),
      };
      const vm = {
        id,
        name: allocation.name,
        status: 'RUNNING',
        creationTimestamp: created,
        zone: base,
        selfLink: `${base}/instances/${allocation.name}`,
        labels: {purpose: 'github-runner'},
        scheduling: {provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE', automaticRestart: false},
        serviceAccounts: [{email: WORKER_SA, scopes: []}],
        networkInterfaces: [{networkIP: '10.0.0.2', network: 'private-network', subnetwork: 'private-subnet', accessConfigs: []}],
        metadata: {items: Object.entries(meta).map(([k, v]) => ({key: k, value: v}))},
      };
      vms.set(allocation.name, vm);
      return vm;
    },
    async *aggregatedListAsync() {
      calls.push('aggregatedListAsync');
      yield [`zones/${ZONE}`, {instances: [...vms.values()].map(vm => structuredClone(vm))}];
    },
    async get({instance}) {
      calls.push(`get:${instance}`);
      const vm = vms.get(instance);
      if (!vm) throw Object.assign(Error('not found'), {code: 5});
      return [structuredClone(vm)];
    },
    async stop({instance}) {
      calls.push(`stop:${instance}`);
      const vm = vms.get(instance);
      if (!vm) throw Object.assign(Error('not found'), {code: 5});
      vm.status = 'TERMINATED';
    },
    async delete({instance}) {
      calls.push(`delete:${instance}`);
      vms.delete(instance);
    },
  };
  return compute;
}

function createFakeRunnerAdapter() {
  const runners = new Map();
  let nextRunnerId = 500;
  const adapter = {
    runners,
    mintJit: async ({runnerName, labels = LABELS}) => {
      const id = nextRunnerId++;
      runners.set(id, {id, name: runnerName, busy: false, labels: labels.map(name => ({name}))});
      return {
        encodedJitConfig: `synthetic-jit-${id}`,
        runnerId: id,
        runnerName,
        releaseBeforeMs: Date.now() + 60000,
        providerExpiresAtMs: null,
      };
    },
    async listRunnerPage({page, perPage}) {
      const all = [...runners.values()];
      return {total_count: all.length, runners: structuredClone(all.slice((page - 1) * perPage, page * perPage))};
    },
    async inspectOwnedRunner({runnerId}) {
      const r = runners.get(runnerId);
      return r ? {status: 'present', busy: r.busy} : {status: 'absent'};
    },
    async deregisterOwnedRunner({runnerId}) {
      runners.delete(runnerId);
      return {status: 'absent'};
    },
  };
  return adapter;
}

function makeWorkerControlHarness({nowRef, compute, runnerAdapter, approvedQuiescence = true, workerStopQualified = true, runnersPerVm = 1}) {
  const profile = baseProfile();
  const cfg = {
    PROJECT_ID: PROJECT,
    DEFAULT_ZONE: ZONE,
    WORKER_SERVICE_ACCOUNT: WORKER_SA,
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID: WORKER_UID,
  };
  const verifyIdentity = async (_assertion, allocation) => ({
    project: PROJECT,
    zone: ZONE,
    name: allocation.name,
    instanceId: allocation.instanceId,
    incarnation: allocation.incarnation,
    serviceAccountEmail: WORKER_SA,
    serviceAccountUniqueId: WORKER_UID,
    checkedAtMs: nowRef() - 10,
    expiresAtMs: nowRef() + 60000,
  });
  const workerControl = createWorkerControl({
    firestore: db,
    verifyIdentity,
    infrastructureConfig: cfg,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    enabled: true,
    clock: nowRef,
  });
  const retirement = createRetirementController({
    firestore: db,
    compute,
    runnerAdapter,
    projectId: PROJECT,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    approvedQuiescence,
    workerStopQualified,
  });
  const dispatcher = createLifecycleDispatcher({
    firestore: db,
    compute,
    runnerAdapter,
    workerControl,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    projectId: PROJECT,
    dispatchEnabled: true,
    approvedQuiescence,
    workerDrainQualified: true,
    workerStopQualified,
    clock: nowRef,
  });
  async function sendWorkerHttp(path, body, token = 'a'.repeat(80)) {
    const rawBody = Buffer.from(JSON.stringify(body));
    let statusCode, jsonBody;
    const req = {
      method: 'POST',
      path,
      originalUrl: path,
      rawBody,
      body,
      get: k => (k.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined),
      is: ct => ct === 'application/json',
    };
    const res = {
      set() {},
      status(code) { statusCode = code; return this; },
      json(payload) { jsonBody = payload; return this; },
    };
    await workerControl.handle(req, res);
    return {statusCode, body: jsonBody};
  }
  async function workerAckPhase(key, phase, targetState) {
    const entry = (await readPool())[key];
    const job = await readJob(key);
    const ev = JSON.parse(job.event);
    const receipt = knownReceipt({key, entry, job});
    const worker = {
      allocationKey: key,
      reservationToken: entry.token,
      repositoryOwner: ev.repo_owner,
      repositoryName: ev.repo_name,
      runId: String(ev.run_id),
      jobId: String(ev.job_id),
      attempt: String(ev.run_attempt || 1),
      instanceId: entry.instanceId,
      runnerId: receipt.runnerId,
      runnerName: receipt.runnerName,
      incarnation: entry.instanceCreationTimestamp,
      ...(runnersPerVm > 1 ? {slotIndex: entry.slotIndex} : {}),
    };
    const poll = await sendWorkerHttp('/worker-control/poll', worker);
    assert.equal(poll.statusCode, 200);
    assert.ok(poll.body.operation, `expected pending ${phase} operation`);
    assert.equal(poll.body.operation.phase, phase);
    const ack = await sendWorkerHttp('/worker-control/ack', {
      worker,
      operation: poll.body.operation,
      state: targetState,
    });
    assert.equal(ack.statusCode, 200);
    assert.equal(ack.body.ok, true);
    return {entry, worker};
  }
  return {workerControl, retirement, dispatcher, workerAckPhase, profile};
}

test.beforeEach(clean);
test.after(async () => { await clean(); await db.terminate(); });

test('scenario 1: happy-path runners_per_vm=1 full lifecycle releases capacity only after deletion', async () => {
  let now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const runnerAdapter = createFakeRunnerAdapter();
  const builds = new Map();
  let buildCalls = 0;
  const ev = makeEvent(101);
  const {key, name} = identity(ev);
  const ctrl = coordinator({
    ...baseProfile(),
    firestore: db,
    cloudBuild: {getBuild: async ({id}) => [builds.get(id)]},
    compute,
    limit: 1,
    clock: () => now,
    createBuild: async (event, allocation, token) => {
      buildCalls++;
      const buildId = `build-${buildCalls}`;
      builds.set(buildId, {id: buildId, status: 'SUCCESS'});
      compute.createFromAllocation({name: allocation.name, token, repoOwner: event.repo_owner, repoName: event.repo_name, runId: event.run_id, jobId: event.job_id, runAttempt: event.run_attempt}, key);
      return {metadata: {build: {id: buildId}}};
    },
  });
  assert.equal(await ctrl.provision(ev), 'pending');
  assert.equal(buildCalls, 1);

  const recovery = createAllocationRecovery({
    ...baseProfile(),
    firestore: db,
    compute,
    cloudBuild: {getBuild: async ({id}) => [builds.get(id)]},
    clock: () => now,
  });
  const hydrated = await recovery.hydrateAllocation(key);
  assert.equal(hydrated.status, 'hydrated');
  const boundEntry = (await readPool())[key];

  const store = createAllocationBootstrapStore({...baseProfile(), firestore: db, clock: () => now});
  let mints = 0;
  const broker = createAllocationBootstrapBroker({
    store,
    clock: () => now,
    jitProviderLifetimeQualified: true,
    verifyIdentity: async () => ({
      project: PROJECT,
      zone: ZONE,
      name,
      instanceId: boundEntry.instanceId,
      incarnation: boundEntry.instanceCreationTimestamp,
      serviceAccountEmail: WORKER_SA,
      serviceAccountUniqueId: WORKER_UID,
      checkedAtMs: now - 10,
      expiresAtMs: now + 60000,
    }),
    github: {mintJit: async req => { mints++; return runnerAdapter.mintJit({runnerName: req.runnerName}); }},
  });
  const req = {
    allocationKey: key, reservationToken: boundEntry.token,
    repositoryOwner: OWNER, repositoryName: REPO, runId: '100', jobId: '101', attempt: '1',
    instanceId: boundEntry.instanceId,
  };
  const exchanged = await broker.exchange(req, 'synthetic-id-token');
  assert.equal(exchanged.ok, true);
  assert.equal(mints, 1);
  assert.equal(JSON.stringify(await readPool()).includes('synthetic-jit-'), false);

  const runnerId = (await readPool())[key].bootstrap.runnerId;
  const association = createActualJobAssociation({...baseProfile(), firestore: db, clock: () => now + 10});
  assert.equal((await association.observe({...ev, action: 'in_progress', runner_id: runnerId, runner_name: name})).status, 'associated');
  assert.equal((await association.observe({...ev, action: 'completed', runner_id: runnerId, runner_name: name})).status, 'completed');
  await ctrl.complete({...ev, action: 'completed', verifiedWebhook: true});

  const {retirement, dispatcher, workerAckPhase} = makeWorkerControlHarness({nowRef: () => now, compute, runnerAdapter});
  const entry = (await readPool())[key];
  const retireReq = {
    key, token: entry.token, name, zone: ZONE, project: PROJECT,
    instanceId: entry.instanceId, instanceCreationTimestamp: entry.instanceCreationTimestamp,
    claimId: entry.bootstrap.claimId,
  };
  assert.equal((await retirement.requestDrain(retireReq)).status, 'intent_recorded');
  const firstDrain = await dispatcher.dispatchIntent({...retireReq, phase: 'drain'});
  assert.equal(firstDrain.status, 'preserved');
  await workerAckPhase(key, 'drain', 'drained');
  assert.equal((await dispatcher.dispatchIntent({...retireReq, phase: 'drain'})).status, 'acknowledged');

  assert.equal((await retirement.prepareStop(retireReq)).status, 'intent_recorded');
  const firstStop = await dispatcher.dispatchIntent({...retireReq, phase: 'stop'});
  assert.equal(firstStop.status, 'preserved');
  await workerAckPhase(key, 'stop', 'stopped');
  assert.equal((await dispatcher.dispatchIntent({...retireReq, phase: 'stop'})).status, 'acknowledged');

  const finalRetire = await retirement.retireAllocation(retireReq);
  assert.equal(finalRetire.status, 'retired');
  assert.equal(Object.keys(await readPool()).length, 0);
  assert.equal(compute.vms.has(name), false);
});

test('scenario 2: duplicate workflow_job.queued webhook creates one reservation and one submission', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  let submissions = 0;
  const ev = makeEvent(201);
  const ctrl = coordinator({
    ...baseProfile(), firestore: db, cloudBuild: {}, compute, limit: 1, clock: () => now,
    createBuild: async () => { submissions++; return {metadata: {build: {id: 'dup-build-1'}}}; },
  });
  const [r1, r2] = await Promise.all([ctrl.provision(ev), ctrl.provision(ev)]);
  assert.equal(submissions, 1);
  assert.ok([r1, r2].includes('pending'));
  assert.equal(Object.keys(await readPool()).length, 1);
  const r3 = await ctrl.provision(ev);
  assert.ok(['pending', 'capacity'].includes(r3));
  assert.equal(submissions, 1);
});

test('scenario 3: job cancelled before VM provisioning submission releases cleanly with zero builds', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  let submissions = 0;
  const ev = makeEvent(301);
  const {key} = identity(ev);
  const ctrl = coordinator({
    ...baseProfile(), firestore: db, cloudBuild: {}, compute, limit: 1, clock: () => now,
    createBuild: async () => {
      submissions++;
      const err = Error('cancelled before submit');
      err.code = 'BEFORE_SUBMIT';
      throw err;
    },
  });
  await ctrl.complete({...ev, action: 'cancelled', verifiedWebhook: true});
  assert.equal((await readJob(key)).done, true);
  assert.equal(await ctrl.provision(ev), 'completed');
  assert.equal(submissions, 0);
  assert.equal(Object.keys(await readPool()).length, 0);
});

test('scenario 4: job cancelled after VM provisioning submission retains ownership and blocks JIT release', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const ev = makeEvent(401);
  const {key, name} = identity(ev);
  const token = randomUUID();
  const vm = compute.createFromAllocation({name, token, jobId: '401'}, key);
  await poolRef().set({entries: JSON.stringify({[key]: {
    ...baseProfile(), name, token, state: 'active', instanceId: vm.id,
    instanceCreationTimestamp: vm.creationTimestamp, bootstrapExpiresAtMs: now + 600000,
  }})});
  await jobRef(key).set({done: false, state: 'pending', event: JSON.stringify(ev)});

  const store = createAllocationBootstrapStore({...baseProfile(), firestore: db, clock: () => now});
  let mints = 0, releaseBarrier, enteredBarrier;
  const barrier = new Promise(resolve => { releaseBarrier = resolve; });
  const entered = new Promise(resolve => { enteredBarrier = resolve; });
  const broker = createAllocationBootstrapBroker({
    store, clock: () => now, jitProviderLifetimeQualified: true,
    verifyIdentity: async () => ({
      project: PROJECT, zone: ZONE, name, instanceId: vm.id, incarnation: vm.creationTimestamp,
      serviceAccountEmail: WORKER_SA, serviceAccountUniqueId: WORKER_UID,
      checkedAtMs: now - 10, expiresAtMs: now + 60000,
    }),
    github: {mintJit: async () => {
      mints++; enteredBarrier(); await barrier;
      return {encodedJitConfig: 'synthetic-never-released', runnerId: 77, runnerName: name, releaseBeforeMs: now + 60000, providerExpiresAtMs: null};
    }},
  });
  const ctrl = coordinator({...baseProfile(), firestore: db, cloudBuild: {}, compute, limit: 1, clock: () => now, createBuild: async () => assert.fail('no build')});
  const pendingExchange = broker.exchange({
    allocationKey: key, reservationToken: token, repositoryOwner: OWNER, repositoryName: REPO,
    runId: '100', jobId: '401', attempt: '1', instanceId: vm.id,
  }, 'synthetic');
  await entered;
  try { await ctrl.complete({...ev, action: 'cancelled', verifiedWebhook: true}); } finally { releaseBarrier(); }
  assert.equal((await pendingExchange).ok, false);
  assert.equal(mints, 1);
  const saved = (await readPool())[key];
  assert.equal(saved.demandDone, true);
  assert.equal(saved.bootstrap.state, 'claimed');
  assert.equal(JSON.stringify(saved).includes('synthetic-never-released'), false);
});

test('scenario 5: uncertain provisioning submission reconciled by scheduled-recovery releases failed unissued slot', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const ev = makeEvent(501);
  const waitingEv = makeEvent(502);
  const {key} = identity(ev);
  let buildCalls = 0;
  const ctrl = coordinator({
    ...baseProfile(), firestore: db, cloudBuild: {}, compute, limit: 1, clock: () => now,
    createBuild: async () => { buildCalls++; throw Error('synthetic submit timeout'); },
  });
  await assert.rejects(() => ctrl.provision(ev));
  assert.equal(buildCalls, 1);
  assert.equal(Object.keys(await readPool()).length, 1);
  // Duplicate delivery must not double-submit the uncertain allocation.
  assert.equal(await ctrl.provision(ev), 'submitting');
  assert.equal(buildCalls, 1);
  // Record explicit failed build ID and waiting job to test scheduled recovery reconciliation.
  const entries = await readPool();
  entries[key].buildId = 'failed-build-501';
  entries[key].creationStarted = false;
  await poolRef().set({entries: JSON.stringify(entries)});
  await jobRef(identity(waitingEv).key).set({done: false, state: 'waiting', event: JSON.stringify(waitingEv)});

  const recovery = createAllocationRecovery({
    ...baseProfile(), firestore: db, compute,
    cloudBuild: {getBuild: async ({id}) => [{id, projectId: PROJECT, status: 'FAILURE', substitutions: {_INSTANCE_NAME: entries[key].name, _ALLOCATION_KEY: key, _RESERVATION_TOKEN: entries[key].token, _ZONE: ZONE}}]},
    clock: () => now,
  });
  const replayed = [];
  const waitingRecovery = createWaitingRecovery({
    firestore: db, batchSize: 10, isEligible: () => true,
    provisioning: {provision: async e => { replayed.push(e.job_id); return 'pending'; }},
  });
  const scheduled = createScheduledRecovery({
    firestore: db, recovery, retirement: null, dispatcher: null, waitingRecovery,
    enabled: true, expectedAudience: 'https://controller.synthetic.invalid',
    adminSubject: ADMIN_UID, schedulerSubject: SCHEDULER_UID,
    authenticateInvocation: async () => ({
      verified: true, role: 'scheduler', subject: SCHEDULER_UID,
      audience: 'https://controller.synthetic.invalid',
    }),
  });
  const out = await scheduled.runScheduled({});
  assert.equal(out.status, 'completed');
  assert.equal(Object.keys(await readPool()).length, 0);
  assert.deepEqual(replayed.sort(), ['501', '502']);
});

test('scenario 6: worker managed-instance identity mismatch at /bootstrap rejects and withholds JIT', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const ev = makeEvent(601);
  const {key, name} = identity(ev);
  const token = randomUUID();
  const vm = compute.createFromAllocation({name, token, jobId: '601'}, key);
  await poolRef().set({entries: JSON.stringify({[key]: {
    ...baseProfile(), name, token, state: 'active', instanceId: vm.id,
    instanceCreationTimestamp: vm.creationTimestamp, bootstrapExpiresAtMs: now + 600000,
  }})});
  await jobRef(key).set({done: false, state: 'pending', event: JSON.stringify(ev)});
  const store = createAllocationBootstrapStore({...baseProfile(), firestore: db, clock: () => now});
  let mints = 0;
  const broker = createAllocationBootstrapBroker({
    store, clock: () => now, jitProviderLifetimeQualified: true,
    verifyIdentity: async () => ({
      project: PROJECT, zone: ZONE, name, instanceId: '99999999', incarnation: vm.creationTimestamp,
      serviceAccountEmail: 'wrong-sa@demo-gcp-runner-local.iam.gserviceaccount.com',
      serviceAccountUniqueId: '000000000000000000000',
      checkedAtMs: now - 10, expiresAtMs: now + 60000,
    }),
    github: {mintJit: async () => { mints++; assert.fail('must never mint on identity mismatch'); }},
  });
  const res = await broker.exchange({
    allocationKey: key, reservationToken: token, repositoryOwner: OWNER, repositoryName: REPO,
    runId: '100', jobId: '601', attempt: '1', instanceId: vm.id,
  }, 'synthetic-forged');
  assert.equal(res.ok, false);
  assert.equal(mints, 0);
  assert.equal((await readPool())[key].bootstrap, undefined);
});

test('scenario 7: unexpected worker VM restart cannot replay an already-consumed /bootstrap claim', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const runnerAdapter = createFakeRunnerAdapter();
  const ev = makeEvent(701);
  const {key, name} = identity(ev);
  const token = randomUUID();
  const vm = compute.createFromAllocation({name, token, jobId: '701'}, key);
  await poolRef().set({entries: JSON.stringify({[key]: {
    ...baseProfile(), name, token, state: 'active', instanceId: vm.id,
    instanceCreationTimestamp: vm.creationTimestamp, bootstrapExpiresAtMs: now + 600000,
  }})});
  await jobRef(key).set({done: false, state: 'pending', event: JSON.stringify(ev)});
  const store = createAllocationBootstrapStore({...baseProfile(), firestore: db, clock: () => now});
  let mints = 0;
  const broker = createAllocationBootstrapBroker({
    store, clock: () => now, jitProviderLifetimeQualified: true,
    verifyIdentity: async () => ({
      project: PROJECT, zone: ZONE, name, instanceId: vm.id, incarnation: vm.creationTimestamp,
      serviceAccountEmail: WORKER_SA, serviceAccountUniqueId: WORKER_UID,
      checkedAtMs: now - 10, expiresAtMs: now + 60000,
    }),
    github: {mintJit: async req => { mints++; return runnerAdapter.mintJit({runnerName: req.runnerName}); }},
  });
  const req = {
    allocationKey: key, reservationToken: token, repositoryOwner: OWNER, repositoryName: REPO,
    runId: '100', jobId: '701', attempt: '1', instanceId: vm.id,
  };
  assert.equal((await broker.exchange(req, 'synthetic-boot-1')).ok, true);
  assert.equal(mints, 1);
  const replay = await broker.exchange(req, 'synthetic-boot-2-restart');
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'BOOTSTRAP_REPLAY_REJECTED');
  assert.equal(mints, 1);
});

test('scenario 8: actual-job association handles concurrent race and quarantines conflicting job', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const runnerAdapter = createFakeRunnerAdapter();
  const evA = makeEvent(801);
  const evB = makeEvent(802);
  const evConflict = makeEvent(803);
  const {key, name} = identity(evA);
  const token = randomUUID();
  const vm = compute.createFromAllocation({name, token, jobId: '801'}, key);
  await poolRef().set({entries: JSON.stringify({[key]: {
    ...baseProfile(), name, token, state: 'active', instanceId: vm.id,
    instanceCreationTimestamp: vm.creationTimestamp, bootstrapExpiresAtMs: now + 600000,
  }})});
  await jobRef(key).set({done: false, state: 'pending', event: JSON.stringify(evA)});
  const store = createAllocationBootstrapStore({...baseProfile(), firestore: db, clock: () => now});
  const broker = createAllocationBootstrapBroker({
    store, clock: () => now, jitProviderLifetimeQualified: true,
    verifyIdentity: async () => ({
      project: PROJECT, zone: ZONE, name, instanceId: vm.id, incarnation: vm.creationTimestamp,
      serviceAccountEmail: WORKER_SA, serviceAccountUniqueId: WORKER_UID,
      checkedAtMs: now - 10, expiresAtMs: now + 60000,
    }),
    github: {mintJit: async req => runnerAdapter.mintJit({runnerName: req.runnerName})},
  });
  const exchanged = await broker.exchange({
    allocationKey: key, reservationToken: token, repositoryOwner: OWNER, repositoryName: REPO,
    runId: '100', jobId: '801', attempt: '1', instanceId: vm.id,
  }, 'synthetic');
  assert.equal(exchanged.ok, true);
  const runnerId = (await readPool())[key].bootstrap.runnerId;
  const association = createActualJobAssociation({...baseProfile(), firestore: db, clock: () => now + 5});
  const [r1, r2] = await Promise.all([
    association.observe({...evB, action: 'in_progress', runner_id: runnerId, runner_name: name}),
    association.observe({...evB, action: 'completed', runner_id: runnerId, runner_name: name}),
  ]);
  assert.ok([r1.status, r2.status].includes('completed'));
  assert.equal(validatedActualCompletion({entry: (await readPool())[key], job: await readJob(key)}), true);

  // Conflicting different job on the same issued runner records a sticky conflict.
  const conflictRes = await association.observe({...evConflict, action: 'in_progress', runner_id: runnerId, runner_name: name});
  assert.equal(conflictRes.status, 'conflict');
  assert.ok((await readPool())[key].associationConflict);
  assert.equal(validatedActualCompletion({entry: (await readPool())[key], job: await readJob(key)}), false);
});

test('scenario 9: retirement holds capacity while VM is RUNNING or STOPPING and releases only on NOT_FOUND', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const runnerAdapter = createFakeRunnerAdapter();
  const ev = makeEvent(901);
  const {key, name} = identity(ev);
  const token = randomUUID();
  const claimId = randomUUID();
  const runnerId = 909;
  const vm = compute.createFromAllocation({name, token, jobId: '901'}, key);
  const bootstrap = {version: 1, state: 'issued', claimId, runnerId, runnerName: name, runnerLabels: LABELS};
  const entry = {
    ...baseProfile(), name, token, state: 'active', instanceId: vm.id,
    instanceCreationTimestamp: vm.creationTimestamp, demandDone: true, creationStarted: true,
    bootstrapExpiresAtMs: now + 600000, bootstrap, runnerIdentity: {id: runnerId, name, labels: LABELS},
  };
  const completion = {
    verifiedWebhook: true, runnerId, runnerName: name, jobId: '901', runId: '100',
    runAttempt: '1', repositoryOwner: OWNER, repositoryName: REPO,
  };
  await poolRef().set({entries: JSON.stringify({[key]: entry})});
  await jobRef(key).set({done: true, event: JSON.stringify(ev), bootstrap: JSON.stringify(bootstrap), completion: JSON.stringify(completion)});
  const bound = binding(key, entry, knownReceipt({key, entry, job: await readJob(key)}));
  const lifecycle = {};
  for (const phase of ['drain', 'stop']) {
    const dispatchId = randomUUID();
    lifecycle[phase] = {
      version: 1, state: 'requested', binding: bound, actualCompletion: JSON.stringify(completion), sideEffectsEnabled: false,
      dispatch: {
        version: 1, dispatchId, phase, binding: bound, evidenceSha256: 'a'.repeat(64),
        state: 'acknowledged', startedAtMs: 1, observedAtMs: 2,
        acknowledgement: {version: 1, dispatchId, phase, binding: bound, evidenceSha256: 'a'.repeat(64),
          authenticated: true, incarnationFenced: true, state: phase === 'drain' ? 'drained' : 'stopped'},
      },
    };
  }
  entry.lifecycle = lifecycle;
  await poolRef().set({entries: JSON.stringify({[key]: entry})});
  await jobRef(key).update({lifecycle: JSON.stringify(lifecycle)});

  const retirement = createRetirementController({
    firestore: db, compute, runnerAdapter, projectId: PROJECT, repositoryOwner: OWNER, repositoryName: REPO,
    approvedQuiescence: true, workerStopQualified: true,
  });
  const req = {key, token, name, zone: ZONE, project: PROJECT, instanceId: vm.id, instanceCreationTimestamp: vm.creationTimestamp, claimId};
  // Override stop so the first call leaves VM in STOPPING instead of immediately TERMINATED.
  const origStop = compute.stop.bind(compute);
  const origDelete = compute.delete.bind(compute);
  let stopCalls = 0;
  compute.stop = async args => {
    stopCalls++;
    if (stopCalls === 1) { compute.vms.get(name).status = 'STOPPING'; return; }
    return origStop(args);
  };
  assert.equal((await retirement.retireAllocation(req)).status, 'preserved');
  assert.equal(Object.keys(await readPool()).length, 1);
  assert.equal(compute.vms.get(name)?.status, 'STOPPING');
  // While VM reports STOPPING, slot remains charged with no delete call.
  assert.equal((await retirement.retireAllocation(req)).status, 'preserved');
  assert.equal(Object.keys(await readPool()).length, 1);
  assert.equal(compute.calls.filter(c => c.startsWith('delete:')).length, 0);
  // Once VM reaches TERMINATED, retirement deletes it and releases capacity only after NOT_FOUND.
  vm.status = 'TERMINATED';
  assert.equal((await retirement.retireAllocation(req)).status, 'retired');
  assert.equal(compute.calls.filter(c => c.startsWith('delete:')).length, 1);
  assert.equal(compute.vms.has(name), false);
  assert.equal(Object.keys(await readPool()).length, 0);
});

test('scenario 10: multi-runner (runners_per_vm=4) retires slots 0..2 via slot_retired and deletes VM on final slot 3', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const runnerAdapter = createFakeRunnerAdapter();
  const ev0 = makeEvent(1000);
  const host = identity(ev0);
  const vm = compute.createFromAllocation({name: host.name, token: randomUUID(), jobId: '1000'}, host.key, {runnersPerVm: 4});
  const entries = {};
  const slotMeta = [];
  for (let i = 0; i < 4; i++) {
    const ev = makeEvent(1000 + i);
    const {key} = identity(ev);
    const token = randomUUID();
    const claimId = randomUUID();
    const runnerId = 1000 + i;
    const runnerName = slotRunnerName(host.name, i, 4);
    const bootstrap = {version: 1, state: 'issued', claimId, runnerId, runnerName, runnerLabels: LABELS};
    const entry = {
      ...baseProfile(), name: host.name, token, state: 'active', instanceId: vm.id,
      instanceCreationTimestamp: vm.creationTimestamp, demandDone: true, creationStarted: true,
      bootstrapExpiresAtMs: now + 600000, bootstrap, runnerIdentity: {id: runnerId, name: runnerName, labels: LABELS},
      runnersPerVm: 4, slotIndex: i, runnerName, consumedSlotIndices: [],
      ...(i > 0 ? {reusedVm: true, hostAllocationKey: host.key} : {}),
    };
    if (i === 0) {
      // Align VM metadata reservation-token to host slot 0.
      const items = vm.metadata.items.map(it => it.key === 'reservation-token' ? {key: it.key, value: token} : it);
      vm.metadata.items = items;
    }
    const completion = {
      verifiedWebhook: true, runnerId, runnerName, jobId: String(1000 + i), runId: '100',
      runAttempt: '1', repositoryOwner: OWNER, repositoryName: REPO,
    };
    entries[key] = entry;
    await jobRef(key).set({done: true, event: JSON.stringify(ev), bootstrap: JSON.stringify(bootstrap), completion: JSON.stringify(completion)});
    slotMeta.push({key, token, claimId, runnerId, runnerName, completion});
  }
  await poolRef().set({entries: JSON.stringify(entries)});

  const retirement = createRetirementController({
    firestore: db, compute, runnerAdapter, projectId: PROJECT, repositoryOwner: OWNER, repositoryName: REPO,
    approvedQuiescence: true, workerStopQualified: true,
  });

  // Retire slots 0, 1, 2: VM must stay RUNNING with zero stop/delete calls.
  for (let i = 0; i < 3; i++) {
    const s = slotMeta[i];
    const req = {key: s.key, token: s.token, name: host.name, zone: ZONE, project: PROJECT, instanceId: vm.id, instanceCreationTimestamp: vm.creationTimestamp, claimId: s.claimId};
    const res = await retirement.retireAllocation(req);
    assert.equal(res.status, 'slot_retired');
    assert.equal(compute.vms.has(host.name), true);
    assert.equal(compute.calls.filter(c => c.startsWith('stop:') || c.startsWith('delete:')).length, 0);
    const remaining = await readPool();
    assert.equal(remaining[s.key], undefined);
    for (const [, other] of Object.entries(remaining)) {
      assert.ok(other.consumedSlotIndices.includes(i));
    }
  }

  // Final slot 3 requires drain/stop intents before terminating and deleting the VM.
  const finalSlot = slotMeta[3];
  const finalReq = {
    key: finalSlot.key, token: finalSlot.token, name: host.name, zone: ZONE, project: PROJECT,
    instanceId: vm.id, instanceCreationTimestamp: vm.creationTimestamp, claimId: finalSlot.claimId,
  };
  assert.equal((await retirement.retireAllocation(finalReq)).status, 'preserved');
  const finalEntry = (await readPool())[finalSlot.key];
  const finalJob = await readJob(finalSlot.key);
  const bound = binding(finalSlot.key, finalEntry, knownReceipt({key: finalSlot.key, entry: finalEntry, job: finalJob}));
  const lifecycle = {};
  for (const phase of ['drain', 'stop']) {
    const dispatchId = randomUUID();
    lifecycle[phase] = {
      version: 1, state: 'requested', binding: bound, actualCompletion: JSON.stringify(finalSlot.completion), sideEffectsEnabled: false,
      dispatch: {
        version: 1, dispatchId, phase, binding: bound, evidenceSha256: 'b'.repeat(64),
        state: 'acknowledged', startedAtMs: 1, observedAtMs: 2,
        acknowledgement: {version: 1, dispatchId, phase, binding: bound, evidenceSha256: 'b'.repeat(64),
          authenticated: true, incarnationFenced: true, state: phase === 'drain' ? 'drained' : 'stopped'},
      },
    };
  }
  finalEntry.lifecycle = lifecycle;
  await poolRef().set({entries: JSON.stringify({[finalSlot.key]: finalEntry})});
  await jobRef(finalSlot.key).update({lifecycle: JSON.stringify(lifecycle)});

  assert.equal((await retirement.retireAllocation(finalReq)).status, 'retired');
  assert.equal(compute.calls.filter(c => c.startsWith('stop:')).length, 1);
  assert.equal(compute.calls.filter(c => c.startsWith('delete:')).length, 1);
  assert.equal(compute.vms.has(host.name), false);
  assert.equal(Object.keys(await readPool()).length, 0);
});

test('scenario 11: multi-profile pools enforce independent capacity, template-pinned slot reuse, and ambiguity fail-closed', async () => {
  const { resolveRunnerProfile } = require('../../cloud-functions/shared-domain/allocation-domain');
  const now = Date.parse('2026-10-06T00:00:00.000Z');
  const compute = createFakeCompute(() => now);
  const fastProfile = {
    name: 'fast',
    instanceTemplateName: 'runner-fast-tpl',
    routingLabel: 'gcp-fast',
    requiredRunnerLabels: ['self-hosted', 'gcp-fast'],
    registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
    maxRunnerVms: 2,
    runnersPerVm: 4,
    zones: [ZONE],
  };
  const heavyProfile = {
    name: 'heavy',
    instanceTemplateName: 'runner-heavy-tpl',
    routingLabel: 'gcp-heavy',
    requiredRunnerLabels: ['self-hosted', 'gcp-heavy'],
    registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-heavy'],
    maxRunnerVms: 1,
    runnersPerVm: 1,
    zones: [ZONE],
  };
  const defaultProfile = {
    name: 'default',
    instanceTemplateName: 'runner-default-tpl',
    routingLabel: 'gcp-one-job',
    requiredRunnerLabels: ['self-hosted', 'gcp-one-job'],
    registeredRunnerLabels: LABELS,
    maxRunnerVms: 1,
    runnersPerVm: 1,
    zones: [ZONE],
  };
  const profiles = [fastProfile, heavyProfile];
  const resolveProfile = ev => resolveRunnerProfile(ev.labels, profiles, defaultProfile);
  const created = [];
  const origAgg = compute.aggregatedListAsync.bind(compute);
  compute.aggregatedListAsync = async function* (args) {
    for await (const [scopeName, scope] of origAgg(args)) {
      yield [scopeName, {
        ...scope,
        instances: (scope.instances || []).map(inst => {
          const entry = created.find(c => c.name === inst.name);
          return entry && entry.profileName !== 'default'
            ? { ...inst, labels: { ...(inst.labels || {}), 'worker-pool': entry.profileName } }
            : inst;
        }),
      }];
    }
  };
  const prov = coordinator({
    firestore: db,
    compute,
    project: PROJECT,
    zone: ZONE,
    limit: 1,
    runnersPerVm: 1,
    instanceTemplateName: defaultProfile.instanceTemplateName,
    runnerProfiles: profiles,
    resolveProfile,
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    createBuild: async (_ev, allocation, token, reservation) => {
      created.push({
        key: allocation.key,
        name: allocation.name,
        token,
        profileName: reservation.profileName,
        instanceTemplateName: reservation.instanceTemplateName,
      });
      return { metadata: { build: { id: `direct:${allocation.key.slice(0, 12)}` } } };
    },
  });

  // Fill heavy pool (maxRunnerVms=1).
  const heavy1 = { ...makeEvent(2001), labels: ['self-hosted', 'gcp-heavy'] };
  const heavy2 = { ...makeEvent(2002), labels: ['self-hosted', 'gcp-heavy'] };
  assert.equal(await prov.provision(heavy1), 'pending');
  assert.equal(await prov.provision(heavy2), 'capacity');

  // Saturated heavy pool must NOT block fast pool.
  const fast1 = { ...makeEvent(2003), labels: ['self-hosted', 'gcp-fast'] };
  assert.equal(await prov.provision(fast1), 'pending');
  const fast1Key = identity(fast1).key;
  const poolAfterFast1 = await readPool();
  assert.equal(poolAfterFast1[fast1Key].profileName, 'fast');
  assert.equal(poolAfterFast1[fast1Key].instanceTemplateName, 'runner-fast-tpl');
  assert.equal(poolAfterFast1[identity(heavy1).key].profileName, 'heavy');
  assert.equal(poolAfterFast1[identity(heavy1).key].instanceTemplateName, 'runner-heavy-tpl');

  // Hydrate fast1 VM as live active anchor and confirm fast2 reuses its slot
  // while a mismatched template job does not share the VM.
  const fastVm = compute.createFromAllocation(
    { name: poolAfterFast1[fast1Key].name, token: poolAfterFast1[fast1Key].token, jobId: '2003' },
    fast1Key,
    { runnersPerVm: 4 }
  );
  fastVm.labels = { purpose: 'github-runner', 'worker-pool': 'fast' };
  fastVm.metadata.items.push({ key: 'worker-pool', value: 'fast' });
  poolAfterFast1[fast1Key].state = 'active';
  poolAfterFast1[fast1Key].instanceId = fastVm.id;
  poolAfterFast1[fast1Key].instanceCreationTimestamp = fastVm.creationTimestamp;
  await poolRef().set({ entries: JSON.stringify(poolAfterFast1) });

  const fast2 = { ...makeEvent(2004), labels: ['self-hosted', 'gcp-fast'] };
  assert.equal(await prov.provision(fast2), 'active');
  const poolAfterFast2 = await readPool();
  assert.equal(poolAfterFast2[identity(fast2).key].name, poolAfterFast1[fast1Key].name);
  assert.equal(poolAfterFast2[identity(fast2).key].slotIndex, 1);
  assert.equal(poolAfterFast2[identity(fast2).key].profileName, 'fast');
  assert.equal(poolAfterFast2[identity(fast2).key].instanceTemplateName, 'runner-fast-tpl');

  // Verify /bootstrap slot-readiness (broker.inspectSlot) forwards profileName for named multi-runner profile.
  const fastStore = createAllocationBootstrapStore({
    firestore: db,
    project: PROJECT,
    zone: ZONE,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    registeredLabels: LABELS,
    routingLabel: ROUTE_LABEL,
    runnerProfiles: profiles,
    clock: () => now,
  });
  const fastBroker = createAllocationBootstrapBroker({
    store: fastStore,
    verifyIdentity: async (_assertion, assignment) => ({
      incarnation: assignment.incarnation,
      instanceId: assignment.instanceId,
      name: assignment.name,
    }),
    github: { mintJit: async () => { throw new Error('unused'); } },
    jitProviderLifetimeQualified: true,
    clock: () => now,
  });
  const fastSlotReadiness = await fastBroker.inspectSlot(
    { vmName: fastVm.name, instanceId: fastVm.id, slotIndex: 1 },
    'synthetic-assertion'
  );
  assert.equal(fastSlotReadiness.ok, true);
  assert.equal(fastSlotReadiness.ready, true);
  assert.equal(fastSlotReadiness.slotIndex, 1);
  assert.equal(fastSlotReadiness.profileName, 'fast');
  assert.equal(fastSlotReadiness.allocationKey, identity(fast2).key);

  // Ambiguous label match (matches two profiles) must fail closed.
  const overlapping = {
    name: 'fast-dup',
    instanceTemplateName: 'runner-fast-dup-tpl',
    routingLabel: 'gcp-fast',
    requiredRunnerLabels: ['self-hosted', 'gcp-fast'],
    registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
    maxRunnerVms: 1,
    runnersPerVm: 1,
    zones: [ZONE],
  };
  assert.throws(
    () => resolveRunnerProfile(['self-hosted', 'gcp-fast'], [fastProfile, overlapping], defaultProfile),
    err => err.code === 'RUNNER_PROFILE_AMBIGUOUS'
  );
});

test('scenario 12: warm-standby fast pool instant slot-0 claim, async replenishment, and off-hours scale-to-zero drain', async () => {
  const { createWarmPoolReconciler } = require('../../cloud-functions/webhook-handler/recovery/warm-pool-reconciler');
  const { resolveRunnerProfile } = require('../../cloud-functions/shared-domain/allocation-domain');
  let now = Date.parse('2026-10-05T15:00:00.000Z'); // Monday inside 13..23 UTC warm window
  const compute = createFakeCompute(() => now);
  const telemetry = [];
  const fastProfile = {
    name: 'fast',
    instanceTemplateName: 'runner-fast-tpl',
    routingLabel: 'gcp-fast',
    requiredRunnerLabels: ['self-hosted', 'gcp-fast'],
    registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
    maxRunnerVms: 3,
    runnersPerVm: 4,
    zones: [ZONE],
    minWarmVms: 1,
    warmWindowCronStart: '0 13 * * 1-5',
    warmWindowCronEnd: '0 23 * * 1-5',
    warmWindowTimezone: 'UTC',
  };
  const allowedRepo = { owner: OWNER, repo: REPO, repositoryId: 123456, appId: 111111, installationId: 222222 };
  const makeWarmInstance = ({ name, warmAnchorId }) => {
    const base = `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/${ZONE}`;
    const vm = {
      id: String(80000 + compute.vms.size + 1),
      name,
      status: 'RUNNING',
      creationTimestamp: new Date(now).toISOString(),
      zone: base,
      selfLink: `${base}/instances/${name}`,
      labels: { purpose: 'github-runner', 'worker-pool': 'fast' },
      scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE', automaticRestart: false },
      serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
      networkInterfaces: [{ networkIP: '10.0.0.5', network: 'private-network', subnetwork: 'private-subnet', accessConfigs: [] }],
      metadata: {
        items: [
          { key: 'warm-standby', value: 'true' },
          { key: 'warm-anchor-id', value: warmAnchorId },
          { key: 'repo-owner', value: OWNER },
          { key: 'repo-name', value: REPO },
          { key: 'vm-id', value: name },
          { key: 'worker-pool', value: 'fast' },
          { key: 'worker-profile', value: 'trusted-private-multi-runner' },
          { key: 'runner-count', value: '4' },
          { key: 'allocation-broker-url', value: BROKER_URL },
        ],
      },
    };
    compute.vms.set(name, vm);
    return vm;
  };
  const reconciler = createWarmPoolReconciler({
    firestore: db,
    compute,
    createWarmVm: async req => {
      makeWarmInstance({ name: req.name, warmAnchorId: req.warmAnchorId });
      return { requestId: `warm-req-${req.warmAnchorId.slice(0, 8)}` };
    },
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo],
    runnerProfiles: [fastProfile],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: e => telemetry.push(e),
    enabled: true,
    approvedQuiescence: true,
  });

  // 1. Business-hours reconciliation pre-boots and hydrates 1 warm VM.
  const boot = await reconciler.reconcileWarmPools();
  assert.equal(boot.created, 1);
  const hydrate = await reconciler.reconcileWarmPools();
  assert.equal(hydrate.hydrated, 1);
  const [warmId, warmEntry] = Object.entries(await readPool())[0];
  assert.equal(warmEntry.state, 'warm_idle');

  // 2. Incoming job claims Slot 0 instantaneously without a cold build.
  const prov = coordinator({
    firestore: db,
    compute,
    project: PROJECT,
    zone: ZONE,
    limit: 1,
    runnersPerVm: 1,
    instanceTemplateName: 'runner-default-tpl',
    allowedRepositories: [allowedRepo],
    runnerProfiles: [fastProfile],
    resolveProfile: ev => resolveRunnerProfile(ev.labels, [fastProfile], null),
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: e => telemetry.push(e),
    createBuild: async () => assert.fail('warm hit must not trigger cold build'),
  });
  const ev = { ...makeEvent(12001), labels: ['self-hosted', 'gcp-fast'] };
  const jobKey = identity(ev).key;
  assert.equal(await prov.provision(ev), 'active');
  const poolAfterClaim = await readPool();
  assert.equal(poolAfterClaim[warmId], undefined);
  assert.equal(poolAfterClaim[jobKey].warmStandby, true);
  assert.equal(poolAfterClaim[jobKey].slotIndex, 0);
  assert.equal(poolAfterClaim[jobKey].name, warmEntry.name);
  assert.ok(telemetry.some(t => t.event === 'warm_slot_hit_count' && t.profileName === 'fast'));

  // Verify /bootstrap slot-readiness returns Slot 0 assignment for warm-standby VM.
  const store = createAllocationBootstrapStore({
    ...baseProfile(),
    firestore: db,
    allowedRepositories: [allowedRepo],
    runnerProfiles: [fastProfile],
    clock: () => now,
  });
  const slot0 = await store.readSlotAssignment({ vmName: warmEntry.name, instanceId: warmEntry.instanceId, slotIndex: 0 });
  assert.equal(slot0.allocationKey, jobKey);
  assert.equal(slot0.slotIndex, 0);
  assert.equal(slot0.warmStandby, true);

  // 3. Reconciler verifies warm VM still has 3 free slots -> no extra VM booted.
  const steady = await reconciler.reconcileWarmPools();
  assert.equal(steady.created, 0);

  // 4. Simulate warm VM drained (no running job slots, new idle anchor ready), then transition off-hours.
  await poolRef().set({ entries: JSON.stringify({}) });
  const replenish = await reconciler.reconcileWarmPools();
  assert.equal(replenish.created, 1);
  await reconciler.reconcileWarmPools();
  const [replenishedId, replenishedEntry] = Object.entries(await readPool())[0];
  assert.equal(replenishedEntry.state, 'warm_idle');

  now = Date.parse('2026-10-05T23:30:00.000Z'); // Outside warm window
  const drain = await reconciler.reconcileWarmPools();
  assert.equal(drain.expired, 1);
  assert.equal((await readPool())[replenishedId], undefined);
  assert.equal(compute.vms.has(replenishedEntry.name), false);
  assert.ok(telemetry.some(t => t.event === 'warm_vm_idle_expired_count' && t.profileName === 'fast'));
});
