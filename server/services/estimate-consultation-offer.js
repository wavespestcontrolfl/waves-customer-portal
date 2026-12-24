/**
 * "Want us to come look first?" consultation offer on estimates
 * (consultation-first lane, owner ruling 2026-09-23: for recurring-plan
 * leads a free on-site consultation is the preferred path and the estimate
 * is the fallback). Links to the SAME /inspection/:token self-booking page
 * the recurring-lead new_lead email offers (lead-consultation-email-block.js).
 *
 * buildEstimateConsultationOffer is the estimate PAGE's offer,
 * dark behind GATE_ESTIMATE_CONSULTATION_OFFER plus the /inspection page's
 * GATE_LEAD_INSPECTION_LINK: the long URL with no channel claim and no
 * write of any kind (a public GET stays read-only). It never throws — any
 * ineligibility or error is null and the page renders without the section.
 */

const db = require('../models/db');
const logger = require('./logger');
const { estimateConsultationOfferLive, leadInspectionLinkLive } = require('../config/feature-gates');
const { leadLinkRefusal, consultationUrlForLead } = require('./lead-consultation-link');
const { leadEligibleForConsultationWithNotes } = require('./lead-recurring-intent');
const { hadCompletedAssessmentLook } = require('./assessment-booking');
const { streetKey, normalizeZip, unitKey, streetEmbeddedUnitKey } = require('./customer-properties');
const { parseRawAddress } = require('../utils/address-normalizer');

// The strong-linkage set the accept handler's own re-lock condition on
// (server/routes/estimate-public.js, e.g. its accept transaction and
// decline path): 'sid' (call SID) or 'stamp' (marker-stamped) — a weak or
// absent linkage is never trusted to identify a real lead for this offer.
const STRONG_LEAD_LINKAGES = ['sid', 'stamp'];

// Whether the estimate's property is the one the /inspection page would book
// at (Codex #4853 r2 P1) — the page's own profileMatchesAddress rule: same
// canonical street, same unit, and the same zip. A grouped
// estimate or a staff address revision keeps the lead link but not the
// lead's address, and must not book a consultation at another property.
function sameProperty(estimateAddress, pageAddress) {
  if (!estimateAddress || !pageAddress?.line1) return false;
  const est = parseRawAddress(String(estimateAddress));
  const estLine1 = est.line1 || String(estimateAddress).split(',')[0];
  const key = streetKey(estLine1);
  if (!key || streetKey(pageAddress.line1) !== key) return false;
  const unitOf = (line1, line2) => unitKey(line2 || '') || streetEmbeddedUnitKey(line1);
  if (unitOf(estLine1, null) !== unitOf(pageAddress.line1, pageAddress.line2)) return false;
  // Locality evidence is required (Codex #4853 r3 P0): the page's rule
  // takes an equal zip or nearby coordinates, and the estimate carries no
  // coordinates — so both zips must be present and equal. "100 Main St"
  // exists in more than one town.
  const estZip = normalizeZip(est.zip);
  return Boolean(estZip) && estZip === normalizeZip(pageAddress.zip);
}

// The slot probe can resolve an address through the geocoder and a county
// lookup (tens of seconds when a provider is slow). The offer is optional,
// so it never waits past this budget (Codex #4918 r1 P2): the estimate
// page's first load and the gone-quiet email send — one job in a
// sequential batch holding the follow-up lock — go ahead without it. The
// probe is read-only, so letting it finish in the background is harmless.
const PROBE_BUDGET_MS = 3000;
const PROBE_TIMED_OUT = Symbol('probe-timed-out');
function withinProbeBudget(promise) {
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve(PROBE_TIMED_OUT), PROBE_BUDGET_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, budget]).finally(() => clearTimeout(timer));
}

