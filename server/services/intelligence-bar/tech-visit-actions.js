/**
 * Intelligence Bar: a technician cancels or skips a visit, changes its price, or takes a payment (owner 2026-12-30).
 * server/services/intelligence-bar/tech-visit-actions.js
 *
 * Each is a card first, and its tap is the app's own save with the technician's sign-in (tech-app-call.js). Whose visit it is,
 * the fee, the texts, what may be charged and the bell to the admins are all decided there: services/tech-cancel-visit.js,
 * tech-price-changes.js, tech-billing.js.
 */
const db = require('../../models/db');
const { refusal, callApp } = require('./tech-app-call');
const { dateOnlyString } = require('../../utils/date-only');
const { invoiceAmountDue, isInvoiceCollectibleStatus, invoiceHeldForChemicalReview } = require('../invoice-helpers');
const payerLinkage = require('../payer-linkage');
const { resolveInvoiceTermId } = require('../invoice-prepay');
const { technicianCurrentVisitFilter, technicianServicesCustomer, technicianMayChargeCardOnFile } = require('../technician-visit-scope');
const { techBillingLive, techCardOnFileLive, checkoutTenderReceiptLive } = require('../../config/feature-gates');

const VISIT = { type: 'string', format: 'uuid', description: 'Scheduled service ID of their own visit' };

const tools = [{
  name: 'cancel_my_visit',
  description: `Cancel or skip one of the technician's own visits, as Cancel appointment on Schedule does. It returns a PREVIEW first and changes nothing.
Skip is for a visit of a repeating plan: no make-up visit, no text. Cancel is for every other visit. Ask which when it is a plan visit and they did not say.
Pass waive_fee only when they said to waive or to charge the late-cancel fee; this tool asks when one can apply. Pass text_customer false only when they said not to text.
A visit can be linked with others of theirs that day (one stop, like lawn and pest): cancel then asks which, both or only this one. Pass linked_visits only as they said. A skip is for one visit.
Ending a whole plan and a no-show are not done here.
Use for: "cancel the Smith visit tomorrow", "skip her March visit", "cancel it and waive the fee".`,
  input_schema: {
    type: 'object',
    properties: {
      service_id: VISIT,
      action: { type: 'string', enum: ['cancel', 'skip'] },
      waive_fee: { type: 'boolean', description: 'true = waive the late-cancel fee, false = charge it. Only as they said' },
      text_customer: { type: 'boolean', description: 'false = no cancellation text' },
      linked_visits: { type: 'string', enum: ['all', 'only_this_one'], description: 'Cancel only, when the tool asked: all of the linked visits, or this one alone' },
      note: { type: 'string', maxLength: 500, description: "Why, in the technician's own words" },
    },
    required: ['service_id', 'action'],
  },
}, {
  name: 'change_visit_price',
  description: `Change the price of one of the technician's own open visits, as Edit on the visit does. It returns a PREVIEW first and changes nothing.
Only that visit changes, never the rest of a plan. Ask for the new price and the reason when they did not say them. Never work out a price or make up a reason.
Use for: "make this visit 120, it is a small yard", "change the price of the Lee visit to $95".`,
  input_schema: {
    type: 'object',
    properties: {
      service_id: VISIT,
      price: { type: 'number', minimum: 0, description: 'The new price in dollars' },
      reason: { type: 'string', minLength: 3, maxLength: 200, description: "Why, in the technician's own words" },
    },
    required: ['service_id', 'price', 'reason'],
  },
}, {
  name: 'take_visit_payment',
  description: `Record cash or a check the technician was handed for a bill, or charge the customer's saved card for a visit they finished today. It returns a PREVIEW first, and no money moves.
Pass invoice_id from get_customer_billing, or service_id for the bill of that visit. It is always the whole amount owed. Never say a payment was taken before the card is tapped.
A card the customer has in hand is taken with Tap to Pay on the visit, not here.
Use for: "she paid cash", "he gave me check 1042", "charge the card on file".`,
  input_schema: {
    type: 'object',
    properties: {
      invoice_id: { type: 'string', format: 'uuid', description: 'The bill' },
      service_id: { ...VISIT, description: 'The visit whose bill it is' },
      how: { type: 'string', enum: ['cash', 'check', 'saved_card'] },
      check_number: { type: 'string', maxLength: 40 },
      card_last_four: { type: 'string', pattern: '^\\d{4}$', description: 'Which saved card, when there is more than one' },
    },
    required: ['how'],
  },
}];

