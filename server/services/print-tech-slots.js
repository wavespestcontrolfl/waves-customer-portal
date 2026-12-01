/**
 * Reusable print technician slots (owner 2026-12-01, "build slots").
 *
 * Business cards, door-hanger QR stickers, and review badges can be printed for a reusable seat
 * (`tech2`, `tech3`) before knowing who will hold that seat. Each assignment records
 * `(slot_code, effective_from, technician_id)` — unique per (slot, date) — so:
 *   - On any lead date (Eastern calendar day), the holder is the row with the newest
 *     `effective_from <= leadDate`.
 *   - Reassigning a seat to a new hire starts on the new date; earlier leads stay credited to the
 *     earlier tech, and leftover print stock stays reusable.
 *   - Setting `technician_id = null` vacates the seat from `effective_from` forward.
 *
 * Only commission-eligible print pieces (`business_card`, `door_hanger`, `tech_badge`) that
 * classify as `bucket === 'print'` (never overridden by a paid click ID, paid ad tag, or GBP)
 * resolve a tech slot.
 */
const Joi = require('joi');
const db = require('../models/db');
const { recordAuditEvent } = require('./audit-log');
const { classifyAttributionSignals } = require('./lead-source-evidence');
const { PayrollError } = require('./payroll-w4');
const { etDateString, validCalendarDate } = require('../utils/datetime-et');

const SLOT_CODE_RE = /^[a-z][a-z0-9_-]{1,30}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NOTE = 200;

function normalizeSlotCode(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return SLOT_CODE_RE.test(normalized) ? normalized : null;
}

function parseExtracted(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return {}; }
}

const asObject = (value) => (value && typeof value === 'object' ? value : {});
const firstOf = (...values) => values.find(Boolean) || null;

/**
 * Rebuild the attribution signal object from a `leads` row across both writer shapes:
 *   - public-quote.js:  extracted_data.{utm, clickIds, referrer, landing_url}
 *   - lead-webhook.js:  extracted_data.attribution.{utm, clickIds, landingUrl, pageUrl}
 * Top-level click-id columns on `leads` are merged so a paid ad click always wins precedence.
 */
function attributionFromLead(lead) {
  if (!lead || typeof lead !== 'object') return null;
  const extracted = parseExtracted(lead.extracted_data);
  const nested = asObject(extracted.attribution);
  const utm = firstOf(
    extracted.utm && typeof extracted.utm === 'object' ? extracted.utm : null,
    nested.utm && typeof nested.utm === 'object' ? nested.utm : null,
  );
  const clickIds = { ...asObject(nested.clickIds), ...asObject(extracted.clickIds) };
  return {
    utm,
    referrer: firstOf(extracted.referrer, nested.referrer),
    landing_url: firstOf(extracted.landing_url, nested.landingUrl, nested.landing_url, nested.pageUrl),
    gclid: firstOf(lead.gclid, clickIds.gclid),
    wbraid: firstOf(lead.wbraid, clickIds.wbraid),
    gbraid: firstOf(lead.gbraid, clickIds.gbraid),
    fbclid: firstOf(lead.fbclid, clickIds.fbclid),
    fbc: firstOf(lead.fbc, clickIds.fbc),
  };
}

/**
 * Extract `{ slotCode, sourceKey, sourceLabel }` from a lead row when (and only when) the lead's
 * attribution classifies as a commission-eligible printed piece carrying a valid slot code in
 * `utm_content`. Paid clicks, GBP/Maps, persisted non-offline acquisition evidence, yard signs,
 * and postcards return null.
 */
function extractPrintSlotFromLead(lead) {
  const attr = attributionFromLead(lead);
  if (!attr) return null;
  // Honor persisted intake source_evidence when it already proved a non-offline channel
  // (e.g. google_business from a Google Maps referrer, google_ads, meta_ads) even if the
  // stored attribution payload omitted the raw referrer or later triage compacted it.
  const persistedKind = parseExtracted(lead.extracted_data).source_evidence?.kind;
  if (persistedKind && persistedKind !== 'offline') return null;
  const classified = classifyAttributionSignals(attr);
  if (classified.bucket !== 'print' || !classified.print?.techCommissionEligible) return null;
  const slotCode = normalizeSlotCode(classified.p?.content);
  if (!slotCode) return null;
  return {
    slotCode,
    sourceKey: classified.print.key,
    sourceLabel: classified.print.label,
  };
}

/**
 * Resolve the W-2 technician holding `slotCode` on `atDate` (Date or YYYY-MM-DD, evaluated in ET).
 * Returns `{ slotCode, label, mentionCode, technicianId, effectiveFrom }` or null if the slot does
 * not exist, was unassigned on that date, or its assigned technician is not W-2.
 */
