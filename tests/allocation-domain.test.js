'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const domain = require('../cloud-functions/shared-domain/allocation-domain');
const runtimeShim = require('../cloud-functions/webhook-handler/deployment-runtime');
const runtimeDirect = require('../cloud-functions/webhook-handler/runtime/deployment-runtime');

test('shared allocation domain exposes canonical frozen state constants and validators', () => {
  assert.ok(Object.isFrozen(domain.ALLOCATION_STATES));
  assert.ok(Object.isFrozen(domain.ENTRY_RECOVERY_STATES));
  assert.ok(Object.isFrozen(domain.TERMINAL_JOB_STATES));
  assert.ok(Object.isFrozen(domain.RETIREMENT_STATUSES));
  assert.ok(domain.RETIREMENT_STATUSES.includes('slot_retired'));
  assert.equal(domain.isPlainObject({}), true);
  assert.equal(domain.isPlainObject([]), false);
  assert.equal(domain.isPlainObject(null), false);
  assert.equal(domain.isValidRunnersPerVm(1), true);
  assert.equal(domain.isValidRunnersPerVm(16), true);
  assert.equal(domain.isValidRunnersPerVm(0), false);
  assert.equal(domain.isValidRunnersPerVm(17), false);
  assert.equal(domain.isMultiRunnerEntry({ runnersPerVm: 4 }), true);
  assert.equal(domain.isMultiRunnerEntry({ runnersPerVm: 1 }), false);
  assert.equal(domain.isAbortedError({ code: 10 }), true);
  assert.equal(domain.isAbortedError({ code: 'ABORTED' }), true);
  assert.equal(domain.isAbortedError({ code: 5 }), false);
});

test('readPoolEntries handles missing, valid, and corrupt pool documents', () => {
  assert.deepEqual(domain.readPoolEntries({ exists: false }), {});
  assert.deepEqual(domain.readPoolEntries({ exists: true, data: () => ({ entries: '{"a":1}' }) }), { a: 1 });
  assert.throws(() => domain.readPoolEntries({ exists: true, data: () => ({}) }, 'custom_err'), /custom_err/);
  assert.throws(() => domain.readPoolEntries({ exists: true, data: () => ({ entries: '[]' }) }, 'custom_err'), /custom_err/);
});

test('runTransactionWithRetry retries ABORTED errors with bounded backoff and fails fast on others', async () => {
  let calls = 0;
  const delays = [];
  const res = await domain.runTransactionWithRetry(
    {
      runTransaction: async () => {
        calls++;
        if (calls < 3) { const e = new Error('aborted'); e.code = 10; throw e; }
        return 'ok';
      },
    },
    async () => {},
    { maxTransactionRetries: 4, sleep: async ms => { delays.push(ms); } }
  );
  assert.equal(res, 'ok');
  assert.equal(calls, 3);
  assert.equal(delays.length, 2);

  await assert.rejects(() => domain.runTransactionWithRetry(
    { runTransaction: async () => { const e = new Error('denied'); e.code = 7; throw e; } },
    async () => {},
    { maxTransactionRetries: 4, sleep: async () => {} }
  ), /denied/);

  await assert.rejects(() => domain.runTransactionWithRetry(
    { runTransaction: async () => { const e = new Error('aborted'); e.code = 'ABORTED'; throw e; } },
    async () => {},
    { maxTransactionRetries: 1, sleep: async () => {} }
  ), /aborted/);

  await assert.rejects(() => domain.runTransactionWithRetry({}, async () => {}, { maxTransactionRetries: 11 }), /Invalid transaction retry limit/);
  await assert.rejects(() => domain.runTransactionWithRetry({}, async () => {}, { sleep: 'bad' }), /Invalid sleep function/);
});

test('mergeConsumedSlotIndices deduplicates and sorts retired indices', () => {
  assert.deepEqual(domain.mergeConsumedSlotIndices([3, 1], [1, 2, 'bad'], 0), [0, 1, 2, 3]);
  assert.deepEqual(domain.mergeConsumedSlotIndices(undefined, undefined, 2), [2]);
});

test('webhook-handler/deployment-runtime.js shim preserves backwards-compatible export identity', () => {
  assert.equal(runtimeShim.createProductionDeployment, runtimeDirect.createProductionDeployment);
  assert.equal(runtimeShim.createGoogleInvocationVerifier, runtimeDirect.createGoogleInvocationVerifier);
  assert.equal(runtimeShim.readReadiness, runtimeDirect.readReadiness);
});