const OUTDATED = refusal('This card is out of date. Ask again for a new one.', 'preview_changed');
const callerOf = ({ techId }) => ({ techRole: 'technician', technicianId: techId });
const money = (amount) => Number(amount).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const nameOf = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ');

/** Their own open visit, with whose it is and when; undefined when it is not theirs or is over. */
const ownOpenVisit = (who, serviceId) => technicianCurrentVisitFilter(callerOf(who), db('scheduled_services'))
  .join('customers', 'customers.id', 'scheduled_services.customer_id')
  .where('scheduled_services.id', serviceId).whereNot('scheduled_services.status', 'completed')
  .first('scheduled_services.id', 'scheduled_services.status', 'scheduled_services.service_type', 'scheduled_services.scheduled_date',
    'scheduled_services.window_start', 'scheduled_services.estimated_price', 'scheduled_services.is_recurring',
    'scheduled_services.recurring_parent_id', 'scheduled_services.is_callback', 'scheduled_services.followup_included', 'customers.first_name', 'customers.last_name');
const NOT_OPEN = refusal('That is not an open visit of theirs. Look at their route and pick the right stop.', 'not_your_visit');
const visitFacts = (visit) => ({
  name: nameOf(visit), service: visit.service_type, date: dateOnlyString(visit.scheduled_date), start: visit.window_start ? String(visit.window_start).slice(0, 5) : null,
});

// ─── Cancel or skip ─────────────────────────────────────────────

// Rules whose fee is decided only when the cancel is saved, so the choice is still theirs to make (client lib/cardHoldCancel.js).
const FEE_NOT_KNOWN = new Set(['unresolved', 'capture_in_flight']);
const feeCanApply = ({ feeApplies, rule }) => feeApplies === true || (rule?.willCharge === null && FEE_NOT_KNOWN.has(rule.code));

/** What the card says about the fee, or the question to ask first. */
function feeOf(fee, waive) {
  if (!feeCanApply(fee)) return { fee: fee.rule?.willCharge === null ? fee.rule.text : null };
  const amount = fee.feeAmount > 0 ? money(fee.feeAmount) : 'A late-cancel fee';
  if (waive === undefined) return { ask: refusal(`${amount}${fee.feeApplies ? ' will be charged to the saved card as a late-cancel fee' : ' may be charged to the saved card'}. Ask if they want to charge it or waive it.`, 'fee_choice_needed') };
  if (waive) return { fee: 'The late-cancel fee is waived' };
  return { fee: fee.feeApplies ? `${amount} late-cancel fee is charged to the saved card` : 'A late-cancel fee may be charged to the saved card' };
}

/** What the app's own save takes along with this visit, as the card says it: linked visits, unpaid bills, an inspection credit, a make-up visit.
 * Of the linked visits a skip takes only the second one of a package. `listed`: jobs the card already names. A read that fails throws: it never passes for "nothing". */
