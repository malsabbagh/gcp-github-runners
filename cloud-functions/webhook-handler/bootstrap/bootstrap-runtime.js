'use strict';
const { BootstrapDenied, createAllocationBootstrapStore } = require('./allocation-bootstrap-store');
const { createGoogleManagedInstanceVerifier } = require('./managed-instance-verifier');
const { createGitHubAppRunnerAdapter, createSecretManagerPrivateKeyProvider } = require('../admission/github-app-runner-adapter');
const { createAllocationBootstrapBroker } = require('./allocation-bootstrap-broker');
const { createBootstrapHttpHandler } = require('./bootstrap-http');
const { createRepositoryScope } = require('../../shared-domain/allocation-domain');

function readBootstrapConfiguration(env) {
  const integer = name => {
    const raw = env[name];
    if (typeof raw !== 'string' || !/^[1-9][0-9]{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw)))
      throw new BootstrapDenied('BOOTSTRAP_INVALID');
    return Number(raw);
  };
  const privateKeyVersion = env.GITHUB_APP_PRIVATE_KEY_VERSION;
  if (typeof privateKeyVersion !== 'string' ||
      !/^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/[A-Za-z0-9_-]{1,255}\/versions\/[1-9][0-9]{0,17}$/.test(privateKeyVersion))
    throw new BootstrapDenied('BOOTSTRAP_INVALID');
  const release = integer('JIT_RELEASE_WINDOW_MS');
  if (release < 1000 || release > 600000) throw new BootstrapDenied('BOOTSTRAP_INVALID');
  return Object.freeze({ appId: integer('GITHUB_APP_ID'),
    installationId: integer('GITHUB_APP_INSTALLATION_ID'), repositoryId: integer('GITHUB_REPOSITORY_ID'),
    runnerGroupId: integer('RUNNER_GROUP_ID'), privateKeyVersion, jitReleaseWindowMs: release });
}

// Actual composition seam. Source-core supplies its SAME Firestore client,
// validated canonical labels and repository inputs; no second database/store.
// Creating the exported handler does not load SDKs, retrieve secrets or call APIs.
function createBootstrapRuntime({ infrastructureConfig, firestore,
  repositoryOwner, repositoryName, allowedRepositories, registeredLabels, routingLabel, requiredLabels, appConfig,
  transportGuard = () => false, jitProviderLifetimeQualified = false }) {
  let initialized;
  async function build() {
    if (initialized) return initialized;
    initialized = (async () => {
      const cfg = infrastructureConfig;
      if (!cfg || !firestore || !appConfig || typeof cfg.ALLOCATION_BROKER_URL !== 'string' ||
          typeof cfg.FIRESTORE_DATABASE_ID !== 'string' ||
          typeof cfg.WORKER_SERVICE_ACCOUNT_UNIQUE_ID !== 'string') throw new BootstrapDenied('BOOTSTRAP_INVALID');
      const url = new URL(cfg.ALLOCATION_BROKER_URL);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        throw new BootstrapDenied('BOOTSTRAP_INVALID');
      const repoScope = createRepositoryScope(allowedRepositories || [{ owner: repositoryOwner, repo: repositoryName, ...appConfig }]);
      const store = createAllocationBootstrapStore({ firestore, project: cfg.PROJECT_ID,
        zone: cfg.DEFAULT_ZONE, zones: cfg.RUNNER_ZONES, repositoryOwner, repositoryName,
        allowedRepositories: repoScope.entries,
        workerServiceAccountEmail: cfg.WORKER_SERVICE_ACCOUNT,
        workerServiceAccountUniqueId: cfg.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
        registeredLabels, routingLabel, requiredLabels, runnerProfiles: cfg.RUNNER_PROFILES });
      const verifyIdentity = createGoogleManagedInstanceVerifier({
        audience: cfg.ALLOCATION_BROKER_URL,
        workerEgressMode: cfg.WORKER_EGRESS_MODE,
      });
      const apps = new Map();
      const getApp = (owner, repo) => {
        const target = repoScope.find(owner, repo);
        if (!target) throw new BootstrapDenied('BOOTSTRAP_BINDING_REJECTED');
        const key = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}`;
        if (!apps.has(key)) apps.set(key, (async () => {
          const { SecretManagerServiceClient } = require('@google-cloud/secret-manager');
          const resolved = {
            appId: target.appId ?? appConfig.appId,
            installationId: target.installationId ?? appConfig.installationId,
            repositoryId: target.repositoryId ?? appConfig.repositoryId,
            runnerGroupId: target.runnerGroupId ?? appConfig.runnerGroupId,
            privateKeyVersion: target.privateKeyVersion ?? appConfig.privateKeyVersion,
            jitReleaseWindowMs: appConfig.jitReleaseWindowMs,
          };
          const privateKeyProvider = createSecretManagerPrivateKeyProvider({
            secretVersion: resolved.privateKeyVersion, secretManagerClient: new SecretManagerServiceClient() });
          return createGitHubAppRunnerAdapter({ ...resolved, repositoryOwner: target.owner,
            repositoryName: target.repo, privateKeyProvider });
        })());
        return apps.get(key);
      };
      // This is called only after durable claim. Readiness never retrieves a key.
      const github = { async mintJit(input) { return (await getApp(input.repositoryOwner, input.repositoryName)).mintJit(input); } };
      const broker = createAllocationBootstrapBroker({ store, verifyIdentity, github,
        jitProviderLifetimeQualified,
        gcsCacheBucket: cfg.GCS_BUILD_CACHE_BUCKET || null,
        runnerProfiles: cfg.RUNNER_PROFILES,
        allowedRepositories: repoScope.entries });
      return { broker, handler: createBootstrapHttpHandler({ broker, transportGuard }) };
    })();
    return initialized;
  }
  return {
    async handle(req, res) {
      try {
        if (!await transportGuard(req)) return res.status(403).json({ ok: false, code: 'BOOTSTRAP_IDENTITY_REJECTED' });
        if (jitProviderLifetimeQualified !== true)
          return res.status(503).json({ ok: false, code: 'BOOTSTRAP_UNAVAILABLE' });
        return (await build()).handler(req, res);
      } catch (_) { return res.status(503).json({ ok: false, code: 'BOOTSTRAP_UNAVAILABLE' }); }
    }
  };
}
module.exports = { readBootstrapConfiguration, createBootstrapRuntime };
