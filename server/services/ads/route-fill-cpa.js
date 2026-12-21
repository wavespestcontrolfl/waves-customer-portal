/**
 * 90-day first-touch CPA guard for Google Ads Route Fill campaigns:
 * exact 90-day inclusive ET window (validated non-future cpa_guard_reset_at), cross-campaign first-touch ownership,
 * bridged phone-call winners, existing-customer exclusion, integer-cent math, $500 zero-win warn, and latch.
 */
const logger = require('../logger');
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../../utils/date-only');
const { isInternalTestContact } = require('../internal-test-customers');
const { NON_ENGAGED_LEAD_STATUSES } = require('../lead-statuses');
const { raiseAdminAlert } = require('../admin-alert-compose');
const { customerVisibleBookingWhere } = require('../call-booking-source-actions');
const { excludeHeld, heldColumn, rowIsHeld } = require('../visit-hold');
const { isMembershipCustomerRow } = require('../waveguard-existing-services');

const [CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS, CPA_GUARD_ZERO_WIN_WARN_DOLLARS, CPA_GUARD_MIN_SPEND_DOLLARS, CPA_GUARD_MAX_COST_PER_WON_DOLLAR, CPA_GUARD_WINDOW_DAYS] = [300, 500, 800, 400, 90];
const CPA_LATCH_KEY = 'ads.route_fill.cpa_latch';
const WON_VISIT_STATUSES = ['confirmed', 'en_route', 'on_site', 'completed'];
const CLICK_ID_FIELDS = ['gclid', 'wbraid', 'gbraid', 'fbclid', 'fbc'];
const JUNK_LEAD_STATUSES = new Set([...NON_ENGAGED_LEAD_STATUSES, 'disqualified']);
const QUALIFIED_LEAD_STATUSES = new Set(['qualified', 'booked', 'converted', 'won']);
function parseJsonObject(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v !== 'string') return null;
  try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
}
const etDayOf = (ts) => (ts ? etDateString(new Date(ts)) : null);
const strOrNull = (v) => (v ? String(v) : null);
const isTestCustomer = (c) => Boolean(c && isInternalTestContact({ customerId: c.id, firstName: c.first_name, lastName: c.last_name, phone: c.phone, email: c.email }));
const isLeadTestContact = (l) => Boolean(l && isInternalTestContact({ firstName: l.firstName, lastName: l.lastName, phone: l.phone, email: l.email }));
function resolveWindow(campaign, now) {
  const [todayEt, defaultSince] = [etDateString(now), etDateString(addETDays(now, -(CPA_GUARD_WINDOW_DAYS - 1)))];
  const raw = parseJsonObject(campaign?.metadata)?.cpa_guard_reset_at;
  const validReset = validDateOnly(raw) && raw <= todayEt ? raw : null;
  return { todayEt, sinceDay: validReset && validReset > defaultSince ? validReset : defaultSince, resetAt: validReset };
}
function isRepeatAttribution(row, customer) {
  if (!row.self_booked_appointment_id || row.lead_id) return false;
  if (CLICK_ID_FIELDS.some((k) => row[k])) return true;
  return Boolean(customer?.created_at) && etDayOf(customer.created_at) < dateOnlyString(row.lead_date);
}
function resolveAttrCustomerId(row, leadById) {
  if (!row.lead_id) return strOrNull(row.customer_id);
  const lead = leadById.get(String(row.lead_id));
  return lead?.deleted ? null : strOrNull(lead?.customerId || row.customer_id);
}
function isQualifiedNonJunkLead(lead) {
  if (!lead || lead.deleted) return false;
  const status = String(lead.status || '').trim().toLowerCase();
  return !JUNK_LEAD_STATUSES.has(status) && (lead.isQualified === true || QUALIFIED_LEAD_STATUSES.has(status));
}