async function takenAlong(visit, skip, listed = []) {
  const serviceId = visit.id;
  const { applyCallFollowUpCancelFilter, PACKAGE_FOLLOWUP_SOURCE_ACTION } = require('../call-booking-catalog');
  const linked = applyCallFollowUpCancelFilter(db('scheduled_services'), serviceId).whereNotIn('id', listed).orderBy('id').select('id', 'scheduled_date', 'service_type');
  if (skip) linked.where({ source_action: PACKAGE_FOLLOWUP_SOURCE_ACTION });
  const alsoCanceled = await linked;
  const visits = alsoCanceled.map((row) => `Also cancels the linked visit on ${dateOnlyString(row.scheduled_date)}: ${row.service_type}`);
  const [bills, credits] = [[], []];
  for (const id of [serviceId, ...alsoCanceled.map((row) => row.id)]) { // a linked visit's own bill and credit go too
    const voided = await require('../invoice').previewInvoiceVoidForCancelledService(id);
    bills.push(...voided);
    credits.push(...await require('../inspection-credit').previewInspectionCreditReversalForBooking(id, { voidedInvoiceIds: voided.map((bill) => bill.id) }) || []);
  }
  const makeUp = !skip && require('../recurring-series-cancel-reseed').cancelMayReseedPlan(visit);
  return [
    ...visits, ...bills.map((bill) => `Voids the unpaid bill ${bill.invoice_number}`),
    ...credits.filter((credit) => credit.would_reverse).map((credit) => `Takes back the ${money(credit.amount)} inspection credit`),
    ...(makeUp ? ['The plan may add a make-up visit at the end. A skip does not'] : []),
  ];
}

/** The visit as the card shows it (customer, service, day, start time) and its status, in one line to compare. */
const asShown = (visit) => [visit.status, ...Object.values(visitFacts(visit))].join(' | ');

const askWhich = (all) => `Ask which, and name the customer. ${all === 'both' ? 'Both' : 'All'} = the same call with linked_visits "all"; only this one = "only_this_one".`;
/** The jobs linked with this visit that they may cancel with it (the window's own offer): { offer } = all of them go, { stays } =
 * this one alone and what its card says stays, { ask } = the question first. */
async function linkedWith(visit, input, who) {
  const all = input.linked_visits === 'all';
  const offer = input.action === 'skip' ? null : await require('../linked-visits-cancel').cancelOffer(callerOf(who), visit.id);
  if (!offer) return all ? { ask: refusal('No other open job of theirs goes with this visit now. Cancel it alone.', 'not_linked') } : { stays: [] };
  if (all) return { offer };
  const { linkedQuestion, staysLines } = require('./linked-visits-tools');
  const { ask, stays } = await linkedQuestion('cancel', visit.id, { onlyThisOne: input.linked_visits === 'only_this_one', actionContext: { staff: callerOf(who) }, ask: askWhich });
  return ask ? { ask } : { stays: staysLines(stays, 'cancel') };
}

/** The one late-cancel fee of each home, as the app works it out for the job that carries it. { fees } | { ask } | { failed }. */
async function feesOf(offer, waive, signIn) {
  const fees = [];
  const asks = [];
  for (const id of offer.feeVisitIds) {
    const { answer, ...failed } = await callApp('GET', `/api/admin/dispatch/${id}/card-hold`, signIn);
    if (!answer) return { failed };
    const { place } = offer.jobs.find((job) => job.id === id);
    const { fee, ask } = feeOf(answer, waive);
    if (ask) asks.push(`${place ? `${place}: ` : ''}${ask.error}`);
    else if (fee) fees.push(`${fee}${place ? ` (${place})` : ''}`);
  }
  // One answer for every home; the Schedule's window asks each.
  if (asks.length > 1) asks.push('The answer counts for all of them. To waive only one, they cancel on the Schedule.');
  return asks.length ? { ask: refusal(asks.join(' '), 'fee_choice_needed') } : { fees };
}

/** The card for all of the linked jobs: each one, one fee per home, and what goes with any of them. */
async function previewAll(visit, offer, input, who, signIn) {
  const { fees, ask, failed } = await feesOf(offer, input.waive_fee, signIn);
  if (!fees) return ask || failed;
  const listed = offer.jobs.map((job) => job.id);
  const also = new Set();
  for (const id of listed) for (const line of await takenAlong(await ownOpenVisit(who, id), false, listed)) also.add(line);
  const { stamp, feeVisitIds } = offer;
  const jobs = offer.jobs.map(({ service, start, place }) => ({ service, start: start && String(start).slice(0, 5), place }));
  return {
    preview: true, tool: 'cancel_my_visit', skip: false, ...visitFacts(visit), jobs, fee: fees.join('. ') || null, fees, also: [...also], visit_note: input.note, notifies_customer: input.text_customer !== false,
    // The stamp is the window's: these jobs as they stand, and each home's fee. The app checks it again with the jobs locked.
    _version: { serviceId: visit.id, shown: asShown(visit), fees, also: [...also], stamp, feeVisitIds },
    note: 'PREVIEW ONLY: the visits are still on the schedule.',
  };
}

