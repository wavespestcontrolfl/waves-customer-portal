'use strict';

// The one-time station setup of the yearly termite bait plan (plan 'annual_monitoring'), owner 2026-12-26: it bills
// together with the first year's fee, once per accepted estimate, at the price the estimate stored. A takeover home's
// setup is waived and bills nothing.
//
// Where it bills:
//  - an acceptance invoice that already bills the first year carries it as its own line (setupForAcceptInvoice);
//  - otherwise the first performed termite visit does. Visits reach an estimate through many writers, so the fee is
//    queued when that visit is completed (queueSetupForVisit): it lands on scheduled_services.pending_setup_fee, the
//    claim the completion mint already bills, or hands to the office when the visit bills nothing;
//  - a combined bill for visits closed out together carries it the same way (setupForCombinedInvoice);
//  - a Station Setup line the office booked with the visit already bills it, so nothing is queued beside it.
// GATE_TERMITE_SETUP_WITH_FIRST_YEAR (default off) stops all new setup charges at once; setups already billed keep their records.

const { recurringServiceKey } = require('./estimates/recurring-service-key');
const { authoritativeMappedTermiteEnvelope, pricedTermiteProgram } = require('./estimate-termite-program-rows');

const TERMITE_KEY = 'termite_bait';
// The catalog's own "Termite Installation Setup" service, which staff can book instead of the quoted setup line.
const SETUP_SERVICE_KEY = 'termite_installation_setup';
const TERMITE_SETUP_LINE = 'Termite Station Setup — one-time setup fee';
// The same fee on an invoice line, also as staff type it by hand. A plain "one-time setup fee" on a termite visit is it
// too; the WaveGuard fee and the rodent "Bait Station Setup" are not.
const SETUP_LINE_RE = /^(?!.*(?:waveguard|rodent)|\s*bait station).*(?:one-time setup fee|termite (?:bait )?(?:station|installation) setup)/i;
// Money that was never collected: the setup is still owed. A refunded one stays settled.
const UNCOLLECTED = new Set(['void', 'cancelled', 'canceled']);

const lower = (value) => String(value || '').toLowerCase();
const list = (value) => (Array.isArray(value) ? value : []);
const toCents = (value) => Math.round(Number(value) * 100);

function parseJson(raw, fallback) {
  if (typeof raw !== 'string') return raw || fallback;
  try { return JSON.parse(raw) || fallback; } catch { return fallback; }
}

function setupRowOf(data) {
  const result = data.result || data;
  if (authoritativeMappedTermiteEnvelope(data)) {
    return list(result.oneTime?.items).find((row) => lower(row?.service) === 'termite_bait_installation' && lower(row?.kind) === 'setup');
  }
  const line = [...list(result.lineItems), ...list(data.engineResult?.lineItems)].find((row) => lower(row?.service) === TERMITE_KEY);
  return lower(line?.installation?.kind) === 'setup' ? { ...line.installation, waived: line.setup?.waived } : null;
}

// The dollars the stored estimate disclosed, or 0. Never a live price.
function disclosedSetup(estimateData) {
  const data = parseJson(estimateData, {});
  if (pricedTermiteProgram(data) !== 'annual_monitoring') return 0;
  const row = setupRowOf(data);
  if (!row || row.waived === true) return 0;
  const amount = Number(row.priceAfterDiscount ?? row.totalAfterDiscount ?? row.price);
  return amount > 0 ? toCents(amount) / 100 : 0;
}

// What to bill: nothing while GATE_TERMITE_SETUP_WITH_FIRST_YEAR is off.
function frozenTermiteStationSetup(estimateData) {
  const amount = disclosedSetup(estimateData);
  return amount > 0 && require('../config/feature-gates').termiteSetupWithFirstYearLive() ? amount : 0;
}

// One bill holds one setup fee: beside a rodent bait setup the termite one waits for its own visit.
function besideNoRodentSetup(amount, estimateData) {
  return amount > 0 && require('./estimate-converter').frozenRodentBaitSetupAmount(parseJson(estimateData, {})) > 0 ? 0 : amount;
}

