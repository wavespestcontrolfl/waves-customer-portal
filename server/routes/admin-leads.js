const express = require('express');
const Joi = require('joi');
const router = express.Router();
const db = require('../models/db');
const { assertAssignableTechnician } = require('../services/technician-eligibility');
const { FORMER_CUSTOMER_STAGES } = require('../services/customer-stages');
const { lockCustomerComms, tryLockCustomerComms, lockSmsPhone } = require('../utils/customer-comms-lock');
// Shared admin window validator (on the hour, >= 08:00, end <= 20:00). The
// overlap probe for this route lives in the trx below (occupancy lock rung 1
// + findConflictingVisits before insert) — one mechanism, see #3453; a hit
// is advisory (warn, never block — owner ruling 2026-08-25, #3486).
const { assertAdminAppointmentWindow, slotOverlapWarning } = require('../services/scheduling/window-rules');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const leadAttribution = require('../services/lead-attribution');
const { linkLeadEstimatesToCustomer, markLeadContactedFromEvidence } = require('../services/lead-estimate-link');
const { getLeadStatusReconciliation, verifiedContactCallIds } = require('../services/lead-status-reconciliation');
const { bridgeLeadFunnelStage } = require('../services/lead-funnel-bridge');
const { cleanValidEmailOrNull } = require('../utils/intake-normalize');
const { leadAddressFields } = require('../utils/address-normalizer');
const logger = require('../services/logger');
const { applyListSearch } = require('../services/list-search-sql');
const { nanpPhoneProblem } = require('../utils/phone');
const { leadServiceDisplay, catalogNameIndex } = require('../utils/lead-service-display');
const { sourceEvidenceLabelSql, withSourceEvidence } = require('../services/lead-source-evidence');
const { projectRelatedVisits } = require('../services/related-visit-links');
const { leadServiceDisplayLive } = require('../config/feature-gates');

const { leadRelatedVisitQuery, RELATED_VISITS_LIMIT } = require('../services/lead-related-visits');
const { sanitizePartnerReferralMeta } = require('../services/partner-referral-comms-hold');

async function resolveReferralPartnerInput(rawId, database = db) {
  if (rawId === undefined) return { provided: false };
  if (rawId === null || rawId === '') return { provided: true, id: null };
  const parsed = Number(rawId);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { provided: true, error: 'Invalid referral partner id', status: 400 };
  }
  const partner = await database('referral_partners').where({ id: parsed }).first('id');
  if (!partner) return { provided: true, error: 'Referral partner not found', status: 404 };
  return { provided: true, id: partner.id };
}

async function applyReferralPartnerUpdates(updates, database = db) {
  const partnerUpdate = await resolveReferralPartnerInput(updates.referral_partner_id, database);
  if (partnerUpdate.error) return partnerUpdate;
  if (partnerUpdate.provided) {
    updates.referral_partner_id = partnerUpdate.id;
    // Durable hold: once a lead is attributed to a partner, keep partner_comms_hold = true
    // even if the partner row is later deleted (ON DELETE SET NULL). Only direct_homeowner_opt_in lifts it.
    if (partnerUpdate.id) updates.partner_comms_hold = true;
  }
  if (updates.partner_referral_meta !== undefined) {
    const cleanMeta = sanitizePartnerReferralMeta(updates.partner_referral_meta);
    updates.partner_referral_meta = cleanMeta ? JSON.stringify(cleanMeta) : null;
  }
  return null;
}

const withPartnerJoin = (q) => q.leftJoin('referral_partners', 'leads.referral_partner_id', 'referral_partners.id');
const PARTNER_LEAD_COLS = ['referral_partners.business_name as referral_partner_name', 'referral_partners.trade as referral_partner_trade'];

async function loadLeadRelatedVisits(conn, lead) {
  const rows = await leadRelatedVisitQuery(conn, lead);
  const hasMore = rows.length > RELATED_VISITS_LIMIT;
  return {
    items: await projectRelatedVisits(conn, rows.slice(0, RELATED_VISITS_LIMIT)),
    hasMore,
  };
}

// GATE_LEAD_SERVICE_DISPLAY: the Leads screen shows each lead's service the
// way the booking catalog names it. Read-only: service_interest is untouched,
// and with the gate off the field is absent so the screen shows the stored text.
// What naming needs from the live catalog, or null when the gate is off or
// the catalog cannot be read. Without the catalog a name would be a guess,
// so callers then show the stored text.
async function serviceDisplayCatalog() {
  if (!leadServiceDisplayLive()) return null;
  try {
    // The quote wizard stores the admin-configured roach package names
    // (pest_base.initial_roach.display), which are not catalog rows.
    const roachDisplay = require('../services/pricing-engine').constants?.PEST?.pestInitialRoach?.display || {};
    return {
      // Live rows only: a retired row keeps its name but is not a service.
      catalogNames: catalogNameIndex(await db('services').where({ is_active: true, is_archived: false }).pluck('name')),
      asWritten: Object.values(roachDisplay).map((entry) => entry?.name).filter((name) => typeof name === 'string' && name.trim()),
    };
  } catch (err) {
    logger.warn('[leads] service catalog unavailable for service_display', { error: err.message });
    return null;
  }
}

// The name comes from the stored text alone. service_key is not used: a
// staff edit changes the text but keeps the key (public-quote dedupe reads it).
function serviceDisplayFor(catalog, serviceInterest) {
  return leadServiceDisplay(serviceInterest, { catalogNames: catalog.catalogNames, asWritten: catalog.asWritten });
}

async function withServiceDisplay(leads) {
  const catalog = leads.length ? await serviceDisplayCatalog() : null;
  if (!catalog) return leads;
  return leads.map((lead) => ({
    ...lead,
    service_display: serviceDisplayFor(catalog, lead.service_interest),
  }));
}

// Search matches what the screen shows: the stored service texts whose
// display name contains the term, for applyLeadSearch to OR in. The
// text → name index is rebuilt at most every five minutes (the Leads screen
// re-runs an active search every 10 s); every match is used, so no lead is
// missing from a search by the name it is shown under.
const SHOWN_AS_TTL_MS = 5 * 60 * 1000;
let shownAsIndex = { builtAt: 0, names: '', rows: [] };

async function serviceTextsShownAs(search) {
  const term = String(search).trim().replace(/\s+/g, ' ').toLowerCase();
  const catalog = term ? await serviceDisplayCatalog() : null;
  if (!catalog) return [];
  // Rebuilt at once when the catalog or the configured names change, so
  // search and the screen use the same names.
  const names = [...catalog.catalogNames.keys(), '|', ...catalog.asWritten].join('\n');
  if (Date.now() - shownAsIndex.builtAt > SHOWN_AS_TTL_MS || shownAsIndex.names !== names) {
    const stored = await db('leads').whereNull('deleted_at').whereNotNull('service_interest')
      .distinct().pluck('service_interest');
    shownAsIndex = {
      builtAt: Date.now(),
      names,
      rows: stored.map((text) => ({ text, shown: (serviceDisplayFor(catalog, text) || '').toLowerCase() })),
    };
  }
  return shownAsIndex.rows.filter((row) => row.shown.includes(term)).map((row) => row.text);
}

// Format/length validation for manual lead creation. Permissive by design — it
// validates shape (email/phone format, string caps, types) without changing
// which leads are accepted; the handler already whitelists fields by
// destructuring, so this is defense-in-depth against malformed/oversized input.
const createLeadSchema = Joi.object({
  first_name: Joi.string().trim().max(120).allow('', null),
  last_name: Joi.string().trim().max(120).allow('', null),
  phone: Joi.string().trim().max(40).allow('', null),
  email: Joi.string().trim().email({ tlds: false }).max(255).allow('', null),
  address: Joi.string().trim().max(255).allow('', null),
  city: Joi.string().trim().max(120).allow('', null),
  zip: Joi.string().trim().max(20).allow('', null),
  lead_source_id: Joi.alternatives(Joi.number().integer(), Joi.string().trim().max(40)).allow('', null),
  lead_type: Joi.string().trim().max(60).allow('', null),
  service_interest: Joi.string().trim().max(255).allow('', null),
  urgency: Joi.string().trim().max(40).allow('', null),
  is_residential: Joi.boolean(),
  is_commercial: Joi.boolean(),
  notes: Joi.string().trim().max(5000).allow('', null),
  // Builder termite warranty the prospect holds today (new-construction
  // takeover leads). Provider is a data field — competitor names belong here,
  // never in code or customer copy. Expiry is a DATE-shaped string; the
  // column is a calendar date, so no timestamp forms accepted — and it must
  // be a REAL calendar date (codex P2: the shape regex alone let 2026-02-31
  // through to a Postgres 500 instead of a 400).
  builder_warranty_provider: Joi.string().trim().max(80).allow('', null),
  builder_warranty_expires_on: Joi.string().trim().custom((value, helpers) => {
    if (!isRealCalendarDate(value)) return helpers.error('any.invalid');
    return value;
  }).allow('', null),
  referral_partner_id: Joi.alternatives(Joi.number().integer().positive(), Joi.string().trim().max(20)).allow('', null),
  partner_referral_meta: Joi.object().unknown(true).allow(null),
}).unknown(true);

// The signed-in staff member's name for lead history. technicians has one `name`
// column (no first_name / last_name), so reading those wrote "undefined " or "".
function staffName(req) {
  return req.technician?.name || 'Admin';
}

// A YYYY-MM-DD string that names a date that actually exists. JS Date
// auto-rolls overflow (2026-02-31 → Mar 3), so the round-trip check is what
// catches impossible dates the shape regex passes.
function isRealCalendarDate(value) {
  const str = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
const { startOfETMonth, etDateString, etParts, parseETDateTime, etWallClockOccurrences } = require('../utils/datetime-et');
const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');

// A date-only end_date (e.g. "2026-06-30") parses as midnight UTC, so an
// inclusive `created_at <= end` bound drops that day's later rows. Treat a
// date-only param as "through the end of that ET day". Full timestamps pass through.
function parseInclusiveEnd(endDate) {
  if (!endDate) return undefined;
  // 23:59:59.999 ET (parseETDateTime resolves to .000, so add the fractional
  // second) — with an inclusive `<= end` bound, .000 would still drop the final
  // sub-second of the day.
  if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return new Date(parseETDateTime(`${endDate}T23:59:59`).getTime() + 999);
  }
  return new Date(endDate);
}

// Lower-bound mirror of parseInclusiveEnd: a date-only start_date is the START of
// that ET day. A bare `new Date("YYYY-MM-DD")` parses as midnight UTC, which on
// our UTC Railway box shifts the cutoff by the ET offset — so a dashboard drill
// passing ET date bounds would mis-window vs the panel. Full timestamps pass through.
function parseInclusiveStart(startDate) {
  if (!startDate) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return parseETDateTime(`${startDate}T00:00:00`);
  return new Date(startDate);
}

// One predicate for both rows and totals: full names and formatted phones
// must have the same membership before pagination.
function applyLeadSearch(query, search, serviceTexts = []) {
  return applyListSearch(query, search, {
    nameExprs: [
      'leads.first_name',
      'leads.last_name',
    ],
    textExprs: [
      'leads.first_name',
      'leads.last_name',
      "CONCAT_WS(' ', NULLIF(TRIM(leads.first_name), ''), NULLIF(TRIM(leads.last_name), ''))",
      'leads.phone',
      'leads.email',
      'leads.address',
      'leads.service_interest',
    ],
    phoneExprs: ['leads.phone'],
    anyColumnValues: serviceTexts.length
      ? { col: 'leads.service_interest', values: serviceTexts }
      : null,
  });
}

// Speed-to-Lead fresh-start baseline — the live backlog gauge (Avg Speed to
// Lead + the "waiting" count) only counts leads first contacted on/after this
// ET date. Resolution (env override, fail-open validation, rolled-over-date
// rejection) lives in the shared module, which the dashboard Action Inbox
// also uses so the two "still waiting" definitions can't drift.
const { SPEED_TO_LEAD_FRESH_START } = require('../utils/speed-to-lead-fresh-start');
const { ensureCustomerAccount } = require('./admin-customers');
const { createDefaultCustomerRows } = require('../services/customer-default-rows');
const { applyContactNormalization } = require('../utils/intake-normalize');
const { loadLeadReachStats } = require('../services/lead-reach-stats');

