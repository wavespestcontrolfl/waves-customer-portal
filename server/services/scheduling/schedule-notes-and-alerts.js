'use strict';

const PropertyPrefsStore = require('../property-preferences-store');
const { compilePropertyAlerts } = require('../nextstop-alerts');
const { loadBatchLastServices } = require('../../utils/last-line-service');
const { loadBatchHasCompletedVisit } = require('../../utils/service-normalizer');
const { prefsForVisit } = require('../call-notes-by-house');
const {
  isTechnicianRequest, technicianMayReadVisitAccessCodes, visitHasDirectPremiseStamp,
  loadTechHomesByCustomerIds, loadTechPrimaryAccessIds, recheckTechFeedAccessRows,
  redactFreeTextAccessCodes, collectStoredAccessCodes, stripAccessCodePrefs,
} = require('../technician-visit-scope');

const REDACTED_MARKER_RE = /\[redacted\]/i;
const BILLING_FEED_ALERT_TYPES = new Set(['no_card_on_file', 'unbilled_visit']);
const SECONDARY_ACCESS_FIELDS = [
  'neighborhood_gate_code', 'property_gate_code', 'garage_code', 'lockbox_code',
  'side_gate_access', 'parking_notes', 'access_notes', 'special_instructions',
];

const asString = (val) => (val == null ? '' : String(val));

function serializeScheduleRowNotes(req, allowTechVisitWindow, rawNotes, knownCodes = null) {
  const raw = asString(rawNotes);
  const safe = allowTechVisitWindow ? raw : asString(redactFreeTextAccessCodes(raw, knownCodes));
  return { notes: safe, notesRedacted: isTechnicianRequest(req) && !allowTechVisitWindow && safe !== raw };
}

function toScheduleRowNoteSpread(req, allowTechVisitWindow, rawNotes, knownCodes = null) {
  const out = serializeScheduleRowNotes(req, allowTechVisitWindow, rawNotes, knownCodes);
  return out.notesRedacted ? { notes: out.notes, notesRedacted: true } : { notes: out.notes };
}

async function loadVisitKnownCodes(conn, visit) {
  const codes = new Set(collectStoredAccessCodes(null, visit));
  if (!visit?.customer_id) return [...codes];
  const sources = await PropertyPrefsStore.readAllCustomerAccessCodeSources(conn, visit.customer_id);
  for (const src of sources) {
    for (const code of collectStoredAccessCodes(src, null)) codes.add(code);
  }
  return [...codes];
}

function makeRedactedNoteError() {
  return Object.assign(
    new Error('Access codes in this appointment note are hidden outside the visit window and cannot be overwritten.'),
    { status: 409, statusCode: 409, isOperational: true, code: 'NOTES_REDACTED_OUTSIDE_WINDOW' },
  );
}

async function techOverwritesHiddenCode(conn, req, lockedRow, existing) {
  if (!isTechnicianRequest(req) || !lockedRow || !existing.trim()) return false;
  if (technicianMayReadVisitAccessCodes(req, lockedRow)) return false;
  const knownCodes = await loadVisitKnownCodes(conn, lockedRow);
  return redactFreeTextAccessCodes(existing, knownCodes) !== existing;
}

async function assertSafeScheduleNoteWrite(conn, req, lockedRow, incomingNotes, options = {}) {
  if (incomingNotes === undefined) return { skip: true };
  const existing = asString(lockedRow?.notes);
  const incoming = asString(incomingNotes);
  const introducedMarker = REDACTED_MARKER_RE.test(incoming) && !REDACTED_MARKER_RE.test(existing);
  const hiddenOverwrite = !introducedMarker && await techOverwritesHiddenCode(conn, req, lockedRow, existing);
  if (!introducedMarker && !hiddenOverwrite) return { skip: false, notes: incoming };
  if (options.mode === 'update_details' && !options.notesChanged) return { skip: true };
  throw makeRedactedNoteError();
}

async function applySafeUpdateDetailsNoteInTrx(trx, req, serviceId, updates) {
  if (!updates || updates.notes === undefined) return;
  const lockedNoteRow = await trx('scheduled_services').where({ id: serviceId }).forUpdate()
    .first('id', 'customer_id', 'property_id', 'scheduled_date', 'window_start', 'status', 'technician_id', 'notes');
  const noteCheck = await assertSafeScheduleNoteWrite(trx, req, lockedNoteRow, updates.notes, {
    mode: 'update_details', notesChanged: req.body?.notesChanged === true,
  });
  if (noteCheck.skip) delete updates.notes;
}

