'use strict';
const crypto = require('node:crypto');
const {
  createRepositoryScope,
  DEFAULT_PROFILE_NAME,
  normalizeProfileName,
} = require('../../shared-domain/allocation-domain');
const { BuildNotSubmitted } = require('../provisioning/provisioning-state');

const WEEKDAY_MAP = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });
const DEFINITIVE_REJECTION_CODES = new Set([3, 7, 8, 9, 16]);
const GCE_NAME_RE = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;
const MAX_POOL_BYTES = 1048576;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveInt = value => {
  const num = typeof value === 'number' ? value : (typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : NaN);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
};

function parseCronField(field, min, max, isDow = false) {
  if (typeof field !== 'string' || !field) return null;
  const result = new Set();
  const normalize = val => (isDow && val === 7 ? 0 : val);
  for (const part of field.split(',')) {
    const match = /^(\*|[0-9]+)(?:-([0-9]+))?(?:\/([1-9][0-9]*))?$/.exec(part);
    if (!match) return null;
    const [, rawStart, rawEnd, rawStep] = match;
    const step = rawStep === undefined ? 1 : Number(rawStep);
    if (!Number.isSafeInteger(step) || step < 1) return null;
    let start;
    let end;
    if (rawStart === '*') {
      if (rawEnd !== undefined) return null;
      start = min;
      end = max;
    } else {
      start = Number(rawStart);
      end = rawEnd === undefined ? start : Number(rawEnd);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
      const upper = isDow ? 7 : max;
      if (start < min || start > upper || end < min || end > upper || end < start) return null;
    }
    for (let v = start; v <= end; v += step) {
      result.add(normalize(v));
    }
  }
  return result.size > 0 ? result : null;
}

function parseCronExpression(expr) {
  if (typeof expr !== 'string' || expr.length > 64) return null;
  const fields = expr.trim().split(' ');
  if (fields.length !== 5) return null;
  const minute = parseCronField(fields[0], 0, 59);
  const hour = parseCronField(fields[1], 0, 23);
  const dom = parseCronField(fields[2], 1, 31);
  const month = parseCronField(fields[3], 1, 12);
  const dow = parseCronField(fields[4], 0, 6, true);
  if (!minute || !hour || !dom || !month || !dow) return null;
  return { minute, hour, dom, month, dow };
}

function localWallClockParts(ms, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const map = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const dow = WEEKDAY_MAP[map.weekday];
  if (dow === undefined) throw new Error('WARM_TIMEZONE_INVALID');
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    dow,
  };
}

function mostRecentCronMatch(cron, nowParts) {
  const cursor = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day));
  const hoursDesc = [...cron.hour].sort((a, b) => b - a);
  const minsDesc = [...cron.minute].sort((a, b) => b - a);
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    const day = cursor.getUTCDate();
    const dow = cursor.getUTCDay();
    if (cron.month.has(month) && cron.dom.has(day) && cron.dow.has(dow)) {
      for (const hour of hoursDesc) {
        if (dayOffset === 0 && hour > nowParts.hour) continue;
        for (const minute of minsDesc) {
          if (dayOffset === 0 && hour === nowParts.hour && minute > nowParts.minute) continue;
          return (((year * 100 + month) * 100 + day) * 100 + hour) * 100 + minute;
        }
      }
    }
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return null;
}

function isInWarmWindow(nowMs, profile) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !object(profile)) return false;
  if (!Number.isSafeInteger(profile.minWarmVms) || profile.minWarmVms <= 0) return false;
  if (Number.isSafeInteger(profile.maxRunnerVms) && profile.minWarmVms > profile.maxRunnerVms) return false;
  const startExpr = profile.warmWindowCronStart;
  const endExpr = profile.warmWindowCronEnd;
  const hasStart = startExpr !== undefined && startExpr !== null && startExpr !== '';
  const hasEnd = endExpr !== undefined && endExpr !== null && endExpr !== '';
  if (!hasStart && !hasEnd) return true;
  if (!hasStart || !hasEnd) return false;
  const startCron = parseCronExpression(startExpr);
  const endCron = parseCronExpression(endExpr);
  if (!startCron || !endCron) return false;
  const timeZone = profile.warmWindowTimezone || 'UTC';
  let parts;
  try {
    parts = localWallClockParts(nowMs, timeZone);
  } catch (_) {
    return false;
  }
  const lastStart = mostRecentCronMatch(startCron, parts);
  const lastEnd = mostRecentCronMatch(endCron, parts);
  return lastStart !== null && (lastEnd === null || lastStart > lastEnd);
}

