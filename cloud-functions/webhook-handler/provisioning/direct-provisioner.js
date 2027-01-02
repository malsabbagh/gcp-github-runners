'use strict';
const crypto = require('node:crypto');
const {
  createRepositoryScope,
  parseAllowedRepositories,
  DEFAULT_PROFILE_NAME,
  DEFAULT_WORKER_EGRESS_MODE,
  normalizeProfileName,
  normalizeWorkerEgressMode,
  isValidWorkerAccessConfigs,
  parseRunnerProfiles,
  buildGceBillingLabels,
} = require('../../shared-domain/allocation-domain');

// Fixed UUID namespace for deterministic GCE insert requestIds (RFC 4122 UUIDv5).
const REQUEST_ID_NAMESPACE = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
const SUBNETWORK_RE = /^(?:https:\/\/www\.googleapis\.com\/compute\/v1\/)?(projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/regions\/[a-z]+(?:-[a-z]+)+[0-9]+\/subnetworks\/[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?)$/;
const FORBIDDEN_METADATA_KEYS = new Set([
  'github-token', 'github-pat', 'github-secret', 'github-token-secret',
  'github-token-secret-name', 'docker-runner-image',
]);
const CREDENTIAL_KEY_RE = /(?:github.*(?:token|pat|secret)|credential)/i;
const PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const ZONE_RE = /^[a-z]+(?:-[a-z]+)+[0-9]+-[a-z]$/;
const NAME_RE = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const KEY_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,19}$/;

function deterministicRequestId(allocationKey, token, attempt = '1', zoneSuffix = '') {
  if (!KEY_RE.test(allocationKey || '') || !UUID_RE.test(token || '') || !POSITIVE_INT_RE.test(String(attempt)) ||
      (zoneSuffix !== '' && !ZONE_RE.test(zoneSuffix))) {
    throw new Error('PROVISIONER_REQUEST_ID_INVALID');
  }
  const seed = zoneSuffix ? `${allocationKey}:${token}:${attempt}:${zoneSuffix}` : `${allocationKey}:${token}:${attempt}`;
  const hash = crypto.createHash('sha1')
    .update(REQUEST_ID_NAMESPACE)
    .update(seed, 'utf8')
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function createProvisionerAuthenticator({
  verifyToken,
  audience,
  controllerSubject,
  expectedQueueName,
  clock = Date.now,
  maximumLifetimeSeconds = 3600,
} = {}) {
  let valid = false;
  try {
    const url = new URL(audience);
    valid = url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
      typeof controllerSubject === 'string' && /^[1-9][0-9]{5,30}$/.test(controllerSubject) &&
      Number.isSafeInteger(maximumLifetimeSeconds) && maximumLifetimeSeconds >= 1 && maximumLifetimeSeconds <= 3600;
  } catch (_) { /* stay closed */ }
  return async function authenticate(req) {
    if (!valid || typeof verifyToken !== 'function') return null;
    try {
      if (expectedQueueName && req.get('x-cloudtasks-queuename') !== expectedQueueName) return null;
      const authorization = req.get('authorization');
      if (typeof authorization !== 'string' || authorization.length > 16391 ||
          !/^Bearer [A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]{1,8192}$/.test(authorization)) {
        return null;
      }
      const claims = await verifyToken(authorization.slice(7), { audience });
      const nowMs = clock();
      const now = Math.floor(nowMs / 1000);
      if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !claims || typeof claims !== 'object' || Array.isArray(claims) ||
          !['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss) ||
          claims.aud !== audience || claims.sub !== controllerSubject ||
          !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
          claims.iat < 0 || claims.iat > now || claims.exp <= now || claims.exp <= claims.iat ||
          (Object.hasOwn(claims, 'nbf') && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now)) ||
          claims.exp - claims.iat > maximumLifetimeSeconds) {
        return null;
      }
      return Object.freeze({ verified: true, subject: claims.sub, audience });
    } catch (_) {
      return null;
    }
  };
}

function parsePool(doc) {
  if (!doc.exists) return {};
  const entries = JSON.parse(doc.data().entries);
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error('PROVISIONER_POOL_INVALID');
  }
  return entries;
}

