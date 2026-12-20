/**
 * Route fill record. Owner 2026-11-21, plan page "Ads Follow the Route": a fill ad shows only in the ZIP codes where a
 * technician of its line works today or tomorrow and has room.
 *
 * This module RECORDS what that rule would do. It changes nothing: it writes nothing to Google and sets no budget.
 * (The rule that acts on the record is a later change, behind its own gate.)
 *
 * A Google campaign is in the record when its ad_campaigns.metadata.route_line names a line of the route-areas
 * record ('pest' or 'lawn'). The mark is the switch: with no marked campaign a run reads ad_campaigns once and stops.
 * The 2-hour ad cron runs it as its own step (recordRouteFill, job_health 'ads-route-fill'), after the budget run:
 * it never delays or fails a budget change. For each marked campaign, active or paused, one run (recordRun):
 *   1. builds the route-areas record of this moment (the reads and rules of services/ads/route-areas.js),
 *   2. decides: the line has ZIPs -> base budget and that ZIP list; no ZIPs -> the 1% floor, the list left as it is,
 *   3. reads where the campaign shows in Google and counts the change that would make it the ZIP list: every other
 *      place, radius and location group the campaign shows in would be removed,
 *   4. writes the run to system_settings 'ads.route_fill.last' and 'ads.route_fill.history' (last 120).
 *
 * The record gives the answer a live rule must give, so its checks are the live rule's checks:
 *   - The list is never emptied. A campaign with no location shows everywhere, so "no ZIPs" changes the budget only.
 *   - The Google campaign must be a Search campaign, read from Google (the local campaign_type can be edited).
 *   - The campaign must show to people IN its locations only (Google's "Presence" option). With "Presence or
 *     interest" a right ZIP list still shows the ad elsewhere. The option is read on every run, also with no ZIPs.
 *   - A campaign that fails a check, or whose locations could not be read, gets no base budget (budget_mode null)
 *     and is named in `problems`. A stop stands: it lowers the budget and needs nothing from the list.
 */
const db = require('../../models/db');
const logger = require('../logger');
const featureGates = require('../../config/feature-gates');
const { etDateString, addETDays, parseETDateTime, etParts } = require('../../utils/datetime-et');
const { dateOnlyString, diffDateOnlyDays } = require('../../utils/date-only');
const { isInternalTestContact } = require('../internal-test-customers');
const { NON_ENGAGED_LEAD_STATUSES } = require('../lead-statuses');
const { raiseAdminAlert } = require('../admin-alert-compose');
const { customerVisibleBookingWhere } = require('../call-booking-source-actions');
const { excludeHeld, heldColumn, rowIsHeld } = require('../visit-hold');
const routeAreas = require('./route-areas');
const portfolioSpendWatch = require('./portfolio-spend-watch');

// Lazy, like budget-manager: requiring this module must not load the google-ads-api client.
let _googleAds;
function getGoogleAds() { return _googleAds || (_googleAds = require('./google-ads')); }

let _budgetManager;
function getBudgetManager() { return _budgetManager || (_budgetManager = require('./budget-manager')); }

const LAST_KEY = 'ads.route_fill.last';
const HISTORY_KEY = 'ads.route_fill.history';
const LAST_PUSH_DATE_KEY = 'ads.route_fill.last_push_date';
const HISTORY_MAX = 120;
// The lines of the route-areas record a campaign can follow ('pest', 'lawn').
const ROUTE_LINES = Object.keys(routeAreas.LINES);
// Route fill weekly capacity floor, routine push cadence, and spend/CPC/monthly-ceiling safety guards.
const PHASE2_MIN_WEEKLY_STOPS = 38;
const FLOOR_WEEKLY_STOPS = 44;
const ROUTINE_PUSH_COOLDOWN_DAYS = 7;
const ROUTINE_PUSH_MIN_HOUR_ET = 6;
const MAX_CLICK_CPC_CAP_DOLLARS = 15;
const CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS = 300;
const CPA_GUARD_MIN_SPEND_DOLLARS = 800;
const CPA_GUARD_MAX_COST_PER_WON_DOLLAR = 400;
const CPA_GUARD_WINDOW_DAYS = 90;
const MONTHLY_COMBINED_CAP_DOLLARS = portfolioSpendWatch.MONTHLY_PORTFOLIO_CAP_DOLLARS;
const WON_VISIT_STATUSES = ['confirmed', 'en_route', 'on_site', 'completed'];

function isLivePushEnabled() {
  return typeof featureGates.adsRouteFillLive === 'function'
    && featureGates.adsRouteFillLive()
    && typeof featureGates.isEnabled === 'function'
    && featureGates.isEnabled('adsBudgetLivePush');
}

function parseJsonObject(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
  }
  return null;
}

function parseHistory(stored) {
  let history;
  try { history = JSON.parse(stored || '[]'); } catch { history = []; }
  return Array.isArray(history) ? history : [];
}

/** The route line a campaign row is marked with ('pest' | 'lawn'), else null. */
function routeLineOf(campaign) {
  const line = parseJsonObject(campaign?.metadata)?.route_line;
  return ROUTE_LINES.includes(line) ? line : null;
}

/**
 * Pure: what one line of a route-areas record means for its campaign.
 * For `pest` when `pest_route_fill_window` is present (multi-tech open-stop capacity):
 *   - No staffed open pest workday OR 0 open callback-reserved slots -> 1% stop floor.
 *   - >= 1 open callback-reserved slot -> static 32-ZIP Core Corridor list, base budget.
 * Otherwise preserves the 2-day route-areas decision.
 */
function closedPestDecision({ daysCount, stops, staffedCapacity, hasCapacity, atCapacity, capacityMeta }) {
  const daysFull = hasCapacity && staffedCapacity > 0 && !atCapacity;
  const phase = staffedCapacity === 0 ? 'unscheduled' : (atCapacity ? 'floor' : (daysFull ? 'capacity_full' : 'unscheduled'));
  const reason = daysFull
    ? `Route rule: all staffed pest workdays full across next ${daysCount} workdays (${stops}/${staffedCapacity} weekly stops)`
    : `Route rule: no staffed open pest workday across next ${daysCount} workdays (${stops}/${staffedCapacity} weekly stops)`;
  return {
    line: 'pest',
    budget_mode: 'stop',
    phase,
    weekly_stops: stops,
    ...capacityMeta,
    zips: [],
    areas: [],
    reason,
  };
}

