'use strict';

// The one-time station setup of the yearly termite bait plan (plan 'annual_monitoring'), owner 2026-12-26: it bills
// together with the first year's fee, once per accepted estimate, at the price the estimate stored. A takeover home's
// setup is waived and bills nothing.
// It rides an acceptance invoice that already bills the first year, else the bill of the first performed termite visit
// (queued on scheduled_services.pending_setup_fee, the claim the completion mint already bills; the office gets it when
// the visit bills nothing). A Station Setup line the office booked itself already bills it.
// GATE_TERMITE_SETUP_WITH_FIRST_YEAR (default off) stops all new setup charges at once; setups already billed keep their records.

const { recurringServiceKey } = require('./estimates/recurring-service-key');
const { authoritativeMappedTermiteEnvelope, pricedTermiteProgram } = require('./estimate-termite-program-rows');

const TERMITE_KEY = 'termite_bait';
// The catalog's own "Termite Installation Setup" service, which staff can book instead of the quoted setup line.
const SETUP_SERVICE_KEY = 'termite_installation_setup';
const TERMITE_SETUP_LINE = 'Termite Station Setup — one-time setup fee';
// The same fee on an invoice line, also as staff type it by hand or copy it from the quote ("Station Setup"). A plain
// "one-time setup fee" is it only on a termite visit; the WaveGuard fee and the rodent "Bait Station Setup" never are.
const SETUP_LINE_RE = /^(?!.*(?:waveguard|rodent)|\s*bait station)(?:\s*station setup\b|.*termite (?:bait )?(?:station|installation) setup)/i;
const PLAIN_SETUP_LINE_RE = /^(?!.*(?:waveguard|rodent)|\s*bait station).*one-time setup fee/i;
// Money that was never collected: the setup is still owed. A refunded one stays settled.
const UNCOLLECTED = new Set(['void', 'cancelled', 'canceled']);

const CANCELLED = ['cancelled', 'canceled'];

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

// The setup an acceptance invoice must bill: its first application covers the termite first year, and the office neither
// booked nor billed the setup before the customer accepted. `firstVisits` are the visits this acceptance takes over. One held
// slot bills only its own program, so a pest slot leaves the setup to the termite visit. The caller holds the estimate row, so a staff booking waits.
async function setupForAcceptInvoice(trx, { estimate, rowAmounts, recurringServices, heldVisit = null, treatAsOneTime = false, firstVisits = [] }) {
  if (treatAsOneTime) return 0;
  const billed = list(rowAmounts).filter((row) => Number(row?.amount) > 0);
  const services = list(recurringServices);
  const covered = heldVisit?.serviceKey
    ? heldVisit.serviceKey === TERMITE_KEY
    : (billed.length ? billed.some(isTermiteRow) : services.length === 1 && isTermiteRow(services[0]));
  const amount = covered ? besideNoRodentSetup(frozenTermiteStationSetup(estimate.estimate_data), estimate.estimate_data) : 0;
  return amount > 0 && !(await setupAlreadyTaken(trx, estimate, { firstVisitIds: list(firstVisits).map((row) => row?.id) })) ? amount : 0;
}

const setupInvoiceLine = (amount) => (amount > 0 ? [{ description: TERMITE_SETUP_LINE, quantity: 1, unit_price: amount }] : []);

// An invoice-mode acceptance draft with the setup on it.
const addSetupToDraft = (draft, amount) => (amount > 0 ? {
  ...draft, amount: Math.round((draft.amount + amount) * 100) / 100, title: `${draft.title} + station setup`,
  lineItems: [...draft.lineItems, ...setupInvoiceLine(amount)],
} : draft);

const isTermiteSetupLine = (line) => /^termite station setup\b/i.test(String(line?.description || '').trim());
const carriesOtherSetupLine = (invoice) => list(parseJson(invoice?.line_items, []))
  .some((line) => /^\s*(?:bait station setup|waveguard|.*\brodent\b)/i.test(line?.description || ''));
const carriesTermiteSetupLine = (invoice) => list(parseJson(invoice?.line_items, [])).some(isTermiteSetupLine);

