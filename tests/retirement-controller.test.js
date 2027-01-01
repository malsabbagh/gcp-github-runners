'use strict';
// Built-in runner only. Root composes the four pure modules before execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const {identity} = require('../cloud-functions/webhook-handler/admission/job-identity');
const {createRetirementController} = require('../cloud-functions/cleanup-function/retirement-controller');
const {terminalProof} = require('../cloud-functions/cleanup-function/allocation-lifecycle');
function fixture({vmStatus = 'TERMINATED', absent = false, approvedQuiescence = false,
                  busy = false, archived = false} = {}) {
  const ownerEvent = {repo_owner: 'example-owner', repo_name: 'example-repository', run_id: '10', job_id: '20', run_attempt: '1'};
  const actualEvent = {...ownerEvent, job_id: '21'};
  const {key, name} = identity(ownerEvent), actualKey = identity(actualEvent).key;
  const token = '11111111-1111-4111-8111-111111111111';
  const claimId = '22222222-2222-4222-8222-222222222222';
  const labels = ['self-hosted', 'private-one-job'];
  const bootstrap = {version: 1, state: 'issued', claimId, runnerId: 77, runnerName: name, runnerLabels: labels};
  const actual = {version: 1, key: actualKey, repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name,
    runId: '10', jobId: '21', runAttempt: '1', runnerId: '77', runnerName: name, claimId,
    reservationToken: token, instanceId: '12345', instanceCreationTimestamp: '2000-01-01T00:00:00Z',
    state: 'completed', verifiedWebhook: true, observedAtMs: 100};
  const entry = {name, token, zone: 'zone-a', project: 'example-project', instanceId: '12345',
    instanceCreationTimestamp: actual.instanceCreationTimestamp, state: 'active', demandDone: false, bootstrap,
    runnerIdentity: {id: 77, name, labels}, actualJob: actual};
  const job = {done: false, event: JSON.stringify(ownerEvent), bootstrap: JSON.stringify(bootstrap),
    actualJob: JSON.stringify(actual), actualCompletion: JSON.stringify(actual)};
  const pool = {entries: JSON.stringify(archived ? {} : {[key]: entry}), preservedField: 'unchanged'};
  if (archived) {
    job.pendingCleanup = JSON.stringify([{allocation: structuredClone(entry), archivedAtMs: 100}]);
    job.bootstrapHistory = JSON.stringify([{instanceId: entry.instanceId, instanceCreationTimestamp: entry.instanceCreationTimestamp,
      reservationToken: token, bootstrap: structuredClone(bootstrap), archivedAtMs: 100}]);
    delete job.bootstrap;
  }
  const calls = [];
  const firestore = {doc: name => ({name}), runTransaction: async body => body({
    get: async ref => ({exists: true, data: () => structuredClone(ref.name.startsWith('provisioning_pools/') ? pool : job)}),
    set: (ref, data, options) => {
      const target = ref.name.startsWith('provisioning_pools/') ? pool : job;
      if (!options?.merge) Object.keys(target).forEach(k => delete target[k]);
      Object.assign(target, structuredClone(data));
    }})};
  let vm = absent ? undefined : {id: entry.instanceId, name, status: vmStatus,
    creationTimestamp: entry.instanceCreationTimestamp, zone: 'projects/example-project/zones/zone-a',
    labels: {purpose: 'github-runner'}, metadata: {items: [{key: 'allocation-key', value: key}, {key: 'reservation-token', value: token}]}};
  let runners = [{id: 77, name, busy, labels: labels.map(name => ({name}))}];
  const compute = {get: async () => {calls.push('compute.get'); if (!vm) throw {code: 5}; return [structuredClone(vm)];},
    delete: async () => {calls.push('compute.delete'); vm = undefined;}, stop: async () => {throw Error('stop must never execute');}};
  const runnerAdapter = {listRunnerPage: async ({page, perPage}) => {
    calls.push('runner.list'); return {total_count: runners.length, runners: structuredClone(runners.slice((page - 1) * perPage, page * perPage))};
  }, inspectOwnedRunner: async () => {
    calls.push('runner.inspect'); const row = runners.find(r => r.id === 77);
    return row ? {status: 'present', busy: row.busy} : {status: 'absent'};
  }, deregisterOwnedRunner: async () => {calls.push('runner.delete'); runners = []; return {status: 'absent'};}};
  const controller = createRetirementController({firestore, compute, runnerAdapter, projectId: entry.project,
    repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name, approvedQuiescence});
  const request = {key, name, token, zone: entry.zone, project: entry.project, instanceId: entry.instanceId,
    instanceCreationTimestamp: entry.instanceCreationTimestamp, claimId};
  return {key, name, entry, job, pool, compute, runnerAdapter, controller, request, calls,
    poolEntry: () => JSON.parse(pool.entries)[key], setPoolEntry: value => {pool.entries = JSON.stringify({[key]: value});},
    setRunners: value => {runners = value;}, changeVm: update => {vm = {...vm, ...update};}};
}
test('supplied wrong claim cannot drain stop retire or reconcile before provider observations', async () => {
  const f = fixture({approvedQuiescence: true});
  const request = {...f.request, claimId: '99999999-9999-4999-8999-999999999999'};
  for (const method of ['requestDrain', 'prepareStop', 'retireAllocation', 'reconcileOrphan'])
    assert.equal((await f.controller[method](request)).status, 'preserved');
  assert.deepEqual(f.calls, []); assert.ok(f.poolEntry()); assert.equal(f.job.lifecycle, undefined);
});
test('large decimal VM identifiers retain exact incarnation proof without numeric conversion', async () => {
  const f = fixture({approvedQuiescence: true}), instanceId = '9223372036854775807';
  const entry = f.poolEntry(); entry.instanceId = instanceId; entry.actualJob.instanceId = instanceId;
  f.setPoolEntry(entry); f.job.actualJob = JSON.stringify(entry.actualJob); f.job.actualCompletion = f.job.actualJob;
  f.changeVm({id: instanceId}); const request = {...f.request, instanceId};
  assert.equal((await f.controller.requestDrain(request)).status, 'intent_recorded');
  assert.equal((await f.controller.retireAllocation(request)).status, 'retired');
  assert.equal(f.job.done, false); assert.equal(JSON.parse(f.job.cleanup).instanceId, instanceId);
});
test('different actual signed job retires without completing original reserved demand', async () => {
  const f = fixture({approvedQuiescence: true});
  assert.equal((await f.controller.retireAllocation(f.request)).status, 'retired');
  assert.equal(f.job.done, false); assert.equal(f.poolEntry(), undefined);
  assert.equal(JSON.parse(f.job.cleanup).allocation.actualJob.jobId, '21');
  assert.equal(f.pool.preservedField, 'unchanged');
});
test('drain and stop preparation record mirrored intents, never Compute stop/delete', async () => {
  const f = fixture({vmStatus: 'RUNNING'});
  assert.equal((await f.controller.prepareStop(f.request)).status, 'preserved');
  assert.equal((await f.controller.requestDrain(f.request)).status, 'intent_recorded');
  assert.equal((await f.controller.prepareStop(f.request)).status, 'intent_recorded');
  assert.deepEqual(f.poolEntry().lifecycle, JSON.parse(f.job.lifecycle));
  assert.equal(f.poolEntry().lifecycle.stop.sideEffectsEnabled, false);
  assert.ok(!f.calls.includes('compute.delete')); assert.ok(!f.calls.includes('runner.delete'));
});
test('busy actual runner cannot drain', async () => {
  const f = fixture({vmStatus: 'RUNNING', busy: true});
  assert.equal((await f.controller.requestDrain(f.request)).status, 'preserved');
  assert.equal(f.job.lifecycle, undefined);
});
test('running/unknown VM cannot be retired by signed completion alone', async () => {
  for (const vmStatus of ['RUNNING', 'STAGING', 'UNKNOWN']) {
    const f = fixture({vmStatus, approvedQuiescence: true});
    assert.equal((await f.controller.retireAllocation(f.request)).status, 'preserved');
    assert.ok(!f.calls.includes('runner.delete')); assert.ok(f.poolEntry());
  }
});
test('idle and original demand done cannot replace actual signed completion', async () => {
  const f = fixture(); f.job.done = true; const entry = f.poolEntry(); entry.demandDone = true;
  entry.actualJob.state = 'running'; f.setPoolEntry(entry); f.job.actualJob = JSON.stringify(entry.actualJob);
  delete f.job.actualCompletion;
  assert.equal((await f.controller.requestDrain(f.request)).status, 'preserved');
});
test('completion reorder/mirror mismatch and sticky conflict preserve', async () => {
  const f = fixture(); const proof = JSON.parse(f.job.actualCompletion); proof.claimId = 'other';
  f.job.actualCompletion = JSON.stringify(proof);
  assert.equal((await f.controller.retireAllocation(f.request)).status, 'preserved');
  f.job.actualCompletion = f.job.actualJob; f.job.associationConflict = JSON.stringify({reason: 'conflict'});
  assert.equal((await f.controller.requestDrain(f.request)).status, 'preserved');
});
test('ownership mutation during inspection cannot fence or delete', async () => {
  const f = fixture({vmStatus: 'RUNNING'}); const get = f.compute.get;
  f.compute.get = async () => {const answer = await get(); const changed = f.poolEntry(); changed.token = '33333333-3333-4333-8333-333333333333'; f.setPoolEntry(changed); return answer;};
  assert.equal((await f.controller.requestDrain(f.request)).status, 'preserved'); assert.equal(f.job.lifecycle, undefined);
});
test('default quiescence prohibits present orphan deregistration and keeps charged receipt', async () => {
  const f = fixture({absent: true});
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved');
  assert.equal(f.poolEntry().state, 'orphaned'); assert.ok(!f.calls.includes('runner.delete'));
  assert.equal(JSON.parse(f.job.cleanup).runnerAbsent, false);
});
test('known absent runner+VM orphan closes live slot without changing original completion', async () => {
  const f = fixture({absent: true}); f.setRunners([]);
  assert.deepEqual(await f.controller.reconcileOrphan(f.request), {status: 'orphan_reconciled', accountingGap: false});
  assert.equal(f.poolEntry(), undefined); assert.equal(f.job.done, false); assert.ok(!f.calls.includes('runner.delete'));
});
test('busy orphan stays charged even when Compute is absent', async () => {
  const f = fixture({absent: true, busy: true, approvedQuiescence: true});
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved');
  assert.ok(f.poolEntry()); assert.ok(!f.calls.includes('runner.delete'));
});
test('provider absence ambiguity never frees a receipt', async () => {
  const f = fixture({absent: true}); f.compute.get = async () => {throw {code: 404};};
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved'); assert.ok(f.poolEntry());
});
test('new/replaced incarnation or changed claim cannot reconcile orphan', async () => {
  const f = fixture(); f.changeVm({id: '67890'});
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved');
  f.request.claimId = 'different'; assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved');
});
test('unknown minted ID and missing historical labels never guess a runner', async () => {
  for (const field of ['runnerId', 'runnerLabels']) {
    const f = fixture({absent: true}); const entry = f.poolEntry(); delete entry.bootstrap[field];
    f.setPoolEntry(entry); f.job.bootstrap = JSON.stringify(entry.bootstrap);
    assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved'); assert.ok(!f.calls.includes('runner.inspect'));
  }
});
test('known claimed mint can reconcile only exact mirrored labels/claim after VM loss', async () => {
  const f = fixture({absent: true}); const entry = f.poolEntry(); entry.bootstrap.state = 'claimed'; entry.bootstrap.mintOutcome = 'observed';
  delete entry.runnerIdentity; delete entry.actualJob; delete f.job.actualJob; delete f.job.actualCompletion; f.setPoolEntry(entry); f.job.bootstrap = JSON.stringify(entry.bootstrap); f.setRunners([]);
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'orphan_reconciled');
});
test('changed actual runner labels never qualify orphan deletion', async () => {
  const f = fixture({absent: true, approvedQuiescence: true});
  f.setRunners([{id: 77, name: f.name, busy: false, labels: [{name: 'different'}]}]);
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved'); assert.ok(!f.calls.includes('runner.delete'));
});
test('retry after deregistration uncertainty does not repeat deletion or reset claim', async () => {
  const f = fixture({absent: true, approvedQuiescence: true}); const list = f.runnerAdapter.listRunnerPage; let fail = true;
  f.runnerAdapter.listRunnerPage = async args => {if (fail && f.calls.includes('runner.delete')) {fail = false; throw Error('opaque');} return list(args);};
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved'); assert.ok(f.poolEntry());
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'orphan_reconciled');
  assert.equal(f.calls.filter(x => x === 'runner.delete').length, 1);
});
test('archived exact-bound orphan reports preexisting accounting gap', async () => {
  const f = fixture({absent: true, archived: true}); f.setRunners([]);
  assert.deepEqual(await f.controller.reconcileOrphan(f.request),
    {status: 'orphan_reconciled', accountingGap: true, capacityAlreadyReleased: true});
  assert.equal(JSON.parse(f.job.pendingCleanup)[0].cleanup.accountingGap, true);
});
test('archive receipt mismatch or replacement live allocation preserves', async () => {
  const f = fixture({absent: true, archived: true}); const history = JSON.parse(f.job.bootstrapHistory); history[0].reservationToken = 'wrong';
  f.job.bootstrapHistory = JSON.stringify(history);
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved');
});
test('strict legacy exact reserved receipt/job completion compatibility', () => {
  const f = fixture(); const entry = f.poolEntry(); delete entry.actualJob; entry.demandDone = true; f.job.done = true;
  delete f.job.actualJob; delete f.job.actualCompletion;
  f.job.completion = JSON.stringify({verifiedWebhook: true, runnerId: '77', runnerName: f.name,
    repositoryOwner: 'example-owner', repositoryName: 'example-repository', jobId: '20', runId: '10', runAttempt: '1'});
  assert.equal(terminalProof({key: f.key, entry, job: f.job}, 'example-owner', 'example-repository'), true);
  const changed = JSON.parse(f.job.completion); changed.jobId = '21'; f.job.completion = JSON.stringify(changed);
  assert.equal(terminalProof({key: f.key, entry, job: f.job}, 'example-owner', 'example-repository'), false);
});

