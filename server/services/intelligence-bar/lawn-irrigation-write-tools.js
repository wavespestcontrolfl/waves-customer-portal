/**
 * Intelligence Bar — Confirmed Customer Irrigation Write (`update_customer_irrigation`)
 * server/services/intelligence-bar/lawn-irrigation-write-tools.js
 */
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { changedSizingFields, unconfirmedFieldsRaw, parseConfirmedFields } = require('../irrigation-schedule-confirmation');
const PropertyPrefsStore = require('../property-preferences-store');

// Matches services/property-preferences-schema.js canonical vocabularies.
const DAY_TO_CANONICAL = Object.freeze({
  mon: 'Mon', monday: 'Mon', tue: 'Tue', tuesday: 'Tue', wed: 'Wed', wednesday: 'Wed',
  thu: 'Thu', thursday: 'Thu', fri: 'Fri', friday: 'Fri', sat: 'Sat', saturday: 'Sat', sun: 'Sun', sunday: 'Sun',
});
const SYSTEM_TYPES = new Set(['spray', 'drip', 'rotor']);
const ZONE_TOKEN_Y = /Zone\s+(\d{1,2})(?:\s*\(([^()]{1,60})\))?\s*:\s*(\d{1,3})\s*min/yi;
const ZONE_SEP_Y = /,\s*/y;
const ZONE_TAIL_Y = /\.\s+/y;
const FREE_TEXT_ZONE_RE = /\bzones?\s*\d/i;
const SCHEDULE_ESTABLISHED_TOKEN = 'irrigation_schedule_established';

const LAWN_IRRIGATION_WRITE_TOOLS = [{
  name: 'update_customer_irrigation',
  description: `Save or update a customer's sprinkler / irrigation numbers on their lawn irrigation record. Use for "record their irrigation numbers: Zone 1 15 min, Zone 2 10 min", "set sprinklers to 20 min per zone Monday and Thursday", or "update controller location / rain sensor".
Supports uniform run_minutes (1-240), zone count (zones, 1-32), or per-zone zone_minutes ([{ zone, minutes, label? }]), plus property_id (required for multi-home customers), replace_zones (true to replace saved per-zone entries), watering_days (Mon-Sun), system_type (spray, drip, rotor), controller_location, rain_sensor, and schedule_notes (non-zone instructions only).
First call returns a PREVIEW showing the target property and every before -> after change and saves nothing; committing requires the operator's confirmation card. Sends nothing to the customer. Admin only.`,
  input_schema: {
    type: 'object',
    properties: {
      customer_id: { type: 'string', format: 'uuid' },
      property_id: { type: 'string', format: 'uuid' },
      zones: { type: 'integer', minimum: 1, maximum: 32 },
      run_minutes: { type: 'integer', minimum: 1, maximum: 240 },
      replace_zones: { type: 'boolean' },
      zone_minutes: {
        type: 'array',
        minItems: 1,
        maxItems: 24,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            zone: { type: 'integer', minimum: 1, maximum: 32 },
            minutes: { type: 'integer', minimum: 1, maximum: 240 },
            label: { type: 'string', maxLength: 60 },
          },
          required: ['zone', 'minutes'],
        },
      },
      watering_days: { type: 'array', maxItems: 7, items: { type: 'string' } },
      system_type: { type: 'array', maxItems: 3, items: { type: 'string', enum: [...SYSTEM_TYPES] } },
      controller_location: { type: 'string', maxLength: 200 },
      rain_sensor: { type: 'boolean' },
      schedule_notes: { type: 'string', maxLength: 500 },
    },
    required: ['customer_id'],
  },
  _sideEffects: true,
}];

const cleanStr = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max) || null;
const orNull = (v) => (v === undefined ? null : v);
const toIsoOrNull = (v) => (v ? new Date(v).toISOString() : null);
const formatFullAddress = (rec) => (rec ? [rec.address_line1, rec.address_line2, rec.city, rec.zip].filter(Boolean).join(', ') : '');

function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val !== 'string' || !val.trim()) return [];
  try { const p = JSON.parse(val); return Array.isArray(p) ? p : []; } catch { return []; }
}