async function previewCancel(input, who, signIn) {
  const visit = await ownOpenVisit(who, input.service_id);
  if (!visit) return NOT_OPEN;
  const skip = input.action === 'skip';
  const { ask: which, offer, stays } = await linkedWith(visit, input, who);
  if (which) return which;
  if (offer) return previewAll(visit, offer, input, who, signIn);
  const { answer, ...failed } = await callApp('GET', `/api/admin/dispatch/${visit.id}/card-hold${skip ? '?skip=1' : ''}`, signIn);
  if (!answer) return failed;
  if (skip && !answer.skip?.eligible) return refusal(answer.skip?.message || 'It could not be checked if this visit can be skipped. Try again.', 'cannot_skip');
  const { fee, ask } = skip ? { fee: null } : feeOf(answer, input.waive_fee);
  if (ask) return ask;
  const also = await takenAlong(visit, skip);
  return {
    preview: true, tool: 'cancel_my_visit', skip, ...visitFacts(visit), fee, also, stays, visit_note: input.note, notifies_customer: !skip && input.text_customer !== false,
    next_visit: skip ? answer.skip.nextVisitDate : null,
    // What the card approves: this visit, at this time, as it stood, with this fee, what goes with it and what stays.
    _version: { serviceId: visit.id, shown: asShown(visit), fee, also, stays },
    note: 'PREVIEW ONLY: the visit is still on the schedule.',
  };
}

/** Between the card and the tap the late-cancel window can start, or a visit or bill be added: what the card did not show is
 * never charged or canceled. */
async function moreThanShown(visit, approved, input, who, signIn) {
  const skip = input.action === 'skip';
  if (JSON.stringify(await takenAlong(visit, skip)) !== JSON.stringify(approved.also)) return OUTDATED;
  if (skip) return null;
  const { stays } = await linkedWith(visit, { action: 'cancel', linked_visits: 'only_this_one' }, who);
  if (String(stays) !== String(approved.stays || [])) return OUTDATED;
  const { answer, ...failed } = await callApp('GET', `/api/admin/dispatch/${approved.serviceId}/card-hold`, signIn);
  if (!answer) return failed;
  return feeOf(answer, input.waive_fee).fee === approved.fee ? null : OUTDATED;
}

// The tap of the card for all of them: read again, and sent only when it is still the card they saw.
async function cancelAll(visit, approved, input, who, signIn) {
  const { offer } = await linkedWith(visit, input, who);
  if (offer?.stamp !== approved.stamp) return OUTDATED;
  const now = await previewAll(visit, offer, input, who, signIn);
  if (now.error && now.code !== 'fee_choice_needed') return now;
  if (now.error || String([now.fees, now.also]) !== String([approved.fees, approved.also])) return OUTDATED;
  const { answer, ...failed } = await callApp('POST', `/api/admin/dispatch/${visit.id}/cancel-together`, signIn, {
    stamp: approved.stamp, notifyCustomer: input.text_customer !== false, waiveFeeFor: input.waive_fee === true ? approved.feeVisitIds : [], notes: input.note || 'Cancelled from Ask Waves',
  });
  if (!answer) return failed;
  const warning = require('./linked-visits-tools').textWarning(answer);
  return { success: true, ...(warning ? { warning } : {}) };
}