// The series roots of the estimate's yearly termite visits: `live`, and `all` with the cancelled ones, which may hold a paid
// setup bill. A visit counts by its own link or its root's.
async function termiteRoots(conn, { estimateId, customerId }) {
  const { authoritativeServiceKey } = require('./secure-appointment-plans');
  const visits = await conn('scheduled_services as s').leftJoin('scheduled_services as root', 'root.id', 's.recurring_parent_id')
    .where({ 's.customer_id': customerId, 's.is_recurring': true })
    .where((q) => q.where('s.source_estimate_id', estimateId).orWhere('root.source_estimate_id', estimateId))
    .orderBy('s.scheduled_date').select('s.id', 's.status', 's.recurring_parent_id', 's.service_type', 's.service_id');
  const [live, all] = [new Set(), new Set()];
  for (const visit of visits) {
    if ((await authoritativeServiceKey(conn, visit)) !== TERMITE_KEY) continue;
    all.add(visit.recurring_parent_id || visit.id);
    if (!CANCELLED.includes(visit.status)) live.add(visit.recurring_parent_id || visit.id);
  }
  return { live: [...live], all: [...all] };
}

// Only an invoice that carries the setup line gets its claim.
async function recordSetupOnAcceptInvoice(trx, invoice, { estimateId, customerId, amount }) {
  if (!(amount > 0) || !carriesTermiteSetupLine(invoice)) return;
  const { live: [rootId] } = await termiteRoots(trx, { estimateId, customerId });
  await require('./secure-appointment-plans').recordSetupFeeClaimForInvoice(trx, {
    invoiceId: invoice.id, anchorId: rootId || null, amount, estimateId,
  });
}

// A setup claim that is this setup's (the estimate's own setup amount, on its termite series or on no series yet),
// marked `termite` with its estimate and its termite series: a live one, else a cancelled one (a void then hands the setup to
// the office). With none ever booked there is no install to owe it; one booked later works that out. Any other claim comes back as is.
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
  const { live, all } = anchor ? { live: [claim.scheduled_service_id], all: [] } : await termiteRoots(conn, { estimateId, customerId: estimate.customer_id });
  return { ...claim, termite: true, estimate: { ...estimate, id: estimateId }, estimate_id: estimateId, scheduled_service_id: [...live, ...all, null][0] };
}

// A claim is this setup's when it sits on the termite series for the whole amount, or on the estimate with the setup's own line (or, on an
// invoice staff reworded before any visit existed, its exact amount, unless the invoice names another setup fee).
async function setupClaimed(conn, { estimateId, rootIds, amount, exceptInvoiceId = null }) {
  const claims = await conn('setup_fee_claims as c').join('invoices as i', 'i.id', 'c.invoice_id')
    .where((q) => q.where('c.estimate_id', estimateId).orWhereIn('c.scheduled_service_id', rootIds))
    .select('c.scheduled_service_id', 'c.amount', 'c.invoice_id', 'i.status', 'i.line_items');
  return claims.some((claim) => !UNCOLLECTED.has(lower(claim.status)) && String(claim.invoice_id) !== String(exceptInvoiceId)
    && ((rootIds.some((id) => String(id) === String(claim.scheduled_service_id)) && toCents(claim.amount) >= toCents(amount))
      || carriesTermiteSetupLine(claim)
      || (!claim.scheduled_service_id && toCents(claim.amount) === toCents(amount) && !carriesOtherSetupLine(claim))));
}

// An inspection, a declined or an unfinished visit installed nothing.
const performed = (row) => row.status === 'completed'
  && !require('./visit-outcomes').NON_CHARGEABLE_CLOSEOUT_OUTCOMES.includes(parseJson(row.structured_notes, {}).visitOutcome);

// Where this estimate's setup can be booked or billed: every visit of its termite series (a replaced one and a cancelled visit
// too, since what was billed there still counts) and every other visit booked from it, with the closeout outcome. Every check
// below reads this one list.
async function setupVisits(conn, { estimateId, customerId, rootId = null }) {
  const { authoritativeServiceKey } = require('./secure-appointment-plans');
  const { live, all } = await termiteRoots(conn, { estimateId, customerId });
  const rootIds = [...new Set([rootId, ...all].filter(Boolean))];
  const rows = await conn('scheduled_services as s').leftJoin('service_records as r', 'r.scheduled_service_id', 's.id')
    .where((q) => q.whereIn('s.id', rootIds).orWhereIn('s.recurring_parent_id', rootIds).orWhere('s.source_estimate_id', estimateId))
    .orderBy('s.scheduled_date').select('s.id', 's.status', 's.service_type', 's.service_id', 's.is_recurring', 's.is_callback', 's.recurring_parent_id',
      's.estimated_price', 'r.structured_notes');
  for (const row of rows) row.key = await authoritativeServiceKey(conn, row);
  return { estimateId, customerId, rootIds, liveRootIds: live, all: rows, termite: rows.filter((row) => row.key === TERMITE_KEY) };
}