function parseExistingZoneNotes(notes) {
  const text = String(notes || '').trim();
  if (!text) return { map: new Map(), remainder: '', ambiguous: false };
  const map = new Map();
  let pos = 0;
  while (pos < text.length) {
    ZONE_TOKEN_Y.lastIndex = pos;
    const m = ZONE_TOKEN_Y.exec(text);
    if (!m || map.has(Number(m[1]))) return { map: new Map(), remainder: text, ambiguous: FREE_TEXT_ZONE_RE.test(text) };
    map.set(Number(m[1]), { zone: Number(m[1]), minutes: Number(m[3]), label: cleanStr(m[2], 60) });
    pos = ZONE_TOKEN_Y.lastIndex;
    if (pos === text.length) return { map, remainder: '', ambiguous: false };
    ZONE_SEP_Y.lastIndex = pos;
    if (ZONE_SEP_Y.exec(text)) { pos = ZONE_SEP_Y.lastIndex; continue; }
    ZONE_TAIL_Y.lastIndex = pos;
    if (ZONE_TAIL_Y.exec(text)) {
      const tail = text.slice(ZONE_TAIL_Y.lastIndex).trim();
      return { map, remainder: tail, ambiguous: FREE_TEXT_ZONE_RE.test(tail) };
    }
    return { map: new Map(), remainder: text, ambiguous: FREE_TEXT_ZONE_RE.test(text) };
  }
  return { map: new Map(), remainder: text, ambiguous: FREE_TEXT_ZONE_RE.test(text) };
}

function formatZoneEntries(entries) {
  return [...entries].sort((a, b) => a.zone - b.zone)
    .map((e) => `Zone ${e.zone}${e.label ? ` (${e.label})` : ''}: ${e.minutes} min`)
    .join(', ');
}

function validateScheduleNotes(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (text.length > 500) return { error: 'schedule_notes cannot exceed 500 characters.' };
  if (FREE_TEXT_ZONE_RE.test(text)) return { error: 'Put per-zone runtimes in zone_minutes instead of schedule_notes.' };
  return { text };
}

function resolveRemainderNotes(input, existing) {
  if (input.schedule_notes !== undefined) return validateScheduleNotes(input.schedule_notes);
  return { text: existing.ambiguous ? '' : existing.remainder };
}

const inRangeInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

function normalizeZoneMinutes(rawZones) {
  if (!Array.isArray(rawZones) || !rawZones.length) return { error: 'zone_minutes must contain at least one zone.' };
  const seen = new Set();
  const entries = [];
  for (const item of rawZones) {
    const rec = item || {};
    const zone = Number(rec.zone);
    const minutes = Number(rec.minutes);
    if (!inRangeInt(zone, 1, 32)) return { error: 'Each zone must be an integer between 1 and 32.' };
    if (!inRangeInt(minutes, 1, 240)) return { error: 'Each zone minutes value must be an integer between 1 and 240.' };
    if (seen.has(zone)) return { error: `Zone ${zone} is listed more than once.` };
    seen.add(zone);
    const label = Object.prototype.hasOwnProperty.call(rec, 'label') ? cleanStr(rec.label, 60) : undefined;
    if (label && /[()]/.test(label)) return { error: 'Zone labels cannot contain parentheses.' };
    entries.push({ zone, minutes, label });
  }
  return { entries };
}

function settleUniformRunMinutes(input, current, merged, finalZones, updates) {
  const uniq = [...new Set(merged.map((e) => e.minutes))];
  if (input.run_minutes != null && merged.some((e) => e.minutes !== Number(input.run_minutes))) {
    return 'Cannot set uniform run_minutes that contradicts any zone_minutes entry.';
  }
  if (uniq.length > 1) { updates.irrigation_run_minutes = null; return null; }
  const single = uniq[0];
  if (input.run_minutes == null && merged.length >= finalZones) { updates.irrigation_run_minutes = single; return null; }
  const priorMin = current && current.irrigation_run_minutes != null ? Number(current.irrigation_run_minutes) : null;
  if (input.run_minutes == null && priorMin != null && priorMin !== single) updates.irrigation_run_minutes = null;
  return null;
}

function clearInheritedZoneNotes(input, current, own, updates) {
  if (own === current || input.run_minutes == null || input.schedule_notes !== undefined) return false;
  const inherited = parseExistingZoneNotes(current ? current.irrigation_schedule_notes : '');
  if (!inherited.map.size && !inherited.ambiguous) return false;
  updates.irrigation_schedule_notes = null;
  return true;
}