test('running actual job remains charged after VM loss even with quiescence', async () => {
  const f = fixture({absent: true, approvedQuiescence: true}); const entry = f.poolEntry(); entry.actualJob.state = 'running'; f.setPoolEntry(entry); f.job.actualJob = JSON.stringify(entry.actualJob); delete f.job.actualCompletion; f.setRunners([]);
  assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved'); assert.ok(f.poolEntry());
});
test('original demand executing elsewhere stays associated after own VM retirement', async () => {
  const f = fixture({approvedQuiescence: true}); f.job.executedBy = JSON.stringify({state: 'running'});
  assert.equal((await f.controller.retireAllocation(f.request)).status, 'retired'); assert.equal(f.job.state, 'associated'); assert.equal(f.job.done, false);
});

test('unapproved retirement never invokes GitHub deregistration for a present exact runner', async () => {
  for (const absent of [false, true]) {
    const f = fixture({absent});
    assert.equal((await f.controller.retireAllocation(f.request)).status, 'preserved');
    assert.ok(f.poolEntry()); assert.ok(!f.calls.includes('runner.delete')); assert.ok(!f.calls.includes('compute.delete'));
  }
});
test('already absent runner and VM close read-only even when quiescence is unapproved', async () => {
  const f = fixture({absent: true}); f.setRunners([]);
  assert.equal((await f.controller.retireAllocation(f.request)).status, 'retired');
  assert.equal(f.poolEntry(), undefined); assert.equal(f.job.done, false);
  assert.ok(!f.calls.includes('runner.delete')); assert.ok(!f.calls.includes('compute.delete'));
});

