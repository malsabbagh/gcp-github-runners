'use strict';
const crypto = require('node:crypto');

// Shared canonical state constants and Firestore concurrency helpers used by
// both provisioning (webhook-handler) and retirement (cleanup-function).
const ALLOCATION_STATES = Object.freeze(['submitting', 'pending', 'active', 'retiring', 'unknown', 'orphaned']);
const ENTRY_RECOVERY_STATES = Object.freeze(['submitting', 'pending', 'active', 'unknown', 'orphaned']);
const TERMINAL_JOB_STATES = Object.freeze(['completed', 'cancelled', 'retiring']);
const RETIREMENT_STATUSES = Object.freeze(['retired', 'slot_retired', 'preserved']);
const REPO_OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const POSITIVE_ID_RE = /^[1-9][0-9]{0,15}$/;
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SECRET_VERSION_SUFFIX_RE = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/secrets\/[A-Za-z0-9_-]{1,255}\/versions\/[1-9][0-9]{0,17}$/;
const DEFAULT_PROFILE_NAME = 'default';
const PROFILE_NAME_RE = /^[a-z][a-z0-9-]{1,15}$/;
const PROFILE_TEMPLATE_RE = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const PROFILE_ZONE_RE = /^[a-z]+(?:-[a-z]+)+[0-9]+-[a-z]$/;
const PROFILE_LABEL_RE = /^[A-Za-z0-9_-]{1,100}$/;
const PROFILE_ARCH_SET = new Set(['x64', 'arm64']);
const RESERVED_ROUTING_LABELS = new Set(['self-hosted', 'linux', 'windows', 'macos', 'x64', 'arm', 'arm64']);
const WORKER_EGRESS_MODES = Object.freeze(['cloud_nat', 'direct_standard_ephemeral']);
const DEFAULT_WORKER_EGRESS_MODE = 'cloud_nat';
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$/;
const FORBIDDEN_PROVISIONER_PROFILE_KEYS = ['privateKeyVersion', 'webhookSecretVersion', 'appId', 'installationId', 'runnerGroupId'];
const LOCAL_SSD_SUPPORTED_PREFIXES = Object.freeze(['c2d-', 'n2-', 'n2d-', 'c3-', 'c3d-', 'c4-', 'c4a-']);
const LOCAL_SSD_UNSUPPORTED_PREFIXES = Object.freeze(['e2-', 't2a-']);
const CRON_5_FIELD_RE = /^[0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+$/;
const TIMEZONE_RE = /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/;
const GCE_LABEL_KEY_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const MAX_GCE_LABELS = 64;
const MAX_ALLOWED_PROFILES = 9;

function sanitizeGceLabelKey(key) {
  if (typeof key !== 'string') return '';
  const sanitized = key
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .slice(0, 63)
    .replace(/^-+|-+$/g, '');
  return GCE_LABEL_KEY_RE.test(sanitized) ? sanitized : '';
}

function sanitizeGceLabelValue(value) {
  if (value === undefined || value === null) return '';
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .slice(0, 63)
    .replace(/^-+|-+$/g, '');
}

function normalizeAllowedProfiles(value, errorMessage) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ALLOWED_PROFILES) {
    throw new Error(errorMessage);
  }
  const normalized = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || (item !== DEFAULT_PROFILE_NAME && !PROFILE_NAME_RE.test(item)) || seen.has(item)) {
      throw new Error(errorMessage);
    }
    seen.add(item);
    normalized.push(item);
  }
  return Object.freeze(normalized);
}

