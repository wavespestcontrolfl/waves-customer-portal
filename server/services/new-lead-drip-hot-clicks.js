'use strict';

/**
 * Click-driven hot-lead watcher for new_lead drip emails
 * (owner 2026-11-29 /grill-me Decision 7; 100% DARK behind GATE_NEW_LEAD_DRIP_EXTENDED).
 *
 * Scans non-bot clicks on new_lead drip Quote/Assessment short links where:
 *   - clicked_at >= short_code.created_at + 15 seconds (filters instant mail-scanner prefetches),
 *   - clicked_at <= now - 2 hours (gives the lead 2 hours to finish booking/quoting on their own),
 *   - clicked_at >= now - 7 days,
 *   - not already claimed in new_lead_drip_hot_clicks.
 *
 * For each still-eligible lead (passes newLeadDripStop with zero stop and no recent 72h hot-click claim):
 *   1. Atomically claims the short_code_id in new_lead_drip_hot_clicks,
 *   2. Raises one deduped Leads bell (never dedupeOpenOnly),
 *   3. Pulls active enrollment.next_send_at to LEAST(next_send_at, clicked_at + 24h) and stamps
 *      metadata.hot_click so the next step delivers the short "Need a hand finishing?" email.
 */

const db = require('../models/db');
const logger = require('./logger');
const { newLeadDripExtendedLive } = require('../config/feature-gates');
const { newLeadDripStop } = require('./new-lead-drip-stops');
const {
  DRIP_CTA_KIND,
  DRIP_QUOTE_PURPOSE,
  DRIP_ASSESSMENT_PURPOSE,
} = require('./new-lead-drip-tracks');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { fitAction } = require('./admin-alert-names');

const SCANNER_MIN_DELAY_SECONDS = 15;
const HOT_CLICK_WAIT_MS = 2 * 3600 * 1000;
const HOT_CLICK_LOOKBACK_MS = 7 * 24 * 3600 * 1000;
const HOT_CLICK_NUDGE_DELAY_MS = 24 * 3600 * 1000;
const LEAD_DEDUPE_WINDOW_MS = 72 * 3600 * 1000;
const BATCH_LIMIT = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validUuidOrNull(value) {
  const s = String(value || '').trim();
  return UUID_RE.test(s) ? s : null;
}

function ctaKindFromPurpose(purpose) {
  return purpose === DRIP_ASSESSMENT_PURPOSE ? 'assessment' : 'quote';
}

function leadDisplayName(lead, enrollment) {
  const first = String(lead?.first_name || enrollment?.first_name || '').trim();
  const last = String(lead?.last_name || enrollment?.last_name || '').trim();
  const lastInit = last ? `${last[0]}.` : '';
  return [first, lastInit].filter(Boolean).join(' ') || 'a lead';
}

async function fetchUnclaimedClickCandidates(conn, now) {
  const olderThan = new Date(now.getTime() - HOT_CLICK_WAIT_MS);
  const newerThan = new Date(now.getTime() - HOT_CLICK_LOOKBACK_MS);
  return conn('short_code_clicks as scc')
    .join('short_codes as sc', 'sc.id', 'scc.short_code_id')
    .where('sc.kind', DRIP_CTA_KIND)
    .whereIn('sc.purpose', [DRIP_QUOTE_PURPOSE, DRIP_ASSESSMENT_PURPOSE])
    .where('scc.is_bot', false)
    .whereRaw(`scc.clicked_at >= sc.created_at + interval '${SCANNER_MIN_DELAY_SECONDS} seconds'`)
    .where('scc.clicked_at', '<=', olderThan)
    .where('scc.clicked_at', '>=', newerThan)
    .whereNotNull('sc.message_ref')
    .whereRaw("sc.message_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'")
    .whereNotExists(function alreadyClaimed() {
      this.select(1)
        .from('new_lead_drip_hot_clicks as hc')
        .whereRaw('hc.short_code_id = sc.id');
    })
    .groupBy('sc.id', 'sc.purpose', 'sc.lead_id', 'sc.customer_id', 'sc.entity_type', 'sc.entity_id', 'sc.message_ref')
    .select(
      'sc.id as short_code_id',
      'sc.purpose',
      'sc.lead_id',
      'sc.customer_id',
      conn.raw("CASE WHEN sc.entity_type = 'automation_step_sends' THEN sc.entity_id ELSE NULL END as step_send_id"),
      'sc.message_ref as enrollment_id',
      conn.raw('MIN(scc.clicked_at) as clicked_at'),
    )
    .orderByRaw('MIN(scc.clicked_at) asc')
    .limit(BATCH_LIMIT);
}