test('actual proof changing during final orphan provider observations prevents deregistration', async () => {
  for (const phase of ['inspect', 'final_inventory']) {
    const f = fixture({absent: true, approvedQuiescence: true});
    function mutate() {
      const entry = f.poolEntry(); entry.actualJob.state = 'running'; f.setPoolEntry(entry);
      f.job.actualJob = JSON.stringify(entry.actualJob); delete f.job.actualCompletion;
    }
    if (phase === 'inspect') {
      const inspect = f.runnerAdapter.inspectOwnedRunner;
      f.runnerAdapter.inspectOwnedRunner = async input => {const answer = await inspect(input); mutate(); return answer;};
    } else {
      const list = f.runnerAdapter.listRunnerPage; let reads = 0;
      f.runnerAdapter.listRunnerPage = async input => {const answer = await list(input); if (++reads === 2) mutate(); return answer;};
    }
    assert.equal((await f.controller.reconcileOrphan(f.request)).status, 'preserved');
    assert.ok(f.poolEntry()); assert.ok(!f.calls.includes('runner.delete')); assert.ok(!f.calls.includes('compute.delete'));
  }
});

function unbootstrappedFixture({vmStatus = 'RUNNING', absent = false, approvedQuiescence = true,
                                state = 'pending', demandDone = false, jobDone = false,
                                executedBy = undefined, expiresAtMs = 1000, now = 2000,
                                runners = [], metadataToken, extraEntries = {},
                                entryPatch = {}, jobPatch = {}, vmPatch = {}, deleteRemovesVm = true,
                                nameOverride} = {}) {
  const ownerEvent = {repo_owner: 'example-owner', repo_name: 'example-repository', run_id: '30', job_id: '40', run_attempt: '1'};
  const idInfo = identity(ownerEvent);
  const key = idInfo.key;
  const name = nameOverride || idInfo.name;
  const token = '11111111-1111-4111-8111-111111111111';
  const entry = {name, token, zone: 'zone-a', project: 'example-project', state,
    demandDone, bootstrapExpiresAtMs: expiresAtMs, creationStarted: true, ...entryPatch};
  const job = {done: jobDone, state: jobDone ? 'completed' : 'pending', event: JSON.stringify(ownerEvent),
    ...(executedBy ? {executedBy} : {}), ...jobPatch};
  const pool = {entries: JSON.stringify({[key]: entry, ...extraEntries})};
  const calls = [];
  const firestore = {doc: docName => ({name: docName}), runTransaction: async body => body({
    get: async ref => ({exists: true, data: () => structuredClone(ref.name.startsWith('provisioning_pools/') ? pool : job)}),
    set: (ref, data, options) => {
      const target = ref.name.startsWith('provisioning_pools/') ? pool : job;
      if (!options?.merge) Object.keys(target).forEach(k => delete target[k]);
      Object.assign(target, structuredClone(data));
    }})};
  let vm = absent ? undefined : {id: '55555', name, status: vmStatus,
    creationTimestamp: '2026-12-30T10:00:00Z', zone: 'projects/example-project/zones/zone-a',
    labels: {purpose: 'github-runner'},
    metadata: {items: [{key: 'allocation-key', value: key}, {key: 'reservation-token', value: metadataToken || token}]},
    ...vmPatch};
  const compute = {
    get: async () => {calls.push('compute.get'); if (!vm) throw {code: 5}; return [structuredClone(vm)];},
    delete: async () => {calls.push('compute.delete'); if (deleteRemovesVm) vm = undefined;},
    stop: async () => {throw Error('stop must never execute');}
  };
  let currentRunners = runners;
  const runnerAdapter = {
    listRunnerPage: async ({page, perPage}) => {
      calls.push('runner.list');
      return {total_count: currentRunners.length, runners: structuredClone(currentRunners.slice((page - 1) * perPage, page * perPage))};
    },
    inspectOwnedRunner: async () => ({status: 'absent'}),
    deregisterOwnedRunner: async () => {throw Error('deregister must never execute');}
  };
  const controller = createRetirementController({firestore, compute, runnerAdapter,
    projectId: entry.project, repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name,
    approvedQuiescence, clock: () => now});
  const request = {key, name, token, zone: entry.zone, project: entry.project};
  return {key, name, token, entry, job, pool, controller, request, calls,
    poolEntry: () => JSON.parse(pool.entries)[key],
    setAbsent: () => {vm = undefined;}};
}

