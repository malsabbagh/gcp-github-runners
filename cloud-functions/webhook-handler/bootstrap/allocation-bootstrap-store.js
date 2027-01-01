'use strict';
const { validRoutingLabels, validRequiredLabels, defaultRequiredLabels } = require('../admission/runner-labels');
const { createRepositoryScope, DEFAULT_PROFILE_NAME, normalizeProfileName } = require('../../shared-domain/allocation-domain');

// New adaptation: only the canonical pool and existing demand document are used.
// Do not instantiate a second Firestore database or allocation collection here.
const CODES = new Set(['BOOTSTRAP_INVALID', 'BOOTSTRAP_UNAVAILABLE',
  'BOOTSTRAP_BINDING_REJECTED', 'BOOTSTRAP_EXPIRED', 'BOOTSTRAP_REPLAY_REJECTED',
  'BOOTSTRAP_IDENTITY_REJECTED', 'BOOTSTRAP_COMMIT_REJECTED']);
class BootstrapDenied extends Error {
  constructor(code) {
    const safe = CODES.has(code) ? code : 'BOOTSTRAP_UNAVAILABLE';
    super(safe); this.code = safe;
  }
}
// Carry only the observed, ownership-checked runner identity across an adapter
// rejection. Provider material and private diagnostics never enter this error.
class BootstrapMintFailure extends BootstrapDenied {
  constructor({ runnerId, runnerName }) {
    super('BOOTSTRAP_UNAVAILABLE');
    if (!Number.isSafeInteger(runnerId) || runnerId <= 0 ||
        typeof runnerName !== 'string' || !/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(runnerName))
      throw new BootstrapDenied('BOOTSTRAP_UNAVAILABLE');
    this.observedRunner = Object.freeze({ runnerId, runnerName });
  }
}
function deny(code) { throw new BootstrapDenied(code); }
function redactedBootstrapCode(error) {
  return error instanceof BootstrapDenied && CODES.has(error.code) ? error.code : 'BOOTSTRAP_UNAVAILABLE';
}
function saneNow(clock) {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) deny('BOOTSTRAP_UNAVAILABLE');
  return now;
}
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function decode(text) {
  if (typeof text !== 'string' || text.length > 1048576) deny('BOOTSTRAP_UNAVAILABLE');
  let value;
  try { value = JSON.parse(text); } catch (_) { deny('BOOTSTRAP_UNAVAILABLE'); }
  if (!object(value)) deny('BOOTSTRAP_UNAVAILABLE');
  return value;
}
function positiveId(value) {
  const text = String(value);
  if (!/^[1-9][0-9]{0,19}$/.test(text)) deny('BOOTSTRAP_INVALID');
  return text;
}
function eventBinding(event) {
  if (!object(event) || typeof event.repo_owner !== 'string' ||
      typeof event.repo_name !== 'string' || !Array.isArray(event.labels) ||
      event.labels.some(label => typeof label !== 'string')) deny('BOOTSTRAP_UNAVAILABLE');
  return { repositoryOwner: event.repo_owner, repositoryName: event.repo_name,
    runId: positiveId(event.run_id), jobId: positiveId(event.job_id),
    // Match the existing durable event convention; request attempts never default.
    attempt: positiveId(event.run_attempt === undefined ? '1' : event.run_attempt),
    labels: event.labels };
}
function assertRequest(request) {
  const keys = ['allocationKey', 'reservationToken', 'repositoryOwner',
    'repositoryName', 'runId', 'jobId', 'attempt', 'instanceId'];
  const allowedKeys = Object.hasOwn(request || {}, 'slotIndex') ? [...keys, 'slotIndex'] : keys;
  if (!object(request) || Object.keys(request).length !== allowedKeys.length ||
      keys.some(k => !Object.hasOwn(request, k) || typeof request[k] !== 'string') ||
      !/^[a-f0-9]{64}$/.test(request.allocationKey) ||
      !/^[a-f0-9-]{36}$/.test(request.reservationToken) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(request.repositoryOwner) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(request.repositoryName)) deny('BOOTSTRAP_INVALID');
  if (Object.hasOwn(request, 'slotIndex') &&
      (!Number.isSafeInteger(request.slotIndex) || request.slotIndex < 0 || request.slotIndex >= 16))
    deny('BOOTSTRAP_INVALID');
  for (const k of ['runId', 'jobId', 'attempt', 'instanceId']) positiveId(request[k]);
}
function assertSlotRequest(request) {
  const keys = ['vmName', 'instanceId', 'slotIndex'];
  if (!object(request) || Object.keys(request).length !== keys.length ||
      keys.some(k => !Object.hasOwn(request, k)) ||
      typeof request.vmName !== 'string' || !/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(request.vmName) ||
      typeof request.instanceId !== 'string' ||
      !Number.isSafeInteger(request.slotIndex) || request.slotIndex < 0 || request.slotIndex >= 16)
    deny('BOOTSTRAP_INVALID');
  positiveId(request.instanceId);
}

