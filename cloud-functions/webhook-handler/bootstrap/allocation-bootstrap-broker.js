'use strict';
const { randomUUID } = require('node:crypto');
const { BootstrapDenied, BootstrapMintFailure, redactedBootstrapCode, assertRequest, assertSlotRequest, saneNow } = require('./allocation-bootstrap-store');

function createAllocationBootstrapBroker({ store, verifyIdentity, github,
  clock = Date.now, newClaimId = randomUUID, jitProviderLifetimeQualified = false,
  logger = entry => console.log(JSON.stringify(entry)) }) {
  if (!store || !['readBootstrapAllocation', 'claimBootstrap', 'recordBootstrapMintEvidence', 'commitBootstrapReceipt']
    .every(k => typeof store[k] === 'function') || typeof verifyIdentity !== 'function' ||
    !github || typeof github.mintJit !== 'function') throw new BootstrapDenied('BOOTSTRAP_INVALID');
  return {
    async inspect(request, assertion) {
      try {
        assertRequest(request);
        if (jitProviderLifetimeQualified !== true) throw new BootstrapDenied('BOOTSTRAP_UNAVAILABLE');
        const allocation = await store.readBootstrapAllocation(request);
        await verifyIdentity(assertion, allocation);
        return { ok: true, ready: true };
      } catch (error) {
        return { ok: false, code: redactedBootstrapCode(error) };
      }
    },
    async inspectSlot(request, assertion) {
      try {
        assertSlotRequest(request);
        if (jitProviderLifetimeQualified !== true) throw new BootstrapDenied('BOOTSTRAP_UNAVAILABLE');
        const assignment = await store.readSlotAssignment(request);
        if (!assignment) return { ok: true, ready: false };
        const identity = await verifyIdentity(assertion, assignment);
        if (!identity || identity.incarnation !== assignment.incarnation ||
            identity.instanceId !== assignment.instanceId || identity.name !== assignment.name)
          throw new BootstrapDenied('BOOTSTRAP_IDENTITY_REJECTED');
        return { ok: true, ready: true, allocationKey: assignment.allocationKey,
          reservationToken: assignment.reservationToken, repositoryOwner: assignment.repositoryOwner,
          repositoryName: assignment.repositoryName, runId: assignment.runId,
          jobId: assignment.jobId, attempt: assignment.attempt, slotIndex: assignment.slotIndex,
          ...(assignment.profileName ? { profileName: assignment.profileName } : {}),
          bootstrapExpiresAtMs: assignment.bootstrapExpiresAtMs };
      } catch (error) {
        return { ok: false, code: redactedBootstrapCode(error) };
      }
    },
    async exchange(request, assertion) {
      try {
        assertRequest(request);
        // Explicit qualification lock: no accidental deployment of unevidenced JIT
        // lifetime/response assumptions merely because SDK methods exist.
        if (jitProviderLifetimeQualified !== true) throw new BootstrapDenied('BOOTSTRAP_UNAVAILABLE');
        const initialNow = saneNow(clock);
        const allocation = await store.readBootstrapAllocation(request);
        const identity = await verifyIdentity(assertion, allocation);
        if (saneNow(clock) < initialNow) throw new BootstrapDenied('BOOTSTRAP_UNAVAILABLE');
        const claimId = newClaimId();
        const claimed = await store.claimBootstrap(request, identity, claimId);
        if (typeof claimed?.repositoryOwner !== 'string' || !claimed.repositoryOwner ||
            typeof claimed?.repositoryName !== 'string' || !claimed.repositoryName) {
          throw new BootstrapDenied('BOOTSTRAP_BINDING_REJECTED');
        }
        // One durable consumption before the provider side effect. No exception
        // below this point restores unused issuance or frees charged capacity.
        let material;
        try {
          material = await github.mintJit({
            repositoryOwner: claimed.repositoryOwner, repositoryName: claimed.repositoryName,
            runnerName: claimed.runnerName || claimed.name,
            labels: claimed.registeredLabels, bootstrapExpiresAtMs: claimed.bootstrapExpiresAtMs,
            ...(claimed.profileName ? { profileName: claimed.profileName } : {}) });
        } catch (error) {
          if (error instanceof BootstrapMintFailure)
            await store.recordBootstrapMintEvidence(request, claimId, error.observedRunner);
          throw error;
        }
        // Retain known provider identity before rejecting material or deadlines.
        // The store accepts identity evidence only under the same durable claim.
        await store.recordBootstrapMintEvidence(request, claimId, material);
        const mintedAt = saneNow(clock);
        if (mintedAt < claimed.claimedAtMs || !material ||
            typeof material.encodedJitConfig !== 'string' || !material.encodedJitConfig ||
            material.encodedJitConfig.length > 65536 ||
            !Number.isSafeInteger(material.releaseBeforeMs) || material.releaseBeforeMs <= mintedAt)
          throw new BootstrapDenied('BOOTSTRAP_UNAVAILABLE');
        // Reinspect the live instance after async provider mint; status/incarnation
        // and durable cancellation are checked again before releasing material.
        const freshIdentity = await verifyIdentity(assertion, claimed);
        const receipt = await store.commitBootstrapReceipt(request, freshIdentity, claimId,
          material, mintedAt);
        if (typeof logger === 'function') {
          const issuedAtMs = saneNow(clock);
          const originMs = Number.isSafeInteger(claimed.createdAtMs)
            ? claimed.createdAtMs
            : (Number.isSafeInteger(claimed.claimedAtMs) ? claimed.claimedAtMs : null);
          logger({
            event: 'bootstrap_issued',
            allocationId: request.allocationKey,
            zone: claimed.zone,
            profileName: claimed.profileName || 'default',
            runnersPerVm: claimed.runnersPerVm || 1,
            slotIndex: claimed.slotIndex || 0,
            ...(originMs === null ? {} : { queueToBootstrapMs: Math.max(0, issuedAtMs - originMs) }),
          });
        }
        return { ok: true, allocationKey: receipt.allocationKey, instanceId: receipt.instanceId,
          incarnation: receipt.incarnation, runnerId: material.runnerId,
          runnerName: material.runnerName, encodedJitConfig: material.encodedJitConfig,
          releaseBeforeMs: material.releaseBeforeMs,
          providerExpiresAtMs: material.providerExpiresAtMs };
      } catch (error) {
        return { ok: false, code: redactedBootstrapCode(error) };
      }
    }
  };
}
module.exports = { createAllocationBootstrapBroker };
