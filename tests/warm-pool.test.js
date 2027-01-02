'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  createWarmPoolReconciler,
  isInWarmWindow,
  parseCronExpression,
  buildWarmAnchorId,
  buildWarmVmName,
  countWarmVmsWithFreeSlots,
} = require('../cloud-functions/webhook-handler/recovery/warm-pool-reconciler');
const { coordinator, BuildNotSubmitted } = require('../cloud-functions/webhook-handler/provisioning/provisioning-state');
const { createDirectProvisioner } = require('../cloud-functions/webhook-handler/provisioning/direct-provisioner');
const { createProvisionerDispatcher } = require('../cloud-functions/webhook-handler/provisioning/provisioner-dispatcher');
const { createManagedInstanceVerifier } = require('../cloud-functions/webhook-handler/bootstrap/managed-instance-verifier');
const { createAllocationBootstrapStore } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-store');
const { createAllocationBootstrapBroker } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-broker');
const { createScheduledRecovery } = require('../cloud-functions/webhook-handler/recovery/scheduled-recovery');
const { createAllocationRecovery } = require('../cloud-functions/webhook-handler/recovery/allocation-recovery');
const { createRetirementController } = require('../cloud-functions/cleanup-function/retirement-controller');
const { terminalProof, knownReceipt } = require('../cloud-functions/cleanup-function/allocation-lifecycle');
const { identity, slotRunnerName } = require('../cloud-functions/webhook-handler/admission/job-identity');

const PROJECT = 'example-project';
const ZONE = 'us-central1-a';
const OWNER = 'example';
const REPO = 'runner-workload';
const REPO_ID = 123456;
const APP_ID = 111111;
const INSTALL_ID = 222222;
const WORKER_SA = `worker@${PROJECT}.iam.gserviceaccount.com`;
const WORKER_UID = '123456789012345678901';
const BROKER_URL = 'https://controller.example.invalid/bootstrap';
const DEFAULT_TPL = 'runner-default-tpl';
const FAST_TPL = 'runner-fast-tpl';
const SUBNETWORK = `projects/${PROJECT}/regions/us-central1/subnetworks/runner-private`;

function makeFirestore(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  const snap = p => ({
    exists: store.has(p),
    id: p.split('/').pop(),
    data: () => (store.has(p) ? structuredClone(store.get(p)) : undefined),
  });
  const docRef = p => ({
    path: p,
    id: p.split('/').pop(),
    get: async () => snap(p),
    set: async (data, opts) => {
      if (opts?.merge && store.has(p)) store.set(p, { ...structuredClone(store.get(p)), ...structuredClone(data) });
      else store.set(p, structuredClone(data));
    },
    update: async data => {
      if (!store.has(p)) throw Object.assign(new Error('not found'), { code: 5 });
      store.set(p, { ...structuredClone(store.get(p)), ...structuredClone(data) });
    },
  });
  let chain = Promise.resolve();
  return {
    _store: store,
    doc: docRef,
    collection: name => ({ doc: id => docRef(`${name}/${id}`) }),
    runTransaction(fn) {
      const p = chain.then(async () => {
        const writes = [];
        const tx = {
          get: async ref => snap(ref.path),
          set: (ref, data, opts) => writes.push(() => {
            if (opts?.merge && store.has(ref.path)) store.set(ref.path, { ...structuredClone(store.get(ref.path)), ...structuredClone(data) });
            else store.set(ref.path, structuredClone(data));
          }),
          update: (ref, data) => writes.push(() => {
            if (!store.has(ref.path)) throw Object.assign(new Error('not found'), { code: 5 });
            store.set(ref.path, { ...structuredClone(store.get(ref.path)), ...structuredClone(data) });
          }),
        };
        const out = await fn(tx);
        for (const apply of writes) apply();
        return out;
      });
      chain = p.catch(() => {});
      return p;
    },
  };
}

function makePool(db) {
  const raw = db._store.get('provisioning_pools/global');
  return raw ? JSON.parse(raw.entries) : {};
}

function makeWarmVm({ name, warmAnchorId, id = '5001', status = 'RUNNING', creationTimestamp = '2026-10-05T13:00:00.000Z',
  profileName = 'fast', runnersPerVm = 4, repoOwner = OWNER, repoName = REPO, zone = ZONE,
  brokerUrl = BROKER_URL, extraMeta = {}, dropMetaKeys = [], subnetwork = SUBNETWORK } = {}) {
  const base = `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/${zone}`;
  const meta = {
    'warm-standby': 'true',
    'warm-anchor-id': warmAnchorId,
    'repo-owner': repoOwner,
    'repo-name': repoName,
    'vm-id': name,
    'allocation-broker-url': brokerUrl,
    'runner-count': String(runnersPerVm),
    'worker-profile': runnersPerVm === 1 ? 'trusted-private-one-job' : 'trusted-private-multi-runner',
    ...(profileName !== 'default' ? { 'worker-pool': profileName } : {}),
    ...extraMeta,
  };
  for (const k of dropMetaKeys) delete meta[k];
  return {
    id,
    name,
    status,
    creationTimestamp,
    zone: base,
    selfLink: `${base}/instances/${name}`,
    labels: { purpose: 'github-runner', ...(profileName !== 'default' ? { 'worker-pool': profileName } : {}) },
    scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE', automaticRestart: false },
    serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
    networkInterfaces: [{ networkIP: '10.0.0.2', network: 'private-net', subnetwork, accessConfigs: [], ipv6AccessConfigs: [] }],
    metadata: { items: Object.entries(meta).map(([key, value]) => ({ key, value })) },
  };
}

const fastProfile = (overrides = {}) => ({
  name: 'fast',
  instanceTemplateName: FAST_TPL,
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
  ...overrides,
});

const allowedRepo = (overrides = {}) => ({
  owner: OWNER,
  repo: REPO,
  repositoryId: REPO_ID,
  appId: APP_ID,
  installationId: INSTALL_ID,
  ...overrides,
});

test('cron parser and DST-aware warm window evaluator handle business, overnight, weekend, and invalid specs', () => {
  assert.ok(parseCronExpression('*/15 8-17 1,15 * 1-5'));
  assert.ok(parseCronExpression('0 0 * * 7'));
  assert.equal(parseCronExpression('0 13 * *'), null);
  assert.equal(parseCronExpression('60 13 * * *'), null);
  assert.equal(parseCronExpression('0 24 * * *'), null);
  assert.equal(parseCronExpression('*/0 * * * *'), null);
  assert.equal(parseCronExpression('*-5 * * * *'), null);
  assert.equal(parseCronExpression('5-2 * * * *'), null);
  assert.equal(parseCronExpression('bad * * * *'), null);
  assert.equal(parseCronExpression(123), null);

  const utcProfile = fastProfile();
  // 2026-10-05 is Monday
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T12:59:00Z'), utcProfile), false);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T13:00:00Z'), utcProfile), true);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T18:30:00Z'), utcProfile), true);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T23:00:00Z'), utcProfile), false);
  assert.equal(isInWarmWindow(Date.parse('2026-10-03T15:00:00Z'), utcProfile), false); // Saturday

  // Overnight window 22:00..06:00
  const overnight = fastProfile({ warmWindowCronStart: '0 22 * * 1-5', warmWindowCronEnd: '0 6 * * 2-6' });
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T23:30:00Z'), overnight), true);
  assert.equal(isInWarmWindow(Date.parse('2026-10-06T05:59:00Z'), overnight), true);
  assert.equal(isInWarmWindow(Date.parse('2026-10-06T06:00:00Z'), overnight), false);

  // America/New_York EDT (UTC-4 in October): 09:00 EDT == 13:00 UTC
  const nyProfile = fastProfile({
    warmWindowCronStart: '0 9 * * 1-5',
    warmWindowCronEnd: '0 17 * * 1-5',
    warmWindowTimezone: 'America/New_York',
  });
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T12:59:00Z'), nyProfile), false);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T13:00:00Z'), nyProfile), true);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T21:00:00Z'), nyProfile), false);

  // America/New_York EST (UTC-5 in January): 09:00 EST == 14:00 UTC
  assert.equal(isInWarmWindow(Date.parse('2027-01-04T13:59:00Z'), nyProfile), false);
  assert.equal(isInWarmWindow(Date.parse('2027-01-04T14:00:00Z'), nyProfile), true);

  // Always-on when both crons omitted; fail-closed on half-window, invalid cron/tz, or minWarmVms > maxRunnerVms
  assert.equal(isInWarmWindow(Date.parse('2026-10-03T03:00:00Z'), fastProfile({ warmWindowCronStart: undefined, warmWindowCronEnd: undefined })), true);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T15:00:00Z'), fastProfile({ warmWindowCronEnd: undefined })), false);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T15:00:00Z'), fastProfile({ warmWindowCronStart: 'bad' })), false);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T15:00:00Z'), fastProfile({ warmWindowTimezone: 'Invalid/Zone' })), false);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T15:00:00Z'), fastProfile({ minWarmVms: 0 })), false);
  assert.equal(isInWarmWindow(Date.parse('2026-10-05T15:00:00Z'), fastProfile({ minWarmVms: 4, maxRunnerVms: 3 })), false);
  assert.equal(isInWarmWindow(-1, utcProfile), false);
});

