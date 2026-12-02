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
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { isInternalTestContact } = require('../internal-test-customers');
const { raiseAdminAlert } = require('../admin-alert-compose');
const routeAreas = require('./route-areas');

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
// Nov 29 two-phase Route Fill thresholds and spend/CPC safety guards.
const PHASE2_MIN_WEEKLY_STOPS = 38;
const FLOOR_WEEKLY_STOPS = 44;
const MAX_CLICK_CPC_CAP_DOLLARS = 15;
const CPA_GUARD_MIN_SPEND_DOLLARS = 800;
const CPA_GUARD_MAX_COST_PER_WON_DOLLAR = 400;
const CPA_GUARD_WINDOW_DAYS = 90;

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
 * For `pest` when `pest_route_fill_window` is present (Nov 29 two-phase ruling):
 *   - >= 44 weekly stops across next 4 scheduled workdays -> 1% stop floor (reserves 1 callback slot/day).
 *   - < 38 weekly stops -> Phase 1 static 32-ZIP Core Corridor list, base budget.
 *   - 38..43 weekly stops -> Phase 2 dynamic open-day ZIPs across next 4 workdays.
 * Otherwise preserves the 2-day route-areas decision.
 */
function decidePestTwoPhase(record, window) {
  const daysCount = (window.workdays || []).length;
  const stops = Number(window.weekly_stops || 0);
  if (window.has_open_staffed_day === false) {
    return {
      line: 'pest',
      budget_mode: 'stop',
      phase: stops >= FLOOR_WEEKLY_STOPS ? 'floor' : 'unscheduled',
      weekly_stops: stops,
      zips: [],
      areas: [],
      reason: `Route rule: no staffed open pest workday across next ${daysCount} workdays (${stops} weekly stops)`,
    };
  }
  if (stops >= FLOOR_WEEKLY_STOPS) {
    return {
      line: 'pest',
      budget_mode: 'stop',
      phase: 'floor',
      weekly_stops: stops,
      zips: [],
      areas: [],
      reason: `Route rule: pest at ${stops} stops across next ${daysCount} workdays (>= ${FLOOR_WEEKLY_STOPS} floor)`,
    };
  }
  if (stops < PHASE2_MIN_WEEKLY_STOPS) {
    const coreZips = Array.isArray(record.core_corridor_zips) ? record.core_corridor_zips : [];
    if (!coreZips.length) {
      return {
        line: 'pest',
        budget_mode: 'stop',
        phase: 'core_corridor',
        weekly_stops: stops,
        zips: [],
        areas: [],
        reason: `Route rule: Phase 1 Core Corridor has no configured ZIPs (${stops} weekly stops)`,
      };
    }
    return {
      line: 'pest',
      budget_mode: 'base',
      phase: 'core_corridor',
      weekly_stops: stops,
      zips: coreZips,
      areas: [...(routeAreas.CORE_CORRIDOR_AREAS || [])],
      reason: `Route rule: Phase 1 Core Corridor (${stops} < ${PHASE2_MIN_WEEKLY_STOPS} weekly stops, ${coreZips.length} ZIPs)`,
    };
  }
  const openZips = Array.isArray(window.open_day_zips) ? window.open_day_zips : [];
  if (!openZips.length) {
    return {
      line: 'pest',
      budget_mode: 'stop',
      phase: 'dynamic_zips',
      weekly_stops: stops,
      zips: [],
      areas: [],
      reason: `Route rule: Phase 2 no open pest workday ZIPs across next ${daysCount} workdays (${stops} weekly stops)`,
    };
  }
  return {
    line: 'pest',
    budget_mode: 'base',
    phase: 'dynamic_zips',
    weekly_stops: stops,
    zips: openZips,
    areas: window.open_day_areas || [],
    reason: `Route rule: Phase 2 dynamic ZIPs across next ${daysCount} workdays (${stops} weekly stops, ${openZips.length} ZIPs)`,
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
    if (!geoRead.search) return { targets: { ...base, error: 'the Google campaign is not a Search campaign' }, diff: emptyDiff };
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
  if (c.cpa_guard) out.cpa_guard = c.cpa_guard;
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
  const leads = await conn('leads').whereIn('id', leadIds).select('id', 'customer_id', 'deleted_at');
  return new Map(leads.map((l) => [String(l.id), {
    customerId: l.customer_id ? String(l.customer_id) : null,
    deleted: Boolean(l.deleted_at),
  }]));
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

async function countWonCustomers(conn, campaignId, sinceDay) {
  const attrRows = await conn('ad_service_attribution')
    .where('campaign_id', campaignId)
    .where('lead_date', '>=', sinceDay)
    .select('customer_id', 'lead_id', 'lead_date', 'self_booked_appointment_id', ...CLICK_ID_FIELDS);
  if (!attrRows.length) return 0;
  const leadById = await loadAttributionLeads(conn, attrRows);
  const rawCustomerIds = [...new Set(attrRows
    .map((row) => resolveAttributionCustomerId(row, leadById))
    .filter(Boolean)
    .map(String))];
  if (!rawCustomerIds.length) return 0;
  const customers = await conn('customers')
    .whereIn('id', rawCustomerIds)
    .select('id', 'first_name', 'last_name', 'phone', 'email', 'created_at');
  const customerMap = new Map(customers.map((c) => [String(c.id), c]));
  const earliestByCustomer = firstAcquisitionDayByCustomer(attrRows, leadById, customerMap);
  const realIds = [...earliestByCustomer.keys()];
  if (!realIds.length) return 0;
  const paidInvoices = await conn('invoices')
    .whereIn('customer_id', realIds)
    .where('status', 'paid')
    .select('customer_id', 'paid_at', 'created_at');
  const won = new Set();
  for (const inv of paidInvoices) {
    const cid = String(inv.customer_id);
    const stamp = inv.paid_at || inv.created_at;
    if (!stamp) continue;
    if (etDateString(new Date(stamp)) >= earliestByCustomer.get(cid)) won.add(cid);
  }
  return won.size;
}

/**
 * Evaluates the Nov 29 spend guard ($800+ spent in 90d with >$400 cost per won customer).
 * Purely read-only; trips decision to 'stop' and raises one monthly-deduped owner alert.
 */
async function evaluateCpaGuard(conn, campaign, { now = new Date() } = {}) {
  const sinceDay = etDateString(addETDays(now, -CPA_GUARD_WINDOW_DAYS));
  const spendRows = await conn('ad_performance_daily')
    .where('campaign_id', campaign.id)
    .where('date', '>=', sinceDay)
    .select('cost');
  const spend = Math.round(spendRows.reduce((acc, r) => acc + (Number(r.cost) || 0), 0) * 100) / 100;
  if (spend < CPA_GUARD_MIN_SPEND_DOLLARS) {
    return { tripped: false, spend, wonCustomers: null, costPerWon: null };
  }
  const wonCustomers = await countWonCustomers(conn, campaign.id, sinceDay);
  const costPerWon = wonCustomers > 0 ? Math.round((spend / wonCustomers) * 100) / 100 : null;
  const tripped = wonCustomers === 0 || costPerWon > CPA_GUARD_MAX_COST_PER_WON_DOLLAR;
  return { tripped, spend, wonCustomers, costPerWon };
}

async function notifyCpaGuardTripped(campaign, now) {
  const monthKey = etDateString(now).slice(0, 7);
  try {
    await raiseAdminAlert('Leads', {
      area: 'Leads',
      severity: 'needs-you',
      action: 'Pause Route Fill search ad',
      why: 'Route Fill search spent over $800 with cost per won customer above $400 and was dropped to floor.',
      subject: { type: 'check', id: campaign.id },
      doneWhen: 'pause_campaign',
      who: 'person',
      link: '/admin/ads',
    }, { dedupeKey: `ads-route-fill:cpa-guard:${campaign.id}:${monthKey}` });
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
  const budgetMatches = campaign.budget_mode === mode && currentCents === expectedCents;
  return { ok: true, baseBudget, targetBudget, budgetMatches };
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
    });
    if (!synced || !synced.ok) {
      logger.error(`[ads-route-fill] ${campaign.campaign_name}: geo target sync failed; skipping budget raise`);
      return { ok: false, error: 'Google Ads location update failed' };
    }
    return { ok: true, added: synced.added, removed: synced.removed };
  });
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
  return {
    ok: true,
    changed: !result?.noop,
    mode: decision.budget_mode,
    amount: budgetPlan.targetBudget,
  };
}