function decidePestTwoPhase(record, window) {
  const daysCount = (window.workdays || []).length;
  const stops = Number(window.weekly_stops || 0);
  const hasCapacity = window.staffed_capacity != null && Number.isFinite(Number(window.staffed_capacity));
  const staffedCapacity = hasCapacity ? Number(window.staffed_capacity) : FLOOR_WEEKLY_STOPS;
  const openStops = window.open_stops != null && Number.isFinite(Number(window.open_stops))
    ? Number(window.open_stops)
    : Math.max(0, staffedCapacity - stops);
  const capacityMeta = hasCapacity ? { staffed_capacity: staffedCapacity, open_stops: openStops } : {};
  const atCapacity = stops >= staffedCapacity || openStops <= 0;
  if (window.has_open_staffed_day === false) {
    return closedPestDecision({ daysCount, stops, staffedCapacity, hasCapacity, atCapacity, capacityMeta });
  }
  if (atCapacity) {
    return {
      line: 'pest',
      budget_mode: 'stop',
      phase: 'floor',
      weekly_stops: stops,
      ...capacityMeta,
      zips: [],
      areas: [],
      reason: `Route rule: pest at ${stops}/${staffedCapacity} stops across next ${daysCount} workdays (0 open slots)`,
    };
  }
  const coreZips = Array.isArray(record.core_corridor_zips) ? record.core_corridor_zips : [];
  if (!coreZips.length) {
    return {
      line: 'pest',
      budget_mode: 'stop',
      phase: 'core_corridor',
      weekly_stops: stops,
      ...capacityMeta,
      zips: [],
      areas: [],
      reason: `Route rule: Core Corridor has no configured ZIPs (${stops} weekly stops)`,
    };
  }
  return {
    line: 'pest',
    budget_mode: 'base',
    phase: 'core_corridor',
    weekly_stops: stops,
    ...capacityMeta,
    zips: coreZips,
    areas: [...(routeAreas.CORE_CORRIDOR_AREAS || [])],
    reason: `Route rule: Core Corridor (${stops}/${staffedCapacity} weekly stops, ${openStops} open, ${coreZips.length} ZIPs)`,
  };
}

function decideLine(record, line) {
  const rec = record?.lines?.[line];
  const dates = (record?.dates || []).join(' and ');
  if (!rec || !Array.isArray(rec.zips)) throw new Error(`the route record has no ${line} line`);
  if (line === 'pest' && record?.pest_route_fill_window) {
    return decidePestTwoPhase(record, record.pest_route_fill_window);
  }
  if (!rec.zips.length) {
    return { line, budget_mode: 'stop', zips: [], areas: [], reason: `Route rule: no ${line} technician with room on ${dates}` };
  }
  const areas = rec.areas || [];
  return {
    line,
    budget_mode: 'base',
    zips: rec.zips,
    areas,
    reason: `Route rule: ${line} room on ${dates} in ${areas.join(', ') || 'no named area'} (${rec.zips.length} ZIPs)`,
  };
}

/**
 * Pure: the change that makes a campaign show in the wanted geo ids and nowhere else.
 * current = [{ resourceName, type, geoId }]: every place, radius and location group the campaign shows in (geoId is
 * set for a place only). A wanted place stays. Everything else is removed: another ZIP, a city, a radius, a group.
 */
function diffLocations(current, wantedGeoIds) {
  const wanted = new Set(wantedGeoIds.map(String));
  const keeps = (c) => c.geoId != null && wanted.has(String(c.geoId));
  const have = new Set(current.filter(keeps).map((c) => String(c.geoId)));
  return {
    add: [...wanted].filter((id) => !have.has(id)),
    remove: current.filter((c) => !keeps(c)).map((c) => c.resourceName),
  };
}

/**
 * ZIP -> geo id, asked from Google once per run. The ids are not stored: Google can retire a location id, and a stored
 * id that is retired would be wrong for every later run.
 */
async function geoTargets(zips) {
  const found = await getGoogleAds().findPostalGeoTargets(zips);
  if (!found) throw new Error('Google did not answer the ZIP lookup');
  const known = {};
  for (const zip of zips) {
    if (/^\d+$/.test(String(found[zip] ?? ''))) known[zip] = String(found[zip]);
  }
  return known;
}

/**
 * Reads where the campaign shows and counts the change to the ZIP list. Never throws.
 *
 * A ZIP Google has no location id for is left out and named (`unmapped`); the other ZIPs still count. Every ZIP of the
 * list is a place with room, so a shorter list is still a right list. The ZIPs come from the territory table, not from
 * customer addresses.
 */
function isMaximizeClicksStrategy(biddingStrategyType) {
  return biddingStrategyType === 'TARGET_SPEND' || biddingStrategyType === 9;
}

function hasInvalidMaximizeClicksCap(geoRead) {
  if (!isMaximizeClicksStrategy(geoRead?.biddingStrategyType)) return false;
  const cap = geoRead?.cpcBidCeilingDollars;
  return cap == null || !Number.isFinite(Number(cap)) || Number(cap) > MAX_CLICK_CPC_CAP_DOLLARS;
}

async function countTargets(campaign, decision, geo) {
  const zips = decision.zips || [];
  const unmapped = zips.filter((z) => !geo[z]);
  const wanted = zips.filter((z) => geo[z]).map((z) => geo[z]);
  const base = { ok: false, add: 0, remove: 0, unmapped };
  const emptyDiff = { add: [], remove: [] };
  // ZIPs, but none with a Google id: nothing to show in, so the list would not be touched.
  if (zips.length && !wanted.length) {
    return { targets: { ...base, error: 'no ZIP of the list has a Google location id' }, diff: emptyDiff };
  }
  try {
    const geoRead = await getGoogleAds().readCampaignGeoTargets(campaign.platform_campaign_id);
    if (!geoRead) return { targets: { ...base, error: 'Google did not answer the location read' }, diff: emptyDiff };
    if (!geoRead.search) return { targets: { ...base, nonSearch: true, error: 'the Google campaign is not a Search campaign' }, diff: emptyDiff };
    // Checked on every run, also when the list is already right: with "Presence or interest" the ad shows outside it.
    if (!geoRead.presenceOnly) {
      return { targets: { ...base, error: 'the campaign location option is not "Presence": set it in Google Ads' }, diff: emptyDiff };
    }
    if (hasInvalidMaximizeClicksCap(geoRead)) {
      if (decision.budget_mode !== 'stop') {
        return {
          targets: { ...base, error: 'the campaign Maximize Clicks CPC cap is missing or above $15: set it in Google Ads' },
          diff: emptyDiff,
        };
      }
      logger.warn(`[ads-route-fill] ${campaign.campaign_name}: Maximize Clicks CPC cap is missing or above $15; allowing safety stop reduction`);
    }
    // No ZIPs: only the campaign was checked. The list would be left as it is (an empty list shows everywhere).
    if (!wanted.length) return { targets: { ...base, ok: true, current: geoRead.targets.length }, diff: emptyDiff };
    const diff = diffLocations(geoRead.targets, wanted);
    return {
      targets: { ...base, ok: true, add: diff.add.length, remove: diff.remove.length, current: geoRead.targets.length },
      diff,
    };
  } catch (err) {
    return { targets: { ...base, error: err.message }, diff: emptyDiff };
  }
}

