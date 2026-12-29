'use strict';
// Framework registration creates no SDK clients, retrieves no credentials, and
// makes no provider call. Runtime composition is lazy and closed by default.
function createControllerDeployment(options, {runtimeFactory} = {}) {
  const factory=runtimeFactory || require('./cloud-functions/webhook-handler/runtime/controller-runtime').createControllerRuntime;
  if (typeof factory!=='function') throw Error('CONTROLLER_ENTRY_UNWIRED');
  return factory(options);
}
const loadProvisioner=()=>require('./cloud-functions/webhook-handler/provisioning/direct-provisioner').createProductionProvisioner;
function createProvisionerDeployment(options, {provisionerFactory} = {}) {
  const factory=provisionerFactory || loadProvisioner();
  if (typeof factory!=='function') throw Error('PROVISIONER_ENTRY_UNWIRED');
  return factory(options);
}
let deployment;
async function controllerHttp(req,res) {
  if (!deployment) deployment=require('./cloud-functions/webhook-handler/runtime/deployment-runtime').createProductionDeployment();
  return deployment.handle(req,res);
}
let provisioner;
async function provisionerHttp(req,res) {
  if (!provisioner) provisioner=loadProvisioner()();
  return provisioner.handle(req,res);
}
const functionsFramework=require('@google-cloud/functions-framework');
functionsFramework.http('controllerHttp',controllerHttp);
functionsFramework.http('provisionerHttp',provisionerHttp);
module.exports={createControllerDeployment,controllerHttp,createProvisionerDeployment,provisionerHttp};
