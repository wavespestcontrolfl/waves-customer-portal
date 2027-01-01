'use strict';

/**
 * Lead follow-ups (Messages -> Needs you, and the Action Inbox counts) & automatic 90-Day Win-Back
 * (owner 2026-11-29 /grill-me Decisions 1, 2, 4, 5, 7, 10, 11, 12; $0/mo extra).
 *
 * Four prioritized buckets ranked Pest-first for Tech #2:
 *   1. Hot Clicks        (clicked quote/assessment drip link 2+ hours ago without finishing)
 *   2. Stale Drafts      (open residential leads with unsent draft estimate >24h old)
 *   3. Quiet Callers     (open unquoted 2-14d phone-only callers & priority Pest leads; 1-tap Call/Text)
 *   4. Weekly Win-Back   (quiet unquoted/draft leads 14-90d old, capped 20/wk). Not shown to staff: the manual
 *      list and send were removed (owner 2026-12-21). followup-emails-auto.js (Tue/Fri) is the only sender.
 *
 * Win-back email sends are hard-blocked (409) until GATE_NEW_LEAD_FOLLOWUP_WINBACK=true.
 */

const db = require('../models/db');
const logger = require('./logger');
const { leadFollowupWinbackLive, followupEmailsAutoLive } = require('../config/feature-gates');
const { hasRecentCrossQueueMarketingEmail, autoWinbackLeadQuietBlock } = require('./followup-emails-auto');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');
const { CUSTOMER_STAGES, leadCustomerLeftSql } = require('./customer-stages');
const { NON_LIVE_APPOINTMENT_STATUSES } = require('./estimate-conversion-guard');
const { checkStaffDnc, REASONS: EMAIL_ELIGIBILITY_REASONS } = require('./email-division/eligibility');
const { isValidEmail, isInternalEmailRecipient, normalizeEmail } = require('../utils/internal-email-recipients');
const { mintLeadPrefillToken } = require('../utils/lead-prefill-token');
const { createShortCode } = require('./short-url');
const EmailTemplateLibrary = require('./email-template-library');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { etDateString } = require('../utils/datetime-et');
const { classifyLeadDripTrack } = require('./new-lead-drip-tracks');
const { newLeadDripStop } = require('./new-lead-drip-stops');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// What Done in Messages can clear. Win-back is an email of its own and is never cleared from there.
const DISMISSIBLE_BUCKETS = new Set(['hot_click', 'stale_draft', 'quiet_caller']);
const WINBACK_TEMPLATE_KEY = 'lead.followup_winback';
const MAX_WINBACK_BATCH = 20;
const WINBACK_WEEKLY_WINDOW_DAYS = 7;
const WINBACK_CHECKS_AT_ONCE = 5;
const WINBACK_COOLDOWN_DAYS = 90;
const WINBACK_MIN_AGE_DAYS = 14;
const WINBACK_MAX_AGE_DAYS = 90;
const QUIET_CALLER_MIN_DAYS = 2;
const QUIET_CALLER_MAX_DAYS = 14;
const STALE_DRAFT_MIN_HOURS = 24;
const STALE_DRAFT_MAX_DAYS = 90;
const HOT_CLICK_LOOKBACK_DAYS = 7;
const QUOTE_LINK_TTL_MS = 30 * 24 * 3600 * 1000;
const PORTAL_BASE_URL = (process.env.PUBLIC_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');

const NON_DRAFT_ESTIMATE_SQL = "(e.sent_at IS NOT NULL OR LOWER(COALESCE(e.status, 'draft')) <> 'draft')";
const ALLOWED_WINBACK_SUPPRESSION_GROUPS = Object.freeze(['service_operational', 'marketing_nurture', 'marketing_newsletter']);
const WINBACK_ALLOWED_STATUSES = new Set(['unresponsive', 'new', 'contacted']);

const classifyTrack = classifyLeadDripTrack;

function isTech2PriorityTrack(track) {
  return track === 'pest' || track === 'specialty';
}

function serviceLabelFor(lead, track) {
  if (track === 'lawn_ts') return 'lawn and yard care';
  if (track === 'specialty') {
    const raw = String(lead?.service_interest || '').trim().toLowerCase();
    if (/mosquito/.test(raw)) return 'mosquito control';
    if (/rodent|rat|mice|mouse/.test(raw)) return 'rodent control';
    if (/roach|cockroach/.test(raw)) return 'roach control';
    if (/bed\s*bug/.test(raw)) return 'bed bug treatment';
    if (/flea|tick/.test(raw)) return 'flea and tick treatment';
    return 'pest control';
  }
  return 'pest control';
}

function safeGreetingName(lead) {
  const first = String(lead?.first_name || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-z][A-Za-z'-]{1,24}$/.test(first) ? first : null;
}

// Unsigned plain Waves text copy (owner ruling: "Waves" only, never "Waves Pest Control", never owner name).
function buildSuggestedInquirySms(lead, track) {
  const name = safeGreetingName(lead);
  const service = serviceLabelFor(lead, track);
  const hi = name ? `Hi ${name}, it's Waves` : "Hi, it's Waves";
  return `${hi} — still need a hand with ${service}? Reply with your address for your exact price or call us anytime at ${WAVES_SUPPORT_PHONE_DISPLAY}.`;
}

function fullName(lead) {
  const joined = [lead?.first_name, lead?.last_name].map((p) => String(p || '').trim()).filter(Boolean).join(' ');
  return joined || 'Lead';
}

function rankTech2First(items, dateField = 'sortAt') {
  return [...items].sort((a, b) => {
    if (Boolean(b.tech2Priority) !== Boolean(a.tech2Priority)) {
      return b.tech2Priority ? 1 : -1;
    }
    return new Date(b[dateField] || 0).getTime() - new Date(a[dateField] || 0).getTime();
  });
}

const QUEUE_READ_LIMIT = 500;
async function loadDismissedSet(conn, bucket) {
  if (!(await conn.schema.hasTable('lead_followup_dismissals'))) return new Set();
  const rows = await conn('lead_followup_dismissals').where({ bucket }).select('lead_id');
  return new Set(rows.map((r) => String(r.lead_id)));
}

async function loadDismissedTimestamps(conn, bucket) {
  if (!(await conn.schema.hasTable('lead_followup_dismissals'))) return new Map();
  const rows = await conn('lead_followup_dismissals').where({ bucket }).select('lead_id', 'created_at');
  const map = new Map();
  for (const r of rows) {
    const ms = r.created_at ? new Date(r.created_at).getTime() : 0;
    map.set(String(r.lead_id), Number.isFinite(ms) ? ms : 0);
  }
  return map;
}

async function hotClickStillIncomplete(row, now) {
  if (!row.enrollment_id || !row.enrolled_at) return true;
  if (row.enrollment_status === 'cancelled') return false;
  const enrollment = {
    id: row.enrollment_id,
    template_key: 'new_lead',
    customer_id: row.enrollment_customer_id || row.customer_id || null,
    email: row.enrollment_email || row.email || '',
    enrolled_at: row.enrolled_at,
    metadata: row.enrollment_metadata || { lead_id: row.lead_id },
  };
  const stop = await newLeadDripStop(enrollment, enrollment.email, { now });
  return !(stop && !stop.defer);
}

async function loadHotClicksBucket(conn, now) {
  if (!(await conn.schema.hasTable('new_lead_drip_hot_clicks'))) return [];
  const since = new Date(now.getTime() - HOT_CLICK_LOOKBACK_DAYS * 24 * 3600 * 1000);
  const dismissedAtByLead = await loadDismissedTimestamps(conn, 'hot_click');
  const rows = await conn('new_lead_drip_hot_clicks as hc')
    .join('leads as l', 'l.id', 'hc.lead_id')
    .leftJoin('automation_enrollments as ae', 'ae.id', 'hc.enrollment_id')
    .whereNull('hc.resolved_at')
    .where('hc.clicked_at', '>=', since)
    .whereNull('l.deleted_at')
    .whereNull('l.converted_at')
    .whereIn('l.status', ['new', 'contacted'])
    .whereNotExists(function noSentEstimate() {
      this.select(1)
        .from('estimates as e')
        .whereRaw("(e.id = l.estimate_id OR e.estimate_data->>'lead_id' = l.id::text)")
        .whereRaw(NON_DRAFT_ESTIMATE_SQL);
    })
    .whereNotExists(function noLiveVisit() {
      this.select(1)
        .from('scheduled_services as ss')
        .whereRaw('ss.customer_id = l.customer_id')
        .whereNotIn('ss.status', NON_LIVE_APPOINTMENT_STATUSES);
    })
    .orderBy('hc.clicked_at', 'desc')
    .limit(40)
    .select(
      'hc.id as hot_click_id',
      'hc.enrollment_id',
      'hc.cta_kind',
      'hc.clicked_at',
      'hc.nudge_scheduled_for',
      'hc.nudge_sent_at',
      'ae.status as enrollment_status',
      'ae.customer_id as enrollment_customer_id',
      'ae.email as enrollment_email',
      'ae.enrolled_at',
      'ae.metadata as enrollment_metadata',
      'l.id as lead_id',
      'l.customer_id',
      'l.first_name',
      'l.last_name',
      'l.phone',
      'l.email',
      'l.service_interest',
      'l.service_key',
      'l.extracted_data',
      'l.city',
    );
  const items = [];
  for (const row of rows) {
    const dismissedAt = dismissedAtByLead.get(String(row.lead_id));
    const clickedMs = row.clicked_at ? new Date(row.clicked_at).getTime() : 0;
    if (dismissedAt && clickedMs <= dismissedAt) continue;
    if (!(await hotClickStillIncomplete(row, now))) continue;
    const track = classifyTrack(row);
    items.push({
      bucket: 'hot_click',
      hotClickId: row.hot_click_id,
      leadId: row.lead_id,
      customerId: row.customer_id || null,
      name: fullName(row),
      firstName: row.first_name || '',
      lastName: row.last_name || '',
      phone: row.phone || '',
      email: row.email || '',
      city: row.city || '',
      serviceLabel: serviceLabelFor(row, track),
      serviceInterest: row.service_interest || '',
      track,
      tech2Priority: isTech2PriorityTrack(track),
      ctaKind: row.cta_kind,
      clickedAt: row.clicked_at,
      nudgeScheduledFor: row.nudge_scheduled_for || null,
      nudgeSentAt: row.nudge_sent_at || null,
      suggestedSms: buildSuggestedInquirySms(row, track),
      sortAt: row.clicked_at,
    });
  }
  return rankTech2First(items);
}

// The estimates of each lead (linked to it, or stamped with its id), each found by its key. As one OR join, every draft's
// whole estimate_data was unpacked once for every open lead (seconds a run).
const LEAD_ESTIMATE_IDS_SQL = `CROSS JOIN LATERAL (
  SELECT linked.id FROM estimates linked WHERE linked.id = l.estimate_id
  UNION SELECT stamped.id FROM estimates stamped WHERE stamped.estimate_data->>'lead_id' = l.id::text) tied`;

const NO_SENT_ESTIMATE_SQL = (match) => `NOT EXISTS (SELECT 1 FROM estimates e2 WHERE ${match}
  AND (e2.sent_at IS NOT NULL OR LOWER(COALESCE(e2.status, 'draft')) <> 'draft'))`;

async function loadStaleDraftsBucket(conn, now) {
  const olderThan = new Date(now.getTime() - STALE_DRAFT_MIN_HOURS * 3600 * 1000);
  const newerThan = new Date(now.getTime() - STALE_DRAFT_MAX_DAYS * 24 * 3600 * 1000);
  const rows = await conn('leads as l')
    .joinRaw(LEAD_ESTIMATE_IDS_SQL)
    .join('estimates as e', 'e.id', 'tied.id')
    .whereNull('l.deleted_at')
    .whereNull('l.converted_at')
    .whereRaw(`COALESCE(l.is_commercial, false) = false AND NOT ${leadCustomerLeftSql('l', 'e.created_at')}`)
    .whereIn('l.status', OPEN_LEAD_STATUSES)
    .where('e.status', 'draft')
    .whereNull('e.sent_at')
    .whereNull('e.archived_at')
    .where('e.created_at', '<=', olderThan)
    .where('e.created_at', '>=', newerThan)
    // Two checks, not one with OR: each finds the estimate by its key, where OR can read the whole table again for every lead.
    .whereRaw(NO_SENT_ESTIMATE_SQL('e2.id = l.estimate_id'))
    .whereRaw(NO_SENT_ESTIMATE_SQL("e2.estimate_data->>'lead_id' = l.id::text"))
    .whereNotExists(function noLiveVisit() {
      this.select(1)
        .from('scheduled_services as ss')
        .whereRaw('ss.customer_id = l.customer_id')
        .whereNotIn('ss.status', NON_LIVE_APPOINTMENT_STATUSES);
    })
    .whereNotExists(function noPaidInvoice() {
      this.select(1).from('invoices as inv').whereRaw('inv.customer_id = l.customer_id').where('inv.status', 'paid');
    })
    .whereNotExists(function noExistingCustomer() {
      this.select(1).from('customers as c').whereRaw('c.id = l.customer_id').whereIn('c.pipeline_stage', CUSTOMER_STAGES);
    })
    .whereNotIn('l.id', [...await loadDismissedSet(conn, 'stale_draft')]) // before the limit, so each Done makes room for the next one
    .orderBy('e.created_at', 'desc')
    .limit(QUEUE_READ_LIMIT)
    .select(
      'l.id as lead_id',
      'l.customer_id',
      'l.first_name',
      'l.last_name',
      'l.phone',
      'l.email',
      'l.service_interest',
      'l.service_key',
      'l.extracted_data',
      'l.city',
      'e.id as estimate_id',
      'e.created_at as draft_created_at',
      'e.annual_total',
      'e.onetime_total',
    );

  const seenLead = new Set();
  const items = [];
  for (const row of rows) {
    const lid = String(row.lead_id);
    if (seenLead.has(lid)) continue;
    seenLead.add(lid);
    const track = classifyTrack(row);
    const quotedAmount = Number(row.annual_total || 0) > 0
      ? Number(row.annual_total)
      : Number(row.onetime_total || 0);
    items.push({
      bucket: 'stale_draft',
      leadId: row.lead_id,
      customerId: row.customer_id || null,
      estimateId: row.estimate_id,
      name: fullName(row),
      firstName: row.first_name || '',
      lastName: row.last_name || '',
      phone: row.phone || '',
      email: row.email || '',
      city: row.city || '',
      serviceLabel: serviceLabelFor(row, track),
      serviceInterest: row.service_interest || '',
      track,
      tech2Priority: isTech2PriorityTrack(track),
      priced: quotedAmount > 0,
      quotedAmount: quotedAmount > 0 ? Math.round(quotedAmount) : null,
      draftCreatedAt: row.draft_created_at,
      suggestedSms: buildSuggestedInquirySms(row, track),
      sortAt: row.draft_created_at,
    });
  }
  return rankTech2First(items);
}

// Leads nobody has sent an estimate to, booked, billed, won or put away, whatever their age. The quiet-caller list
// shows a window of these; whether one lead still waits is asked of this query alone.
async function leadsWaitingForEstimate(conn) {
  const query = conn('leads as l')
    .whereNull('l.deleted_at')
    .whereNull('l.converted_at')
    .whereRaw(`NOT ${leadCustomerLeftSql('l')}`)
    .whereIn('l.status', ['new', 'contacted'])
    .whereNotExists(function noSentEstimate() {
      this.select(1)
        .from('estimates as e')
        .whereRaw("(e.id = l.estimate_id OR e.estimate_data->>'lead_id' = l.id::text)")
        .whereRaw(NON_DRAFT_ESTIMATE_SQL);
    })
    // Written from the customer's page, an estimate names the customer and not the lead. One sent before they asked is not the answer.
    .whereNotExists(function noEstimateSentSince() {
      this.select(1).from('estimates as sent').whereRaw('sent.customer_id = l.customer_id').whereRaw('sent.sent_at >= l.created_at');
    })
    .whereNotExists(function noLiveVisit() {
      this.select(1)
        .from('scheduled_services as ss')
        .whereRaw('ss.customer_id = l.customer_id')
        .whereNotIn('ss.status', NON_LIVE_APPOINTMENT_STATUSES);
    })
    .whereNotExists(function noPaidInvoice() {
      this.select(1).from('invoices as inv').whereRaw('inv.customer_id = l.customer_id').where('inv.status', 'paid');
    })
    .whereNotExists(function noExistingCustomer() {
      this.select(1).from('customers as c').whereRaw('c.id = l.customer_id').whereIn('c.pipeline_stage', CUSTOMER_STAGES);
    })
    .whereNotIn('l.id', [...await loadDismissedSet(conn, 'quiet_caller')]);
  return { query };
}

async function loadQuietCallersBucket(conn, now) {
  const olderThan = new Date(now.getTime() - QUIET_CALLER_MIN_DAYS * 24 * 3600 * 1000);
  const newerThan = new Date(now.getTime() - QUIET_CALLER_MAX_DAYS * 24 * 3600 * 1000);
  const { query } = await leadsWaitingForEstimate(conn);
  const rows = await query
    .whereRaw('COALESCE(l.is_commercial, false) = false')
    .whereRaw("COALESCE(trim(l.phone), '') <> ''")
    .where('l.created_at', '<=', olderThan)
    .where('l.created_at', '>=', newerThan)
    .orderBy('l.created_at', 'desc')
    .limit(QUEUE_READ_LIMIT)
    .select(
      'l.id as lead_id',
      'l.customer_id',
      'l.first_name',
      'l.last_name',
      'l.phone',
      'l.email',
      'l.first_contact_channel',
      'l.service_interest',
      'l.service_key',
      'l.extracted_data',
      'l.city',
      'l.created_at',
    );

  const items = [];
  for (const row of rows) {
    const track = classifyTrack(row);
    if (track === 'termite_wdo') continue;
    const phoneOnly = !String(row.email || '').trim();
    const tech2 = isTech2PriorityTrack(track);
    if (!phoneOnly && !tech2) continue;
    items.push({
      bucket: 'quiet_caller',
      leadId: row.lead_id,
      customerId: row.customer_id || null,
      name: fullName(row),
      firstName: row.first_name || '',
      lastName: row.last_name || '',
      phone: row.phone || '',
      email: row.email || '',
      phoneOnly,
      channel: row.first_contact_channel || 'unknown',
      city: row.city || '',
      serviceLabel: serviceLabelFor(row, track),
      serviceInterest: row.service_interest || '',
      track,
      tech2Priority: tech2,
      createdAt: row.created_at,
      suggestedSms: buildSuggestedInquirySms(row, track),
      sortAt: row.created_at,
    });
  }
  return rankTech2First(items);
}

function winbackAgeBlock(lead, now) {
  const createdMs = lead?.created_at ? new Date(lead.created_at).getTime() : NaN;
  if (!Number.isFinite(createdMs)) return 'invalid_created_at';
  const minAgeCutoff = now.getTime() - WINBACK_MIN_AGE_DAYS * 24 * 3600 * 1000;
  const maxAgeCutoff = now.getTime() - WINBACK_MAX_AGE_DAYS * 24 * 3600 * 1000;
  if (createdMs > minAgeCutoff) return 'too_recent';
  if (createdMs < maxAgeCutoff) return 'too_old';
  return null;
}

function basicLeadWinbackBlock(lead, email, now) {
  if (!isValidEmail(email) || isInternalEmailRecipient(email)) return 'invalid_email';
  if (String(lead.lead_type || '').toLowerCase() === 'tech_spot_flag') return 'tech_spot_flag_excluded';
  if (lead.is_commercial === true) return 'commercial';
  if (classifyTrack(lead) === 'termite_wdo') return 'termite_wdo';
  if (lead.converted_at) return 'converted';
  if (!WINBACK_ALLOWED_STATUSES.has(String(lead.status || '').toLowerCase())) return 'ineligible_status';
  if (lead.lost_reason && lead.lost_reason !== 'no_response') return 'staff_lost';
  return winbackAgeBlock(lead, now);
}

function linkedCustomerMismatch(rows, customerId, email) {
  if (!customerId) return null;
  const linked = rows.find((r) => String(r.id) === String(customerId));
  if (linked && linked.deleted_at) return 'customer_deleted';
  if (linked && linked.email && normalizeEmail(linked.email) !== email) return 'email_mismatch';
  return null;
}

async function customerRecordsWinbackBlock(conn, rows, customerId) {
  const liveRows = rows.filter((r) => !r.deleted_at);
  if (liveRows.some((r) => CUSTOMER_STAGES.includes(r.pipeline_stage))) return 'existing_customer';
  const phones = [...new Set(liveRows.map((r) => r.phone).filter(Boolean))];
  for (const phone of phones) {
    const custDnc = await checkStaffDnc({ customer: { phone }, database: conn });
    if (custDnc === EMAIL_ELIGIBILITY_REASONS.STAFF_DNC) return 'staff_dnc';
  }
  const ids = [...new Set([customerId, ...liveRows.map((r) => r.id)].filter(Boolean))];
  if (!ids.length) return null;
  const paid = await conn('invoices').whereIn('customer_id', ids).where({ status: 'paid' }).first('id');
  if (paid) return 'paid_customer';
  const booked = await conn('scheduled_services')
    .whereIn('customer_id', ids)
    .whereNotIn('status', NON_LIVE_APPOINTMENT_STATUSES)
    .first('id');
  return booked ? 'visit_booked' : null;
}

async function customerWinbackBlock(conn, customerId, email) {
  const rows = await conn('customers')
    .where((q) => {
      if (customerId) q.where('id', customerId);
      q.orWhereRaw("LOWER(BTRIM(COALESCE(email, ''))) = ?", [email]);
    })
    .select('id', 'deleted_at', 'pipeline_stage', 'email', 'phone');
  if (!Array.isArray(rows) || !rows.length) {
    return customerId ? customerRecordsWinbackBlock(conn, [], customerId) : null;
  }
  return linkedCustomerMismatch(rows, customerId, email)
    || customerRecordsWinbackBlock(conn, rows, customerId);
}

async function mailboxPrefsWinbackBlock(conn, customerId, email) {
  const optedOut = await conn('notification_prefs as np')
    .leftJoin('customers as c', 'c.id', 'np.customer_id')
    .where((q) => {
      if (customerId) q.where('np.customer_id', customerId);
      q.orWhereRaw("LOWER(BTRIM(COALESCE(c.email, ''))) = ?", [email]);
    })
    .where((q) => {
      q.where('np.email_enabled', false)
        .orWhere('np.marketing_offers', false)
        .orWhereRaw("LOWER(BTRIM(COALESCE(np.marketing_channel, ''))) = 'sms'");
    })
    .first('np.customer_id');
  return optedOut ? 'prefs_opted_out' : null;
}

async function emailSuppressionWinbackBlock(conn, lead, email) {
  if (lead.phone) {
    const verdict = await checkStaffDnc({ customer: { phone: lead.phone }, database: conn });
    if (verdict === EMAIL_ELIGIBILITY_REASONS.STAFF_DNC) return 'staff_dnc';
  }
  const sup = await conn('email_suppressions')
    .whereRaw('LOWER(email) = ?', [email])
    .where({ status: 'active' })
    .where((q) => q.whereNull('group_key').orWhereIn('group_key', ALLOWED_WINBACK_SUPPRESSION_GROUPS))
    .first('id');
  if (sup) return 'email_suppressed';
  const unsub = await conn('newsletter_subscribers')
    .whereRaw('LOWER(email) = ?', [email])
    .where({ status: 'unsubscribed' })
    .first('id');
  return unsub ? 'newsletter_unsubscribed' : null;
}

async function dismissedWinbackBlock(conn, leadId) {
  if (!(await conn.schema.hasTable('lead_followup_dismissals'))) return null;
  const dismissed = await conn('lead_followup_dismissals')
    .where({ lead_id: leadId, bucket: 'winback' })
    .first('id');
  return dismissed ? 'dismissed' : null;
}

async function estimateAndCooldownWinbackBlock(conn, lead, email, now, { excludeClaimId = null } = {}) {
  const nonDraft = await conn('estimates as e')
    .where((q) => {
      if (lead.estimate_id) q.orWhere('e.id', lead.estimate_id);
      q.orWhereRaw("e.estimate_data->>'lead_id' = ?", [String(lead.id)]);
      if (lead.customer_id) q.orWhere('e.customer_id', lead.customer_id);
      q.orWhereRaw('LOWER(TRIM(e.customer_email)) = ?', [email]);
    })
    .whereRaw(NON_DRAFT_ESTIMATE_SQL)
    .first('e.id');
  if (nonDraft) return 'has_non_draft_estimate';
  if (!(await conn.schema.hasTable('lead_followup_winback_sends'))) return null;
  const cooldownSince = new Date(now.getTime() - WINBACK_COOLDOWN_DAYS * 24 * 3600 * 1000);
  const cooldownQuery = conn('lead_followup_winback_sends')
    .whereIn('status', ['claimed', 'sent'])
    .where('created_at', '>=', cooldownSince)
    .where((q) => q.where('lead_id', lead.id).orWhereRaw('LOWER(recipient_email) = ?', [email]));
  if (excludeClaimId) cooldownQuery.whereNot('id', excludeClaimId);
  const recent = await cooldownQuery.first('id');
  return recent ? 'cooldown_90d' : null;
}

async function crossQueueWinbackBlock(conn, email, now, crossQueueCooldownDays) {
  if (!(Number(crossQueueCooldownDays) > 0)) return null;
  const hit = await hasRecentCrossQueueMarketingEmail(conn, email, now, {
    ownTemplates: [WINBACK_TEMPLATE_KEY],
    otherSendTable: 'estimate_second_look_sends',
    cooldownDays: crossQueueCooldownDays,
  });
  return hit ? 'cross_queue_cooldown' : null;
}

async function winbackEmailBlockReason(conn, lead, email, now, opts = {}) {
  return basicLeadWinbackBlock(lead, email, now)
    || await dismissedWinbackBlock(conn, lead.id)
    || await emailSuppressionWinbackBlock(conn, lead, email)
    || await mailboxPrefsWinbackBlock(conn, lead.customer_id, email)
    || await customerWinbackBlock(conn, lead.customer_id, email)
    || await estimateAndCooldownWinbackBlock(conn, lead, email, now, opts)
    || (opts.requireQuietLead ? await autoWinbackLeadQuietBlock(conn, lead, now, WINBACK_MIN_AGE_DAYS) : null)
    || await crossQueueWinbackBlock(conn, email, now, opts.crossQueueCooldownDays);
}

async function countWeeklyWinbackUsed(conn, now) {
  if (!(await conn.schema.hasTable('lead_followup_winback_sends'))) return 0;
  const weekSince = new Date(now.getTime() - WINBACK_WEEKLY_WINDOW_DAYS * 24 * 3600 * 1000);
  const row = await conn('lead_followup_winback_sends')
    .whereIn('status', ['claimed', 'sent'])
    .where((q) => {
      q.where('created_at', '>=', weekSince).orWhere('sent_at', '>=', weekSince);
    })
    .count('* as cnt')
    .first();
  return Number(row?.cnt || 0);
}

async function loadWinbackBucket(conn, now, limit = MAX_WINBACK_BATCH, opts) {
  const olderThan = new Date(now.getTime() - WINBACK_MIN_AGE_DAYS * 24 * 3600 * 1000);
  const newerThan = new Date(now.getTime() - WINBACK_MAX_AGE_DAYS * 24 * 3600 * 1000);
  const [dismissed, weeklyUsed] = await Promise.all([
    loadDismissedSet(conn, 'winback'),
    countWeeklyWinbackUsed(conn, now),
  ]);
  const weeklyRemaining = Math.max(0, MAX_WINBACK_BATCH - weeklyUsed);
  const rows = await conn('leads as l')
    .whereNull('l.deleted_at')
    .whereNull('l.converted_at')
    .whereRaw('COALESCE(l.is_commercial, false) = false')
    .whereRaw("COALESCE(l.lead_type, '') <> 'tech_spot_flag'")
    .whereIn('l.status', ['unresponsive', 'new', 'contacted'])
    .whereRaw("COALESCE(trim(l.email), '') <> ''")
    .where('l.created_at', '<=', olderThan)
    .where('l.created_at', '>=', newerThan)
    .orderBy('l.created_at', 'desc')
    .limit(120)
    .select(
      'l.id', 'l.customer_id', 'l.estimate_id', 'l.first_name', 'l.last_name',
      'l.phone', 'l.email', 'l.status', 'l.lead_type', 'l.lost_reason', 'l.converted_at',
      'l.is_commercial', 'l.service_interest', 'l.service_key', 'l.extracted_data',
      'l.city', 'l.next_follow_up_at', 'l.created_at',
    );

  // The checks take about 8 queries per lead, so they run side by side. Who gets the email is decided afterwards, in
  // list order: the first lead of an address that passed, whichever check ended first.
  const open = rows.filter((lead) => !dismissed.has(String(lead.id)) && normalizeEmail(lead.email));
  const blocked = [];
  for (let start = 0; start < open.length; start += WINBACK_CHECKS_AT_ONCE) {
    blocked.push(...await Promise.all(open.slice(start, start + WINBACK_CHECKS_AT_ONCE)
      .map((lead) => winbackEmailBlockReason(conn, lead, normalizeEmail(lead.email), now, opts))));
  }

  const eligible = [];
  const seenEmails = new Set();
  for (const [index, lead] of open.entries()) {
    const email = normalizeEmail(lead.email);
    if (blocked[index] || seenEmails.has(email)) continue;
    seenEmails.add(email);
    const track = classifyTrack(lead);
    eligible.push({
      bucket: 'winback',
      leadId: lead.id,
      customerId: lead.customer_id || null,
      name: fullName(lead),
      firstName: lead.first_name || '',
      lastName: lead.last_name || '',
      phone: lead.phone || '',
      email,
      city: lead.city || '',
      status: lead.status,
      serviceLabel: serviceLabelFor(lead, track),
      serviceInterest: lead.service_interest || '',
      track,
      tech2Priority: isTech2PriorityTrack(track),
      createdAt: lead.created_at,
      sortAt: lead.created_at,
    });
  }

  const ranked = rankTech2First(eligible);
  const cap = Math.max(1, Math.min(Number(limit) || MAX_WINBACK_BATCH, MAX_WINBACK_BATCH));
  const sliceLen = Math.min(cap, weeklyRemaining);
  return {
    items: sliceLen > 0 ? ranked.slice(0, sliceLen) : [],
    totalEligiblePool: ranked.length,
    weeklyUsed,
    weeklyRemaining,
  };
}

async function getFollowUpQueue({ now = new Date(), winbackLimit = MAX_WINBACK_BATCH, conn = db, crossQueueCooldownDays = 0, requireQuietLead = false, includeWinback = true } = {}) {
  const [hotClicks, staleDrafts, quietCallers, winback] = await Promise.all([
    loadHotClicksBucket(conn, now),
    loadStaleDraftsBucket(conn, now),
    loadQuietCallersBucket(conn, now),
    // The Leads screens do not show this list, and its checks take about 8 queries per lead.
    includeWinback
      ? loadWinbackBucket(conn, now, winbackLimit, { crossQueueCooldownDays, requireQuietLead })
      : { items: [] },
  ]);
  return {
    winbackGateLive: leadFollowupWinbackLive() === true,
    secondLookPath: '/admin/pipeline?tab=estimates&secondLook=1',
    counts: {
      hotClicks: hotClicks.length,
      staleDrafts: staleDrafts.length,
      quietCallers: quietCallers.length,
      winback: winback.items.length,
      winbackTotalPool: winback.totalEligiblePool,
      winbackWeeklyUsed: winback.weeklyUsed,
      winbackWeeklyRemaining: winback.weeklyRemaining,
      total: hotClicks.length + staleDrafts.length + quietCallers.length + winback.items.length,
    },
    hotClicks,
    staleDrafts,
    quietCallers,
    winback: winback.items,
  };
}

async function dismissFollowUpItem({ leadId, bucket, reason, actor, conn = db }) {
  const lid = String(leadId || '').trim();
  if (!UUID_RE.test(lid)) throw Object.assign(new Error('Valid leadId is required'), { status: 400 });
  if (!DISMISSIBLE_BUCKETS.has(bucket)) throw Object.assign(new Error('Invalid follow-up bucket'), { status: 400 });
  const now = new Date();
  const saved = { dismissed_by: String(actor || 'admin').slice(0, 120), reason: String(reason || 'handled').slice(0, 96), created_at: now };
  try {
    await conn('lead_followup_dismissals').insert({ lead_id: lid, bucket, ...saved }).onConflict(['lead_id', 'bucket']).merge(saved);
  } catch (err) {
    if (err?.code === '23503') throw Object.assign(new Error('Lead not found'), { status: 404 });
    throw err;
  }
  if (bucket === 'hot_click' && (await conn.schema.hasTable('new_lead_drip_hot_clicks'))) {
    await conn('new_lead_drip_hot_clicks').where({ lead_id: lid }).whereNull('resolved_at')
      .update({ resolved_at: now, resolved_reason: 'admin_dismissed', updated_at: now });
  }
  return { ok: true, leadId: lid, bucket };
}

async function mintWinbackQuoteUrl(lead) {
  const fallback = `${PORTAL_BASE_URL}/quote`;
  const token = mintLeadPrefillToken(lead.id);
  if (!token) return fallback;
  const longUrl = `${PORTAL_BASE_URL}/quote#vlead=${encodeURIComponent(lead.id)}&vt=${encodeURIComponent(token)}`;
  try {
    const { shortUrl } = await createShortCode(longUrl, {
      kind: 'lead_winback_cta',
      purpose: 'lead_followup_winback',
      entityType: 'leads',
      entityId: lead.id,
      leadId: lead.id,
      customerId: lead.customer_id || null,
      channel: 'email',
      expiresAt: new Date(Date.now() + QUOTE_LINK_TTL_MS),
    });
    return shortUrl && shortUrl !== longUrl ? shortUrl : fallback;
  } catch (err) {
    logger.warn(`[lead-followup-queue] winback short-link failed: ${(err && (err.code || err.name)) || 'error'}`);
    return fallback;
  }
}

const WINBACK_LEAD_COLS = Object.freeze([
  'id', 'customer_id', 'estimate_id', 'first_name', 'last_name', 'phone', 'email',
  'status', 'lead_type', 'lost_reason', 'converted_at', 'is_commercial', 'service_interest', 'service_key',
  'extracted_data', 'next_follow_up_at', 'created_at',
]);

async function claimWinbackLead(conn, { leadId, actor, batchKey, now, crossQueueCooldownDays = 0, requireAutoGate = false }) {
  return conn.transaction(async (trx) => {
    if (requireAutoGate && followupEmailsAutoLive() !== true) {
      return { skipped: 'auto_followup_gate_disabled' };
    }
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', ['lead_followup_winback:weekly_cap']);
    const weeklyUsed = await countWeeklyWinbackUsed(trx, now);
    if (weeklyUsed >= MAX_WINBACK_BATCH) return { skipped: 'weekly_cap_reached' };

    const lead = await trx('leads')
      .where({ id: leadId })
      .whereNull('deleted_at')
      .forUpdate()
      .first(...WINBACK_LEAD_COLS);
    if (!lead) return { skipped: 'lead_not_found' };
    const email = normalizeEmail(lead.email);
    if (!email) return { skipped: 'no_email' };

    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`lead_followup_winback:${email}`]);
    const blocked = await winbackEmailBlockReason(trx, lead, email, now, { crossQueueCooldownDays, requireQuietLead: Boolean(requireAutoGate) });
    if (blocked) return { skipped: blocked };

    const track = classifyTrack(lead);
    const [claim] = await trx('lead_followup_winback_sends')
      .insert({
        lead_id: lead.id,
        customer_id: lead.customer_id || null,
        recipient_email: email,
        service_track: track,
        batch_key: batchKey,
        status: 'claimed',
        approved_by: String(actor || 'admin').slice(0, 120),
        created_at: now,
        updated_at: now,
      })
      .returning('*');
    return { lead, email, track, claim };
  });
}

