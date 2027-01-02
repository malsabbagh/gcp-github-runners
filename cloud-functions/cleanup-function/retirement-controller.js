'use strict';
const safe = reason => new Error(reason);
const {isDeepStrictEqual} = require('node:util');
const {knownReceipt, terminalProof, binding} = require('./allocation-lifecycle');
const {issuedBinding, canonicalActual} = require('../webhook-handler/worker-control/actual-job-association');
const {isMultiRunnerEntry, DEFAULT_PROFILE_NAME, normalizeProfileName} = require('../shared-domain/allocation-domain');
// Imported by the controller identity's authenticated retirement endpoint.
// Cleanup/worker identities cannot supply their own provider or state objects.
// All durable writes use the existing allocation pool and job record.
function createRetirementController({firestore, compute, runnerAdapter, projectId, repositoryOwner, repositoryName,
                                     allowedRepositories, brokerUrl, workerServiceAccountEmail, workerServiceAccountUniqueId,
                                     poolDocument = 'provisioning_pools/global', approvedQuiescence = false,
                                     workerStopQualified = false, absentRunnerGraceMs = 60000,
                                     unresponsiveDrainGraceMs = 5 * 60 * 1000, clock = Date.now}) {
  if (!projectId || !repositoryOwner || !repositoryName) throw safe('invalid_retirement_configuration');
  if (!Number.isSafeInteger(absentRunnerGraceMs) || absentRunnerGraceMs < 0) throw safe('invalid_retirement_configuration');
  if (!Number.isSafeInteger(unresponsiveDrainGraceMs) || unresponsiveDrainGraceMs <= 0)
    throw safe('invalid_retirement_configuration');
  const poolRef = firestore.doc(poolDocument);
  const jobRef = key => firestore.doc(`job_provisioning/${key}`);
  const result = reason => ({status: 'preserved', reason});
  function repoTarget(state) {
    try {
      const event = typeof state?.job?.event === 'string' ? JSON.parse(state.job.event) : null;
      if (typeof event?.repo_owner === 'string' && event.repo_owner &&
          typeof event?.repo_name === 'string' && event.repo_name) {
        return {repositoryOwner: event.repo_owner, repositoryName: event.repo_name};
      }
    } catch (_) {}
    return allowedRepositories ? null : {repositoryOwner, repositoryName};
  }
  function entriesFrom(pool) {
    if (!pool || typeof pool.entries !== 'string') throw safe('cleanup_pool_codec_unknown');
    const entries = JSON.parse(pool.entries);
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw safe('cleanup_pool_codec_unknown');
    return entries;
  }
  function same(a, b) {
    return a && b && a.token === b.token && a.name === b.name && a.zone === b.zone &&
      a.project === b.project && a.instanceId === b.instanceId &&
      a.instanceCreationTimestamp === b.instanceCreationTimestamp &&
      (b.claimId === undefined || a.bootstrap?.claimId === b.claimId) &&
      (!b.runnerIdentity || (JSON.stringify(a.runnerIdentity) === JSON.stringify(b.runnerIdentity) &&
        isDeepStrictEqual(a.bootstrap, b.bootstrap) && isDeepStrictEqual(a.actualJob, b.actualJob) &&
        isDeepStrictEqual(a.associationConflict, b.associationConflict)));
  }
  function requestShape(r) {
    return r && /^[a-f0-9]{64}$/.test(r.key || '') && /^[A-Za-z0-9_-]{16,128}$/.test(r.token || '') &&
      /^[a-z][a-z0-9-]{0,62}$/.test(r.name || '') && /^[a-z0-9-]+$/.test(r.zone || '') &&
      /^[0-9]+$/.test(r.instanceId || '') && r.project === projectId;
  }
  async function readState(key) {
    return firestore.runTransaction(async tx => {
      const [pool, job] = await Promise.all([tx.get(poolRef), tx.get(jobRef(key))]);
      const entries = entriesFrom(pool.data());
      return {key, entry: entries[key], job: job.data(), entries};
    });
  }
  const isMultiRunner = isMultiRunnerEntry;
  function sameProfile(a, b) {
    if (!a || !b) return false;
    const aHasExplicit = a.profileName !== undefined;
    const bHasExplicit = b.profileName !== undefined;
    if (aHasExplicit !== bHasExplicit) return false;
    const pa = normalizeProfileName(a.profileName);
    const pb = normalizeProfileName(b.profileName);
    if (!pa || !pb || pa !== pb) return false;
    if (a.instanceTemplateName !== undefined || b.instanceTemplateName !== undefined) {
      return typeof a.instanceTemplateName === 'string' && a.instanceTemplateName.length > 0 &&
        a.instanceTemplateName === b.instanceTemplateName;
    }
    // Only legacy single-profile entries (neither profileName nor template set) may omit both.
    return !aHasExplicit && pa === DEFAULT_PROFILE_NAME;
  }
  function sameVm(a, b) {
    return a && b && a.zone === b.zone && a.name === b.name &&
      a.project === b.project && a.instanceId === b.instanceId &&
      a.instanceCreationTimestamp === b.instanceCreationTimestamp &&
      sameProfile(a, b);
  }
  function siblingSlots(entries, key, entry) {
    if (!entries || !isMultiRunner(entry)) return [];
    return Object.entries(entries).filter(([otherKey, other]) =>
      otherKey !== key && sameVm(other, entry));
  }
  function siblingSlotsByName(entries, key, entry) {
    if (!entries) return [];
    return Object.entries(entries).filter(([otherKey, other]) =>
      otherKey !== key && other && other.zone === entry.zone &&
      other.name === entry.name && other.project === entry.project &&
      sameProfile(other, entry));
  }
  function unbootstrappedRequestShape(r) {
    return r && /^[a-f0-9]{64}$/.test(r.key || '') && /^[A-Za-z0-9_-]{16,128}$/.test(r.token || '') &&
      /^[a-z][a-z0-9-]{0,62}$/.test(r.name || '') && /^[a-z0-9-]+$/.test(r.zone || '') &&
      r.project === projectId;
  }
  function unbootstrappedPriorArchiveSafe(entry, job) {
    if (!entry || !job) return false;
    if (['bootstrap', 'runnerIdentity', 'actualJob', 'actualCompletion', 'associationConflict',
         'lifecycle', 'workerControl', 'providerStop'].some(k => Object.hasOwn(entry, k)) ||
        ['bootstrap', 'actualJob', 'actualCompletion', 'associationConflict',
         'pendingCleanup'].some(k => Object.hasOwn(job, k))) {
      return false;
    }
    if (Object.hasOwn(job, 'bootstrapHistory')) {
      let history;
      try { history = JSON.parse(job.bootstrapHistory); } catch (_) { return false; }
      if (!Array.isArray(history)) return false;
      for (const item of history) {
        if (!item || typeof item !== 'object' || Array.isArray(item) ||
            item.reservationToken === entry.token ||
            (entry.instanceId !== undefined && item.instanceId === entry.instanceId)) return false;
      }
    }
    if (Object.hasOwn(job, 'cleanup')) {
      let cleanup;
      try { cleanup = JSON.parse(job.cleanup); } catch (_) { return false; }
      if (!cleanup || typeof cleanup !== 'object' || Array.isArray(cleanup) ||
          !['retired', 'slot_retired', 'reconciled'].includes(cleanup.state) ||
          cleanup.allocation?.token === entry.token || cleanup.binding?.token === entry.token) return false;
    }
    return true;
  }
  function validMultiRunnerSlot(e) {
    if (!isMultiRunner(e) || !Number.isSafeInteger(e.slotIndex) ||
        e.slotIndex < 0 || e.slotIndex >= e.runnersPerVm) return false;
    if (e.reusedVm === true) {
      return typeof e.hostAllocationKey === 'string' && /^[a-f0-9]{64}$/.test(e.hostAllocationKey) &&
        typeof e.instanceId === 'string' && e.instanceId.length > 0 &&
        typeof e.instanceCreationTimestamp === 'string' && e.instanceCreationTimestamp.length > 0;
    }
    return true;
  }
  function validWarmMetadata(vm, metadata, entry, repo = null) {
    if (entry.warmStandby !== true ||
        typeof entry.warmAnchorId !== 'string' || !/^[a-f0-9]{64}$/.test(entry.warmAnchorId) ||
        typeof entry.name !== 'string' || !entry.name.startsWith('warm-')) return false;
    if (entry.project !== projectId) return false;
    if (typeof brokerUrl !== 'string' || !/^https:\/\/[^\s?#]+$/.test(brokerUrl) ||
        entry.brokerUrl !== brokerUrl) return false;
    if (typeof workerServiceAccountEmail !== 'string' || !workerServiceAccountEmail ||
        entry.workerServiceAccountEmail !== workerServiceAccountEmail ||
        typeof workerServiceAccountUniqueId !== 'string' || !workerServiceAccountUniqueId ||
        entry.workerServiceAccountUniqueId !== workerServiceAccountUniqueId) return false;
    if (!Array.isArray(vm.serviceAccounts) || vm.serviceAccounts.length !== 1 ||
        vm.serviceAccounts[0]?.email !== workerServiceAccountEmail) return false;
    const zoneStr = typeof vm.zone === 'string' ? vm.zone : '';
    const zoneMatch = /(?:^|\/projects\/([^/]+)\/zones\/)([^/]+)$/.exec(zoneStr);
    if (!zoneMatch || (zoneMatch[1] !== undefined && zoneMatch[1] !== projectId) || zoneMatch[2] !== entry.zone) return false;
    const effectiveRepo = repo || (typeof entry.repoOwner === 'string' && typeof entry.repoName === 'string'
      ? {repositoryOwner: entry.repoOwner, repositoryName: entry.repoName}
      : null);
    if (!effectiveRepo || typeof metadata['repo-owner'] !== 'string' || typeof metadata['repo-name'] !== 'string' ||
        metadata['repo-owner'].toLowerCase() !== effectiveRepo.repositoryOwner.toLowerCase() ||
        metadata['repo-name'].toLowerCase() !== effectiveRepo.repositoryName.toLowerCase()) return false;
    const effectiveRunners = Number.isSafeInteger(entry.runnersPerVm) && entry.runnersPerVm >= 1 ? entry.runnersPerVm : 1;
    const expectedWorkerProfile = effectiveRunners === 1 ? 'trusted-private-one-job' : 'trusted-private-multi-runner';
    return vm.name === entry.name &&
      vm.labels?.purpose === 'github-runner' &&
      (metadata['worker-pool'] || DEFAULT_PROFILE_NAME) === normalizeProfileName(entry.profileName) &&
      metadata['warm-standby'] === 'true' &&
      metadata['warm-anchor-id'] === entry.warmAnchorId &&
      metadata['vm-id'] === entry.name &&
      metadata['allocation-broker-url'] === brokerUrl &&
      metadata['worker-profile'] === expectedWorkerProfile &&
      metadata['runner-count'] === String(effectiveRunners);
  }
  function ownedUnbootstrappedVm(vm, entry, key, repo = null, job = null) {
    if (!vm || typeof vm !== 'object' || Array.isArray(vm)) return false;
    const rows = vm.metadata?.items;
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row.key !== 'string' || typeof row.value !== 'string') ||
        new Set(rows.map(row => row.key)).size !== rows.length) return false;
    const metadata = Object.fromEntries(rows.map(row => [row.key, row.value]));
    if (entry.warmStandby === true) {
      if (entry.instanceId !== undefined &&
          (String(vm.id) !== entry.instanceId || vm.creationTimestamp !== entry.instanceCreationTimestamp)) return false;
      return ['PROVISIONING', 'STAGING', 'RUNNING', 'STOPPING', 'TERMINATED'].includes(vm.status) &&
        validWarmMetadata(vm, metadata, entry, repo);
    }
    if (entry.reusedVm === true) {
      if (!validMultiRunnerSlot(entry)) return false;
      if (String(vm.id) !== entry.instanceId || vm.creationTimestamp !== entry.instanceCreationTimestamp) return false;
      const effectiveRepo = repo || (typeof entry.repoOwner === 'string' && typeof entry.repoName === 'string'
        ? {repositoryOwner: entry.repoOwner, repositoryName: entry.repoName}
        : null);
      const repoMatch = !effectiveRepo ||
        (typeof metadata['repo-owner'] === 'string' && typeof metadata['repo-name'] === 'string' &&
         metadata['repo-owner'].toLowerCase() === effectiveRepo.repositoryOwner.toLowerCase() &&
         metadata['repo-name'].toLowerCase() === effectiveRepo.repositoryName.toLowerCase());
      return vm.name === entry.name &&
        ['PROVISIONING', 'STAGING', 'RUNNING', 'STOPPING', 'TERMINATED'].includes(vm.status) &&
        vm.zone?.split('/').pop() === entry.zone &&
        vm.labels?.purpose === 'github-runner' &&
        (metadata['worker-pool'] || DEFAULT_PROFILE_NAME) === normalizeProfileName(entry.profileName) &&
        metadata['allocation-key'] === entry.hostAllocationKey &&
        metadata['vm-id'] === entry.name &&
        metadata['worker-profile'] === 'trusted-private-multi-runner' &&
        metadata['runner-count'] === String(entry.runnersPerVm) &&
        repoMatch;
    }
    if (entry.instanceId !== undefined &&
        (String(vm.id) !== entry.instanceId || vm.creationTimestamp !== entry.instanceCreationTimestamp)) return false;
    let tokenMatches = metadata['reservation-token'] === entry.token;
    if (!tokenMatches && entry.instanceId === undefined && typeof job?.bootstrapHistory === 'string') {
      try {
        const history = JSON.parse(job.bootstrapHistory);
        tokenMatches = Array.isArray(history) && history.some(item =>
          item && typeof item === 'object' &&
          item.reservationToken === metadata['reservation-token'] &&
          String(item.instanceId) === String(vm.id) &&
          item.instanceCreationTimestamp === vm.creationTimestamp);
      } catch (_) {}
    }
    return vm.name === entry.name &&
      ['PROVISIONING', 'STAGING', 'RUNNING', 'STOPPING', 'TERMINATED'].includes(vm.status) &&
      vm.zone?.split('/').pop() === entry.zone &&
      vm.labels?.purpose === 'github-runner' &&
      (metadata['worker-pool'] || DEFAULT_PROFILE_NAME) === normalizeProfileName(entry.profileName) &&
      metadata['allocation-key'] === key &&
      tokenMatches;
  }
  function allowedSiblingRunners(entries, key, entry) {
    const allowed = new Set();
    for (const [, other] of siblingSlots(entries, key, entry)) {
      const name = other.runnerName || other.name;
      if (typeof name === 'string' && name) allowed.add(name);
    }
    return allowed;
  }
  function expectedRunnerConflict(rows, entry, receipt, entries, key) {
    const allowedNames = allowedSiblingRunners(entries, key, entry);
    return rows.some(row => {
      if (row.id === receipt.runnerId) {
        return row.name !== receipt.runnerName || row.busy;
      }
      if (row.name === receipt.runnerName) return true;
      if (row.name === entry.name) return true;
      if (row.name.startsWith(entry.name + '-') && !allowedNames.has(row.name)) return true;
      return false;
    });
  }
  function registrationRemains(rows, entry, identity, entries, key) {
    const allowedNames = allowedSiblingRunners(entries, key, entry);
    return rows.some(r =>
      r.id === identity.id ||
      r.name === identity.name ||
      r.name === entry.name ||
      (r.name.startsWith(entry.name + '-') && !allowedNames.has(r.name)));
  }
  async function inspectVm(entry) {
    try {
      const [vm] = await compute.get({project: projectId, zone: entry.zone, instance: entry.name});
      return {absent: false, vm};
    } catch (error) {
      // Compute InstancesClient gRPC NOT_FOUND is the only absence classification.
      if (error && error.code === 5) return {absent: true};
      throw safe('cleanup_compute_unknown');
    }
  }
  function ownedVm(vm, entry, key, statuses = ['TERMINATED'], repo = null) {
    const rows = vm.metadata?.items;
    if (!Array.isArray(rows) || rows.some(row => typeof row.key !== 'string' || typeof row.value !== 'string') ||
        new Set(rows.map(row => row.key)).size !== rows.length) return false;
    const metadata = Object.fromEntries(rows.map(row => [row.key, row.value]));
    if (entry.warmStandby === true) {
      return String(vm.id) === entry.instanceId && vm.creationTimestamp === entry.instanceCreationTimestamp &&
        statuses.includes(vm.status) && validWarmMetadata(vm, metadata, entry, repo);
    }
    const isReused = entry.reusedVm === true && isMultiRunner(entry);
    const effectiveRepo = repo || (typeof entry.repoOwner === 'string' && typeof entry.repoName === 'string'
      ? {repositoryOwner: entry.repoOwner, repositoryName: entry.repoName}
      : null);
    const repoMatch = !isReused || !effectiveRepo ||
      (typeof metadata['repo-owner'] === 'string' && typeof metadata['repo-name'] === 'string' &&
       metadata['repo-owner'].toLowerCase() === effectiveRepo.repositoryOwner.toLowerCase() &&
       metadata['repo-name'].toLowerCase() === effectiveRepo.repositoryName.toLowerCase());
    const ownershipMatch = isReused ?
      (metadata['allocation-key'] === entry.hostAllocationKey &&
       metadata['vm-id'] === entry.name &&
       metadata['worker-profile'] === 'trusted-private-multi-runner' &&
       metadata['runner-count'] === String(entry.runnersPerVm) &&
       repoMatch) :
      (metadata['allocation-key'] === key && metadata['reservation-token'] === entry.token);
    return String(vm.id) === entry.instanceId && vm.name === entry.name &&
      vm.creationTimestamp === entry.instanceCreationTimestamp && statuses.includes(vm.status) &&
      vm.zone?.split('/').pop() === entry.zone && vm.labels?.purpose === 'github-runner' &&
      (metadata['worker-pool'] || DEFAULT_PROFILE_NAME) === normalizeProfileName(entry.profileName) &&
      ownershipMatch;
  }
  function completed(state) {
    return terminalProof(state, repositoryOwner, repositoryName, allowedRepositories);
  }
  async function inventory(repo = {repositoryOwner, repositoryName}) {
    let total;
    const rows = [];
    for (let page = 1; page <= 100; page++) {
      const body = await runnerAdapter.listRunnerPage({page, perPage: 100, ...(allowedRepositories ? repo : {})});
      if (!body || !Number.isSafeInteger(body.total_count) || body.total_count < 0 ||
          !Array.isArray(body.runners) || body.runners.length > 100 ||
          body.runners.some(r => !Number.isSafeInteger(r.id) || r.id <= 0 ||
            typeof r.name !== 'string' || typeof r.busy !== 'boolean')) throw safe('cleanup_inventory_unknown');
      if (total !== undefined && total !== body.total_count) throw safe('cleanup_inventory_changed');
      total = body.total_count;
      rows.push(...body.runners);
      if (body.runners.length < 100) {
        if (rows.length !== total || new Set(rows.map(r => r.id)).size !== total ||
            new Set(rows.map(r => r.name)).size !== total) throw safe('cleanup_inventory_incomplete');
        return rows;
      }
    }
    throw safe('cleanup_inventory_limit');
  }
  async function fence(key, expected, update) {
    return firestore.runTransaction(async tx => {
      const [pool, job] = await Promise.all([tx.get(poolRef), tx.get(jobRef(key))]);
      const data = pool.data(); const entries = entriesFrom(data); const entry = entries[key];
      if (!same(entry, expected) || !completed({key, entry, job: job.data()})) return false;
      const attempt = Number.isSafeInteger(entry.cleanup?.attempt) ? entry.cleanup.attempt + 1 : 1;
      const proof = {...update, attempt};
      tx.set(poolRef, {...data, entries: JSON.stringify({...entries, [key]: {...entry, state: 'retiring', cleanup: proof}})});
      tx.set(jobRef(key), {cleanup: JSON.stringify(proof)}, {merge: true});
      return true;
    });
  }
  function registrationSafe(rows, entry, receipt, entries, key) {
    return !expectedRunnerConflict(rows, entry, receipt, entries, key);
  }
  async function lifecycleIntent(request, phase) {
    if (!requestShape(request)) return result('invalid_request');
    try {
      const state = await readState(request.key), entry = state.entry;
      const receipt = knownReceipt(state);
      if (!same(entry, request) || !receipt || !completed(state)) return result('missing_actual_completion_proof');
      const inspection = await inspectVm(entry);
      if (inspection.absent) return result('instance_absent_use_orphan_reconciliation');
      const repo = repoTarget(state);
      if (!repo) return result('repository_target_unknown');
      if (!ownedVm(inspection.vm, entry, request.key, ['RUNNING', 'TERMINATED'], repo)) return result('instance_changed_or_starting');
      const rows = await inventory(repo);
      const exact = rows.find(row => row.id === receipt.runnerId);
      if (!registrationSafe(rows, entry, receipt, state.entries, request.key) || (exact && !labelsMatch(exact, receipt)))
        return result('registration_ambiguous_or_busy');
      return firestore.runTransaction(async tx => {
        const [pool, job] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
        const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = job.data();
        const currentState = {key: request.key, entry: current, job: currentJob};
        if (!same(current, entry) || !completed(currentState)) return result('allocation_or_completion_changed');
        const currentReceipt = knownReceipt(currentState), bound = binding(request.key, current, currentReceipt);
        const lifecycle = current.lifecycle || {};
        const mirror = typeof currentJob.lifecycle === 'string' ? JSON.parse(currentJob.lifecycle) : {};
        if (typeof lifecycle !== 'object' || Array.isArray(lifecycle) ||
            !mirror || typeof mirror !== 'object' || Array.isArray(mirror)) return result('lifecycle_state_unknown');
        if (!isDeepStrictEqual(lifecycle, mirror)) return result('lifecycle_mirror_changed');
        if (phase === 'stop' && (!lifecycle.drain || !isDeepStrictEqual(lifecycle.drain.binding, bound)))
          return result('matching_drain_intent_missing');
        if (lifecycle[phase]) {
          return isDeepStrictEqual(lifecycle[phase].binding, bound) ?
            {status: 'intent_recorded', phase, sideEffectsEnabled: false} : result('lifecycle_binding_changed');
        }
        const next = {...lifecycle, [phase]: {version: 1, state: 'requested', binding: bound,
          actualCompletion: currentJob.actualCompletion || currentJob.reconciledCompletion || currentJob.completion,
          observedVmStatus: inspection.vm.status, observedAtMs: Date.now(), sideEffectsEnabled: false}};
        entries[request.key] = {...current, state: 'retiring', lifecycle: next};
        tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
        tx.set(jobRef(request.key), {lifecycle: JSON.stringify(next)}, {merge: true});
        return {status: 'intent_recorded', phase, sideEffectsEnabled: false};
      });
    } catch (_) {return result('lifecycle_proof_unknown');}
  }
  const requestDrain = request => lifecycleIntent(request, 'drain');
  const prepareStop = request => lifecycleIntent(request, 'stop');
  async function stopCompletedWorker(state,request,inspection) {
    const entry=state.entry,receipt=knownReceipt(state);
    if (approvedQuiescence!==true || workerStopQualified!==true || !receipt || !completed(state)) return null;
    const bound=binding(request.key,entry,receipt);
    function stopProof(current) {
      if (!same(current.entry,entry) || !completed(current)) return null;
      const life=current.entry.lifecycle,mirror=typeof current.job.lifecycle==='string'?JSON.parse(current.job.lifecycle):null;
      const drain=life?.drain?.dispatch,stop=life?.stop?.dispatch;
      const currentCompletion = current.job.actualCompletion || current.job.reconciledCompletion || current.job.completion;
      if (!isDeepStrictEqual(life,mirror) || !drain || !stop ||
          life.drain.version!==1 || life.stop.version!==1 || life.drain.state!=='requested' || life.stop.state!=='requested' ||
          !isDeepStrictEqual(life.drain.binding,bound) || !isDeepStrictEqual(life.stop.binding,bound) ||
          life.drain.actualCompletion!==currentCompletion ||
          life.stop.actualCompletion!==currentCompletion ||
          drain.state!=='acknowledged' || stop.state!=='acknowledged' ||
          !isDeepStrictEqual(drain.binding,bound) || !isDeepStrictEqual(stop.binding,bound)) return null;
      for (const [phase,record] of [['drain',drain],['stop',stop]]) {
        const ack=record.acknowledgement;
        if (record.version!==1 || !/^[a-f0-9-]{36}$/.test(record.dispatchId) || !/^[a-f0-9]{64}$/.test(record.evidenceSha256)) return null;
        if (!ack || Object.keys(ack).length!==8 || ack.version!==1 || ack.phase!==phase || ack.dispatchId!==record.dispatchId ||
            ack.evidenceSha256!==record.evidenceSha256 || !isDeepStrictEqual(ack.binding,bound) ||
            ack.authenticated!==true || ack.incarnationFenced!==true || ack.state!==(phase==='drain'?'drained':'stopped')) return null;
      }
      return {version:1,binding:bound,dispatchId:stop.dispatchId,evidenceSha256:stop.evidenceSha256};
    }
    function unresponsiveDrainProof(current) {
      if (!same(current.entry, entry) || !completed(current)) return null;
      if (siblingSlots(current.entries, request.key, current.entry).length > 0) return null;
      const now = clock();
      const life = current.entry.lifecycle, mirror = typeof current.job.lifecycle === 'string' ? JSON.parse(current.job.lifecycle) : null;
      const drain = life?.drain?.dispatch;
      const currentCompletion = current.job.actualCompletion || current.job.reconciledCompletion || current.job.completion;
      if (!isDeepStrictEqual(life, mirror) || !drain || life.drain?.version !== 1 || life.drain.state !== 'requested' ||
          !isDeepStrictEqual(life.drain.binding, bound) || life.drain.actualCompletion !== currentCompletion ||
          drain.version !== 1 || drain.state !== 'uncertain' || drain.acknowledgement != null ||
          current.entry.workerControl?.acknowledgement != null ||
          !/^[a-f0-9-]{36}$/.test(drain.dispatchId) || !/^[a-f0-9]{64}$/.test(drain.evidenceSha256) ||
          !isDeepStrictEqual(drain.binding, bound) ||
          !Number.isSafeInteger(drain.startedAtMs) || !Number.isSafeInteger(now) ||
          now - drain.startedAtMs < unresponsiveDrainGraceMs) return null;
      return {version: 1, binding: bound, dispatchId: drain.dispatchId, evidenceSha256: drain.evidenceSha256, unresponsiveDrain: true};
    }
    const activeProof = current => stopProof(current) || unresponsiveDrainProof(current);
    const proof = activeProof(state);
    const repo = repoTarget(state);
    if (!repo || !proof || !ownedVm(inspection.vm,entry,request.key,['RUNNING','STOPPING','TERMINATED'],repo)) return null;
    const rows=await inventory(repo),exact=rows.find(r=>r.id===receipt.runnerId);
    if (!registrationSafe(rows,entry,receipt,state.entries,request.key) || exact && !labelsMatch(exact,receipt)) return null;
    const lookup=await runnerAdapter.inspectOwnedRunner({runnerId:receipt.runnerId,expectedName:receipt.runnerName,expectedLabels:receipt.labels,...(allowedRepositories?repo:{})});
    if (proof.unresponsiveDrain ? (exact || lookup?.status !== 'absent')
      : (exact ? lookup?.status!=='present' || lookup.busy!==false : lookup?.status!=='absent')) return null;
    const {unresponsiveDrain: _unused, ...persistedProof} = proof;
    let shouldStop=false;
    const accepted=await firestore.runTransaction(async tx=> {
      shouldStop=false;
      const [pool,job]=await Promise.all([tx.get(poolRef),tx.get(jobRef(request.key))]);
      const data=pool.data(),entries=entriesFrom(data),current={key:request.key,entry:entries[request.key],job:job.data()};
      if (!isDeepStrictEqual(activeProof(current),proof)) return false;
      const old=current.entry.providerStop,mirror=typeof current.job.providerStop==='string'?JSON.parse(current.job.providerStop):null;
      if (old!==undefined) return isDeepStrictEqual(old,mirror) && Object.keys(old).length===6 && Number.isSafeInteger(old.startedAtMs) && old.version===1 && old.state==='consumed' &&
        isDeepStrictEqual(old.binding,persistedProof.binding) && old.dispatchId===persistedProof.dispatchId && old.evidenceSha256===persistedProof.evidenceSha256;
      if (inspection.vm.status!=='RUNNING') return false;
      const record={...persistedProof,state:'consumed',startedAtMs:clock()};
      entries[request.key]={...current.entry,providerStop:record};
      tx.set(poolRef,{...data,entries:JSON.stringify(entries)});tx.set(jobRef(request.key),{providerStop:JSON.stringify(record)},{merge:true});
      shouldStop=true;return true;
    });
    if (!accepted) return null;
    // The durable consumption precedes the named provider effect. A timeout or
    // lost response never permits a second stop. Subsequent attempts inspect
    // this exact incarnation only. Named mutation still requires actor quiescence.
    if (shouldStop) {
      const fresh=await inspectVm(entry),current=await readState(request.key);
      if (fresh.absent || !ownedVm(fresh.vm,entry,request.key,['RUNNING'],repo) || !isDeepStrictEqual(activeProof(current),proof)) return null;
      const hasLocalSsd = Array.isArray(fresh.vm?.disks) && fresh.vm.disks.some(d => d && d.type === 'SCRATCH');
      try {
        await compute.stop({
          project: projectId, zone: entry.zone, instance: entry.name,
          ...(hasLocalSsd ? {discardLocalSsd: true} : {}),
        });
      } catch (_) {return null;}
    }
    const after=await inspectVm(entry);
    return after.absent || ownedVm(after.vm,entry,request.key,['TERMINATED'],repo) ? after : null;
  }
  async function retireAllocation(request) {
    if (!requestShape(request)) return result('invalid_request');
    try {
      let state = await readState(request.key); const entry = state.entry;
      if (!same(entry, request) || !completed(state)) return result('missing_terminal_ownership_proof');
      const siblings = siblingSlots(state.entries, request.key, entry);
      const sharedVmHasSiblings = siblings.length > 0;
      let initial = await inspectVm(entry);
      // On a shared multi-runner VM, never stop or delete the VM while any sibling slot remains active.
      if (!sharedVmHasSiblings && !initial.absent && ['RUNNING','STOPPING'].includes(initial.vm?.status)) {
        const stopped=await stopCompletedWorker(state,request,initial);
        if (!stopped) return result('provider_stop_pending_or_unqualified');
        initial=stopped;
      }
      const repo = repoTarget(state);
      if (!repo) return result('repository_target_unknown');
      if (!sharedVmHasSiblings && !initial.absent && !ownedVm(initial.vm, entry, request.key, ['TERMINATED'], repo)) return result('instance_running_or_changed');
      if (sharedVmHasSiblings && !initial.absent && !ownedVm(initial.vm, entry, request.key, ['RUNNING', 'STOPPING', 'TERMINATED'], repo))
        return result('instance_running_or_changed');
      const rows = await inventory(repo);
      const identity = entry.runnerIdentity;
      // Preserve every unknown near-prefix registration, including busy rows.
      if (expectedRunnerConflict(rows, entry, knownReceipt(state), state.entries, request.key))
        return result('registration_ambiguous_or_busy');
      const exact = rows.find(r => r.id === identity.id);
      if (exact && (exact.name !== identity.name || exact.busy)) return result('runner_identity_changed_or_busy');
      const evidence = {state: 'retiring', runnerAbsent: false, instanceAbsent: initial.absent,
                        lastAttemptAtMs: Date.now(), reason: 'terminal_ownership_verified'};
      if (!await fence(request.key, entry, evidence)) return result('allocation_changed');
      const input = {runnerId: identity.id, expectedName: identity.name, expectedLabels: identity.labels, ...(allowedRepositories ? repo : {})};
      // An unapproved controller may confirm existing absence read-only, but
      // must never invoke an adapter method capable of deleting a registration.
      const deregistration = approvedQuiescence === true ? await runnerAdapter.deregisterOwnedRunner(input) :
        await runnerAdapter.inspectOwnedRunner(input);
      if (approvedQuiescence !== true && deregistration?.status !== 'absent')
        return result('runner_deregistration_quiescence_unapproved');
      if (deregistration?.status !== 'absent') return result('runner_absence_unconfirmed');
      // Recheck the COMPLETE paginated inventory after deregistration, not a prefix query.
      const after = await inventory(repo);
      if (registrationRemains(after, entry, identity, state.entries, request.key))
        return result('registration_remains');
      state = await readState(request.key);
      if (!same(state.entry, entry) || !completed(state)) return result('allocation_changed');
      const currentSiblings = siblingSlots(state.entries, request.key, state.entry);
      if (sharedVmHasSiblings) {
        if (!currentSiblings.length) return result('allocation_changed');
        try {
          return await firestore.runTransaction(async tx => {
            const [pool, job] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
            const data = pool.data(); const entries = entriesFrom(data); const currentEntry = entries[request.key];
            if (!same(currentEntry, entry) || !completed({key: request.key, entry: currentEntry, job: job.data()}))
              return result('allocation_changed');
            const txSiblings = siblingSlots(entries, request.key, currentEntry);
            if (!txSiblings.length) return result('allocation_changed');
            const terminalJob = {...job.data()};
            const history = terminalJob.bootstrapHistory ? JSON.parse(terminalJob.bootstrapHistory) : [];
            if (!Array.isArray(history) || history.length >= 100) return result('bootstrap_archive_unavailable');
            if (typeof terminalJob.bootstrap !== 'string' || !terminalJob.bootstrap) return result('bootstrap_archive_unavailable');
            history.push({instanceId: entry.instanceId, instanceCreationTimestamp: entry.instanceCreationTimestamp,
              reservationToken: entry.token, bootstrap: JSON.parse(terminalJob.bootstrap), archivedAtMs: Date.now()});
            terminalJob.bootstrapHistory = JSON.stringify(history);
            delete terminalJob.bootstrap;
            terminalJob.cleanup = JSON.stringify({state: 'slot_retired', runnerAbsent: true, instanceAbsent: false,
              sharedVmRetained: true, slotIndex: currentEntry.slotIndex,
              instanceId: entry.instanceId, claimId: entry.bootstrap.claimId, allocation: currentEntry,
              actualCompletion: terminalJob.actualCompletion || null,
              ...(terminalJob.reconciledCompletion ? {reconciledCompletion: terminalJob.reconciledCompletion} : {}),
              retiredAtMs: Date.now()});
            delete terminalJob.actualJob; delete terminalJob.actualCompletion; delete terminalJob.reconciledCompletion;
            delete terminalJob.lifecycle; delete terminalJob.workerControl; delete terminalJob.providerStop;
            terminalJob.state = terminalJob.done ? 'completed' : terminalJob.executedBy ? 'associated' : 'waiting';
            // Permanently mark this slot index as consumed on remaining sibling entries so it is never reused.
            if (Number.isSafeInteger(currentEntry.slotIndex)) {
              for (const [sibKey, sibEntry] of txSiblings) {
                const consumed = new Set(Array.isArray(sibEntry.consumedSlotIndices) ? sibEntry.consumedSlotIndices : []);
                if (Array.isArray(currentEntry.consumedSlotIndices)) {
                  for (const idx of currentEntry.consumedSlotIndices) consumed.add(idx);
                }
                consumed.add(currentEntry.slotIndex);
                entries[sibKey] = {...sibEntry, consumedSlotIndices: [...consumed].sort((a, b) => a - b)};
              }
            }
            delete entries[request.key];
            tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
            tx.set(jobRef(request.key), terminalJob);
            return {status: 'slot_retired', sharedVmRetained: true};
          });
        } catch (err) {
          if (err && (err.code === 10 || err.code === 'ABORTED')) return result('allocation_changed');
          throw err;
        }
      }
      if (currentSiblings.length > 0) return result('allocation_changed');
      const current = await inspectVm(entry);
      if (!current.absent) {
        if (!ownedVm(current.vm, entry, request.key, ['TERMINATED'], repo)) return result('instance_running_or_changed');
        // Named Compute deletion lacks incarnation CAS. This candidate defaults
        // to no deletion; live quiescence/IAM scope must be explicitly approved
        // and enforced externally before the controller may enable this flag.
        if (approvedQuiescence !== true) return result('instance_delete_quiescence_unapproved');
        await compute.delete({project: projectId, zone: entry.zone, instance: entry.name});
      }
      const final = await inspectVm(entry);
      if (!final.absent) return result('instance_absence_unconfirmed');
      // A final fresh GitHub inventory closes absence before release.
      if (registrationRemains(await inventory(repo), entry, identity, state.entries, request.key))
        return result('registration_remains');
      return firestore.runTransaction(async tx => {
        const [pool, job] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
        const data = pool.data(); const entries = entriesFrom(data); const currentEntry = entries[request.key];
        if (!same(currentEntry, entry) || !completed({key: request.key, entry: currentEntry, job: job.data()})) return result('allocation_changed');
        if (siblingSlots(entries, request.key, currentEntry).length > 0) return result('allocation_changed');
        const terminalJob = {...job.data()};
        const history = terminalJob.bootstrapHistory ? JSON.parse(terminalJob.bootstrapHistory) : [];
        if (!Array.isArray(history) || history.length >= 100) return result('bootstrap_archive_unavailable');
        if (typeof terminalJob.bootstrap !== 'string' || !terminalJob.bootstrap) return result('bootstrap_archive_unavailable');
        history.push({instanceId: entry.instanceId, instanceCreationTimestamp: entry.instanceCreationTimestamp,
          reservationToken: entry.token, bootstrap: JSON.parse(terminalJob.bootstrap), archivedAtMs: Date.now()});
        terminalJob.bootstrapHistory = JSON.stringify(history);
        delete terminalJob.bootstrap;
        terminalJob.cleanup = JSON.stringify({state: 'retired', runnerAbsent: true, instanceAbsent: true,
          instanceId: entry.instanceId, claimId: entry.bootstrap.claimId, allocation: currentEntry,
          actualCompletion: terminalJob.actualCompletion || null,
          ...(terminalJob.reconciledCompletion ? {reconciledCompletion: terminalJob.reconciledCompletion} : {}),
          retiredAtMs: Date.now()});
        // Preserve proof in the retirement receipt. A later reservation must not
        // inherit this old incarnation's association. Never synthesize job.done.
        delete terminalJob.actualJob;
        delete terminalJob.actualCompletion;
        delete terminalJob.reconciledCompletion;
        delete terminalJob.lifecycle;delete terminalJob.workerControl;delete terminalJob.providerStop;
        terminalJob.state = terminalJob.done ? 'completed' : terminalJob.executedBy ? 'associated' : 'waiting';
        delete entries[request.key];
        tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
        tx.set(jobRef(request.key), terminalJob);
        return {status: 'retired'};
      });
    } catch (_) {
      // Errors, busy state and partial deletion never release capacity by age.
      return result('cleanup_verification_failed');
    }
  }
  function labelsMatch(row, receipt) {
    return Array.isArray(row.labels) && row.labels.every(x => x && typeof x.name === 'string') &&
      new Set(row.labels.map(x => x.name)).size === row.labels.length &&
      isDeepStrictEqual(row.labels.map(x => x.name).sort(), [...receipt.labels].sort());
  }
  async function readOrphanState(request) {
    return firestore.runTransaction(async tx => {
      const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
      const entries = entriesFrom(pool.data()), job = jobSnap.data(), entry = entries[request.key];
      if (entry) {
        if (!same(entry, request)) return null;
        return {key: request.key, entries, entry, job, archived: false};
      }
      const pending = typeof job?.pendingCleanup === 'string' ? JSON.parse(job.pendingCleanup) : [];
      const history = typeof job?.bootstrapHistory === 'string' ? JSON.parse(job.bootstrapHistory) : [];
      if (!Array.isArray(pending) || pending.length > 100 || !Array.isArray(history) || history.length > 100) return null;
      const matches = pending.map((value, index) => ({value, index})).filter(({value}) =>
        same(value?.allocation, request) && value.allocation.bootstrap?.claimId === request.claimId);
      if (matches.length !== 1) return null;
      const {value, index} = matches[0], old = value.allocation;
      const receipts = history.filter(item => item.instanceId === old.instanceId &&
        item.instanceCreationTimestamp === old.instanceCreationTimestamp && item.reservationToken === old.token &&
        isDeepStrictEqual(item.bootstrap, old.bootstrap));
      if (receipts.length !== 1) return null;
      return {key: request.key, entries, entry: old, job: {...job, bootstrap: JSON.stringify(receipts[0].bootstrap)},
        archived: true, archiveIndex: index, archiveRecord: value};
    });
  }
  async function recordOrphan(request, expected, phase, reason, startAttempt = false) {
    return firestore.runTransaction(async tx => {
      const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
      const data = pool.data(), entries = entriesFrom(data), job = jobSnap.data();
      const receipt = knownReceipt(expected, {allowClaimed: true});
      if (!receipt) return false;
      if (['event', 'actualJob', 'actualCompletion', 'associationConflict'].some(field =>
          job?.[field] !== expected.job?.[field])) return false;
      const prior = expected.archived ? expected.archiveRecord.cleanup : entries[request.key]?.cleanup;
      if (prior?.attempt !== undefined && (!Number.isSafeInteger(prior.attempt) || prior.attempt < 0 || prior.attempt >= 10000)) return false;
      const attempt = Number.isSafeInteger(prior?.attempt) && prior.attempt >= 0 ? prior.attempt + (startAttempt ? 1 : 0) : 1;
      const proof = {version: 1, state: phase, mode: 'orphan', reason, attempt,
        binding: binding(request.key, expected.entry, receipt), observedAtMs: Date.now(),
        runnerAbsent: phase === 'reconciled', instanceAbsent: true, accountingGap: expected.archived};
      if (expected.archived) {
        if (entries[request.key]) return false;
        const pending = typeof job?.pendingCleanup === 'string' ? JSON.parse(job.pendingCleanup) : [];
        if (!Array.isArray(pending) || !isDeepStrictEqual(pending[expected.archiveIndex], expected.archiveRecord)) return false;
        const history = typeof job.bootstrapHistory === 'string' ? JSON.parse(job.bootstrapHistory) : [];
        if (!Array.isArray(history) || history.filter(item => item.instanceId === expected.entry.instanceId &&
            item.instanceCreationTimestamp === expected.entry.instanceCreationTimestamp && item.reservationToken === expected.entry.token &&
            isDeepStrictEqual(item.bootstrap, expected.entry.bootstrap)).length !== 1 || job.associationConflict) return false;
        pending[expected.archiveIndex] = {...pending[expected.archiveIndex], cleanup: proof};
        tx.set(jobRef(request.key), {pendingCleanup: JSON.stringify(pending), cleanup: JSON.stringify(proof)}, {merge: true});
      } else {
        const entry = entries[request.key];
        const current = {key: request.key, entry, job};
        if (!same(entry, expected.entry) || !isDeepStrictEqual(knownReceipt(current, {allowClaimed: true}), receipt)) return false;
        if (phase === 'reconciled' && (entry.actualJob || job.actualJob || job.actualCompletion) && !completed(current)) return false;
        if (phase === 'reconciled') {
          const bootstrapHistory = job.bootstrapHistory ? JSON.parse(job.bootstrapHistory) : [];
          if (!Array.isArray(bootstrapHistory) || bootstrapHistory.length >= 100) return false;
          bootstrapHistory.push({instanceId: entry.instanceId, instanceCreationTimestamp: entry.instanceCreationTimestamp,
            reservationToken: entry.token, bootstrap: entry.bootstrap, archivedAtMs: Date.now()});
          const terminalJob = {...job, bootstrapHistory: JSON.stringify(bootstrapHistory),
            cleanup: JSON.stringify({...proof, allocation: entry, actualCompletion: job.actualCompletion || null,
              ...(job.reconciledCompletion ? {reconciledCompletion: job.reconciledCompletion} : {})})};
          delete terminalJob.bootstrap; delete terminalJob.actualJob; delete terminalJob.actualCompletion; delete terminalJob.reconciledCompletion;
          delete terminalJob.lifecycle;delete terminalJob.workerControl;delete terminalJob.providerStop;
          terminalJob.state = terminalJob.done ? 'completed' : terminalJob.executedBy ? 'associated' : 'waiting';
          delete entries[request.key];
          tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
          tx.set(jobRef(request.key), terminalJob);
        } else {
          entries[request.key] = {...entry, state: 'orphaned', cleanup: proof};
          tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
          tx.set(jobRef(request.key), {cleanup: JSON.stringify(proof)}, {merge: true});
        }
      }
      return true;
    });
  }
  async function reconcileOrphan(request) {
    if (!requestShape(request) || typeof request.claimId !== 'string') return result('invalid_orphan_request');
    let state;
    let fenced = false;
    async function preserve(reason) {
      if (fenced) {
        try {
          const fresh = await readOrphanState(request);
          if (fresh && same(fresh.entry, state.entry)) await recordOrphan(request, fresh, 'pending', reason);
        } catch (_) { /* Pending ownership proof remains charged. */ }
      }
      return result(reason);
    }
    try {
      state = await readOrphanState(request);
      const receipt = state && knownReceipt(state, {allowClaimed: true});
      if (!receipt || receipt.claimId !== request.claimId) return result('known_orphan_receipt_missing');
      const inspection = await inspectVm(state.entry);
      if (!inspection.absent) return result('orphan_instance_present_or_replaced');
      if (!await recordOrphan(request, state, 'pending', 'owned_instance_absence_verified', true)) return result('orphan_ownership_changed');
      state = await readOrphanState(request);
      if (!state || !isDeepStrictEqual(knownReceipt(state, {allowClaimed: true}), receipt)) return result('orphan_ownership_changed');
      fenced = true;
      // VM loss is not signed actual-job completion. An observed running or
      // inconsistent execution remains charged; explicit recovery of the
      // corresponding workflow job is a separate unimplemented boundary.
      if ((state.entry.actualJob || state.job.actualJob || state.job.actualCompletion) && !completed(state))
        return preserve('orphan_actual_execution_unresolved');
      const repo = repoTarget(state);
      if (!repo) return preserve('orphan_repository_target_unknown');
      const rows = await inventory(repo);
      if (!registrationSafe(rows, state.entry, receipt, state.entries, request.key)) return preserve('orphan_registration_unknown_or_busy');
      const exact = rows.find(row => row.id === receipt.runnerId);
      if (exact && !labelsMatch(exact, receipt)) return preserve('orphan_registration_labels_changed');
      const inspectionById = await runnerAdapter.inspectOwnedRunner({runnerId: receipt.runnerId,
        expectedName: receipt.runnerName, expectedLabels: receipt.labels, ...(allowedRepositories ? repo : {})});
      if (inspectionById?.status === 'present') {
        if (inspectionById.busy !== false || approvedQuiescence !== true) return preserve('orphan_deregistration_unapproved_or_busy');
        // Revalidate receipt and authoritative VM absence immediately before the
        // exact App-side effect. Name guesses or provider errors never qualify.
        const fresh = await readOrphanState(request);
        if (!fresh || !isDeepStrictEqual(knownReceipt(fresh, {allowClaimed: true}), receipt) ||
            !(await inspectVm(fresh.entry)).absent)
          return preserve('orphan_predelete_proof_changed');
        const currentRows = await inventory(repo), currentRunner = currentRows.find(row => row.id === receipt.runnerId);
        if (!registrationSafe(currentRows, fresh.entry, receipt, fresh.entries, request.key) || (currentRunner && !labelsMatch(currentRunner, receipt)))
          return preserve('orphan_predelete_proof_changed');
        // Provider observations above await external reads. Re-read the entire
        // owned execution proof AFTER them, immediately before the App method.
        const finalState = await readOrphanState(request);
        if (!finalState || !same(finalState.entry, state.entry) ||
            !isDeepStrictEqual(finalState.entry.actualJob, state.entry.actualJob) ||
            !isDeepStrictEqual(finalState.entry.associationConflict, state.entry.associationConflict) ||
            !isDeepStrictEqual(knownReceipt(finalState, {allowClaimed: true}), receipt) ||
            ['event', 'actualJob', 'actualCompletion', 'associationConflict', 'completion'].some(field =>
              finalState.job[field] !== state.job[field]) ||
            ((finalState.entry.actualJob || finalState.job.actualJob || finalState.job.actualCompletion) && !completed(finalState)))
          return preserve('orphan_predelete_proof_changed');
        const removal = await runnerAdapter.deregisterOwnedRunner({runnerId: receipt.runnerId,
          expectedName: receipt.runnerName, expectedLabels: receipt.labels, ...(allowedRepositories ? repo : {})});
        if (removal?.status !== 'absent') return preserve('orphan_runner_absence_unconfirmed');
      } else if (inspectionById?.status !== 'absent') return preserve('orphan_runner_provider_unknown');
      const exactAfter = await runnerAdapter.inspectOwnedRunner({runnerId: receipt.runnerId,
        expectedName: receipt.runnerName, expectedLabels: receipt.labels, ...(allowedRepositories ? repo : {})});
      const after = await inventory(repo);
      const postState = await readOrphanState(request);
      if (!postState || !same(postState.entry, state.entry)) return result('orphan_ownership_changed');
      if (exactAfter?.status !== 'absent' ||
          registrationRemains(after, postState.entry, {id: receipt.runnerId, name: receipt.runnerName}, postState.entries, request.key) ||
          !(await inspectVm(state.entry)).absent) return preserve('orphan_absence_unconfirmed');
      if (!await recordOrphan(request, state, 'reconciled', 'both_provider_absences_verified')) return result('orphan_ownership_changed');
      return state.archived ? {status: 'orphan_reconciled', accountingGap: true, capacityAlreadyReleased: true} :
        {status: 'orphan_reconciled', accountingGap: false};
    } catch (_) {
      // Durable pending proof remains charged. Never reset a claim or remint.
      return preserve('orphan_verification_unknown');
    }
  }
  async function retireUnbootstrapped(request) {
    if (!unbootstrappedRequestShape(request)) return result('invalid_unbootstrapped_request');
    if (approvedQuiescence !== true) return result('unbootstrapped_quiescence_unapproved');
    try {
      const now = clock();
      if (!Number.isSafeInteger(now) || now < 0) return result('unbootstrapped_clock_invalid');
      const eligible = (e, j) => {
        if (!e || !j || e.token !== request.token || e.name !== request.name ||
            e.zone !== request.zone || e.project !== projectId ||
            !['submitting', 'pending', 'active', 'unknown', 'retiring'].includes(e.state) ||
            (e.reusedVm === true && !validMultiRunnerSlot(e)) || !unbootstrappedPriorArchiveSafe(e, j)) return null;
        const expired = Number.isSafeInteger(e.bootstrapExpiresAtMs) && e.bootstrapExpiresAtMs <= now;
        const demandClosed = e.demandDone === true || j.done === true || Boolean(j.executedBy);
        if (!expired && !(demandClosed && e.state !== 'submitting')) return null;
        return {expired, demandClosed};
      };
      const state = await readState(request.key);
      const entry = state.entry, job = state.job;
      if (!entry || !job || entry.token !== request.token || entry.name !== request.name ||
          entry.zone !== request.zone || entry.project !== projectId ||
          !['submitting', 'pending', 'active', 'unknown', 'retiring'].includes(entry.state))
        return result('unbootstrapped_allocation_changed');
      if (entry.reusedVm === true && !validMultiRunnerSlot(entry))
        return result('unbootstrapped_shared_vm_preserved');
      const siblings = siblingSlotsByName(state.entries, request.key, entry);
      if (siblings.length > 0 && (!validMultiRunnerSlot(entry) ||
          siblings.some(([, other]) => other.runnersPerVm !== entry.runnersPerVm)))
        return result('unbootstrapped_shared_vm_preserved');
      const sharedVmHasSiblings = siblings.length > 0;
      if (!unbootstrappedPriorArchiveSafe(entry, job)) return result('unbootstrapped_proof_present');
      const eligibility = eligible(entry, job);
      if (!eligibility) return result('unbootstrapped_still_eligible');
      const repo = repoTarget(state);
      if (!repo) return result('repository_target_unknown');
      const expectedName = typeof entry.runnerName === 'string' && entry.runnerName ? entry.runnerName : entry.name;
      const allowedSiblingNames = sharedVmHasSiblings
        ? new Set(siblings.map(([, other]) => other.runnerName || other.name).filter(n => typeof n === 'string' && n))
        : new Set();
      const hasMatchingRunner = rows => rows.some(r =>
        r.name === expectedName || r.name === entry.name ||
        (r.name.startsWith(entry.name + '-') && !(sharedVmHasSiblings && allowedSiblingNames.has(r.name))));
      if (sharedVmHasSiblings) {
        const fenced = await firestore.runTransaction(async tx => {
          const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
          const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = jobSnap.data();
          const txSiblings = current ? siblingSlotsByName(entries, request.key, current) : [];
          if (!eligible(current, currentJob) || !validMultiRunnerSlot(current) || !txSiblings.length ||
              txSiblings.some(([, other]) => other.runnersPerVm !== current.runnersPerVm)) return false;
          if (current.state !== 'retiring') {
            entries[request.key] = {...current, state: 'retiring'};
            tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
          }
          return true;
        });
        if (!fenced) return result('unbootstrapped_allocation_changed');
        if (hasMatchingRunner(await inventory(repo))) return result('unbootstrapped_runner_unexpectedly_present');
        const inspection = await inspectVm(entry);
        if (!inspection.absent && !ownedUnbootstrappedVm(inspection.vm, entry, request.key, repo, state.job))
          return result('unbootstrapped_instance_mismatch');
        if (hasMatchingRunner(await inventory(repo))) return result('unbootstrapped_runner_unexpectedly_present');
        return firestore.runTransaction(async tx => {
          const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
          const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = jobSnap.data();
          const finalEligibility = current?.state === 'retiring' ? eligible(current, currentJob) : null;
          const txSiblings = current ? siblingSlotsByName(entries, request.key, current) : [];
          if (!finalEligibility || !validMultiRunnerSlot(current) || !txSiblings.length ||
              txSiblings.some(([, other]) => other.runnersPerVm !== current.runnersPerVm))
            return result('unbootstrapped_allocation_changed');
          const terminalJob = {...currentJob};
          terminalJob.cleanup = JSON.stringify({
            state: 'slot_retired',
            mode: 'unbootstrapped',
            runnerAbsent: true,
            instanceAbsent: inspection.absent,
            sharedVmRetained: true,
            slotIndex: current.slotIndex,
            reason: finalEligibility.demandClosed ? 'unbootstrapped_demand_done' : 'unbootstrapped_bootstrap_expired',
            allocation: current,
            retiredAtMs: now,
          });
          terminalJob.state = terminalJob.done ? 'completed' : terminalJob.executedBy ? 'associated' : 'waiting';
          if (Number.isSafeInteger(current.slotIndex)) {
            for (const [sibKey, sibEntry] of txSiblings) {
              const consumed = new Set(Array.isArray(sibEntry.consumedSlotIndices) ? sibEntry.consumedSlotIndices : []);
              if (Array.isArray(current.consumedSlotIndices)) {
                for (const idx of current.consumedSlotIndices) consumed.add(idx);
              }
              consumed.add(current.slotIndex);
              entries[sibKey] = {...sibEntry, consumedSlotIndices: [...consumed].sort((a, b) => a - b)};
            }
          }
          delete entries[request.key];
          tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
          tx.set(jobRef(request.key), terminalJob);
          return {status: 'slot_retired', mode: 'unbootstrapped', sharedVmRetained: true};
        });
      }
      const fenced = await firestore.runTransaction(async tx => {
        const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
        const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = jobSnap.data();
        if (!eligible(current, currentJob) || siblingSlotsByName(entries, request.key, current).length > 0) return false;
        if (current.state !== 'retiring') {
          entries[request.key] = {...current, state: 'retiring'};
          tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
        }
        return true;
      });
      if (!fenced) return result('unbootstrapped_allocation_changed');
      if (hasMatchingRunner(await inventory(repo))) return result('unbootstrapped_runner_unexpectedly_present');
      const inspection = await inspectVm(entry);
      if (!inspection.absent) {
        if (!ownedUnbootstrappedVm(inspection.vm, entry, request.key, repo, state.job)) return result('unbootstrapped_instance_mismatch');
        const deleteMarked = await firestore.runTransaction(async tx => {
          const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
          const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = jobSnap.data();
          if (!current || current.token !== request.token || current.state !== 'retiring' ||
              !eligible(current, currentJob) || siblingSlotsByName(entries, request.key, current).length > 0) return false;
          if (!Number.isSafeInteger(current.unbootstrappedDeleteRequestedAtMs)) {
            entries[request.key] = {...current, unbootstrappedDeleteRequestedAtMs: now};
            tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
          }
          return true;
        });
        if (!deleteMarked) return result('unbootstrapped_allocation_changed');
        await compute.delete({project: projectId, zone: entry.zone, instance: entry.name});
        const afterDelete = await inspectVm(entry);
        if (!afterDelete.absent) return result('unbootstrapped_delete_in_progress');
      } else {
        if (!Number.isSafeInteger(entry.unbootstrappedDeleteRequestedAtMs) && !eligibility.expired && entry.reusedVm !== true)
          return result('unbootstrapped_creation_in_flight');
        if (!(await inspectVm(entry)).absent) return result('unbootstrapped_absence_unconfirmed');
      }
      if (hasMatchingRunner(await inventory(repo))) return result('unbootstrapped_runner_unexpectedly_present');
      return firestore.runTransaction(async tx => {
        const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
        const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = jobSnap.data();
        const finalEligibility = current?.state === 'retiring' ? eligible(current, currentJob) : null;
        if (!finalEligibility || siblingSlotsByName(entries, request.key, current).length > 0)
          return result('unbootstrapped_allocation_changed');
        const terminalJob = {...currentJob};
        terminalJob.cleanup = JSON.stringify({
          state: 'retired',
          mode: 'unbootstrapped',
          runnerAbsent: true,
          instanceAbsent: true,
          reason: finalEligibility.demandClosed ? 'unbootstrapped_demand_done' : 'unbootstrapped_bootstrap_expired',
          allocation: current,
          retiredAtMs: now,
        });
        terminalJob.state = terminalJob.done ? 'completed' : terminalJob.executedBy ? 'associated' : 'waiting';
        delete entries[request.key];
        tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
        tx.set(jobRef(request.key), terminalJob);
        return {status: 'retired', mode: 'unbootstrapped'};
      });
    } catch (_) {
      return result('unbootstrapped_verification_failed');
    }
  }
  // When workflow_job.completed is dropped after in_progress was already observed,
  // an ephemeral GitHub runner deregisters immediately upon finishing its job.
  // Confirm absence via both exact runner lookup and full paginated inventory
  // after a grace period, then record a distinct non-webhook reconciledCompletion.
  async function reconcileAbsentRunnerCompletion(request) {
    if (!requestShape(request)) return result('invalid_request');
    try {
      const state = await readState(request.key);
      const entry = state.entry, job = state.job;
      if (!same(entry, request) || entry.state !== 'active') return result('allocation_not_active');
      if (completed(state)) return result('already_completed');
      if (entry.associationConflict || job?.associationConflict || job?.actualCompletion)
        return result('completion_conflict_or_present');
      const receipt = knownReceipt(state);
      const actual = entry.actualJob;
      if (!receipt || !actual || actual.state !== 'running' || actual.verifiedWebhook !== true)
        return result('missing_running_actual_job');
      const actualMirror = typeof job.actualJob === 'string' ? JSON.parse(job.actualJob) : null;
      if (!isDeepStrictEqual(actual, actualMirror) || !canonicalActual(actual, issuedBinding(entry, job)))
        return result('actual_job_invalid');
      const repo = repoTarget(state);
      if (!repo || typeof actual.repositoryOwner !== 'string' || typeof actual.repositoryName !== 'string' ||
          actual.repositoryOwner.toLowerCase() !== repo.repositoryOwner.toLowerCase() ||
          actual.repositoryName.toLowerCase() !== repo.repositoryName.toLowerCase())
        return result('repository_target_unknown');
      const now = clock();
      if (!Number.isSafeInteger(now) || now - actual.observedAtMs < absentRunnerGraceMs)
        return result('absent_runner_grace_pending');
      const lookup = await runnerAdapter.inspectOwnedRunner({
        runnerId: receipt.runnerId, expectedName: receipt.runnerName,
        expectedLabels: receipt.labels, ...(allowedRepositories ? repo : {})});
      if (lookup?.status !== 'absent') return result('runner_still_present_or_unknown');
      const rows = await inventory(repo);
      if (rows.some(r => r.id === receipt.runnerId || r.name === receipt.runnerName) ||
          expectedRunnerConflict(rows, entry, receipt, state.entries, request.key))
        return result('runner_still_present_or_ambiguous');
      const bound = binding(request.key, entry, receipt);
      const record = {version: 1, reason: 'ephemeral_runner_absent_after_in_progress',
        binding: bound, actualJobKey: actual.key, actualJobId: actual.jobId, observedAtMs: now};
      return await firestore.runTransaction(async tx => {
        const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
        const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = jobSnap.data();
        const currentState = {key: request.key, entry: current, job: currentJob};
        if (!same(current, entry) || current.state !== 'active' ||
            current.associationConflict || currentJob?.associationConflict ||
            currentJob?.actualCompletion || current.reconciledCompletion || currentJob?.reconciledCompletion ||
            !isDeepStrictEqual(current.actualJob, actual) ||
            !isDeepStrictEqual(knownReceipt(currentState), receipt)) return result('allocation_changed');
        entries[request.key] = {...current, reconciledCompletion: record};
        tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
        tx.set(jobRef(request.key), {reconciledCompletion: JSON.stringify(record)}, {merge: true});
        return {status: 'reconciled', reason: 'ephemeral_runner_absent_after_in_progress'};
      });
    } catch (_) {
      return result('reconciliation_verification_failed');
    }
  }
  // An unissued bootstrap claim whose mint succeeded (mintOutcome='observed')
  // can strand a live VM forever if /bootstrap fails before marking state='issued'.
  // Once expired (or demand-closed past releaseBeforeMs), confirm the exact runner
  // is not busy, deregister it, delete the VM if it is the last slot, and archive.
  async function retireExpiredClaimed(request) {
    if (!requestShape(request) || typeof request.claimId !== 'string') return result('invalid_request');
    if (approvedQuiescence !== true) return result('claimed_quiescence_unapproved');
    try {
      const now = clock();
      if (!Number.isSafeInteger(now) || now < 0) return result('claimed_clock_invalid');
      const unmintedRunnerConflict = (rows, entry, entries, key) => {
        const allowedNames = allowedSiblingRunners(entries, key, entry);
        const expectedName = typeof entry.runnerName === 'string' && entry.runnerName ? entry.runnerName : entry.name;
        return rows.some(r => r.name === expectedName || r.name === entry.name ||
          (r.name.startsWith(entry.name + '-') && !allowedNames.has(r.name)));
      };
      const eligible = (e, j) => {
        if (!e || !j || !['active', 'retiring', 'unknown'].includes(e.state) ||
            e.bootstrap?.state !== 'claimed' ||
            e.runnerIdentity || e.actualJob || e.actualCompletion || e.associationConflict ||
            j.actualJob || j.actualCompletion || j.associationConflict) return null;
        const expired = Number.isSafeInteger(e.bootstrapExpiresAtMs) && e.bootstrapExpiresAtMs <= now;
        const demandClosed = e.demandDone === true || j.done === true || Boolean(j.executedBy);
        if (e.bootstrap?.mintOutcome === undefined) {
          if (e.bootstrap.claimId !== request.claimId || e.bootstrap.runnerId !== undefined || !expired) return null;
          return {receipt: null, unminted: true, expired, demandClosed};
        }
        if (e.bootstrap?.mintOutcome !== 'observed') return null;
        const receipt = knownReceipt({key: request.key, entry: e, job: j}, {allowClaimed: true});
        if (!receipt || receipt.claimId !== request.claimId) return null;
        const releaseElapsed = Number.isSafeInteger(e.bootstrap.releaseBeforeMs) && e.bootstrap.releaseBeforeMs <= now;
        if (!expired && !(demandClosed && releaseElapsed)) return null;
        return {receipt, unminted: false, expired, demandClosed};
      };
      const state = await readState(request.key);
      const entry = state.entry;
      if (!same(entry, request)) return result('claimed_allocation_changed');
      const first = eligible(entry, state.job);
      if (!first) return result('claimed_slot_still_eligible');
      const receipt = first.receipt;
      const repo = repoTarget(state);
      if (!repo) return result('repository_target_unknown');
      const siblings = siblingSlots(state.entries, request.key, entry);
      const sharedVmHasSiblings = siblings.length > 0;
      const initial = await inspectVm(entry);
      if (!initial.absent && !ownedVm(initial.vm, entry, request.key, ['RUNNING', 'STOPPING', 'TERMINATED'], repo))
        return result('claimed_instance_mismatch');
      const rows = await inventory(repo);
      if (first.unminted ? unmintedRunnerConflict(rows, entry, state.entries, request.key)
          : expectedRunnerConflict(rows, entry, receipt, state.entries, request.key))
        return result('claimed_runner_ambiguous_or_busy');
      const exact = receipt ? rows.find(r => r.id === receipt.runnerId) : null;
      if (exact && !labelsMatch(exact, receipt)) return result('claimed_runner_labels_changed');
      const fenced = await firestore.runTransaction(async tx => {
        const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
        const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = jobSnap.data();
        if (!same(current, entry) || !eligible(current, currentJob)) return false;
        if (current.state !== 'retiring') {
          entries[request.key] = {...current, state: 'retiring'};
          tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
        }
        return true;
      });
      if (!fenced) return result('claimed_allocation_changed');
      if (!first.unminted) {
        const deregistration = await runnerAdapter.deregisterOwnedRunner({
          runnerId: receipt.runnerId, expectedName: receipt.runnerName, expectedLabels: receipt.labels,
          ...(allowedRepositories ? repo : {})});
        if (deregistration?.status !== 'absent') return result('claimed_runner_absence_unconfirmed');
      }
      const after = await inventory(repo);
      if (first.unminted ? unmintedRunnerConflict(after, entry, state.entries, request.key)
          : registrationRemains(after, entry, {id: receipt.runnerId, name: receipt.runnerName}, state.entries, request.key))
        return result('claimed_registration_remains');
      const currentState = await readState(request.key);
      if (!same(currentState.entry, entry) || !eligible(currentState.entry, currentState.job))
        return result('claimed_allocation_changed');
      const txHasSiblings = siblingSlots(currentState.entries, request.key, currentState.entry).length > 0;
      if (sharedVmHasSiblings && !txHasSiblings) return result('claimed_allocation_changed');
      if (!txHasSiblings && !initial.absent) {
        const fresh = await inspectVm(entry);
        if (!fresh.absent) {
          if (!ownedVm(fresh.vm, entry, request.key, ['RUNNING', 'STOPPING', 'TERMINATED'], repo))
            return result('claimed_instance_mismatch');
          await compute.delete({project: projectId, zone: entry.zone, instance: entry.name});
        }
        if (!(await inspectVm(entry)).absent) return result('claimed_delete_in_progress');
        const postRows = await inventory(repo);
        if (first.unminted ? unmintedRunnerConflict(postRows, entry, currentState.entries, request.key)
            : registrationRemains(postRows, entry, {id: receipt.runnerId, name: receipt.runnerName}, currentState.entries, request.key))
          return result('claimed_registration_remains');
      }
      return firestore.runTransaction(async tx => {
        const [pool, jobSnap] = await Promise.all([tx.get(poolRef), tx.get(jobRef(request.key))]);
        const data = pool.data(), entries = entriesFrom(data), current = entries[request.key], currentJob = jobSnap.data();
        const finalCheck = current?.state === 'retiring' ? eligible(current, currentJob) : null;
        if (!same(current, entry) || !finalCheck) return result('claimed_allocation_changed');
        const finalSiblings = siblingSlots(entries, request.key, current);
        if (finalSiblings.length > 0 !== txHasSiblings) return result('claimed_allocation_changed');
        const history = currentJob.bootstrapHistory ? JSON.parse(currentJob.bootstrapHistory) : [];
        if (!Array.isArray(history) || history.length >= 100 || typeof currentJob.bootstrap !== 'string' || !currentJob.bootstrap)
          return result('bootstrap_archive_unavailable');
        history.push({instanceId: current.instanceId, instanceCreationTimestamp: current.instanceCreationTimestamp,
          reservationToken: current.token, bootstrap: JSON.parse(currentJob.bootstrap), archivedAtMs: now});
        const terminalJob = {...currentJob, bootstrapHistory: JSON.stringify(history)};
        delete terminalJob.bootstrap;
        terminalJob.cleanup = JSON.stringify({
          state: txHasSiblings ? 'slot_retired' : 'retired',
          mode: 'expired_claimed',
          runnerAbsent: true,
          instanceAbsent: !txHasSiblings || initial.absent,
          ...(txHasSiblings ? {sharedVmRetained: true, slotIndex: current.slotIndex} : {}),
          reason: finalCheck.demandClosed ? 'claimed_demand_done' : 'claimed_bootstrap_expired',
          ...(current.profileName ? {profileName: current.profileName} : {}),
          allocation: current,
          retiredAtMs: now,
        });
        terminalJob.state = terminalJob.done ? 'completed' : terminalJob.executedBy ? 'associated' : 'waiting';
        if (txHasSiblings && Number.isSafeInteger(current.slotIndex)) {
          for (const [sibKey, sibEntry] of finalSiblings) {
            const consumed = new Set(Array.isArray(sibEntry.consumedSlotIndices) ? sibEntry.consumedSlotIndices : []);
            if (Array.isArray(current.consumedSlotIndices)) {
              for (const idx of current.consumedSlotIndices) consumed.add(idx);
            }
            consumed.add(current.slotIndex);
            entries[sibKey] = {...sibEntry, consumedSlotIndices: [...consumed].sort((a, b) => a - b)};
          }
        }
        delete entries[request.key];
        tx.set(poolRef, {...data, entries: JSON.stringify(entries)});
        tx.set(jobRef(request.key), terminalJob);
        return txHasSiblings ? {status: 'slot_retired', mode: 'expired_claimed', sharedVmRetained: true} :
          {status: 'retired', mode: 'expired_claimed'};
      });
    } catch (_) {
      return result('claimed_verification_failed');
    }
  }
  return {retireAllocation, retireUnbootstrapped, retireExpiredClaimed, inventory, requestDrain, prepareStop, reconcileOrphan,
    reconcileAbsentRunnerCompletion};
}
module.exports = {createRetirementController};