test('warm pool reconciler replenishes during active window, respects maxRunnerVms, hydrates, and drains off-hours', async () => {
  let now = Date.parse('2026-10-05T15:00:00Z'); // Monday inside 13..23 UTC window
  const db = makeFirestore();
  const vms = new Map();
  const telemetry = [];
  const deleted = [];
  let createdCalls = 0;

  const compute = {
    async *aggregatedListAsync() {
      yield [`zones/${ZONE}`, { instances: [...vms.values()].map(v => structuredClone(v)) }];
    },
    async get({ instance }) {
      const vm = vms.get(instance);
      if (!vm) throw Object.assign(new Error('not found'), { code: 5 });
      return [structuredClone(vm)];
    },
    async delete({ instance }) {
      deleted.push(instance);
      vms.delete(instance);
    },
  };

  const reconciler = createWarmPoolReconciler({
    firestore: db,
    compute,
    createWarmVm: async req => {
      createdCalls++;
      vms.set(req.name, makeWarmVm({ name: req.name, warmAnchorId: req.warmAnchorId, id: String(5000 + createdCalls) }));
      return { requestId: `req-${createdCalls}` };
    },
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ minWarmVms: 1, maxRunnerVms: 2 })],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: entry => telemetry.push(entry),
    enabled: true,
    approvedQuiescence: true,
  });

  // First tick creates 1 warm VM (state=pending).
  const r1 = await reconciler.reconcileWarmPools();
  assert.equal(r1.status, 'completed');
  assert.equal(r1.created, 1);
  assert.equal(createdCalls, 1);
  const [anchorId, anchor] = Object.entries(makePool(db))[0];
  assert.equal(anchor.warmAnchor, true);
  assert.equal(anchor.warmStandby, true);
  assert.equal(anchor.state, 'pending');
  assert.match(anchor.name, /^warm-fast-[a-f0-9]{16}$/);

  // Second tick hydrates pending warm VM to warm_idle and does NOT create a duplicate.
  const r2 = await reconciler.reconcileWarmPools();
  assert.equal(r2.hydrated, 1);
  assert.equal(r2.created, 0);
  assert.equal(makePool(db)[anchorId].state, 'warm_idle');

  // Active window Spot disappearance cleans up stale anchor, emits idle_expired, and replaces it.
  vms.delete(anchor.name);
  const r3 = await reconciler.reconcileWarmPools();
  assert.equal(r3.expired, 1);
  assert.equal(r3.created, 1);
  assert.ok(telemetry.some(t => t.event === 'warm_vm_idle_expired_count' && t.profileName === 'fast'));

  // Outside window: scale target to 0, retire idle warm VM while preserving any active job VM.
  const [newAnchorId, newAnchor] = Object.entries(makePool(db))[0];
  const jobKey = 'b'.repeat(64);
  const entriesWithActiveJob = makePool(db);
  entriesWithActiveJob[jobKey] = {
    name: 'warm-fast-activejob000001',
    warmStandby: true,
    warmAnchorId: 'c'.repeat(64),
    repositoryId: REPO_ID,
    installationId: INSTALL_ID,
    profileName: 'fast',
    instanceTemplateName: FAST_TPL,
    state: 'active',
    zone: ZONE,
    slotIndex: 0,
    runnersPerVm: 4,
  };
  await db.doc('provisioning_pools/global').set({ entries: JSON.stringify(entriesWithActiveJob) });

  now = Date.parse('2026-10-05T23:30:00Z'); // Outside window
  const r4 = await reconciler.reconcileWarmPools();
  assert.equal(r4.expired, 1);
  assert.equal(r4.created, 0);
  assert.ok(deleted.includes(newAnchor.name));
  const poolAfter = makePool(db);
  assert.equal(poolAfter[newAnchorId], undefined);
  assert.equal(poolAfter[jobKey].state, 'active'); // Active job untouched!
});

test('warm pool reconciler fails closed when disabled, unapproved quiescence, definitive rejection, or invalid clock', async () => {
  const db = makeFirestore();
  const disabled = createWarmPoolReconciler({ firestore: db, enabled: false });
  assert.equal((await disabled.reconcileWarmPools()).status, 'disabled');

  const unconfigured = createWarmPoolReconciler({ firestore: db, enabled: true });
  assert.equal((await unconfigured.reconcileWarmPools()).status, 'preserved');

  const badClock = createWarmPoolReconciler({
    firestore: db,
    compute: { get: async () => { throw new Error('unused'); } },
    createWarmVm: async () => ({}),
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile()],
    clock: () => -5,
    enabled: true,
  });
  assert.equal((await badClock.reconcileWarmPools()).status, 'preserved');

  // Definitive rejection rolls back warm anchor; ambiguous error preserves it conservatively.
  let call = 0;
  const rolling = createWarmPoolReconciler({
    firestore: db,
    compute: { get: async () => { throw Object.assign(new Error('nf'), { code: 5 }); } },
    createWarmVm: async () => {
      call++;
      if (call === 1) throw new BuildNotSubmitted(Object.assign(new Error('bad'), { code: 3 }));
      throw new Error('ambiguous timeout');
    },
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ minWarmVms: 1, maxRunnerVms: 1 })],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => Date.parse('2026-10-05T15:00:00Z'),
    enabled: true,
    approvedQuiescence: false,
  });
  const firstFail = await rolling.reconcileWarmPools();
  assert.equal(firstFail.failures, 1);
  assert.equal(Object.keys(makePool(db)).length, 0);

  const secondFail = await rolling.reconcileWarmPools();
  assert.equal(secondFail.failures, 1);
  assert.equal(Object.keys(makePool(db)).length, 1);

  // Off-hours with approvedQuiescence=false must preserve idle warm VM.
  const noDelete = createWarmPoolReconciler({
    firestore: db,
    compute: { get: async () => { throw new Error('must not delete'); }, delete: async () => { throw new Error('must not delete'); } },
    createWarmVm: async () => ({}),
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile()],
    clock: () => Date.parse('2026-10-05T23:30:00Z'),
    enabled: true,
    approvedQuiescence: false,
  });
  const offRes = await noDelete.reconcileWarmPools();
  assert.equal(offRes.expired, 0);
  assert.equal(Object.keys(makePool(db)).length, 1);

  // Helper checks
  assert.equal(
    countWarmVmsWithFreeSlots({
      a: { warmStandby: true, repositoryId: REPO_ID, installationId: INSTALL_ID, profileName: 'fast', instanceTemplateName: FAST_TPL, zone: ZONE, name: 'warm-fast-1', state: 'active', slotIndex: 0, consumedSlotIndices: [1, 2, 3] },
      b: { warmStandby: true, repositoryId: REPO_ID, installationId: INSTALL_ID, profileName: 'fast', instanceTemplateName: FAST_TPL, zone: ZONE, name: 'warm-fast-2', state: 'active', slotIndex: 0, consumedSlotIndices: [1] },
    }, { repositoryId: REPO_ID, installationId: INSTALL_ID, profileName: 'fast', instanceTemplateName: FAST_TPL, runnersPerVm: 4 }),
    1
  );
  const idA = buildWarmAnchorId({ repositoryId: 1, installationId: 2, profileName: 'fast', instanceTemplateName: FAST_TPL, nowMs: 10, nonce: 'aa' });
  assert.match(buildWarmVmName('fast', idA), /^warm-fast-[a-f0-9]{16}$/);
});

test('managed-instance-verifier enforces warmStandby metadata and blocks warm metadata on non-warm allocations', async () => {
  const now = Date.parse('2026-10-05T15:00:00Z');
  const warmAnchorId = 'a'.repeat(64);
  const name = `warm-fast-${warmAnchorId.slice(0, 16)}`;
  let currentVm = makeWarmVm({ name, warmAnchorId, id: '5001', runnersPerVm: 4 });
  const verifier = createManagedInstanceVerifier({
    audience: BROKER_URL,
    clock: () => now,
    idTokenClient: {
      verifyIdToken: async () => ({
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          aud: BROKER_URL,
          email_verified: true,
          email: WORKER_SA,
          sub: WORKER_UID,
          iat: Math.floor(now / 1000) - 5,
          exp: Math.floor(now / 1000) + 300,
          google: { compute_engine: { instance_id: '5001', instance_name: name, project_id: PROJECT, zone: ZONE } },
        }),
      }),
    },
    instancesClient: { get: async () => [currentVm] },
  });
  const baseAlloc = {
    project: PROJECT, zone: ZONE, name, instanceId: '5001', incarnation: currentVm.creationTimestamp,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    repositoryOwner: OWNER, repositoryName: REPO, profileName: 'fast',
    warmStandby: true, warmAnchorId, runnersPerVm: 4,
  };
  const ok = await verifier('t'.repeat(80), baseAlloc);
  assert.equal(ok.name, name);

  // Reject missing warm-anchor-id, wrong worker-pool, wrong runner-count, wrong warm-standby
  for (const dropKey of ['warm-standby', 'warm-anchor-id', 'repo-owner', 'worker-pool', 'runner-count', 'allocation-broker-url']) {
    currentVm = makeWarmVm({ name, warmAnchorId, id: '5001', runnersPerVm: 4, dropMetaKeys: [dropKey] });
    await assert.rejects(() => verifier('t'.repeat(80), baseAlloc), err => err.code === 'BOOTSTRAP_IDENTITY_REJECTED');
  }
  currentVm = makeWarmVm({ name, warmAnchorId, id: '5001', runnersPerVm: 4 });
  await assert.rejects(() => verifier('t'.repeat(80), { ...baseAlloc, warmAnchorId: 'bad' }), err => err.code === 'BOOTSTRAP_IDENTITY_REJECTED');
  await assert.rejects(() => verifier('t'.repeat(80), { ...baseAlloc, runnersPerVm: 17 }), err => err.code === 'BOOTSTRAP_IDENTITY_REJECTED');
  // Non-warm and reusedVm allocations must reject a VM carrying warm-standby=true
  await assert.rejects(() => verifier('t'.repeat(80), { ...baseAlloc, warmStandby: false }), err => err.code === 'BOOTSTRAP_IDENTITY_REJECTED');
  await assert.rejects(() => verifier('t'.repeat(80), { ...baseAlloc, warmStandby: false, reusedVm: true, hostAllocationKey: warmAnchorId }), err => err.code === 'BOOTSTRAP_IDENTITY_REJECTED');
});