test('retireUnbootstrapped deletes expired owned VM and releases slot with archived prior history', async () => {
  const f = unbootstrappedFixture({
    expiresAtMs: 1000, now: 2000,
    jobPatch: {
      bootstrapHistory: JSON.stringify([{reservationToken: '99999999-9999-4999-8999-999999999999', instanceId: '1', bootstrap: {state: 'issued'}}]),
      cleanup: JSON.stringify({state: 'retired', allocation: {token: '99999999-9999-4999-8999-999999999999'}}),
    }
  });
  const res = await f.controller.retireUnbootstrapped(f.request);
  assert.deepEqual(res, {status: 'retired', mode: 'unbootstrapped'});
  assert.equal(f.poolEntry(), undefined);
  assert.equal(f.job.state, 'waiting');
  assert.equal(JSON.parse(f.job.cleanup).mode, 'unbootstrapped');
  assert.equal(JSON.parse(f.job.cleanup).reason, 'unbootstrapped_bootstrap_expired');
  assert.ok(f.calls.includes('compute.delete'));
});

test('retireUnbootstrapped handles async VM deletion across two ticks via durable delete mark', async () => {
  const f = unbootstrappedFixture({expiresAtMs: 1000, now: 2000, deleteRemovesVm: false});
  const first = await f.controller.retireUnbootstrapped(f.request);
  assert.deepEqual(first, {status: 'preserved', reason: 'unbootstrapped_delete_in_progress'});
  assert.equal(f.poolEntry().state, 'retiring');
  assert.equal(f.poolEntry().unbootstrappedDeleteRequestedAtMs, 2000);
  f.setAbsent();
  const second = await f.controller.retireUnbootstrapped(f.request);
  assert.deepEqual(second, {status: 'retired', mode: 'unbootstrapped'});
  assert.equal(f.poolEntry(), undefined);
});