async function claimHotClick(conn, row, ctaKind, nudgeAt, now) {
  const inserted = await conn('new_lead_drip_hot_clicks')
    .insert({
      enrollment_id: row.enrollment_id,
      lead_id: validUuidOrNull(row.lead_id),
      customer_id: validUuidOrNull(row.customer_id),
      step_send_id: validUuidOrNull(row.step_send_id),
      short_code_id: row.short_code_id,
      cta_kind: ctaKind,
      clicked_at: row.clicked_at,
      nudge_scheduled_for: nudgeAt,
      created_at: now,
      updated_at: now,
    })
    .onConflict('short_code_id')
    .ignore()
    .returning('*');
  return Array.isArray(inserted) ? inserted[0] || null : inserted || null;
}

async function hasRecentLeadHotClick(conn, { leadId, enrollmentId, now }) {
  const cutoff = new Date(now.getTime() - LEAD_DEDUPE_WINDOW_MS);
  const existing = await conn('new_lead_drip_hot_clicks')
    .where('clicked_at', '>=', cutoff)
    .whereNull('resolved_at')
    .where((q) => {
      if (leadId) q.orWhere('lead_id', leadId);
      q.orWhere('enrollment_id', enrollmentId);
    })
    .first('id');
  return !!existing;
}

async function scheduleHotClickNudge(conn, { enrollment, claimId, ctaKind, clickedAt, nudgeAt, now }) {
  if (enrollment.status !== 'active') return false;
  const hotMeta = {
    hot_click: {
      id: claimId,
      cta_kind: ctaKind,
      clicked_at: new Date(clickedAt).toISOString(),
      nudge_sent_at: null,
    },
  };
  await conn('automation_enrollments')
    .where({ id: enrollment.id, status: 'active' })
    .update({
      next_send_at: conn.raw('LEAST(COALESCE(next_send_at, ?), ?)', [nudgeAt, nudgeAt]),
      metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(hotMeta)]),
      updated_at: now,
    });
  return true;
}

async function raiseHotClickBell({ claim, lead, enrollment, ctaKind }) {
  const name = leadDisplayName(lead, enrollment);
  const what = ctaKind === 'assessment' ? 'Waves Assessment booking' : 'quote pricing';
  const link = claim.lead_id
    ? `/admin/pipeline?tab=leads&leadsTab=followup&lead=${encodeURIComponent(claim.lead_id)}`
    : '/admin/pipeline?tab=leads&leadsTab=followup';
  const spec = {
    area: 'Leads',
    action: fitAction('Leads', name, [(who) => `follow up with ${who}`, (who) => `call ${who}`]),
    why: `Clicked ${what} link in follow-up email 2+ hours ago without finishing.`,
    severity: 'needs-you',
    link,
    subject: claim.lead_id
      ? { type: 'lead', id: String(claim.lead_id) }
      : { type: 'enrollment', id: String(claim.enrollment_id) },
    doneWhen: 'lead_contacted',
    who: 'person',
    contact: true,
  };
  await raiseAdminAlert('lead', spec, {
    bell: true,
    dedupeKey: `new-lead-drip-hot-click:${claim.id}`,
    metadata: {
      leadId: claim.lead_id || null,
      enrollmentId: claim.enrollment_id,
      hotClickId: claim.id,
      ctaKind,
    },
  });
}

async function handleCandidate(conn, row, now) {
  const enrollmentId = validUuidOrNull(row.enrollment_id);
  if (!enrollmentId) return 'invalid_enrollment';
  const enrollment = await conn('automation_enrollments')
    .where({ id: enrollmentId, template_key: 'new_lead' })
    .first();
  if (!enrollment) return 'missing_enrollment';

  const stop = await newLeadDripStop(enrollment, enrollment.email, { now });
  if (stop && !stop.defer) {
    // Already converted, quoted, booked, answered call, or closed — record resolved so we never rescan.
    await conn('new_lead_drip_hot_clicks')
      .insert({
        enrollment_id: enrollmentId,
        lead_id: validUuidOrNull(row.lead_id),
        customer_id: validUuidOrNull(row.customer_id),
        step_send_id: validUuidOrNull(row.step_send_id),
        short_code_id: row.short_code_id,
        cta_kind: ctaKindFromPurpose(row.purpose),
        clicked_at: row.clicked_at,
        resolved_at: now,
        resolved_reason: stop.cancelReason || 'stopped',
        created_at: now,
        updated_at: now,
      })
      .onConflict('short_code_id')
      .ignore();
    return 'stopped';
  }
  if (stop?.defer && !stop.deferUntil) return 'deferred';
  const breatherFloorMs = stop?.deferUntil ? new Date(stop.deferUntil).getTime() : 0;

  if (await hasRecentLeadHotClick(conn, { leadId: validUuidOrNull(row.lead_id), enrollmentId, now })) {
    await conn('new_lead_drip_hot_clicks')
      .insert({
        enrollment_id: enrollmentId,
        lead_id: validUuidOrNull(row.lead_id),
        customer_id: validUuidOrNull(row.customer_id),
        step_send_id: validUuidOrNull(row.step_send_id),
        short_code_id: row.short_code_id,
        cta_kind: ctaKindFromPurpose(row.purpose),
        clicked_at: row.clicked_at,
        resolved_at: now,
        resolved_reason: 'deduped_72h',
        created_at: now,
        updated_at: now,
      })
      .onConflict('short_code_id')
      .ignore();
    return 'deduped';
  }

  const ctaKind = ctaKindFromPurpose(row.purpose);
  const clickedMs = new Date(row.clicked_at).getTime();
  const nudgeAt = new Date(Math.max(now.getTime(), clickedMs + HOT_CLICK_NUDGE_DELAY_MS, breatherFloorMs));

  const claim = await conn.transaction(async (trx) => {
    const inserted = await claimHotClick(trx, row, ctaKind, nudgeAt, now);
    if (!inserted) return null;
    await scheduleHotClickNudge(trx, {
      enrollment,
      claimId: inserted.id,
      ctaKind,
      clickedAt: row.clicked_at,
      nudgeAt,
      now,
    });
    return inserted;
  });
  if (!claim) return 'already_claimed';

  const lead = claim.lead_id
    ? await conn('leads').where({ id: claim.lead_id }).first('id', 'first_name', 'last_name', 'phone')
    : null;

  try {
    await raiseHotClickBell({ claim, lead, enrollment, ctaKind });
    await conn('new_lead_drip_hot_clicks').where({ id: claim.id }).update({
      alert_raised_at: now,
      updated_at: now,
    });
  } catch (bellErr) {
    logger.warn(`[new-lead-drip-hot-clicks] bell failed for claim ${claim.id}: ${(bellErr && (bellErr.code || bellErr.name)) || 'error'}`);
  }
  return 'claimed';
}

