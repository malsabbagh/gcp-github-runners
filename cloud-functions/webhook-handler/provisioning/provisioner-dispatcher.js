'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const { BuildNotSubmitted } = require('./provisioning-state');

const MAX_CLOUDBUILD_ARG_CHARS = 7500;
const DEFINITIVE_HTTP_CODES = new Map([
  [400, 3],   // INVALID_ARGUMENT
  [401, 16],  // UNAUTHENTICATED
  [403, 7],   // PERMISSION_DENIED
  [412, 9],   // FAILED_PRECONDITION
  [429, 8],   // RESOURCE_EXHAUSTED
]);

function mapHttpRejection(status) {
  const code = DEFINITIVE_HTTP_CODES.get(status);
  const error = new Error(`Provisioner dispatch rejected with HTTP ${status}`);
  if (code !== undefined) error.code = code;
  return error;
}

function createProvisionerDispatcher({
  transport = 'cloud_build_legacy',
  project,
  zone,
  runnerZones,
  instanceTemplate,
  firestoreDatabaseId,
  maxRunnerVms,
  runnersPerVm = 1,
  builderImage,
  cloudBuildServiceAccount,
  workerServiceAccount,
  workerServiceAccountUniqueId,
  brokerUrl,
  pilotWorkerMaxRuntimeSeconds,
  bootstrapTTLms = 600000,
  reconciliationBatchSize = 20,
  vmCreationTimeoutSeconds = 600,
  allowedOwner,
  allowedRepo,
  allowedRepositories,
  registeredLabels,
  requiredLabels,
  routingLabel,
  provisionerUrl,
  cloudTasksQueuePath,
  controllerServiceAccount,
  cloudBuild,
  authClient,
  fetchImpl = globalThis.fetch,
  authorizeDemand,
  scriptPath = `${__dirname}/provision-runner.py`,
} = {}) {
  if (!['cloud_run_direct', 'cloud_build_legacy'].includes(transport)) {
    throw new Error('Invalid provisioning transport');
  }
  if (transport === 'cloud_run_direct') {
    if (typeof provisionerUrl !== 'string' || !provisionerUrl.startsWith('https://')) {
      throw new Error('PROVISIONER_URL required for cloud_run_direct');
    }
    if (cloudTasksQueuePath && !controllerServiceAccount) {
      throw new Error('CONTROLLER_SERVICE_ACCOUNT required for Cloud Tasks dispatch');
    }
  }

  let cachedAccessAuth;
  let cachedIdAuth;
  function getGoogleAuth(options) {
    const { GoogleAuth } = require('google-auth-library');
    return new GoogleAuth(options);
  }
  async function getAccessToken() {
    if (authClient && typeof authClient.getAccessToken === 'function') {
      const token = await authClient.getAccessToken();
      return typeof token === 'string' ? token : token?.token;
    }
    if (!cachedAccessAuth) {
      cachedAccessAuth = getGoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    }
    const token = await cachedAccessAuth.getAccessToken();
    const value = typeof token === 'string' ? token : token?.token;
    if (typeof value !== 'string' || !value) {
      throw new Error('Unable to acquire Cloud Tasks access token');
    }
    return value;
  }

  async function getIdToken(audience) {
    if (authClient && typeof authClient.getIdToken === 'function') {
      return authClient.getIdToken(audience);
    }
    if (!cachedIdAuth) {
      cachedIdAuth = getGoogleAuth();
    }
    const client = await cachedIdAuth.getIdTokenClient(audience);
    const headers = await client.getRequestHeaders(audience);
    const authHeader = headers?.Authorization || headers?.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      throw new Error('Unable to acquire provisioner OIDC token');
    }
    return authHeader.slice(7);
  }

  async function dispatchCloudBuild(owner, repo, allocation, token, event) {
    const script = fs.readFileSync(scriptPath, 'utf8');
    const scriptB64 = Buffer.from(script, 'utf8').toString('base64');
    const scriptSha256 = crypto.createHash('sha256').update(script, 'utf8').digest('hex');
    const scriptChunks = [];
    for (let i = 0; i < scriptB64.length; i += MAX_CLOUDBUILD_ARG_CHARS) {
      scriptChunks.push(scriptB64.slice(i, i + MAX_CLOUDBUILD_ARG_CHARS));
    }
    const resolvedRequired = typeof requiredLabels === 'function' ? requiredLabels() : requiredLabels;
    const resolvedRegistered = typeof registeredLabels === 'function' ? registeredLabels() : registeredLabels;
    const build = {
      serviceAccount: `projects/${project}/serviceAccounts/${cloudBuildServiceAccount}`,
      tags: [`runner-allocation-${allocation.key}`, `runner-reservation-${token}`],
      steps: [{
        name: builderImage,
        entrypoint: 'python3',
        env: [
          'ACTION=queued', `REPO_OWNER=${owner}`, `REPO_NAME=${repo}`,
          `ALLOWED_OWNER=${allowedOwner}`, `ALLOWED_REPO=${allowedRepo}`,
          ...(Array.isArray(allowedRepositories) && allowedRepositories.length > 1
            ? [`ALLOWED_REPOS_JSON=${JSON.stringify(allowedRepositories.map(({ owner, repo }) => ({ owner, repo })))}`]
            : []),
          `RUN_ID=${event.run_id}`, `JOB_ID=${event.job_id}`, `RUN_ATTEMPT=${event.run_attempt || '1'}`,
          `JOB_LABELS=${JSON.stringify(event.labels)}`, `REQUIRED_LABELS=${JSON.stringify(resolvedRequired)}`,
          `REGISTERED_LABELS=${JSON.stringify(resolvedRegistered)}`, `RUNNER_ROUTING_LABEL=${routingLabel}`,
          `PROJECT_ID=${project}`, `ZONE=${zone}`, `INSTANCE_TEMPLATE=${instanceTemplate}`,
          `RUNNER_ZONES=${JSON.stringify(Array.isArray(runnerZones) && runnerZones.length ? runnerZones : [zone])}`,
          `FIRESTORE_DATABASE_ID=${firestoreDatabaseId}`,
          `MAX_RUNNER_VMS=${maxRunnerVms}`, `RESERVATION_TOKEN=${token}`, 'BUILD_ID=$BUILD_ID',
          ...(runnersPerVm > 1 ? [`RUNNERS_PER_VM=${runnersPerVm}`] : []),
          `WORKER_SERVICE_ACCOUNT=${workerServiceAccount}`,
          `WORKER_SERVICE_ACCOUNT_UNIQUE_ID=${workerServiceAccountUniqueId}`,
          `ALLOCATION_BROKER_URL=${brokerUrl}`,
          ...(pilotWorkerMaxRuntimeSeconds === undefined ? [] :
            [`PILOT_WORKER_MAX_RUNTIME_SECONDS=${pilotWorkerMaxRuntimeSeconds}`]),
          `BOOTSTRAP_TTL_MS=${bootstrapTTLms}`,
          `RECONCILIATION_BATCH_SIZE=${reconciliationBatchSize}`,
        ],
        args: [
          '-c',
          "import base64,hashlib,sys; raw=base64.b64decode(''.join(sys.argv[2:])); assert hashlib.sha256(raw).hexdigest()==sys.argv[1]; sys.argv=['provision-runner.py']; exec(compile(raw.decode('utf-8'),'provision-runner.py','exec'),{'__name__':'__main__'})",
          scriptSha256,
          ...scriptChunks,
        ],
      }],
      timeout: { seconds: vmCreationTimeoutSeconds },
      options: { logging: 'CLOUD_LOGGING_ONLY' },
    };
    const [operation] = await cloudBuild.createBuild({ projectId: project, build });
    return operation;
  }

  async function dispatchCloudRunDirect(owner, repo, allocation, token, event, reservation = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('HTTP fetch unavailable');
    const attempt = String(event.run_attempt || '1');
    const payload = {
      allocationKey: allocation.key,
      token,
      name: allocation.name,
      zone: reservation.zone || zone,
      project,
      repoOwner: owner,
      repoName: repo,
      runId: String(event.run_id),
      jobId: String(event.job_id),
      runAttempt: attempt,
      runnersPerVm: reservation.runnersPerVm || runnersPerVm,
      bootstrapExpiresAtMs: reservation.bootstrapExpiresAtMs,
      attempt,
      ...(reservation.profileName ? { profileName: reservation.profileName } : {}),
      ...(reservation.instanceTemplateName ? { instanceTemplateName: reservation.instanceTemplateName } : {}),
    };
    const bodyText = JSON.stringify(payload);
    if (cloudTasksQueuePath) {
      const attemptTag = crypto.createHash('sha256')
        .update(`${allocation.key}:${token}:${attempt}:${payload.zone}:${payload.runnersPerVm}:${payload.bootstrapExpiresAtMs ?? ''}:${payload.profileName ?? ''}:${payload.instanceTemplateName ?? ''}`, 'utf8')
        .digest('hex')
        .slice(0, 12);
      const taskShortId = `prov-${allocation.key.slice(0, 24)}-${attemptTag}`;
      const taskName = `${cloudTasksQueuePath}/tasks/${taskShortId}`;
      const accessToken = await getAccessToken();
      const response = await fetchImpl(`https://cloudtasks.googleapis.com/v2/${cloudTasksQueuePath}/tasks`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          task: {
            name: taskName,
            httpRequest: {
              httpMethod: 'POST',
              url: provisionerUrl,
              headers: { 'Content-Type': 'application/json' },
              body: Buffer.from(bodyText, 'utf8').toString('base64'),
              oidcToken: {
                serviceAccountEmail: controllerServiceAccount,
                audience: provisionerUrl,
              },
            },
          },
        }),
      });
      if (response.status === 409) {
        return { metadata: { build: { id: `direct:${taskShortId}` } }, transport: 'cloud_run_direct', taskName, duplicate: true };
      }
      if (!response.ok) throw mapHttpRejection(response.status);
      return { metadata: { build: { id: `direct:${taskShortId}` } }, transport: 'cloud_run_direct', taskName };
    }
    const idToken = await getIdToken(provisionerUrl);
    const response = await fetchImpl(provisionerUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: bodyText,
    });
    if (!response.ok) throw mapHttpRejection(response.status);
    const body = await response.json();
    const id = body && typeof body === 'object' ? (body.operationName || body.requestId) : null;
    if (typeof id !== 'string' || !id) {
      throw new Error('Provisioner returned unexpected response shape');
    }
    return {
      metadata: { build: { id: `direct:${id}` } },
      transport: 'cloud_run_direct',
      operationName: body?.operationName || null,
      requestId: body?.requestId || null,
    };
  }

  async function dispatch(owner, repo, _branch = null, allocation = null, token = null, event = null, reservation = undefined) {
    if (!event || !allocation || !token) throw new Error('Durable reservation required');
    try {
      if (!await authorizeDemand(event)) {
        const error = new Error('Private repository admission denied');
        error.code = 'REPOSITORY_DENIED';
        throw error;
      }
    } catch (error) {
      throw new BuildNotSubmitted(error);
    }
    if (transport === 'cloud_run_direct') {
      return dispatchCloudRunDirect(owner, repo, allocation, token, event, reservation);
    }
    return dispatchCloudBuild(owner, repo, allocation, token, event);
  }

  return Object.freeze({ transport, dispatch });
}

module.exports = { createProvisionerDispatcher };
