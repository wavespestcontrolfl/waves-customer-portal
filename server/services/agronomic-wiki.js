/**
 * Agronomic Intelligence Wiki Service
 *
 * Core service that links treatment outcomes to before/after assessments,
 * enriches outcome weather, and serves read/review helpers.
 * (AI wiki page generation and GATE_LAWN_WIKI_PAUSE retired 2026-11-29.)
 */

const db = require('../models/db');
const logger = require('./logger');
const { loadCustomerGrassContext, irrigationTypeHasSystem } = require('./lawn-grass-context');
const { resolvePropertyCoordinates } = require('./property-coordinates');

// A track page's grass_track id, read from the title updateTrackPage writes
// ("Track st_augustine Performance"). The slug is slugified
// ("track/st-augustine") and matches no treatment_outcomes rows.
function trackIdFromPage(page) {
  return page.title.replace(/^Track\s+/i, '').replace(/\s+Performance$/i, '');
}

// Escape LIKE/ILIKE metacharacters so product names containing literal
// "%" or "_" (e.g. "LESCO High Manganese Combo AM 1% Mg 5.75% S ...")
// match as text instead of acting as wildcards. Pair with ESCAPE '\'.
function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (m) => `\\${m}`);
}

// Assessment-pairing recency windows. An unbounded pre/post lookup can pair
// a treatment with an assessment from a different program season, producing
// meaningless deltas. Bounds are generous on purpose — the lawn program runs
// ~monthly visits.
const PRE_ASSESSMENT_MAX_AGE_DAYS = 180;
const POST_ASSESSMENT_MAX_DAYS = 60;

function daysFrom(date, days) {
  return new Date(new Date(date).getTime() + days * 24 * 60 * 60 * 1000);
}

function getSeason(month) {
  if (month >= 4 && month <= 9) return 'peak';
  if (month === 3 || month === 10) return 'shoulder';
  return 'dormant';
}

// ── Exception-based review tiers (owner directive 2026-07-06) ──────────────
// green  → auto-update, trusted immediately
// yellow → auto-update, trusted, listed in the weekly digest
// red    → excluded from agent-facing reads until a human approves
// Generation is NEVER blocked — the tier gates who may READ the page.
const TRUSTED_STATUSES = ['auto', 'approved'];

// Strong compliance signals only. Ordinary rate mentions in internal outcome
// aggregations stay green/yellow — the generation prompt frames everything as
// field intelligence, not label authority. These patterns catch content that
// reads as regulatory/label guidance, which is always review-required.
// Mirrored in migration 20260706000001 (backfill).
const COMPLIANCE_PATTERNS = [
  /\bblackout\b/i,
  /\bordinances?\b/i,
  /\brei\b/i,
  /\bre[- ]?entry interval/i,
  /\bdo[- ]not[- ]apply\b/i,
  /phytotox/i,
  /restricted[- ]use\b/i,
];

function classifyReviewTier({ confidence, content, hasOpenContradiction = false, openContradictionIds = [], externalSource = false }) {
  const flags = [];
  if (externalSource) flags.push('external_source');
  if (hasOpenContradiction || openContradictionIds.length) {
    flags.push('open_contradiction');
    // Identity flags, one per open contradiction: sticky approval compares
    // flag SETS, so a NEW contradiction must change the set even when
    // 'open_contradiction' was already present at approval time — otherwise
    // an approved-despite-contradiction page silently absorbs later ones.
    for (const id of [...openContradictionIds].sort()) flags.push(`contradiction:${id}`);
  }
  if (COMPLIANCE_PATTERNS.some((p) => p.test(content || ''))) flags.push('compliance_content');
  // A placeholder is never trusted, whatever its data-point confidence —
  // gate recomputes (contradiction cleared, review actions) reach this
  // classifier directly, with no generation-path special case in front of
  // them, so the stub check has to live here too.
  if ((content || '').includes('*Pending AI generation')) flags.push('generation_stub');
  if (confidence === 'low') flags.push('low_confidence');
  else if (confidence === 'moderate') flags.push('moderate_confidence');

  let tier = 'green';
  if (flags.includes('moderate_confidence')) tier = 'yellow';
  if (
    flags.includes('low_confidence') ||
    flags.includes('compliance_content') ||
    flags.includes('open_contradiction') ||
    flags.includes('external_source') ||
    flags.includes('generation_stub')
  ) tier = 'red';

  return { tier, flags };
}

function parseFlags(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
}

function sameFlagSets(a, b) {
  const setA = new Set(parseFlags(a));
  const setB = new Set(parseFlags(b));
  return setA.size === setB.size && [...setA].every((f) => setB.has(f));
}

