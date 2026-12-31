'use strict';

// Admin + technician routes for community entry/exit gates and per-home inside tracks
// (owner ruling 2026-12-19). Tech routes are declared BEFORE requireAdmin and scoped
// via lockOwnedLiveVisit + short lock_timeout yielding.
const express = require('express');
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const { isTechnicianRequest, lockOwnedLiveVisit } = require('../services/technician-visit-scope');
const { effectiveServiceAddress } = require('../services/stamped-address');
const { emitDispatchJobUpdate } = require('../services/dispatch-assignment');
const {
  GATE_STATUSES, ACCESS_KINDS, REPORT_OUTCOMES, REPORT_DIRECTIONS, DISPUTING_OUTCOMES,
  parseStrictInt, validCoordPair, haversineMeters, validateHoursRule, simplifyTrack, serializeGate,
  resolveVisitHomes, loadCanonicalFamilies, groupGatesByRoot, dispatchGateCoverage,
} = require('../services/community-gates');
const { mineCommunityGates } = require('../services/community-gates-miner');
const { ringGateReport, closeGateReportBell } = require('../services/gate-report-bell');

const router = express.Router();
router.use(adminAuthenticate);
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); return next(); });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCK_WAIT_MS = 300;
const LOCK_TRIES = 3;
const BUSY = { status: 503, body: { error: 'That stop is busy right now. Try again in a moment.', code: 'busy' } };
const VISIT_COLS = [
  'scheduled_services.id', 'scheduled_services.customer_id', 'scheduled_services.property_id',
  'scheduled_services.source_estimate_id', 'scheduled_services.service_address_line1',
  'scheduled_services.service_address_line2', 'scheduled_services.service_address_city',
  'scheduled_services.service_address_zip',
];

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const actorUuid = (req) => (isUuid(req.technicianId) ? req.technicianId : null);
const logFailure = (what, err) => logger.error(`[admin-community-gates] ${what} failed (${(err && (err.code || err.name)) || 'error'})`);
const plainObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

async function gateWrite(work) {
  for (let attempt = 1; attempt <= LOCK_TRIES; attempt += 1) {
    try {
      return await db.transaction(async (trx) => {
        await trx.raw(`SET LOCAL lock_timeout = '${LOCK_WAIT_MS}ms'`);
        return work(trx);
      });
    } catch (err) {
      if (!err || !['55P03', '40P01'].includes(err.code)) throw err;
      if (attempt < LOCK_TRIES) await new Promise((r) => { setTimeout(r, 50 * attempt); });
    }
  }
  return BUSY;
}

async function lockVisitScope(trx, req, visitId) {
  const notFound = { status: 404, body: { error: 'Visit not found' } };
  if (!UUID_RE.test(visitId)) return notFound;
  const peek = await trx('scheduled_services').where({ id: visitId }).first('customer_id');
  if (!peek?.customer_id) return notFound;
  const cust = await trx('customers').where({ id: peek.customer_id }).forShare()
    .first('id', 'address_line1', 'address_line2', 'city', 'zip');
  if (!cust) return notFound;
  let visit;
  try {
    visit = await lockOwnedLiveVisit(trx, req, visitId, VISIT_COLS, { allowCompleted: true });
  } catch (err) {
    if (err && (err.status === 403 || err.status === 404)) return notFound;
    throw err;
  }
  if (visit.customer_id !== peek.customer_id) return notFound;
  const eff = effectiveServiceAddress(visit, cust);
  const visitWithDest = { ...visit, address_line1: eff.line1, address_line2: eff.line2, city: eff.city, zip: eff.zip };
  const home = (await resolveVisitHomes(trx, [visitWithDest])).get(visit.id);
  if (!home?.neighborhoodId) return { status: 409, body: { error: 'This stop has no confirmed neighborhood yet.', code: 'no_neighborhood' } };
  const { rootByNb } = await loadCanonicalFamilies(trx, [home.neighborhoodId]);
  const rootId = rootByNb.get(home.neighborhoodId);
  if (!rootId) return { status: 409, body: { error: 'This stop has no active neighborhood.', code: 'no_neighborhood' } };
  const hood = await trx('neighborhoods').where({ id: rootId, active: true }).whereNull('merged_into_id').forUpdate().first('id');
  if (!hood) return { status: 409, body: { error: 'This stop has no active neighborhood.', code: 'no_neighborhood' } };
  // Reload family membership AFTER acquiring the root lock so a concurrent merge-undo cannot leave a detached child authorized.
  const { memberIds } = await loadCanonicalFamilies(trx, [hood.id]);
  if (!memberIds.includes(home.neighborhoodId)) {
    return { status: 409, body: { error: 'Community membership changed; retry in a moment.', code: 'neighborhood_changed' } };
  }
  return { propertyId: home.propertyId, addressKey: home.addressKey, neighborhoodId: hood.id, familyMemberIds: memberIds };
}