function winbackGateBlockReason(requireAutoGate) {
  if (leadFollowupWinbackLive() !== true) return 'winback_gate_disabled';
  if (requireAutoGate && followupEmailsAutoLive() !== true) return 'auto_followup_gate_disabled';
  return null;
}

async function winbackBoundaryReason(conn, leadId, expectedEmail, claimId, { crossQueueCooldownDays = 0, requireAutoGate = false } = {}) {
  const entryGate = winbackGateBlockReason(requireAutoGate);
  if (entryGate) return entryGate;
  const freshLead = await conn('leads').where({ id: leadId }).whereNull('deleted_at').first(...WINBACK_LEAD_COLS);
  if (!freshLead) return 'lead_deleted';
  if (normalizeEmail(freshLead.email) !== expectedEmail) return 'email_changed';
  const blocked = await winbackEmailBlockReason(conn, freshLead, expectedEmail, new Date(), {
    excludeClaimId: claimId, crossQueueCooldownDays, requireQuietLead: Boolean(requireAutoGate),
  });
  return blocked || winbackGateBlockReason(requireAutoGate);
}

function createWinbackBoundaryCheck(conn, leadId, expectedEmail, claimId, outcome, opts = {}) {
  return async () => {
    let blockedReason;
    try {
      blockedReason = await winbackBoundaryReason(conn, leadId, expectedEmail, claimId, opts);
    } catch (err) {
      const unavailable = new Error(`winback ${leadId} boundary check unavailable: ${(err && (err.code || err.name)) || 'db_error'}`);
      unavailable.providerBoundaryCheckFailed = true;
      unavailable.cause = err;
      throw unavailable;
    }
    if (blockedReason) {
      if (outcome) outcome.blockedReason = blockedReason;
      const veto = new Error(`winback ${leadId} not sent: ${blockedReason}`);
      veto.providerBoundaryBlocked = true;
      veto.reason = blockedReason;
      throw veto;
    }
    return { ok: true };
  };
}