test('retireUnbootstrapped retires unexpired VM when demand is closed', async () => {
  for (const opts of [
    {demandDone: true, expectedState: 'waiting'},
    {jobDone: true, expectedState: 'completed'},
    {executedBy: 'other-runner', expectedState: 'associated'},
  ]) {
    const f = unbootstrappedFixture({expiresAtMs: 9000, now: 1000, ...opts});
    const res = await f.controller.retireUnbootstrapped(f.request);
    assert.deepEqual(res, {status: 'retired', mode: 'unbootstrapped'});
    assert.equal(f.poolEntry(), undefined);
    assert.equal(f.job.state, opts.expectedState);
    assert.equal(JSON.parse(f.job.cleanup).reason, 'unbootstrapped_demand_done');
  }
});

test('retireUnbootstrapped fails closed on all guard conditions', async () => {
  // Invalid request / unapproved quiescence
  assert.equal((await unbootstrappedFixture().controller.retireUnbootstrapped({bad: true})).reason, 'invalid_unbootstrapped_request');
  assert.equal((await unbootstrappedFixture({approvedQuiescence: false}).controller.retireUnbootstrapped(
    unbootstrappedFixture().request)).reason, 'unbootstrapped_quiescence_unapproved');
  // Unexpired & open demand
  let f = unbootstrappedFixture({expiresAtMs: 9000, now: 1000, demandDone: false});
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_still_eligible');
  // Submitting & demandDone before expiry stays protected until expiry
  f = unbootstrappedFixture({state: 'submitting', demandDone: true, expiresAtMs: 9000, now: 1000});
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_still_eligible');
  // Absent before expiry without delete mark guards GCE creation propagation race
  f = unbootstrappedFixture({absent: true, demandDone: true, expiresAtMs: 9000, now: 1000});
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_creation_in_flight');
  assert.ok(!f.calls.includes('compute.delete'));
  // Matching GitHub runner present
  f = unbootstrappedFixture();
  f = unbootstrappedFixture({runners: [{id: 91, name: f.name, busy: false, labels: []}]});
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_runner_unexpectedly_present');
  assert.ok(!f.calls.includes('compute.delete'));
  // Mismatched VM metadata reservation token
  f = unbootstrappedFixture({metadataToken: '99999999-9999-4999-8999-999999999999'});
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_instance_mismatch');
  assert.ok(!f.calls.includes('compute.delete'));
  // Shared multi-runner VM or reusedVm
  f = unbootstrappedFixture({entryPatch: {reusedVm: true}});
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_shared_vm_preserved');
  const sibRef = unbootstrappedFixture();
  f = unbootstrappedFixture({extraEntries: {['b'.repeat(64)]: {name: sibRef.name, zone: 'zone-a', project: 'example-project'}}});
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_shared_vm_preserved');
  // Current bootstrap proof or matching/malformed archive
  for (const patch of [
    {entryPatch: {bootstrap: {state: 'claimed'}}},
    {jobPatch: {bootstrap: '{}'}},
    {jobPatch: {bootstrapHistory: '{bad'}},
    {jobPatch: {bootstrapHistory: JSON.stringify([{reservationToken: '11111111-1111-4111-8111-111111111111'}])}},
    {jobPatch: {cleanup: JSON.stringify({state: 'retired', allocation: {token: '11111111-1111-4111-8111-111111111111'}})}},
    {jobPatch: {cleanup: JSON.stringify({state: 'retiring'})}},
  ]) {
    f = unbootstrappedFixture(patch);
    assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_proof_present');
    assert.ok(!f.calls.includes('compute.delete'));
  }
});

