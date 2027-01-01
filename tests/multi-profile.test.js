'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  DEFAULT_PROFILE_NAME,
  normalizeProfileName,
  parseRunnerProfiles,
  resolveRunnerProfile,
} = require('../cloud-functions/shared-domain/allocation-domain');
const {
  readInfrastructureConfiguration,
  validateConfiguration,
} = require('../cloud-functions/webhook-handler/runtime/infrastructure-config');
const { createWebhookRuntime } = require('../cloud-functions/webhook-handler/admission/webhook-runtime');
const { coordinator, identity } = require('../cloud-functions/webhook-handler/provisioning/provisioning-state');
const {
  createDirectProvisioner,
  validateTemplate,
} = require('../cloud-functions/webhook-handler/provisioning/direct-provisioner');
const { createAllocationBootstrapStore } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-store');
const { createAllocationBootstrapBroker } = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-broker');
const { createManagedInstanceVerifier } = require('../cloud-functions/webhook-handler/bootstrap/managed-instance-verifier');
const { createWaitingRecovery } = require('../cloud-functions/webhook-handler/recovery/waiting-recovery');
const { createAllocationRecovery } = require('../cloud-functions/webhook-handler/recovery/allocation-recovery');
const { createRetirementController } = require('../cloud-functions/cleanup-function/retirement-controller');
const { createControllerProfile } = require('../cloud-functions/webhook-handler/runtime/controller-profile');

const PROJECT = 'example-project';
const ZONE = 'us-central1-a';
const ZONE_B = 'us-central1-b';
const OWNER = 'example';
const REPO = 'runner-workload';
const REPO_ID = 123456;
const APP_ID = 222222;
const INSTALL_ID = 333333;
const RUNNER_GROUP_ID = 1;
const WORKER_SA = `runner-worker@${PROJECT}.iam.gserviceaccount.com`;
const WORKER_SA_ID = '123456789012345678901';
const CONTROLLER_SA = `runner-controller@${PROJECT}.iam.gserviceaccount.com`;
const PROVISIONER_SA = `runner-provisioner@${PROJECT}.iam.gserviceaccount.com`;
const BROKER_URL = `https://us-central1-${PROJECT}.cloudfunctions.net/runner-controller/bootstrap`;
const PROVISIONER_URL = `https://us-central1-${PROJECT}.cloudfunctions.net/runner-provisioner`;
const QUEUE_PATH = `projects/${PROJECT}/locations/us-central1/queues/runner-provisioning`;
const BUILDER_IMAGE = `example.invalid/build/provisioner@sha256:${'0'.repeat(64)}`;
const SECRET_VER = `projects/${PROJECT}/secrets/github-webhook/versions/1`;
const KEY_VER = `projects/${PROJECT}/secrets/github-app-key/versions/1`;
const SUBNETWORK = `projects/${PROJECT}/regions/us-central1/subnetworks/runner-workers`;
const DEFAULT_TPL = 'runner-default-tpl';
const FAST_TPL = 'runner-fast-tpl';
const HEAVY_TPL = 'runner-heavy-tpl';
const ARM_TPL = 'runner-arm64-tpl';
const FAST_PROFILE = Object.freeze({
  name: 'fast',
  instanceTemplateName: FAST_TPL,
  routingLabel: 'gcp-fast',
  requiredRunnerLabels: ['self-hosted', 'gcp-fast'],
  registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
  maxRunnerVms: 4,
  runnersPerVm: 4,
  zones: [ZONE, ZONE_B],
  architecture: 'x64',
});
const HEAVY_PROFILE = Object.freeze({
  name: 'heavy',
  instanceTemplateName: HEAVY_TPL,
  routingLabel: 'gcp-heavy',
  requiredRunnerLabels: ['self-hosted', 'gcp-heavy'],
  registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-heavy'],
  maxRunnerVms: 1,
  runnersPerVm: 1,
  zones: [ZONE],
  architecture: 'x64',
  pilotWorkerMaxRuntimeSeconds: 1200,
});
const ARM_PROFILE = Object.freeze({
  name: 'arm64',
  instanceTemplateName: ARM_TPL,
  routingLabel: 'gcp-arm64',
  requiredRunnerLabels: ['self-hosted', 'arm64', 'gcp-arm64'],
  registeredRunnerLabels: ['self-hosted', 'linux', 'arm64', 'gcp-arm64'],
  maxRunnerVms: 2,
  runnersPerVm: 2,
  zones: [ZONE],
  architecture: 'arm64',
});
const DEFAULT_PROFILE = Object.freeze({
  name: DEFAULT_PROFILE_NAME,
  instanceTemplateName: DEFAULT_TPL,
  routingLabel: 'gcp-one-job',
  requiredRunnerLabels: ['self-hosted', 'gcp-one-job'],
  registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-one-job'],
  maxRunnerVms: 2,
  runnersPerVm: 1,
  zones: [ZONE],
});

function baseEnv(extra = {}) {
  return {
    GOOGLE_CLOUD_PROJECT: PROJECT,
    DEFAULT_ZONE: ZONE,
    INSTANCE_TEMPLATE_NAME: DEFAULT_TPL,
    MAX_RUNNER_VMS: '2',
    RUNNERS_PER_VM: '1',
    FIRESTORE_DATABASE_ID: 'autoscaler-state',
    VM_CREATION_TIMEOUT_SECONDS: '600',
    GITHUB_WEBHOOK_SECRET_VERSION: SECRET_VER,
    GITHUB_APP_PRIVATE_KEY_VERSION: KEY_VER,
    BUILDER_IMAGE,
    WORKER_SERVICE_ACCOUNT: WORKER_SA,
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID: WORKER_SA_ID,
    ALLOCATION_BROKER_URL: BROKER_URL,
    GITHUB_REPO_OWNER: OWNER,
    GITHUB_REPO_NAME: REPO,
    CLOUDBUILD_SERVICE_ACCOUNT: PROVISIONER_SA,
    RUNNER_LABELS_JSON: JSON.stringify(DEFAULT_PROFILE.registeredRunnerLabels),
    REQUIRED_RUNNER_LABELS_B64: Buffer.from(JSON.stringify(DEFAULT_PROFILE.requiredRunnerLabels)).toString('base64'),
    RUNNER_ROUTING_LABEL: 'gcp-one-job',
    GITHUB_APP_ID: String(APP_ID),
    GITHUB_APP_INSTALLATION_ID: String(INSTALL_ID),
    GITHUB_REPOSITORY_ID: String(REPO_ID),
    RUNNER_GROUP_ID: String(RUNNER_GROUP_ID),
    JIT_RELEASE_WINDOW_MS: '60000',
    CONTROLLER_AUDIENCE: `https://us-central1-${PROJECT}.cloudfunctions.net/runner-controller`,
    PROVISIONING_TRANSPORT: 'cloud_run_direct',
    PROVISIONER_URL,
    CLOUD_TASKS_QUEUE_PATH: QUEUE_PATH,
    CONTROLLER_SERVICE_ACCOUNT: CONTROLLER_SA,
    ...extra,
  };
}

function makeFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  const makeRef = key => ({
    key,
    id: key.split('/').pop(),
    async get() {
      const value = docs.get(key);
      return { id: key.split('/').pop(), exists: value !== undefined, data: () => structuredClone(value) };
    },
    async set(value, opts) {
      if (opts?.merge && docs.has(key)) docs.set(key, { ...structuredClone(docs.get(key)), ...structuredClone(value) });
      else docs.set(key, structuredClone(value));
    },
    async update(value) {
      docs.set(key, { ...structuredClone(docs.get(key) || {}), ...structuredClone(value) });
    },
  });
  const firestore = {
    docs,
    doc: key => makeRef(key),
    collection: name => ({
      doc: id => makeRef(`${name}/${id}`),
      where(field, op, value) {
        const query = {
          collection: name,
          field,
          op,
          value,
          after: '',
          count: 100,
          orderBy() { return this; },
          limit(n) { this.count = n; return this; },
          startAfter(after) { return { ...this, after }; },
        };
        return query;
      },
    }),
    async runTransaction(fn) {
      const writes = [];
      const tx = {
        async get(target) {
          if (target.collection) {
            const rows = [...docs.entries()]
              .filter(([k, v]) => k.startsWith(`${target.collection}/`) && v?.[target.field] === target.value && k.split('/').pop() > target.after)
              .sort(([a], [b]) => a.localeCompare(b))
              .slice(0, target.count)
              .map(([k, v]) => ({ id: k.split('/').pop(), exists: true, data: () => structuredClone(v) }));
            return { empty: rows.length === 0, docs: rows };
          }
          const value = docs.get(target.key);
          return { id: target.id, exists: value !== undefined, data: () => structuredClone(value) };
        },
        set(target, value, opts) {
          writes.push(() => {
            if (opts?.merge && docs.has(target.key)) docs.set(target.key, { ...structuredClone(docs.get(target.key)), ...structuredClone(value) });
            else docs.set(target.key, structuredClone(value));
          });
        },
        update(target, value) {
          writes.push(() => {
            docs.set(target.key, { ...structuredClone(docs.get(target.key) || {}), ...structuredClone(value) });
          });
        },
      };
      const result = await fn(tx);
      for (const write of writes) write();
      return result;
    },
  };
  return firestore;
}

