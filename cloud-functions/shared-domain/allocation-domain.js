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
      Array.isArray(entriesOrOwner.entries)) {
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
  return Object.freeze({
    entries,
    find,
    includes: (owner, repo) => Boolean(find(owner, repo)),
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
  createRepositoryScope,
  parseAllowedRepositories,
};