test('retireUnbootstrapped retires expired multi-runner reusedVm slot without deleting VM when sibling exists', async () => {
  const hostKey = 'c'.repeat(64);
  const sibKey = 'd'.repeat(64);
  const baseName = 'runner-example-0123456789abcdef01234567';
  const sib = {
    name: baseName, vmName: baseName, hostAllocationKey: hostKey,
    zone: 'zone-a', project: 'example-project',
    instanceId: '123456789', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
    slotIndex: 0, runnersPerVm: 8, runnerName: `${baseName}-s0`,
    consumedSlotIndices: [1, 2],
    state: 'active',
  };
  const f = unbootstrappedFixture({
    nameOverride: baseName,
    expiresAtMs: 1000, now: 2000,
    entryPatch: {
      vmName: baseName, hostAllocationKey: hostKey,
      instanceId: '123456789', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
      slotIndex: 7, runnersPerVm: 8, runnerName: `${baseName}-s7`,
      reusedVm: true, consumedSlotIndices: [3],
    },
    extraEntries: {[sibKey]: sib},
    runners: [{id: 92, name: `${baseName}-s0`, busy: true, labels: []}],
    vmPatch: {
      id: '123456789', creationTimestamp: '2026-01-01T00:00:00.000Z',
      metadata: {items: [
        {key: 'allocation-key', value: hostKey},
        {key: 'vm-id', value: baseName},
        {key: 'worker-profile', value: 'trusted-private-multi-runner'},
        {key: 'runner-count', value: '8'},
        {key: 'repo-owner', value: 'example-owner'},
        {key: 'repo-name', value: 'example-repository'},
      ]},
    },
  });
  const res = await f.controller.retireUnbootstrapped(f.request);
  assert.deepEqual(res, {status: 'slot_retired', mode: 'unbootstrapped', sharedVmRetained: true});
  assert.equal(f.poolEntry(), undefined);
  assert.deepEqual(JSON.parse(f.pool.entries)[sibKey].consumedSlotIndices, [1, 2, 3, 7]);
  assert.equal(f.job.state, 'waiting');
  assert.equal(JSON.parse(f.job.cleanup).state, 'slot_retired');
  assert.equal(JSON.parse(f.job.cleanup).mode, 'unbootstrapped');
  assert.equal(JSON.parse(f.job.cleanup).sharedVmRetained, true);
  assert.ok(!f.calls.includes('compute.delete'));
});

test('retireUnbootstrapped deletes final multi-runner reusedVm VM when no siblings remain', async () => {
  const hostKey = 'c'.repeat(64);
  const baseName = 'runner-example-0123456789abcdef01234567';
  const f = unbootstrappedFixture({
    nameOverride: baseName,
    expiresAtMs: 1000, now: 2000,
    demandDone: true,
    entryPatch: {
      vmName: baseName, hostAllocationKey: hostKey,
      instanceId: '123456789', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
      slotIndex: 7, runnersPerVm: 8, runnerName: `${baseName}-s7`,
      reusedVm: true, consumedSlotIndices: [0, 1, 2, 3, 4, 5, 6],
    },
    vmPatch: {
      id: '123456789', creationTimestamp: '2026-01-01T00:00:00.000Z',
      metadata: {items: [
        {key: 'allocation-key', value: hostKey},
        {key: 'vm-id', value: baseName},
        {key: 'worker-profile', value: 'trusted-private-multi-runner'},
        {key: 'runner-count', value: '8'},
        {key: 'repo-owner', value: 'example-owner'},
        {key: 'repo-name', value: 'example-repository'},
      ]},
    },
  });
  const res = await f.controller.retireUnbootstrapped(f.request);
  assert.deepEqual(res, {status: 'retired', mode: 'unbootstrapped'});
  assert.equal(f.poolEntry(), undefined);
  assert.ok(f.calls.includes('compute.delete'));
});