async function loadLeadsMap(conn, leadIds) {
  const uniq = [...new Set((leadIds || []).filter(Boolean).map(String))];
  if (!uniq.length) return new Map();
  const rows = await conn('leads').whereIn('id', uniq).select('id', 'customer_id', 'deleted_at', 'first_name', 'last_name', 'phone', 'email', 'status', 'is_qualified', 'twilio_call_sid');
  return new Map((rows || []).map((l) => [String(l.id), { customerId: strOrNull(l.customer_id), deleted: Boolean(l.deleted_at), firstName: l.first_name || null, lastName: l.last_name || null, phone: l.phone || null, email: l.email || null, status: l.status ?? null, isQualified: l.is_qualified === true, twilioCallSid: l.twilio_call_sid || null }]));
}
async function hasUniqueGoogleCampaignName(conn, campaign) {
  if (!campaign?.campaign_name) return false;
  const rows = await conn('ad_campaigns').where('platform', 'google_ads').whereRaw('LOWER(campaign_name) = LOWER(?)', [campaign.campaign_name]).select('id');
  return (rows || []).length === 1;
}
async function loadGuardAttributionRows(conn, campaign, sinceDay, todayEt, uniqueName) {
  return conn('ad_service_attribution').where((qb) => {
    qb.where('campaign_id', campaign.id);
    if (uniqueName && campaign.campaign_name) qb.orWhere((q2) => q2.whereNull('campaign_id').where('lead_source', 'google_ads').whereRaw('LOWER(lead_source_detail) = LOWER(?)', [campaign.campaign_name]));
  }).where('lead_date', '>=', sinceDay).where('lead_date', '<=', todayEt).select('id', 'campaign_id', 'customer_id', 'lead_id', 'lead_date', 'created_at', 'lead_source', 'lead_source_detail', 'self_booked_appointment_id', ...CLICK_ID_FIELDS);
}
function extractBridgedCall(row) {
  const status = row.processing_status ? String(row.processing_status).toLowerCase() : null;
  if (row.processing_token != null || (status && status !== 'processed')) return null;
  const md = parseJsonObject(row.metadata) || {};
  const { campaignId, noAttribution, leadMatch = {} } = md.google_ads_call_bridge || {};
  const bridgeCampaignId = strOrNull(campaignId);
  if (!bridgeCampaignId || md.no_attribution === true || noAttribution === true) return null;
  const [callId, leadId, customerId] = [strOrNull(row.id), strOrNull(leadMatch.leadId), strOrNull(row.customer_id)];
  if ((!leadId && leadMatch.strategy === 'joined_lead') || ![callId, leadId, customerId].some(Boolean)) return null;
  return { callId, leadId, customerId, bridgeCampaignId, day: etDayOf(row.created_at), createdAt: row.created_at, strategy: leadMatch.strategy, callSid: row.twilio_call_sid, processingStatus: status, stampedLeadId: strOrNull(md.lead_id) };
}
function bridgedLeadStillLinked(cand, lead) {
  const settled = cand.processingStatus === 'processed';
  if (settled && cand.stampedLeadId && cand.stampedLeadId !== cand.leadId) return false;
  if (cand.strategy !== 'joined_lead') return settled;
  return Boolean(cand.callSid && lead.twilioCallSid === cand.callSid) || (settled && cand.stampedLeadId === cand.leadId);
}
async function resolveBridgedVisitCustomers(conn, eligible, leadMap) {
  const callIds = eligible.filter((c) => c.callId && !c.customerId && !(c.leadId && leadMap.get(c.leadId)?.customerId)).map((c) => c.callId);
  const byCall = new Map();
  if (!callIds.length) return byCall;
  const rows = await excludeHeld(conn('scheduled_services').whereIn('source_call_log_id', callIds).whereNull('cancelled_at').where(customerVisibleBookingWhere), 'scheduled_services')
    .select('source_call_log_id', 'customer_id', ...heldColumn());
  for (const v of rows || []) if (!rowIsHeld(v) && v.customer_id) byCall.set(String(v.source_call_log_id), String(v.customer_id));
  return byCall;
}
function resolveBridgedCandidate(cand, leadMap, visitCustByCall) {
  const lead = cand.leadId ? leadMap.get(cand.leadId) : null;
  if (cand.leadId && lead && !bridgedLeadStillLinked(cand, lead)) return { validLead: false, cid: null };
  const validLead = Boolean(lead && isQualifiedNonJunkLead(lead) && !isLeadTestContact(lead));
  const cid = (validLead && lead.customerId) || cand.customerId || visitCustByCall.get(cand.callId) || null;
  return { validLead, cid };
}
function buildBridgedTouch(cand, cid, own) {
  const ts = cand.createdAt ? new Date(cand.createdAt).getTime() : 0;
  return { customerId: cid, day: cand.day, ts, id: `c:${cand.callId || cand.leadId || cid}`, belongsToCampaign: own };
}
function summarizeBridgedCalls(unclaimed, campPid, seenLeadIds, leadMap, visitCustByCall) {
  const [qualifiedLeadIds, customerEarliest, touches] = [new Set(), new Map(), []];
  for (const cand of unclaimed) {
    const { validLead, cid } = resolveBridgedCandidate(cand, leadMap, visitCustByCall);
    const own = Boolean(campPid && cand.bridgeCampaignId === campPid);
    if (cid && cand.day) touches.push(buildBridgedTouch(cand, cid, own));
    if (!own || (cand.leadId && seenLeadIds.has(cand.leadId))) continue;
    if (validLead) qualifiedLeadIds.add(cand.leadId);
    if (cid && cand.day && (!customerEarliest.has(cid) || cand.day < customerEarliest.get(cid))) customerEarliest.set(cid, cand.day);
  }
  return { qualifiedLeadIds, customerEarliest, touches };
}
async function loadUnclaimedBridgedCalls(conn, campaign, sinceDay, todayEt, seenLeadIds) {
  const rows = await conn('call_log').modify((qb) => require('../voice-agent/relay-protocol').whereNotSandboxCall(qb)).where('source', 'google_ads').whereNotNull('google_ads_bridged_at').where('created_at', '>=', parseETDateTime(`${sinceDay}T00:00:00`)).select('id', 'customer_id', 'twilio_call_sid', 'processing_token', 'processing_status', 'created_at', 'metadata');
  const cands = (rows || []).map(extractBridgedCall).filter((c) => c && (!c.day || c.day <= todayEt));
  if (!cands.length) return { qualifiedLeadIds: new Set(), customerEarliest: new Map(), touches: [] };
  const candLeadIds = [...new Set(cands.map((c) => c.leadId).filter(Boolean))];
  const claimedRows = candLeadIds.length ? await conn('ad_service_attribution').whereIn('lead_id', candLeadIds).select('lead_id') : [];
  const claimed = new Set((claimedRows || []).map((r) => String(r.lead_id)));
  const unclaimed = cands.filter((c) => !c.leadId || !claimed.has(c.leadId));
  const leadMap = await loadLeadsMap(conn, unclaimed.map((c) => c.leadId));
  return summarizeBridgedCalls(unclaimed, strOrNull(campaign?.platform_campaign_id), seenLeadIds, leadMap, await resolveBridgedVisitCustomers(conn, unclaimed, leadMap));
}