// Resolve a page's review fields from fresh inputs, honoring the state
// machine: manual pins survive, human blocks hold, approval is sticky while
// the risk reasons don't GROW (shrinking risks keep the approval; any new
// reason re-gates). Used by BOTH the write path and the unchanged-data skip
// path — a new contradiction must re-gate a page even when its outcome data
// didn't change.
function resolveReviewFields(existing, { confidence, content, hasOpenContradiction, openContradictionIds }) {
  const existingFlags = parseFlags(existing?.risk_flags);
  if (existingFlags.includes('manual_override')) {
    // A pin overrides confidence/compliance judgment, NOT live exceptions:
    let flags = existingFlags;
    // ...a stale generation_stub never outlives real content (a red-pinned
    // stub must become approvable once a retry succeeds)...
    if (!(content || '').includes('*Pending AI generation')) {
      flags = flags.filter((f) => f !== 'generation_stub');
    }
    // ...and contradiction identity is recomputed fresh each pass — a NEW
    // open contradiction re-gates a pinned page (exception-based model),
    // while a fully cleared set drops the stale identity flags.
    const ids = [...(openContradictionIds || [])].sort();
    const identityFlags = ids.map((id) => `contradiction:${id}`);
    const newIds = identityFlags.filter((f) => !flags.includes(f));
    if (newIds.length) {
      return {
        tier: 'red',
        flags: [...new Set([...flags, 'open_contradiction', ...identityFlags])],
        reviewStatus: existing.review_status === 'blocked' ? 'blocked' : 'pending_review',
      };
    }
    if (!ids.length) {
      flags = flags.filter((f) => f !== 'open_contradiction' && !f.startsWith('contradiction:'));
    }
    return {
      tier: existing.review_tier,
      flags,
      reviewStatus: existing.review_status,
    };
  }
  const { tier, flags } = classifyReviewTier({ confidence, content, hasOpenContradiction, openContradictionIds });
  let reviewStatus = 'auto';
  if (tier === 'red') {
    // Sticky while no UNAPPROVED risk appears: a subset of the approved flag
    // set means risks only shrank (e.g. one of two contradictions resolved) —
    // re-review is needed only when a new reason arrives, not when an
    // already-reviewed one goes away.
    const approvedFlags = new Set(parseFlags(existing?.risk_flags));
    const stickyApproval = existing?.review_status === 'approved' && flags.every((f) => approvedFlags.has(f));
    reviewStatus = stickyApproval ? 'approved' : 'pending_review';
  }
  // Approval never sticks to a placeholder — real content must exist first.
  if (flags.includes('generation_stub') && reviewStatus === 'approved') reviewStatus = 'pending_review';
  if (existing?.review_status === 'blocked') reviewStatus = 'blocked';
  return { tier, flags, reviewStatus };
}

// Contradiction identities already recorded in a page's risk flags — the
// fail-closed fallback when the live lookup is unavailable.
function storedContradictionIds(existing) {
  return parseFlags(existing?.risk_flags)
    .filter((f) => typeof f === 'string' && f.startsWith('contradiction:'))
    .map((f) => f.slice('contradiction:'.length));
}

async function getOpenContradictionIdsFor(entryId, existing = null) {
  if (!entryId) return [];
  try {
    const rows = await db('knowledge_contradictions')
      .where({ wiki_entry_id: entryId })
      .whereNotIn('status', ['resolved', 'dismissed'])
      .select('id');
    return rows.map((r) => r.id);
  } catch (err) {
    // Fail CLOSED: an unavailable lookup must not clear an existing gate and
    // silently trust the page. Fall back to the identities already recorded
    // in the page's risk flags — a genuinely absent knowledge_contradictions
    // table yields no stored ids (correctly []), while a transient query
    // failure preserves the current contradiction gate untouched.
    logger.error(`[agronomic-wiki] open-contradiction lookup failed for entry ${entryId}: ${err.message}`);
    return storedContradictionIds(existing);
  }
}

// The wiki page is the source of truth for trust, but syncToClaudeopedia
// mirrors pages into knowledge_base rows that EVERY KB reader (search,
// assistant search, wiki Q&A) serves by status alone. Flip the mirrored
// copy's status whenever the source page's trusted-ness changes, so the
// shared KB layer inherits the gate without per-reader predicates.
async function syncKbCopyTrust(entryId, trusted) {
  if (!entryId) return;
  try {
    // Both gates: `status` (bridge/search readers) AND the `active` boolean
    // (wiki-qa query/search/list/lookup filter on active alone).
    await db('knowledge_base')
      .where({ wiki_entry_id: entryId, source: 'wiki-sync' })
      .update({ status: trusted ? 'active' : 'flagged', active: trusted, updated_at: new Date() });
  } catch (err) {
    // Only an absent knowledge_base table (42P01, fresh install) is benign.
    if (err?.code === '42P01') return;
    // A GATING update gets one immediate retry — by this point the source
    // page is already written untrusted, so every transient failure here
    // means a stale active mirror until some later resync.
    if (!trusted) {
      try {
        await db('knowledge_base')
          .where({ wiki_entry_id: entryId, source: 'wiki-sync' })
          .update({ status: 'flagged', active: false, updated_at: new Date() });
        logger.warn(`[agronomic-wiki] KB mirror gating for entry ${entryId} succeeded on retry`);
        return;
      } catch (retryErr) {
        err = retryErr;
      }
    }
    logger.error(`[agronomic-wiki] KB mirror trust sync failed for entry ${entryId} (trusted=${trusted}): ${err.message}`);
    // A failed GATING update leaves a stale active mirror agent-visible —
    // that must surface to the caller, not read as success. A failed
    // re-trust merely keeps the mirror flagged (conservative), so log only.
    if (!trusted) throw err;
  }
}

