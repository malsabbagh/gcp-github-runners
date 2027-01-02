'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createAllocationBootstrapBroker,
  buildGcsCacheBoundary,
} = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-broker');
const {
  createAllocationBootstrapStore,
} = require('../cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-store');
const {
  readInfrastructureConfiguration,
} = require('../cloud-functions/webhook-handler/runtime/infrastructure-config');

const BUCKET = 'example-project-runner-cache-0123456789abcdef';
const FAST_TPL = 'runner-fast-0123456789abcdef';

function makeFixture({
  profileName = 'fast',
  enableGcsCache = true,
  repositoryOwner = 'example',
  repositoryName = 'fixture',
  repositoryId = '12345',
  allowedRepositories = null,
  runnerProfiles = null,
  releaseBeforeMs = 200000,
  gcsCacheBucket = BUCKET,
  gcsCacheTokenMinter = undefined,
  gcsCacheTokenTimeoutMs = undefined,
} = {}) {
  let now = 100000;
  const key = 'a'.repeat(64);
  const nonce = '00000000-0000-4000-8000-000000000001';
  const profiles = runnerProfiles || [
    {
      name: 'fast',
      instanceTemplateName: FAST_TPL,
      routingLabel: 'gcp-fast',
      requiredRunnerLabels: ['self-hosted', 'gcp-fast'],
      registeredRunnerLabels: ['self-hosted', 'linux', 'x64', 'gcp-fast'],
      maxRunnerVms: 2,
      runnersPerVm: 1,
      zones: ['example-region1-a'],
      enableGcsCache,
    },
  ];
  const repos = allowedRepositories || [
    {
      owner: repositoryOwner,
      repo: repositoryName,
      repositoryId,
      appId: '11',
      installationId: '22',
    },
  ];
  const routingLabel = profileName === 'default' ? 'fixture-route' : 'gcp-fast';
  const request = {
    allocationKey: key,
    reservationToken: nonce,
    repositoryOwner,
    repositoryName,
    runId: '1',
    jobId: '2',
    attempt: '1',
    instanceId: '3',
  };
  const entry = {
    name: 'fixture-worker',
    token: nonce,
    state: 'active',
    zone: 'example-region1-a',
    project: 'example-project',
    instanceId: '3',
    instanceCreationTimestamp: '2026-10-05T00:00:00.000Z',
    workerServiceAccountEmail: 'worker@example-project.iam.gserviceaccount.com',
    workerServiceAccountUniqueId: '123456',
    bootstrapExpiresAtMs: 250000,
    repoOwner: repositoryOwner,
    repoName: repositoryName,
    repositoryId,
    appId: '11',
    installationId: '22',
    ...(profileName === 'default' ? {} : { profileName, instanceTemplateName: FAST_TPL }),
  };
  const records = {
    'provisioning_pools/global': { entries: JSON.stringify({ [key]: entry }) },
    ['job_provisioning/' + key]: {
      done: false,
      state: 'waiting',
      event: JSON.stringify({
        repo_owner: repositoryOwner,
        repo_name: repositoryName,
        run_id: '1',
        job_id: '2',
        run_attempt: '1',
        labels: ['self-hosted', routingLabel],
      }),
    },
  };
  const firestore = {
    collection: name => ({ doc: id => name + '/' + id }),
    async runTransaction(callback) {
      const pending = [];
      const result = await callback({
        get: async ref => ({
          exists: Object.hasOwn(records, ref),
          data: () => structuredClone(records[ref]),
        }),
        update: (ref, patch) => pending.push([ref, patch]),
      });
      for (const [ref, patch] of pending) records[ref] = { ...records[ref], ...patch };
      return result;
    },
  };
  const store = createAllocationBootstrapStore({
    firestore,
    project: entry.project,
    zone: entry.zone,
    repositoryOwner,
    repositoryName,
    allowedRepositories: repos,
    workerServiceAccountEmail: entry.workerServiceAccountEmail,
    workerServiceAccountUniqueId: entry.workerServiceAccountUniqueId,
    registeredLabels: ['self-hosted', 'fixture-route'],
    routingLabel: 'fixture-route',
    runnerProfiles: profiles,
    clock: () => now,
  });
  const identity = {
    project: entry.project,
    zone: entry.zone,
    name: entry.name,
    instanceId: entry.instanceId,
    incarnation: entry.instanceCreationTimestamp,
    serviceAccountEmail: entry.workerServiceAccountEmail,
    serviceAccountUniqueId: entry.workerServiceAccountUniqueId,
    expiresAtMs: 300000,
    checkedAtMs: now,
  };
  const material = {
    encodedJitConfig: 'synthetic_jit_fixture',
    runnerId: 4,
    runnerName: entry.name,
    releaseBeforeMs,
    providerExpiresAtMs: null,
  };
  const logs = [];
  const broker = createAllocationBootstrapBroker({
    store,
    verifyIdentity: async () => ({ ...identity, checkedAtMs: now }),
    github: { mintJit: async () => material },
    clock: () => now,
    newClaimId: () => '00000000-0000-4000-8000-000000000002',
    jitProviderLifetimeQualified: true,
    logger: entryLog => logs.push(entryLog),
    gcsCacheBucket,
    runnerProfiles: profiles,
    allowedRepositories: repos,
    ...(gcsCacheTokenMinter !== undefined ? { gcsCacheTokenMinter } : {}),
    ...(gcsCacheTokenTimeoutMs !== undefined ? { gcsCacheTokenTimeoutMs } : {}),
  });
  return { request, broker, logs, material };
}