function winbackProviderHandoff(conn, leadId, expectedEmail, claimId, outcome, opts = {}) {
  const boundaryCheck = createWinbackBoundaryCheck(conn, leadId, expectedEmail, claimId, outcome, opts);
  return async (dispatch) => {
    await dispatch(undefined, boundaryCheck);
    return { ok: true };
  };
}

async function recordWinbackSent(conn, { lead, claim, rawId, actor, batchKey, now }) {
  await conn('lead_followup_winback_sends')
    .where({ id: claim.id })
    .update({
      status: 'sent',
      email_message_id: rawId ? String(rawId) : null,
      sent_at: now,
      updated_at: now,
    });
  await conn('lead_activities').insert({
    lead_id: lead.id,
    activity_type: 'email_sent',
    description: 'Sent Approve-First 90-day Follow-Up Win-Back email.',
    performed_by: String(actor || 'admin').slice(0, 120),
    metadata: JSON.stringify({ source: 'lead_followup_winback', batch_key: batchKey, claim_id: claim.id }),
    created_at: now,
  }).catch(() => {});
  return { status: 'sent', leadId: lead.id };
}

async function recordWinbackFailure(conn, { claimId, leadId, status, outcomeStatus, reason }) {
  await conn('lead_followup_winback_sends')
    .where({ id: claimId })
    .update({
      status,
      error_message: String(reason).slice(0, 200),
      updated_at: new Date(),
    });
  return { status: outcomeStatus, leadId, reason };
}