function mergeSecondaryOverridePrefs(visit, primary, ovRow) {
  const explicitOverrides = PropertyPrefsStore.hydrateJsonFields(ovRow.overrides || {});
  const base = primary ? { ...primary } : { customer_id: visit.customer_id };
  const prefs = { ...base, ...explicitOverrides, contact_preference: primary?.contact_preference ?? null, updated_at: ovRow.updated_at || primary?.updated_at || null };
  return { prefs, isSecondary: true, explicitOverrides };
}

function buildEffectivePrefsEntry(visit, primaryByCustomer, homesByCustomer, overrideByProperty) {
  const cid = asString(visit.customer_id);
  const homes = homesByCustomer.get(cid) || [];
  const primary = prefsForVisit(primaryByCustomer.get(cid) || null, homes.length);
  const pid = asString(visit.property_id).trim();
  if (!pid) return { prefs: primary, isSecondary: false, explicitOverrides: null };
  const match = homes.find((h) => String(h.id) === pid);
  if (!match) return { prefs: null, isSecondary: false, explicitOverrides: null };
  if (homes.length <= 1 || match.is_primary) return { prefs: primary, isSecondary: false, explicitOverrides: null };
  const ovRow = overrideByProperty.get(`${cid}:${pid}`);
  return ovRow ? mergeSecondaryOverridePrefs(visit, primary, ovRow) : { prefs: primary, isSecondary: true, explicitOverrides: null };
}

function applySecondaryWindowOverrides(alertPrefs, effectivePrefs, allowTechPrimaryPrefs, allowTechVisitWindow) {
  const eligible = !allowTechPrimaryPrefs && allowTechVisitWindow && effectivePrefs?.isSecondary;
  if (!eligible || !effectivePrefs.explicitOverrides || !alertPrefs) return alertPrefs;
  const copy = { ...alertPrefs };
  for (const field of SECONDARY_ACCESS_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(effectivePrefs.explicitOverrides, field)) copy[field] = effectivePrefs.explicitOverrides[field];
  }
  return copy;
}

function indexOverrideRows(overrideRows) {
  const overrideByProperty = new Map();
  const allOverridesByCustomer = new Map();
  for (const ov of overrideRows) {
    const cid = String(ov.customer_id);
    overrideByProperty.set(`${cid}:${ov.property_id}`, ov);
    if (!allOverridesByCustomer.has(cid)) allOverridesByCustomer.set(cid, []);
    if (ov.overrides && typeof ov.overrides === 'object') allOverridesByCustomer.get(cid).push(ov.overrides);
  }
  return { overrideByProperty, allOverridesByCustomer };
}

function indexHomeRows(homeRows) {
  const homesByCustomer = new Map();
  for (const h of homeRows) {
    const key = String(h.customer_id);
    if (!homesByCustomer.has(key)) homesByCustomer.set(key, []);
    homesByCustomer.get(key).push(h);
  }
  return homesByCustomer;
}

const failClosedForTech = (isTech) => (err) => { if (isTech) throw err; return []; };

async function loadBatchedWeekPrefInputs(conn, allServices, isTech) {
  const customerIds = [...new Set(allServices.map((s) => s.customer_id).filter(Boolean))];
  const hasProps = allServices.some((s) => Boolean(s.property_id));
  if (!customerIds.length) {
    return { primaryByCustomer: new Map(), homesByCustomer: new Map(), overrideByProperty: new Map(), allOverridesByCustomer: new Map(), completedCustomers: new Set() };
  }
  const onSourceError = failClosedForTech(isTech);
  const [primaryRows, homeRows, overrideRows, lastBatch] = await Promise.all([
    conn('property_preferences').whereIn('customer_id', customerIds).select('*').catch(onSourceError),
    // Always read: how many homes there are decides whether an old call note may show (call-notes-by-house).
    conn('customer_properties').whereIn('customer_id', customerIds).where({ active: true }).select('id', 'customer_id', 'is_primary').catch((err) => { onSourceError(err); return null; }),
    (hasProps || isTech) ? conn('property_preference_overrides').whereIn('customer_id', customerIds).select('customer_id', 'property_id', 'overrides', 'updated_at').catch(onSourceError) : Promise.resolve([]),
    loadBatchLastServices(conn, allServices).catch(() => ({ customersWithCompletedRecord: new Set() })),
  ]);
  const withoutRecord = customerIds.filter((id) => !lastBatch.customersWithCompletedRecord.has(String(id)));
  const extraCompleted = withoutRecord.length ? await loadBatchHasCompletedVisit(conn, withoutRecord).catch(() => new Set()) : new Set();
  return {
    // Homes unreadable: an old call note could be about any of them, so it is left out.
    primaryByCustomer: new Map(primaryRows.map((r) => [String(r.customer_id), prefsForVisit(PropertyPrefsStore.hydrateJsonFields(r), homeRows ? 0 : Infinity)])),
    homesByCustomer: indexHomeRows(homeRows || []),
    ...indexOverrideRows(overrideRows),
    completedCustomers: new Set([...lastBatch.customersWithCompletedRecord, ...extraCompleted]),
  };
}