function makeTemplate({ pool, runnersPerVm = 1, maxRuntime = undefined, subnetwork = SUBNETWORK } = {}) {
  const items = [
    { key: 'runner-count', value: String(runnersPerVm) },
    { key: 'worker-profile', value: runnersPerVm === 1 ? 'trusted-private-one-job' : 'trusted-private-multi-runner' },
    { key: 'block-project-ssh-keys', value: 'true' },
  ];
  if (pool !== undefined) items.push({ key: 'worker-pool', value: pool });
  return {
    selfLink: `projects/${PROJECT}/global/instanceTemplates/${pool === 'fast' ? FAST_TPL : pool === 'heavy' ? HEAVY_TPL : DEFAULT_TPL}`,
    properties: {
      serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
      networkInterfaces: [{ subnetwork }],
      metadata: { items },
      scheduling: {
        provisioningModel: 'SPOT',
        instanceTerminationAction: 'DELETE',
        ...(maxRuntime !== undefined ? { maxRunDuration: { seconds: String(maxRuntime), nanos: 0 } } : {}),
      },
      disks: [{ boot: true, autoDelete: true }],
    },
  };
}

function makeJobEvent(jobId, labels) {
  return {
    action: 'queued',
    verifiedWebhook: true,
    repo_owner: OWNER,
    repo_name: REPO,
    repo_id: REPO_ID,
    repo_private: true,
    run_id: '100',
    job_id: String(jobId),
    run_attempt: '1',
    labels,
  };
}

test('normalizeProfileName and parseRunnerProfiles validate controller and provisioner contracts', () => {
  assert.equal(normalizeProfileName(undefined), 'default');
  assert.equal(normalizeProfileName(null), 'default');
  assert.equal(normalizeProfileName(''), 'default');
  assert.equal(normalizeProfileName('default'), 'default');
  assert.equal(normalizeProfileName('fast-1'), 'fast-1');
  assert.equal(normalizeProfileName('INVALID'), null);
  assert.equal(normalizeProfileName('x'), null);

  assert.deepEqual(parseRunnerProfiles({}), []);
  assert.deepEqual(parseRunnerProfiles({ RUNNER_PROFILES_JSON: '' }), []);
  assert.throws(() => parseRunnerProfiles({}, { mode: 'invalid' }), /Invalid RUNNER_PROFILES_JSON/);

  const env = baseEnv({ RUNNER_PROFILES_JSON: JSON.stringify([FAST_PROFILE, HEAVY_PROFILE, ARM_PROFILE]) });
  const parsed = parseRunnerProfiles(env, { mode: 'controller' });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[2].architecture, 'arm64');

  const provEnv = {
    DEFAULT_ZONE: ZONE,
    INSTANCE_TEMPLATE_NAME: DEFAULT_TPL,
    RUNNER_PROFILES_JSON: JSON.stringify([
      { name: 'fast', instanceTemplateName: FAST_TPL, zones: [ZONE], architecture: 'x64' },
      { name: 'arm64', instanceTemplateName: ARM_TPL, zones: [ZONE], pilotWorkerMaxRuntimeSeconds: 600, architecture: 'arm64' },
    ]),
  };
  const provParsed = parseRunnerProfiles(provEnv, { mode: 'provisioner' });
  assert.equal(provParsed.length, 2);
  assert.equal(provParsed[0].routingLabel, undefined);
  assert.equal(provParsed[1].pilotWorkerMaxRuntimeSeconds, 600);

  const badCases = [
    ['{', 'controller'],
    [JSON.stringify([]), 'controller'],
    [JSON.stringify(['bad']), 'controller'],
    [JSON.stringify([{ name: 'default', instanceTemplateName: FAST_TPL, zones: [ZONE] }]), 'provisioner'],
    [JSON.stringify([{ name: 'fast', instanceTemplateName: FAST_TPL, zones: [ZONE], privateKeyVersion: KEY_VER }]), 'provisioner'],
    [JSON.stringify([{ ...FAST_PROFILE, instanceTemplateName: DEFAULT_TPL }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, zones: ['europe-west1-b'] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, architecture: 'sparc' }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, pilotWorkerMaxRuntimeSeconds: 10 }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, routingLabel: 'self-hosted', registeredRunnerLabels: ['self-hosted', 'x64'], requiredRunnerLabels: ['self-hosted'] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, routingLabel: 'gcp-one-job', registeredRunnerLabels: ['self-hosted', 'gcp-one-job'], requiredRunnerLabels: ['self-hosted', 'gcp-one-job'] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, requiredRunnerLabels: ['self-hosted', 'gcp-fast', 'missing'] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, requiredRunnerLabels: [] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, requiredRunnerLabels: ['self-hosted'] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, requiredRunnerLabels: ['linux'] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, registeredRunnerLabels: ['self-hosted'] }]), 'controller'],
    [JSON.stringify([{ ...ARM_PROFILE, registeredRunnerLabels: ['self-hosted', 'x64', 'gcp-arm64'] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, registeredRunnerLabels: ['self-hosted', 'arm64', 'gcp-fast'] }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, maxRunnerVms: 249 }]), 'controller'],
    [JSON.stringify([{ ...FAST_PROFILE, runnersPerVm: 17 }]), 'controller'],
    [JSON.stringify([FAST_PROFILE, { ...HEAVY_PROFILE, name: 'fast' }]), 'controller'],
    [JSON.stringify([FAST_PROFILE, { ...HEAVY_PROFILE, instanceTemplateName: FAST_TPL }]), 'controller'],
    [JSON.stringify([FAST_PROFILE, { ...HEAVY_PROFILE, routingLabel: 'gcp-fast', registeredRunnerLabels: FAST_PROFILE.registeredRunnerLabels, requiredRunnerLabels: FAST_PROFILE.requiredRunnerLabels }]), 'controller'],
  ];
  for (const [json, mode] of badCases) {
    assert.throws(() => parseRunnerProfiles(baseEnv({ RUNNER_PROFILES_JSON: json }), { mode }), /Invalid RUNNER_PROFILES_JSON/);
  }
  assert.throws(
    () => parseRunnerProfiles(baseEnv({ MAX_RUNNER_VMS: 'bad', RUNNER_PROFILES_JSON: JSON.stringify([FAST_PROFILE]) }), { mode: 'controller' }),
    /Invalid RUNNER_PROFILES_JSON/
  );
  // Provisioner mode accepts omitted architecture (defaults to x64).
  const omittedArch = parseRunnerProfiles({
    RUNNER_PROFILES_JSON: JSON.stringify([{ name: 'fast', instanceTemplateName: FAST_TPL, zones: [ZONE] }]),
  }, { mode: 'provisioner' });
  assert.equal(omittedArch[0].architecture, 'x64');
});