function buildWarmAnchorId({ repositoryId, installationId, profileName, instanceTemplateName, nowMs, nonce }) {
  return crypto.createHash('sha256')
    .update(`warm:${repositoryId}:${installationId}:${profileName}:${instanceTemplateName}:${nowMs}:${nonce}`, 'utf8')
    .digest('hex');
}

function buildWarmVmName(profileName, warmAnchorId) {
  if (typeof profileName !== 'string' || !/^[a-z](?:[a-z0-9-]{0,39}[a-z0-9])?$/.test(profileName) ||
      typeof warmAnchorId !== 'string' || !/^[a-f0-9]{64}$/.test(warmAnchorId)) {
    throw new Error('WARM_VM_NAME_INVALID');
  }
  const name = `warm-${profileName}-${warmAnchorId.slice(0, 16)}`;
  if (name.length > 63 || !GCE_NAME_RE.test(name)) {
    throw new Error('WARM_VM_NAME_INVALID');
  }
  return name;
}

function readPool(doc) {
  if (!doc || !doc.exists) return {};
  const data = doc.data();
  if (!object(data) || typeof data.entries !== 'string' || data.entries.length > MAX_POOL_BYTES) {
    throw new Error('WARM_POOL_STATE_INVALID');
  }
  const entries = JSON.parse(data.entries);
  if (!object(entries)) throw new Error('WARM_POOL_STATE_INVALID');
  return entries;
}

