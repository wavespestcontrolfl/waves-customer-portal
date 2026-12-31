/**
 * A technician's own clients' estimates (owner 2026-12-30: "the same screens we do, but for their clients"): any estimate of
 * a customer on their route, whoever made it, and a new one started from a Waves Assessment visit of theirs. It gives the
 * walk-up estimator (tech-walkup-estimates.js) a scope that needs no intake row: `estimate-<id>` or `visit-<id>` in place
 * of the intake id. The route is read again on every request, so a customer who leaves it closes with the next one.
 * They edit, price and send it as the office does (owner 2026-12-30, "limits off"); tech-price-terms.js has the prices.
 */
const db = require('../models/db');
const logger = require('./logger');
const { technicianCustomerIdsSubquery, technicianCurrentVisitFilter } = require('./technician-visit-scope');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SCOPE_RE = new RegExp(`^(estimate|visit)-(${UUID})$`, 'i');
const CHECKOUT_SOURCE = 'one_tap_purchase'; // a customer's own checkout in progress, not a quote
const UNSENT = ['draft', 'send_failed'];
const SENDABLE = [...UNSENT, 'sent', 'viewed'];

const isClientScopeId = (id) => typeof id === 'string' && SCOPE_RE.test(id);
const isObj = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const refuse = (status, message, code) => new (require('./tech-walkup-estimates').WalkupError)(status, message, code);
const notFound = () => refuse(404, 'Estimate not found.', 'ESTIMATE_NOT_FOUND');
const requestOf = ({ technicianId, isAdmin }) => ({ techRole: isAdmin ? 'admin' : 'technician', technicianId });