test('retireUnbootstrapped fails closed on multi-runner reusedVm ownership and runner guards', async () => {
  const hostKey = 'c'.repeat(64);
  const sibKey = 'd'.repeat(64);
  const baseName = 'runner-example-0123456789abcdef01234567';
  const entryPatch = {
    vmName: baseName, hostAllocationKey: hostKey,
    instanceId: '123456789', instanceCreationTimestamp: '2026-01-01T00:00:00.000Z',
    slotIndex: 7, runnersPerVm: 8, runnerName: `${baseName}-s7`,
    reusedVm: true,
  };
  const vmItems = (overrides = {}) => Object.entries({
    'allocation-key': hostKey,
    'vm-id': baseName,
    'worker-profile': 'trusted-private-multi-runner',
    'runner-count': '8',
    'repo-owner': 'example-owner',
    'repo-name': 'example-repository',
    ...overrides,
  }).map(([key, value]) => ({key, value}));

  // Wrong hostAllocationKey
  let f = unbootstrappedFixture({
    nameOverride: baseName, expiresAtMs: 1000, now: 2000, entryPatch,
    vmPatch: {id: '123456789', creationTimestamp: '2026-01-01T00:00:00.000Z',
      metadata: {items: vmItems({'allocation-key': 'f'.repeat(64)})}},
  });
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_instance_mismatch');
  assert.ok(!f.calls.includes('compute.delete'));

  // Wrong repo-name
  f = unbootstrappedFixture({
    nameOverride: baseName, expiresAtMs: 1000, now: 2000, entryPatch,
    vmPatch: {id: '123456789', creationTimestamp: '2026-01-01T00:00:00.000Z',
      metadata: {items: vmItems({'repo-name': 'other-repo'})}},
  });
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_instance_mismatch');

  // Own slot runner present while sibling exists
  f = unbootstrappedFixture({
    nameOverride: baseName, expiresAtMs: 1000, now: 2000, entryPatch,
    extraEntries: {[sibKey]: {name: baseName, zone: 'zone-a', project: 'example-project', runnersPerVm: 8, runnerName: `${baseName}-s0`}},
    runners: [{id: 99, name: `${baseName}-s7`, busy: false, labels: []}],
    vmPatch: {id: '123456789', creationTimestamp: '2026-01-01T00:00:00.000Z', metadata: {items: vmItems()}},
  });
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_runner_unexpectedly_present');

  // Mismatched sibling runnersPerVm
  f = unbootstrappedFixture({
    nameOverride: baseName, expiresAtMs: 1000, now: 2000, entryPatch,
    extraEntries: {[sibKey]: {name: baseName, zone: 'zone-a', project: 'example-project', runnersPerVm: 4, runnerName: `${baseName}-s0`}},
    vmPatch: {id: '123456789', creationTimestamp: '2026-01-01T00:00:00.000Z', metadata: {items: vmItems()}},
  });
  assert.equal((await f.controller.retireUnbootstrapped(f.request)).reason, 'unbootstrapped_shared_vm_preserved');

  // Final reusedVm slot absent before expiry still retires once absence confirmed
  f = unbootstrappedFixture({
    nameOverride: baseName, absent: true, demandDone: true, expiresAtMs: 9000, now: 1000, entryPatch,
  });
  assert.deepEqual(await f.controller.retireUnbootstrapped(f.request), {status: 'retired', mode: 'unbootstrapped'});
});

