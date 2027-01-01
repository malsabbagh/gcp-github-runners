const { SecretManagerServiceClient } = require("@google-cloud/secret-manager");
const { Firestore } = require("@google-cloud/firestore");
const { InstancesClient } = require("@google-cloud/compute");
const crypto = require("node:crypto");
const { coordinator, identity, BuildNotSubmitted } = require("../provisioning/provisioning-state");
const { createProvisionerDispatcher } = require("../provisioning/provisioner-dispatcher");
const { validRoutingLabels } = require("./runner-labels");
const { createActualJobAssociation } = require("../worker-control/actual-job-association");
const { createAllocationRecovery } = require("../recovery/allocation-recovery");
const { readInfrastructureConfiguration, validateConfiguration } = require("../runtime/infrastructure-config");
const { readBootstrapConfiguration } = require("../bootstrap/bootstrap-runtime");
const { createGitHubAppRunnerAdapter, createSecretManagerPrivateKeyProvider } = require("./github-app-runner-adapter");
const {
  createRepositoryScope,
  parseAllowedRepositories,
  synthesizeOrgRepoConfig,
  DEFAULT_PROFILE_NAME,
  resolveRunnerProfile,
} = require("../../shared-domain/allocation-domain");


function createWebhookRuntime({environment = process.env, infrastructureConfig, clients = {}} = {}) {
const INFRASTRUCTURE_CONFIG = infrastructureConfig || readInfrastructureConfiguration(environment);
// Initialize clients
const cloudBuild = clients.cloudBuild || null;
const computeClient = clients.compute || new InstancesClient();
const secretManager = clients.secretManager || new SecretManagerServiceClient({
  projectId: INFRASTRUCTURE_CONFIG.PROJECT_ID,
});
const firestore = clients.firestore || new Firestore({
  databaseId: INFRASTRUCTURE_CONFIG.FIRESTORE_DATABASE_ID,
});

// Validate configuration on startup
validateConfiguration(environment, INFRASTRUCTURE_CONFIG);

// Configuration from infrastructure config
const PROJECT_ID = INFRASTRUCTURE_CONFIG.PROJECT_ID;
const WEBHOOK_SECRET_VERSION = INFRASTRUCTURE_CONFIG.WEBHOOK_SECRET_VERSION;
const DEFAULT_ZONE = INFRASTRUCTURE_CONFIG.DEFAULT_ZONE;
const INSTANCE_TEMPLATE_NAME = INFRASTRUCTURE_CONFIG.INSTANCE_TEMPLATE_NAME;

// Log the project ID for debugging


// Firestore collections (only for event processing)
const EVENTS_COLLECTION = INFRASTRUCTURE_CONFIG.EVENTS_COLLECTION;

// Configuration
const MAX_RUNNER_VMS = INFRASTRUCTURE_CONFIG.MAX_RUNNER_VMS;
const RUNNERS_PER_VM = INFRASTRUCTURE_CONFIG.RUNNERS_PER_VM;
const runnerProfiles = INFRASTRUCTURE_CONFIG.RUNNER_PROFILES || [];
const orgLogin = INFRASTRUCTURE_CONFIG.GITHUB_ORG_LOGIN;
const orgId = INFRASTRUCTURE_CONFIG.GITHUB_ORG_ID;
const orgEnabled = Boolean(orgLogin && orgId);
const orgAdmissionMode = orgEnabled ? (INFRASTRUCTURE_CONFIG.ORG_ADMISSION_MODE || "explicit_allowlist") : null;
const orgRunnerRegistration = orgEnabled && INFRASTRUCTURE_CONFIG.ORG_RUNNER_REGISTRATION === true;
const repoScope = createRepositoryScope(
  environment.ALLOWED_REPOS_JSON !== undefined
    ? parseAllowedRepositories(environment, { requireAppConfig: false })
    : [{ owner: environment.GITHUB_REPO_OWNER, repo: environment.GITHUB_REPO_NAME,
         ...(environment.GITHUB_WEBHOOK_SECRET_VERSION ? { webhookSecretVersion: environment.GITHUB_WEBHOOK_SECRET_VERSION } : {}),
         ...(environment.GITHUB_REPOSITORY_ID ? { repositoryId: Number(environment.GITHUB_REPOSITORY_ID) } : {}),
         ...(environment.GITHUB_APP_ID ? { appId: Number(environment.GITHUB_APP_ID) } : {}),
         ...(environment.GITHUB_APP_INSTALLATION_ID ? { installationId: Number(environment.GITHUB_APP_INSTALLATION_ID) } : {}),
         ...(environment.RUNNER_GROUP_ID ? { runnerGroupId: Number(environment.RUNNER_GROUP_ID) } : {}),
         ...(environment.GITHUB_APP_PRIVATE_KEY_VERSION ? { privateKeyVersion: environment.GITHUB_APP_PRIVATE_KEY_VERSION } : {}) }]
);
const configuredWebhookSecretVersions = (() => {
  const versions = repoScope.uniqueWebhookSecretVersions();
  return versions.length ? versions : [WEBHOOK_SECRET_VERSION];
})();

/**
 * Check if an event has already been processed (for idempotency)
 */
async function isEventProcessed(eventId) {
  try {
    const doc = await firestore
      .collection(EVENTS_COLLECTION)
      .doc(eventId)
      .get();
    return doc.exists && Boolean(doc.data().processed_at);
  } catch (error) {
    console.error("Error checking if event is processed:");
    throw error; // State-store errors must not bypass idempotency
  }
}

/**
 * Mark an event as processed
 */
async function markEventProcessed(eventId, eventData) {
  try {
    // Clean undefined values from eventData to avoid Firestore validation errors
    const cleanEventData = JSON.parse(
      JSON.stringify(eventData, (key, value) => {
        return value === undefined ? null : value;
      })
    );

    await firestore.collection(EVENTS_COLLECTION).doc(eventId).set({
      event_id: eventId,
      processed_at: new Date(),
      event_data: cleanEventData,
    });
  } catch (error) {
    console.error("Error marking event as processed:");
    throw error;
  }
}

/**
 * Get webhook secret(s) from Secret Manager
 */
async function getWebhookSecrets() {
  const results = [];
  let lastError = null;
  for (const versionName of configuredWebhookSecretVersions) {
    try {
      const [version] = await secretManager.accessSecretVersion({
        name: versionName,
      });
      results.push({ versionName, secret: version.payload.data.toString() });
    } catch (error) {
      lastError = error;
      console.error("Error getting webhook secret:");
    }
  }
  if (results.length === 0) {
    throw lastError || new Error("Webhook secret unavailable");
  }
  return results;
}

/**
 * Verify GitHub webhook signature
 */
function verifySignature(payload, signature, secret) {
  if (typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature) || !secret) {
    return false;
  }

  if (!signature.startsWith("sha256=")) {
    return false;
  }

  const expectedSignature =
    "sha256=" +
    crypto.createHmac("sha256", secret).update(payload, "utf8").digest("hex");

  try {
    // Ensure both signatures have the same length before comparing
    if (signature.length !== expectedSignature.length) {
      console.error("Signature length mismatch:", {
        received: signature.length,
        expected: expectedSignature.length,
      });
      return false;
    }

    return crypto.timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expectedSignature)
    );
  } catch (error) {
    console.error("Signature verification failed:");
    return false;
  }
}

