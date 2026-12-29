'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const yaml = require('js-yaml');
const read = name => yaml.safeLoad(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'));

test('public validation and examples run contributed code only on hosted read-only jobs', () => {
  for (const name of ['.github/workflows/ci.yml',
    'source-compatible/templates/examples/github-workflow.yml', 'source-compatible/templates/examples/workflow-with-cleanup.yml']) {
    const workflow = read(name);
    assert.ok(workflow.on.pull_request, name);
    assert.equal(workflow.on.pull_request_target, undefined);
    assert.deepEqual(workflow.permissions, {contents:'read'});
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const allowedRunners = name === '.github/workflows/ci.yml' ? ['ubuntu-24.04', 'windows-latest'] : ['ubuntu-24.04'];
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
  }
});

test('core CI retains supported reference qualification without the retired publisher', () => {
  const workflow = read('.github/workflows/ci.yml');
  assert.equal(fs.existsSync(path.join(__dirname, '../.github/workflows/source-compatible-ci.yml')), false);
  assert.deepEqual(workflow.on.push.branches, ['main', 'develop']);
  assert.deepEqual(workflow.on.pull_request.branches, ['main', 'develop']);
  const steps = workflow.jobs.qualification.steps;
  const node = steps.find(step => (step.uses || '').startsWith('actions/setup-node@'));
  const python = steps.find(step => (step.uses || '').startsWith('actions/setup-python@'));
  assert.equal(node.with['node-version'], '24');
  assert.equal(python.with['python-version'], '3.12');
  assert.ok(steps.some(step => /^python(?:3)? scripts\/qualify-source-profile\.py$/.test(step.run || '')));
  assert.ok(steps.some(step => step.run === 'command -v pwsh'));
  assert.equal(workflow.jobs['publish-coverage'], undefined);
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps || [])
      assert.equal(/^(?:actions\/(?:upload|download)-artifact|peaceiris\/actions-gh-pages)@/.test(step.uses || ''), false);
  }
});

test('a malicious PR title remains data in the hosted example', () => {
  const workflow = read('source-compatible/templates/examples/github-workflow.yml');
  const step = workflow.jobs.test.steps.find(s=>s.env && s.env.PR_TITLE);
  assert.ok(step);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-title-'));
  try {
    const title = '$(touch injected); `touch injected`; "quoted"\nnext line';
    const output = execFileSync('bash', ['-eu', '-c', step.run], {cwd:directory,env:{PATH:process.env.PATH,PR_TITLE:title},encoding:'utf8'});
    assert.ok(output.includes(title));
    assert.equal(fs.existsSync(path.join(directory, 'injected')), false);
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});