function buildGceBillingLabels(input = {}, staticLabels = {}) {
  const safeInput = isPlainObject(input) ? input : {};
  const ghProfile = sanitizeGceLabelValue(safeInput.profileName) || DEFAULT_PROFILE_NAME;
  const ghArch = safeInput.architecture === 'arm64' ? 'arm64' : 'x64';
  const runnersPerVm = isValidRunnersPerVm(safeInput.runnersPerVm) ? safeInput.runnersPerVm : 1;
  const reserved = new Map([
    ['purpose', 'github-runner'],
    ['managed_by', 'gcp-github-runners'],
    ['gh_profile', ghProfile],
    ['gh_arch', ghArch],
    ['gh_runners_per_vm', String(runnersPerVm)],
  ]);
  if (typeof safeInput.allocationKey === 'string' && safeInput.allocationKey) {
    const allocation = sanitizeGceLabelValue(safeInput.allocationKey.slice(0, 40));
    if (allocation) reserved.set('allocation', allocation);
  }
  if (safeInput.repoOwner !== undefined && safeInput.repoOwner !== null) {
    const ghOwner = sanitizeGceLabelValue(safeInput.repoOwner);
    if (ghOwner) reserved.set('gh_owner', ghOwner);
  }
  if (safeInput.repoName !== undefined && safeInput.repoName !== null) {
    const ghRepo = sanitizeGceLabelValue(safeInput.repoName);
    if (ghRepo) reserved.set('gh_repo', ghRepo);
  }
  if (isValidRepoId(safeInput.repositoryId)) {
    reserved.set('gh_repo_id', `id-${String(safeInput.repositoryId)}`);
  }
  if (isValidRepoId(safeInput.installationId)) {
    reserved.set('gh_install_id', `id-${String(safeInput.installationId)}`);
  }
  if (safeInput.multiProfile === true || ghProfile !== DEFAULT_PROFILE_NAME) {
    reserved.set('worker-pool', ghProfile);
  }

  const staticBudget = Math.max(0, MAX_GCE_LABELS - reserved.size);
  const merged = new Map();
  if (isPlainObject(staticLabels)) {
    for (const [rawKey, rawValue] of Object.entries(staticLabels)) {
      if (typeof rawValue !== 'string' && typeof rawValue !== 'number' && typeof rawValue !== 'boolean') {
        continue;
      }
      const key = sanitizeGceLabelKey(rawKey);
      if (!key || reserved.has(key)) continue;
      if (!merged.has(key) && merged.size >= staticBudget) continue;
      merged.set(key, sanitizeGceLabelValue(rawValue));
    }
  }
  for (const [key, value] of reserved.entries()) {
    merged.set(key, value);
  }

  const result = {};
  for (const [key, value] of merged.entries()) {
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function normalizeProfileName(value) {
  if (value === undefined || value === null || value === '' || value === DEFAULT_PROFILE_NAME) {
    return DEFAULT_PROFILE_NAME;
  }
  return typeof value === 'string' && PROFILE_NAME_RE.test(value) ? value : null;
}

function validateLabelList(labels, routingLabel) {
  if (!Array.isArray(labels) || labels.length < 2 || labels.length > 16 || new Set(labels).size !== labels.length) {
    return false;
  }
  if (!labels.every(label => typeof label === 'string' && PROFILE_LABEL_RE.test(label))) {
    return false;
  }
  return labels.includes('self-hosted') && labels.includes(routingLabel);
}

function validateRequiredLabelList(labels, registeredLabels, routingLabel) {
  if (!Array.isArray(labels) || labels.length < 1 || labels.length > 16 || new Set(labels).size !== labels.length) {
    return false;
  }
  if (!labels.every(label => typeof label === 'string' && PROFILE_LABEL_RE.test(label) && registeredLabels.includes(label))) {
    return false;
  }
  return labels.includes(routingLabel);
}

function parseRunnerProfiles(env = {}, { mode = 'controller' } = {}) {
  if (mode !== 'controller' && mode !== 'provisioner') throw new Error('Invalid RUNNER_PROFILES_JSON');
  if (env.RUNNER_PROFILES_JSON === undefined || env.RUNNER_PROFILES_JSON === '') {
    return Object.freeze([]);
  }
  let parsed;
  try { parsed = JSON.parse(env.RUNNER_PROFILES_JSON); } catch (_) { throw new Error('Invalid RUNNER_PROFILES_JSON'); }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 8) {
    throw new Error('Invalid RUNNER_PROFILES_JSON');
  }
  const region = typeof env.DEFAULT_ZONE === 'string' && PROFILE_ZONE_RE.test(env.DEFAULT_ZONE)
    ? env.DEFAULT_ZONE.slice(0, env.DEFAULT_ZONE.lastIndexOf('-'))
    : null;
  const seenNames = new Set();
  const seenTemplates = new Set();
  const seenRouting = new Set();
  if (mode === 'controller' && typeof env.RUNNER_ROUTING_LABEL === 'string' && env.RUNNER_ROUTING_LABEL) {
    seenRouting.add(env.RUNNER_ROUTING_LABEL.toLowerCase());
  }
  if (typeof env.INSTANCE_TEMPLATE_NAME === 'string' && env.INSTANCE_TEMPLATE_NAME) {
    seenTemplates.add(env.INSTANCE_TEMPLATE_NAME);
  }
  let totalProfileVms = 0;
  const normalized = [];
  for (const raw of parsed) {
    if (!isPlainObject(raw)) throw new Error('Invalid RUNNER_PROFILES_JSON');
    if (mode === 'provisioner' && FORBIDDEN_PROVISIONER_PROFILE_KEYS.some(key => Object.hasOwn(raw, key))) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    const { name, instanceTemplateName, zones } = raw;
    if (typeof name !== 'string' || name === DEFAULT_PROFILE_NAME || !PROFILE_NAME_RE.test(name) || seenNames.has(name)) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    if (typeof instanceTemplateName !== 'string' || !PROFILE_TEMPLATE_RE.test(instanceTemplateName) || seenTemplates.has(instanceTemplateName)) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    if (!Array.isArray(zones) || zones.length < 1 || zones.length > 8 || new Set(zones).size !== zones.length ||
        zones.some(z => typeof z !== 'string' || !PROFILE_ZONE_RE.test(z) || (region && z.slice(0, z.lastIndexOf('-')) !== region))) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    const architecture = raw.architecture === undefined ? 'x64' : raw.architecture;
    if (typeof architecture !== 'string' || !PROFILE_ARCH_SET.has(architecture)) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    const pilotRuntime = raw.pilotWorkerMaxRuntimeSeconds;
    if (pilotRuntime !== undefined && pilotRuntime !== null &&
        (!Number.isSafeInteger(pilotRuntime) || pilotRuntime < 30 || pilotRuntime > 1800)) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    const localSsdCount = raw.localSsdCount === undefined || raw.localSsdCount === null ? 0 : raw.localSsdCount;
    if (!Number.isSafeInteger(localSsdCount) || localSsdCount < 0 || localSsdCount > 8) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    if (raw.machineType !== undefined) {
      if (typeof raw.machineType !== 'string' || raw.machineType.length === 0) {
        throw new Error('Invalid RUNNER_PROFILES_JSON');
      }
      if (localSsdCount > 0) {
        const lowerMachine = raw.machineType.toLowerCase();
        if (LOCAL_SSD_UNSUPPORTED_PREFIXES.some(prefix => lowerMachine.startsWith(prefix)) ||
            !LOCAL_SSD_SUPPORTED_PREFIXES.some(prefix => lowerMachine.startsWith(prefix))) {
          throw new Error('Invalid RUNNER_PROFILES_JSON');
        }
      }
    }
    const enableGcsCache = raw.enableGcsCache === undefined || raw.enableGcsCache === null ? false : raw.enableGcsCache;
    if (typeof enableGcsCache !== 'boolean') {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    seenNames.add(name);
    seenTemplates.add(instanceTemplateName);
    const base = {
      name,
      instanceTemplateName,
      zones: Object.freeze([...zones]),
      architecture,
      ...(pilotRuntime !== undefined && pilotRuntime !== null ? { pilotWorkerMaxRuntimeSeconds: pilotRuntime } : {}),
      ...(localSsdCount > 0 ? { localSsdCount } : {}),
      ...(enableGcsCache ? { enableGcsCache } : {}),
    };
    if (mode === 'provisioner') {
      normalized.push(Object.freeze(base));
      continue;
    }
    const { routingLabel, registeredRunnerLabels, requiredRunnerLabels, maxRunnerVms, runnersPerVm } = raw;
    if (typeof routingLabel !== 'string' || !PROFILE_LABEL_RE.test(routingLabel) ||
        RESERVED_ROUTING_LABELS.has(routingLabel.toLowerCase()) || seenRouting.has(routingLabel.toLowerCase())) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    if (!validateLabelList(registeredRunnerLabels, routingLabel) ||
        !validateRequiredLabelList(requiredRunnerLabels, registeredRunnerLabels, routingLabel)) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    const lowerRegistered = new Set(registeredRunnerLabels.map(label => label.toLowerCase()));
    if (architecture === 'arm64' && lowerRegistered.has('x64')) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    if (architecture === 'x64' && (lowerRegistered.has('arm64') || lowerRegistered.has('arm'))) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    if (!Number.isSafeInteger(maxRunnerVms) || maxRunnerVms < 1 || maxRunnerVms > 250 || !isValidRunnersPerVm(runnersPerVm)) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    let runnerGroupId;
    if (raw.runnerGroupId !== undefined && raw.runnerGroupId !== null) {
      if (!isValidRepoId(raw.runnerGroupId)) {
        throw new Error('Invalid RUNNER_PROFILES_JSON');
      }
      runnerGroupId = Number(raw.runnerGroupId);
    }
    const minWarmVms = raw.minWarmVms === undefined || raw.minWarmVms === null ? 0 : raw.minWarmVms;
    if (!Number.isSafeInteger(minWarmVms) || minWarmVms < 0 || minWarmVms > maxRunnerVms) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    let warmWindowCronStart;
    if (raw.warmWindowCronStart !== undefined && raw.warmWindowCronStart !== null) {
      if (typeof raw.warmWindowCronStart !== 'string' || raw.warmWindowCronStart.length > 64 || !CRON_5_FIELD_RE.test(raw.warmWindowCronStart)) {
        throw new Error('Invalid RUNNER_PROFILES_JSON');
      }
      warmWindowCronStart = raw.warmWindowCronStart;
    }
    let warmWindowCronEnd;
    if (raw.warmWindowCronEnd !== undefined && raw.warmWindowCronEnd !== null) {
      if (typeof raw.warmWindowCronEnd !== 'string' || raw.warmWindowCronEnd.length > 64 || !CRON_5_FIELD_RE.test(raw.warmWindowCronEnd)) {
        throw new Error('Invalid RUNNER_PROFILES_JSON');
      }
      warmWindowCronEnd = raw.warmWindowCronEnd;
    }
    const warmWindowTimezone = raw.warmWindowTimezone === undefined || raw.warmWindowTimezone === null ? 'UTC' : raw.warmWindowTimezone;
    if (typeof warmWindowTimezone !== 'string' || !TIMEZONE_RE.test(warmWindowTimezone)) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: warmWindowTimezone });
    } catch (_) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
    seenRouting.add(routingLabel.toLowerCase());
    totalProfileVms += maxRunnerVms;
    normalized.push(Object.freeze({
      ...base,
      routingLabel,
      requiredRunnerLabels: Object.freeze([...requiredRunnerLabels]),
      registeredRunnerLabels: Object.freeze([...registeredRunnerLabels]),
      maxRunnerVms,
      runnersPerVm,
      ...(runnerGroupId !== undefined ? { runnerGroupId } : {}),
      ...(minWarmVms > 0 ? { minWarmVms } : {}),
      ...(warmWindowCronStart !== undefined ? { warmWindowCronStart } : {}),
      ...(warmWindowCronEnd !== undefined ? { warmWindowCronEnd } : {}),
      ...(warmWindowTimezone !== 'UTC' ? { warmWindowTimezone } : {}),
    }));
  }
  if (mode === 'controller' && env.MAX_RUNNER_VMS !== undefined) {
    const defaultMax = Number(env.MAX_RUNNER_VMS);
    if (!Number.isSafeInteger(defaultMax) || defaultMax < 1 || defaultMax + totalProfileVms > 250) {
      throw new Error('Invalid RUNNER_PROFILES_JSON');
    }
  }
  return Object.freeze(normalized);
}

