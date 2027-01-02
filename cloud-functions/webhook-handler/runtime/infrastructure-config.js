"use strict";
// Independently authored profile adaptation. No source private fallbacks.
const ZONE_RE = /^[a-z]+(?:-[a-z]+)+[0-9]+-[a-z]$/;
function required(env, name, pattern) {
  const value = env[name];
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`Invalid ${name}`);
  return value;
}
function bounded(env, name, fallback, maximum, minimum = 1) {
  const text = env[name] === undefined ? String(fallback) : env[name];
  if (!/^[1-9][0-9]*$/.test(text)) throw new Error(`Invalid ${name}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${name}`);
  return value;
}
const HTTPS_URL_RE = /^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9/_-]*)?$/;
const SA_EMAIL_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;
const CLOUD_TASKS_QUEUE_RE = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z]+(?:-[a-z]+)+[0-9]+\/queues\/[A-Za-z0-9_-]{1,100}$/;
const PROVISIONING_TRANSPORTS = new Set(["cloud_run_direct"]);
const GCS_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const ORG_LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
const POSITIVE_ID_RE = /^[1-9][0-9]{0,15}$/;
const ORG_ADMISSION_MODES = new Set(["explicit_allowlist"]);
const { DEFAULT_PROFILE_NAME, normalizeWorkerEgressMode, parseAllowedRepositories, parseRunnerProfiles } = require("../../shared-domain/allocation-domain");

function parseOrgConfiguration(env) {
  const hasLogin = env.GITHUB_ORG_LOGIN !== undefined && env.GITHUB_ORG_LOGIN !== "";
  const hasId = env.GITHUB_ORG_ID !== undefined && env.GITHUB_ORG_ID !== "";
  if (hasLogin !== hasId) {
    throw new Error("GITHUB_ORG_LOGIN and GITHUB_ORG_ID must both be set or both omitted");
  }
  const rawMode = env.ORG_ADMISSION_MODE;
  if (rawMode !== undefined) {
    if (rawMode === "all_org_private_repos") {
      throw new Error("ORG_ADMISSION_MODE all_org_private_repos is not enabled until downstream provisioner, bootstrap, and recovery support dynamic org repositories");
    }
    if (typeof rawMode !== "string" || !ORG_ADMISSION_MODES.has(rawMode)) {
      throw new Error("Invalid ORG_ADMISSION_MODE");
    }
  }
  const rawOrgReg = env.ORG_RUNNER_REGISTRATION;
  if (rawOrgReg !== undefined && rawOrgReg !== "true" && rawOrgReg !== "false") {
    throw new Error("Invalid ORG_RUNNER_REGISTRATION");
  }
  if (!hasLogin) {
    if (rawOrgReg === "true") {
      throw new Error("ORG_RUNNER_REGISTRATION requires GITHUB_ORG_LOGIN and GITHUB_ORG_ID");
    }
    return {};
  }
  const orgLogin = required(env, "GITHUB_ORG_LOGIN", ORG_LOGIN_RE);
  const orgIdStr = required(env, "GITHUB_ORG_ID", POSITIVE_ID_RE);
  const orgId = Number(orgIdStr);
  if (!Number.isSafeInteger(orgId) || orgId <= 0) {
    throw new Error("Invalid GITHUB_ORG_ID");
  }
  return {
    GITHUB_ORG_LOGIN: orgLogin,
    GITHUB_ORG_ID: orgId,
    ORG_ADMISSION_MODE: rawMode || "explicit_allowlist",
    ...(rawOrgReg === "true" ? { ORG_RUNNER_REGISTRATION: true } : {}),
  };
}

function parseRunnerZones(env, defaultZone) {
  if (env.RUNNER_ZONES_JSON === undefined) return Object.freeze([defaultZone]);
  let parsed;
  try { parsed = JSON.parse(env.RUNNER_ZONES_JSON); } catch (_) { throw new Error("Invalid RUNNER_ZONES_JSON"); }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 8) throw new Error("Invalid RUNNER_ZONES_JSON");
  const region = defaultZone.slice(0, defaultZone.lastIndexOf("-"));
  const seen = new Set();
  for (const item of parsed) {
    if (typeof item !== "string" || !ZONE_RE.test(item) || seen.has(item)) throw new Error("Invalid RUNNER_ZONES_JSON");
    if (item.slice(0, item.lastIndexOf("-")) !== region) throw new Error("Invalid RUNNER_ZONES_JSON");
    seen.add(item);
  }
  return Object.freeze(parsed);
}

