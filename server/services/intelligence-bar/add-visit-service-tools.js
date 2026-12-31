/**
 * Intelligence Bar: add a priced service to a visit that is already booked
 * server/services/intelligence-bar/add-visit-service-tools.js
 *
 * Owner ruling 2026-12-30 (queue 157): "Yes, the ask bar should be able to add a price service to a book visit."
 * add_visit_service posts the body the Schedule screen's Edit appointment posts when a line is added there, through that
 * save itself (admin-schedule.js updateVisitDetails), and shows the total that screen's own preview answers
 * (previewVisitDetails). There is no second price path here: this file reads, words the card and pins it.
 *
 * It raises what the visit will bill. It sends, charges and invoices nothing. Always a confirm card (write-gates.js
 * two-step), admin only, never owner-direct, dark behind GATE_IB_ADD_VISIT_SERVICE.
 *
 *   unconfirmed -> a PREVIEW with the old and new total; nothing is written. `_version` pins all the card judged.
 *   confirmed   -> re-plans and refuses with preview_changed on any difference, saves once (the save compares the visit's
 *                  row version, every line on it, who it bills, billing type and total again under its own locks), then
 *                  reads the visit back.
 *
 * The new line is one-time, so a plan's later visits never copy it: only the visit on the card changes.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { dateOnly } = require('../visit-groups');
const { resolveBillingLane } = require('../billing-lane');
const { isAlwaysFreeServiceType } = require('../no-cost-visit-types');
const { isPackageFollowUpServiceKey } = require('../package-followup-booking');
const { BILLING_ONLY_KEYS } = require('../job-card');
const Profiles = require('../service-completion-profiles');
const Refill = require('../misting-refill');
const { isAreaAddOnCatalogKey } = require('../pricing-engine/constants');
const { ibAddVisitServiceLive } = require('../../config/feature-gates');
const { findEarlierBills, earlierBillLines, earlierBillsPin } = require('./earlier-bills');
const { deriveLegacyPrimarySubmission, deriveLegacyAddonSubmission } = require('../../../shared/legacy-visit-money-submission.cjs');

const MAX_PRICE = 10000;
const LIVE_STATUSES = new Set(['pending', 'confirmed', 'en_route', 'on_site', 'in_progress']);
const LIVE_TRACK_STATES = new Set(['scheduled', 'en_route', 'on_property']);
const NO_MESSAGE = 'Nothing is sent, charged or billed now.';

const ADD_VISIT_SERVICE_TOOLS = [{
  name: 'add_visit_service',
  description: `Add ONE priced one-time service to ONE visit that is already booked, so the same visit does and bills both ("add a wasp nest removal for $95 to Friday's pest visit", "put a flea treatment on her next visit"). The first call returns a PREVIEW with the visit's old and new total and changes nothing; the operator approves on the confirmation card.
Pass the appointment_id from a schedule lookup, and the service by service_id or by its exact catalog name. If it isn't clear which visit or which service, ask. Never pick one.
Price: pass price ONLY when the operator said it. Left out, a service with a fixed catalog price uses that price; any other service is refused with price_needed, so ask the operator for the price. NEVER estimate or suggest a price yourself.
On a repeating plan only this one visit changes; later visits keep their price.
Refused: a finished or cancelled visit, one that already has an invoice, a payment or prepaid cover, a visit with no price or a free one, a customer on monthly membership or annual prepay, a payer on NET terms, and a service already on the visit. Those are done on the Schedule screen.`,
  input_schema: {
    type: 'object',
    properties: {
      appointment_id: { type: 'string', format: 'uuid', description: 'The id of the booked visit, from a schedule lookup' },
      service_id: { type: 'string', format: 'uuid', description: 'The catalog service id, when known' },
      service_name: { type: 'string', description: 'The exact catalog name of the service, when the id is not known' },
      price: { type: 'number', description: 'The price in dollars the operator gave for this service, above 0. Leave it out when the operator gave none.' },
    },
    required: ['appointment_id'],
  },
  _sideEffects: true,
}];

const refuse = (error, code, extra = {}) => ({ error, code, ...extra });
const onSchedule = (why, code) => refuse(`${why} Use Edit appointment on the Schedule screen. Nothing was changed.`, code);
const toCents = (value) => (value == null || value === '' ? null : Math.round(Number(value) * 100));
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
const text = (value) => String(value || '').trim();
const personName = (c) => [c.first_name, c.last_name].map(text).filter(Boolean).join(' ') || 'This customer';

function readPrice(raw) {
  if (raw === undefined) return { cents: null };
  const price = typeof raw === 'number' ? raw : NaN;
  if (!Number.isFinite(price) || price <= 0) return refuse('Give the price of the service in dollars, above $0.', 'invalid_input');
  if (Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) return refuse('Give the price in whole cents.', 'invalid_input');
  if (price > MAX_PRICE) return refuse('That price is above $10,000. Check the amount.', 'invalid_input');
  return { cents: Math.round(price * 100) };
}

function readInput(input) {
  const id = text(input.appointment_id).toLowerCase();
  if (!UUID_RE.test(id)) return refuse('Look the visit up first (appointment_id).', 'invalid_input');
  const serviceId = text(input.service_id).toLowerCase();
  if (serviceId && !UUID_RE.test(serviceId)) return refuse('service_id must be a catalog service id.', 'invalid_input');
  const serviceName = text(input.service_name);
  if (!serviceId && !serviceName) return refuse('Which service should be added?', 'invalid_input');
  const price = readPrice(input.price);
  return price.error ? price : { id, serviceId, serviceName, givenCents: price.cents };
}

const activeServices = (conn) => conn('services').where({ is_active: true }).whereRaw('COALESCE(is_archived, false) = false')
  .select('id', 'service_key', 'name', 'billing_type', 'pricing_type', 'base_price', 'category');

// Without the services retired for new sales, unless this customer is still on that plan (the Schedule save's own rule).
async function sellable(rows, customerId) {
  const retired = await require('../service-library').retiredServicesNotHeldBy({ customerId, serviceIds: rows.map((r) => r.id) });
  return rows.filter((r) => !retired.some((gone) => gone.service_key === r.service_key));
}

// One active catalog service: by id, or by its whole name. A near name is offered, never picked.
async function findService({ serviceId, serviceName }, customerId) {
  const active = () => activeServices(db).orderBy('name');
  const rows = await sellable(await (serviceId ? active().where({ id: serviceId }) : active().whereRaw('LOWER(TRIM(name)) = ?', [serviceName.toLowerCase()])), customerId);
  if (rows.length === 1) return { service: rows[0] };
  if (rows.length > 1) return refuse(`The catalog has ${rows.length} services named "${serviceName}". Pass the service_id. Nothing was changed.`, 'service_unclear');
  if (serviceId) return refuse('That service is not sold any more or is not in the catalog. Nothing was changed.', 'service_not_found');
  const near = await sellable(await active().where('name', 'ilike', `%${serviceName.replace(/[\\%_]/g, '\\$&')}%`).limit(6), customerId);
  return refuse(`No catalog service is named exactly "${serviceName}".${near.length ? ` Close names: ${near.map((r) => r.name).join(', ')}. Ask which one.` : ''} Nothing was changed.`, 'service_not_found');
}

// A one-time service only. The operator's price, else its fixed catalog price. Anything else is asked for, and so is a service
// that booking prices by the home: its catalog price is a placeholder.
function priceOf(service, givenCents) {
  if (isAlwaysFreeServiceType(service.name)) return refuse(`${service.name} is always free, so it can't be added at a price. Nothing was changed.`, 'service_free');
  if (isAreaAddOnCatalogKey(service.service_key)) return onSchedule(`${service.name} is priced by its estimate.`, 'service_priced_elsewhere');
  if (service.billing_type !== 'one_time') return onSchedule(`${service.name} is a plan service, and this adds one-time services only.`, 'plan_service');
  // A plan can have its own setup fee waiting, which the visit bills by itself when it is finished.
  if (/(^|_)setup$/.test(service.service_key)) return onSchedule(`${service.name} is a setup fee, which a plan can bill on its own.`, 'service_priced_elsewhere');
  // These need more than a line: a second treatment booked with them, a check of the job they ride on, or a report of their own.
  if ([isPackageFollowUpServiceKey(service.service_key), BILLING_ONLY_KEYS.has(service.service_key), service.ownReport, service.followUp, Refill.isRefillKey(service.service_key) && !Refill.refillLive(), service.category === 'inspection'].some(Boolean)) return refuse(`${service.name} can't be added as one line: it comes with a second visit, a report or another job. Book it on its own from the Schedule screen. Nothing was changed.`, 'service_booked_on_its_own');
  const setPrice = [service.pricing_type === 'fixed', !require('../../routes/admin-schedule').bookingLineIsServerPriced(service), Number(service.base_price) > 0].every(Boolean);
  const catalogCents = setPrice ? toCents(service.base_price) : null;
  if (givenCents == null && catalogCents == null) return refuse(`${service.name} has no set price. Ask the operator what to charge for it. Nothing was changed.`, 'price_needed');
  return { cents: givenCents ?? catalogCents, given: givenCents != null, catalogCents };
}

// Postgres' own row version, as the Schedule save compares it: any write to the row changes it.
const rowVersion = (conn) => conn.raw("(xmin::text || ':' || ctid::text) as row_version");

const savedHome = (conn, row) => conn('customer_properties').where({ id: row.property_id || null }).first('address_line1', 'address_line2', 'city');

async function loadVisit(id) {
  const row = await db('scheduled_services').where({ id }).first('scheduled_services.*', rowVersion(db));
  if (!row) return null;
  const [customer, addons, property] = await Promise.all([
    db('customers').where({ id: row.customer_id }).whereNull('deleted_at').first(),
    db('scheduled_service_addons').where({ scheduled_service_id: id }).orderBy('created_at').orderBy('id').select('scheduled_service_addons.*', rowVersion(db)),
    savedHome(db, row),
  ]);
  return customer ? { row, customer, addons, property } : null;
}

// Two or more services sold together on the visit's accepted estimate: slot-reservation.js keeps them as this line of the notes.
const soldTogether = (row) => /^Accepted service mix: (.+ \+ .+?)\.?$/m.exec(row.notes || '')?.[1].slice(0, 300) || null;
// A one-time visit whose price can cover more than the service on it: its estimate sold several, or its notes no longer say.
const maybeBundle = (row) => !ofPlan(row) && Boolean(soldTogether(row) || (row.source_estimate_id && !/^Accepted service mix: [^+]+$/m.test(row.notes || '')));
const ofPlan = (row) => Boolean(row.is_recurring || row.recurring_parent_id);

// Not a visit that can still take a service: finished, called off, or free.
function visitRefusal(row) {
  const status = text(row.status).toLowerCase();
  if (status === 'completed') return refuse('That visit is finished. Draft an invoice for the extra service instead (create_invoice). Nothing was changed.', 'visit_finished');
  if (!LIVE_STATUSES.has(status)) return refuse(`That visit is ${status.replace(/_/g, ' ') || 'not open'}, so nothing can be added to it. Book a new visit from the Schedule screen. Nothing was changed.`, 'visit_not_open');
  if (!LIVE_TRACK_STATES.has(row.track_state || 'scheduled')) return refuse(`The visit tracker shows ${String(row.track_state).replace(/_/g, ' ')}, so nothing can be added to it. Check the visit on Dispatch. Nothing was changed.`, 'visit_not_open');
  if (row.held_at || require('../scheduling/self-serve-notice').awaitingCustomerPick(row)) return refuse('That visit has no booked time yet: it is on hold, or the customer is still picking one. Book it first on the Schedule screen. Nothing was changed.', 'visit_not_open');
  if (row.is_callback || isAlwaysFreeServiceType(row.service_type)) return onSchedule('That is a free type of visit, so it would not be billed.', 'visit_free');
  // Its frozen price, less every line on this visit, is what the plan's later visits are priced from.
  if (require('../nest-addon').pricesThePlan(row)) return onSchedule("This visit sets the price of the plan's later visits, so a service added here would change them too. Add it to a later visit instead.", 'visit_prices_the_plan');
  // One price for all of them, and only the first is on the visit by its catalog id.
  if (maybeBundle(row)) return onSchedule(`That visit's price can already cover several services from its estimate${soldTogether(row) ? `: ${soldTogether(row)}` : ''}.`, 'visit_sold_as_bundle');
  if (!(Number(row.estimated_price) > 0)) return onSchedule('That visit has no price of its own, so there is no old total to add to.', 'visit_unpriced');
  return null;
}

// The Schedule save's own readers for money already held on the visit, asked before the card is shown. The save asks again
// under its locks.
async function moneyRefusal(row, newTotal) {
  const Schedule = require('../../routes/admin-schedule');
  const covered = await Schedule.findBillingCoveredVisits(db, [{ ...row, _proposedPrice: newTotal }], { liveInvoice: true });
  const reason = [...covered.values()][0] || await db.transaction((trx) => Schedule.findEstimateScopedCommitment(trx, row.source_estimate_id));
  if (reason) return refuse(`That visit is ${reason}, so its price can't change from here. Void or release that from the customer's page, or draft a separate invoice for the extra service. Nothing was changed.`, 'visit_money_committed');
  if (await Schedule.findCompletingCardRequestVisitId(db, [row.id])) return refuse('The customer is confirming a card for this visit right now. Try again in a moment. Nothing was changed.', 'visit_busy');
  const { findActiveCompletionVisits } = require('../staged-service-completion');
  if ((await findActiveCompletionVisits(db, [row.id])).size) return refuse('That visit is being completed right now. Check it on Dispatch. Nothing was changed.', 'visit_completing');
  return null;
}

// Finishing the visit has to make one plain bill, by the completion's own rules (closeout-bill-preview.js, read only): not one
// that reuses an earlier invoice, waits for the office, carries a plan's setup fee too, or cannot be told beforehand.
async function billRefusal(row, conn = db) {
  const profile = await Profiles.resolveCompletionProfileForScheduledService(row, conn, { strict: true });
  if (profile?.requiresProject) return onSchedule('That visit is finished and billed from its own report, so an added service could miss the bill.', 'visit_billed_by_report');
  const bill = await require('../closeout-bill-preview').previewCloseoutBill(row.id, { database: conn });
  if (bill.existing_invoice) return onSchedule('That visit is already on an invoice.', 'visit_money_committed');
  const { rides_on_this_invoice: riding, never_invoiced: owed } = bill.setup_fee || {};
  if (riding || owed) return onSchedule('A setup fee is waiting to be billed with that visit.', 'setup_fee_waiting');
  if (bill.will_invoice !== true) return onSchedule('Finishing that visit may not make a bill on its own, so the added service could go unbilled.', 'bill_uncertain');
  return null;
}

// Who this visit bills, and the billing types whose visits carry no price of their own.
async function readBilling(customer, row, conn = db) {
  const lane = resolveBillingLane(customer).mode;
  if (lane === 'monthly_membership') return onSchedule(`${personName(customer)} is billed by monthly membership, so the dues cover the plan visits.`, 'membership_lane');
  const { refreshableTermsForCustomer } = require('../annual-prepay-renewals');
  if (lane === 'annual_prepay' || (await refreshableTermsForCustomer(customer.id, conn)).length) return onSchedule(`${personName(customer)} has an annual prepay plan.`, 'annual_prepay_customer');
  const Payer = require('../payer');
  const payer = await Payer.resolveForInvoice({ database: conn, customerId: customer.id, customer, scheduledServiceId: row.id, throwOnError: true });
  if (!payer.payerId) return { lane, payer: null };
  const name = text(payer.snapshot?.display_name) || text(payer.snapshot?.company_name) || 'a payer with no name on file';
  if (Payer.isNetPaymentTerm(payer.paymentTerms)) return onSchedule(`${name} pays this customer's bills on ${payer.paymentTerms.replace('net', 'NET ')} terms, which can join a payer statement.`, 'payer_on_statement');
  return { lane, payer: { id: payer.payerId, name, terms: payer.paymentTerms } };
}

// Every line already on the visit, posted back the way the edit screen posts an untouched one (the save rewrites them all),
// then the new one.
const keptLine = (a) => ({
  id: a.id, serviceId: a.service_id || null, serviceKey: a.service_key_snapshot || undefined, serviceName: a.service_name,
  estimatedDuration: a.estimated_duration_minutes ?? null,
  recurringPattern: a.recurring_pattern || null, recurringIntervalDays: a.recurring_interval_days ?? null, recurringNth: a.recurring_nth ?? null,
  recurringWeekday: a.recurring_weekday ?? null, skipWeekends: a.skip_weekends, weekendShift: a.weekend_shift,
  ...deriveLegacyAddonSubmission({ basePrice: a.base_price, netPrice: a.estimated_price, discountType: a.discount_type, discountAmount: a.discount_amount, discountId: a.discount_id, discountName: a.discount_name }),
});
function bodyFor({ row, addons }, service, cents) {
  const priced = addons.map((a) => ({ basePrice: a.base_price, estimatedPrice: a.estimated_price }));
  return {
    primaryLinePrice: deriveLegacyPrimarySubmission({ primaryLinePrice: row.primary_line_price, estimatedPrice: row.estimated_price, addons: priced }),
    addons: [...addons.map(keptLine), {
      serviceId: service.id, serviceKey: service.service_key, serviceName: service.name, basePrice: cents / 100,
      estimatedDuration: null, recurringPattern: 'one_time', // minutes here would come off the main service's on the next edit
    }],
  };
}

// The total the edit screen shows for this body. Refused unless the new line, less the visit's own discount on it, is all
// that moves it, and every line already there keeps its price and discount.
// A stored total that never matched its lines rises by some other amount, so it is refused here too.
async function totalFor(visit, body, cents) {
  const reply = await require('../../routes/admin-schedule').previewVisitDetails({ id: visit.row.id, body });
  if (reply.status !== 200) return refuse(`The Schedule screen refuses this: ${reply.json?.error || 'no reason given'} Nothing was changed.`, reply.json?.code || 'schedule_refused');
  const { total, addons = [], legacyGrossUnknown, appointmentDiscountDollars, primaryLineDiscountDollars } = reply.json;
  const { row } = visit;
  // The save looks up an old line without a catalog id again by its key or name, which can change whether it repeats.
  const kept = visit.addons.every((a) => a.service_id && addons.some((line) => line.submittedAddonId === a.id && toCents(line.price) === toCents(a.estimated_price)))
    && (toCents(primaryLineDiscountDollars) || 0) === (toCents(row.line_discount_dollars) || 0);
  const added = addons.at(-1);
  const rise = toCents(total) - toCents(row.estimated_price);
  const moreDiscount = (toCents(appointmentDiscountDollars) || 0) - (toCents(row.discount_dollars) || 0);
  // What more comes off is the visit's own percentage of the new price, or an old discount was worked out anew.
  const ownShare = Number(row.discount_type === 'percentage') * cents * Number(row.discount_amount) / 100;
  const sound = [
    kept, addons.length === visit.addons.length + 1, !legacyGrossUnknown, !addons.some((line) => line.legacyGrossUnknown),
    !added?.submittedAddonId, toCents(added?.price) === cents, [0, Math.floor(ownShare), Math.ceil(ownShare)].includes(moreDiscount), rise > 0, rise === cents - moreDiscount,
  ].every(Boolean);
  if (!sound) return onSchedule('Adding this service would also change another price or discount on the visit.', 'other_prices_move');
  return { newCents: toCents(total), rise, lineName: added.serviceName };
}

// The main service by its catalog key too, which the completion's own reader finds for a visit saved under an older name.
async function alreadyOn({ row, addons }, service) {
  const main = await Profiles.resolveCompletionProfileForScheduledService(row, db, { strict: true });
  const same = (line, name) => String(line.service_id || '') === String(service.id) || line.service_key_snapshot === service.service_key || text(name).toLowerCase() === text(service.name).toLowerCase();
  return main?.serviceKey === service.service_key || same(row, row.service_type) || addons.some((a) => same(a, a.service_name));
}

// The visit's own address, else the saved home it is booked for, else the customer's.
function visitAddress({ row, customer, property }) {
  const own = row.service_address_line1 ? [row.service_address_line1, row.service_address_line2, row.service_address_city] : null;
  const home = property?.address_line1 ? property : customer;
  return (own || [home.address_line1, home.address_line2, home.city]).map(text).filter(Boolean).join(', ');
}

// The same service on another of this customer's visits, as the main service or a line: the card names it, since both would bill.
async function ownVisits(row, service, conn = db) {
  const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
  const { etDateString } = require('../../utils/datetime-et');
  const sameAs = (name) => (q) => q.where({ service_id: service.id }).orWhere({ service_key_snapshot: service.service_key }).orWhereRaw("regexp_replace(LOWER(TRIM(??)), ' service$', '') = regexp_replace(?, ' service$', '')", [name, text(service.name).toLowerCase()]); // older visits leave out the last word
  const rows = await conn('scheduled_services').where({ customer_id: row.customer_id }).whereNot({ id: row.id })
    .where((q) => q.where(sameAs('service_type')).orWhereIn('id', conn('scheduled_service_addons').where(sameAs('service_name')).select('scheduled_service_id')))
    .modify((q) => require('../visit-hold').excludeHeld(q, 'scheduled_services')).whereNotIn('status', [...TERMINAL_ROW_STATUSES, 'rescheduled']).where('scheduled_date', '>=', etDateString()).orderBy('scheduled_date').orderBy('id').limit(3).select('id', 'scheduled_date');
  return rows.map((r) => `${dateOnly(r.scheduled_date)}`);
}

async function buildPlan(input) {
  const read = readInput(input);
  if (read.error) return read;
  const visit = await loadVisit(read.id);
  if (!visit) return refuse('That visit was not found. Nothing was changed.', 'visit_not_found');
  const { row, customer } = visit;
  const stopped = visitRefusal(row);
  if (stopped) return stopped;
  const found = await findService(read, customer.id);
  if (found.error) return found;
  const { service } = found;
  if (await alreadyOn(visit, service)) return onSchedule(`${service.name} is already on that visit.`, 'service_already_on_visit');
  const own = await Profiles.resolveCompletionProfileForScheduledService({ service_id: service.id }, db, { strict: true });
  const price = priceOf({ ...service, ownReport: Boolean(own?.requiresProject), followUp: (own?.followupPolicy || 'none') !== 'none' }, read.givenCents);
  if (price.error) return price;
  const perk = await require('./tools').memberOneOffDiscount({ customer, catalogRow: service, listPrice: price.cents / 100 });
  if (perk && !price.given) return refuse(`${service.name} is ${dollars(price.cents)} in the catalog, and this customer gets a discount on one-time services (${perk.row.name}). Ask the operator what to charge. Nothing was changed.`, 'price_needed');
  const billing = await readBilling(customer, row);
  if (billing.error) return billing;
  return pricedPlan({ visit, service, price, billing, perk });
}

const lineVersions = (addons) => addons.map((a) => `${a.id}=${a.row_version}`).sort().join();

async function pricedPlan({ visit, service, price, billing, perk }) {
  const { row, customer, addons } = visit;
  const body = bodyFor(visit, service, price.cents);
  const total = await totalFor(visit, body, price.cents);
  if (total.error) return total;
  const newTotal = total.newCents / 100;
  const held = await moneyRefusal(row, newTotal);
  if (held) return held;
  const bills = await findEarlierBills(db, { customer, payerId: billing.payer?.id || null, scheduledServiceId: row.id });
  const unsure = await billRefusal(row);
  if (unsure) return unsure;
  const preview = {
    preview: true,
    appointment_id: String(row.id),
    customer_id: String(customer.id),
    customer_name: personName(customer),
    visit: { date: dateOnly(row.scheduled_date), start: row.window_start ? String(row.window_start).slice(0, 5) : null, address: visitAddress(visit), services: [row.service_type, ...addons.map((a) => a.service_name)].map(text).filter(Boolean) },
    sold_together: soldTogether(row),
    added_service: total.lineName, // the name the save stores, which a misting refill makes from its solution
    added_price: dollars(price.cents),
    price_source: price.given ? 'request' : 'catalog',
    catalog_price: price.catalogCents == null ? null : dollars(price.catalogCents),
    member_discount: perk ? perk.row.name : null,
    old_total: dollars(toCents(row.estimated_price)),
    new_total: dollars(total.newCents),
    total_goes_up_by: dollars(total.rise),
    one_of_a_plan: ofPlan(row),
    under_way: !['pending', 'confirmed'].includes(text(row.status).toLowerCase()) || !['scheduled', null, undefined].includes(row.track_state),
    billed_to: billing.payer?.name || null,
    also_booked: await ownVisits(row, service),
    earlier_bills: earlierBillLines(bills).map((line) => line.text),
    customer_message: NO_MESSAGE,
  };
  const saved = { serviceId: String(service.id), service: JSON.stringify(service), address: visitAddress(visit), cents: price.cents, perk: perk ? String(perk.row.id) : null, customerId: String(customer.id), payer: billing.payer, lines: lineVersions(addons), bills: earlierBillsPin(bills), booked: preview.also_booked.join(), body: { ...body, expectedTotal: newTotal }, rowVersion: row.row_version, approved: { addonCount: addons.length, billingLane: billing.lane, refreshablePrepayTerm: false } };
  const pins = { preview, saved, addons };
  return { ...preview, _version: crypto.createHash('sha256').update(JSON.stringify(pins)).digest('hex'), _save: saved };
}

// Where the price came from. One that is not the catalog's was passed in by the model, so the card asks for a look at it.
function priceWords(p) {
  if (p.price_source === 'catalog' || p.catalog_price === p.added_price) return 'the catalog price';
  return `check this price: ${p.catalog_price ? `the catalog price is ${p.catalog_price}` : 'the catalog has no set price for it'}`;
}

function cardLines(p) {
  const v = p.visit;
  const line = (kind, words) => ({ kind, text: words });
  const discounted = p.total_goes_up_by !== p.added_price;
  return [
    line('customer', `Visit: ${p.customer_name}, ${v.date}${v.start ? ` at ${v.start}` : ''}, ${v.address}`),
    line('operational', `Already on it: ${v.services.join(', ')}`),
    ...(p.sold_together ? [line('billing', `Its accepted estimate sold: ${p.sold_together}. Check ${p.added_service} is not one of these.`)] : []),
    line('billing', `Add ${p.added_service} for ${p.added_price} (${priceWords(p)})`),
    ...(p.member_discount && !discounted ? [line('billing', `This customer gets a discount on one-time services (${p.member_discount}). It is not taken off here, so check the price allows for it.`)] : []),
    line('billing', `Visit total: ${p.old_total} → ${p.new_total}, before any tax`),
    ...(discounted ? [line('billing', `The visit's own discount applies to it too, so the total goes up by ${p.total_goes_up_by}.`)] : []),
    ...(p.billed_to ? [line('billing', `This visit bills ${p.billed_to}, not the customer.`)] : []),
    ...(p.one_of_a_plan ? [line('operational', 'This visit is part of a repeating plan. Only this one visit changes; later visits keep their services and price.')] : []),
    ...(p.under_way ? [line('operational', 'A technician is on the way or on site. The new total applies when they finish the visit.')] : []),
    ...(p.also_booked.length ? [line('billing', `Check it is not booked twice: ${p.added_service} is also booked on ${p.also_booked.join(', ')}.`)] : []),
    ...p.earlier_bills.map((words) => line('billing', words)),
    line('operational', 'The visit keeps its date, time and technician. Its time on the schedule does not get longer.'),
    line('operational', NO_MESSAGE),
  ];
}

const changedSince = (why = 'The visit, its price or its bills changed after the card was shown.') => refuse(`${why} Nothing was changed. Ask again for a fresh card.`, 'preview_changed', { preview_changed: true });

// What the save left on the visit: the new total and exactly one line of the added service.
async function readBack(plan) {
  const visit = await loadVisit(plan.appointment_id);
  const added = (visit?.addons || []).filter((a) => String(a.service_id) === plan._save.serviceId);
  const [line] = added;
  return { saved: added.length === 1 && toCents(line.estimated_price) === plan._save.cents && line.recurring_pattern === 'one_time' && dollars(toCents(visit.row.estimated_price)) === plan.new_total, untouched: Boolean(visit) && added.length === 0 };
}

const refusedBySave = (error, code) => refuse(`Nothing was changed: ${error || 'the Schedule screen refused it.'}`, code || 'schedule_refused');

// Run by the save inside its transaction, with the customer and the visit locked: every line already on the visit, the
// catalog service, the address, who the visit bills on what terms, and that it makes one plain bill, the member discount, the earlier bills and the
// same service on other visits are still what the card showed. A line edited in place changes neither the visit nor the count.
async function recheckApproved(trx, { id, approved }) {
  const drifted = () => Object.assign(new Error('The visit changed after the card was shown.'), { statusCode: 409, isOperational: true, code: 'VISIT_CHANGED_RETRY' });
  const lines = await trx('scheduled_service_addons').where({ scheduled_service_id: id }).orderBy('id').forUpdate().select('id', rowVersion(trx));
  if (lineVersions(lines) !== approved.lines) throw drifted();
  const service = await activeServices(trx).where({ id: approved.serviceId }).forShare().first();
  if (JSON.stringify(service) !== approved.service) throw drifted();
  const row = await trx('scheduled_services').where({ id }).first();
  const customer = await trx('customers').where({ id: approved.customerId }).first();
  const property = await savedHome(trx, row).forShare();
  if (visitAddress({ row, customer, property }) !== approved.address) throw drifted();
  const payerIds = [...new Set([row.payer_id, customer.payer_id].filter(Boolean).map(String))].sort();
  if (payerIds.length) await trx('payers').whereIn('id', payerIds).orderBy('id').forShare().select('id');
  const billing = await readBilling(customer, row, trx);
  if (billing.error || JSON.stringify(billing.payer) !== JSON.stringify(approved.payer)) throw drifted();
  if (await billRefusal(row, trx)) throw drifted();
  const perk = await require('./tools').memberOneOffDiscount({ customer, catalogRow: service, listPrice: approved.cents / 100, conn: trx });
  if ((perk ? String(perk.row.id) : null) !== approved.perk) throw drifted();
  const bills = await findEarlierBills(trx, { customer, payerId: billing.payer?.id || null, scheduledServiceId: id });
  if (JSON.stringify(earlierBillsPin(bills)) !== JSON.stringify(approved.bills)) throw drifted();
  if ((await ownVisits(row, service, trx)).join() !== approved.booked) throw drifted();
}

// The Schedule screen's save, once. A refusal is an answer; any other failure can come after its commit, so the visit is read back.
async function save(plan, actionContext) {
  try {
    const { status, json } = await require('../../routes/admin-schedule').updateVisitDetails({
      id: plan.appointment_id, body: plan._save.body, actor: { technicianId: actionContext.technicianId || null },
      approvedVisitVersion: plan._save.rowVersion, approvedRepriceState: { ...plan._save.approved, recheck: (trx) => recheckApproved(trx, { id: plan.appointment_id, approved: plan._save }) },
    });
    return status >= 400 && status < 500 ? { refusal: refusedBySave(json.error, json.code) } : { answered: true, warnings: (json.warnings || []).filter((w) => typeof w === 'string') };
  } catch (err) {
    if (err.code === 'VISIT_CHANGED_RETRY') return { refusal: changedSince() };
    if (err.statusCode < 500) return { refusal: refusedBySave(err.message, err.code) };
    logger.error(`[intelligence-bar:add-visit-service] save threw (${err.code || err.name})`);
    return { answered: false };
  }
}

async function commit(input, actionContext) {
  const pinned = input._verified_add_visit_service_version;
  if (!pinned) return refuse('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refuse(plan.error, plan.code, { preview_changed: true });
  if (plan._version !== pinned) return changedSince();
  const { refusal, answered, warnings = [] } = await save(plan, actionContext);
  if (refusal) return refusal;
  const now = await readBack(plan).catch(() => ({}));
  if (now.saved) return { success: true, appointment_id: plan.appointment_id, customer_name: plan.customer_name, old_total: plan.old_total, new_total: plan.new_total, note: `${plan.added_service} was added. The visit total is now ${plan.new_total}. ${[NO_MESSAGE, ...warnings].join(' ')}` };
  if (now.untouched && !answered) return refuse('The save failed, so nothing was changed. Try again.', 'save_failed');
  return { outcome_unknown: true, code: 'execution_interrupted', error: 'The service may or may not have been added. Check the visit on the Schedule screen before trying again.' };
}

async function executeAddVisitServiceTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'add_visit_service') return { error: `Unknown tool: ${toolName}` };
  if (actionContext?.isAdmin === false || (input.confirmed === true && actionContext?.isAdmin !== true)) return refuse('Adding a service from the bar needs an office login.', 'permission_denied');
  if (!ibAddVisitServiceLive()) return refuse('Adding a service to a visit from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    if (input.confirmed === true) return await commit(input, actionContext);
    const { _save, ...shown } = await buildPlan(input); // the save's own data stays here: Confirm plans it again
    return shown;
  } catch (err) {
    logger.error(`[intelligence-bar:add-visit-service] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? refuse('The visit could not be checked, so nothing was changed.', 'add_visit_service_failed')
      : { error: 'Could not prepare this. Try again.' };
  }
}

module.exports = { ADD_VISIT_SERVICE_TOOLS, executeAddVisitServiceTool, cardLines };