function resolveRunnerProfile(labels, profiles = [], defaultProfile = null) {
  if (!Array.isArray(labels) || labels.some(label => typeof label !== 'string')) {
    return null;
  }
  const candidates = [
    ...(defaultProfile ? [defaultProfile] : []),
    ...(Array.isArray(profiles) ? profiles : []),
  ];
  const matches = candidates.filter(profile =>
    Array.isArray(profile?.registeredRunnerLabels) &&
    Array.isArray(profile?.requiredRunnerLabels) &&
    labels.every(label => profile.registeredRunnerLabels.includes(label)) &&
    profile.requiredRunnerLabels.every(label => labels.includes(label))
  );
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    const error = new Error('Ambiguous runner profile match');
    error.code = 'RUNNER_PROFILE_AMBIGUOUS';
    throw error;
  }
  return matches[0];
}

function isValidRepoId(value) {
  const raw = typeof value === 'number' ? (Number.isSafeInteger(value) ? String(value) : '') : value;
  return typeof raw === 'string' && POSITIVE_ID_RE.test(raw) && Number.isSafeInteger(Number(raw)) && Number(raw) > 0;
}

function isValidProjectSecretVersion(value, projectId) {
  if (typeof value !== 'string') return false;
  const match = SECRET_VERSION_SUFFIX_RE.exec(value);
  return Boolean(match && (!projectId || match[1] === projectId));
}