async function settleWinbackResult(conn, { lead, claim, res, boundaryOutcome, actor, batchKey, now }) {
  if (res && res.sent) {
    const rawId = (res.message && res.message.id) || res.emailMessageId || res.messageId || null;
    return recordWinbackSent(conn, { lead, claim, rawId, actor, batchKey, now });
  }
  const vetoed = Boolean((res && (res.boundaryBlocked || res.blocked)) || (boundaryOutcome && boundaryOutcome.blockedReason));
  if (vetoed) {
    const reason = (boundaryOutcome && boundaryOutcome.blockedReason) || (res && res.reason) || 'blocked';
    return recordWinbackFailure(conn, { claimId: claim.id, leadId: lead.id, status: 'released', outcomeStatus: 'skipped', reason });
  }
  const reason = (res && res.reason) || ((res && res.aborted) ? 'email_aborted' : 'email_not_sent');
  return recordWinbackFailure(conn, { claimId: claim.id, leadId: lead.id, status: 'failed_retryable', outcomeStatus: 'failed', reason });
}

async function sendClaimedWinback(conn, { lead, email, track, claim, actor, batchKey, now, nowFn, crossQueueCooldownDays = 0, requireAutoGate = false }) {
  const quoteUrl = await mintWinbackQuoteUrl(lead);
  const firstName = safeGreetingName(lead) || 'there';
  const serviceLabel = serviceLabelFor(lead, track);
  const idempotencyKey = `lead_followup_winback:${batchKey}:${lead.id}`;
  const boundaryOutcome = {};
  let res;
  try {
    res = await EmailTemplateLibrary.sendTemplate({
      templateKey: WINBACK_TEMPLATE_KEY,
      to: email,
      payload: {
        first_name: firstName,
        service_label: serviceLabel,
        quote_url: quoteUrl,
        company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
        company_email: 'contact@wavespestcontrol.com',
      },
      suppressionGroupKey: 'marketing_nurture',
      recipientType: lead.customer_id ? 'customer' : 'lead',
      recipientId: lead.customer_id || lead.id,
      triggerEventId: idempotencyKey,
      idempotencyKey,
      categories: ['lead_followup_winback'],
      suppressProviderErrorLog: true,
      withProviderHandoff: winbackProviderHandoff(conn, lead.id, email, claim.id, boundaryOutcome, { crossQueueCooldownDays, requireAutoGate }),
    });
  } catch (err) {
    const errCode = String((err && (err.code || err.name)) || 'send_error').slice(0, 160);
    const deliveryOutcome = typeof EmailTemplateLibrary.thrownSendDeliveryOutcome === 'function'
      ? EmailTemplateLibrary.thrownSendDeliveryOutcome(err)
      : (err && err.providerHandoffStarted ? 'uncertain' : 'not_sent');
    if (deliveryOutcome === 'uncertain') {
      // Provider handoff may have succeeded — keep claim active ('claimed') pending reconciliation.
      await conn('lead_followup_winback_sends')
        .where({ id: claim.id })
        .update({
          error_message: `uncertain_provider_handoff: ${errCode}`.slice(0, 200),
          updated_at: new Date(),
        });
      return { status: 'failed', leadId: lead.id, reason: 'uncertain_provider_handoff' };
    }
    await conn('lead_followup_winback_sends')
      .where({ id: claim.id })
      .update({
        status: 'failed_retryable',
        error_message: errCode,
        updated_at: new Date(),
      });
    return { status: 'failed', leadId: lead.id, retryable: true, reason: errCode };
  }

  const settledNow = typeof nowFn === 'function' ? nowFn() : now;
  return settleWinbackResult(conn, { lead, claim, res, boundaryOutcome, actor, batchKey, now: settledNow });
}

