'use strict';
const {isDeepStrictEqual} = require('node:util');
const {createHash} = require('node:crypto');
const {validatedActualCompletion, issuedBinding, canonicalActual} = require('../webhook-handler/worker-control/actual-job-association');
const {identity} = require('../webhook-handler/admission/job-identity');
const {createRepositoryScope} = require('../shared-domain/allocation-domain');
const parse = value => typeof value === 'string' ? JSON.parse(value) : null;
const id = value => /^[1-9][0-9]*$/.test(String(value)) && Number.isSafeInteger(Number(value));
const instanceId = value => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
function readKnownReceipt({entry, job}, {allowClaimed = false} = {}) {
  if (!entry || !job || entry.associationConflict || job.associationConflict) return null;
  const receipt = entry.bootstrap, mirror = parse(job.bootstrap);
  const expectedRunnerName = entry.runnerName || entry.name;
  if (!receipt || receipt.version !== 1 || !isDeepStrictEqual(receipt, mirror) ||
      typeof receipt.claimId !== 'string' || !/^[a-f0-9-]{36}$/.test(receipt.claimId) || !id(receipt.runnerId) ||
      receipt.runnerName !== expectedRunnerName || typeof entry.token !== 'string' || !/^[a-f0-9-]{36}$/.test(entry.token) ||
      !instanceId(entry.instanceId) || typeof entry.instanceCreationTimestamp !== 'string' ||
      !Number.isFinite(Date.parse(entry.instanceCreationTimestamp))) return null;
  if (allowClaimed && !Array.isArray(receipt.runnerLabels)) return null;
  let identity;
  if (receipt.state === 'issued') {
    identity = entry.runnerIdentity;
    if (!identity || !id(identity.id) || String(identity.id) !== String(receipt.runnerId) ||
        identity.name !== receipt.runnerName) return null;
  } else if (allowClaimed && receipt.state === 'claimed' && receipt.mintOutcome === 'observed') {
    identity = {id: Number(receipt.runnerId), name: receipt.runnerName, labels: receipt.runnerLabels};
  } else return null;
  if (!Array.isArray(identity.labels) || !identity.labels.length ||
      identity.labels.some(x => typeof x !== 'string' || !x) ||
      new Set(identity.labels).size !== identity.labels.length ||
      (receipt.runnerLabels && !isDeepStrictEqual(receipt.runnerLabels, identity.labels))) return null;
  return {claimId: receipt.claimId, runnerId: Number(identity.id), runnerName: identity.name,
    labels: [...identity.labels], receiptSha256: createHash('sha256').update(JSON.stringify(receipt)).digest('hex')};
}
function legacyReservedCompletion({entry, job}, repositoryOwner, repositoryName, allowedRepositories) {
  const receipt = knownReceipt({entry, job});
  if (!receipt || entry.actualJob || job.actualJob || job.actualCompletion ||
      entry.demandDone !== true || job.done !== true) return false;
  const completion = parse(job.completion), event = parse(job.event);
  const repoScope = createRepositoryScope(allowedRepositories || [{owner: repositoryOwner, repo: repositoryName}]);
  const sameId = (a, b) => id(a) && id(b) && String(a) === String(b);
  return typeof event?.repo_owner === 'string' && typeof event?.repo_name === 'string' &&
    repoScope.includes(event.repo_owner, event.repo_name) &&
    completion?.verifiedWebhook === true && sameId(completion.runnerId, receipt.runnerId) &&
    completion.runnerName === receipt.runnerName && completion.repositoryOwner === event.repo_owner &&
    completion.repositoryName === event.repo_name && sameId(completion.jobId, event.job_id) &&
    sameId(completion.runId, event.run_id) && sameId(completion.runAttempt, event.run_attempt || 1);
}
function validatedReconciledCompletion(state, receipt) {
  try {
    const {entry, job} = state;
    if (!entry || !job || entry.associationConflict || job.associationConflict || job.actualCompletion) return false;
    const actual = entry.actualJob;
    if (!actual || actual.state !== 'running' || actual.verifiedWebhook !== true) return false;
    const actualMirror = parse(job.actualJob);
    if (!isDeepStrictEqual(actual, actualMirror)) return false;
    if (!canonicalActual(actual, issuedBinding(entry, job))) return false;
    const rec = entry.reconciledCompletion, recMirror = parse(job.reconciledCompletion);
    if (!rec || typeof rec !== 'object' || Array.isArray(rec) || !isDeepStrictEqual(rec, recMirror)) return false;
    const keys = Object.keys(rec);
    if (keys.length !== 6 || rec.version !== 1 ||
        rec.reason !== 'ephemeral_runner_absent_after_in_progress' ||
        rec.actualJobKey !== actual.key || rec.actualJobId !== actual.jobId ||
        !Number.isSafeInteger(rec.observedAtMs) || rec.observedAtMs < actual.observedAtMs) return false;
    return isDeepStrictEqual(rec.binding, binding(state.key, entry, receipt));
  } catch (_) { return false; }
}
function readTerminalProof(state, repositoryOwner, repositoryName, allowedRepositories) {
  const receipt = knownReceipt(state);
  if (!['active', 'retiring', 'orphaned'].includes(state.entry?.state) || !receipt) return false;
  const ownerEvent = parse(state.job.event);
  const owner = identity(ownerEvent);
  const isReusedSlot = state.entry.reusedVm === true &&
    Number.isSafeInteger(state.entry.runnersPerVm) && state.entry.runnersPerVm > 1 &&
    typeof state.entry.hostAllocationKey === 'string' && /^[a-f0-9]{64}$/.test(state.entry.hostAllocationKey);
  const isWarmSlot = state.entry.warmStandby === true &&
    typeof state.entry.warmAnchorId === 'string' && /^[a-f0-9]{64}$/.test(state.entry.warmAnchorId) &&
    typeof state.entry.name === 'string' && state.entry.name.startsWith('warm-');
  if (owner.key !== state.key || (!isReusedSlot && !isWarmSlot && owner.name !== state.entry.name)) return false;
  const repoScope = createRepositoryScope(allowedRepositories || [{owner: repositoryOwner, repo: repositoryName}]);
  const actual = state.entry.actualJob;
  if (actual || state.job.actualJob || state.job.actualCompletion) {
    return typeof actual?.repositoryOwner === 'string' && typeof actual?.repositoryName === 'string' &&
      repoScope.includes(actual.repositoryOwner, actual.repositoryName) &&
      typeof ownerEvent?.repo_owner === 'string' && typeof ownerEvent?.repo_name === 'string' &&
      actual.repositoryOwner.toLowerCase() === ownerEvent.repo_owner.toLowerCase() &&
      actual.repositoryName.toLowerCase() === ownerEvent.repo_name.toLowerCase() &&
      (validatedActualCompletion(state) || validatedReconciledCompletion(state, receipt));
  }
  return legacyReservedCompletion(state, repositoryOwner, repositoryName, allowedRepositories);
}
function knownReceipt(...args) {try {return readKnownReceipt(...args);} catch (_) {return null;}}
function terminalProof(...args) {try {return readTerminalProof(...args);} catch (_) {return false;}}
function binding(key, entry, receipt) {
  return {key, token: entry.token, name: entry.name, zone: entry.zone, project: entry.project,
    instanceId: entry.instanceId, instanceCreationTimestamp: entry.instanceCreationTimestamp,
    claimId: receipt.claimId, runnerId: receipt.runnerId, runnerName: receipt.runnerName,
    labels: [...receipt.labels], receiptSha256: receipt.receiptSha256};
}
module.exports = {knownReceipt, terminalProof, binding};