// The office booked the Station Setup line itself: a one-time termite add-on, or its own one-time termite visit.
// `ownIds` are termite visits known to be the first year itself: only their extra lines can be the setup.
async function setupBookedAsLine(conn, visits, ownIds = []) {
  const own = (row) => ownIds.some((id) => String(id) === String(row.id));
  // An extra visit added under the yearly series is a booster, not the setup. A booking on a visit that ended without the work (cancelled, skipped, declined, unfinished) bills nothing.
  const counted = visits.all.filter((row) => own(row) || (row.status === 'completed' ? performed(row) : !['skipped', 'no_show', ...CANCELLED].includes(row.status)));
  if (counted.some((row) => !(own(row) && row.key === TERMITE_KEY) && Number(row.estimated_price) > 0 && isSetupVisit(row))) return true;
  return (await setupAddOns(conn, counted.map((row) => row.id))).length > 0;
}

// A visit that is the setup itself.
const isSetupVisit = (row) => row.key === SETUP_SERVICE_KEY || (row.key === TERMITE_KEY && !row.is_recurring && !row.recurring_parent_id);

// The installation setup is a one-time line even when its booking left the pattern empty.
const isSetupAddOn = (key, pattern) => key === SETUP_SERVICE_KEY || (key === TERMITE_KEY && pattern === 'one_time');

async function setupAddOns(conn, visitIds) {
  const addons = await conn('scheduled_service_addons as a').leftJoin('services as c', 'c.id', 'a.service_id')
    .whereIn('a.scheduled_service_id', visitIds).where('a.estimated_price', '>', 0)
    .select('a.scheduled_service_id', 'a.service_name', 'a.service_key_snapshot', 'a.recurring_pattern', 'c.service_key');
  return addons.filter((a) => isSetupAddOn(recurringServiceKey({ service: a.service_key || a.service_key_snapshot, name: a.service_name }), a.recurring_pattern));
}

// The live invoices of those visits that carry a setup line, with its cents, also when their claim record was never written.
// A setup the office booked goes on the bill under the name it was booked with, on a visit of any service. An invoice on no
// visit counts when its note names the estimate, as the office's own invoice form writes it.
async function setupInvoices(conn, visits, exceptInvoiceId = null) {
  const ids = visits.all.map((row) => row.id);
  const booked = [...(await setupAddOns(conn, ids)).map((row) => [row.scheduled_service_id, row.service_name]),
    ...visits.all.filter(isSetupVisit).map((row) => [row.id, row.service_type])].map(([id, name]) => `${id} ${lower(name).trim()}`);
  const termite = visits.all.filter((row) => row.key === TERMITE_KEY || isSetupVisit(row)).map((row) => row.id);
  const isSetupLine = (description, visitId) => SETUP_LINE_RE.test(description) || booked.includes(`${visitId} ${lower(description).trim()}`)
    || (termite.includes(visitId) && PLAIN_SETUP_LINE_RE.test(description));
  const invoices = await conn('invoices as i').leftJoin('service_records as r', 'r.id', 'i.service_record_id')
    .where((q) => q.whereIn('i.scheduled_service_id', ids).orWhereIn('r.scheduled_service_id', ids)
      .orWhere((note) => note.where('i.customer_id', visits.customerId).where('i.notes', 'ilike', `%accepted estimate #${visits.estimateId}%`)))
    .whereNotIn('i.status', [...UNCOLLECTED]).select('i.id', 'i.line_items', conn.raw('COALESCE(i.scheduled_service_id, r.scheduled_service_id) as visit_id'));
  return invoices.filter((invoice) => String(invoice.id) !== String(exceptInvoiceId)).map((invoice) => ({
    id: invoice.id, lines: list(parseJson(invoice.line_items, [])).filter((line) => isSetupLine(line?.description || '', invoice.visit_id)),
  })).filter((invoice) => invoice.lines.length).map(({ id, lines }) => (
    { id, cents: lines.reduce((sum, line) => sum + (toCents(line.amount ?? line.unit_price) || 0), 0) }));
}

// What they bill together. null = no setup line at all; a $0 (waived) or part-billed one is a number, and the office settles
// the rest.
async function setupCentsInvoiced(conn, visits, exceptInvoiceId = null) {
  const invoices = await setupInvoices(conn, visits, exceptInvoiceId);
  return invoices.length ? invoices.reduce((sum, invoice) => sum + invoice.cents, 0) : null;
}