function resolveUniformConflict(input, existing, existingEntries, updates) {
  if (input.run_minutes == null) return { handled: false };
  const hasSaved = existing.ambiguous || existingEntries.length > 0;
  const conflicts = existing.ambiguous || existingEntries.some((e) => e.minutes !== Number(input.run_minutes));
  if (!conflicts && !(input.replace_zones === true && hasSaved)) return { handled: false };
  if (conflicts && input.replace_zones !== true) {
    return { handled: true, error: 'Existing per-zone schedule contradicts uniform run_minutes. Pass replace_zones: true to replace saved zone entries, or update zone_minutes.' };
  }
  const rem = resolveRemainderNotes(input, existing);
  if (rem.error) return { handled: true, error: rem.error };
  updates.irrigation_schedule_notes = rem.text || null;
  return { handled: true, error: null };
}

function checkZoneCountVsSaved(input, existing, existingEntries) {
  const hasSaved = existingEntries.length > 0 || existing.ambiguous;
  if (input.replace_zones === true && input.run_minutes == null && input.schedule_notes === undefined && hasSaved) {
    return 'Pass zone_minutes, uniform run_minutes, or schedule_notes with replace_zones: true so saved per-zone entries are reconciled.';
  }
  if (input.zones === undefined || !existingEntries.length) return null;
  const n = Number(input.zones);
  const maxSaved = Math.max(...existingEntries.map((e) => e.zone));
  if (Number.isInteger(n) && n < maxSaved && input.replace_zones !== true) {
    return `Requested zones (${n}) is fewer than saved per-zone entries (up to Zone ${maxSaved}). Pass replace_zones: true with the updated schedule.`;
  }
  return null;
}

function hasStaleMovedSchedule(saved, existing) {
  if (!saved || !saved.irrigation_home_changed_at) return false;
  const ok = new Set(parseConfirmedFields(saved.irrigation_confirmed_fields));
  return !ok.has(SCHEDULE_ESTABLISHED_TOKEN) && !ok.has('irrigation_run_minutes')
    && Boolean(saved.irrigation_run_minutes != null || saved.irrigation_zones != null || existing.map.size > 0 || existing.ambiguous);
}

function checkMovedHomeSchedule(input, own, existing, existingEntries) {
  const hasSavedZones = existingEntries.length > 0 || existing.ambiguous;
  if (!hasSavedZones || !hasStaleMovedSchedule(own, existing) || input.replace_zones === true) return null;
  const touchesSchedule = input.run_minutes != null || input.zones != null || input.schedule_notes !== undefined;
  return touchesSchedule ? 'Home address changed since the old schedule was saved. Pass replace_zones: true with the new home schedule.' : null;
}

function applyStandaloneNotes(input, existing, existingEntries, updates, parts) {
  if (input.schedule_notes === undefined) return null;
  if (existing.ambiguous && input.replace_zones !== true) {
    return 'Existing schedule notes contain custom per-zone text that cannot be safely merged. Pass replace_zones: true with the complete schedule to replace it.';
  }
  const noteRes = validateScheduleNotes(input.schedule_notes);
  if (noteRes.error) return noteRes.error;
  const keepZones = existingEntries.length && input.replace_zones !== true ? formatZoneEntries(existingEntries) : '';
  const combined = [keepZones, noteRes.text].filter(Boolean).join('. ');
  if (combined.length > 500) return 'Combined irrigation schedule notes exceed 500 characters. Shorten the notes or pass replace_zones: true.';
  if (combined) { updates.irrigation_schedule_notes = combined; parts.push(`Notes: ${combined}`); }
  else if (input.replace_zones === true && (existingEntries.length > 0 || existing.ambiguous)) {
    updates.irrigation_schedule_notes = null; parts.push('Cleared saved zone notes');
  }
  return null;
}

function applyNotesAndUniformCheck(input, current, own, updates, parts) {
  const existing = parseExistingZoneNotes(own ? own.irrigation_schedule_notes : '');
  const existingEntries = [...existing.map.values()];
  const guardErr = checkMovedHomeSchedule(input, own, existing, existingEntries) || checkZoneCountVsSaved(input, existing, existingEntries);
  if (guardErr) return guardErr;
  const conflict = resolveUniformConflict(input, existing, existingEntries, updates);
  if (conflict.handled) return conflict.error;
  if (!existingEntries.length && !existing.ambiguous && clearInheritedZoneNotes(input, current, own, updates)) return null;
  return applyStandaloneNotes(input, existing, existingEntries, updates, parts);
}