test('buildGcsCacheBoundary builds strict per-repository CAB prefix rule', () => {
  const b1 = buildGcsCacheBoundary(BUCKET, '123');
  const b2 = buildGcsCacheBoundary(BUCKET, 1234);
  assert.equal(b1.objectPrefix, 'repos/123/');
  assert.equal(b1.resourcePrefix, `projects/_/buckets/${BUCKET}/objects/repos/123/`);
  assert.deepEqual(b1.credentialAccessBoundary, {
    accessBoundary: {
      accessBoundaryRules: [{
        availableResource: `//storage.googleapis.com/projects/_/buckets/${BUCKET}`,
        availablePermissions: ['inRole:roles/storage.objectUser'],
        availabilityCondition: {
          expression: `resource.name.startsWith("projects/_/buckets/${BUCKET}/objects/repos/123/")`,
        },
      }],
    },
  });
  // Trailing slash prevents cross-repo prefix collisions (123 vs 1234).
  assert.notEqual(b1.objectPrefix, b2.objectPrefix);
  assert.equal(`projects/_/buckets/${BUCKET}/objects/repos/1234/item`.startsWith(b1.resourcePrefix), false);
  assert.equal(`projects/_/buckets/${BUCKET}/objects/repos/123/item`.startsWith(b1.resourcePrefix), true);
});

test('buildGcsCacheBoundary rejects invalid buckets and repository IDs', () => {
  for (const badBucket of ['', 'UPPER', 'a', '../bucket', 'bucket/sub', null, 123]) {
    assert.throws(() => buildGcsCacheBoundary(badBucket, '123'), /BOOTSTRAP_INVALID/);
  }
  for (const badRepoId of ['', '0', '0123', '-5', '123/456', '123") || true', 0, -1, 1.5, '9007199254740992', 9007199254740992, null]) {
    assert.throws(() => buildGcsCacheBoundary(BUCKET, badRepoId), /BOOTSTRAP_BINDING_REJECTED/);
  }
});

