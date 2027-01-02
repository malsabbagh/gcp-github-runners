'use strict';
const { randomUUID } = require('node:crypto');
const { BootstrapDenied, BootstrapMintFailure, redactedBootstrapCode, assertRequest, assertSlotRequest, saneNow } = require('./allocation-bootstrap-store');

const GCS_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const REPO_ID_RE = /^[1-9][0-9]{0,15}$/;
const DEFAULT_GCS_CACHE_TOKEN_TIMEOUT_MS = 3000;
const MAX_GCS_CACHE_TOKEN_TIMEOUT_MS = 10000;

function buildGcsCacheBoundary(bucket, repositoryId) {
  if (typeof bucket !== 'string' || !GCS_BUCKET_RE.test(bucket)) {
    throw new BootstrapDenied('BOOTSTRAP_INVALID');
  }
  const repoId = typeof repositoryId === 'number'
    ? (Number.isSafeInteger(repositoryId) && repositoryId > 0 ? String(repositoryId) : '')
    : (typeof repositoryId === 'string' ? repositoryId : '');
  if (!REPO_ID_RE.test(repoId) || !Number.isSafeInteger(Number(repoId))) {
    throw new BootstrapDenied('BOOTSTRAP_BINDING_REJECTED');
  }
  const objectPrefix = `repos/${repoId}/`;
  const resourcePrefix = `projects/_/buckets/${bucket}/objects/${objectPrefix}`;
  return {
    bucket,
    objectPrefix,
    resourcePrefix,
    credentialAccessBoundary: {
      accessBoundary: {
        accessBoundaryRules: [{
          availableResource: `//storage.googleapis.com/projects/_/buckets/${bucket}`,
          availablePermissions: ['inRole:roles/storage.objectUser'],
          availabilityCondition: {
            expression: `resource.name.startsWith("${resourcePrefix}")`,
          },
        }],
      },
    },
  };
}

async function defaultMintGcsCacheToken({ boundary }) {
  const { GoogleAuth, DownscopedClient } = require('google-auth-library');
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  const sourceClient = await auth.getClient();
  const downscoped = new DownscopedClient(sourceClient, boundary.credentialAccessBoundary);
  const response = await downscoped.getAccessToken();
  return {
    accessToken: response?.token,
    expiresAtMs: response?.expirationTime,
  };
}