function validatePartialZonePreconditions(input, saved, existing) {
  if (hasStaleMovedSchedule(saved, existing)) {
    return 'Home address changed since the old schedule was saved. Pass replace_zones: true with the new home zone schedule.';
  }
  if (existing.ambiguous) {
    return 'Existing schedule notes contain custom per-zone text that cannot be safely merged. Pass replace_zones: true with the complete schedule to replace it.';
  }
  const priorZones = Number(saved.irrigation_zones || 0);
  const priorMin = saved.irrigation_run_minutes != null ? Number(saved.irrigation_run_minutes) : null;
  if (priorMin != null && !priorZones && !input.zones) {
    return 'Existing uniform run_minutes has no saved zone count. Pass zones or replace_zones: true so untouched zones are not lost.';
  }
  if (priorMin != null && [...existing.map.values()].some((e) => e.minutes !== priorMin)) {
    return 'Saved zone notes and uniform run_minutes conflict. Pass replace_zones: true with the full reconciled schedule.';
  }
  return null;
}

function mergeZoneMapEntries(existingMap, priorMin, finalZones, incomingEntries) {
  const zoneMap = new Map(existingMap);
  if (priorMin != null) {
    for (let z = 1; z <= finalZones; z += 1) {
      if (!zoneMap.has(z)) zoneMap.set(z, { zone: z, minutes: priorMin, label: null });
    }
  }
  for (const e of incomingEntries) {
    const prev = zoneMap.get(e.zone);
    const label = e.label === undefined ? (prev ? prev.label : null) : e.label;
    zoneMap.set(e.zone, { zone: e.zone, minutes: e.minutes, label });
  }
  return [...zoneMap.values()].sort((a, b) => a.zone - b.zone);
}

function buildMergedZones(input, own, existing, incomingEntries) {
  const maxIncoming = Math.max(...incomingEntries.map((e) => e.zone));
  if (input.zones !== undefined && Number(input.zones) < maxIncoming) {
    return { error: `zones (${input.zones}) cannot be less than Zone ${maxIncoming}.` };
  }
  if (input.replace_zones === true) {
    const merged = incomingEntries.map((e) => ({ ...e, label: e.label || null })).sort((a, b) => a.zone - b.zone);
    return { merged, finalZones: Math.max(Number(input.zones || 0), maxIncoming, merged.length) };
  }
  const saved = own || {};
  const preErr = validatePartialZonePreconditions(input, saved, existing);
  if (preErr) return { error: preErr };
  const priorZones = Number(saved.irrigation_zones || 0);
  const maxRetained = Math.max(priorZones, maxIncoming, ...[...existing.map.keys(), 0]);
  if (input.zones !== undefined && Number(input.zones) < maxRetained) {
    return { error: `Requested zones (${input.zones}) conflicts with retained Zone ${maxRetained}. Pass replace_zones: true to reduce the zone count.` };
  }
  const finalZones = Math.max(maxRetained, Number(input.zones || 0));
  const priorMin = saved.irrigation_run_minutes != null ? Number(saved.irrigation_run_minutes) : null;
  return { merged: mergeZoneMapEntries(existing.map, priorMin, finalZones, incomingEntries), finalZones };
}

function applyZoneMinutesInput(input, current, own, updates, parts) {
  if (input.zone_minutes === undefined) return applyNotesAndUniformCheck(input, current, own, updates, parts);
  const parsed = normalizeZoneMinutes(input.zone_minutes);
  if (parsed.error) return parsed.error;
  const existing = parseExistingZoneNotes(own ? own.irrigation_schedule_notes : '');
  const mergedRes = buildMergedZones(input, own, existing, parsed.entries);
  if (mergedRes.error) return mergedRes.error;
  const rem = resolveRemainderNotes(input, existing);
  if (rem.error) return rem.error;
  const formatted = formatZoneEntries(mergedRes.merged);
  const fullNotes = rem.text ? `${formatted}. ${rem.text}` : formatted;
  if (fullNotes.length > 500) return 'Combined irrigation schedule notes exceed 500 characters. Shorten the notes or pass replace_zones: true.';

  const runErr = settleUniformRunMinutes(input, current, mergedRes.merged, mergedRes.finalZones, updates);
  if (runErr) return runErr;
  updates.irrigation_schedule_notes = fullNotes;
  updates.irrigation_zones = mergedRes.finalZones;
  parts.push(formatted);
  return null;
}