function dataOf(estimate) {
  const raw = estimate?.estimate_data;
  if (typeof raw !== 'string') return raw || {};
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

async function routeCustomer(database, who, customerId) {
  if (!customerId) throw notFound();
  const query = database('customers').where({ id: customerId }).whereNull('deleted_at');
  if (!who.isAdmin) query.whereIn('id', technicianCustomerIdsSubquery(requestOf(who), database));
  const customer = await query.first();
  if (!customer) throw notFound();
  return customer;
}

// A save holds the visit's row, as the booking's own draft writer does (booking-predraft.js), so a visit never gets two.
async function ownVisit(database, who, visitId, lock) {
  const query = () => technicianCurrentVisitFilter(requestOf(who), database('scheduled_services').where('scheduled_services.id', visitId));
  const visit = await query().first('scheduled_services.*');
  if (!lock || !visit) return visit;
  await database('customers').where({ id: visit.customer_id }).forKeyShare().first('id'); // customers before visits (docs/lock-order.md)
  return query().where('scheduled_services.customer_id', visit.customer_id).forUpdate('scheduled_services').first('scheduled_services.*');
}

// A visit linked to one of the customer's other homes is at that home, also when the visit has no address of its own.
async function visitHome(database, visit, customer) {
  if (!visit.property_id) return customer;
  const home = await database('customer_properties').where({ id: visit.property_id, customer_id: customer.id }).first();
  if (!home?.address_line1 && !visit.service_address_line1) throw refuse(409, 'This visit has no address. Ask the office to add it.', 'ADDRESS_MISSING');
  return home || customer;
}

function visitAddress(visit, customer) {
  const { line1, line2, city, state, zip } = require('./service-report/report-identity-snapshot').resolveVisitAddress({ visit, customer });
  return [line1, line2, city, [state || 'FL', zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
}

// Who it goes to: the phone and email a send uses are the estimate's own, so only a new one takes the customer's.
function contactOf(customer, estimate) {
  const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ');
  const on = estimate || { customer_phone: customer.phone, customer_email: customer.email };
  return {
    submitted_first_name: on.customer_name || name,
    submitted_last_name: '',
    consent_phone_normalized: on.customer_phone || '',
    submitted_email: on.customer_email || '',
  };
}

// The fields the estimator reads from an intake.
function scopeFrom({ id, customer, estimate = null, visit = null, home = null, draftSeed = null }) {
  return {
    ...contactOf(customer, estimate),
    id,
    client_scope: true,
    draft_seed: draftSeed,
    customer_id: customer.id,
    estimate_id: estimate?.id || null,
    estimate,
    visit_id: visit?.id,
    property_id: (estimate ? estimate.property_id : visit?.property_id) || null,
    bill_by_invoice: estimate?.bill_by_invoice === true,
    submitted_address: estimate?.address || (visit ? visitAddress(visit, home) : ''),
  };
}

// The technician tool parked these for the office: the text did not go, or may have (tech-estimate-send.js).
const EARLIER_SEND = ['tech_send_uncertain', 'tech_send_not_sent'];

// The walk-up intake behind an estimate: its consent and send limit still hold.
async function sendRecords(database, estimate) {
  if (!estimate) return {};
  const intake = await database('tech_walkup_intakes').where({ estimate_id: estimate.id }).orderBy('created_at', 'desc').first('id', 'typed_by_tech', 'send_count', 'revoked_at');
  if (intake?.revoked_at) throw refuse(404, 'Estimate not found.', 'NOT_FOUND');
  return {
    walkup_intake_id: intake?.id || null,
    typed_by_tech: intake?.typed_by_tech === true,
    send_count: intake?.send_count || 0,
  };
}

// The assessment visit a new estimate is started on, so that visit's screen finds it.
const visitLink = (scope) => (scope.visit_id && !scope.estimate_id ? { scheduled_service_id: String(scope.visit_id) } : {});

// The visit's estimate: the one the assessment screen shows, else none yet.
async function visitEstimate(database, visit) {
  const { assessmentEstimateSummary } = require('./assessment-estimate-summary');
  const summary = await assessmentEstimateSummary(visit, { conn: database, identify: true });
  if (summary.state === 'unavailable') throw refuse(503, 'The estimate did not load. Try again.', 'ESTIMATE_UNAVAILABLE');
  if (summary.state === 'ambiguous') throw refuse(409, 'This visit has more than one estimate. Open the right one from Estimates.', 'ESTIMATE_AMBIGUOUS');
  if (summary.state === 'found') return { estimate: await database('estimates').where({ id: summary.estimate.id }).first() };
  const linked = await database('estimates').where({ customer_id: visit.customer_id })
    .whereRaw("estimate_data ->> 'scheduled_service_id' = ?", [String(visit.id)]).select('id');
  // Each closed estimate of the visit moves the seed on, so a new one never lands on the id of a declined one.
  return { estimate: null, draftSeed: `visit-${visit.id}:${linked.length}` };
}

async function loadVisitScope(database, id, visitId, who, forUpdate) {
  const visit = await ownVisit(database, who, visitId, forUpdate);
  if (!visit || !(await require('./assessment-booking').isAssessmentBooking(visit, database))) throw notFound();
  const customer = await routeCustomer(database, who, visit.customer_id);
  const home = await visitHome(database, visit, customer);
  const found = await visitEstimate(database, visit);
  return { ...scopeFrom({ id, customer, visit, home, ...found }), ...(await sendRecords(database, found.estimate)) };
}

async function loadClientScope({ database = db, scopeId, technicianId, isAdmin = false, forUpdate = false }) {
  const [, kind, rowId] = scopeId.match(SCOPE_RE);
  const who = { technicianId, isAdmin };
  if (kind.toLowerCase() === 'visit') return loadVisitScope(database, scopeId, rowId, who, forUpdate);
  const estimate = await database('estimates').where({ id: rowId }).whereNull('archived_at').first();
  if (!estimate || estimate.source === CHECKOUT_SOURCE) throw notFound();
  const customer = await routeCustomer(database, who, estimate.customer_id);
  return { ...scopeFrom({ id: scopeId, customer, estimate }), ...(await sendRecords(database, estimate)) };
}

// Older notes can be office text the technician is not shown, so their save leaves such a note as it was, still hidden.
const officeNote = (inputs) => inputs?.clientNoteShown !== true;
function keptOfficeNote(scope, written = '') {
  const kept = scope.client_scope && scope.estimate && officeNote(dataOf(scope.estimate).inputs) ? String(scope.estimate.notes || '') : '';
  if (kept && written) throw refuse(409, 'The office has a note on this estimate. Ask them to add yours.', 'OFFICE_NOTE');
  return kept;
}

// What our work costs and earns. The public page's filter keeps some of these.
const COST_KEY = /margin$|^margin|costs?$|^costFloor(?!Applied)|^labor|^material|^burden|^overhead/i;
// Why a price was changed is the office's own note. The technician sees that there is one, never what it says.
const REASON_KEY = /internalReason$|^priceOverrideReason$|SetupFeeReason$|^firstVisitDiscountReason$/i;

// What a technician's page gets of a priced result, a request or the saved inputs, at any depth. `savedReasons`: a price just
// worked out for them, where only the reasons already saved are hidden and the rest are what they typed.
function forTechnician(value, { savedReasons = null } = {}) {
  if (!isObj(value) && !Array.isArray(value)) return value;
  const { REASON_ON_FILE } = require('./tech-price-terms');
  const shown = (reason) => (reason && (!savedReasons || savedReasons.includes(reason)) ? REASON_ON_FILE : reason);
  const shownRaise = (entry) => (isObj(entry) ? { ...entry, reason: savedReasons ? shown(entry.reason) : REASON_ON_FILE } : entry);
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if (COST_KEY.test(key)) return undefined;
    if (REASON_KEY.test(key)) return shown(item);
    if (key !== 'linePriceOverrides' || !item) return item;
    if (Array.isArray(item)) return item.map(shownRaise);
    return Object.fromEntries(Object.entries(item).map(([service, entry]) => [service, shownRaise(entry)]));
  }));
}
function inputsForTechnician(inputs) {
  if (!inputs) return inputs;
  const reason = Number(inputs.manualDiscountValue) > 0 ? { manualDiscountInternalReason: inputs.manualDiscountInternalReason || 'none' } : {};
  return forTechnician({ ...inputs, ...reason, ...(officeNote(inputs) ? { notes: '' } : {}) });
}