function validatePilotProfile(resource, limit) {
  if (limit === undefined || limit === null) return;
  const scheduling = resource?.scheduling || {};
  const duration = scheduling.maxRunDuration || {};
  const disks = resource?.disks || [];
  if (scheduling.provisioningModel !== 'SPOT' || scheduling.instanceTerminationAction !== 'DELETE' ||
      typeof duration !== 'object' || String(duration.seconds) !== String(limit) ||
      Number(duration.nanos || 0) !== 0 || disks.length !== 1 ||
      disks[0].boot !== true || disks[0].autoDelete !== true) {
    throw new Error('PROVISIONER_TEMPLATE_INVALID');
  }
}

function validateTemplate(template, { workerServiceAccount, runnersPerVm, pilotWorkerMaxRuntimeSeconds, expectedPool, workerEgressMode = DEFAULT_WORKER_EGRESS_MODE }) {
  const mode = normalizeWorkerEgressMode(workerEgressMode);
  if (!mode) throw new Error('PROVISIONER_TEMPLATE_INVALID');
  const properties = template?.properties;
  if (!properties || typeof properties !== 'object') throw new Error('PROVISIONER_TEMPLATE_INVALID');
  validatePilotProfile(properties, pilotWorkerMaxRuntimeSeconds);
  const accounts = properties.serviceAccounts || [];
  if (!Array.isArray(accounts) || accounts.length !== 1 || accounts[0]?.email !== workerServiceAccount ||
      (Array.isArray(accounts[0]?.scopes) && accounts[0].scopes.length > 0)) {
    throw new Error('PROVISIONER_TEMPLATE_INVALID');
  }
  const networks = properties.networkInterfaces || [];
  if (!Array.isArray(networks) || networks.length !== 1 ||
      !isValidWorkerAccessConfigs(networks[0], mode, { requireTemplateEphemeral: true })) {
    throw new Error('PROVISIONER_TEMPLATE_INVALID');
  }
  const subnetwork = networks[0]?.subnetwork;
  const match = typeof subnetwork === 'string' ? SUBNETWORK_RE.exec(subnetwork) : null;
  if (!match) throw new Error('PROVISIONER_TEMPLATE_INVALID');
  const expectedProfile = runnersPerVm === 1 ? 'trusted-private-one-job' : 'trusted-private-multi-runner';
  const items = properties.metadata?.items || [];
  const inherited = {};
  for (const item of items) {
    if (!item || typeof item.key !== 'string' || typeof item.value !== 'string') {
      throw new Error('PROVISIONER_TEMPLATE_INVALID');
    }
    if (FORBIDDEN_METADATA_KEYS.has(item.key) || CREDENTIAL_KEY_RE.test(item.key)) {
      throw new Error('PROVISIONER_TEMPLATE_INVALID');
    }
    inherited[item.key] = item.value;
  }
  if (inherited['runner-count'] !== String(runnersPerVm) || inherited['worker-profile'] !== expectedProfile) {
    throw new Error('PROVISIONER_TEMPLATE_INVALID');
  }
  if (expectedPool && expectedPool !== DEFAULT_PROFILE_NAME && inherited['worker-pool'] !== expectedPool) {
    throw new Error('PROVISIONER_TEMPLATE_INVALID');
  }
  if ((!expectedPool || expectedPool === DEFAULT_PROFILE_NAME) &&
      inherited['worker-pool'] !== undefined && inherited['worker-pool'] !== DEFAULT_PROFILE_NAME) {
    throw new Error('PROVISIONER_TEMPLATE_INVALID');
  }
  const scheduling = properties.scheduling || {};
  if (scheduling.provisioningModel !== 'SPOT' || scheduling.instanceTerminationAction !== 'DELETE') {
    throw new Error('PROVISIONER_TEMPLATE_INVALID');
  }
  const disks = properties.disks || [];
  if (!Array.isArray(disks) || disks.length < 1 || disks[0].boot !== true || disks[0].autoDelete !== true) {
    throw new Error('PROVISIONER_TEMPLATE_INVALID');
  }
  const rawLabels = properties.labels;
  const labels = {};
  if (rawLabels && typeof rawLabels === 'object' && !Array.isArray(rawLabels)) {
    for (const [key, value] of Object.entries(rawLabels)) {
      if (typeof value === 'string') {
        Object.defineProperty(labels, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }
  return {
    subnetwork,
    canonicalSubnetwork: match[1],
    inherited,
    expectedProfile,
    selfLink: template.selfLink,
    labels: Object.freeze(labels),
  };
}

function validatePayload(body, { project, repoScope, clock }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const {
    mode, allocationKey, warmAnchorId, token, name, zone, runId, jobId, runAttempt = '1',
    runnersPerVm = 1, bootstrapExpiresAtMs, attempt = '1',
  } = body;
  const profileName = normalizeProfileName(body.profileName);
  const instanceTemplateName = body.instanceTemplateName;
  const repositoryId = body.repositoryId;
  const installationId = body.installationId;
  if (mode === 'warm_standby') {
    if (runId !== undefined || jobId !== undefined || body.runAttempt !== undefined) return null;
    if (body.project !== project ||
        !repoScope.includes(body.repoOwner, body.repoName) ||
        !KEY_RE.test(warmAnchorId || '') || !UUID_RE.test(token || '') ||
        !NAME_RE.test(name || '') || !name.startsWith('warm-') || !ZONE_RE.test(zone || '') ||
        !POSITIVE_INT_RE.test(String(attempt)) ||
        !POSITIVE_INT_RE.test(String(repositoryId || '')) || !Number.isSafeInteger(Number(repositoryId)) ||
        !POSITIVE_INT_RE.test(String(installationId || '')) || !Number.isSafeInteger(Number(installationId)) ||
        !Number.isSafeInteger(runnersPerVm) || runnersPerVm < 1 || runnersPerVm > 16 ||
        !profileName ||
        (instanceTemplateName !== undefined && (typeof instanceTemplateName !== 'string' || !NAME_RE.test(instanceTemplateName)))) {
      return null;
    }
    return {
      mode: 'warm_standby',
      allocationKey: warmAnchorId,
      warmAnchorId,
      token, name, zone,
      repoOwner: body.repoOwner, repoName: body.repoName,
      repositoryId: String(repositoryId), installationId: String(installationId),
      runnersPerVm, attempt: String(attempt),
      profileName,
      ...(instanceTemplateName !== undefined ? { instanceTemplateName } : {}),
    };
  }
  if (mode !== undefined) return null;
  if (body.project !== project ||
      !repoScope.includes(body.repoOwner, body.repoName) ||
      !KEY_RE.test(allocationKey || '') || !UUID_RE.test(token || '') ||
      !NAME_RE.test(name || '') || !ZONE_RE.test(zone || '') ||
      !POSITIVE_INT_RE.test(String(runId || '')) || !POSITIVE_INT_RE.test(String(jobId || '')) ||
      !POSITIVE_INT_RE.test(String(runAttempt)) || !POSITIVE_INT_RE.test(String(attempt)) ||
      (repositoryId !== undefined && (!POSITIVE_INT_RE.test(String(repositoryId)) || !Number.isSafeInteger(Number(repositoryId)))) ||
      (installationId !== undefined && (!POSITIVE_INT_RE.test(String(installationId)) || !Number.isSafeInteger(Number(installationId)))) ||
      !Number.isSafeInteger(runnersPerVm) || runnersPerVm < 1 || runnersPerVm > 16 ||
      !Number.isSafeInteger(bootstrapExpiresAtMs) || bootstrapExpiresAtMs <= clock() ||
      !profileName ||
      (instanceTemplateName !== undefined && (typeof instanceTemplateName !== 'string' || !NAME_RE.test(instanceTemplateName)))) {
    return null;
  }
  return {
    allocationKey, token, name, zone,
    repoOwner: body.repoOwner, repoName: body.repoName,
    runId: String(runId), jobId: String(jobId), runAttempt: String(runAttempt),
    runnersPerVm, bootstrapExpiresAtMs, attempt: String(attempt),
    profileName,
    ...(repositoryId !== undefined ? { repositoryId: String(repositoryId) } : {}),
    ...(installationId !== undefined ? { installationId: String(installationId) } : {}),
    ...(instanceTemplateName !== undefined ? { instanceTemplateName } : {}),
  };
}

const STOCKOUT_RE = /(ZONE_RESOURCE_POOL_EXHAUSTED|RESOURCE_POOL_EXHAUSTED|STOCKOUT)/;
function isSpotStockout(error) {
  if (!error) return false;
  const text = `${error.code || ''} ${error.message || ''}`;
  return STOCKOUT_RE.test(text);
}

function createDirectProvisioner({
  firestore,
  compute,
  instanceTemplates,
  project,
  instanceTemplateName,
  workerServiceAccount,
  workerServiceAccountUniqueId,
  brokerUrl,
  repositoryOwner,
  repositoryName,
  allowedRepositories,
  pilotWorkerMaxRuntimeSeconds,
  runnerZones,
  runnerProfiles = [],
  workerEgressMode = DEFAULT_WORKER_EGRESS_MODE,
  authenticate,
  clock = Date.now,
} = {}) {
  const normalizedWorkerEgressMode = normalizeWorkerEgressMode(workerEgressMode);
  if (!normalizedWorkerEgressMode) {
    throw new Error('PROVISIONER_EGRESS_MODE_INVALID');
  }
  const repoScope = createRepositoryScope(allowedRepositories || [{ owner: repositoryOwner, repo: repositoryName }]);
  const templateAllowlist = new Map();
  const profileByName = new Map();
  if (typeof instanceTemplateName === 'string' && NAME_RE.test(instanceTemplateName)) {
    const defaultEntry = Object.freeze({
      name: DEFAULT_PROFILE_NAME,
      instanceTemplateName,
      zones: Array.isArray(runnerZones) ? runnerZones : [],
      pilotWorkerMaxRuntimeSeconds,
    });
    templateAllowlist.set(instanceTemplateName, defaultEntry);
    profileByName.set(DEFAULT_PROFILE_NAME, defaultEntry);
  }
  if (Array.isArray(runnerProfiles)) {
    for (const p of runnerProfiles) {
      if (!p || typeof p.name !== 'string' || typeof p.instanceTemplateName !== 'string') {
        throw new Error('PROVISIONER_TEMPLATE_INVALID');
      }
      const entry = Object.freeze({
        name: p.name,
        instanceTemplateName: p.instanceTemplateName,
        zones: Array.isArray(p.zones) ? p.zones : [],
        pilotWorkerMaxRuntimeSeconds: p.pilotWorkerMaxRuntimeSeconds !== undefined
          ? p.pilotWorkerMaxRuntimeSeconds : pilotWorkerMaxRuntimeSeconds,
        ...(p.architecture ? { architecture: p.architecture } : {}),
      });
      templateAllowlist.set(p.instanceTemplateName, entry);
      profileByName.set(p.name, entry);
    }
  }
  const poolRef = firestore.collection('provisioning_pools').doc('global');
  const jobRef = key => firestore.collection('job_provisioning').doc(key);

  async function markTerminalFailure(allocationKey, token) {
    try {
      await firestore.runTransaction(async tx => {
        const entries = parsePool(await tx.get(poolRef));
        const current = entries[allocationKey];
        if (!current || current.token !== token || current.creationStarted !== false) return;
        entries[allocationKey] = {
          ...current,
          provisionerTerminalFailure: true,
          provisionerTransport: 'cloud_run_direct',
        };
        tx.set(poolRef, { entries: JSON.stringify(entries) });
      });
    } catch (_) { /* Conservative fallback keeps entry preserved. */ }
  }

  async function handle(req, res) {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'POST') {
      return res.status(405).json({ ok: false, code: 'PROVISIONER_METHOD_NOT_ALLOWED' });
    }
    const auth = typeof authenticate === 'function' ? await authenticate(req) : null;
    if (!auth || auth.verified !== true) {
      return res.status(401).json({ ok: false, code: 'PROVISIONER_UNAUTHORIZED' });
    }
    let body = req.body;
    if (Buffer.isBuffer(req.rawBody)) {
      if (req.rawBody.length > 65536) return res.status(413).json({ ok: false, code: 'PROVISIONER_PAYLOAD_TOO_LARGE' });
      try { body = JSON.parse(req.rawBody.toString('utf8')); }
      catch (_) { return res.status(400).json({ ok: false, code: 'PROVISIONER_INVALID_JSON' }); }
    }
    const input = validatePayload(body, { project, repoScope, clock });
    if (!input) {
      return res.status(400).json({ ok: false, code: 'PROVISIONER_INVALID_REQUEST' });
    }
    const isWarm = input.mode === 'warm_standby';
    const requestId = deterministicRequestId(input.allocationKey, input.token, input.attempt);
    const hasConfiguredProfiles = Array.isArray(runnerProfiles) && runnerProfiles.length > 0;
    const expectedProfileEntry = profileByName.get(input.profileName);
    const requestedTemplate = input.instanceTemplateName !== undefined
      ? input.instanceTemplateName
      : expectedProfileEntry?.instanceTemplateName;
    if (!expectedProfileEntry || requestedTemplate !== expectedProfileEntry.instanceTemplateName) {
      await markTerminalFailure(input.allocationKey, input.token);
      return res.status(412).json({ ok: false, code: 'PROVISIONER_TEMPLATE_INVALID' });
    }
    const allowedProfile = requestedTemplate ? templateAllowlist.get(requestedTemplate) : null;
    if (!allowedProfile || allowedProfile.name !== input.profileName) {
      await markTerminalFailure(input.allocationKey, input.token);
      return res.status(412).json({ ok: false, code: 'PROVISIONER_TEMPLATE_INVALID' });
    }
    if (!repoScope.allowsProfile(input.repoOwner, input.repoName, allowedProfile.name)) {
      await markTerminalFailure(input.allocationKey, input.token);
      return res.status(403).json({ ok: false, code: 'PROVISIONER_PROFILE_DENIED' });
    }
    const repoConfig = repoScope.find(input.repoOwner, input.repoName);
    const effectiveMaxRuntime = allowedProfile.pilotWorkerMaxRuntimeSeconds;

    let tpl;
    try {
      const [template] = await instanceTemplates.get({ project, instanceTemplate: requestedTemplate });
      tpl = validateTemplate(template, {
        workerServiceAccount,
        runnersPerVm: input.runnersPerVm,
        pilotWorkerMaxRuntimeSeconds: effectiveMaxRuntime,
        expectedPool: allowedProfile.name,
        workerEgressMode: normalizedWorkerEgressMode,
      });
    } catch (_) {
      await markTerminalFailure(input.allocationKey, input.token);
      return res.status(412).json({ ok: false, code: 'PROVISIONER_TEMPLATE_INVALID' });
    }

    const gate = await firestore.runTransaction(async tx => {
      const poolDoc = await tx.get(poolRef);
      const jobDoc = isWarm ? null : await tx.get(jobRef(input.allocationKey));
      const entries = parsePool(poolDoc);
      const current = entries[input.allocationKey];
      if (isWarm) {
        if (!current || current.warmStandby !== true || current.warmAnchor !== true ||
            current.warmAnchorId !== input.warmAnchorId ||
            current.token !== input.token || current.name !== input.name ||
            current.zone !== input.zone ||
            String(current.repositoryId) !== input.repositoryId ||
            String(current.installationId) !== input.installationId) {
          return 'rejected';
        }
      } else {
        const job = jobDoc.exists ? jobDoc.data() : {};
        if (!current || current.token !== input.token || current.name !== input.name ||
            current.zone !== input.zone || job.done === true || job.executedBy ||
            current.bootstrapExpiresAtMs !== input.bootstrapExpiresAtMs ||
            input.bootstrapExpiresAtMs <= clock()) {
          return 'rejected';
        }
        if (job.event !== undefined) {
          let ev;
          try { ev = JSON.parse(job.event); } catch (_) { return 'rejected'; }
          if (!ev || typeof ev !== 'object' || Array.isArray(ev) ||
              String(ev.repo_owner || '').toLowerCase() !== input.repoOwner.toLowerCase() ||
              String(ev.repo_name || '').toLowerCase() !== input.repoName.toLowerCase() ||
              String(ev.run_id || '') !== input.runId ||
              String(ev.job_id || '') !== input.jobId ||
              String(ev.run_attempt || '1') !== input.runAttempt) {
            return 'rejected';
          }
        }
      }
      const currentProfile = normalizeProfileName(current.profileName);
      if (!currentProfile || currentProfile !== allowedProfile.name) return 'rejected';
      if (current.profileName !== undefined) {
        if (typeof current.instanceTemplateName !== 'string' || current.instanceTemplateName !== requestedTemplate) {
          return 'rejected';
        }
      } else {
        if (current.instanceTemplateName !== undefined ||
            allowedProfile.name !== DEFAULT_PROFILE_NAME ||
            requestedTemplate !== instanceTemplateName) {
          return 'rejected';
        }
      }
      if (!['submitting', 'pending'].includes(current.state)) return 'rejected';
      if (current.creationStarted === true) {
        return current.provisionerRequestId === requestId ? 'idempotent' : 'rejected';
      }
      if (current.creationStarted !== false) return 'rejected';
      entries[input.allocationKey] = {
        ...current,
        creationStarted: true,
        provisionerRequestId: requestId,
        provisionerTransport: 'cloud_run_direct',
      };
      tx.set(poolRef, { entries: JSON.stringify(entries) });
      return 'proceed';
    });
    if (gate === 'rejected') {
      return res.status(409).json({ ok: false, code: 'PROVISIONER_OWNERSHIP_REJECTED' });
    }

    const metadata = isWarm ? {
      ...tpl.inherited,
      'warm-standby': 'true',
      'warm-anchor-id': input.warmAnchorId,
      'repo-owner': input.repoOwner,
      'repo-name': input.repoName,
      'vm-id': input.name,
      'allocation-broker-url': brokerUrl,
      'worker-profile': tpl.expectedProfile,
      'runner-count': String(input.runnersPerVm),
      ...(allowedProfile.name !== DEFAULT_PROFILE_NAME ? { 'worker-pool': allowedProfile.name } : {}),
    } : {
      ...tpl.inherited,
      'repo-owner': input.repoOwner,
      'repo-name': input.repoName,
      'vm-id': input.name,
      'run-id': input.runId,
      'job-id': input.jobId,
      'run-attempt': input.runAttempt,
      'allocation-key': input.allocationKey,
      'reservation-token': input.token,
      'allocation-broker-url': brokerUrl,
      'bootstrap-expires-at-ms': String(input.bootstrapExpiresAtMs),
      'worker-profile': tpl.expectedProfile,
      'runner-count': String(input.runnersPerVm),
      ...(allowedProfile.name !== DEFAULT_PROFILE_NAME ? { 'worker-pool': allowedProfile.name } : {}),
    };
    const instanceResource = {
      name: input.name,
      labels: buildGceBillingLabels({
        allocationKey: input.allocationKey,
        repoOwner: input.repoOwner,
        repoName: input.repoName,
        repositoryId: input.repositoryId ?? repoConfig?.repositoryId,
        installationId: input.installationId ?? repoConfig?.installationId,
        profileName: allowedProfile.name,
        architecture: allowedProfile.architecture || 'x64',
        runnersPerVm: input.runnersPerVm,
        multiProfile: hasConfiguredProfiles,
      }, tpl.labels),
      metadata: { items: Object.entries(metadata).map(([key, value]) => ({ key, value })) },
      networkInterfaces: [{
        subnetwork: tpl.subnetwork,
        ...(normalizedWorkerEgressMode === 'direct_standard_ephemeral'
          ? { accessConfigs: [{ name: 'External NAT', type: 'ONE_TO_ONE_NAT', networkTier: 'STANDARD' }] }
          : {}),
      }],
      serviceAccounts: [{ email: workerServiceAccount, scopes: [] }],
      scheduling: {
        provisioningModel: 'SPOT',
        instanceTerminationAction: 'DELETE',
        automaticRestart: false,
        ...(effectiveMaxRuntime === undefined ? {} : {
          maxRunDuration: { seconds: String(effectiveMaxRuntime), nanos: 0 },
        }),
      },
    };

    const candidateZones = [input.zone];
    const fallbackZones = allowedProfile.zones?.length ? allowedProfile.zones : runnerZones;
    if (Array.isArray(fallbackZones)) {
      for (const z of fallbackZones) {
        if (typeof z === 'string' && !candidateZones.includes(z)) candidateZones.push(z);
      }
    }
    let selectedZone = input.zone;
    let effectiveRequestId = requestId;
    let operationName = null;
    let alreadyExists = false;
    let inserted = false;
    for (let i = 0; i < candidateZones.length; i++) {
      const candidateZone = candidateZones[i];
      const zoneRequestId = i === 0
        ? requestId
        : deterministicRequestId(input.allocationKey, input.token, input.attempt, candidateZone);
      try {
        const [response] = await compute.insert({
          project,
          zone: candidateZone,
          sourceInstanceTemplate: tpl.selfLink || `projects/${project}/global/instanceTemplates/${requestedTemplate}`,
          requestId: zoneRequestId,
          instanceResource,
        });
        operationName = response?.name || response?.latestResponse?.name || null;
        selectedZone = candidateZone;
        effectiveRequestId = zoneRequestId;
        inserted = true;
        break;
      } catch (error) {
        if (error && (error.code === 6 || error.code === 409)) {
          operationName = null;
          alreadyExists = true;
          selectedZone = candidateZone;
          effectiveRequestId = zoneRequestId;
          inserted = true;
          break;
        }
        if (isSpotStockout(error) && i + 1 < candidateZones.length) {
          console.log(JSON.stringify({
            event: 'zone_stockout_fallback',
            failed_zone: candidateZone,
            selected_zone: candidateZones[i + 1],
            allocationId: input.allocationKey,
            runnersPerVm: input.runnersPerVm,
          }));
          continue;
        }
        // Conservative: never release reservation on ambiguous Compute insert failure.
        return res.status(502).json({ ok: false, code: 'PROVISIONER_COMPUTE_FAILED', requestId: zoneRequestId });
      }
    }
    if (!inserted) {
      return res.status(502).json({ ok: false, code: 'PROVISIONER_COMPUTE_FAILED', requestId: effectiveRequestId });
    }

    let state = 'pending';
    try {
      const [instance] = await compute.get({ project, zone: selectedZone, instance: input.name });
      const actualSub = instance?.networkInterfaces?.[0]?.subnetwork;
      const actualSubMatch = typeof actualSub === 'string' ? SUBNETWORK_RE.exec(actualSub) : null;
      const actualAccounts = instance?.serviceAccounts || [];
      const rawItems = Array.isArray(instance?.metadata?.items) ? instance.metadata.items : [];
      const metaEntries = rawItems.every(it => it && typeof it.key === 'string' && typeof it.value === 'string') &&
        new Set(rawItems.map(it => it.key)).size === rawItems.length
        ? Object.fromEntries(rawItems.map(it => [it.key, it.value]))
        : null;
      const metadataMatches = metaEntries && (isWarm
        ? (metaEntries['warm-standby'] === 'true' && metaEntries['warm-anchor-id'] === input.warmAnchorId)
        : (metaEntries['allocation-key'] === input.allocationKey && metaEntries['reservation-token'] === input.token));
      const readyState = isWarm ? 'warm_idle' : 'active';
      const acceptedStates = isWarm ? ['submitting', 'pending', 'warm_idle'] : ['pending', 'active'];
      if (alreadyExists && !metadataMatches) {
        return res.status(502).json({ ok: false, code: 'PROVISIONER_EXISTING_INSTANCE_MISMATCH', requestId });
      }
      if (instance?.status === 'RUNNING' && instance?.name === input.name &&
          /^[1-9][0-9]*$/.test(String(instance.id || '')) &&
          typeof instance.creationTimestamp === 'string' && instance.creationTimestamp &&
          Array.isArray(instance?.networkInterfaces) && instance.networkInterfaces.length === 1 &&
          isValidWorkerAccessConfigs(instance.networkInterfaces[0], normalizedWorkerEgressMode) &&
          actualSubMatch && actualSubMatch[1] === tpl.canonicalSubnetwork &&
          actualAccounts.length === 1 && actualAccounts[0]?.email === workerServiceAccount &&
          (!Array.isArray(actualAccounts[0]?.scopes) || actualAccounts[0].scopes.length === 0) &&
          metadataMatches) {
        await firestore.runTransaction(async tx => {
          const entries = parsePool(await tx.get(poolRef));
          const current = entries[input.allocationKey];
          if (!current || current.token !== input.token || !acceptedStates.includes(current.state)) return;
          entries[input.allocationKey] = {
            ...current,
            state: readyState,
            zone: selectedZone,
            instanceId: String(instance.id),
            instanceCreationTimestamp: instance.creationTimestamp,
            workerServiceAccountUniqueId,
            ...(operationName ? { operationName } : {}),
          };
          tx.set(poolRef, { entries: JSON.stringify(entries) });
        });
        state = readyState;
      } else if (operationName || selectedZone !== input.zone) {
        await firestore.runTransaction(async tx => {
          const entries = parsePool(await tx.get(poolRef));
          const current = entries[input.allocationKey];
          if (!current || current.token !== input.token) return;
          entries[input.allocationKey] = {
            ...current,
            zone: selectedZone,
            ...(operationName ? { operationName } : {}),
          };
          tx.set(poolRef, { entries: JSON.stringify(entries) });
        });
      }
    } catch (_) {
      if (alreadyExists) {
        return res.status(502).json({ ok: false, code: 'PROVISIONER_EXISTING_INSTANCE_UNAVAILABLE', requestId });
      }
      /* Non-fatal; scheduled recovery hydrates once instance is ready. */
    }

    return res.status(200).json({ ok: true, code: 'PROVISIONER_ACCEPTED', requestId: effectiveRequestId, operationName, state, zone: selectedZone });
  }

  return Object.freeze({ handle, deterministicRequestId });
}

function createProductionProvisioner({ environment = process.env, clients = {}, verifyToken } = {}) {
  const { Firestore } = require('@google-cloud/firestore');
  const { InstancesClient, InstanceTemplatesClient } = require('@google-cloud/compute');
  const { createGoogleInvocationVerifier } = require('../runtime/deployment-runtime');
  const project = environment.GOOGLE_CLOUD_PROJECT;
  const firestore = clients.firestore || new Firestore({ databaseId: environment.FIRESTORE_DATABASE_ID });
  const compute = clients.compute || new InstancesClient();
  const instanceTemplates = clients.instanceTemplates || new InstanceTemplatesClient();
  const queuePath = environment.CLOUD_TASKS_QUEUE_PATH || '';
  const expectedQueueName = queuePath ? queuePath.split('/').pop() : undefined;
  const authenticate = createProvisionerAuthenticator({
    verifyToken: verifyToken || createGoogleInvocationVerifier(),
    audience: environment.PROVISIONER_URL,
    controllerSubject: environment.CONTROLLER_SERVICE_ACCOUNT_UNIQUE_ID,
    expectedQueueName,
  });
  return createDirectProvisioner({
    firestore,
    compute,
    instanceTemplates,
    project,
    instanceTemplateName: environment.INSTANCE_TEMPLATE_NAME,
    workerServiceAccount: environment.WORKER_SERVICE_ACCOUNT,
    workerServiceAccountUniqueId: environment.WORKER_SERVICE_ACCOUNT_UNIQUE_ID,
    brokerUrl: environment.ALLOCATION_BROKER_URL,
    repositoryOwner: environment.GITHUB_REPO_OWNER,
    repositoryName: environment.GITHUB_REPO_NAME,
    allowedRepositories: environment.ALLOWED_REPOS_JSON !== undefined
      ? parseAllowedRepositories(environment, { requireAppConfig: false })
      : undefined,
    pilotWorkerMaxRuntimeSeconds: environment.PILOT_WORKER_MAX_RUNTIME_SECONDS === undefined
      ? undefined : Number(environment.PILOT_WORKER_MAX_RUNTIME_SECONDS),
    runnerZones: environment.RUNNER_ZONES_JSON
      ? require('../runtime/infrastructure-config').parseRunnerZones(environment, environment.DEFAULT_ZONE)
      : undefined,
    runnerProfiles: environment.RUNNER_PROFILES_JSON !== undefined
      ? parseRunnerProfiles(environment, { mode: 'provisioner' })
      : [],
    workerEgressMode: environment.WORKER_EGRESS_MODE,
    authenticate,
  });
}

module.exports = {
  createDirectProvisioner,
  createProvisionerAuthenticator,
  createProductionProvisioner,
  deterministicRequestId,
  validateTemplate,
};