function parseOptionalText(value, maxLen, field) {
  if (value === undefined) return { absent: true };
  if (value === null || value === '') return { value: null };
  if (typeof value !== 'string') return { error: `${field} must be text` };
  const trimmed = value.trim();
  return trimmed.length > maxLen ? { error: `${field} is limited to ${maxLen} characters` } : { value: trimmed || null };
}

function checkResidentConsistency(state) {
  if (state.access_kind === 'resident_only' && (state.status === 'verified' || state.entry_ok || state.exit_ok)) {
    return 'Resident-only gates cannot be verified or marked open for entry/exit';
  }
  return null;
}

function assignBoolField(input, key, col, fallback, isPatch, out) {
  if (input[key] !== undefined) {
    if (typeof input[key] !== 'boolean') return `${key} must be true or false`;
    out[col] = input[key];
  } else if (!isPatch) out[col] = fallback;
  return null;
}

function assignEnumField(input, key, col, allowed, fallback, isPatch, out) {
  if (input[key] !== undefined) {
    if (!allowed.includes(input[key])) return `Invalid ${key}`;
    out[col] = input[key];
  } else if (!isPatch) out[col] = fallback;
  return null;
}

function parseGateEnums(input, isPatch, out) {
  const res = !isPatch && input.accessKind === 'resident_only';
  const exitOnly = !isPatch && input.accessKind === 'open_exit';
  return assignEnumField(input, 'accessKind', 'access_kind', ACCESS_KINDS, 'guardhouse', isPatch, out)
    || assignEnumField(input, 'status', 'status', GATE_STATUSES, res ? 'restricted' : 'verified', isPatch, out)
    || assignBoolField(input, 'entryOk', 'entry_ok', !res && !exitOnly, isPatch, out)
    || assignBoolField(input, 'exitOk', 'exit_ok', exitOnly, isPatch, out)
    || (isPatch ? null : checkResidentConsistency(out));
}

function parseGateOptionalFields(input, out) {
  if (input.approachBearing !== undefined) {
    if (input.approachBearing === null) out.approach_bearing = null;
    else {
      const b = parseStrictInt(input.approachBearing);
      if (b === null || b < 0 || b > 359) return 'approachBearing must be an integer 0 to 359';
      out.approach_bearing = b;
    }
  }
  const note = parseOptionalText(input.laneNote, 240, 'laneNote');
  if (note.error) return note.error;
  if (!note.absent) out.lane_note = note.value;
  if (input.hoursRule !== undefined) {
    const hr = validateHoursRule(input.hoursRule);
    if (hr.error) return hr.error;
    out.hours_rule = hr.value ? JSON.stringify(hr.value) : null;
  }
  return null;
}

function validateGatePayload(body, { isPatch = false } = {}) {
  const input = plainObj(body);
  const out = {};
  if (!isPatch || input.label !== undefined) {
    const label = parseOptionalText(input.label ?? 'Main visitor gate', 80, 'label');
    if (label.error || !label.value) return { error: label.error || 'label is required' };
    out.label = label.value;
  }
  if (!isPatch || input.lat !== undefined || input.lng !== undefined) {
    const pair = validCoordPair(input.lat, input.lng);
    if (!pair) return { error: 'Valid non-zero lat and lng coordinates are required' };
    out.lat = pair.lat; out.lng = pair.lng;
  }
  const err = parseGateEnums(input, isPatch, out) || parseGateOptionalFields(input, out);
  return err ? { error: err } : { value: out };
}

