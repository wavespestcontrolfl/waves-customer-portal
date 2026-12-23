/**
 * "Sold by" on an estimate (owner ruling 2026-10-29, D5 part 3b-1 of the first-technician pay
 * plan: "the technician's flag, checked by the truck GPS, fills in 'Sold by'"). Dark behind
 * GATE_COMMISSION_SOLD_BY. This records WHO sold; the commission ledger that pays it is part
 * 3b-2 and reads only estimates.sold_by_technician_id. Nothing here pays, texts, emails or
 * charges anyone.
 *
 * Six ways the column gets its value:
 *  - 'flag': a GPS-verified field lead of an active W-2 technician that the office built this
 *    estimate from (leads.estimate_id), for the place the GPS proved (the visited customer, or
 *    the Neighbor's typed address); one flag credits one estimate. The auto-fill runs from
 *    createOrReuseAdminEstimate and reviseAdminEstimate;
 *  - 'print': a lead from a commission-eligible printed piece (business card, door hanger, tech
 *    badge) carrying a reusable tech slot code (utm_content=tech2) resolved to the W-2 technician
 *    holding that slot on the lead's Eastern date (owner 2026-12-01, "build slots");
 *  - 'creator': an active W-2 technician made the estimate with the technician estimate tool
 *    (GATE_TECH_ESTIMATES, owner 2026-11-05: "Sold by = the creator"); written by creditCreator;
 *  - 'scan': a new neighbor scanned an active W-2 technician's Quote QR code and the estimate was made
 *    from that lead (owner 2026-12-21; services/walkup-scan-credit.js);
 *  - 'office': an admin chose the technician;
 *  - 'cleared': an admin chose no one. Auto-fill never refills a cleared estimate.
 * Once the customer accepts (accepted_at set) or a commission sale is recorded, the value is locked.
 */
const db = require('../models/db');
const { recordAuditEvent } = require('./audit-log');
const { extractPrintSlotFromLead, resolveSlotTechnicianAt } = require('./print-tech-slots');
const { creditWalkupScan } = require('./walkup-scan-credit');

const FLAG_LOOKBACK_DAYS = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCKED_MESSAGE = 'Sold by is locked once the customer accepts.';

// Call-time read, guarded so a test that mocks the whole feature-gates module keeps working.
function soldByLive() {
  const gates = require('../config/feature-gates');
  return typeof gates.commissionSoldByLive === 'function' && gates.commissionSoldByLive() === true;
}