test('direct-provisioner mode=warm_standby inserts warm VM without run-id/job-id and rejects synthetic job fields', async () => {
  const now = Date.parse('2026-10-05T15:00:00Z');
  const warmAnchorId = 'd'.repeat(64);
  const token = randomUUID();
  const name = `warm-fast-${warmAnchorId.slice(0, 16)}`;
  const db = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [warmAnchorId]: {
          name, vmName: name, warmStandby: true, warmAnchor: true, warmAnchorId, token,
          state: 'submitting', zone: ZONE, project: PROJECT,
          repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, installationId: INSTALL_ID,
          profileName: 'fast', instanceTemplateName: FAST_TPL, runnersPerVm: 4,
          creationStarted: false,
        },
      }),
    },
  });
  let insertedMeta = null;
  let storedVm = null;
  const prov = createDirectProvisioner({
    firestore: db,
    compute: {
      insert: async ({ instanceResource }) => {
        insertedMeta = Object.fromEntries(instanceResource.metadata.items.map(i => [i.key, i.value]));
        storedVm = makeWarmVm({ name, warmAnchorId, id: '6001', runnersPerVm: 4 });
        return [{ name: 'op-warm-1' }];
      },
      get: async () => [storedVm],
    },
    instanceTemplates: {
      get: async () => [{
        selfLink: `projects/${PROJECT}/global/instanceTemplates/${FAST_TPL}`,
        properties: {
          serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
          networkInterfaces: [{ subnetwork: SUBNETWORK, accessConfigs: [], ipv6AccessConfigs: [] }],
          scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE' },
          disks: [{ boot: true, autoDelete: true }],
          metadata: { items: [
            { key: 'runner-count', value: '4' },
            { key: 'worker-profile', value: 'trusted-private-multi-runner' },
            { key: 'worker-pool', value: 'fast' },
          ] },
        },
      }],
    },
    project: PROJECT,
    instanceTemplateName: DEFAULT_TPL,
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    allowedRepositories: [allowedRepo()],
    runnerZones: [ZONE],
    runnerProfiles: [{ name: 'fast', instanceTemplateName: FAST_TPL, zones: [ZONE] }],
    authenticate: async () => ({ verified: true }),
    clock: () => now,
  });

  const invoke = async body => {
    let status, json;
    const rawBody = Buffer.from(JSON.stringify(body));
    await prov.handle({ method: 'POST', rawBody, body }, { set() {}, status(s) { status = s; return this; }, json(j) { json = j; return this; } });
    return { status, json };
  };

  const validBody = {
    mode: 'warm_standby',
    warmAnchorId,
    token,
    name,
    zone: ZONE,
    project: PROJECT,
    repoOwner: OWNER,
    repoName: REPO,
    repositoryId: String(REPO_ID),
    installationId: String(INSTALL_ID),
    runnersPerVm: 4,
    attempt: '1',
    profileName: 'fast',
    instanceTemplateName: FAST_TPL,
  };
  // Negative checks: synthetic runId/jobId, unknown mode, non-warm name, bad warmAnchorId
  for (const bad of [
    { ...validBody, runId: '1' },
    { ...validBody, jobId: '2' },
    { ...validBody, runAttempt: '1' },
    { ...validBody, mode: 'other' },
    { ...validBody, name: 'cold-fast-123' },
    { ...validBody, warmAnchorId: 'bad' },
    { ...validBody, repositoryId: 'abc' },
  ]) {
    assert.equal((await invoke(bad)).status, 400);
  }

  // Ownership mismatch returns 409
  assert.equal((await invoke({ ...validBody, installationId: '999999' })).status, 409);

  // Valid warm standby insert succeeds with warm metadata and zero run-id/job-id
  const ok = await invoke(validBody);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.state, 'warm_idle');
  assert.equal(insertedMeta['warm-standby'], 'true');
  assert.equal(insertedMeta['warm-anchor-id'], warmAnchorId);
  assert.equal(insertedMeta['run-id'], undefined);
  assert.equal(insertedMeta['job-id'], undefined);
  assert.equal(insertedMeta['allocation-key'], undefined);
  assert.equal(insertedMeta['reservation-token'], undefined);
  assert.equal(makePool(db)[warmAnchorId].state, 'warm_idle');
});

test('provisioner-dispatcher dispatchWarmStandby supports direct OIDC and Cloud Tasks without job IDs', async () => {
  const sent = [];
  const direct = createProvisionerDispatcher({
    project: PROJECT,
    zone: ZONE,
    provisionerUrl: 'https://prov.example.invalid',
    authClient: { getIdToken: async () => 'oidc-tok' },
    fetchImpl: async (_url, opts) => {
      sent.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ requestId: 'req-1', state: 'warm_idle' }) };
    },
    authorizeDemand: async () => true,
  });
  const res = await direct.dispatchWarmStandby({
    warmAnchorId: 'e'.repeat(64), token: randomUUID(), name: 'warm-fast-1234',
    repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, installationId: INSTALL_ID,
    runnersPerVm: 4, profileName: 'fast', instanceTemplateName: FAST_TPL,
  });
  assert.equal(res.state, 'warm_idle');
  assert.equal(sent[0].mode, 'warm_standby');
  assert.equal(sent[0].runId, undefined);
  assert.equal(sent[0].jobId, undefined);
  await assert.rejects(() => direct.dispatchWarmStandby({}));

  const taskBodies = [];
  const queued = createProvisionerDispatcher({
    project: PROJECT,
    zone: ZONE,
    provisionerUrl: 'https://prov.example.invalid',
    cloudTasksQueuePath: 'projects/example-project/locations/us-central1/queues/q',
    controllerServiceAccount: `ctrl@${PROJECT}.iam.gserviceaccount.com`,
    authClient: { getAccessToken: async () => 'access-tok' },
    fetchImpl: async (_url, opts) => {
      const parsed = JSON.parse(opts.body);
      taskBodies.push(JSON.parse(Buffer.from(parsed.task.httpRequest.body, 'base64').toString('utf8')));
      return { ok: true, status: 200, json: async () => ({}) };
    },
    authorizeDemand: async () => true,
  });
  await queued.dispatchWarmStandby({
    warmAnchorId: 'f'.repeat(64), token: randomUUID(), name: 'warm-fast-5678',
    repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, installationId: INSTALL_ID,
    runnersPerVm: 4, profileName: 'fast', instanceTemplateName: FAST_TPL,
  });
  assert.equal(taskBodies[0].mode, 'warm_standby');
  assert.equal(taskBodies[0].runId, undefined);
});