test('resolveRunnerProfile fails closed on zero matches and ambiguity', () => {
  assert.equal(resolveRunnerProfile('bad', [FAST_PROFILE], DEFAULT_PROFILE), null);
  assert.equal(resolveRunnerProfile(['self-hosted', 123], [FAST_PROFILE], DEFAULT_PROFILE), null);
  assert.equal(resolveRunnerProfile(['self-hosted', 'unknown'], [FAST_PROFILE], DEFAULT_PROFILE), null);
  assert.equal(resolveRunnerProfile(['self-hosted', 'gcp-fast'], [FAST_PROFILE, HEAVY_PROFILE], DEFAULT_PROFILE).name, 'fast');
  assert.equal(resolveRunnerProfile(['self-hosted', 'gcp-heavy'], [FAST_PROFILE, HEAVY_PROFILE], DEFAULT_PROFILE).name, 'heavy');
  assert.equal(resolveRunnerProfile(['self-hosted', 'gcp-one-job'], [FAST_PROFILE], DEFAULT_PROFILE).name, 'default');
  const singleLabelFast = { ...FAST_PROFILE, requiredRunnerLabels: ['gcp-fast'] };
  const parsedSingle = parseRunnerProfiles(baseEnv({ RUNNER_PROFILES_JSON: JSON.stringify([singleLabelFast]) }), { mode: 'controller' });
  assert.deepEqual(parsedSingle[0].requiredRunnerLabels, ['gcp-fast']);
  assert.equal(resolveRunnerProfile(['gcp-fast'], parsedSingle, DEFAULT_PROFILE).name, 'fast');
  assert.equal(resolveRunnerProfile(['self-hosted', 'linux', 'x64', 'gcp-fast'], parsedSingle, DEFAULT_PROFILE).name, 'fast');
  assert.equal(resolveRunnerProfile(['self-hosted'], parsedSingle, DEFAULT_PROFILE), null);
  assert.throws(
    () => resolveRunnerProfile(['self-hosted', 'gcp-fast'], [FAST_PROFILE, { ...HEAVY_PROFILE, name: 'fast-b', routingLabel: 'gcp-fast', requiredRunnerLabels: ['self-hosted', 'gcp-fast'], registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'] }], DEFAULT_PROFILE),
    err => err.code === 'RUNNER_PROFILE_AMBIGUOUS'
  );
});

test('infrastructure-config enforces cloud_run_direct for non-empty runner_profiles', () => {
  const profilesJson = JSON.stringify([FAST_PROFILE, HEAVY_PROFILE]);
  const validEnv = baseEnv({ RUNNER_PROFILES_JSON: profilesJson });
  const cfg = readInfrastructureConfiguration(validEnv);
  assert.equal(cfg.RUNNER_PROFILES.length, 2);
  validateConfiguration(validEnv, cfg);

  const legacyEnv = baseEnv({ PROVISIONING_TRANSPORT: 'cloud_build_legacy', RUNNER_PROFILES_JSON: profilesJson });
  assert.throws(() => readInfrastructureConfiguration(legacyEnv), /Invalid PROVISIONING_TRANSPORT/);
  assert.throws(() => validateConfiguration(legacyEnv, { ...cfg, PROVISIONING_TRANSPORT: 'cloud_build_legacy' }), /cloud_run_direct/);
  assert.equal(readInfrastructureConfiguration(baseEnv()).RUNNER_PROFILES, undefined);
});

test('webhook-runtime resolves profile and rejects ambiguous matches with HTTP 409', async () => {
  const overlapping = {
    ...HEAVY_PROFILE,
    name: 'fast-dup',
    routingLabel: 'gcp-fast',
    requiredRunnerLabels: ['self-hosted', 'gcp-fast'],
    registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
  };
  const secret = 'test-webhook-secret-value';
  const firestore = makeFirestore();
  const runtime = createWebhookRuntime({
    environment: baseEnv({ RUNNER_PROFILES_JSON: JSON.stringify([FAST_PROFILE, HEAVY_PROFILE]) }),
    clients: {
      firestore,
      compute: { async get() { throw { code: 5 }; }, async *aggregatedListAsync() {} },
      cloudBuild: { async getBuild() { return []; }, async createBuild() { return [{ metadata: { build: { id: 'b1' } } }]; } },
      secretManager: { async accessSecretVersion() { return [{ payload: { data: Buffer.from(secret) } }]; } },
      verifyPrivateRepository: async () => true,
    },
  });
  assert.equal(runtime.eligible(makeJobEvent(1, ['self-hosted', 'gcp-fast'])), true);
  assert.equal(runtime.eligible(makeJobEvent(2, ['self-hosted', 'unknown'])), false);
  assert.equal(runtime.resolveProfile({ labels: ['self-hosted', 'gcp-heavy'] }).name, 'heavy');
  assert.equal(runtime.resolveProfile({ labels: 'not-array' }), null);

  // Ambiguous resolution in webhookHandler returns 409 without Firestore pool write.
  const body = Buffer.from(JSON.stringify({
    action: 'queued',
    repository: { owner: { login: OWNER }, name: REPO, id: REPO_ID, private: true },
    workflow_job: { id: 9, run_id: 1, run_attempt: 1, labels: ['self-hosted', 'gcp-fast'], head_branch: 'main' },
  }));
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  const ambigRuntime = createWebhookRuntime({
    environment: baseEnv(),
    infrastructureConfig: {
      ...readInfrastructureConfiguration(baseEnv()),
      RUNNER_PROFILES: [FAST_PROFILE, overlapping],
    },
    clients: {
      firestore,
      compute: { async get() { throw { code: 5 }; }, async *aggregatedListAsync() {} },
      cloudBuild: { async getBuild() { return []; }, async createBuild() { return [{ metadata: { build: { id: 'b1' } } }]; } },
      secretManager: { async accessSecretVersion() { return [{ payload: { data: Buffer.from(secret) } }]; } },
      verifyPrivateRepository: async () => true,
    },
  });
  let statusCode;
  let sent;
  await ambigRuntime.webhookHandler(
    {
      method: 'POST',
      rawBody: body,
      headers: {
        'x-hub-signature-256': sig,
        'x-github-event': 'workflow_job',
        'x-github-delivery': 'del-1',
      },
    },
    { status(code) { statusCode = code; return this; }, send(msg) { sent = msg; return this; } }
  );
  assert.equal(statusCode, 409);
  assert.match(sent, /Ambiguous/);
  assert.equal(firestore.docs.has('provisioning_pools/global'), false);
});

test('direct-provisioner enforces static template allowlist, pool match, and Firestore record match', async () => {
  const now = 1000000;
  const ev = makeJobEvent(42, ['self-hosted', 'gcp-fast']);
  const alloc = identity(ev);
  const token = '11111111-1111-4111-8111-111111111111';
  const firestore = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [alloc.key]: {
          name: alloc.name,
          token,
          zone: ZONE,
          state: 'submitting',
          creationStarted: false,
          bootstrapExpiresAtMs: now + 60000,
          profileName: 'fast',
          instanceTemplateName: FAST_TPL,
        },
      }),
    },
    [`job_provisioning/${alloc.key}`]: { done: false, state: 'pending' },
  });
  const tplCalls = [];
  const insertCalls = [];
  const prov = createDirectProvisioner({
    firestore,
    compute: {
      async insert(args) { insertCalls.push(args); return [{ name: 'op-1' }]; },
      async get() { return [{ status: 'RUNNING', name: alloc.name, id: '99', creationTimestamp: '2026-10-05T00:00:00Z', networkInterfaces: [{ subnetwork: SUBNETWORK }], serviceAccounts: [{ email: WORKER_SA, scopes: [] }], metadata: { items: [{ key: 'allocation-key', value: alloc.key }, { key: 'reservation-token', value: token }] } }]; },
    },
    instanceTemplates: {
      async get(args) {
        tplCalls.push(args.instanceTemplate);
        return [makeTemplate({ pool: 'fast', runnersPerVm: 4 })];
      },
    },
    project: PROJECT,
    instanceTemplateName: DEFAULT_TPL,
    workerServiceAccount: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_SA_ID,
    brokerUrl: BROKER_URL,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    runnerZones: [ZONE],
    runnerProfiles: [FAST_PROFILE, HEAVY_PROFILE],
    authenticate: async () => ({ verified: true }),
    clock: () => now,
  });

  const invoke = async body => {
    let status;
    let json;
    await prov.handle(
      { method: 'POST', rawBody: Buffer.from(JSON.stringify(body)), body },
      { set() { return this; }, status(c) { status = c; return this; }, json(j) { json = j; return this; } }
    );
    return { status, json };
  };
  const baseBody = {
    allocationKey: alloc.key,
    token,
    name: alloc.name,
    zone: ZONE,
    project: PROJECT,
    repoOwner: OWNER,
    repoName: REPO,
    runId: '100',
    jobId: '42',
    runAttempt: '1',
    runnersPerVm: 4,
    bootstrapExpiresAtMs: now + 60000,
    profileName: 'fast',
    instanceTemplateName: FAST_TPL,
  };

  // Unallowlisted template rejected BEFORE calling instanceTemplates.get.
  assert.equal((await invoke({ ...baseBody, instanceTemplateName: 'evil-template' })).status, 412);
  assert.equal(tplCalls.length, 0);

  // Mismatched profileName vs template rejected.
  assert.equal((await invoke({ ...baseBody, profileName: 'heavy', instanceTemplateName: FAST_TPL })).status, 412);
  assert.equal(tplCalls.length, 0);

  // Invalid profileName rejected with 400.
  assert.equal((await invoke({ ...baseBody, profileName: 'BAD!' })).status, 400);

  // validateTemplate rejects wrong/missing worker-pool.
  assert.throws(
    () => validateTemplate(makeTemplate({ pool: undefined, runnersPerVm: 4 }), { workerServiceAccount: WORKER_SA, runnersPerVm: 4, expectedPool: 'fast' }),
    /PROVISIONER_TEMPLATE_INVALID/
  );
  assert.throws(
    () => validateTemplate(makeTemplate({ pool: 'heavy', runnersPerVm: 4 }), { workerServiceAccount: WORKER_SA, runnersPerVm: 4, expectedPool: 'fast' }),
    /PROVISIONER_TEMPLATE_INVALID/
  );

  // Reset terminal failure flag and test Firestore mismatch rejection.
  const entriesObj = JSON.parse(firestore.docs.get('provisioning_pools/global').entries);
  delete entriesObj[alloc.key].provisionerTerminalFailure;
  entriesObj[alloc.key].instanceTemplateName = HEAVY_TPL;
  firestore.docs.set('provisioning_pools/global', { entries: JSON.stringify(entriesObj) });
  assert.equal((await invoke(baseBody)).status, 409);

  // Now match persisted record and succeed.
  entriesObj[alloc.key].instanceTemplateName = FAST_TPL;
  firestore.docs.set('provisioning_pools/global', { entries: JSON.stringify(entriesObj) });
  const ok = await invoke(baseBody);
  assert.equal(ok.status, 200);
  assert.equal(insertCalls[0].instanceResource.labels['worker-pool'], 'fast');
  assert.ok(insertCalls[0].instanceResource.metadata.items.some(i => i.key === 'worker-pool' && i.value === 'fast'));
  assert.match(insertCalls[0].sourceInstanceTemplate, new RegExp(FAST_TPL));
});