function applyWateringDays(raw, updates, parts) {
  if (!Array.isArray(raw)) return null;
  const vals = [...new Set(raw.map((d) => DAY_TO_CANONICAL[String(d || '').trim().toLowerCase()]).filter(Boolean))];
  if (!vals.length || vals.length !== raw.length) return 'watering_days must contain valid weekday names (Mon–Sun).';
  updates.watering_days = JSON.stringify(vals);
  parts.push(`Days: ${vals.join(', ')}`);
  return null;
}

function applyHeadTypes(raw, updates, parts) {
  if (!Array.isArray(raw)) return null;
  const vals = [...new Set(raw.map((v) => String(v || '').trim().toLowerCase()).filter((v) => SYSTEM_TYPES.has(v)))];
  if (!vals.length || vals.length !== raw.length) return 'system_type must use spray, drip, or rotor.';
  updates.irrigation_system_type = JSON.stringify(vals);
  parts.push(`Heads: ${vals.join(', ')}`);
  return null;
}

function applyBoundedInt(raw, min, max, field, suffix, updates, parts) {
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return `${field} must be an integer between ${min} and ${max}.`;
  updates[field] = n;
  parts.push(`${n} ${suffix}`);
  return null;
}

function buildIrrigationUpdates(input, current = null, own = current) {
  const updates = {};
  const parts = [];
  const err = applyZoneMinutesInput(input, current, own, updates, parts)
    || (updates.irrigation_zones === undefined ? applyBoundedInt(input.zones, 1, 32, 'irrigation_zones', 'zones', updates, parts) : null)
    || applyBoundedInt(input.run_minutes, 1, 240, 'irrigation_run_minutes', 'min/zone', updates, parts)
    || applyWateringDays(input.watering_days, updates, parts)
    || applyHeadTypes(input.system_type, updates, parts);
  if (err) return { error: err };
  const loc = input.controller_location !== undefined ? cleanStr(input.controller_location, 200) : null;
  if (loc) { updates.irrigation_controller_location = loc; parts.push(`Controller: ${loc}`); }
  if (typeof input.rain_sensor === 'boolean') { updates.rain_sensor = input.rain_sensor; parts.push(`Rain sensor: ${input.rain_sensor ? 'yes' : 'no'}`); }
  if (!Object.keys(updates).length) return { error: 'Provide at least one irrigation setting to save.' };
  updates.irrigation_system = true;
  return { updates, summary: parts.join(' · ') };
}

function irrigationBeforeFingerprint(prefs, target) {
  const p = prefs || {};
  return {
    property_id: target.propertyId || null,
    property_address: target.propertyAddress || null,
    is_secondary: Boolean(target.isSecondary),
    inherited: Boolean(target.inherited),
    // Non-volatile key name: AuthorizationContract.normalizePreview strips keys ending in `_at`.
    home_move_stamp: toIsoOrNull(p.irrigation_home_changed_at),
    irrigation_system: orNull(p.irrigation_system),
    irrigation_zones: orNull(p.irrigation_zones),
    irrigation_run_minutes: orNull(p.irrigation_run_minutes),
    watering_days: parseJsonArray(p.watering_days),
    irrigation_system_type: parseJsonArray(p.irrigation_system_type),
    irrigation_controller_location: orNull(p.irrigation_controller_location),
    irrigation_schedule_notes: orNull(p.irrigation_schedule_notes),
    rain_sensor: orNull(p.rain_sensor),
  };
}