// Median of an array of numbers (minutes), or null when empty. Robust to the
// multi-day response-time outliers that skew a mean.
function medianMinutes(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

router.use(adminAuthenticate, requireAdmin);

const LEAD_STATUSES = [
  'new',
  'contacted',
  'estimate_sent',
  'estimate_viewed',
  'won',
  'lost',
  'unresponsive',
  'disqualified',
  'duplicate',
  // Closed, neither won nor lost: a /book preferred-time request takes it
  // when the customer books online (booking-preferred-time.js), which also
  // settles its funnel row. System-set only (codex #5477 r9): staff never
  // pick it by hand (the PATCH below refuses it), but can reopen it.
  'handled',
];
const LEAD_STATUS_SET = new Set(LEAD_STATUSES);
const FIRST_RESPONSE_STATUSES = new Set(['contacted', 'estimate_sent', 'estimate_viewed', 'won']);
// "Open" pipeline statuses — everything still being worked (not won/lost/
// unresponsive/disqualified/duplicate/handled). The list route expands the virtual
// `status=open` filter (the Pipeline table's default) to this set — shared
// with the dashboard alerts service so action queues use the same
// membership.
const { OPEN_LEAD_STATUSES, scopeToProspects, handledStatusRefusal, unlessHandledSince } = require('../services/lead-statuses');

// The leads tables (lead_sources, leads, lead_activities, lead_source_costs, marketing_campaigns) and their
// indexes are created by migrations 20260401000095_lead_attribution and 20260701000004_leads_soft_delete. A request
// never runs DDL.

// ═══════════════════════════════════════════════════════════════════════════
// ANALYTICS (must be before /:id to avoid param catch)
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/admin/leads/analytics/overview — top-level funnel stats
router.get('/analytics/overview', async (req, res, next) => {
  try {
    const { start_date, end_date } = req.query;
    const start = start_date ? parseInclusiveStart(start_date) : startOfETMonth();
    // parseInclusiveEnd → end-of-ET-day, so a date-only end_date matches the
    // by-source / by-channel windows the ROI aggregation below reconciles with
    // (raw new Date('2026-06-30') is midnight UTC = June 29 ET, dropping a day).
    const end = end_date ? parseInclusiveEnd(end_date) : new Date();

    // Non-engaged rows (spam, cancelled, and the wizard's auto-filed
    // 'duplicate' repeats — public-quote.js) are not prospects: they must
    // not inflate the total or dilute the conversion rate (codex #3834 r6).
    // A repeat that took the win beside an already-won original is a second
    // win, not a second prospect (scopeToProspects, lead-statuses.js).
    const leads = await db('leads')
      .whereNull('deleted_at')
      .where('first_contact_at', '>=', start)
      .where('first_contact_at', '<=', end)
      .modify(scopeToProspects);

    const total = leads.length;
    const won = leads.filter(l => l.status === 'won').length;
    const lost = leads.filter(l => l.status === 'lost').length;
    // unresponsive included: the daily staleness sweep assigns it at scale,
    // and an auto-closed lead must leave the active count immediately.
    const active = leads.filter(l => !['won', 'lost', 'unresponsive', 'disqualified', 'duplicate', 'handled'].includes(l.status)).length;
    const conversionRate = total > 0 ? Math.round(won / total * 1000) / 10 : 0;

    // Response time headline is the MEDIAN, not the mean: a handful of multi-day
    // responses (a lead answered a week later) drag the average to an unrepresentative
    // number, so the median reflects the team's TYPICAL first-response speed. The mean
    // is still returned (avgResponseTime) for back-compat / anyone who wants it.
    const respondedMinutes = leads
      .filter((l) => l.response_time_minutes != null)
      .map((l) => l.response_time_minutes);
    const avgResponseTime = respondedMinutes.length > 0
      ? Math.round(respondedMinutes.reduce((s, v) => s + v, 0) / respondedMinutes.length)
      : null;
    const medianResponseTime = medianMinutes(respondedMinutes);

    // The median above only sees leads someone recorded a response for, so a lead nobody
    // contacted drops out of it. Beside it, the same cohort judged by real person contact
    // (services/lead-reach-stats.js). A secondary figure: a failure leaves it null and never
    // fails the overview.
    let leadReach = null;
    try {
      leadReach = await loadLeadReachStats(leads);
    } catch (err) {
      logger.warn('[leads] reach stats unavailable', { code: err?.code || 'unknown' });
    }

    // Speed to Lead: how long leads still awaiting their first response have
    // been waiting, right now. Distinct from avgResponseTime (the historical
    // first-contact -> first-response gap on leads we DID respond to).
    //
    // This is a live backlog gauge, so it is NOT bounded to the reporting window
    // (a lead that first contacted us last week but is still unanswered is part of
    // the backlog "right now") — but it IS floored at the fresh-start baseline
    // below so the pre-reset backlog doesn't drag it forever. A lead is "still waiting"
    // only while status is 'new' — the sole pre-first-response state; every
    // other status ('contacted', 'estimate_sent', terminal, etc.) implies a
    // first response has happened. response_time_minutes IS NULL is kept as a
    // belt-and-suspenders guard against status/timestamp drift.
    const openLeadsQuery = db('leads')
      .whereNull('deleted_at')
      .where('status', 'new')
      .whereNull('response_time_minutes')
      .whereNotNull('first_contact_at');
    // Fresh-start floor: exclude the pre-reset backlog so the gauge measures the
    // team's speed-to-lead from the reset date forward, not against leads that
    // predate the clean slate.
    if (SPEED_TO_LEAD_FRESH_START) openLeadsQuery.where('first_contact_at', '>=', SPEED_TO_LEAD_FRESH_START);
    const openLeads = await openLeadsQuery;
    const nowMs = Date.now();
    const avgSpeedToLead = openLeads.length > 0
      ? Math.round(openLeads.reduce((s, l) =>
          s + (nowMs - new Date(l.first_contact_at).getTime()) / 60000, 0) / openLeads.length)
      : null;
    const openUnansweredCount = openLeads.length;

    // Rolling 7-day median so recent responses show up even when the selected
    // window's median is still weighed down by earlier slow ones. Windowed on the
    // RESPONSE moment, not the inbound time: response_time_minutes is logged as
    // (now - first_contact_at) at first response (services/lead-attribution.js), so
    // the response happened at first_contact_at + response_time_minutes. Keying on
    // that (not first_contact_at) means a rep answering an OLD backlog lead THIS week
    // still counts — the whole point of a "recent performance" gauge. Independent of
    // the page's date filter.
    const recentResponded = await db('leads')
      .whereNull('deleted_at')
      .modify(scopeToProspects)
      .whereNotNull('response_time_minutes')
      .whereNotNull('first_contact_at')
      .whereRaw(
        'first_contact_at + make_interval(mins => response_time_minutes) >= ?',
        [new Date(nowMs - 7 * 24 * 60 * 60 * 1000)],
      )
      .pluck('response_time_minutes');
    const recentMedianResponseTime = medianMinutes(recentResponded);

    // Revenue + cost reuse the SAME real-invoice, conversion-bounded, de-duped
    // attribution as the Sources / Channel breakdown (calculateAllSourceROI) so
    // the top-line ROI reconciles with the per-source rows shown on the same tab
    // — instead of diverging on lead captured-value (initial + monthly). Active
    // sources only, matching that breakdown. This also inherits the helper's ET
    // date-bounded cost query (lead_source_costs.month is a DATE), so the current
    // month's logged costs are no longer dropped by a timestamp comparison.
    const sourceRoi = await leadAttribution.calculateAllSourceROI(start, end);
    const revenue = sourceRoi.reduce((s, r) => s + parseFloat(r.totalRevenue || 0), 0);
    const costTotal = sourceRoi.reduce((s, r) => s + parseFloat(r.totalCost || 0), 0);
    // CPA divides by the SAME attributed cohort as cost/revenue (sourced
    // conversions), not the all-leads `won` count — otherwise active-source cost
    // over all wins (incl. unattributed / inactive-source) understates CPA.
    const attributedConversions = sourceRoi.reduce((s, r) => s + (r.conversions || 0), 0);

    const cpa = attributedConversions > 0 ? Math.round(costTotal / attributedConversions * 100) / 100 : 0;
    const roi = costTotal > 0 ? Math.round((revenue - costTotal) / costTotal * 1000) / 10 : 0;

    res.json({
      total, won, lost, active, conversionRate,
      avgResponseTime, medianResponseTime, recentMedianResponseTime,
      avgSpeedToLead, openUnansweredCount, leadReach,
      speedToLeadSince: SPEED_TO_LEAD_FRESH_START ? SPEED_TO_LEAD_FRESH_START.toISOString() : null,
      costTotal: Math.round(costTotal * 100) / 100,
      revenue: Math.round(revenue * 100) / 100, cpa, roi,
      startDate: start, endDate: end,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/leads/analytics/by-source — ROI per source
router.get('/analytics/by-source', async (req, res, next) => {
  try {
    const { start_date, end_date, include_inactive } = req.query;
    // The Sources table requests inactive sources too (include_inactive=1); the
    // Analytics-tab panels call without it and stay active-only.
    const results = await leadAttribution.calculateAllSourceROI(
      start_date ? parseInclusiveStart(start_date) : undefined,
      parseInclusiveEnd(end_date),
      { includeInactive: include_inactive === '1' || include_inactive === 'true' },
    );
    res.json({ sources: results });
  } catch (err) { next(err); }
});

// GET /api/admin/leads/analytics/by-channel — ROI aggregated by channel
router.get('/analytics/by-channel', async (req, res, next) => {
  try {
    const { start_date, end_date } = req.query;
    const allROI = await leadAttribution.calculateAllSourceROI(
      start_date ? parseInclusiveStart(start_date) : undefined,
      parseInclusiveEnd(end_date),
    );

    const byChannel = {};
    for (const r of allROI) {
      const ch = r.source.channel || 'Other';
      if (!byChannel[ch]) {
        byChannel[ch] = { channel: ch, totalLeads: 0, conversions: 0, totalCost: 0, totalRevenue: 0, sources: 0 };
      }
      byChannel[ch].totalLeads += r.totalLeads;
      byChannel[ch].conversions += r.conversions;
      byChannel[ch].totalCost += r.totalCost;
      byChannel[ch].totalRevenue += r.totalRevenue;
      byChannel[ch].sources += 1;
    }

    const channels = Object.values(byChannel).map(ch => ({
      ...ch,
      conversionRate: ch.totalLeads > 0 ? Math.round(ch.conversions / ch.totalLeads * 1000) / 10 : 0,
      costPerLead: ch.totalLeads > 0 ? Math.round(ch.totalCost / ch.totalLeads * 100) / 100 : 0,
      costPerAcquisition: ch.conversions > 0 ? Math.round(ch.totalCost / ch.conversions * 100) / 100 : 0,
      roi: ch.totalCost > 0 ? Math.round((ch.totalRevenue - ch.totalCost) / ch.totalCost * 1000) / 10 : 0,
    }));

    res.json({ channels });
  } catch (err) { next(err); }
});

// GET /api/admin/leads/analytics/funnel — funnel stage counts
router.get('/analytics/funnel', async (req, res, next) => {
  try {
    const { start_date, end_date } = req.query;
    const start = start_date ? parseInclusiveStart(start_date) : startOfETMonth();
    const end = end_date ? parseInclusiveEnd(end_date) : new Date();

    // The same prospect population as the overview KPIs and the source
    // analytics (scopeToProspects): a suppressed rerun or a second win must
    // not make the Pipeline funnel's Won total exceed its KPI (codex #3834
    // r25 P2).
    const stages = await db('leads')
      .select('status')
      .count('* as count')
      .whereNull('deleted_at')
      .modify(scopeToProspects)
      .where('first_contact_at', '>=', start)
      .where('first_contact_at', '<=', end)
      .groupBy('status');

    const stageMap = {};
    for (const s of stages) stageMap[s.status] = parseInt(s.count, 10);

    const funnel = [
      { stage: 'new', label: 'New Leads', count: stageMap.new || 0 },
      { stage: 'contacted', label: 'Contacted', count: stageMap.contacted || 0 },
      { stage: 'estimate_sent', label: 'Estimate Sent', count: (stageMap.estimate_sent || 0) + (stageMap.estimate_viewed || 0) + (stageMap.negotiating || 0) },
      { stage: 'won', label: 'Won', count: stageMap.won || 0 },
      { stage: 'lost', label: 'Lost', count: stageMap.lost || 0 },
      { stage: 'unresponsive', label: 'Unresponsive', count: stageMap.unresponsive || 0 },
      { stage: 'disqualified', label: 'Disqualified', count: stageMap.disqualified || 0 },
    ];

    const totalEntering = (stageMap.new || 0) + (stageMap.contacted || 0) + (stageMap.estimate_sent || 0)
      + (stageMap.estimate_viewed || 0) + (stageMap.negotiating || 0)
      + (stageMap.won || 0) + (stageMap.lost || 0) + (stageMap.unresponsive || 0) + (stageMap.disqualified || 0) + (stageMap.duplicate || 0);

    res.json({ funnel, totalEntering });
  } catch (err) { next(err); }
});

// GET /api/admin/leads/analytics/response — response time vs conversion
router.get('/analytics/response', async (req, res, next) => {
  try {
    const { start_date, end_date } = req.query;
    const start = start_date ? parseInclusiveStart(start_date) : parseETDateTime(`${etDateString().slice(0, 4)}-01-01T00:00:00`);
    const end = end_date ? parseInclusiveEnd(end_date) : new Date();

    const leads = await db('leads')
      .whereNull('deleted_at')
      .whereNotNull('response_time_minutes')
      .modify(scopeToProspects)
      .where('first_contact_at', '>=', start)
      .where('first_contact_at', '<=', end);

    const buckets = [
      { label: '<5 min', min: 0, max: 5, total: 0, won: 0 },
      { label: '5-15 min', min: 5, max: 15, total: 0, won: 0 },
      { label: '15-30 min', min: 15, max: 30, total: 0, won: 0 },
      { label: '30-60 min', min: 30, max: 60, total: 0, won: 0 },
      { label: '1-4 hr', min: 60, max: 240, total: 0, won: 0 },
      { label: '4-24 hr', min: 240, max: 1440, total: 0, won: 0 },
      { label: '24+ hr', min: 1440, max: Infinity, total: 0, won: 0 },
    ];

    for (const lead of leads) {
      const m = lead.response_time_minutes;
      for (const b of buckets) {
        if (m >= b.min && m < b.max) {
          b.total++;
          if (lead.status === 'won') b.won++;
          break;
        }
      }
    }

    const result = buckets.map(b => ({
      label: b.label,
      total: b.total,
      won: b.won,
      conversionRate: b.total > 0 ? Math.round(b.won / b.total * 1000) / 10 : 0,
    }));

    // Return the window so the client can label this section — it defaults to
    // year-to-date (more data → more reliable conversion-by-speed buckets),
    // unlike the month-bounded overview/funnel/sources, and was previously
    // unlabeled so it read as "this month".
    res.json({ buckets: result, startDate: start, endDate: end });
  } catch (err) { next(err); }
});

// GET /api/admin/leads/analytics/lost — lost reasons analysis
router.get('/analytics/lost', async (req, res, next) => {
  try {
    const { start_date, end_date } = req.query;
    const start = start_date ? parseInclusiveStart(start_date) : parseETDateTime(`${etDateString().slice(0, 4)}-01-01T00:00:00`);
    const end = end_date ? parseInclusiveEnd(end_date) : new Date();

    // The staleness sweep parks quiet leads as 'unresponsive' with lost_reason
    // 'no_response'; count them as reasons too.
    const reasons = await db('leads')
      .select('lost_reason')
      .count('* as count')
      .whereNull('deleted_at')
      .whereIn('status', ['lost', 'unresponsive'])
      .where('first_contact_at', '>=', start)
      .where('first_contact_at', '<=', end)
      .groupBy('lost_reason')
      .orderBy('count', 'desc');

    const competitors = await db('leads')
      .select('lost_to_competitor')
      .count('* as count')
      .whereNull('deleted_at')
      .where('status', 'lost')
      .whereNotNull('lost_to_competitor')
      .where('first_contact_at', '>=', start)
      .where('first_contact_at', '<=', end)
      .groupBy('lost_to_competitor')
      .orderBy('count', 'desc');

    res.json({
      reasons: reasons.map(r => ({ reason: r.lost_reason || 'Not specified', count: parseInt(r.count, 10) })),
      competitors: competitors.map(c => ({ competitor: c.lost_to_competitor, count: parseInt(c.count, 10) })),
      // Year-to-date window (see /analytics/response) — returned so the client
      // labels it, since it differs from the month-bounded sections above.
      startDate: start,
      endDate: end,
    });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════════════════
// SOURCE MANAGEMENT (must be before /:id)
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/admin/leads/sources — all sources with current month lead count
router.get('/sources', async (req, res, next) => {
  try {
    const monthStart = startOfETMonth();

    // The same prospect population the source's ROI and the overview count
    // (scopeToProspects): the client derives the source conversion rate from
    // these raw counts, so a suppressed wizard rerun or a second win must not
    // dilute it here either (codex #3834 r16 P2). One grouped pass applies
    // the scope once per lead; four correlated COUNTs per source applied it
    // four times.
    const sourceCounts = db('leads')
      .whereNotNull('leads.lead_source_id')
      .whereNull('leads.deleted_at')
      .modify(scopeToProspects)
      .groupBy('leads.lead_source_id')
      .select(
        'leads.lead_source_id',
        db.raw('COUNT(*) FILTER (WHERE leads.first_contact_at >= ?) AS month_leads', [monthStart]),
        db.raw("COUNT(*) FILTER (WHERE leads.status = 'won' AND leads.first_contact_at >= ?) AS month_conversions", [monthStart]),
        db.raw('COUNT(*) AS total_leads'),
        db.raw("COUNT(*) FILTER (WHERE leads.status = 'won') AS total_conversions"),
      )
      .as('source_counts');
    // The planner prices this read in the tens of millions (the scope's
    // recursive walks), so Postgres would JIT-compile it on every call, yet
    // it reads Waves' leads in tens of milliseconds: JIT only adds compile
    // time. SET LOCAL lasts until the transaction ends.
    const sources = await db.transaction(async (trx) => {
      await trx.raw('SET LOCAL jit = off');
      return trx('lead_sources')
        .leftJoin(sourceCounts, 'source_counts.lead_source_id', 'lead_sources.id')
        .select(
          'lead_sources.*',
          trx.raw('COALESCE(source_counts.month_leads, 0) AS month_leads'),
          trx.raw('COALESCE(source_counts.month_conversions, 0) AS month_conversions'),
          trx.raw('COALESCE(source_counts.total_leads, 0) AS total_leads'),
          trx.raw('COALESCE(source_counts.total_conversions, 0) AS total_conversions'),
        )
        .orderBy('lead_sources.name');
    });

    res.json({ sources });
  } catch (err) { next(err); }
});

// GET /api/admin/leads/sources/:id — source detail with ROI
router.get('/sources/:id', async (req, res, next) => {
  try {
    const { start_date, end_date } = req.query;
    const roi = await leadAttribution.calculateSourceROI(
      req.params.id,
      start_date ? parseInclusiveStart(start_date) : undefined,
      parseInclusiveEnd(end_date),
    );
    if (!roi) return res.status(404).json({ error: 'Source not found' });

    const recentLeads = await db('leads')
      .where('lead_source_id', req.params.id)
      .whereNull('deleted_at')
      .orderBy('first_contact_at', 'desc')
      .limit(20);

    res.json({ ...roi, recentLeads });
  } catch (err) { next(err); }
});

// POST /api/admin/leads/sources — create source
router.post('/sources', async (req, res, next) => {
  try {
    const {
      name, source_type, channel, twilio_phone_number, twilio_phone_sid,
      domain, landing_page_url, gbp_location_id, cost_type,
      monthly_cost, cost_per_lead, setup_cost, notes,
    } = req.body;

    const [source] = await db('lead_sources').insert({
      name, source_type, channel,
      twilio_phone_number: twilio_phone_number ? leadAttribution.normalizePhone(twilio_phone_number) : null,
      twilio_phone_sid, domain, landing_page_url, gbp_location_id,
      cost_type: cost_type || 'free',
      monthly_cost: monthly_cost || 0,
      cost_per_lead: cost_per_lead || 0,
      setup_cost: setup_cost || 0,
      notes,
    }).returning('*');

    res.json({ source });
  } catch (err) { next(err); }
});

// PUT /api/admin/leads/sources/:id — update source
router.put('/sources/:id', async (req, res, next) => {
  try {
    const allowed = [
      'name', 'source_type', 'channel', 'twilio_phone_number', 'twilio_phone_sid',
      'domain', 'landing_page_url', 'gbp_location_id', 'cost_type',
      'monthly_cost', 'cost_per_lead', 'setup_cost', 'is_active', 'notes',
    ];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    if (updates.twilio_phone_number) updates.twilio_phone_number = leadAttribution.normalizePhone(updates.twilio_phone_number);
    updates.updated_at = new Date();

    const [source] = await db('lead_sources').where('id', req.params.id).update(updates).returning('*');
    if (!source) return res.status(404).json({ error: 'Source not found' });
    res.json({ source });
  } catch (err) { next(err); }
});

// POST /api/admin/leads/sources/:id/cost — log monthly cost
router.post('/sources/:id/cost', async (req, res, next) => {
  try {
    const { month, cost_amount, cost_category, notes } = req.body;
    const [cost] = await db('lead_source_costs').insert({
      lead_source_id: req.params.id,
      month: month || startOfETMonth(),
      cost_amount: cost_amount || 0,
      cost_category: cost_category || 'monthly_fee',
      notes,
    }).returning('*').onConflict(['lead_source_id', 'month', 'cost_category']).merge();

    res.json({ cost });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════════════════
// CAMPAIGN MANAGEMENT (must be before /:id)
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/admin/leads/campaigns — all campaigns
router.get('/campaigns', async (req, res, next) => {
  try {
    const campaigns = await db('marketing_campaigns')
      .leftJoin('lead_sources', 'marketing_campaigns.lead_source_id', 'lead_sources.id')
      .select(
        'marketing_campaigns.*',
        'lead_sources.name as source_name',
      )
      .orderBy('marketing_campaigns.created_at', 'desc');

    for (const c of campaigns) {
      if (c.lead_source_id && c.start_date) {
        const q = db('leads').where('lead_source_id', c.lead_source_id)
          .whereNull('deleted_at')
          .modify(scopeToProspects)
          .where('first_contact_at', '>=', c.start_date);
        if (c.end_date) q.where('first_contact_at', '<=', c.end_date);
        const counts = await q.clone().select(
          db.raw('COUNT(*) as total'),
          db.raw("SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) as won"),
        ).first();
        c.actual_leads = parseInt(counts?.total || 0);
        c.actual_conversions = parseInt(counts?.won || 0);
      } else {
        c.actual_leads = 0;
        c.actual_conversions = 0;
      }
    }

    res.json({ campaigns });
  } catch (err) { next(err); }
});

// POST /api/admin/leads/campaigns — create campaign
router.post('/campaigns', async (req, res, next) => {
  try {
    const {
      name, channel, lead_source_id, start_date, end_date,
      budget, target_leads, target_conversions, offer_details,
      utm_source, utm_medium, utm_campaign, notes,
    } = req.body;

    const [campaign] = await db('marketing_campaigns').insert({
      name, channel, lead_source_id: lead_source_id || null,
      start_date, end_date, budget: budget || 0,
      target_leads, target_conversions, offer_details,
      utm_source, utm_medium, utm_campaign, notes,
    }).returning('*');

    res.json({ campaign });
  } catch (err) { next(err); }
});

// PUT /api/admin/leads/campaigns/:id — update campaign
router.put('/campaigns/:id', async (req, res, next) => {
  try {
    const allowed = [
      'name', 'channel', 'lead_source_id', 'status', 'start_date', 'end_date',
      'budget', 'spend_to_date', 'target_leads', 'target_conversions',
      'offer_details', 'utm_source', 'utm_medium', 'utm_campaign', 'notes',
    ];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    updates.updated_at = new Date();

    const [campaign] = await db('marketing_campaigns').where('id', req.params.id).update(updates).returning('*');
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    res.json({ campaign });
  } catch (err) { next(err); }
});

function parseEstimateDataSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function estimateRowIsSendReady(row) {
  if (!row || row.status !== 'draft' || row.source === 'quote_wizard' || !row.hasShareLink) return false;
  try {
    // Share-link presence is verified above via SQL boolean (_est_has_link) and
    // enforced authoritatively at POST /estimates/:id/send; token bytes never leave Postgres.
    require('./admin-estimates')._internals.assertEstimateSendable(row, { requireShareLink: false });
    return true;
  } catch {
    return false;
  }
}

function buildEstimateRowForPreview(lead, estCols, estData) {
  return {
    id: lead.estimate_id,
    status: lead.estimate_status ?? null,
    source: estCols.source ?? null,
    monthly_total: estCols.monthly ?? null,
    annual_total: estCols.annual ?? null,
    onetime_total: estCols.onetime ?? null,
    pricing_authority: estCols.authority ?? null,
    hasShareLink: estCols.hasLink === true,
    archived_at: estCols.archivedAt ?? null,
    sent_at: estCols.sentAt ?? null,
    scheduled_at: estCols.scheduledAt ?? null,
    created_at: estCols.createdAt ?? null,
    estimate_data: estData,
  };
}

function previewMoney(primary, fallback) {
  return Number(primary) || Number(fallback) || 0;
}

function buildEstimatePreview(lead, estCols) {
  const estData = parseEstimateDataSafe(estCols.rawData) || {};
  const automation = estData.automation || {};
  const draft = automation.draftEstimateAutomation || {};
  const gate = automation.leadEstimateAutomation || {};
  const totals = draft.provisionalTotals || {};
  const estRow = buildEstimateRowForPreview(lead, estCols, estData);
  const reasons = [...(gate.review || []), ...(draft.review || [])].filter(Boolean);
  const uniqueReasons = [...new Set(reasons)];
  const defaultedMeasurements = draft.sizeSource === 'default' || uniqueReasons.includes('property_measurements_defaulted');
  return {
    status: estRow.status,
    source: estRow.source,
    monthly: previewMoney(estCols.monthly, totals.monthly),
    annual: previewMoney(estCols.annual, totals.annual),
    oneTime: previewMoney(estCols.onetime, totals.oneTimeTotal),
    provisional: String(estCols.authority ?? '').toUpperCase() !== 'SERVER',
    sendReady: !defaultedMeasurements && estimateRowIsSendReady(estRow),
    sizeSource: draft.sizeSource ?? null,
    measurements: draft.measurements ?? null,
    quoteRequiredReason: draft.quoteRequiredReason ?? estData.quoteRequiredReason ?? null,
    reviewReasons: uniqueReasons,
  };
}

function withEstimatePreview(rows = []) {
  return rows.map((row) => {
    const {
      _est_source: source,
      _est_monthly: monthly,
      _est_annual: annual,
      _est_onetime: onetime,
      _est_authority: authority,
      _est_has_link: hasLink,
      _est_archived_at: archivedAt,
      _est_sent_at: sentAt,
      _est_scheduled_at: scheduledAt,
      _est_created_at: createdAt,
      _est_data: rawData,
      ...lead
    } = row;
    if (!lead.estimate_id || archivedAt) return lead;
    const estCols = { source, monthly, annual, onetime, authority, hasLink, archivedAt, sentAt, scheduledAt, createdAt, rawData };
    return { ...lead, estimate_preview: buildEstimatePreview(lead, estCols) };
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// FOLLOW-UP QUEUE & APPROVE-FIRST 90-DAY WIN-BACK (must be before /:id)
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/admin/leads/followup-queue — ranked daily Follow-Up workspace
router.get('/followup-queue', async (req, res, next) => {
  try {
    const { getFollowUpQueue } = require('../services/lead-followup-queue');
    const winbackLimit = req.query.limit ? Number(req.query.limit) : undefined;
    const queue = await getFollowUpQueue({ winbackLimit });
    res.json(queue);
  } catch (err) { next(err); }
});

// POST /api/admin/leads/followup-queue/dismiss — dismiss/resolve one item
router.post('/followup-queue/dismiss', async (req, res, next) => {
  try {
    const { dismissFollowUpItem } = require('../services/lead-followup-queue');
    const actor = req.technician?.name || req.user?.email || 'admin';
    const result = await dismissFollowUpItem({
      leadId: req.body?.leadId,
      bucket: req.body?.bucket,
      reason: req.body?.reason,
      actor,
    });
    res.json(result);
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// POST /api/admin/leads/followup-queue/winback/approve — Approve-First 90d Win-Back (dark behind GATE_NEW_LEAD_FOLLOWUP_WINBACK)
router.post('/followup-queue/winback/approve', async (req, res, next) => {
  try {
    const { approveAndSendWinback } = require('../services/lead-followup-queue');
    const actor = req.technician?.name || req.user?.email || 'admin';
    const result = await approveAndSendWinback({
      leadIds: req.body?.leadIds,
      actor,
    });
    res.json(result);
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// LEAD MANAGEMENT (/:id routes last to avoid catching /sources, /campaigns, /analytics)
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/admin/leads — paginated list with filters
router.get('/', async (req, res, next) => {
  try {
    const {
      status, source, source_name, channel, search, sort = 'first_contact_at',
      order = 'desc', page = 1, limit = 50, start_date, end_date, id, estimate_attachable,
    } = req.query;
    if (id && Joi.string().uuid().validate(id).error) return res.status(400).json({ error: 'Invalid lead id' });

    let query = withPartnerJoin(db('leads').leftJoin('lead_sources', 'leads.lead_source_id', 'lead_sources.id'))
      .leftJoin('technicians', 'leads.assigned_to', 'technicians.id')
      // The initiating call's dialed number, for the website-only-line rule in
      // lead-source-evidence.js. twilio_call_sid is unique in call_log.
      .leftJoin('call_log as lead_call', 'lead_call.twilio_call_sid', 'leads.twilio_call_sid')
      .leftJoin('estimates', 'leads.estimate_id', 'estimates.id')
      .select(
        'leads.*',
        'lead_sources.name as source_name',
        'lead_sources.source_type',
        'lead_sources.channel as source_channel', ...PARTNER_LEAD_COLS,
        'lead_call.to_phone as call_dialed_phone',
        'estimates.status as estimate_status',
        'estimates.source as _est_source',
        'estimates.monthly_total as _est_monthly',
        'estimates.annual_total as _est_annual',
        'estimates.onetime_total as _est_onetime',
        'estimates.pricing_authority as _est_authority',
        db.raw("NULLIF(BTRIM(COALESCE(estimates.token, '')), '') IS NOT NULL as _est_has_link"),
        'estimates.archived_at as _est_archived_at',
        'estimates.sent_at as _est_sent_at',
        'estimates.scheduled_at as _est_scheduled_at',
        'estimates.created_at as _est_created_at',
        'estimates.estimate_data as _est_data',
        db.raw("technicians.name as assigned_name"),
      )
      .whereNull('leads.deleted_at');

    if (id) query = query.where('leads.id', id);

    // Virtual `open` filter (the Pipeline table's default view): every status
    // still being worked. Individual status values pass through unchanged.
    if (status === 'open') query = query.whereIn('leads.status', OPEN_LEAD_STATUSES);
    else if (status) query = query.where('leads.status', status);
    // Bell drill: the builder_warranty_expiring alert links here with this
    // param, and the SHARED predicate guarantees the list shows exactly the
    // leads the bell counted (window + open statuses + non-deleted). The
    // count query and the internal-lead exclusion are applied below, next to
    // the source drill's — pagination and membership must match the bell.
    const builderWarrantyDrill = req.query.builder_warranty === 'expiring';
    if (builderWarrantyDrill) {
      const { whereBuilderWarrantyExpiring } = require('../services/dashboard-alerts');
      query = whereBuilderWarrantyExpiring(query);
    }
    if (source) query = query.where('leads.lead_source_id', source);
    // Drill-down from the dashboard's Marketing Attribution panel, which groups by
    // lead_sources.name — so we filter by the exact display name to match that
    // bucket's population (names aren't unique across rows, but the panel and this
    // list are then consistent: both group/filter on name).
    if (source_name) query = query.where('lead_sources.name', source_name);
    if (channel) query = query.where('lead_sources.channel', channel);
    // ET-inclusive bounds for date-only params, so a dashboard drill window
    // (which includes the whole ET `to` day) matches the panel's count.
    const startDt = parseInclusiveStart(start_date);
    const endDt = parseInclusiveEnd(end_date);
    if (startDt && !isNaN(startDt)) query = query.where('leads.first_contact_at', '>=', startDt);
    if (endDt && !isNaN(endDt)) query = query.where('leads.first_contact_at', '<=', endDt);
    const shownAs = search ? await serviceTextsShownAs(search) : [];
    if (search) query.modify(applyLeadSearch, search, shownAs);
    // The estimate tool's lookup lists only leads a NEW estimate can attach to:
    //   - no customer record (a lead that has one is found through that customer);
    //   - no estimate yet (a save against a lead already linked to an estimate
    //     is refused by createOrReuseAdminEstimate);
    //   - a phone or an email (leadMatchesEstimateContact needs one to match).
    // Filtered here, before LIMIT, so a page of ineligible matches cannot hide
    // an eligible lead.
    const attachableOnly = estimate_attachable === '1' || estimate_attachable === 'true';
    const whereEstimateAttachable = (qb) => qb
      .whereNull('leads.customer_id')
      .whereNull('leads.estimate_id')
      .whereRaw("(NULLIF(TRIM(COALESCE(leads.phone, '')), '') IS NOT NULL OR NULLIF(TRIM(COALESCE(leads.email, '')), '') IS NOT NULL)");
    if (attachableOnly) query = whereEstimateAttachable(query);

    const validSorts = {
      first_contact_at: 'leads.first_contact_at',
      received: 'leads.first_contact_at',
      received_at: 'leads.first_contact_at',
      source: sourceEvidenceLabelSql(db),
      name: 'leads.first_name',
      status: 'leads.status',
      response_time: 'leads.response_time_minutes',
      monthly_value: 'leads.monthly_value',
    };
    const sortCol = validSorts[sort] || 'leads.first_contact_at';

    const pg = parseInt(page, 10) || 1;
    const lim = Math.min(parseInt(limit, 10) || 50, 200);

    const countQuery = db('leads')
      .leftJoin('lead_sources', 'leads.lead_source_id', 'lead_sources.id')
      .whereNull('leads.deleted_at');
    if (id) countQuery.where('leads.id', id);
    if (status === 'open') countQuery.whereIn('leads.status', OPEN_LEAD_STATUSES);
    else if (status) countQuery.where('leads.status', status);
    if (source) countQuery.where('leads.lead_source_id', source);
    if (source_name) countQuery.where('lead_sources.name', source_name);
    if (channel) countQuery.where('lead_sources.channel', channel);
    if (startDt && !isNaN(startDt)) countQuery.where('leads.first_contact_at', '>=', startDt);
    if (endDt && !isNaN(endDt)) countQuery.where('leads.first_contact_at', '<=', endDt);
    // Builder-warranty bell drill: the count must honor the same predicate as
    // the rows (codex P2 — an unfiltered count renders phantom pages), and
    // the internal-lead exclusion below must apply so the list matches the
    // bell's membership exactly.
    if (builderWarrantyDrill) {
      const { whereBuilderWarrantyExpiring } = require('../services/dashboard-alerts');
      whereBuilderWarrantyExpiring(countQuery);
    }
    // The source panel counts prospects (scopeToProspects: no non-engaged
    // rows, no second wins) — its drill shows the same population, so the
    // list matches the count the owner clicked (codex #3834 r24 P2).
    if (source_name) {
      query = query.modify(scopeToProspects);
      countQuery.modify(scopeToProspects);
    }
    // Dashboard drills (source panel + builder-warranty bell): mirror
    // excludeInternalLeads so the drilled rows match the count the owner
    // clicked. Scoped to the drill paths so the day-to-day list is unchanged.
    if ((source_name || builderWarrantyDrill) && INTERNAL_TEST_CUSTOMERS.length) {
      const excludeInternal = (qb) =>
        qb.whereNotIn(
          db.raw("LOWER(COALESCE(leads.first_name, '') || ' ' || COALESCE(leads.last_name, ''))"),
          INTERNAL_TEST_CUSTOMERS,
        );
      excludeInternal(query);
      excludeInternal(countQuery);
    }
    if (search) countQuery.modify(applyLeadSearch, search, shownAs);
    if (attachableOnly) whereEstimateAttachable(countQuery);
    const { count } = await countQuery.count('* as count').first();

    let leads = await query
      .orderBy(sortCol, order === 'asc' ? 'asc' : 'desc')
      // Source labels are often shared. Received time makes equal labels
      // useful and stable before the UUID tie-breaker.
      .modify((qb) => { if (sort === 'source') qb.orderBy('leads.first_contact_at', 'desc'); })
      .orderBy('leads.id', 'asc')
      .limit(lim)
      .offset((pg - 1) * lim);

    leads = withEstimatePreview(leads);
    res.json({
      leads: withSourceEvidence(await withServiceDisplay(leads)),
      total: parseInt(count, 10),
      page: pg,
      limit: lim,
      // Codex #4709 r6 P1: the Leads page reads the consultation gate once
      // here, at the page boundary, instead of probing it per expanded row.
      consultationLinksEnabled: require('../config/feature-gates').leadInspectionLinkLive(),
    });
  } catch (err) { next(err); }
});

// Manual intake shows possible existing records using the same contact
// match as estimate/lead linking. A shared contact never implies a merge.
router.get('/contact-matches', async (req, res, next) => {
  try {
    const { findUnconvertedLeadsByContact, findCustomerLinkedLeadsByContact } = require('../services/lead-estimate-link');
    const matches = (await Promise.all([
      findUnconvertedLeadsByContact(db, req.query.phone, req.query.email),
      findCustomerLinkedLeadsByContact(db, req.query.phone, req.query.email),
    ])).flat();
    res.json({ matches: matches.slice(0, 5).map(({ id, first_name, last_name, status, service_interest }) => ({
      id, first_name, last_name, status, service_interest,
    })), total: matches.length });
  } catch (err) { next(err); }
});

// POST /api/admin/leads — create lead manually
router.post('/', async (req, res, next) => {
  try {
    let validated;
    try {
      validated = await createLeadSchema.validateAsync(req.body);
    } catch (validationErr) {
      return res.status(400).json({ error: 'Invalid lead data' });
    }
    const {
      first_name, last_name, phone, email, address, city, zip,
      lead_source_id, lead_type, service_interest, urgency,
      is_residential, is_commercial, notes,
      builder_warranty_provider, builder_warranty_expires_on,
      referral_partner_id, partner_referral_meta,
    } = validated;

    const createPhoneProblem = nanpPhoneProblem(phone);
    if (createPhoneProblem) return res.status(400).json({ error: createPhoneProblem, code: 'INVALID_PHONE' });
    const partnerCheck = await resolveReferralPartnerInput(referral_partner_id);
    if (partnerCheck.error) return res.status(partnerCheck.status).json({ error: partnerCheck.error });
    const cleanPartnerMeta = partnerCheck.id ? sanitizePartnerReferralMeta(partner_referral_meta) : null;

    const [lead] = await db('leads').insert({
      first_name, last_name,
      phone: leadAttribution.normalizePhone(phone),
      email, address, city, zip,
      lead_source_id: lead_source_id || null,
      referral_partner_id: partnerCheck.id || null,
      partner_comms_hold: Boolean(partnerCheck.id),
      partner_referral_meta: cleanPartnerMeta ? JSON.stringify(cleanPartnerMeta) : null,
      lead_type: lead_type || 'walk_in',
      service_interest, urgency: urgency || 'normal',
      is_residential: is_residential !== false,
      is_commercial: is_commercial === true,
      builder_warranty_provider: builder_warranty_provider || null,
      builder_warranty_expires_on: builder_warranty_expires_on || null,
      first_contact_at: new Date(),
      first_contact_channel: 'manual',
      status: 'new',
    }).returning('*');

    await db('lead_activities').insert({
      lead_id: lead.id,
      activity_type: 'created',
      description: `Lead created manually by ${staffName(req)}`,
      performed_by: staffName(req),
      metadata: notes ? JSON.stringify({ notes }) : null,
    });

    res.json({ lead });
  } catch (err) { next(err); }
});

// GET /api/admin/leads/:id — single lead with activities
router.get('/:id', async (req, res, next) => {
  try {
    const lead = await withPartnerJoin(db('leads').leftJoin('lead_sources', 'leads.lead_source_id', 'lead_sources.id'))
      .leftJoin('technicians', 'leads.assigned_to', 'technicians.id')
      // The initiating call's dialed number, for the website-only-line rule in
      // lead-source-evidence.js. twilio_call_sid is unique in call_log.
      .leftJoin('call_log as lead_call', 'lead_call.twilio_call_sid', 'leads.twilio_call_sid')
      .select(
        'leads.*',
        'lead_sources.name as source_name',
        'lead_sources.source_type',
        'lead_sources.channel as source_channel', ...PARTNER_LEAD_COLS,
        'lead_call.to_phone as call_dialed_phone',
        db.raw("technicians.name as assigned_name"),
      )
      .where('leads.id', req.params.id)
      .whereNull('leads.deleted_at')
      .first();

    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const activities = await db('lead_activities')
      .where('lead_id', req.params.id)
      .orderBy('created_at', 'desc');

    const includeOutcomes = req.query.include_outcomes === '1';
    const relatedVisitsPromise = includeOutcomes
      ? loadLeadRelatedVisits(db, lead)
        .then((value) => ({ ok: true, value }))
        .catch((error) => ({ ok: false, error }))
      : null;

    // Recent calls for this lead, so the expanded lead card can show what the
    // caller actually asked for (transcript + recording) — the AI summary alone
    // is not enough to quote from, and it can fail outright ("AI extraction
    // returned invalid JSON"). Match by the lead's call SID when present, else
    // by 10-digit phone (same RIGHT-match the call pipeline uses to reuse
    // leads, so a call attached to a form lead is still found). Best-effort:
    // a call_log failure must never break the lead fetch.
    let calls = [];
    let associatedCallsAvailable = true;
    let associatedCallCount = 0;
    try {
      const digits = String(lead.phone || '').replace(/\D/g, '');
      let ten = digits.length >= 10 ? digits.slice(-10) : null;
      // Shared-line guard: the call pipeline deliberately splits different
      // callers on the same number into separate leads (name-conflict path in
      // lead-from-extraction.js). When another live lead shares this last-10,
      // a phone match could surface the OTHER person's transcript/recording on
      // this card — so fall back to exact call-SID linkage only.
      if (ten) {
        const shared = await db('leads')
          .whereNull('deleted_at')
          .whereNot('id', lead.id)
          .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [ten])
          .first('id');
        if (shared) ten = null;
      }
      {
        // No sid/phone guard around this query: a SID-less web lead without
        // a phone can still own STAMPED calls (email reuse), and the
        // metadata arm below is always present (codex P1 r13).
        // The sid AND phone arms all YIELD to a settled dissenting stamp
        // (codex P1 r14 sid + r15 phone, same precedence as the bridge and
        // whereCallStillLinked): a successful force-reprocess that
        // repointed this call to a DIFFERENT lead leaves the sid — and the
        // caller's phone — matching the obsolete row, and the unconditional
        // arms surfaced the same transcript on both cards, including the
        // lead the processor rejected. Settled = the same predicate as the
        // stamp inclusion arm; a mid-flight pass's provisional stamp does
        // not suppress the match. Every leg NULL-proof: a NULL
        // processing_status would make the NOT-group evaluate to SQL NULL
        // and silently drop the row.
        const settledDissentingStamp = function settledDissentingStamp() {
          this.whereRaw("metadata->>'lead_id' IS NOT NULL")
            .whereRaw("metadata->>'lead_id' != ?", [String(lead.id)])
            .whereNull('processing_token')
            // Legacy NULL status IS settled (codex P1): rows predating the
            // status column carry token NULL and status NULL, and the
            // established consumer predicate is
            // (status IS NULL OR status = 'processed'). Requiring
            // 'processed' let a legacy stamped call be dropped from its
            // CURRENT lead while still surfacing on the prior lead through
            // its stale sid/phone — the transcript on the wrong card, the
            // exact failure this dissent guard exists to prevent.
            .whereRaw("(processing_status IS NULL OR processing_status = 'processed')");
        };
        const settledLeadStamp = function settledLeadStamp() {
          this.whereRaw("metadata->>'lead_id' = ?", [String(lead.id)])
            .whereNull('processing_token')
            .whereRaw("(processing_status IS NULL OR processing_status = 'processed')");
        };
        // The phone arms below would match a sandbox bake-off from a lead's
        // number and surface its transcript as lead history (codex r15 P2).
        const associatedCallsQuery = require('../services/voice-agent/relay-protocol').whereNotSandboxCall(db('call_log'))
          .where(function () {
            if (lead.twilio_call_sid) {
              this.orWhere(function sidArm() {
                this.where('twilio_call_sid', lead.twilio_call_sid)
                  .whereNot(settledDissentingStamp);
              });
            }
            // Phone-less reuse: a later call that reused this lead carries a
            // DIFFERENT sid and no matchable phone — the processor links it
            // via the durable metadata stamp instead (the lead keeps its
            // original call's sid; codex P1, PR #3275). SETTLED stamps only
            // (processing_token IS NULL — same rule as the bridge): a
            // mid-flight pass's provisional stamp can still be cleared or
            // repointed, and surfacing it here could expose another
            // caller's transcript on the wrong lead card (pre-push P1 r3).
            this.orWhere(settledLeadStamp);
            if (ten) {
              this.orWhere(function phoneFromArm() {
                this.whereRaw("RIGHT(regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [ten])
                  .whereNot(settledDissentingStamp);
              });
              this.orWhere(function phoneToArm() {
                this.whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [ten])
                  .whereNot(settledDissentingStamp);
              });
            }
          });
        if (req.query.leadReview === '1' && lead.status === 'new') {
          const lifecycleStartMs = new Date(lead.first_contact_at || lead.created_at).getTime();
          if (Number.isFinite(lifecycleStartMs)) {
            const countRow = await associatedCallsQuery.clone()
              .where(function lifecycleOrExactCall() {
                this.where('created_at', '>=', new Date(lifecycleStartMs))
                  .orWhere(settledLeadStamp);
                // A call starts before the lead it creates. Exact linkage
                // keeps that initiating call; phone-only matches stay bounded.
                if (lead.twilio_call_sid) this.orWhere('twilio_call_sid', lead.twilio_call_sid);
              })
              .whereNotIn(db.raw('id::text'), verifiedContactCallIds(lead, activities))
              .count({ count: '*' })
              .first();
            associatedCallCount = Number(countRow?.count) || 0;
          }
        }
        const rows = await associatedCallsQuery
          .where(function () {
            this.whereNotNull('transcription').orWhereNotNull('recording_url');
          })
          .orderBy('created_at', 'desc')
          .limit(3)
          .select(
            'id', 'direction', 'duration_seconds', 'recording_sid',
            'recording_url', 'transcription', 'transcription_status', 'created_at',
          );
        // The raw Twilio recording_url stays server-side (the client plays via
        // the authenticated /admin/call-recordings/audio proxy by sid or id).
        calls = rows.map((c) => ({
          id: c.id,
          direction: c.direction,
          duration_seconds: c.duration_seconds,
          recording_sid: c.recording_sid,
          has_recording: !!c.recording_url,
          transcription: c.transcription,
          transcription_status: c.transcription_status,
          created_at: c.created_at,
        }));
      }
    } catch (e) {
      associatedCallsAvailable = false;
      console.error('[leads] call_log lookup failed (non-blocking):', e.message);
    }

    const response = await require('../services/field-finding-photo').withLeadFieldFinding({ lead: withSourceEvidence(await withServiceDisplay([lead]))[0], activities, calls }, lead, activities);
    if (includeOutcomes) {
      const outcome = await relatedVisitsPromise;
      if (outcome.ok) {
        const related = outcome.value;
        response.related_visits = related.items;
        response.related_visits_status = 'available';
        response.related_visits_has_more = related.hasMore;
      } else {
        const err = outcome.error;
        logger.warn('[leads] related visit outcomes unavailable', { leadId: lead.id, code: err?.code || 'unknown' });
        response.related_visits = null;
        response.related_visits_status = 'unavailable';
        response.related_visits_has_more = null;
      }
    }
    if (req.query.leadReview === '1') {
      response.linkedHistory = await require('../services/lead-linked-history').readLinkedLeadHistory(db, lead);
      try {
        response.reconciliation = await getLeadStatusReconciliation({
          database: db,
          lead,
          activities,
          associatedCallCount,
          associatedCallsAvailable,
        });
      } catch {
        logger.warn('[leads] status reconciliation preview unavailable', { leadId: lead.id });
        response.reconciliation = {
          mode: 'read_only',
          status: 'unavailable',
          current_status: lead.status,
          summary: 'Status reconciliation could not be loaded. No lead data was changed.',
          findings: [],
          scope: { kind: 'single_record', writes: false, global_sweep: false },
        };
      }
    }

    res.json(response);
  } catch (err) { next(err); }
});

// PUT /api/admin/leads/:id — update lead
router.put('/:id', async (req, res, next) => {
  try {
    const allowed = [
      'first_name', 'last_name', 'phone', 'email', 'address', 'city', 'zip',
      'lead_source_id', 'lead_type', 'service_interest', 'urgency',
      'is_residential', 'is_commercial', 'status', 'is_qualified',
      'disqualification_reason', 'assigned_to', 'estimate_id', 'customer_id',
      'monthly_value', 'initial_service_value', 'waveguard_tier',
      'next_follow_up_at', 'notes',
      'builder_warranty_provider', 'builder_warranty_expires_on',
      'referral_partner_id', 'partner_referral_meta',
    ];
    const existingLead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!existingLead) return res.status(404).json({ error: 'Lead not found' });

    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    if (updates.status !== undefined && !LEAD_STATUS_SET.has(updates.status)) {
      return res.status(400).json({ error: 'Invalid lead status' });
    }
    // Mirror the create-side shape rules: clearing sends '', which stores as
    // NULL; the expiry column is a calendar DATE, so only a date-shaped
    // string is accepted (a timestamp would smuggle a timezone into it).
    if (updates.builder_warranty_provider !== undefined) {
      const provider = String(updates.builder_warranty_provider || '').trim();
      if (provider.length > 80) return res.status(400).json({ error: 'Invalid builder warranty provider' });
      updates.builder_warranty_provider = provider || null;
    }
    if (updates.builder_warranty_expires_on !== undefined) {
      const expires = String(updates.builder_warranty_expires_on || '').trim();
      if (expires && !isRealCalendarDate(expires)) {
        return res.status(400).json({ error: 'builder_warranty_expires_on must be a real YYYY-MM-DD date' });
      }
      updates.builder_warranty_expires_on = expires || null;
    }
    // Only a number the operator is entering now is refused; an unchanged stored
    // number echoed back by a full-form save is not a new write.
    if (updates.phone && String(updates.phone).trim() !== String(existingLead.phone || '').trim()) {
      const phoneProblem = nanpPhoneProblem(updates.phone);
      if (phoneProblem) return res.status(400).json({ error: phoneProblem, code: 'INVALID_PHONE' });
    }
    if (updates.phone) updates.phone = leadAttribution.normalizePhone(updates.phone);
    // Codex round-6 P2: email_confirmed_at (below) is the sole provenance
    // signal a customer-less voicemail card's confirmation reads
    // (admin-triage.js's emailDisagreementConfirmed) — it must never stamp
    // on an unvalidated value. Clearing to blank stays a real, allowed
    // change (stores NULL); anything else must normalize to a real
    // address, or the request 400s before any write.
    if (updates.email !== undefined) {
      const rawEmail = String(updates.email || '').trim();
      if (!rawEmail) {
        updates.email = null;
      } else {
        const normalizedEmail = cleanValidEmailOrNull(rawEmail);
        if (!normalizedEmail) return res.status(400).json({ error: 'Invalid email address' });
        updates.email = normalizedEmail;
      }
    }
    // This PUT can also link a customer or set the assignee, so the convert and assign
    // routes' rules hold here: a new customer link only to a live customer, and a new
    // assignee only one the picker offers. A stored value echoed back is not a new write.
    if (updates.customer_id && String(updates.customer_id) !== String(existingLead.customer_id || '')) {
      if (Joi.string().uuid().validate(updates.customer_id).error) return res.status(400).json({ error: 'Invalid customer id' });
      const linkedCustomer = await db('customers').where('id', updates.customer_id).whereNull('deleted_at').first('id');
      if (!linkedCustomer) return res.status(404).json({ error: 'Customer not found' });
    }
    if (updates.assigned_to !== undefined && String(updates.assigned_to || '') !== String(existingLead.assigned_to || '')) {
      if (updates.assigned_to && Joi.string().uuid().validate(updates.assigned_to).error) return res.status(400).json({ error: 'Invalid technician id' });
      const assignee = await assertAssignableTechnician(updates.assigned_to || null);
      updates.assigned_to = assignee ? assignee.id : null;
    }
    const partnerErr = await applyReferralPartnerUpdates(updates);
    if (partnerErr) return res.status(partnerErr.status).json({ error: partnerErr.error });
    updates.updated_at = new Date();

    const performedBy = staffName(req);
    let previousStatus;
    const responseLead = await db.transaction(async (trx) => {
      const current = await trx('leads').where('id', req.params.id).whereNull('deleted_at').forUpdate().first();
      if (!current) return null;
      // 'handled' is system-set only, and a status change made from a view loaded
      // before the customer's booking closed the request never reopens it.
      // `seen_status`: the status the client SHOWED when staff acted (its page may be
      // hours old). No fallback (codex #5477 r14): a caller that does not say it saw
      // 'handled' (an older Leads tab, any other client) never moves a lead off it.
      const refusal = handledStatusRefusal(updates.status, req.body.seen_status, current.status, req.body.seen_updated_at, current.updated_at);
      if (refusal) return { refusal };
      previousStatus = current.status;
      // Email-specific correction provenance (Codex round-4 P1 on the
      // V1/V2 email-disagreement hold, PR #4802): stamped ONLY when the
      // email field itself actually changes, never on an unrelated field
      // edit (status/notes/assignment/...) that also happens to touch this
      // row's plain updated_at. admin-triage.js's emailDisagreementConfirmed
      // reads this for customer-less voicemail leads (no first_touch_holds
      // row to retarget) as the only available correction signal.
      // Compared normalized (pre-push audit P1): updates.email is already
      // trimmed + lowercased, so a legacy mixed-case stored value re-saved
      // unchanged must not read as a correction and falsely confirm a card.
      const currentEmailKey = String(current.email || '').trim().toLowerCase() || null;
      if (updates.email !== undefined && updates.email !== currentEmailKey) {
        updates.email_confirmed_at = new Date();
      }
      // If a partner-referred/held lead's contact identity changes under the row lock
      // without fresh direct_homeowner_opt_in === true on this request, revoke any
      // carried-over consent so the replacement recipient never inherits permission.
      const partnerLeadHeld = Boolean(
        updates.referral_partner_id || updates.partner_comms_hold || current.referral_partner_id || current.partner_comms_hold,
      );
      if (partnerLeadHeld) {
        const { last10Digits, parsePartnerReferralMeta } = require('../services/partner-referral-comms-hold');
        const phoneChanged = updates.phone !== undefined && last10Digits(updates.phone) !== last10Digits(current.phone);
        const emailChanged = updates.email !== undefined && (String(updates.email || '').trim().toLowerCase() || null) !== currentEmailKey;
        const customerChanged = updates.customer_id !== undefined && String(updates.customer_id || '') !== String(current.customer_id || '');
        const explicitFreshOptIn = req.body.partner_referral_meta && req.body.partner_referral_meta.direct_homeowner_opt_in === true;
        if ((phoneChanged || emailChanged || customerChanged) && !explicitFreshOptIn) {
          const nextMeta = { ...(parsePartnerReferralMeta(updates.partner_referral_meta !== undefined ? updates.partner_referral_meta : current.partner_referral_meta) || {}) };
          if (nextMeta.direct_homeowner_opt_in === true) {
            nextMeta.direct_homeowner_opt_in = false;
            updates.partner_referral_meta = JSON.stringify(nextMeta);
            updates.partner_comms_hold = true;
          }
        }
      }
      const statusChanged = updates.status && updates.status !== current.status;
      // Match booking/conversion semantics: first win owns the timestamp.
      // Reopening and retrying a manual win never re-dates earned revenue.
      if (updates.status === 'won') {
        updates.converted_at = current.converted_at || new Date();
        updates.is_qualified = true;
      }
      const [lead] = await trx('leads').where('id', req.params.id).whereNull('deleted_at').update(updates).returning('*');
      if (statusChanged && FIRST_RESPONSE_STATUSES.has(updates.status)) {
        await leadAttribution.logFirstResponse(req.params.id, { database: trx });
      }
      await trx('lead_activities').insert({
        lead_id: req.params.id,
        activity_type: statusChanged ? 'status_change' : 'updated',
        description: statusChanged
          ? `Status: ${current.status} → ${updates.status}`
          : `Lead updated: ${Object.keys(updates).filter(k => k !== 'updated_at').join(', ')}`,
        performed_by: performedBy,
        metadata: JSON.stringify({ ...updates, ...(statusChanged ? { previous_status: current.status } : {}) }),
      });
      return statusChanged ? trx('leads').where('id', lead.id).first() : lead;
    });
    if (!responseLead) return res.status(404).json({ error: 'Lead not found' });
    if (responseLead.refusal) return res.status(responseLead.refusal.code).json({ error: responseLead.refusal.error });

    // Existing best-effort funnel settlement runs after the atomic lead/history write.
    if (updates.status && updates.status !== previousStatus) {
      if (updates.status === 'won') await leadAttribution.settleWonFunnelRow(req.params.id, responseLead.customer_id || null);
      else await bridgeLeadFunnelStage(req.params.id, updates.status);
    }

    res.json({ lead: responseLead });
  } catch (err) { next(err); }
});

// DELETE /api/admin/leads/:id - remove a lead from the pipeline (SOFT delete).
// The row is stamped deleted_at/deleted_by and every live-lead query excludes
// it, so the lead disappears from the pipeline/analytics/matchers while the
// row and its lead_activities audit trail stay recoverable by an admin.
// Agent response history keeps its lead_id FK — the row still exists.
// Idempotent: deleting an already-deleted lead is a no-op success.
router.delete('/:id', async (req, res, next) => {
  try {
    const lead = await db('leads').where('id', req.params.id).first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (lead.deleted_at) return res.json({ success: true, deleted: true, alreadyDeleted: true });

    const performedBy = staffName(req);
    await db.transaction(async (trx) => {
      // Scoped to deleted_at IS NULL so a concurrent delete can't double-stamp
      // or double-log; 0 rows means the other request already handled it.
      const stamped = await trx('leads')
        .where({ id: req.params.id })
        .whereNull('deleted_at')
        .update({
          deleted_at: new Date(),
          deleted_by: req.technicianId || null,
          updated_at: new Date(),
        });
      if (stamped) {
        await trx('lead_activities').insert({
          lead_id: req.params.id,
          activity_type: 'deleted',
          description: `Lead removed from pipeline by ${performedBy}`,
          performed_by: performedBy,
          metadata: JSON.stringify({ deleted_by: req.technicianId || null }),
        });
      }
    });

    logger.info(`[leads] Soft-deleted lead ${req.params.id}`);
    res.json({ success: true, deleted: true });
  } catch (err) { next(err); }
});

// POST /api/admin/leads/:id/activity — log activity
router.post('/:id/activity', async (req, res, next) => {
  try {
    const { activity_type, description, metadata } = req.body;
    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const [activity] = await db('lead_activities').insert({
      lead_id: req.params.id,
      activity_type: activity_type || 'note',
      description: description || '',
      performed_by: staffName(req),
      metadata: metadata ? JSON.stringify(metadata) : null,
    }).returning('*');
    res.json({ activity });
  } catch (err) { next(err); }
});

// The card's pin as extra predicates on the win's own UPDATE: the lead is still unconverted, in the
// status and at the edit time the card showed, with the customer link it showed; the carded customer is
// live and unchanged (the columns the card showed); and the estimates the card listed are exactly the
// unowned ones this conversion will attach.
const CUSTOMER_SNAPSHOT_COLUMNS = ['first_name', 'last_name', 'company_name', 'phone', 'email', 'address_line1', 'city', 'zip'];
// The lead's contact columns the card showed (a contact or address edit does not always move updated_at).
const LEAD_SNAPSHOT_COLUMNS = ['first_name', 'last_name', 'phone', 'email', 'address', 'city', 'zip'];
function whereColumnsMatch(builder, columns, snapshot) {
  for (const column of columns) builder.whereRaw(`COALESCE(${column}::text, '') = ?`, [String(snapshot?.[column] ?? '')]);
  return builder;
}
// The lead's customer link and linked estimate, as the card showed them (null = none).
function whereLeadLinks(q, expected) {
  if (expected.customerId) q.where('customer_id', expected.customerId);
  else q.whereNull('customer_id');
  if (expected.estimateLinkId) q.where('estimate_id', expected.estimateLinkId);
  else q.whereNull('estimate_id');
}
// The lead's ad funnel rows are exactly the card's: the same count, and every card row (id|stage|customer) still there.
function whereFunnelMatches(q, expected) {
  const keys = expected.funnelKeys || [];
  q.whereRaw('(SELECT COUNT(*) FROM ad_service_attribution WHERE lead_id = leads.id) = ?', [keys.length]);
  q.whereRaw("(SELECT COUNT(*) FROM ad_service_attribution a WHERE a.lead_id = leads.id AND a.id::text || '|' || COALESCE(a.funnel_stage, '') || '|' || COALESCE(a.customer_id::text, '') = ANY (?::text[])) = ?", [keys, keys.length]);
}
function withExpectedLead(identity, expected, customerId) {
  // The page (no card version): the customer must still be live when the win writes, so a
  // soft delete that lands after the handler's read converts nothing.
  if (!expected) {
    return (q) => {
      identity(q);
      q.whereExists(db('customers').select(db.raw('1')).where('id', customerId).whereNull('deleted_at'));
    };
  }
  return (q) => {
    identity(q);
    q.whereNull('converted_at').where('status', expected.status)
      .whereRaw("date_trunc('milliseconds', updated_at) = ?::timestamptz", [new Date(expected.updatedAt).toISOString()]);
    whereLeadLinks(q, expected);
    whereColumnsMatch(q, LEAD_SNAPSHOT_COLUMNS, expected.lead);
    q.whereExists(whereColumnsMatch(db('customers').select(db.raw('1')).where('id', customerId).whereNull('deleted_at'), CUSTOMER_SNAPSHOT_COLUMNS, expected.customer));
    whereFunnelMatches(q, expected);
    // The approved estimates are all still unowned, and (lead with no linked estimate) no other unowned
    // estimate is tagged with this lead.
    const ids = expected.estimateIds || [];
    // ...each in the status the card showed.
    const keys = expected.estimateKeys || [];
    q.whereRaw("(SELECT COUNT(*) FROM estimates WHERE customer_id IS NULL AND id::text || '|' || COALESCE(status, '') = ANY (?::text[])) = ?", [keys, keys.length]);
    if (!expected.estimateLinked) {
      q.whereNotExists(db('estimates').select(db.raw('1')).whereNull('customer_id')
        .whereRaw('estimate_data::text LIKE ?', [`%${expected.leadId}%`]).whereRaw('id::text <> ALL (?::text[])', [ids]));
    }
  };
}

// POST /api/admin/leads/:id/convert — convert to customer
// Named so the Intelligence Bar's convert_lead card (convertLeadFromBar, below) runs this very handler.
const leadConvertHandler = async (req, res, next) => {
  try {
    const { customer_id, monthly_value, initial_service_value, waveguard_tier } = req.body;
    const customerId = typeof customer_id === 'string' ? customer_id.trim() : customer_id;
    if (!customerId) {
      return res.status(400).json({ error: 'customer_id is required to convert a lead' });
    }

    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    // A soft-deleted (or merged-away) customer is never a conversion target, from the page or the bar's card.
    const customer = await db('customers').where('id', customerId).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // Same stale-view rule as the PUT and mark-lost (codex #5477 r14): a request the
    // customer's booking closed after staff loaded it is not won from that view.
    // Judged on the status the client showed, and re-asserted in the win's own UPDATE.
    const seen = req.body.seen_status;
    const refusal = handledStatusRefusal('won', seen, lead.status, req.body.seen_updated_at, lead.updated_at);
    if (refusal) return res.status(refusal.code).json({ error: refusal.error });
    const won = await leadAttribution.markConverted(req.params.id, {
      customerId,
      monthlyValue: monthly_value,
      initialServiceValue: initial_service_value,
      waveguardTier: waveguard_tier,
      // Only 'handled' is excluded, unless it is the very close the page showed (any
      // other status converts exactly as before): the claim's where() takes a callback,
      // re-asserting it in the win's own UPDATE. The Intelligence Bar's card adds the exact
      // lead version it showed (req.ibExpectedLead, set only by convertLeadFromBar; the page
      // never sets it, so the page's claim is unchanged).
      onlyIfIdentity: withExpectedLead(unlessHandledSince(seen, req.body.seen_updated_at), req.ibExpectedLead, customerId),
      ...(req.ibExpectedLead ? { approvedEstimateIds: req.ibExpectedLead.estimateIds } : {}),
    });
    if (won === false) return res.status(409).json({ error: 'This lead changed since the page loaded (it may have closed on its own when the customer booked online). Reload to see it.' });
    const updatedLead = await db('leads').where('id', req.params.id).first();
    res.json({ lead: updatedLead });
  } catch (err) { next(err); }
};
router.post('/:id/convert', leadConvertHandler);

// POST /api/admin/leads/:id/lost — mark lost
router.post('/:id/lost', async (req, res, next) => {
  try {
    const { reason, competitor, notes } = req.body;
    const existing = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!existing) return res.status(404).json({ error: 'Lead not found' });
    // A request the customer's booking closed ('handled') after staff loaded it is not
    // theirs to mark lost from that stale view (codex #5477 r13): judged on the status
    // the client showed, and re-asserted in the write itself.
    const seen = req.body.seen_status; // explicit only (see the PUT)
    const refusal = handledStatusRefusal('lost', seen, existing.status, req.body.seen_updated_at, existing.updated_at);
    if (refusal) return res.status(refusal.code).json({ error: refusal.error });
    const marked = await leadAttribution.markLost(req.params.id, { reason, competitor, notes, onlyIf: unlessHandledSince(seen, req.body.seen_updated_at) });
    if (marked === false) return res.status(409).json({ error: 'This lead changed since the page loaded (it may have closed on its own when the customer booked online, or been deleted). Reload to see it.' });
    const lead = await db('leads').where('id', req.params.id).first();
    res.json({ lead });
  } catch (err) { next(err); }
});

// POST /api/admin/leads/:id/assign — assign to tech
router.post('/:id/assign', async (req, res, next) => {
  try {
    const { technician_id } = req.body;
    // null or '' unassigns on purpose; a missing key is a request that picked no one.
    if (technician_id === undefined) return res.status(400).json({ error: 'Pick a technician, or send technician_id: null to unassign' });
    if (technician_id && Joi.string().uuid().validate(technician_id).error) return res.status(400).json({ error: 'Invalid technician id' });
    // The tech must exist and take field assignments (the picker's own list), checked before the
    // lead changes: an unknown id answers 422 TECH_NOT_ASSIGNABLE and leaves the lead as it was.
    const tech = await assertAssignableTechnician(technician_id || null);
    const [lead] = await db('leads').where('id', req.params.id).whereNull('deleted_at').update({
      assigned_to: tech ? tech.id : null,
      updated_at: new Date(),
    }).returning('*');

    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    await db('lead_activities').insert({
      lead_id: req.params.id,
      activity_type: 'assigned',
      // technicians has one `name` column (no first_name / last_name).
      description: tech ? `Assigned to ${tech.name}` : 'Unassigned',
      performed_by: staffName(req),
    });
    res.json({ lead });
  } catch (err) { next(err); }
});

// GET /api/admin/leads/:id/consultation-link — availability probe for the
// Leads-page row expand (lead-inspection-link-scope.md §4), dark behind
// GATE_LEAD_INSPECTION_LINK. Read-only (pre-push Codex P2): simply
// expanding a lead row must not mint a live 14-day bearer short code —
// this reports { available, reason } (gate live, lead still open, has a
// phone, template active) without ever calling buildLeadConsultationLink's
// createShortCode. The actual mint is POST /:id/consultation-link below,
// fired only on the Send consultation link click.
router.get('/:id/consultation-link', async (req, res, next) => {
  try {
    // A malformed id is a 400 before any UUID-column query (Codex #4709
    // r12 P2), never a Postgres uuid-syntax 500.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(req.params.id))) {
      return res.status(400).json({ error: 'Invalid lead id' });
    }
    const { consultationLinkAvailable } = require('../services/lead-consultation-link');
    const availability = await consultationLinkAvailable(req.params.id);
    res.json(availability);
  } catch (err) { next(err); }
});

// POST /api/admin/leads/:id/consultation-link — mints (or reuses, per
// short-url.js's own existing-code lookup) the actual consultation link,
// rendered via the admin-editable lead_consultation_link SMS template and
// ready to drop straight into the existing text composer for the
// unchanged POST /:id/send-sms below — no new send path there. Separate
// from the read-only GET above precisely so the mint only happens on the
// Send click, not on every row expand.
router.post('/:id/consultation-link', async (req, res, next) => {
  try {
    // A malformed id is a 400 before any UUID-column query (Codex #4709
    // r12 P2), never a Postgres uuid-syntax 500.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(req.params.id))) {
      return res.status(400).json({ error: 'Invalid lead id' });
    }
    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first('id', 'first_name', 'status', 'converted_at');
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const { isOpenLeadRow } = require('../services/lead-statuses');
    if (!isOpenLeadRow(lead)) {
      return res.json({ url: null, line: '', reason: 'That lead has already converted or closed' });
    }
    const { buildLeadConsultationSmsLine } = require('../services/lead-consultation-link');
    const result = await buildLeadConsultationSmsLine(lead.id, lead.first_name);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/admin/leads/:id/send-sms — send SMS to lead via Twilio
// attachments (mediaUrls + mediaAttachments) and fromNumber: same shape and
// same validation as POST /admin/communications/sms, since a consultation
// link with no resolved customer routes its Communications-composer send
// through THIS route instead, for the lead_activities audit trail below
// (pre-push Codex P1 on the consultation-link lane — the composer sent
// {to, message} only, so media silently vanished and an operator-picked
// fromNumber was ignored while the UI reported success). Both flow through
// the SAME shared send helper the generic route uses (sendCustomerMessage →
// providers/twilio-sms.js, which reads metadata.fromNumber / .mediaUrls /
// .media) — nothing route-specific is duplicated.
const { isUsPhone } = require('../services/lead-consultation-link');

router.post('/:id/send-sms', async (req, res, next) => {
  // codex #5196 round-3 P2: declared above the try block (not inside it) so
  // the catch below can see it too — a throw that reached onDispatchStart
  // must get the same definite-failure cleanup as the resolved-result path.
  let consultationAttemptId = null;
  try {
    const { message, mediaUrls, mediaAttachments, fromNumber } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });

    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!lead.phone) return res.status(400).json({ error: 'Lead has no phone number' });
    if (req.body.to && leadAttribution.normalizePhone(req.body.to) !== leadAttribution.normalizePhone(lead.phone)) {
      return res.status(409).json({ error: 'The lead phone changed. Reopen messages before sending.' });
    }

    const { resolveVerifiedOutboundAttachments } = require('../services/sms-media');
    const hasRawMediaUrls = Array.isArray(mediaUrls) && mediaUrls.some((u) => typeof u === 'string' && u.trim());
    const rawAttachments = Array.isArray(mediaAttachments) ? mediaAttachments : [];
    if (hasRawMediaUrls && rawAttachments.length === 0) {
      return res.status(400).json({ error: 'Raw mediaUrls are not supported; upload attachments via /attach' });
    }
    const resolvedMedia = await resolveVerifiedOutboundAttachments(rawAttachments);
    if (resolvedMedia.error) {
      return res.status(resolvedMedia.status || 400).json({ error: resolvedMedia.error });
    }
    const { media, mediaUrls: verifiedMediaUrls } = resolvedMedia;
    // Twilio caps a single MMS at 5MB total across all media — same check
    // and message as the generic route, so an attachment rejected here
    // reads the same to the operator whichever composer sent it.
    const MAX_TOTAL_MEDIA_BYTES = 5 * 1024 * 1024;
    const totalMediaBytes = media.reduce((sum, m) => sum + (Number(m.size) || 0), 0);
    if (media.length > 0 && totalMediaBytes > MAX_TOTAL_MEDIA_BYTES) {
      return res.status(413).json({
        error: `Attachments total ${(totalMediaBytes / 1024 / 1024).toFixed(1)}MB, over Twilio's 5MB per-message limit`,
      });
    }
    const TWILIO_NUMBERS = require('../config/twilio-numbers');
    if (fromNumber && !TWILIO_NUMBERS.findByNumber(fromNumber)) {
      return res.status(400).json({ error: 'fromNumber must be a Waves Twilio number' });
    }
    // A website-only line texts only someone who already called or texted it.
    const websiteLineBlock = await require('../services/website-line-contact').websiteLineRefusal(fromNumber, lead.phone);
    if (websiteLineBlock) return res.status(400).json({ error: websiteLineBlock, code: 'WEBSITE_LINE_FIRST_CONTACT' });

    // A consultation link inserted here can go stale by the time the
    // operator actually sends (gate flipped off, the lead closed/converted,
    // or the 14-day token itself expired) — re-checked at THIS send
    // boundary the same way the generic /admin/communications/sms route's
    // bearerLinkSendCheck re-checks every other bearer kind (pre-push
    // Codex P1). Shared function, called directly here rather than the
    // whole bearerLinkSendCheck, which needs customer/account context this
    // route doesn't have.
    // The SAME send-time check the Communications route runs (Codex #4709
    // r9 local P1): every bearer re-check (consultation included, bound to
    // THIS lead), the US-only rule, and the shared customer-owner recovery
    // — a number exactly one live customer owns is that customer's text, so
    // their notification preferences apply; an ambiguous number is refused.
    const { bearerLinkSendCheck } = require('../services/composer-customer-links');
    // The lead's OWN linked customer is the trusted owner when it is live and
    // its current phone is this destination (Codex #4709 r11 P2): a
    // household of customers sharing the number is otherwise ambiguous to
    // the generic owner recovery and every send would 409.
    const destLast10 = String(lead.phone || '').replace(/\D/g, '').slice(-10);
    let linkedOwnerId = null;
    if (lead.customer_id) {
      const linked = await db('customers').where({ id: lead.customer_id }).whereNull('deleted_at').first('id', 'phone');
      // Full phone identity (Codex #4709 r20 P1): an international customer
      // number sharing the lead's last ten digits is a different phone.
      const { phoneIdentityKey } = require('../utils/phone');
      if (linked && phoneIdentityKey(linked.phone) && phoneIdentityKey(linked.phone) === phoneIdentityKey(lead.phone)) linkedOwnerId = linked.id;
    }
    const bearerCheck = await bearerLinkSendCheck(
      message,
      destLast10,
      { trustedCustomerId: linkedOwnerId, usDestination: isUsPhone(lead.phone), expectedLeadId: lead.id },
    );
    if (!bearerCheck.ok) {
      return res.status(409).json({ error: bearerCheck.error });
    }
    const ownerCustomerId = linkedOwnerId || bearerCheck.customerId || null;

    const { sendManualCustomerSms } = require('../services/messaging/send-manual-customer-sms');
    const { insertConsultationLinkAttempt, deleteConsultationLinkAttempt } = require('../services/call-booking-link-text');
    // codex #5196 P1: durable pre-provider evidence for THIS send, written
    // only when it carries a validated consultation link (same condition
    // that runs the race guard below) — see insertConsultationLinkAttempt's
    // own doc comment. consultationAttemptId is declared above the try
    // block (round-3 P2) so onDispatchAbort, the post-send definite-failure
    // cleanup below, AND the catch cleanup all delete exactly this attempt,
    // never a sibling one.
    // Staff reply: the interlocked wrapper, so it never crosses an automatic reply on the thread.
    const sendResult = await sendManualCustomerSms({
      to: lead.phone,
      body: message,
      channel: 'sms',
      audience: ownerCustomerId ? 'customer' : 'lead',
      purpose: 'conversational',
      leadId: lead.id,
      ...(ownerCustomerId ? { customerId: ownerCustomerId } : {}),
      identityTrustLevel: ownerCustomerId ? 'phone_matches_customer' : 'phone_provided_unverified',
      // Send-window operator provenance: this is the Leads-page manual
      // send — an authenticated operator typed and clicked this message,
      // so it's allowlisted in validators/send-window.js like the other
      // admin compose surfaces.
      entryPoint: 'admin_leads_send_sms',
      // codex #5018 r15 P2, closed by its own r16/r17 follow-up (pre-push
      // Codex r1 P1: narrowed to consultation-carrying sends only — this
      // route is the general Leads-page send-sms path, not a consultation-
      // link-only one, and an unconditional race guard blocked every
      // ordinary reply for the whole race window after any link had gone
      // out): a staff-typed message that carries a validated consultation
      // link (bearerCheck.consultationLeadId — the SAME check just above
      // already resolved it, bound to this exact lead) can race
      // call-booking-link-text.js's own worker — its final linkSentRecently
      // check and this send could interleave, both landing as if the other
      // never happened. The SAME phone-locked handoff that lane's own
      // automated send already uses (lockSmsPhone, matching
      // applyInboundOptout's own key) serializes the two, and — now that
      // the lock is held — this route re-runs THAT lane's own
      // linkSentRecently read on the SAME held connection, scoped to
      // MANUAL_SEND_RACE_GUARD_WINDOW_MS (minutes, not the lane's own
      // 14-day dedupe window): manual semantics are otherwise UNCHANGED —
      // staff can always resend an OLDER link, and a plain-text reply with
      // no link is never touched by this check at all — only a link
      // delivery landing in this same tiny race window is refused (409,
      // below).
      //
      // codex #5196 P1: onDispatchStart/onDispatchAbort write and clear the
      // shared consultation_link_send_attempts row at twilio.js's own REAL
      // attempt boundary — the durable evidence that closes the gap where
      // Twilio accepts this send but the transaction below then fails to
      // commit, releasing lockSmsPhone before a queued worker or composer
      // send can see either the rolled-back sms_log row or this marker.
      // Only when this send carries a validated consultation link — the
      // SAME condition that runs the race guard just below.
      onDispatchStart: bearerCheck.consultationLeadId ? (async () => {
        consultationAttemptId = await insertConsultationLinkAttempt({
          leadId: bearerCheck.consultationLeadId, toPhone: lead.phone, source: 'admin_leads_send_sms',
        });
      }) : undefined,
      onDispatchAbort: bearerCheck.consultationLeadId ? (() => deleteConsultationLinkAttempt(consultationAttemptId)) : undefined,
      // codex #5196 r4 P2: fires instead of onDispatchAbort when Twilio
      // rejects the send outright, while lockSmsPhone below is still held —
      // same cleanup, same condition.
      onDispatchRejected: bearerCheck.consultationLeadId ? (() => deleteConsultationLinkAttempt(consultationAttemptId)) : undefined,
      withSmsHandoff: (dispatch) => db.transaction(async (trx) => {
        await lockSmsPhone(trx, lead.phone);
        if (bearerCheck.consultationLeadId) {
          const { linkSentRecently, MANUAL_SEND_RACE_GUARD_WINDOW_MS } = require('../services/call-booking-link-text');
          // codex #5196 P2: matchPhone scopes this manual-window check to
          // THIS send's own destination (lead.phone) — the lead-wide check
          // used to refuse a send to a NEW number just because the OLD
          // number got this link inside the same window (e.g. the lead's
          // phone was corrected right after a send).
          if (await linkSentRecently(trx, bearerCheck.consultationLeadId, new Date(), { windowMs: MANUAL_SEND_RACE_GUARD_WINDOW_MS, matchPhone: lead.phone })) {
            return { ok: false, code: 'LINK_SENT_RECENTLY_RACE', reason: 'A booking link was just texted to this number a moment ago', retryable: false };
          }
        }
        return dispatch(trx);
      }),
      // codex #5018 structural fix (post-r7): opts INTO twilio.js's in-
      // transaction sms_log insert so linkSentRecently (this send's own
      // race target above) sees the evidence before the phone lock
      // releases. Safe: this handoff takes only the advisory lockSmsPhone
      // above — no row lock (customers, leads, etc.) is held before the
      // insert takes sms_log's customer_id FK KEY SHARE, so there is
      // nothing for that KEY SHARE to invert against.
      logInHandoff: true,
      metadata: {
        original_message_type: 'lead_outreach',
        adminUserId: req.technicianId,
        fromNumber: fromNumber || undefined,
        mediaUrls: verifiedMediaUrls.length ? verifiedMediaUrls : undefined,
        allowMediaUrls: verifiedMediaUrls.length > 0,
        media,
      },
    });
    const { isRealProviderSend, isAmbiguousProviderOutcome } = require('../services/sms-auto-send');
    // codex #5196: a DEFINITE failure (never a real provider send, never
    // ambiguous — the pending/still-settling provider outcomes keep their
    // row) clears the attempt row written above. The race-guard refusal
    // below never reaches here with a row to clean — onDispatchStart is
    // never invoked when withSmsHandoff returns before calling dispatch().
    if (consultationAttemptId != null && !isRealProviderSend(sendResult) && !isAmbiguousProviderOutcome(sendResult)) {
      await deleteConsultationLinkAttempt(consultationAttemptId);
    }
    // The manual-send race guard above (LINK_SENT_RECENTLY_RACE) is its own
    // refusal, not the generic blocked-send 422: 409 matches the "conflict
    // with something that just happened" the composer route below returns
    // for the same race.
    if (sendResult.code === 'LINK_SENT_RECENTLY_RACE') {
      return res.status(409).json({ error: sendResult.reason });
    }
    if (sendResult.blocked || !isRealProviderSend(sendResult)) {
      return res.status(422).json(sendResult);
    }

    // Audit row + first-response stamp + new→contacted transition — the
    // SAME function admin-communications.js's POST /sms calls for a
    // consultation send that resolved a lead with no customer (pre-push
    // Codex P1), so the two routes can never drift on what this records.
    const { recordLeadSmsOutreach } = require('../services/lead-outreach');
    const updated = await recordLeadSmsOutreach({
      leadId: req.params.id,
      message,
      performedBy: staffName(req),
    });
    res.json({ lead: updated, sent: true, providerMessageId: sendResult.providerMessageId });
  } catch (err) {
    // codex #5196 round-3 P2: same definite-failure cleanup as the
    // resolved-result path above, for a throw that reached (or passed
    // through) onDispatchStart — matches admin-communications.js's own
    // catch cleanup so the two routes can't drift.
    if (consultationAttemptId != null) {
      const { isRealProviderSend, isAmbiguousProviderOutcome } = require('../services/sms-auto-send');
      if (!isRealProviderSend(err?.providerOutcome) && !isAmbiguousProviderOutcome(err?.providerOutcome)) {
        const { deleteConsultationLinkAttempt } = require('../services/call-booking-link-text');
        await deleteConsultationLinkAttempt(consultationAttemptId);
      }
    }
    next(err);
  }
});

// POST /api/admin/leads/:id/schedule-callback — schedule a callback for a lead
router.post('/:id/schedule-callback', async (req, res, next) => {
  try {
    const { date, time, notes } = req.body;
    if (!date || !time) return res.status(400).json({ error: 'Date and time are required' });

    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    if (!isRealCalendarDate(date) || typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      return res.status(400).json({ error: 'A valid date and time are required' });
    }
    const callbackAt = parseETDateTime(`${date}T${time}`);
    const callbackParts = etParts(callbackAt);
    const [hour, minute] = time.split(':').map(Number);
    if (etDateString(callbackAt) !== date || callbackParts.hour !== hour || callbackParts.minute !== minute) {
      return res.status(400).json({ error: 'The selected time does not exist in Eastern time' });
    }
    // The fall-back Sunday repeats 1:00-1:59 AM ET (once in EDT, once in
    // EST): a wall time that occurs twice round-trips cleanly under BOTH
    // offsets, so the gap check above cannot see it, and parseETDateTime
    // silently keeps the first (EDT) occurrence — an hour away from what the
    // operator may have meant. Reject the ambiguity the way
    // parseQuotedETDeadline does instead of storing a guess (codex round-3
    // P2).
    if (etWallClockOccurrences(callbackAt) !== 1) {
      return res.status(400).json({ error: 'That time happens twice in Eastern time on the daylight saving change — pick a time outside 1:00–1:59 AM' });
    }
    const saved = await db.transaction(async (trx) => {
      const changed = await trx('leads').where('id', req.params.id).whereNull('deleted_at').update({
        next_follow_up_at: callbackAt,
        updated_at: new Date(),
      });
      if (!changed) return false;
      await trx('lead_activities').insert({
        lead_id: req.params.id,
        activity_type: 'callback_scheduled',
        description: `Callback scheduled for ${callbackAt.toLocaleString('en-US', { timeZone: 'America/New_York' })}${notes ? ' — ' + notes : ''}`,
        performed_by: staffName(req),
        metadata: JSON.stringify({ date, time, notes, callback_at: callbackAt.toISOString() }),
      });
      return true;
    });
    if (!saved) return res.status(404).json({ error: 'Lead not found' });

    const updated = await db('leads').where('id', req.params.id).first();
    res.json({ lead: updated });
  } catch (err) { next(err); }
});

// POST /api/admin/leads/:id/schedule-appointment — book an appointment for a lead.
// Auto-creates (or reuses) a customer from the lead, creates the scheduled
// service, and marks the lead converted.
router.post('/:id/schedule-appointment', async (req, res, next) => {
  try {
    const { date, time, serviceType, serviceId, technicianId, notes, durationMinutes } = req.body;
    // Explicit repeat booking on an already-converted lead (client sends it
    // when the card already shows a linked customer). Without it, any convert
    // of a converted lead is a double-submit/retry and is rejected.
    const rebook = req.body.rebook === true;
    // Email-match account selection (admin-confirmed, never implicit):
    //  - attachToAccountId: attach ONLY if it equals the account the lead's
    //    email resolves to under the lock (re-resolved server-side);
    //  - createSeparateAccount: explicit opt-out of email matching.
    // Account selection is ADMIN-only (same predicate as admin-auth's
    // requireAdmin: req.techRole === 'admin'). A technician's
    // attachToAccountId / createSeparateAccount are ignored, and an email
    // match surfaces as EMAIL_MATCH_ADMIN_REQUIRED with no match details —
    // the tech-scoped directory never shows other customers' account data.
    const isAdmin = req.techRole === 'admin';
    const attachToAccountId = isAdmin && typeof req.body.attachToAccountId === 'string' && req.body.attachToAccountId.trim()
      ? req.body.attachToAccountId.trim() : null;
    const createSeparateAccount = isAdmin && req.body.createSeparateAccount === true;
    // Third confirm: create the separate customer even though a live phone
    // match exists (admin-only, only meaningful with createSeparateAccount).
    const ignorePhoneMatch = isAdmin && req.body.ignorePhoneMatch === true;
    if (!date || !time) return res.status(400).json({ error: 'Date and time are required' });
    // A real YYYY-MM-DD, today or later (ET), before any database work: an impossible or
    // malformed string never reaches the occupancy reads or the DATE column, and a lead's
    // appointment is never booked into a day that has already passed. These are the three
    // checks of datetime-et's validScheduleDate, except that a time tail is refused rather
    // than dropped, because `date` is written to scheduled_date exactly as sent.
    if (!isRealCalendarDate(date)) return res.status(400).json({ error: 'Date must be a real calendar date (YYYY-MM-DD)' });
    if (date < etDateString()) return res.status(400).json({ error: 'That date has passed. Pick today or a later date.' });
    // Appointment windows start on the hour (owner rule 2026-07-27) — reject
    // rather than floor: silently moving the time would book a different slot
    // than the admin confirmed to the customer. This also closes the old
    // malformed-time path that booked with window_start = null.
    if (!/^([01]\d|2[0-3]):00$/.test(time)) {
      return res.status(400).json({ error: 'Appointment windows start on the hour (HH:00)' });
    }
    const svcType = typeof serviceType === 'string' ? serviceType.trim() : '';
    if (!svcType) return res.status(400).json({ error: 'Service type is required' });

    const lead = await db('leads').where('id', req.params.id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    // The catalog row (when the client sent one): duration default + the
    // assessment check below.
    let catalogService = null;
    if (serviceId) {
      try {
        catalogService = await db('services').where({ id: serviceId }).first();
      } catch (e) { logger.warn(`[leads] service lookup failed: ${e.message}`); }
    }

    // Resolve appointment duration: explicit override → service default → 60 min.
    let duration = Number.parseInt(durationMinutes, 10);
    if (!Number.isInteger(duration) || duration <= 0) {
      duration = catalogService?.default_duration_minutes || 60;
    }

    // A Waves Assessment is NOT a win (owner ruling 2026-09-08,
    // services/assessment-booking.js): the owner goes out to look and quote,
    // nothing has sold. The booking still claims the lead for the customer
    // (so it can't be reused elsewhere) and logs on its timeline, but the
    // lead never becomes won, the customer row keeps its lead stage, and no
    // member_since / funnel 'won' is stamped. New advances to contacted;
    // estimate and closed states are preserved. The deal converts when the
    // quote is accepted or a paid service books, like every other path.
    const { isAssessmentServiceType, isAssessmentServiceRow } = require('../services/assessment-booking');
    const assessmentVisit = isAssessmentServiceType(svcType) || isAssessmentServiceRow(catalogService);

    // Compute the time window from start + duration.
    const windowStart = /^\d{2}:\d{2}$/.test(time) ? time : null;
    // Appointment windows start ON THE HOUR (owner rule; Codex #3109 r37 —
    // this convert path was the remaining bypass). Same rejection shape as
    // above, then the SHARED admin window validator
    // (scheduling/window-rules.js — end > start, end <= day end,
    // no midnight wrap) derives the end; its 422 is mapped onto this route's
    // existing 400 shape for the lead-conversion UI.
    if (windowStart && !windowStart.endsWith(':00')) {
      return res.status(400).json({ error: `Appointment windows start on the hour — got "${time}"; use e.g. "${windowStart.slice(0, 2)}:00"` });
    }
    let windowEnd = null;
    if (windowStart) {
      try {
        ({ window_end: windowEnd } = assertAdminAppointmentWindow({ windowStart, durationMinutes: duration }));
      } catch (err) {
        if (err?.status === 422) return res.status(400).json({ error: err.message });
        throw err;
      }
    }

    // Resolve the customer: reuse the lead's linked customer if it still exists,
    // otherwise provision one from the lead's contact fields.
    let customerId = lead.customer_id || null;
    let existingCustomer = null;
    if (customerId) {
      existingCustomer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
      if (!existingCustomer) customerId = null;
    }

    // Retired-for-sale catalog rows (quarterly T&S) book only for a customer
    // already on that plan — the shared admin write gate (codex r13 on #4786).
    // A lead with no live customer holds nothing.
    const notHeldRetired = await require('../services/service-library').retiredServicesNotHeldBy({
      customerId, serviceIds: [serviceId], serviceTypes: [svcType],
    });
    if (notHeldRetired.length) {
      return res.status(409).json({
        error: `${notHeldRetired.map((r) => r.name).join(', ')} is retired for new sales and this customer is not on that plan.`,
        code: 'RETIRED_SERVICE_NOT_SELLABLE',
      });
    }

    // Provisional — re-derived from the row-locked re-read inside the
    // transaction below (a concurrent convert can have created the customer
    // between this read and the lock).
    let needsCustomer = !customerId;
    const code = 'WAVES-' + Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');

    // Workflow columns vary by environment — probe before the transaction so the
    // insert only sets columns the live schema actually has.
    const cols = await db('scheduled_services').columnInfo();

    const performedBy = staffName(req);

    // Advisory occupancy-overlap notes (owner ruling 2026-08-25, same as
    // routes/admin-schedule.js — staff-side saves never block on schedule
    // conflicts): collected in the trx, returned as `warnings`.
    const bookingWarnings = [];

    // Road times for the booked hour (save road buy): bought BEFORE the transaction, so the booking's route number and
    // route check read the same Google road times the Edit dialog's check
    // does. This router is requireAdmin: the staff user pays. A customer with
    // no saved location (a brand-new one) keeps the cache and the model.
    if (windowStart && technicianId && existingCustomer?.latitude != null && existingCustomer?.longitude != null) {
      await require('../services/scheduling/save-road-buy').buyRoadsBeforeSave({
        spender: req.technicianId, date: String(date).split('T')[0], technicianId, windowStart, windowEnd,
        prospective: { lat: existingCustomer.latitude, lng: existingCustomer.longitude,
          estimated_duration_minutes: duration, service_type: svcType },
      });
    }

    // Everything that mutates state runs in one transaction so a failure anywhere
    // (customer create, appointment insert, lead conversion) rolls back the whole
    // booking — no orphaned customer that a retry would duplicate.
    const { appt } = await db.transaction(async (trx) => {
      // ---- SLOT-OVERLAP GUARD, part 1: date lock. Rung 1 of occupancy.js's ORDERING CONTRACT: the
      // date-wide occupancy lock is the FIRST statement of the transaction —
      // coarsest first, before the comms lock and the lead FOR UPDATE.
      const { acquireOccupancyLock, findConflictingVisits } = require('../services/scheduling/occupancy');
      const occupancyDate = String(date).split('T')[0];
      await acquireOccupancyLock(trx, occupancyDate);
      // ---- end slot-overlap guard part 1

      // LOCK ORDER (utils/customer-comms-lock.js contract #1): when the
      // customer is already known, take the comms advisory lock FIRST — the
      // merge-undo holds it as its first lock and later repoints the lead, so
      // a lead row lock taken before it could deadlock.
      if (customerId) {
        await lockCustomerComms(trx, customerId);
        // Customer 360 and lead tools lock customer before lead. This row
        // may be promoted below, so acquire its write lock in that order.
        existingCustomer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forNoKeyUpdate().first();
        if (!existingCustomer) {
          const gone = new Error("This lead's customer changed while booking — reload the lead and try again.");
          Object.assign(gone, { statusCode: 409, isOperational: true, code: 'LEAD_OWNER_CHANGED' });
          throw gone;
        }
      }

      // Row-lock the lead so two concurrent converts (double-submit / retry —
      // the client guard is per-tab) serialize here. The second one sees the
      // first's conversion under the lock and stops instead of inserting a
      // second customer + visit that the lead can never point at.
      const lockedLead = await trx('leads')
        .where({ id: lead.id })
        .whereNull('deleted_at')
        .forUpdate()
        // Every contact field the conversion uses comes from THIS locked row
        // (matching inputs, customer payload, estimate link) — never from the
        // unlocked pre-read, which can be stale by the time we hold the lock.
        .first('id', 'customer_id', 'converted_at', 'status', 'updated_at', 'first_name', 'last_name', 'phone', 'email', 'address', 'city', 'zip');
      if (!lockedLead) {
        const gone = new Error('Lead was deleted while booking — appointment not created');
        gone.status = 409;
        throw gone;
      }
      const fallbackName =
        (lockedLead.first_name && lockedLead.first_name.trim()) ||
        (lockedLead.email ? String(lockedLead.email).split('@')[0] : '') ||
        'New Lead';
      const alreadyConverted = (message) => {
        const dup = new Error(message);
        dup.statusCode = 409;
        dup.status = 409;
        dup.isOperational = true;
        dup.code = 'LEAD_ALREADY_CONVERTED';
        dup.customer_id = lockedLead.customer_id || null;
        return dup;
      };
      // Any conversion of an already-converted lead is a retry unless the
      // client explicitly asked for a repeat booking (a retry that BEGINS
      // after the first commit sees converted_at on its pre-read too).
      if (lockedLead.converted_at && !rebook) {
        throw alreadyConverted('This lead was already converted — reload the lead (or book a repeat visit from the linked customer).');
      }
      // A request the customer's own /book booking closed ('handled') after this form
      // opened is already booked (codex #5477 r18): a second, staff booking from that
      // stale view is refused before anything is inserted. Judged on the status and
      // version the page showed, under the lead lock.
      const handledRefusal = handledStatusRefusal('won', req.body.seen_status, lockedLead.status, req.body.seen_updated_at, lockedLead.updated_at);
      if (handledRefusal) {
        throw Object.assign(new Error(handledRefusal.error), { statusCode: handledRefusal.code, status: handledRefusal.code, isOperational: true, code: 'LEAD_HANDLED' });
      }
      if (!customerId && lockedLead.customer_id) {
        // Customer discovered only under the lead lock (rebook on a lead
        // linked since the pre-read). The blocking comms lock would be out
        // of contract order here (lead row already held) — use the
        // non-blocking variant and fail CLOSED if an undo holds it.
        const fenced = await tryLockCustomerComms(trx, lockedLead.customer_id);
        if (!fenced) throw alreadyConverted("This lead's customer is being merged/undone right now — reload the lead and try again.");
        try {
          // Already holding the lead: never wait on the earlier customer rung.
          existingCustomer = await trx('customers').where({ id: lockedLead.customer_id }).whereNull('deleted_at').forNoKeyUpdate().noWait().first();
        } catch (err) {
          if (err.code !== '55P03') throw err;
          throw alreadyConverted("This lead's customer is being edited — reload the lead and try again.");
        }
        if (existingCustomer) customerId = existingCustomer.id;
      }
      needsCustomer = !customerId;

      // Rung 6 (scheduling/occupancy.js ORDERING CONTRACT): the appointment
      // insert below resolves comms recipients LIVE from the customer row —
      // the comms lock for a reused customer is already held (taken above,
      // before the lead row; re-acquisition is a no-op). A customer CREATED
      // inside this trx cannot be an undo's winner, so only the reuse path
      // re-resolves.
      if (!needsCustomer) {
        await lockCustomerComms(trx, customerId);
        // Re-resolve UNDER the lock (r28): a merge-undo that held this key
        // first can have reverse-repointed the lead to the restored
        // customer while we waited — converting with the pre-lock
        // lead/customer would book the visit on the stale owner and stamp
        // the lead back to it, silently reversing the undo's restoration.
        const freshLead = await trx('leads').where({ id: lead.id }).first('customer_id');
        if (!freshLead || (freshLead.customer_id && String(freshLead.customer_id) !== String(customerId))) {
          const err = new Error("This lead's customer changed while converting (a merge was undone) — reload the lead and convert again.");
          err.statusCode = 409;
          err.isOperational = true;
          err.code = 'LEAD_OWNER_CHANGED';
          throw err;
        }
      }
      if (needsCustomer) {
        // codex #5196 P1-A: deliberately NOT passing lockPhone here. By this
        // point the transaction already holds the date-wide occupancy lock
        // and this exact `leads` row FOR UPDATE (both taken above) — the
        // handoff's own order is phone-lock BEFORE its leads-row FOR UPDATE
        // (neverSendRecheck, same transaction), so taking the phone lock
        // here, after the row lock, would invert that order: this
        // transaction would hold leads-row(this lead) and wait on
        // phone-lock, while a handoff for the SAME lead holds phone-lock
        // and waits on leads-row(this lead) — a genuine two-resource cycle.
        // This path is still largely covered without it: when the customer
        // being created is for THIS lead (the common case — converting the
        // lead the call-booking-link-text send is about), the `leads` row
        // FOR UPDATE both sides already take serializes them on that row
        // alone, no phone lock needed. The residual gap is a phone shared
        // across a DIFFERENT lead row than the one the handoff is texting —
        // that case is not fenced here and relies on bookedSinceCall's own
        // fresh, phone-matched re-read inside the handoff's still-open
        // transaction (see call-booking-link-text.js) to catch a booking
        // that lands after this converts.
        const account = await ensureCustomerAccount(trx, {
          firstName: fallbackName,
          lastName: lockedLead.last_name || '',
          phone: lockedLead.phone || '',
          email: lockedLead.email || null,
          // createSeparateAccount bypasses BOTH phone and email matching
          // (fail-closed on a live phone match → PHONE_MATCH_CONFIRM unless
          // ignorePhoneMatch); admin-only, see parsing above.
          forceNewAccount: createSeparateAccount,
          ignorePhoneMatch,
          // Email-match opt-in: a lead whose email belongs to a live customer
          // (different/blank phone) attaches as an additional property ONLY
          // after the admin confirmed that exact account (409
          // EMAIL_MATCH_CONFIRM otherwise — thrown before any insert, so the
          // transaction rolls back with nothing written).
          matchEmail: !createSeparateAccount,
          confirmEmailAccountId: attachToAccountId,
          // Comms fence + re-resolve on attach — valid here ONLY because this
          // call always runs inside `trx` (see findAccountByContact).
          fenceAttach: true,
        });
        // The form's one-line address split into its parts, so this customer
        // keys as the same house the form's own customer does.
        const leadAddress = leadAddressFields(lockedLead);
        const [created] = await trx('customers').insert(applyContactNormalization({
          account_id: account.accountId,
          is_primary_profile: !account.existingCustomer,
          profile_label: account.existingCustomer ? 'Additional property' : 'Primary',
          first_name: fallbackName,
          last_name: lockedLead.last_name || '',
          phone: lockedLead.phone || '',
          email: lockedLead.email || null,
          address_line1: leadAddress.line1,
          city: leadAddress.city || '',
          state: leadAddress.state,
          zip: leadAddress.zip || '',
          // member_since is the became-a-customer date — an assessment
          // provisions a PROSPECT, so it stays NULL until a real sale.
          ...(assessmentVisit ? {} : { member_since: etDateString() }),
          referral_code: code,
          lead_source: 'lead_pipeline',
          pipeline_stage: assessmentVisit ? 'new_lead' : 'won',
          pipeline_stage_changed_at: new Date(),
          assigned_to: req.technicianId,
        })).returning('*');
        await createDefaultCustomerRows(trx, created.id);
        customerId = created.id;
      } else if (existingCustomer && !assessmentVisit) {
        // Reused an existing customer. Booking always means an ACTIVE customer,
        // so split two concerns (an assessment is neither — it writes nothing
        // to the customer row, exactly like promoteCustomerOnBooking: no
        // stage promotion, and no reactivation that would erase a churned
        // row's history over a visit that sold nothing):
        //  1) stage promotion — only when they're still in a lead/churned stage
        //     (the create branch above inserts 'won'); without it a booked
        //     customer stays stuck at new_lead and is under-counted.
        //  2) reactivation — always flip a deactivated or churn-stamped row back
        //     to active and clear churn, even one already in a customer stage
        //     (a deactivated active_customer who books should be live again).
        const inCustomerStage = ['active_customer', 'won', 'at_risk'].includes(existingCustomer.pipeline_stage);
        const customerUpdates = {};
        if (!inCustomerStage) {
          customerUpdates.pipeline_stage = 'won';
          customerUpdates.pipeline_stage_changed_at = new Date();
          // Conversion date: keep a former customer's real start (churned/
          // past_customer/dormant re-booking), but overwrite a lead's intake
          // date with today.
          customerUpdates.member_since = FORMER_CUSTOMER_STAGES.includes(existingCustomer.pipeline_stage)
            ? (existingCustomer.member_since || etDateString())
            : etDateString();
        }
        if (!inCustomerStage || existingCustomer.active === false || existingCustomer.churned_at) {
          customerUpdates.active = true;
          customerUpdates.churned_at = null;
          customerUpdates.churn_reason = null;
          customerUpdates.churn_episode_id = null;
        }
        if (Object.keys(customerUpdates).length) {
          await trx('customers').where({ id: customerId }).update(customerUpdates);
        }
      }

      // Create the scheduled service. Only set workflow columns the schema has.
      // Rebook dedupe (under the comms lock + lead FOR UPDATE already held):
      // `rebook: true` bypasses the converted-lead rejection, so a double
      // submit / network retry of a repeat booking would insert the same
      // visit twice (and fire duplicate booking comms). No customer-scoped
      // same-slot predicate exists in services/scheduling (occupancy.js is
      // tech/day-scoped), so this is a tight inline lookup using occupancy's
      // own active-visit status exclusion — no new columns.
      // An assessment booking leaves converted_at NULL by design, so a retry
      // or double-submit of one passes the converted-lead rejection above
      // exactly like a rebook does — it needs the same dedupe.
      if (rebook || assessmentVisit) {
        const { DEFAULT_EXCLUDE_STATUSES } = require('../services/scheduling/occupancy');
        const sameVisit = await trx('scheduled_services')
          .where({ customer_id: customerId, scheduled_date: date, window_start: windowStart, service_type: svcType })
          .whereNotIn('status', DEFAULT_EXCLUDE_STATUSES)
          .first('id');
        if (sameVisit) {
          const dup = new Error('This customer already has that visit booked.');
          dup.statusCode = 409;
          dup.status = 409;
          dup.isOperational = true;
          dup.code = 'DUPLICATE_VISIT';
          dup.scheduled_service_id = sameVisit.id;
          throw dup;
        }
      }

      // ---- SLOT-OVERLAP GUARD, part 2: conflict probe as booking.js
      // createSelfBooking, immediately before the insert — after
      // the converted-lead guard and DUPLICATE_VISIT dedupe above (see part 1
      // merge note). Runs for first conversions and rebooks alike. A hit is
      // ADVISORY (owner ruling 2026-08-25, same as routes/admin-schedule.js —
      // staff-side saves never block on schedule conflicts): the booking
      // commits and the response carries a warning naming the date.
      {
        const clash = await findConflictingVisits({
          db: trx,
          date: occupancyDate,
          windowStart,
          windowEnd,
          // Freed terminal rows (skipped/no_show/completed) must not draw a
          // false overlap note — same admin exclusion set every other staff
          // probe uses (one copy: scheduling/window-rules.js).
          excludeStatuses: require('../services/scheduling/window-rules').ADMIN_OCCUPANCY_EXCLUDE_STATUSES,
          // The technician the row is inserted with below (staff-picked, no
          // offer side): with two technicians, another technician's customer
          // is not an overlap warning. Gate-dark (occupancy.js header);
          // unassigned rows still warn.
          technicianId: technicianId || null,
        });
        if (clash.length) {
          bookingWarnings.push(slotOverlapWarning(occupancyDate));
        }
      }
      // ---- end slot-overlap guard part 2

      await assertAssignableTechnician(technicianId || null, { conn: trx, date: String(date).slice(0, 10) });
      // Work days (GATE_TECH_WORK_DAYS): an office booking onto a day the
      // technician does not work still saves; the response warns.
      // Shift hours (GATE_TECH_SHIFT_HOURS): on a day the technician works, the same
      // read says when the shift does not hold the visit (dayWarningsFor).
      bookingWarnings.push(...await require('../services/technician-eligibility').dayWarningsFor(technicianId, [String(date).slice(0, 10)], {
        conn: trx, block: { window_start: windowStart, window_end: windowEnd, estimated_duration_minutes: duration },
      }));
      // Job type (GATE_TECH_JOB_TYPE_CHECKS): the technician is set to Off for this service's
      // category. Advisory, never a block ([] with the gate off).
      if (technicianId) {
        bookingWarnings.push(...await require('../services/technician-eligibility').capabilityOffWarningsFor(
          technicianId, [{ service_type: svcType, service_id: serviceId || null, service_key: catalogService?.service_key || null }], { conn: trx },
        ));
      }
      const insertData = {
        customer_id: customerId,
        technician_id: technicianId || null,
        scheduled_date: date,
        window_start: windowStart,
        window_end: windowEnd,
        service_type: svcType,
        status: 'pending',
        estimated_duration_minutes: duration,
        notes: notes || null,
      };
      if (cols.service_id && serviceId) insertData.service_id = serviceId;
      if (cols.urgency) insertData.urgency = 'routine';
      // Property identity (GH codex r3): only the customer's SOLE active
      // property is unambiguous; multi-property customers stay office-placed.
      insertData.property_id = await require('../services/customer-properties')
        .soleActivePropertyId(customerId, trx);
      const [appt] = await trx('scheduled_services').insert(insertData).returning('*');

      // Route check (owner 2026-10-29; a no-op when arrival-window routing is
      // off): the booked visit's technician day is numbered first in the
      // order the arrival-window check certifies (placeMovedVisit, inside this
      // transaction), THEN the visit
      // gets the check Edit's save runs, on the road times the pickers already
      // bought. Placement first: the check reads the visit where it is saved,
      // so a visit not yet placed can read late in a stale order. WARN ONLY: a
      // route result never blocks the booking. The overlap probe above is
      // unchanged.
      {
        const routeCheck = require('../services/scheduling/staff-save-route-check');
        await routeCheck.placeStaffSavedVisit(trx, { serviceId: appt.id, source: 'lead_appointment' });
        bookingWarnings.push(...await routeCheck.staffSaveRouteWarnings(trx, {
          serviceId: appt.id, date: occupancyDate, windowStart: appt.window_start, windowEnd: appt.window_end,
          technicianId: appt.technician_id,
        }));
      }

      // Two-treatment package (cockroach / flea): visit 2 books with visit 1
      // — gate-dark, savepoint-isolated, no-op for every other service
      // (package-followup-booking.js).
      await require('../services/package-followup-booking').ensurePackageFollowUpVisit({ trx, primary: appt, cols });

      // Inspection credit: mark the qualifying booking IN-TRANSACTION so
      // the evidence commits with the booking (Codex #3178 P1). Dark behind
      // GATE_INSPECTION_CREDIT; the hourly sweep does the minting.
      await require('../services/inspection-credit').markBookingForInspectionCredit(trx, {
        customerId,
        scheduledServiceId: appt.id,
        source: 'lead',
      });

      // Mark the lead converted (mirrors leadAttribution.markConverted, but on the
      // same transaction so the conversion can't commit without the appointment).
      // Re-gated on deleted_at inside the transaction: the pre-transaction read
      // can race a concurrent soft delete, and a deleted lead must not book —
      // 0 rows updated rolls the whole booking back. Also gated on converted_at
      // being unchanged since the locked read (belt-and-braces for the race
      // guard above): a first-time conversion must still be unconverted.
      // A rebook on an already-converted lead is NOT a conversion: keep
      // converted_at (lead-attribution.js uses it as the revenue cutoff /
      // earliest-source selector — re-stamping it would drop earlier
      // revenue) and skip the conversion-only activity below.
      // An assessment (assessmentVisit) never converts: it only CLAIMS the
      // lead for this customer. An already-converted lead re-booking an
      // assessment (rebook) keeps its won status untouched.
      const isConversion = !assessmentVisit && !lockedLead.converted_at;
      let convertQuery = trx('leads').where('id', req.params.id).whereNull('deleted_at');
      if (isConversion) convertQuery = convertQuery.whereNull('converted_at');
      let leadUpdate;
      if (assessmentVisit) {
        // Claim the lead without rewriting its lifecycle here. The shared
        // evidence helper below owns the one permitted advance (new ->
        // contacted); estimate, won, and every closed state stay untouched.
        leadUpdate = {
          customer_id: customerId,
          is_qualified: true,
          updated_at: new Date(),
        };
      } else {
        leadUpdate = {
          status: 'won',
          customer_id: customerId,
          ...(isConversion ? { converted_at: new Date() } : {}),
          is_qualified: true,
          updated_at: new Date(),
        };
      }
      const converted = await convertQuery.update(leadUpdate);
      if (!converted) throw alreadyConverted('Lead was deleted or already converted while booking — appointment not created');
      if (assessmentVisit) {
        await markLeadContactedFromEvidence({
          database: trx,
          leadId: req.params.id,
          customerId,
          evidenceType: 'assessment_booked',
          evidenceId: appt.id,
          performedBy,
        });
      }
      // Attach the lead's quote to this customer (same txn) so it becomes a
      // customer estimate visible in the New Appointment "Estimate source".
      // Best-effort — a backfill miss must not fail the booking.
      try {
        await linkLeadEstimatesToCustomer({ database: trx, lead: { ...lead, ...lockedLead }, customerId });
      } catch (e) {
        logger.warn(`[leads] estimate→customer backfill failed for lead ${req.params.id}: ${e.message}`);
      }
      if (isConversion) {
        await trx('lead_activities').insert({
          lead_id: req.params.id,
          activity_type: 'converted',
          description: `Converted to customer (${customerId})`,
          performed_by: 'system',
          metadata: JSON.stringify({ customerId }),
        });
      }
      // Consultation-outcomes reconciliation: this is a real (non-assessment)
      // booking closing for the customer — settle any open warm/cold
      // consultation outcome within its 90-day window. Runs for EVERY real
      // booking, not just a first-time conversion (isConversion) — a lead
      // that converted BEFORE a consultation outcome was recorded must still
      // reconcile when it later books again. Best-effort, savepoint-isolated
      // inside markWonForCustomer (waves-db §5b).
      // round 8: `isQualifyingSaleBooking` (server/services/
      // consultation-outcomes.js) is the ONE positive-allow-list predicate
      // for "this scheduled_services row is evidence of a real, confirmed
      // sale" — same decision point findSaleEvidenceForConsultation's own
      // booking-evidence check uses, so the two can never drift. Read
      // straight off `appt` (this same INSERT's own RETURNING row, `*`) —
      // no extra query. This manual booking form's insertData never sets
      // source_action/customer_confirmed/is_callback/recurring_parent_id/
      // followup_included (all come back at their DB defaults), so the
      // predicate is currently a no-op gate here beyond `assessmentVisit`,
      // but stays correct if this endpoint ever grows any of those fields.
      if (!assessmentVisit
        && require('../services/consultation-outcomes').isQualifyingSaleBooking(appt)) {
        // round 12 fix (codex P1 audit, post-push): this route is an
        // office/admin tool — never pass appt.technician_id as a
        // closeout-detection hint. That field is the visit's ASSIGNEE, not
        // who booked it; an office admin assigning a new visit to the
        // consultation's own technician is an ordinary office booking, not
        // a door-side close. No real "booked by" signal exists on
        // scheduled_services today (see WON_VIA PROVENANCE atop
        // consultation-outcomes.js).
        await require('../services/consultation-outcomes')
          .markWonForCustomer(customerId, { via: 'office_booking', trx });
      }
      await trx('lead_activities').insert({
        lead_id: req.params.id,
        activity_type: 'appointment_scheduled',
        description: `Appointment scheduled: ${svcType} on ${date}${windowStart ? ` at ${time}` : ''}`
          + (assessmentVisit ? ' — an assessment is not a win' : ''),
        performed_by: performedBy,
        metadata: JSON.stringify({
          appointmentId: appt.id, customerId, date, time,
          serviceType: svcType, serviceId: serviceId || null,
          technicianId: technicianId || null, createdCustomer: needsCustomer,
        }),
      });

      return { appt };
    });

    // Tech-facing notice (tech-visit-notifications.js): a lead booked straight
    // onto a tech's route is a "new visit" to them. Post-commit, gate-dark,
    // never awaited, silent when the booker IS the tech.
    if (appt?.technician_id) {
      void require('../services/tech-visit-notifications').notifyTechVisitChange({
        visitId: appt.id, kind: 'assigned', technicianId: appt.technician_id, actorId: req.technicianId || null,
        snapshot: { date: appt.scheduled_date, windowStart: appt.window_start, windowEnd: appt.window_end },
      });
    }
    logger.info(`[leads] Lead ${req.params.id} booked appointment ${appt.id} (customer ${customerId})`);

    // Fast path only — durable evidence was written in-transaction above.
    try {
      await require('../services/inspection-credit').redeemInspectionCreditForBooking({
        customerId,
        scheduledServiceId: appt.id,
        createdBy: `admin:${req.technician?.name || req.technicianId || 'unknown'}`,
      });
    } catch (err) {
      logger.warn(`[leads] inspection credit redemption failed for appointment ${appt.id}: ${err.message}`);
    }

    // Booking-triggered estimate pre-draft (GATE_ESTIMATOR_BOOKING_PREDRAFTS,
    // default OFF): a Waves Assessment booked from the leads page seeds a
    // draft estimate. Self-filtering + idempotent; post-commit and detached —
    // must never abort or delay the booking response.
    try {
      const { bookingPreDraftsEnabled, maybePreDraftForBooking } = require('../services/estimator-engine/booking-predraft');
      if (bookingPreDraftsEnabled()) {
        void maybePreDraftForBooking(appt.id).catch((err) => {
          logger.warn(`[leads] booking pre-draft failed for appointment ${appt.id}: ${err.message}`);
        });
      }
    } catch (predraftErr) {
      logger.warn(`[leads] booking pre-draft hook unavailable: ${predraftErr.message}`);
    }

    // Funnel-row mirror for the in-transaction 'won' conversion above — the
    // same settlement markConverted runs (a booked wizard repeat lands on its
    // root's row or its own rebuilt one, codex #3834 r32 P1). Post-commit
    // deliberately: it must never abort the booking transaction, and it is
    // monotonic + idempotent on its own. An assessment converted nothing, so
    // there is no win to settle.
    if (!assessmentVisit) await leadAttribution.settleWonFunnelRow(req.params.id, customerId);

    const updated = await db('leads').where('id', req.params.id).first();
    res.json({
      lead: updated,
      customerId,
      appointmentId: appt.id,
      createdCustomer: needsCustomer,
      // Advisory occupancy-overlap notes — present only when this booking
      // stacked over an existing visit.
      ...(bookingWarnings.length ? { warnings: bookingWarnings } : {}),
    });
  } catch (err) {
    if (err.code === 'EMAIL_MATCH_CONFIRM' || err.code === 'PHONE_MATCH_CONFIRM' || err.code === 'EMAIL_MATCH_AMBIGUOUS') {
      if (req.techRole !== 'admin') {
        return res.status(409).json({ error: "An existing customer matches this lead's email — an admin must book it.", code: 'EMAIL_MATCH_ADMIN_REQUIRED' });
      }
      if (err.code === 'EMAIL_MATCH_AMBIGUOUS') {
        return res.status(409).json({ error: err.message, code: err.code, candidates: err.candidates || [] });
      }
      return res.status(409).json({ error: err.message, code: err.code, match: err.match || null });
    }
    if (err.code === 'DUPLICATE_VISIT') {
      return res.status(409).json({ error: err.message, code: err.code, scheduled_service_id: err.scheduled_service_id || null });
    }
    if (err.code === 'LEAD_ALREADY_CONVERTED') {
      // Surface the winner's customer so the client can land on it instead of
      // retrying (the generic operational handler drops extra fields).
      return res.status(409).json({ error: err.message, code: err.code, customer_id: err.customer_id || null });
    }
    next(err);
  }
});

// =========================================================================
// LEAD RESPONSE AGENT
// =========================================================================

// GET /api/admin/leads/agent/responses — agent response history
router.get('/agent/responses', async (req, res, next) => {
  try {
    const { limit = 30 } = req.query;
    const responses = await db('lead_agent_responses')
      .leftJoin('leads', 'lead_agent_responses.lead_id', 'leads.id')
      .leftJoin('customers', 'lead_agent_responses.customer_id', 'customers.id')
      .select(
        'lead_agent_responses.*',
        'leads.first_name as lead_first_name',
        'leads.last_name as lead_last_name',
        'leads.service_interest',
        'leads.urgency as lead_urgency',
        'leads.lead_type',
        'customers.first_name',
        'customers.last_name',
        'customers.phone'
      )
      .orderBy('lead_agent_responses.created_at', 'desc')
      .limit(parseInt(limit));

    res.json({
      responses: responses.map(r => ({
        id: r.id,
        leadName: r.lead_first_name ? `${r.lead_first_name} ${r.lead_last_name}` : `${r.first_name} ${r.last_name}`,
        phone: r.phone,
        serviceInterest: r.service_interest,
        actionTaken: r.action_taken,
        responseMessage: r.response_message,
        responseTimeSeconds: r.response_time_seconds,
        triageSummary: r.triage_summary,
        followUpScheduled: r.follow_up_scheduled,
        createdAt: r.created_at,
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/admin/leads/agent/test — manually trigger the agent for a specific lead
router.post('/agent/test', async (req, res, next) => {
  try {
    const { lead_id } = req.body;
    if (!lead_id) return res.status(400).json({ error: 'lead_id required' });

    const lead = await db('leads').where('id', lead_id).whereNull('deleted_at').first();
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const customer = lead.customer_id
      ? await db('customers').where('id', lead.customer_id).first()
      : null;

    const LeadResponseAgent = require('../services/lead-response-agent');

    if (req.query.wait === 'true') {
      const result = await LeadResponseAgent.processLead({
        leadId: lead.id,
        customerId: lead.customer_id,
        phone: lead.phone,
        name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim(),
        message: lead.service_interest || '',
        address: lead.address || '',
        city: lead.city || customer?.city || '',
        leadSource: lead.lead_type || '',
      });
      return res.json(result);
    }

    LeadResponseAgent.processLead({
      leadId: lead.id,
      customerId: lead.customer_id,
      phone: lead.phone,
      name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim(),
      message: lead.service_interest || '',
      address: lead.address || '',
      city: lead.city || customer?.city || '',
      leadSource: lead.lead_type || '',
    }).catch(err => logger.error(`[lead-agent] Test run failed: ${err.message}`));

    res.json({ status: 'started', leadId: lead.id });
  } catch (err) { next(err); }
});

module.exports = router;

// The Intelligence Bar's convert_lead (owner ruling 2026-10-12) runs the SAME handler as
// POST /:id/convert, with no HTTP request (the send_invoice adapter pattern): the handler
// gets the only request fields it reads and a capture response, and the promise resolves
// the reply it would send, { status, json }. An error passed to next() rejects.
// `body` is exactly what the Leads page sends: customer_id, the value fields and the
// seen_status / seen_updated_at pair the card showed.
// `expected` ({ status, updatedAt, customerId }) is the lead version the card showed: the win's UPDATE
// must still match it, else the handler answers its 409 (the bar's preview_changed).
function convertLeadFromBar({ leadId, body, expected = null }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    Promise.resolve(leadConvertHandler({ params: { id: leadId }, body: { ...body }, ibExpectedLead: expected }, res, reject)).catch(reject);
  });
}
module.exports.convertLeadFromBar = convertLeadFromBar;
module.exports._relatedVisits = { leadRelatedVisitQuery, loadLeadRelatedVisits, RELATED_VISITS_LIMIT };
module.exports._estimatePreview = { withEstimatePreview };