// The budget abandons a slow probe but cannot cancel it (the geocoder,
// county lookup and slot computation take no abort signal), so a provider
// slowdown would otherwise stack one background probe per gone-quiet job
// or page load (Codex #4918 r8 P2). Probes in flight — abandoned ones
// included, released only when the underlying work settles — are capped;
// past the cap the offer is simply omitted and no new probe starts.
const MAX_PROBES_IN_FLIGHT = 3;
let probesInFlight = 0;
function startBoundedProbe(run) {
  if (probesInFlight >= MAX_PROBES_IN_FLIGHT) return null;
  probesInFlight += 1;
  const probe = Promise.resolve().then(run);
  // Deliberate fire-and-forget: frees the slot when the work settles. The
  // caller observes the result itself; this only logs a rejection (never its
  // message — a geocoder error can carry an address).
  void probe.finally(() => { probesInFlight -= 1; })
    .catch((err) => logger.warn(`[estimate-consultation-offer] slot probe rejected (${err?.name || 'Error'})`));
  return probe;
}

// The lead an estimate belongs to. The link the admin estimate tool writes
// is the lead-side pointer leads.estimate_id (estimate-lead-linkage.js reads
// it for attribution); only estimator-engine call drafts and commercial
// proposals stamp estimate_data.lead_id with a strong lead_linkage — none of
// the 234 estimates sent in the 90 days to 2026-09-26 carried one, so the
// stamp alone left the offer inert. Both sources count; more than one live
// lead pointing at the estimate, or a pointer and a stamp naming different
// leads, is ambiguous and yields none. `lock` (a booking transaction's
// re-check): the pointing lead rows are held FOR UPDATE on `conn`, so a
// relink of the lead in hand waits for that transaction.
async function linkedLeadIdFor(estimateId, estimateData, conn = db, { lock = false } = {}) {
  const candidates = new Set();
  if (estimateId) {
    const pointingRows = conn('leads').where({ estimate_id: estimateId }).whereNull('deleted_at').limit(2);
    const pointing = await (lock ? pointingRows.forUpdate() : pointingRows).pluck('id');
    pointing.forEach((id) => candidates.add(String(id).toLowerCase()));
  }
  // Lowercased on both sides: uuids compare case-insensitively in Postgres,
  // so one lead written in two cases is still one candidate.
  if (estimateData?.lead_id && STRONG_LEAD_LINKAGES.includes(estimateData?.lead_linkage)) {
    candidates.add(String(estimateData.lead_id).toLowerCase());
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}

// The lead a consultation offer on this estimate may invite, or null. The
// caller checks its own gate first; this checks the /inspection page's gate
// and everything else:
//   - accept-active (the caller's verdict) and quote-first: not drafted
//     from a visit (estimate_data.scheduled_service_id — the assessment
//     pre-draft already had its look, Codex #4853 r2 P1) and not grouped
//     (estimate_group_id spans properties), and not a one-time-only quote
//     (quoteIsOneTimeOnly, whatever plan the lead asked about);
//   - an unambiguous linked lead (linkedLeadIdFor) that is still the
//     estimate's contact, passes leadLinkRefusal and wants a recurring plan;
//   - the page's probe finds an open slot (#4853 r1 P2) at the address it
//     resolved, which must be this estimate's property (r2 P1, r3 P0);
//   - AFTER the probe (up to PROBE_BUDGET_MS), a fresh re-read of the
//     estimate and lead re-judged against the same rules (finalEligibility,
//     Codex #4918 r5 P2) — the caller's acceptActive and every row read
//     above can go stale during the probe.
// Throws on unexpected errors — callers fail soft.
async function estimateConsultationLead({ estimate, estimateData, acceptActive, context } = {}) {
  if (!leadInspectionLinkLive() || !acceptActive || !estimate) return null;
  if (quoteOffersNoVisit(estimate, estimateData)) return null;
  const leadId = await linkedLeadIdFor(estimate.id, estimateData);
  if (!leadId) return null;

  const lead = await db('leads').where({ id: leadId }).whereNull('deleted_at')
    .first('id', 'phone', 'email', 'service_interest', 'service_key', 'status', 'converted_at', 'customer_id', 'is_commercial', 'is_residential', 'transcript_summary', 'extracted_data');
  if (!lead) return null;
  // The pointer is editable on its own (PUT /api/admin/leads/:id), so the
  // lead must still be the estimate's contact (Codex #4906 r1 P1): the
  // same customer, or the same phone or email — the rule attaching a lead
  // to an estimate uses (lead-estimate-link.js).
  const { leadMatchesEstimateContact } = require('./lead-estimate-link');
  if (!leadMatchesEstimateContact(lead, estimate)) return null;
  if (await leadLinkRefusal(lead)) return null;
  if (!(await leadEligibleForConsultationWithNotes(db, lead, { estimate, estimateData }))) return null;

  const { computeConsultationSlotsForLead } = require('../routes/inspection-public')._internals;
  const probe = startBoundedProbe(() => computeConsultationSlotsForLead(lead.id, { count: 1 }));
  if (!probe) {
    logger.warn(`[estimate-consultation-offer] ${MAX_PROBES_IN_FLIGHT} slot probes already in flight — no offer for lead ${lead.id}`);
    return null;
  }
  const result = await withinProbeBudget(probe);
  if (result === PROBE_TIMED_OUT) {
    logger.warn(`[estimate-consultation-offer] slot probe exceeded ${PROBE_BUDGET_MS}ms for lead ${lead.id} — no offer`);
    return null;
  }
  if (!result.ok || result.slots.length === 0) return null;
  if (!sameProperty(estimate.address, result.address)) return null;

  // Recheck estimate state after the availability probe (Codex #4918 r5
  // P2): the probe above can take up to PROBE_BUDGET_MS, during which the
  // estimate can be accepted/declined/expired, or gain a linkage/reprice/
  // address hold (estimateOffCustomerSurface markers), and the lead's own
  // contact fields (email included) can change — every snapshot this
  // function was handed or has read so far (`estimate`, `estimateData`,
  // `acceptActive`, `lead`) is now stale. Re-read the estimate and lead
  // fresh and re-run the SAME eligibility this function already checked
  // above, single-sourced in finalEligibility, before returning anything a
  // caller will mint a bearer token for (the page) or email one (the
  // gone-quiet follow-up) — both consultation surfaces share this helper
  // and never re-derive eligibility themselves. The page mints right after
  // this. The email runs this once a gone-quiet job has passed the engine's
  // own checks, records `context`, and re-runs finalEligibility after the
  // engine's claim (reconfirmConsultationLead).
  const fresh = await finalEligibility(estimate.id, leadId, result.address, result.addressInputs);
  if (fresh && context) {
    Object.assign(context, {
      estimateId: estimate.id, leadId, probedAddress: result.address, addressInputs: result.addressInputs,
    });
  }
  return fresh;
}

// Every read of the final check comes from ONE read-only REPEATABLE READ
// snapshot (Codex #4918 r16–r21): a sequence of reads always leaves some
// read stale against the ones after it, so the check reads one consistent
// state instead — the estimate, its linkage, the lead-wide booking state,
// the trusted customer, the refusal and the lead's contact all as of the
// same instant. The engine's gone-quiet send shares the snapshot with its
// own last estimate and opt-out reads.
const FINAL_CHECK_SNAPSHOT = { isolationLevel: 'repeatable read', readOnly: true };

// Owner 2026-12-24: the free visit is offered only on a quote that includes a recurring plan. Judged by the quote's own
// content, never its service_interest label (most read just "Pest Control"): the page's and the accept's own one-time
// verdict (isStructuralOneTimeOnlyEstimate), unless the priced container still holds a recurring line. A mixed quote and
// a one-time-or-recurring choice both carry recurring content and keep the offer. A quote that shows neither keeps it too
// and is logged, so a recurring customer never loses it to a shape this cannot read.
const RECURRING_AMOUNT_KEYS = ['monthly', 'mo', 'monthlyTotal', 'monthlyAfterDiscount', 'annual', 'ann', 'annualTotal', 'annualAfterDiscount'];
const hasRecurringAmount = (row) => RECURRING_AMOUNT_KEYS.some((key) => Number(row?.[key]) > 0);

function quoteIsOneTimeOnly(estimate, estimateData) {
  try {
    const data = estimateData || {};
    const container = require('./estimate-result-container').storedEstimateContainer(data, { pricingAuthority: estimate.pricing_authority }) || {};
    const recurringRows = [container.lineItems, container.recurring?.services, container.results?.recurring?.services]
      .filter(Array.isArray).flat();
    if (Number(estimate.monthly_total) > 0 || Number(estimate.annual_total) > 0 || recurringRows.some(hasRecurringAmount)) return false;
    if (require('../routes/estimate-public').isStructuralOneTimeOnlyEstimate(data, estimate)) return true;
    logger.info(`[estimate-consultation-offer] estimate ${estimate.id}: no recurring plan or one-time price found, free visit kept`);
  } catch (err) {
    logger.warn(`[estimate-consultation-offer] estimate ${estimate?.id}: recurring plan check failed, free visit kept (${err.code || err.name || 'error'})`);
  }
  return false;
}

// The quote's own rules, judged before the probe and again after it: drafted from a visit, spanning properties, or
// one-time only.
function quoteOffersNoVisit(estimate, estimateData) {
  return Boolean(estimateData?.scheduled_service_id || estimate.estimate_group_id) || quoteIsOneTimeOnly(estimate, estimateData);
}

// Owner 2026-12-02: a non-member pays the $75 rodent inspection, so an estimate for rodent work only never offers them
// the free visit. A mixed estimate keeps it, and an active WaveGuard member always does.
async function rodentInspectionFeeApplies(conn, estimate, estimateData) {
  const { inferEstimateServiceLines, structuredServiceLinesFromData } = require('./estimate-service-lines');
  const current = { ...estimate, estimate_data: estimateData };
  // The structured reader also sees sold add-ons (Web Sweep) next to a recurring line.
  const lines = [...inferEstimateServiceLines(current), ...structuredServiceLinesFromData(current)];
  if (!lines.length || lines.some((line) => line.key !== 'rodent')) return false;
  return !(await require('./waveguard-existing-services').isActivePlanCustomer(conn, estimate.customer_id, { strict: true }));
}

// The last step of finalEligibility: the lead's contact and intent, read in the same snapshot, then the look rule.
async function freshRecurringLead(trx, leadId, freshEstimate, freshEstimateData = null) {
  // The lead's contact and intent — from the same snapshot, so it is the
  // same lead state the booking-state and refusal checks above judged
  // (Codex #4918 r18/r20: call-origin proof, status, address and contact
  // can no longer move between those checks and this read).
  const freshLead = await trx('leads').where({ id: leadId }).whereNull('deleted_at')
    .first('id', 'phone', 'email', 'service_interest', 'service_key', 'status', 'converted_at', 'customer_id', 'is_commercial', 'is_residential', 'transcript_summary', 'extracted_data');
  if (!freshLead) return null;
  const { leadMatchesEstimateContact } = require('./lead-estimate-link');
  if (!leadMatchesEstimateContact(freshLead, freshEstimate)) return null;
  if (!(await leadEligibleForConsultationWithNotes(trx, freshLead, { estimate: freshEstimate, estimateData: freshEstimateData }))) return null;
  // The look already happened (a Waves Assessment completed while this estimate was prepared): the lead link would
  // book a second free one. The lead is the estimate's contact (leadMatchesEstimateContact, customer_id included), so
  // the estimate's customer is the lead's. Last, so nothing else waits on this read.
  if (await hadCompletedAssessmentLook(trx, freshEstimate)) return null;
  if (await rodentInspectionFeeApplies(trx, freshEstimate, freshEstimateData)) return null;
  return freshLead;
}

// The final, post-probe eligibility re-check — a fresh read of the
// estimate and lead rows, re-judged against the same rules
// estimateConsultationLead applies above. Kept single-sourced so a rule
// added to either check never drifts between the pre-probe and post-probe
// passes. Runs inside the caller's snapshot `trx`, or opens its own.
async function finalEligibility(estimateId, leadId, probedAddress, probedAddressInputs, trx = null) {
  if (!trx) {
    return db.transaction(
      (snapshot) => finalEligibility(estimateId, leadId, probedAddress, probedAddressInputs, snapshot),
      FINAL_CHECK_SNAPSHOT,
    );
  }
  const { isEstimateAcceptActive } = require('../routes/estimate-public');
  const freshEstimate = await trx('estimates').where({ id: estimateId }).first();
  if (!freshEstimate || !isEstimateAcceptActive(freshEstimate)) return null;
  let freshEstimateData = freshEstimate.estimate_data;
  if (typeof freshEstimateData === 'string') {
    try { freshEstimateData = JSON.parse(freshEstimateData); } catch { freshEstimateData = null; }
  }
  if (quoteOffersNoVisit(freshEstimate, freshEstimateData)) return null;
  // The estimate's address can change during the probe too; the slot the
  // probe found must still be at the estimate's own property.
  if (!sameProperty(freshEstimate.address, probedAddress)) return null;

  // The linkage itself can change during the probe (leads.estimate_id
  // removed or reassigned, a second lead attached, the stamped lead_id
  // replaced): the fresh linkage must still name exactly this lead.
  const freshLeadId = await linkedLeadIdFor(freshEstimate.id, freshEstimateData, trx);
  if (!freshLeadId || String(freshLeadId).toLowerCase() !== String(leadId).toLowerCase()) return null;

  // What /inspection/:token would do with this lead now (Codex #4918
  // r17/r18): its lead-wide state must still allow a booking (an assessment
  // or visit booked meanwhile means already_booked/converted), and what its
  // booking address resolves from — the lead's own address, its trusted
  // customer's, which customer that is — must be what the probe resolved
  // from (compared, never re-geocoded). Missing probe inputs fail closed.
  const { currentBookingState } = require('../routes/inspection-public')._internals;
  const booking = await currentBookingState(leadId, trx);
  if (!booking?.bookable || !probedAddressInputs || booking.addressInputs !== probedAddressInputs) return null;
  if (await leadLinkRefusal(booking.lead, trx)) return null;

  return freshRecurringLead(trx, leadId, freshEstimate, freshEstimateData);
}

// The estimate page's offer: its own gate, then the shared eligibility. The
// long URL with NO channel claim (unverified delivery) and no write — a
// public GET stays read-only.
async function buildEstimateConsultationOffer({ estimate, estimateData, acceptActive } = {}) {
  try {
    if (!estimateConsultationOfferLive()) return null;
    const lead = await estimateConsultationLead({ estimate, estimateData, acceptActive });
    if (!lead) return null;
    const url = consultationUrlForLead(lead.id);
    return url ? { url } : null;
  } catch (err) {
    logger.warn(`[estimate-consultation-offer] build failed for estimate ${estimate?.id}: ${err.message}`);
    return null;
  }
}

// estimateConsultationLead is exported for its SECOND caller
// (server/services/estimate-email-consultation-offer.js, the
// estimate.engage_gone_quiet follow-up email's own consultation-offer
// link, owner ruling 2026-09-26) — the same shared eligibility this
// module's own page offer above already uses, never re-derived.
// The probe-free final check, re-run by a caller that awaits more work
// (the engine's send checks and claim, a short-link mint) between
// eligibility and the send (Codex #4918 r9/r12). `context` is what
// estimateConsultationLead recorded.
async function reconfirmConsultationLead(context, trx = null) {
  if (!context?.leadId || !leadInspectionLinkLive()) return null;
  return finalEligibility(context.estimateId, context.leadId, context.probedAddress, context.addressInputs, trx);
}

module.exports = {
  buildEstimateConsultationOffer,
  estimateConsultationLead,
  reconfirmConsultationLead,
  // The one rule for "the lead this estimate belongs to" (also read by the
  // email division's payload builders).
  linkedLeadIdFor,
  rodentInspectionFeeApplies,
  quoteIsOneTimeOnly,
  // The one "same property" rule (also the commercial first visit's signed-premises check, commercial-first-visit.js,
  // and the estimate-token assessment page's, estimate-assessment-public.js).
  sameProperty,
  PROBE_BUDGET_MS,
  FINAL_CHECK_SNAPSHOT,
  _test: { sameProperty, linkedLeadIdFor, finalEligibility, PROBE_BUDGET_MS, MAX_PROBES_IN_FLIGHT, probesInFlight: () => probesInFlight },
};