function describeFieldChanges(before, updates, target) {
  const fmt = (v) => (v == null || v === '' ? 'none' : (Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : String(v)));
  const effects = [];
  if (target.propertyDisplay) effects.push({ kind: 'operational', text: `Property: ${target.propertyDisplay}` });
  for (const [k, rawNext] of Object.entries(updates)) {
    const nextVal = (k === 'watering_days' || k === 'irrigation_system_type') ? parseJsonArray(rawNext) : rawNext;
    const prevStr = fmt(before[k]);
    const nextStr = fmt(nextVal);
    if (prevStr !== nextStr) effects.push({ kind: 'operational', text: `${k}: ${prevStr} -> ${nextStr}` });
  }
  effects.push({ kind: 'operational', text: 'Sends nothing to the customer.' });
  return effects;
}

function formatPropertyDisplay(prop, customer) {
  const addr = formatFullAddress(prop) || formatFullAddress(customer);
  const label = prop && prop.label ? `${prop.label} (${addr || 'address on file'})` : (addr || 'Primary home');
  return { propertyAddress: addr || null, propertyLabel: (prop && prop.label) || null, propertyDisplay: label };
}

async function resolveIrrigationTarget(conn, customer, requestedPropertyId) {
  if (requestedPropertyId && !UUID_RE.test(String(requestedPropertyId).trim())) {
    return { error: 'property_id must be a valid UUID.', code: 'invalid_property_id' };
  }
  const activeProps = await conn('customer_properties').where({ customer_id: customer.id, active: true })
    .select('id', 'label', 'address_line1', 'address_line2', 'city', 'zip', 'is_primary');
  const list = Array.isArray(activeProps) ? activeProps : [];
  if (!requestedPropertyId && list.length > 1) {
    return {
      error: 'This customer has multiple active properties. Specify property_id before saving irrigation numbers.',
      code: 'property_choice_required',
      properties: list.map((p) => ({ id: p.id, label: p.label || null, address: formatFullAddress(p), is_primary: Boolean(p.is_primary) })),
    };
  }
  const eff = await PropertyPrefsStore.readEffectivePreferences(conn, customer.id, requestedPropertyId || null);
  if (!eff || eff.error) return { error: eff ? eff.error : 'Property not found.', code: 'property_not_found' };
  const matched = list.find((p) => String(p.id) === String(eff.propertyId)) || list[0] || null;
  const isSecondary = Boolean(eff.isSecondary);
  return {
    prefs: eff.prefs, ownPrefs: isSecondary ? (eff.explicitOverrides || {}) : eff.prefs,
    propertyId: eff.propertyId || null, isSecondary, inherited: Boolean(eff.inherited),
    ...formatPropertyDisplay(matched, customer),
  };
}

async function buildIrrigationPlan(input) {
  const customerId = String(input.customer_id || '').trim();
  if (!UUID_RE.test(customerId)) return { error: 'customer_id must be a valid UUID.', code: 'invalid_customer_id' };
  const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at')
    .first('id', 'first_name', 'last_name', 'address_line1', 'address_line2', 'city', 'zip');
  if (!customer) return { error: 'Customer not found or archived.', code: 'customer_not_found' };
  const target = await resolveIrrigationTarget(db, customer, input.property_id || null);
  if (target.error) return target;
  const built = buildIrrigationUpdates(input, target.prefs, target.ownPrefs);
  if (built.error) return { error: built.error, code: 'invalid_irrigation_input' };
  const customerName = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || customerId;
  const before = irrigationBeforeFingerprint(target.prefs, target);
  return {
    preview: true, tool: 'update_customer_irrigation', customer_id: customerId, property_id: target.propertyId,
    property_display: target.propertyDisplay, customer_name: customerName, summary: built.summary,
    before, would_update: built.updates, effects: describeFieldChanges(before, built.updates, target),
    _version: { customer_id: customerId, property_id: target.propertyId, before, updates: built.updates },
    note: 'PREVIEW ONLY — nothing was saved. Confirm the card to save these irrigation settings.',
  };
}

const confirmedFieldsUpdateExpr = (trx, toRemove, markEstablished) => (!markEstablished ? unconfirmedFieldsRaw(trx, toRemove) : trx.raw(
  "(SELECT COALESCE(jsonb_agg(DISTINCT v), '[]'::jsonb) FROM jsonb_array_elements_text(COALESCE(irrigation_confirmed_fields, '[]'::jsonb) || ?::jsonb) AS t(v) WHERE v <> ALL(?::text[]))",
  [JSON.stringify([SCHEDULE_ESTABLISHED_TOKEN]), toRemove],
));