function parseOptionalCoords(input) {
  if ((input.lat === undefined || input.lat === null) && (input.lng === undefined || input.lng === null)) return { coords: null };
  const coords = validCoordPair(input.lat, input.lng);
  return coords ? { coords } : { error: 'Valid non-zero lat and lng coordinates are required' };
}

function validateReportBody(body) {
  const input = plainObj(body);
  if (!REPORT_OUTCOMES.includes(input.outcome)) return { error: 'Invalid report outcome' };
  const direction = input.direction === undefined ? 'report' : input.direction;
  if (!REPORT_DIRECTIONS.includes(direction)) return { error: 'Invalid direction' };
  if (input.gateId !== undefined && input.gateId !== null && !isUuid(input.gateId)) return { error: 'gateId must be a valid id' };
  const coordRes = parseOptionalCoords(input);
  if (coordRes.error) return coordRes;
  if (input.outcome === 'verified_here' && !coordRes.coords && !input.gateId) return { error: 'verified_here requires lat/lng or gateId' };
  const note = parseOptionalText(input.note, 240, 'note');
  if (note.error) return note;
  return { value: { outcome: input.outcome, direction, gateId: input.gateId || null, coords: coordRes.coords, note: note.absent ? null : note.value } };
}

async function mutateExistingReportGate(trx, { scope, report, isTech, actorId }) {
  const gate = await trx('community_gates').where({ id: report.gateId }).whereIn('neighborhood_id', scope.familyMemberIds).forUpdate().first('*');
  if (!gate) return { error: { status: 404, body: { error: 'Gate not found for this neighborhood' } } };
  if (DISPUTING_OUTCOMES.has(report.outcome) && ['verified', 'observed'].includes(gate.status)) {
    const [row] = await trx('community_gates').where({ id: gate.id }).update({ status: 'disputed', updated_at: trx.fn.now() }).returning('*');
    return { targetGateId: gate.id, updatedGate: row };
  }
  if (report.outcome === 'verified_here' && !isTech) {
    if (gate.access_kind === 'resident_only') return { error: { status: 400, body: { error: 'Cannot verify a resident-only gate' } } };
    const [row] = await trx('community_gates').where({ id: gate.id })
      .update({ status: 'verified', verified_at: trx.fn.now(), verified_by: actorId, updated_at: trx.fn.now() }).returning('*');
    return { targetGateId: gate.id, updatedGate: row };
  }
  return { targetGateId: gate.id, updatedGate: null };
}

const RESIDENT_GATE = { access_kind: 'resident_only', status: 'restricted', entry_ok: false, exit_ok: false, verified_at: null, verified_by: null };

// One tap at a transmitter-only gate (owner 2026-12-31): the gate where the phone stands is blocked
// for everyone at once, whichever gate the visit was sent to. No gate within 75 m: a new one is saved there.
async function blockResidentGateHere(trx, { scope, report, isTech }) {
  const gates = await trx('community_gates').whereIn('neighborhood_id', scope.familyMemberIds).forUpdate().select('id', 'lat', 'lng');
  const near = gates.map((g) => ({ id: g.id, m: haversineMeters(Number(g.lat), Number(g.lng), report.coords.lat, report.coords.lng) }))
    .filter((g) => g.m <= 75).sort((a, b) => a.m - b.m)[0];
  if (!near) {
    const [ins] = await trx('community_gates').insert({
      neighborhood_id: scope.neighborhoodId, label: 'Resident gate', ...RESIDENT_GATE, lat: report.coords.lat, lng: report.coords.lng,
      source: isTech ? 'tech' : 'office', observed_days: 1, last_observed_at: trx.fn.now(),
    }).returning('*');
    return { targetGateId: ins.id, updatedGate: ins };
  }
  const [row] = await trx('community_gates').where({ id: near.id })
    .update({ ...RESIDENT_GATE, source: isTech ? 'tech' : 'office', updated_at: trx.fn.now() }).returning('*');
  await trx('property_gate_tracks').where({ entry_gate_id: near.id }).update({ entry_gate_id: null, updated_at: trx.fn.now() });
  await trx('property_gate_tracks').where({ exit_gate_id: near.id }).update({ exit_gate_id: null, updated_at: trx.fn.now() });
  return { targetGateId: near.id, updatedGate: row };
}