async function resolveSlotTechnicianAt(trx, slotCode, atDate) {
  const code = normalizeSlotCode(slotCode);
  if (!code || atDate == null) return null;
  let day = null;
  if (typeof atDate === 'string' && validCalendarDate(atDate)) {
    day = atDate;
  } else {
    const parsed = atDate instanceof Date ? atDate : new Date(atDate);
    if (Number.isNaN(parsed.getTime())) return null;
    day = etDateString(parsed);
  }
  if (!validCalendarDate(day)) return null;

  const row = await trx('print_tech_slot_assignments as a')
    .join('print_tech_slots as s', 's.slot_code', 'a.slot_code')
    .leftJoin('technicians as t', 't.id', 'a.technician_id')
    .where('a.slot_code', code)
    .where('a.effective_from', '<=', day)
    .orderBy('a.effective_from', 'desc')
    .first(
      's.slot_code',
      's.label',
      's.mention_code',
      'a.technician_id',
      trx.raw("to_char(a.effective_from, 'YYYY-MM-DD') as effective_from"),
      't.employment_type',
    );

  if (!row || !row.technician_id || row.employment_type !== 'w2') return null;
  return {
    slotCode: row.slot_code,
    label: row.label,
    mentionCode: row.mention_code,
    technicianId: row.technician_id,
    effectiveFrom: row.effective_from,
  };
}

const assignSchema = Joi.object({
  technicianId: Joi.string().trim().pattern(UUID_RE).allow(null, '').default(null)
    .messages({ 'string.pattern.base': 'Pick a W-2 employee or leave unassigned' }),
  effectiveFrom: Joi.string().trim().custom((value, helpers) => (
    validCalendarDate(value) ? value : helpers.message('Effective date must be a real date (YYYY-MM-DD)')
  )).required()
    .messages({ 'any.required': 'Effective date is required', 'string.empty': 'Effective date is required' }),
  note: Joi.string().trim().max(MAX_NOTE).allow('', null).default(null)
    .messages({ 'string.max': `Note must be at most ${MAX_NOTE} characters` }),
});

function validateAssign(input) {
  const { error, value } = assignSchema.validate(input || {}, { abortEarly: true, stripUnknown: true });
  if (error) throw new PayrollError(400, error.details[0].message);
  return {
    technicianId: value.technicianId || null,
    effectiveFrom: value.effectiveFrom,
    note: value.note || null,
  };
}

async function listSlots(database = db, { today = etDateString() } = {}) {
  const [slotRows, assignmentRows, techRows] = await Promise.all([
    database('print_tech_slots').orderBy('slot_code', 'asc').select('slot_code', 'label', 'mention_code'),
    database('print_tech_slot_assignments as a')
      .leftJoin('technicians as t', 't.id', 'a.technician_id')
      .orderBy([{ column: 'a.slot_code', order: 'asc' }, { column: 'a.effective_from', order: 'desc' }])
      .select(
        'a.id',
        'a.slot_code',
        database.raw("to_char(a.effective_from, 'YYYY-MM-DD') as effective_from"),
        'a.technician_id',
        't.name as technician_name',
        't.employment_status',
        'a.note',
      ),
    database('technicians')
      .where({ employment_type: 'w2' })
      .whereIn('employment_status', ['active', 'prospective'])
      .orderBy('name', 'asc')
      .select('id', 'name', 'employment_status'),
  ]);

  const bySlot = new Map();
  for (const row of assignmentRows) {
    if (!bySlot.has(row.slot_code)) bySlot.set(row.slot_code, []);
    bySlot.get(row.slot_code).push({
      id: row.id,
      effectiveFrom: row.effective_from,
      technicianId: row.technician_id || null,
      technicianName: row.technician_id ? (row.technician_name || null) : null,
      employmentStatus: row.technician_id ? (row.employment_status || null) : null,
      note: row.note || null,
    });
  }

  const slots = slotRows.map((slot) => {
    const assignments = bySlot.get(slot.slot_code) || [];
    const current = assignments.find((a) => a.effectiveFrom <= today) || null;
    const upcoming = assignments.filter((a) => a.effectiveFrom > today).reverse();
    return {
      slotCode: slot.slot_code,
      label: slot.label,
      mentionCode: slot.mention_code,
      currentHolder: current && current.technicianId ? {
        technicianId: current.technicianId,
        technicianName: current.technicianName,
        effectiveFrom: current.effectiveFrom,
      } : null,
      upcoming,
      assignments,
    };
  });

  return {
    today,
    slots,
    technicians: techRows.map((t) => ({
      id: t.id,
      name: t.name,
      employmentStatus: t.employment_status,
    })),
  };
}