// A priced result for a technician: the public page's filter, with the line prices the raise card works from.
function resultForTechnician(result, options) {
  const { stripInternalMarginFieldsDeep } = require('../routes/estimate-public');
  const { INTERNAL_PRICE_OVERRIDE_KEYS } = require('./pricing-engine/line-price-raises');
  return forTechnician(stripInternalMarginFieldsDeep(result, 0, INTERNAL_PRICE_OVERRIDE_KEYS), options);
}

// A client's estimate as the technician's builder reopens it, with the price changes already on it.
function editSourceForTechnician(estimate, inputs, result) {
  const Terms = require('./tech-price-terms');
  const data = dataOf(estimate);
  const terms = Terms.termsOf(data);
  const { waiver, firstVisit } = terms;
  // An older estimate or an AI draft can hold a price change its form fields do not name.
  const fields = Terms.formFields(terms);
  return {
    inputs: inputsForTechnician(inputs && { ...inputs, ...fields }),
    draftPriceFields: inputs ? null : inputsForTechnician(fields),
    result: inputs && result ? resultForTechnician(result) : null,
    priceRaiseAvailable: Terms.controls().raises,
    draftPriceRaises: null,
    operatorFirstVisitDiscount: firstVisit && { amount: firstVisit.amount, label: firstVisit.label, internalReason: Terms.REASON_ON_FILE },
    operatorSetupFeeWaiver: waiver && { waived: true, internalReason: Terms.REASON_ON_FILE },
    moveEstimate: data.move ? { moveId: null, moveOutDate: null, moveInDate: null } : null,
  };
}

// The office extends one that ran out. The nightly job marks it later, so its date decides.
const sendable = ({ status, price_locked_at: locked, expires_at: expires }) => SENDABLE.includes(status) && !locked && !(expires && new Date(expires) <= new Date());
const isLive = (estimate) => !UNSENT.includes(estimate.status) || Boolean(estimate.sent_at);

const STALE = 'ESTIMATE_REVIEW_STALE';
const versionOf = (estimate) => require('./admin-estimate-persistence').estimateEditVersion(estimate);

// The save checks this same version again under its row lock, so what is judged here is what it changes.
function assertClientEditable(scope, expectedEditVersion) {
  if (!expectedEditVersion || expectedEditVersion !== versionOf(scope.estimate)) throw refuse(409, 'This estimate changed. Open it again before saving.', STALE);
}