async function applyReportGateMutation(trx, opts) {
  if (opts.report.outcome === 'resident_only' && opts.report.coords) return blockResidentGateHere(trx, opts);
  if (opts.report.gateId) return mutateExistingReportGate(trx, opts);
  const { scope, report, isTech, actorId } = opts;
  if (report.outcome !== 'verified_here' || !report.coords) return { targetGateId: null, updatedGate: null };
  const status = isTech ? 'observed' : 'verified';
  const [ins] = await trx('community_gates').insert({
    neighborhood_id: scope.neighborhoodId,
    label: report.direction === 'exit' ? 'Field exit gate' : 'Field visitor gate',
    entry_ok: report.direction !== 'exit', exit_ok: report.direction === 'exit' || report.direction === 'report',
    status, access_kind: 'unknown', lat: report.coords.lat, lng: report.coords.lng, lane_note: report.note,
    source: isTech ? 'tech' : 'office', observed_days: 1, last_observed_at: trx.fn.now(),
    verified_at: status === 'verified' ? trx.fn.now() : null, verified_by: status === 'verified' ? actorId : null,
  }).returning('*');
  return { targetGateId: ins.id, updatedGate: ins };
}

async function validateTrackGates(trx, scope, entryGateId, exitGateId) {
  if (!entryGateId) return { status: 400, body: { error: 'entryGateId is required for an inside track' } };
  const entry = await trx('community_gates').where({ id: entryGateId }).whereIn('neighborhood_id', scope.familyMemberIds).first('id', 'access_kind', 'entry_ok');
  if (!entry) return { status: 404, body: { error: 'Entry gate not found for this neighborhood' } };
  if (entry.access_kind === 'resident_only' || !entry.entry_ok) return { status: 400, body: { error: 'Entry gate must allow entry and not be resident_only' } };
  if (exitGateId) {
    const exit = await trx('community_gates').where({ id: exitGateId }).whereIn('neighborhood_id', scope.familyMemberIds).first('id', 'access_kind', 'exit_ok');
    if (!exit) return { status: 404, body: { error: 'Exit gate not found for this neighborhood' } };
    if (exit.access_kind === 'resident_only' || !exit.exit_ok) return { status: 400, body: { error: 'Exit gate must allow exit and not be resident_only' } };
  }
  return null;
}

async function upsertPropertyTrack(trx, { scope, input, simplified, isTech }) {
  const existing = await trx('property_gate_tracks').where({ property_id: scope.propertyId }).forUpdate().first('*');
  const sameAddr = Boolean(existing && existing.address_key === scope.addressKey);
  const entryGateId = input.entryGateId !== undefined ? (input.entryGateId || null) : (sameAddr ? existing.entry_gate_id : null);
  const exitGateId = input.exitGateId !== undefined ? (input.exitGateId || null) : (sameAddr ? existing.exit_gate_id : null);
  const gateErr = await validateTrackGates(trx, scope, entryGateId, exitGateId);
  if (gateErr) return gateErr;
  if (sameAddr && existing.track_source === 'office' && isTech) {
    return { status: 200, body: { propertyId: scope.propertyId, keptOfficeTrack: true, pointCount: (existing.inside_track || []).length } };
  }
  const payload = {
    property_id: scope.propertyId, address_key: scope.addressKey,
    entry_gate_id: entryGateId, exit_gate_id: exitGateId,
    inside_track: JSON.stringify(simplified), track_source: isTech ? 'tech_phone' : 'office',
    recorded_at: trx.fn.now(), updated_at: trx.fn.now(),
  };
  if (existing) await trx('property_gate_tracks').where({ id: existing.id }).update(payload);
  else await trx('property_gate_tracks').insert(payload);
  return { status: 200, body: { propertyId: scope.propertyId, pointCount: simplified.length } };
}