function errorWithStatus(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const SOLD_BY_COLUMNS = [
  'sold_by_technician_id', 'sold_by_source', 'sold_by_lead_id', 'sold_by_set_by', 'sold_by_set_at',
];

// The newest qualifying field flag for the estimate, or null. A flag counts only for the
// estimate the office built from it (leads.estimate_id, set when the office makes the estimate
// from the flagged lead), and only when that estimate is for the place the GPS proved: a visit
// flag for the visited customer's property (leads.customer_id = the estimate's customer), a
// Neighbor flag for the typed address the truck was near (the estimate's service address, same
// street and no conflicting ZIP, city or state: flagCoversAddress). An estimate whose address the
// office changed, or a typed phone or the same customer alone, never binds. One flag credits one
// estimate: a lead already filling another estimate's Sold by is skipped, and the candidate lead
// rows are locked (SKIP LOCKED) so two saves cannot both take one. The seller is the technician who flagged
// (gps_check.technician_id, written once by the flag), never leads.assigned_to, which the office
// may reassign.
async function findMatchingFlag(trx, estimate, now) {
  const since = new Date(now.getTime() - FLAG_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const candidates = await trx('leads')
    .joinRaw("JOIN technicians ON technicians.id::text = leads.gps_check->>'technician_id'")
    .where('leads.gps_verified', true)
    .where('leads.first_contact_channel', 'field_observation')
    .whereNull('leads.deleted_at')
    .where('leads.created_at', '>=', since)
    .where('leads.created_at', '<=', now)
    .where('technicians.employment_type', 'w2')
    .where('technicians.active', true)
    .where('leads.estimate_id', estimate.id)
    .whereNotExists(function creditedElsewhere() {
      this.select(trx.raw('1')).from('estimates as credited')
        .whereRaw('credited.sold_by_lead_id = leads.id')
        .where('credited.sold_by_source', 'flag')
        .whereNot('credited.id', estimate.id);
    })
    .orderBy('leads.created_at', 'desc')
    .orderBy('leads.id', 'desc')
    // SKIP LOCKED: a save holds its estimate row by now, and createOrReuseAdminEstimate locks a
    // lead before its estimate, so waiting here could deadlock with it. A lead another save holds
    // is passed over; a later save fills from it.
    .forUpdate('leads')
    .skipLocked()
    .select('leads.id as lead_id', 'technicians.id as technician_id',
      trx.raw("leads.gps_check->>'mode' as gps_mode"), trx.raw("leads.gps_check->'premise' as premise"));
  return candidates.find((flag) => flagProvesPremise(flag, estimate)) || null;
}

// Was the truck at the place this estimate is for? The premise is the one the GPS check stored
// when the flag was made (gps_check.premise), never the lead's editable columns: a visit flag
// proved the visited customer's property (its customer row and service address), a Neighbor flag
// the typed address. The estimate's service address must be that address either way.
function flagProvesPremise(flag, estimate) {
  const premise = flag.premise && typeof flag.premise === 'object' ? flag.premise : {};
  // A visit flag is also bound to the visited customer row (one row per property).
  if (flag.gps_mode === 'customer' && String(premise.customer_id || '') !== String(estimate.customer_id || '')) return false;
  if (!['customer', 'prospect'].includes(flag.gps_mode) || !premise.address || !estimate.address) return false;
  const { parseDisplayAddress, flagCoversAddress } = require('./lead-address-unverified');
  const { unitKey } = require('./customer-property-address-keys');
  const place = parseDisplayAddress(estimate.address);
  // The unit counts too ("Apt 1" is not "Apt 2"): the stored unit, or one typed inside the street line.
  const proved = parseDisplayAddress(premise.address);
  if (unitKey(premise.unit || proved.unit) !== unitKey(place.unit)) return false;
  return flagCoversAddress(
    { address_line1: proved.line1, city: premise.city, zip: premise.zip },
    { line1: place.line1, city: place.city, state: place.state, zip: place.zip },
  );
}

function wizardLeadIdOf(estimate) {
  let data = estimate?.estimate_data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return null; }
  }
  const id = data && typeof data === 'object' ? data.lead_id : null;
  return typeof id === 'string' && UUID_RE.test(id) ? id : null;
}

// Another estimate holds a live print credit for the lead: accepted, unarchived, or (for
// non-wizard estimates) consumed by a non-cancelled self-booked visit. A consumed quote_wizard
// draft stays archived so each later wizard run on the same print lead mints its own distinct
// estimate and 12-month commission window; allowing a successor quote_wizard draft to re-resolve
// the lead preserves print attribution on the replacement quote without mutating the prior sale.
// Pass `leadId` for a bound UUID check, or omit it inside a `leads` query to correlate against
// `leads.id`.
function printCreditedElsewhere(trx, estimate, leadId = null) {
  const isWizardDraft = estimate?.source === 'quote_wizard';
  return function creditedElsewhere() {
    this.select(trx.raw('1')).from('estimates as credited')
      .where('credited.sold_by_source', 'print')
      .whereNot('credited.id', estimate.id)
      .where(function activeCredit() {
        this.whereNotNull('credited.accepted_at')
          .orWhereNull('credited.archived_at');
        if (!isWizardDraft) {
          this.orWhereExists(function bookedSelfServe() {
            this.select(trx.raw('1')).from('scheduled_services as ss')
              .whereRaw('ss.source_estimate_id = credited.id')
              .whereNot('ss.status', 'cancelled');
          });
        }
      });
    if (leadId) this.where('credited.sold_by_lead_id', leadId);
    else this.whereRaw('credited.sold_by_lead_id = leads.id');
  };
}

async function findMatchingPrintSlot(trx, estimate, now) {
  const wizardLeadId = wizardLeadIdOf(estimate);
  if (estimate.source === 'quote_wizard' && wizardLeadId) {
    const clearedPrior = await trx('estimates')
      .where({ source: 'quote_wizard', sold_by_source: 'cleared' })
      .whereNot('id', estimate.id)
      .whereRaw("estimate_data->>'lead_id' = ?", [wizardLeadId])
      .first('id');
    if (clearedPrior) return null;
  }
  const candidates = await trx('leads')
    .whereNull('leads.deleted_at')
    .where(function linked() {
      this.where('leads.estimate_id', estimate.id);
      if (wizardLeadId) this.orWhere('leads.id', wizardLeadId);
    })
    .where('leads.created_at', '<=', now)
    .whereNotExists(printCreditedElsewhere(trx, estimate))
    .orderBy('leads.created_at', 'desc')
    .orderBy('leads.id', 'desc')
    .forUpdate('leads')
    .skipLocked()
    .select(
      'leads.id as lead_id',
      'leads.created_at',
      'leads.extracted_data',
      'leads.gclid',
      'leads.wbraid',
      'leads.gbraid',
      'leads.fbclid',
      'leads.fbc',
    );
  for (const lead of candidates) {
    const parsed = extractPrintSlotFromLead(lead);
    if (!parsed) continue;
    const holder = await resolveSlotTechnicianAt(trx, parsed.slotCode, lead.created_at);
    if (holder) return { lead_id: lead.lead_id, technician_id: holder.technicianId, source: 'print' };
  }
  return null;
}