// The last step of a technician's save, in its own transaction: still their customer now that it is priced, and the owner
// told of every price they changed.
async function finishTechnicianSave(trx, scope, { priceTerms, saved: { estimate, reused }, technician, body = {}, dryRun }) {
  // The office's save, a walk-up quote, or a draft answered from an earlier tap, which told the owner then.
  if (!priceTerms || reused === true) return;
  await routeCustomer(trx, { technicianId: technician.id }, scope.customer_id);
  await require('./tech-price-terms').recordPriceChanges(trx, { before: scope.estimate, estimate, technician, removalReason: body.priceChangeReason, dryRun });
  // A sent or scheduled estimate has no Send left to check a flagged price at: the save is what the customer sees.
  if (scope.estimate && isLive(scope.estimate)) assertChecked([estimate], body, ' The customer already has this estimate, so a save changes what they see.');
}

// Every home a send of this estimate goes out with: the customer's one link shows them all. The technician sees each one
// before it goes, and all of them must be of customers on their route.
const GROUP_OFF_ROUTE = 'GROUP_OFF_ROUTE';
async function groupHomes(database, estimate, who) {
  if (!estimate.estimate_group_id) return null;
  const homes = await database('estimates').where({ estimate_group_id: estimate.estimate_group_id }).whereNull('archived_at').orderBy('id');
  for (const customerId of new Set(homes.map((home) => home.customer_id))) {
    await routeCustomer(database, who, customerId).catch((err) => {
      throw err.code === 'ESTIMATE_NOT_FOUND' ? refuse(409, 'One of the homes on this estimate is not on your route. Ask the office to send it.', GROUP_OFF_ROUTE) : err;
    });
  }
  return homes;
}

function groupVersions(homes) {
  const { estimateOfferVersion } = require('./estimate-offer-version');
  return Object.fromEntries(homes.map((home) => [home.id, estimateOfferVersion(home)]));
}

async function presentGroup(database, estimate, who) {
  // One home off their route: this one can still be edited, and the send says why it cannot go.
  const homes = await groupHomes(database, estimate, who).catch((err) => { if (err.code !== GROUP_OFF_ROUTE) throw err; });
  if (!homes) return {};
  const { estimateRow } = require('./tech-own-estimates');
  return {
    group: {
      homes: homes.map((home) => {
        const { id, address, status, createdAt, sentAt, monthlyTotal, oneTimeTotal, oneTimeInstead } = estimateRow(home);
        return { id, address, status, createdAt, sentAt, monthlyTotal, oneTimeTotal, oneTimeInstead };
      }),
      versions: groupVersions(homes),
    },
  };
}

// What the page needs beyond the intake fields. An estimate that cannot be edited is shown, previewed and sent as it is.
async function presentClientScope(scope, who, database = db) {
  const { estimate } = scope;
  const { raises, discounts } = require('./tech-price-terms').controls();
  // A walk-up quote keeps its own send limit.
  const base = {
    clientEstimate: true, expiresAt: null, canRaisePrices: raises, canDiscount: discounts,
    ...(scope.walkup_intake_id ? {} : { sendCount: 0, maxSends: null }),
  };
  if (!estimate) return base;
  Object.assign(base, await presentGroup(database, estimate, who));
  const block = require('./admin-estimate-persistence').estimateReviseBlock(estimate)?.message;
  if (!block) return base;
  const { opens, estimateRow } = require('./tech-own-estimates');
  return {
    ...base,
    readOnly: {
      ...estimateRow(estimate),
      reason: block,
      token: opens(estimate) ? estimate.token : null,
      editVersion: versionOf(estimate),
      canSend: sendable(estimate),
    },
  };
}

// True only when the bell is on the office's list: a write that failed answers null.
async function ring(work, estimateId) {
  try {
    const row = await work();
    return Boolean(row?.id) && !row.done_at;
  } catch (err) {
    logger.warn(`[tech-client-estimates] office bell not raised for estimate ${estimateId}: ${String(err?.code || err?.name || 'error').slice(0, 40)}`);
    return false;
  }
}

// An earlier send that failed, or may have gone, is the office's to finish.
async function assertNotParked(homes, technician) {
  const parked = homes.find((home) => EARLIER_SEND.includes(home.last_send_error));
  if (!parked) return;
  const rang = await ring(() => require('./tech-estimate-office-bell').ringOfficeFirst({ estimate: parked, detailed: ['earlier_send'], technician }), parked.id);
  throw refuse(409, `The office sends this one. ${rang ? 'They have it on their list.' : 'Ask them to send it.'}`, 'OFFICE_SENDS');
}