function buildTechKnownCodes(visit, prefs, primaryByCustomer, allOverridesByCustomer) {
  const cid = asString(visit.customer_id);
  const set = new Set(collectStoredAccessCodes(prefs, visit));
  const primary = primaryByCustomer.get(cid);
  if (primary) for (const code of collectStoredAccessCodes(primary, null)) set.add(code);
  for (const ov of allOverridesByCustomer.get(cid) || []) {
    for (const code of collectStoredAccessCodes(ov, null)) set.add(code);
  }
  return [...set];
}

const preservedBillingAlerts = (alerts) => (Array.isArray(alerts) ? alerts.filter((a) => a && BILLING_FEED_ALERT_TYPES.has(a.type)) : []);

function neighborhoodAllowedForRow(isTech, allowWindow, allowPrimary, visitForWindow, sourceEstimateId) {
  if (!isTech) return true;
  return Boolean(allowWindow && (visitHasDirectPremiseStamp(visitForWindow) || !sourceEstimateId || allowPrimary));
}

function enrichSingleWeekRow(row, s, ctx) {
  const visitForWindow = ctx.gateVisitById.get(row.id) || s;
  const effective = buildEffectivePrefsEntry(s, ctx.inputs.primaryByCustomer, ctx.inputs.homesByCustomer, ctx.inputs.overrideByProperty);
  const knownCodes = ctx.isTech ? buildTechKnownCodes(s, effective.prefs, ctx.inputs.primaryByCustomer, ctx.inputs.allOverridesByCustomer) : null;
  const allowWindow = technicianMayReadVisitAccessCodes(ctx.req, visitForWindow);
  const allowPrimary = !ctx.isTech || (allowWindow && ctx.techPrimaryAllowedIds.has(s.id));
  const allowNeighborhood = neighborhoodAllowedForRow(ctx.isTech, allowWindow, allowPrimary, visitForWindow, s.source_estimate_id);
  const neighborhoodGate = allowNeighborhood ? (ctx.gateCtx.neighborhoodGateByVisit.get(s.id) || null) : null;
  const neighborhoodActions = Boolean(allowNeighborhood && ctx.gateCtx.gateActionVisits.has(s.id));
  const alertPrefs = applySecondaryWindowOverrides(allowPrimary ? effective.prefs : stripAccessCodePrefs(effective.prefs, knownCodes), effective, allowPrimary, allowWindow);
  const rawNotes = asString(s.notes);
  const cleanedNotes = rawNotes.trim();
  const noteOut = serializeScheduleRowNotes(ctx.req, allowWindow, rawNotes, knownCodes);
  const genuinelyNew = !s.customer_id || !ctx.inputs.completedCustomers.has(String(s.customer_id));
  const normalizedType = ctx.normalizeServiceType(s.service_type);
  row.notes = noteOut.notes;
  if (noteOut.notesRedacted) row.notesRedacted = true;
  row.propertyAlerts = [
    ...compilePropertyAlerts({ prefs: alertPrefs, notes: allowWindow ? cleanedNotes : redactFreeTextAccessCodes(cleanedNotes, knownCodes), genuinelyNew, servicePreferences: s.service_preferences, normalizedServiceType: normalizedType, neighborhoodGate, neighborhoodActions }),
    ...preservedBillingAlerts(row.propertyAlerts),
  ];
  if (neighborhoodActions) row.neighborhoodGateActions = true;
  if (!ctx.isTech) return null;
  return { visit: visitForWindow, row, prefs: effective.prefs, knownCodes, rawNotes, cleanedNotes, genuinelyNew, normalizedType, servicePreferences: s.service_preferences, neighborhoodGate, neighborhoodActions, hadWindow: allowWindow, hadPrimary: allowPrimary };
}