/** The Google step of one campaign. With no ZIPs it checks the campaign only. */
async function campaignTargets(campaign, decision, { geo, geoError }) {
  const failed = (error) => ({ targets: { ok: false, add: 0, remove: 0, unmapped: [], error }, diff: { add: [], remove: [] } });
  // Not linked to a Google campaign: neither Search nor "Presence" can be checked, so it is a failed check.
  if (!campaign.platform_campaign_id) return failed('the campaign has no Google campaign id');
  if (decision.zips.length && geoError) return failed(geoError);
  return countTargets(campaign, decision, geo);
}

/** Lays the Google step's result over the decision. Returns the run's problem line for this campaign, or null. */
function applyTargets(decision, targets, campaign) {
  if (targets.unmapped.length) {
    decision.reason += `; no Google location for ${targets.unmapped.join(', ')}`;
    logger.warn(`[ads-route-fill] ${campaign.campaign_name}: no Google location id for ZIP ${targets.unmapped.join(', ')}`);
  }
  if (targets.ok) return null;
  // The list could not be made right, so the budget would not go to base. A stop stands: it lowers the budget and
  // needs nothing from the list.
  if (decision.budget_mode !== 'stop') decision.budget_mode = null;
  return `${campaign.campaign_name}: ${targets.error}`;
}

const targetsNote = (t) => `, list +${t.add} -${t.remove}${t.ok ? '' : ` FAILED (${t.error})`}`;

/** One campaign's entry in the history: the decision in numbers, no ZIP list. */
const compactCampaign = (c) => {
  const out = {
    campaign_id: c.campaign_id,
    line: c.line,
    status: c.status,
    budget_mode: c.budget_mode,
    zips: c.zips.length,
    areas: c.areas,
    targets: { ok: c.targets.ok, add: c.targets.add, remove: c.targets.remove, unmapped: c.targets.unmapped.length },
  };
  if (c.phase) out.phase = c.phase;
  if (c.weekly_stops != null) out.weekly_stops = c.weekly_stops;
  if (c.staffed_capacity != null) out.staffed_capacity = c.staffed_capacity;
  if (c.open_stops != null) out.open_stops = c.open_stops;
  if (c.cpa_guard) out.cpa_guard = c.cpa_guard;
  if (c.monthly_cap_guard) out.monthly_cap_guard = c.monthly_cap_guard;
  if (c.push) out.push = c.push;
  if (c.push_skipped) out.push_skipped = c.push_skipped;
  return out;
};

const CLICK_ID_FIELDS = ['gclid', 'wbraid', 'gbraid', 'fbclid', 'fbc'];

function isRepeatAttribution(row, customer) {
  if (!row.self_booked_appointment_id || row.lead_id) return false;
  if (CLICK_ID_FIELDS.some((k) => row[k])) return true;
  return Boolean(customer?.created_at) && etDateString(new Date(customer.created_at)) < dateOnlyString(row.lead_date);
}

function resolveAttributionCustomerId(row, leadById) {
  if (row.lead_id) {
    const leadInfo = leadById.get(String(row.lead_id));
    if (leadInfo?.deleted) return null;
    // Prefer the linked lead's current customer (matches COALESCE(l.customer_id, asa.customer_id) in ad-results.js).
    return leadInfo?.customerId || row.customer_id || null;
  }
  return row.customer_id || null;
}

async function loadAttributionLeads(conn, attrRows) {
  const leadIds = [...new Set(attrRows.filter((r) => r.lead_id).map((r) => r.lead_id))];
  if (!leadIds.length) return new Map();
  const leads = await conn('leads')
    .whereIn('id', leadIds)
    .select('id', 'customer_id', 'deleted_at', 'first_name', 'last_name', 'phone', 'email', 'status', 'is_qualified', 'twilio_call_sid');
  return new Map(leads.map((l) => [String(l.id), {
    customerId: l.customer_id ? String(l.customer_id) : null,
    deleted: Boolean(l.deleted_at),
    firstName: l.first_name || null,
    lastName: l.last_name || null,
    phone: l.phone || null,
    email: l.email || null,
    status: l.status ?? null,
    isQualified: l.is_qualified === true,
    twilioCallSid: l.twilio_call_sid || null,
  }]));
}

const JUNK_LEAD_STATUSES = new Set([...NON_ENGAGED_LEAD_STATUSES, 'disqualified']);
const QUALIFIED_LEAD_STATUSES = new Set(['qualified', 'booked', 'converted', 'won']);

function isLeadTestContact(leadInfo) {
  return Boolean(leadInfo && isInternalTestContact({
    firstName: leadInfo.firstName,
    lastName: leadInfo.lastName,
    phone: leadInfo.phone,
    email: leadInfo.email,
  }));
}

function isQualifiedNonJunkLead(leadInfo) {
  if (!leadInfo || leadInfo.deleted) return false;
  const status = String(leadInfo.status || '').trim().toLowerCase();
  if (JUNK_LEAD_STATUSES.has(status)) return false;
  return leadInfo.isQualified === true || QUALIFIED_LEAD_STATUSES.has(status);
}

function firstAcquisitionDayByCustomer(attrRows, leadById, customerMap) {
  const earliestByCustomer = new Map();
  for (const row of attrRows) {
    const custId = resolveAttributionCustomerId(row, leadById);
    if (!custId) continue;
    const key = String(custId);
    const customer = customerMap.get(key);
    if (!customer || isInternalTestContact({
      customerId: customer.id,
      firstName: customer.first_name,
      lastName: customer.last_name,
      phone: customer.phone,
      email: customer.email,
    })) continue;
    if (isRepeatAttribution(row, customer)) continue;
    const day = dateOnlyString(row.lead_date);
    if (!earliestByCustomer.has(key) || day < earliestByCustomer.get(key)) {
      earliestByCustomer.set(key, day);
    }
  }
  return earliestByCustomer;
}

async function hasUniqueGoogleCampaignName(conn, campaign) {
  if (!campaign?.campaign_name) return false;
  const rows = await conn('ad_campaigns')
    .where('platform', 'google_ads')
    .whereRaw('LOWER(campaign_name) = LOWER(?)', [campaign.campaign_name])
    .select('id');
  return (rows || []).length === 1;
}