test('bootstrap store, managed-instance verifier, and waiting recovery enforce multi-profile isolation', async () => {
  const now = 2000000;
  const ev = makeJobEvent(77, ['self-hosted', 'gcp-fast']);
  const alloc = identity(ev);
  const hostEv = makeJobEvent(76, ['self-hosted', 'gcp-fast']);
  const hostAlloc = identity(hostEv);
  const token = '22222222-2222-4222-8222-222222222222';
  const hostToken = '33333333-3333-4333-8333-333333333333';
  const inc = '2026-10-05T00:00:00.000Z';
  const firestore = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [hostAlloc.key]: {
          name: hostAlloc.name, token: hostToken, state: 'active', zone: ZONE, project: PROJECT,
          instanceId: '501', instanceCreationTimestamp: inc, workerServiceAccountEmail: WORKER_SA,
          workerServiceAccountUniqueId: WORKER_SA_ID, bootstrapExpiresAtMs: now + 60000,
          runnersPerVm: 4, slotIndex: 0, hostAllocationKey: hostAlloc.key,
          repoOwner: OWNER, repoName: REPO, profileName: 'fast', instanceTemplateName: FAST_TPL,
        },
        [alloc.key]: {
          name: hostAlloc.name, token, state: 'active', zone: ZONE, project: PROJECT,
          instanceId: '501', instanceCreationTimestamp: inc, workerServiceAccountEmail: WORKER_SA,
          workerServiceAccountUniqueId: WORKER_SA_ID, bootstrapExpiresAtMs: now + 60000,
          runnersPerVm: 4, slotIndex: 1, reusedVm: true, hostAllocationKey: hostAlloc.key,
          repoOwner: OWNER, repoName: REPO, profileName: 'fast', instanceTemplateName: FAST_TPL,
          runnerName: `${hostAlloc.name}-s1`,
        },
      }),
    },
    [`job_provisioning/${hostAlloc.key}`]: { done: false, state: 'active', event: JSON.stringify(hostEv) },
    [`job_provisioning/${alloc.key}`]: { done: false, state: 'active', event: JSON.stringify(ev) },
  });
  const store = createAllocationBootstrapStore({
    firestore,
    project: PROJECT,
    zone: ZONE,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_SA_ID,
    registeredLabels: DEFAULT_PROFILE.registeredRunnerLabels,
    routingLabel: DEFAULT_PROFILE.routingLabel,
    runnerProfiles: [FAST_PROFILE, HEAVY_PROFILE],
    clock: () => now,
  });
  const slot = await store.readSlotAssignment({ vmName: hostAlloc.name, instanceId: '501', slotIndex: 1 });
  assert.equal(slot.profileName, 'fast');
  assert.deepEqual(slot.registeredLabels, FAST_PROFILE.registeredRunnerLabels);

  // broker.inspectSlot must preserve profileName for named profiles and omit it for default.
  const broker = createAllocationBootstrapBroker({
    store,
    verifyIdentity: async (_assertion, assignment) => ({
      incarnation: assignment.incarnation,
      instanceId: assignment.instanceId,
      name: assignment.name,
    }),
    github: { mintJit: async () => { throw new Error('unused'); } },
    jitProviderLifetimeQualified: true,
    clock: () => now,
  });
  const namedInspect = await broker.inspectSlot({ vmName: hostAlloc.name, instanceId: '501', slotIndex: 1 }, 'tok');
  assert.equal(namedInspect.ok, true);
  assert.equal(namedInspect.ready, true);
  assert.equal(namedInspect.profileName, 'fast');
  assert.equal(namedInspect.slotIndex, 1);

  const defaultBroker = createAllocationBootstrapBroker({
    store: {
      readBootstrapAllocation: async () => null,
      readSlotAssignment: async () => ({
        allocationKey: alloc.key, reservationToken: token, repositoryOwner: OWNER, repositoryName: REPO,
        runId: '100', jobId: '77', attempt: '1', slotIndex: 1,
        bootstrapExpiresAtMs: now + 60000, incarnation: inc, instanceId: '501', name: hostAlloc.name,
      }),
      claimBootstrap: async () => null,
      recordBootstrapMintEvidence: async () => null,
      commitBootstrapReceipt: async () => null,
    },
    verifyIdentity: async (_assertion, assignment) => ({
      incarnation: assignment.incarnation,
      instanceId: assignment.instanceId,
      name: assignment.name,
    }),
    github: { mintJit: async () => { throw new Error('unused'); } },
    jitProviderLifetimeQualified: true,
    clock: () => now,
  });
  const defaultInspect = await defaultBroker.inspectSlot({ vmName: hostAlloc.name, instanceId: '501', slotIndex: 1 }, 'tok');
  assert.equal(defaultInspect.ok, true);
  assert.equal(defaultInspect.ready, true);
  assert.equal(Object.hasOwn(defaultInspect, 'profileName'), false);

  // Claim + evidence + receipt record profile-specific labels.
  const req = {
    allocationKey: alloc.key, reservationToken: token, repositoryOwner: OWNER, repositoryName: REPO,
    runId: '100', jobId: '77', attempt: '1', instanceId: '501', slotIndex: 1,
  };
  const idProof = {
    project: PROJECT, zone: ZONE, name: hostAlloc.name, instanceId: '501', incarnation: inc,
    serviceAccountEmail: WORKER_SA, serviceAccountUniqueId: WORKER_SA_ID,
    checkedAtMs: now, expiresAtMs: now + 60000,
  };
  const claimId = '44444444-4444-4444-8444-444444444444';
  const claimed = await store.claimBootstrap(req, idProof, claimId);
  assert.deepEqual(claimed.registeredLabels, FAST_PROFILE.registeredRunnerLabels);
  const material = { runnerId: 77, runnerName: `${hostAlloc.name}-s1`, releaseBeforeMs: now + 30000, providerExpiresAtMs: null };
  await store.recordBootstrapMintEvidence(req, claimId, material);
  await store.commitBootstrapReceipt(req, idProof, claimId, material, now);
  const saved = JSON.parse(firestore.docs.get('provisioning_pools/global').entries)[alloc.key];
  assert.deepEqual(saved.runnerIdentity.labels, FAST_PROFILE.registeredRunnerLabels);

  // managed-instance-verifier checks worker-pool metadata (omitted defaults to 'default').
  const makeVerifier = poolAttr => createManagedInstanceVerifier({
    audience: BROKER_URL,
    clock: () => now,
    idTokenClient: {
      async verifyIdToken() {
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com', aud: BROKER_URL, email_verified: true,
            email: WORKER_SA, sub: WORKER_SA_ID, iat: Math.floor(now / 1000) - 5, exp: Math.floor(now / 1000) + 60,
            google: { compute_engine: { instance_id: '501', instance_name: hostAlloc.name, project_id: PROJECT, zone: ZONE } },
          }),
        };
      },
    },
    instancesClient: {
      async get() {
        const items = [
          { key: 'allocation-key', value: hostAlloc.key },
          { key: 'repo-owner', value: OWNER },
          { key: 'repo-name', value: REPO },
          { key: 'allocation-broker-url', value: BROKER_URL },
          { key: 'runner-count', value: '4' },
          { key: 'vm-id', value: hostAlloc.name },
          ...(poolAttr !== undefined ? [{ key: 'worker-pool', value: poolAttr }] : []),
        ];
        return [{
          id: '501', name: hostAlloc.name, status: 'RUNNING', creationTimestamp: inc,
          scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE' },
          serviceAccounts: [{ email: WORKER_SA }],
          networkInterfaces: [{}],
          metadata: { items },
        }];
      },
    },
  });
  const baseAlloc = {
    reusedVm: true, runnersPerVm: 4, hostAllocationKey: hostAlloc.key,
    repositoryOwner: OWNER, repositoryName: REPO, project: PROJECT, zone: ZONE,
    name: hostAlloc.name, instanceId: '501', incarnation: inc,
    workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_SA_ID,
    profileName: 'fast',
  };
  await makeVerifier('fast')('x'.repeat(80), baseAlloc);
  await assert.rejects(() => makeVerifier('heavy')('x'.repeat(80), baseAlloc), /BOOTSTRAP_IDENTITY_REJECTED/);
  await assert.rejects(() => makeVerifier(undefined)('x'.repeat(80), baseAlloc), /BOOTSTRAP_IDENTITY_REJECTED/);
  await makeVerifier(undefined)('x'.repeat(80), { ...baseAlloc, profileName: undefined });

  // waiting-recovery skips saturated heavy jobs to prevent head-of-line blocking of fast jobs.
  const waitEvents = [
    makeJobEvent(301, ['self-hosted', 'gcp-heavy']),
    makeJobEvent(302, ['self-hosted', 'gcp-heavy']),
    makeJobEvent(303, ['self-hosted', 'gcp-fast']),
  ];
  const waitDocs = Object.fromEntries(waitEvents.map(e => [
    `job_provisioning/${identity(e).key}`,
    { done: false, state: 'waiting', event: JSON.stringify(e) },
  ]));
  const waitDb = makeFirestore(waitDocs);
  const calls = [];
  const waiting = createWaitingRecovery({
    firestore: waitDb,
    batchSize: 2,
    isEligible: () => true,
    resolveProfile: e => resolveRunnerProfile(e.labels, [FAST_PROFILE, HEAVY_PROFILE], DEFAULT_PROFILE),
    provisioning: {
      async provision(e) {
        calls.push(e.job_id);
        return e.labels.includes('gcp-heavy') ? 'capacity' : 'pending';
      },
    },
  });
  const res = await waiting.recoverWaiting();
  assert.equal(res.status, 'completed');
  assert.ok(calls.includes('303'));
  assert.equal(calls.filter(id => id === '301' || id === '302').length, 1);

  // controller-profile composes runnerProfiles cleanly.
  const profileObj = createControllerProfile({
    infrastructureConfig: readInfrastructureConfiguration(baseEnv({ RUNNER_PROFILES_JSON: JSON.stringify([FAST_PROFILE, HEAVY_PROFILE]) })),
    firestore: waitDb,
    compute: { async get() { throw { code: 5 }; } },
    cloudBuild: { async getBuild() { return []; } },
    environment: baseEnv({ RUNNER_PROFILES_JSON: JSON.stringify([FAST_PROFILE, HEAVY_PROFILE]) }),
    registeredLabels: DEFAULT_PROFILE.registeredRunnerLabels,
  });
  assert.ok(profileObj.scheduler && profileObj.recovery && profileObj.retirement);
});

