'use strict';
const { readBootstrapConfiguration, createBootstrapRuntime } = require('../bootstrap/bootstrap-runtime');
const { createGitHubAppRunnerAdapter, createSecretManagerPrivateKeyProvider } = require('../admission/github-app-runner-adapter');
const { createRetirementController } = require('../../cleanup-function/retirement-controller');
const { createActualJobAssociation } = require('../worker-control/actual-job-association');
const { createAllocationRecovery } = require('../recovery/allocation-recovery');
const { createLifecycleDispatcher } = require('../../cleanup-function/lifecycle-dispatcher');
const { createScheduledRecovery } = require('../recovery/scheduled-recovery');
const { createRepositoryScope, parseAllowedRepositories, resolveRunnerProfile, DEFAULT_PROFILE_NAME } = require('../../shared-domain/allocation-domain');
const { defaultRequiredLabels } = require('../admission/runner-labels');

// Source-only composition for the management identity. The caller supplies the
// controller's existing clients and canonical labels; no parallel state store.
// Real deployment, SDK and worker protocol qualification remain separate.
function createControllerProfile({ infrastructureConfig, firestore, compute, cloudBuild,
  environment, registeredLabels, allowedRepositories: suppliedAllowedRepositories,
  transportGuard = () => false,
  jitProviderLifetimeQualified = false, approvedQuiescence = false,
  runnerAdapter: injectedRunnerAdapter, workerControl,
  dispatchEnabled = false, workerDrainQualified = false, workerStopQualified = false,
  provisioning,isEligible,scheduledEnabled = false, authenticateInvocation = async () => null,
  expectedAudience, expectedCallerSubject, adminSubject = expectedCallerSubject, schedulerSubject }) {
  const appConfig = readBootstrapConfiguration(environment);
  const repositoryOwner = environment.GITHUB_REPO_OWNER;
  const repositoryName = environment.GITHUB_REPO_NAME;
  if (!repositoryOwner || !repositoryName ||
      !appConfig.privateKeyVersion.startsWith(`projects/${infrastructureConfig.PROJECT_ID}/`)) {
    throw new Error('CONTROLLER_PROFILE_INVALID');
  }
  const requiredLabels = (() => {
    const reqText = environment.REQUIRED_RUNNER_LABELS_B64
      ? Buffer.from(environment.REQUIRED_RUNNER_LABELS_B64, 'base64').toString('utf8')
      : environment.REQUIRED_RUNNER_LABELS;
    if (reqText === undefined || reqText === '') return undefined;
    try {
      return JSON.parse(reqText);
    } catch (_) {
      throw new Error('CONTROLLER_PROFILE_INVALID');
    }
  })();
  const repoScope = createRepositoryScope(
    suppliedAllowedRepositories ||
      (environment.ALLOWED_REPOS_JSON !== undefined
        ? parseAllowedRepositories(environment, { requireAppConfig: true })
        : [{ owner: repositoryOwner, repo: repositoryName, ...appConfig }])
  );
  const adapters = new Map();
  const resolveRunnerGroupId = (profile, target, defaultRunnerGroupId) => {
    const candidate = profile?.runnerGroupId ?? target?.runnerGroupId ?? defaultRunnerGroupId;
    if (typeof candidate === 'number') return Number.isSafeInteger(candidate) && candidate > 0 ? candidate : null;
    if (typeof candidate === 'string' && /^[1-9][0-9]{0,15}$/.test(candidate)) return Number(candidate);
    return null;
  };
  const getAdapter = (owner, repo, profileName) => {
    const target = repoScope.find(owner || repositoryOwner, repo || repositoryName);
    if (!target) throw new Error('CONTROLLER_PROFILE_INVALID');
    const resolvedProfile = (profileName && profileName !== DEFAULT_PROFILE_NAME)
      ? (infrastructureConfig.RUNNER_PROFILES || []).find(p => p.name === profileName)
      : null;
    if (profileName && profileName !== DEFAULT_PROFILE_NAME && !resolvedProfile) {
      throw new Error('CONTROLLER_PROFILE_INVALID');
    }
    const effectiveRunnerGroupId = resolveRunnerGroupId(resolvedProfile, target, appConfig.runnerGroupId);
    if (!effectiveRunnerGroupId) throw new Error('CONTROLLER_PROFILE_INVALID');
    const adapterKey = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}/rg:${effectiveRunnerGroupId}`;
    if (!adapters.has(adapterKey)) adapters.set(adapterKey, (async () => {
      const { SecretManagerServiceClient } = require('@google-cloud/secret-manager');
      const resolved = { ...appConfig, ...target, runnerGroupId: effectiveRunnerGroupId };
      const privateKeyProvider = createSecretManagerPrivateKeyProvider({
        secretVersion: resolved.privateKeyVersion,
        secretManagerClient: new SecretManagerServiceClient() });
      const orgOptions = infrastructureConfig.ORG_RUNNER_REGISTRATION === true
        ? { orgRunnerRegistration: true, orgLogin: infrastructureConfig.GITHUB_ORG_LOGIN, orgId: infrastructureConfig.GITHUB_ORG_ID }
        : {};
      return createGitHubAppRunnerAdapter({ ...resolved, ...orgOptions, repositoryOwner: target.owner,
        repositoryName: target.repo, privateKeyProvider });
    })());
    return adapters.get(adapterKey);
  };
  const hasProfileRunnerGroups = Array.isArray(infrastructureConfig.RUNNER_PROFILES) &&
    infrastructureConfig.RUNNER_PROFILES.some(p => p && p.runnerGroupId !== undefined && p.runnerGroupId !== null);
  const needsLockstepBootstrap = infrastructureConfig.ORG_RUNNER_REGISTRATION === true || hasProfileRunnerGroups;
  // Lockstep override: bootstrap-runtime.js does not receive org registration
  // flags or profile runnerGroupId overrides. Reuse canonical store, verifier,
  // broker, and HTTP handler while routing mintJit through the same getAdapter
  // used by inspectOwnedRunner, listRunnerPage, and deregisterOwnedRunner.
  const bootstrap = needsLockstepBootstrap ? (() => {
    let initialized;
    const build = async () => {
      if (initialized) return initialized;
      initialized = (async () => {
        const cfg = infrastructureConfig;
        if (!cfg || !firestore || typeof cfg.ALLOCATION_BROKER_URL !== 'string' ||
            typeof cfg.FIRESTORE_DATABASE_ID !== 'string' ||
            typeof cfg.WORKER_SERVICE_ACCOUNT_UNIQUE_ID !== 'string') {
          throw new Error('BOOTSTRAP_INVALID');
        }
        const url = new URL(cfg.ALLOCATION_BROKER_URL);
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
          throw new Error('BOOTSTRAP_INVALID');
        }
        const { createAllocationBootstrapStore } = require('../bootstrap/allocation-bootstrap-store');
        const { createGoogleManagedInstanceVerifier } = require('../bootstrap/managed-instance-verifier');
        const { createAllocationBootstrapBroker } = require('../bootstrap/allocation-bootstrap-broker');
        const { createBootstrapHttpHandler } = require('../bootstrap/bootstrap-http');
        const store = createAllocationBootstrapStore({
          firestore,
          project: cfg.PROJECT_ID,
          zone: cfg.DEFAULT_ZONE,
          zones: cfg.RUNNER_ZONES,
          repositoryOwner,
          repositoryName,
          allowedRepositories: repoScope.entries,
          workerServiceAccountEmail: cfg.WORKER_SERVICE_ACCOUNT,
          workerServiceAccountUniqueId: cfg.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
          registeredLabels,
          routingLabel: environment.RUNNER_ROUTING_LABEL,
          requiredLabels,
          runnerProfiles: cfg.RUNNER_PROFILES,
        });
        const verifyIdentity = createGoogleManagedInstanceVerifier({
          audience: cfg.ALLOCATION_BROKER_URL,
          workerEgressMode: cfg.WORKER_EGRESS_MODE,
        });
        const github = {
          async mintJit(input) {
            return (await getAdapter(input.repositoryOwner, input.repositoryName, input.profileName)).mintJit(input);
          },
        };
        const broker = createAllocationBootstrapBroker({ store, verifyIdentity, github,
          jitProviderLifetimeQualified,
          gcsCacheBucket: cfg.GCS_BUILD_CACHE_BUCKET || null,
          runnerProfiles: cfg.RUNNER_PROFILES,
          allowedRepositories: repoScope.entries });
        return { broker, handler: createBootstrapHttpHandler({ broker, transportGuard }) };
      })();
      return initialized;
    };
    return {
      async handle(req, res) {
        try {
          if (!await transportGuard(req)) return res.status(403).json({ ok: false, code: 'BOOTSTRAP_IDENTITY_REJECTED' });
          if (jitProviderLifetimeQualified !== true) {
            return res.status(503).json({ ok: false, code: 'BOOTSTRAP_UNAVAILABLE' });
          }
          return (await build()).handler(req, res);
        } catch (_) {
          return res.status(503).json({ ok: false, code: 'BOOTSTRAP_UNAVAILABLE' });
        }
      },
    };
  })() : createBootstrapRuntime({ infrastructureConfig, firestore,
    repositoryOwner, repositoryName, allowedRepositories: repoScope.entries, registeredLabels,
    routingLabel: environment.RUNNER_ROUTING_LABEL, requiredLabels, appConfig,
    transportGuard, jitProviderLifetimeQualified });
  const runnerAdapter = injectedRunnerAdapter || {
    async inspectOwnedRunner(input) { return (await getAdapter(input?.repositoryOwner, input?.repositoryName, input?.profileName)).inspectOwnedRunner(input); },
    async listRunnerPage(input) { return (await getAdapter(input?.repositoryOwner, input?.repositoryName, input?.profileName)).listRunnerPage(input); },
    async deregisterOwnedRunner(input) { return (await getAdapter(input?.repositoryOwner, input?.repositoryName, input?.profileName)).deregisterOwnedRunner(input); }
  };
  const retirement = createRetirementController({ firestore, compute, runnerAdapter,
    projectId: infrastructureConfig.PROJECT_ID, repositoryOwner, repositoryName,
    allowedRepositories: repoScope.entries,
    brokerUrl: infrastructureConfig.ALLOCATION_BROKER_URL,
    workerServiceAccountEmail: infrastructureConfig.WORKER_SERVICE_ACCOUNT,
    workerServiceAccountUniqueId: infrastructureConfig.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
    approvedQuiescence,workerStopQualified });
  const association = createActualJobAssociation({ firestore, repositoryOwner, repositoryName,
    allowedRepositories: repoScope.entries });
  const recovery = createAllocationRecovery({ firestore, compute, cloudBuild,
    project: infrastructureConfig.PROJECT_ID, zone: infrastructureConfig.DEFAULT_ZONE,
    zones: infrastructureConfig.RUNNER_ZONES,
    repositoryOwner, repositoryName, allowedRepositories: repoScope.entries,
    runnerProfiles: infrastructureConfig.RUNNER_PROFILES,
    workerServiceAccountEmail: infrastructureConfig.WORKER_SERVICE_ACCOUNT,
    workerServiceAccountUniqueId: infrastructureConfig.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
    brokerUrl: infrastructureConfig.ALLOCATION_BROKER_URL,
    bootstrapTTLms: infrastructureConfig.BOOTSTRAP_TTL_MS,
    registeredLabels, routingLabel: environment.RUNNER_ROUTING_LABEL, requiredLabels,
    workerEgressMode: infrastructureConfig.WORKER_EGRESS_MODE });
  const dispatcher = createLifecycleDispatcher({firestore, compute, runnerAdapter, workerControl,
    projectId: infrastructureConfig.PROJECT_ID, repositoryOwner, repositoryName,
    allowedRepositories: repoScope.entries,
    dispatchEnabled, workerDrainQualified, workerStopQualified, approvedQuiescence});
  const runnerProfiles = infrastructureConfig.RUNNER_PROFILES || [];
  const resolveProfile = runnerProfiles.length > 0 ? event => {
    const defaultProfile = {
      name: DEFAULT_PROFILE_NAME,
      instanceTemplateName: infrastructureConfig.INSTANCE_TEMPLATE_NAME,
      routingLabel: environment.RUNNER_ROUTING_LABEL,
      requiredRunnerLabels: requiredLabels || defaultRequiredLabels(environment.RUNNER_ROUTING_LABEL),
      registeredRunnerLabels: registeredLabels,
      maxRunnerVms: infrastructureConfig.MAX_RUNNER_VMS,
      runnersPerVm: infrastructureConfig.RUNNERS_PER_VM,
      zones: infrastructureConfig.RUNNER_ZONES,
    };
    return resolveRunnerProfile(event.labels, runnerProfiles, defaultProfile);
  } : null;
  const waitingRecovery = require('../recovery/waiting-recovery').createWaitingRecovery({firestore,provisioning,isEligible,resolveProfile,batchSize:infrastructureConfig.RECONCILIATION_BATCH_SIZE});
  const hasWarmProfiles = runnerProfiles.some(p => Number.isSafeInteger(p?.minWarmVms) && p.minWarmVms > 0);
  const warmPoolDispatcher = hasWarmProfiles && environment.PROVISIONER_URL
    ? require('../provisioning/provisioner-dispatcher').createProvisionerDispatcher({
        transport: 'cloud_run_direct',
        project: infrastructureConfig.PROJECT_ID,
        zone: infrastructureConfig.DEFAULT_ZONE,
        runnersPerVm: infrastructureConfig.RUNNERS_PER_VM,
        provisionerUrl: environment.PROVISIONER_URL,
        cloudTasksQueuePath: environment.CLOUD_TASKS_QUEUE_PATH,
        controllerServiceAccount: environment.CONTROLLER_SERVICE_ACCOUNT,
      })
    : null;
  const warmPoolReconciler = warmPoolDispatcher
    ? require('../recovery/warm-pool-reconciler').createWarmPoolReconciler({
        firestore,
        compute,
        createWarmVm: req => warmPoolDispatcher.dispatchWarmStandby(req),
        project: infrastructureConfig.PROJECT_ID,
        zone: infrastructureConfig.DEFAULT_ZONE,
        allowedRepositories: repoScope.entries,
        runnerProfiles,
        workerServiceAccountEmail: infrastructureConfig.WORKER_SERVICE_ACCOUNT,
        workerServiceAccountUniqueId: infrastructureConfig.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
        brokerUrl: infrastructureConfig.ALLOCATION_BROKER_URL,
        enabled: scheduledEnabled === true,
        approvedQuiescence,
      })
    : null;
  const scheduler = createScheduledRecovery({firestore, recovery, retirement, dispatcher, waitingRecovery, warmPoolReconciler,
    enabled: scheduledEnabled, batchSize: infrastructureConfig.RECONCILIATION_BATCH_SIZE,
    authenticateInvocation, expectedAudience, expectedCallerSubject, adminSubject, schedulerSubject});
  return Object.freeze({ bootstrap, retirement, association, recovery, dispatcher, scheduler });
}
module.exports = { createControllerProfile };