async function loadGuardAttributionRows(conn, campaign, sinceDay) {
  const uniqueName = await hasUniqueGoogleCampaignName(conn, campaign);
  return conn('ad_service_attribution')
    .where((qb) => {
      qb.where('campaign_id', campaign.id);
      if (uniqueName && campaign.campaign_name) {
        qb.orWhere((q2) => q2
          .whereNull('campaign_id')
          .where('lead_source', 'google_ads')
          .whereRaw('LOWER(lead_source_detail) = LOWER(?)', [campaign.campaign_name]));
      }
    })
    .where('lead_date', '>=', sinceDay)
    .select('customer_id', 'lead_id', 'lead_date', 'self_booked_appointment_id', ...CLICK_ID_FIELDS);
}

function extractBridgedLeadCandidate(row) {
  if (row.processing_token != null) return null;
  const status = row.processing_status == null ? null : String(row.processing_status).toLowerCase();
  if (status !== null && status !== 'processed') return null;
  const md = parseJsonObject(row.metadata);
  const bridge = md?.google_ads_call_bridge;
  if (md?.no_attribution === true || bridge?.noAttribution === true) return null;
  const leadMatch = bridge?.leadMatch;
  if (!leadMatch?.leadId) return null;
  return {
    leadId: String(leadMatch.leadId),
    strategy: leadMatch.strategy || null,
    callSid: row.twilio_call_sid || null,
    processingStatus: status,
    stampedLeadId: md?.lead_id ? String(md.lead_id) : null,
  };
}

function extractBridgedLeadCandidates(bridgedCalls, seenLeadIds) {
  const list = [];
  for (const row of bridgedCalls || []) {
    const cand = extractBridgedLeadCandidate(row);
    if (!cand || seenLeadIds.has(cand.leadId)) continue;
    list.push(cand);
  }
  return list;
}

function bridgedCandidateStillLinked(candidate, lead) {
  const settled = candidate.processingStatus === 'processed';
  if (settled && candidate.stampedLeadId && candidate.stampedLeadId !== candidate.leadId) return false;
  if (candidate.strategy !== 'joined_lead') return settled;
  const sidMatches = Boolean(candidate.callSid && lead.twilioCallSid === candidate.callSid);
  return sidMatches || (settled && candidate.stampedLeadId === candidate.leadId);
}

async function countUnclaimedBridgedQualifiedLeads(conn, campaign, sinceDay, seenLeadIds) {
  if (!campaign?.platform_campaign_id) return 0;
  const sinceAt = parseETDateTime(`${sinceDay}T00:00:00`);
  const bridgedCalls = await conn('call_log')
    .modify((qb) => require('../voice-agent/relay-protocol').whereNotSandboxCall(qb))
    .where('source', 'google_ads')
    .whereNotNull('google_ads_bridged_at')
    .where('created_at', '>=', sinceAt)
    .whereRaw("metadata->'google_ads_call_bridge'->>'campaignId' = ?", [String(campaign.platform_campaign_id)])
    .select('id', 'twilio_call_sid', 'processing_token', 'processing_status', 'metadata');
  const candidates = extractBridgedLeadCandidates(bridgedCalls, seenLeadIds);
  if (!candidates.length) return 0;
  const candidateIds = [...new Set(candidates.map((c) => c.leadId))];
  const claimedRows = await conn('ad_service_attribution').whereIn('lead_id', candidateIds).select('lead_id');
  const claimedElsewhere = new Set((claimedRows || []).map((r) => String(r.lead_id)));
  const eligibleCandidates = candidates.filter((c) => !claimedElsewhere.has(c.leadId));
  const unclaimedIds = [...new Set(eligibleCandidates.map((c) => c.leadId))];
  if (!unclaimedIds.length) return 0;
  const extraById = await loadAttributionLeads(conn, unclaimedIds.map((lead_id) => ({ lead_id })));
  const validLeadIds = new Set();
  for (const cand of eligibleCandidates) {
    const lead = extraById.get(cand.leadId);
    if (isQualifiedNonJunkLead(lead) && !isLeadTestContact(lead) && bridgedCandidateStillLinked(cand, lead)) {
      validLeadIds.add(cand.leadId);
    }
  }
  return validLeadIds.size;
}

function qualifiedAttrKeys(attrRows, leadById, earliestByCustomer) {
  const keys = new Set();
  for (const row of attrRows) {
    const custId = resolveAttributionCustomerId(row, leadById);
    if (custId && !earliestByCustomer.has(String(custId))) continue;
    if (row.lead_id) {
      const leadInfo = leadById.get(String(row.lead_id));
      if (!isQualifiedNonJunkLead(leadInfo) || isLeadTestContact(leadInfo)) continue;
      keys.add(custId ? `cust:${custId}` : `lead:${row.lead_id}`);
    } else if (custId) {
      keys.add(`cust:${custId}`);
    }
  }
  return keys.size;
}

async function countLeadAndWonMetrics(conn, campaign, sinceDay) {
  const attrRows = await loadGuardAttributionRows(conn, campaign, sinceDay);
  const leadById = attrRows.length ? await loadAttributionLeads(conn, attrRows) : new Map();
  const rawCustomerIds = [...new Set(attrRows
    .map((row) => resolveAttributionCustomerId(row, leadById))
    .filter(Boolean)
    .map(String))];
  const customers = rawCustomerIds.length
    ? await conn('customers')
      .whereIn('id', rawCustomerIds)
      .select('id', 'first_name', 'last_name', 'phone', 'email', 'created_at')
    : [];
  const customerMap = new Map(customers.map((c) => [String(c.id), c]));
  const earliestByCustomer = firstAcquisitionDayByCustomer(attrRows, leadById, customerMap);
  const seenLeadIds = new Set(attrRows.filter((r) => r.lead_id).map((r) => String(r.lead_id)));
  const extraBridgedLeads = await countUnclaimedBridgedQualifiedLeads(conn, campaign, sinceDay, seenLeadIds);
  const qualifiedLeads = qualifiedAttrKeys(attrRows, leadById, earliestByCustomer) + extraBridgedLeads;
  const realIds = [...earliestByCustomer.keys()];
  if (!realIds.length) return { qualifiedLeads, wonCustomers: 0 };
  const [paidInvoices, bookedVisits] = await Promise.all([
    conn('invoices')
      .whereIn('customer_id', realIds)
      .where('status', 'paid')
      .whereNull('archived_at')
      .select('customer_id', 'paid_at', 'created_at'),
    excludeHeld(
      conn('scheduled_services')
        .whereIn('customer_id', realIds)
        .whereIn('status', WON_VISIT_STATUSES)
        .whereNull('cancelled_at')
        .where(customerVisibleBookingWhere),
      'scheduled_services',
    ).select('customer_id', 'created_at', ...heldColumn()),
  ]);
  const won = new Set();
  for (const inv of paidInvoices) {
    const cid = String(inv.customer_id);
    const stamp = inv.paid_at || inv.created_at;
    if (stamp && etDateString(new Date(stamp)) >= earliestByCustomer.get(cid)) won.add(cid);
  }
  for (const visit of bookedVisits) {
    if (rowIsHeld(visit)) continue;
    const cid = String(visit.customer_id);
    if (visit.created_at && etDateString(new Date(visit.created_at)) >= earliestByCustomer.get(cid)) won.add(cid);
  }
  return { qualifiedLeads, wonCustomers: won.size };
}