test('coordinator warm slot claim enforces 5-tuple isolation, emits warm/cold telemetry, and decouples warm lifecycle', async () => {
  let now = Date.parse('2026-10-05T15:00:00Z');
  const warmAnchorId = '1'.repeat(64);
  const warmName = `warm-fast-${warmAnchorId.slice(0, 16)}`;
  const vm = makeWarmVm({ name: warmName, warmAnchorId, id: '7001', runnersPerVm: 4 });
  const db = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [warmAnchorId]: {
          name: warmName, vmName: warmName, warmStandby: true, warmAnchor: true, warmAnchorId,
          token: randomUUID(), state: 'warm_idle', zone: ZONE, project: PROJECT,
          repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALL_ID,
          profileName: 'fast', instanceTemplateName: FAST_TPL, runnersPerVm: 4,
          consumedSlotIndices: [], instanceId: vm.id, instanceCreationTimestamp: vm.creationTimestamp,
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
        },
      }),
    },
  });
  const telemetry = [];
  const profile = fastProfile();
  const repo2 = allowedRepo({ owner: 'other', repo: 'other-repo', repositoryId: 999999, installationId: 888888 });
  const prov = coordinator({
    firestore: db,
    compute: {
      async *aggregatedListAsync() { yield [`zones/${ZONE}`, { instances: [vm] }]; },
      async get() { return [structuredClone(vm)]; },
    },
    project: PROJECT, zone: ZONE, limit: 1, runnersPerVm: 1,
    instanceTemplateName: DEFAULT_TPL,
    allowedRepositories: [allowedRepo(), repo2],
    runnerProfiles: [profile],
    resolveProfile: () => profile,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: e => telemetry.push(e),
    createBuild: async () => ({ metadata: { build: { id: 'cold-build-1' } } }),
  });

  // Mismatched tenant (repo2) must NOT claim repo1's warm VM -> cold boot telemetry emitted.
  const otherEv = { repo_owner: 'other', repo_name: 'other-repo', run_id: '10', job_id: '20', run_attempt: '1', action: 'queued', verifiedWebhook: true, labels: ['self-hosted', 'gcp-fast'] };
  assert.equal(await prov.provision(otherEv), 'pending');
  assert.ok(telemetry.some(t => t.event === 'cold_vm_boot_count' && t.profileName === 'fast'));
  assert.ok(makePool(db)[warmAnchorId]); // Warm anchor still untouched!

  // Matching tenant claims Slot 0 instantaneously and emits warm_slot_hit_count.
  const ev0 = { repo_owner: OWNER, repo_name: REPO, run_id: '100', job_id: '301', run_attempt: '1', action: 'queued', verifiedWebhook: true, labels: ['self-hosted', 'gcp-fast'] };
  const key0 = identity(ev0).key;
  assert.equal(await prov.provision(ev0), 'active');
  assert.equal(makePool(db)[warmAnchorId], undefined);
  const entry0 = makePool(db)[key0];
  assert.equal(entry0.warmStandby, true);
  assert.equal(entry0.slotIndex, 0);
  assert.equal(entry0.name, warmName);
  assert.ok(telemetry.some(t => t.event === 'warm_slot_hit_count' && t.profileName === 'fast' && t.slotIndex === 0));

  // Second matching job reuses Slot 1 on the same warm VM.
  const ev1 = { repo_owner: OWNER, repo_name: REPO, run_id: '100', job_id: '302', run_attempt: '1', action: 'queued', verifiedWebhook: true, labels: ['self-hosted', 'gcp-fast'] };
  const key1 = identity(ev1).key;
  assert.equal(await prov.provision(ev1), 'active');
  assert.equal(makePool(db)[key1].slotIndex, 1);
  assert.equal(makePool(db)[key1].reusedVm, true);

  // Verify bootstrap store readSlotAssignment and readBootstrapAllocation accept warm Slot 0 & Slot 1.
  const store = createAllocationBootstrapStore({
    firestore: db, project: PROJECT, zone: ZONE,
    repositoryOwner: OWNER, repositoryName: REPO,
    allowedRepositories: [allowedRepo(), repo2],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    registeredLabels: ['self-hosted', 'gcp-fast'], routingLabel: 'gcp-fast',
    runnerProfiles: [profile], clock: () => now,
  });
  const broker = createAllocationBootstrapBroker({
    store,
    verifyIdentity: async (_a, alloc) => ({
      project: PROJECT, zone: ZONE, name: alloc.name, instanceId: alloc.instanceId,
      incarnation: alloc.incarnation, serviceAccountEmail: WORKER_SA, serviceAccountUniqueId: WORKER_UID,
      checkedAtMs: now - 1, expiresAtMs: now + 60000,
    }),
    github: { mintJit: async req => ({ encodedJitConfig: 'AAAA', runnerId: 801, runnerName: req.runnerName, releaseBeforeMs: now + 60000, providerExpiresAtMs: null }) },
    jitProviderLifetimeQualified: true, clock: () => now,
  });
  const slot0Assign = await broker.inspectSlot({ vmName: warmName, instanceId: vm.id, slotIndex: 0 }, 'a'.repeat(80));
  assert.equal(slot0Assign.ok, true);
  assert.equal(slot0Assign.ready, true);
  assert.equal(slot0Assign.slotIndex, 0);
  assert.equal(slot0Assign.profileName, 'fast');

  // Verify allocation-recovery hydrates warm slot cleanly.
  const recovery = createAllocationRecovery({
    firestore: db, compute: { get: async () => [structuredClone(vm)] }, cloudBuild: null,
    project: PROJECT, zone: ZONE, repositoryOwner: OWNER, repositoryName: REPO,
    allowedRepositories: [allowedRepo(), repo2], workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL, bootstrapTTLms: 600000,
    registeredLabels: ['self-hosted', 'gcp-fast'], routingLabel: 'gcp-fast',
    runnerProfiles: [profile], clock: () => now,
  });
  assert.equal((await recovery.hydrateAllocation(key0)).status, 'hydrated');

  // Verify allocation-lifecycle readTerminalProof allows warm-... name decoupling while enforcing owner.key === state.key.
  const claimId = randomUUID();
  const runnerName0 = slotRunnerName(warmName, 0, 4);
  const bootstrap0 = { version: 1, state: 'issued', claimId, runnerId: 801, runnerName: runnerName0, runnerLabels: ['self-hosted', 'gcp-fast'] };
  const completion0 = { verifiedWebhook: true, runnerId: '801', runnerName: runnerName0, jobId: '301', runId: '100', runAttempt: '1', repositoryOwner: OWNER, repositoryName: REPO };
  const warmTerminalState = {
    key: key0,
    entry: { ...entry0, demandDone: true, bootstrap: bootstrap0, runnerIdentity: { id: 801, name: runnerName0, labels: ['self-hosted', 'gcp-fast'] } },
    job: { done: true, event: JSON.stringify(ev0), bootstrap: JSON.stringify(bootstrap0), completion: JSON.stringify(completion0) },
  };
  assert.equal(terminalProof(warmTerminalState, OWNER, REPO, [allowedRepo(), repo2]), true);
  assert.equal(knownReceipt(warmTerminalState).runnerId, 801);
  // Wrong key or non-warm name must still fail closed.
  assert.equal(terminalProof({ ...warmTerminalState, key: '0'.repeat(64) }, OWNER, REPO, [allowedRepo(), repo2]), false);
  assert.equal(terminalProof({ ...warmTerminalState, entry: { ...warmTerminalState.entry, name: 'cold-other-vm' } }, OWNER, REPO, [allowedRepo(), repo2]), false);

  // Verify retirement-controller ownedVm accepts warm-standby VM metadata cleanly.
  const poolNow = makePool(db);
  poolNow[key0] = warmTerminalState.entry;
  await db.doc('provisioning_pools/global').set({ entries: JSON.stringify(poolNow) });
  await db.doc(`job_provisioning/${key0}`).set(warmTerminalState.job);
  const retirement = createRetirementController({
    firestore: db,
    compute: { get: async () => [structuredClone(vm)], delete: async () => {} },
    runnerAdapter: {
      listRunnerPage: async () => ({ total_count: 0, runners: [] }),
      inspectOwnedRunner: async () => ({ status: 'absent' }),
      deregisterOwnedRunner: async () => ({ status: 'absent' }),
    },
    projectId: PROJECT, repositoryOwner: OWNER, repositoryName: REPO,
    allowedRepositories: [allowedRepo(), repo2],
    brokerUrl: BROKER_URL,
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    approvedQuiescence: true, workerStopQualified: true,
  });
  const retiredSlot = await retirement.retireAllocation({
    key: key0, token: entry0.token, name: warmName, zone: ZONE, project: PROJECT,
    instanceId: vm.id, instanceCreationTimestamp: vm.creationTimestamp, claimId,
  });
  assert.equal(retiredSlot.status, 'slot_retired');

  // Scheduled recovery skips warmAnchor entries and invokes warmPoolReconciler + reconcileWarmPool endpoint.
  let warmCalls = 0;
  const auth = { expectedAudience: 'https://controller.example.invalid', adminSubject: '111111111', schedulerSubject: '222222222' };
  const sched = createScheduledRecovery({
    firestore: db,
    recovery: { hydrateAllocation: async () => ({ status: 'preserved' }), recoverAbsentAllocation: async () => ({ status: 'preserved' }) },
    warmPoolReconciler: { reconcileWarmPools: async () => { warmCalls++; return { status: 'completed', failures: 0 }; } },
    enabled: true,
    authenticateInvocation: async () => ({ verified: true, role: 'scheduler', subject: '222222222', audience: auth.expectedAudience }),
    ...auth,
  });
  assert.equal((await sched.runScheduled({})).status, 'completed');
  assert.equal((await sched.reconcileWarmPool({})).status, 'completed');
  assert.equal(warmCalls, 2);

  const schedDisabled = createScheduledRecovery({ firestore: db, enabled: false });
  assert.equal((await schedDisabled.reconcileWarmPool({})).status, 'disabled');
  const schedNoReconciler = createScheduledRecovery({
    firestore: db, enabled: true,
    authenticateInvocation: async () => ({ verified: true, role: 'scheduler', subject: '222222222', audience: auth.expectedAudience }),
    ...auth,
  });
  assert.equal((await schedNoReconciler.reconcileWarmPool({})).status, 'disabled');
  const schedDenied = createScheduledRecovery({
    firestore: db, enabled: true,
    authenticateInvocation: async () => null,
    ...auth,
  });
  assert.equal((await schedDenied.reconcileWarmPool({})).status, 'denied');
});

test('single-runner warm-standby Slot 0 works end-to-end with runnersPerVm=1 without slotIndex in exchange', async () => {
  const now = Date.parse('2026-10-05T15:00:00Z');
  const warmAnchorId = '2'.repeat(64);
  const warmName = `warm-solo-${warmAnchorId.slice(0, 16)}`;
  const vm = makeWarmVm({ name: warmName, warmAnchorId, id: '8001', profileName: 'solo', runnersPerVm: 1 });
  const profile = fastProfile({ name: 'solo', instanceTemplateName: 'runner-solo-tpl', routingLabel: 'gcp-solo', requiredRunnerLabels: ['self-hosted', 'gcp-solo'], registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-solo'], runnersPerVm: 1 });
  const db = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [warmAnchorId]: {
          name: warmName, vmName: warmName, warmStandby: true, warmAnchor: true, warmAnchorId,
          token: randomUUID(), state: 'warm_idle', zone: ZONE, project: PROJECT,
          repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALL_ID,
          profileName: 'solo', instanceTemplateName: 'runner-solo-tpl', runnersPerVm: 1,
          consumedSlotIndices: [], instanceId: vm.id, instanceCreationTimestamp: vm.creationTimestamp,
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
        },
      }),
    },
  });
  const prov = coordinator({
    firestore: db,
    compute: { async *aggregatedListAsync() { yield [`zones/${ZONE}`, { instances: [vm] }]; } },
    project: PROJECT, zone: ZONE, limit: 1, runnersPerVm: 1,
    instanceTemplateName: DEFAULT_TPL,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [profile],
    resolveProfile: () => profile,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: () => {},
    createBuild: async () => assert.fail('must claim warm slot 0 without cold build'),
  });
  const ev = { repo_owner: OWNER, repo_name: REPO, run_id: '200', job_id: '401', run_attempt: '1', action: 'queued', verifiedWebhook: true, labels: ['self-hosted', 'gcp-solo'] };
  const key = identity(ev).key;
  assert.equal(await prov.provision(ev), 'active');
  assert.equal(makePool(db)[warmAnchorId], undefined);
  assert.equal(makePool(db)[key].slotIndex, 0);
  assert.equal(makePool(db)[key].runnersPerVm, 1);

  const store = createAllocationBootstrapStore({
    firestore: db, project: PROJECT, zone: ZONE,
    repositoryOwner: OWNER, repositoryName: REPO,
    allowedRepositories: [allowedRepo()],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    registeredLabels: ['self-hosted', 'gcp-solo'], routingLabel: 'gcp-solo',
    runnerProfiles: [profile], clock: () => now,
  });
  const assigned = await store.readSlotAssignment({ vmName: warmName, instanceId: vm.id, slotIndex: 0 });
  assert.equal(assigned.slotIndex, 0);
  assert.equal(assigned.warmStandby, true);
  assert.equal(assigned.runnersPerVm, 1);

  const alloc = await store.readBootstrapAllocation({
    allocationKey: key, reservationToken: assigned.reservationToken,
    repositoryOwner: OWNER, repositoryName: REPO, runId: '200', jobId: '401', attempt: '1',
    instanceId: vm.id,
  });
  assert.equal(alloc.warmStandby, true);
  assert.equal(alloc.warmAnchorId, warmAnchorId);
});

