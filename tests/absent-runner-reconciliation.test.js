'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {identity} = require('../cloud-functions/webhook-handler/admission/job-identity');
const {createRetirementController} = require('../cloud-functions/cleanup-function/retirement-controller');
const {createLifecycleDispatcher} = require('../cloud-functions/cleanup-function/lifecycle-dispatcher');
const {createScheduledRecovery} = require('../cloud-functions/webhook-handler/recovery/scheduled-recovery');
const {terminalProof} = require('../cloud-functions/cleanup-function/allocation-lifecycle');

function makeFixture({
  vmStatus = 'RUNNING',
  runners = [],
  absentRunnerGraceMs = 60000,
  nowMs = 100000,
  observedAtMs = 10000,
  actualState = 'running',
  includeActualJob = true,
  approvedQuiescence = true,
  dispatchEnabled = true,
  workerDrainQualified = true,
  workerStopQualified = true,
  multiRunner = false,
  withSibling = false,
} = {}) {
  const ownerEvent = {repo_owner: 'example-owner', repo_name: 'example-repository', run_id: '10', job_id: '20', run_attempt: '1'};
  const {key, name} = identity(ownerEvent);
  const token = '11111111-1111-4111-8111-111111111111';
  const claimId = '22222222-2222-4222-8222-222222222222';
  const labels = ['self-hosted', 'gcp-runner'];
  const runnerName = multiRunner ? `${name}-s1` : name;
  const bootstrap = {version: 1, state: 'issued', claimId, runnerId: 77, runnerName, runnerLabels: labels};
  const actual = {
    version: 1, key, repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name,
    runId: '10', jobId: '20', runAttempt: '1', runnerId: '77', runnerName, claimId,
    reservationToken: token, instanceId: '12345', instanceCreationTimestamp: '2000-01-01T00:00:00Z',
    state: actualState, verifiedWebhook: true, observedAtMs,
  };
  const entry = {
    name, token, zone: 'us-central1-a', project: 'example-project', instanceId: '12345',
    instanceCreationTimestamp: actual.instanceCreationTimestamp, state: 'active', demandDone: false,
    bootstrap, runnerIdentity: {id: 77, name: runnerName, labels},
    ...(includeActualJob ? {actualJob: actual} : {}),
    ...(multiRunner ? {
      runnersPerVm: 4, slotIndex: 1, runnerName, reusedVm: true, hostAllocationKey: 'a'.repeat(64),
      repoOwner: ownerEvent.repo_owner, repoName: ownerEvent.repo_name,
    } : {}),
  };
  const job = {
    done: false, event: JSON.stringify(ownerEvent), bootstrap: JSON.stringify(bootstrap),
    ...(includeActualJob ? {actualJob: JSON.stringify(actual)} : {}),
    ...(actualState === 'completed' && includeActualJob ? {actualCompletion: JSON.stringify(actual)} : {}),
  };
  const poolEntries = {[key]: entry};
  const sibKey = 'b'.repeat(64);
  if (withSibling) {
    poolEntries[sibKey] = {
      name, token: '33333333-3333-4333-8333-333333333333', zone: 'us-central1-a', project: 'example-project',
      instanceId: '12345', instanceCreationTimestamp: actual.instanceCreationTimestamp, state: 'active',
      runnersPerVm: 4, slotIndex: 0, runnerName: `${name}-s0`, hostAllocationKey: 'a'.repeat(64),
      repoOwner: ownerEvent.repo_owner, repoName: ownerEvent.repo_name,
    };
  }
  const pool = {entries: JSON.stringify(poolEntries)};
  const jobs = new Map([[key, job]]);
  const cursors = new Map();
  let currentNow = nowMs;
  const clock = () => currentNow;
  const firestore = {
    doc: refPath => ({key: refPath}),
    collection: col => ({doc: id => ({key: `${col}/${id}`})}),
    runTransaction: async body => {
      const writes = [];
      const res = await body({
        get: async ref => {
          const k = ref.key;
          if (k === 'provisioning_pools/global') return {exists: true, data: () => structuredClone(pool)};
          if (k.startsWith('provisioning_cursors/')) {
            const c = cursors.get(k);
            return {exists: c !== undefined, data: () => structuredClone(c)};
          }
          const j = jobs.get(k.replace('job_provisioning/', ''));
          return {exists: j !== undefined, data: () => structuredClone(j)};
        },
        set: (ref, data, options) => writes.push([ref.key, structuredClone(data), options]),
      });
      for (const [k, data, options] of writes) {
        if (k === 'provisioning_pools/global') {
          if (!options?.merge) Object.keys(pool).forEach(p => delete pool[p]);
          Object.assign(pool, data);
        } else if (k.startsWith('provisioning_cursors/')) {
          cursors.set(k, data);
        } else {
          const jid = k.replace('job_provisioning/', '');
          const prev = jobs.get(jid) || {};
          jobs.set(jid, options?.merge ? {...prev, ...data} : data);
        }
      }
      return res;
    },
  };
  let vm = {
    id: '12345', name, status: vmStatus,
    creationTimestamp: actual.instanceCreationTimestamp,
    zone: `https://www.googleapis.com/compute/v1/projects/example-project/zones/us-central1-a`,
    selfLink: `https://www.googleapis.com/compute/v1/projects/example-project/zones/us-central1-a/instances/${name}`,
    labels: {purpose: 'github-runner'},
    metadata: {
      items: multiRunner
        ? [
            {key: 'allocation-key', value: 'a'.repeat(64)},
            {key: 'vm-id', value: name},
            {key: 'worker-profile', value: 'trusted-private-multi-runner'},
            {key: 'runner-count', value: '4'},
            {key: 'repo-owner', value: ownerEvent.repo_owner},
            {key: 'repo-name', value: ownerEvent.repo_name},
          ]
        : [
            {key: 'allocation-key', value: key},
            {key: 'reservation-token', value: token},
          ],
    },
  };
  let currentRunners = structuredClone(runners);
  const computeCalls = [];
  const compute = {
    get: async () => { if (!vm) throw {code: 5}; return [structuredClone(vm)]; },
    stop: async () => { computeCalls.push('stop'); vm = {...vm, status: 'TERMINATED'}; },
    delete: async () => { computeCalls.push('delete'); vm = undefined; },
  };
  const runnerAdapter = {
    listRunnerPage: async () => ({total_count: currentRunners.length, runners: structuredClone(currentRunners)}),
    inspectOwnedRunner: async ({runnerId}) => {
      const r = currentRunners.find(x => x.id === runnerId);
      return r ? {status: 'present', busy: r.busy} : {status: 'absent'};
    },
    deregisterOwnedRunner: async () => { currentRunners = []; return {status: 'absent'}; },
  };
  const ops = new Map();
  let nextUuid = 1;
  const workerControl = {
    requestDrain: async env => {
      const ack = {version: 1, dispatchId: env.dispatchId, phase: 'drain', binding: env.binding,
        evidenceSha256: env.evidenceSha256, authenticated: true, incarnationFenced: true, state: 'drained'};
      ops.set(env.dispatchId, ack);
      return ack;
    },
    requestStop: async env => {
      const ack = {version: 1, dispatchId: env.dispatchId, phase: 'stop', binding: env.binding,
        evidenceSha256: env.evidenceSha256, authenticated: true, incarnationFenced: true, state: 'stopped'};
      ops.set(env.dispatchId, ack);
      return ack;
    },
    inspectOperation: async env => ops.get(env.dispatchId) || null,
  };
  const retirement = createRetirementController({
    firestore, compute, runnerAdapter, projectId: 'example-project',
    repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name,
    approvedQuiescence, workerStopQualified, absentRunnerGraceMs, clock,
  });
  const dispatcher = createLifecycleDispatcher({
    firestore, compute, runnerAdapter, workerControl,
    repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name,
    projectId: 'example-project', dispatchEnabled, workerDrainQualified, workerStopQualified, approvedQuiescence,
    clock, newDispatchId: () => `44444444-4444-4444-8444-${String(nextUuid++).padStart(12, '0')}`,
  });
  const request = {
    key, name, token, zone: 'us-central1-a', project: 'example-project',
    instanceId: '12345', instanceCreationTimestamp: actual.instanceCreationTimestamp, claimId,
  };
  return {
    key, sibKey, name, entry, request, computeCalls, retirement, dispatcher, firestore,
    poolEntry: k => JSON.parse(pool.entries)[k || key],
    jobDoc: () => jobs.get(key),
    setJob: data => jobs.set(key, data),
    setPoolEntry: (data, k) => {
      const all = JSON.parse(pool.entries);
      all[k || key] = data;
      pool.entries = JSON.stringify(all);
    },
    setRunners: r => { currentRunners = r; },
    setNow: ms => { currentNow = ms; },
  };
}