// The setup needs no bill from this series: an earlier performed visit was the install (whatever happened to its setup
// is the office's to settle), a booked line bills it, or the office holds it. A booster or a callback is not the install.
async function setupSettledOnSeries(conn, visits, visitId) {
  if (visits.termite.some((row) => String(row.id) !== String(visitId) && row.is_recurring && !row.is_callback && performed(row))) return true;
  if (await setupBookedAsLine(conn, visits, [visitId])) return true;
  const { officeParkedSetupFeeSeries } = require('./setup-fee-obligation');
  return Boolean(await officeParkedSetupFeeSeries(conn, visits.termite.map((row) => row.id)));
}

// { rootId, estimateId, amount, forOffice } when completing this visit owes the setup, else null. forOffice: an invoice
// already carries part of it. Reads throw: the caller retries the closeout and never bills the first year without it.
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
  const visits = await setupVisits(conn, { estimateId, customerId: visit.customer_id, rootId });
  if (await setupClaimed(conn, { estimateId, rootIds: visits.rootIds, amount })) return null;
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

// The fee stamped on the visit's series once its setup is queued: `fee` is signed (negative = a closeout holds it).
async function setupFeeToClaim(database, visit) {
  await queueSetupForVisit(database, visit);
  const row = await database('scheduled_services').where({ id: visit.recurring_parent_id || visit.id }).first('pending_setup_fee', 'updated_at');
  const fee = Number(row?.pending_setup_fee) || null;
  return { ...row, fee, identity: fee ? await claimedFeeIdentity(database, visit) : null };
}

// What the bill and claim record say of a claimed fee. Named apart, the setup never settles another fee (WaveGuard's).
async function claimedFeeIdentity(conn, visit) {
  const root = await rootWithQueuedSetup(conn, visit);
  return root
    ? { description: TERMITE_SETUP_LINE, estimateId: visit.source_estimate_id || root.source_estimate_id }
    : { description: 'One-time setup fee', estimateId: visit.source_estimate_id };
}

// Takes back a setup an earlier closeout queued, or claimed and died with (idle past the lease, its bill not made): it is
// worked out again at the visit, from the bills as they are now. A claimed one whose bill was made is settled on that bill.
// Any other fee stays.
async function withdrawQueuedSetup(trx, visit) {
  const root = await rootWithQueuedSetup(trx, visit);
  if (!root) return;
  if (Number(root.pending_setup_fee) < 0) {
    const estimateId = visit.source_estimate_id || root.source_estimate_id;
    const amount = Math.abs(Number(root.pending_setup_fee));
    const visits = await setupVisits(trx, { estimateId, customerId: visit.customer_id, rootId: root.id });
    const bill = (await setupInvoices(trx, visits)).find((invoice) => invoice.cents >= toCents(amount));
    const idle = Date.now() - new Date(root.updated_at).getTime() > require('./completion-attempts').STALE_SIDE_EFFECTS_MS;
    if (!bill && !idle) return;
    if (bill) await require('./secure-appointment-plans').recordSetupFeeClaimForInvoice(trx, { invoiceId: bill.id, anchorId: root.id, amount, estimateId });
  }
  await trx('scheduled_services').where({ id: root.id }).update({ pending_setup_fee: null, updated_at: new Date() });
}

// The bills an office handoff subtracts from what is left to collect. {} for any other fee.
async function officeHandoffEvidence(conn, { termite, estimate_id: estimateId, estimate, scheduled_service_id: rootId }) {
  if (!termite) return {};
  const visits = await setupVisits(conn, { estimateId, customerId: estimate.customer_id, rootId });
  return { knownCharges: (await setupInvoices(conn, visits)).map(({ id, cents }) => ({ invoiceId: String(id), cents })) };
}