async function cancelVisit(input, who, signIn) {
  if (input.confirmed !== true) return previewCancel(input, who, signIn);
  const approved = input._verified_visit;
  const visit = approved?.serviceId && await ownOpenVisit(who, approved.serviceId);
  if (!visit || asShown(visit) !== approved.shown) return OUTDATED;
  if (approved.stamp) return cancelAll(visit, approved, input, who, signIn);
  const skip = input.action === 'skip';
  const changed = await moreThanShown(visit, approved, input, who, signIn);
  if (changed) return changed;
  const { answer, ...failed } = await callApp('PUT', `/api/admin/dispatch/${visit.id}/status`, signIn, {
    status: skip ? 'skipped' : 'cancelled', notes: input.note || `${skip ? 'Skipped' : 'Cancelled'} from Ask Waves`,
    ...(skip ? {} : { scope: 'this_only', notifyCustomer: input.text_customer !== false, waiveCardHoldFee: input.waive_fee === true }),
  });
  if (!answer) return failed;
  // The office's own words for a text that did not go out, may have, or reached only some.
  const warning = require('./tools').cancelTextWarnings(answer, !skip && input.text_customer !== false).join(' ');
  return { success: true, ...(warning ? { warning } : {}) };
}

// ─── Price ──────────────────────────────────────────────────────

async function changePrice(input, who, signIn) {
  if (input.confirmed === true) {
    const approved = input._verified_price;
    if (!approved?.serviceId) return OUTDATED;
    const { answer, ...failed } = await callApp('PUT', `/api/admin/schedule/${approved.serviceId}/price`, signIn, { price: input.price, was: approved.was, reason: input.reason });
    return answer ? { success: true, price: answer.price } : failed;
  }
  const visit = await ownOpenVisit(who, input.service_id);
  if (!visit) return NOT_OPEN;
  const reason = String(input.reason || '').trim();
  if (reason.length < 3) return refusal('Ask why the price changes. The office sees the reason.', 'reason_needed');
  const was = visit.estimated_price == null ? null : Number(visit.estimated_price);
  if (was === input.price) return refusal(`The price is already ${money(was)}.`, 'no_change');
  return {
    preview: true, tool: 'change_visit_price', ...visitFacts(visit), was, price: input.price, reason, plan: Boolean(visit.is_recurring),
    _version: { serviceId: visit.id, was },
    note: 'PREVIEW ONLY: the price did not change.',
  };
}

// ─── Payment ────────────────────────────────────────────────────

const cardName = ({ brand, last_four: last }) => `${String(brand || 'card').replace(/^./, (letter) => letter.toUpperCase())} ending ${last}`;
const ASK_OFFICE = 'Ask the office to take this one.';

/** Whether a payment can be taken on this bill now, a draft too: the visit is done and it is not sent yet. */
const canCollect = (bill) => isInvoiceCollectibleStatus(bill.status) && !invoiceHeldForChemicalReview(bill) && invoiceAmountDue(bill) > 0;

/** The one unpaid bill they mean. A bill someone else pays stays with the office, as on the Billing tab. */
async function billFor({ invoice_id: invoiceId, service_id: serviceId }, who) {
  if (!invoiceId && !serviceId) return { failed: refusal('Ask which bill or visit the payment is for.', 'which_bill') };
  const named = await db('invoices').where(invoiceId ? { id: invoiceId } : { scheduled_service_id: serviceId })
    .select('id', 'customer_id', 'scheduled_service_id', 'annual_prepay_term_id', 'line_items', 'invoice_number', 'status', 'total', 'credit_applied', 'amount_paid', 'scheduled_send_error');
  const customerId = named[0]?.customer_id;
  if (!customerId || !await technicianServicesCustomer(callerOf(who), customerId)) return { failed: refusal('No bill is there for a customer on their route.', 'no_bill') };
  const payer = await payerLinkage.loadLivePayerLinkage(customerId);
  if (payer.failed) return { failed: refusal(`Who pays this bill could not be checked. ${ASK_OFFICE}`, 'payer_unknown') };
  const owed = named.filter((bill) => bill.customer_id === customerId && !payer.payerInvoiceIds.has(bill.id) && canCollect(bill))
    .map((bill) => ({ ...bill, amount_due: invoiceAmountDue(bill) }));
  if (!owed.length) return { failed: refusal(`Nothing they can take a payment for is open there. ${ASK_OFFICE}`, 'nothing_owed') };
  if (owed.length > 1) return { failed: { ...refusal('That visit has more than one open bill. Ask which one.', 'which_bill'), choices: owed.map((bill) => ({ invoice_id: bill.id, number: bill.invoice_number, owed: bill.amount_due })) } };
  const customer = await db('customers').where({ id: customerId }).first('id', 'first_name', 'last_name');
  return { bill: owed[0], customer };
}