test('allocation-recovery and retirement-controller enforce profileName and worker-pool metadata', async () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const ev = makeJobEvent(91, ['self-hosted', 'gcp-fast']);
  const alloc = identity(ev);
  const token = '55555555-5555-4555-8555-555555555555';
  const inc = '2026-10-04T23:59:00.000Z';
  const makeVm = pool => ({
    selfLink: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/${ZONE}/instances/${alloc.name}`,
    zone: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/${ZONE}`,
    name: alloc.name,
    id: '888',
    status: 'RUNNING',
    creationTimestamp: inc,
    labels: { purpose: 'github-runner', ...(pool ? { 'worker-pool': pool } : {}) },
    scheduling: { provisioningModel: 'SPOT', instanceTerminationAction: 'DELETE', automaticRestart: false },
    serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
    networkInterfaces: [{ networkIP: '10.42.0.2', network: 'net', subnetwork: SUBNETWORK }],
    metadata: {
      items: [
        { key: 'allocation-key', value: alloc.key },
        { key: 'reservation-token', value: token },
        { key: 'repo-owner', value: OWNER },
        { key: 'repo-name', value: REPO },
        { key: 'run-id', value: '100' },
        { key: 'job-id', value: '91' },
        { key: 'run-attempt', value: '1' },
        { key: 'vm-id', value: alloc.name },
        { key: 'allocation-broker-url', value: BROKER_URL },
        { key: 'runner-count', value: '1' },
        { key: 'worker-profile', value: 'trusted-private-one-job' },
        { key: 'bootstrap-expires-at-ms', value: String(now + 60000) },
        ...(pool ? [{ key: 'worker-pool', value: pool }] : []),
      ],
    },
  });
  const firestore = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [alloc.key]: {
          name: alloc.name, token, state: 'pending', zone: ZONE, project: PROJECT,
          profileName: 'fast', instanceTemplateName: FAST_TPL,
          workerServiceAccountEmail: WORKER_SA, workerServiceAccountUniqueId: WORKER_SA_ID,
          brokerUrl: BROKER_URL, bootstrapExpiresAtMs: now + 60000, creationStarted: true,
        },
      }),
    },
    [`job_provisioning/${alloc.key}`]: { done: false, state: 'pending', event: JSON.stringify(ev) },
  });
  const makeRec = vmPool => createAllocationRecovery({
    firestore,
    compute: { async get() { return [makeVm(vmPool)]; } },
    cloudBuild: { async getBuild() { return []; } },
    project: PROJECT,
    zone: ZONE,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_SA_ID,
    brokerUrl: BROKER_URL,
    bootstrapTTLms: 600000,
    registeredLabels: DEFAULT_PROFILE.registeredRunnerLabels,
    routingLabel: DEFAULT_PROFILE.routingLabel,
    runnerProfiles: [FAST_PROFILE, HEAVY_PROFILE],
    clock: () => now,
  });
  assert.equal((await makeRec('heavy').hydrateAllocation(alloc.key)).status, 'preserved');
  assert.equal((await makeRec('fast').hydrateAllocation(alloc.key)).status, 'hydrated');

  // retirement-controller preserves entry.profileName in retireExpiredClaimed cleanup record.
  const claimId = '66666666-6666-4666-8666-666666666666';
  const expiredBootstrap = { version: 1, state: 'claimed', claimId, claimedAtMs: now - 10000, expiresAtMs: now - 1 };
  const retDb = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [alloc.key]: {
          name: alloc.name, token, state: 'active', zone: ZONE, project: PROJECT,
          instanceId: '888', instanceCreationTimestamp: inc,
          profileName: 'fast', instanceTemplateName: FAST_TPL,
          bootstrapExpiresAtMs: now - 1, bootstrap: expiredBootstrap,
        },
      }),
    },
    [`job_provisioning/${alloc.key}`]: { done: false, state: 'active', event: JSON.stringify(ev), bootstrap: JSON.stringify(expiredBootstrap) },
  });
  const retirement = createRetirementController({
    firestore: retDb,
    compute: { async get() { throw { code: 5 }; }, async delete() {} },
    runnerAdapter: { async listRunnerPage() { return { total_count: 0, runners: [] }; } },
    projectId: PROJECT,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    approvedQuiescence: true,
    clock: () => now,
  });
  const retRes = await retirement.retireExpiredClaimed({
    key: alloc.key, token, name: alloc.name, zone: ZONE, project: PROJECT, instanceId: '888', instanceCreationTimestamp: inc, claimId,
  });
  assert.equal(retRes.status, 'retired');
  const cleanup = JSON.parse(retDb.docs.get(`job_provisioning/${alloc.key}`).cleanup);
  assert.equal(cleanup.profileName, 'fast');
  assert.equal(cleanup.allocation.profileName, 'fast');
});