// Queues the setup on the series root when this visit owes it. The root is locked first, so a second closeout of the
// series reads the claim the first one wrote. With the gate off it only takes back what was queued.
async function queueSetupForVisit(database, visit) {
  const live = require('../config/feature-gates').termiteSetupWithFirstYearLive();
  const found = await rootWithQueuedSetup(database, visit) || (live && await setupOwedAtVisit(database, visit));
  if (!found) return null;
  return database.transaction(async (trx) => {
    // The lock an office invoice for this estimate takes (invoice.js acquireInvoiceCreateLocks), before any row lock as there.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`unminted_setup_fee_manual_billing:${visit.source_estimate_id || found.estimateId || found.source_estimate_id}`]);
    await trx('scheduled_services').where({ id: visit.recurring_parent_id || visit.id }).forUpdate().first('id');
    await withdrawQueuedSetup(trx, visit);
    const owed = live ? await setupOwedAtVisit(trx, visit) : null;
    if (!owed) return null;
    await trx('scheduled_services').where({ id: owed.rootId }).whereNull('pending_setup_fee')
      .update({ pending_setup_fee: owed.amount, updated_at: new Date() });
    if (owed.forOffice) {
      await require('./setup-fee-obligation').parkSetupFeeStampForOffice(trx, {
        parentId: owed.rootId, rawAmount: owed.amount, customerId: visit.customer_id, estimateId: owed.estimateId,
        origin: 'an invoice already bills part of the termite station setup', alertContext: { visitId: visit.id }, visit,
        ...(await officeHandoffEvidence(trx, { termite: true, estimate_id: owed.estimateId, estimate: visit, scheduled_service_id: owed.rootId })),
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

// The quote page's pricing beside what is already booked: a first visit of another service leaves the setup to termite's,
// and before acceptance a setup the office booked or billed is not billed again.
async function pricingBesideAppointment(conn, estimate, bundle, { serviceKey, visitId }) {
  if (!bundle) return bundle;
  const { termiteStationSetupFee: setup, ...rest } = bundle;
  const billed = setup && (!serviceKey || serviceKey === TERMITE_KEY) && (estimate.status === 'accepted' || !(await setupAlreadyTaken(conn, estimate, { firstVisitIds: [visitId] })));
  return { ...rest, ...(serviceKey ? { bookedFirstService: serviceKey } : {}), ...(billed ? { termiteStationSetupFee: setup } : {}) };
}

// Whether the estimate's setup is already on a bill or an appointment, or with the office, whatever the gate says now. A
// restored invoice asks about everything but itself and the series its own claim is on, whose records its caller settles.
async function setupAlreadyTaken(conn, estimate, { exceptInvoiceId = null, exceptRootId = null, firstVisitIds = [] } = {}) {
  const amount = disclosedSetup(estimate?.estimate_data);
  if (!(amount > 0) || !estimate.customer_id) return false;
  const estimateId = estimate.id;
  const visits = await setupVisits(conn, { estimateId, customerId: estimate.customer_id, rootId: exceptRootId });
  if (await setupClaimed(conn, { estimateId, rootIds: visits.rootIds, amount, exceptInvoiceId })) return true;
  const others = (ids) => ids.filter((id) => String(id) !== String(exceptRootId));
  // Queued or being billed right now by a closeout.
  for (const id of others(visits.liveRootIds)) if (await rootWithQueuedSetup(conn, { id, source_estimate_id: estimateId })) return true;
  // Handed to the office, which bills it by invoice or decided not to.
  if (await require('./setup-fee-obligation').officeParkedSetupFeeSeries(conn, others(visits.rootIds))) return true;
  return (await setupBookedAsLine(conn, visits, firstVisitIds)) || (await setupCentsInvoiced(conn, visits, exceptInvoiceId)) > 0;
}

// The paid setups among the lines a save posts, told by the same key-or-name rule as the stored ones (setupAddOns).
const setupLinesPosted = (lines) => list(lines).filter((line) => Number(line.price) > 0
  && isSetupAddOn(recurringServiceKey({ service: line.serviceKey, name: line.serviceName }), line.recurringPattern)).length;

const refuseSetup = (message) => Object.assign(new Error(message), { status: 409, statusCode: 409, code: 'TERMITE_SETUP_ALREADY_BILLED', isOperational: true });

// Refuses a save that puts `count` paid setups of this estimate on a visit when that is more than one, or when the setup is
// already billed or booked. The series roots are locked here, so a closeout queueing the setup waits.
async function assertSetupsAllowed(trx, estimate, count) {
  if (!count) return;
  if (count > 1) throw refuseSetup('The termite station setup is on this visit more than once. Keep one and save again.');
  if (!estimate.customer_id) return;
  const roots = await termiteRoots(trx, { estimateId: estimate.id, customerId: estimate.customer_id });
  await trx('scheduled_services').whereIn('id', roots.all).orderBy('id').forUpdate().select('id');
  if (await setupAlreadyTaken(trx, estimate)) throw refuseSetup('The termite station setup from this estimate is already billed or booked. Remove that line and save again.');
}

const isPaidSetupVisit = async (conn, row) => Number(row.estimated_price) > 0
  && isSetupVisit({ ...row, key: await require('./secure-appointment-plans').authoritativeServiceKey(conn, row) });

// A staff booking from an estimate (a form opened before the customer accepted still offers the setup). The caller holds the
// estimate row. A lead's estimate has no customer yet: the booking's own is used.
async function assertSetupNotTaken(trx, estimate, pricing, { isRecurring, customerId, serviceId, serviceType }) {
  if (!(disclosedSetup(estimate?.estimate_data) > 0)) return;
  const primary = await isPaidSetupVisit(trx, { service_id: serviceId, service_type: serviceType, is_recurring: isRecurring, estimated_price: pricing.finalPrice });
  await assertSetupsAllowed(trx, { ...estimate, customer_id: estimate.customer_id || customerId }, Number(primary) + setupLinesPosted(pricing.addonLines));
}

// An edit that adds a paid setup to a visit, as a line or as the visit's own service, or puts a price on a free one. What the
// visit already has stays. `lines` = the add-ons the edit posts, null when it leaves them alone.
async function assertEditAddsNoTakenSetup(trx, visitId, { updates, lines }) {
  const visit = await trx('scheduled_services as s').leftJoin('scheduled_services as root', 'root.id', 's.recurring_parent_id')
    .where('s.id', visitId).first('s.service_id', 's.service_type', 's.is_recurring', 's.recurring_parent_id', 's.estimated_price', 's.source_estimate_id', 'root.source_estimate_id as root_estimate_id');
  const estimateId = visit?.source_estimate_id || visit?.root_estimate_id;
  if (!estimateId) return;
  const had = (await setupAddOns(trx, [visitId])).length;
  const before = had + Number(await isPaidSetupVisit(trx, visit));
  const after = (lines ? setupLinesPosted(lines) : had) + Number(await isPaidSetupVisit(trx, { ...visit, ...updates }));
  if (after <= before) return;
  const estimate = await trx('estimates').where({ id: estimateId }).first('id', 'customer_id', 'estimate_data');
  if (disclosedSetup(estimate?.estimate_data) > 0) await assertSetupsAllowed(trx, estimate, after);
}

// The booking window's lines, without a Station Setup already billed or booked.
async function withoutBilledSetupLine(conn, estimate, lines) {
  if (!(await setupAlreadyTaken(conn, estimate))) return lines;
  return lines.filter((line) => !(line.source === 'one_time' && line.serviceKey === TERMITE_KEY));
}

// Whether the office must bill a voided setup: the install is done, no visit is left, or the gate is off. Not when the
// next termite visit, or a line the office booked, bills it.
async function voidedSetupNeedsOffice(conn, { estimate, scheduled_service_id: rootId }) {
  const visits = await setupVisits(conn, { estimateId: estimate.id, customerId: estimate.customer_id, rootId });
  if (await setupBookedAsLine(conn, visits)) return false;
  const next = visits.termite.find((row) => row.is_recurring && !['completed', 'skipped', 'no_show', ...CANCELLED].includes(row.status));
  return !next || !(await setupOwedAtVisit(conn, await conn('scheduled_services').where({ id: next.id }).first()));
}

// Whether something other than this invoice now bills the setup of its claim. The series are locked, so a closeout waits.
async function setupBilledElsewhere(conn, { estimate, scheduled_service_id: rootId }, invoiceId) {
  const roots = await termiteRoots(conn, { estimateId: estimate.id, customerId: estimate.customer_id });
  await conn('scheduled_services').whereIn('id', roots.all).orderBy('id').forUpdate().select('id');
  return setupAlreadyTaken(conn, estimate, { exceptInvoiceId: invoiceId, exceptRootId: rootId });
}

module.exports = {
  frozenTermiteStationSetup, setupForAcceptInvoice, setupInvoiceLine, addSetupToDraft,
  recordSetupOnAcceptInvoice, setupOwedAtVisit, queueSetupForVisit, withoutBilledSetupLine,
  termiteSetupClaim, voidedSetupNeedsOffice, setupBilledElsewhere, withSetupPreview,
  assertSetupNotTaken, assertEditAddsNoTakenSetup, setupFeeToClaim, officeHandoffEvidence, setupForCombinedInvoice, pricingBesideAppointment,
};
