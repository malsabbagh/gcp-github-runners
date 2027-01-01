'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildGceBillingLabels,
  createRepositoryScope,
  parseAllowedRepositories,
} = require('../cloud-functions/shared-domain/allocation-domain');

const GCE_KEY_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const GCE_VAL_RE = /^[a-z0-9_-]{0,63}$/;

function assertValidGceLabels(labels) {
  const entries = Object.entries(labels);
  assert.ok(entries.length <= 64, `Expected <= 64 labels, got ${entries.length}`);
  for (const [k, v] of entries) {
    assert.match(k, GCE_KEY_RE, `Invalid GCE label key: ${k}`);
    assert.match(v, GCE_VAL_RE, `Invalid GCE label value for ${k}: ${v}`);
  }
}

test('buildGceBillingLabels emits RFC-compliant reserved FinOps labels and sanitizes inputs', () => {
  const empty = buildGceBillingLabels();
  assertValidGceLabels(empty);
  assert.deepEqual(empty, {
    purpose: 'github-runner',
    managed_by: 'gcp-github-runners',
    gh_profile: 'default',
    gh_arch: 'x64',
    gh_runners_per_vm: '1',
  });
  assert.equal(Object.hasOwn(empty, 'worker-pool'), false);

  const nonObj = buildGceBillingLabels(null, null);
  assertValidGceLabels(nonObj);
  assert.equal(nonObj.purpose, 'github-runner');

  const key64 = 'A1B2C3'.repeat(11).slice(0, 64);
  const full = buildGceBillingLabels({
    allocationKey: key64,
    repoOwner: 'My.Org-🚀--',
    repoName: 'Repo.Name/Sub_Unit!',
    repositoryId: 123456,
    installationId: '789012',
    profileName: 'Fast.Pool',
    architecture: 'arm64',
    runnersPerVm: 4,
  });
  assertValidGceLabels(full);
  assert.equal(full.purpose, 'github-runner');
  assert.equal(full.managed_by, 'gcp-github-runners');
  assert.equal(full.allocation, key64.slice(0, 40).toLowerCase());
  assert.equal(full.gh_owner, 'my-org');
  assert.equal(full.gh_repo, 'repo-name-sub_unit');
  assert.equal(full.gh_repo_id, 'id-123456');
  assert.equal(full.gh_install_id, 'id-789012');
  assert.equal(full.gh_profile, 'fast-pool');
  assert.equal(full.gh_arch, 'arm64');
  assert.equal(full.gh_runners_per_vm, '4');
  assert.equal(full['worker-pool'], 'fast-pool');

  // multiProfile includes worker-pool even for default profile.
  const multiDefault = buildGceBillingLabels({
    repoOwner: 'example',
    repoName: 'repo',
    profileName: 'default',
    multiProfile: true,
    repositoryId: '0',
    installationId: 'not-a-number',
    runnersPerVm: 99,
  });
  assertValidGceLabels(multiDefault);
  assert.equal(multiDefault['worker-pool'], 'default');
  assert.equal(Object.hasOwn(multiDefault, 'gh_repo_id'), false);
  assert.equal(Object.hasOwn(multiDefault, 'gh_install_id'), false);
  assert.equal(multiDefault.gh_runners_per_vm, '1');

  // Overlength values truncate to <= 63 chars and strip trailing hyphens.
  const overlong = buildGceBillingLabels({
    repoOwner: 'a'.repeat(62) + '.trailing',
    repoName: '🚀!!!',
    allocationKey: '!!!',
  });
  assertValidGceLabels(overlong);
  assert.equal(overlong.gh_owner, 'a'.repeat(62));
  assert.equal(Object.hasOwn(overlong, 'gh_repo'), false);
  assert.equal(Object.hasOwn(overlong, 'allocation'), false);
});