function createAllocationBootstrapStore({ firestore, project, zone, zones,
  repositoryOwner, repositoryName, allowedRepositories, workerServiceAccountEmail,
  workerServiceAccountUniqueId, registeredLabels, routingLabel, requiredLabels, runnerProfiles = [], clock = Date.now }) {
  const effectiveRequiredLabels = requiredLabels === undefined ? defaultRequiredLabels(routingLabel) : requiredLabels;
  const allowedZones = new Set(Array.isArray(zones) && zones.length ? zones : [zone]);
  const repoScope = createRepositoryScope(allowedRepositories || [{ owner: repositoryOwner, repo: repositoryName }]);
  const isMultiRepo = repoScope.entries.length > 1;
  const profileMap = new Map();
  if (Array.isArray(runnerProfiles)) {
    for (const p of runnerProfiles) {
      if (p && typeof p.name === 'string') profileMap.set(p.name, p);
    }
  }
  function profileForEntry(entry) {
    const profileName = normalizeProfileName(entry?.profileName);
    if (!profileName) return null;
    if (profileName === DEFAULT_PROFILE_NAME) {
      return {
        name: DEFAULT_PROFILE_NAME,
        registeredLabels: [...registeredLabels],
        requiredLabels: [...effectiveRequiredLabels],
        routingLabel,
        zones: allowedZones,
      };
    }
    const p = profileMap.get(profileName);
    if (!p) return null;
    if (entry.instanceTemplateName !== undefined && entry.instanceTemplateName !== p.instanceTemplateName) {
      return null;
    }
    return {
      name: p.name,
      registeredLabels: [...p.registeredRunnerLabels],
      requiredLabels: [...p.requiredRunnerLabels],
      routingLabel: p.routingLabel,
      instanceTemplateName: p.instanceTemplateName,
      zones: new Set(Array.isArray(p.zones) && p.zones.length ? p.zones : [...allowedZones]),
    };
  }
  function tenantAffinityMatches(entry, owner, repo, strict) {
    const scoped = repoScope.find(owner, repo);
    if (!scoped) return false;
    if (entry.repoOwner !== undefined || entry.repoName !== undefined || strict) {
      if (typeof entry.repoOwner !== 'string' || typeof entry.repoName !== 'string' ||
          entry.repoOwner.toLowerCase() !== owner.toLowerCase() ||
          entry.repoName.toLowerCase() !== repo.toLowerCase()) return false;
    }
    for (const field of ['repositoryId', 'appId', 'installationId']) {
      if (entry[field] !== scoped[field]) return false;
    }
    return true;
  }
  async function vmTenantConsistent(tx, entries, allocationKey, entry, binding, profile) {
    if (!tenantAffinityMatches(entry, binding.repositoryOwner, binding.repositoryName, isMultiRepo)) return false;
    const expectedProfile = profile?.name || DEFAULT_PROFILE_NAME;
    const isWarm = entry.warmStandby === true;
    if (isWarm && (typeof entry.warmAnchorId !== 'string' || !/^[a-f0-9]{64}$/.test(entry.warmAnchorId))) {
      return false;
    }
    for (const [otherKey, other] of Object.entries(entries)) {
      if (otherKey !== allocationKey && object(other) && other.zone === entry.zone && other.name === entry.name) {
        if (!tenantAffinityMatches(other, binding.repositoryOwner, binding.repositoryName, isMultiRepo)) return false;
        if (normalizeProfileName(other.profileName) !== expectedProfile) return false;
        if (entry.instanceTemplateName !== undefined || other.instanceTemplateName !== undefined) {
          if (other.instanceTemplateName !== entry.instanceTemplateName) return false;
        }
        if (isWarm && (other.warmStandby !== true || other.warmAnchorId !== entry.warmAnchorId)) return false;
        if (!isWarm && other.warmStandby === true) return false;
      }
    }
    if (isWarm) return true;
    if (typeof entry.hostAllocationKey === 'string' && /^[a-f0-9]{64}$/.test(entry.hostAllocationKey) &&
        entry.hostAllocationKey !== allocationKey) {
      const hostEntry = entries[entry.hostAllocationKey];
      if (hostEntry && (normalizeProfileName(hostEntry.profileName) !== expectedProfile ||
          ((entry.instanceTemplateName !== undefined || hostEntry.instanceTemplateName !== undefined) &&
           hostEntry.instanceTemplateName !== entry.instanceTemplateName))) return false;
      const hostSnap = await tx.get(firestore.collection('job_provisioning').doc(entry.hostAllocationKey));
      if (!hostSnap.exists) return false;
      try {
        const hostBinding = eventBinding(decode(hostSnap.data().event));
        if (hostBinding.repositoryOwner.toLowerCase() !== binding.repositoryOwner.toLowerCase() ||
            hostBinding.repositoryName.toLowerCase() !== binding.repositoryName.toLowerCase()) return false;
      } catch (_) {
        return false;
      }
    }
    return true;
  }
  if (!firestore || typeof firestore.runTransaction !== 'function' ||
      typeof project !== 'string' || typeof zone !== 'string' ||
      typeof repositoryOwner !== 'string' || typeof repositoryName !== 'string' ||
      typeof workerServiceAccountEmail !== 'string' ||
      !/^[0-9]{6,32}$/.test(workerServiceAccountUniqueId) ||
      !validRoutingLabels(registeredLabels, routingLabel) ||
      !validRequiredLabels(effectiveRequiredLabels, registeredLabels, routingLabel)) deny('BOOTSTRAP_INVALID');
  const poolRef = firestore.collection('provisioning_pools').doc('global');
  const read = async (tx, request, evidenceOnly = false) => {
    assertRequest(request);
    const jobRef = firestore.collection('job_provisioning').doc(request.allocationKey);
    // Read every authoritative record before any transaction writes.
    const [poolSnap, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef)]);
    if (!poolSnap.exists || !jobSnap.exists) deny('BOOTSTRAP_UNAVAILABLE');
    const pool = poolSnap.data(); const job = jobSnap.data();
    const entries = decode(pool.entries); const entry = entries[request.allocationKey];
    if (!object(entry) || typeof job.done !== 'boolean' || (!evidenceOnly &&
        (job.done !== false || entry.demandDone === true ||
        ['completed', 'cancelled', 'retiring'].includes(job.state) ||
        entry.state !== 'active'))) deny('BOOTSTRAP_UNAVAILABLE');
    const binding = eventBinding(decode(job.event));
    const profile = profileForEntry(entry);
    if (!profile) deny('BOOTSTRAP_BINDING_REJECTED');
    if (!repoScope.includes(binding.repositoryOwner, binding.repositoryName) ||
        ['repositoryOwner', 'repositoryName', 'runId', 'jobId', 'attempt'].some(k => binding[k] !== request[k]) ||
        profile.requiredLabels.some(label => !binding.labels.includes(label)) ||
        binding.labels.some(label => !profile.registeredLabels.includes(label)) ||
        entry.token !== request.reservationToken || entry.instanceId !== request.instanceId ||
        entry.project !== project || !profile.zones.has(entry.zone) ||
        entry.workerServiceAccountEmail !== workerServiceAccountEmail ||
        entry.workerServiceAccountUniqueId !== workerServiceAccountUniqueId ||
        typeof entry.name !== 'string' || !/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(entry.name) ||
        typeof entry.instanceCreationTimestamp !== 'string' ||
        !Number.isFinite(Date.parse(entry.instanceCreationTimestamp))) deny('BOOTSTRAP_BINDING_REJECTED');
    const expectedRunnerName = entry.runnerName || entry.name;
    const isMultiRunner = Number.isSafeInteger(entry.runnersPerVm) && entry.runnersPerVm > 1;
    const isWarm = entry.warmStandby === true;
    if (isWarm && (typeof entry.warmAnchorId !== 'string' || !/^[a-f0-9]{64}$/.test(entry.warmAnchorId) ||
        !entry.name.startsWith('warm-'))) deny('BOOTSTRAP_BINDING_REJECTED');
    if (isMultiRunner) {
      if (request.slotIndex !== entry.slotIndex ||
          !Number.isSafeInteger(entry.slotIndex) || entry.slotIndex < 0 || entry.slotIndex >= entry.runnersPerVm ||
          typeof expectedRunnerName !== 'string' || !/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(expectedRunnerName))
        deny('BOOTSTRAP_BINDING_REJECTED');
      if (!evidenceOnly && !(await vmTenantConsistent(tx, entries, request.allocationKey, entry, binding, profile)))
        deny('BOOTSTRAP_BINDING_REJECTED');
    } else {
      if (Object.hasOwn(request, 'slotIndex')) deny('BOOTSTRAP_BINDING_REJECTED');
      if (isWarm && !evidenceOnly && !(await vmTenantConsistent(tx, entries, request.allocationKey, entry, binding, profile)))
        deny('BOOTSTRAP_BINDING_REJECTED');
    }
    const now = saneNow(clock);
    if (!Number.isSafeInteger(entry.bootstrapExpiresAtMs) || (!evidenceOnly && entry.bootstrapExpiresAtMs <= now))
      deny('BOOTSTRAP_EXPIRED');
    const bootstrap = entry.bootstrap === undefined ? null : entry.bootstrap;
    const jobBootstrap = job.bootstrap === undefined ? null : decode(job.bootstrap);
    if (JSON.stringify(bootstrap) !== JSON.stringify(jobBootstrap)) deny('BOOTSTRAP_COMMIT_REJECTED');
    return { poolRef, jobRef, entries, entry, bootstrap, now, binding, expectedRunnerName,
      allocation: { ...binding, allocationKey: request.allocationKey, reservationToken: entry.token,
        name: entry.name, runnerName: expectedRunnerName,
        ...(profile.name !== DEFAULT_PROFILE_NAME ? { profileName: profile.name } : {}),
        ...(entry.instanceTemplateName !== undefined ? { instanceTemplateName: entry.instanceTemplateName } : {}),
        ...(isWarm ? { warmStandby: true, warmAnchorId: entry.warmAnchorId } : {}),
        ...(isMultiRunner ? {
          slotIndex: entry.slotIndex,
          runnersPerVm: entry.runnersPerVm,
          reusedVm: entry.reusedVm === true,
          ...(typeof entry.hostAllocationKey === 'string' ? { hostAllocationKey: entry.hostAllocationKey } : {}),
        } : {}),
        project, zone: entry.zone, instanceId: entry.instanceId,
        incarnation: entry.instanceCreationTimestamp, workerServiceAccountEmail,
        workerServiceAccountUniqueId, bootstrapExpiresAtMs: entry.bootstrapExpiresAtMs,
        registeredLabels: [...profile.registeredLabels] } };
  };
  function identityMatches(state, identity) {
    const a = state.allocation;
    if (!identity || identity.project !== a.project || identity.zone !== a.zone ||
        identity.name !== a.name || identity.instanceId !== a.instanceId ||
        identity.incarnation !== a.incarnation ||
        identity.serviceAccountEmail !== a.workerServiceAccountEmail ||
        identity.serviceAccountUniqueId !== a.workerServiceAccountUniqueId ||
        !Number.isSafeInteger(identity.checkedAtMs) || state.now < identity.checkedAtMs ||
        !Number.isSafeInteger(identity.expiresAtMs) || identity.expiresAtMs <= state.now)
      deny('BOOTSTRAP_IDENTITY_REJECTED');
  }
  function writeBootstrap(tx, state, bootstrap, runnerIdentity) {
    const next = { ...state.entry, bootstrap };
    if (runnerIdentity) next.runnerIdentity = runnerIdentity;
    const entries = { ...state.entries, [state.allocation.allocationKey]: next };
    tx.update(state.poolRef, { entries: JSON.stringify(entries) });
    // Python's current job decoder accepts strings/bools only. Keep this a string.
    tx.update(state.jobRef, { bootstrap: JSON.stringify(bootstrap) });
  }
  return {
    async readBootstrapAllocation(request) {
      return firestore.runTransaction(async tx => (await read(tx, request)).allocation);
    },
    async readSlotAssignment(request) {
      assertSlotRequest(request);
      return firestore.runTransaction(async tx => {
        const poolSnap = await tx.get(poolRef);
        if (!poolSnap.exists) return null;
        const entries = decode(poolSnap.data().entries);
        const now = saneNow(clock);
        const matches = Object.entries(entries).filter(([, e]) => {
          if (!object(e) || e.warmAnchor === true) return false;
          const profile = profileForEntry(e);
          if (!profile || e.name !== request.vmName || e.instanceId !== request.instanceId ||
              e.project !== project || !profile.zones.has(e.zone) ||
              e.workerServiceAccountEmail !== workerServiceAccountEmail ||
              e.workerServiceAccountUniqueId !== workerServiceAccountUniqueId ||
              typeof e.instanceCreationTimestamp !== 'string' ||
              !Number.isFinite(Date.parse(e.instanceCreationTimestamp)) ||
              e.state !== 'active' || e.demandDone === true ||
              e.bootstrap !== undefined ||
              !Number.isSafeInteger(e.bootstrapExpiresAtMs) || e.bootstrapExpiresAtMs <= now) return false;
          const isWarm = e.warmStandby === true &&
            typeof e.warmAnchorId === 'string' && /^[a-f0-9]{64}$/.test(e.warmAnchorId) &&
            e.name.startsWith('warm-');
          const effectiveRunnersPerVm = Number.isSafeInteger(e.runnersPerVm) ? e.runnersPerVm : 1;
          if (isWarm) {
            return effectiveRunnersPerVm >= 1 && effectiveRunnersPerVm <= 16 &&
              request.slotIndex < effectiveRunnersPerVm && e.slotIndex === request.slotIndex;
          }
          return Number.isSafeInteger(e.runnersPerVm) && e.runnersPerVm > 1 &&
            request.slotIndex < e.runnersPerVm &&
            e.slotIndex === request.slotIndex &&
            typeof e.hostAllocationKey === 'string' && /^[a-f0-9]{64}$/.test(e.hostAllocationKey);
        });
        if (matches.length !== 1) return null;
        const [allocationKey, entry] = matches[0];
        const profile = profileForEntry(entry);
        const jobRef = firestore.collection('job_provisioning').doc(allocationKey);
        const jobSnap = await tx.get(jobRef);
        if (!jobSnap.exists) return null;
        const job = jobSnap.data();
        if (job.done !== false || ['completed', 'cancelled', 'retiring'].includes(job.state) ||
            job.bootstrap !== undefined) return null;
        const binding = eventBinding(decode(job.event));
        if (!repoScope.includes(binding.repositoryOwner, binding.repositoryName) ||
            profile.requiredLabels.some(label => !binding.labels.includes(label)) ||
            binding.labels.some(label => !profile.registeredLabels.includes(label))) return null;
        if (!(await vmTenantConsistent(tx, entries, allocationKey, entry, binding, profile))) return null;
        const effectiveRunnersPerVm = Number.isSafeInteger(entry.runnersPerVm) ? entry.runnersPerVm : 1;
        return { ...binding, allocationKey, reservationToken: entry.token,
          name: entry.name, runnerName: entry.runnerName || entry.name,
          ...(profile.name !== DEFAULT_PROFILE_NAME ? { profileName: profile.name } : {}),
          ...(entry.instanceTemplateName !== undefined ? { instanceTemplateName: entry.instanceTemplateName } : {}),
          ...(entry.warmStandby === true ? { warmStandby: true, warmAnchorId: entry.warmAnchorId } : {}),
          slotIndex: entry.slotIndex, runnersPerVm: effectiveRunnersPerVm,
          reusedVm: entry.reusedVm === true,
          ...(typeof entry.hostAllocationKey === 'string' ? { hostAllocationKey: entry.hostAllocationKey } : {}),
          project, zone: entry.zone, instanceId: entry.instanceId,
          incarnation: entry.instanceCreationTimestamp, workerServiceAccountEmail,
          workerServiceAccountUniqueId, bootstrapExpiresAtMs: entry.bootstrapExpiresAtMs,
          registeredLabels: [...profile.registeredLabels] };
      });
    },
    async claimBootstrap(request, identity, claimId) {
      if (typeof claimId !== 'string' || !/^[a-f0-9-]{36}$/.test(claimId)) deny('BOOTSTRAP_INVALID');
      return firestore.runTransaction(async tx => {
        const state = await read(tx, request); identityMatches(state, identity);
        if (state.bootstrap !== null) deny('BOOTSTRAP_REPLAY_REJECTED');
        const bootstrap = { version: 1, state: 'claimed', claimId, claimedAtMs: state.now,
          expiresAtMs: state.entry.bootstrapExpiresAtMs };
        writeBootstrap(tx, state, bootstrap);
        return { ...state.allocation, claimId, claimedAtMs: state.now };
      });
    },
    async recordBootstrapMintEvidence(request, claimId, material) {
      return firestore.runTransaction(async tx => {
        // Cancellation/expiry must not discard known provider orphan identity.
        // This path cannot claim, release material, reset issuance or free capacity.
        const state = await read(tx, request, true); const b = state.bootstrap;
        if (!object(b) || b.state !== 'claimed' || b.claimId !== claimId ||
            !material || !Number.isSafeInteger(material.runnerId) || material.runnerId <= 0 ||
            material.runnerName !== state.expectedRunnerName ||
            (b.runnerId !== undefined && b.runnerId !== material.runnerId))
          deny('BOOTSTRAP_COMMIT_REJECTED');
        const evidence = { ...b, runnerId: material.runnerId,
          runnerName: material.runnerName, runnerLabels: [...state.allocation.registeredLabels], mintOutcome: 'observed' };
        if (Number.isSafeInteger(material.releaseBeforeMs)) evidence.releaseBeforeMs = material.releaseBeforeMs;
        if (material.providerExpiresAtMs === null || Number.isSafeInteger(material.providerExpiresAtMs))
          evidence.providerExpiresAtMs = material.providerExpiresAtMs;
        writeBootstrap(tx, state, evidence);
      });
    },
    async commitBootstrapReceipt(request, identity, claimId, material, earliestNow) {
      return firestore.runTransaction(async tx => {
        const state = await read(tx, request); identityMatches(state, identity);
        const b = state.bootstrap;
        if (!material || state.now < earliestNow || !object(b) || b.version !== 1 || b.state !== 'claimed' ||
            b.claimId !== claimId || b.expiresAtMs !== state.entry.bootstrapExpiresAtMs ||
            b.runnerId !== material.runnerId || b.runnerName !== material.runnerName ||
            !Number.isSafeInteger(material.releaseBeforeMs) ||
            material.releaseBeforeMs <= state.now ||
            (material.providerExpiresAtMs !== null &&
              (!Number.isSafeInteger(material.providerExpiresAtMs) || material.providerExpiresAtMs <= state.now)) ||
            !Number.isSafeInteger(material.runnerId) ||
            material.runnerId <= 0 || material.runnerName !== state.expectedRunnerName)
          deny('BOOTSTRAP_COMMIT_REJECTED');
        const runnerIdentity = { id: material.runnerId, name: material.runnerName,
          labels: [...state.allocation.registeredLabels] };
        writeBootstrap(tx, state, { ...b, state: 'issued', issuedAtMs: state.now,
          releaseBeforeMs: material.releaseBeforeMs,
          providerExpiresAtMs: material.providerExpiresAtMs, runnerId: material.runnerId,
          runnerName: material.runnerName }, runnerIdentity);
        return { allocationKey: request.allocationKey, instanceId: state.entry.instanceId,
          incarnation: state.entry.instanceCreationTimestamp, runnerIdentity };
      });
    }
  };
}
module.exports = { BootstrapDenied, BootstrapMintFailure, redactedBootstrapCode, assertRequest, assertSlotRequest, saneNow, createAllocationBootstrapStore };