/**
 * Assign (or vacate when `technicianId` is null) a print slot starting on `effectiveFrom` (YYYY-MM-DD).
 * Upserts on `(slot_code, effective_from)` so correcting the same effective date replaces cleanly.
 */
async function assignSlot(slotCode, input, actor, conn = db) {
  const code = normalizeSlotCode(slotCode);
  if (!code) throw new PayrollError(400, 'Invalid print slot code.');
  const { technicianId, effectiveFrom, note } = validateAssign(input);
  const actorId = (actor && typeof actor === 'object' ? actor.id : actor) || null;

  return conn.transaction(async (trx) => {
    const slot = await trx('print_tech_slots').where({ slot_code: code }).forUpdate().first('slot_code', 'label', 'mention_code');
    if (!slot) throw new PayrollError(404, 'Print slot not found.');

    if (technicianId) {
      const tech = await trx('technicians')
        .where({ id: technicianId })
        .first('id', 'name', 'employment_type', 'employment_status');
      if (!tech) throw new PayrollError(404, 'Technician not found.');
      if (tech.employment_type !== 'w2' || !['active', 'prospective'].includes(tech.employment_status)) {
        throw new PayrollError(409, 'Print slot holder must be an active or prospective W-2 employee.');
      }
    }

    const existing = await trx('print_tech_slot_assignments')
      .where({ slot_code: code, effective_from: effectiveFrom })
      .first('id', 'technician_id');

    let rowId;
    if (existing) {
      await trx('print_tech_slot_assignments')
        .where({ id: existing.id })
        .update({
          technician_id: technicianId,
          assigned_by: actorId,
          note,
          updated_at: trx.fn.now(),
        });
      rowId = existing.id;
    } else {
      const [inserted] = await trx('print_tech_slot_assignments')
        .insert({
          slot_code: code,
          effective_from: effectiveFrom,
          technician_id: technicianId,
          assigned_by: actorId,
          note,
        })
        .returning('id');
      rowId = inserted?.id || inserted;
    }

    await recordAuditEvent({
      trx,
      critical: true,
      actor_type: 'admin',
      actor_id: actorId,
      action: 'print_slot.assigned',
      resource_type: 'print_tech_slot_assignments',
      resource_id: rowId,
      metadata: {
        slot_code: code,
        effective_from: effectiveFrom,
        previous_technician_id: existing?.technician_id || null,
        technician_id: technicianId,
      },
    });

    const saved = await trx('print_tech_slot_assignments as a')
      .leftJoin('technicians as t', 't.id', 'a.technician_id')
      .where('a.id', rowId)
      .first(
        'a.id',
        'a.slot_code',
        trx.raw("to_char(a.effective_from, 'YYYY-MM-DD') as effective_from"),
        'a.technician_id',
        't.name as technician_name',
        'a.note',
      );
    return {
      id: saved.id,
      slotCode: saved.slot_code,
      effectiveFrom: saved.effective_from,
      technicianId: saved.technician_id || null,
      technicianName: saved.technician_id ? (saved.technician_name || null) : null,
      note: saved.note || null,
    };
  });
}

async function deleteSlotAssignment(assignmentId, actor, conn = db) {
  if (typeof assignmentId !== 'string' || !UUID_RE.test(assignmentId)) {
    throw new PayrollError(400, 'Invalid assignment id.');
  }
  const actorId = (actor && typeof actor === 'object' ? actor.id : actor) || null;
  return conn.transaction(async (trx) => {
    const existing = await trx('print_tech_slot_assignments')
      .where({ id: assignmentId })
      .forUpdate()
      .first(
        'id',
        'slot_code',
        trx.raw("to_char(effective_from, 'YYYY-MM-DD') as effective_from"),
        'technician_id',
      );
    if (!existing) throw new PayrollError(404, 'Print slot assignment not found.');
    await trx('print_tech_slot_assignments').where({ id: assignmentId }).del();
    await recordAuditEvent({
      trx,
      critical: true,
      actor_type: 'admin',
      actor_id: actorId,
      action: 'print_slot.assignment_removed',
      resource_type: 'print_tech_slot_assignments',
      resource_id: assignmentId,
      metadata: {
        slot_code: existing.slot_code,
        effective_from: existing.effective_from,
        technician_id: existing.technician_id || null,
      },
    });
    return { removed: true, id: assignmentId, slotCode: existing.slot_code };
  });
}

module.exports = {
  SLOT_CODE_RE,
  normalizeSlotCode,
  attributionFromLead,
  extractPrintSlotFromLead,
  resolveSlotTechnicianAt,
  listSlots,
  assignSlot,
  deleteSlotAssignment,
};
