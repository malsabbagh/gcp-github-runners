'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const read = name => yaml.safeLoad(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'));

test('public validation runs contributed code only on hosted read-only jobs', () => {
  const name = '.github/workflows/ci.yml';
  const workflow = read(name);
  assert.ok(workflow.on.pull_request, name);
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.deepEqual(workflow.permissions, {contents:'read'});
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const allowedRunners = ['ubuntu-24.04', 'windows-latest'];
    assert.ok(allowedRunners.includes(job['runs-on']), name + ':' + id);
    assert.ok(!job.permissions || Object.values(job.permissions).every(v=>v==='read'));
    const encoded = JSON.stringify(job);
    assert.equal(/secrets\.|id-token|gcloud|\/metadata|pull_request_target/.test(encoded), false, name);
    for (const step of job.steps || []) {
      if ((step.uses || '').startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
      if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
      assert.equal(/\$\{\{\s*github\.event\.(?:pull_request|comment)\./.test(step.run || ''), false);
    }
  }
});

test('core CI runs standalone qualification on Ubuntu and keeps Windows PowerShell wrapper checks', () => {
  const workflow = read('.github/workflows/ci.yml');
  assert.equal(fs.existsSync(path.join(__dirname, '../.github/workflows/source-compatible-ci.yml')), false);
  assert.deepEqual(workflow.on.push.branches, ['main', 'develop']);
  assert.deepEqual(workflow.on.pull_request.branches, ['main', 'develop']);
  const steps = workflow.jobs.qualification.steps;
  const node = steps.find(step => (step.uses || '').startsWith('actions/setup-node@'));
  const python = steps.find(step => (step.uses || '').startsWith('actions/setup-python@'));
  assert.equal(node.with['node-version'], '24');
  assert.equal(python.with['python-version'], '3.12');
  assert.ok(steps.some(step => /^python(?:3)? scripts\/qualify-standalone\.py$/.test(step.run || '')));
  assert.equal(steps.some(step => step.run === 'command -v pwsh'), false);
  assert.equal(workflow.jobs.qualification.env.CI_REQUIRE_PWSH, undefined);
  assert.equal(workflow.jobs['powershell-wrappers']['runs-on'], 'windows-latest');
  assert.equal(workflow.jobs['publish-coverage'], undefined);
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps || [])
      assert.equal(/^(?:actions\/(?:upload|download)-artifact|peaceiris\/actions-gh-pages)@/.test(step.uses || ''), false);
  }
});