function rowBelongsToCampaign(row, campaign, uniqueName) {
  if (row.campaign_id != null) return String(row.campaign_id) === String(campaign.id);
  if (!row.lead_source_detail) return false;
  return uniqueName && Boolean(campaign.campaign_name) && String(row.lead_source_detail).toLowerCase() === String(campaign.campaign_name).toLowerCase();
}
function cmpTouch(a, b) {
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  return a.ts !== b.ts ? a.ts - b.ts : a.id.localeCompare(b.id);
}
async function loadCompetingAttrTouches(conn, ids, sinceDay, todayEt, campaign, uniqueName) {
  const linked = await conn('leads').whereIn('customer_id', ids).select('id', 'customer_id', 'deleted_at');
  const linkedLeadIds = [...new Set((linked || []).filter((l) => !l.deleted_at).map((l) => String(l.id)))];
  const cols = ['id', 'campaign_id', 'customer_id', 'lead_id', 'lead_date', 'created_at', 'lead_source_detail'];
  const [byCust, byLead] = await Promise.all([
    conn('ad_service_attribution').whereIn('customer_id', ids).where('lead_date', '>=', sinceDay).where('lead_date', '<=', todayEt).select(...cols),
    linkedLeadIds.length ? conn('ad_service_attribution').whereIn('lead_id', linkedLeadIds).where('lead_date', '>=', sinceDay).where('lead_date', '<=', todayEt).select(...cols) : [],
  ]);
  const merged = [...(byCust || []), ...(byLead || [])];
  const leadMap = await loadLeadsMap(conn, merged.map((r) => r.lead_id));
  const idSet = new Set(ids);
  return merged.reduce((acc, r) => {
    const [cid, day] = [resolveAttrCustomerId(r, leadMap), dateOnlyString(r.lead_date)];
    if (cid && day && idSet.has(cid)) acc.push({ customerId: cid, day, ts: r.created_at ? new Date(r.created_at).getTime() : 0, id: `a:${r.id || ''}`, belongsToCampaign: rowBelongsToCampaign(r, campaign, uniqueName) });
    return acc;
  }, []);
}
async function filterFirstTouchOwnedCustomers(conn, earliestByCustomer, campaign, sinceDay, todayEt, uniqueName, bridgedTouches) {
  const ids = [...earliestByCustomer.keys()];
  if (!ids.length) return earliestByCustomer;
  const idSet = new Set(ids);
  const attrTouches = await loadCompetingAttrTouches(conn, ids, sinceDay, todayEt, campaign, uniqueName);
  const touches = [...attrTouches, ...(bridgedTouches || []).filter((t) => idSet.has(t.customerId))].sort(cmpTouch);
  const firstByCust = new Map();
  for (const t of touches) if (!firstByCust.has(t.customerId)) firstByCust.set(t.customerId, t);
  const owned = new Map();
  for (const [cid, day] of earliestByCustomer) {
    const first = firstByCust.get(cid);
    if (!first || day < first.day || first.belongsToCampaign) owned.set(cid, day);
  }
  return owned;
}