function createAllocationBootstrapBroker({ store, verifyIdentity, github,
  clock = Date.now, newClaimId = randomUUID, jitProviderLifetimeQualified = false,
  logger = entry => console.log(JSON.stringify(entry)),
  gcsCacheBucket = null, runnerProfiles = [], allowedRepositories = [],
  gcsCacheTokenMinter = defaultMintGcsCacheToken,
  gcsCacheTokenTimeoutMs = DEFAULT_GCS_CACHE_TOKEN_TIMEOUT_MS }) {
  if (!store || !['readBootstrapAllocation', 'claimBootstrap', 'recordBootstrapMintEvidence', 'commitBootstrapReceipt']
    .every(k => typeof store[k] === 'function') || typeof verifyIdentity !== 'function' ||
    !github || typeof github.mintJit !== 'function' ||
    typeof gcsCacheTokenMinter !== 'function' ||
    !Number.isSafeInteger(gcsCacheTokenTimeoutMs) ||
    gcsCacheTokenTimeoutMs < 1 || gcsCacheTokenTimeoutMs > MAX_GCS_CACHE_TOKEN_TIMEOUT_MS) throw new BootstrapDenied('BOOTSTRAP_INVALID');
  if (gcsCacheBucket !== null && gcsCacheBucket !== undefined &&
      (typeof gcsCacheBucket !== 'string' || !GCS_BUCKET_RE.test(gcsCacheBucket))) {
    throw new BootstrapDenied('BOOTSTRAP_INVALID');
  }
  const profileMap = new Map();
  if (Array.isArray(runnerProfiles)) {
    for (const profile of runnerProfiles) {
      if (profile && typeof profile.name === 'string') profileMap.set(profile.name, profile);
    }
  }
  const repoIdMap = new Map();
  if (Array.isArray(allowedRepositories)) {
    for (const repo of allowedRepositories) {
      if (repo && typeof repo.owner === 'string' && typeof repo.repo === 'string' &&
          repo.repositoryId !== undefined && repo.repositoryId !== null) {
        repoIdMap.set(`${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`, repo.repositoryId);
      }
    }
  }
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
        // Start optional CAB-downscoped cache token minting in parallel with
        // github.mintJit under a tight timeout so slow STS calls never block or
        // strand committed JIT delivery inside the worker's 15s HTTP deadline.
        const profileName = claimed.profileName || 'default';
        const cacheProfile = gcsCacheBucket ? profileMap.get(profileName) : null;
        let cancelCacheTimer = null;
        let cacheTokenPromise = null;
        if (cacheProfile?.enableGcsCache === true) {
          cacheTokenPromise = (async () => {
            let timer;
            let rejectTimeout;
            try {
              const expectedRepoId = repoIdMap.get(
                `${claimed.repositoryOwner.toLowerCase()}/${claimed.repositoryName.toLowerCase()}`
              );
              const hasClaimedRepoId = claimed.repositoryId !== undefined && claimed.repositoryId !== null;
              if (hasClaimedRepoId && expectedRepoId !== undefined &&
                  String(claimed.repositoryId) !== String(expectedRepoId)) {
                return { error: true, reason: 'repo_id_mismatch' };
              }
              const repoId = hasClaimedRepoId ? claimed.repositoryId : expectedRepoId;
              const boundary = buildGcsCacheBoundary(gcsCacheBucket, repoId);
              const timeoutPromise = new Promise((_, reject) => {
                rejectTimeout = reject;
                timer = setTimeout(() => reject(new Error('GCS_CACHE_TIMEOUT')), gcsCacheTokenTimeoutMs);
                if (typeof timer.unref === 'function') timer.unref();
              });
              cancelCacheTimer = () => {
                if (timer !== undefined) clearTimeout(timer);
                if (rejectTimeout) rejectTimeout(new Error('GCS_CACHE_CANCELLED'));
              };
              const tokenResult = await Promise.race([
                Promise.resolve().then(() => gcsCacheTokenMinter({ boundary, allocation: claimed })),
                timeoutPromise,
              ]);
              return { boundary, tokenResult };
            } catch (err) {
              const rawReason = err?.code ?? err?.status ?? err?.response?.status ??
                (err?.message === 'GCS_CACHE_TIMEOUT' ? 'timeout' : 'unknown');
              return { error: true, reason: rawReason };
            } finally {
              if (timer !== undefined) clearTimeout(timer);
              cancelCacheTimer = null;
            }
          })();
        }
        let material;
        let cacheOutcome = null;
        let mintCommittedEvidence = false;
        try {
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
          mintCommittedEvidence = true;
          // Settle the bounded parallel cache token mint BEFORE commitBootstrapReceipt
          // so there is zero async wait after commit that could strand JIT delivery.
          cacheOutcome = cacheTokenPromise ? await cacheTokenPromise : null;
        } finally {
          if (!mintCommittedEvidence && cacheTokenPromise) {
            if (cancelCacheTimer) cancelCacheTimer();
            await cacheTokenPromise;
          }
        }
        const mintedAt = saneNow(clock);
        if (mintedAt < claimed.claimedAtMs || !material ||
            typeof material.encodedJitConfig !== 'string' || !material.encodedJitConfig ||
            material.encodedJitConfig.length > 65536 ||
            !Number.isSafeInteger(material.releaseBeforeMs) || material.releaseBeforeMs <= mintedAt) {
          throw new BootstrapDenied('BOOTSTRAP_UNAVAILABLE');
        }
        // Reinspect the live instance after async provider mint; status/incarnation
        // and durable cancellation are checked again before releasing material.
        const freshIdentity = await verifyIdentity(assertion, claimed);
        const receipt = await store.commitBootstrapReceipt(request, freshIdentity, claimId,
          material, mintedAt);
        let gcsCache;
        if (cacheOutcome) {
          if (cacheOutcome.error) {
            if (typeof logger === 'function') {
              const rawReason = cacheOutcome.reason ?? 'unknown';
              const safeReason = String(rawReason).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'unknown';
              logger({
                event: 'gcs_cache_token_unavailable',
                allocationId: request.allocationKey,
                profileName,
                reason: safeReason,
              });
            }
          } else {
            const accessToken = cacheOutcome.tokenResult?.accessToken;
            const rawExpiry = cacheOutcome.tokenResult?.expiresAtMs;
            if (typeof accessToken === 'string' && accessToken.length > 0 &&
                accessToken.length <= 16384 && !/\s/.test(accessToken) &&
                Number.isSafeInteger(rawExpiry)) {
              const expiresAtMs = Math.min(rawExpiry, material.releaseBeforeMs);
              if (expiresAtMs > mintedAt) {
                gcsCache = {
                  bucket: cacheOutcome.boundary.bucket,
                  objectPrefix: cacheOutcome.boundary.objectPrefix,
                  accessToken,
                  expiresAtMs,
                };
              }
            }
          }
        }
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
          providerExpiresAtMs: material.providerExpiresAtMs,
          ...(gcsCache ? { gcsCache } : {}) };
      } catch (error) {
        return { ok: false, code: redactedBootstrapCode(error) };
      }
    }
  };
}
module.exports = { createAllocationBootstrapBroker, buildGcsCacheBoundary };