/**
 * Evaluates spend guards ($300+ with 0 qualified leads, OR $800+ in 90d with >$400/won customer).
 * Purely read-only; trips decision to 'stop' and raises one monthly-deduped owner alert.
 */
async function evaluateCpaGuard(conn, campaign, { now = new Date() } = {}) {
  const sinceDay = etDateString(addETDays(now, -CPA_GUARD_WINDOW_DAYS));
  const spendRows = await conn('ad_performance_daily')
    .where('campaign_id', campaign.id)
    .where('date', '>=', sinceDay)
    .select('cost');
  const spend = Math.round(spendRows.reduce((acc, r) => acc + (Number(r.cost) || 0), 0) * 100) / 100;
  if (spend < CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS) {
    return { tripped: false, spend, qualifiedLeads: null, wonCustomers: null, costPerWon: null, trigger: null };
  }
  const { qualifiedLeads, wonCustomers } = await countLeadAndWonMetrics(conn, campaign, sinceDay);
  const costPerWon = wonCustomers > 0 ? Math.round((spend / wonCustomers) * 100) / 100 : null;
  if (qualifiedLeads === 0) {
    return { tripped: true, spend, qualifiedLeads: 0, wonCustomers, costPerWon, trigger: 'zero_qualified_leads' };
  }
  if (spend < CPA_GUARD_MIN_SPEND_DOLLARS) {
    return { tripped: false, spend, qualifiedLeads, wonCustomers, costPerWon, trigger: null };
  }
  const tripped = wonCustomers === 0 || costPerWon > CPA_GUARD_MAX_COST_PER_WON_DOLLAR;
  return { tripped, spend, qualifiedLeads, wonCustomers, costPerWon, trigger: tripped ? 'cpa_ceiling' : null };
}

function cpaAlertWhy(pushResult, liveGateOn) {
  if (liveGateOn && pushResult?.ok === false) {
    return 'A Route Fill search campaign hit its spend guard and auto-pause failed, pause it manually.';
  }
  if (liveGateOn && pushResult?.paused) {
    return 'A Route Fill search campaign hit its spend guard and was paused on Google.';
  }
  return 'A Route Fill search campaign hit its spend guard while live control is off, review in Ads.';
}

async function notifyCpaGuardTripped(campaign, pushResult, liveGateOn, now) {
  const monthKey = etDateString(now).slice(0, 7);
  try {
    await raiseAdminAlert('lead', {
      area: 'Leads',
      severity: 'needs-you',
      action: 'Route Fill ad hit CPA guard',
      why: cpaAlertWhy(pushResult, liveGateOn),
      subject: { type: 'check', id: campaign.id },
      doneWhen: 'pause_campaign',
      who: 'person',
      link: '/admin/ads',
    }, { bell: true, dedupeKey: `ads-route-fill:cpa-guard:${campaign.id}:${monthKey}` });
  } catch (err) {
    logger.warn(`[ads-route-fill] CPA guard alert failed for ${campaign.campaign_name}: ${err.message}`);
  }
}

/** Loads { [campaignId]: 'YYYY-MM-DD' } from system_settings. Returns null on read failure (fail closed). */
async function loadLastPushDates(conn) {
  try {
    const row = await conn('system_settings').where({ key: LAST_PUSH_DATE_KEY }).first();
    return parseJsonObject(row?.value) || {};
  } catch (err) {
    logger.error(`[ads-route-fill] failed to read ${LAST_PUSH_DATE_KEY}: ${err.message}`);
    return null;
  }
}

/** Persists the per-campaign ET calendar date lock immediately after a successful live push. */
async function saveLastPushDates(conn, dates, now) {
  await conn('system_settings')
    .insert({
      key: LAST_PUSH_DATE_KEY,
      value: JSON.stringify(dates),
      category: 'ads',
      description: 'Last ET calendar date each campaign pushed a route-fill update to Google Ads',
    })
    .onConflict('key')
    .merge({ value: JSON.stringify(dates), updated_at: now });
}

function isInWeeklyCooldown(lastPushDate, todayEt) {
  if (!lastPushDate) return false;
  const elapsed = diffDateOnlyDays(lastPushDate, todayEt);
  return elapsed === null || elapsed < ROUTINE_PUSH_COOLDOWN_DAYS;
}

/** Validates base budget, 1% stop floor, shared spend cap, and current-budget equality. */
function computeBudgetPlan(campaign, mode) {
  const baseBudget = parseFloat(campaign.daily_budget_base);
  if (campaign.daily_budget_base == null || !Number.isFinite(baseBudget) || baseBudget <= 0) {
    return { ok: false, skipped: 'missing_base_budget' };
  }
  const stopBudget = Math.max(0.01, Math.round(baseBudget) / 100);
  const targetBudget = mode === 'stop' ? stopBudget : baseBudget;
  const maxDailyBudget = Number(getBudgetManager().MAX_DAILY_BUDGET) || 1000;
  if (targetBudget > baseBudget || targetBudget > maxDailyBudget) {
    return { ok: false, skipped: 'budget_cap_exceeded' };
  }
  const expectedCents = Math.round(targetBudget * 100);
  const currentParsed = parseFloat(campaign.daily_budget_current);
  const currentCents = Number.isFinite(currentParsed) ? Math.round(currentParsed * 100) : null;
  const budgetMatches = mode === 'stop'
    ? campaign.budget_mode === 'stop' && currentCents !== null && currentCents <= expectedCents
    : campaign.budget_mode === mode && currentCents === expectedCents;
  const isDecrease = currentCents !== null && currentCents > expectedCents;
  return { ok: true, baseBudget, targetBudget, budgetMatches, isDecrease };
}

function hasActiveOwnerHold(metadata, todayEt) {
  const bm = getBudgetManager();
  return typeof bm.activeBudgetHold === 'function' && Boolean(bm.activeBudgetHold(metadata, todayEt));
}

