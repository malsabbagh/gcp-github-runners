'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {identity} = require('../cloud-functions/webhook-handler/admission/job-identity');
const {createRetirementController} = require('../cloud-functions/cleanup-function/retirement-controller');
const {createScheduledRecovery} = require('../cloud-functions/webhook-handler/recovery/scheduled-recovery');

function makeFixture({
  bootstrapState = 'claimed',
  mintOutcome = 'observed',
  nowMs = 2000000,
  expiresAtMs = 1000000,
  releaseBeforeMs = 500000,
  demandDone = true,
  approvedQuiescence = true,
  multiRunner = true,
  withSibling = false,
  busy = false,
  includeActualJob = false,
  runnerPresent = true,
  vmStatus = 'RUNNING',
  omitRunnerId = false,
  omitMintOutcome = false,
  entryState = 'active',
  vmPresent = true,
} = {}) {
  const ownerEvent = {repo_owner: 'example-owner', repo_name: 'example-repository', run_id: '10', job_id: '20', run_attempt: '1'};
  const {key, name} = identity(ownerEvent);
  const token = '11111111-1111-4111-8111-111111111111';
  const claimId = '22222222-2222-4222-8222-222222222222';
  const labels = ['self-hosted', 'gcp-runner'];
  const runnerName = multiRunner ? `${name}-s4` : name;
  const bootstrap = {
    version: 1, state: bootstrapState, claimId,
    ...(omitRunnerId ? {} : {runnerId: 9342, runnerName, runnerLabels: labels}),
    ...(omitMintOutcome ? {} : {mintOutcome}),
    releaseBeforeMs, expiresAtMs, claimedAtMs: 100000, providerExpiresAtMs: null,
  };
  const entry = {
    name, token, zone: 'us-central1-a', project: 'example-project', instanceId: '12345',
    instanceCreationTimestamp: '2026-12-30T23:48:25.187-08:00', state: entryState,
    demandDone, bootstrapExpiresAtMs: expiresAtMs, bootstrap,
    ...(includeActualJob ? {actualJob: {state: 'running'}} : {}),
    ...(multiRunner ? {
      runnersPerVm: 8, slotIndex: 4, runnerName, reusedVm: true,
      hostAllocationKey: 'a'.repeat(64), repoOwner: ownerEvent.repo_owner, repoName: ownerEvent.repo_name,
      consumedSlotIndices: [0, 1, 2, 3, 5, 6, 7],
    } : {}),
  };
  const job = {done: demandDone, state: demandDone ? 'completed' : 'active', event: JSON.stringify(ownerEvent), bootstrap: JSON.stringify(bootstrap)};
  const sibKey = 'b'.repeat(64);
  const entries = {[key]: entry};
  if (withSibling) {
    entries[sibKey] = {
      name, token: '33333333-3333-4333-8333-333333333333', zone: 'us-central1-a', project: 'example-project',
      instanceId: '12345', instanceCreationTimestamp: entry.instanceCreationTimestamp, state: 'active',
      runnersPerVm: 8, slotIndex: 0, runnerName: `${name}-s0`, hostAllocationKey: 'a'.repeat(64),
      repoOwner: ownerEvent.repo_owner, repoName: ownerEvent.repo_name, consumedSlotIndices: [1, 2],
    };
  }
  const pool = {entries: JSON.stringify(entries)};
  const jobs = new Map([[key, job]]);
  const cursors = new Map();
  const firestore = {
    doc: p => ({key: p}),
    collection: col => ({doc: id => ({key: `${col}/${id}`})}),
    runTransaction: async body => {
      const writes = [];
      const res = await body({
        get: async ref => {
          if (ref.key === 'provisioning_pools/global') return {exists: true, data: () => structuredClone(pool)};
          if (ref.key.startsWith('provisioning_cursors/')) {
            const c = cursors.get(ref.key);
            return {exists: c !== undefined, data: () => structuredClone(c)};
          }
          const j = jobs.get(ref.key.replace('job_provisioning/', ''));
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
  let vm = vmPresent ? {
    id: '12345', name, status: vmStatus, creationTimestamp: entry.instanceCreationTimestamp,
    zone: 'https://www.googleapis.com/compute/v1/projects/example-project/zones/us-central1-a',
    labels: {purpose: 'github-runner'},
    metadata: {
      items: multiRunner
        ? [
            {key: 'allocation-key', value: 'a'.repeat(64)},
            {key: 'vm-id', value: name},
            {key: 'worker-profile', value: 'trusted-private-multi-runner'},
            {key: 'runner-count', value: '8'},
            {key: 'repo-owner', value: ownerEvent.repo_owner},
            {key: 'repo-name', value: ownerEvent.repo_name},
          ]
        : [
            {key: 'allocation-key', value: key},
            {key: 'reservation-token', value: token},
          ],
    },
  } : undefined;
  let runners = runnerPresent ? [{id: 9342, name: runnerName, busy, labels: labels.map(n => ({name: n}))}] : [];
  const calls = [];
  const compute = {
    get: async () => { if (!vm) throw {code: 5}; return [structuredClone(vm)]; },
    delete: async () => { calls.push('compute.delete'); vm = undefined; },
  };
  const runnerAdapter = {
    listRunnerPage: async () => ({total_count: runners.length, runners: structuredClone(runners)}),
    inspectOwnedRunner: async ({runnerId}) => {
      const r = runners.find(x => x.id === runnerId);
      return r ? {status: 'present', busy: r.busy} : {status: 'absent'};
    },
    deregisterOwnedRunner: async ({runnerId}) => {
      calls.push('runner.delete');
      const r = runners.find(x => x.id === runnerId);
      if (r?.busy) return {status: 'preserved', reason: 'busy'};
      runners = runners.filter(x => x.id !== runnerId);
      return {status: 'absent'};
    },
  };
  const controller = createRetirementController({
    firestore, compute, runnerAdapter, projectId: 'example-project',
    repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name,
    approvedQuiescence, clock: () => nowMs,
  });
  const request = {
    key, name, token, zone: 'us-central1-a', project: 'example-project',
    instanceId: '12345', instanceCreationTimestamp: entry.instanceCreationTimestamp, claimId,
  };
  return {
    key, sibKey, request, calls, firestore, controller,
    poolEntry: k => JSON.parse(pool.entries)[k || key],
    jobDoc: () => jobs.get(key),
  };
}

test('retireExpiredClaimed fails closed on unapproved, wrong claim, unexpired, issued, actualJob, and busy runner', async () => {
  assert.equal((await makeFixture({approvedQuiescence: false}).controller.retireExpiredClaimed(makeFixture().request)).reason, 'claimed_quiescence_unapproved');
  const fWrong = makeFixture();
  assert.equal((await fWrong.controller.retireExpiredClaimed({...fWrong.request, claimId: '99999999-9999-4999-8999-999999999999'})).reason, 'claimed_allocation_changed');
  const fFresh = makeFixture({nowMs: 200000, expiresAtMs: 1000000, releaseBeforeMs: 500000, demandDone: true});
  assert.equal((await fFresh.controller.retireExpiredClaimed(fFresh.request)).reason, 'claimed_slot_still_eligible');
  const fIssued = makeFixture({bootstrapState: 'issued'});
  assert.equal((await fIssued.controller.retireExpiredClaimed(fIssued.request)).reason, 'claimed_slot_still_eligible');
  const fActual = makeFixture({includeActualJob: true});
  assert.equal((await fActual.controller.retireExpiredClaimed(fActual.request)).reason, 'claimed_slot_still_eligible');
  const fBusy = makeFixture({busy: true});
  assert.equal((await fBusy.controller.retireExpiredClaimed(fBusy.request)).reason, 'claimed_runner_ambiguous_or_busy');
  assert.deepEqual(fBusy.calls, []);
});

test('retireExpiredClaimed retires secondary multi-runner slot while retaining sibling VM', async () => {
  const f = makeFixture({withSibling: true});
  const res = await f.controller.retireExpiredClaimed(f.request);
  assert.deepEqual(res, {status: 'slot_retired', mode: 'expired_claimed', sharedVmRetained: true});
  assert.deepEqual(f.calls, ['runner.delete']);
  assert.equal(f.poolEntry(f.key), undefined);
  assert.deepEqual(f.poolEntry(f.sibKey).consumedSlotIndices, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(JSON.parse(f.jobDoc().cleanup).mode, 'expired_claimed');
  assert.equal(f.jobDoc().bootstrap, undefined);
  assert.equal(JSON.parse(f.jobDoc().bootstrapHistory).length, 1);
});

test('scheduled-recovery retires final expired claimed slot and deletes idle VM', async () => {
  const f = makeFixture({withSibling: false});
  const authority = {expectedAudience: 'https://mgmt.invalid', adminSubject: 'admin', schedulerSubject: 'sched'};
  const logs = [];
  const recovery = {hydrateAllocation: async () => ({status: 'hydrated'}), recoverAbsentAllocation: async () => ({status: 'preserved'})};
  const scheduler = createScheduledRecovery({
    ...authority, firestore: f.firestore, recovery, retirement: f.controller, dispatcher: null,
    enabled: true, batchSize: 10,
    authenticateInvocation: async () => ({verified: true, audience: authority.expectedAudience, subject: authority.schedulerSubject, role: 'scheduler'}),
    logger: e => logs.push(e),
  });
  const out = await scheduler.runScheduled({});
  assert.deepEqual(out, {status: 'completed', processed: 1, failures: 0});
  assert.ok(logs.some(e => e.outcome === 'expired_claimed_retired'));
  assert.deepEqual(f.calls, ['runner.delete', 'compute.delete']);
  assert.equal(f.poolEntry(), undefined);
  assert.equal(JSON.parse(f.jobDoc().cleanup).state, 'retired');
  assert.equal(JSON.parse(f.jobDoc().cleanup).mode, 'expired_claimed');
  assert.equal(f.jobDoc().bootstrap, undefined);
  assert.equal(JSON.parse(f.jobDoc().bootstrapHistory).length, 1);
});

test('retireExpiredClaimed handles unminted expired claimed slots fail-closed', async () => {
  // Unexpired unminted claim must stay preserved even when demandDone is true.
  const fFresh = makeFixture({omitMintOutcome: true, omitRunnerId: true, runnerPresent: false, nowMs: 200000, expiresAtMs: 1000000});
  assert.equal((await fFresh.controller.retireExpiredClaimed(fFresh.request)).reason, 'claimed_slot_still_eligible');

  // Unexpected runnerId on unminted claim fails closed.
  const fWithId = makeFixture({omitMintOutcome: true, omitRunnerId: false, runnerPresent: false});
  assert.equal((await fWithId.controller.retireExpiredClaimed(fWithId.request)).reason, 'claimed_slot_still_eligible');

  // Unknown matching runner in GitHub inventory fails closed.
  const fUnexpected = makeFixture({omitMintOutcome: true, omitRunnerId: true, runnerPresent: true});
  assert.equal((await fUnexpected.controller.retireExpiredClaimed(fUnexpected.request)).reason, 'claimed_runner_ambiguous_or_busy');
  assert.deepEqual(fUnexpected.calls, []);

  // Secondary unminted expired slot retires without calling runner.delete and preserves sibling VM.
  const fSib = makeFixture({omitMintOutcome: true, omitRunnerId: true, runnerPresent: false, withSibling: true});
  const resSib = await fSib.controller.retireExpiredClaimed(fSib.request);
  assert.deepEqual(resSib, {status: 'slot_retired', mode: 'expired_claimed', sharedVmRetained: true});
  assert.deepEqual(fSib.calls, []);
  assert.equal(fSib.poolEntry(fSib.key), undefined);
  assert.deepEqual(fSib.poolEntry(fSib.sibKey).consumedSlotIndices, [0, 1, 2, 3, 4, 5, 6, 7]);

  // Final unminted expired slot retires via scheduled-recovery and deletes idle VM.
  const fFinal = makeFixture({omitMintOutcome: true, omitRunnerId: true, runnerPresent: false, withSibling: false});
  const authority = {expectedAudience: 'https://mgmt.invalid', adminSubject: 'admin', schedulerSubject: 'sched'};
  const logs = [];
  const recovery = {hydrateAllocation: async () => ({status: 'hydrated'}), recoverAbsentAllocation: async () => ({status: 'preserved'})};
  const scheduler = createScheduledRecovery({
    ...authority, firestore: fFinal.firestore, recovery, retirement: fFinal.controller, dispatcher: null,
    enabled: true, batchSize: 10,
    authenticateInvocation: async () => ({verified: true, audience: authority.expectedAudience, subject: authority.schedulerSubject, role: 'scheduler'}),
    logger: e => logs.push(e),
  });
  const out = await scheduler.runScheduled({});
  assert.deepEqual(out, {status: 'completed', processed: 1, failures: 0});
  assert.ok(logs.some(e => e.outcome === 'expired_claimed_retired'));
  assert.deepEqual(fFinal.calls, ['compute.delete']);
  assert.equal(fFinal.poolEntry(), undefined);
  assert.equal(JSON.parse(fFinal.jobDoc().cleanup).state, 'retired');
  assert.equal(JSON.parse(fFinal.jobDoc().cleanup).mode, 'expired_claimed');
});

test('retireExpiredClaimed retires state=unknown unminted expired slot with absent VM', async () => {
  const f = makeFixture({omitMintOutcome: true, omitRunnerId: true, runnerPresent: false, entryState: 'unknown', vmPresent: false});
  const res = await f.controller.retireExpiredClaimed(f.request);
  assert.deepEqual(res, {status: 'retired', mode: 'expired_claimed'});
  assert.deepEqual(f.calls, []);
  assert.equal(f.poolEntry(), undefined);
  assert.equal(f.jobDoc().bootstrap, undefined);
  assert.equal(JSON.parse(f.jobDoc().bootstrapHistory).length, 1);
});