test('broker rejects invalid gcsCacheBucket or non-function minter', () => {
  const f = makeFixture();
  assert.throws(() => createAllocationBootstrapBroker({
    store: {
      readBootstrapAllocation() {},
      claimBootstrap() {},
      recordBootstrapMintEvidence() {},
      commitBootstrapReceipt() {},
    },
    verifyIdentity() {},
    github: { mintJit() {} },
    gcsCacheBucket: 'INVALID_BUCKET',
  }), /BOOTSTRAP_INVALID/);
  assert.throws(() => createAllocationBootstrapBroker({
    store: {
      readBootstrapAllocation() {},
      claimBootstrap() {},
      recordBootstrapMintEvidence() {},
      commitBootstrapReceipt() {},
    },
    verifyIdentity() {},
    github: { mintJit() {} },
    gcsCacheTokenMinter: 'not-a-function',
  }), /BOOTSTRAP_INVALID/);
  for (const badTimeout of [0, -5, 10001, 1.5, '100']) {
    assert.throws(() => createAllocationBootstrapBroker({
      store: {
        readBootstrapAllocation() {},
        claimBootstrap() {},
        recordBootstrapMintEvidence() {},
        commitBootstrapReceipt() {},
      },
      verifyIdentity() {},
      github: { mintJit() {} },
      gcsCacheTokenTimeoutMs: badTimeout,
    }), /BOOTSTRAP_INVALID/);
  }
  assert.ok(f.broker);
});

test('exchange overlaps cache token mint with mintJit and settles before commitBootstrapReceipt', async () => {
  const f = makeFixture({
    gcsCacheTokenTimeoutMs: 25,
    gcsCacheTokenMinter: () => new Promise(() => {}),
  });
  const res = await f.broker.exchange(f.request, 'fixture');
  assert.equal(res.ok, true);
  assert.equal(res.encodedJitConfig, 'synthetic_jit_fixture');
  assert.equal(Object.hasOwn(res, 'gcsCache'), false);
  assert.equal(f.logs.some(e => e.event === 'gcs_cache_token_unavailable' && e.reason === 'timeout'), true);

  const order = [];
  const fOrder = createAllocationBootstrapBroker({
    store: {
      readBootstrapAllocation: async () => ({ allocationKey: 'a'.repeat(64) }),
      claimBootstrap: async () => ({
        repositoryOwner: 'example',
        repositoryName: 'fixture',
        name: 'fixture-worker',
        registeredLabels: ['self-hosted', 'gcp-fast'],
        bootstrapExpiresAtMs: 250000,
        claimedAtMs: 100000,
        profileName: 'fast',
        repositoryId: '12345',
      }),
      recordBootstrapMintEvidence: async () => { order.push('evidence'); },
      commitBootstrapReceipt: async () => {
        order.push('commit');
        return { allocationKey: 'a'.repeat(64), instanceId: '3', incarnation: '2026-10-05T00:00:00.000Z' };
      },
    },
    verifyIdentity: async () => ({}),
    github: {
      mintJit: async () => {
        order.push('mintJit');
        return {
          encodedJitConfig: 'synthetic_jit_fixture',
          runnerId: 4,
          runnerName: 'fixture-worker',
          releaseBeforeMs: 200000,
          providerExpiresAtMs: null,
        };
      },
    },
    clock: () => 100000,
    jitProviderLifetimeQualified: true,
    logger: () => {},
    gcsCacheBucket: BUCKET,
    runnerProfiles: [{ name: 'fast', enableGcsCache: true }],
    gcsCacheTokenTimeoutMs: 5000,
    gcsCacheTokenMinter: async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      order.push('cacheSettled');
      return { accessToken: 'tok_before_commit', expiresAtMs: 180000 };
    },
  });
  const rOrder = await fOrder.exchange(f.request, 'fixture');
  assert.equal(rOrder.ok, true);
  assert.equal(rOrder.gcsCache.accessToken, 'tok_before_commit');
  assert.ok(order.indexOf('cacheSettled') < order.indexOf('commit'));

  // Verify mintJit failure cancels pending cache token timer cleanly.
  const fFail = createAllocationBootstrapBroker({
    store: {
      readBootstrapAllocation: async () => ({ allocationKey: 'a'.repeat(64) }),
      claimBootstrap: async () => ({
        repositoryOwner: 'example',
        repositoryName: 'fixture',
        name: 'fixture-worker',
        registeredLabels: ['self-hosted', 'gcp-fast'],
        bootstrapExpiresAtMs: 250000,
        claimedAtMs: 100000,
        profileName: 'fast',
        repositoryId: '12345',
      }),
      recordBootstrapMintEvidence: async () => {},
      commitBootstrapReceipt: async () => { throw new Error('must_not_commit'); },
    },
    verifyIdentity: async () => ({}),
    github: { mintJit: async () => { throw new Error('jit_boom'); } },
    clock: () => 100000,
    jitProviderLifetimeQualified: true,
    logger: () => {},
    gcsCacheBucket: BUCKET,
    runnerProfiles: [{ name: 'fast', enableGcsCache: true }],
    gcsCacheTokenTimeoutMs: 5000,
    gcsCacheTokenMinter: () => new Promise(() => {}),
  });
  const rFail = await fFail.exchange(f.request, 'fixture');
  assert.deepEqual(rFail, { ok: false, code: 'BOOTSTRAP_UNAVAILABLE' });
});