// The quote page's first-bill row. Set on every read, never taken from a stored bundle: a quote sent before the gate
// changed must still show what acceptance bills today.
function withSetupPreview(bundle, estimateData) {
  const { termiteStationSetupFee: _stored, ...rest } = bundle;
  const amount = besideNoRodentSetup(frozenTermiteStationSetup(estimateData), estimateData);
  if (!(amount > 0)) return rest;
  return { ...rest, termiteStationSetupFee: { service: 'termite_bait_installation', amount, label: 'Termite Station Setup', waivedWithPrepay: false } };
}

const isTermiteRow = (row) => recurringServiceKey({ service: row?.service, name: row?.name }) === TERMITE_KEY;

// The setup an acceptance invoice must bill: its first application covers the termite first year. One held slot bills
// only its own program, so a pest slot leaves the setup to the termite visit. setup_fee_claims holds one fee per
// invoice, so beside a rodent bait setup the termite one also waits for its visit.
function setupForAcceptInvoice({ estimateData, rowAmounts, recurringServices, heldVisit = null, treatAsOneTime = false }) {
  if (treatAsOneTime) return 0;
  const billed = list(rowAmounts).filter((row) => Number(row?.amount) > 0);
  const services = list(recurringServices);
  const covered = heldVisit?.serviceKey
    ? heldVisit.serviceKey === TERMITE_KEY
    : (billed.length ? billed.some(isTermiteRow) : services.length === 1 && isTermiteRow(services[0]));
  return covered ? besideNoRodentSetup(frozenTermiteStationSetup(estimateData), estimateData) : 0;
}

const setupInvoiceLine = (amount) => (amount > 0 ? [{ description: TERMITE_SETUP_LINE, quantity: 1, unit_price: amount }] : []);

const isTermiteSetupLine = (line) => /^termite station setup\b/i.test(String(line?.description || '').trim());
const carriesTermiteSetupLine = (invoice) => list(parseJson(invoice?.line_items, [])).some(isTermiteSetupLine);

// The series roots of the estimate's live or finished yearly termite visits. A visit counts by its own link or its root's.
async function termiteRootIds(conn, { estimateId, customerId }) {
  const { authoritativeServiceKey } = require('./secure-appointment-plans');
  const visits = await conn('scheduled_services as s').leftJoin('scheduled_services as root', 'root.id', 's.recurring_parent_id')
    .where({ 's.customer_id': customerId, 's.is_recurring': true }).whereNotIn('s.status', ['cancelled', 'canceled'])
    .where((q) => q.where('s.source_estimate_id', estimateId).orWhere('root.source_estimate_id', estimateId))
    .orderBy('s.scheduled_date').select('s.id', 's.recurring_parent_id', 's.service_type', 's.service_id');
  const ids = new Set();
  for (const visit of visits) if ((await authoritativeServiceKey(conn, visit)) === TERMITE_KEY) ids.add(visit.recurring_parent_id || visit.id);
  return [...ids];
}

async function recordSetupOnAcceptInvoice(trx, { invoiceId, estimateId, customerId, amount }) {
  if (!(amount > 0)) return;
  const [rootId] = await termiteRootIds(trx, { estimateId, customerId });
  await require('./secure-appointment-plans').recordSetupFeeClaimForInvoice(trx, {
    invoiceId, anchorId: rootId || null, amount, estimateId,
  });
}

// A setup claim that is this setup's (the estimate's own setup amount, on its termite series or on no series yet),
// marked `termite` with its estimate and its termite series, if one is booked by now. Any other claim comes back as is.
async function termiteSetupClaim(conn, claim) {
  if (!claim) return claim;
  const { authoritativeServiceKey } = require('./secure-appointment-plans');
  const anchor = claim.scheduled_service_id
    ? await conn('scheduled_services').where({ id: claim.scheduled_service_id }).first('source_estimate_id', 'service_type', 'service_id') : null;
  if (claim.scheduled_service_id && (!anchor || (await authoritativeServiceKey(conn, anchor)) !== TERMITE_KEY)) return claim;
  const estimateId = claim.estimate_id || anchor?.source_estimate_id;
  if (!estimateId) return claim;
  const estimate = await conn('estimates').where({ id: estimateId }).first('customer_id', 'estimate_data');
  const disclosed = disclosedSetup(estimate?.estimate_data);
  const amount = anchor ? disclosed : besideNoRodentSetup(disclosed, estimate?.estimate_data);
  if (toCents(amount) !== toCents(claim.amount)) return claim; // a recorded claim is never $0
  const [rootId] = anchor ? [claim.scheduled_service_id] : await termiteRootIds(conn, { estimateId, customerId: estimate.customer_id });
  return { ...claim, termite: true, estimate_id: estimateId, scheduled_service_id: rootId || null };
}