test('controller-runtime routes /management/reconcileWarmPool and warm-pool-reconciler handles edge branches', async () => {
  const { createControllerRuntime } = require('../cloud-functions/webhook-handler/runtime/controller-runtime');
  let warmCalls = 0;
  const audience = 'https://controller.example.invalid';
  const schedulerUid = '222222222222222222222';
  const adminUid = '111111111111111111111';
  const runtime = createControllerRuntime({
    managementEnabled: true,
    scheduledEnabled: true,
    expectedAudience: audience,
    adminSubject: adminUid,
    schedulerSubject: schedulerUid,
    authenticateInvocation: async () => ({ verified: true, audience, subject: schedulerUid, role: 'scheduler' }),
    profileFactory: () => ({
      scheduler: {
        runScheduled: async () => ({ status: 'completed' }),
        reconcileWarmPool: async () => { warmCalls++; return { status: 'completed' }; },
      },
    }),
  });
  let status, body;
  const rawBody = Buffer.from('{}');
  await runtime.handleManagement({
    method: 'POST', path: '/management/reconcileWarmPool', originalUrl: '/management/reconcileWarmPool',
    is: ct => ct === 'application/json', rawBody, body: {},
  }, { set() {}, status(s) { status = s; return this; }, json(b) { body = b; return this; } });
  assert.equal(status, 200);
  assert.equal(body.status, 'completed');
  assert.equal(warmCalls, 1);

  // Warm pool reconciler edge branches (invalid metadata, maxRunnerVms cap, absent confirm, unknown get, bad pool, invalid profile)
  const now = Date.parse('2026-10-05T15:00:00Z');
  const a1 = 'a'.repeat(64);
  const a2 = 'b'.repeat(64);
  const n1 = `warm-fast-${a1.slice(0, 16)}`;
  const n2 = `warm-fast-${a2.slice(0, 16)}`;
  const db = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [a1]: {
          name: n1, vmName: n1, warmStandby: true, warmAnchor: true, warmAnchorId: a1, token: randomUUID(),
          state: 'pending', zone: ZONE, project: PROJECT, repoOwner: OWNER, repoName: REPO,
          repositoryId: REPO_ID, installationId: INSTALL_ID, profileName: 'fast', instanceTemplateName: FAST_TPL,
          runnersPerVm: 4, workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, creationStarted: true,
        },
        [a2]: {
          name: n2, vmName: n2, warmStandby: true, warmAnchor: true, warmAnchorId: a2, token: randomUUID(),
          state: 'warm_idle', zone: ZONE, project: PROJECT, repoOwner: OWNER, repoName: REPO,
          repositoryId: REPO_ID, installationId: INSTALL_ID, profileName: 'fast', instanceTemplateName: FAST_TPL,
          runnersPerVm: 4, workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, creationStarted: true, instanceId: '9002', instanceCreationTimestamp: '2026-10-05T13:00:00.000Z',
        },
      }),
    },
  });
  let getMode = 'unknown';
  const compute = {
    async *aggregatedListAsync() {
      yield ['regions/us-central1', { instances: [] }];
      yield [`zones/${ZONE}`, { instances: [{ name: 'other', labels: { 'worker-pool': 'BAD!' } }, { name: 'ok-1', labels: { 'worker-pool': 'fast' } }] }];
    },
    async get({ instance }) {
      if (getMode === 'unknown') throw new Error('transient rpc error');
      if (getMode === 'absent') throw Object.assign(new Error('nf'), { code: 5 });
      if (getMode === 'stopping') return [makeWarmVm({ name: instance, warmAnchorId: a1, status: 'STOPPING' })];
      if (getMode === 'mismatch') return [makeWarmVm({ name: instance, warmAnchorId: '0'.repeat(64), status: 'RUNNING' })];
      return [makeWarmVm({ name: instance, warmAnchorId: instance === n1 ? a1 : a2, id: '9002' })];
    },
    async delete() {},
  };
  const reconciler = createWarmPoolReconciler({
    firestore: db,
    compute,
    createWarmVm: async () => ({ metadata: { build: { id: 'b-1' } } }),
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [
      fastProfile({ minWarmVms: 5, maxRunnerVms: 2 }), // invalid: min > max -> counted as failure
      fastProfile({ minWarmVms: 2, maxRunnerVms: 2 }),
    ],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: () => {},
    enabled: true,
    approvedQuiescence: true,
  });

  // Unknown GET preserves both anchors; maxRunnerVms cap skips creating a 3rd VM.
  const rUnknown = await reconciler.reconcileWarmPools();
  assert.equal(rUnknown.failures, 1);
  assert.equal(rUnknown.created, 0);

  // STOPPING / mismatch metadata preserve without hydrating.
  getMode = 'stopping';
  assert.equal((await reconciler.reconcileWarmPools()).hydrated, 0);
  getMode = 'mismatch';
  assert.equal((await reconciler.reconcileWarmPools()).hydrated, 0);

  // Off-hours with unknown/mismatch preserves; with absent confirms and deletes a2 (and a1).
  const offReconciler = createWarmPoolReconciler({
    firestore: db,
    compute,
    createWarmVm: async () => ({}),
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ warmWindowCronStart: '0 22 * * *', warmWindowCronEnd: '0 23 * * *' })],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: () => {},
    enabled: true,
    approvedQuiescence: true,
  });
  getMode = 'unknown';
  assert.equal((await offReconciler.reconcileWarmPools()).expired, 0);
  getMode = 'mismatch';
  assert.equal((await offReconciler.reconcileWarmPools()).expired, 0);
  getMode = 'absent';
  assert.equal((await offReconciler.reconcileWarmPools()).expired, 2);

  // Malformed pool doc returns preserved safely.
  await db.doc('provisioning_pools/global').set({ entries: 'not-json' });
  assert.equal((await offReconciler.reconcileWarmPools()).status, 'preserved');

  // Corrupt non-object pool entries returns preserved safely.
  await db.doc('provisioning_pools/global').set({ entries: '[]' });
  assert.equal((await offReconciler.reconcileWarmPools()).status, 'preserved');

  // Cron edge validation branches
  assert.equal(parseCronExpression('*-1 * * * *'), null);
  assert.equal(parseCronExpression('1-2-3 * * * *'), null);
  assert.equal(parseCronExpression('1-60 * * * *'), null);
  assert.equal(parseCronExpression('0 0 0 * *'), null);
  assert.equal(parseCronExpression('0 0 * 13 *'), null);
  assert.equal(parseCronExpression('0 0 * * 8'), null);
  assert.equal(parseCronExpression('0 0 * * *'.padEnd(65, ' ')), null);
  assert.equal(isInWarmWindow(now, fastProfile({ warmWindowCronStart: '0 0 30 2 *', warmWindowCronEnd: '0 1 30 2 *' })), false);

  // Off-hours with job slot sharing the same VM preserves anchor; delete leaving VM present preserves anchor.
  const sharedVmAnchor = '3'.repeat(64);
  const sharedVmName = `warm-fast-${sharedVmAnchor.slice(0, 16)}`;
  const sharedDb = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [sharedVmAnchor]: {
          name: sharedVmName, vmName: sharedVmName, warmStandby: true, warmAnchor: true, warmAnchorId: sharedVmAnchor,
          token: randomUUID(), state: 'warm_idle', zone: ZONE, project: PROJECT, repoOwner: OWNER, repoName: REPO,
          repositoryId: REPO_ID, installationId: INSTALL_ID, profileName: 'fast', instanceTemplateName: FAST_TPL,
          runnersPerVm: 4, instanceId: '9010',
        },
        ['4'.repeat(64)]: {
          name: sharedVmName, zone: ZONE, state: 'active', profileName: 'fast',
        },
      }),
    },
  });
  const sharedReconciler = createWarmPoolReconciler({
    firestore: sharedDb,
    compute: { get: async () => { throw new Error('must not inspect'); }, delete: async () => { throw new Error('must not delete'); } },
    createWarmVm: async () => ({}),
    project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ warmWindowCronStart: '0 22 * * *', warmWindowCronEnd: '0 23 * * *' })],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
    clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
  });
  assert.equal((await sharedReconciler.reconcileWarmPools()).expired, 0);

  // Delete succeeds but subsequent GET still reports live -> preserved.
  const stickyAnchor = '5'.repeat(64);
  const stickyName = `warm-fast-${stickyAnchor.slice(0, 16)}`;
  const stickyDb = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [stickyAnchor]: {
          name: stickyName, vmName: stickyName, warmStandby: true, warmAnchor: true, warmAnchorId: stickyAnchor,
          token: randomUUID(), state: 'warm_idle', zone: ZONE, project: PROJECT, repoOwner: OWNER, repoName: REPO,
          repositoryId: REPO_ID, installationId: INSTALL_ID, profileName: 'fast', instanceTemplateName: FAST_TPL,
          runnersPerVm: 4, workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, instanceId: '9011',
        },
      }),
    },
  });
  const stickyReconciler = createWarmPoolReconciler({
    firestore: stickyDb,
    compute: {
      get: async () => [makeWarmVm({ name: stickyName, warmAnchorId: stickyAnchor, id: '9011' })],
      delete: async () => {},
    },
    createWarmVm: async () => ({}),
    project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ warmWindowCronStart: '0 22 * * *', warmWindowCronEnd: '0 23 * * *' })],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
    clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
  });
  assert.equal((await stickyReconciler.reconcileWarmPools()).expired, 0);

  // Duplicate metadata keys / missing metadata fail validWarmInstanceMetadata cleanly.
  const dupVm = makeWarmVm({ name: stickyName, warmAnchorId: stickyAnchor, id: '9011' });
  dupVm.metadata.items.push({ key: 'warm-standby', value: 'true' });
  const dupReconciler = createWarmPoolReconciler({
    firestore: stickyDb,
    compute: { get: async () => [dupVm], delete: async () => {} },
    createWarmVm: async () => ({}),
    project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ warmWindowCronStart: '0 22 * * *', warmWindowCronEnd: '0 23 * * *' })],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
    clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
  });
  assert.equal((await dupReconciler.reconcileWarmPools()).expired, 0);

  // createWarmVm returning empty object (no buildId/operationName/requestId) still transitions anchor to pending.
  const emptyRespDb = makeFirestore();
  const emptyRespReconciler = createWarmPoolReconciler({
    firestore: emptyRespDb,
    compute: { get: async () => { throw Object.assign(new Error('nf'), { code: 5 }); } },
    createWarmVm: async () => ({}),
    project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ minWarmVms: 1, maxRunnerVms: 1 })],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
    clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
  });
  assert.equal((await emptyRespReconciler.reconcileWarmPools()).created, 1);
  assert.equal(Object.values(makePool(emptyRespDb))[0].state, 'pending');
  assert.equal(Object.values(makePool(emptyRespDb))[0].buildId, undefined);

  // Throwing during hydrate/retire loop increments failures without throwing.
  const throwDb = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [stickyAnchor]: {
          name: stickyName, vmName: stickyName, warmStandby: true, warmAnchor: true, warmAnchorId: stickyAnchor,
          token: randomUUID(), state: 'warm_idle', zone: ZONE, project: PROJECT, repoOwner: OWNER, repoName: REPO,
          repositoryId: REPO_ID, installationId: INSTALL_ID, profileName: 'fast', instanceTemplateName: FAST_TPL,
          runnersPerVm: 4, workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
          brokerUrl: BROKER_URL, instanceId: '9011',
        },
      }),
    },
  });
  const throwReconciler = createWarmPoolReconciler({
    firestore: throwDb,
    compute: {
      get: async () => [makeWarmVm({ name: stickyName, warmAnchorId: stickyAnchor, id: '9011' })],
      delete: async () => { throw new Error('delete rpc failure'); },
    },
    createWarmVm: async () => ({}),
    project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ warmWindowCronStart: '0 22 * * *', warmWindowCronEnd: '0 23 * * *' })],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
    clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
  });
  assert.equal((await throwReconciler.reconcileWarmPools()).failures, 1);
});