function createRepositoryScope(entriesOrOwner, maybeRepo) {
  if (entriesOrOwner && typeof entriesOrOwner === 'object' && !Array.isArray(entriesOrOwner) &&
      typeof entriesOrOwner.find === 'function' && typeof entriesOrOwner.includes === 'function' &&
      typeof entriesOrOwner.allowsProfile === 'function' && Array.isArray(entriesOrOwner.entries)) {
    return entriesOrOwner;
  }
  const source = Array.isArray(entriesOrOwner)
    ? entriesOrOwner
    : [{ owner: entriesOrOwner, repo: maybeRepo }];
  const byKey = new Map();
  const normalized = [];
  for (const raw of source) {
    if (!isPlainObject(raw) || typeof raw.owner !== 'string' || typeof raw.repo !== 'string') {
      throw new Error('Invalid repository scope entry');
    }
    const key = `${raw.owner.toLowerCase()}/${raw.repo.toLowerCase()}`;
    if (byKey.has(key)) throw new Error('Duplicate repository scope entry');
    const normalizedEntry = { ...raw };
    for (const field of ['repositoryId', 'appId', 'installationId', 'runnerGroupId']) {
      if (isValidRepoId(normalizedEntry[field])) {
        normalizedEntry[field] = Number(normalizedEntry[field]);
      }
    }
    const allowedProfiles = normalizeAllowedProfiles(raw.allowedProfiles, 'Invalid repository scope entry');
    if (allowedProfiles !== undefined) {
      normalizedEntry.allowedProfiles = allowedProfiles;
    } else {
      delete normalizedEntry.allowedProfiles;
    }
    const frozen = Object.freeze(normalizedEntry);
    byKey.set(key, frozen);
    normalized.push(frozen);
  }
  if (normalized.length < 1) throw new Error('Empty repository scope');
  const entries = Object.freeze(normalized);
  const find = (owner, repo) => {
    if (typeof owner !== 'string' || typeof repo !== 'string') return null;
    return byKey.get(`${owner.toLowerCase()}/${repo.toLowerCase()}`) || null;
  };
  const allowsProfile = (owner, repo, profileName) => {
    const entry = find(owner, repo);
    if (!entry) return false;
    const normalizedProfile = normalizeProfileName(profileName);
    if (!normalizedProfile) return false;
    if (entry.allowedProfiles === undefined || entry.allowedProfiles === null) {
      return true;
    }
    return entry.allowedProfiles.includes(normalizedProfile);
  };
  return Object.freeze({
    entries,
    find,
    includes: (owner, repo) => Boolean(find(owner, repo)),
    allowsProfile,
    uniqueWebhookSecretVersions: () => {
      const seen = new Set();
      for (const entry of entries) {
        if (typeof entry.webhookSecretVersion === 'string' && entry.webhookSecretVersion) {
          seen.add(entry.webhookSecretVersion);
        }
      }
      return [...seen];
    },
  });
}

