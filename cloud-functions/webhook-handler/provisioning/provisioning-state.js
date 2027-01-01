const crypto = require("node:crypto");
const { identity, slotRunnerName } = require("../admission/job-identity");
const {
  isAbortedError,
  createRepositoryScope,
  DEFAULT_PROFILE_NAME,
  normalizeProfileName,
} = require("../../shared-domain/allocation-domain");

// Only a local caller that has not invoked the build API may construct this.
// Service/RPC errors after submission retain their existing ambiguity rules.
class BuildNotSubmitted extends Error {
  constructor(cause) {
    super('Build submission was not attempted', {cause});
    this.code = cause.code;
  }
}

function readPool(doc) {
  if (!doc.exists) return {};
  const entries = JSON.parse(doc.data().entries);
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("Invalid provisioning pool");
  return entries;
}
// Independently authored receipt archive; only call after authoritative VM absence.
function archiveBootstrap(job, entry) {
  const pending = job.pendingCleanup ? JSON.parse(job.pendingCleanup) : [];
  if (!Array.isArray(pending) || pending.length >= 100) throw new Error("Allocation audit archive unavailable");
  // Full old ownership/incarnation/build/bootstrap/runner record survives slot release.
  // This is evidence for a future orphan-retirement path, not proof it ran.
  pending.push({allocation: JSON.parse(JSON.stringify(entry)), archivedAtMs: Date.now()});
  job.pendingCleanup = JSON.stringify(pending);
  if (!job.bootstrap) return;
  const bootstrap = JSON.parse(job.bootstrap);
  const history = job.bootstrapHistory ? JSON.parse(job.bootstrapHistory) : [];
  if (!Array.isArray(history) || history.length >= 100 || !bootstrap || typeof bootstrap !== "object") throw new Error("Bootstrap audit archive unavailable");
  history.push({instanceId: entry.instanceId || null, instanceCreationTimestamp: entry.instanceCreationTimestamp || null,
    reservationToken: entry.token, bootstrap, archivedAtMs: Date.now()});
  job.bootstrapHistory = JSON.stringify(history);
  delete job.bootstrap;
}
function resolveTenantAffinity(event, repoScope) {
  const repoOwner = typeof event?.repo_owner === "string" && event.repo_owner ? event.repo_owner : undefined;
  const repoName = typeof event?.repo_name === "string" && event.repo_name ? event.repo_name : undefined;
  const scoped = repoScope && repoOwner && repoName ? repoScope.find(repoOwner, repoName) : null;
  return {
    repoOwner,
    repoName,
    repositoryId: scoped?.repositoryId ?? (Number.isSafeInteger(event?.repo_id) ? event.repo_id : undefined),
    appId: scoped?.appId,
    installationId: scoped?.installationId,
  };
}
function entryMatchesTenant(entry, target, strictMultiRepo) {
  if (!target || !target.repoOwner || !target.repoName) return false;
  if (typeof entry.repoOwner === "string" && typeof entry.repoName === "string") {
    if (entry.repoOwner.toLowerCase() !== target.repoOwner.toLowerCase() ||
        entry.repoName.toLowerCase() !== target.repoName.toLowerCase()) return false;
  } else if (strictMultiRepo || entry.repoOwner !== undefined || entry.repoName !== undefined) {
    return false;
  }
  for (const field of ["repositoryId", "appId", "installationId"]) {
    if (target[field] !== undefined) {
      if (entry[field] !== undefined) {
        if (entry[field] !== target[field]) return false;
      } else if (strictMultiRepo) {
        return false;
      }
    } else if (entry[field] !== undefined) {
      return false;
    }
  }
  return true;
}
function entryProfileName(entry) {
  return normalizeProfileName(entry?.profileName);
}
function entryMatchesProfile(entry, targetProfile, strictMultiProfile = false) {
  const expectedName = normalizeProfileName(targetProfile?.name);
  const actualName = entryProfileName(entry);
  if (!expectedName || !actualName || actualName !== expectedName) return false;
  const expectedTemplate = targetProfile?.instanceTemplateName;
  if (expectedTemplate) {
    if (entry.instanceTemplateName !== undefined) {
      return entry.instanceTemplateName === expectedTemplate;
    }
    return expectedName === DEFAULT_PROFILE_NAME && !strictMultiProfile;
  }
  return entry.instanceTemplateName === undefined;
}
function findWarmStandbySlot(entries, live, runnersPerVm, tenant, targetProfile, strictMultiProfile = false, expectedConfig = null) {
  if (!tenant || tenant.repositoryId === undefined || tenant.installationId === undefined) return null;
  const expectedProfile = normalizeProfileName(targetProfile?.name);
  const expectedTemplate = targetProfile?.instanceTemplateName;
  if (!expectedProfile || !expectedTemplate) return null;
  const groups = new Map();
  for (const [entryKey, entry] of Object.entries(entries)) {
    const vmKey = `${entry.zone}/${entry.name}`;
    if (!groups.has(vmKey)) groups.set(vmKey, []);
    groups.get(vmKey).push([entryKey, entry]);
  }
  const sortedKeys = [...groups.keys()].sort();
  for (const vmKey of sortedKeys) {
    const liveInfo = live.get(vmKey);
    if (!liveInfo) continue;
    const rows = groups.get(vmKey);
    // Strict 5-tuple isolation: (repositoryId, installationId, profileName, instanceTemplateName, warmStandby: true)
    if (rows.some(([entryKey, e]) =>
        e.warmStandby !== true ||
        typeof e.warmAnchorId !== 'string' || !/^[a-f0-9]{64}$/.test(e.warmAnchorId) ||
        (e.warmAnchor === true && e.warmAnchorId !== entryKey) ||
        typeof e.name !== 'string' || !e.name.startsWith('warm-') ||
        e.repositoryId !== tenant.repositoryId ||
        e.installationId !== tenant.installationId ||
        e.runnersPerVm !== runnersPerVm ||
        ['submitting', 'pending', 'retiring', 'orphaned', 'unknown'].includes(e.state) ||
        e.associationConflict || e.providerStop ||
        !entryMatchesProfile(e, targetProfile, strictMultiProfile))) {
      continue;
    }
    const anchorRow = rows.find(([, e]) =>
      (e.warmAnchor === true ? e.state === 'warm_idle' : e.state === 'active') &&
      typeof e.instanceId === 'string' && e.instanceId &&
      typeof e.instanceCreationTimestamp === 'string' && e.instanceCreationTimestamp);
    if (!anchorRow) continue;
    const [anchorKey, anchor] = anchorRow;
    if (expectedConfig && (
        anchor.project !== expectedConfig.project ||
        anchor.brokerUrl !== expectedConfig.brokerUrl ||
        anchor.workerServiceAccountEmail !== expectedConfig.workerServiceAccountEmail ||
        anchor.workerServiceAccountUniqueId !== expectedConfig.workerServiceAccountUniqueId)) {
      continue;
    }
    if (!liveInfo.id || liveInfo.id !== anchor.instanceId ||
        !liveInfo.creationTimestamp || liveInfo.creationTimestamp !== anchor.instanceCreationTimestamp ||
        (liveInfo.status !== null && liveInfo.status !== 'RUNNING')) continue;
    const used = new Set();
    for (const [, e] of rows) {
      if (e.warmAnchor !== true && Number.isSafeInteger(e.slotIndex)) used.add(e.slotIndex);
      if (Array.isArray(e.consumedSlotIndices)) {
        for (const idx of e.consumedSlotIndices) if (Number.isSafeInteger(idx)) used.add(idx);
      }
    }
    for (let slotIndex = 0; slotIndex < runnersPerVm; slotIndex++) {
      if (!used.has(slotIndex)) {
        const consumedSlotIndices = [...used]
          .filter(idx => !rows.some(([, e]) => e.warmAnchor !== true && e.slotIndex === idx))
          .sort((a, b) => a - b);
        const removeAnchorKey = anchor.warmAnchor === true ? anchorKey : null;
        return { anchorKey, anchor, slotIndex, consumedSlotIndices, removeAnchorKey };
      }
    }
  }
  return null;
}
function findReusableVmSlot(entries, live, runnersPerVm, now, target, strictMultiRepo = false, targetProfile = null, strictMultiProfile = false) {
  const groups = new Map();
  for (const [entryKey, entry] of Object.entries(entries)) {
    const vmKey = `${entry.zone}/${entry.name}`;
    if (!groups.has(vmKey)) groups.set(vmKey, []);
    groups.get(vmKey).push([entryKey, entry]);
  }
  const sortedKeys = [...groups.keys()].sort();
  for (const vmKey of sortedKeys) {
    const liveInfo = live.get(vmKey);
    if (!liveInfo) continue;
    const rows = groups.get(vmKey);
    if (rows.some(([, e]) => e.warmStandby === true || e.runnersPerVm !== runnersPerVm ||
        ["submitting", "retiring", "orphaned", "unknown"].includes(e.state) ||
        e.associationConflict || e.providerStop ||
        (!e.runnerIdentity && !e.bootstrap &&
          (!Number.isSafeInteger(e.bootstrapExpiresAtMs) || e.bootstrapExpiresAtMs <= now)))) continue;
    const anchorRow = rows.find(([, e]) => e.state === "active" &&
      typeof e.instanceId === "string" && e.instanceId &&
      typeof e.instanceCreationTimestamp === "string" && e.instanceCreationTimestamp);
    if (!anchorRow) continue;
    const [anchorKey, anchor] = anchorRow;
    // Never share a warm multi-runner VM across distinct repositories, installations, profiles, or templates.
    if (!entryMatchesTenant(anchor, target, strictMultiRepo) ||
        rows.some(([, e]) => !entryMatchesTenant(e, target, strictMultiRepo))) {
      continue;
    }
    if (!entryMatchesProfile(anchor, targetProfile, strictMultiProfile) ||
        rows.some(([, e]) => !entryMatchesProfile(e, targetProfile, strictMultiProfile))) {
      continue;
    }
    if (!liveInfo.id || liveInfo.id !== anchor.instanceId ||
        !liveInfo.creationTimestamp || liveInfo.creationTimestamp !== anchor.instanceCreationTimestamp ||
        (liveInfo.status !== null && liveInfo.status !== "RUNNING")) continue;
    const used = new Set();
    for (const [, e] of rows) {
      if (Number.isSafeInteger(e.slotIndex)) used.add(e.slotIndex);
      if (Array.isArray(e.consumedSlotIndices)) {
        for (const idx of e.consumedSlotIndices) if (Number.isSafeInteger(idx)) used.add(idx);
      }
    }
    for (let slotIndex = 0; slotIndex < runnersPerVm; slotIndex++) {
      if (!used.has(slotIndex)) {
        return { anchorKey, anchor, slotIndex,
          consumedSlotIndices: [...used].filter(idx => !rows.some(([, e]) => e.slotIndex === idx)).sort((a, b) => a - b) };
      }
    }
  }
  return null;
}
function coordinator({ firestore, cloudBuild, compute, project, zone, limit, runnersPerVm = 1, createBuild,
  recovery, workerServiceAccountEmail, workerServiceAccountUniqueId,
  allowedRepositories, runnerProfiles = [], instanceTemplateName, resolveProfile = null,
  brokerUrl, bootstrapTTLms = 600000, clock = Date.now, recoveryBatchSize = 20,
  maxTransactionRetries = 4, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  logger = entry => console.log(JSON.stringify(entry)) }) {
  if (!Number.isSafeInteger(runnersPerVm) || runnersPerVm < 1 || runnersPerVm > 16) throw new Error("Invalid runners per VM");
  if (!Number.isSafeInteger(maxTransactionRetries) || maxTransactionRetries < 0 || maxTransactionRetries > 10)
    throw new Error("Invalid transaction retry limit");
  if (typeof sleep !== "function") throw new Error("Invalid sleep function");
  const hasProfiles = Array.isArray(runnerProfiles) && runnerProfiles.length > 0;
  const repoScope = allowedRepositories ? createRepositoryScope(allowedRepositories) : null;
  const isMultiRepo = Boolean(repoScope && repoScope.entries.length > 1);
  const isAborted = isAbortedError;
  async function runTransactionWithRetry(fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await firestore.runTransaction(fn);
      } catch (err) {
        if (!isAborted(err) || attempt >= maxTransactionRetries) throw err;
        await sleep(25 * (attempt + 1) + crypto.randomInt(0, 26));
      }
    }
  }
  const pool = firestore.collection("provisioning_pools").doc("global");
  const jobRef = key => firestore.collection("job_provisioning").doc(key);
  const cursor = firestore.collection('provisioning_cursors').doc('incarnation');
  async function inventory() {
    const instances = new Map();
    for await (const [scopeName, scope] of compute.aggregatedListAsync({ project, filter: "labels.purpose = github-runner" })) {
      if ((scope.instances || []).length && !scopeName.startsWith("zones/")) throw new Error("Invalid VM zone inventory");
      for (const instance of scope.instances || []) {
        const rawPoolLabel = instance.labels?.["worker-pool"];
        const workerPool = rawPoolLabel === undefined ? undefined : normalizeProfileName(rawPoolLabel);
        instances.set(`${scopeName.slice(6)}/${instance.name}`, {
          id: instance.id ? String(instance.id) : null,
          creationTimestamp: typeof instance.creationTimestamp === "string" && instance.creationTimestamp ? instance.creationTimestamp : null,
          status: typeof instance.status === "string" ? instance.status : null,
          workerPool,
        });
      }
      if (scope.warning && scope.warning.code !== "NO_RESULTS_ON_PAGE") throw new Error("Incomplete VM inventory");
    }
    return instances;
  }
  async function transition(key, entry, state) {
    await firestore.runTransaction(async tx => {
      const entries = readPool(await tx.get(pool));
      const doc = await tx.get(jobRef(key));
      const job = doc.exists ? doc.data() : {};
      if (entries[key]?.token !== entry.token || entries[key]?.state !== entry.state) return;
      if (state === "released") {
        archiveBootstrap(job, entries[key]);
        delete entries[key];
        tx.set(jobRef(key), { ...job, state: job.done ? "completed" : "waiting" });
      } else entries[key] = { ...entries[key], state };
      tx.set(pool, { entries: JSON.stringify(entries) });
    });
  }
  async function reconcile() {
    // Filtered inventory is useful for capacity admission, not proof of absence.
    // Only the exact-GET ownership-bound recovery component may release slots.
    if (!recovery) return {status: 'preserved', reason: 'recovery_unwired'};
    if (!Number.isSafeInteger(recoveryBatchSize) || recoveryBatchSize < 1 || recoveryBatchSize > 100)
      throw new Error('Invalid recovery batch');
    const keys = await firestore.runTransaction(async tx => {
      const [poolDoc, cursorDoc] = await Promise.all([tx.get(pool), tx.get(cursor)]);
      const all = Object.keys(readPool(poolDoc)).sort();
      const after = cursorDoc.exists ? cursorDoc.data().after : '';
      if (typeof after !== 'string') throw new Error('Invalid recovery cursor');
      const ordered = [...all.filter(key => key > after), ...all.filter(key => key <= after)];
      const batch = ordered.slice(0, recoveryBatchSize);
      if (batch.length) tx.set(cursor, {after: batch[batch.length - 1]});
      return batch;
    });
    const outcomes = [];
    for (const key of keys) {
      try {
        const outcome = await recovery.hydrateAllocation(key);
        outcomes.push(outcome.status === 'absent' ? await recovery.recoverAbsentAllocation(key) : outcome);
      } catch (_) {
        // One unqualified provider observation cannot starve every other entry.
        outcomes.push({status: 'preserved', reason: 'recovery_observation_failed'});
      }
    }
    return {status: 'reconciled', outcomes};
  }
  async function complete(event) {
    const {key} = identity(event);
    await runTransactionWithRetry(async tx => {
      const entries = readPool(await tx.get(pool));
      const doc = await tx.get(jobRef(key));
      const job = { ...(doc.exists ? doc.data() : {}), done: true, state: "completed" };
      const expectedRunner = entries[key]?.runnerIdentity;
      if (event.verifiedWebhook === true && expectedRunner &&
          String(event.runner_id) === String(expectedRunner.id) && event.runner_name === expectedRunner.name) {
        job.completion = JSON.stringify({verifiedWebhook: true,
          runnerId: String(event.runner_id), runnerName: event.runner_name,
          jobId: String(event.job_id), runId: String(event.run_id),
          runAttempt: String(event.run_attempt || "1"),
          repositoryOwner: event.repo_owner, repositoryName: event.repo_name});
      }
      tx.set(jobRef(key), job);
      // Keep any pending/active VM charged until its absence is proved.
      if (entries[key]) entries[key].demandDone = true;
      tx.set(pool, { entries: JSON.stringify(entries) });
    });
  }
  async function provision(event) {
    const allocation = identity(event);
    const targetProfile = hasProfiles && typeof resolveProfile === "function"
      ? resolveProfile(event)
      : { name: DEFAULT_PROFILE_NAME, instanceTemplateName, maxRunnerVms: limit, runnersPerVm, zones: [zone] };
    if (!targetProfile) return "denied";
    const profileName = normalizeProfileName(targetProfile.name) || DEFAULT_PROFILE_NAME;
    const profileTemplate = targetProfile.instanceTemplateName;
    const profileLimit = targetProfile.maxRunnerVms ?? limit;
    const profileRunnersPerVm = targetProfile.runnersPerVm ?? runnersPerVm;
    const profileZone = (Array.isArray(targetProfile.zones) && targetProfile.zones[0]) || zone;
    const profileFields = hasProfiles
      ? { profileName, ...(profileTemplate ? { instanceTemplateName: profileTemplate } : {}) }
      : {};
    await reconcile();
    const live = await inventory();
    const token = crypto.randomUUID();
    const result = await runTransactionWithRetry(async tx => {
      const entries = readPool(await tx.get(pool));
      const doc = await tx.get(jobRef(allocation.key));
      const job = doc.exists ? doc.data() : {};
      if (job.done) return "completed";
      // Actual dispatch may be on another reserved allocation. A delayed queued
      // delivery must not create an additional VM for that already assigned job.
      if (job.executedBy) return "associated";
      const prior = entries[allocation.key];
      if (prior) return prior.state;
      if (job.bootstrap) throw new Error("Unarchived bootstrap receipt blocks new reservation");
      const now = clock();
      if (!Number.isSafeInteger(now) || !Number.isSafeInteger(bootstrapTTLms) ||
          bootstrapTTLms < 1 || bootstrapTTLms > 900000 || !workerServiceAccountEmail ||
          !workerServiceAccountUniqueId || !brokerUrl) throw new Error('Invalid reservation profile');
      const demand = { ...job, done: false, event: JSON.stringify(event) };
      const tenant = resolveTenantAffinity(event, repoScope);
      const tenantFields = {
        ...(tenant.repoOwner && tenant.repoName ? { repoOwner: tenant.repoOwner, repoName: tenant.repoName } : {}),
        ...(tenant.repositoryId !== undefined ? { repositoryId: tenant.repositoryId } : {}),
        ...(tenant.appId !== undefined ? { appId: tenant.appId } : {}),
        ...(tenant.installationId !== undefined ? { installationId: tenant.installationId } : {}),
      };
      const warmSlot = findWarmStandbySlot(
        entries, live, profileRunnersPerVm, tenant,
        targetProfile, hasProfiles,
        { project, brokerUrl, workerServiceAccountEmail, workerServiceAccountUniqueId }
      );
      if (warmSlot) {
        const { anchor, slotIndex, consumedSlotIndices, removeAnchorKey } = warmSlot;
        const runnerName = slotRunnerName(anchor.name, slotIndex, profileRunnersPerVm);
        if (removeAnchorKey) delete entries[removeAnchorKey];
        entries[allocation.key] = {
          name: anchor.name,
          vmName: anchor.name,
          warmStandby: true,
          warmAnchorId: anchor.warmAnchorId,
          hostAllocationKey: anchor.warmAnchorId,
          ...tenantFields,
          profileName,
          instanceTemplateName: profileTemplate,
          slotIndex,
          runnersPerVm: profileRunnersPerVm,
          runnerName,
          reusedVm: !removeAnchorKey && slotIndex > 0,
          ...(consumedSlotIndices.length ? { consumedSlotIndices } : {}),
          token,
          state: "active",
          zone: anchor.zone,
          project,
          instanceId: anchor.instanceId,
          instanceCreationTimestamp: anchor.instanceCreationTimestamp,
          workerServiceAccountEmail,
          workerServiceAccountUniqueId,
          brokerUrl,
          bootstrapExpiresAtMs: now + bootstrapTTLms,
          creationStarted: true,
        };
        tx.set(pool, { entries: JSON.stringify(entries) });
        tx.set(jobRef(allocation.key), { ...demand, state: "active" });
        return {
          status: "active",
          telemetry: {
            event: "warm_slot_hit_count",
            profileName,
            zone: anchor.zone,
            vmName: anchor.name,
            slotIndex,
            runnersPerVm: profileRunnersPerVm,
          },
        };
      }
      if (profileRunnersPerVm > 1) {
        const reusable = findReusableVmSlot(
          entries, live, profileRunnersPerVm, now, tenant, isMultiRepo,
          hasProfiles ? targetProfile : null, hasProfiles
        );
        if (reusable) {
          const { anchorKey, anchor, slotIndex, consumedSlotIndices } = reusable;
          const runnerName = slotRunnerName(anchor.name, slotIndex, profileRunnersPerVm);
          entries[allocation.key] = { name: anchor.name, vmName: anchor.name,
            hostAllocationKey: anchor.hostAllocationKey || anchorKey,
            ...tenantFields,
            ...profileFields,
            slotIndex, runnersPerVm: profileRunnersPerVm, runnerName, reusedVm: true,
            ...(consumedSlotIndices.length ? { consumedSlotIndices } : {}),
            token, state: "active", zone: anchor.zone, project,
            instanceId: anchor.instanceId,
            instanceCreationTimestamp: anchor.instanceCreationTimestamp,
            workerServiceAccountEmail, workerServiceAccountUniqueId,
            brokerUrl, bootstrapExpiresAtMs: now + bootstrapTTLms, creationStarted: true };
          // All pool entries live in the single provisioning_pools/global document;
          // Firestore optimistic concurrency serializes concurrent provision() calls
          // and retries observe every committed sibling slotIndex.
          tx.set(pool, { entries: JSON.stringify(entries) });
          tx.set(jobRef(allocation.key), { ...demand, state: "active" });
          return "active";
        }
      }
      // Count undetermined/invalid profile identities conservatively against every
      // profile so malformed or unlabeled worker-pool instances cannot under-count capacity.
      const effectiveEntryProfile = (e) => {
        const p = entryProfileName(e);
        if (!p) return null;
        if (e?.profileName === undefined && e?.instanceTemplateName !== undefined) return null;
        if (p !== DEFAULT_PROFILE_NAME && (typeof e?.instanceTemplateName !== "string" || !e.instanceTemplateName)) return null;
        return p;
      };
      const vmProfilesFromEntries = new Map();
      if (hasProfiles) {
        for (const e of Object.values(entries)) {
          const vmKey = `${e.zone}/${e.name}`;
          const ep = effectiveEntryProfile(e);
          if (!vmProfilesFromEntries.has(vmKey)) vmProfilesFromEntries.set(vmKey, new Set());
          vmProfilesFromEntries.get(vmKey).add(ep);
        }
      }
      const profileLiveKeys = hasProfiles
        ? [...live.entries()]
            .filter(([vmKey, info]) => {
              if (typeof info.workerPool === "string") return info.workerPool === profileName;
              if (info.workerPool === null) return true;
              // Missing worker-pool label: charge tracked VM's known profile if unambiguous;
              // otherwise charge every profile conservatively.
              const tracked = vmProfilesFromEntries.get(vmKey);
              if (tracked && tracked.size === 1) {
                const [onlyProfile] = tracked;
                return onlyProfile === null || onlyProfile === profileName;
              }
              return true;
            })
            .map(([k]) => k)
        : [...live.keys()];
      const profileEntryKeys = hasProfiles
        ? Object.values(entries)
            .filter(e => {
              const p = effectiveEntryProfile(e);
              return p === null || p === profileName;
            })
            .map(e => `${e.zone}/${e.name}`)
        : Object.values(entries).map(e => `${e.zone}/${e.name}`);
      const charged = new Set([...profileLiveKeys, ...profileEntryKeys]);
      if (charged.size >= profileLimit) {
        tx.set(jobRef(allocation.key), { ...demand, state: "waiting" });
        return "capacity";
      }
      const slotFields = profileRunnersPerVm > 1 ? { vmName: allocation.name, hostAllocationKey: allocation.key,
        slotIndex: 0, runnersPerVm: profileRunnersPerVm, runnerName: slotRunnerName(allocation.name, 0, profileRunnersPerVm) } : {};
      entries[allocation.key] = { name: allocation.name, ...slotFields,
        ...tenantFields,
        ...profileFields,
        token, state: "submitting", zone: profileZone,
        project, workerServiceAccountEmail, workerServiceAccountUniqueId,
        brokerUrl, bootstrapExpiresAtMs: now + bootstrapTTLms, creationStarted: false };
      tx.set(pool, { entries: JSON.stringify(entries) });
      tx.set(jobRef(allocation.key), { ...demand, state: "pending" });
      return {
        status: "reserved",
        bootstrapExpiresAtMs: now + bootstrapTTLms,
        zone: profileZone,
        runnersPerVm: profileRunnersPerVm,
        ...(hasProfiles ? {
          profileName,
          ...(profileTemplate ? { instanceTemplateName: profileTemplate } : {}),
          ...(targetProfile.pilotWorkerMaxRuntimeSeconds !== undefined
            ? { pilotWorkerMaxRuntimeSeconds: targetProfile.pilotWorkerMaxRuntimeSeconds } : {}),
        } : {}),
      };
    });
    if (result && typeof result === "object" && result.telemetry && typeof logger === "function") {
      logger(result.telemetry);
    }
    const outcome = typeof result === "string" ? result : result.status;
    if (outcome !== "reserved") return outcome;
    if (typeof logger === "function") {
      logger({
        event: "cold_vm_boot_count",
        profileName: result.profileName || profileName,
        zone: result.zone,
        runnersPerVm: result.runnersPerVm,
      });
    }
    let operation;
    try {
      operation = await createBuild(event, allocation, token, {
        bootstrapExpiresAtMs: result.bootstrapExpiresAtMs,
        zone: result.zone,
        runnersPerVm: result.runnersPerVm,
        ...(result.profileName ? { profileName: result.profileName } : {}),
        ...(result.instanceTemplateName ? { instanceTemplateName: result.instanceTemplateName } : {}),
        ...(result.pilotWorkerMaxRuntimeSeconds !== undefined
          ? { pilotWorkerMaxRuntimeSeconds: result.pilotWorkerMaxRuntimeSeconds } : {}),
      });
    } catch (error) {
      // Only INVALID_ARGUMENT, PERMISSION_DENIED, RESOURCE_EXHAUSTED,
      // FAILED_PRECONDITION and UNAUTHENTICATED are definitive rejections here.
      // Other codes (including ALREADY_EXISTS, DEADLINE_EXCEEDED and INTERNAL),
      // missing build identity and persistence failures retain ambiguous acceptance.
      if (error instanceof BuildNotSubmitted || [3, 7, 8, 9, 16].includes(error.code)) await transition(allocation.key, { token, state: "submitting" }, "released");
      throw error;
    }
    // A persistence error after accepted submission is NOT a build rejection.
    // Retain the reservation even if the same numeric RPC code is returned.
    const buildId = operation.metadata?.build?.id;
    if (!buildId) throw new Error("Build accepted without durable build identity");
    await runTransactionWithRetry(async tx => {
      const entries = readPool(await tx.get(pool));
      if (entries[allocation.key]?.token !== token) throw new Error("Reservation ownership lost");
      const state = entries[allocation.key].state === "submitting" ? "pending" : entries[allocation.key].state;
      entries[allocation.key] = { ...entries[allocation.key], state, buildId };
      tx.set(pool, { entries: JSON.stringify(entries) });
    });
    return "pending";
  }
  return { provision, reconcile, complete };
}
module.exports = { identity, coordinator, readPool, BuildNotSubmitted };