test('RS-DD6113 / RS-33E622: buildWarmVmName validates GCE instance-name format and <=63-char boundary', async () => {
  const validAnchor = 'a'.repeat(64);
  // 5 ("warm-") + 41 + 1 ("-") + 16 = 63 chars (exact GCE limit)
  const exact63Profile = 'p'.repeat(41);
  assert.equal(buildWarmVmName(exact63Profile, validAnchor).length, 63);
  assert.equal(buildWarmVmName('fast', validAnchor), `warm-fast-${validAnchor.slice(0, 16)}`);

  // 64 chars exceeds GCE limit
  assert.throws(() => buildWarmVmName('p'.repeat(42), validAnchor), /WARM_VM_NAME_INVALID/);
  // Invalid characters / empty / leading/trailing hyphen / uppercase / non-hex anchor
  for (const [profileName, anchorId] of [
    ['', validAnchor],
    [null, validAnchor],
    ['Fast', validAnchor],
    ['fast_pool', validAnchor],
    ['-fast', validAnchor],
    ['fast-', validAnchor],
    ['fast', 'short'],
    ['fast', 'G'.repeat(64)],
    ['fast', 123],
  ]) {
    assert.throws(() => buildWarmVmName(profileName, anchorId), /WARM_VM_NAME_INVALID/);
  }
  // Reconciler rejects invalid profile names without persisting an anchor.
  const db = makeFirestore();
  const badNameReconciler = createWarmPoolReconciler({
    firestore: db,
    compute: { get: async () => { throw new Error('unused'); } },
    createWarmVm: async () => { throw new Error('must not dispatch'); },
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ name: 'p'.repeat(42), minWarmVms: 1, maxRunnerVms: 1 })],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => Date.parse('2026-10-05T15:00:00Z'),
    logger: () => {},
    enabled: true,
    approvedQuiescence: true,
  });
  const res = await badNameReconciler.reconcileWarmPools();
  assert.equal(res.created, 0);
  assert.equal(res.failures, 1);
  assert.equal(Object.keys(makePool(db)).length, 0);
});