async function cardToCharge({ bill, customer }, input, who, signIn) {
  if (!techCardOnFileLive() || !await technicianMayChargeCardOnFile(callerOf(who), bill)) {
    return { failed: refusal(`A saved card can be charged only for their own visit, finished today, with nothing else on the bill. ${ASK_OFFICE}`, 'card_not_allowed') };
  }
  const { answer, ...failed } = await callApp('GET', `/api/admin/customers/${customer.id}/cards`, signIn);
  if (!answer) return { failed };
  const cards = answer.cards.filter((card) => !input.card_last_four || card.last_four === input.card_last_four);
  if (!cards.length) return { failed: refusal('No saved card fits. Offer Tap to Pay on the visit.', 'no_card') };
  if (cards.length > 1) return { failed: { ...refusal('More than one card is saved. Ask which one.', 'which_card'), choices: cards.map(cardName) } };
  const { answer: priced, ...unpriced } = await callApp('POST', `/api/admin/invoices/${bill.id}/charge-card-quote`, signIn, { paymentMethodId: cards[0].id });
  if (!priced) return { failed: unpriced };
  if (!Number.isFinite(priced.quote?.total)) return { failed: refusal('The card total could not be worked out. Try again.', 'no_total') };
  return { card: cards[0], quote: priced.quote };
}

/** Cash and checks need the technician's own Team switch, Can handle billing (services/tech-billing.js). */
async function mayRecord({ techId }) {
  return techBillingLive() && Boolean(await db('technicians').where({ id: techId, can_manage_billing: true }).first('id'));
}

/** A payment recorded by hand can also finish the visit it is for (GATE_INVOICE_ISSUED_CLOSES_VISIT). The app's own rule says when;
 * a check that fails throws, so no card is shown. */
async function visitItFinishes(invoiceId) {
  const invoice = await db('invoices').where({ id: invoiceId }).first();
  const visit = await require('../invoice-issued-closeout').issuedCloseoutTarget(invoice, { trigger: 'paid' });
  return visit && `Also finishes the visit on ${visit.date}, with no report: ${visit.serviceType}`;
}

/** Whether the app sends a receipt for cash or a check: only when no other money is on the bill. */
const receiptGoesOut = async (invoiceId) => checkoutTenderReceiptLive()
  && require('../invoice-manual-payment').checkoutTenderIsSoleMoney(db, await db('invoices').where({ id: invoiceId }).first());

async function previewPayment(input, who, signIn) {
  const saved = input.how === 'saved_card';
  if (!saved && !await mayRecord(who)) return refusal(`The office has not turned on payments for this technician. ${ASK_OFFICE}`, 'not_allowed');
  const { bill, customer, failed } = await billFor(input, who);
  if (failed) return failed;
  if (await resolveInvoiceTermId(bill, db, { strict: true })) return refusal(`This bill pays for a year ahead. ${ASK_OFFICE}`, 'year_ahead');
  const shown = { preview: true, tool: 'take_visit_payment', how: input.how, name: nameOf(customer), number: bill.invoice_number, owed: bill.amount_due, note: 'PREVIEW ONLY: no money moved.' };
  if (!saved) {
    const finishes = await visitItFinishes(bill.id);
    return { ...shown, total: bill.amount_due, finishes, check_number: input.how === 'check' ? input.check_number : undefined, notifies_customer: await receiptGoesOut(bill.id), _version: { invoiceId: bill.id, total: Number(bill.amount_due), finishes } };
  }
  const { card, quote, failed: noCard } = await cardToCharge({ bill, customer }, input, who, signIn);
  if (noCard) return noCard;
  return {
    ...shown, total: quote.total, card_fee: quote.surcharge || 0, credit: quote.projectedCreditApplied || 0, saved_card: cardName(card),
    notifies_customer: quote.coveredByCredit !== true, _version: { invoiceId: bill.id, total: quote.total, paymentMethodId: card.id },
  };
}

