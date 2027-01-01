'use strict';
const crypto = require('node:crypto');
const { BuildNotSubmitted } = require('./provisioning-state');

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
  transport = 'cloud_run_direct',
  project,
  zone,
  runnersPerVm = 1,
  provisionerUrl,
  cloudTasksQueuePath,
  controllerServiceAccount,
  authClient,
  fetchImpl = globalThis.fetch,
  authorizeDemand,
} = {}) {
  if (transport !== 'cloud_run_direct') {
    throw new Error('Invalid provisioning transport');
  }
  if (typeof provisionerUrl !== 'string' || !provisionerUrl.startsWith('https://')) {
    throw new Error('PROVISIONER_URL required for cloud_run_direct');
  }
  if (cloudTasksQueuePath && !controllerServiceAccount) {
    throw new Error('CONTROLLER_SERVICE_ACCOUNT required for Cloud Tasks dispatch');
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

  async function submitPayload(payload, taskIdPrefix, attemptTagSeed) {
    const bodyText = JSON.stringify(payload);
    if (cloudTasksQueuePath) {
      const attemptTag = crypto.createHash('sha256')
        .update(attemptTagSeed, 'utf8')
        .digest('hex')
        .slice(0, 12);
      const taskShortId = `${taskIdPrefix}-${attemptTag}`;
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
      state: body?.state || null,
    };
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
    return submitPayload(
      payload,
      `prov-${allocation.key.slice(0, 24)}`,
      `${allocation.key}:${token}:${attempt}:${payload.zone}:${payload.runnersPerVm}:${payload.bootstrapExpiresAtMs ?? ''}:${payload.profileName ?? ''}:${payload.instanceTemplateName ?? ''}`
    );
  }

  async function dispatchWarmStandby(request = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('HTTP fetch unavailable');
    const {
      warmAnchorId, token, name, zone: targetZone, repoOwner, repoName,
      repositoryId, installationId, runnersPerVm: targetRunnersPerVm,
      profileName, instanceTemplateName, attempt = '1',
    } = request;
    if (!warmAnchorId || !token || !name || !repoOwner || !repoName ||
        repositoryId === undefined || installationId === undefined) {
      throw new Error('Durable warm anchor reservation required');
    }
    const payload = {
      mode: 'warm_standby',
      warmAnchorId,
      token,
      name,
      zone: targetZone || zone,
      project,
      repoOwner,
      repoName,
      repositoryId: String(repositoryId),
      installationId: String(installationId),
      runnersPerVm: targetRunnersPerVm || runnersPerVm,
      attempt: String(attempt),
      ...(profileName ? { profileName } : {}),
      ...(instanceTemplateName ? { instanceTemplateName } : {}),
    };
    return submitPayload(
      payload,
      `warm-${warmAnchorId.slice(0, 24)}`,
      `warm:${warmAnchorId}:${token}:${payload.attempt}:${payload.zone}:${payload.runnersPerVm}:${payload.profileName ?? ''}:${payload.instanceTemplateName ?? ''}`
    );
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
    return dispatchCloudRunDirect(owner, repo, allocation, token, event, reservation);
  }

  return Object.freeze({ transport, dispatch, dispatchWarmStandby });
}

module.exports = { createProvisionerDispatcher };
