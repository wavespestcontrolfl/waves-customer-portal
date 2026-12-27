const db = require('../models/db');
const { runExclusive } = require('../utils/cron-lock');

/**
 * Serialize a review reply's liveness decision with the reconcile's stamping
 * UPDATE. The snapshot gates in its callers are TOCTOU: `_reconcileMissingReviews` can stamp the source review between
 * the read and publishToAll. FOR UPDATE on the source row makes the hourly
 * claim (an UPDATE on the same row) queue behind the publish, so "checked
 * live" and "published" are one atomic decision — a stamp that loses the
 * race lands after commit, where it is a genuinely concurrent removal (the
 * watchdog alert still fires and stamped rows drop off every surface).
 * The liveness DECISION runs under the per-location advisory lock the sync
 * holds across its whole fetch→reconcile cycle (gbp-review-sync:<loc>):
 * while the lock is held no cycle is in flight and no stamp is pending
 * (the reconcile is the only stamp writer and runs inside the same lock).
 * The decision is a CONDITIONAL CLAIM — one statement that verifies the
 * row is unstamped and stamps publish_claimed_until — and then the lock
 * (and its pooled connection) is released BEFORE the slow multi-provider
 * publish: holding it across provider stalls pinned a pool connection per
 * in-flight publish and could starve unrelated queries. The durable claim
 * covers the publish interval instead: the reconcile skips rows with an
 * unexpired claim, so no removal stamp can land mid-publication either.
 * The claim self-expires (PUBLISH_CLAIM_MS) and is cleared best-effort
 * afterwards, so a crashed publisher only defers that row's stamping to
 * the next hourly cycle.
 * Non-review publishes (no sourceReviewId) pass straight through.
 * FAIL CLOSED: no hasTable pre-check — a DB error rejects and the publish
 * fails loudly.
 */
const PUBLISH_CLAIM_MS = 10 * 60 * 1000;

const NOOP_RELEASE = async () => {};
const NOOP_ABANDON = () => {};

async function publishWithReviewLivenessLock(sourceReviewId, publishFn) {
  if (!sourceReviewId) {
    return { blocked: false, result: await publishFn(), releaseClaim: NOOP_RELEASE, abandonClaim: NOOP_ABANDON };
  }
  const source = await db('google_reviews').where({ id: sourceReviewId }).first();
  if (!source || source.missing_since) {
    return { blocked: true, missing: !source };
  }
  // The claimed-until value doubles as the ownership token: acquisition is
  // serialized under the advisory lock, so exactly one publisher can win a
  // given claim window — and releaseClaim below releases ONLY a claim this
  // invocation owns, never a successor's.
  const claimUntil = new Date(Date.now() + PUBLISH_CLAIM_MS).toISOString();
  const decision = await runExclusive(`gbp-review-sync:${source.location_id}`, async () => {
    const claimed = await db('google_reviews')
      .where({ id: sourceReviewId })
      .whereNull('missing_since')
      // Acquire only when unclaimed or expired — a live claim means another
      // publish of this review is in flight, and accepting anyway would
      // double-publish and let the first finisher erase the second's claim.
      .whereRaw('(publish_claimed_until IS NULL OR publish_claimed_until < ?)', [new Date().toISOString()])
      .update({ publish_claimed_until: claimUntil });
    return { claimed: (Array.isArray(claimed) ? claimed.length : claimed) > 0 };
  }, { recordHealth: false });
  if (decision?.skipped) {
    return { blocked: true, lockBusy: true };
  }
  if (!decision.claimed) {
    // Zero rows: stamped/deleted, or another publisher holds a live claim.
    const fresh = await db('google_reviews').where({ id: sourceReviewId }).first();
    if (fresh && !fresh.missing_since) {
      return { blocked: true, lockBusy: true };
    }
    return { blocked: true, missing: !fresh };
  }
  // Heartbeat: provider requests carry no total deadline, so a stalled
  // publish could outlive the claim TTL and let the reconcile stamp the
  // review mid-publication. Renew the OWNED claim (token-matched, so a
  // successor's claim is never touched) at a third of the TTL. If a
  // renewal is still in flight when the release runs, the clear can miss
  // the rotated token — that orphan self-expires within one TTL and only
  // defers that row's stamping by one cycle.
  let currentClaim = claimUntil;
  const heartbeat = setInterval(async () => {
    try {
      const next = new Date(Date.now() + PUBLISH_CLAIM_MS).toISOString();
      const renewed = await db('google_reviews')
        .where({ id: sourceReviewId })
        .where('publish_claimed_until', currentClaim)
        .update({ publish_claimed_until: next });
      if ((Array.isArray(renewed) ? renewed.length : renewed) > 0) currentClaim = next;
    } catch { /* best-effort — the TTL still bounds the window */ }
  }, Math.floor(PUBLISH_CLAIM_MS / 3));
  heartbeat.unref?.();
  let released = false;
  const releaseClaim = async () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    await db('google_reviews')
      .where({ id: sourceReviewId })
      .where('publish_claimed_until', currentClaim)
      .update({ publish_claimed_until: null })
      .catch(() => null);
  };
  // Abandon = stop renewing but DELIBERATELY leave the claim standing, so it
  // self-expires within one TTL. Used when a reply is live on
  // Google but its local record could not be saved: clearing the claim would
  // re-open a second publish immediately, while an expiring claim never blocks
  // the reconcile for longer than one TTL after the heartbeat stops.
  const abandonClaim = () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
  };
  try {
    const result = await publishFn();
    // The claim deliberately SURVIVES a successful publish: callers hold it
    // through their post-publish bookkeeping (the local
    // record) and release via releaseClaim() — otherwise a competitor could
    // acquire in the publish→record gap and double-publish.
    return { blocked: false, result, releaseClaim, abandonClaim };
  } catch (err) {
    await releaseClaim();
    throw err;
  }
}

module.exports = { publishWithReviewLivenessLock };