test('exchange returns CAB-downscoped gcsCache token clamped to releaseBeforeMs', async () => {
  const seen = [];
  const f = makeFixture({
    repositoryId: '424242',
    releaseBeforeMs: 180000,
    gcsCacheTokenMinter: async input => {
      seen.push(input);
      return { accessToken: 'synthetic_downscoped_token', expiresAtMs: 999999 };
    },
  });
  const res = await f.broker.exchange(f.request, 'fixture');
  assert.equal(res.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].boundary.objectPrefix, 'repos/424242/');
  assert.equal(
    seen[0].boundary.credentialAccessBoundary.accessBoundary.accessBoundaryRules[0].availabilityCondition.expression,
    `resource.name.startsWith("projects/_/buckets/${BUCKET}/objects/repos/424242/")`,
  );
  assert.deepEqual(res.gcsCache, {
    bucket: BUCKET,
    objectPrefix: 'repos/424242/',
    accessToken: 'synthetic_downscoped_token',
    expiresAtMs: 180000,
  });
});

test('cross-repo allocations receive strictly disjoint cache prefixes', async () => {
  const repos = [
    { owner: 'org-a', repo: 'repo-a', repositoryId: '101', appId: '11', installationId: '22' },
    { owner: 'org-b', repo: 'repo-b', repositoryId: '202', appId: '11', installationId: '22' },
  ];
  const fa = makeFixture({
    repositoryOwner: 'org-a',
    repositoryName: 'repo-a',
    repositoryId: '101',
    allowedRepositories: repos,
    gcsCacheTokenMinter: async ({ boundary }) => ({
      accessToken: `tok-${boundary.objectPrefix.replaceAll('/', '')}`,
      expiresAtMs: 150000,
    }),
  });
  const fb = makeFixture({
    repositoryOwner: 'org-b',
    repositoryName: 'repo-b',
    repositoryId: '202',
    allowedRepositories: repos,
    gcsCacheTokenMinter: async ({ boundary }) => ({
      accessToken: `tok-${boundary.objectPrefix.replaceAll('/', '')}`,
      expiresAtMs: 150000,
    }),
  });
  const ra = await fa.broker.exchange(fa.request, 'fixture');
  const rb = await fb.broker.exchange(fb.request, 'fixture');
  assert.equal(ra.gcsCache.objectPrefix, 'repos/101/');
  assert.equal(rb.gcsCache.objectPrefix, 'repos/202/');
  assert.notEqual(ra.gcsCache.accessToken, rb.gcsCache.accessToken);
});

test('exchange omits gcsCache when bucket is unset or profile enableGcsCache is false', async () => {
  let called = 0;
  const fNoBucket = makeFixture({
    gcsCacheBucket: null,
    gcsCacheTokenMinter: async () => { called++; return { accessToken: 'tok', expiresAtMs: 150000 }; },
  });
  const r1 = await fNoBucket.broker.exchange(fNoBucket.request, 'fixture');
  assert.equal(r1.ok, true);
  assert.equal(Object.hasOwn(r1, 'gcsCache'), false);

  const fDisabledProfile = makeFixture({
    enableGcsCache: false,
    gcsCacheTokenMinter: async () => { called++; return { accessToken: 'tok', expiresAtMs: 150000 }; },
  });
  const r2 = await fDisabledProfile.broker.exchange(fDisabledProfile.request, 'fixture');
  assert.equal(r2.ok, true);
  assert.equal(Object.hasOwn(r2, 'gcsCache'), false);
  assert.equal(called, 0);
});