test('reconcileAbsentRunnerCompletion rejects invalid grace config, wrong request, grace pending, present runner, and missing actualJob', async () => {
  assert.throws(() => createRetirementController({
    firestore: {doc: () => ({})}, compute: {}, runnerAdapter: {}, projectId: 'p',
    repositoryOwner: 'o', repositoryName: 'r', absentRunnerGraceMs: -1,
  }));

  const f = makeFixture({nowMs: 20000, observedAtMs: 10000, absentRunnerGraceMs: 60000});
  assert.equal((await f.retirement.reconcileAbsentRunnerCompletion({...f.request, project: 'wrong'})).status, 'preserved');
  assert.equal((await f.retirement.reconcileAbsentRunnerCompletion(f.request)).reason, 'absent_runner_grace_pending');

  f.setNow(100000);
  f.setRunners([{id: 77, name: f.name, busy: true, labels: [{name: 'self-hosted'}, {name: 'gcp-runner'}]}]);
  assert.equal((await f.retirement.reconcileAbsentRunnerCompletion(f.request)).reason, 'runner_still_present_or_unknown');

  const noActual = makeFixture({includeActualJob: false});
  assert.equal((await noActual.retirement.reconcileAbsentRunnerCompletion(noActual.request)).reason, 'missing_running_actual_job');

  const completed = makeFixture({actualState: 'completed'});
  assert.equal((await completed.retirement.reconcileAbsentRunnerCompletion(completed.request)).reason, 'already_completed');

  const conflicted = makeFixture();
  const cEntry = conflicted.poolEntry();
  cEntry.associationConflict = {version: 1, reason: 'conflict'};
  conflicted.setPoolEntry(cEntry);
  assert.equal((await conflicted.retirement.reconcileAbsentRunnerCompletion(conflicted.request)).reason, 'completion_conflict_or_present');
});