// Only a price the server worked out goes out the first time from a phone. Saving an older draft gives it one.
function assertServerPriced(homes, estimate) {
  const { estimateReviseBlock } = require('./admin-estimate-persistence');
  const old = homes.find((home) => home.pricing_authority !== 'SERVER' && !isLive(home) && !estimateReviseBlock(home));
  if (!old) return;
  const which = old.id === estimate.id ? 'This is an older price. Save the estimate' : `The price at ${old.address} is an older one. Open that home's estimate and save it`;
  throw refuse(409, `${which}, then send it.`, 'ESTIMATE_PRICE_OLD');
}

async function assertClientSendable({ database, scope, technician, isAdmin, body, attemptKey }) {
  const { estimate } = scope;
  if (!estimate) throw refuse(400, 'Save an estimate before sending.', 'ESTIMATE_NOT_SAVED');
  // A retry of a send already recorded: the office's send answers it from its record and sends nothing again.
  const attempts = dataOf(estimate).manualSendAttempts;
  if (Array.isArray(attempts) && attempts.some((attempt) => attempt?.key === attemptKey)) return;
  if (!sendable(estimate)) throw refuse(409, 'This estimate can no longer be sent.', 'ESTIMATE_NOT_SENDABLE');
  // The office's send checks this version again under its lock, so what passed here is what goes out.
  if (!body.expectedEditVersion || body.expectedEditVersion !== versionOf(estimate)) throw refuse(409, 'This estimate changed. Open it again before sending.', STALE);
  if (isAdmin) return;
  const homes = await groupHomes(database, estimate, { technicianId: technician.id });
  // The send checks these again under its lock.
  if (homes && JSON.stringify(groupVersions(homes)) !== JSON.stringify(body.groupVersions)) throw refuse(409, 'This goes out with more than one home. Open it again before sending.', STALE);
  const going = homes || [estimate];
  await assertNotParked(going, technician);
  assertServerPriced(going, estimate);
  const unsent = going.filter((home) => !home.sent_at);
  assertPalmsCounted(unsent, estimate);
  assertChecked(unsent, body);
}

// The office's screens name their own next step. A technician checks the same thing on the estimate itself.
const AI_DRAFT_CHECK = 'This price came from a call or the website. Check it first.';
const UNSURE_CHECK = 'We are not sure of a size or a price on this estimate. Check them first.';
function checksOf(estimate) {
  const data = dataOf(estimate);
  const { uncheckedBaitLength, BAIT_CHECK } = require('./termite-bait-length-source');
  const lines = [data.engineResult?.lineItems, data.result?.lineItems].find(Array.isArray) || [];
  const unsure = lines.some((line) => require('./estimator-engine/draft-builder').lineNeedsReviewBeforeExactPrice(line));
  const checks = [data.estimatorEngine?.lane === 'yellow' && AI_DRAFT_CHECK, uncheckedBaitLength(data) && BAIT_CHECK].filter(Boolean);
  return checks.length || !unsure ? checks : [UNSURE_CHECK];
}
const reviewMessage = (error, estimate) => checksOf(estimate).join(' ') || error;

// The technician says they checked a flagged price before a customer sees it, on any home that goes out with it.
function assertChecked(homes, body, why = '') {
  if (body.acknowledgeEngineReview === true) return;
  const checks = new Set(homes.flatMap(checksOf));
  if (checks.size) throw refuse(409, [...checks].join(' ') + why, 'ENGINE_REVIEW_REQUIRED');
}

// The count typed at Send is for the estimate on the screen. Another home's palms are counted on its own estimate.
function assertPalmsCounted(homes, estimate) {
  const { satellitePalmCountToConfirm } = require('./estimator-engine/lookup-palm-review');
  const home = homes.find((one) => one.id !== estimate.id && satellitePalmCountToConfirm(dataOf(one)) !== null);
  if (home) throw refuse(409, `The palms at ${home.address} were counted from the air. Open that home's estimate, type the real count, save it, then send.`, 'GROUP_HOME_PALMS');
}

