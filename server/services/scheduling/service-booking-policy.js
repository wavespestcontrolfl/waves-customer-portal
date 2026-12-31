'use strict';

const { parseETDateTime } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES } = require('../pricing-engine/service-duration');
const SELF_BOOK_MAX_MINUTES = MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES;
const SERVICE_SEASON_WINDOWS = Object.freeze({ plugging: Object.freeze({ startMonth: 4, endMonth: 9, label: 'April through September' }) });
const ATTIC_MORNING_START_MONTH = 5; const ATTIC_MORNING_END_MONTH = 10; const ATTIC_LATEST_START_MINUTES = 9 * 60;
const ATTIC_HEAT_SERVICE_KEYS = new Set(['bora_care', 'rodent_sanitation', 'rodent_sanitation_light', 'rodent_sanitation_standard', 'rodent_sanitation_heavy', 'rodent_trapping_sanitation', 'rodent_trapping_exclusion_sanitation', 'rodent_dead_animal_sanitation']);
const SERVICE_PREP_LEAD_HOURS = Object.freeze({ german_roach: 48, flea_tick: 48, flea_package: 48, bed_bug: 72, bed_bug_treatment: 72, bed_bug_heat_treatment: 72 });
const PACKAGE_FOLLOWUP_FUNNEL_KEYS = new Set(['cockroach_control', 'german_roach', 'flea_tick', 'vehicle_german_roach']);
const SINGLE_SERVICE_ONLY_FUNNEL_KEYS = new Set([...PACKAGE_FOLLOWUP_FUNNEL_KEYS, 'area_addon_fire_ant_yard']);
const OFFICE_CONFIRM_SERVICE_KEYS = new Set(['honey_bee_removal']);
const OFFICE_ONLY_WIZARD_SERVICES = new Set(['bed_bug', 'plugging', 'honey_bee_removal', 'lawn_question', 'top_dressing', 'dethatching']); // the last two: old saved quotes only
const isHoneyBeeLine = (l) => Boolean(l && (String(l.species || '').toUpperCase() === 'HONEY_BEE' || /honey\s*bee/i.test(`${l.name || ''} ${l.label || ''} ${l.service || ''}`)));
const hasOfficeOnlyWizardQuote = (lineItems = [], serviceInterest = '') => Boolean(/honey\s*bee/i.test(String(serviceInterest || '')) || (Array.isArray(lineItems) && lineItems.some((l) => l && (OFFICE_ONLY_WIZARD_SERVICES.has(l.service) || isHoneyBeeLine(l)))));
const LABEL_TO_POLICY_KEYS = [
  [/plugging/i, 'plugging'],
  [/bora[- ]?care|boracare/i, 'bora_care'], [/attic\s+sanitation|rodent.*sanitation/i, 'rodent_sanitation'],
  [/honey\s*bee/i, 'honey_bee_removal'], [/^(?!.*vehicle).*german\s*(?:cock)?roach/i, 'german_roach'], [/\bflea\b/i, 'flea_tick'], [/bed\s*bug/i, 'bed_bug'],
];
const parseClockMinutes = (s) => { const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const monthOfDateStr = (s) => { const d = dateOnlyString(s); return d ? Number(d.slice(5, 7)) : null; };
function normalizePolicyKeys({ serviceKeys = [], serviceLabels = [] } = {}) {
  const out = new Set();
  for (const raw of (Array.isArray(serviceKeys) ? serviceKeys : [serviceKeys])) { const k = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_'); if (k) out.add(k); }
  for (const raw of (Array.isArray(serviceLabels) ? serviceLabels : [serviceLabels])) {
    const label = String(raw || '').trim();
    if (!label) continue;
    for (const [re, key] of LABEL_TO_POLICY_KEYS) if (re.test(label)) out.add(key);
  }
  return [...out];
}
function checkServiceSeason(keys, dateStr) {
  const month = monthOfDateStr(dateStr);
  if (!month) return { ok: true };
  for (const key of keys) { const win = SERVICE_SEASON_WINDOWS[key]; if (win && (month < win.startMonth || month > win.endMonth)) return { ok: false, code: 'OUT_OF_SEASON', blockedKey: key, reason: `This lawn renovation service is only scheduled ${win.label} to protect dormant Florida turf.` }; }
  return { ok: true };
}
function violatesAtticMorningRule(keys, dateStr, startTime) {
  const month = monthOfDateStr(dateStr);
  if (!month || month < ATTIC_MORNING_START_MONTH || month > ATTIC_MORNING_END_MONTH || !keys.some((k) => ATTIC_HEAT_SERVICE_KEYS.has(k))) return false;
  const startMin = parseClockMinutes(startTime);
  return startMin != null && startMin > ATTIC_LATEST_START_MINUTES;
}
const requiredPrepLeadMinutes = (keys) => keys.reduce((max, k) => Math.max(max, SERVICE_PREP_LEAD_HOURS[k] || 0), 0) * 60;
function violatesPrepLeadTime(keys, dateStr, startTime, now = new Date()) {
  const minLeadMinutes = requiredPrepLeadMinutes(keys);
  const ymd = minLeadMinutes && startTime ? dateOnlyString(dateStr) : null;
  const slotAt = ymd ? parseETDateTime(`${ymd}T${String(startTime).trim().slice(0, 5)}`) : null;
  if (!slotAt || Number.isNaN(slotAt.getTime()) || (slotAt.getTime() - now.getTime()) / 60000 >= minLeadMinutes) return null;
  return { ok: false, code: 'PREP_LEAD_TIME', requiredHours: minLeadMinutes / 60, reason: `This treatment requires at least ${minLeadMinutes / 60} hours advance prep notice before your appointment.` };
}
const PACKAGE_COMBO_MSG = 'Two-visit specialty packages and property-limited yard treatments must be booked on their own.';
const hasUnsupportedPackageCombo = (keys, selectedCount = keys.length) => selectedCount > 1 && keys.some((k) => SINGLE_SERVICE_ONLY_FUNNEL_KEYS.has(k));
function checkStaticServiceBlocks(keys, rawCount, durationMinutes, enforceDurationCutoff, enforceFunnelCombo) {
  if (keys.some((k) => OFFICE_CONFIRM_SERVICE_KEYS.has(k))) return { ok: false, code: 'OFFICE_CONFIRM_ONLY', reason: 'Honey bee removals require office confirmation before scheduling.' };
  if (enforceFunnelCombo && hasUnsupportedPackageCombo(keys, rawCount)) return { ok: false, code: 'PACKAGE_COMBO_UNSUPPORTED', reason: PACKAGE_COMBO_MSG };
  if (enforceDurationCutoff && Number(durationMinutes) > SELF_BOOK_MAX_MINUTES) return { ok: false, code: 'MULTI_HOUR_OFFICE_ONLY', reason: 'Jobs over 2 hours need a dedicated time block scheduled by our office.' };
  return null;
}
function evaluateBookingSlotPolicy({ serviceKeys = [], serviceLabels = [], date, startTime, durationMinutes = null, enforceDurationCutoff = false, enforceFunnelCombo = false, enforcePrepLead = true, now = new Date() } = {}) {
  const rawList = (Array.isArray(serviceKeys) ? serviceKeys : [serviceKeys]).map((k) => String(k || '').trim()).filter(Boolean);
  const keys = normalizePolicyKeys({ serviceKeys: rawList, serviceLabels });
  const staticBlock = checkStaticServiceBlocks(keys, rawList.length, durationMinutes, enforceDurationCutoff, enforceFunnelCombo);
  if (staticBlock) return staticBlock;
  const season = checkServiceSeason(keys, date);
  if (!season.ok) return season;
  if (violatesAtticMorningRule(keys, date, startTime)) return { ok: false, code: 'ATTIC_MORNING_ONLY', reason: 'Attic treatments start at 9:00 AM or earlier from May through October for technician safety.' };
  return (enforcePrepLead && violatesPrepLeadTime(keys, date, startTime, now)) || { ok: true };
}
const filterSlotsByServicePolicy = (slots = [], opts = {}) => (Array.isArray(slots) && slots.length ? slots.filter((slot) => slot && evaluateBookingSlotPolicy({ ...opts, date: slot.date, startTime: slot.start_time || slot.windowStart || slot.startTime || slot.start || null }).ok) : []);
const UNLOCKED_SHORT_FUNNEL_SPECS = Object.freeze([
  ['cockroach_control', 45, 'pest_control', 'Cockroach Treatment Service', ['cockroach treatment']], ['german_roach', 45, 'pest_control', 'German Roach Cleanout Service', []],
  ['vehicle_german_roach', 30, 'pest_control', 'Cockroach Treatment Service (Vehicle)', ['vehicle german roach treatment']], ['flea_tick', 45, 'pest_control', 'Flea & Tick Treatment Service', []],
  ['tick_control', 45, 'pest_control', 'Tick Control Service', []], ['wdo_inspection', 90, 'inspection', 'WDO Inspection Service', []],
  ['mud_dauber_removal', 30, 'pest_control', 'Mud Dauber Nest Removal', []], ['rodent_dead_animal_removal', 90, 'rodent', 'Dead Rodent Removal', ['dead rodent removal & odor control', 'dead rodent removal & odor treatment']],
  ['area_addon_web_sweep', 30, 'pest_control', 'Web Sweep Service', []], ['area_addon_fire_ant_yard', 60, 'lawn_care', 'Fire Ant Yard Treatment', []],
  ['lawn_pest_knockdown', 30, 'lawn_care', 'One-Time Lawn Pest Control Service', ['lawn pest knockdown service']],
  ['lawn_weed_one_time', 60, 'lawn_care', 'One-Time Lawn Weed Control Service', []], ['lawn_fertilization_one_time', 60, 'lawn_care', 'One-Time Lawn Fertilization Service', []],
  ['lawn_fungus_one_time', 60, 'lawn_care', 'One-Time Lawn Fungus Control Service', []], ['rodent_inspection', 45, 'rodent', 'Rodent Inspection Service', []],
  ['mosquito_misting_service', 45, 'mosquito', 'Mosquito Misting Service Plan', []], ['mosquito_misting_refill', 30, 'mosquito', 'Mosquito Misting Refill', []],
]);
const UNLOCKED_FUNNEL_CATALOG_KEYS = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.map(([k]) => [k, k])));
const UNLOCKED_FUNNEL_DURATIONS = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.map(([k, d]) => [k, d])));
const UNLOCKED_FUNNEL_CATEGORIES = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.map(([k, , c]) => [k, c])));
const UNLOCKED_FUNNEL_LABELS = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.map(([k, , , l]) => [k, l])));
const UNLOCKED_FUNNEL_ALIASES = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.flatMap(([k, , , l, extra]) => [[l.toLowerCase(), k], ...extra.map((a) => [a, k])])));
const opConflictError = (code, message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true, code });
const POLICY_REFUSAL_CODES = new Set(['OUT_OF_SEASON', 'ATTIC_MORNING_ONLY', 'PREP_LEAD_TIME', 'OFFICE_CONFIRM_ONLY', 'PACKAGE_COMBO_UNSUPPORTED', 'MULTI_HOUR_OFFICE_ONLY', 'SERVICE_NOT_BOOKABLE', 'AREA_ADDON_YEARLY_LIMIT_REACHED', 'AREA_ADDON_HISTORY_UNAVAILABLE']);
const NOT_BOOKABLE_MSG = 'This service is not currently available for online booking — call (941) 297-5749 and our team can schedule it.';
const splitFunnelKeys = (serviceKey) => String(serviceKey || '').split('+').map((k) => k.trim().toLowerCase()).filter(Boolean);
const queryCatalogServiceRow = (conn, catalogKey) => conn('services').where({ service_key: catalogKey }).first('id', 'service_key', 'is_active', 'is_archived', 'booking_enabled');
const catalogRowIsBookable = (row) => Boolean(row?.id && row.is_active === true && row.is_archived !== true && row.booking_enabled === true);
async function checkCatalogKeyStatus(conn, key, catalogKeys) {
  const catalogKey = catalogKeys?.[key];
  if (!catalogKey) return { ok: true, row: null };
  const strict = Boolean(UNLOCKED_FUNNEL_CATALOG_KEYS[key]);
  try { const row = await queryCatalogServiceRow(conn, catalogKey); const ok = row ? catalogRowIsBookable(row) : !strict; return { ok, row: ok ? row : null }; } catch { return { ok: !strict, row: null }; }
}
async function isSelfBookingCatalogBookable(conn, { serviceKey, catalogKeys = UNLOCKED_FUNNEL_CATALOG_KEYS } = {}) {
  const keys = splitFunnelKeys(serviceKey);
  if (hasUnsupportedPackageCombo(keys)) return false;
  for (const key of keys) if (!(await checkCatalogKeyStatus(conn, key, catalogKeys)).ok) return false;
  return true;
}
// Work off the list since 2026-12-27 books online only from a quote that carries it.
async function removedServicesAreQuoted(conn, { serviceKey, estimateId }) {
  const { REMOVED_SERVICES } = require('../pricing-engine/retired-sale-catalog');
  const removed = splitFunnelKeys(serviceKey).filter((key) => REMOVED_SERVICES[key]);
  if (!removed.length) return true;
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(estimateId || ''))) return false;
  const quote = await conn('estimates').where({ id: estimateId }).first('id', 'status', 'estimate_data');
  const vouched = require('../../routes/admin-schedule')._test.retiredSaleKeysVouchedByAcceptedEstimate(quote);
  return removed.every((key) => vouched.has(key));
}
const hasVisitCol = async (trx, col) => { try { return typeof trx.schema?.hasColumn === 'function' ? await trx.schema.hasColumn('scheduled_services', col) : false; } catch { return false; } };
const stampToAddress = (s) => [s?.service_address_line1, s?.service_address_line2, s?.service_address_city, s?.service_address_state, s?.service_address_zip].filter(Boolean).join(', ');
const customerRowToStamp = (c) => (c?.address_line1 ? { service_address_line1: c.address_line1, service_address_line2: c.address_line2 || null, service_address_city: c.city || null, service_address_state: c.state || null, service_address_zip: c.zip || null } : {});
const loadEstimateLimitPlace = async (trx, propertyId, id) => (propertyId || !id ? {} : (await require('../../utils/savepoint-read').failSoftRead(trx, (q) => q('estimates').where({ id }).first('property_id', 'address'), null)) || {});
async function loadCustomerLimitPlace(trx, customerId) {
  if (!customerId) return { addr: '', visitStamp: {} };
  const c = await require('../../utils/savepoint-read').failSoftRead(trx, (q) => q('customers').where({ id: customerId }).first('address_line1', 'address_line2', 'city', 'state', 'zip'), null);
  const raw = customerRowToStamp(c);
  const canStamp = Boolean(raw.service_address_line1) && (await hasVisitCol(trx, 'service_address_line1'));
  return { addr: stampToAddress(raw), visitStamp: canStamp ? raw : {} };
}
async function resolveLimitPlace(trx, { keys, customerId, propertyId, sourceEstimateId, address, addressStamp }) {
  if (!keys.includes('area_addon_fire_ant_yard')) return { propertyId, address, visitStamp: {} };
  const est = await loadEstimateLimitPlace(trx, propertyId, sourceEstimateId);
  const pid = propertyId || est.property_id || null;
  const stamped = stampToAddress(addressStamp);
  const fallback = !pid && !sourceEstimateId && !stamped ? await loadCustomerLimitPlace(trx, customerId) : { addr: '', visitStamp: {} };
  const addr = [stamped, fallback.addr, est.address, String(address || '').trim()].find(Boolean) || '';
  if (!pid && !sourceEstimateId && !addr) throw opConflictError('AREA_ADDON_HISTORY_UNAVAILABLE', 'We could not confirm the treatment address for this yard treatment. Please contact our office and we will finish booking.');
  return { propertyId: pid, address: addr, visitStamp: fallback.visitStamp };
}
async function resolveSelfBookingCatalogLink(trx, { callbackVisit, serviceKey, catalogKeys, customerId, propertyId, sourceEstimateId, quoteId = sourceEstimateId, address, addressStamp, phone, date }) {
  if (callbackVisit || !serviceKey) return {};
  const keys = splitFunnelKeys(serviceKey);
  if (keys.length > 1 && hasUnsupportedPackageCombo(keys, keys.length)) throw opConflictError('PACKAGE_COMBO_UNSUPPORTED', PACKAGE_COMBO_MSG);
  const status = keys.length > 1 ? { ok: await isSelfBookingCatalogBookable(trx, { serviceKey, catalogKeys }), row: null } : await checkCatalogKeyStatus(trx, keys[0], catalogKeys);
  if (!status.ok || !(await removedServicesAreQuoted(trx, { serviceKey, estimateId: quoteId }))) throw opConflictError('SERVICE_NOT_BOOKABLE', NOT_BOOKABLE_MSG);
  const place = await resolveLimitPlace(trx, { keys, customerId, propertyId, sourceEstimateId, address, addressStamp });
  await require('../area-addon-limits').assertSelfBookingAddOnLimits(trx, { keys, customerId, propertyId: place.propertyId, address: place.address, phone, appliedOn: date });
  return { ...place.visitStamp, ...(status.row?.id ? { service_id: status.row.id, ...((await hasVisitCol(trx, 'service_key_snapshot')) ? { service_key_snapshot: status.row.service_key } : {}) } : {}) };
}
function assertSelfBookingPolicy({ callbackVisit, keys = [], resolvedServiceType = '', date, startTime, duration }) {
  if (callbackVisit) return;
  const verdict = evaluateBookingSlotPolicy({ serviceKeys: keys, serviceLabels: resolvedServiceType ? [resolvedServiceType] : [], date, startTime, durationMinutes: duration, enforceDurationCutoff: keys.length <= 1, enforceFunnelCombo: true });
  if (!verdict.ok) throw opConflictError(verdict.code || 'SLOT_UNAVAILABLE', verdict.reason || 'That time slot is not available for this service.');
}
module.exports = {
  SELF_BOOK_MAX_MINUTES, SERVICE_SEASON_WINDOWS, ATTIC_HEAT_SERVICE_KEYS, ATTIC_LATEST_START_MINUTES, SERVICE_PREP_LEAD_HOURS, POLICY_REFUSAL_CODES,
  PACKAGE_FOLLOWUP_FUNNEL_KEYS, UNLOCKED_FUNNEL_CATALOG_KEYS, UNLOCKED_FUNNEL_DURATIONS, UNLOCKED_FUNNEL_CATEGORIES, UNLOCKED_FUNNEL_LABELS, UNLOCKED_FUNNEL_ALIASES,
  normalizePolicyKeys, checkServiceSeason, violatesAtticMorningRule, requiredPrepLeadMinutes, violatesPrepLeadTime, hasOfficeOnlyWizardQuote,
  evaluateBookingSlotPolicy, filterSlotsByServicePolicy, isSelfBookingCatalogBookable, removedServicesAreQuoted, resolveSelfBookingCatalogLink, assertSelfBookingPolicy,
};