function collectCandidateCustomers(attrRows, leadById, customerMap, bridgedEarliest) {
  const earliest = new Map();
  const recordDay = (cid, day) => { if (!earliest.has(cid) || day < earliest.get(cid)) earliest.set(cid, day); };
  for (const row of attrRows) {
    const cid = resolveAttrCustomerId(row, leadById);
    const cust = cid ? customerMap.get(cid) : null;
    if (cust && !isTestCustomer(cust) && !isRepeatAttribution(row, cust)) recordDay(cid, dateOnlyString(row.lead_date));
  }
  for (const [cid, day] of bridgedEarliest) if (customerMap.get(cid) && !isTestCustomer(customerMap.get(cid))) recordDay(cid, day);
  return earliest;
}
function qualifiedAttrKeys(attrRows, leadById, earliestByCustomer) {
  const keys = new Set();
  for (const row of attrRows) {
    const cid = resolveAttrCustomerId(row, leadById);
    if (cid && !earliestByCustomer.has(cid)) continue;
    if (row.lead_id) {
      const lead = leadById.get(String(row.lead_id));
      if (!isQualifiedNonJunkLead(lead) || isLeadTestContact(lead)) continue;
      keys.add(cid ? `cust:${cid}` : `lead:${row.lead_id}`);
    } else if (cid) keys.add(`cust:${cid}`);
  }
  return keys.size;
}

function findPreExistingCustomers(ownedEarliest, paidInvoices, bookedVisits) {
  const preExisting = new Set();
  for (const inv of paidInvoices) {
    const [cid, earliest] = [String(inv.customer_id), ownedEarliest.get(String(inv.customer_id))];
    const [createdDay, paidDay] = [etDayOf(inv.created_at), etDayOf(inv.paid_at || inv.created_at)];
    if (earliest && ((createdDay && createdDay < earliest) || (paidDay && paidDay < earliest))) preExisting.add(cid);
  }
  for (const v of bookedVisits) {
    const [cid, earliest, visitDay] = [String(v.customer_id), ownedEarliest.get(String(v.customer_id)), etDayOf(v.created_at)];
    if (!rowIsHeld(v) && earliest && visitDay && visitDay < earliest) preExisting.add(cid);
  }
  return preExisting;
}
function evaluateWonCustomers(ownedEarliest, customerMap, paidInvoices, bookedVisits) {
  const preExisting = findPreExistingCustomers(ownedEarliest, paidInvoices, bookedVisits);
  const won = new Set();
  for (const inv of paidInvoices) {
    const [cid, earliest] = [String(inv.customer_id), ownedEarliest.get(String(inv.customer_id))];
    const [paidDay, createdDay] = [etDayOf(inv.paid_at || inv.created_at), etDayOf(inv.created_at)];
    if (earliest && !preExisting.has(cid) && paidDay >= earliest && (createdDay || paidDay) >= earliest) won.add(cid);
  }
  for (const v of bookedVisits) {
    const [cid, earliest, visitDay] = [String(v.customer_id), ownedEarliest.get(String(v.customer_id)), etDayOf(v.created_at)];
    if (!rowIsHeld(v) && earliest && !preExisting.has(cid) && visitDay && visitDay >= earliest) won.add(cid);
  }
  return { wonCustomers: won.size, recurringWonCustomers: [...won].filter((cid) => isMembershipCustomerRow(customerMap.get(cid))).length };
}