test('synthesizeOrgRepoConfig enforces private/visibility/archived and org owner ID invariants', () => {
  const baseConfig = {
    projectId: 'example-project',
    appId: '111111',
    installationId: '222222',
    runnerGroupId: '3',
    privateKeyVersion: 'projects/example-project/secrets/org-app-key/versions/1',
    webhookSecretVersion: 'projects/example-project/secrets/org-webhook/versions/1',
  };
  const validRepo = {
    id: 987654,
    name: 'private-service',
    private: true,
    visibility: 'private',
    archived: false,
    owner: { id: 55555, login: 'Example-Org', type: 'Organization' },
  };
  const synthesized = domain.synthesizeOrgRepoConfig({
    orgLogin: 'example-org',
    orgId: '55555',
    organization: { id: 55555, login: 'example-org' },
    repository: validRepo,
    baseConfig,
  });
  assert.equal(Object.isFrozen(synthesized), true);
  assert.deepEqual(synthesized, {
    owner: 'example-org',
    repo: 'private-service',
    repositoryId: 987654,
    appId: 111111,
    installationId: 222222,
    runnerGroupId: 3,
    privateKeyVersion: baseConfig.privateKeyVersion,
    webhookSecretVersion: baseConfig.webhookSecretVersion,
  });
  assert.equal(Object.hasOwn(synthesized, 'allowedProfiles'), false);

  // Works without optional organization parameter and propagates allowedProfiles.
  const withoutOrgObj = domain.synthesizeOrgRepoConfig({
    orgLogin: 'example-org',
    orgId: 55555,
    repository: { id: 987655, name: 'second-repo', private: true, visibility: 'private', owner: { id: 55555 } },
    baseConfig: { ...baseConfig, allowedProfiles: ['default', 'fast'] },
  });
  assert.deepEqual(withoutOrgObj.allowedProfiles, ['default', 'fast']);
  assert.equal(Object.isFrozen(withoutOrgObj.allowedProfiles), true);
  // Compatible with createRepositoryScope.
  const scope = domain.createRepositoryScope([withoutOrgObj]);
  assert.equal(scope.allowsProfile('example-org', 'second-repo', 'fast'), true);
  assert.equal(scope.allowsProfile('example-org', 'second-repo', 'heavy'), false);

  // Negative cases covering every validation guard.
  const validInput = { orgLogin: 'example-org', orgId: 55555, repository: validRepo, baseConfig };
  const badInputs = [
    null,
    'invalid',
    { ...validInput, orgLogin: 'bad org!' },
    { ...validInput, orgId: 0 },
    { ...validInput, orgId: '9007199254740992' },
    { ...validInput, organization: 'not-an-object' },
    { ...validInput, organization: { id: 99999, login: 'example-org' } },
    { ...validInput, organization: { id: 55555, login: 'other-org' } },
    { ...validInput, repository: null },
    { ...validInput, repository: { ...validRepo, private: false } },
    { ...validInput, repository: { ...validRepo, visibility: 'internal' } },
    { ...validInput, repository: { ...validRepo, visibility: 'public' } },
    { ...validInput, repository: { ...validRepo, archived: true } },
    { ...validInput, repository: { ...validRepo, name: '../bad' } },
    { ...validInput, repository: { ...validRepo, id: 0 } },
    { ...validInput, repository: { ...validRepo, owner: null } },
    { ...validInput, repository: { ...validRepo, owner: { id: 44444, login: 'example-org', type: 'Organization' } } },
    { ...validInput, repository: { ...validRepo, owner: { id: 55555, login: 'other-org', type: 'Organization' } } },
    { ...validInput, repository: { ...validRepo, owner: { id: 55555, login: 'example-org', type: 'User' } } },
    { ...validInput, baseConfig: null },
    { ...validInput, baseConfig: { ...baseConfig, projectId: 'INVALID' } },
    { ...validInput, baseConfig: { ...baseConfig, appId: '0' } },
    { ...validInput, baseConfig: { ...baseConfig, installationId: 'abc' } },
    { ...validInput, baseConfig: { ...baseConfig, runnerGroupId: '9007199254740992' } },
    { ...validInput, baseConfig: { ...baseConfig, privateKeyVersion: 'projects/other-project/secrets/k/versions/1' } },
    { ...validInput, baseConfig: { ...baseConfig, webhookSecretVersion: 'projects/example-project/secrets/w/versions/latest' } },
    { ...validInput, baseConfig: { ...baseConfig, allowedProfiles: [] } },
  ];
  for (const bad of badInputs) {
    assert.throws(() => domain.synthesizeOrgRepoConfig(bad));
  }
});