// Recompute a page's review gate from the CURRENT open-contradiction state
// and align its KB mirror. Called by the contradiction detectors right after
// inserting a new knowledge_contradictions row (trusted reads gate on the
// page's cached review_status, so an already-generated page must be flipped
// at insert time, not at its next refresh) AND by the contradiction
// resolve/dismiss route (clearing the last blocker must un-gate the page
// without waiting for a future regeneration). Pins, blocks, and sticky
// approval are honored by the shared resolver; per-id contradiction flags
// mean a genuinely NEW contradiction changes the flag set, so a stale
// approval never absorbs it.
async function recomputeEntryReviewGate(entryId, { assumeOpenIds = [] } = {}) {
  if (!entryId) return;
  try {
    const existing = await db('knowledge_entries').where({ id: entryId }).first();
    if (!existing) return;
    // assumeOpenIds: contradiction ids the caller KNOWS are open (it just
    // inserted them). The union guards the first-contradiction case — with
    // nothing recorded in risk_flags yet, a transient lookup failure would
    // otherwise resolve to "no blockers" and leave the page trusted.
    const openContradictionIds = [...new Set([
      ...(await getOpenContradictionIdsFor(entryId, existing)),
      ...assumeOpenIds.filter((id) => id != null),
    ])];
    const review = resolveReviewFields(existing, {
      confidence: existing.confidence,
      content: existing.content,
      openContradictionIds,
    });
    if (
      review.reviewStatus !== existing.review_status ||
      review.tier !== existing.review_tier ||
      !sameFlagSets(existing.risk_flags, review.flags)
    ) {
      await db('knowledge_entries').where({ id: entryId }).update({
        review_tier: review.tier,
        review_status: review.reviewStatus,
        risk_flags: JSON.stringify(review.flags),
        updated_at: new Date(),
      });
    }
    await syncKbCopyTrust(entryId, TRUSTED_STATUSES.includes(review.reviewStatus));
  } catch (err) {
    // Rethrow: detector callers just inserted the contradiction row, so
    // dedup means THIS was the only recompute that would ever run for it —
    // a swallowed failure would leave the page trusted until an unrelated
    // regeneration. Callers surface it (detector outer catches, route 500).
    logger.error(`[agronomic-wiki] recomputeEntryReviewGate failed for entry ${entryId}: ${err.message}`);
    throw err;
  }
}

async function logUpdate(action, entrySlug, description, opts = {}) {
  try {
    await db('knowledge_update_log').insert({
      action,
      entry_slug: entrySlug,
      description,
      trigger_type: opts.triggerType || null,
      trigger_id: opts.triggerId || null,
      model_used: opts.model || null,
      tokens_used: opts.tokens || null,
    });
  } catch (err) {
    logger.error(`[agronomic-wiki] Failed to log update: ${err.message}`);
  }
}