async function persistIrrigationRow(trx, customerId, target, built, actionContext, replaceZones) {
  const primaryRow = await trx('property_preferences').where({ customer_id: customerId }).first();
  if (target.isSecondary) {
    await PropertyPrefsStore.writeSecondaryPreferences(trx, customerId, target.propertyId, built.updates, {
      primaryRow: primaryRow || null, adminUserId: (actionContext && actionContext.adminUserId) || null,
    });
    return;
  }
  const row = { ...built.updates };
  const markEstablished = Boolean(primaryRow && primaryRow.irrigation_home_changed_at && replaceZones === true);
  const confirmedExpr = primaryRow ? confirmedFieldsUpdateExpr(trx, changedSizingFields(primaryRow, row), markEstablished) : null;
  if (confirmedExpr) row.irrigation_confirmed_fields = confirmedExpr;
  const now = trx.raw('clock_timestamp()');
  if (primaryRow) await trx('property_preferences').where({ customer_id: customerId }).update({ ...row, updated_at: now });
  else await trx('property_preferences').insert({ customer_id: customerId, ...row, updated_at: now });
}

async function commitIrrigationPlan(input, actionContext) {
  const customerId = String(input.customer_id || '').trim();
  const pinned = input._verified_irrigation_version || null;
  if (!pinned || typeof pinned !== 'object') {
    return { failed: true, code: 'preview_required', error: 'Confirm from a fresh irrigation preview card before saving.' };
  }
  const outcome = await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', customerId]);
    const customer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forShare()
      .first('id', 'first_name', 'last_name', 'address_line1', 'address_line2', 'city', 'zip');
    if (!customer) return { error: 'Customer not found or archived.', code: 'customer_not_found' };
    const target = await resolveIrrigationTarget(trx, customer, input.property_id || pinned.property_id || null);
    if (target.error) return target;
    const liveBefore = irrigationBeforeFingerprint(target.prefs, target);
    const built = buildIrrigationUpdates(input, target.prefs, target.ownPrefs);
    if (built.error) return { error: built.error, code: 'invalid_irrigation_input' };
    const liveVersion = { customer_id: customerId, property_id: target.propertyId, before: liveBefore, updates: built.updates };
    if (JSON.stringify(pinned) !== JSON.stringify(liveVersion)) {
      return { failed: true, code: 'preview_changed', preview_changed: true, error: 'Irrigation settings or home changed after the card was shown, so nothing was saved. Ask again for a fresh confirmation card.' };
    }
    await persistIrrigationRow(trx, customerId, target, built, actionContext, input.replace_zones);
    return {
      success: true, customer_id: customerId, property_id: target.propertyId, property_display: target.propertyDisplay,
      customer_name: [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || customerId,
      updated_fields: Object.keys(built.updates).sort(), summary: built.summary,
    };
  });
  if (outcome.success) logger.info(`[intelligence-bar] Updated irrigation for customer ${customerId}: ${outcome.updated_fields.join(', ')}`);
  return outcome;
}

const cardLines = (toolName, preview) => (toolName === 'update_customer_irrigation' && preview?.preview === true
  ? [{ kind: 'operational', text: `Update irrigation on ${preview.customer_name || preview.customer_id}` }, ...(preview.effects || []).map(({ kind, text }) => ({ kind, text }))]
  : []);

async function executeLawnIrrigationWriteTool(toolName, input, actionContext) {
  if (toolName !== 'update_customer_irrigation') return { error: `Unknown irrigation tool: ${toolName}` };
  if (actionContext?.isAdmin === false || (input.confirmed === true && actionContext?.isAdmin !== true)) {
    return { error: 'Saving irrigation numbers through the Intelligence Bar is admin-only.', code: 'admin_only' };
  }
  try { return input.confirmed === true ? await commitIrrigationPlan(input, actionContext) : await buildIrrigationPlan(input); }
  catch (err) {
    logger.error(`[intelligence-bar] ${toolName} failed (${String(err?.code || err?.name || 'error')})`);
    return { error: 'Could not save irrigation numbers right now.', code: 'irrigation_save_failed' };
  }
}

module.exports = { LAWN_IRRIGATION_WRITE_TOOLS, executeLawnIrrigationWriteTool, cardLines, _test: { normalizeZoneMinutes, buildIrrigationUpdates, parseExistingZoneNotes } };