async function countLeadAndWonMetrics(conn, campaign, sinceDay, todayEt) {
  const uniqueName = await hasUniqueGoogleCampaignName(conn, campaign);
  const attrRows = await loadGuardAttributionRows(conn, campaign, sinceDay, todayEt, uniqueName);
  const leadById = attrRows.length ? await loadLeadsMap(conn, attrRows.map((r) => r.lead_id)) : new Map();
  const bridged = await loadUnclaimedBridgedCalls(conn, campaign, sinceDay, todayEt, new Set(attrRows.filter((r) => r.lead_id).map((r) => String(r.lead_id))));
  const rawCustIds = [...new Set([...attrRows.map((r) => resolveAttrCustomerId(r, leadById)).filter(Boolean), ...bridged.customerEarliest.keys()])];
  const customers = rawCustIds.length
    ? await conn('customers').whereIn('id', rawCustIds).select('id', 'first_name', 'last_name', 'phone', 'email', 'waveguard_tier', 'monthly_rate', 'created_at')
    : [];
  const customerMap = new Map((customers || []).map((c) => [String(c.id), c]));
  const candidateEarliest = collectCandidateCustomers(attrRows, leadById, customerMap, bridged.customerEarliest);
  const ownedEarliest = await filterFirstTouchOwnedCustomers(conn, candidateEarliest, campaign, sinceDay, todayEt, uniqueName, bridged.touches);
  const qualifiedLeads = qualifiedAttrKeys(attrRows, leadById, candidateEarliest) + bridged.qualifiedLeadIds.size;
  const realIds = [...ownedEarliest.keys()];
  if (!realIds.length) return { qualifiedLeads, wonCustomers: 0, recurringWonCustomers: 0 };
  const [paidInvoices, bookedVisits] = await Promise.all([
    conn('invoices').whereIn('customer_id', realIds).where('status', 'paid').whereNull('archived_at').select('customer_id', 'paid_at', 'created_at'),
    excludeHeld(conn('scheduled_services').whereIn('customer_id', realIds).whereIn('status', WON_VISIT_STATUSES).whereNull('cancelled_at').where(customerVisibleBookingWhere), 'scheduled_services')
      .select('customer_id', 'created_at', ...heldColumn()),
  ]);
  return { qualifiedLeads, ...evaluateWonCustomers(ownedEarliest, customerMap, paidInvoices || [], bookedVisits || []) };
}