test('reconcileAbsentRunnerCompletion allows single-runner drain, stop, and retire without fabricating verifiedWebhook', async () => {
  const f = makeFixture({vmStatus: 'RUNNING', runners: []});
  assert.equal((await f.retirement.retireAllocation(f.request)).reason, 'missing_terminal_ownership_proof');

  const rec = await f.retirement.reconcileAbsentRunnerCompletion(f.request);
  assert.deepEqual(rec, {status: 'reconciled', reason: 'ephemeral_runner_absent_after_in_progress'});
  assert.equal(f.jobDoc().actualCompletion, undefined);
  assert.equal(f.poolEntry().actualJob.state, 'running');
  assert.equal(JSON.parse(f.jobDoc().reconciledCompletion).reason, 'ephemeral_runner_absent_after_in_progress');
  assert.equal(terminalProof({key: f.key, entry: f.poolEntry(), job: f.jobDoc()}, 'example-owner', 'example-repository'), true);

  // Corrupt reconciledCompletion mirror must fail closed
  const badJob = {...f.jobDoc(), reconciledCompletion: JSON.stringify({...JSON.parse(f.jobDoc().reconciledCompletion), reason: 'tampered'})};
  assert.equal(terminalProof({key: f.key, entry: f.poolEntry(), job: badJob}, 'example-owner', 'example-repository'), false);

  const authority = {expectedAudience: 'https://mgmt.invalid', adminSubject: 'admin', schedulerSubject: 'sched'};
  const logs = [];
  const f2 = makeFixture({vmStatus: 'RUNNING', runners: []});
  const recovery = {hydrateAllocation: async () => ({status: 'hydrated'}), recoverAbsentAllocation: async () => ({status: 'preserved'})};
  const scheduler = createScheduledRecovery({
    ...authority, firestore: f2.firestore, recovery, retirement: f2.retirement, dispatcher: f2.dispatcher,
    enabled: true, batchSize: 10,
    authenticateInvocation: async () => ({verified: true, audience: authority.expectedAudience, subject: authority.schedulerSubject, role: 'scheduler'}),
    logger: e => logs.push(e),
  });
  const run = await scheduler.runScheduled({});
  assert.deepEqual(run, {status: 'completed', processed: 1, failures: 0});
  assert.ok(logs.some(e => e.outcome === 'absent_runner_completion_reconciled'));
  assert.equal(f2.poolEntry(), undefined);
  assert.deepEqual(f2.computeCalls, ['stop', 'delete']);
  const cleanup = JSON.parse(f2.jobDoc().cleanup);
  assert.equal(cleanup.state, 'retired');
  assert.equal(cleanup.actualCompletion, null);
  assert.ok(cleanup.reconciledCompletion);
  assert.equal(f2.jobDoc().reconciledCompletion, undefined);
});

test('reconcileAbsentRunnerCompletion retires multi-runner slot cleanly while keeping sibling VM alive', async () => {
  const f = makeFixture({vmStatus: 'RUNNING', runners: [], multiRunner: true, withSibling: true});
  assert.equal((await f.retirement.reconcileAbsentRunnerCompletion(f.request)).status, 'reconciled');
  assert.equal((await f.retirement.requestDrain(f.request)).status, 'intent_recorded');
  assert.equal((await f.dispatcher.dispatchIntent({...f.request, phase: 'drain'})).status, 'acknowledged');
  const retired = await f.retirement.retireAllocation(f.request);
  assert.deepEqual(retired, {status: 'slot_retired', sharedVmRetained: true});
  assert.deepEqual(f.computeCalls, []);
  assert.equal(f.poolEntry(f.key), undefined);
  assert.deepEqual(f.poolEntry(f.sibKey).consumedSlotIndices, [1]);
  assert.ok(JSON.parse(f.jobDoc().cleanup).reconciledCompletion);
});