function parseSpotPremise(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw.address ? raw : null;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.address ? parsed : null;
  } catch {
    return null;
  }
}

// Verifies that a yard-finding spot flag carries an immutable visited premise (lead_activities.metadata.premise)
// matching the same customer AND same visited address/unit as the estimate. Never trusts mutable leads.address;
// legacy rows without an immutable premise stay for manual office attribution.
function spotFlagProvesPremise(flag, estimate) {
  if (!flag || !estimate?.customer_id || !estimate?.address) return false;
  const premise = parseSpotPremise(flag.spot_premise);
  if (!premise || String(premise.customer_id || '') !== String(estimate.customer_id)) return false;
  const { parseDisplayAddress, flagCoversAddress } = require('./lead-address-unverified');
  const { unitKey } = require('./customer-property-address-keys');
  const place = parseDisplayAddress(estimate.address);
  const proved = parseDisplayAddress(premise.address);
  if (unitKey(premise.unit || proved.unit) !== unitKey(place.unit)) return false;
  return flagCoversAddress(
    { address_line1: proved.line1, city: premise.city || proved.city, zip: premise.zip || proved.zip },
    { line1: place.line1, city: place.city, state: place.state, zip: place.zip },
  );
}

// Matches a closeout yard-finding lead (`lead_type='tech_spot_flag'`, `first_contact_channel='field_spot_flag'`)
// backed by a completed visit assigned to the active W-2 technician and an immutable visited premise.
// One flag credits one estimate; unverified or ambiguous flags stay for manual office attribution.
async function findMatchingSpotFlag(trx, estimate, now) {
  if (!estimate?.customer_id || !estimate?.address) return null;
  const since = new Date(now.getTime() - FLAG_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const rows = await trx('leads')
    .join('lead_activities as la', 'la.lead_id', 'leads.id')
    .joinRaw("JOIN technicians ON technicians.id::text = la.metadata->>'technicianId'")
    .joinRaw("JOIN scheduled_services as ss ON ss.id::text = la.metadata->>'serviceId'")
    .where('leads.lead_type', 'tech_spot_flag')
    .where('leads.first_contact_channel', 'field_spot_flag')
    .where('leads.estimate_id', estimate.id)
    .where('leads.customer_id', estimate.customer_id)
    .whereNull('leads.deleted_at')
    .where('leads.created_at', '>=', since)
    .where('leads.created_at', '<=', now)
    .where('la.activity_type', 'created')
    .whereRaw("la.metadata->>'source' = 'field_spot_flag'")
    .whereRaw("la.metadata->'premise' IS NOT NULL")
    .where('ss.customer_id', estimate.customer_id)
    .whereRaw('ss.technician_id = technicians.id')
    .where('ss.status', 'completed')
    .where('technicians.employment_type', 'w2')
    .where('technicians.active', true)
    .whereNotExists(function creditedElsewhere() {
      this.select(trx.raw('1')).from('estimates as credited')
        .whereRaw('credited.sold_by_lead_id = leads.id')
        .where('credited.sold_by_source', 'flag')
        .whereNot('credited.id', estimate.id);
    })
    .orderBy('leads.created_at', 'desc')
    .orderBy('leads.id', 'desc')
    .forUpdate('leads')
    .skipLocked()
    .select('leads.id as lead_id', 'technicians.id as technician_id',
      trx.raw("la.metadata->'premise' as spot_premise"));
  return rows.find((row) => spotFlagProvesPremise(row, estimate)) || null;
}

/**
 * Auto-fill, inside the estimate's write transaction. An accepted estimate changes nothing. The
 * gated sources go first; a scanned Quote QR code fills what they left empty, gate on or off
 * (services/walkup-scan-credit.js). Returns the estimate row, with the Sold by columns when filled.
 */
async function autoFillSoldBy(trx, estimate, { now = () => new Date() } = {}) {
  if (!estimate?.id || estimate.accepted_at) return estimate;
  const at = now();
  const current = soldByLive() ? await fillFromGatedSources(trx, estimate, at) : estimate;
  if (current.sold_by_source) return current;
  const scanned = await creditWalkupScan(trx, current, { at, columns: SOLD_BY_COLUMNS });
  return scanned ? { ...current, ...scanned } : current;
}

/**
 * The sources behind GATE_COMMISSION_SOLD_BY. A flag-filled estimate is re-checked first
 * (recheckFlagCredit); an office choice, creator credit, print credit or clear is kept. A GPS-verified field flag takes precedence over
 * a yard-finding spot flag and a print slot tag. Returns the estimate row, with the Sold by columns when this call filled them.
 */
async function fillFromGatedSources(trx, estimate, at) {
  const current = estimate.sold_by_source === 'flag' ? await recheckFlagCredit(trx, estimate) : estimate;
  if (current.sold_by_source) return current;
  const flag = (await findMatchingFlag(trx, current, at)) || (await findMatchingSpotFlag(trx, current, at));
  const match = flag ? { ...flag, source: 'flag' } : await findMatchingPrintSlot(trx, current, at);
  if (!match) return current;
  // The guards ride the write: a concurrent accept or admin choice wins, and the lead must still
  // credit no other estimate (re-read after the lead lock, so two saves cannot both take it).
  const query = trx('estimates')
    .where({ id: estimate.id })
    .whereNull('accepted_at')
    .whereNull('sold_by_source');
  if (match.source === 'flag') {
    query.whereNotExists(function creditedElsewhere() {
      this.select(trx.raw('1')).from('estimates as credited')
        .where('credited.sold_by_lead_id', match.lead_id)
        .where('credited.sold_by_source', 'flag')
        .whereNot('credited.id', estimate.id);
    });
  } else {
    query.whereNotExists(printCreditedElsewhere(trx, current, match.lead_id));
  }
  const [filled] = await query
    .update({
      sold_by_technician_id: match.technician_id,
      sold_by_source: match.source,
      sold_by_lead_id: match.lead_id,
      sold_by_set_at: at,
    })
    .returning(SOLD_BY_COLUMNS);
  return filled ? { ...current, ...filled } : current;
}

/**
 * Standalone transactional auto-fill for website draft writers (public-quote.js, lead-webhook.js).
 * Returns null with zero DB queries while GATE_COMMISSION_SOLD_BY is off, unless the form came from a
 * scanned Quote QR code (walkupScan).
 */
async function autoFillSoldByEstimateId(estimateId, { database = db, now = () => new Date(), walkupScan = null } = {}) {
  if (!(soldByLive() || walkupScan) || typeof estimateId !== 'string' || !UUID_RE.test(estimateId)) return null;
  return database.transaction(async (trx) => {
    const estimate = await trx('estimates').where({ id: estimateId }).forUpdate().first('*');
    if (!estimate) return null;
    return autoFillSoldBy(trx, estimate, { now });
  });
}

/** Best-effort wrapper for website draft writers so a lookup fault never breaks public quote intake. */
async function autoFillSoldByBestEffort(estimateId, callerTag, options) {
  if (!estimateId) return null;
  try {
    return await autoFillSoldByEstimateId(estimateId, options);
  } catch (err) {
    require('./logger').warn(`[${callerTag || 'estimate-sold-by'}] Sold by auto-fill skipped: ${err.code || err.name || 'error'}`);
    return null;
  }
}

/**
 * The technician estimate tool's credit, inside the tool's own write transaction (routes/tech-estimates.js):
 * the technician who made the estimate is the seller. It does NOT read GATE_COMMISSION_SOLD_BY on purpose:
 * the tool has its own gate (GATE_TECH_ESTIMATES) and the owner ruled the creator is the seller, so the
 * credit is recorded from the first tool estimate; the commission ledger keeps its own gate and pays
 * nothing until that is on. Only an active W-2 technician, never an admin (owner 2026-12-21: admin
 * codes credit nobody), only an estimate that is not accepted and has
 * no Sold by yet (an earlier flag, an office choice or a clear stays); the guards ride the UPDATE so a
 * concurrent accept or admin choice wins. Returns the estimate row, with the Sold by columns when this
 * call filled them.
 */
async function creditCreator(trx, estimate, { technicianId, now = () => new Date() } = {}) {
  if (!estimate?.id || !technicianId || estimate.accepted_at) return estimate;
  const [filled] = await trx('estimates')
    .where({ id: estimate.id })
    .whereNull('accepted_at')
    .whereNull('sold_by_source')
    .whereExists(function activeW2Technician() {
      this.select(trx.raw('1')).from('technicians')
        .where('technicians.id', technicianId)
        .where('technicians.employment_type', 'w2')
        .whereNot('technicians.role', 'admin')
        .where('technicians.active', true);
    })
    .update({ sold_by_technician_id: technicianId, sold_by_source: 'creator', sold_by_set_at: now() })
    .returning(SOLD_BY_COLUMNS);
  return filled ? { ...estimate, ...filled } : estimate;
}

// A save may move a flag-filled estimate to another place (a revised address or customer), or the
// office may have moved the lead to another estimate: the flag must still prove this estimate on
// every save, or the credit comes off (and another flag that proves the new place may fill it).
// A plain read, no lead lock (the save already holds its estimate row; see findMatchingFlag): the
// premise is written once by the flag, and a lead re-linked meanwhile is caught by the next save,
// while the other estimate's fill cannot take the flag while this one still holds it. An office
// choice or a clear is never touched here.
async function recheckFlagCredit(trx, estimate) {
  const flag = estimate.sold_by_lead_id
    ? await trx('leads').where({ id: estimate.sold_by_lead_id })
      .first('estimate_id', 'customer_id', 'lead_type', 'first_contact_channel', 'address', 'city', 'zip',
        trx.raw("gps_check->>'mode' as gps_mode"), trx.raw("gps_check->'premise' as premise"))
    : null;
  const isSpotFlag = flag && flag.lead_type === 'tech_spot_flag' && flag.first_contact_channel === 'field_spot_flag';
  let spotPremise = null;
  if (isSpotFlag) {
    const act = await trx('lead_activities as la')
      .joinRaw("JOIN scheduled_services as ss ON ss.id::text = la.metadata->>'serviceId'")
      .where({ 'la.lead_id': estimate.sold_by_lead_id, 'la.activity_type': 'created' })
      .whereRaw("la.metadata->>'source' = 'field_spot_flag'")
      .where('ss.customer_id', estimate.customer_id)
      .where('ss.technician_id', estimate.sold_by_technician_id)
      .where('ss.status', 'completed')
      .orderBy('la.created_at', 'desc')
      .first(trx.raw("la.metadata->'premise' as spot_premise"));
    spotPremise = act?.spot_premise || null;
  }
  const premiseValid = isSpotFlag
    ? spotFlagProvesPremise({ ...flag, spot_premise: spotPremise }, estimate)
    : Boolean(flag && flagProvesPremise(flag, estimate));
  if (flag && String(flag.estimate_id || '') === String(estimate.id) && premiseValid) return estimate;
  const [dropped] = await trx('estimates')
    .where({ id: estimate.id, sold_by_source: 'flag' })
    .whereNull('accepted_at')
    .update({ sold_by_technician_id: null, sold_by_source: null, sold_by_lead_id: null, sold_by_set_by: null, sold_by_set_at: null })
    .returning(SOLD_BY_COLUMNS);
  return dropped ? { ...estimate, ...dropped } : estimate;
}

async function loadSellerCandidate(database, technicianId) {
  const tech = await database('technicians').where({ id: technicianId }).first('id', 'name', 'active', 'employment_type');
  if (!tech || tech.active !== true || tech.employment_type !== 'w2') {
    throw errorWithStatus('Sold by must be an active W-2 technician.', 400);
  }
  return tech;
}

/**
 * Admin sets (technicianId) or clears (null) Sold by. 409 once accepted. One critical audit
 * event, ids and sources only. Returns the new values.
 */
async function setEstimateSoldBy({ database = db, estimateId, technicianId, actorId, now = () => new Date() }) {
  if (technicianId !== null && (typeof technicianId !== 'string' || !UUID_RE.test(technicianId))) {
    throw errorWithStatus('technicianId must be a technician id or null.', 400);
  }
  if (typeof estimateId !== 'string' || !UUID_RE.test(estimateId)) throw errorWithStatus('Estimate not found', 404);
  return database.transaction(async (trx) => {
    const estimate = await trx('estimates').where({ id: estimateId }).forUpdate()
      .first('id', 'accepted_at', 'sold_by_technician_id', 'sold_by_source');
    if (!estimate) throw errorWithStatus('Estimate not found', 404);
    if (estimate.accepted_at) throw errorWithStatus(LOCKED_MESSAGE, 409);
    const existingSale = await trx('commission_sales').where({ estimate_id: estimateId }).first('id');
    // A verified self-booking also fixes the seller before payroll creates its sale.
    if (existingSale || await trx('commission_plan_events').where({ estimate_id: estimateId }).first('id')) {
      throw errorWithStatus(LOCKED_MESSAGE, 409);
    }
    if (technicianId) await loadSellerCandidate(trx, technicianId);
    const next = {
      sold_by_technician_id: technicianId || null,
      sold_by_source: technicianId ? 'office' : 'cleared',
      sold_by_lead_id: null,
      sold_by_set_by: actorId || null,
      sold_by_set_at: now(),
    };
    await trx('estimates').where({ id: estimateId }).update(next);
    await recordAuditEvent({
      actor_type: 'admin',
      actor_id: actorId || null,
      action: 'estimate.sold_by_set',
      resource_type: 'estimate',
      resource_id: estimateId,
      metadata: {
        previous_technician_id: estimate.sold_by_technician_id || null,
        previous_source: estimate.sold_by_source || null,
        technician_id: next.sold_by_technician_id,
        source: next.sold_by_source,
      },
      critical: true,
      trx,
    });
    return next;
  });
}

// Active W-2 technicians an admin can pick from.
async function listSellerCandidates(database = db) {
  return database('technicians').where({ active: true, employment_type: 'w2' }).orderBy('name').select('id', 'name');
}

function buildSoldByEntry(estimate, { names, leads, slotLabels }) {
  const techId = estimate.sold_by_technician_id || null;
  const lead = estimate.sold_by_lead_id ? leads.get(String(estimate.sold_by_lead_id)) : null;
  const check = lead?.gps_check && typeof lead.gps_check === 'object' ? lead.gps_check : null;
  const printMeta = estimate.sold_by_source === 'print' && lead ? extractPrintSlotFromLead(lead) : null;
  return {
    technicianId: techId,
    name: techId ? names.get(String(techId)) || null : null,
    source: estimate.sold_by_source || null,
    leadId: estimate.sold_by_lead_id || null,
    gpsDistanceM: knownMeters(check?.distance_m),
    flaggedAt: lead?.created_at || null,
    ...(printMeta ? {
      printSlot: printMeta.slotCode,
      printSlotLabel: slotLabels.get(printMeta.slotCode) || printMeta.slotCode,
      printSource: printMeta.sourceLabel,
    } : {}),
  };
}

// The soldBy block for the admin estimate list: one batched read for the page of estimates.
// Returns null when the gate is off. Map of estimate id -> block.
async function loadSoldByForList(database, estimates) {
  if (!soldByLive()) return null;
  const rows = estimates.filter((e) => e.sold_by_source);
  const techIds = [...new Set(rows.map((e) => e.sold_by_technician_id).filter(Boolean))];
  const leadIds = [...new Set(rows.map((e) => e.sold_by_lead_id).filter(Boolean))];
  const names = new Map();
  if (techIds.length) {
    for (const t of await database('technicians').whereIn('id', techIds).select('id', 'name')) names.set(String(t.id), t.name);
  }
  const leads = new Map();
  if (leadIds.length) {
    for (const l of await database('leads').whereIn('id', leadIds).select('id', 'created_at', 'gps_check', 'extracted_data')) {
      leads.set(String(l.id), l);
    }
  }
  const slotLabels = new Map();
  if (rows.some((e) => e.sold_by_source === 'print')) {
    for (const s of await database('print_tech_slots').select('slot_code', 'label')) {
      slotLabels.set(s.slot_code, s.label);
    }
  }
  const out = new Map();
  for (const e of estimates) out.set(e.id, buildSoldByEntry(e, { names, leads, slotLabels }));
  return out;
}

// A distance the check measured, or null when it did not (null must not read as 0 m).
function knownMeters(value) {
  if (value === null || value === undefined || value === '') return null;
  const meters = Number(value);
  return Number.isFinite(meters) ? meters : null;
}

// Spread into a list row: {} with the gate off.
function soldByRowFields(soldByById, estimateId) {
  return soldByById ? { soldBy: soldByById.get(estimateId) } : {};
}

module.exports = {
  LOCKED_MESSAGE,
  soldByLive,
  autoFillSoldBy,
  autoFillSoldByEstimateId,
  autoFillSoldByBestEffort,
  creditCreator,
  setEstimateSoldBy,
  listSellerCandidates,
  loadSoldByForList,
  soldByRowFields,
};
