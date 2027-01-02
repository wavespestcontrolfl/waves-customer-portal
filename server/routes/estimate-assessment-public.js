// ============================================================
// estimate-assessment-public.js — "Book a free Waves Assessment first" from an
// open estimate (owner 2026-10-26, "OK GO" on decision page choice 3A).
//
// The /inspection booking page (inspection-public.js) belongs to a LEAD: its
// token is a signed lead token, and many estimates have no lead behind them.
// This router serves the same page contract keyed by the estimate's own
// token: the customer the estimate was sent to books one free Waves
// Assessment at the estimate's property. It reuses the inspection page's
// catalog, booking window, availability builder, slot match, commit
// (createSelfBooking with the assessment's internal callbackVisit and its
// per-customer assessment lane, which is the atomic dedupe) and success
// shape. The estimate stays open: an assessment is never a win (owner ruling
// 2026-09-08, services/assessment-booking.js), and the visit is not linked to
// the estimate (a linked visit would turn the estimate's accept into an
// existing-appointment accept).
//
// Eligible: an open, customer-viewable estimate (the durable call-side
// verdict, isEstimateCustomerViewable + isEstimateAcceptActive), not a
// property group, not drafted from a visit (that visit was the look), not a
// one-time-only quote (owner 2026-12-24, quoteIsOneTimeOnly), with a
// customer account whose stored address is the estimate's property (the
// consultation offer's sameProperty rule). A customer who already has an open
// Waves Assessment gets the page's already_booked state. One whose Waves
// Assessment was COMPLETED on or after 30 days before the estimate was created
// has had the look (it happened while the estimate was being prepared, though
// the estimate is not linked to that visit): gone.
//
// Mounted in server/index.js on /api/public/estimate-assessment behind a
// pre-guard (privacy headers and the token format check land before the global
// limiter and the body parsers).
// ============================================================

const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const logger = require('../services/logger');
const { noStore } = require('../middleware/no-store');
const { hadCompletedAssessmentLook } = require('../services/assessment-booking');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const { alertStuck, emptyTimesReason, failedStatusReason } = require('../services/booking-page-alert');

const router = express.Router();
router.use(noStore);

const limiter = (max, error) => rateLimit({
  windowMs: 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error },
});
const readLimiter = limiter(30, 'Too many requests. Please try again in a minute.');
const findSlotsLimiter = limiter(15, 'Too many searches. Please try again in a minute.');
const commitLimiter = limiter(10, 'Too many booking attempts. Please try again in a minute.');

const SOURCE = 'estimate_assessment_link';
const ALERT_LABEL = '🔁 Free Waves Assessment booked from an estimate:';
const ALREADY_BOOKED_ERROR = 'You already have a Waves Assessment on the books.';
const CUSTOMER_COLUMNS = ['id', 'first_name', 'last_name', 'phone', 'email', 'account_id',
  'address_line1', 'address_line2', 'city', 'state', 'zip', 'latitude', 'longitude'];

// Lazy: inspection-public and estimate-public are large route modules this file only borrows helpers from.
const inspection = () => require('./inspection-public')._internals;
const estimatePublic = () => require('./estimate-public');