/** Re-verifies active status and owner holds under the campaign FOR UPDATE lock before mutating Google geo targets. */
async function syncGeoTargetsLocked(conn, campaign, diff, todayEt) {
  return conn.transaction(async (trx) => {
    const locked = await trx('ad_campaigns').where({ id: campaign.id }).forUpdate().first();
    if (!locked || locked.status !== 'active' || !routeLineOf(locked)) {
      return { skipped: 'campaign_not_active' };
    }
    if (hasActiveOwnerHold(locked.metadata, todayEt)) {
      return { skipped: 'budget_hold' };
    }
    const synced = await getGoogleAds().syncCampaignZipTargets(campaign.platform_campaign_id, {
      addGeoIds: diff.add,
      removeResourceNames: diff.remove,
      verifyReadback: true,
    });
    if (!synced || !synced.ok) {
      logger.error(`[ads-route-fill] ${campaign.campaign_name}: geo target sync failed; skipping budget raise`);
      return {
        ok: false,
        mutated: Boolean(synced?.mutated),
        error: synced?.readbackFailed ? 'Google Ads location read-back failed' : 'Google Ads location update failed',
      };
    }
    return { ok: true, mutated: true, added: synced.added, removed: synced.removed };
  });
}

function isEmergencyStop(decision) {
  return decision.budget_mode === 'stop'
    && Boolean(decision.cpa_guard?.tripped || decision.monthly_cap_guard?.tripped);
}

/** Applies the live budget change through budgetManager.setMode (locked writer + active-hold recheck + audit trail). */
async function pushCampaignBudget(campaign, decision, budgetPlan, todayEt) {
  if (budgetPlan.budgetMatches) {
    return { ok: true, changed: false, mode: decision.budget_mode, amount: budgetPlan.targetBudget };
  }
  const result = await getBudgetManager().setMode(campaign.id, decision.budget_mode, decision.reason, {
    requireLivePush: true,
    requireActive: true,
    trigger: 'auto',
    allowSameModeReconcile: true,
    respectActiveHold: true,
    holdCheckDate: todayEt,
    verifyReadback: true,
    ...(decision.budget_mode === 'stop' ? { preventRaise: true } : {}),
  });
  if (result?.skipped === 'budget_hold') {
    return {
      ok: true,
      skipped: 'budget_hold',
      changed: false,
      mode: campaign.budget_mode,
      amount: Number(campaign.daily_budget_current),
    };
  }
  const appliedAmount = Number.isFinite(Number(result?.newBudget)) ? Number(result.newBudget) : budgetPlan.targetBudget;
  return {
    ok: true,
    changed: !result?.noop,
    mode: decision.budget_mode,
    amount: appliedAmount,
  };
}

function preflightSkipReason({ campaign, decision, targets, problems: campaignProblems = [] }, { todayEt, budgetPlan }) {
  if (campaign.status !== 'active') return 'campaign_not_active';
  if (!campaign.platform_campaign_id || !decision.budget_mode || targets.nonSearch) return 'preflight_failed';
  if (decision.budget_mode !== 'stop' && (campaignProblems.length > 0 || !targets.ok)) return 'preflight_failed';
  if (hasActiveOwnerHold(campaign.metadata, todayEt)) return 'budget_hold';
  if (!budgetPlan.ok) return budgetPlan.skipped;
  return null;
}

function routineCadenceSkipReason(campaignId, { todayEt, hourEt, lastPushDates }) {
  if (hourEt < ROUTINE_PUSH_MIN_HOUR_ET) return 'outside_push_window';
  if (!lastPushDates) return 'daily_lock_unreadable';
  if (isInWeeklyCooldown(lastPushDates[campaignId], todayEt)) return 'weekly_cooldown';
  return null;
}

function hasGeoDiff(decision, diff) {
  return decision.budget_mode === 'base' && (diff.add.length > 0 || diff.remove.length > 0);
}

/** Pre-flight skip reason for one campaign before any Google Ads write, or null if eligible to push. */
function livePushSkipReason(item, { todayEt, hourEt, lastPushDates, budgetPlan }) {
  const preflight = preflightSkipReason(item, { todayEt, budgetPlan });
  if (preflight) return preflight;
  const { campaign, decision, diff } = item;
  if (!hasGeoDiff(decision, diff) && budgetPlan.budgetMatches) return 'no_change';
  const isDownwardStop = decision.budget_mode === 'stop' && budgetPlan.isDecrease;
  return isDownwardStop ? null : routineCadenceSkipReason(campaign.id, { todayEt, hourEt, lastPushDates });
}

async function stampPushCooldown(conn, lastPushDates, campaignId, todayEt, now) {
  if (!lastPushDates) return false;
  lastPushDates[campaignId] = todayEt;
  await saveLastPushDates(conn, lastPushDates, now);
  return true;
}

async function pushEmergencyPause(campaign, decision, targets, todayEt) {
  if (!campaign.platform_campaign_id || targets?.nonSearch) return { attempted: false, skipped: 'preflight_failed' };
  const result = await getBudgetManager().pauseCampaignEmergency(campaign.id, decision.reason, { trigger: 'auto' });
  return {
    attempted: true, ok: true, date_et: todayEt, action: 'pause', paused: true,
    googleAdsUpdated: Boolean(result?.googleAdsUpdated),
    budget: { changed: !result?.noop, mode: 'paused', amount: 0 },
  };
}

/** Executes the live push for one campaign (verified pause for emergency stops, budget/geo for routine runs). Never throws. */
async function pushCampaignLive(item, { todayEt, hourEt, lastPushDates, conn, now }) {
  const { campaign, decision, diff, targets } = item;
  try {
    if (isEmergencyStop(decision)) return await pushEmergencyPause(campaign, decision, targets, todayEt);
    const budgetPlan = computeBudgetPlan(campaign, decision.budget_mode);
    const skipped = livePushSkipReason(item, { todayEt, hourEt, lastPushDates, budgetPlan });
    if (skipped) return { attempted: false, skipped };

    let geoResult = { added: 0, removed: 0 };
    let lockStamped = false;
    if (hasGeoDiff(decision, diff)) {
      const geoRes = await syncGeoTargetsLocked(conn, campaign, diff, todayEt);
      if (geoRes.skipped) return { attempted: false, skipped: geoRes.skipped };
      // Stamp the per-campaign cooldown date whenever Google accepted a live geo mutation so a
      // read-back or budget push failure can never authorize a repeat targeting rewrite during cooldown.
      if (geoRes.mutated) lockStamped = await stampPushCooldown(conn, lastPushDates, campaign.id, todayEt, now);
      if (!geoRes.ok) return { attempted: true, ok: false, step: 'geo_targets', error: geoRes.error };
      geoResult = { added: geoRes.added, removed: geoRes.removed };
    }

    const budgetResult = await pushCampaignBudget(campaign, decision, budgetPlan, todayEt);
    if (!lockStamped && budgetResult.skipped) return { attempted: false, skipped: budgetResult.skipped };
    if (!budgetResult.ok) {
      logger.error(`[ads-route-fill] ${campaign.campaign_name}: budget push failed: ${budgetResult.error}`);
      return { attempted: true, ok: false, step: 'budget', geo: geoResult, error: budgetResult.error };
    }

    if (!lockStamped && budgetResult.changed) await stampPushCooldown(conn, lastPushDates, campaign.id, todayEt, now);
    logger.info(`[ads-route-fill] ${campaign.campaign_name}: live push ok (geo +${geoResult.added} -${geoResult.removed}, `
      + `budget ${budgetResult.changed ? `${budgetResult.mode} $${budgetResult.amount}` : 'unchanged'})`);
    return {
      attempted: true,
      ok: true,
      date_et: todayEt,
      geo: geoResult,
      budget: {
        changed: budgetResult.changed,
        mode: budgetResult.mode,
        amount: budgetResult.amount,
        ...(budgetResult.skipped ? { skipped: budgetResult.skipped } : {}),
      },
    };
  } catch (err) {
    logger.error(`[ads-route-fill] ${campaign.campaign_name}: live push error: ${err.message}`);
    return { attempted: true, ok: false, error: err.message };
  }
}