test('exchange degrades gracefully on minter error, malformed token, expiry, or missing repoId', async () => {
  const fError = makeFixture({
    gcsCacheTokenMinter: async () => { throw new Error('secret-sts-failure'); },
  });
  const rErr = await fError.broker.exchange(fError.request, 'fixture');
  assert.equal(rErr.ok, true);
  assert.equal(Object.hasOwn(rErr, 'gcsCache'), false);
  assert.equal(fError.logs.some(e => e.event === 'gcs_cache_token_unavailable' && e.reason === 'unknown'), true);
  assert.equal(JSON.stringify(fError.logs).includes('secret-sts-failure'), false);

  const fStatus = makeFixture({
    gcsCacheTokenMinter: async () => { const err = new Error('raw'); err.status = 400; throw err; },
  });
  const rStatus = await fStatus.broker.exchange(fStatus.request, 'fixture');
  assert.equal(rStatus.ok, true);
  assert.equal(fStatus.logs.some(e => e.event === 'gcs_cache_token_unavailable' && e.reason === '400'), true);

  for (const badResult of [
    { accessToken: '', expiresAtMs: 150000 },
    { accessToken: 'bad token', expiresAtMs: 150000 },
    { accessToken: 'tok', expiresAtMs: 99999 },
    { accessToken: 'tok', expiresAtMs: '150000' },
  ]) {
    const fBad = makeFixture({ gcsCacheTokenMinter: async () => badResult });
    const rBad = await fBad.broker.exchange(fBad.request, 'fixture');
    assert.equal(rBad.ok, true);
    assert.equal(Object.hasOwn(rBad, 'gcsCache'), false);
  }

  // Missing repositoryId in allowedRepositories causes redacted failure without losing JIT.
  const fNoId = makeFixture({
    gcsCacheTokenMinter: async () => ({ accessToken: 'tok', expiresAtMs: 150000 }),
  });
  const origBroker = createAllocationBootstrapBroker({
    store: {
      readBootstrapAllocation: async () => ({ allocationKey: 'a'.repeat(64) }),
      claimBootstrap: async () => ({
        repositoryOwner: 'example',
        repositoryName: 'fixture',
        name: 'fixture-worker',
        registeredLabels: ['self-hosted', 'gcp-fast'],
        bootstrapExpiresAtMs: 250000,
        claimedAtMs: 100000,
        profileName: 'fast',
      }),
      recordBootstrapMintEvidence: async () => {},
      commitBootstrapReceipt: async () => ({
        allocationKey: 'a'.repeat(64),
        instanceId: '3',
        incarnation: '2026-10-05T00:00:00.000Z',
      }),
    },
    verifyIdentity: async () => ({}),
    github: {
      mintJit: async () => ({
        encodedJitConfig: 'synthetic_jit_fixture',
        runnerId: 4,
        runnerName: 'fixture-worker',
        releaseBeforeMs: 200000,
        providerExpiresAtMs: null,
      }),
    },
    clock: () => 100000,
    jitProviderLifetimeQualified: true,
    logger: () => {},
    gcsCacheBucket: BUCKET,
    runnerProfiles: [{ name: 'fast', enableGcsCache: true }],
    allowedRepositories: [],
  });
  const rNoId = await origBroker.exchange(fNoId.request, 'fixture');
  assert.equal(rNoId.ok, true);
  assert.equal(Object.hasOwn(rNoId, 'gcsCache'), false);
});