test('buildGceBillingLabels prevents static override of reserved keys and enforces max 64 labels', () => {
  const staticLabels = {
    'Team.Name': 'Platform 🚀',
    '-leading-hyphen-': 'Value.One',
    '123invalid': 'skip',
    '_invalid': 'skip',
    '...': 'skip',
    ignored_obj: { nested: true },
    cost_center: 42,
    ephemeral: true,
    constructor: 'safe',
    // Attempted spoofing of reserved keys:
    purpose: 'spoofed',
    managed_by: 'evil',
    allocation: 'fake',
    gh_owner: 'attacker',
    gh_repo: 'other',
    gh_repo_id: 'id-999',
    gh_install_id: 'id-999',
    gh_profile: 'admin',
    gh_arch: 'arm64',
    gh_runners_per_vm: '16',
    'worker-pool': 'heavy',
  };
  for (let i = 0; i < 80; i++) {
    staticLabels[`custom_${i}`] = `Val.${i}`;
  }

  const labels = buildGceBillingLabels({
    allocationKey: 'abcdef0123456789'.repeat(4),
    repoOwner: 'RealOrg',
    repoName: 'RealRepo',
    repositoryId: 555,
    installationId: 777,
    profileName: 'fast',
    architecture: 'x64',
    runnersPerVm: 2,
  }, staticLabels);

  assertValidGceLabels(labels);
  assert.equal(Object.keys(labels).length, 64);
  assert.equal(labels.purpose, 'github-runner');
  assert.equal(labels.managed_by, 'gcp-github-runners');
  assert.equal(labels.allocation, 'abcdef0123456789'.repeat(4).slice(0, 40));
  assert.equal(labels.gh_owner, 'realorg');
  assert.equal(labels.gh_repo, 'realrepo');
  assert.equal(labels.gh_repo_id, 'id-555');
  assert.equal(labels.gh_install_id, 'id-777');
  assert.equal(labels.gh_profile, 'fast');
  assert.equal(labels.gh_arch, 'x64');
  assert.equal(labels.gh_runners_per_vm, '2');
  assert.equal(labels['worker-pool'], 'fast');
  assert.equal(labels['team-name'], 'platform');
  assert.equal(labels['leading-hyphen'], 'value-one');
  assert.equal(labels.cost_center, '42');
  assert.equal(labels.ephemeral, 'true');
  assert.equal(labels.constructor, 'safe');
  assert.equal(Object.hasOwn(labels, '123invalid'), false);
  assert.equal(Object.hasOwn(labels, '_invalid'), false);
  assert.equal(Object.hasOwn(labels, 'ignored_obj'), false);
});

test('repoScope.allowsProfile enforces omitted/null default allow and explicit profile allowlists', () => {
  const scope = createRepositoryScope([
    { owner: 'OrgOne', repo: 'AllAllowed' },
    { owner: 'OrgOne', repo: 'NullAllowed', allowedProfiles: null },
    { owner: 'OrgOne', repo: 'FastOnly', allowedProfiles: ['fast'] },
    { owner: 'OrgOne', repo: 'DefaultAndFast', allowedProfiles: ['default', 'fast'] },
  ]);
  assert.equal(createRepositoryScope(scope), scope);

  assert.equal(scope.allowsProfile('orgone', 'allallowed', 'default'), true);
  assert.equal(scope.allowsProfile('orgone', 'allallowed', 'heavy'), true);
  assert.equal(scope.allowsProfile('orgone', 'nullallowed', 'heavy'), true);
  assert.equal(scope.allowsProfile('ORGONE', 'fastonly', 'fast'), true);
  assert.equal(scope.allowsProfile('orgone', 'fastonly', 'default'), false);
  assert.equal(scope.allowsProfile('orgone', 'fastonly', undefined), false);
  assert.equal(scope.allowsProfile('orgone', 'fastonly', 'heavy'), false);
  assert.equal(scope.allowsProfile('orgone', 'defaultandfast', 'default'), true);
  assert.equal(scope.allowsProfile('orgone', 'defaultandfast', 'fast'), true);
  assert.equal(scope.allowsProfile('orgone', 'defaultandfast', 'arm64'), false);
  assert.equal(scope.allowsProfile('orgone', 'unknown', 'fast'), false);
  assert.equal(scope.allowsProfile('orgone', 'allallowed', 'BAD!'), false);

  const parsed = parseAllowedRepositories({
    GOOGLE_CLOUD_PROJECT: 'example-project',
    GITHUB_REPO_OWNER: 'OrgOne',
    GITHUB_REPO_NAME: 'Primary',
    ALLOWED_REPOS_JSON: JSON.stringify([
      { owner: 'OrgOne', repo: 'Primary', repositoryId: '111' },
      { owner: 'OrgOne', repo: 'Scoped', repositoryId: '222', allowedProfiles: ['fast', 'default'] },
      { owner: 'OrgOne', repo: 'NullAcl', repositoryId: '333', allowedProfiles: null },
    ]),
  }, { requireAppConfig: false });
  assert.equal(Object.hasOwn(parsed[0], 'allowedProfiles'), false);
  assert.deepEqual(parsed[1].allowedProfiles, ['fast', 'default']);
  assert.equal(Object.hasOwn(parsed[2], 'allowedProfiles'), false);

  for (const badAllowedProfiles of [
    [],
    'fast',
    ['fast', 'fast'],
    ['BAD!'],
    ['x'],
    [123],
    ['default', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'],
  ]) {
    assert.throws(() => createRepositoryScope([
      { owner: 'OrgOne', repo: 'Bad', allowedProfiles: badAllowedProfiles },
    ]), /Invalid repository scope entry/);
    assert.throws(() => parseAllowedRepositories({
      GOOGLE_CLOUD_PROJECT: 'example-project',
      GITHUB_REPO_OWNER: 'OrgOne',
      GITHUB_REPO_NAME: 'Primary',
      ALLOWED_REPOS_JSON: JSON.stringify([
        { owner: 'OrgOne', repo: 'Primary', repositoryId: '111', allowedProfiles: badAllowedProfiles },
      ]),
    }, { requireAppConfig: false }), /Invalid ALLOWED_REPOS_JSON/);
  }
});