test('fail-closed profile identity guards across retirement, capacity accounting, and provisioner job.event binding', async () => {
  const now = 3000000;
  const ev = makeJobEvent(91, ['self-hosted', 'gcp-fast']);
  const alloc = identity(ev);
  const sibEv = makeJobEvent(92, ['self-hosted', 'gcp-fast']);
  const sibAlloc = identity(sibEv);
  const inc = '2026-10-05T00:00:00.000Z';
  const token = '77777777-7777-4777-8777-777777777777';
  const claimId = '88888888-8888-4888-8888-888888888888';

  // RS-269543: named profiles without explicit instanceTemplateName must NOT be treated as sibling slots.
  const expiredBootstrap = { version: 1, state: 'claimed', claimId, claimedAtMs: now - 10000, expiresAtMs: now - 1 };
  const retDb = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [alloc.key]: {
          name: alloc.name, token, state: 'active', zone: ZONE, project: PROJECT,
          instanceId: '901', instanceCreationTimestamp: inc,
          runnersPerVm: 4, slotIndex: 0, profileName: 'fast',
          bootstrapExpiresAtMs: now - 1, bootstrap: expiredBootstrap,
        },
        [sibAlloc.key]: {
          name: alloc.name, token: '99999999-9999-4999-8999-999999999999', state: 'active', zone: ZONE, project: PROJECT,
          instanceId: '901', instanceCreationTimestamp: inc,
          runnersPerVm: 4, slotIndex: 1, profileName: 'fast',
          bootstrapExpiresAtMs: now + 60000,
        },
      }),
    },
    [`job_provisioning/${alloc.key}`]: { done: false, state: 'active', event: JSON.stringify(ev), bootstrap: JSON.stringify(expiredBootstrap) },
    [`job_provisioning/${sibAlloc.key}`]: { done: false, state: 'active', event: JSON.stringify(sibEv) },
  });
  const retirement = createRetirementController({
    firestore: retDb,
    compute: { async get() { throw { code: 5 }; }, async delete() {} },
    runnerAdapter: { async listRunnerPage() { return { total_count: 0, runners: [] }; } },
    projectId: PROJECT,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    approvedQuiescence: true,
    clock: () => now,
  });
  const retNamedNoTpl = await retirement.retireExpiredClaimed({
    key: alloc.key, token, name: alloc.name, zone: ZONE, project: PROJECT, instanceId: '901', instanceCreationTimestamp: inc, claimId,
  });
  // Because sameProfile refuses to match two named 'fast' entries lacking instanceTemplateName,
  // it retires alloc cleanly as 'retired' (not 'slot_retired').
  assert.equal(retNamedNoTpl.status, 'retired');

  // RS-269543: invalid profileName on both entries also fails closed.
  const badProfDb = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [alloc.key]: {
          name: alloc.name, token, state: 'active', zone: ZONE, project: PROJECT,
          instanceId: '902', instanceCreationTimestamp: inc,
          runnersPerVm: 4, slotIndex: 0, profileName: 'INVALID!', instanceTemplateName: FAST_TPL,
          bootstrapExpiresAtMs: now - 1, bootstrap: expiredBootstrap,
        },
        [sibAlloc.key]: {
          name: alloc.name, token: '99999999-9999-4999-8999-999999999999', state: 'active', zone: ZONE, project: PROJECT,
          instanceId: '902', instanceCreationTimestamp: inc,
          runnersPerVm: 4, slotIndex: 1, profileName: 'INVALID!', instanceTemplateName: FAST_TPL,
          bootstrapExpiresAtMs: now + 60000,
        },
      }),
    },
    [`job_provisioning/${alloc.key}`]: { done: false, state: 'active', event: JSON.stringify(ev), bootstrap: JSON.stringify(expiredBootstrap) },
    [`job_provisioning/${sibAlloc.key}`]: { done: false, state: 'active', event: JSON.stringify(sibEv) },
  });
  const retBadProf = await createRetirementController({
    firestore: badProfDb,
    compute: { async get() { throw { code: 5 }; }, async delete() {} },
    runnerAdapter: { async listRunnerPage() { return { total_count: 0, runners: [] }; } },
    projectId: PROJECT,
    repositoryOwner: OWNER,
    repositoryName: REPO,
    approvedQuiescence: true,
    clock: () => now,
  }).retireExpiredClaimed({
    key: alloc.key, token, name: alloc.name, zone: ZONE, project: PROJECT, instanceId: '902', instanceCreationTimestamp: inc, claimId,
  });
  assert.equal(retBadProf.status, 'retired');

  // RS-2A55AC: invalid live worker-pool label or invalid entry profileName conservatively charges capacity.
  const badEntryDb = makeFirestore({
    'provisioning_pools/global': {
      entries: JSON.stringify({
        [sibAlloc.key]: {
          name: 'bad-entry-vm', token: '99999999-9999-4999-8999-999999999999',
          state: 'active', zone: ZONE, project: PROJECT, profileName: 'INVALID!',
        },
      }),
    },
  });
  const provBadEntry = coordinator({
    firestore: badEntryDb,
    compute: { async *aggregatedListAsync() { yield [`zones/${ZONE}`, { instances: [] }]; } },
    project: PROJECT,
    zone: ZONE,
    limit: 1,
    runnersPerVm: 1,
    instanceTemplateName: DEFAULT_TPL,
    runnerProfiles: [{ ...FAST_PROFILE, maxRunnerVms: 1 }],
    resolveProfile: () => ({ ...FAST_PROFILE, maxRunnerVms: 1 }),
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_SA_ID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    createBuild: async () => { throw new Error('must not build'); },
  });
  assert.equal(await provBadEntry.provision(ev), 'capacity');

  const badLiveDb = makeFirestore({});
  const provBadLive = coordinator({
    firestore: badLiveDb,
    compute: {
      async *aggregatedListAsync() {
        yield [`zones/${ZONE}`, {
          instances: [{ name: 'bad-label-vm', id: '777', creationTimestamp: inc, status: 'RUNNING', labels: { 'worker-pool': 'INVALID!' } }],
        }];
      },
    },
    project: PROJECT,
    zone: ZONE,
    limit: 1,
    runnersPerVm: 1,
    instanceTemplateName: DEFAULT_TPL,
    runnerProfiles: [{ ...FAST_PROFILE, maxRunnerVms: 1 }],
    resolveProfile: () => ({ ...FAST_PROFILE, maxRunnerVms: 1 }),
    workerServiceAccountEmail: WORKER_SA,
    workerServiceAccountUniqueId: WORKER_SA_ID,
    brokerUrl: BROKER_URL,
    clock: () => now,
    createBuild: async () => { throw new Error('must not build'); },
  });
  assert.equal(await provBadLive.provision(ev), 'capacity');

  // RS-B896C5: direct-provisioner verifies job.event identity when present (rejects malformed or mismatched).
  const makeProv = (jobDoc) => {
    const db = makeFirestore({
      'provisioning_pools/global': {
        entries: JSON.stringify({
          [alloc.key]: {
            name: alloc.name, token, state: 'submitting', zone: ZONE, project: PROJECT,
            profileName: 'fast', instanceTemplateName: FAST_TPL,
            bootstrapExpiresAtMs: now + 60000, creationStarted: false,
          },
        }),
      },
      [`job_provisioning/${alloc.key}`]: jobDoc,
    });
    return createDirectProvisioner({
      firestore: db,
      compute: { async insert() { return [{ latestResponse: { targetId: '1' } }]; }, async get() { return [{ id: '1', creationTimestamp: inc, status: 'RUNNING' }]; } },
      instanceTemplates: {
        async get({ instanceTemplate }) {
          return [{
            name: instanceTemplate,
            selfLink: `https://compute.googleapis.com/compute/v1/projects/${PROJECT}/regions/us-central1/instanceTemplates/${instanceTemplate}`,
            properties: {
              machineType: 'n2d-standard-8',
              disks: [{ boot: true, autoDelete: true, initializeParams: { sourceImage: 'projects/example-project/global/images/w' } }],
              networkInterfaces: [{ subnetwork: `projects/${PROJECT}/regions/us-central1/subnetworks/workers` }],
              serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
              scheduling: { provisioningModel: 'SPOT', preemptible: true, automaticRestart: false, onHostMaintenance: 'TERMINATE', instanceTerminationAction: 'DELETE' },
              shieldedInstanceConfig: { enableSecureBoot: true, enableVtpm: true, enableIntegrityMonitoring: true },
              metadata: { items: [{ key: 'runner-count', value: '4' }, { key: 'worker-profile', value: 'trusted-private-multi-runner' }, { key: 'worker-pool', value: 'fast' }, { key: 'block-project-ssh-keys', value: 'true' }, { key: 'enable-oslogin', value: 'true' }, { key: 'serial-port-enable', value: 'false' }] },
            },
          }];
        },
      },
      project: PROJECT,
      instanceTemplateName: DEFAULT_TPL,
      workerServiceAccount: WORKER_SA,
      workerServiceAccountUniqueId: WORKER_SA_ID,
      brokerUrl: BROKER_URL,
      repositoryOwner: OWNER,
      repositoryName: REPO,
      runnerZones: [ZONE],
      runnerProfiles: [FAST_PROFILE],
      authenticate: async () => ({ verified: true }),
      clock: () => now,
    });
  };
  const invokeProv = async (handler) => {
    const body = {
      project: PROJECT, repoOwner: OWNER, repoName: REPO,
      allocationKey: alloc.key, token, name: alloc.name, zone: ZONE,
      runId: '100', jobId: '91', runAttempt: '1', attempt: '1',
      runnersPerVm: 4, bootstrapExpiresAtMs: now + 60000,
      profileName: 'fast', instanceTemplateName: FAST_TPL,
    };
    let status; let payload;
    const res = { set() { return this; }, status(s) { status = s; return this; }, json(p) { payload = p; return this; } };
    await handler.handle({ method: 'POST', rawBody: Buffer.from(JSON.stringify(body)), body }, res);
    return { status, payload };
  };
  const badJsonRes = await invokeProv(makeProv({ done: false, state: 'pending', event: '{bad' }));
  assert.equal(badJsonRes.status, 409);
  const mismatchRes = await invokeProv(makeProv({ done: false, state: 'pending', event: JSON.stringify(makeJobEvent(999, ['self-hosted', 'gcp-fast'])) }));
  assert.equal(mismatchRes.status, 409);
  const matchRes = await invokeProv(makeProv({ done: false, state: 'pending', event: JSON.stringify(ev) }));
  assert.equal(matchRes.status, 200);
});