test('RS-B86417: retirement validWarmMetadata enforces allocation-broker-url against configured and entry brokerUrl', async () => {
  const now = Date.parse('2026-10-05T15:00:00Z');
  const warmAnchorId = '7'.repeat(64);
  const warmName = `warm-fast-${warmAnchorId.slice(0, 16)}`;
  const ev = {
    repo_owner: OWNER, repo_name: REPO, run_id: '500', job_id: '600',
    run_attempt: '1', action: 'queued', verifiedWebhook: true, labels: ['self-hosted', 'gcp-fast'],
  };
  const key = identity(ev).key;
  const token = randomUUID();
  const claimId = randomUUID();
  const runnerName = slotRunnerName(warmName, 0, 4);
  const bootstrap = { version: 1, state: 'issued', claimId, runnerId: 901, runnerName, runnerLabels: ['self-hosted', 'gcp-fast'] };
  const completion = { verifiedWebhook: true, runnerId: '901', runnerName, jobId: '600', runId: '500', runAttempt: '1', repositoryOwner: OWNER, repositoryName: REPO };
  const vmBase = {
    id: '9501', creationTimestamp: '2026-10-05T13:00:00.000Z',
  };
  const makeEntry = (entryOverrides = {}) => ({
    name: warmName, vmName: warmName, warmStandby: true, warmAnchorId, hostAllocationKey: warmAnchorId,
    token, state: 'active', zone: ZONE, project: PROJECT,
    repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, installationId: INSTALL_ID,
    profileName: 'fast', instanceTemplateName: FAST_TPL, slotIndex: 0, runnersPerVm: 4, runnerName,
    instanceId: vmBase.id, instanceCreationTimestamp: vmBase.creationTimestamp,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, demandDone: true, bootstrap,
    runnerIdentity: { id: 901, name: runnerName, labels: ['self-hosted', 'gcp-fast'] },
    ...entryOverrides,
  });

  const runRetire = async ({ entry, vm, configuredBrokerUrl, configuredSaEmail = WORKER_SA, configuredSaUid = WORKER_UID }) => {
    const siblingKey = '8'.repeat(64);
    const db = makeFirestore({
      'provisioning_pools/global': {
        entries: JSON.stringify({
          [key]: entry,
          [siblingKey]: { ...entry, slotIndex: 1, runnerName: slotRunnerName(warmName, 1, 4), token: randomUUID() },
        }),
      },
      [`job_provisioning/${key}`]: {
        done: true, event: JSON.stringify(ev), bootstrap: JSON.stringify(bootstrap), completion: JSON.stringify(completion),
      },
    });
    const retirement = createRetirementController({
      firestore: db,
      compute: { get: async () => [vm], delete: async () => {} },
      runnerAdapter: {
        listRunnerPage: async () => ({ total_count: 0, runners: [] }),
        inspectOwnedRunner: async () => ({ status: 'absent' }),
        deregisterOwnedRunner: async () => ({ status: 'absent' }),
      },
      projectId: PROJECT, repositoryOwner: OWNER, repositoryName: REPO,
      allowedRepositories: [allowedRepo()],
      ...(configuredBrokerUrl !== undefined ? { brokerUrl: configuredBrokerUrl } : {}),
      ...(configuredSaEmail ? { workerServiceAccountEmail: configuredSaEmail } : {}),
      ...(configuredSaUid ? { workerServiceAccountUniqueId: configuredSaUid } : {}),
      approvedQuiescence: true, workerStopQualified: true,
    });
    return retirement.retireAllocation({
      key, token, name: warmName, zone: ZONE, project: PROJECT,
      instanceId: vmBase.id, instanceCreationTimestamp: vmBase.creationTimestamp, claimId,
    });
  };

  // Matching configured brokerUrl, project, worker SA, and metadata passes.
  assert.equal((await runRetire({
    entry: makeEntry(),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
    configuredBrokerUrl: BROKER_URL,
  })).status, 'slot_retired');

  // Missing allocation-broker-url metadata is rejected.
  assert.equal((await runRetire({
    entry: makeEntry(),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, dropMetaKeys: ['allocation-broker-url'] }),
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');

  // Mismatched allocation-broker-url metadata vs configured brokerUrl is rejected.
  assert.equal((await runRetire({
    entry: makeEntry(),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: 'https://evil.example.invalid/bootstrap' }),
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');

  // Mismatched entry.brokerUrl vs configured brokerUrl is rejected.
  assert.equal((await runRetire({
    entry: makeEntry({ brokerUrl: 'https://other.example.invalid/bootstrap' }),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');

  // RS-DD8DB1 / RS-32C691: omitting configured brokerUrl fails closed even when entry.brokerUrl is set.
  assert.equal((await runRetire({
    entry: makeEntry({ brokerUrl: BROKER_URL }),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
    configuredBrokerUrl: undefined,
  })).status, 'preserved');

  // Non-HTTPS or missing entry brokerUrl is rejected.
  assert.equal((await runRetire({
    entry: makeEntry({ brokerUrl: undefined }),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: 'http://insecure.example.invalid/bootstrap' }),
    configuredBrokerUrl: 'http://insecure.example.invalid/bootstrap',
  })).status, 'preserved');
  assert.equal((await runRetire({
    entry: makeEntry({ brokerUrl: undefined }),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');

  // RS-DD8DB1: mismatched project, zone project URL, worker SA email/uniqueId, or vm.serviceAccounts are rejected.
  assert.equal((await runRetire({
    entry: makeEntry({ workerServiceAccountEmail: `wrong@${PROJECT}.iam.gserviceaccount.com` }),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');
  assert.equal((await runRetire({
    entry: makeEntry({ workerServiceAccountUniqueId: '999999999999999999999' }),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');
  assert.equal((await runRetire({
    entry: makeEntry(),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
    configuredBrokerUrl: BROKER_URL,
    configuredSaEmail: null,
  })).status, 'preserved');
  assert.equal((await runRetire({
    entry: makeEntry(),
    vm: {
      ...makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
      serviceAccounts: [{ email: `attacker@${PROJECT}.iam.gserviceaccount.com`, scopes: [] }],
    },
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');
  assert.equal((await runRetire({
    entry: makeEntry(),
    vm: {
      ...makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
      zone: `https://www.googleapis.com/compute/v1/projects/other-project/zones/${ZONE}`,
    },
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');
  assert.equal((await runRetire({
    entry: makeEntry({ project: 'other-project' }),
    vm: makeWarmVm({ name: warmName, warmAnchorId, id: vmBase.id, brokerUrl: BROKER_URL }),
    configuredBrokerUrl: BROKER_URL,
  })).status, 'preserved');
});

test('RS-24D287 / RS-FD444A / RS-BB116C: reconciler validates brokerUrl/worker-profile/zone and fences fresh instance incarnation', async () => {
  const now = Date.parse('2026-10-05T15:00:00Z');
  const anchorId = '9'.repeat(64);
  const vmName = `warm-fast-${anchorId.slice(0, 16)}`;
  const makeAnchorEntry = (overrides = {}) => ({
    name: vmName, vmName, warmStandby: true, warmAnchor: true, warmAnchorId: anchorId,
    token: randomUUID(), state: 'pending', zone: ZONE, project: PROJECT,
    repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, installationId: INSTALL_ID,
    profileName: 'fast', instanceTemplateName: FAST_TPL, runnersPerVm: 4,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, creationStarted: true,
    ...overrides,
  });

  // RS-24D287: reject mismatched allocation-broker-url, worker-profile, zone, or entry.brokerUrl vs configured brokerUrl.
  for (const [vmOverrides, entryOverrides] of [
    [{ brokerUrl: 'https://evil.example.invalid/bootstrap' }, {}],
    [{ dropMetaKeys: ['allocation-broker-url'] }, {}],
    [{ extraMeta: { 'worker-profile': 'trusted-private-one-job' } }, {}],
    [{ zone: 'us-central1-b' }, {}],
    [{}, { brokerUrl: 'https://other.example.invalid/bootstrap' }],
  ]) {
    const db = makeFirestore({
      'provisioning_pools/global': { entries: JSON.stringify({ [anchorId]: makeAnchorEntry(entryOverrides) }) },
    });
    const vm = makeWarmVm({ name: vmName, warmAnchorId: anchorId, id: '9601', ...vmOverrides });
    const rec = createWarmPoolReconciler({
      firestore: db,
      compute: { get: async () => [vm], delete: async () => { throw new Error('must not delete'); } },
      createWarmVm: async () => ({}),
      project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
      runnerProfiles: [fastProfile({ minWarmVms: 1, maxRunnerVms: 1 })],
      workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
      clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
    });
    assert.equal((await rec.reconcileWarmPools()).hydrated, 0);
    assert.equal(makePool(db)[anchorId].state, 'pending');
  }

  // RS-FD444A: retireIdleAnchor must check post-transaction instanceId and instanceCreationTimestamp,
  // not the stale pre-transaction snapshot.
  const staleEntry = makeAnchorEntry({
    state: 'warm_idle',
    instanceId: '9701',
    instanceCreationTimestamp: '2026-10-05T13:00:00.000Z',
  });
  const baseDb = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [anchorId]: staleEntry }) },
  });
  let deletedCount = 0;
  let txCount = 0;
  const raceDb = {
    doc: baseDb.doc,
    collection: baseDb.collection,
    async runTransaction(fn) {
      txCount++;
      if (txCount === 1) {
        // Simulate concurrent update replacing incarnation between initial pool read and fencing tx.
        const current = makePool(baseDb);
        current[anchorId] = {
          ...current[anchorId],
          instanceId: '9999',
          instanceCreationTimestamp: '2026-10-05T14:55:00.000Z',
        };
        await baseDb.doc('provisioning_pools/global').set({ entries: JSON.stringify(current) });
      }
      return baseDb.runTransaction(fn);
    },
  };
  const offRec = createWarmPoolReconciler({
    firestore: raceDb,
    compute: {
      get: async () => [makeWarmVm({ name: vmName, warmAnchorId: anchorId, id: '9701', creationTimestamp: '2026-10-05T13:00:00.000Z' })],
      delete: async () => { deletedCount++; },
    },
    createWarmVm: async () => ({}),
    project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ warmWindowCronStart: '0 22 * * *', warmWindowCronEnd: '0 23 * * *' })],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
    clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
  });
  const offRes = await offRec.reconcileWarmPools();
  assert.equal(offRes.expired, 0);
  assert.equal(deletedCount, 0);

  // Also reject creationTimestamp mismatch even when instanceId matches.
  const tsDb = makeFirestore({
    'provisioning_pools/global': { entries: JSON.stringify({ [anchorId]: staleEntry }) },
  });
  let tsDeleted = 0;
  const tsRec = createWarmPoolReconciler({
    firestore: tsDb,
    compute: {
      get: async () => [makeWarmVm({ name: vmName, warmAnchorId: anchorId, id: '9701', creationTimestamp: '2026-10-05T14:59:00.000Z' })],
      delete: async () => { tsDeleted++; },
    },
    createWarmVm: async () => ({}),
    project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ warmWindowCronStart: '0 22 * * *', warmWindowCronEnd: '0 23 * * *' })],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
    clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
  });
  assert.equal((await tsRec.reconcileWarmPools()).expired, 0);
  assert.equal(tsDeleted, 0);
});

test('RS-B26F07 / RS-BB116C: coordinator refuses warm anchor with mismatched project, brokerUrl, or worker SA', async () => {
  const now = Date.parse('2026-10-05T15:00:00Z');
  const warmAnchorId = 'c'.repeat(64);
  const warmName = `warm-fast-${warmAnchorId.slice(0, 16)}`;
  const vm = makeWarmVm({ name: warmName, warmAnchorId, id: '9801', runnersPerVm: 4 });
  const profile = fastProfile({ maxRunnerVms: 2 });
  const ev = {
    repo_owner: OWNER, repo_name: REPO, run_id: '700', job_id: '800',
    run_attempt: '1', action: 'queued', verifiedWebhook: true, labels: ['self-hosted', 'gcp-fast'],
  };
  for (const mismatch of [
    { project: 'other-project' },
    { brokerUrl: 'https://evil.example.invalid/bootstrap' },
    { workerServiceAccountEmail: `wrong@${PROJECT}.iam.gserviceaccount.com` },
    { workerServiceAccountUniqueId: '999999999999999999999' },
  ]) {
    const db = makeFirestore({
      'provisioning_pools/global': {
        entries: JSON.stringify({
          [warmAnchorId]: {
            name: warmName, vmName: warmName, warmStandby: true, warmAnchor: true, warmAnchorId,
            token: randomUUID(), state: 'warm_idle', zone: ZONE, project: PROJECT,
            repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALL_ID,
            profileName: 'fast', instanceTemplateName: FAST_TPL, runnersPerVm: 4,
            consumedSlotIndices: [], instanceId: vm.id, instanceCreationTimestamp: vm.creationTimestamp,
            workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
            ...mismatch,
          },
        }),
      },
    });
    let coldBoots = 0;
    const prov = coordinator({
      firestore: db,
      compute: { async *aggregatedListAsync() { yield [`zones/${ZONE}`, { instances: [vm] }]; } },
      project: PROJECT, zone: ZONE, limit: 1, runnersPerVm: 1,
      instanceTemplateName: DEFAULT_TPL,
      allowedRepositories: [allowedRepo()],
      runnerProfiles: [profile],
      resolveProfile: () => profile,
      workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
      brokerUrl: BROKER_URL,
      clock: () => now,
      logger: () => {},
      createBuild: async () => { coldBoots++; return { metadata: { build: { id: 'cold-fallback-1' } } }; },
    });
    assert.equal(await prov.provision(ev), 'pending');
    assert.equal(coldBoots, 1);
    assert.ok(makePool(db)[warmAnchorId]); // Mismatched warm anchor was NOT claimed or overwritten!
  }
});

test('RS-102B47 / RS-DD8DB1 / RS-32C691 / RS-BB116C: strict reconciler config checks, stale live inventory, and releaseAbsentAnchor token fence', async () => {
  const now = Date.parse('2026-10-05T15:00:00Z');
  const anchorId = 'd'.repeat(64);
  const vmName = `warm-fast-${anchorId.slice(0, 16)}`;
  const baseAnchor = (overrides = {}) => ({
    name: vmName, vmName, warmStandby: true, warmAnchor: true, warmAnchorId: anchorId,
    token: randomUUID(), state: 'pending', zone: ZONE, project: PROJECT,
    repoOwner: OWNER, repoName: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALL_ID,
    profileName: 'fast', instanceTemplateName: FAST_TPL, runnersPerVm: 4,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL, creationStarted: true,
    ...overrides,
  });

  // RS-102B47 / RS-DD8DB1: reconciler fails closed when configured brokerUrl is omitted,
  // or when entry.project, worker SA email/uniqueId, vm.serviceAccounts, or vm.zone project mismatches.
  const badCases = [
    { entryOverrides: {}, vmOverrides: {}, configOverrides: { brokerUrl: undefined } },
    { entryOverrides: { project: 'other-project' }, vmOverrides: {}, configOverrides: {} },
    { entryOverrides: { workerServiceAccountEmail: `wrong@${PROJECT}.iam.gserviceaccount.com` }, vmOverrides: {}, configOverrides: {} },
    { entryOverrides: { workerServiceAccountUniqueId: '999999999999999999999' }, vmOverrides: {}, configOverrides: {} },
    { entryOverrides: {}, vmOverrides: { serviceAccounts: [{ email: `wrong@${PROJECT}.iam.gserviceaccount.com`, scopes: [] }] }, configOverrides: {} },
    { entryOverrides: {}, vmOverrides: { serviceAccounts: [] }, configOverrides: {} },
    { entryOverrides: {}, vmOverrides: { zone: `https://www.googleapis.com/compute/v1/projects/other-project/zones/${ZONE}` }, configOverrides: {} },
    { entryOverrides: { brokerUrl: undefined }, vmOverrides: {}, configOverrides: {} },
  ];
  for (const { entryOverrides, vmOverrides, configOverrides } of badCases) {
    const db = makeFirestore({
      'provisioning_pools/global': { entries: JSON.stringify({ [anchorId]: baseAnchor(entryOverrides) }) },
    });
    const vm = { ...makeWarmVm({ name: vmName, warmAnchorId: anchorId, id: '9901' }), ...vmOverrides };
    const rec = createWarmPoolReconciler({
      firestore: db,
      compute: { get: async () => [vm], delete: async () => { throw new Error('must not delete'); } },
      createWarmVm: async () => ({}),
      project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
      runnerProfiles: [fastProfile({ minWarmVms: 1, maxRunnerVms: 1 })],
      workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
      ...configOverrides,
      clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
    });
    assert.equal((await rec.reconcileWarmPools()).hydrated, 0);
    assert.equal(makePool(db)[anchorId].state, 'pending');
  }

  // RS-BB116C: releaseAbsentAnchor preserves a replacement anchor if token changed before tx commit.
  const origToken = randomUUID();
  const replacementToken = randomUUID();
  const baseDb = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [anchorId]: baseAnchor({ token: origToken, state: 'warm_idle', instanceId: '9902', instanceCreationTimestamp: '2026-10-05T13:00:00.000Z' }),
      }),
    },
  });
  let replaced = false;
  const tokenRaceDb = {
    doc: baseDb.doc,
    collection: baseDb.collection,
    async runTransaction(fn) {
      if (!replaced) {
        replaced = true;
        const cur = makePool(baseDb);
        cur[anchorId] = { ...cur[anchorId], token: replacementToken };
        await baseDb.doc('provisioning_pools/global').set({ entries: JSON.stringify(cur) });
      }
      return baseDb.runTransaction(fn);
    },
  };
  const absentRec = createWarmPoolReconciler({
    firestore: tokenRaceDb,
    compute: { get: async () => { throw Object.assign(new Error('nf'), { code: 5 }); } },
    createWarmVm: async () => ({}),
    project: PROJECT, zone: ZONE, allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ minWarmVms: 1, maxRunnerVms: 1 })],
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID, brokerUrl: BROKER_URL,
    clock: () => now, logger: () => {}, enabled: true, approvedQuiescence: true,
  });
  assert.equal((await absentRec.reconcileWarmPools()).expired, 0);
  assert.equal(makePool(baseDb)[anchorId].token, replacementToken);

  // RS-32C691 / RS-C9DBCF: coordinator rejects warm_idle anchor when live inventory id/creationTimestamp
  // differs or when warmAnchorId does not match the pool entry key.
  const profile = fastProfile({ maxRunnerVms: 2 });
  const ev = {
    repo_owner: OWNER, repo_name: REPO, run_id: '710', job_id: '810',
    run_attempt: '1', action: 'queued', verifiedWebhook: true, labels: ['self-hosted', 'gcp-fast'],
  };
  for (const [entryKey, entryOverrides, vmOverrides] of [
    [anchorId, {}, { id: '9998' }],
    [anchorId, {}, { creationTimestamp: '2026-10-05T14:00:00.000Z' }],
    ['e'.repeat(64), {}, {}],
  ]) {
    const db = makeFirestore({
      'provisioning_pools/global': {
        entries: JSON.stringify({
          [entryKey]: baseAnchor({
            state: 'warm_idle',
            consumedSlotIndices: [],
            instanceId: '9903',
            instanceCreationTimestamp: '2026-10-05T13:00:00.000Z',
            ...entryOverrides,
          }),
        }),
      },
    });
    const vm = makeWarmVm({ name: vmName, warmAnchorId: anchorId, id: '9903', creationTimestamp: '2026-10-05T13:00:00.000Z', ...vmOverrides });
    let coldBoots = 0;
    const prov = coordinator({
      firestore: db,
      compute: { async *aggregatedListAsync() { yield [`zones/${ZONE}`, { instances: [vm] }]; } },
      project: PROJECT, zone: ZONE, limit: 1, runnersPerVm: 1,
      instanceTemplateName: DEFAULT_TPL,
      allowedRepositories: [allowedRepo()],
      runnerProfiles: [profile],
      resolveProfile: () => profile,
      workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_UID,
      brokerUrl: BROKER_URL,
      clock: () => now,
      logger: () => {},
      createBuild: async () => { coldBoots++; return { metadata: { build: { id: 'cold-fallback-2' } } }; },
    });
    assert.equal(await prov.provision(ev), 'pending');
    assert.equal(coldBoots, 1);
    assert.ok(makePool(db)[entryKey]); // Stale/mismatched warm anchor was NOT claimed or deleted!
  }
});

test('reconcileWarmPools retires stale-template idle warm anchors and frees capacity on same tick while preserving busy ones', async () => {
  const now = Date.parse('2026-10-05T14:00:00.000Z');
  const staleIdleId = 'a'.repeat(64);
  const staleIdleName = `warm-fast-${staleIdleId.slice(0, 16)}`;
  const staleBusyId = 'b'.repeat(64);
  const staleBusyName = `warm-fast-${staleBusyId.slice(0, 16)}`;
  const busyJobKey = 'c'.repeat(64);
  const oldTpl = 'runner-fast-old-tpl';

  const makeStaleAnchor = (id, name, instId) => ({
    name,
    vmName: name,
    warmStandby: true,
    warmAnchor: true,
    warmAnchorId: id,
    token: randomUUID(),
    state: 'warm_idle',
    zone: ZONE,
    project: PROJECT,
    repoOwner: OWNER,
    repoName: REPO,
    repositoryId: REPO_ID,
    installationId: INSTALL_ID,
    profileName: 'fast',
    instanceTemplateName: oldTpl,
    runnersPerVm: 4,
    consumedSlotIndices: [],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    creationStarted: true,
    createdAtMs: now - 60000,
    instanceId: instId,
    instanceCreationTimestamp: '2026-10-05T11:59:00.000Z',
  });

  // Case 1: stale idle anchor occupies 1/1 maxRunnerVms -> retired, removed from liveKeysByProfile, and replaced on same tick.
  const dbIdle = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [staleIdleId]: makeStaleAnchor(staleIdleId, staleIdleName, '8001'),
      }),
    },
  });
  let deleted = [];
  let createdVms = [];
  let vmPresent = true;
  const recIdle = createWarmPoolReconciler({
    firestore: dbIdle,
    compute: {
      async get({ instance }) {
        if (instance === staleIdleName && vmPresent) {
          return [makeWarmVm({ name: staleIdleName, warmAnchorId: staleIdleId, id: '8001', creationTimestamp: '2026-10-05T11:59:00.000Z' })];
        }
        const err = new Error('not found');
        err.code = 5;
        throw err;
      },
      async delete({ instance }) {
        deleted.push(instance);
        vmPresent = false;
        return [{}];
      },
      async *aggregatedListAsync() {
        if (vmPresent) {
          yield [`zones/${ZONE}`, { instances: [makeWarmVm({ name: staleIdleName, warmAnchorId: staleIdleId, id: '8001', creationTimestamp: '2026-10-05T11:59:00.000Z' })] }];
        }
      },
    },
    createWarmVm: async req => {
      createdVms.push(req);
      return { operationName: 'op-new-warm' };
    },
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ minWarmVms: 1, maxRunnerVms: 1 })],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: () => {},
    enabled: true,
    approvedQuiescence: true,
  });
  const resIdle = await recIdle.reconcileWarmPools();
  assert.equal(resIdle.status, 'completed');
  assert.equal(resIdle.expired, 1);
  assert.equal(resIdle.created, 1);
  assert.deepEqual(deleted, [staleIdleName]);
  assert.equal(createdVms.length, 1);
  assert.equal(createdVms[0].instanceTemplateName, FAST_TPL);
  const poolAfter = makePool(dbIdle);
  assert.equal(poolAfter[staleIdleId], undefined);
  assert.equal(Object.keys(poolAfter).length, 1);

  // Case 2: stale anchor sharing a VM with an active job slot must be preserved safely.
  const dbBusy = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [staleBusyId]: makeStaleAnchor(staleBusyId, staleBusyName, '8002'),
        [busyJobKey]: {
          name: staleBusyName,
          zone: ZONE,
          state: 'active',
          profileName: 'fast',
          slotIndex: 0,
        },
      }),
    },
  });
  let busyDeleted = 0;
  let busyCreated = 0;
  const recBusy = createWarmPoolReconciler({
    firestore: dbBusy,
    compute: {
      async get() { throw new Error('must not inspect busy stale VM'); },
      async delete() { busyDeleted++; throw new Error('must not delete busy stale VM'); },
      async *aggregatedListAsync() {
        yield [`zones/${ZONE}`, { instances: [makeWarmVm({ name: staleBusyName, warmAnchorId: staleBusyId, id: '8002', creationTimestamp: '2026-10-05T11:59:00.000Z' })] }];
      },
    },
    createWarmVm: async () => { busyCreated++; return {}; },
    project: PROJECT,
    zone: ZONE,
    allowedRepositories: [allowedRepo()],
    runnerProfiles: [fastProfile({ minWarmVms: 1, maxRunnerVms: 1 })],
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_UID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    logger: () => {},
    enabled: true,
    approvedQuiescence: true,
  });
  const resBusy = await recBusy.reconcileWarmPools();
  assert.equal(resBusy.status, 'completed');
  assert.equal(resBusy.expired, 0);
  assert.equal(resBusy.created, 0);
  assert.equal(busyDeleted, 0);
  assert.equal(busyCreated, 0);
  assert.ok(makePool(dbBusy)[staleBusyId]);
});