// Treatment-day weather onto an outcome row (single reading, not a window
// average — the column names predate this writer; rainfall is the station's
// 7-day accumulation). Prefer the post-assessment's persisted FAWN snapshot
// (no network); fall back to a current fetch, which approximates application
// conditions since the link runs on treatment day. Enrichment only — never
// blocks or fails the link; a transient failure logs and leaves the weather
// columns null for the early-return retry path to pick up (codex P2 r4).
async function backfillOutcomeWeather(outcome, post, treatmentDate, applicationMoment) {
  try {
    const { etCalendarDayOf, etDateString, parseETDateTime } = require('../utils/datetime-et');
    // The post-assessment's snapshot only represents application-day
    // conditions when the assessment happened ON the treatment day —
    // the legacy pairing accepts assessments up to 60 days later. And
    // even a same-day assessment can carry a STALE snapshot:
    // attachWeather persists fawn-weather's cached _lastSnapshot on
    // fetch failure, with no age limit. So the snapshot's own recorded
    // moment (observation_time when present, else fetch timestamp)
    // must ALSO land on the treatment day; missing or unparseable
    // snapshot metadata fails closed.
    // Shared freshness bound (±6h around the APPLICATION moment, not
    // processing time): both the persisted snapshot and the getCurrent()
    // fallback can carry fawn-weather's age-unlimited cached _lastSnapshot,
    // and even a same-ET-day snapshot from just after midnight can be 20+
    // hours from the application. Anchoring to Date.now() had it both ways
    // wrong: the hourly sweep could stamp an 11 PM observation onto a
    // morning application (same-day check passes, observation is "fresh"
    // relative to the sweep tick), and a link processed 6+ hours after
    // completion rejected a snapshot recorded AT application time. The
    // anchor is service_records.created_at — the record is created when
    // the visit is completed in the field. No parseable anchor fails
    // closed (the row ages out rather than guessing at conditions); the
    // absolute window also bounds clock-skewed future observation_times.
    const FRESH_MS = 6 * 60 * 60 * 1000;
    const parseMoment = (value) => {
      if (value == null) return null;
      // parseETDateTime's naive-as-ET handling only recognizes the T form;
      // a space-separated naive timestamp (station payloads pass through
      // unnormalized) would fall to new Date() and parse as UTC/local —
      // a 4–5h shift that corrupts both the day gate and the ±6h window.
      const normalized = String(value).trim()
        .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)$/, '$1T$2');
      const parsed = parseETDateTime(normalized);
      const ms = parsed?.getTime?.();
      return Number.isFinite(ms) ? parsed : null;
    };
    const anchorMs = (() => {
      if (applicationMoment instanceof Date && Number.isFinite(applicationMoment.getTime())) {
        return applicationMoment.getTime();
      }
      const parsed = parseMoment(applicationMoment);
      return parsed ? parsed.getTime() : null;
    })();
    if (anchorMs === null) return false;
    const withinFreshWindow = (parsed) => Math.abs(parsed.getTime() - anchorMs) < FRESH_MS;
    const postIsTreatmentDay = etCalendarDayOf(post.service_date) === etCalendarDayOf(treatmentDate);
    let snapshotUsable = false;
    if (postIsTreatmentDay && post.fawn_snapshot) {
      try {
        const snap = typeof post.fawn_snapshot === 'string' ? JSON.parse(post.fawn_snapshot) : post.fawn_snapshot;
        const parsed = parseMoment(snap?.observation_time ?? snap?.timestamp);
        snapshotUsable = parsed !== null
          && etDateString(parsed) === etCalendarDayOf(treatmentDate)
          && withinFreshWindow(parsed);
      } catch { /* unparseable snapshot fails closed */ }
    }
    let weather = snapshotUsable
      && (post.fawn_temp_f != null || post.fawn_humidity_pct != null || post.fawn_rainfall_7d != null)
      ? { temp_f: post.fawn_temp_f, humidity_pct: post.fawn_humidity_pct, rainfall_in: post.fawn_rainfall_7d }
      : null;
    // Current-conditions fallback ONLY when the treatment is actually
    // today (ET): a late confirm or resumed completion can link a
    // historical treatment, and stamping today's weather onto it would
    // permanently misattribute the application conditions.
    // etCalendarDayOf, not etDateString: service_date is a pg DATE
    // materialized at UTC midnight — the ET wall clock would shift it
    // to the previous day and the same-day check would never pass.
    // Runs for a PARTIAL snapshot too — a fresh snapshot carrying only
    // one sensor would otherwise satisfy the truthy check, skip this
    // merge, and COALESCE the same nulls every hour until ET midnight
    // closes the window and the gaps go permanent.
    const weatherIncomplete = !weather
      || weather.temp_f == null || weather.humidity_pct == null || weather.rainfall_in == null;
    if (weatherIncomplete && etCalendarDayOf(treatmentDate) === etDateString()) {
      const coordinates = await resolvePropertyCoordinates(post.customer_id, post.property_id);
      const fawn = coordinates ? await require('./fawn-weather').getCurrent(coordinates) : null;
      // Same ≤6h bound as the persisted-snapshot path above. The
      // STATION's observation_time is authoritative when present
      // (naive strings are ET wall-clock — parseETDateTime handles
      // that); fetch-time `timestamp` is only a cache-age fallback.
      // Present-but-unparseable observation_time fails closed.
      const freshMoment = (value) => {
        if (value == null) return null;
        const parsed = parseMoment(value);
        return parsed !== null ? withinFreshWindow(parsed) : false;
      };
      const obsFresh = freshMoment(fawn?.observation_time);
      const fresh = obsFresh !== null ? obsFresh : freshMoment(fawn?.timestamp) === true;
      if (fawn && fawn.station !== 'unavailable' && fresh) {
        // Merge into the snapshot's gaps only — the persisted snapshot
        // stays authoritative for fields it actually carried.
        weather = {
          temp_f: weather?.temp_f ?? fawn.temp_f,
          humidity_pct: weather?.humidity_pct ?? fawn.humidity_pct,
          rainfall_in: weather?.rainfall_in ?? fawn.rainfall_in,
        };
      }
    }
    if (weather) {
      // COALESCE: a partial snapshot must never null out a field a prior
      // enrichment already populated — only fill what is missing.
      await db('treatment_outcomes').where({ id: outcome.id }).update({
        avg_temperature: db.raw('COALESCE(avg_temperature, ?)', [weather.temp_f ?? null]),
        avg_humidity: db.raw('COALESCE(avg_humidity, ?)', [weather.humidity_pct ?? null]),
        total_rainfall: db.raw('COALESCE(total_rainfall, ?)', [weather.rainfall_in ?? null]),
      });
      return true;
    }
    return false;
  } catch (err) {
    // 'error' is distinguishable from an ordinary no-fresh-data false —
    // the sweep aggregates these so a FAWN/update outage reaches
    // job_health instead of recording a healthy run.
    logger.warn(`[agronomic-wiki] outcome ${outcome.id} weather backfill failed: ${err.message}`);
    return 'error';
  }
}

// ══════════════════════════════════════════════════════════════
// CORE METHODS
// ══════════════════════════════════════════════════════════════