function readInfrastructureConfiguration(env = process.env) {
  const project = required(env, "GOOGLE_CLOUD_PROJECT", /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
  const defaultZone = required(env, "DEFAULT_ZONE", ZONE_RE);
  const provisioningTransport = env.PROVISIONING_TRANSPORT === undefined ? "cloud_run_direct" : env.PROVISIONING_TRANSPORT;
  if (typeof provisioningTransport !== "string" || !PROVISIONING_TRANSPORTS.has(provisioningTransport)) {
    throw new Error("Invalid PROVISIONING_TRANSPORT");
  }
  const provisionerUrl = required(env, "PROVISIONER_URL", HTTPS_URL_RE);
  const cloudTasksQueuePath = env.CLOUD_TASKS_QUEUE_PATH === undefined
    ? undefined
    : required(env, "CLOUD_TASKS_QUEUE_PATH", CLOUD_TASKS_QUEUE_RE);
  const controllerServiceAccount = env.CONTROLLER_SERVICE_ACCOUNT === undefined
    ? (cloudTasksQueuePath ? required(env, "CONTROLLER_SERVICE_ACCOUNT", SA_EMAIL_RE) : undefined)
    : required(env, "CONTROLLER_SERVICE_ACCOUNT", SA_EMAIL_RE);
  const runnerProfiles = env.RUNNER_PROFILES_JSON !== undefined ? parseRunnerProfiles(env, { mode: "controller" }) : undefined;
  const gcsBuildCacheBucket = env.GCS_BUILD_CACHE_BUCKET === undefined
    ? undefined
    : required(env, "GCS_BUILD_CACHE_BUCKET", GCS_BUCKET_RE);
  const workerEgressMode = normalizeWorkerEgressMode(env.WORKER_EGRESS_MODE);
  if (!workerEgressMode) {
    throw new Error("Invalid WORKER_EGRESS_MODE");
  }
  if (runnerProfiles && runnerProfiles.length > 0 && provisioningTransport !== "cloud_run_direct") {
    throw new Error("Non-empty RUNNER_PROFILES_JSON requires cloud_run_direct transport");
  }
  return Object.freeze({
    PROJECT_ID: project,
    PILOT_WORKER_MAX_RUNTIME_SECONDS: env.PILOT_WORKER_MAX_RUNTIME_SECONDS === undefined ? undefined :
      bounded(env, "PILOT_WORKER_MAX_RUNTIME_SECONDS", null, 1800, 30),
    BOOTSTRAP_TTL_MS: bounded(env, "BOOTSTRAP_TTL_MS", 600000, 900000),
    RECONCILIATION_BATCH_SIZE: bounded(env, "RECONCILIATION_BATCH_SIZE", 20, 100),
    DEFAULT_ZONE: defaultZone,
    RUNNER_ZONES: parseRunnerZones(env, defaultZone),
    INSTANCE_TEMPLATE_NAME: required(env, "INSTANCE_TEMPLATE_NAME", /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/),
    MAX_RUNNER_VMS: Number(required(env, "MAX_RUNNER_VMS", /^[1-9][0-9]{0,3}$/)),
    RUNNERS_PER_VM: bounded(env, "RUNNERS_PER_VM", 1, 16, 1),
    FIRESTORE_DATABASE_ID: required(env, "FIRESTORE_DATABASE_ID", /^[a-z][a-z0-9-]{2,62}$/),
    VM_CREATION_TIMEOUT_SECONDS: Number(required(env, "VM_CREATION_TIMEOUT_SECONDS", /^(?:[6-9][0-9]|[1-9][0-9]{2}|1[0-7][0-9]{2}|1800)$/)),
    EVENTS_COLLECTION: "processed_events",
    WEBHOOK_SECRET_VERSION: required(env, "GITHUB_WEBHOOK_SECRET_VERSION", /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/[A-Za-z0-9_-]{1,255}\/versions\/[1-9][0-9]*$/),
    BUILDER_IMAGE: required(env, "BUILDER_IMAGE", /^[a-z0-9][a-z0-9./_-]*@sha256:[a-f0-9]{64}$/),
    WORKER_SERVICE_ACCOUNT: required(env, "WORKER_SERVICE_ACCOUNT", SA_EMAIL_RE),
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID: required(env, "WORKER_SERVICE_ACCOUNT_UNIQUE_ID", /^[1-9][0-9]{5,30}$/),
    ALLOCATION_BROKER_URL: required(env, "ALLOCATION_BROKER_URL", HTTPS_URL_RE),
    PROVISIONING_TRANSPORT: provisioningTransport,
    PROVISIONER_URL: provisionerUrl,
    CLOUD_TASKS_QUEUE_PATH: cloudTasksQueuePath,
    CONTROLLER_SERVICE_ACCOUNT: controllerServiceAccount,
    ...(env.ALLOWED_REPOS_JSON !== undefined
      ? { ALLOWED_REPOSITORIES: parseAllowedRepositories(env, { requireAppConfig: false }) }
      : (typeof env.GITHUB_REPO_OWNER === "string" && typeof env.GITHUB_REPO_NAME === "string"
        ? { ALLOWED_REPOSITORIES: Object.freeze([Object.freeze({ owner: env.GITHUB_REPO_OWNER, repo: env.GITHUB_REPO_NAME })]) }
        : {})),
    ...(runnerProfiles !== undefined ? { RUNNER_PROFILES: runnerProfiles } : {}),
    ...(gcsBuildCacheBucket !== undefined ? { GCS_BUILD_CACHE_BUCKET: gcsBuildCacheBucket } : {}),
    WORKER_EGRESS_MODE: workerEgressMode,
    ...parseOrgConfiguration(env),
  });
}
function validateConfiguration(env = process.env, INFRASTRUCTURE_CONFIG = readInfrastructureConfiguration(env)) {
  if (env.RUNNERS_PER_VM !== undefined) bounded(env, "RUNNERS_PER_VM", 1, 16, 1);
  required(env, "GITHUB_REPO_OWNER", /^[A-Za-z0-9-]{1,39}$/);
  required(env, "GITHUB_REPO_NAME", /^[A-Za-z0-9_.-]{1,100}$/);
  if (env.ALLOWED_REPOS_JSON !== undefined) {
    parseAllowedRepositories(env, { requireAppConfig: Boolean(env.GITHUB_APP_ID) });
  }
  if (env.RUNNER_PROFILES_JSON !== undefined) {
    const profiles = parseRunnerProfiles(env, { mode: "controller" });
    if (profiles.length > 0 && INFRASTRUCTURE_CONFIG.PROVISIONING_TRANSPORT !== "cloud_run_direct") {
      throw new Error("Non-empty RUNNER_PROFILES_JSON requires cloud_run_direct transport");
    }
  }
  const activeProfileNames = new Set([
    DEFAULT_PROFILE_NAME,
    ...((INFRASTRUCTURE_CONFIG.RUNNER_PROFILES || []).map(p => p.name)),
  ]);
  for (const repo of INFRASTRUCTURE_CONFIG.ALLOWED_REPOSITORIES || []) {
    if (Array.isArray(repo.allowedProfiles)) {
      for (const prof of repo.allowedProfiles) {
        if (!activeProfileNames.has(prof)) {
          throw new Error(`Invalid allowedProfiles entry '${prof}' for ${repo.owner}/${repo.repo}`);
        }
      }
    }
  }
  required(env, "CLOUDBUILD_SERVICE_ACCOUNT", SA_EMAIL_RE);
  if (env.CLOUDBUILD_SERVICE_ACCOUNT === INFRASTRUCTURE_CONFIG.WORKER_SERVICE_ACCOUNT) throw new Error("Build and worker identities must differ");
  if (INFRASTRUCTURE_CONFIG.CONTROLLER_SERVICE_ACCOUNT === INFRASTRUCTURE_CONFIG.WORKER_SERVICE_ACCOUNT) throw new Error("Controller and worker identities must differ");
  if (!INFRASTRUCTURE_CONFIG.WEBHOOK_SECRET_VERSION.startsWith(`projects/${INFRASTRUCTURE_CONFIG.PROJECT_ID}/`)) throw new Error("Secret project mismatch");
  if (!INFRASTRUCTURE_CONFIG.WORKER_SERVICE_ACCOUNT.endsWith(`@${INFRASTRUCTURE_CONFIG.PROJECT_ID}.iam.gserviceaccount.com`)) throw new Error("Worker project mismatch");
}
module.exports = { parseRunnerZones, readInfrastructureConfiguration, validateConfiguration };
Object.defineProperty(module.exports, "INFRASTRUCTURE_CONFIG", {get: () => readInfrastructureConfiguration()});
