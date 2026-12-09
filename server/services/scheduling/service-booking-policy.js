'use strict';

/**
 * Single source of truth for server-side self-booking eligibility constraints
 * shared by /api/booking/* and estimate slot availability / reservation:
 *   - Florida lawn-renovation season lock (dethatching Apr-Aug; plugging & top dressing Apr-Sep)
 *   - May-Oct attic morning-only heat safety rule (start <= 09:00 ET)
 *   - Prep lead hours (48h German Roach / Flea; 72h Bed Bug)
 *   - 2-hour self-book cutoff (>120m single-service jobs stay office-scheduled)
 */

const { parseETDateTime } = require('../../utils/datetime-et');
const { MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES } = require('../pricing-engine/service-duration');

const SELF_BOOK_MAX_MINUTES = MULTI_HOUR_SELF_BOOK_CUTOFF_MINUTES;
const SERVICE_SEASON_WINDOWS = Object.freeze({
  dethatching: Object.freeze({ startMonth: 4, endMonth: 8, label: 'April through August' }),
  plugging: Object.freeze({ startMonth: 4, endMonth: 9, label: 'April through September' }),
  top_dressing: Object.freeze({ startMonth: 4, endMonth: 9, label: 'April through September' }),
});
const ATTIC_MORNING_START_MONTH = 5;
const ATTIC_MORNING_END_MONTH = 10;
const ATTIC_LATEST_START_MINUTES = 9 * 60;
const ATTIC_HEAT_SERVICE_KEYS = new Set([
  'bora_care', 'rodent_sanitation', 'rodent_sanitation_light', 'rodent_sanitation_standard',
  'rodent_sanitation_heavy', 'rodent_trapping_sanitation', 'rodent_trapping_exclusion_sanitation',
]);
const SERVICE_PREP_LEAD_HOURS = Object.freeze({
  german_roach: 48, flea_tick: 48, flea_package: 48, bed_bug: 72, bed_bug_treatment: 72,
});
const LABEL_TO_POLICY_KEYS = [
  [/dethatch/i, 'dethatching'], [/plugging/i, 'plugging'], [/top[- ]?dress/i, 'top_dressing'],
  [/bora[- ]?care|boracare/i, 'bora_care'], [/attic\s+sanitation|rodent.*sanitation/i, 'rodent_sanitation'],
  [/german\s*(?:cock)?roach/i, 'german_roach'], [/\bflea\b/i, 'flea_tick'], [/bed\s*bug/i, 'bed_bug'],
];