function validWarmInstanceMetadata(vm, entry, expectedConfig) {
  if (!object(vm) || !Array.isArray(vm.metadata?.items) || !object(expectedConfig)) return false;
  const items = vm.metadata.items;
  if (items.some(it => !it || typeof it.key !== 'string' || typeof it.value !== 'string') ||
      new Set(items.map(it => it.key)).size !== items.length) return false;
  const meta = Object.fromEntries(items.map(it => [it.key, it.value]));
  const expectedPool = normalizeProfileName(entry.profileName);
  const actualPool = meta['worker-pool'] || DEFAULT_PROFILE_NAME;
  const { project, brokerUrl: configuredBrokerUrl, workerServiceAccountEmail, workerServiceAccountUniqueId } = expectedConfig;
  if (typeof project !== 'string' || !project || entry.project !== project) return false;
  if (typeof configuredBrokerUrl !== 'string' || !/^https:\/\/[^\s?#]+$/.test(configuredBrokerUrl) ||
      entry.brokerUrl !== configuredBrokerUrl) {
    return false;
  }
  if (typeof workerServiceAccountEmail !== 'string' || !workerServiceAccountEmail ||
      entry.workerServiceAccountEmail !== workerServiceAccountEmail ||
      typeof workerServiceAccountUniqueId !== 'string' || !workerServiceAccountUniqueId ||
      entry.workerServiceAccountUniqueId !== workerServiceAccountUniqueId) {
    return false;
  }
  if (!Array.isArray(vm.serviceAccounts) || vm.serviceAccounts.length !== 1 ||
      vm.serviceAccounts[0]?.email !== workerServiceAccountEmail) {
    return false;
  }
  const zoneStr = typeof vm.zone === 'string' ? vm.zone : '';
  const zoneMatch = /(?:^|\/projects\/([^/]+)\/zones\/)([^/]+)$/.exec(zoneStr);
  if (!zoneMatch || (zoneMatch[1] !== undefined && zoneMatch[1] !== project) || zoneMatch[2] !== entry.zone) {
    return false;
  }
  const effectiveRunners = Number.isSafeInteger(entry.runnersPerVm) && entry.runnersPerVm >= 1 ? entry.runnersPerVm : 1;
  const expectedWorkerProfile = effectiveRunners === 1 ? 'trusted-private-one-job' : 'trusted-private-multi-runner';
  return vm.name === entry.name &&
    vm.labels?.purpose === 'github-runner' &&
    meta['warm-standby'] === 'true' &&
    meta['warm-anchor-id'] === entry.warmAnchorId &&
    meta['vm-id'] === entry.name &&
    meta['allocation-broker-url'] === configuredBrokerUrl &&
    meta['worker-profile'] === expectedWorkerProfile &&
    meta['runner-count'] === String(effectiveRunners) &&
    actualPool === expectedPool &&
    typeof meta['repo-owner'] === 'string' && meta['repo-owner'].toLowerCase() === String(entry.repoOwner).toLowerCase() &&
    typeof meta['repo-name'] === 'string' && meta['repo-name'].toLowerCase() === String(entry.repoName).toLowerCase();
}

function countWarmVmsWithFreeSlots(entries, { repositoryId, installationId, profileName, instanceTemplateName, runnersPerVm }) {
  const groups = new Map();
  for (const [, entry] of Object.entries(entries)) {
    if (!object(entry) || entry.warmStandby !== true ||
        entry.repositoryId !== repositoryId ||
        entry.installationId !== installationId ||
        normalizeProfileName(entry.profileName) !== profileName ||
        entry.instanceTemplateName !== instanceTemplateName ||
        entry.state === 'retiring' || entry.state === 'orphaned' || entry.state === 'unknown') {
      continue;
    }
    const vmKey = `${entry.zone}/${entry.name}`;
    if (!groups.has(vmKey)) groups.set(vmKey, []);
    groups.get(vmKey).push(entry);
  }
  let count = 0;
  for (const rows of groups.values()) {
    if (rows.some(e => e.warmAnchor === true && ['submitting', 'pending', 'warm_idle'].includes(e.state))) {
      count++;
      continue;
    }
    const used = new Set();
    for (const e of rows) {
      if (Number.isSafeInteger(e.slotIndex)) used.add(e.slotIndex);
      if (Array.isArray(e.consumedSlotIndices)) {
        for (const idx of e.consumedSlotIndices) if (Number.isSafeInteger(idx)) used.add(idx);
      }
    }
    if (used.size < runnersPerVm) count++;
  }
  return count;
}

function countProfileChargedVms(entries, liveKeysByProfile, profileName) {
  const charged = new Set(liveKeysByProfile.get(profileName) || []);
  for (const entry of Object.values(entries)) {
    if (!object(entry)) continue;
    const p = normalizeProfileName(entry.profileName);
    // Count invalid/undetermined profile identities conservatively against every
    // profile so malformed entries cannot under-count max_runner_vms capacity
    // (mirrors provisioning-state.js).
    if (!p || p === profileName) charged.add(`${entry.zone}/${entry.name}`);
  }
  return charged.size;
}

function hasJobSlotsOnVm(entries, targetEntry) {
  return Object.values(entries).some(other =>
    object(other) &&
    other.warmAnchor !== true &&
    other.zone === targetEntry.zone &&
    other.name === targetEntry.name
  );
}

function createWarmPoolReconciler({
  firestore,
  compute,
  createWarmVm,
  project,
  zone,
  allowedRepositories = [],
  runnerProfiles = [],
  workerServiceAccountEmail,
  workerServiceAccountUniqueId,
  brokerUrl,
  clock = Date.now,
  logger = entry => console.log(JSON.stringify(entry)),
  enabled = false,
  approvedQuiescence = false,
} = {}) {
  const poolRef = () => firestore.collection('provisioning_pools').doc('global');
  const warmProfiles = Array.isArray(runnerProfiles)
    ? runnerProfiles.filter(p => object(p) && Number.isSafeInteger(p.minWarmVms) && p.minWarmVms > 0)
    : [];
  const repoScope = allowedRepositories.length ? createRepositoryScope(allowedRepositories) : null;

  async function inspectVm(entry) {
    try {
      const [vm] = await compute.get({ project, zone: entry.zone, instance: entry.name });
      return { kind: 'live', vm };
    } catch (error) {
      return error && error.code === 5 ? { kind: 'absent' } : { kind: 'unknown' };
    }
  }

  async function collectLiveByProfile() {
    const map = new Map();
    if (!compute || typeof compute.aggregatedListAsync !== 'function') return map;
    for await (const [scopeName, scope] of compute.aggregatedListAsync({ project, filter: 'labels.purpose = github-runner' })) {
      if (!scopeName.startsWith('zones/')) continue;
      const vmZone = scopeName.slice(6);
      for (const inst of scope.instances || []) {
        const pool = normalizeProfileName(inst.labels?.['worker-pool']);
        if (!pool) continue;
        if (!map.has(pool)) map.set(pool, new Set());
        map.get(pool).add(`${vmZone}/${inst.name}`);
      }
    }
    return map;
  }

  async function releaseAbsentAnchor(anchorId, token, emitExpired) {
    return firestore.runTransaction(async tx => {
      const entries = readPool(await tx.get(poolRef()));
      const current = entries[anchorId];
      if (!current || current.warmAnchor !== true || current.token !== token || hasJobSlotsOnVm(entries, current)) {
        return false;
      }
      delete entries[anchorId];
      tx.set(poolRef(), { entries: JSON.stringify(entries) });
      if (emitExpired && typeof logger === 'function') {
        logger({
          event: 'warm_vm_idle_expired_count',
          profileName: current.profileName,
          zone: current.zone,
          vmName: current.name,
        });
      }
      return true;
    });
  }

  async function hydrateAnchor(anchorId, entry) {
    const observed = await inspectVm(entry);
    if (observed.kind === 'unknown') return { status: 'preserved' };
    if (observed.kind === 'absent') {
      if (entry.creationStarted === false || entry.state === 'warm_idle') {
        const second = await inspectVm(entry);
        if (second.kind === 'absent') {
          const released = await releaseAbsentAnchor(anchorId, entry.token, entry.state === 'warm_idle');
          return { status: released ? 'expired' : 'preserved' };
        }
      }
      return { status: 'preserved' };
    }
    const vm = observed.vm;
    if (vm?.status !== 'RUNNING' ||
        !validWarmInstanceMetadata(vm, entry, { project, brokerUrl, workerServiceAccountEmail, workerServiceAccountUniqueId }) ||
        !/^[1-9][0-9]*$/.test(String(vm.id || '')) ||
        typeof vm.creationTimestamp !== 'string' || !vm.creationTimestamp) {
      return { status: 'preserved' };
    }
    let hydrated = false;
    await firestore.runTransaction(async tx => {
      const entries = readPool(await tx.get(poolRef()));
      const current = entries[anchorId];
      if (!current || current.warmAnchor !== true || current.token !== entry.token ||
          !['submitting', 'pending', 'warm_idle'].includes(current.state)) return;
      if (current.state === 'warm_idle' && current.instanceId === String(vm.id) &&
          current.instanceCreationTimestamp === vm.creationTimestamp) return;
      entries[anchorId] = {
        ...current,
        state: 'warm_idle',
        instanceId: String(vm.id),
        instanceCreationTimestamp: vm.creationTimestamp,
        workerServiceAccountUniqueId,
      };
      tx.set(poolRef(), { entries: JSON.stringify(entries) });
      hydrated = true;
    });
    return { status: hydrated ? 'hydrated' : 'ok' };
  }

  async function retireIdleAnchor(anchorId, entry) {
    if (approvedQuiescence !== true) return { status: 'preserved' };
    const fenced = await firestore.runTransaction(async tx => {
      const entries = readPool(await tx.get(poolRef()));
      const current = entries[anchorId];
      if (!current || current.warmAnchor !== true || current.token !== entry.token ||
          hasJobSlotsOnVm(entries, current)) {
        return null;
      }
      const next = current.state === 'retiring' ? current : { ...current, state: 'retiring' };
      if (next !== current) {
        entries[anchorId] = next;
        tx.set(poolRef(), { entries: JSON.stringify(entries) });
      }
      return { ...next };
    });
    if (!fenced) return { status: 'preserved' };
    const observed = await inspectVm(fenced);
    if (observed.kind === 'unknown') return { status: 'preserved' };
    if (observed.kind === 'live') {
      if (!validWarmInstanceMetadata(observed.vm, fenced, { project, brokerUrl, workerServiceAccountEmail, workerServiceAccountUniqueId }) ||
          (fenced.instanceId !== undefined && String(observed.vm.id) !== fenced.instanceId) ||
          (fenced.instanceCreationTimestamp !== undefined && observed.vm.creationTimestamp !== fenced.instanceCreationTimestamp)) {
        return { status: 'preserved' };
      }
      await compute.delete({ project, zone: fenced.zone, instance: fenced.name });
      const after = await inspectVm(fenced);
      if (after.kind !== 'absent') return { status: 'preserved' };
    } else {
      const confirm = await inspectVm(fenced);
      if (confirm.kind !== 'absent') return { status: 'preserved' };
    }
    const deleted = await releaseAbsentAnchor(anchorId, fenced.token, true);
    return { status: deleted ? 'expired' : 'preserved' };
  }

  async function reserveAndBootWarmVm(profile, repo, liveKeysByProfile, now) {
    const profileName = normalizeProfileName(profile.name);
    const runnersPerVm = Number.isSafeInteger(profile.runnersPerVm) ? profile.runnersPerVm : 1;
    const targetZone = (Array.isArray(profile.zones) && profile.zones[0]) || zone;
    const token = crypto.randomUUID();
    const nonce = crypto.randomBytes(8).toString('hex');
    const warmAnchorId = buildWarmAnchorId({
      repositoryId: repo.repositoryId,
      installationId: repo.installationId,
      profileName,
      instanceTemplateName: profile.instanceTemplateName,
      nowMs: now,
      nonce,
    });
    let name;
    try {
      name = buildWarmVmName(profileName, warmAnchorId);
    } catch (_) {
      return { status: 'failed' };
    }
    const reserved = await firestore.runTransaction(async tx => {
      const entries = readPool(await tx.get(poolRef()));
      const currentWarm = countWarmVmsWithFreeSlots(entries, {
        repositoryId: repo.repositoryId,
        installationId: repo.installationId,
        profileName,
        instanceTemplateName: profile.instanceTemplateName,
        runnersPerVm,
      });
      if (currentWarm >= Math.min(profile.minWarmVms, profile.maxRunnerVms)) return null;
      const charged = countProfileChargedVms(entries, liveKeysByProfile, profileName);
      if (charged >= profile.maxRunnerVms) return null;
      const entry = {
        name,
        vmName: name,
        warmStandby: true,
        warmAnchor: true,
        warmAnchorId,
        token,
        state: 'submitting',
        zone: targetZone,
        project,
        repoOwner: repo.owner,
        repoName: repo.repo,
        repositoryId: repo.repositoryId,
        ...(repo.appId !== undefined ? { appId: repo.appId } : {}),
        installationId: repo.installationId,
        profileName,
        instanceTemplateName: profile.instanceTemplateName,
        runnersPerVm,
        consumedSlotIndices: [],
        workerServiceAccountEmail,
        workerServiceAccountUniqueId,
        brokerUrl,
        creationStarted: false,
        createdAtMs: now,
      };
      entries[warmAnchorId] = entry;
      tx.set(poolRef(), { entries: JSON.stringify(entries) });
      return entry;
    });
    if (!reserved) return { status: 'skipped' };
    try {
      const response = await createWarmVm({
        warmAnchorId,
        token,
        name,
        zone: targetZone,
        repoOwner: repo.owner,
        repoName: repo.repo,
        repositoryId: repo.repositoryId,
        installationId: repo.installationId,
        runnersPerVm,
        profileName,
        instanceTemplateName: profile.instanceTemplateName,
      });
      const buildId = response?.metadata?.build?.id || response?.operationName || response?.requestId || null;
      await firestore.runTransaction(async tx => {
        const entries = readPool(await tx.get(poolRef()));
        const current = entries[warmAnchorId];
        if (!current || current.warmAnchor !== true || current.token !== token) return;
        const nextState = current.state === 'submitting' ? 'pending' : current.state;
        entries[warmAnchorId] = {
          ...current,
          state: nextState,
          ...(buildId ? { buildId: String(buildId) } : {}),
        };
        tx.set(poolRef(), { entries: JSON.stringify(entries) });
      });
      return { status: 'created' };
    } catch (error) {
      if (error instanceof BuildNotSubmitted || DEFINITIVE_REJECTION_CODES.has(error?.code)) {
        await releaseAbsentAnchor(warmAnchorId, token, false);
        return { status: 'failed' };
      }
      // Ambiguous dispatch retains the warm anchor conservatively.
      return { status: 'failed' };
    }
  }

  return Object.freeze({
    async reconcileWarmPools() {
      if (enabled !== true) {
        return { status: 'disabled', created: 0, hydrated: 0, expired: 0, failures: 0 };
      }
      if (!firestore || typeof firestore.runTransaction !== 'function' ||
          !compute || typeof compute.get !== 'function' ||
          typeof createWarmVm !== 'function' || !repoScope || !warmProfiles.length) {
        return { status: 'preserved', created: 0, hydrated: 0, expired: 0, failures: 0 };
      }
      let created = 0;
      let hydrated = 0;
      let expired = 0;
      let failures = 0;
      try {
        const now = clock();
        if (!Number.isSafeInteger(now) || now < 0) {
          return { status: 'preserved', created: 0, hydrated: 0, expired: 0, failures: 1 };
        }
        const liveKeysByProfile = await collectLiveByProfile();
        for (const profile of warmProfiles) {
          const profileName = normalizeProfileName(profile.name);
          if (!profileName || !Number.isSafeInteger(profile.maxRunnerVms) ||
              profile.minWarmVms > profile.maxRunnerVms) {
            failures++;
            continue;
          }
          const inWindow = isInWarmWindow(now, profile);
          const poolDoc = await poolRef().get();
          const initialEntries = readPool(poolDoc);
          const profileAnchors = Object.entries(initialEntries).filter(([, e]) =>
            object(e) && e.warmAnchor === true &&
            normalizeProfileName(e.profileName) === profileName
          );
          const staleAnchors = profileAnchors.filter(([, e]) => e.instanceTemplateName !== profile.instanceTemplateName);
          const anchors = profileAnchors.filter(([, e]) => e.instanceTemplateName === profile.instanceTemplateName);
          for (const [anchorId, entry] of staleAnchors) {
            try {
              const res = await retireIdleAnchor(anchorId, entry);
              if (res.status === 'expired') {
                expired++;
                liveKeysByProfile.get(profileName)?.delete(`${entry.zone}/${entry.name}`);
              }
            } catch (_) {
              failures++;
            }
          }
          if (inWindow) {
            for (const [anchorId, entry] of anchors) {
              try {
                if (['submitting', 'pending', 'warm_idle'].includes(entry.state)) {
                  const res = await hydrateAnchor(anchorId, entry);
                  if (res.status === 'hydrated') hydrated++;
                  if (res.status === 'expired') expired++;
                }
              } catch (_) {
                failures++;
              }
            }
            const eligibleRepos = repoScope.entries.filter(repo =>
              positiveInt(repo.repositoryId) !== null &&
              positiveInt(repo.installationId) !== null &&
              repoScope.allowsProfile(repo.owner, repo.repo, profileName)
            );
            for (const repo of eligibleRepos) {
              const latestEntries = readPool(await poolRef().get());
              const runnersPerVm = Number.isSafeInteger(profile.runnersPerVm) ? profile.runnersPerVm : 1;
              const currentWarm = countWarmVmsWithFreeSlots(latestEntries, {
                repositoryId: repo.repositoryId,
                installationId: repo.installationId,
                profileName,
                instanceTemplateName: profile.instanceTemplateName,
                runnersPerVm,
              });
              const targetWarm = Math.min(profile.minWarmVms, profile.maxRunnerVms);
              const deficit = Math.max(0, targetWarm - currentWarm);
              for (let i = 0; i < deficit; i++) {
                const res = await reserveAndBootWarmVm(profile, repo, liveKeysByProfile, now);
                if (res.status === 'created') created++;
                else if (res.status === 'failed') failures++;
                else break;
              }
            }
          } else {
            for (const [anchorId, entry] of anchors) {
              try {
                const res = await retireIdleAnchor(anchorId, entry);
                if (res.status === 'expired') expired++;
              } catch (_) {
                failures++;
              }
            }
          }
        }
        return { status: 'completed', created, hydrated, expired, failures };
      } catch (_) {
        return { status: 'preserved', created, hydrated, expired, failures: failures + 1 };
      }
    },
  });
}

module.exports = {
  createWarmPoolReconciler,
  isInWarmWindow,
  parseCronExpression,
  buildWarmAnchorId,
  buildWarmVmName,
  countWarmVmsWithFreeSlots,
};