// A claim is this setup's when it sits on the termite series for the whole amount, or on the estimate with the setup's own line (or, on an
// invoice staff reworded before any visit existed, its exact amount).
async function setupClaimed(conn, { estimateId, rootIds, amount, exceptInvoiceId = null }) {
  const claims = await conn('setup_fee_claims as c').join('invoices as i', 'i.id', 'c.invoice_id')
    .where((q) => q.where('c.estimate_id', estimateId).orWhereIn('c.scheduled_service_id', rootIds))
    .select('c.scheduled_service_id', 'c.amount', 'c.invoice_id', 'i.status', 'i.line_items');
  return claims.some((claim) => !UNCOLLECTED.has(lower(claim.status)) && String(claim.invoice_id) !== String(exceptInvoiceId)
    && ((rootIds.some((id) => String(id) === String(claim.scheduled_service_id)) && toCents(claim.amount) >= toCents(amount))
      || carriesTermiteSetupLine(claim)
      || (!claim.scheduled_service_id && toCents(claim.amount) === toCents(amount))));
}

// An inspection, a declined or an unfinished visit installed nothing.
const performed = (row) => row.status === 'completed'
  && !require('./visit-outcomes').NON_CHARGEABLE_CLOSEOUT_OUTCOMES.includes(parseJson(row.structured_notes, {}).visitOutcome);

// Every live termite visit of the series, and of the estimate when one is given, with the closeout outcome.
async function termiteVisits(conn, { estimateId = null, rootIds }) {
  const { authoritativeServiceKey } = require('./secure-appointment-plans');
  const rows = await conn('scheduled_services as s').leftJoin('service_records as r', 'r.scheduled_service_id', 's.id')
    .where((q) => {
      q.whereIn('s.id', rootIds).orWhereIn('s.recurring_parent_id', rootIds);
      if (estimateId) q.orWhere('s.source_estimate_id', estimateId);
    })
    .whereNotIn('s.status', ['cancelled', 'canceled'])
    .select('s.id', 's.status', 's.service_type', 's.service_id', 's.is_recurring', 's.is_callback', 's.recurring_parent_id',
      's.estimated_price', 'r.structured_notes');
  for (const row of rows) row.key = await authoritativeServiceKey(conn, row);
  return { all: rows, termite: rows.filter((row) => row.key === TERMITE_KEY) };
}

// The office booked the Station Setup line itself: a one-time termite add-on, or its own one-time termite visit.
async function setupBookedAsLine(conn, visits, visitId) {
  // An extra visit added under the yearly series is a booster, not the setup. A booking on a visit that ended without the work (skipped, declined, unfinished) bills nothing.
  const counted = visits.all.filter((row) => String(row.id) === String(visitId)
    || (row.status === 'completed' ? performed(row) : !['skipped', 'no_show'].includes(row.status)));
  if (counted.some((row) => String(row.id) !== String(visitId) && Number(row.estimated_price) > 0
    && (row.key === SETUP_SERVICE_KEY || (row.key === TERMITE_KEY && !row.is_recurring && !row.recurring_parent_id)))) return true;
  const addons = await conn('scheduled_service_addons as a').leftJoin('services as c', 'c.id', 'a.service_id')
    .whereIn('a.scheduled_service_id', counted.map((row) => row.id)).where('a.estimated_price', '>', 0)
    .select('a.service_name', 'a.service_key_snapshot', 'a.recurring_pattern', 'c.service_key');
  return addons.some((a) => {
    const key = recurringServiceKey({ service: a.service_key || a.service_key_snapshot, name: a.service_name });
    // The installation setup is a one-time line even when its booking left the pattern empty.
    return key === SETUP_SERVICE_KEY || (key === TERMITE_KEY && a.recurring_pattern === 'one_time');
  });
}

