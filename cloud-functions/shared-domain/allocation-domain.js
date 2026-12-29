'use strict';
const crypto = require('node:crypto');

// Shared canonical state constants and Firestore concurrency helpers used by
// both provisioning (webhook-handler) and retirement (cleanup-function).
const ALLOCATION_STATES = Object.freeze(['submitting', 'pending', 'active', 'retiring', 'unknown', 'orphaned']);
const ENTRY_RECOVERY_STATES = Object.freeze(['submitting', 'pending', 'active', 'unknown', 'orphaned']);
const TERMINAL_JOB_STATES = Object.freeze(['completed', 'cancelled', 'retiring']);
const RETIREMENT_STATUSES = Object.freeze(['retired', 'slot_retired', 'preserved']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidRunnersPerVm(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 16;
}

function isMultiRunnerEntry(entry) {
  return Number.isSafeInteger(entry?.runnersPerVm) && entry.runnersPerVm > 1;
}

function isAbortedError(err) {
  return Boolean(err && (err.code === 10 || err.code === 'ABORTED'));
}

function readPoolEntries(doc, errorMessage = 'Invalid provisioning pool') {
  if (!doc || !doc.exists) return {};
  const data = typeof doc.data === 'function' ? doc.data() : doc;
  if (!data || typeof data.entries !== 'string') throw new Error(errorMessage);
  const entries = JSON.parse(data.entries);
  if (!isPlainObject(entries)) throw new Error(errorMessage);
  return entries;
}

async function runTransactionWithRetry(
  firestore,
  fn,
  { maxTransactionRetries = 4, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}
) {
  if (!Number.isSafeInteger(maxTransactionRetries) || maxTransactionRetries < 0 || maxTransactionRetries > 10) {
    throw new Error('Invalid transaction retry limit');
  }
  if (typeof sleep !== 'function') throw new Error('Invalid sleep function');
  for (let attempt = 0; ; attempt++) {
    try {
      return await firestore.runTransaction(fn);
    } catch (err) {
      if (!isAbortedError(err) || attempt >= maxTransactionRetries) throw err;
      await sleep(25 * (attempt + 1) + crypto.randomInt(0, 26));
    }
  }
}

function mergeConsumedSlotIndices(existing, additional, retiredIndex) {
  const consumed = new Set();
  if (Array.isArray(existing)) {
    for (const idx of existing) if (Number.isSafeInteger(idx)) consumed.add(idx);
  }
  if (Array.isArray(additional)) {
    for (const idx of additional) if (Number.isSafeInteger(idx)) consumed.add(idx);
  }
  if (Number.isSafeInteger(retiredIndex)) consumed.add(retiredIndex);
  return [...consumed].sort((a, b) => a - b);
}

module.exports = {
  ALLOCATION_STATES,
  ENTRY_RECOVERY_STATES,
  TERMINAL_JOB_STATES,
  RETIREMENT_STATUSES,
  isPlainObject,
  isValidRunnersPerVm,
  isMultiRunnerEntry,
  isAbortedError,
  readPoolEntries,
  runTransactionWithRetry,
  mergeConsumedSlotIndices,
};