async function retryPendingHotClickBells(conn, now) {
  const since = new Date(now.getTime() - HOT_CLICK_LOOKBACK_MS);
  const pending = await conn('new_lead_drip_hot_clicks')
    .whereNull('resolved_at')
    .whereNull('alert_raised_at')
    .where('created_at', '>=', since)
    .orderBy('created_at', 'asc')
    .limit(BATCH_LIMIT)
    .select('id', 'enrollment_id', 'lead_id', 'cta_kind');
  let retried = 0;
  for (const claim of pending) {
    try {
      const [enrollment, lead] = await Promise.all([
        conn('automation_enrollments').where({ id: claim.enrollment_id }).first(),
        claim.lead_id ? conn('leads').where({ id: claim.lead_id }).first('id', 'first_name', 'last_name', 'phone') : null,
      ]);
      if (enrollment) {
        const stop = await newLeadDripStop(enrollment, enrollment.email, { now });
        if (stop && !stop.defer) {
          await conn('new_lead_drip_hot_clicks').where({ id: claim.id }).update({
            resolved_at: now,
            resolved_reason: stop.cancelReason || 'stopped',
            updated_at: now,
          });
          continue;
        }
        if (stop?.defer && !stop.deferUntil) continue;
      }
      await raiseHotClickBell({ claim, lead, enrollment, ctaKind: claim.cta_kind });
      await conn('new_lead_drip_hot_clicks').where({ id: claim.id }).update({
        alert_raised_at: now,
        updated_at: now,
      });
      retried += 1;
    } catch (bellErr) {
      logger.warn(`[new-lead-drip-hot-clicks] bell retry failed for claim ${claim.id}: ${(bellErr && (bellErr.code || bellErr.name)) || 'error'}`);
    }
  }
  return retried;
}

async function processNewLeadDripHotClicks({ now = new Date(), conn = db } = {}) {
  if (newLeadDripExtendedLive() !== true) {
    return { skipped: 'gate_off', processed: 0, claimed: 0 };
  }
  const retriedBells = await retryPendingHotClickBells(conn, now);
  const candidates = await fetchUnclaimedClickCandidates(conn, now);
  const stats = { processed: candidates.length, claimed: 0, stopped: 0, deduped: 0, deferred: 0, retriedBells };
  for (const row of candidates) {
    try {
      const outcome = await handleCandidate(conn, row, now);
      if (outcome === 'claimed') stats.claimed += 1;
      else if (outcome === 'stopped') stats.stopped += 1;
      else if (outcome === 'deduped') stats.deduped += 1;
      else if (outcome === 'deferred') stats.deferred += 1;
    } catch (err) {
      logger.warn(`[new-lead-drip-hot-clicks] candidate failed: ${(err && (err.code || err.name)) || 'error'}`);
    }
  }
  return stats;
}

module.exports = {
  processNewLeadDripHotClicks,
  SCANNER_MIN_DELAY_SECONDS,
  HOT_CLICK_WAIT_MS,
  HOT_CLICK_NUDGE_DELAY_MS,
  LEAD_DEDUPE_WINDOW_MS,
};