async function takePayment(input, who, signIn) {
  if (input.confirmed !== true) return previewPayment(input, who, signIn);
  const approved = input._verified_payment;
  if (!approved?.invoiceId || (input.how === 'saved_card') !== Boolean(approved.paymentMethodId)) return OUTDATED;
  if (!approved.paymentMethodId && await visitItFinishes(approved.invoiceId) !== approved.finishes) return OUTDATED;
  // The body of the Cash and Check sheets and of Card on File: the app refuses when the amount is no longer what the card showed.
  const { answer, ...failed } = approved.paymentMethodId
    ? await callApp('POST', `/api/admin/invoices/${approved.invoiceId}/charge-card`, signIn, { paymentMethodId: approved.paymentMethodId, expectedTotal: approved.total })
    : await callApp('POST', `/api/admin/invoices/${approved.invoiceId}/record-payment`, signIn, { method: input.how, reference: input.check_number || null, note: null, sendReceipt: false, checkoutTender: true, totalSeen: approved.total });
  if (!answer) return failed;
  return { success: true, amount: approved.total, how: input.how, ...(answer.receipt?.manual ? { warning: 'Payment recorded. No receipt went out for this payment.' } : {}) };
}

// ─── What the cards say ─────────────────────────────────────────

const visitLine = (card) => [`On ${card.date}`, card.start && `at ${card.start}`].filter(Boolean).join(' ');
const contactOf = (card) => {
  if (card.skip) return 'No text goes to the customer and no make-up visit is booked';
  if (!card.notifies_customer) return 'The customer is not texted';
  return card.jobs ? 'The customer gets one text about all of these. A job that texts someone else gets its own' : 'The customer gets the usual cancellation text';
};
const paidWith = (card) => ({ cash: 'Cash', check: `Check${card.check_number ? ` ${card.check_number}` : ''}`, saved_card: card.saved_card })[card.how];
const byCredit = (card) => card.how === 'saved_card' && card.total === 0;
const receiptOf = (card) => (card.notifies_customer ? 'The customer gets a receipt' : 'No receipt is sent');
const TOLD = 'The admins are told';

const whatGoes = (card) => (card.jobs
  ? [`For ${card.name}: ${card.jobs.length === 2 ? 'both' : `all ${card.jobs.length}`} or none`, ...card.jobs.map((job) => `Cancels ${job.service} ${visitLine({ date: card.date, start: job.start }).replace('On', 'on')}${job.place ? `, ${job.place}` : ''}`)]
  : [`${card.skip ? 'Skips' : 'Cancels'} ${card.service} for ${card.name}`, visitLine(card)]);

const lines = {
  cancel_my_visit: (card) => [
    ...whatGoes(card), ...(card.fees || [card.fee]), ...card.also, ...(card.stays || []),
    card.next_visit && `Next visit of the plan: ${card.next_visit}`, card.visit_note && `Note: "${card.visit_note}"`, contactOf(card), TOLD,
  ],
  change_visit_price: (card) => [
    `Changes ${card.service} for ${card.name}`, visitLine(card), `Price: ${card.was == null ? 'no price' : money(card.was)} to ${money(card.price)}`,
    `Reason: "${card.reason}"`, card.plan && 'Only this visit changes, not the rest of the plan', TOLD,
  ],
  take_visit_payment: (card) => [
    `${card.how === 'saved_card' ? 'Charges' : 'Records'} ${money(card.total)} from ${card.name}`, `Paid with: ${paidWith(card)}`, `Bill: ${card.number}, ${money(card.owed)} owed`,
    card.card_fee > 0 && `Card fee: ${money(card.card_fee)}`, card.credit > 0 && `Account credit used: ${money(card.credit)}`, card.finishes, receiptOf(card), TOLD,
  ],
};

module.exports = {
  visitActions: { tools, handlers: { cancel_my_visit: cancelVisit, change_visit_price: changePrice, take_visit_payment: takePayment }, lines, contactOf, paidWith, receiptOf, byCredit, money },
};
