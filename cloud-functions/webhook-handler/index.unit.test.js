'use strict';
const {createWebhookRuntime}=require('./admission/webhook-runtime');
const {load}=require('../../tests/provisioning/harness.cjs');
const crypto=require('node:crypto');
afterEach(()=>jest.restoreAllMocks());
test('signatures bind exact bytes, algorithm and secret',()=> {
  const {verifySignature}=load().handler,body=Buffer.from('{"ok":true}'),secret='offline-'+'secret';
  const good='sha256='+crypto.createHmac('sha256',secret).update(body).digest('hex');
  expect(verifySignature(body,good,secret)).toBe(true);
  for(const [bytes,sig,key] of [[Buffer.concat([body,Buffer.from(' ')]),good,secret],[body,good,'other'],[body,null,secret],[body,'sha256=short',secret],[body,good,null],[body,'sha1='+good.slice(7),secret]]) expect(verifySignature(bytes,sig,key)).toBe(false);
});
test('event recording retains idempotency and serializable undefined fields',async()=> {
  const t=load();expect(await t.handler.isEventProcessed('one')).toBe(false);
  await t.handler.markEventProcessed('one',{nested:{defined:'value',absent:undefined}});
  expect(await t.handler.isEventProcessed('one')).toBe(true);
  expect(t.store.get('processed_events/one').event_data).toEqual({nested:{defined:'value',absent:null}});
});
test('store and secret failures stay retryable; no false successful evidence',async()=> {
  jest.spyOn(console,'error').mockImplementation(()=>{});const t=load({failStore:true});
  await expect(t.handler.isEventProcessed('one')).rejects.toThrow('store unavailable');
  const u=load();u.handler.clients.firestore.collection=()=>({doc:()=>({set:async()=>{throw Error('unavailable');}})});
  await expect(u.handler.markEventProcessed('one',{})).rejects.toThrow('unavailable');
});
test('build request keeps provisioning script and distinct identities and refuses unreserved creation',async()=> {
  const fs=require('node:fs'),path=require('node:path');
  const script=fs.readFileSync(path.join(__dirname,'provisioning','provision-runner.py'),'utf8');
  const expectedSha=crypto.createHash('sha256').update(script,'utf8').digest('hex');
  const t=load();await expect(t.handler.createVMInstance('example','repo')).rejects.toThrow('Durable reservation');
  await t.request();const build=t.calls.builds[0].build;
  const step=build.steps[0];
  expect(build.serviceAccount).toBe('projects/example-project/serviceAccounts/provisioner@example-project.iam.gserviceaccount.com');
  expect(step.entrypoint).toBe('python3');
  expect(step.args[0]).toBe('-c');
  expect(step.args[2]).toBe(expectedSha);
  expect(step.args.every(arg=>arg.length<=10000)).toBe(true);
  expect(step.args.every(arg=>!arg.includes('$'))).toBe(true);
  const decoded=Buffer.from(step.args.slice(3).join(''),'base64').toString('utf8');
  expect(decoded).toBe(script);
  expect(step.env).toContain('WORKER_SERVICE_ACCOUNT=worker@example-project.iam.gserviceaccount.com');
  expect(step.env.some(v=>/PAT|PRIVATE_KEY/.test(v))).toBe(false);
});
test('unrecognized workflow actions and run completion do not provision or change allocation ownership',async()=> {
  jest.spyOn(console,'log').mockImplementation(()=>{});const t=load();
  expect(await t.handler.processWorkflowJobEvent({action:'unknown'})).toBe('completed');
  await t.handler.processWorkflowRunEvent({action:'completed'});await t.handler.processWorkflowRunEvent({action:'requested'});
  expect(t.calls.builds).toHaveLength(0);expect(t.pool()).toEqual({});
});
test('runtime factory rejects private environment fallbacks and malformed routing labels',()=> {
  expect(()=>createWebhookRuntime({environment:{}})).toThrow('Invalid GOOGLE_CLOUD_PROJECT');
  expect(()=>load({env:{RUNNER_LABELS_JSON:'[]'}})).toThrow('Dedicated registered runner labels');
});
