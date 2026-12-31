'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {identity} = require('../cloud-functions/webhook-handler/admission/job-identity');
const {createRetirementController} = require('../cloud-functions/cleanup-function/retirement-controller');
const {binding, knownReceipt} = require('../cloud-functions/cleanup-function/allocation-lifecycle');

function makeDrainFixture({
  nowMs = 1_000_000,
  drainStartedAtMs = 600_000,
  unresponsiveDrainGraceMs = 300_000,
  runnerPresent = false,
  withSibling = false,
  vmStatus = 'RUNNING',
} = {}) {
  const ownerEvent = {
    action: 'queued', repo_owner: 'example-owner', repo_name: 'example-repository',
    run_id: '10', job_id: '20', run_attempt: '1', repo_id: 1, repo_private: true,
    verifiedWebhook: true, labels: ['self-hosted', 'gcp-runner'],
  };
  const {key, name} = identity(ownerEvent);
  const token = '11111111-1111-4111-8111-111111111111';
  const claimId = '22222222-2222-4222-8222-222222222222';
  const labels = ['self-hosted', 'gcp-runner'];
  const runnerId = 9603;
  const runnerName = `${name}-s3`;
  const instanceId = '1216797889072457886';
  const instanceCreationTimestamp = '2026-12-31T05:19:45.174-08:00';
  const bootstrap = {
    version: 1, state: 'issued', claimId, runnerId, runnerName, runnerLabels: labels,
    mintOutcome: 'observed', claimedAtMs: 100000, issuedAtMs: 101000, expiresAtMs: 200000,
    releaseBeforeMs: 150000, providerExpiresAtMs: null,
  };
  const actualJob = {
    version: 1, key, repositoryOwner: ownerEvent.repo_owner,
    repositoryName: ownerEvent.repo_name, runId: '10', jobId: '20', runAttempt: '1',
    runnerId: String(runnerId), runnerName, claimId, reservationToken: token,
    instanceId, instanceCreationTimestamp, state: 'completed', verifiedWebhook: true, observedAtMs: 500000,
  };
  const actualCompletion = JSON.stringify(actualJob);
  const hostAllocationKey = 'a'.repeat(64);
  const baseEntry = {
    name, vmName: name, token, zone: 'us-central1-a', project: 'example-project',
    instanceId, instanceCreationTimestamp, state: 'retiring', demandDone: true,
    runnersPerVm: 8, slotIndex: 3, runnerName, reusedVm: true, hostAllocationKey,
    repoOwner: ownerEvent.repo_owner, repoName: ownerEvent.repo_name,
    bootstrap, runnerIdentity: {id: runnerId, name: runnerName, labels}, actualJob,
  };
  const jobBase = {
    done: true, state: 'completed', event: JSON.stringify(ownerEvent),
    bootstrap: JSON.stringify(bootstrap), actualJob: JSON.stringify(actualJob),
    actualCompletion,
  };
  const receipt = knownReceipt({entry: baseEntry, job: jobBase});
  const bound = binding(key, baseEntry, receipt);
  const dispatchId = '0a4cfe11-4358-4a67-9315-492a93dbe006';
  const evidenceSha256 = 'd'.repeat(64);
  const lifecycle = {
    drain: {
      version: 1, state: 'requested', binding: bound, actualCompletion,
      observedVmStatus: 'RUNNING', observedAtMs: drainStartedAtMs - 1000, sideEffectsEnabled: false,
      dispatch: {
        version: 1, dispatchId, phase: 'drain', binding: bound, evidenceSha256,
        state: 'uncertain', startedAtMs: drainStartedAtMs, observedAtMs: drainStartedAtMs + 100,
      },
    },
  };
  const entry = {
    ...baseEntry, lifecycle,
    workerControl: {operation: {version: 1, dispatchId, phase: 'drain', binding: bound, evidenceSha256}, acknowledgement: null},
  };
  const entries = {[key]: entry};
  if (withSibling) {
    entries['e'.repeat(64)] = {
      name, vmName: name, token: '33333333-3333-4333-8333-333333333333',
      zone: 'us-central1-a', project: 'example-project', instanceId, instanceCreationTimestamp,
      state: 'active', runnersPerVm: 8, slotIndex: 0, runnerName: `${name}-s0`, reusedVm: true, hostAllocationKey,
    };
  }
  const pool = {entries: JSON.stringify(entries)};
  const jobs = new Map([[key, {...jobBase, lifecycle: JSON.stringify(lifecycle)}]]);
  const firestore = {
    doc: p => ({key: p}),
    runTransaction: async body => {
      const writes = [];
      const res = await body({
        get: async ref => {
          if (ref.key === 'provisioning_pools/global') return {exists: true, data: () => structuredClone(pool)};
          const j = jobs.get(ref.key.replace('job_provisioning/', ''));
          return {exists: j !== undefined, data: () => structuredClone(j)};
        },
        set: (ref, data, options) => writes.push([ref.key, structuredClone(data), options]),
      });
      for (const [k, data, options] of writes) {
        if (k === 'provisioning_pools/global') {
          if (!options?.merge) Object.keys(pool).forEach(p => delete pool[p]);
          Object.assign(pool, data);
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
    id: instanceId, name, status: vmStatus, creationTimestamp: instanceCreationTimestamp,
    zone: 'https://www.googleapis.com/compute/v1/projects/example-project/zones/us-central1-a',
    labels: {purpose: 'github-runner'},
    metadata: {
      items: [
        {key: 'allocation-key', value: hostAllocationKey},
        {key: 'vm-id', value: name},
        {key: 'worker-profile', value: 'trusted-private-multi-runner'},
        {key: 'runner-count', value: '8'},
        {key: 'repo-owner', value: ownerEvent.repo_owner},
        {key: 'repo-name', value: ownerEvent.repo_name},
      ],
    },
  };
  const runners = runnerPresent ? [{id: runnerId, name: runnerName, busy: false, labels: labels.map(n => ({name: n}))}] : [];
  const calls = [];
  const compute = {
    get: async () => { if (!vm) throw {code: 5}; return [structuredClone(vm)]; },
    stop: async () => { calls.push('compute.stop'); vm = {...vm, status: 'TERMINATED'}; },
    delete: async () => { calls.push('compute.delete'); vm = undefined; },
  };
  const runnerAdapter = {
    listRunnerPage: async () => ({total_count: runners.length, runners: structuredClone(runners)}),
    inspectOwnedRunner: async ({runnerId: id}) => {
      const r = runners.find(x => x.id === id);
      return r ? {status: 'present', busy: r.busy} : {status: 'absent'};
    },
    deregisterOwnedRunner: async () => { calls.push('runner.delete'); return {status: 'absent'}; },
  };
  const controller = createRetirementController({
    firestore, compute, runnerAdapter, projectId: 'example-project',
    repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name,
    approvedQuiescence: true, workerStopQualified: true, unresponsiveDrainGraceMs,
    clock: () => nowMs,
  });
  const request = {key, name, token, zone: 'us-central1-a', project: 'example-project', instanceId, instanceCreationTimestamp};
  return {key, request, calls, controller, poolEntry: () => JSON.parse(pool.entries)[key], jobDoc: () => jobs.get(key)};
}

test('createRetirementController rejects invalid unresponsiveDrainGraceMs', () => {
  const dummy = {doc: () => ({})};
  assert.throws(() => createRetirementController({
    firestore: dummy, compute: {}, runnerAdapter: {}, projectId: 'p',
    repositoryOwner: 'o', repositoryName: 'r', unresponsiveDrainGraceMs: 0,
  }), /invalid_retirement_configuration/);
});

test('unresponsive drain fallback stays fail-closed during grace and while runner is present', async () => {
  const fGrace = makeDrainFixture({nowMs: 700_000, drainStartedAtMs: 600_000, unresponsiveDrainGraceMs: 300_000});
  assert.equal((await fGrace.controller.retireAllocation(fGrace.request)).reason, 'provider_stop_pending_or_unqualified');
  assert.deepEqual(fGrace.calls, []);

  const fPresent = makeDrainFixture({runnerPresent: true});
  assert.equal((await fPresent.controller.retireAllocation(fPresent.request)).reason, 'provider_stop_pending_or_unqualified');
  assert.deepEqual(fPresent.calls, []);
});

test('unresponsive drain fallback stops and retires VM once grace elapsed and runner is absent', async () => {
  const f = makeDrainFixture({runnerPresent: false});
  const res = await f.controller.retireAllocation(f.request);
  assert.deepEqual(res, {status: 'retired'});
  assert.deepEqual(f.calls, ['compute.stop', 'runner.delete', 'compute.delete']);
  const cleanup = JSON.parse(f.jobDoc().cleanup);
  assert.equal(cleanup.state, 'retired');
  assert.equal(f.poolEntry(), undefined);
});

test('unresponsive drain fallback stays preserved when sibling slot exists', async () => {
  const f = makeDrainFixture({runnerPresent: false, withSibling: true});
  const res = await f.controller.retireAllocation(f.request);
  assert.deepEqual(res, {status: 'slot_retired', sharedVmRetained: true});
  assert.deepEqual(f.calls, ['runner.delete']);
});

test('retireUnbootstrapped matches prior incarnation host VM via bootstrapHistory only', async () => {
  const ownerEvent = {
    action: 'queued', repo_owner: 'example-owner', repo_name: 'example-repository',
    run_id: '10', job_id: '20', run_attempt: '1', repo_id: 1, repo_private: true,
    verifiedWebhook: true, labels: ['self-hosted', 'gcp-runner'],
  };
  const {key, name} = identity(ownerEvent);
  const currentToken = '44444444-4444-4444-8444-444444444444';
  const priorToken = '55555555-5555-4555-8555-555555555555';
  const instanceId = '7471720965972136045';
  const ts = '2026-12-31T02:29:22.760-08:00';
  const makeCase = ({historyMatches}) => {
    const entry = {name, token: currentToken, zone: 'us-central1-a', project: 'example-project', state: 'retiring', demandDone: true};
    const pool = {entries: JSON.stringify({[key]: entry})};
    const history = historyMatches
      ? [{instanceId, instanceCreationTimestamp: ts, reservationToken: priorToken, bootstrap: {state: 'issued'}}]
      : [{instanceId: '999', instanceCreationTimestamp: ts, reservationToken: priorToken, bootstrap: {state: 'issued'}}];
    const jobs = new Map([[key, {done: true, state: 'completed', event: JSON.stringify(ownerEvent), bootstrapHistory: JSON.stringify(history)}]]);
    const firestore = {
      doc: p => ({key: p}),
      runTransaction: async body => {
        const writes = [];
        const res = await body({
          get: async ref => {
            if (ref.key === 'provisioning_pools/global') return {exists: true, data: () => structuredClone(pool)};
            const j = jobs.get(ref.key.replace('job_provisioning/', ''));
            return {exists: j !== undefined, data: () => structuredClone(j)};
          },
          set: (ref, data, options) => writes.push([ref.key, structuredClone(data), options]),
        });
        for (const [k, data, options] of writes) {
          if (k === 'provisioning_pools/global') {
            if (!options?.merge) Object.keys(pool).forEach(p => delete pool[p]);
            Object.assign(pool, data);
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
      id: instanceId, name, status: 'RUNNING', creationTimestamp: ts,
      zone: 'https://www.googleapis.com/compute/v1/projects/example-project/zones/us-central1-a',
      labels: {purpose: 'github-runner'},
      metadata: {items: [{key: 'allocation-key', value: key}, {key: 'reservation-token', value: priorToken}]},
    };
    const calls = [];
    const compute = {
      get: async () => { if (!vm) throw {code: 5}; return [structuredClone(vm)]; },
      delete: async () => { calls.push('compute.delete'); vm = undefined; },
    };
    const runnerAdapter = {listRunnerPage: async () => ({total_count: 0, runners: []})};
    const controller = createRetirementController({
      firestore, compute, runnerAdapter, projectId: 'example-project',
      repositoryOwner: ownerEvent.repo_owner, repositoryName: ownerEvent.repo_name,
      approvedQuiescence: true, clock: () => 2_000_000,
    });
    const request = {key, name, token: currentToken, zone: 'us-central1-a', project: 'example-project'};
    return {controller, request, calls, poolEntry: () => JSON.parse(pool.entries)[key]};
  };

  const mismatch = makeCase({historyMatches: false});
  assert.equal((await mismatch.controller.retireUnbootstrapped(mismatch.request)).reason, 'unbootstrapped_instance_mismatch');
  assert.deepEqual(mismatch.calls, []);

  const match = makeCase({historyMatches: true});
  assert.deepEqual(await match.controller.retireUnbootstrapped(match.request), {status: 'retired', mode: 'unbootstrapped'});
  assert.deepEqual(match.calls, ['compute.delete']);
  assert.equal(match.poolEntry(), undefined);
});