test('default minter uses GoogleAuth and DownscopedClient from google-auth-library', async () => {
  const galPath = require.resolve('google-auth-library');
  const origEntry = require.cache[galPath];
  const captured = [];
  const fakeSourceClient = { kind: 'source' };
  require.cache[galPath] = {
    id: galPath,
    filename: galPath,
    loaded: true,
    exports: {
      GoogleAuth: class FakeGoogleAuth {
        constructor(opts) { captured.push(['auth', opts]); }
        async getClient() { return fakeSourceClient; }
      },
      DownscopedClient: class FakeDownscopedClient {
        constructor(sourceClient, cab) {
          captured.push(['downscoped', sourceClient, cab]);
        }
        async getAccessToken() {
          return { token: 'sts_downscoped_tok', expirationTime: 190000 };
        }
      },
    },
  };
  try {
    const f = makeFixture({ repositoryId: '777', releaseBeforeMs: 185000 });
    const res = await f.broker.exchange(f.request, 'fixture');
    assert.equal(res.ok, true);
    assert.deepEqual(res.gcsCache, {
      bucket: BUCKET,
      objectPrefix: 'repos/777/',
      accessToken: 'sts_downscoped_tok',
      expiresAtMs: 185000,
    });
    assert.equal(captured[0][0], 'auth');
    assert.deepEqual(captured[0][1], { scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    assert.equal(captured[1][0], 'downscoped');
    assert.equal(captured[1][1], fakeSourceClient);
    assert.equal(
      captured[1][2].accessBoundary.accessBoundaryRules[0].availabilityCondition.expression,
      `resource.name.startsWith("projects/_/buckets/${BUCKET}/objects/repos/777/")`,
    );
  } finally {
    if (origEntry) require.cache[galPath] = origEntry;
    else delete require.cache[galPath];
  }
});

test('infrastructure-config validates optional GCS_BUILD_CACHE_BUCKET', () => {
  const baseEnv = {
    GOOGLE_CLOUD_PROJECT: 'example-project',
    DEFAULT_ZONE: 'us-central1-a',
    INSTANCE_TEMPLATE_NAME: 'runner-job-01',
    MAX_RUNNER_VMS: '2',
    FIRESTORE_DATABASE_ID: 'autoscaler-state',
    VM_CREATION_TIMEOUT_SECONDS: '600',
    GITHUB_WEBHOOK_SECRET_VERSION: 'projects/example-project/secrets/hook/versions/1',
    BUILDER_IMAGE: 'example.invalid/build/provisioner@sha256:' + '0'.repeat(64),
    WORKER_SERVICE_ACCOUNT: 'worker@example-project.iam.gserviceaccount.com',
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID: '123456',
    ALLOCATION_BROKER_URL: 'https://us-central1-example-project.cloudfunctions.net/runner-controller/bootstrap',
    PROVISIONER_URL: 'https://us-central1-example-project.cloudfunctions.net/runner-provisioner',
  };
  const withoutBucket = readInfrastructureConfiguration(baseEnv);
  assert.equal(Object.hasOwn(withoutBucket, 'GCS_BUILD_CACHE_BUCKET'), false);

  const withBucket = readInfrastructureConfiguration({ ...baseEnv, GCS_BUILD_CACHE_BUCKET: BUCKET });
  assert.equal(withBucket.GCS_BUILD_CACHE_BUCKET, BUCKET);

  assert.throws(
    () => readInfrastructureConfiguration({ ...baseEnv, GCS_BUILD_CACHE_BUCKET: 'BAD_BUCKET!' }),
    /Invalid GCS_BUILD_CACHE_BUCKET/,
  );
});

test('RS-2D9A4F: mismatched claimed.repositoryId vs repoIdMap refuses to mint CAB token', async () => {
  let minted = false;
  const logs = [];
  const broker = createAllocationBootstrapBroker({
    store: {
      readBootstrapAllocation: async () => ({ allocationKey: 'a'.repeat(64) }),
      claimBootstrap: async () => ({
        repositoryOwner: 'example',
        repositoryName: 'fixture',
        repositoryId: '999999', // mismatches allowedRepositories entry id '42'
        name: 'fixture-worker',
        registeredLabels: ['self-hosted', 'gcp-fast'],
        bootstrapExpiresAtMs: 250000,
        claimedAtMs: 100000,
        profileName: 'fast',
      }),
      recordBootstrapMintEvidence: async () => {},
      commitBootstrapReceipt: async () => ({
        allocationKey: 'a'.repeat(64),
        instanceId: '3',
        incarnation: '2026-10-05T00:00:00.000Z',
      }),
    },
    verifyIdentity: async () => ({
      instanceId: '3',
      incarnation: '2026-10-05T00:00:00.000Z',
      name: 'fixture-worker',
    }),
    github: {
      mintJit: async () => ({
        encodedJitConfig: 'jit-ok',
        releaseBeforeMs: 200000,
        runnerId: 1,
        runnerName: 'fixture-worker',
      }),
    },
    clock: () => 100000,
    jitProviderLifetimeQualified: true,
    logger: entry => logs.push(entry),
    gcsCacheBucket: BUCKET,
    runnerProfiles: [{ name: 'fast', enableGcsCache: true }],
    allowedRepositories: [{ owner: 'example', repo: 'fixture', repositoryId: '42' }],
    gcsCacheTokenMinter: async () => {
      minted = true;
      return { accessToken: 'must_not_mint', expiresAtMs: 150000 };
    },
  });
  const res = await broker.exchange({
    allocationKey: 'a'.repeat(64),
    reservationToken: '00000000-0000-4000-8000-000000000001',
    repositoryOwner: 'example',
    repositoryName: 'fixture',
    runId: '1',
    jobId: '2',
    attempt: '1',
    instanceId: '3',
  }, 'fixture');
  assert.equal(res.ok, true);
  assert.equal(minted, false);
  assert.equal(Object.hasOwn(res, 'gcsCache'), false);
  assert.equal(logs.some(e => e.event === 'gcs_cache_token_unavailable'), true);
});

test('RS-0FFE7B: hung cache minter is cancelled and settled cleanly when recordBootstrapMintEvidence throws', async () => {
  let evidenceCalled = false;
  const broker = createAllocationBootstrapBroker({
    store: {
      readBootstrapAllocation: async () => ({ allocationKey: 'a'.repeat(64) }),
      claimBootstrap: async () => ({
        repositoryOwner: 'example',
        repositoryName: 'fixture',
        repositoryId: '42',
        name: 'fixture-worker',
        registeredLabels: ['self-hosted', 'gcp-fast'],
        bootstrapExpiresAtMs: 250000,
        claimedAtMs: 100000,
        profileName: 'fast',
      }),
      recordBootstrapMintEvidence: async () => {
        evidenceCalled = true;
        throw new Error('store_evidence_failed');
      },
      commitBootstrapReceipt: async () => ({}),
    },
    verifyIdentity: async () => ({
      instanceId: '3',
      incarnation: '2026-10-05T00:00:00.000Z',
      name: 'fixture-worker',
    }),
    github: {
      mintJit: async () => ({
        encodedJitConfig: 'jit-ok',
        releaseBeforeMs: 200000,
        runnerId: 1,
        runnerName: 'fixture-worker',
      }),
    },
    clock: () => 100000,
    jitProviderLifetimeQualified: true,
    gcsCacheBucket: BUCKET,
    runnerProfiles: [{ name: 'fast', enableGcsCache: true }],
    allowedRepositories: [{ owner: 'example', repo: 'fixture', repositoryId: '42' }],
    gcsCacheTokenTimeoutMs: 5000,
    gcsCacheTokenMinter: () => new Promise(() => {}), // hangs indefinitely unless cancelled
  });
  const res = await broker.exchange({
    allocationKey: 'a'.repeat(64),
    reservationToken: '00000000-0000-4000-8000-000000000001',
    repositoryOwner: 'example',
    repositoryName: 'fixture',
    runId: '1',
    jobId: '2',
    attempt: '1',
    instanceId: '3',
  }, 'fixture');
  assert.equal(res.ok, false);
  assert.equal(evidenceCalled, true);
});