// Management-only asynchronous provisioning; worker bootstrap is allocation-bound.
const dispatcher = createProvisionerDispatcher({
  transport: INFRASTRUCTURE_CONFIG.PROVISIONING_TRANSPORT || "cloud_run_direct",
  project: PROJECT_ID,
  zone: DEFAULT_ZONE,
  runnersPerVm: RUNNERS_PER_VM,
  provisionerUrl: INFRASTRUCTURE_CONFIG.PROVISIONER_URL,
  cloudTasksQueuePath: INFRASTRUCTURE_CONFIG.CLOUD_TASKS_QUEUE_PATH,
  controllerServiceAccount: INFRASTRUCTURE_CONFIG.CONTROLLER_SERVICE_ACCOUNT,
  authClient: clients.authClient,
  fetchImpl: clients.fetchImpl,
  authorizeDemand,
});
async function createVMInstance(owner, repo, branch = null, allocation = null, token = null, event = null, reservation = undefined) {
  return dispatcher.dispatch(owner, repo, branch, allocation, token, event, reservation);
}

function registeredLabels() {
  const labels = JSON.parse(environment.RUNNER_LABELS_JSON || "null");
  const routing = environment.RUNNER_ROUTING_LABEL;
  if (!validRoutingLabels(labels, routing)) {
    throw new Error("Dedicated registered runner labels required");
  }
  return labels;
}
function requiredLabels() {
  const text = environment.REQUIRED_RUNNER_LABELS_B64 ? Buffer.from(environment.REQUIRED_RUNNER_LABELS_B64, "base64").toString("utf8") : environment.REQUIRED_RUNNER_LABELS;
  const labels = JSON.parse(text || "null");
  const registered = registeredLabels();
  if (!Array.isArray(labels) || !labels.includes("self-hosted") || !labels.includes(environment.RUNNER_ROUTING_LABEL) ||
      !labels.every(v => registered.includes(v))) throw new Error("Invalid required labels");
  return labels;
}
function getDefaultProfile() {
  return Object.freeze({
    name: DEFAULT_PROFILE_NAME,
    instanceTemplateName: INSTANCE_TEMPLATE_NAME,
    routingLabel: environment.RUNNER_ROUTING_LABEL,
    requiredRunnerLabels: requiredLabels(),
    registeredRunnerLabels: registeredLabels(),
    maxRunnerVms: MAX_RUNNER_VMS,
    runnersPerVm: RUNNERS_PER_VM,
    zones: INFRASTRUCTURE_CONFIG.RUNNER_ZONES || [DEFAULT_ZONE],
    ...(INFRASTRUCTURE_CONFIG.PILOT_WORKER_MAX_RUNTIME_SECONDS !== undefined
      ? { pilotWorkerMaxRuntimeSeconds: INFRASTRUCTURE_CONFIG.PILOT_WORKER_MAX_RUNTIME_SECONDS } : {}),
  });
}
function resolveProfile(event) {
  if (!Array.isArray(event?.labels)) return null;
  return resolveRunnerProfile(event.labels, runnerProfiles, getDefaultProfile());
}
function buildOrgBaseConfig(existingRepoConfig) {
  return {
    projectId: PROJECT_ID,
    appId: existingRepoConfig?.appId ?? environment.GITHUB_APP_ID,
    installationId: existingRepoConfig?.installationId ?? environment.GITHUB_APP_INSTALLATION_ID,
    runnerGroupId: existingRepoConfig?.runnerGroupId ?? environment.RUNNER_GROUP_ID,
    privateKeyVersion: existingRepoConfig?.privateKeyVersion ?? environment.GITHUB_APP_PRIVATE_KEY_VERSION,
    webhookSecretVersion: existingRepoConfig?.webhookSecretVersion ?? WEBHOOK_SECRET_VERSION,
    ...(existingRepoConfig?.allowedProfiles ? { allowedProfiles: existingRepoConfig.allowedProfiles } : {}),
  };
}
function validateOrgPayload(eventData, existingRepoConfig) {
  const synthesized = synthesizeOrgRepoConfig({
    orgLogin,
    orgId,
    organization: eventData.organization,
    repository: eventData.repository,
    baseConfig: buildOrgBaseConfig(existingRepoConfig),
  });
  if (existingRepoConfig && existingRepoConfig.repositoryId !== undefined &&
      existingRepoConfig.repositoryId !== synthesized.repositoryId) {
    throw new Error("Repository ID mismatch");
  }
  return synthesized;
}
function resolveEligibleRepo(event) {
  const existing = repoScope.find(event?.repo_owner, event?.repo_name);
  if (orgEnabled) {
    if (!existing && orgAdmissionMode !== "all_org_private_repos") return null;
    try {
      const synthesized = synthesizeOrgRepoConfig({
        orgLogin,
        orgId,
        ...(event?.repo_org_id !== undefined ? { organization: { id: event.repo_org_id, login: event.repo_owner } } : {}),
        repository: {
          id: event?.repo_id,
          name: event?.repo_name,
          private: event?.repo_private,
          visibility: event?.repo_visibility,
          archived: event?.repo_archived,
          owner: { id: event?.repo_owner_id, login: event?.repo_owner, type: "Organization" },
        },
        baseConfig: buildOrgBaseConfig(existing),
      });
      if (existing && existing.repositoryId !== undefined && existing.repositoryId !== synthesized.repositoryId) {
        return null;
      }
      return synthesized;
    } catch (_) {
      return null;
    }
  }
  return existing;
}
function eligible(event) {
  if (!environment.GITHUB_REPO_OWNER || !environment.GITHUB_REPO_NAME || !environment.CLOUDBUILD_SERVICE_ACCOUNT) throw new Error("Missing managed provisioning configuration");
  if (!Array.isArray(event.labels)) return false;
  const scopedEntry = repoScope.find(event.repo_owner, event.repo_name);
  const dynamicOrgAllowed = !scopedEntry && orgEnabled && orgAdmissionMode === "all_org_private_repos" &&
    Boolean(resolveEligibleRepo(event));
  if (!scopedEntry && !dynamicOrgAllowed) return false;
  const profileAllowed = profileName => scopedEntry
    ? repoScope.allowsProfile(event.repo_owner, event.repo_name, profileName)
    : true;
  if (runnerProfiles.length > 0) {
    const profile = resolveProfile(event);
    return Boolean(profile && profileAllowed(profile.name));
  }
  const registered = registeredLabels();
  return event.labels.every(label => registered.includes(label)) &&
    requiredLabels().every(label => event.labels.includes(label)) &&
    profileAllowed(DEFAULT_PROFILE_NAME);
}
const repositoryAdapters = new Map();
const MAX_DYNAMIC_ADAPTERS = 128;
function resolveRunnerGroupId(profile, target, defaultRunnerGroupId) {
  const candidate = profile?.runnerGroupId ?? target?.runnerGroupId ?? defaultRunnerGroupId;
  if (typeof candidate === "number") return Number.isSafeInteger(candidate) && candidate > 0 ? candidate : null;
  if (typeof candidate === "string" && /^[1-9][0-9]{0,15}$/.test(candidate)) return Number(candidate);
  return null;
}
async function verifyPrivateRepository(repoConfig, profile = null) {
  if (clients.verifyPrivateRepository) return clients.verifyPrivateRepository(repoConfig, profile);
  const target = repoConfig || repoScope.entries[0];
  try {
    const fallbackAppConfig = readBootstrapConfiguration(environment);
    const effectiveRunnerGroupId = resolveRunnerGroupId(profile, target, fallbackAppConfig.runnerGroupId);
    if (!effectiveRunnerGroupId) throw Error('Repository configuration invalid');
    const adapterKey = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}/rg:${effectiveRunnerGroupId}`;
    if (!repositoryAdapters.has(adapterKey)) {
      if (repositoryAdapters.size >= MAX_DYNAMIC_ADAPTERS) {
        const oldest = repositoryAdapters.keys().next().value;
        repositoryAdapters.delete(oldest);
      }
      const appConfig = {
        appId: target.appId ?? fallbackAppConfig.appId,
        installationId: target.installationId ?? fallbackAppConfig.installationId,
        repositoryId: target.repositoryId ?? fallbackAppConfig.repositoryId,
        runnerGroupId: effectiveRunnerGroupId,
        privateKeyVersion: target.privateKeyVersion ?? fallbackAppConfig.privateKeyVersion,
        jitReleaseWindowMs: fallbackAppConfig.jitReleaseWindowMs,
        ...(orgRunnerRegistration ? { orgRunnerRegistration: true, orgLogin, orgId } : {}),
      };
      if (!appConfig.privateKeyVersion.startsWith(`projects/${PROJECT_ID}/`)) throw Error('Repository configuration invalid');
      repositoryAdapters.set(adapterKey, createGitHubAppRunnerAdapter({...appConfig,
        repositoryOwner: target.owner, repositoryName: target.repo,
        privateKeyProvider: createSecretManagerPrivateKeyProvider({secretVersion: appConfig.privateKeyVersion, secretManagerClient: secretManager})}));
    }
    return (await repositoryAdapters.get(adapterKey)).verifyPrivateRepository();
  } catch (_) {
    for (const key of [...repositoryAdapters.keys()]) {
      if (key.startsWith(`${target.owner.toLowerCase()}/${target.repo.toLowerCase()}/`)) repositoryAdapters.delete(key);
    }
    throw Error('Repository verification unavailable');
  }
}
async function authorizeDemand(event) {
  const repoConfig = resolveEligibleRepo(event);
  const repositoryId = repoConfig?.repositoryId !== undefined
    ? String(repoConfig.repositoryId)
    : environment.GITHUB_REPOSITORY_ID;
  if (!eligible(event) || !repoConfig || event.verifiedWebhook !== true || event.repo_private !== true ||
      typeof repositoryId !== 'string' || !/^[1-9][0-9]{0,15}$/.test(repositoryId) ||
      !Number.isSafeInteger(Number(repositoryId)) || event.repo_id !== Number(repositoryId)) return false;
  const profile = runnerProfiles.length > 0 ? resolveProfile(event) : null;
  try { return await verifyPrivateRepository(repoConfig, profile) === true; }
  catch (_) { const error = Error('Repository verification unavailable'); error.code = 'REPOSITORY_UNAVAILABLE'; throw error; }
}
const actualAssociations = createActualJobAssociation({ firestore,
  repositoryOwner: environment.GITHUB_REPO_OWNER, repositoryName: environment.GITHUB_REPO_NAME,
  allowedRepositories: repoScope.entries });
const dynamicAssociationObservers = new Map();
function getAssociationObserver(targetRepo) {
  if (repoScope.includes(targetRepo.owner, targetRepo.repo)) return actualAssociations;
  const key = `${targetRepo.owner.toLowerCase()}/${targetRepo.repo.toLowerCase()}`;
  if (!dynamicAssociationObservers.has(key)) {
    if (dynamicAssociationObservers.size >= MAX_DYNAMIC_ADAPTERS) {
      const oldest = dynamicAssociationObservers.keys().next().value;
      dynamicAssociationObservers.delete(oldest);
    }
    dynamicAssociationObservers.set(key, createActualJobAssociation({
      firestore,
      repositoryOwner: environment.GITHUB_REPO_OWNER,
      repositoryName: environment.GITHUB_REPO_NAME,
      allowedRepositories: [...repoScope.entries, targetRepo],
    }));
  }
  return dynamicAssociationObservers.get(key);
}
const recovery = createAllocationRecovery({ firestore, compute: computeClient, cloudBuild,
  project: PROJECT_ID, zone: DEFAULT_ZONE,
  zones: INFRASTRUCTURE_CONFIG.RUNNER_ZONES,
  repositoryOwner: environment.GITHUB_REPO_OWNER, repositoryName: environment.GITHUB_REPO_NAME,
  allowedRepositories: repoScope.entries,
  runnerProfiles,
  workerServiceAccountEmail: INFRASTRUCTURE_CONFIG.WORKER_SERVICE_ACCOUNT,
  workerServiceAccountUniqueId: INFRASTRUCTURE_CONFIG.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
  brokerUrl: INFRASTRUCTURE_CONFIG.ALLOCATION_BROKER_URL,
  bootstrapTTLms: INFRASTRUCTURE_CONFIG.BOOTSTRAP_TTL_MS,
  registeredLabels: registeredLabels(), routingLabel: environment.RUNNER_ROUTING_LABEL });
const coreProvisioning = coordinator({ firestore, cloudBuild, compute: computeClient, recovery,
  project: PROJECT_ID, zone: DEFAULT_ZONE, limit: MAX_RUNNER_VMS, runnersPerVm: RUNNERS_PER_VM,
  instanceTemplateName: INSTANCE_TEMPLATE_NAME,
  runnerProfiles,
  resolveProfile: runnerProfiles.length > 0 ? resolveProfile : null,
  allowedRepositories: repoScope.entries,
  workerServiceAccountEmail: INFRASTRUCTURE_CONFIG.WORKER_SERVICE_ACCOUNT,
  workerServiceAccountUniqueId: INFRASTRUCTURE_CONFIG.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
  brokerUrl: INFRASTRUCTURE_CONFIG.ALLOCATION_BROKER_URL,
  bootstrapTTLms: INFRASTRUCTURE_CONFIG.BOOTSTRAP_TTL_MS,
  recoveryBatchSize: INFRASTRUCTURE_CONFIG.RECONCILIATION_BATCH_SIZE,
  createBuild: (event, allocation, token, reservation) => createVMInstance(event.repo_owner, event.repo_name, event.head_branch, allocation, token, event, reservation),
});

const provisioning = Object.freeze({...coreProvisioning,
  async provision(event) { return await authorizeDemand(event) ? coreProvisioning.provision(event) : 'denied'; }
});

/**
 * Process workflow_job events for autoscaling
 */
async function processWorkflowJobEvent(eventData) {
  if (eventData.action === "queued") return provisioning.provision(eventData);
  if (["completed", "cancelled"].includes(eventData.action)) await provisioning.complete(eventData);
  return "completed";
}

/**
 * Process workflow_run events for repository management
 */
async function processWorkflowRunEvent(eventData) {
  try {
    console.log("Workflow run received");

    if (eventData.action === "completed") {
      console.log("Workflow run completion received");
    }
  } catch (error) {
    console.error("Error processing workflow_run event:");
    throw error;
  }
}

/**
 * Main webhook handler
 */
async function webhookHandler(req, res) {
  try {
    // Only POST is allowed for webhook calls
    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }

    // Authenticate the exact received bytes before parsing or any state changes.
    const signature = req.headers["x-hub-signature-256"];

    // Use the raw body for signature verification
    let payload;
    if (!Buffer.isBuffer(req.rawBody)) return res.status(400).send("Raw body required");
    if (req.rawBody.length > 262144) return res.status(413).send("Payload too large");
    payload = req.rawBody;

    const event = req.headers["x-github-event"];

    // Only require delivery header for workflow_job events
    const deliveryId = req.headers["x-github-delivery"];
    if (event === "workflow_job" && !deliveryId) {
      return res.status(400).send("Missing x-github-delivery header.");
    }

    const webhookSecrets = await getWebhookSecrets();
    const matchedSecretVersions = new Set();
    for (const { versionName, secret } of webhookSecrets) {
      if (typeof secret !== "string" || !secret.trim() || secret.startsWith("placeholder-")) throw new Error("Webhook secret must be explicitly configured");
      if (verifySignature(payload, signature, secret)) matchedSecretVersions.add(versionName);
    }
    if (matchedSecretVersions.size === 0) return res.status(401).send("Unauthorized");
    let eventData;
    try { eventData = JSON.parse(payload.toString("utf8")); }
    catch { return res.status(400).send("Invalid JSON"); }

    // Only configured repositories (or verified org-private repos when org mode
    // is enabled) may create demand or completion records, and the raw signature
    // must match the bound webhook secret.
    const existingRepoConfig = repoScope.find(eventData.repository?.owner?.login, eventData.repository?.name);
    let repoConfig = existingRepoConfig;
    if (!orgEnabled) {
      if (!repoConfig) {
        return res.status(200).send("Repository outside configured scope");
      }
      const expectedSecretVersion = repoConfig.webhookSecretVersion || WEBHOOK_SECRET_VERSION;
      if (!matchedSecretVersions.has(expectedSecretVersion)) {
        return res.status(401).send("Unauthorized");
      }
    } else if (orgAdmissionMode === "all_org_private_repos") {
      const expectedSecretVersion = existingRepoConfig?.webhookSecretVersion || WEBHOOK_SECRET_VERSION;
      if (!matchedSecretVersions.has(expectedSecretVersion)) {
        return res.status(401).send("Unauthorized");
      }
      try {
        repoConfig = validateOrgPayload(eventData, existingRepoConfig);
      } catch (_) {
        return res.status(200).send("Repository not eligible for new demand");
      }
    } else {
      if (!existingRepoConfig) {
        return res.status(200).send("Repository outside configured scope");
      }
      const expectedSecretVersion = existingRepoConfig.webhookSecretVersion || WEBHOOK_SECRET_VERSION;
      if (!matchedSecretVersions.has(expectedSecretVersion)) {
        return res.status(401).send("Unauthorized");
      }
      try {
        repoConfig = validateOrgPayload(eventData, existingRepoConfig);
      } catch (_) {
        return res.status(200).send("Repository not eligible for new demand");
      }
    }

    // Process different types of events
    if (event === "workflow_job") {
      const action = eventData.action;
      const eventId =
        deliveryId ||
        `${event}-${action || "unknown"}-${
          eventData.repository?.id || "no-repo"
        }-${Date.now()}`;

      // Job state, not an untrusted delivery header, owns provisioning and
      // completion deduplication. Different actions must reach that boundary.
      const processedEventData = {
        action: action,
        job_id: eventData.workflow_job?.id,
        run_id: eventData.workflow_job?.run_id,
        run_attempt: eventData.workflow_job?.run_attempt || "1",
        repo_owner: orgEnabled ? repoConfig.owner : eventData.repository?.owner?.login,
        repo_name: orgEnabled ? repoConfig.repo : eventData.repository?.name,
        repo_id: orgEnabled ? repoConfig.repositoryId : eventData.repository?.id,
        repo_private: orgEnabled ? eventData.repository?.private === true : eventData.repository?.private,
        ...(orgEnabled ? {
          repo_visibility: eventData.repository?.visibility,
          repo_archived: eventData.repository?.archived === true,
          repo_owner_id: Number(eventData.repository?.owner?.id),
          repo_org_id: eventData.organization?.id !== undefined ? Number(eventData.organization.id) : orgId,
        } : {}),
        runner_name: eventData.workflow_job?.runner_name,
        runner_id: eventData.workflow_job?.runner_id,
        verifiedWebhook: true,
        labels: eventData.workflow_job?.labels || [],
        head_branch: eventData.workflow_job?.head_branch || "main",
        workflow_name: eventData.workflow_job?.workflow_name,
        trigger_actor: eventData.sender?.login,
        trigger_event: "unknown",
      };

      // Actual dispatch can differ from reserved demand and routing labels.
      // Authentication/repository checks above own admission; the observer then
      // requires the exact already-issued runner/claim/incarnation before writes.
      if (["in_progress", "completed"].includes(action)) {
        const observer = getAssociationObserver(repoConfig);
        const observed = await observer.observe(processedEventData);
        if (observed.reason === 'association_state_unavailable')
          return res.status(503).send('Actual job observation requires retry');
      }

      if (
        eligible(processedEventData) &&
        processedEventData.action
      ) {
        const state = await processWorkflowJobEvent(processedEventData);
        if (state === "denied") return res.status(200).send("Repository not eligible for new demand");
        if (state === "capacity") return res.status(503).send("Capacity unavailable; durable demand awaits scheduler");
        if (["submitting", "unknown"].includes(state)) return res.status(503).send("Provisioning outcome awaiting reconciliation");
        if (state === "pending") return res.status(202).send("Provisioning pending");
        await markEventProcessed(eventId, processedEventData);

        if (action === "queued") {
          return res.status(200).send("Already provisioned");
        }
        if (action === "completed" || action === "cancelled") {
          return res.status(200).send("Completion recorded");
        }
        return res.status(200).send("Event processed");
      } else {
        console.log("Skipping event - not for self-hosted runners");
        return res.status(200).send("Not a self-hosted job");
      }
    } else if (event === "workflow_run") {
      // Create a unique event ID for idempotency
      const eventId =
        deliveryId ||
        `${event}-${eventData.action || "unknown"}-${
          eventData.repository?.id || "no-repo"
        }-${Date.now()}`;

      if (await isEventProcessed(eventId)) {
        console.log("Event already processed");
        return res.status(200).send("Event already processed");
      }

      const processedEventData = {
        action: eventData.action,
        run_id: eventData.workflow_run?.id,
        repo_owner: eventData.repository?.owner?.login,
        repo_name: eventData.repository?.name,
        repo_id: eventData.repository?.id,
        repo_private: eventData.repository?.private,
        conclusion: eventData.workflow_run?.conclusion,
      };

      if (processedEventData.action) {
        await processWorkflowRunEvent(processedEventData);
        await markEventProcessed(eventId, processedEventData);

        return res.status(200).send("cleanup triggered");
      } else {
        console.log(`Workflow run without action - no processing required`);
        return res.status(200).send("Event received but no action required");
      }
    } else {
      console.log("Unhandled event type");
      return res.status(200).send("Event received but no action required");
    }
  } catch (error) {
    if (error.code === 'RUNNER_PROFILE_AMBIGUOUS') return res.status(409).send('Ambiguous runner profile match');
    if (error.code === 'REPOSITORY_DENIED') return res.status(200).send('Repository not eligible for new demand');
    if (error.code === 'REPOSITORY_UNAVAILABLE') return res.status(503).send('Repository verification requires retry');
    console.error("Error processing webhook:");
    return res.status(500).send("Internal Server Error");
  }
}


return {webhookHandler, verifySignature, createVMInstance, isEventProcessed, markEventProcessed, processWorkflowJobEvent, processWorkflowRunEvent, clients: {cloudBuild, compute: computeClient, secretManager, firestore}, infrastructureConfig: INFRASTRUCTURE_CONFIG, registeredLabels: registeredLabels(),provisioning,eligible,authorizeDemand,resolveProfile};
}
module.exports = {createWebhookRuntime};