/** Pre-flight skip reason for one campaign before any Google Ads write, or null if eligible to push. */
function livePushSkipReason({ campaign, decision, targets, diff }, { todayEt, lastPushDates, hasProblems, budgetPlan }) {
  if (campaign.status !== 'active') return 'campaign_not_active';
  if ((decision.budget_mode !== 'stop' && hasProblems) || !targets.ok || !decision.budget_mode) return 'preflight_failed';
  if (hasActiveOwnerHold(campaign.metadata, todayEt)) return 'budget_hold';
  if (!lastPushDates) return 'daily_lock_unreadable';
  if (lastPushDates[campaign.id] === todayEt) return 'daily_limit_reached';
  if (!budgetPlan.ok) return budgetPlan.skipped;
  const hasGeoChange = decision.budget_mode === 'base' && (diff.add.length > 0 || diff.remove.length > 0);
  if (!hasGeoChange && budgetPlan.budgetMatches) return 'no_change';
  return null;
}

/** Executes the once-daily live push for one campaign. Never throws. */
async function pushCampaignLive(item, { todayEt, lastPushDates, hasProblems, conn, now }) {
  const { campaign, decision, diff } = item;
  try {
    const budgetPlan = computeBudgetPlan(campaign, decision.budget_mode);
    const skipped = livePushSkipReason(item, { todayEt, lastPushDates, hasProblems, budgetPlan });
    if (skipped) return { attempted: false, skipped };

    let geoResult = { added: 0, removed: 0 };
    let dailyLockStamped = false;
    if (decision.budget_mode === 'base' && (diff.add.length > 0 || diff.remove.length > 0)) {
      const geoRes = await syncGeoTargetsLocked(conn, campaign, diff, todayEt);
      if (geoRes.skipped) return { attempted: false, skipped: geoRes.skipped };
      if (!geoRes.ok) return { attempted: true, ok: false, step: 'geo_targets', error: geoRes.error };
      geoResult = { added: geoRes.added, removed: geoRes.removed };
      // Stamp the ET daily lock immediately after Google accepts a live geo mutation so a
      // subsequent budget push failure can never authorize a second targeting rewrite today.
      lastPushDates[campaign.id] = todayEt;
      await saveLastPushDates(conn, lastPushDates, now);
      dailyLockStamped = true;
    }

    const budgetResult = await pushCampaignBudget(campaign, decision, budgetPlan, todayEt);
    if (!dailyLockStamped && budgetResult.skipped) return { attempted: false, skipped: budgetResult.skipped };
    if (!budgetResult.ok) {
      logger.error(`[ads-route-fill] ${campaign.campaign_name}: budget push failed: ${budgetResult.error}`);
      return { attempted: true, ok: false, step: 'budget', geo: geoResult, error: budgetResult.error };
    }

    if (!dailyLockStamped) {
      lastPushDates[campaign.id] = todayEt;
      await saveLastPushDates(conn, lastPushDates, now);
    }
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
async function applyCpaGuards(conn, picked, problems, now) {
  for (const { campaign, decision } of picked) {
    try {
      const cpaGuard = await evaluateCpaGuard(conn, campaign, { now });
      if (!cpaGuard.tripped) continue;
      decision.budget_mode = 'stop';
      decision.zips = [];
      decision.areas = [];
      decision.cpa_guard = cpaGuard;
      decision.reason = `CPA guard: $${cpaGuard.spend} spent with ${cpaGuard.wonCustomers} won customer(s) (> $${CPA_GUARD_MAX_COST_PER_WON_DOLLAR}/won)`;
    } catch (err) {
      decision.budget_mode = null;
      decision.zips = [];
      problems.push(`${campaign.campaign_name}: CPA guard check failed (${err.message})`);
    }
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

async function applyLivePushes(conn, evaluated, run, problems, now) {
  if (!isLivePushEnabled()) return;
  const todayEt = etDateString(now);
  const lastPushDates = await loadLastPushDates(conn);
  const hasProblems = problems.length > 0;
  for (const item of evaluated) {
    const pushResult = await pushCampaignLive(item, { todayEt, lastPushDates, hasProblems, conn, now });
    item.entry.push = pushResult;
    if (pushResult.skipped) item.entry.push_skipped = pushResult.skipped;
    if (pushResult.attempted && pushResult.ok === false) {
      problems.push(`${item.campaign.campaign_name}: live push failed (${pushResult.error || 'unknown error'})`);
      continue;
    }
    if (pushResult.attempted && pushResult.ok === true
      && item.decision.cpa_guard?.tripped
      && pushResult.budget?.mode === 'stop'
      && pushResult.budget?.changed) {
      await notifyCpaGuardTripped(item.campaign, now);
    }
  }
}

async function recordRun({ now = new Date(), conn = db } = {}) {
  const problems = [];
  // One plain read; the table holds a handful of rows.
  const rows = await conn('ad_campaigns').where('platform', 'google_ads');
  const campaigns = rows.filter((c) => ['active', 'paused'].includes(c.status) && routeLineOf(c));
  if (!campaigns.length) return { tick: null, campaigns: [], problems };

  const record = routeAreas.buildRouteAreas(await routeAreas.loadRouteAreasInput(conn, now));
  await attachPestRouteFillWindow(conn, now, record, campaigns);
  const picked = campaigns.map((c) => ({ campaign: c, decision: decideLine(record, routeLineOf(c)) }));
  await applyCpaGuards(conn, picked, problems, now);
  const { geo, geoError } = await lookupRunGeoTargets(picked);

  const run = { at: now.toISOString(), tick: record.tick, mode: isLivePushEnabled() ? 'live' : 'shadow', dates: record.dates, campaigns: [] };
  const evaluated = [];
  for (const { campaign, decision } of picked) {
    const { targets, diff } = await campaignTargets(campaign, decision, { geo, geoError });
    const problem = applyTargets(decision, targets, campaign);
    if (problem) problems.push(problem);
    const entry = {
      campaign_id: campaign.id,
      platform_campaign_id: campaign.platform_campaign_id || null,
      campaign_name: campaign.campaign_name,
      status: campaign.status,
      ...decision,
      targets,
    };
    run.campaigns.push(entry);
    evaluated.push({ campaign, decision, targets, diff, entry });
    logger.info(`[ads-route-fill] ${campaign.campaign_name} (${decision.line}, ${campaign.status}): ${decision.budget_mode || 'no decision'}, `
      + `${decision.zips.length} ZIPs${targetsNote(targets)}`);
  }

  await applyLivePushes(conn, evaluated, run, problems, now);

  try {
    await saveRun(conn, run, now);
  } catch (err) {
    problems.push(`the run was not saved: ${err.message}`);
  }
  return { tick: record.tick, campaigns: run.campaigns, problems };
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
  MAX_CLICK_CPC_CAP_DOLLARS,
  CPA_GUARD_MIN_SPEND_DOLLARS,
  CPA_GUARD_MAX_COST_PER_WON_DOLLAR,
  routeLineOf,
  decideLine,
  diffLocations,
  evaluateCpaGuard,
  recordRun,
  recordRouteFill,
};