// What live invoices of the series already bill for the setup, in cents, also when their claim record was never written.
// null = no setup line at all; a $0 (waived) or part-billed one is a number, and the office settles the rest.
async function setupCentsInvoiced(conn, visits, exceptInvoiceId = null, lineRe = SETUP_LINE_RE) {
  const ids = visits.termite.map((row) => row.id);
  const invoices = await conn('invoices')
    .where((q) => q.whereIn('scheduled_service_id', ids)
      .orWhereIn('service_record_id', conn('service_records').select('id').whereIn('scheduled_service_id', ids)))
    .whereNotIn('status', [...UNCOLLECTED]).select('id', 'line_items');
  const lines = invoices.filter((invoice) => String(invoice.id) !== String(exceptInvoiceId))
    .flatMap((invoice) => list(parseJson(invoice.line_items, [])))
    .filter((line) => lineRe.test(line?.description || ''));
  return lines.length ? lines.reduce((sum, line) => sum + (toCents(line.amount ?? line.unit_price) || 0), 0) : null;
}

// The setup needs no bill from this series: an earlier performed visit was the install (whatever happened to its setup
// is the office's to settle), a booked line bills it, or the office holds it. A booster or a callback is not the install.
async function setupSettledOnSeries(conn, visits, visitId) {
  if (visits.termite.some((row) => String(row.id) !== String(visitId) && row.is_recurring && !row.is_callback && performed(row))) return true;
  if (await setupBookedAsLine(conn, visits, visitId)) return true;
  const { officeParkedSetupFeeSeries } = require('./setup-fee-obligation');
  return Boolean(await officeParkedSetupFeeSeries(conn, visits.termite.map((row) => row.id)));
}

// { rootId, estimateId, amount, forOffice } when completing this visit owes the setup, else null. forOffice: an invoice already
// carries part of it, so the office bills the rest. Read-only. Reads throw: the caller releases
// the closeout for a retry and never bills the first year without it.
async function setupOwedAtVisit(conn, visit) {
  const { authoritativeServiceKey } = require('./secure-appointment-plans');
  if (!visit?.is_recurring || visit.is_callback || (await authoritativeServiceKey(conn, visit)) !== TERMITE_KEY) return null;
  const rootId = visit.recurring_parent_id || visit.id;
  const root = await conn('scheduled_services').where({ id: rootId }).first('source_estimate_id', 'pending_setup_fee');
  const estimateId = visit.source_estimate_id || root?.source_estimate_id;
  if (!estimateId || root.pending_setup_fee != null) return null;
  const estimate = await conn('estimates')
    .where({ id: estimateId, customer_id: visit.customer_id, status: 'accepted' }).first('estimate_data');
  const amount = frozenTermiteStationSetup(estimate?.estimate_data);
  if (!(amount > 0)) return null;
  // Every termite series of the estimate: one replaced by this one may have been installed and billed.
  const rootIds = [...new Set([rootId, ...(await termiteRootIds(conn, { estimateId, customerId: visit.customer_id }))])];
  if (await setupClaimed(conn, { estimateId, rootIds, amount })) return null;
  const visits = await termiteVisits(conn, { estimateId, rootIds });
  if (await setupSettledOnSeries(conn, visits, visit.id)) return null;
  const invoiced = await setupCentsInvoiced(conn, visits);
  return invoiced >= toCents(amount) ? null : { rootId, estimateId, amount, forOffice: invoiced != null };
}

// The series root whose queued (or, negative, claimed by a closeout) fee is this plan's setup, or null for any other fee.
async function rootWithQueuedSetup(conn, visit) {
  const root = await conn('scheduled_services').where({ id: visit.recurring_parent_id || visit.id })
    .first('id', 'source_estimate_id', 'pending_setup_fee', 'updated_at', 'service_type', 'service_id');
  const estimateId = visit.source_estimate_id || root?.source_estimate_id;
  if (!Number(root?.pending_setup_fee) || !estimateId) return null;
  if ((await require('./secure-appointment-plans').authoritativeServiceKey(conn, root)) !== TERMITE_KEY) return null;
  const estimate = await conn('estimates').where({ id: estimateId }).first('estimate_data');
  return toCents(disclosedSetup(estimate?.estimate_data)) === Math.abs(toCents(root.pending_setup_fee)) ? root : null;
}

// The fee stamped on the visit's series, as the completion reads it to bill it, once this visit's setup is queued:
// `fee` is signed (negative = a closeout holds it), `identity` what its bill and claim record say of it.
async function setupFeeToClaim(database, visit) {
  await queueSetupForVisit(database, visit);
  const row = await database('scheduled_services').where({ id: visit.recurring_parent_id || visit.id }).first('pending_setup_fee', 'updated_at');
  const fee = Number(row?.pending_setup_fee) || null;
  return { ...row, fee, identity: fee ? await claimedFeeIdentity(database, visit) : null };
}

