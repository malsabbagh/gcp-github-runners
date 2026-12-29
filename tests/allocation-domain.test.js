'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const domain = require('../cloud-functions/shared-domain/allocation-domain');
const runtimeShim = require('../cloud-functions/webhook-handler/deployment-runtime');
const runtimeDirect = require('../cloud-functions/webhook-handler/runtime/deployment-runtime');

test('shared allocation domain exposes canonical frozen state constants and validators', () => {
  assert.ok(Object.isFrozen(domain.ALLOCATION_STATES));
  assert.ok(Object.isFrozen(domain.ENTRY_RECOVERY_STATES));
  assert.ok(Object.isFrozen(domain.TERMINAL_JOB_STATES));
  assert.ok(Object.isFrozen(domain.RETIREMENT_STATUSES));
  assert.ok(domain.RETIREMENT_STATUSES.includes('slot_retired'));
  assert.equal(domain.isPlainObject({}), true);
  assert.equal(domain.isPlainObject([]), false);
  assert.equal(domain.isPlainObject(null), false);
  assert.equal(domain.isValidRunnersPerVm(1), true);
  assert.equal(domain.isValidRunnersPerVm(16), true);
  assert.equal(domain.isValidRunnersPerVm(0), false);
  assert.equal(domain.isValidRunnersPerVm(17), false);
  assert.equal(domain.isMultiRunnerEntry({ runnersPerVm: 4 }), true);
  assert.equal(domain.isMultiRunnerEntry({ runnersPerVm: 1 }), false);
  assert.equal(domain.isAbortedError({ code: 10 }), true);
  assert.equal(domain.isAbortedError({ code: 'ABORTED' }), true);
  assert.equal(domain.isAbortedError({ code: 5 }), false);
});

test('readPoolEntries handles missing, valid, and corrupt pool documents', () => {
  assert.deepEqual(domain.readPoolEntries({ exists: false }), {});
  assert.deepEqual(domain.readPoolEntries({ exists: true, data: () => ({ entries: '{"a":1}' }) }), { a: 1 });
  assert.throws(() => domain.readPoolEntries({ exists: true, data: () => ({}) }, 'custom_err'), /custom_err/);
  assert.throws(() => domain.readPoolEntries({ exists: true, data: () => ({ entries: '[]' }) }, 'custom_err'), /custom_err/);
});

test('runTransactionWithRetry retries ABORTED errors with bounded backoff and fails fast on others', async () => {
  let calls = 0;
  const delays = [];
  const res = await domain.runTransactionWithRetry(
    {
      runTransaction: async () => {
        calls++;
        if (calls < 3) { const e = new Error('aborted'); e.code = 10; throw e; }
        return 'ok';
      },
    },
    async () => {},
    { maxTransactionRetries: 4, sleep: async ms => { delays.push(ms); } }
  );
  assert.equal(res, 'ok');
  assert.equal(calls, 3);
  assert.equal(delays.length, 2);

  await assert.rejects(() => domain.runTransactionWithRetry(
    { runTransaction: async () => { const e = new Error('denied'); e.code = 7; throw e; } },
    async () => {},
    { maxTransactionRetries: 4, sleep: async () => {} }
  ), /denied/);

  await assert.rejects(() => domain.runTransactionWithRetry(
    { runTransaction: async () => { const e = new Error('aborted'); e.code = 'ABORTED'; throw e; } },
    async () => {},
    { maxTransactionRetries: 1, sleep: async () => {} }
  ), /aborted/);

  await assert.rejects(() => domain.runTransactionWithRetry({}, async () => {}, { maxTransactionRetries: 11 }), /Invalid transaction retry limit/);
  await assert.rejects(() => domain.runTransactionWithRetry({}, async () => {}, { sleep: 'bad' }), /Invalid sleep function/);
});

test('mergeConsumedSlotIndices deduplicates and sorts retired indices', () => {
  assert.deepEqual(domain.mergeConsumedSlotIndices([3, 1], [1, 2, 'bad'], 0), [0, 1, 2, 3]);
  assert.deepEqual(domain.mergeConsumedSlotIndices(undefined, undefined, 2), [2]);
});

test('webhook-handler/deployment-runtime.js shim preserves backwards-compatible export identity', () => {
  assert.equal(runtimeShim.createProductionDeployment, runtimeDirect.createProductionDeployment);
  assert.equal(runtimeShim.createGoogleInvocationVerifier, runtimeDirect.createGoogleInvocationVerifier);
  assert.equal(runtimeShim.readReadiness, runtimeDirect.readReadiness);
});