function sendAnswer({ status, json }, estimate) {
  const { sent, replayed, channels, error, code } = isObj(json) ? json : {};
  // An earlier try with no recorded result: the page must not call that "not sent".
  if (status >= 400 && (!channels || code === 'SEND_OUTCOME_UNCERTAIN')) {
    throw refuse(status, code === 'ENGINE_REVIEW_REQUIRED' ? reviewMessage(error, estimate) : error || 'Estimate could not be sent.', code || 'SEND_REJECTED');
  }
  const uncertain = Object.values(channels || {}).some((ch) => ch?.uncertain === true);
  return { ok: sent === true, sent: sent === true, uncertain, replayed: replayed === true, sendCount: 0, maxSends: null, channels: channels || {} };
}

// A tap on Send. The same sender, claim and send record as the office's, with the technician's entry point.
// The office takes it from here, so no phone sends it again. The bell reads the row as this send left it.
// Only for the last send started, once it has stopped: a later one, or one still running, is not this one.
async function handToOffice(database, id, technician, attemptKey, { uncertain, channels }) {
  const [estimate] = await database('estimates').where({ id }).whereNot({ status: 'sending' })
    .whereRaw("estimate_data::jsonb -> 'manualSendAttempts' -> -1 ->> 'key' = ?", [attemptKey]).update({
    status: database.raw("CASE WHEN status = 'draft' THEN 'send_failed' ELSE status END"),
    last_send_error: EARLIER_SEND[uncertain ? 0 : 1],
  }).returning('*');
  if (estimate) await ring(() => require('./tech-estimate-office-bell').ringSendFailed({ estimate, technician, channels }), id);
}

async function sendClientEstimate({ database = db, scopeId, technician, isAdmin = false, channel, attemptKey, body = {}, sendEstimate = null }) {
  if (!['sms', 'email', 'both'].includes(channel)) throw refuse(400, 'Channel must be sms, email, or both.', 'INVALID_CHANNEL');
  const { estimateMatchesConsentedRecipients, buildOfficeHandlerSendBody } = require('./tech-walkup-estimates');
  const scope = await loadClientScope({ database, scopeId, technicianId: technician.id, isAdmin });
  await assertClientSendable({ database, scope, technician, isAdmin, body, attemptKey });
  // The office can change the phone or email while the page is open. It goes only to the one on the screen.
  if (!estimateMatchesConsentedRecipients(scope.estimate, channel, body.shownPhone, body.shownEmail)) {
    throw refuse(409, 'The phone or email on this estimate changed. Open it again before sending.', STALE);
  }
  if (scope.walkup_intake_id) {
    return require('./tech-walkup-estimates').sendWalkupEstimate({ database, intakeId: scope.walkup_intake_id, technician, isAdmin, channel, body, sendEstimate, onRoute: true });
  }
  const { executeEstimateSend } = require('../routes/admin-estimates');
  let answer;
  try {
    answer = sendAnswer(await executeEstimateSend({
      database,
      estimateId: scope.estimate_id,
      technicianId: technician.id,
      sendFn: sendEstimate,
      body: buildOfficeHandlerSendBody(channel, attemptKey, body),
      extraSendOptions: { techEstimateSend: {}, serverPricesOnly: true, homesReviewed: body.acknowledgeEngineReview === true },
    }), scope.estimate);
  } catch (err) {
    // It stopped with no answer: one that may have reached the customer is the office's to check.
    const { manualSendAttempts } = dataOf(await database('estimates').where({ id: scope.estimate_id }).first());
    const stopped = (manualSendAttempts || []).slice(-1).some((attempt) => attempt.startedAt && !attempt.result);
    const channels = Object.fromEntries((channel === 'both' ? ['sms', 'email'] : [channel]).map((name) => [name, { uncertain: true }]));
    if (stopped) await handToOffice(database, scope.estimate_id, technician, attemptKey, { uncertain: true, channels });
    throw err;
  }
  if ((!answer.sent || answer.uncertain) && !answer.replayed) await handToOffice(database, scope.estimate_id, technician, attemptKey, answer);
  return answer;
}

module.exports = {
  EARLIER_SEND,
  isClientScopeId,
  loadClientScope,
  dataOf,
  visitLink,
  keptOfficeNote,
  forTechnician,
  resultForTechnician,
  editSourceForTechnician,
  reviewMessage,
  assertClientEditable,
  finishTechnicianSave,
  presentClientScope,
  sendClientEstimate,
};