// What the completion bill and its claim record say of the fee it claimed. Under its own name the setup never settles
// another fee, such as the WaveGuard one, and its claim names the estimate even when only the series root does.
async function claimedFeeIdentity(conn, visit) {
  const root = await rootWithQueuedSetup(conn, visit);
  return root
    ? { description: TERMITE_SETUP_LINE, estimateId: visit.source_estimate_id || root.source_estimate_id }
    : { description: 'One-time setup fee', estimateId: visit.source_estimate_id };
}

// Takes back a setup an earlier closeout queued, or claimed and died with (idle past the lease, its bill not made). It
// loses nothing, since the setup is worked out again at the visit, from the bills as they are now. Any other fee stays.
async function withdrawQueuedSetup(trx, visit) {
  const root = await rootWithQueuedSetup(trx, visit);
  if (!root) return;
  if (Number(root.pending_setup_fee) < 0) {
    const idle = Date.now() - new Date(root.updated_at).getTime() > require('./completion-attempts').STALE_SIDE_EFFECTS_MS;
    const visits = await termiteVisits(trx, { rootIds: [root.id] });
    // The completion itself settles a claim whose bill was made.
    if (!idle || (await setupCentsInvoiced(trx, visits, null, /one-time setup fee/i)) != null) return;
  }
  await trx('scheduled_services').where({ id: root.id }).update({ pending_setup_fee: null, updated_at: new Date() });
}

// Queues the setup on the series root when this visit owes it. The root is locked first, so a second closeout of the
// series reads the claim the first one wrote. With the gate off it only takes back what was queued.
async function queueSetupForVisit(database, visit) {
  const live = require('../config/feature-gates').termiteSetupWithFirstYearLive();
  if (!(await rootWithQueuedSetup(database, visit)) && !(live && await setupOwedAtVisit(database, visit))) return null;
  return database.transaction(async (trx) => {
    await trx('scheduled_services').where({ id: visit.recurring_parent_id || visit.id }).forUpdate().first('id');
    await withdrawQueuedSetup(trx, visit);
    const owed = live ? await setupOwedAtVisit(trx, visit) : null;
    if (!owed) return null;
    await trx('scheduled_services').where({ id: owed.rootId }).whereNull('pending_setup_fee')
      .update({ pending_setup_fee: owed.amount, updated_at: new Date() });
    if (owed.forOffice) {
      await require('./setup-fee-obligation').parkSetupFeeStampForOffice(trx, {
        parentId: owed.rootId, rawAmount: owed.amount, customerId: visit.customer_id, estimateId: owed.estimateId,
        origin: 'an invoice already bills part of the termite station setup', alertContext: { visitId: visit.id }, visit, setupLineRe: SETUP_LINE_RE,
      });
    }
    return owed;
  });
}

// The setup a combined invoice for visits closed out together must carry, or null. A part-billed one is the office's.
async function setupForCombinedInvoice(trx, members) {
  for (const member of members) {
    if (!(await setupOwedAtVisit(trx, member))) continue;
    await trx('scheduled_services').where({ id: member.recurring_parent_id || member.id }).forUpdate().first('id');
    const owed = await setupOwedAtVisit(trx, member);
    if (owed && !owed.forOffice) return { anchorId: owed.rootId, amount: owed.amount, estimateId: owed.estimateId };
  }
  return null;
}

// The quote page's pricing when the first visit is already booked: it names that visit's service, the only one its bill
// carries. Another service's bill leaves the setup to the termite visit.
function pricingBesideAppointment(bundle, serviceKey) {
  if (!serviceKey || !bundle) return bundle;
  const { termiteStationSetupFee: setup, ...rest } = bundle;
  return { ...rest, bookedFirstService: serviceKey, ...(setup && serviceKey === TERMITE_KEY ? { termiteStationSetupFee: setup } : {}) };
}