function assertWinbackGatesOpen(requireAutoGate) {
  if (leadFollowupWinbackLive() !== true) {
    const err = new Error('Win-Back sending is disabled (GATE_NEW_LEAD_FOLLOWUP_WINBACK is off)');
    err.status = 409;
    err.code = 'WINBACK_GATE_DISABLED';
    throw err;
  }
  if (requireAutoGate && followupEmailsAutoLive() !== true) {
    const err = new Error('Autonomous follow-up email sending is disabled (GATE_FOLLOWUP_EMAILS_AUTO is off)');
    err.status = 409;
    err.code = 'AUTO_FOLLOWUP_GATE_DISABLED';
    throw err;
  }
}

async function approveAndSendWinback({ leadIds = [], actor = 'admin', now = null, conn = db, crossQueueCooldownDays, requireAutoGate } = {}) {
  assertWinbackGatesOpen(requireAutoGate);
  const uniqueIds = [...new Set((Array.isArray(leadIds) ? leadIds : []).map((id) => String(id || '').trim()))]
    .filter((id) => UUID_RE.test(id));
  if (!uniqueIds.length) {
    throw Object.assign(new Error('Select at least one lead to send'), { status: 400 });
  }
  if (uniqueIds.length > MAX_WINBACK_BATCH) {
    throw Object.assign(new Error(`Maximum ${MAX_WINBACK_BATCH} leads per Approve-First batch`), { status: 400 });
  }

  const nowFn = () => (now != null ? now : new Date());
  const batchKey = etDateString(nowFn());
  const summary = { sent: 0, skipped: 0, failed: 0, results: [] };
  for (const leadId of uniqueIds) {
    try {
      const claimNow = nowFn();
      const claimed = await claimWinbackLead(conn, { leadId, actor, batchKey, now: claimNow, crossQueueCooldownDays, requireAutoGate });
      if (claimed.skipped) {
        summary.skipped += 1;
        summary.results.push({ leadId, status: 'skipped', reason: claimed.skipped });
        continue;
      }
      const outcome = await sendClaimedWinback(conn, { ...claimed, actor, batchKey, now: claimNow, nowFn, crossQueueCooldownDays, requireAutoGate });
      summary[outcome.status] += 1;
      summary.results.push(outcome);
    } catch (err) {
      if (err?.code === '23505') {
        summary.skipped += 1;
        summary.results.push({ leadId, status: 'skipped', reason: 'already_claimed' });
      } else {
        summary.failed += 1;
        summary.results.push({ leadId, status: 'failed', reason: (err && (err.code || err.name)) || 'error' });
      }
    }
  }
  return summary;
}

module.exports = {
  getFollowUpQueue,
  dismissFollowUpItem,
  loadStaleDraftsBucket,
  loadQuietCallersBucket,
  leadsWaitingForEstimate,
  approveAndSendWinback,
  classifyTrack,
  basicLeadWinbackBlock,
  mailboxPrefsWinbackBlock,
  emailSuppressionWinbackBlock,
  buildSuggestedInquirySms,
  MAX_WINBACK_BATCH,
  WINBACK_COOLDOWN_DAYS,
  WINBACK_TEMPLATE_KEY,
};