function parseAllowedRepositories(env = {}, { requireAppConfig = true } = {}) {
  const projectId = env.GOOGLE_CLOUD_PROJECT;
  if (requireAppConfig && (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId))) {
    throw new Error('Invalid GOOGLE_CLOUD_PROJECT');
  }
  const primaryOwner = env.GITHUB_REPO_OWNER;
  const primaryRepo = env.GITHUB_REPO_NAME;
  const buildEntry = (raw, isPrimary = false) => {
    if (!isPlainObject(raw)) throw new Error('Invalid ALLOWED_REPOS_JSON');
    const owner = raw.owner;
    const repo = raw.repo;
    if (typeof owner !== 'string' || !REPO_OWNER_RE.test(owner) ||
        typeof repo !== 'string' || !REPO_NAME_RE.test(repo)) {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    const repositoryIdRaw = raw.repositoryId !== undefined ? raw.repositoryId : (isPrimary ? env.GITHUB_REPOSITORY_ID : undefined);
    const appIdRaw = raw.appId !== undefined ? raw.appId : env.GITHUB_APP_ID;
    const installationIdRaw = raw.installationId !== undefined ? raw.installationId : env.GITHUB_APP_INSTALLATION_ID;
    const runnerGroupIdRaw = raw.runnerGroupId !== undefined ? raw.runnerGroupId : env.RUNNER_GROUP_ID;
    const privateKeyVersion = raw.privateKeyVersion !== undefined ? raw.privateKeyVersion : env.GITHUB_APP_PRIVATE_KEY_VERSION;
    const webhookSecretVersion = raw.webhookSecretVersion !== undefined ? raw.webhookSecretVersion : env.GITHUB_WEBHOOK_SECRET_VERSION;
    const entry = { owner, repo };
    if (repositoryIdRaw !== undefined) {
      if (!isValidRepoId(repositoryIdRaw)) throw new Error('Invalid ALLOWED_REPOS_JSON');
      entry.repositoryId = Number(repositoryIdRaw);
    } else if (requireAppConfig) {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    if (appIdRaw !== undefined) {
      if (!isValidRepoId(appIdRaw)) throw new Error('Invalid ALLOWED_REPOS_JSON');
      entry.appId = Number(appIdRaw);
    } else if (requireAppConfig) {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    if (installationIdRaw !== undefined) {
      if (!isValidRepoId(installationIdRaw)) throw new Error('Invalid ALLOWED_REPOS_JSON');
      entry.installationId = Number(installationIdRaw);
    } else if (requireAppConfig) {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    if (runnerGroupIdRaw !== undefined) {
      if (!isValidRepoId(runnerGroupIdRaw)) throw new Error('Invalid ALLOWED_REPOS_JSON');
      entry.runnerGroupId = Number(runnerGroupIdRaw);
    } else if (requireAppConfig) {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    if (privateKeyVersion !== undefined) {
      if (!isValidProjectSecretVersion(privateKeyVersion, projectId)) throw new Error('Invalid ALLOWED_REPOS_JSON');
      entry.privateKeyVersion = privateKeyVersion;
    } else if (requireAppConfig) {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    if (webhookSecretVersion !== undefined) {
      if (!isValidProjectSecretVersion(webhookSecretVersion, projectId)) throw new Error('Invalid ALLOWED_REPOS_JSON');
      entry.webhookSecretVersion = webhookSecretVersion;
    } else if (requireAppConfig) {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    const allowedProfiles = normalizeAllowedProfiles(raw.allowedProfiles, 'Invalid ALLOWED_REPOS_JSON');
    if (allowedProfiles !== undefined) {
      entry.allowedProfiles = allowedProfiles;
    }
    return Object.freeze(entry);
  };

  let rawEntries;
  if (env.ALLOWED_REPOS_JSON === undefined || env.ALLOWED_REPOS_JSON === '') {
    if (typeof primaryOwner !== 'string' || typeof primaryRepo !== 'string') {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    rawEntries = [buildEntry({ owner: primaryOwner, repo: primaryRepo }, true)];
  } else {
    let parsed;
    try { parsed = JSON.parse(env.ALLOWED_REPOS_JSON); } catch (_) { throw new Error('Invalid ALLOWED_REPOS_JSON'); }
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 32) {
      throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
    rawEntries = parsed.map((item, idx) => buildEntry(item, idx === 0 && typeof primaryOwner === 'string' &&
      typeof primaryRepo === 'string' && item?.owner?.toLowerCase() === primaryOwner.toLowerCase() &&
      item?.repo?.toLowerCase() === primaryRepo.toLowerCase()));
  }

  const seenRepos = new Set();
  const seenIds = new Set();
  const seenWebhookSecrets = new Set();
  for (const entry of rawEntries) {
    const repoKey = `${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}`;
    if (seenRepos.has(repoKey)) throw new Error('Invalid ALLOWED_REPOS_JSON');
    seenRepos.add(repoKey);
    if (entry.repositoryId !== undefined) {
      if (seenIds.has(entry.repositoryId)) throw new Error('Invalid ALLOWED_REPOS_JSON');
      seenIds.add(entry.repositoryId);
    }
    if (entry.webhookSecretVersion !== undefined) {
      seenWebhookSecrets.add(entry.webhookSecretVersion);
      if (seenWebhookSecrets.size > 16) throw new Error('Invalid ALLOWED_REPOS_JSON');
    }
  }
  if (env.ALLOWED_REPOS_JSON !== undefined && env.ALLOWED_REPOS_JSON !== '' &&
      typeof primaryOwner === 'string' && typeof primaryRepo === 'string' &&
      !seenRepos.has(`${primaryOwner.toLowerCase()}/${primaryRepo.toLowerCase()}`)) {
    throw new Error('Invalid ALLOWED_REPOS_JSON');
  }
  return Object.freeze(rawEntries);
}

function synthesizeOrgRepoConfig(input) {
  if (!isPlainObject(input)) {
    throw new Error('Invalid org repository synthesis input');
  }
  const { orgLogin, orgId, repository, organization, baseConfig } = input;
  if (typeof orgLogin !== 'string' || !REPO_OWNER_RE.test(orgLogin)) {
    throw new Error('Invalid orgLogin');
  }
  if (!isValidRepoId(orgId)) {
    throw new Error('Invalid orgId');
  }
  const normalizedOrgId = Number(orgId);
  if (organization !== undefined) {
    if (!isPlainObject(organization) || !isValidRepoId(organization.id) || Number(organization.id) !== normalizedOrgId) {
      throw new Error('Organization ID mismatch');
    }
    if (organization.login !== undefined &&
        (typeof organization.login !== 'string' || organization.login.toLowerCase() !== orgLogin.toLowerCase())) {
      throw new Error('Organization login mismatch');
    }
  }
  if (!isPlainObject(repository)) {
    throw new Error('Invalid repository');
  }
  if (repository.private !== true || repository.visibility !== 'private' || repository.archived === true) {
    throw new Error('Repository must be private, visibility=private, and not archived');
  }
  if (typeof repository.name !== 'string' || !REPO_NAME_RE.test(repository.name) || !isValidRepoId(repository.id)) {
    throw new Error('Invalid repository identity');
  }
  if (!isPlainObject(repository.owner) || !isValidRepoId(repository.owner.id) || Number(repository.owner.id) !== normalizedOrgId) {
    throw new Error('Repository owner ID does not match orgId');
  }
  if (repository.owner.login !== undefined &&
      (typeof repository.owner.login !== 'string' || repository.owner.login.toLowerCase() !== orgLogin.toLowerCase())) {
    throw new Error('Repository owner login does not match orgLogin');
  }
  if (repository.owner.type !== undefined && repository.owner.type !== 'Organization') {
    throw new Error('Repository owner type must be Organization');
  }
  if (!isPlainObject(baseConfig)) {
    throw new Error('Invalid baseConfig');
  }
  if (baseConfig.projectId !== undefined && (typeof baseConfig.projectId !== 'string' || !PROJECT_ID_RE.test(baseConfig.projectId))) {
    throw new Error('Invalid baseConfig projectId');
  }
  if (!isValidRepoId(baseConfig.appId) || !isValidRepoId(baseConfig.installationId) || !isValidRepoId(baseConfig.runnerGroupId)) {
    throw new Error('Invalid baseConfig GitHub App IDs');
  }
  if (!isValidProjectSecretVersion(baseConfig.privateKeyVersion, baseConfig.projectId) ||
      !isValidProjectSecretVersion(baseConfig.webhookSecretVersion, baseConfig.projectId)) {
    throw new Error('Invalid baseConfig secret versions');
  }
  const allowedProfiles = normalizeAllowedProfiles(baseConfig.allowedProfiles, 'Invalid baseConfig allowedProfiles');
  const entry = {
    owner: orgLogin,
    repo: repository.name,
    repositoryId: Number(repository.id),
    appId: Number(baseConfig.appId),
    installationId: Number(baseConfig.installationId),
    runnerGroupId: Number(baseConfig.runnerGroupId),
    privateKeyVersion: baseConfig.privateKeyVersion,
    webhookSecretVersion: baseConfig.webhookSecretVersion,
  };
  if (allowedProfiles !== undefined) {
    entry.allowedProfiles = allowedProfiles;
  }
  return Object.freeze(entry);
}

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

function normalizeWorkerEgressMode(value) {
  if (value === undefined) return DEFAULT_WORKER_EGRESS_MODE;
  return typeof value === 'string' && WORKER_EGRESS_MODES.includes(value) ? value : null;
}

function isGloballyRoutableIPv4(value) {
  if (typeof value !== 'string' || !IPV4_RE.test(value)) return false;
  const [a, b] = value.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return true;
}

function isValidWorkerAccessConfigs(nic, workerEgressMode = DEFAULT_WORKER_EGRESS_MODE, { requireTemplateEphemeral = false } = {}) {
  const mode = normalizeWorkerEgressMode(workerEgressMode);
  if (!isPlainObject(nic) || !mode) return false;
  if (nic.ipv6AccessConfigs !== undefined && (!Array.isArray(nic.ipv6AccessConfigs) || nic.ipv6AccessConfigs.length > 0)) {
    return false;
  }
  if (nic.accessConfigs !== undefined && !Array.isArray(nic.accessConfigs)) return false;
  if (mode === 'cloud_nat') return !nic.accessConfigs || nic.accessConfigs.length === 0;
  if (!Array.isArray(nic.accessConfigs) || nic.accessConfigs.length !== 1) return false;
  const cfg = nic.accessConfigs[0];
  if (!isPlainObject(cfg) || cfg.type !== 'ONE_TO_ONE_NAT' || cfg.networkTier !== 'STANDARD') return false;
  if (cfg.natIP === undefined || cfg.natIP === '') return true;
  if (requireTemplateEphemeral) return false;
  return isGloballyRoutableIPv4(cfg.natIP);
}

module.exports = {
  ALLOCATION_STATES,
  ENTRY_RECOVERY_STATES,
  TERMINAL_JOB_STATES,
  RETIREMENT_STATUSES,
  WORKER_EGRESS_MODES,
  DEFAULT_WORKER_EGRESS_MODE,
  isPlainObject,
  isValidRunnersPerVm,
  isMultiRunnerEntry,
  isAbortedError,
  readPoolEntries,
  runTransactionWithRetry,
  mergeConsumedSlotIndices,
  normalizeWorkerEgressMode,
  isValidWorkerAccessConfigs,
  createRepositoryScope,
  parseAllowedRepositories,
  synthesizeOrgRepoConfig,
  DEFAULT_PROFILE_NAME,
  normalizeProfileName,
  parseRunnerProfiles,
  resolveRunnerProfile,
  buildGceBillingLabels,
};