/** Both rows in one transaction; one history entry per tick (a second run of the same cron occurrence replaces it). */
async function saveRun(conn, run, now) {
  await conn.transaction(async (trx) => {
    const prior = await trx('system_settings').where({ key: HISTORY_KEY }).first();
    const kept = parseHistory(prior?.value).filter((entry) => !entry || entry.tick !== run.tick);
    const entry = { at: run.at, tick: run.tick, mode: run.mode, campaigns: run.campaigns.map(compactCampaign) };
    const history = [...kept, entry].slice(-HISTORY_MAX);
    const upsert = (key, value, description) => trx('system_settings')
      .insert({ key, value, category: 'ads', description })
      .onConflict('key')
      .merge({ value, updated_at: now });
    await upsert(LAST_KEY, JSON.stringify(run), 'Latest ads route-fill run');
    await upsert(HISTORY_KEY, JSON.stringify(history), `Recent ads route-fill runs (last ${HISTORY_MAX})`);
  });
}

/**
 * One run of the record (and once-daily live push when GATE_ADS_ROUTE_FILL_LIVE + GATE_ADS_BUDGET_LIVE_PUSH are on).
 *
 * Returns { tick, campaigns, problems }:
 *   campaigns: one entry per marked campaign: { campaign_id, platform_campaign_id, campaign_name, status, line,
 *              budget_mode: 'base' | 'stop' | null, reason, zips, areas, targets, [push], [push_skipped] }.
 *   problems:  one line per campaign that failed a check or could not be read, plus a failed save. Empty = clean.
 * With no marked campaign it reads nothing more and returns tick null.
 * Throws when the route record cannot be built; nothing is recorded then.
 */
function applyStopDecision(decision, guardKey, guardResult, reason) {
  decision.budget_mode = 'stop';
  decision.zips = [];
  decision.areas = [];
  decision[guardKey] = guardResult;
  decision.reason = reason;
}

function markGuardFailure(item, problems, message) {
  if (item.decision.budget_mode !== 'stop') {
    item.decision.budget_mode = null;
    item.decision.zips = [];
  }
  item.problems.push(message);
  problems.push(message);
}

function applyMonthlyCapStop(picked, monthlyCap) {
  for (const { decision } of picked) {
    if (decision.cpa_guard?.tripped) {
      decision.monthly_cap_guard = monthlyCap;
      continue;
    }
    applyStopDecision(
      decision,
      'monthly_cap_guard',
      monthlyCap,
      `Monthly cap guard: $${monthlyCap.monthSpend} portfolio ad spend reached $${monthlyCap.capDollars}/mo ceiling`,
    );
  }
}

async function applyCpaGuards(conn, picked, portfolio, problems, now) {
  for (const item of picked) {
    const { campaign, decision } = item;
    try {
      const cpaGuard = await evaluateCpaGuard(conn, campaign, { now });
      if (!cpaGuard.tripped) continue;
      const reason = cpaGuard.trigger === 'zero_qualified_leads'
        ? `CPA guard: $${cpaGuard.spend} spent with 0 qualified leads`
        : `CPA guard: $${cpaGuard.spend} spent with ${cpaGuard.wonCustomers} won customer(s) (> $${CPA_GUARD_MAX_COST_PER_WON_DOLLAR}/won)`;
      applyStopDecision(decision, 'cpa_guard', cpaGuard, reason);
    } catch (err) {
      markGuardFailure(item, problems, `${campaign.campaign_name}: CPA guard check failed (${err.message})`);
    }
  }
  if (portfolio?.error) {
    for (const item of picked) {
      markGuardFailure(item, problems, `${item.campaign.campaign_name}: Monthly cap guard check failed (${portfolio.error})`);
    }
    return;
  }
  if (portfolio?.tripped) {
    applyMonthlyCapStop(picked, portfolio);
    return;
  }
  if (!portfolio?.syncIncomplete) return;
  for (const item of picked) {
    markGuardFailure(item, problems, `${item.campaign.campaign_name}: Monthly spend sync incomplete (${portfolio.staleJobs.join(', ')})`);
  }
}

async function attachPestRouteFillWindow(conn, now, record, campaigns) {
  if (typeof routeAreas.loadPestRouteFillWindow !== 'function'
    || record.pest_route_fill_window
    || !campaigns.some((c) => routeLineOf(c) === 'pest')) return;
  record.pest_route_fill_window = await routeAreas.loadPestRouteFillWindow(conn, now, record);
}

async function lookupRunGeoTargets(picked) {
  const allZips = [...new Set(picked.flatMap((p) => p.decision.zips))].sort();
  if (!allZips.length) return { geo: {}, geoError: null };
  try {
    return { geo: await geoTargets(allZips), geoError: null };
  } catch (err) {
    return { geo: {}, geoError: err.message };
  }
}

async function runIndependentPortfolioWatch(conn, now, problems) {
  try {
    return await portfolioSpendWatch.evaluatePortfolioSpend(conn, { now });
  } catch (err) {
    problems.push(`Portfolio spend watch failed (${err.message})`);
    return { error: err.message, tripped: false, syncIncomplete: true, staleJobs: [], alertableStaleJobs: [] };
  }
}

async function emergencyPauseActiveCampaigns(campaigns, reason, todayEt, problems) {
  const summary = { paused: 0, failed: 0 };
  for (const campaign of campaigns) {
    if (!campaign.platform_campaign_id) continue;
    try {
      const geoRead = await getGoogleAds().readCampaignGeoTargets(campaign.platform_campaign_id);
      if (!geoRead) throw new Error('Google did not confirm Search campaign type');
      if (!geoRead.search) continue;
      await getBudgetManager().pauseCampaignEmergency(campaign.id, reason, { trigger: 'auto' });
      summary.paused += 1;
    } catch (err) {
      summary.failed += 1;
      problems.push(`${campaign.campaign_name}: emergency pause failed (${err.message})`);
    }
  }
  return summary;
}