const pendingLatches = new Map();
async function readCpaLatch(conn, campaignId, resetAt) {
  const row = await conn('system_settings').where({ key: CPA_LATCH_KEY }).first();
  const entry = (parseJsonObject(row?.value) || {})[String(campaignId)];
  return Boolean(entry && (entry.resetAt || null) === (resetAt || null));
}
async function persistCpaLatch(conn, campaignId, entry, now) {
  let lastErr = null;
  for (let i = 0; i < 2; i += 1) {
    try {
      const existing = parseJsonObject((await conn('system_settings').where({ key: CPA_LATCH_KEY }).first())?.value) || {};
      const value = JSON.stringify({ ...existing, [String(campaignId)]: { ...entry, trippedAt: now.toISOString() } });
      await conn('system_settings').insert({ key: CPA_LATCH_KEY, value, category: 'ads', description: 'Latched Route Fill CPA guard trips per campaign' }).onConflict('key').merge({ value, updated_at: now });
      pendingLatches.delete(String(campaignId));
      return { ok: true, error: null };
    } catch (err) { lastErr = err; }
  }
  pendingLatches.set(String(campaignId), entry);
  logger.error(`[ads-route-fill-cpa] failed to persist ${CPA_LATCH_KEY}: ${lastErr.message}`);
  return { ok: false, error: lastErr.message };
}
async function resolveCpaLatch(conn, campaignId, resetAt, now) {
  const key = String(campaignId);
  const pending = pendingLatches.get(key);
  if (pending && (pending.resetAt || null) !== (resetAt || null)) pendingLatches.delete(key);
  else if (pending) {
    const retry = await persistCpaLatch(conn, campaignId, pending, now);
    return { active: true, latchError: retry.ok ? null : retry.error };
  }
  return { active: await readCpaLatch(conn, campaignId, resetAt), latchError: null };
}
function buildCpaOutcome(spendCents, sinceDay, metrics, latchActive) {
  const [spend, costPerWon] = [spendCents / 100, metrics.wonCustomers > 0 ? Math.round(spendCents / metrics.wonCustomers) / 100 : null];
  let rawTrigger = null;
  if (spendCents >= CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS * 100 && metrics.qualifiedLeads === 0 && metrics.wonCustomers === 0) rawTrigger = 'zero_qualified_leads';
  else if (spendCents >= CPA_GUARD_MIN_SPEND_DOLLARS * 100 && (metrics.wonCustomers === 0 || spendCents > metrics.wonCustomers * CPA_GUARD_MAX_COST_PER_WON_DOLLAR * 100)) rawTrigger = 'cpa_ceiling';
  const tripped = Boolean(rawTrigger) || latchActive;
  return { tripped, latched: latchActive && !rawTrigger, spend, sinceDay, ...metrics, costPerWon, trigger: rawTrigger || (latchActive ? 'latched' : null), earlyZeroWinWarning: !tripped && spendCents >= CPA_GUARD_ZERO_WIN_WARN_DOLLARS * 100 && metrics.wonCustomers === 0, rawTrigger };
}
/** Evaluates 90-day CPA guard with integer cents, early $500 zero-win warning, and persistent latch. */
async function evaluateCpaGuard(conn, campaign, { now = new Date() } = {}) {
  const { todayEt, sinceDay, resetAt } = resolveWindow(campaign, now);
  const latch = await resolveCpaLatch(conn, campaign.id, resetAt, now);
  const spendRows = await conn('ad_performance_daily').where('campaign_id', campaign.id).where('date', '>=', sinceDay).where('date', '<=', todayEt).select('cost');
  const spendCents = (spendRows || []).reduce((acc, r) => acc + Math.round((Number(r.cost) || 0) * 100), 0);
  if (spendCents < CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS * 100 && !latch.active) {
    return { tripped: false, latched: false, spend: spendCents / 100, sinceDay, qualifiedLeads: null, wonCustomers: null, recurringWonCustomers: null, costPerWon: null, trigger: null, earlyZeroWinWarning: false };
  }
  const metrics = await countLeadAndWonMetrics(conn, campaign, sinceDay, todayEt);
  const { rawTrigger, ...result } = buildCpaOutcome(spendCents, sinceDay, metrics, latch.active);
  if (rawTrigger && !latch.active) {
    const write = await persistCpaLatch(conn, campaign.id, { resetAt: resetAt || null, trigger: rawTrigger, spend: result.spend }, now);
    if (!write.ok) result.latchError = write.error;
  } else if (latch.latchError) result.latchError = latch.latchError;
  return result;
}
async function notifyEarlyZeroWinWarning(campaign, cpaGuard, now) {
  const monthKey = etDateString(now).slice(0, 7);
  try {
    await raiseAdminAlert('lead', { area: 'Leads', severity: 'needs-you', action: 'Route Fill ad spent 500 with no wins', why: 'A Route Fill search campaign spent over 500 dollars with no won customers yet, review search terms.', subject: { type: 'check', id: campaign.id }, doneWhen: 'review_ads_spend', who: 'person', link: '/admin/ppc?tab=route-fill' }, { bell: true, dedupeKey: `ads-route-fill:cpa-warn-500:${campaign.id}:${monthKey}`, metadata: { spend: cpaGuard.spend, qualifiedLeads: cpaGuard.qualifiedLeads } });
  } catch (err) { logger.warn(`[ads-route-fill-cpa] early zero-win alert failed for ${campaign.campaign_name}: ${err.message}`); }
}
module.exports = { CPA_GUARD_ZERO_LEAD_SPEND_DOLLARS, CPA_GUARD_ZERO_WIN_WARN_DOLLARS, CPA_GUARD_MIN_SPEND_DOLLARS, CPA_GUARD_MAX_COST_PER_WON_DOLLAR, CPA_GUARD_WINDOW_DAYS, CPA_LATCH_KEY, evaluateCpaGuard, notifyEarlyZeroWinWarning, _clearPendingLatches: () => pendingLatches.clear() };