function reportGateResponse(gate, isTech) {
  if (!gate) return null;
  // Never echo free-text label/laneNote back to technicians (may contain access codes outside active window).
  return isTech ? { id: gate.id, status: gate.status, source: gate.source } : serializeGate(gate);
}

// ---- Technician + Admin visit routes (declared BEFORE requireAdmin) ----------

router.post('/visits/:visitId/report', requireTechOrAdmin, async (req, res) => {
  const checked = validateReportBody(req.body);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const report = checked.value; const isTech = isTechnicianRequest(req); const actorId = actorUuid(req);
  try {
    const result = await gateWrite(async (trx) => {
      const scope = await lockVisitScope(trx, req, req.params.visitId);
      if (scope.status) return scope;
      const mut = await applyReportGateMutation(trx, { scope, report, isTech, actorId });
      if (mut.error) return mut.error;
      const [obs] = await trx('gate_observations').insert({
        community_gate_id: mut.targetGateId, neighborhood_id: scope.neighborhoodId, property_id: scope.propertyId,
        technician_id: actorId, direction: report.direction, outcome: report.outcome,
        lat: report.coords?.lat ?? null, lng: report.coords?.lng ?? null, note: report.note,
      }).returning('id');
      return { status: 201, bellFor: scope.neighborhoodId, body: { observationId: obs.id ?? obs, gate: reportGateResponse(mut.updatedGate, isTech) } };
    });
    if (result.status < 300) {
      try { await emitDispatchJobUpdate({ jobId: req.params.visitId, actorId, qualityDates: new Set() }); } catch { /* best-effort */ }
      if (DISPUTING_OUTCOMES.has(report.outcome)) await ringGateReport(db, result.bellFor);
    }
    return res.status(result.status).json(result.body);
  } catch (err) {
    logFailure('visit gate report', err);
    return res.status(500).json({ error: 'Could not save gate report' });
  }
});