function parseClockMinutes(timeStr) {
  const m = String(timeStr || '').trim().match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function monthOfDateStr(dateStr) {
  const m = String(dateStr || '').trim().match(/^\d{4}-(\d{2})-\d{2}/);
  return m ? Number(m[1]) : null;
}

function normalizePolicyKeys({ serviceKeys = [], serviceLabels = [] } = {}) {
  const out = new Set();
  for (const raw of (Array.isArray(serviceKeys) ? serviceKeys : [serviceKeys])) {
    const k = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (k) out.add(k);
  }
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
  for (const key of keys) {
    const win = SERVICE_SEASON_WINDOWS[key];
    if (win && (month < win.startMonth || month > win.endMonth)) {
      return { ok: false, code: 'OUT_OF_SEASON', blockedKey: key, reason: `This lawn renovation service is only scheduled ${win.label} to protect dormant Florida turf.` };
    }
  }
  return { ok: true };
}

function violatesAtticMorningRule(keys, dateStr, startTime) {
  if (!keys.some((k) => ATTIC_HEAT_SERVICE_KEYS.has(k))) return false;
  const month = monthOfDateStr(dateStr);
  if (!month || month < ATTIC_MORNING_START_MONTH || month > ATTIC_MORNING_END_MONTH) return false;
  const startMin = parseClockMinutes(startTime);
  return startMin != null && startMin > ATTIC_LATEST_START_MINUTES;
}

function requiredPrepLeadMinutes(keys) {
  return keys.reduce((max, k) => Math.max(max, SERVICE_PREP_LEAD_HOURS[k] || 0), 0) * 60;
}

function violatesPrepLeadTime(keys, dateStr, startTime, now = new Date()) {
  const minLeadMinutes = requiredPrepLeadMinutes(keys);
  if (!minLeadMinutes || !dateStr || !startTime) return null;
  const slotAt = parseETDateTime(`${String(dateStr).slice(0, 10)}T${String(startTime).trim().slice(0, 5)}`);
  if (!slotAt || Number.isNaN(slotAt.getTime())) return null;
  if ((slotAt.getTime() - now.getTime()) / 60000 >= minLeadMinutes) return null;
  return { ok: false, code: 'PREP_LEAD_TIME', requiredHours: minLeadMinutes / 60, reason: `This treatment requires at least ${minLeadMinutes / 60} hours advance prep notice before your appointment.` };
}

function evaluateBookingSlotPolicy({ serviceKeys = [], serviceLabels = [], date, startTime, durationMinutes = null, enforceDurationCutoff = false, enforcePrepLead = true, now = new Date() } = {}) {
  const keys = normalizePolicyKeys({ serviceKeys, serviceLabels });
  if (enforceDurationCutoff && Number(durationMinutes) > SELF_BOOK_MAX_MINUTES) {
    return { ok: false, code: 'MULTI_HOUR_OFFICE_ONLY', reason: 'Jobs over 2 hours need a dedicated time block scheduled by our office.' };
  }
  const season = checkServiceSeason(keys, date);
  if (!season.ok) return season;
  if (violatesAtticMorningRule(keys, date, startTime)) {
    return { ok: false, code: 'ATTIC_MORNING_ONLY', reason: 'Attic treatments start at 9:00 AM or earlier from May through October for technician safety.' };
  }
  return (enforcePrepLead && violatesPrepLeadTime(keys, date, startTime, now)) || { ok: true };
}

function filterSlotsByServicePolicy(slots = [], opts = {}) {
  if (!Array.isArray(slots) || !slots.length) return [];
  return slots.filter((slot) => slot && evaluateBookingSlotPolicy({ ...opts, date: slot.date, startTime: slot.start_time || slot.windowStart || slot.startTime || slot.start || null }).ok);
}

// Safe <=2h unlocked short services (owner calibration 2026-12-08) for /api/booking/*.
const UNLOCKED_SHORT_FUNNEL_SPECS = Object.freeze([
  ['cockroach_control', 45, 'pest_control', 'Cockroach Treatment Service', ['cockroach treatment']],
  ['german_roach', 45, 'pest_control', 'German Roach Cleanout Service', []],
  ['vehicle_german_roach', 30, 'pest_control', 'Vehicle German Roach Treatment', []],
  ['flea_tick', 45, 'specialty', 'Flea & Tick Treatment Service', []],
  ['tick_control', 45, 'specialty', 'Tick Control Service', []],
  ['wdo_inspection', 60, 'inspection', 'WDO Inspection Service', []],
  ['mud_dauber_removal', 30, 'specialty', 'Mud Dauber Nest Removal', []],
  ['rodent_dead_animal_removal', 45, 'rodent', 'Dead Rodent Removal & Odor Control', []],
  ['area_addon_web_sweep', 30, 'pest_control', 'Web Sweep Service', []],
  ['area_addon_fire_ant_yard', 30, 'lawn_care', 'Fire Ant Yard Treatment', []],
  ['lawn_pest_knockdown', 30, 'lawn_care', 'Lawn Pest Knockdown Service', []],
  ['rodent_inspection', 45, 'rodent', 'Rodent Inspection Service', []],
  ['mosquito_misting_service', 45, 'mosquito', 'Mosquito Misting Service Plan', []],
  ['mosquito_misting_refill', 30, 'mosquito', 'Mosquito Misting Refill', []],
]);

const UNLOCKED_FUNNEL_CATALOG_KEYS = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.map(([k]) => [k, k])));
const UNLOCKED_FUNNEL_DURATIONS = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.map(([k, d]) => [k, d])));
const UNLOCKED_FUNNEL_CATEGORIES = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.map(([k, , c]) => [k, c])));
const UNLOCKED_FUNNEL_LABELS = Object.freeze(Object.fromEntries(UNLOCKED_SHORT_FUNNEL_SPECS.map(([k, , , l]) => [k, l])));
const UNLOCKED_FUNNEL_ALIASES = Object.freeze(Object.fromEntries(
  UNLOCKED_SHORT_FUNNEL_SPECS.flatMap(([k, , , l, extra]) => [[l.toLowerCase(), k], ...extra.map((a) => [a, k])]),
));

async function resolveSelfBookingCatalogLink(trx, { callbackVisit, serviceKey, catalogKeys }) {
  if (callbackVisit || !serviceKey || String(serviceKey).includes('+')) return {};
  const catalogKey = catalogKeys?.[serviceKey];
  if (!catalogKey) return {};
  try {
    const row = await trx('services').where({ service_key: catalogKey, is_active: true }).whereRaw('is_archived IS NOT TRUE').first('id', 'service_key');
    if (!row?.id) return {};
    const hasSnap = typeof trx.schema?.hasColumn === 'function' ? await trx.schema.hasColumn('scheduled_services', 'service_key_snapshot') : false;
    return { service_id: row.id, ...(hasSnap ? { service_key_snapshot: row.service_key } : {}) };
  } catch {
    return {};
  }
}

function assertSelfBookingPolicy({ callbackVisit, keys = [], resolvedServiceType = '', date, startTime, duration }) {
  if (callbackVisit) return;
  const verdict = evaluateBookingSlotPolicy({
    serviceKeys: keys, serviceLabels: resolvedServiceType ? [resolvedServiceType] : [],
    date, startTime, durationMinutes: duration, enforceDurationCutoff: keys.length <= 1,
  });
  if (!verdict.ok) {
    throw Object.assign(new Error(verdict.reason || 'That time slot is not available for this service.'), {
      statusCode: 409, isOperational: true, code: verdict.code || 'SLOT_UNAVAILABLE',
    });
  }
}

module.exports = {
  SELF_BOOK_MAX_MINUTES, SERVICE_SEASON_WINDOWS, ATTIC_HEAT_SERVICE_KEYS, ATTIC_LATEST_START_MINUTES, SERVICE_PREP_LEAD_HOURS,
  UNLOCKED_FUNNEL_CATALOG_KEYS, UNLOCKED_FUNNEL_DURATIONS, UNLOCKED_FUNNEL_CATEGORIES, UNLOCKED_FUNNEL_LABELS, UNLOCKED_FUNNEL_ALIASES,
  normalizePolicyKeys, checkServiceSeason, violatesAtticMorningRule, requiredPrepLeadMinutes, violatesPrepLeadTime,
  evaluateBookingSlotPolicy, filterSlotsByServicePolicy, resolveSelfBookingCatalogLink, assertSelfBookingPolicy,
};