test('multi-runner orphan reconciles each tracked sibling slot sequentially and fails closed on untracked or stale registrations', async () => {
  const makeMultiOrphanFixture = ({extraRunners = [], removeSiblingDuringDelete = false} = {}) => {
    const repoOwner = 'example-owner', repoName = 'example-repository';
    const ev0 = {repo_owner: repoOwner, repo_name: repoName, run_id: '50', job_id: '100', run_attempt: '1'};
    const ev1 = {repo_owner: repoOwner, repo_name: repoName, run_id: '50', job_id: '101', run_attempt: '1'};
    const {key: key0, name: vmName} = identity(ev0);
    const {key: key1} = identity(ev1);
    const instanceId = '987654321';
    const instanceCreationTimestamp = '2027-01-01T00:00:00.000Z';
    const labels = ['self-hosted', 'linux', 'x64', 'gcp-runner'];
    const token0 = '11111111-1111-4111-8111-111111111111';
    const token1 = '33333333-3333-4333-8333-333333333333';
    const claim0 = '22222222-2222-4222-8222-222222222222';
    const claim1 = '44444444-4444-4444-8444-444444444444';
    const runnerName0 = `${vmName}-s0`;
    const runnerName1 = `${vmName}-s1`;
    const bootstrap0 = {version: 1, state: 'claimed', mintOutcome: 'observed', claimId: claim0, runnerId: 501, runnerName: runnerName0, runnerLabels: labels};
    const bootstrap1 = {version: 1, state: 'claimed', mintOutcome: 'observed', claimId: claim1, runnerId: 502, runnerName: runnerName1, runnerLabels: labels};
    const entry0 = {
      name: vmName, vmName, hostAllocationKey: key0, slotIndex: 0, runnersPerVm: 4, runnerName: runnerName0,
      token: token0, zone: 'zone-a', project: 'example-project', instanceId, instanceCreationTimestamp,
      state: 'orphaned', demandDone: true, bootstrap: bootstrap0,
      runnerIdentity: {id: 501, name: runnerName0, labels},
    };
    const entry1 = {
      name: vmName, vmName, hostAllocationKey: key0, slotIndex: 1, runnersPerVm: 4, runnerName: runnerName1, reusedVm: true,
      token: token1, zone: 'zone-a', project: 'example-project', instanceId, instanceCreationTimestamp,
      state: 'orphaned', demandDone: true, bootstrap: bootstrap1,
      runnerIdentity: {id: 502, name: runnerName1, labels},
    };
    const pool = {entries: JSON.stringify({[key0]: entry0, [key1]: entry1})};
    const jobs = {
      [key0]: {done: true, event: JSON.stringify(ev0), bootstrap: JSON.stringify(bootstrap0)},
      [key1]: {done: true, event: JSON.stringify(ev1), bootstrap: JSON.stringify(bootstrap1)},
    };
    let runners = [
      {id: 501, name: runnerName0, busy: false, labels: labels.map(name => ({name}))},
      {id: 502, name: runnerName1, busy: false, labels: labels.map(name => ({name}))},
      ...extraRunners.map(r => ({...r, labels: labels.map(name => ({name}))})),
    ];
    const deletedRunnerIds = [];
    const firestore = {
      doc: docPath => ({name: docPath}),
      runTransaction: async body => body({
        get: async ref => {
          if (ref.name.startsWith('provisioning_pools/')) return {exists: true, data: () => structuredClone(pool)};
          const k = ref.name.split('/')[1];
          return {exists: true, data: () => structuredClone(jobs[k])};
        },
        set: (ref, data, options) => {
          const target = ref.name.startsWith('provisioning_pools/') ? pool : jobs[ref.name.split('/')[1]];
          if (!options?.merge) Object.keys(target).forEach(k => delete target[k]);
          Object.assign(target, structuredClone(data));
        },
      }),
    };
    const compute = {
      get: async () => { throw {code: 5}; },
      delete: async () => { throw Error('delete must not execute for absent orphan'); },
    };
    const runnerAdapter = {
      listRunnerPage: async ({page, perPage}) => ({
        total_count: runners.length,
        runners: structuredClone(runners.slice((page - 1) * perPage, page * perPage)),
      }),
      inspectOwnedRunner: async ({runnerId}) => {
        const row = runners.find(r => r.id === runnerId);
        return row ? {status: 'present', busy: row.busy} : {status: 'absent'};
      },
      deregisterOwnedRunner: async ({runnerId}) => {
        deletedRunnerIds.push(runnerId);
        runners = runners.filter(r => r.id !== runnerId);
        if (removeSiblingDuringDelete) {
          const current = JSON.parse(pool.entries);
          delete current[key1];
          pool.entries = JSON.stringify(current);
        }
        return {status: 'absent'};
      },
    };
    const controller = createRetirementController({
      firestore, compute, runnerAdapter, projectId: 'example-project',
      repositoryOwner: repoOwner, repositoryName: repoName, approvedQuiescence: true,
    });
    const req0 = {key: key0, name: vmName, token: token0, zone: 'zone-a', project: 'example-project', instanceId, instanceCreationTimestamp, claimId: claim0};
    const req1 = {key: key1, name: vmName, token: token1, zone: 'zone-a', project: 'example-project', instanceId, instanceCreationTimestamp, claimId: claim1};
    return {key0, key1, vmName, req0, req1, pool, controller, deletedRunnerIds, getRunners: () => runners};
  };

  // 1. Sequential reconciliation of sibling slots -s0 and -s1 succeeds.
  const ok = makeMultiOrphanFixture();
  assert.deepEqual(await ok.controller.reconcileOrphan(ok.req0), {status: 'orphan_reconciled', accountingGap: false});
  assert.deepEqual(ok.deletedRunnerIds, [501]);
  assert.equal(JSON.parse(ok.pool.entries)[ok.key0], undefined);
  assert.ok(JSON.parse(ok.pool.entries)[ok.key1]);
  assert.deepEqual(ok.getRunners().map(r => r.id), [502]);
  assert.deepEqual(await ok.controller.reconcileOrphan(ok.req1), {status: 'orphan_reconciled', accountingGap: false});
  assert.deepEqual(ok.deletedRunnerIds, [501, 502]);
  assert.deepEqual(JSON.parse(ok.pool.entries), {});
  assert.deepEqual(ok.getRunners(), []);

  // 2. Untracked near-prefix runner (-s99) still fails closed with zero deletions.
  const untracked = makeMultiOrphanFixture({
    extraRunners: [{id: 599, name: `${identity({repo_owner: 'example-owner', repo_name: 'example-repository', run_id: '50', job_id: '100', run_attempt: '1'}).name}-s99`, busy: false}],
  });
  assert.deepEqual(await untracked.controller.reconcileOrphan(untracked.req0), {
    status: 'preserved',
    reason: 'orphan_registration_unknown_or_busy',
  });
  assert.deepEqual(untracked.deletedRunnerIds, []);
  assert.ok(JSON.parse(untracked.pool.entries)[untracked.key0]);

  // 3. Sibling removed from pool while its GitHub runner remains still fails closed post-deregistration.
  const staleSibling = makeMultiOrphanFixture({removeSiblingDuringDelete: true});
  assert.deepEqual(await staleSibling.controller.reconcileOrphan(staleSibling.req0), {
    status: 'preserved',
    reason: 'orphan_absence_unconfirmed',
  });
  assert.deepEqual(staleSibling.deletedRunnerIds, [501]);
  assert.ok(JSON.parse(staleSibling.pool.entries)[staleSibling.key0]);
});