router.post('/visits/:visitId/track', requireTechOrAdmin, async (req, res) => {
  const input = plainObj(req.body);
  if (!Array.isArray(input.points) || input.points.length > 500) return res.status(400).json({ error: 'points must be an array of 2 to 500 GPS points' });
  const simplified = simplifyTrack(input.points, 40);
  if (simplified.length < 2) return res.status(400).json({ error: 'At least 2 valid GPS points are required' });
  for (const key of ['entryGateId', 'exitGateId']) {
    if (input[key] !== undefined && input[key] !== null && !isUuid(input[key])) return res.status(400).json({ error: `${key} must be a valid id` });
  }
  try {
    const result = await gateWrite(async (trx) => {
      const scope = await lockVisitScope(trx, req, req.params.visitId);
      if (scope.status) return scope;
      if (!scope.propertyId || !scope.addressKey) return { status: 409, body: { error: 'Visit has no confirmed property address', code: 'no_property' } };
      return upsertPropertyTrack(trx, { scope, input, simplified, isTech: isTechnicianRequest(req) });
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    logFailure('visit inside track', err);
    return res.status(500).json({ error: 'Could not save inside track' });
  }
});

// ---- Admin-only management routes --------------------------------------------
router.use(requireAdmin);

async function rankSlowestGuardhouses(gatesByRoot, hoodByRoot, q) {
  const pat = q ? q.toLowerCase() : '';
  const ranked = [];
  for (const [rootId, rows] of gatesByRoot) {
    const hood = hoodByRoot.get(rootId);
    if (!hood || (pat && !hood.name.toLowerCase().includes(pat))) continue;
    const maxSec = rows.reduce((m, g) => (g.access_kind === 'guardhouse' ? Math.max(m, Number(g.median_dwell_sec) || 0) : m), 0);
    if (maxSec >= 15) ranked.push({ id: rootId, name: hood.name, medianDwellSec: maxSec });
  }
  const top = ranked.sort((a, b) => b.medianDwellSec - a.medianDwellSec).slice(0, 10);
  if (!top.length) return [];
  const meta = await db('neighborhoods').whereIn('id', top.map((t) => t.id)).select('id', 'county');
  const countyById = new Map(meta.map((m) => [m.id, m.county || null]));
  return top.map((t) => ({ ...t, county: countyById.get(t.id) || null }));
}

router.get('/', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  const statusFilter = GATE_STATUSES.includes(req.query.status) ? req.query.status : null;
  const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 100));
  const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
  try {
    const gateQuery = db('community_gates').select('*').orderBy([{ column: 'observed_days', order: 'desc' }, { column: 'created_at', order: 'asc' }]);
    if (statusFilter) gateQuery.where({ status: statusFilter });
    const allGates = await gateQuery;
    const { hoodByRoot, rootByMember } = await loadCanonicalFamilies(db, [...new Set(allGates.map((g) => g.neighborhood_id))]);
    const gatesByRoot = groupGatesByRoot(allGates, rootByMember);
    const rootIdsWithGates = [...gatesByRoot.keys()];
    const hoodQ = db('neighborhoods').where({ active: true }).whereNull('merged_into_id');
    if (q) hoodQ.whereILike('name', `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    if (statusFilter) hoodQ.whereIn('id', rootIdsWithGates.length ? rootIdsWithGates : ['00000000-0000-0000-0000-000000000000']);
    if (!q && !statusFilter) {
      hoodQ.where((w) => {
        if (rootIdsWithGates.length) w.whereIn('id', rootIdsWithGates);
        w.orWhereExists(function hasCode() {
          this.select(1).from('neighborhood_access').whereRaw('neighborhood_access.neighborhood_id = neighborhoods.id').whereNot('status', 'retired');
        });
      });
    }
    const hoods = await hoodQ.orderBy('name', 'asc').limit(limit).offset(offset).select('id', 'name', 'county');
    const slowestGuardhouses = await rankSlowestGuardhouses(gatesByRoot, hoodByRoot, q);
    const coverage = await dispatchGateCoverage(db, { days: 14 });
    const communities = hoods.map((h) => {
      const gates = (gatesByRoot.get(h.id) || []).map(serializeGate);
      const slowestDwellSec = gates.reduce((m, g) => (g.accessKind === 'guardhouse' ? Math.max(m, g.medianDwellSec || 0) : m), 0);
      return { id: h.id, name: h.name, county: h.county || null, slowestDwellSec, gates };
    });
    return res.json({ communities, slowestGuardhouses, coverage });
  } catch (err) {
    logFailure('list', err);
    return res.status(500).json({ error: 'Could not load community gates' });
  }
});

router.post('/neighborhoods/:neighborhoodId/gates', async (req, res) => {
  const { neighborhoodId } = req.params;
  if (!UUID_RE.test(neighborhoodId)) return res.status(404).json({ error: 'Neighborhood not found' });
  const checked = validateGatePayload(req.body, { isPatch: false });
  if (checked.error) return res.status(400).json({ error: checked.error });
  const v = checked.value; const actorId = actorUuid(req);
  try {
    const result = await gateWrite(async (trx) => {
      const hood = await trx('neighborhoods').where({ id: neighborhoodId, active: true }).whereNull('merged_into_id').forUpdate().first('id');
      if (!hood) return { status: 404, body: { error: 'Neighborhood not found' } };
      const [row] = await trx('community_gates').insert({
        neighborhood_id: neighborhoodId, ...v, source: 'office',
        verified_at: v.status === 'verified' ? trx.fn.now() : null, verified_by: v.status === 'verified' ? actorId : null,
      }).returning('*');
      return { status: 201, body: { gate: serializeGate(row) } };
    });
    if (result.status < 300) await closeGateReportBell(db, neighborhoodId);
    return res.status(result.status).json(result.body);
  } catch (err) {
    logFailure('create gate', err);
    return res.status(500).json({ error: 'Could not create community gate' });
  }
});

router.patch('/gates/:gateId', async (req, res) => {
  const { gateId } = req.params;
  if (!UUID_RE.test(gateId)) return res.status(404).json({ error: 'Gate not found' });
  const checked = validateGatePayload(req.body, { isPatch: true });
  if (checked.error) return res.status(400).json({ error: checked.error });
  if (!Object.keys(checked.value).length) return res.status(400).json({ error: 'No fields to update' });
  const actorId = actorUuid(req);
  try {
    const result = await gateWrite(async (trx) => {
      const existing = await trx('community_gates').where({ id: gateId }).forUpdate().first('*');
      if (!existing) return { status: 404, body: { error: 'Gate not found' } };
      const consistencyErr = checkResidentConsistency({ ...existing, ...checked.value });
      if (consistencyErr) return { status: 400, body: { error: consistencyErr } };
      // Any staff edit marks the gate office-curated so future GPS rescans preserve manual corrections.
      const patch = { ...checked.value, source: 'office', updated_at: trx.fn.now() };
      if (patch.status === 'verified') { patch.verified_at = trx.fn.now(); patch.verified_by = actorId; }
      else if (patch.status && patch.status !== 'verified') { patch.verified_at = null; patch.verified_by = null; }
      const [row] = await trx('community_gates').where({ id: gateId }).update(patch).returning('*');
      if (patch.lat !== undefined || patch.lng !== undefined) {
        const moved = haversineMeters(Number(existing.lat), Number(existing.lng), Number(row.lat), Number(row.lng));
        if (moved > 50) {
          await trx('property_gate_tracks').where({ entry_gate_id: gateId }).update({ entry_gate_id: null, updated_at: trx.fn.now() });
          await trx('property_gate_tracks').where({ exit_gate_id: gateId }).update({ exit_gate_id: null, updated_at: trx.fn.now() });
        }
      }
      return { status: 200, body: { gate: serializeGate(row) } };
    });
    if (result.status < 300) await closeGateReportBell(db, result.body.gate.neighborhoodId);
    return res.status(result.status).json(result.body);
  } catch (err) {
    logFailure('update gate', err);
    return res.status(500).json({ error: 'Could not update community gate' });
  }
});

router.post('/mine', async (req, res) => {
  const input = plainObj(req.body);
  const dryRun = input.dryRun === undefined ? true : input.dryRun;
  if (typeof dryRun !== 'boolean') return res.status(400).json({ error: 'dryRun must be true or false' });
  const lookbackDays = input.lookbackDays === undefined ? 210 : parseStrictInt(input.lookbackDays);
  if (lookbackDays === null || lookbackDays < 7 || lookbackDays > 365) return res.status(400).json({ error: 'lookbackDays must be 7 to 365' });
  if (input.neighborhoodId !== undefined && input.neighborhoodId !== null && !isUuid(input.neighborhoodId)) {
    return res.status(400).json({ error: 'neighborhoodId must be a valid id' });
  }
  try {
    const out = await mineCommunityGates(db, { dryRun, lookbackDays, neighborhoodId: input.neighborhoodId || null });
    if (out.busy) return res.status(409).json({ error: 'A GPS gate scan is already running. Try again in a moment.', code: 'busy' });
    return res.json(out);
  } catch (err) {
    logFailure('mine', err);
    return res.status(500).json({ error: 'Could not scan van GPS tracks' });
  }
});

router.delete('/gates/:gateId', async (req, res) => {
  const { gateId } = req.params;
  if (!UUID_RE.test(gateId)) return res.status(404).json({ error: 'Gate not found' });
  try {
    const [deleted] = await db('community_gates').where({ id: gateId }).del().returning('neighborhood_id');
    if (!deleted) return res.status(404).json({ error: 'Gate not found' });
    await closeGateReportBell(db, deleted.neighborhood_id);
    return res.json({ deleted: true });
  } catch (err) {
    logFailure('delete gate', err);
    return res.status(500).json({ error: 'Could not delete community gate' });
  }
});

module.exports = router;