// Whether the estimate's setup is already on a bill or an appointment, or with the office, whatever the gate says now.
async function setupAlreadyTaken(conn, estimate) {
  const amount = disclosedSetup(estimate?.estimate_data);
  if (!(amount > 0) || !estimate.customer_id) return false;
  const estimateId = estimate.id;
  const rootIds = await termiteRootIds(conn, { estimateId, customerId: estimate.customer_id });
  if (await setupClaimed(conn, { estimateId, rootIds, amount })) return true;
  // Queued or being billed right now by a closeout.
  for (const id of rootIds) if (await rootWithQueuedSetup(conn, { id, source_estimate_id: estimateId })) return true;
  // Handed to the office, which bills it by invoice or decided not to.
  if (await require('./setup-fee-obligation').officeParkedSetupFeeSeries(conn, rootIds)) return true;
  const visits = await termiteVisits(conn, { estimateId, rootIds });
  return (await setupBookedAsLine(conn, visits, null)) || (await setupCentsInvoiced(conn, visits)) > 0;
}

// Refuses a booking that would bill the estimate's setup again: a form opened before the customer accepted still offers
// it. The caller holds the estimate row, which acceptance writes; the series roots are locked here, so a closeout queueing
// the setup waits. `pricing` is the booking's own priced lines.
async function assertSetupNotTaken(trx, estimate, pricing, { isRecurring }) {
  if (!(disclosedSetup(estimate?.estimate_data) > 0) || !estimate.customer_id) return;
  const primary = pricing.primaryServiceKey;
  const posted = primary === SETUP_SERVICE_KEY || (primary === TERMITE_KEY && !isRecurring)
    || list(pricing.addonLines).some((line) => line.serviceKey === SETUP_SERVICE_KEY || (line.serviceKey === TERMITE_KEY && line.recurringPattern === 'one_time'));
  if (!posted) return;
  const rootIds = await termiteRootIds(trx, { estimateId: estimate.id, customerId: estimate.customer_id });
  await trx('scheduled_services').whereIn('id', rootIds).orderBy('id').forUpdate().select('id');
  if (!(await setupAlreadyTaken(trx, estimate))) return;
  throw Object.assign(new Error('The termite station setup from this estimate is already billed or booked. Remove that line and save again.'),
    { status: 409, statusCode: 409, code: 'TERMITE_SETUP_ALREADY_BILLED', isOperational: true });
}

// The booking window's lines without the Station Setup, once it is already billed or booked.
async function withoutBilledSetupLine(conn, estimate, lines) {
  if (!(await setupAlreadyTaken(conn, estimate))) return lines;
  return lines.filter((line) => !(line.source === 'one_time' && line.serviceKey === TERMITE_KEY));
}

// Whether the office must bill a voided setup. Not when the next termite visit bills it by itself, or a line the office
// booked already does. Everything else is the office's: the install is done, no visit is left, or the gate is off.
async function voidedSetupNeedsOffice(conn, claim) {
  const rootIds = [claim.scheduled_service_id];
  if (await setupBookedAsLine(conn, await termiteVisits(conn, { estimateId: claim.estimate_id, rootIds }), null)) return false;
  const next = await conn('scheduled_services').where((q) => q.whereIn('id', rootIds).orWhereIn('recurring_parent_id', rootIds))
    .where({ is_recurring: true }).whereNotIn('status', ['completed', 'skipped', 'no_show', 'cancelled', 'canceled'])
    .orderBy('scheduled_date').first();
  return !next || !(await setupOwedAtVisit(conn, next));
}

// Whether something other than this invoice now bills the setup of its claim: a line the office booked after the
// invoice was voided, or another live invoice.
async function setupBilledElsewhere(conn, claim, invoiceId) {
  const { estimate_id: estimateId, amount } = claim;
  const rootIds = [claim.scheduled_service_id].filter(Boolean);
  if (await setupClaimed(conn, { estimateId, rootIds, amount, exceptInvoiceId: invoiceId })) return true;
  const visits = await termiteVisits(conn, { estimateId, rootIds });
  return (await setupBookedAsLine(conn, visits, null)) || (await setupCentsInvoiced(conn, visits, invoiceId)) > 0;
}

module.exports = {
  frozenTermiteStationSetup, setupForAcceptInvoice, setupInvoiceLine,
  recordSetupOnAcceptInvoice, setupOwedAtVisit, queueSetupForVisit, withoutBilledSetupLine,
  termiteSetupClaim, voidedSetupNeedsOffice, setupBilledElsewhere, withSetupPreview,
  assertSetupNotTaken, setupFeeToClaim, setupForCombinedInvoice, pricingBesideAppointment,
};