test('RS-137E08, RS-6A51F2, RS-C8775D, RS-168398, RS-52F401 regressions', async () => {
  const now = 1735689600000;
  const inc = '2026-12-31T00:00:00.000Z';
  const ev = makeJobEvent(201, ['self-hosted', 'gcp-fast']);
  const alloc = identity(ev);
  const token = '11111111-2222-4333-8444-555555555555';

  // 1) RS-6A51F2: direct-provisioner rejects named profile with missing current.instanceTemplateName,
  // rejects explicit default with mismatched template, rejects cross-profile template override,
  // and attaches worker-pool: 'default' when runnerProfiles is non-empty.
  const makeProvWith = ({ poolEntry, runnerProfiles = [FAST_PROFILE], onInsert = () => {} }) => {
    const db = makeFirestore({
      'provisioning_pools/global': { entries: JSON.stringify({ [alloc.key]: poolEntry }) },
      [`job_provisioning/${alloc.key}`]: { done: false, state: 'pending' },
    });
    return createDirectProvisioner({
      firestore: db,
      compute: {
        async insert(args) { onInsert(args); return [{ latestResponse: { targetId: '1' } }]; },
        async get() { return [{ id: '1', creationTimestamp: inc, status: 'RUNNING' }]; },
      },
      instanceTemplates: {
        async get({ instanceTemplate }) {
          const isFast = instanceTemplate === FAST_TPL;
          return [{
            name: instanceTemplate,
            selfLink: `https://compute.googleapis.com/compute/v1/projects/${PROJECT}/regions/us-central1/instanceTemplates/${instanceTemplate}`,
            properties: {
              machineType: isFast ? 'n2d-standard-8' : 'e2-standard-2',
              disks: [{ boot: true, autoDelete: true, initializeParams: { sourceImage: 'projects/example-project/global/images/w' } }],
              networkInterfaces: [{ subnetwork: `projects/${PROJECT}/regions/us-central1/subnetworks/workers` }],
              serviceAccounts: [{ email: WORKER_SA, scopes: [] }],
              scheduling: { provisioningModel: 'SPOT', preemptible: true, automaticRestart: false, onHostMaintenance: 'TERMINATE', instanceTerminationAction: 'DELETE' },
              shieldedInstanceConfig: { enableSecureBoot: true, enableVtpm: true, enableIntegrityMonitoring: true },
              metadata: {
                items: [
                  { key: 'runner-count', value: isFast ? '4' : '1' },
                  { key: 'worker-profile', value: isFast ? 'trusted-private-multi-runner' : 'trusted-private-one-job' },
                  ...(isFast ? [{ key: 'worker-pool', value: 'fast' }] : []),
                  { key: 'block-project-ssh-keys', value: 'true' },
                  { key: 'enable-oslogin', value: 'true' },
                  { key: 'serial-port-enable', value: 'false' },
                ],
              },
            },
          }];
        },
      },
      project: PROJECT,
      instanceTemplateName: DEFAULT_TPL,
      workerServiceAccount: WORKER_SA,
      workerServiceAccountUniqueId: WORKER_SA_ID,
      brokerUrl: BROKER_URL,
      repositoryOwner: OWNER,
      repositoryName: REPO,
      runnerZones: [ZONE],
      runnerProfiles,
      authenticate: async () => ({ verified: true }),
      clock: () => now,
    });
  };
  const callProv = async (prov, overrides = {}) => {
    const body = {
      project: PROJECT, repoOwner: OWNER, repoName: REPO,
      allocationKey: alloc.key, token, name: alloc.name, zone: ZONE,
      runId: '100', jobId: '201', runAttempt: '1', attempt: '1',
      runnersPerVm: 4, bootstrapExpiresAtMs: now + 60000,
      profileName: 'fast', instanceTemplateName: FAST_TPL,
      ...overrides,
    };
    let status; let payload;
    const res = { set() { return this; }, status(s) { status = s; return this; }, json(p) { payload = p; return this; } };
    await prov.handle({ method: 'POST', rawBody: Buffer.from(JSON.stringify(body)), body }, res);
    return { status, payload };
  };
  const namedMissingTpl = await callProv(makeProvWith({
    poolEntry: {
      name: alloc.name, token, state: 'submitting', zone: ZONE, project: PROJECT,
      profileName: 'fast', bootstrapExpiresAtMs: now + 60000, creationStarted: false,
    },
  }));
  assert.equal(namedMissingTpl.status, 409);

  const explicitDefaultMismatch = await callProv(makeProvWith({
    poolEntry: {
      name: alloc.name, token, state: 'submitting', zone: ZONE, project: PROJECT,
      profileName: 'default', instanceTemplateName: 'other-tpl',
      bootstrapExpiresAtMs: now + 60000, creationStarted: false,
    },
  }), { runnersPerVm: 1, profileName: 'default', instanceTemplateName: DEFAULT_TPL });
  assert.equal(explicitDefaultMismatch.status, 409);

  const crossProfileOverride = await callProv(makeProvWith({
    poolEntry: {
      name: alloc.name, token, state: 'submitting', zone: ZONE, project: PROJECT,
      profileName: 'fast', instanceTemplateName: FAST_TPL,
      bootstrapExpiresAtMs: now + 60000, creationStarted: false,
    },
  }), { profileName: 'fast', instanceTemplateName: DEFAULT_TPL });
  assert.equal(crossProfileOverride.status, 412);

  let capturedInsert = null;
  const multiDefaultOk = await callProv(makeProvWith({
    poolEntry: {
      name: alloc.name, token, state: 'submitting', zone: ZONE, project: PROJECT,
      profileName: 'default', instanceTemplateName: DEFAULT_TPL,
      bootstrapExpiresAtMs: now + 60000, creationStarted: false,
    },
    onInsert: (args) => { capturedInsert = args; },
  }), { runnersPerVm: 1, profileName: 'default', instanceTemplateName: DEFAULT_TPL });
  assert.equal(multiDefaultOk.status, 200);
  assert.equal(capturedInsert.instanceResource.labels['worker-pool'], 'default');

  // 2) RS-137E08: retirement sameProfile rejects legacy-no-name vs explicit default,
  // default-with-template vs default-without-template, and named-without-template.
  const otherEv = makeJobEvent(202, ['self-hosted', 'gcp-fast']);
  const otherAlloc = identity(otherEv);
  const claimId = '88888888-8888-4888-8888-888888888888';
  const expiredBootstrap = { version: 1, state: 'claimed', claimId, claimedAtMs: now - 10000, expiresAtMs: now - 1 };
  const makeRetireCtrl = (entries) => {
    const db = makeFirestore({
      'provisioning_pools/global': { entries: JSON.stringify(entries) },
      [`job_provisioning/${alloc.key}`]: { done: false, state: 'active', event: JSON.stringify(ev), bootstrap: JSON.stringify(expiredBootstrap) },
      [`job_provisioning/${otherAlloc.key}`]: { done: false, state: 'active', event: JSON.stringify(otherEv) },
    });
    return createRetirementController({
      firestore: db,
      projectId: PROJECT,
      repositoryOwner: OWNER,
      repositoryName: REPO,
      approvedQuiescence: true,
      runnerAdapter: {
        async listRunnerPage() { return { total_count: 0, runners: [] }; },
      },
      compute: {
        async get() { throw { code: 5 }; },
        async delete() {},
      },
      clock: () => now,
    });
  };
  const sharedVmBase = {
    name: alloc.name, vmName: alloc.name, zone: ZONE, project: PROJECT,
    instanceId: '100', instanceCreationTimestamp: inc, runnersPerVm: 2,
    state: 'active', token,
  };
  const legacyVsExplicitDefault = makeRetireCtrl({
    [alloc.key]: { ...sharedVmBase, slotIndex: 0, bootstrapExpiresAtMs: now - 1, bootstrap: expiredBootstrap },
    [otherAlloc.key]: { ...sharedVmBase, slotIndex: 1, profileName: 'default', instanceTemplateName: DEFAULT_TPL, token: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', bootstrapExpiresAtMs: now + 60000 },
  });
  const resLegacy = await legacyVsExplicitDefault.retireExpiredClaimed({
    key: alloc.key, token, name: alloc.name, zone: ZONE, instanceId: '100', instanceCreationTimestamp: inc, project: PROJECT, claimId,
  });
  assert.equal(resLegacy.status, 'retired');

  const namedNoTpl = makeRetireCtrl({
    [alloc.key]: { ...sharedVmBase, slotIndex: 0, profileName: 'fast', bootstrapExpiresAtMs: now - 1, bootstrap: expiredBootstrap },
    [otherAlloc.key]: { ...sharedVmBase, slotIndex: 1, profileName: 'fast', token: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', bootstrapExpiresAtMs: now + 60000 },
  });
  const resNamedNoTpl = await namedNoTpl.retireExpiredClaimed({
    key: alloc.key, token, name: alloc.name, zone: ZONE, instanceId: '100', instanceCreationTimestamp: inc, project: PROJECT, claimId,
  });
  assert.equal(resNamedNoTpl.status, 'retired');

  // 3) RS-C8775D: capacity accounting for missing worker-pool label (untracked vs tracked)
  // and invalid worker-pool label / named entry missing instanceTemplateName.
  const makeCapCoord = (entries, liveInstances, targetLimit = 1) => {
    const db = makeFirestore({ 'provisioning_pools/global': { entries: JSON.stringify(entries) } });
    return coordinator({
      firestore: db,
      compute: {
        async *aggregatedListAsync() {
          yield [`zones/${ZONE}`, { instances: liveInstances }];
        },
      },
      project: PROJECT,
      zone: ZONE,
      limit: targetLimit,
      runnersPerVm: 1,
      runnerProfiles: [{ ...FAST_PROFILE, maxRunnerVms: targetLimit }, { ...HEAVY_PROFILE, maxRunnerVms: targetLimit }],
      instanceTemplateName: DEFAULT_TPL,
      resolveProfile: (e) => e.labels.includes('gcp-heavy') ? { ...HEAVY_PROFILE, maxRunnerVms: targetLimit } : { ...FAST_PROFILE, maxRunnerVms: targetLimit },
      workerServiceAccountEmail: WORKER_SA,
      workerServiceAccountUniqueId: WORKER_SA_ID,
      brokerUrl: BROKER_URL,
      clock: () => now,
      createBuild: async () => ({ metadata: { build: { id: 'b-1', projectId: PROJECT } } }),
    });
  };
  // Untracked VM missing worker-pool label must charge named 'fast' profile conservatively.
  assert.equal(await makeCapCoord({}, [{ id: '99', name: 'unlabeled-vm', creationTimestamp: inc, status: 'RUNNING', labels: { purpose: 'github-runner' } }]).provision(ev), 'capacity');
  // Unlabeled live VM tracked as 'heavy' must charge 'heavy' (not 'fast').
  const trackedHeavyEntries = {
    'h1': { name: 'heavy-vm', zone: ZONE, project: PROJECT, state: 'active', token: 'c'.repeat(32), profileName: 'heavy', instanceTemplateName: HEAVY_TPL, runnersPerVm: 1 },
  };
  const fastReserved = await makeCapCoord(trackedHeavyEntries, [{ id: '98', name: 'heavy-vm', creationTimestamp: inc, status: 'RUNNING', labels: { purpose: 'github-runner' } }]).provision(ev);
  assert.equal(fastReserved, 'pending');
  const heavyBlocked = await makeCapCoord(trackedHeavyEntries, [{ id: '98', name: 'heavy-vm', creationTimestamp: inc, status: 'RUNNING', labels: { purpose: 'github-runner' } }]).provision(makeJobEvent(203, ['self-hosted', 'gcp-heavy']));
  assert.equal(heavyBlocked, 'capacity');
  // Named entry missing instanceTemplateName charges conservatively against every profile.
  const badNamedEntry = {
    'x1': { name: 'bad-named-vm', zone: ZONE, project: PROJECT, state: 'active', token: 'd'.repeat(32), profileName: 'heavy', runnersPerVm: 1 },
  };
  assert.equal(await makeCapCoord(badNamedEntry, []).provision(ev), 'capacity');

  // 4) RS-168398: waiting-recovery wraps cleanly with saturated heavy profile and fails closed on null resolveProfile.
  const heavyEv1 = makeJobEvent(301, ['self-hosted', 'gcp-heavy']);
  const heavyEv2 = makeJobEvent(302, ['self-hosted', 'gcp-heavy']);
  const fastEv1 = makeJobEvent(303, ['self-hosted', 'gcp-fast']);
  const nullEv1 = makeJobEvent(304, ['self-hosted', 'unknown-route']);
  const docs = {
    [`job_provisioning/${identity(heavyEv1).key}`]: { state: 'waiting', done: false, event: JSON.stringify(heavyEv1) },
    [`job_provisioning/${identity(heavyEv2).key}`]: { state: 'waiting', done: false, event: JSON.stringify(heavyEv2) },
    [`job_provisioning/${identity(fastEv1).key}`]: { state: 'waiting', done: false, event: JSON.stringify(fastEv1) },
    [`job_provisioning/${identity(nullEv1).key}`]: { state: 'waiting', done: false, event: JSON.stringify(nullEv1) },
  };
  const dbW = makeFirestore(docs);
  const attempted = [];
  const wr = createWaitingRecovery({
    firestore: dbW,
    configured: true,
    batchSize: 2,
    maxPages: 5,
    isEligible: async () => true,
    resolveProfile: (e) => {
      if (e.labels.includes('gcp-heavy')) return HEAVY_PROFILE;
      if (e.labels.includes('gcp-fast')) return FAST_PROFILE;
      return null;
    },
    provisioning: {
      async provision(e) {
        attempted.push(e.job_id);
        return e.labels.includes('gcp-heavy') ? 'capacity' : 'reserved';
      },
    },
  });
  const wrRes = await wr.recoverWaiting();
  assert.equal(wrRes.status, 'completed');
  assert.ok(attempted.includes('303'), 'fast job must dispatch even when heavy is saturated');
  assert.equal(wrRes.failures, 1, 'null resolveProfile must fail closed');
});

test('parseRunnerProfiles enforces Wave 3 optional fields and omits defaults', () => {
  // Defaults/nulls remain omitted from parsed output in both modes.
  const withDefaults = parseRunnerProfiles(baseEnv({
    RUNNER_PROFILES_JSON: JSON.stringify([{
      ...FAST_PROFILE,
      runnerGroupId: null,
      localSsdCount: 0,
      enableGcsCache: false,
      minWarmVms: 0,
      warmWindowCronStart: null,
      warmWindowCronEnd: null,
      warmWindowTimezone: 'UTC',
      machineType: 'e2-standard-4',
    }]),
  }), { mode: 'controller' });
  for (const key of [
    'runnerGroupId',
    'localSsdCount',
    'enableGcsCache',
    'minWarmVms',
    'warmWindowCronStart',
    'warmWindowCronEnd',
    'warmWindowTimezone',
    'machineType',
  ]) {
    assert.equal(Object.hasOwn(withDefaults[0], key), false, `Expected default field ${key} to be omitted`);
  }

  // Non-default Wave 3 fields pass and normalize in controller mode.
  const withWave3 = parseRunnerProfiles(baseEnv({
    RUNNER_PROFILES_JSON: JSON.stringify([{
      ...FAST_PROFILE,
      runnerGroupId: '42',
      localSsdCount: 2,
      machineType: 'c3-standard-8',
      enableGcsCache: true,
      minWarmVms: 2,
      warmWindowCronStart: '0 13 * * 1-5',
      warmWindowCronEnd: '0 23 * * 1-5',
      warmWindowTimezone: 'America/New_York',
    }]),
  }), { mode: 'controller' });
  assert.equal(withWave3[0].runnerGroupId, 42);
  assert.equal(withWave3[0].localSsdCount, 2);
  assert.equal(withWave3[0].enableGcsCache, true);
  assert.equal(withWave3[0].minWarmVms, 2);
  assert.equal(withWave3[0].warmWindowCronStart, '0 13 * * 1-5');
  assert.equal(withWave3[0].warmWindowCronEnd, '0 23 * * 1-5');
  assert.equal(withWave3[0].warmWindowTimezone, 'America/New_York');
  assert.equal(Object.hasOwn(withWave3[0], 'machineType'), false);

  // All supported NVMe Local SSD families accepted when localSsdCount > 0.
  for (const machineType of ['c2d-standard-4', 'n2-standard-4', 'n2d-standard-4', 'c3-standard-8', 'c3d-standard-8', 'c4-standard-4', 'c4a-standard-4']) {
    const parsed = parseRunnerProfiles(baseEnv({
      RUNNER_PROFILES_JSON: JSON.stringify([{ ...FAST_PROFILE, localSsdCount: 1, machineType }]),
    }), { mode: 'controller' });
    assert.equal(parsed[0].localSsdCount, 1);
  }

  // Provisioner mode accepts localSsdCount and enableGcsCache, omits when default, and rejects runnerGroupId.
  const provWave3 = parseRunnerProfiles({
    DEFAULT_ZONE: ZONE,
    INSTANCE_TEMPLATE_NAME: DEFAULT_TPL,
    RUNNER_PROFILES_JSON: JSON.stringify([
      { name: 'fast', instanceTemplateName: FAST_TPL, zones: [ZONE], localSsdCount: 4, enableGcsCache: true, machineType: 'n2d-standard-8' },
      { name: 'heavy', instanceTemplateName: HEAVY_TPL, zones: [ZONE], localSsdCount: 0, enableGcsCache: false },
    ]),
  }, { mode: 'provisioner' });
  assert.equal(provWave3[0].localSsdCount, 4);
  assert.equal(provWave3[0].enableGcsCache, true);
  assert.equal(Object.hasOwn(provWave3[1], 'localSsdCount'), false);
  assert.equal(Object.hasOwn(provWave3[1], 'enableGcsCache'), false);

  assert.throws(() => parseRunnerProfiles({
    DEFAULT_ZONE: ZONE,
    INSTANCE_TEMPLATE_NAME: DEFAULT_TPL,
    RUNNER_PROFILES_JSON: JSON.stringify([{ name: 'fast', instanceTemplateName: FAST_TPL, zones: [ZONE], runnerGroupId: '1' }]),
  }, { mode: 'provisioner' }), /Invalid RUNNER_PROFILES_JSON/);

  // Negative validation cases for every new Wave 3 guard.
  const badWave3 = [
    { ...FAST_PROFILE, runnerGroupId: '0' },
    { ...FAST_PROFILE, runnerGroupId: 0 },
    { ...FAST_PROFILE, runnerGroupId: '9007199254740992' },
    { ...FAST_PROFILE, runnerGroupId: 9007199254740992 },
    { ...FAST_PROFILE, runnerGroupId: 'abc' },
    { ...FAST_PROFILE, runnerGroupId: true },
    { ...FAST_PROFILE, runnerGroupId: 1.5 },
    { ...FAST_PROFILE, localSsdCount: -1 },
    { ...FAST_PROFILE, localSsdCount: 9 },
    { ...FAST_PROFILE, localSsdCount: 1.5 },
    { ...FAST_PROFILE, localSsdCount: '2' },
    { ...FAST_PROFILE, localSsdCount: 1, machineType: 'e2-standard-4' },
    { ...FAST_PROFILE, localSsdCount: 2, machineType: 't2a-standard-4' },
    { ...FAST_PROFILE, localSsdCount: 1, machineType: 'm3-standard-8' },
    { ...FAST_PROFILE, localSsdCount: 0, machineType: '' },
    { ...FAST_PROFILE, localSsdCount: 0, machineType: 123 },
    { ...FAST_PROFILE, enableGcsCache: 'true' },
    { ...FAST_PROFILE, enableGcsCache: 1 },
    { ...FAST_PROFILE, minWarmVms: -1 },
    { ...FAST_PROFILE, minWarmVms: FAST_PROFILE.maxRunnerVms + 1 },
    { ...FAST_PROFILE, minWarmVms: 1.5 },
    { ...FAST_PROFILE, minWarmVms: '1' },
    { ...FAST_PROFILE, warmWindowCronStart: '0 13 * *' },
    { ...FAST_PROFILE, warmWindowCronStart: 'invalid' },
    { ...FAST_PROFILE, warmWindowCronStart: 123 },
    { ...FAST_PROFILE, warmWindowCronStart: `${'1,'.repeat(33)}1 * * * *` },
    { ...FAST_PROFILE, warmWindowCronEnd: '0 23 * *' },
    { ...FAST_PROFILE, warmWindowCronEnd: 'bad cron' },
    { ...FAST_PROFILE, warmWindowCronEnd: false },
    { ...FAST_PROFILE, warmWindowCronEnd: `${'1,'.repeat(33)}1 * * * *` },
    { ...FAST_PROFILE, warmWindowTimezone: '' },
    { ...FAST_PROFILE, warmWindowTimezone: 42 },
    { ...FAST_PROFILE, warmWindowTimezone: 'America/New York' },
    { ...FAST_PROFILE, warmWindowTimezone: 'Invalid/Timezone_Name' },
  ];
  for (const bad of badWave3) {
    assert.throws(
      () => parseRunnerProfiles(baseEnv({ RUNNER_PROFILES_JSON: JSON.stringify([bad]) }), { mode: 'controller' }),
      /Invalid RUNNER_PROFILES_JSON/,
      `Expected rejection for ${JSON.stringify(bad)}`
    );
  }
});