function withCustomerPrimaryAddress(visit, raw) {
  if (!visit || !raw) return visit;
  return {
    ...visit,
    customer_address_line1: visit.customer_address_line1 ?? raw.customer_address_line1 ?? null,
    customer_address_line2: visit.customer_address_line2 ?? raw.customer_address_line2 ?? null,
    customer_city: visit.customer_city ?? raw.customer_city ?? null,
    customer_zip: visit.customer_zip ?? raw.customer_zip ?? null,
  };
}

async function attachWeekNotesAndPropertyAlerts({ conn, req, allServices, weekGateVisits, days, normalizeServiceType, logger }) {
  const list = Array.isArray(allServices) ? allServices : [];
  if (!list.length) return [];
  const isTech = isTechnicianRequest(req);
  const rawById = new Map(list.map((s) => [s.id, s]));
  const visitsWithPrimaryAddr = (weekGateVisits || []).map((v) => withCustomerPrimaryAddress(v, rawById.get(v.id)));
  const [inputs, gateCtx, activeHomes] = await Promise.all([
    loadBatchedWeekPrefInputs(conn, list, isTech),
    require('../community-gates').loadDayGateContext(conn, visitsWithPrimaryAddr, logger),
    loadTechHomesByCustomerIds(conn, req, list.map((s) => s.customer_id)),
  ]);
  const ctx = {
    req, isTech, inputs, gateCtx, normalizeServiceType,
    gateVisitById: new Map(visitsWithPrimaryAddr.map((v) => [v.id, v])),
    techPrimaryAllowedIds: await loadTechPrimaryAccessIds(conn, req, visitsWithPrimaryAddr, activeHomes),
  };
  const techCandidates = [];
  for (const row of days.flatMap((d) => d.services)) {
    const s = rawById.get(row.id);
    const cand = s ? enrichSingleWeekRow(row, s, ctx) : null;
    if (cand) techCandidates.push(cand);
  }
  return techCandidates;
}

function pruneDroppedWeekDays(days, droppedIds) {
  for (const day of days) {
    day.services = day.services.filter((s) => !droppedIds.has(s.id));
    day.count = day.services.length;
    const zones = {};
    for (const s of day.services) { const z = s.zone || 'unknown'; zones[z] = (zones[z] || 0) + 1; }
    day.zones = zones;
  }
}

async function recheckTechWeekNotesAndAlerts(conn, req, days, candidates) {
  if (!isTechnicianRequest(req) || !Array.isArray(candidates) || !candidates.length) return;
  const droppedIds = await recheckTechFeedAccessRows(conn, req, candidates, (c, { lostWindow, lostPrimary }) => {
    const knownCodes = c.knownCodes || collectStoredAccessCodes(c.prefs, c.visit);
    const safeCleaned = lostWindow ? redactFreeTextAccessCodes(c.cleanedNotes, knownCodes) : c.cleanedNotes;
    const keepNeighborhood = !lostWindow && (visitHasDirectPremiseStamp(c.visit) || !c.visit.source_estimate_id || !lostPrimary);
    c.row.propertyAlerts = [
      ...compilePropertyAlerts({ prefs: stripAccessCodePrefs(c.prefs, knownCodes), notes: safeCleaned, genuinelyNew: c.genuinelyNew, servicePreferences: c.servicePreferences, normalizedServiceType: c.normalizedType, neighborhoodGate: keepNeighborhood ? c.neighborhoodGate : null, neighborhoodActions: keepNeighborhood && c.neighborhoodActions }),
      ...preservedBillingAlerts(c.row.propertyAlerts),
    ];
    if (!keepNeighborhood) { delete c.row.neighborhoodGateActions; delete c.row.gateGuidance; }
    if (lostWindow) {
      const noteOut = serializeScheduleRowNotes(req, false, c.rawNotes, knownCodes);
      c.row.notes = noteOut.notes;
      if (noteOut.notesRedacted) c.row.notesRedacted = true;
    }
  });
  if (droppedIds.size) pruneDroppedWeekDays(days, droppedIds);
}

module.exports = {
  serializeScheduleRowNotes, toScheduleRowNoteSpread, assertSafeScheduleNoteWrite,
  applySafeUpdateDetailsNoteInTrx, attachWeekNotesAndPropertyAlerts, recheckTechWeekNotesAndAlerts,
};