function parseEstimateData(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

// The estimate a token names, or { notFound } (the generic 404) / { gone } (a viewable estimate that is no longer
// open: accepted or declined).
async function resolveEstimate(token) {
  const pub = estimatePublic();
  if (!pub.ESTIMATE_TOKEN_RE.test(String(token || ''))) return { notFound: true };
  const estimate = await db('estimates').where({ token }).first();
  if (!estimate) return { notFound: true };
  const data = parseEstimateData(estimate.estimate_data);
  const { callSideBlockForEstimateData } = require('../utils/estimate-claim-sql');
  if (await callSideBlockForEstimateData(db, data, { estimateStatus: estimate.status })) return { notFound: true };
  if (!pub.isEstimateCustomerViewable(estimate)) return { notFound: true };
  if (!pub.isEstimateAcceptActive(estimate)) return { gone: true };
  return { estimate, data };
}

async function suppressedByFirstVisitTreats(estimate, data, conn) {
  if (!require('../config/feature-gates').generalPestFirstVisitTreatsLive()) return false;
  const lock = Boolean(conn && conn.isTransaction);
  const { linkedLeadIdFor } = require('../services/estimate-consultation-offer');
  const leadId = await linkedLeadIdFor(estimate.id, data, conn, { lock });
  let linkedLead = null;
  if (leadId) {
    const q = conn('leads').where({ id: leadId }).whereNull('deleted_at');
    if (lock) q.forUpdate();
    linkedLead = await q.first(
      'id', 'service_interest', 'service_key', 'transcript_summary', 'extracted_data', 'is_commercial', 'is_residential',
    );
  }
  return require('../services/lead-recurring-intent').shouldSuppressGeneralPestConsultationWithNotes(conn, { lead: linkedLead, estimate, estimateData: data });
}

// 'gone' (not offered for this estimate), 'already_booked' (an open Waves Assessment), else 'ok' with the customer.
// Shared with /data's offer (assessmentFirstFor), so the page never offers what this page refuses.
async function assessmentEligibility(estimate, data, conn = db) {
  if (estimate.estimate_group_id || data?.scheduled_service_id || !estimate.customer_id) return { state: 'gone' };
  // A customer's own plan quote that staff changed: its accept refuses it and its page books nothing, so no visit is
  // booked from it here either (codex pre-push P1). Judged on the row this read has: the booking re-check's is locked.
  if (require('../services/cancellation-resolution/restart').staffChangedQuoteRefusal(estimate)) return { state: 'gone' };
  const customer = await conn('customers').where({ id: estimate.customer_id }).whereNull('deleted_at').first(...CUSTOMER_COLUMNS);
  if (!customer?.address_line1) return { state: 'gone' };
  const { sameProperty } = require('../services/estimate-consultation-offer');
  if (!sameProperty(estimate.address, { line1: customer.address_line1, line2: customer.address_line2, zip: customer.zip })) {
    return { state: 'gone' };
  }
  // An excluded locality (Punta Gorda, owner ruling 2026-10-22; any place held until a second technician is hired) never books, by the address's own city or ZIP: the
  // cheap half of the inspection page's service-area check, so /data never offers it. The booking page runs the
  // whole check (bookingSetup).
  const { isExcludedLocality, isExcludedZip } = require('../services/excluded-localities');
  if (isExcludedLocality(customer.city) || isExcludedZip(customer.zip)) return { state: 'gone' };
  // Any open assessment, past-due ones included: the commit's per-customer assessment lane dedupe blocks on those too,
  // so the page shows that visit and its reschedule link instead of times it can never book (the inspection page's
  // own check, inspection-public.js).
  const visit = await inspection().findOpenVisit(conn, customer.id, { assessmentOnly: true });
  if (visit) return { state: 'already_booked', customer, visit };
  const { rodentInspectionFeeApplies, quoteIsOneTimeOnly } = require('../services/estimate-consultation-offer');
  // All after the open-visit read, so a visit already booked keeps its page. Owner 2026-12-24: only a quote with a
  // recurring plan offers the visit.
  for (const refuses of [
    () => quoteIsOneTimeOnly(estimate, data),
    () => suppressedByFirstVisitTreats(estimate, data, conn),
    () => hadCompletedAssessmentLook(conn, estimate),
    () => rodentInspectionFeeApplies(conn, estimate, data),
  ]) {
    if (await refuses()) return { state: 'gone' };
  }
  return { state: 'ok', customer };
}

// The page's `lead` block, from the customer the estimate was sent to.
function customerPayload(customer) {
  const { addressDisplay, maskPhone } = inspection();
  return {
    first_name: customer.first_name || null,
    phone_masked: maskPhone(customer.phone),
    has_address: true,
    address_display: addressDisplay({ line1: customer.address_line1, city: customer.city, zip: customer.zip }),
  };
}

async function alreadyBookedBody(visit, lead) {
  const { visitShape, rescheduleUrlFor } = inspection();
  return {
    state: 'already_booked',
    lead,
    visit: visitShape(visit),
    rescheduleUrl: await rescheduleUrlFor(visit.id),
    code: 'ALREADY_BOOKED',
    error: ALREADY_BOOKED_ERROR,
  };
}

// The pin a booking for this customer commits at (the /book commit's own reader): the stored pin, else a
// staff-verified or canonical geocode of the stored address; null while a review holds it.
async function bookingLocationFor(customer) {
  return require('./booking')._internals.customerBookingLocation(customer);
}

// The estimate's OWN lead, for the assessment's service line (owner 2026-11-21, line-technician assessmentLineFor):
// the one unambiguous lead linked to it (linkedLeadIdFor), else null and the customer's newest lead is read. A
// customer with a newer inquiry for another service keeps this estimate's line. Read on the request only while the
// line map is live (the offers and the commit route by it). In shadow only a booking's shadow row needs it, and the
// recorder reads it after the booking (shadowLeadFor), so a failed lookup never fails a public request.
async function lineLeadIdFor(estimate, data) {
  if (!require('../services/scheduling/line-technician').lineMapLive()) return null;
  return require('../services/estimate-consultation-offer').linkedLeadIdFor(estimate.id, data);
}

// Everything a request needs once the estimate and customer are eligible: the location, the config, the window and
// the catalog. `blocked` is the GET-shaped answer when times cannot be offered. `leadId` rides along for the line.
async function bookingSetup(customer, lead, leadId = null) {
  const location = await bookingLocationFor(customer);
  const areaHold = { blocked: { state: 'ok', lead, availability: null, needs_address: false, selfServeNotice: true, service_area_unavailable: true } };
  if (!location) return areaHold;
  const booking = require('./booking');
  booking._internals.readRainOutlook(); // not awaited: the list joins it, so the forecast and the county check run together
  // The inspection page's own service-area check at that pin and the stored address (the box, the county, the
  // excluded localities; Codex #6877 P2): out of the area, the estimate cannot book online (gone); a check that
  // cannot answer holds the times like a missing pin.
  const areaFailure = await inspection().serviceAreaFailure(location, customer);
  if (areaFailure?.failure === 'out_of_area') return { blocked: { state: 'gone' } };
  if (areaFailure) return areaHold;
  const config = await booking._internals.loadBookingConfig();
  const range = inspection().bookingRange(config);
  const catalog = await inspection().loadAssessmentCatalog();
  if (!catalog.serviceId) {
    return { blocked: { state: 'ok', lead, availability: null, needs_address: false, selfServeNotice: true, booking_unavailable: true } };
  }
  return { booking, location, config, range, catalog, customer, leadId };
}

// One request's resolution: the generic 404, a terminal page state, or the eligible estimate, customer and lead.
async function resolveRequest(token) {
  const found = await resolveEstimate(token);
  if (found.notFound) return { status: 404, body: { error: 'not_found' } };
  if (found.gone) return { body: { state: 'gone' } };
  const eligibility = await assessmentEligibility(found.estimate, found.data);
  if (eligibility.state === 'gone') return { body: { state: 'gone' } };
  const lead = customerPayload(eligibility.customer);
  if (eligibility.state === 'already_booked') return { body: await alreadyBookedBody(eligibility.visit, lead) };
  return { estimate: found.estimate, data: found.data, customer: eligibility.customer, lead, leadId: await lineLeadIdFor(found.estimate, found.data) };
}

// A POST that cannot reach times: the page's terminal state for an estimate that cannot book (gone), else the
// recoverable 503 the inspection page answers (no catalog row, or no service-area answer yet).
function sendBlocked(res, blocked) {
  if (blocked.state === 'gone') return res.json(blocked);
  return res.status(503).json({ error: blocked.booking_unavailable ? 'booking_unavailable' : 'service_area_unavailable' });
}

function alertStuckOn(resolved, reason, { req = null, pick = null } = {}) {
  const { estimate, customer } = resolved || {};
  alertStuck({ req, page: 'assessment', reason, subject: { type: 'estimate', id: customer && estimate?.id }, customerId: customer?.id, person: customer || {}, pick });
}

// `blocked` holds the times (no answer yet), or is the terminal `gone`, which is not a failure.
const blockedReason = (blocked, reason) => (blocked.state === 'gone' ? null : reason);

function send(res, resolved) {
  return resolved.status ? res.status(resolved.status).json(resolved.body) : res.json(resolved.body);
}

function customerBookingAddress(customer) {
  return inspection().customerAddressFields(customer);
}

function zoneAddressFor(customer) {
  return inspection().zoneFunnelInputs(customerBookingAddress(customer));
}

router.get('/:token', readLimiter, async (req, res, next) => {
  try {
    const resolved = await resolveRequest(req.params.token);
    if (resolved.body) return send(res, resolved);
    const setup = await bookingSetup(resolved.customer, resolved.lead, resolved.leadId);
    if (setup.blocked) {
      alertStuckOn(resolved, blockedReason(setup.blocked, 'times_failed'), { req });
      return res.json(setup.blocked);
    }
    let availability = null;
    try {
      const built = await inspection().buildAvailabilityForLead(setup.location, {
        ...setup.range, config: setup.config, duration: setup.catalog.durationMinutes, offer: true,
        address: customerBookingAddress(setup.customer), customer: setup.customer, leadId: setup.leadId,
      });
      availability = built ? inspection().shapeAvailability(built, setup.range) : null;
    } catch (err) {
      logger.error(`[estimate-assessment] availability failed for estimate ${resolved.estimate.id}: ${err.code || err.name || 'error'}`);
    }
    alertStuckOn(resolved, emptyTimesReason(availability), { req });
    return res.json({
      state: 'ok',
      lead: resolved.lead,
      availability,
      needs_address: false,
      selfServeNotice: true,
      durationMinutes: setup.catalog.durationMinutes,
    });
  } catch (err) {
    next(err);
  }
});

// The Waves AI date search (the inspection page's own contract): { query } → summary + availability.
router.post('/:token/find-slots', findSlotsLimiter, async (req, res, next) => {
  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  if (!query) return res.status(400).json({ error: 'query required' });
  if (query.length > 500) return res.status(400).json({ error: 'query too long' });
  try {
    const resolved = await resolveRequest(req.params.token);
    if (resolved.body) return send(res, resolved);
    const setup = await bookingSetup(resolved.customer, resolved.lead, resolved.leadId);
    if (setup.blocked) return sendBlocked(res, setup.blocked);
    const { parseWhen, summarizeWindow } = require('../services/scheduling/parse-when');
    const when = await parseWhen(query, inspection().searchParseOpts(setup.config));
    let availability = null;
    try {
      availability = await inspection().buildAvailabilityForLead(setup.location, {
        rangeFrom: when.dateFrom, rangeTo: when.dateTo, config: setup.config,
        duration: setup.catalog.durationMinutes, timeOfDay: when.timeOfDay, offer: true,
        address: customerBookingAddress(setup.customer), customer: setup.customer, leadId: setup.leadId,
      });
    } catch (err) {
      logger.error(`[estimate-assessment] find-slots availability failed for estimate ${resolved.estimate.id}: ${err.code || err.name || 'error'}`);
    }
    if (!availability) return res.status(503).json({ error: 'Slot search is unavailable right now. Please pick from the times below.' });
    const slotCount = (availability.days || []).reduce((n, d) => n + (Array.isArray(d.slots) ? d.slots.length : 0), 0);
    return res.json({
      summary: summarizeWindow(when, { count: slotCount, nearby: availability.nearby }),
      understood: when.understood,
      window: { date_from: when.dateFrom, date_to: when.dateTo },
      time_of_day: when.timeOfDay,
      availability: inspection().shapeAvailability(availability, setup.range),
    });
  } catch (err) {
    next(err);
  }
});

// 409 SLOT_TAKEN with fresh times from `setup` (a bookingSetup answer). A setup that can no longer reach times
// answers the page's state for it (gone) or the 409 with no times.
async function sendSlotTaken(res, setup, error) {
  if (setup.blocked?.state === 'gone') return res.json(setup.blocked);
  let refreshed = null;
  if (!setup.blocked) {
    try {
      refreshed = await inspection().buildAvailabilityForLead(setup.location, {
        ...setup.range, config: setup.config, duration: setup.catalog.durationMinutes,
        address: customerBookingAddress(setup.customer), customer: setup.customer, leadId: setup.leadId,
      });
    } catch (err) {
      logger.warn(`[estimate-assessment] refresh availability failed: ${err.code || err.name || 'error'}`);
    }
  }
  return res.status(409).json({
    error: error || (refreshed ? 'That time is no longer open. Here are the latest available times.' : 'That time is no longer open.'),
    code: 'SLOT_TAKEN',
    availability: refreshed ? inspection().shapeAvailability(refreshed, setup.range) : null,
  });
}

// 409 SLOT_TAKEN for the estimate and its linked lead as they are NOW: the link is resolved again, so a relink or a
// changed service interest during this request never offers the old line's times (a retry would refuse them). An
// estimate that stopped qualifying answers the page's own state for it.
async function sendSlotTakenNow(token, res, error) {
  const again = await resolveRequest(token);
  if (again.body) return send(res, again);
  return sendSlotTaken(res, await bookingSetup(again.customer, again.lead, again.leadId), error);
}

// The booking transaction's re-check of this page's preflight read (AGENTS.md: the commit re-checks it on the locked
// row), under the per-estimate lock createSelfBooking takes (callbackVisit.estimateGuard): the estimate, share-locked,
// still open and customer-viewable for the same customer; its call-side verdict held under lock; still eligible on
// this transaction (not grouped or drafted from a visit, the customer's address still the estimate's property, no
// open assessment: 'booked'; no Waves Assessment completed while the estimate was prepared). 'ok', 'booked' or 'ineligible'.
function estimateGuardFor(estimate, customerId) {
  return {
    estimateId: estimate.id,
    revalidate: async (trx) => {
      const pub = estimatePublic();
      const fresh = await trx('estimates').where({ id: estimate.id }).forShare().first();
      if (!fresh || String(fresh.customer_id || '') !== String(customerId)
        || !pub.isEstimateCustomerViewable(fresh) || !pub.isEstimateAcceptActive(fresh)) return 'ineligible';
      if (await require('../utils/estimate-claim-sql').callSideBlockedUnderLock(trx, fresh)) return 'ineligible';
      const eligibility = await assessmentEligibility(fresh, parseEstimateData(fresh.estimate_data), trx);
      if (eligibility.state !== 'ok') return eligibility.state === 'already_booked' ? 'booked' : 'ineligible';
      return 'ok';
    },
  };
}

// The booking transaction's line re-check (pre-push P0). The slot was built for the line of the lead linked when the
// request started. The estimate guard holds the estimate row on this transaction; here the link is resolved again on
// it (the pointing lead rows held: a relink waits) and that lead's line is read on it (inspection
// assessmentLineUnchanged: strict, the lead row held). Another lead with another line, or a changed interest,
// refuses the slot: 409 SLOT_TAKEN and fresh times. Not live: no line was read for the build, nothing is read here.
async function lineUnchangedUnderLock(conn, { estimate, customer, lineScope }) {
  if (!require('../services/scheduling/line-technician').lineMapLive()) return true;
  const fresh = await conn('estimates').where({ id: estimate.id }).first('estimate_data');
  const leadId = await require('../services/estimate-consultation-offer')
    .linkedLeadIdFor(estimate.id, parseEstimateData(fresh?.estimate_data), conn, { lock: true });
  return inspection().assessmentLineUnchanged(conn, { lineScope, customer, leadId });
}

// The lead a booking's shadow row compares with: the request's own (live), else a read the recorder runs after the
// booking, best-effort (line-technician shadowLeadId).
function shadowLeadFor(resolved, leadId) {
  return leadId || (() => require('../services/estimate-consultation-offer').linkedLeadIdFor(resolved.estimate.id, resolved.data));
}

// The estimate the visit was booked from, for the office (internal notes, never customer-visible).
function officeNote(estimate, customerNote) {
  const number = String(estimate.estimate_slug || '').replace(/[^A-Za-z0-9-]/g, '') || String(estimate.id).split('-')[0].toUpperCase();
  return [`Booked from estimate ${number}.`, customerNote ? `Customer note: ${customerNote}` : null].filter(Boolean).join(' ');
}

// POST /:token — body { date: 'YYYY-MM-DD', time: 'HH:00', notes? }: books the free Waves Assessment.
router.post('/:token', commitLimiter, async (req, res, next) => {
  const { date, time, notes, invalid } = inspection().parseCommitBody(req.body);
  if (invalid) return res.status(400).json({ error: 'date (YYYY-MM-DD) and time (HH:00) required' });
  const pick = { date, startTime: time };
  let resolved = null;
  try {
    resolved = await resolveRequest(req.params.token);
    if (resolved.body) return send(res, resolved);
    const setup = await bookingSetup(resolved.customer, resolved.lead, resolved.leadId);
    if (setup.blocked) {
      alertStuckOn(resolved, blockedReason(setup.blocked, 'confirm_failed'), { pick });
      return sendBlocked(res, setup.blocked);
    }
    const windowFailure = inspection().commitWindowFailure(date, setup.range, setup.catalog);
    if (windowFailure) return res.status(windowFailure.status).json({ error: windowFailure.error });

    // Anti-forgery: the slot must be in a fresh single-day build at the catalog duration. The line this commit books
    // on is read once: the build and the booking transaction's re-check (slotGuard) use it.
    const lineScope = await inspection().assessmentServiceLines(setup.customer, setup.leadId);
    const day = await inspection().buildAvailabilityForLead(setup.location, {
      rangeFrom: date, rangeTo: date, config: setup.config, duration: setup.catalog.durationMinutes,
      address: customerBookingAddress(setup.customer), customer: setup.customer, leadId: setup.leadId, lineScope, makeRoomTargetStart: time,
    });
    const slot = inspection().findSlotIn(day, date, time);
    if (!slot) return sendSlotTakenNow(req.params.token, res);

    // Same south-zone per-truck owner rule B + service-line re-check as inspection-public.js.
    const { truckMayTakeDate } = require('../services/scheduling/zone-day-funnel');
    const slotGuard = async (conn, { zone = null } = {}) => (await truckMayTakeDate(conn, {
      estimateZone: zone, date, technicianId: slot.technician_id ?? null,
    })) && lineUnchangedUnderLock(conn, { estimate: resolved.estimate, customer: resolved.customer, lineScope });
    const zoneAddress = (cust) => zoneAddressFor(cust);

    const result = await inspection().bookAssessmentVisit({
      booking: setup.booking,
      date,
      bookingSlot: slot,
      custRow: resolved.customer,
      catalog: setup.catalog,
      bookingLocation: setup.location,
      source: SOURCE,
      alertLabel: ALERT_LABEL,
      estimateGuard: estimateGuardFor(resolved.estimate, resolved.customer.id),
      slotGuard,
      zoneAddress,
      lineLeadId: shadowLeadFor(resolved, setup.leadId),
    });
    if (!result.ok) {
      if (result.code === 'ESTIMATE_CHANGED') {
        // The estimate stopped qualifying inside the booking transaction (closed, call-side blocked or moved): the
        // page's own answer for it now.
        const again = await resolveRequest(req.params.token);
        if (again.body) return send(res, again);
      }
      if (result.code === 'ALREADY_BOOKED') {
        // The per-customer assessment lane caught one: answer with the visit that holds it, read afresh.
        const visit = await inspection().findOpenVisit(db, resolved.customer.id, { assessmentOnly: true });
        if (visit) return res.json(await alreadyBookedBody(visit, resolved.lead));
      }
      // The county-roll address refusal: every other time would be refused too, so it is never a taken slot.
      if (result.code === 'ADDRESS_UNVERIFIED') {
        alertStuckOn(resolved, 'address_unverified', { pick });
        return res.status(409).json(inspection().addressUnverifiedBody(result.error));
      }
      // A slot race, the customer's pin moved under the booking fence, or the line changed (a relink, a changed
      // service interest): fresh times at the current pin, for the estimate and its linked lead as they are NOW.
      if (result.status === 409) return sendSlotTakenNow(req.params.token, res, result.error);
      alertStuckOn(resolved, failedStatusReason(result.status), { pick });
      return res.status(result.status || 500).json({ error: result.error });
    }
    return res.json(await inspection().finishCommittedBooking({
      result, notes: officeNote(resolved.estimate, notes), date, bookingSlot: slot,
    }));
  } catch (err) {
    next(err);
    alertStuckOn(resolved, 'confirm_failed', { pick });
  }
});

// /data's `assessmentFirst` for an estimate the customer is viewing, or null: the same eligibility this page applies
// (never offered where the page would answer gone or already_booked). `open` is /data's own accept-active verdict
// (never a staff, draft or document render). Never throws.
async function assessmentFirstFor(estimate, { open = false, estimateData = null } = {}) {
  try {
    if (!open || !estimate?.token) return null;
    const eligibility = await assessmentEligibility(estimate, estimateData || parseEstimateData(estimate.estimate_data));
    if (eligibility.state !== 'ok') return null;
    // The service area at the customer's stored pin, with no network call (service-area.js isInServiceAreaBox, the
    // canonical no-lookup check; the booking page adds the county lookup), so the page never offers a property the
    // booking page refuses for its location. A customer with no saved pin is judged by the booking page.
    const { latitude, longitude, zip } = eligibility.customer;
    if (latitude != null && longitude != null && !require('../services/service-area').isInServiceAreaBox(latitude, longitude, { zip })) {
      return null;
    }
    return { url: `/estimate/${encodeURIComponent(estimate.token)}/assessment` };
  } catch (err) {
    logger.warn(`[estimate-assessment] offer skipped for estimate ${estimate?.id}: ${err.code || 'error'}`);
    return null;
  }
}

router._internals = { assessmentEligibility, assessmentFirstFor, estimateGuardFor, resolveEstimate, officeNote, SOURCE, ALERT_LABEL };

module.exports = router;