const AgronomicWiki = {

  // ────────────────────────────────────────────────────────────
  // linkTreatmentOutcome — called after an assessment is confirmed
  // ────────────────────────────────────────────────────────────
  async linkTreatmentOutcome(serviceRecordId) {
    try {
      if (!serviceRecordId) {
        logger.warn('[agronomic-wiki] linkTreatmentOutcome called without serviceRecordId');
        return null;
      }

      // Already linked?
      const existing = await db('treatment_outcomes')
        .where({ service_record_id: serviceRecordId })
        .first();
      if (existing) {
        logger.info(`[agronomic-wiki] treatment_outcome already exists for service_record ${serviceRecordId}`);
        // Weather enrichment is fire-and-forget below, so a transient FAWN
        // fetch or update failure would otherwise be abandoned permanently —
        // nothing else writes these columns. Retry when the existing row
        // still has no weather at all (codex P2 r4); the helper's same-day
        // freshness gates still decide whether any value is usable, so a
        // late retry fails closed rather than stamping wrong-day conditions.
        if (existing.avg_temperature == null && existing.avg_humidity == null && existing.total_rainfall == null) {
          setImmediate(async () => {
            try {
              const existingPost = existing.post_assessment_id
                ? await db('lawn_assessments').where({ id: existing.post_assessment_id }).first()
                : null;
              // Anchor = the service record's completion moment; a missing
              // record fails the backfill closed via the null anchor.
              const existingSr = existingPost
                ? await db('service_records').where({ id: serviceRecordId }).first()
                : null;
              if (existingPost) {
                await backfillOutcomeWeather(existing, existingPost, existing.treatment_date, existingSr?.created_at);
              }
            } catch (err) {
              logger.warn(`[agronomic-wiki] outcome ${existing.id} weather retry failed: ${err.message}`);
            }
          });
        }
        return existing;
      }

      // 1. Find the service record (the treatment)
      const sr = await db('service_records').where({ id: serviceRecordId }).first();
      if (!sr) {
        logger.warn(`[agronomic-wiki] service_record ${serviceRecordId} not found`);
        return null;
      }

      const customerId = sr.customer_id;
      const treatmentDate = sr.service_date;

      // 2. Find the post-assessment. Prefer the assessment explicitly
      // captured for this scheduled service/record, then fall back to
      // the legacy date-based pairing.
      let postAssessment = null;
      if (sr.scheduled_service_id) {
        postAssessment = await db('lawn_assessments')
          .where({
            customer_id: customerId,
            confirmed_by_tech: true,
            service_id: sr.scheduled_service_id,
          })
          .orderByRaw('confirmed_at DESC NULLS LAST')
          .orderBy('created_at', 'desc')
          .first();
      }
      if (!postAssessment) {
        const postWindowEnd = daysFrom(treatmentDate, POST_ASSESSMENT_MAX_DAYS);
        postAssessment = await db('lawn_assessments')
          .where({ customer_id: customerId, confirmed_by_tech: true })
          .where(function () {
            this.where({ service_record_id: serviceRecordId })
              .orWhere(function () {
                this.where('service_date', '>=', treatmentDate)
                  .andWhere('service_date', '<=', postWindowEnd);
              });
          })
          .orderByRaw('CASE WHEN service_record_id = ? THEN 0 ELSE 1 END', [serviceRecordId])
          .orderBy('service_date', 'asc')
          .first();
      }

      if (!postAssessment) {
        logger.info(`[agronomic-wiki] No post-assessment found for service_record ${serviceRecordId}`);
        return null;
      }

      // 3. Find the pre-assessment — last confirmed assessment BEFORE the
      // treatment, bounded so an unrelated assessment from a prior program
      // year can't produce a bogus delta. Score scale (GATE_LAWN_SCORE_SCALE_V2):
      // only a row on the post-assessment's own scale compares; with none, the
      // outcome keeps its comparison fields unset. The key is absent until the
      // score_scale migration has run, and then nothing is filtered.
      const preQuery = db('lawn_assessments')
        .where({ customer_id: customerId, confirmed_by_tech: true })
        .where('service_date', '<', treatmentDate)
        .where('service_date', '>=', daysFrom(treatmentDate, -PRE_ASSESSMENT_MAX_AGE_DAYS));
      if (Object.prototype.hasOwnProperty.call(postAssessment, 'score_scale')) {
        preQuery.whereRaw('COALESCE(score_scale, 1) = ?', [Number(postAssessment.score_scale) === 2 ? 2 : 1]);
      }
      const preAssessment = await preQuery.orderBy('service_date', 'desc').first();

      // 4. Gather products applied
      let productsApplied = [];
      try {
        const products = await db('service_products')
          .where({ service_record_id: serviceRecordId });
        productsApplied = products.map((p) => ({
          name: p.product_name,
          rate: p.application_rate,
          unit: p.rate_unit,
          method: p.application_method || null,
          area: p.application_area || null,
        }));
      } catch { /* service_products table may not exist */ }

      // 5. Gather property context. Grass type / track / sun / irrigation
      // live on customer_turf_profiles, not customers.
      const customer = await db('customers').where({ id: customerId }).first();
      const grassContext = await loadCustomerGrassContext(customerId);

      // treatment_outcomes.irrigation_system is a boolean ("has an automatic
      // irrigation system"); the turf-profile source is a 4-value enum.
      const irrigationHasSystem = irrigationTypeHasSystem(grassContext.irrigationSystem);

      // 6. Calculate deltas
      const pre = preAssessment || {};
      const post = postAssessment;
      const delta = (field) => {
        const preVal = pre[field];
        const postVal = post[field];
        if (preVal != null && postVal != null) return postVal - preVal;
        return null;
      };

      const daysBetween = preAssessment
        ? Math.round((new Date(post.service_date) - new Date(pre.service_date)) / (1000 * 60 * 60 * 24))
        : null;

      const month = new Date(treatmentDate).getMonth() + 1;

      // 7. Insert treatment_outcome
      const [outcome] = await db('treatment_outcomes').insert({
        customer_id: customerId,
        service_record_id: serviceRecordId,
        treatment_date: treatmentDate,
        service_type: sr.service_type || null,
        grass_track: grassContext.trackKey || null,
        visit_number: sr.visit_number || null,
        products_applied: JSON.stringify(productsApplied),

        pre_assessment_id: preAssessment?.id || null,
        pre_assessment_date: preAssessment?.service_date || null,
        pre_turf_density: pre.turf_density ?? null,
        pre_weed_suppression: pre.weed_suppression ?? null,
        pre_color_health: pre.color_health ?? null,
        pre_fungus_control: pre.fungus_control ?? null,
        pre_thatch_level: pre.thatch_level ?? null,

        post_assessment_id: post.id,
        post_assessment_date: post.service_date,
        post_turf_density: post.turf_density,
        post_weed_suppression: post.weed_suppression,
        post_color_health: post.color_health,
        post_fungus_control: post.fungus_control,
        post_thatch_level: post.thatch_level,

        delta_turf_density: delta('turf_density'),
        delta_weed_suppression: delta('weed_suppression'),
        delta_color_health: delta('color_health'),
        delta_fungus_control: delta('fungus_control'),
        delta_thatch_level: delta('thatch_level'),

        days_between_assessments: daysBetween,
        season: getSeason(month),

        grass_type: grassContext.grassType || null,
        property_sqft: grassContext.propertySqft || null,
        sun_exposure: grassContext.sunExposure || null,
        // No canonical source for near-water yet (not on turf profile).
        near_water: null,
        irrigation_system: irrigationHasSystem,

        satisfaction_rating: null,
      }).returning('*');

      await logUpdate('ingest', null, `Linked treatment outcome for service_record ${serviceRecordId}`, {
        triggerType: 'assessment_confirmed',
        triggerId: serviceRecordId,
      });

      // 8. Queue weather backfill (fire-and-forget so we don't block confirm —
      // FAWN's external fetch has a 3.5s timeout). AI wiki page updates retired 2026-11-29.
      setImmediate(async () => {
        await backfillOutcomeWeather(outcome, post, treatmentDate, sr.created_at);
      });

      logger.info(`[agronomic-wiki] Created treatment_outcome ${outcome.id} for customer ${customerId}`);
      return outcome;

    } catch (err) {
      logger.error(`[agronomic-wiki] linkTreatmentOutcome failed: ${err.message}`);
      return null;
    }
  },

  // ────────────────────────────────────────────────────────────
  // sweepMissingOutcomeWeather — hourly retry for weather enrichment.
  // The confirm-time enrichment is fire-and-forget and its only callers
  // (assessment confirm, Complete Service) link each service record ONCE —
  // a transient FAWN or update failure on that first attempt has no later
  // trigger, so nothing would ever write avg_temperature/avg_humidity/
  // total_rainfall (codex P2 r5). Sweep recent outcomes still missing ALL
  // weather fields and re-run the backfill; its same-day/≤6h freshness
  // gates fail closed, so rows past the window simply age out instead of
  // getting wrong-day conditions stamped.
  // ────────────────────────────────────────────────────────────
  // limit is a runaway ceiling far above a real day's visit volume, not a
  // page: the eligible window is a single ET day, so the whole set fits in
  // one pass and permanently-unenrichable rows (deleted assessment,
  // unusable snapshot) can never crowd retryable ones out of the batch.
  async sweepMissingOutcomeWeather({ limit = 200 } = {}) {
    const stats = { checked: 0, enriched: 0 };
    try {
      // Enrichment can only succeed on the treatment's own ET day — bound
      // the scan to yesterday's ET calendar date. treatment_date is a pg
      // DATE, so compare against an ET date string, not an instant: a UTC
      // instant cutoff lands after ET midnight in the evening and would
      // skip every current-day outcome after 8 PM ET. Over-selecting is
      // safe because the backfill's gates fail closed.
      const { etDateString: etDay, addETDays: addDays } = require('../utils/datetime-et');
      // ANY missing field qualifies — an all-null predicate would never
      // revisit a partially-enriched row, leaving a transiently missing
      // humidity/rainfall reading absent forever. COALESCE in the
      // backfill keeps already-populated values.
      const rows = await db('treatment_outcomes')
        .where(function anyWeatherMissing() {
          this.whereNull('avg_temperature')
            .orWhereNull('avg_humidity')
            .orWhereNull('total_rainfall');
        })
        .whereNotNull('post_assessment_id')
        .where('treatment_date', '>=', etDay(addDays(new Date(), -1)))
        .orderBy('treatment_date', 'desc')
        .limit(limit);
      let rowErrors = 0;
      for (const row of rows) {
        stats.checked++;
        const post = await db('lawn_assessments').where({ id: row.post_assessment_id }).first();
        if (!post) continue;
        // Anchor freshness to the visit's completion moment — without it
        // the late-evening sweep tick would stamp current conditions onto
        // a morning application (the same-day gate alone can't tell).
        const sr = row.service_record_id
          ? await db('service_records').where({ id: row.service_record_id }).first()
          : null;
        const outcome = await backfillOutcomeWeather(row, post, row.treatment_date, sr?.created_at);
        if (outcome === true) stats.enriched++;
        else if (outcome === 'error') rowErrors++;
      }
      // Per-row failures must reach job_health (the scheduler leg throws
      // on stats.error) — ordinary freshness misses stay non-errors.
      if (rowErrors) return { ...stats, error: `${rowErrors} row(s) failed enrichment` };
      return stats;
    } catch (err) {
      logger.error(`[agronomic-wiki] weather backfill sweep failed: ${err.message}`);
      return { ...stats, error: err.message };
    }
  },

  // ────────────────────────────────────────────────────────────
  // searchWiki — full-text search across wiki pages
  // ────────────────────────────────────────────────────────────
  async searchWiki(query, options = {}) {
    if (!query || !query.trim()) return [];
    const term = `%${query.trim().toLowerCase()}%`;
    let q = db('knowledge_entries')
      .where(function () {
        this.where('title', 'ilike', term)
          .orWhere('content', 'ilike', term)
          .orWhere('summary', 'ilike', term)
          .orWhereRaw("tags::text ILIKE ?", [term]);
      });
    // Agent-facing callers pass trustedOnly — red pages awaiting review (or
    // human-blocked) never feed an agent.
    if (options.trustedOnly) {
      q = q.whereIn('review_status', TRUSTED_STATUSES);
    }
    return q
      .orderByRaw("CASE WHEN title ILIKE ? THEN 0 WHEN summary ILIKE ? THEN 1 ELSE 2 END", [term, term])
      .orderBy('data_point_count', 'desc')
      .limit(30)
      .select('id', 'slug', 'category', 'title', 'summary', 'data_point_count', 'confidence', 'tags', 'last_data_update', 'stale_flag', 'review_tier', 'review_status', 'risk_flags');
  },

  // ────────────────────────────────────────────────────────────
  // getPage — get a single page by slug
  // ────────────────────────────────────────────────────────────
  async getPage(slug) {
    return db('knowledge_entries').where({ slug }).first();
  },

  // ────────────────────────────────────────────────────────────
  // listPages — list pages filtered by category
  // ────────────────────────────────────────────────────────────
  async listPages(category, options = {}) {
    let query = db('knowledge_entries')
      .select('id', 'slug', 'category', 'title', 'summary', 'data_point_count', 'confidence', 'tags', 'last_data_update', 'stale_flag', 'created_at', 'updated_at', 'review_tier', 'review_status', 'risk_flags', 'last_human_review', 'reviewed_by');

    if (category) {
      query = query.where({ category });
    }

    if (options.staleOnly) {
      query = query.where({ stale_flag: true });
    }

    const orderBy = options.orderBy || 'updated_at';
    const orderDir = options.orderDir || 'desc';
    query = query.orderBy(orderBy, orderDir);

    const limit = Math.min(options.limit || 100, 500);
    const offset = options.offset || 0;
    query = query.limit(limit).offset(offset);

    return query;
  },

  // ────────────────────────────────────────────────────────────
  // getStats — dashboard stats
  // ────────────────────────────────────────────────────────────
  async getStats() {
    const [totalRow] = await db('knowledge_entries').count('id as count');
    const total = parseInt(totalRow.count) || 0;

    const confidenceDist = await db('knowledge_entries')
      .select('confidence')
      .count('id as count')
      .groupBy('confidence');

    const [staleRow] = await db('knowledge_entries').where({ stale_flag: true }).count('id as count');
    const staleCount = parseInt(staleRow.count) || 0;

    const [outcomeRow] = await db('treatment_outcomes').count('id as count');
    const totalOutcomes = parseInt(outcomeRow.count) || 0;

    const categoryDist = await db('knowledge_entries')
      .select('category')
      .count('id as count')
      .groupBy('category');

    return {
      totalPages: total,
      totalOutcomes,
      staleCount,
      confidenceDistribution: confidenceDist.reduce((acc, r) => {
        acc[r.confidence] = parseInt(r.count);
        return acc;
      }, {}),
      categoryDistribution: categoryDist.reduce((acc, r) => {
        acc[r.category] = parseInt(r.count);
        return acc;
      }, {}),
    };
  },

  // ────────────────────────────────────────────────────────────
  // getLog — recent update log
  // ────────────────────────────────────────────────────────────
  async getLog(limit = 50) {
    return db('knowledge_update_log')
      .orderBy('created_at', 'desc')
      .limit(Math.min(limit, 200));
  },

  // Retired 2026-11-29 (lawn wiki AI rewrites removed); kept as a no-op
  // for callers like vision-delta.js.
  async markOutcomePagesStale() {
    return 0;
  },

  // ────────────────────────────────────────────────────────────
  // getReviewQueue — the exception surface: what actually needs judgment.
  // ────────────────────────────────────────────────────────────
  async getReviewQueue() {
    const select = ['id', 'slug', 'category', 'title', 'summary', 'data_point_count', 'confidence', 'review_tier', 'review_status', 'risk_flags', 'last_human_review', 'reviewed_by', 'human_notes', 'updated_at'];
    const pending = await db('knowledge_entries')
      .where({ review_status: 'pending_review' })
      .orderBy('updated_at', 'desc')
      .select(select);
    const blocked = await db('knowledge_entries')
      .where({ review_status: 'blocked' })
      .orderBy('updated_at', 'desc')
      .select(select);
    // Yellow pages updated in the last 7 days — the optional-review digest set
    const recentYellow = await db('knowledge_entries')
      .where({ review_tier: 'yellow' })
      .where('updated_at', '>', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
      .orderBy('updated_at', 'desc')
      .limit(50)
      .select(select);
    return { pending, blocked, recentYellow };
  },

  // ────────────────────────────────────────────────────────────
  // reviewPage — human judgment on a red page: approve or block.
  // ────────────────────────────────────────────────────────────
  async reviewPage(slug, { action, notes = null, reviewedBy = 'admin' } = {}) {
    if (!['approve', 'block'].includes(action)) {
      throw new Error(`Unsupported review action: ${action}`);
    }
    const page = await db('knowledge_entries').where({ slug }).first();
    if (!page) return null;

    // A placeholder has nothing a human can meaningfully approve, and
    // 'approved' would make the mirror agent-visible with stub text —
    // reject instead of parking, so the queue shows WHY it can't clear.
    if (
      action === 'approve' &&
      ((page.content || '').includes('*Pending AI generation') || parseFlags(page.risk_flags).includes('generation_stub'))
    ) {
      const err = new Error('Cannot approve a page whose content is still pending AI generation — retry generation first');
      err.isOperational = true;
      err.statusCode = 409;
      throw err;
    }

    const reviewStatus = action === 'approve' ? 'approved' : 'blocked';
    const [updated] = await db('knowledge_entries')
      .where({ id: page.id })
      .update({
        review_status: reviewStatus,
        last_human_review: new Date(),
        reviewed_by: reviewedBy,
        human_notes: notes || page.human_notes || null,
        updated_at: new Date(),
      })
      .returning('*');

    await syncKbCopyTrust(page.id, reviewStatus === 'approved');

    await logUpdate('review', slug, `${action === 'approve' ? 'Approved' : 'Blocked'} by ${reviewedBy}${notes ? ` — ${String(notes).substring(0, 200)}` : ''}`, {
      triggerType: 'human_review',
    });
    return updated;
  },

  // ────────────────────────────────────────────────────────────
  // setTierOverride — human pins a page's tier; regeneration respects it.
  // ────────────────────────────────────────────────────────────
  async setTierOverride(slug, tier, { reviewedBy = 'admin' } = {}) {
    if (!['green', 'yellow', 'red'].includes(tier)) {
      throw new Error(`Unsupported tier: ${tier}`);
    }
    const page = await db('knowledge_entries').where({ slug }).first();
    if (!page) return null;

    // Same boundary as reviewPage approve: a green/yellow pin would set
    // review_status 'auto' and re-trust the KB mirror with placeholder
    // text. Pinning red (keep it gated) remains allowed.
    if (
      tier !== 'red' &&
      ((page.content || '').includes('*Pending AI generation') || parseFlags(page.risk_flags).includes('generation_stub'))
    ) {
      const err = new Error('Cannot pin a green/yellow tier on a page whose content is still pending AI generation — retry generation first');
      err.isOperational = true;
      err.statusCode = 409;
      throw err;
    }
    // Pins override classifier judgment, never LIVE exceptions: a green or
    // yellow pin while contradictions are open would trust the page AND
    // freeze the same identities into the pinned flags, so later recomputes
    // would see nothing new. (Lookup fails closed via stored identities.)
    if (tier !== 'red') {
      const openIds = await getOpenContradictionIdsFor(page.id, page);
      if (openIds.length) {
        const err = new Error('Cannot pin a green/yellow tier while this page has open contradictions — resolve or dismiss them first');
        err.isOperational = true;
        err.statusCode = 409;
        throw err;
      }
    }

    const flags = [...new Set([...parseFlags(page.risk_flags), 'manual_override'])];
    const [updated] = await db('knowledge_entries')
      .where({ id: page.id })
      .update({
        review_tier: tier,
        review_status: tier === 'red' ? 'pending_review' : 'auto',
        risk_flags: JSON.stringify(flags),
        last_human_review: new Date(),
        reviewed_by: reviewedBy,
        updated_at: new Date(),
      })
      .returning('*');

    await syncKbCopyTrust(page.id, tier !== 'red');

    await logUpdate('review', slug, `Tier pinned to ${tier} by ${reviewedBy}`, { triggerType: 'human_review' });
    return updated;
  },

};

module.exports = AgronomicWiki;

module.exports.TRUSTED_STATUSES = TRUSTED_STATUSES;
module.exports.recomputeEntryReviewGate = recomputeEntryReviewGate;
// Real production export — assessment-analytics' attribution fallback
// imports it (a __private-only export made that destructuring undefined
// and the first fallback call aborted the whole detection pass).
module.exports.escapeLike = escapeLike;
module.exports.trackIdFromPage = trackIdFromPage;

// Exposed for unit tests only.
module.exports.__private = {
  escapeLike,
  classifyReviewTier,
  sameFlagSets,
  backfillOutcomeWeather,
  PRE_ASSESSMENT_MAX_AGE_DAYS,
  POST_ASSESSMENT_MAX_DAYS,
};
