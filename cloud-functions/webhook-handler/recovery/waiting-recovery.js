'use strict';
const {identity} = require('../admission/job-identity');
const {DEFAULT_PROFILE_NAME, normalizeProfileName} = require('../../shared-domain/allocation-domain');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Durable waiting demand lives outside the active VM pool. Rotate a bounded
// query cursor even when capacity remains full; replay through the canonical
// coordinator rather than constructing an independent reservation or build.
function createWaitingRecovery({firestore, provisioning, isEligible, resolveProfile = null, maxPages = 4, batchSize = 20} = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100 ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 16)
    throw Error('WAITING_CONFIGURATION_INVALID');
  const configured = firestore && typeof firestore.runTransaction === 'function' &&
    provisioning && typeof provisioning.provision === 'function' && typeof isEligible === 'function';
  async function nextBatch() {
    return firestore.runTransaction(async tx => {
      const cursorRef = firestore.collection('provisioning_cursors').doc('waiting-runtime');
      const cursor = await tx.get(cursorRef);
      const after = cursor.exists ? cursor.data().after : '';
      if (typeof after !== 'string' || after !== '' && !/^[a-f0-9]{64}$/.test(after))
        throw Error('WAITING_CURSOR_UNKNOWN');
      const query = firestore.collection('job_provisioning').where('state', '==', 'waiting').orderBy('__name__').limit(batchSize);
      let page = await tx.get(after ? query.startAfter(after) : query);
      let wrapped = false;
      if (page.empty && after) {
        page = await tx.get(query);
        wrapped = true;
      }
      if (!Array.isArray(page.docs) || page.docs.length > batchSize ||
          page.docs.some(doc => typeof doc.id !== 'string' || !/^[a-f0-9]{64}$/.test(doc.id)))
        throw Error('WAITING_PAGE_UNKNOWN');
      const rows = page.docs.map(doc => ({key:doc.id, data:doc.data()}));
      if (new Set(rows.map(row => row.key)).size !== rows.length ||
          rows.some((row, index) => index > 0 && row.key <= rows[index - 1].key))
        throw Error('WAITING_PAGE_UNKNOWN');
      tx.set(cursorRef, {after:rows.length ? rows[rows.length - 1].key : ''});
      return {rows, wrapped, startAfter:after};
    });
  }
  return Object.freeze({
    async recoverWaiting() {
      if (!configured) return {status:'disabled',processed:0,failures:0};
      const pageLimit = typeof resolveProfile === 'function' ? maxPages : 1;
      const saturatedProfiles = new Set();
      const seenKeys = new Set();
      const skippedSaturatedKeys = new Set();
      let processed = 0, failures = 0;
      for (let pageIndex = 0; pageIndex < pageLimit; pageIndex++) {
        let batch;
        try {batch = await nextBatch();} catch (_) {
          if (pageIndex === 0) return {status:'preserved',processed:0,failures:1};
          failures++;
          break;
        }
        const {rows, wrapped} = batch;
        if (!rows.length) break;
        let newRows = 0;
        let attemptedOnPage = 0;
        let skippedSaturatedOnPage = 0;
        for (const {key,data} of rows) {
          if (seenKeys.has(key) || skippedSaturatedKeys.has(key)) continue;
          newRows++;
          try {
            if (!object(data) || data.state !== 'waiting' || data.done !== false || data.executedBy) {
              seenKeys.add(key);
              continue;
            }
            if (typeof data.event !== 'string' || data.event.length > 16384) throw Error('WAITING_EVENT_UNKNOWN');
            const event = JSON.parse(data.event);
            if (!object(event) || event.action !== 'queued' || event.verifiedWebhook !== true ||
                identity(event).key !== key || !await isEligible(event)) throw Error('WAITING_EVENT_UNKNOWN');
            let profileName = DEFAULT_PROFILE_NAME;
            if (typeof resolveProfile === 'function') {
              const resolved = resolveProfile(event);
              if (!resolved) throw Error('WAITING_EVENT_UNKNOWN');
              profileName = normalizeProfileName(resolved.name);
              if (!profileName) throw Error('WAITING_EVENT_UNKNOWN');
              if (saturatedProfiles.has(profileName)) {
                skippedSaturatedKeys.add(key);
                skippedSaturatedOnPage++;
                continue;
              }
            }
            seenKeys.add(key);
            // provision() re-reads job state and exact VM capacity transactionally;
            // completion/actual assignment since the page read cannot create a VM.
            const result = await provisioning.provision(event);
            if (!['pending','capacity','submitting','unknown','completed','associated','active','reserved'].includes(result))
              throw Error('WAITING_PROVISIONING_UNKNOWN');
            if (result === 'capacity' && typeof resolveProfile === 'function') {
              saturatedProfiles.add(profileName);
            }
            processed++;
            attemptedOnPage++;
            if (typeof resolveProfile === 'function' && processed >= batchSize) break;
          } catch (_) {
            seenKeys.add(key);
            failures++;
          }
        }
        if (typeof resolveProfile !== 'function' || newRows === 0 || rows.length < batchSize ||
            processed >= batchSize || (wrapped && pageIndex > 0) ||
            (attemptedOnPage === 0 && skippedSaturatedOnPage === 0)) {
          break;
        }
      }
      return {status:'completed',processed,failures};
    }
  });
}
module.exports = {createWaitingRecovery};