async function runLivePushBatch(conn, evaluated, problems, now) {
  const pauseSummary = { paused: 0, failed: 0 };
  const [todayEt, hourEt] = [etDateString(now), etParts(now).hour];
  const lastPushDates = await loadLastPushDates(conn);
  for (const item of evaluated) {
    const pushResult = await pushCampaignLive(item, { todayEt, hourEt, lastPushDates, conn, now });
    item.entry.push = pushResult;
    if (pushResult.skipped) item.entry.push_skipped = pushResult.skipped;
    const failed = pushResult.attempted && pushResult.ok === false;
    if (failed) {
      if (pushResult.step === 'pause' || isEmergencyStop(item.decision)) pauseSummary.failed += 1;
      problems.push(`${item.campaign.campaign_name}: live push failed (${pushResult.error || 'unknown error'})`);
    } else if (pushResult.paused) {
      pauseSummary.paused += 1;
    }
  }
  return pauseSummary;
}

async function applyLivePushes(conn, evaluated, portfolio, problems, now) {
  const liveGateOn = isLivePushEnabled();
  const pauseSummary = liveGateOn
    ? await runLivePushBatch(conn, evaluated, problems, now)
    : { paused: 0, failed: 0 };
  for (const item of evaluated) {
    if (item.decision.cpa_guard?.tripped) {
      await notifyCpaGuardTripped(item.campaign, item.entry.push, liveGateOn, now);
    }
  }
  await portfolioSpendWatch.notifyPortfolioSpend(portfolio, { liveGateOn, pauseSummary, now });
}

async function saveLastOnly(conn, run, now, problems) {
  try {
    await conn('system_settings')
      .insert({ key: LAST_KEY, value: JSON.stringify(run), category: 'ads', description: 'Latest ads route-fill run' })
      .onConflict('key')
      .merge({ value: JSON.stringify(run), updated_at: now });
  } catch (err) {
    problems.push(`the run was not saved: ${err.message}`);
  }
}

async function recordRun({ now = new Date(), conn = db } = {}) {
  const problems = [];
  const liveGateOn = isLivePushEnabled();
  const mode = liveGateOn ? 'live' : 'shadow';
  const portfolio = await runIndependentPortfolioWatch(conn, now, problems);
  const rows = await conn('ad_campaigns').where('platform', 'google_ads');
  const campaigns = rows.filter((c) => ['active', 'paused'].includes(c.status) && routeLineOf(c));
  if (!campaigns.length) {
    await portfolioSpendWatch.notifyPortfolioSpend(portfolio, { liveGateOn, pauseSummary: { paused: 0, failed: 0 }, now });
    const emptyRun = { at: now.toISOString(), tick: null, mode, portfolio, campaigns: [] };
    await saveLastOnly(conn, emptyRun, now, problems);
    return { tick: null, campaigns: [], portfolio, problems };
  }

  let record;
  try {
    record = routeAreas.buildRouteAreas(await routeAreas.loadRouteAreasInput(conn, now));
    await attachPestRouteFillWindow(conn, now, record, campaigns);
  } catch (err) {
    const pauseSummary = portfolio.tripped && liveGateOn
      ? await emergencyPauseActiveCampaigns(campaigns, `Monthly cap guard: $${portfolio.monthSpend} portfolio spend`, etDateString(now), problems)
      : { paused: 0, failed: 0 };
    await portfolioSpendWatch.notifyPortfolioSpend(portfolio, { liveGateOn, pauseSummary, now });
    await saveLastOnly(conn, { at: now.toISOString(), tick: null, mode, portfolio, error: err.message, campaigns: [] }, now, problems);
    throw err;
  }

  const picked = campaigns.map((c) => ({ campaign: c, decision: decideLine(record, routeLineOf(c)), problems: [] }));
  await applyCpaGuards(conn, picked, portfolio, problems, now);
  const { geo, geoError } = await lookupRunGeoTargets(picked);

  const run = { at: now.toISOString(), tick: record.tick, mode, dates: record.dates, portfolio, campaigns: [] };
  const evaluated = [];
  for (const item of picked) {
    const { campaign, decision } = item;
    const { targets, diff } = await campaignTargets(campaign, decision, { geo, geoError });
    const problem = applyTargets(decision, targets, campaign);
    if (problem) {
      item.problems.push(problem);
      problems.push(problem);
    }
    const entry = {
      campaign_id: campaign.id,
      platform_campaign_id: campaign.platform_campaign_id || null,
      campaign_name: campaign.campaign_name,
      status: campaign.status,
      ...decision,
      targets,
    };
    run.campaigns.push(entry);
    evaluated.push({ campaign, decision, targets, diff, entry, problems: item.problems });
    logger.info(`[ads-route-fill] ${campaign.campaign_name} (${decision.line}, ${campaign.status}): ${decision.budget_mode || 'no decision'}, `
      + `${decision.zips.length} ZIPs${targetsNote(targets)}`);
  }

  await applyLivePushes(conn, evaluated, portfolio, problems, now);

  try {
    await saveRun(conn, run, now);
  } catch (err) {
    problems.push(`the run was not saved: ${err.message}`);
  }
  return { tick: record.tick, campaigns: run.campaigns, portfolio, problems };
}

/**
 * The cron's step. Logs each problem with its tick, and throws when the run had one, so job_health shows a failed
 * 'ads-route-fill' tick with its cause. A run with no marked campaign is a clean tick.
 */
async function recordRouteFill(opts) {
  const run = await recordRun(opts);
  for (const problem of run.problems) logger.error(`[ads-route-fill] tick ${run.tick}: ${problem}`);
  if (run.problems.length) {
    throw new Error(`route fill record: ${run.problems.length} problem(s) in tick ${run.tick}, first: ${run.problems[0]}`);
  }
  return run;
}

module.exports = {
  LAST_KEY,
  HISTORY_KEY,
  LAST_PUSH_DATE_KEY,
  HISTORY_MAX,
  ROUTE_LINES,
  PHASE2_MIN_WEEKLY_STOPS,
  FLOOR_WEEKLY_STOPS,
  ROUTINE_PUSH_COOLDOWN_DAYS,
  ROUTINE_PUSH_MIN_HOUR_ET,
  MAX_CLICK_CPC_CAP_DOLLARS,
  CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS,
  CPA_GUARD_MIN_SPEND_DOLLARS,
  CPA_GUARD_MAX_COST_PER_WON_DOLLAR,
  MONTHLY_COMBINED_CAP_DOLLARS,
  routeLineOf,
  decideLine,
  diffLocations,
  evaluateMonthlyCapGuard: portfolioSpendWatch.evaluatePortfolioSpend,
  evaluateCpaGuard,
  recordRun,
  recordRouteFill,
};
