/**
 * Public consultation-booking routes — /api/public/inspection/:token.
 *
 * "Book with Adam" (scope doc lead-inspection-link-scope.md §3): a lead-
 * scoped deep link that books the free Waves Assessment (owner ruling
 * 2026-09-08: an assessment is NOT a win — see services/assessment-booking.js)
 * without calling the office. Modeled directly on reservice-public.js — same
 * shell, same anti-forgery model (fresh single-day availability rebuild in
 * place of the funnel's signed-offer HMAC), same rate limits and privacy
 * posture — but scoped to a LEAD rather than a standing customer token.
 *
 * Token: mintLeadConsultationToken/verifyLeadConsultationToken
 * (utils/lead-consultation-token.js) — a 14-day HMAC carrying the lead id in
 * the token itself (`<leadId>.<exp>.<sig>`), namespaced apart from the
 * lead-prefill token so the two are never interchangeable. Whole surface is
 * dark behind GATE_LEAD_INSPECTION_LINK (leadInspectionLinkLive(), strict
 * `=== 'true'`, read at call time) — every route 404s while off. The gate
 * check is the router's FIRST middleware, ahead of every rate limiter, so a
 * probe hammering the dark route always sees a uniform 404 and never a
 * revealing 429 (Codex pre-push P0, 2026-09-24) — the per-handler checks
 * below are kept too, as a second line of defense for anything that ever
 * calls a handler directly.
 *
 * A well-formed but past-TTL token answers `{ state: 'expired' }` (200) so
 * the page can say so; a malformed/mis-signed token 404s like an unknown
 * customer token everywhere else in this route family. Distinguishing the
 * two re-verifies with nowSec pinned to 0 (the mint's `exp` is always a
 * positive unix-seconds value, so `exp < 0` never trips — this isolates the
 * TTL check from the signature/shape check without touching the shared
 * token util, whose verify contract is otherwise unchanged).
 *
 * GET  /:token — lead identity (masked) + availability. States: `ok`;
 *   `already_booked` (an open, non-terminal Waves Assessment visit already
 *   exists for the lead's customer — hand back its /reschedule link);
 *   `converted` (the lead converted, or already has a future booked
 *   NON-assessment visit — same shape as already_booked); `gone` (lead
 *   deleted/missing). Availability needs coordinates: the lead's linked
 *   customer's stored coords, else a geocode of whichever address is on
 *   file (customer row first, then the lead's own fields); with no address
 *   at all (or an address that fails to resolve), `availability: null` and
 *   `needs_address: true` — the page asks for one via POST /:token/availability
 *   before showing times. `resolveEligibility` (the already_booked/converted/
 *   gone logic) and `resolveServiceAddress` (the address resolution) are
 *   shared with the commit path below, so both GET and POST answer from the
 *   exact same rules — see each function's own comment.
 *
 * POST /:token/availability — address-first availability for a lead with no
 *   address on file yet (or whose stored one won't resolve). Same out-of-area
 *   stop as the commit, and the same address_unresolved/out_of_area split
 *   (a geocode failure is recoverable — the form stays up — an actually-
 *   resolved location outside the service area is not). Does not persist
 *   anything — the address is stored only when the visit actually books.
 *
 * POST /:token/find-slots — the same natural-language search reservice uses,
 *   plus an optional `address` field for a lead with none on file yet (the
 *   address gate may not have resolved one into `needs_address:false` before
 *   the customer tries the AI search box).
 *
 * POST /:token — commit. Idempotent: a lead whose customer already holds an
 *   open assessment short-circuits to the same `already_booked` shape (200)
 *   instead of a second visit — checked BEFORE geocoding/creating anything,
 *   and AGAIN under a per-lead advisory lock right before booking (below) so
 *   two concurrent commits can't both pass the pre-lock check and both book.
 *   Address resolution (`resolveServiceAddress`) prefers the stored address
 *   (customer row, then the lead's own fields) but falls through to a
 *   supplied one whenever the stored address is missing OR fails to geocode
 *   — never the reverse. A resolved address that isn't the customer's own
 *   on-file one is written back onto the customer row before booking, so a
 *   fixed-up address isn't asked for again next time. Street-level quality
 *   filtering (no ZIP/city centroids, no partial matches) always applies,
 *   but the geocode itself no longer discards a result for being outside
 *   the service box (`requireInServiceArea: false` — geocoder.js) — that
 *   determination belongs to `checkServiceArea` alone (below), so a
 *   genuinely out-of-box address answers `out_of_area`, never the
 *   misleading `address_unresolved` a swallowed box-reject used to produce
 *   (Codex pre-push P1, 2026-09-24). geocode failure / unparseable input →
 *   422 `address_unresolved` (recoverable — the client keeps the address
 *   form up); an actually-resolved location outside the service area → 422
 *   `out_of_area` (the client stops on the waitlist card); the service-area
 *   check itself unavailable (a Google key is configured but the reverse-
 *   geocode came back empty — provider timeout/outage, never silently
 *   treated as "fine") → 503 `service_area_unavailable` (recoverable — the
 *   client keeps the form up with a "try again" message). Either way
 *   nothing books. checkServiceArea applies uniformly to every resolved
 *   location, including a customer's STORED coordinates, which otherwise
 *   never pass through the geocoder's own box test at all (the short-circuit
 *   branch in resolveServiceAddress returns them directly).
 *
 *   Phase 1 (lock on a per-lead key → re-read the lead + customer fresh via
 *   `trx` → re-run eligibility → provision the customer → COMMIT, releasing
 *   the lock) makes the customer row a durable, visible fact before
 *   anything calls createSelfBooking. NOTHING inside this transaction does
 *   network I/O or opens a second connection (Codex pre-push P1,
 *   2026-09-24) — a Google geocode/county lookup, buildAvailabilityForLead
 *   (always the global `db` connection, plus a gated weather-outlook call
 *   of its own), or resolveEligibility's rescheduleUrlFor (same: hardwired
 *   to the global `db`, no trx parameter to give it) stalling while the
 *   lock is held risks exhausting the connection pool against itself under
 *   load. So: an existing customer's fresh row is never RE-RESOLVED here —
 *   its stored-address fields are compared against the PRE-LOCK snapshot
 *   the pre-lock resolution was actually computed against (`resolved`,
 *   already geocoded + area-checked before the lock was ever taken).
 *   Identical → `resolved` still describes this row, reused outright (an
 *   address that was still empty gets `resolved`'s validated value written
 *   back, a plain trx UPDATE with no new resolution). Different — another
 *   commit changed the row, or the lead linked to a customer, in the
 *   window between the pre-lock read and the lock — fails closed to 422
 *   `address_unresolved`, recoverable: the client retries, and the retry's
 *   own pre-lock read sees the row as it now stands. The chosen SLOT is
 *   re-validated (keeping the matched slot object — technician/end_time
 *   can differ at a different location, not just the start_time) AFTER
 *   this transaction commits and the lock releases, not inside it, for the
 *   same network-I/O reason — a verified unlinked lead reusing an existing
 *   property (resolveOrLinkCustomerForLead, below) can hand back a
 *   location that differs from the lead's own pre-lock one. (key
 *   convention matches admin-agents.js/admin-dashboard.js's
 *   single-hashtext-arg form).
 *
 *   Booking itself goes through booking.js's createSelfBooking with the
 *   internal-only `callbackVisit` option — `isCallback: false` (this is NOT
 *   a re-service warranty callback) and `dedupeLane` left at its TRUE
 *   DEFAULT (Codex pre-push P1, 2026-09-24 — round 4 disabled it here,
 *   fearing a false-hit on an unrelated pest/lawn re-service; round 5 fixes
 *   that at the source instead of opting out of the mechanism entirely):
 *   services/reservice-scheduler.js's `laneForCallbackRow` now classifies
 *   ASSESSMENT_SERVICE_KEY as its own `'assessment'` lane — checked BEFORE
 *   the pest/lawn cases, so an assessment row can never fall through to the
 *   pest default — and `openCallbackExistsForLane`'s query was widened to
 *   also match rows on that service_key. Neither change touches
 *   RESERVICE_LANES itself (reservice-public.js's loadLaneCatalog iterates
 *   that map to build the /reservice page's own two-lane catalog; a third
 *   entry there would wrongly offer "Waves Assessment" as a bookable
 *   RE-SERVICE), and the 'pest'/'lawn' lanes' own query RESULT is
 *   unaffected (an assessment row is now fetched but classifies as
 *   'assessment', so it never matches those lanes' `.some(...)` check) —
 *   reservice-public.js's own tests pass unmodified. With dedupeLane on,
 *   the lane check and the insert both run inside createSelfBooking's
 *   SINGLE insert transaction, on ONE connection, under the reservice-lane
 *   advisory lock keyed `${custId}:${ASSESSMENT_SERVICE_KEY}` (a DIFFERENT
 *   key from the real pest/lawn lanes for the same customer, so no
 *   cross-lane blocking) — genuinely atomic: two concurrent commits at
 *   DIFFERENT slots can no longer both insert (the prior design's separate
 *   phase-2 lock-then-release-then-book-then-recheck could not close this
 *   without either deadlocking or risking pool exhaustion against
 *   createSelfBooking's own second connection — see git history). A
 *   duplicate throws `ALREADY_BOOKED`, mapped here to the SAME `{ state:
 *   'already_booked', visit, rescheduleUrl }` shape GET returns, resolved
 *   against whichever visit survived. The pre-lock idempotent short-circuit
 *   above still exists as a fast path (skips geocoding/address work
 *   entirely for an obviously-already-booked lead) — it is NOT what
 *   prevents the race; the lane dedupe is. The lead gets (or keeps) a
 *   customer row and is linked (`leads.customer_id`) but nothing else on
 *   the lead changes — status/pipeline_stage/
 *   converted_at/member_since all stay untouched, matching
 *   promoteCustomerOnBooking's own isAssessmentServiceType guard and
 *   admin-leads.js's identical assessment posture. The free-text note rides
 *   `scheduled_services.internal_notes` (never `notes`, which is
 *   customer/tech visible) via a best-effort post-commit update, same
 *   posture as reservice-public's reschedule-link lookup. Office alert:
 *   booking.js's internal alert with `alertLabel` swapped to "🔁 Free
 *   consultation self-booked:" — no other customer comms beyond
 *   createSelfBooking's own standard confirmation.
 *
 *   An unlinked lead whose phone matches an existing customer
 *   (`leadContactVerified`) only reuses that customer when the phone is
 *   independently corroborated — an inbound-call lead's caller ID, or an
 *   SMS-delivered token's `channel` claim — never a bare public-form
 *   submission. Otherwise it always gets its own separate prospect profile
 *   and never sees another customer's visit data, reschedule URL, or
 *   booking (Codex pre-push P1, 2026-09-24).
 *
 *   Exception (own intake shell reuse):
 *   the web form mints a customer for the lead seconds before the lead row,
 *   so an unverified lead whose linked customer is provably its OWN
 *   untouched intake shell (leadOwnIntakeShell: new_lead, active, created at
 *   most 10 minutes before the lead, this lead first on it, no billing/
 *   visit/login/merge history, same phone identity and email, no other
 *   lead's provenance, the primary and only live profile of its account,
 *   a complete stored street/city/ZIP, the same unit as the booking) books onto that customer instead of a second row,
 *   with outright (not requires_verification) provenance.
 *
 * POST /:token/waitlist — the out-of-area stop's one-field ask: inserts (or
 *   no-ops on) a newsletter_subscribers row tagged `expansion_waitlist:<county>`
 *   at status `waitlist` — deliberately NOT `active` (buildSubscriberQuery in
 *   newsletter-sender.js selects status='active' with no source exclusion,
 *   so an active row enrols in ordinary newsletter sends, and this token
 *   never proved ownership of the typed email) and NOT `pending` either
 *   (that status has its own live double-opt-in meaning — a future
 *   unrelated admin CSV import matching this email would queue it a REAL
 *   confirmation email). `waitlist` is a new, otherwise-unused value on this
 *   free-text column — invisible to every existing status-keyed query. No
 *   email sent (Codex pre-push P1, 2026-09-24).
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const logger = require('../services/logger');
const { recordPageView } = require('../services/customer-page-views');
const { alertStuck, emptyTimesReason, failedStatusReason } = require('../services/booking-page-alert');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { noStore } = require('../middleware/no-store');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { leadInspectionLinkLive } = require('../config/feature-gates');
const { verifyLeadConsultationToken, smsChannelFor, mintWaitlistTicket, verifyWaitlistTicket } = require('../utils/lead-consultation-token');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { geocodeAddressWithStatus } = require('../services/geocoder');
const { reverseGeocodeCounty, reverseGeocodeLocality } = require('../services/address-validation');
const { isInServiceAreaCounty } = require('../services/call-triage-flags');
const { isInServiceAreaBox, isInServiceAreaCoarseBox } = require('../services/service-area');
const { isExcludedLocality, isExcludedZip, sharedZipNeedsCity } = require('../services/excluded-localities');
const { isAssessmentBooking, scopeToAssessmentBookings, ASSESSMENT_SERVICE_KEY } = require('../services/assessment-booking');
const { isOpenLeadRow } = require('../services/lead-statuses');
// The Waves Assessment's catalog identity for travel-gap padding — shared by
// the offer (buildAvailabilityForLead) and the commit (callbackVisit).
const ASSESSMENT_EXPECTED_IDENTITY = Object.freeze({ catalogServiceKey: ASSESSMENT_SERVICE_KEY, serviceType: 'Waves Assessment' });
const { TERMINAL_STATUSES } = require('../services/waveguard-existing-services');
const { parseRawAddress, leadAddressFields, premiseUnitKey } = require('../utils/address-normalizer');
const { buildRescheduleLink } = require('../services/reschedule-link');
const { truckMayTakeDate, perTruckLive, funnelOn, isFunnelZone } = require('../services/scheduling/zone-day-funnel');
const { leadBookingZone } = require('../services/slot-zone');

// Per-lead advisory-lock namespace for the commit's provisioning/booking
// critical section (see the file header and the commit handler below).
const COMMIT_LOCK_NS = 'inspection_commit';

// Dark-gate check FIRST — before noStore and every rate limiter below, so a
// prober hammering this route while GATE_LEAD_INSPECTION_LINK is off always
// gets a uniform 404, never a 429 that would reveal a rate-limited (and
// therefore real) route (Codex pre-push P0, 2026-09-24).
router.use((req, res, next) => {
  if (!leadInspectionLinkLive()) return res.status(404).json({ error: 'not_found' });
  next();
});

// Lead-token surface — never cacheable (name, phone, address).
router.use(noStore);

// Customer-supplied free text caps ("anything we should know") — mirrors
// reservice-public's MAX_DETAILS_LENGTH.
const MAX_NOTES_LENGTH = 400;

router.use(rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many requests. Please try again in a minute.' },
}));

const commitLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many attempts. Please try again in a minute.' },
});

const findSlotsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many searches. Please try again in a minute.' },
});

// A well-formed-but-expired token still verifies here (nowSec pinned to 0 —
// mint's `exp` is always positive, so the TTL comparison never trips) —
// isolates "expired" from "garbage" without changing the shared token util.
function verifyIgnoringExpiry(token) {
  return verifyLeadConsultationToken(token, 0);
}

function maskPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits ? `***${digits.slice(-4)}` : '';
}

function addressDisplay({ line1, city, zip } = {}) {
  const tail = [city, zip].filter(Boolean).join(' ');
  return [line1, tail].filter(Boolean).join(', ') || null;
}

// The lead-facing identity payload every state shape carries — factored out
// so GET and the commit's eligibility short-circuits (which answer the same
// shapes GET does) can't drift from each other.
function buildLeadPayload(lead, custRow) {
  const hasAddress = !!(custRow?.address_line1 || lead.address);
  const addressDisp = custRow?.address_line1
    ? addressDisplay({ line1: custRow.address_line1, city: custRow.city, zip: custRow.zip })
    : (lead.address ? addressDisplay(leadAddressFields(lead)) : null);
  return {
    first_name: lead.first_name || null,
    phone_masked: maskPhone(lead.phone),
    has_address: hasAddress,
    address_display: addressDisp,
  };
}

// The SINGLE source of truth for loadLead's select list — every field this
// file's lead-row readers use, including `first_contact_channel`
// (leadContactVerified's inbound-call check). loadLead is built by
// spreading this constant, never a separately hand-written column list, so
// the two can never drift apart again (Codex pre-push P1, 2026-09-24:
// loadLead's own select omitted `first_contact_channel`, silently making
// the inbound-call verification branch dead in production — only the
// mocked test row happened to carry the field, so every test passed while
// the real route always fell through to the SMS-channel check). A
// structural test sweeps leadContactVerified / resolveOrLinkCustomerForLead
// / matchExistingAccountProfile's own source for every `lead.<field>` /
// `freshLead.<field>` access and asserts each one is a member here.
const LEAD_ROW_FIELDS = [
  'id', 'first_name', 'last_name', 'phone', 'email', 'address', 'city', 'zip',
  'status', 'customer_id', 'converted_at', 'first_contact_channel', 'twilio_call_sid',
  // leadOwnIntakeShell compares it with the linked customer's created_at.
  'created_at',
];

async function loadLead(dbConn, leadId, { forUpdate = false } = {}) {
  const q = dbConn('leads').where({ id: leadId }).whereNull('deleted_at');
  if (forUpdate) q.forUpdate();
  return q.first(...LEAD_ROW_FIELDS);
}

// The lead's EXISTING customer link, only when it is proven (Codex #4737 P0):
// leads.customer_id can be set from unverified submitted contact info
// (public-quote.js links a quote lead to an existing customer by phone/
// email), so it is never proof of ownership on its own. Trusted only when
// the link holder is verified for the lead's phone (leadContactVerified —
// the originating call's caller ID, or a phone-bound SMS claim) AND that
// phone is the linked customer's own. Anything else is treated as no link:
// none of that customer's address, visits or reschedule links are exposed,
// and a booking goes onto a separate prospect (the existing link is left
// as it is).
const CONSULTATION_PROSPECT_ACTIVITY = 'consultation_prospect';

async function loadTrustedCustomer(dbConn, lead, token) {
  if (!lead?.id) return null;
  // The prospect THIS flow created for this lead (local audit P1): an
  // unverified lead's own booking must be found again on a retry, or every
  // retry would mint another prospect and slip the assessment dedupe. Only
  // this route writes this activity type, so it is server-owned provenance,
  // unlike leads.customer_id.
  const prospect = await provenanceCustomer(dbConn, lead, token);
  const linked = await verifiedLinkedCustomer(dbConn, lead, token);
  // A verified lead link wins over provenance naming ANOTHER account (Codex
  // #4737 r7 P2 — staff relinked the lead); provenance naming the linked
  // customer's own account (an additional property booked here) wins.
  let selected;
  if (linked && prospect) {
    const sameAccount = prospect.id === linked.id
      || (Boolean(linked.account_id) && prospect.account_id === linked.account_id);
    selected = sameAccount ? prospect : linked;
  } else {
    selected = linked || prospect;
  }
  return require('../services/customer-geocode-review').reviewedCustomerLocation(selected, dbConn);
}

// A provenance customer_id can go stale when customer-dedupe.js merges that
// row into a winner elsewhere: the loser is soft-deleted (deleted_at) and
// this file's lead_activities metadata is never rewritten (round-10 P1).
// loadCustomer alone would then quietly lose the prospect — a reopened link
// mints a SECOND prospect and a second consultation can book. Follows
// customer_merge_journal's winner chain (loser_customer_id →
// winner_customer_id, undone_at IS NULL) FROM the id, hop-bounded for a
// chain where the winner was itself later merged elsewhere — never touches
// `customers`, so an id that was never merged costs one indexed lookup and
// nothing more. Returns the resolved winner id, or null when `customerId`
// was never merged (callers keep using the original id, trusted exactly as
// before) — this helper only resolves identity, never a verification
// decision; the winner keeps whatever trust level the caller was already
// applying to the original id.
const MAX_MERGE_CHAIN_HOPS = 8;
// THE outright-trust rule (Codex #4737 r12 pre-push P0 — one predicate
// for every trust decision that skips the verified-phone proof): the
// provenance row names this profile, is not requires_verification, and the
// profile is untouched by any merge (neither merged away nor having
// absorbed another customer).
async function outrightProspect(dbConn, meta, profileId) {
  if (!meta?.customer_id || meta.requires_verification) return false;
  if (String(meta.customer_id) !== String(profileId)) return false;
  if (await mergedWinnerId(dbConn, meta.customer_id)) return false;
  return !(await wonAMerge(dbConn, profileId));
}

// Whether a customer ABSORBED another in a (not undone) merge (Codex #4737
// r11 pre-push P0): a flow-created prospect that won a merge now carries
// the loser's appointments, so its outright trust ends there too.
async function wonAMerge(dbConn, customerId) {
  const row = await dbConn('customer_merge_journal')
    .where({ winner_customer_id: customerId })
    .whereNull('undone_at')
    .first('winner_customer_id');
  return Boolean(row);
}

async function mergedWinnerId(dbConn, customerId) {
  let id = customerId;
  let resolved = null;
  for (let hop = 0; hop < MAX_MERGE_CHAIN_HOPS; hop += 1) {
    const merge = await dbConn('customer_merge_journal')
      .where({ loser_customer_id: id })
      .whereNull('undone_at')
      .orderBy('created_at', 'desc')
      .first('winner_customer_id');
    if (!merge?.winner_customer_id || String(merge.winner_customer_id) === String(id)) break;
    id = merge.winner_customer_id;
    resolved = id;
  }
  return resolved;
}

// The customer the lead's newest provenance names, when trusted: outright
// for a flow-created prospect; under the verified-phone proof for an
// existing account's property (requires_verification — Codex #4737 r7
// pre-push P0). Follows a merged-away id to its winner (mergedWinnerId,
// round-10 P1) so a reopened link finds the prospect again instead of
// minting a second one.
async function provenanceCustomer(dbConn, lead, token) {
  const meta = await latestProvenance(dbConn, lead.id);
  if (!meta?.customer_id) return null;
  const winnerId = await mergedWinnerId(dbConn, meta.customer_id);
  const prospect = await loadCustomer(dbConn, winnerId || meta.customer_id);
  if (!prospect) return null;
  // A merge establishes record identity, not the token holder's authority
  // (Codex #4737 r10 pre-push P0): a merged-away prospect's winner is
  // trusted only under the verified-phone proof, whatever the flag said.
  // Outright trust only for a flow-created prospect untouched by any merge
  // — neither merged away (winnerId) nor absorbing another (wonAMerge).
  if (await outrightProspect(dbConn, meta, prospect.id)) return prospect;
  return (await verifiedForCustomer(lead, prospect, token, dbConn)) ? prospect : null;
}

// leads.customer_id, when the lead's contact is verified for it.
async function verifiedLinkedCustomer(dbConn, lead, token) {
  if (!lead.customer_id) return null;
  const customer = await loadCustomer(dbConn, lead.customer_id);
  if (!customer) return null;
  return (await verifiedForCustomer(lead, customer, token, dbConn)) ? customer : null;
}

// The newest consultation_prospect provenance metadata for a lead, or null.
async function latestProvenance(dbConn, leadId) {
  const row = await dbConn('lead_activities')
    .where({ lead_id: leadId, activity_type: CONSULTATION_PROSPECT_ACTIVITY })
    .orderBy('created_at', 'desc')
    .first('metadata');
  return typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : (row?.metadata || null);
}

// The lead's contact is verified AND the customer is on the lead's phone —
// the profile's own, or (Codex #4737 r7 pre-push P1) any live profile of its
// account: the same account-level phone match that selected the property
// (ensureCustomerAccount + matchExistingAccountProfile), so a reused
// secondary profile with its own phone is found again on reload.
async function verifiedForCustomer(lead, customer, token, dbConn) {
  // Full phone identity, never a last-10 suffix (Codex #4737 r13 pre-push
  // P0): an international number sharing a US number's last ten digits is a
  // different phone.
  const { phoneIdentityKey: last10 } = require('../utils/phone');
  const leadPhone = last10(lead.phone);
  if (!leadPhone) return false;
  let onLeadPhone = last10(customer.phone) === leadPhone;
  if (!onLeadPhone && customer.account_id) {
    const profiles = await dbConn('customers')
      .where({ account_id: customer.account_id })
      .whereNull('deleted_at')
      .select('phone');
    onLeadPhone = profiles.some((row) => last10(row.phone) === leadPhone);
  }
  return onLeadPhone && leadContactVerified(lead, token, dbConn);
}

async function loadCustomer(dbConn, customerId) {
  return dbConn('customers').where({ id: customerId }).whereNull('deleted_at').first(
    'id', 'first_name', 'last_name', 'phone', 'email', 'account_id',
    'address_line1', 'address_line2', 'city', 'state', 'zip', 'latitude', 'longitude'
  );
}

// Every field the commit's phase-1 lock uses to decide whether a fresh
// customer re-read still matches what the pre-lock resolution was computed
// against — round 13 (Codex pre-push P1, 2026-09-24): re-resolving a
// changed address under the lock would mean a geocode/county network call
// while holding it, never allowed, so an actual difference here fails
// closed instead (see the commit handler's phase 1).
const STORED_ADDRESS_FIELDS = ['address_line1', 'address_line2', 'city', 'state', 'zip', 'latitude', 'longitude'];
const sameCoordinates = (left, right) => ['latitude', 'longitude'].every(
  field => left?.[field] != null && right?.[field] != null && Number(left[field]) === Number(right[field])
);

// The booking window mirrors reservice-public's — the config-driven range
// the /book funnel and reschedule page also use.
function bookingRange(config, now = new Date()) {
  return {
    rangeFrom: etDateString(addETDays(now, config.advance_days_min ?? 0)),
    rangeTo: etDateString(addETDays(now, config.advance_days_max ?? 14)),
  };
}

function searchParseOpts(config, now = new Date()) {
  return {
    now,
    minDaysOut: config.advance_days_min ?? 0,
    maxDaysOut: config.advance_days_max ?? 14,
    defaultWindowDays: config.advance_days_max ?? 14,
  };
}

// The Waves Assessment catalog row. A missing row still lets the page load
// (falls back to a 30-min slot grid), but the commit refuses to book without
// a real catalog id.
async function loadAssessmentCatalog() {
  const found = await db('services')
    .where({ service_key: ASSESSMENT_SERVICE_KEY })
    .first('id', 'default_duration_minutes', 'is_active', 'is_archived', 'booking_enabled');
  // A deactivated, archived or booking-disabled assessment row is treated
  // exactly like a missing one (Codex #4737 r5 P2): the page answers
  // "temporarily unavailable" instead of scheduling a retired service.
  const row = found && found.is_active !== false && found.is_archived !== true && found.booking_enabled !== false
    ? found
    : null;
  const rawDuration = parseInt(row?.default_duration_minutes, 10);
  return {
    serviceId: row?.id || null,
    serviceType: 'Waves Assessment',
    durationMinutes: Number.isInteger(rawDuration) && rawDuration >= 15 && rawDuration <= 90 ? rawDuration : 30,
  };
}

// Single address-resolution authority for this whole route family (GET,
// /availability, /find-slots, and the commit). Order:
//   1. an explicitly SUPPLIED address (the page's address form) — a
//      deliberate correction wins over anything stored (Codex #4737 r5 P1:
//      a retry after a failed commit must book at the corrected address,
//      not the one the failed attempt already persisted). A supplied
//      address that does not geocode answers `unresolved` — never a silent
//      fall-back to the stored address the lead was trying to replace;
//   2. the linked customer's stored COORDS (no geocode needed);
//   3. the customer's stored address TEXT, then the lead's own raw fields.
// A stored address that merely fails to geocode is treated exactly like a
// missing one.
//
// Returns { location: {lat,lng}|null, address: {line1,line2,city,state,zip}|null,
// source: 'customer'|'lead'|'supplied'|null, unresolved: boolean }. `unresolved`
// is true when SOME address text existed but none of it geocoded — callers
// answer that 422 `address_unresolved` (recoverable), never `out_of_area`
// (reserved for an actually-RESOLVED location outside the service
// county/box — see checkServiceArea, which takes a location, not text).
async function resolveServiceAddress(lead, custRow, suppliedAddress) {
  const supplied = suppliedAddressFields(suppliedAddress);
  if (supplied) {
    if (quarantineRefusesSupplied(custRow, supplied)) {
      return { location: null, address: null, source: null, unresolved: true };
    }
    const location = await geocodeServiceAddress(supplied);
    return location
      ? { location, address: supplied, source: 'supplied', unresolved: false }
      : { location: null, address: null, source: null, unresolved: true };
  }
  const stored = storedCoordsResolution(custRow);
  if (stored) return stored;
  if (custRow?.geocode_review_blocked) {
    return { location: null, address: null, source: null, unresolved: true };
  }
  let anyAddressText = false;
  for (const { address, source } of storedAddressCandidates(lead, custRow)) {
    anyAddressText = true;
     
    const location = await geocodeServiceAddress(address);
    if (location) return { location, address, source, unresolved: false };
  }
  return { location: null, address: null, source: null, unresolved: anyAddressText };
}

// Whether a geocode review quarantines this typed address for this profile: the profile is blocked, has an address on
// file, and the typed address is not proven another property (profileAffirmativelyDiffers). resolveServiceAddress
// then answers `unresolved`.
function quarantineRefusesSupplied(custRow, supplied) {
  return Boolean(custRow?.geocode_review_blocked && custRow.address_line1 && !profileAffirmativelyDiffers(custRow, supplied));
}

// Phase 1's review rule for a linked profile (provisionLinkedCustomer): a profile a geocode review blocks
// (`blockedRow`) books only a typed address that is affirmatively another property than the address on file
// (`storedRow`); with no address on file, none. Stricter than the list's rule above, which lets a typed address
// through for a profile with no address on file. A refused booking's refresh reads this rule for the profile its next
// commit loads (nextCommitRefresh; pre-push P1 on 756cfc2628).
function reviewRefusesBooking(blockedRow, storedRow, resolved) {
  if (!blockedRow?.geocode_review_blocked) return false;
  return !(resolved.source === 'supplied' && storedRow.address_line1 && profileAffirmativelyDiffers(storedRow, resolved.address));
}

// The page's typed address as structured fields, or null when none.
function suppliedAddressFields(suppliedAddress) {
  const input = typeof suppliedAddress === 'string' ? suppliedAddress.trim() : '';
  if (!input) return null;
  const parsed = parseRawAddress(input);
  return {
    line1: parsed.line1 || input, line2: null,
    city: parsed.city || null, state: parsed.state || 'FL', zip: parsed.zip || null,
  };
}

// The linked customer's stored coordinates as a resolution, or null.
function storedCoordsResolution(custRow) {
  // Coordinates without street text are not a usable service address
  // (Codex #4737 r13 P1): the visit's dispatch address is read from it.
  if (custRow?.latitude == null || custRow?.longitude == null || !String(custRow.address_line1 || '').trim()) return null;
  return {
    location: { lat: parseFloat(custRow.latitude), lng: parseFloat(custRow.longitude) },
    address: {
      line1: custRow.address_line1 || null, line2: custRow.address_line2 || null,
      city: custRow.city || null, state: custRow.state || 'FL', zip: custRow.zip || null,
    },
    source: 'customer',
    unresolved: false,
  };
}

// Stored address text to try, in order: the customer's own, then (only when
// the customer has none) the lead's raw fields.
function storedAddressCandidates(lead, custRow) {
  const candidates = [];
  if (custRow?.address_line1) {
    candidates.push({
      source: 'customer',
      address: {
        line1: custRow.address_line1, line2: custRow.address_line2 || null,
        city: custRow.city || null, state: custRow.state || 'FL', zip: custRow.zip || null,
      },
    });
  }
  if (lead?.address) {
    // The form's one-line address split into its parts, so the customer this
    // creates keys as the same house the form's own customer does.
    candidates.push({ source: 'lead', address: leadAddressFields(lead) });
  }
  return candidates;
}

// What a refused booking answers besides its error (sendSlotTaken's fields),
// so the times the page shows next are times its next commit admits (pre-push
// P1s on e88162fc27, 903ecc5ff0, 910b741125 and 0cdae8374e). The next commit
// reads this commit's own inputs only when the page sends a typed address
// again (it re-sends the address its gate resolved) and the booking stayed at
// that pin: then the fresh times are built here, with that address and the
// trusted customer read again, as the next commit's first build reads them
// (phase 1's copy can be stale by now: pre-push P1 on c08db66cc0); a failed
// read carries none. They are built only on the profile this booking used,
// and only when the next commit's phase 1 keeps no other staff-verified pin
// for that address (retainReviewedLocation); when it would, the refusal
// answers as a moved booking does (`address_changed`), so the page drops the
// typed address and its reload and retry read that pin (pre-push P1 on
// 419b536e4b). A booking from the stored address (none typed) that phase 1
// moved to a matched profile's other stored location answers
// `address_changed` with no times: the page shows the address it resolved, so
// it reloads that address and its times together (pre-push P1 on 8fa8005c52).
// Otherwise it builds them at
// its pin when the profile read again still has that stored pin and address:
// the next commit, with none typed, resolves to them, and the page makes no
// new lookup (pre-push P1 on 419b536e4b: its reload's GET paid for a county
// lookup). A profile a review blocks has no stored pin, so that refusal
// reloads. An address a geocode review now quarantines for that
// customer answers the next commit's own refusal (`failure`
// 'address_unresolved', which sendSlotTaken sends in place of SLOT_TAKEN), so
// the page shows its address message, not the times it holds. The rule is the
// next commit's phase 1 rule (reviewRefusesBooking; pre-push P1s on
// 23dfae53de, 172712852a and 756cfc2628), and it applies at a moved pin too
// (pre-push P1 on 1ef6ba1b16: a quarantined row has no pin to move to, so the
// page kept the typed address, and its own list then refused it with a 422
// it does not show). Any other refusal carries no times (`location` null), and
// the page reloads its own list (GET, or POST /:token/availability with a
// typed address), which reads the same resolver and trusted customer as the
// next commit. When that reload fails, the page clears its old times
// (ScheduleFlowPage): phase one may have linked a profile at another address
// (pre-push P1 on 8f40c19990). A booking moved to a matched profile's other stored location
// says so (`address_changed`) when the next commit, with no address typed,
// resolves to that very property: the same profile as the trusted customer it
// loads, with the stored pin and address phase 1 adopted (storedCoordsResolution,
// as resolveServiceAddress reads them). The page then drops the typed address,
// so its reload and its next commit read that profile, where this booking was
// going. Otherwise the typed address stays: without it, the next commit would
// reach another profile, or a property staff moved since phase 1 (pre-push P1
// on 756cfc2628). A failed read keeps it too. With the funnel off
// (GATE_SOUTH_ZONE_DAY_FUNNEL) no list or commit reads a zone, so every
// refusal carries fresh times at the booking location, the answer the switch
// restores (pre-push P1 on 7cdf34198a).
async function nextCommitRefresh({ lead, verified, resolved, custRow, bookingAddress, bookingLocation, locationMoved }) {
  if (!funnelOn()) return { location: bookingLocation, address: bookingAddress, customer: custRow };
  const nextCust = await loadLead(db, lead.id)
    .then((nextLead) => (nextLead ? loadTrustedCustomer(db, nextLead, verified) : null))
    .catch((err) => {
      logger.warn(`[inspection-public] next-commit customer read failed for lead ${lead.id}: ${err.message}`);
      return null;
    });
  const fresh = { location: bookingLocation, address: bookingAddress, customer: nextCust };
  // The property a commit with no address typed books: the profile's stored pin and address (none for a profile a
  // geocode review blocks, so that refusal reloads the list, which shows the address form).
  const stored = nextCust ? storedCoordsResolution(nextCust) : null;
  const atStored = Boolean(stored) && sameLocation(stored.location, bookingLocation)
    && require('node:util').isDeepStrictEqual(locationMoved ? customerAddressFields(nextCust) : stored.address, bookingAddress);
  if (resolved.source !== 'supplied') {
    // The page shows the address it resolved (the profile's on file, else the lead's). A booking phase 1 moved to a
    // matched profile's other stored location reloads that address and its times together (pre-push P1 on 8fa8005c52).
    if (locationMoved) return { location: null, addressChanged: true };
    return atStored ? fresh : { location: null };
  }
  if (reviewRefusesBooking(nextCust, nextCust, resolved)) return { location: null, failure: 'address_unresolved' };
  const sameProfile = Boolean(nextCust) && String(nextCust.id) === String(custRow.id);
  if (locationMoved) return { location: null, addressChanged: sameProfile && atStored };
  if (!sameProfile) return { location: null };
  // Phase 1 keeps the profile's staff-verified pin for a typed address the customers row matches
  // (retainReviewedLocation, read as listFallbackCity reads it). A pin other than this booking's moves that commit.
  const pin = { lat: Number(nextCust.latitude), lng: Number(nextCust.longitude) };
  const keepsOtherPin = Boolean(nextCust.verified_by_review) && nextCust.latitude != null && nextCust.longitude != null
    && !sameLocation(pin, bookingLocation)
    && await db('customers').where({ id: nextCust.id }).first('address_line1', 'address_line2', 'zip', 'latitude', 'longitude')
      .then((row) => Boolean(row) && profileMatchesAddress(row, resolved.address, resolved.location))
      .catch((err) => {
        logger.warn(`[inspection-public] next-commit pin read failed for customer ${nextCust.id}: ${err.message}`);
        return null;
      });
  if (keepsOtherPin === null) return { location: null };
  return keepsOtherPin ? { location: null, addressChanged: true } : fresh;
}

// Everything the page's own booking address resolves from when no address
// is typed (storedCoordsResolution + storedAddressCandidates): the trusted
// customer's identity, stored coordinates and address, and the lead's own
// address — as one comparable string, never geocoded. If these inputs move,
// the page books somewhere other than the property a probe resolved.
function bookingAddressInputs(lead, custRow) {
  return JSON.stringify([
    custRow?.id || null, custRow?.latitude ?? null, custRow?.longitude ?? null,
    custRow?.address_line1 || null, custRow?.address_line2 || null,
    custRow?.city || null, custRow?.state || null, custRow?.zip || null,
    lead?.address || null, lead?.city || null, lead?.zip || null,
  ]);
}

// What the page would do with this lead right now, short of geocoding —
// re-read by the estimate consultation offer after its slot probe (Codex
// #4918 r17/r18): whether the lead-wide state still allows a booking (the
// SAME readEligibility the probe ran — never already_booked/converted), and
// what the booking address resolves from. `lead` is the row it judged.
// Every read goes through `conn`: the offer passes one read-only REPEATABLE
// READ snapshot (Codex #4918 r21), so the customer row the fingerprint is
// built from and the one eligibility judged are the same state.
async function currentBookingState(leadId, conn = db) {
  const lead = await loadLead(conn, leadId);
  if (!lead) return null;
  const custRow = await loadTrustedCustomer(conn, lead, undefined);
  const eligibility = await readEligibility(lead, custRow, undefined, { conn, includeRescheduleUrl: false });
  return { lead, bookable: eligibility.state === 'ok', addressInputs: bookingAddressInputs(lead, custRow) };
}

// Street-level geocode of one address, or null. requireInServiceArea:false —
// quality filtering stays (partial matches, ZIP/city centroids, no-match all
// reject), but an out-of-box address is not discarded here as "unresolved":
// checkServiceArea is the one place that decides in/out of area (Codex
// pre-push P1, 2026-09-24).
async function geocodeServiceAddress(address) {
  const addressStr = [address.line1, address.city, address.state, address.zip].filter(Boolean).join(', ');
  if (!addressStr) return null;
  try {
    const { location } = await geocodeAddressWithStatus(addressStr, { serviceAddress: true, requireInServiceArea: false });
    return location || null;
  } catch (err) {
    logger.warn(`[inspection-public] address geocode failed: ${err.message}`);
    return null;
  }
}

// County/box verdict for an ALREADY-RESOLVED location — takes a location,
// never raw address text, so a geocode failure upstream can never be
// conflated with "resolved but out of area". Applies uniformly regardless
// of where the location came from, INCLUDING a customer's stored
// latitude/longitude (resolveServiceAddress's short-circuit branch returns
// those directly, skipping the geocoder's own box test entirely, so this is
// the only place stored coordinates ever get checked against the service
// area at all).
//
// With a Google key configured: reverse-geocodes the county
// (SERVICE_AREA_COUNTIES is authoritative). A null county here is NOT
// permission to book (Codex pre-push P1, 2026-09-24) — it means the
// provider call failed/timed out, or Google genuinely couldn't place a
// county on the coordinate; either way it's unknowable, not "fine", so this
// answers a distinct `unavailable:true` the caller turns into a recoverable
// 503 rather than silently letting the booking through.
//
// Without a key (documented fallback): the box test is the ONLY area check
// available, so it's run explicitly here — never a bare `ok: true`.
async function checkServiceArea(location, address = null) {
  if (!location) return { ok: false, county: null };
  // The box is a geographic guard in BOTH modes (local audit P1):
  // reverseGeocodeCounty returns a bare county name, so an out-of-state
  // county with a served county's name (Charlotte County, VA) would pass
  // the name match alone. Outside the box is out of area, no network call.
  if (!isInServiceAreaCoarseBox(location.lat, location.lng)) return { ok: false, county: null };
  // Excluded localities (Punta Gorda, owner ruling 2026-10-22; any place held until a second technician is hired,
  // services/excluded-localities.js) sit inside a
  // served county, so the county name below cannot refuse them: the address's
  // own city, or a ZIP that belongs only to one, does. No county is named in
  // the answer (serviceAreaFailure uses the city / ZIP as the region).
  if (isExcludedLocality(address?.city) || isExcludedZip(address?.zip)) return { ok: false, county: null };
  const key = process.env.GOOGLE_API_KEY || process.env.GOOGLE_MAPS_API_KEY;
  // No key: no county lookup, so the DeSoto rectangle applies unless the
  // address's own ZIP proves a served locality (isInServiceAreaBox). With a
  // key the reverse-geocoded county decides below and wins over the rectangle.
  if (!key) {
    // No lookup can place the pin, so a ZIP Punta Gorda shares with a served town, with no submitted city (or only the city
    // the ZIP maps to, which the lead webhook fills in for a cityless submission), is unknowable:
    // unavailable (recoverable), the same answer the keyed path gives for it, never served.
    if (sharedZipNeedsCity(address?.city, address?.zip, { trustInferred: false })) return { ok: false, county: null, unavailable: true };
    return { ok: isInServiceAreaBox(location.lat, location.lng, { zip: address?.zip }), county: null };
  }
  let county = null;
  try {
    county = await reverseGeocodeCounty({ latitude: location.lat, longitude: location.lng }, key);
  } catch (err) {
    logger.warn(`[inspection-public] county reverse-geocode failed: ${err.message}`);
  }
  if (!county) return { ok: false, county: null, unavailable: true };
  if (isInServiceAreaCounty(county)) {
    // Punta Gorda (and any held place) sits inside served Charlotte County, and the submitted
    // city/ZIP can be blank or wrong (Codex #6424 r1 security P2), so the
    // locality and ZIP Google places on the coordinate decide too. An
    // unknowable answer is unavailable (recoverable 503), never "served".
    if (/^charlotte(\s+county)?$/i.test(String(county).trim())) {
      let place = null;
      try {
        place = await reverseGeocodeLocality({ latitude: location.lat, longitude: location.lng }, key);
      } catch (err) {
        logger.warn(`[inspection-public] locality reverse-geocode failed: ${err.message}`);
      }
      if (!place) return { ok: false, county: null, unavailable: true };
      if (isExcludedLocality(place.city) || isExcludedZip(place.zip)) return { ok: false, county: null };
      // No locality on a ZIP Punta Gorda shares with a served town: unknowable.
      if (sharedZipNeedsCity(place.city, place.zip)) return { ok: false, county: null, unavailable: true };
    }
    return { ok: true, county };
  }
  // Hillsborough County (including South Hillsborough towns) is not served
  // (owner ruling 2026-12-17: furthest north is Palmetto, Parrish, Duette).
  return { ok: false, county };
}

// The ONE place a "final" booking location is ever produced — every caller
// that needs a location to book, persist, or validate a slot against goes
// through this, both the pre-lock resolve and (Codex pre-push P1,
// 2026-09-24) the commit's under-the-lock re-resolve. Wraps
// resolveServiceAddress with checkServiceArea so a location can never reach
// a code path without having passed the area check: before this, phase 1
// could replace an already-checked pre-lock location with
// freshResolved.location (e.g. the customer's OWN stored address, which
// failed to geocode pre-lock but resolves once re-tried under the lock) and
// nothing ever ran checkServiceArea on that new location — an out-of-area
// stored address could reach booking unchecked. Returns the SAME resolved
// shape resolveServiceAddress does on success (`{ location, address,
// source, unresolved: false }`); on failure, `{ location: null, failure:
// 'address_required' | 'address_unresolved' | 'out_of_area' |
// 'service_area_unavailable', county? }` — every caller maps `failure`
// directly onto the matching response the file already uses for each case.
async function finalizeBookingLocation(lead, custRow, suppliedAddress) {
  const resolved = await resolveServiceAddress(lead, custRow, suppliedAddress);
  if (!resolved.location) {
    return { location: null, failure: resolved.unresolved ? 'address_unresolved' : 'address_required' };
  }
  const areaFailure = await serviceAreaFailure(resolved.location, resolved.address);
  if (areaFailure) return { location: null, ...areaFailure };
  return resolved;
}

// The ONE caller of checkServiceArea, mapped to finalizeBookingLocation's
// failure shape (null when the location is in the area). Shared with the
// commit's adopted-property recheck — the only location that does not come
// out of finalizeBookingLocation (local audit P1).
async function serviceAreaFailure(location, address = null) {
  const area = await checkServiceArea(location, address);
  if (area.unavailable) return { failure: 'service_area_unavailable' };
  // Outside the box there is no county lookup; the address's own city/ZIP
  // is the waitlist's region signal instead (Codex #4737 r6 P2).
  const region = [address?.city, address?.zip].filter(Boolean).join(' ') || null;
  if (!area.ok) return { failure: 'out_of_area', county: area.county || region };
  return null;
}

// The address as the south-zone day funnel resolves its zone from: its text and its city (resolveEstimateZone: a
// city decides alone, the text only without one), or null when there is no text. One shape for the list
// (zoneFunnelAddress / zoneFunnelCity) and the booking (callbackVisit.zoneAddress), so the two resolve the same zone.
function zoneFunnelInputs(address) {
  const text = [address?.line1, address?.line2, address?.city, address?.state, address?.zip].filter(Boolean).join(', ');
  return text ? { address: text, city: address?.city || null } : null;
}

// A customer row's address in the {line1, line2, city, state, zip} shape the booking address uses.
const customerAddressFields = (cust) => ({
  line1: cust?.address_line1 || null, line2: cust?.address_line2 || null,
  city: cust?.city || null, state: cust?.state || null, zip: cust?.zip || null,
});

// `address`: the booking address ({line1, line2, city, state, zip}) on every list a customer is OFFERED; the
// south-zone day funnel (GATE_SOUTH_ZONE_DAY_FUNNEL) reads it. The commit and re-validation rebuilds pass it too:
// per truck (owner rule B) they drop the same openings as the list (zone-day-funnel.js dropOtherTruckDays).
// `customer`: the trusted customer, which a list (and a refusal's list) passes so that an address in no zone takes
// the zone of its city on file, the zone the booking falls back to (slot-zone.js leadBookingZone; pre-push P1 on
// aa30bd86f1). Only for that customer's own property (profileMatchesAddress: the same street and unit, and ZIP or
// pin): phase 1 books another street on a corrected or another profile, with the typed city, so the city on file
// there named the old street, and its zone would drop another truck's opening the booking admits (pre-push P1 on
// 1ef6ba1b16). Phase 1 makes the profile it books this lead's trusted one, so a retry's list reads that profile.
// Nor for a place the area check refuses (Punta Gorda), which phase 1 never keeps, nor when the typed address names a
// served South Hillsborough town, by city or ZIP: the area check may admit it by that name alone, so phase 1 keeps the
// typed city (pre-push P1s on f6c3fdc9e9 and c49372bb7d: a kept Venice at a Hillsborough pin failed the next area
// check). Both hold unless phase 1 keeps the whole profile (`retained`: provisionLinkedCustomer retainReviewedLocation,
// a staff-verified pin and a typed address that matches the customers row by its own ZIP or pin), as it then writes
// nothing. zoneFallbackCity is that city, the one phase 1 may keep: phase 1 keeps only it, read from the same trusted
// view of the profile as the list (its pin can be the primary property's). A list reads it through listFallbackCity,
// which asks the customers row itself whether phase 1 keeps the whole profile, as phase 1 does (pre-push P1 on
// cebd106404: a list took a staff-verified pin on the primary property alone for that, and so dropped the only free
// truck for a refused city that phase 1 then wrote over). With the funnel off (GATE_SOUTH_ZONE_DAY_FUNNEL) nothing
// reads the city, so it reads no row, and a failed read is no fallback city, logged (pre-push P1 on 979f0dbec9): the
// list then reads the address's own zone only, and with none it serves the unfiltered list, as offerFunnelView fails
// open; the commit's zone re-check then reads the city on file (revalidateSlotAt `zoneMoved`).
// `fallbackCity`: a caller that already knows the city passes it. The commit's first build passes the one its zone
// re-check compares with. The re-check runs after phase 1, so it passes the city on file of the profile phase 1
// booked, the city createSelfBooking falls back to: a sibling phase 1 reused keeps its own city, even a refused place.
const zoneFallbackCity = (customer, address, coords, { retained = false } = {}) => (
  customer && profileMatchesAddress(customer, address, coords)
    && (retained || !(isExcludedLocality(customer.city) || isExcludedLocality(address?.city) || isExcludedZip(address?.zip) || sharedZipNeedsCity(address?.city, address?.zip)))
    ? customer.city : null
);
async function listFallbackCity(conn, customer, address, coords) {
  if (!funnelOn()) return null;
  let row = null;
  if (customer?.verified_by_review) {
    try {
      row = await conn('customers').where({ id: customer.id }).first('address_line1', 'address_line2', 'zip', 'latitude', 'longitude');
    } catch (err) {
      logger.warn(`[inspection-public] fallback-city read failed for customer ${customer.id} (no fallback city): ${err.message}`);
      return null;
    }
  }
  return zoneFallbackCity(customer, address, coords, { retained: Boolean(row) && profileMatchesAddress(row, address, coords) });
}
// Service-line map LIVE (owner 2026-11-21): a Waves Assessment is offered the home and gap technician of the
// line its lead asked for. The lead in hand decides alone (`leadId`: the page's own lead, which may have no customer
// yet; the estimate page's linked lead), so the offer and the commit read the same row; without one the customer's
// leads are read. Not live: nothing read, nothing named (any active field tech, as before). The answer is the
// builder's `serviceLines` option, spread as it is: a LINE SCOPE.
//   conn + strict: the booking transaction's own re-check reads on that transaction and must not turn a failed read
//   into the default line (assessmentLineUnchanged).
async function assessmentServiceLines(customer, leadId, { conn = db, strict = false } = {}) {
  const lineTechnician = require('../services/scheduling/line-technician');
  if (!lineTechnician.lineMapLive()) return {};
  const { line } = await lineTechnician.assessmentLineFor(conn, { customerId: customer?.id || null, leadId: leadId || null, strict });
  return { serviceLines: [line] };
}
// The booking transaction's line re-check (pre-push P0): the commit found its slot, and so its technician, in a build
// for `lineScope`, read before the transaction. Staff can change the lead's service interest in between. Read again
// on the booking's own transaction, the lead row held until it ends: another line refuses the slot
// (createSelfBooking's slotGuard: 409 SLOT_TAKEN, and the page gets fresh times for the line as it is now). Not
// live: both are empty and nothing is read.
async function assessmentLineUnchanged(conn, { lineScope, customer, leadId }) {
  const now = await assessmentServiceLines(customer, leadId, { conn, strict: true });
  return String(now.serviceLines || '') === String((lineScope || {}).serviceLines || '');
}
// `lineScope`: a commit passes the scope it read once (assessmentServiceLines), so every build of that commit and its
// transaction re-check agree on it; a list reads its own.
async function buildAvailabilityForLead(coords, { rangeFrom, rangeTo, config, duration, timeOfDay, offer = false, address = null, customer, leadId = null, lineScope = null, fallbackCity, makeRoomTargetStart }) {
  const booking = require('./booking');
  const { buildBookingAvailability, bookInsertionOffersLive } = booking._internals;
  const zoneInputs = zoneFunnelInputs(address);
  return buildBookingAvailability({
    lat: coords.lat,
    lng: coords.lng,
    duration,
    // The assessment's OWN catalog identity (Codex #4737 r1 P2), the same one
    // createSelfBooking's commit probe measures with (callbackVisit), so the
    // offered travel gap and the commit-time check always agree. No funnel
    // key → no service-type filter: any active field tech (owner decision —
    // all active techs, scope doc §7); while GATE_SERVICE_LINE_MAP is live, the
    // technicians of the line the lead asked for (assessmentServiceLines).
    serviceKey: ASSESSMENT_SERVICE_KEY,
    serviceIdentity: ASSESSMENT_EXPECTED_IDENTITY,
    ...(lineScope || await assessmentServiceLines(customer, leadId)),
    rangeFrom,
    rangeTo,
    config,
    today: new Date(),
    // Offer lists only (GATE_CUSTOMER_ROUTE_CHECK); every confirmation rebuild omits `offer`.
    ...(offer ? { surface: 'inspection' } : {}),
    selfServeNotice: true,
    // This route's commit (phase 2, createSelfBooking below) re-verifies
    // with traffic and persists the certified route order while
    // bookInsertionOffersLive() is live, so an inserted offer here is safe
    // to commit at the position it was offered (see the capacityPlacement
    // comment inside buildBookingAvailability, booking.js). This callback
    // flow skips the signed-offer HMAC (its anti-forgery proof is a fresh
    // rebuild in the same request, a few lines before createSelfBooking) —
    // bookInsertionOffersLive() is what keeps that rebuild's capacityPlacement
    // and the commit's own preparedCapacity gate reading the same env.
    capacityPlacement: bookInsertionOffersLive(),
    // Online-booking arrival grace (GATE_BOOK_ARRIVAL_GRACE; a no-op while
    // the gate is off). The commit is the same createSelfBooking, which
    // re-reads the live grace for this date (no signed offer on this flow) —
    // the rebuild and the commit run in the same request, so both see the
    // same gate and grace value.
    bookArrivalGrace: true,
    allowMakeRoom: true,
    ...(makeRoomTargetStart ? { makeRoomTargetStart } : {}),
    ...(timeOfDay ? { timeOfDay } : {}),
    ...(zoneInputs ? {
      zoneFunnelAddress: zoneInputs.address,
      zoneFunnelCity: zoneInputs.city,
      zoneFunnelCustomerCity: fallbackCity === undefined ? await listFallbackCity(db, customer, address, coords) : fallbackCity,
    } : {}),
    mintSignedOffers: false,
  });
}

function shapeAvailability(availability, range) {
  const stripMakeRoomFlag = require('./booking')._internals?.stripMakeRoomFlag;
  const clean = typeof stripMakeRoomFlag === 'function' ? stripMakeRoomFlag(availability) : availability;
  return {
    slots: clean.slots,
    days: clean.days,
    nearby: availability.nearby,
    rangeFrom: range.rangeFrom,
    rangeTo: range.rangeTo,
  };
}

// The next `count` open consultation slots for a lead, earliest first
// across every active tech — shared with the new_lead automation email's
// consultation-booking block (server/services/lead-consultation-email-block.js)
// so it can never offer a slot this route itself would refuse. Read-only:
// no lock, no provisioning, no token — mirrors the GET handler's own read
// path (eligibility -> location -> availability) without any of the
// write-side customer/booking machinery. `token` is intentionally omitted
// from loadTrustedCustomer/resolveEligibility (this runs from a background
// email send, not a token-authenticated request) — leadContactVerified
// still verifies a call-sourced lead by its own call_log row, so a
// call-originated lead's already-booked assessment is still caught.
// Returns `{ ok:false }` on ANY ineligibility/error (fail closed — the
// email caller renders nothing), or `{ ok:true, slots, needsAddress, address }`
// (`address` = the resolved service address the page would book at):
// `needsAddress:true` (empty slots) means the lead has no address on file
// at all — the caller may still offer a plain booking-page link; any other
// reason for zero slots (out of area, unresolved address, no bookable
// times) also comes back as empty slots with `needsAddress:false`, which
// the email treats identically to "no bookable slots" (render nothing).
async function computeConsultationSlotsForLead(leadId, { count = 3 } = {}) {
  try {
    const lead = await loadLead(db, leadId);
    if (!lead) return { ok: false };
    const custRow = await loadTrustedCustomer(db, lead, undefined);
    // The SAME lead-wide predicate as GET (Codex #4813 r3 P1): every
    // trusted AND untrusted profile the lead touches — an open assessment
    // or future visit on any of them means no slots, never a link that
    // lands on already_booked/converted.
    const eligibility = await readEligibility(lead, custRow, undefined, { includeRescheduleUrl: false });
    if (eligibility.state !== 'ok') return { ok: false };
    // Catalog BEFORE the address-only state (Codex #4813 r1 P2): a retired
    // or booking-disabled Waves Assessment must not produce a "Pick a time"
    // CTA whose page can only answer booking_unavailable once an address
    // is supplied.
    const catalog = await loadAssessmentCatalog();
    if (!catalog.serviceId) return { ok: true, slots: [], needsAddress: false };
    const resolved = await finalizeBookingLocation(lead, custRow, null);
    if (!resolved.location) {
      return { ok: true, slots: [], needsAddress: resolved.failure === 'address_required' };
    }
    const booking = require('./booking');
    const config = await booking._internals.loadBookingConfig();
    const range = bookingRange(config);
    const built = await buildAvailabilityForLead(resolved.location, { ...range, config, duration: catalog.durationMinutes, address: resolved.address, customer: custRow, leadId: lead.id });
    return {
      ok: true, slots: flattenNextSlots(built, count), needsAddress: false, address: resolved.address,
      addressInputs: bookingAddressInputs(lead, custRow),
    };
  } catch (err) {
    logger.warn(`[inspection-public] consultation slot compute failed for lead ${leadId}: ${err.message}`);
    return { ok: false };
  }
}

// The earliest `count` slots across every day, in the days/slots order
// buildAvailabilityForLead already returns (day-sorted, each day's own
// slots time-sorted) — flattening just caps the total instead of re-sorting.
function flattenNextSlots(availability, count) {
  const picked = [];
  for (const day of (availability?.days || [])) {
    for (const slot of (day.slots || [])) {
      picked.push({
        date: day.date,
        start_time: slot.start_time,
        dayOfWeek: day.dayOfWeek,
        month: day.month,
        dayNum: day.dayNum,
        start_label: slot.start_label,
      });
      if (picked.length >= count) return picked;
    }
  }
  return picked;
}

function visitShape(row) {
  return {
    date: typeof row.scheduled_date === 'string'
      ? row.scheduled_date.slice(0, 10)
      : (row.scheduled_date?.toISOString?.().slice(0, 10) || null),
    window: {
      start: row.window_start ? String(row.window_start).slice(0, 5) : null,
      end: row.window_end ? String(row.window_end).slice(0, 5) : null,
    },
    serviceType: row.service_type || null,
  };
}

async function rescheduleUrlFor(visitId) {
  try {
    const { url } = await buildRescheduleLink(visitId, { reuseExisting: true });
    return url || null;
  } catch (err) {
    logger.warn(`[inspection-public] reschedule-link lookup failed for ${visitId}: ${err.message}`);
    return null;
  }
}

// The soonest open, non-terminal visit for a customer matching the given
// assessment filter. `futureOnly` scopes to scheduled_date >= today (used for
// the "already has a future non-assessment visit" converted check — a past
// terminal-status miss doesn't count, and neither should a same-day one that
// already happened, but a not-yet-terminal same-day row still should).
// Takes an explicit `dbConn` (plain `db` or a `trx`) so the commit path can
// re-run this exact query under its advisory lock.
// A visit dated TODAY whose window has already ended in ET (Codex #4737 r20
// P2): its terminal status may simply not be recorded yet, so it is not a
// "future" visit. No window on file → not provably elapsed.
function elapsedToday(row) {
  const { toDateStr } = require('../services/auto-dispatch/dates');
  if (toDateStr(row.scheduled_date) !== etDateString()) return false;
  const end = String(row.window_end || row.window_start || '').slice(0, 5);
  if (!/^\d{2}:\d{2}$/.test(end)) return false;
  const { etParts } = require('../utils/datetime-et');
  const now = etParts();
  const nowHHMM = `${String(now.hour).padStart(2, '0')}:${String(now.minute).padStart(2, '0')}`;
  return end <= nowHHMM;
}

async function findOpenVisit(dbConn, customerId, { assessmentOnly = false, excludeAssessment = false, futureOnly = false } = {}) {
  // The assessment identity is applied IN SQL, before anything could bound
  // the scan (Codex #4737 r12 pre-push P1) — and no LIMIT: a customer with
  // many visits never hides an open assessment. The JS check below stays as
  // the per-row confirmation.
  let q = dbConn('scheduled_services')
    .leftJoin('services', 'services.id', 'scheduled_services.service_id')
    .where('scheduled_services.customer_id', customerId)
    .whereNotIn('scheduled_services.status', TERMINAL_STATUSES)
    .orderBy([{ column: 'scheduled_services.scheduled_date', order: 'asc' }, { column: 'scheduled_services.window_start', order: 'asc' }])
    .select(
      'scheduled_services.id', 'scheduled_services.scheduled_date', 'scheduled_services.window_start', 'scheduled_services.window_end',
      'scheduled_services.service_type', 'scheduled_services.service_id', 'scheduled_services.reschedule_token',
    );
  if (assessmentOnly) q = q.modify((qq) => scopeToAssessmentBookings(qq));
  if (futureOnly) q = q.where('scheduled_services.scheduled_date', '>=', etDateString());
  const rows = await q;
  for (const row of rows) {
    if (futureOnly && elapsedToday(row)) continue;
    // The catalog identity too (Codex #4737 r9 P2): a row linked to the
    // assessment service with a customized service_type is still one.
    const assessment = await isAssessmentBooking(row, dbConn);
    if (assessmentOnly && !assessment) continue;
    if (excludeAssessment && assessment) continue;
    return row;
  }
  return null;
}

// The one already_booked/converted/gone/ok predicate — GET's own state
// logic, factored out so the commit path can re-run the EXACT same check
// (first as a cheap pre-lock fast path, then again under the per-lead
// advisory lock) without the two ever drifting apart. `dbConn` lets the
// commit path run this against a `trx` for the lock-protected re-checks.
// `includeRescheduleUrl` (round 13, Codex pre-push P1, 2026-09-24) defaults
// true for every ordinary (unlocked) caller — GET, the pre-lock fast path,
// the post-createSelfBooking ALREADY_BOOKED resolve — but MUST be passed
// `false` by any caller running under the phase-1 advisory lock:
// rescheduleUrlFor's buildRescheduleLink hits the module-level global `db`
// directly (it has no way to accept a trx), so calling it while a
// transaction holds that lock + a pooled connection risks a second
// connection stalling on the very lock the first is holding. The lock-
// protected callers get `rescheduleUrl: null` here and the route fills it
// in with a SEPARATE, safe rescheduleUrlFor call once the transaction has
// committed and the lock is released.
// Whether any merged-away prospect of this lead now lives on a customer
// with an open assessment.
async function mergedProspectHoldsAssessment(dbConn, lead) {
  if (!lead?.id) return false;
  const rows = await dbConn('lead_activities').where({ lead_id: lead.id, activity_type: CONSULTATION_PROSPECT_ACTIVITY }).select('metadata');
  for (const row of rows || []) {
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
    const winnerId = meta?.customer_id ? await mergedWinnerId(dbConn, meta.customer_id) : null;
    if (winnerId && await findOpenVisit(dbConn, winnerId, { assessmentOnly: true })) return true;
  }
  return false;
}

async function resolveEligibility(dbConn, lead, custRow, { includeRescheduleUrl = true } = {}) {
  // A lead staff closed (disqualified, spam, duplicate, lost) is gone —
  // checked FIRST, before any customer visit is read or returned (Codex
  // #4737 r12 pre-push P1 + r13 P0). A converted lead is not "closed" here:
  // its converted state (and visit) is still the lead's own answer.
  if (!lead.converted_at && !isOpenLeadRow(lead)) return { state: 'gone', visit: null, rescheduleUrl: null };
  if (custRow) {
    const openAssessment = await findOpenVisit(dbConn, custRow.id, { assessmentOnly: true });
    if (openAssessment) {
      return {
        state: 'already_booked',
        visit: openAssessment,
        rescheduleUrl: includeRescheduleUrl ? await rescheduleUrlFor(openAssessment.id) : null,
      };
    }
  }
  // No trusted customer, but a flow-created prospect of this lead was merged
  // into a customer holding an open assessment (Codex #4737 r10 P1 + its
  // pre-push P0): already booked — with no details, since the merge winner
  // is not proven to be the token holder's.
  if (!custRow && await mergedProspectHoldsAssessment(dbConn, lead)) {
    return { state: 'already_booked', visit: null, rescheduleUrl: null };
  }
  // 'converted' fires on the lead's own converted_at even without a
  // resolvable customer row (a converted lead should always have one, but
  // this must not silently fall through to 'ok' if that row is ever
  // missing) — the future-visit lookup itself still needs the customer.
  if (lead.converted_at || custRow) {
    const futureOtherVisit = custRow
      ? await findOpenVisit(dbConn, custRow.id, { excludeAssessment: true, futureOnly: true })
      : null;
    if (lead.converted_at || futureOtherVisit) {
      return {
        state: 'converted',
        visit: futureOtherVisit || null,
        rescheduleUrl: (futureOtherVisit && includeRescheduleUrl) ? await rescheduleUrlFor(futureOtherVisit.id) : null,
      };
    }
  }
  return { state: 'ok', visit: null, rescheduleUrl: null };
}

// Shapes a non-'ok' resolveEligibility result into the response body — the
// SAME shape GET returns for already_booked/converted, so the commit's
// short-circuits (pre-lock fast path, and the lock-protected re-checks) are
// indistinguishable from a GET reload for the client.
function eligibilityResponse(eligibility, leadPayload) {
  // A gone lead reveals nothing about itself (Codex #4737 r23 P0): the
  // same bare shape GET returns, never a stale identity payload.
  if (eligibility.state === 'gone') return { state: 'gone' };
  const base = {
    state: eligibility.state,
    lead: leadPayload,
    visit: eligibility.visit ? visitShape(eligibility.visit) : null,
    rescheduleUrl: eligibility.rescheduleUrl || null,
  };
  if (eligibility.state === 'already_booked') {
    return { ...base, code: 'ALREADY_BOOKED', error: 'You already have a consultation on the books.' };
  }
  return base;
}

// Minimal customer provisioning from a lead's own contact fields — same
// shape as lead-webhook.js's new-customer branch, but an assessment
// provisions a PROSPECT: no member_since, pipeline_stage stays 'new_lead'
// (matches admin-leads.js's identical assessmentVisit carve-out and
// promoteCustomerOnBooking's own isAssessmentServiceType guard). Takes an
// explicit `dbConn` so the commit path can run this inside its phase-1 lock
// transaction (committed before phase 2 ever calls createSelfBooking — see
// the file header). `account` is the ALREADY-RESOLVED ensureCustomerAccount
// result — never re-derived here. resolveOrLinkCustomerForLead (the one
// caller) resolves it once, decides whether an existing property already
// covers this lead, and only calls this when none does (Codex pre-push P1,
// 2026-09-24: this used to call ensureCustomerAccount itself and always
// inserted a new property, even when the phone match already had one at
// the same address, or an open assessment this lead should have hit
// already_booked against instead).
async function createCustomerForLead(dbConn, lead, address, location, account) {
  const { createDefaultCustomerRows } = require('../services/customer-default-rows');
  const [created] = await dbConn('customers').insert({
    account_id: account.accountId,
    is_primary_profile: !account.existingCustomer,
    profile_label: account.existingCustomer ? 'Additional property' : 'Primary',
    first_name: lead.first_name || '',
    last_name: lead.last_name || '',
    phone: lead.phone || '',
    email: lead.email || null,
    address_line1: address.line1 || '',
    address_line2: address.line2 || null,
    city: address.city || '',
    state: address.state || 'FL',
    zip: address.zip || '',
    latitude: location?.lat ?? null,
    longitude: location?.lng ?? null,
    lead_source: 'lead_pipeline',
    pipeline_stage: 'new_lead',
    pipeline_stage_changed_at: new Date(),
  }).returning('*');
  await createDefaultCustomerRows(dbConn, created.id);
  return created;
}

// Whether an unlinked lead's own contact fields are trustworthy enough to
// bind this booking onto an EXISTING customer a phone match finds (Codex
// pre-push P1, 2026-09-24 — partly reverses round 10). A public form's
// phone AND email are both unverified claims: submitting a victim's phone
// number would otherwise read that victim's visit date, hand back a BEARER
// /reschedule URL, or book straight onto the victim's account. PHONE ONLY —
// an email match is never grounds to trust the match (matchExistingAccountProfile
// never matches on email anyway) — and only when the phone itself is
// independently corroborated: the lead originated from an inbound call
// (leads.first_contact_channel === 'call' — Twilio caller ID, not a typed
// form field) or this consultation token's own `channel` claim records it
// was delivered by SMS to that exact phone number
// (verifyLeadConsultationToken — server/utils/lead-consultation-token.js).
// Anything else (a web-form or email-delivered lead) is UNVERIFIED.
//
// Both proofs are bound to the lead's CURRENT phone (Codex #4737 r1 P1): a
// phone corrected after the link went out must not inherit the old proof.
// A call lead counts only while its phone still equals the caller ID on
// its originating call_log row; an SMS claim only when its signed digest
// (smsChannelFor) is of this exact phone. Reads run on the caller's trx.
async function leadContactVerified(lead, token, dbConn = db) {
  if (!lead || !lead.phone) return false;
  const { phoneIdentityKey: last10 } = require('../utils/phone');
  if (token?.channel && token.channel === smsChannelFor(lead.phone)) return true;
  if (lead.first_contact_channel !== 'call' || !lead.twilio_call_sid) return false;
  const call = await dbConn('call_log').where({ twilio_call_sid: lead.twilio_call_sid }).first('from_phone');
  return Boolean(call?.from_phone) && Boolean(last10(lead.phone)) && last10(call.from_phone) === last10(lead.phone);
}

// Round 11 (Codex pre-push P1, 2026-09-24): a "small tolerance" for two
// coordinate pairs describing the SAME rooftop across two geocode passes —
// wide enough to absorb ordinary geocoder jitter, narrow enough that a
// genuinely different nearby address never slips through (~300m at SWFL's
// latitude).
const PROPERTY_COORD_TOLERANCE_DEGREES = 0.003;
function coordsClose(a, b) {
  if (a?.lat == null || a?.lng == null || b?.lat == null || b?.lng == null) return false;
  return Math.abs(parseFloat(a.lat) - parseFloat(b.lat)) <= PROPERTY_COORD_TOLERANCE_DEGREES
    && Math.abs(parseFloat(a.lng) - parseFloat(b.lng)) <= PROPERTY_COORD_TOLERANCE_DEGREES;
}

// Which of an existing phone-matched account's LIVE properties a VERIFIED
// unlinked lead actually belongs to: the one whose FULL normalized address
// matches (streetKey — the same canonical, suffix-normalized street
// comparison admin-customers.js's own duplicate-profile confirm gate uses —
// AND zip, services/customer-properties.js), OR whose stored coordinates
// fall within a small tolerance of the validated location when the zip
// itself doesn't line up (a customer's zip on file can be stale even
// though the rooftop is the same) — never a bare street-name match, which
// would treat "123 Main St" in one zip as the same property as "123 Main
// St" in another (Codex pre-push P1, 2026-09-24). The primary/only-property
// fallback is gated on the lead having NO address text at all
// (`!address?.line1` — round 13, Codex pre-push P1, 2026-09-24): a
// SUPPLIED address that simply doesn't normalize to a street key (a PO
// box, an address streetKey can't parse) is never treated the same as "no
// address" — that used to fall into the same `!key` branch and match the
// primary profile regardless of whether it was actually the right
// property, dispatching the visit to the wrong address. An unresolvable
// key with an address present returns null (a new profile), same as any
// other non-match. Returns null when ensureCustomerAccount found no
// existing customer (ordinary new-account create applies), or when an
// address WAS supplied but matches none of the account's live properties —
// a genuinely different property, created under the SAME account by the
// caller rather than reused.
async function matchExistingAccountProfile(dbConn, account, address, location) {
  if (!account?.existingCustomer) return null;
  const profiles = await dbConn('customers')
    .where({ account_id: account.accountId })
    .whereNull('deleted_at')
    .orderBy('is_primary_profile', 'desc')
    .orderBy('created_at', 'asc');
  const rows = profiles.length ? profiles : [account.existingCustomer];
  if (!address?.line1) return rows[0];
  for (const row of rows) {
    if (await profileMatchesOrQuarantined(dbConn, row, address, location)) return row;
  }
  return null;
}

// Whether ONE customer profile is the lead's validated property: the same
// canonical street (streetKey) AND the same unit (local audit P1 —
// streetKey strips apartment/suite designators, so two units at one street
// + zip would otherwise match), and the same zip or stored coordinates
// within tolerance. An address whose street does not normalize never
// matches.
function profileMatchesAddress(row, address, location) {
  const { streetKey, normalizeZip, unitKey, streetEmbeddedUnitKey } = require('../services/customer-properties');
  const unitOf = (line1, line2) => unitKey(line2 || '') || streetEmbeddedUnitKey(line1);
  const key = streetKey(address.line1);
  if (!key || streetKey(row.address_line1) !== key) return false;
  if (unitOf(row.address_line1, row.address_line2) !== unitOf(address.line1, address.line2)) return false;
  const zip = normalizeZip(address.zip);
  if (zip && normalizeZip(row.zip) === zip) return true;
  return coordsClose({ lat: row.latitude, lng: row.longitude }, location);
}

// A review quarantine may be bypassed only for a supplied address that is
// affirmatively another property. Missing ZIP/locality/unit data is not a
// difference: treating an incomplete copy of the reviewed address as a new
// property would let it receive fresh provider coordinates in a sibling
// profile. Both sides must provide a comparable value before it can prove a
// conflict.
function profileAffirmativelyDiffers(row, address) {
  const { streetKey, normalizeZip, unitKey, streetEmbeddedUnitKey } = require('../services/customer-properties');
  const unitOf = (line1, line2) => unitKey(line2 || '') || streetEmbeddedUnitKey(line1);
  const premiseDiffers = [
    [streetKey(row.address_line1), streetKey(address?.line1)],
    [unitOf(row.address_line1, row.address_line2), unitOf(address?.line1, address?.line2)],
  ].some(([stored, supplied]) => stored && supplied && stored !== supplied);
  if (premiseDiffers) return true;
  const zip = normalizeZip(row.zip);
  const suppliedZip = normalizeZip(address?.zip);
  if (zip && suppliedZip) {
    // The ordinary profile matcher treats matching ZIPs as the same
    // property, regardless of postal-city aliases — a decisive ZIP match
    // (or mismatch) is the quarantine boundary's answer and short-circuits
    // the locality check below.
    return zip !== suppliedZip;
  }
  // ZIP comparison is inconclusive (missing on at least one side). A
  // ZIP-less supplied address can still affirmatively differ (Codex P2):
  // "5 Palm Ave, Bradenton" vs a supplied "5 Palm Ave, Sarasota" with no
  // ZIP shares a street key and has no ZIP to compare, so without this the
  // supplied address was treated as the SAME (quarantined) property and a
  // genuinely different property could never be booked. Compare the
  // locality as ONE complete value — city AND state, never city alone —
  // only when BOTH sides provide BOTH fields, the same "both sides must be
  // complete" rule this function already applies to ZIP.
  const normalizeLocality = (value) => String(value || '').trim().toLowerCase();
  const storedCity = normalizeLocality(row.city);
  const suppliedCity = normalizeLocality(address?.city);
  const storedState = normalizeLocality(row.state);
  const suppliedState = normalizeLocality(address?.state);
  if (!storedCity || !suppliedCity || !storedState || !suppliedState) return false;
  if (storedState !== suppliedState) return true;
  if (storedCity === suppliedCity) return false;
  // A bare city-name mismatch is trusted as proof ONLY when the supplied
  // name is a RECOGNIZED distinct place in the service area — a primary
  // city value somewhere in zip-to-city.js's ZIP_TO_CITY table. An
  // unlisted community/neighborhood name (e.g. "Palma Sola", itself never
  // a primary city anywhere in that table) is exactly the kind of informal
  // local alias cityAcceptedForZip already treats charitably for a known
  // ZIP — this function has no ZIP here to check it against, so it must
  // not bounce a review quarantine on a guess that an unrecognized name
  // means a genuinely different, distant city rather than the same
  // property under a neighborhood name.
  const { ZIP_TO_CITY } = require('../utils/zip-to-city');
  const knownCities = new Set(Object.values(ZIP_TO_CITY).map((c) => c.toLowerCase()));
  return knownCities.has(suppliedCity);
}

// Whether a supplied/validated address should be treated as belonging to
// this profile for account-property matching purposes: either it
// geometrically matches (profileMatchesAddress), or the profile is
// QUARANTINED by a blocking geocode review and the address is not proven
// to be a different property (profileAffirmativelyDiffers) — the same rule
// provisionLinkedCustomer's commit-time check enforces for an already
// trusted linked profile (Codex P0). Without this, an incomplete copy of a
// quarantined profile's address (e.g. missing ZIP) — which
// profileMatchesAddress alone can't recognize once staff clear the row's
// stored pin — falls through every account profile as "no match" and a
// caller mints a fresh sibling profile at fresh, unreviewed coordinates,
// silently bypassing the quarantine the commit path would otherwise
// enforce. Only asks the review store when the geometric match already
// failed and the address doesn't affirmatively differ, so this is a no-op
// query in the ordinary (unquarantined) case.
async function profileMatchesOrQuarantined(dbConn, row, address, location) {
  if (profileMatchesAddress(row, address, location)) return true;
  if (!address?.line1 || !row?.address_line1 || profileAffirmativelyDiffers(row, address)) return false;
  const review = require('../services/customer-geocode-review');
  const reviewed = await review.reviewedCustomerLocation(row, dbConn);
  return Boolean(reviewed?.geocode_review_blocked);
}

// The ONE place an unlinked lead gets attached to a customer record. Resolves
// ensureCustomerAccount exactly once (it can WRITE — attaching a legacy
// row's account, or minting a fresh customer_accounts row — so it must never
// run twice for the same commit). UNVERIFIED (leadContactVerified false):
// bypasses phone/email matching entirely (forceNewAccount + ignorePhoneMatch
// — the same admin "create a separate customer" escape hatch
// findAccountByContact already offers, silent here since an anonymous
// public commit can't be asked to confirm) so a submitted victim's phone
// can NEVER bind this booking onto their real account — a coincidental or
// malicious phone match becomes a genuine duplicate prospect, the office's
// merge problem, never a security hole. VERIFIED: reuses a matching
// existing property (re-running eligibility against ITS OWN visits under
// the lead lock before anything else, so an existing open assessment
// short-circuits to already_booked instead of being missed) and returns
// the MATCHED row's own stored location (when it has one) so the caller's
// existing slot re-validation re-checks the booking against the real
// property and fails closed (SLOT_TAKEN) on any mismatch — never provisions
// a duplicate profile there. Otherwise provisions a new property under the
// (matched or freshly created) account. Returns `{ eligibility }` (a
// non-ok short-circuit — the caller returns it as-is, same shape every
// other eligibility short-circuit in this file uses) or `{ customer,
// location? }`.
// The live customers carrying this phone (last ten digits), grouped into
// households: an account, or — for a legacy profile with no account yet —
// the profile itself (local audit P1: ensureCustomerAccount still matches
// and attaches those, so they count toward ambiguity).
async function phoneMatchedHouseholds(dbConn, phone) {
  const last10 = String(phone || '').replace(/\D/g, '').slice(-10);
  if (last10.length !== 10) return [];
  const rows = await dbConn('customers')
    .whereNull('deleted_at')
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .select('id', 'account_id', 'phone', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'latitude', 'longitude');
  // The SQL suffix match is only a prefilter: the full phone identity
  // decides (Codex #4737 r13 pre-push P0 — +44… never matches a US number).
  const { phoneIdentityKey } = require('../utils/phone');
  const leadKey = phoneIdentityKey(phone);
  const households = new Map();
  for (const row of rows.filter((r) => phoneIdentityKey(r.phone) === leadKey)) {
    const key = row.account_id ? `account:${row.account_id}` : `legacy:${row.id}`;
    if (!households.has(key)) households.set(key, { accountId: row.account_id || null, legacy: row.account_id ? null : row });
  }
  return [...households.values()];
}

// The ONE profile across these households whose address matches the lead's
// validated address, or null when none or more than one does (a supplied
// address is required — "no address" never picks a household). An account
// household searches all its profiles; a legacy one is its single profile.
async function uniqueProfileAcrossAccounts(dbConn, households, resolved) {
  if (!resolved.address?.line1) return null;
  const matches = [];
  for (const household of households) {
    if (household.legacy) {
      if (await profileMatchesOrQuarantined(dbConn, household.legacy, resolved.address, resolved.location)) matches.push(household.legacy);
      continue;
    }
     
    const hit = await matchExistingAccountProfile(dbConn, { accountId: household.accountId, existingCustomer: { id: null } }, resolved.address, resolved.location);
    if (hit?.id) matches.push(hit);
  }
  return matches.length === 1 ? matches[0] : null;
}

// The account for one full-identity household: an account household's
// primary (else oldest) live profile; a legacy profile attached to its OWN
// new account under the non-blocking comms fence (null when busy/changed —
// the caller answers a recoverable retry).
async function accountForHousehold(trx, household) {
  if (household.legacy) return attachLinkedProfileToOwnAccount(trx, household.legacy);
  const existingCustomer = await trx('customers')
    .where({ account_id: household.accountId })
    .whereNull('deleted_at')
    .orderBy('is_primary_profile', 'desc')
    .orderBy('created_at', 'asc')
    .first();
  return existingCustomer ? { accountId: household.accountId, existingCustomer } : null;
}

async function resolveOrLinkCustomerForLead(trx, freshLead, resolved, token) {
  const { ensureCustomerAccount } = require('./admin-customers');
  const verifiedContact = await leadContactVerified(freshLead, token, trx);
  // Several live accounts can legitimately share one phone (Codex #4737 r5
  // P1 — admin-customers.js supports it), while ensureCustomerAccount picks
  // the first. So a verified lead's property is matched across EVERY
  // phone-matched household: a unique address match is reused; none or
  // several get a separate new account, never an "Additional property"
  // under an arbitrarily chosen household. The shared-phone match runs
  // BEFORE any account is created (local audit P1), so a reuse or an
  // already_booked answer never leaves an orphan customer_accounts row.
  // An UNVERIFIED (web-form) lead whose own
  // untouched intake profile the form just minted books onto THAT profile
  // instead of a second customer row.
  if (!verifiedContact) {
    const reusedShell = await tryReuseOwnIntakeShell(trx, freshLead, resolved);
    if (reusedShell) return reusedShell;
  }
  const sharedPhoneHouseholds = verifiedContact ? await phoneMatchedHouseholds(trx, freshLead.phone) : [];
  const multiAccount = sharedPhoneHouseholds.length > 1;
  if (multiAccount) {
    const matched = await uniqueProfileAcrossAccounts(trx, sharedPhoneHouseholds, resolved);
    if (matched) return reuseWithProvenance(trx, freshLead, matched, resolved);
  }
  // The ONE full-identity household (Codex #4737 r13 pre-push P0) is used
  // directly — ensureCustomerAccount's own phone lookup matches a last-ten
  // suffix, so it is only ever asked for a NEW account here, never to find
  // an existing one.
  const single = verifiedContact && sharedPhoneHouseholds.length === 1 ? sharedPhoneHouseholds[0] : null;
  let account;
  if (single) {
    account = await accountForHousehold(trx, single);
    if (!account) return { locationFailure: 'address_unresolved' };
  } else {
    account = await ensureCustomerAccount(trx, {
      firstName: freshLead.first_name || 'New Lead',
      lastName: freshLead.last_name || '',
      phone: freshLead.phone || '',
      email: freshLead.email || null,
      forceNewAccount: true,
      ignorePhoneMatch: true,
      fenceAttach: true,
    });
  }
  if (single) {
    const matched = await matchExistingAccountProfile(trx, account, resolved.address, resolved.location);
    if (matched) return reuseWithProvenance(trx, freshLead, matched, resolved);
  }
  const created = await createCustomerForLead(trx, freshLead, resolved.address, resolved.location, account);
  // Server-owned provenance for loadTrustedCustomer (local audit P1): this
  // prospect is this lead's own, found again on every retry. A profile
  // created under an EXISTING account is that account's property, trusted
  // only under the verified-phone proof (Codex #4737 r7 pre-push P0).
  await trx('lead_activities').insert({
    lead_id: freshLead.id,
    activity_type: CONSULTATION_PROSPECT_ACTIVITY,
    description: 'Consultation page created a prospect profile for this lead',
    performed_by: 'consultation_page',
    metadata: JSON.stringify({ customer_id: created.id, ...(account.existingCustomer ? { requires_verification: true } : {}) }),
  });
  return { customer: created };
}

// Attach a KNOWN, specific legacy profile (`linked`, no account_id yet) to
// its OWN brand-new account (Codex #4737 r8 P1). This must never go through
// ensureCustomerAccount/findAccountByContact's phone lookup — several live
// accounts can legitimately share one phone (Codex #4737 r5 P1), so that
// lookup can resolve to a DIFFERENT household's account that merely shares
// this phone, silently reparenting `linked` under a stranger's account.
// Mirrors admin-customers.js's own attach path
// (attachMatchedCustomerToAccount + its fenceMatchedCustomer caller): the
// lead row is already locked, so the attach takes the non-blocking
// customer-comms fence, then RE-RESOLVES the exact row before writing —
// busy or already-attached (the world moved under us) returns null and the
// caller fails closed/recoverable, never a blocking wait (which could
// deadlock a merge-undo) and never a second account for this profile.
async function attachLinkedProfileToOwnAccount(trx, linked) {
  const { tryLockCustomerComms } = require('../utils/customer-comms-lock');
  if (!(await tryLockCustomerComms(trx, linked.id))) return null;
  const fresh = await trx('customers').where({ id: linked.id }).first();
  if (!fresh || fresh.account_id) return null;
  // Shared write (Codex #4737 r9 P1) — see services/customer-account-attach.js.
  const { attachCustomerToNewAccount } = require('../services/customer-account-attach');
  const accountId = await attachCustomerToNewAccount(trx, fresh);
  return { accountId, existingCustomer: { ...fresh, account_id: accountId } };
}

// A linked lead booking a DIFFERENT property of its account: that account's
// matching profile is reused, else a new "Additional property" profile is
// created under it (a legacy profile with no account is attached to its OWN
// new account first — see attachLinkedProfileToOwnAccount).
// Whether this token may use an existing profile: verified-phone proof, or
// the profile is an outright (flow-created) prospect in this lead's own
// provenance.
// Whether any provenance row of this lead already makes this profile an
// outright (flow-created, merge-free) prospect.
async function profileAlreadyOutright(dbConn, leadId, profileId) {
  const rows = await dbConn('lead_activities').where({ lead_id: leadId, activity_type: CONSULTATION_PROSPECT_ACTIVITY }).select('metadata');
  for (const row of rows || []) {
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
    if (await outrightProspect(dbConn, meta, profileId)) return true;
  }
  return false;
}

async function tokenMayUseProfile(dbConn, lead, profile, token) {
  if (await verifiedForCustomer(lead, profile, token, dbConn)) return true;
  return profileAlreadyOutright(dbConn, lead.id, profile.id);
}

async function resolveOtherAccountProperty(trx, freshLead, linked, resolved, token) {
  let account = linked.account_id ? { accountId: linked.account_id, existingCustomer: linked } : null;
  if (!account) {
    account = await attachLinkedProfileToOwnAccount(trx, linked);
    // Fence busy, or the row was attached/changed since freshCustRow was
    // read — recoverable, same shape provisionLinkedCustomer already
    // returns for an address that changed under the lock.
    if (!account) return { locationFailure: 'address_unresolved' };
  }
  const existing = await matchExistingAccountProfile(trx, account, resolved.address, resolved.location);
  // An EXISTING sibling property is reused only when this token may see it
  // (Codex #4737 r12 pre-push P0): the verified-phone proof, or it is itself
  // a flow-created prospect of this lead. Otherwise nothing about it is read
  // or booked — fail closed, recoverable.
  if (existing && !(await tokenMayUseProfile(trx, freshLead, existing, token))) {
    return { locationFailure: 'address_unresolved' };
  }
  const chosen = existing
    ? await reuseMatchedProfile(trx, freshLead, existing, resolved)
    : { customer: await createCustomerForLead(trx, freshLead, resolved.address, resolved.location, account) };
  // The selected property becomes this lead's consultation provenance
  // (Codex #4737 r7 pre-push P1): loadTrustedCustomer prefers it, so a
  // reopened link and every retry see THIS profile and its assessment.
  // Extending the flow's OWN outright-trusted prospect keeps that trust
  // (Codex #4737 r7 pre-push P1): only an independently existing account's
  // property needs the verified-phone proof.
  if (chosen.customer) {
    // Outright trust carries over ONLY to a profile this flow just created
    // while extending its own outright prospect, or to an existing profile
    // already outright on its own (Codex #4737 r13 pre-push P0) — never to
    // a staff-added sibling merely reached through a verified token.
    const prior = await latestProvenance(trx, freshLead.id);
    const ownProspect = existing
      ? await profileAlreadyOutright(trx, freshLead.id, chosen.customer.id)
      : await outrightProspect(trx, prior, linked.id);
    await trx('lead_activities').insert({
      lead_id: freshLead.id,
      activity_type: CONSULTATION_PROSPECT_ACTIVITY,
      description: 'Consultation page booked an additional property for this lead',
      performed_by: 'consultation_page',
      metadata: JSON.stringify({ customer_id: chosen.customer.id, ...(ownProspect ? {} : { requires_verification: true }) }),
    });
  }
  return chosen;
}

// A verified lead's existing property, reused: its own open assessment wins
// (already_booked), else it is the booking customer, at its OWN stored pin
// when it has one.
// A verified lead reusing an existing account's profile records it as this
// lead's provenance (Codex #4737 r9 pre-push P1): a lead whose own
// customer_id is untrusted is never relinked, so without this a reopened
// link could not find the booking and the lead-wide dedupe would miss it.
// It is an existing account's property: trusted later only under the
// verified-phone proof.
async function reuseWithProvenance(trx, freshLead, matched, resolved) {
  const reused = await reuseMatchedProfile(trx, freshLead, matched, resolved);
  if (reused.customer) {
    await trx('lead_activities').insert({
      lead_id: freshLead.id,
      activity_type: CONSULTATION_PROSPECT_ACTIVITY,
      description: 'Consultation page booked an existing property for this lead',
      performed_by: 'consultation_page',
      metadata: JSON.stringify({ customer_id: reused.customer.id, requires_verification: true }),
    });
  }
  return reused;
}

// The lead's OWN intake profile (shell reuse).
//
// lead-webhook.js creates a customer (pipeline_stage 'new_lead') and then the
// lead (customer_id = that customer) seconds later. The page distrusts
// leads.customer_id for an unverified contact (Codex #4737 P0: for a phone
// that already exists the webhook links the lead to the EXISTING row, which
// may be someone else's real account), so it used to mint a second prospect
// for every web-form lead. This returns the linked customer ONLY when every
// sign says the form minted it for this very lead and nothing has touched it
// since; anything else returns null and the caller creates the prospect as
// before. Reads only (callers hold the comms fence and the lead row lock).
const OWN_SHELL_MAX_AGE_MS = 10 * 60 * 1000;
const OWN_SHELL_COLUMNS = [
  'id', 'first_name', 'last_name', 'phone', 'email', 'account_id', 'is_primary_profile', 'active', 'pipeline_stage', 'created_at',
  'address_line1', 'address_line2', 'city', 'state', 'zip', 'latitude', 'longitude',
  // The columns customer-dedupe's loserAutoBlockers reads off the row.
  'stripe_customer_id', 'password_hash', 'payer_id', 'billing_mode', 'monthly_rate',
];

// The shell was created no later than the lead and at most 10 minutes before it.
function shellMintedForLead(shell, lead) {
  const shellAt = new Date(shell.created_at).getTime();
  const leadAt = new Date(lead.created_at).getTime();
  if (!Number.isFinite(shellAt) || !Number.isFinite(leadAt)) return false;
  return shellAt <= leadAt && leadAt - shellAt <= OWN_SHELL_MAX_AGE_MS;
}

// Full phone identity (never a last-10 suffix) and trimmed lowercased email.
function shellIdentityMatches(shell, lead) {
  const { phoneIdentityKey } = require('../utils/phone');
  const leadKey = phoneIdentityKey(lead.phone);
  if (!leadKey || phoneIdentityKey(shell.phone) !== leadKey) return false;
  const email = (value) => String(value || '').trim().toLowerCase();
  return email(shell.email) === email(lead.email);
}

// No billing/visit/login history (customer-dedupe's shell test) and no merge
// in either direction.
async function shellUntouched(dbConn, shell) {
  const { loserAutoBlockers } = require('../services/customer-dedupe');
  if ((await loserAutoBlockers(dbConn, shell)).length) return false;
  if (await mergedWinnerId(dbConn, shell.id)) return false;
  return !(await wonAMerge(dbConn, shell.id));
}

// This lead is the FIRST live lead on the shell, and no OTHER lead's
// consultation provenance names it.
async function shellOwnedOnlyByLead(dbConn, shell, lead) {
  const earlierLead = await dbConn('leads')
    .where({ customer_id: shell.id })
    .whereNull('deleted_at')
    .whereNot('id', lead.id)
    .where('created_at', '<', lead.created_at)
    .first('id');
  if (earlierLead) return false;
  const otherProvenance = await dbConn('lead_activities')
    .where({ activity_type: CONSULTATION_PROSPECT_ACTIVITY })
    .whereNot('lead_id', lead.id)
    .whereRaw("metadata->>'customer_id' = ?", [String(shell.id)])
    .first('lead_id');
  return !otherProvenance;
}

// The shell must be the primary AND only live profile of its own account
// (Codex #7250 security P2): an existing account whose full phone differs but
// shares the last ten digits is missed by the webhook's exact match, and
// ensureCustomerAccount's suffix match then files the shell as that unrelated
// household's "Additional property". Outright trust there would book a real
// assessment under another account.
async function shellAloneInAccount(dbConn, shell) {
  if (shell.is_primary_profile !== true || !shell.account_id) return false;
  const sibling = await dbConn('customers')
    .where({ account_id: shell.account_id, active: true })
    .whereNull('deleted_at')
    .whereNot('id', shell.id)
    .first('id');
  return !sibling;
}

// A complete stored address (street, city and ZIP). A partial one is never
// reused (Codex #7250 r1 P2): the booking would keep the incomplete dispatch
// address, and writing the fill would also have to update the profile's
// property rows; a new prospect gets the validated address instead.
function shellAddressComplete(shell) {
  return ['address_line1', 'city', 'zip'].every((column) => String(shell[column] || '').trim());
}

async function leadOwnIntakeShell(dbConn, lead) {
  if (!lead?.customer_id || !lead.created_at) return null;
  const shell = await dbConn('customers').where({ id: lead.customer_id }).whereNull('deleted_at').first(...OWN_SHELL_COLUMNS);
  if (!shell || shell.active !== true || shell.pipeline_stage !== 'new_lead') return null;
  if (!shellMintedForLead(shell, lead) || !shellIdentityMatches(shell, lead) || !shellAddressComplete(shell)) return null;
  if (!(await shellAloneInAccount(dbConn, shell))) return null;
  if (!(await shellOwnedOnlyByLead(dbConn, shell, lead))) return null;
  return (await shellUntouched(dbConn, shell)) ? shell : null;
}

// Books an unverified lead onto its own intake shell. Returns the same shape
// as resolveOrLinkCustomerForLead ({ customer, location } or { eligibility }),
// or null to fall through to the new-prospect path (not a shell, a stored
// address that clearly differs, the comms fence busy, or a location the
// reuse could not settle). The provenance row carries NO requires_verification:
// like a flow-created prospect, the shell is outright trusted for this lead.
async function tryReuseOwnIntakeShell(trx, freshLead, resolved) {
  if (!freshLead.customer_id) return null;
  const { tryLockCustomerComms } = require('../utils/customer-comms-lock');
  // Non-blocking (the lead row is locked): busy = not reused this time.
  if (!(await tryLockCustomerComms(trx, freshLead.customer_id))) return null;
  const shell = await leadOwnIntakeShell(trx, freshLead);
  if (!shell) return null;
  if (profileAffirmativelyDiffers(shell, resolved.address)) return null;
  // The full unit must be EQUAL (Codex #7250 r2 P2): a stored shell with no
  // unit would otherwise absorb a booking for "Apt 4" and dispatch to the
  // building without the apartment. premiseUnitKey = the shared normalizer's
  // key ("Bldg 2" never equals "Apt 2"; no unit on both sides is equal).
  if (premiseUnitKey(shell.address_line1, shell.address_line2) !== premiseUnitKey(resolved.address?.line1, resolved.address?.line2)) return null;
  const reused = await reuseMatchedProfile(trx, freshLead, shell, resolved);
  if (reused.eligibility) return reused;
  if (!reused.customer) return null;
  const { customer } = reused;
  await trx('lead_activities').insert({
    lead_id: freshLead.id,
    activity_type: CONSULTATION_PROSPECT_ACTIVITY,
    description: "Consultation page reused the lead's own intake profile",
    performed_by: 'consultation_page',
    metadata: JSON.stringify({ customer_id: customer.id }),
  });
  return { ...reused, customer };
}

async function reuseMatchedProfile(trx, freshLead, matched, resolved) {
  // includeRescheduleUrl:false — this runs under the caller's advisory
  // lock (round 13, Codex pre-push P1, 2026-09-24); see
  // resolveEligibility's own docblock.
  const eligibility = await resolveEligibility(trx, freshLead, matched, { includeRescheduleUrl: false });
  if (eligibility.state !== 'ok') return { eligibility };
  const review = require('../services/customer-geocode-review');
  const reviewed = await review.reviewedCustomerLocation(matched, trx);
  const rawMatchesReviewed = sameCoordinates(matched, reviewed);
  if (reviewed.latitude != null && reviewed.longitude != null && rawMatchesReviewed) {
    return { customer: reviewed, location: { lat: parseFloat(reviewed.latitude), lng: parseFloat(reviewed.longitude) } };
  }
  if (reviewed.geocode_review_blocked) return { locationFailure: 'address_unresolved' };
  // A legacy profile with no stored coordinates gets the validated ones
  // (Codex #4737 r3 P1): createSelfBooking reloads the customer's own
  // coordinates for its commit-time travel check. The customer-comms fence
  // for this customer (known only mid-transaction) is taken NON-blocking:
  // the lead row is already locked, and a blocking wait could deadlock a
  // merge-undo. Not acquired → the coordinates are simply not persisted
  // (the booking still carries the validated location as expectedLocation).
  const { tryLockCustomerComms } = require('../utils/customer-comms-lock');

  if (!(await tryLockCustomerComms(trx, matched.id))) {
    // Fail closed, recoverable, when there IS an authoritative reviewed pin
    // this branch cannot mirror (Codex P1): `matched`'s raw coordinates
    // already proved different from `reviewed`'s above (the samePin check
    // that would have returned early), so falling back to `matched` +
    // the provider-resolved `resolved.location` can silently agree with
    // the stale, rejected point staff verification was meant to correct,
    // passing the booking's expected-location check at the wrong address.
    // With no reviewed pin to lose (a fresh/no-review case), the prior
    // fall-back behavior is unchanged.
    if (reviewed.latitude != null && reviewed.longitude != null) {
      logger.warn(`[inspection-public] comms fence busy for ${matched.id}; reviewed pin could not be mirrored`);
      return { locationFailure: 'address_unresolved' };
    }
    logger.warn(`[inspection-public] comms fence busy for ${matched.id}; coordinates not persisted`);
    return { customer: matched, location: resolved.location };
  }
  try {
    const fenced = await review.withCustomerReviewWriteFence(matched.id, trx, async (fencedTrx) => {
      // Re-read after both the customer and primary property are locked. A
      // concurrent address edit or geocode decision must win rather than
      // receiving the provider result computed before this transaction.
      const fresh = await fencedTrx('customers').where({ id: matched.id }).whereNull('deleted_at')
        .first('id', 'account_id', ...STORED_ADDRESS_FIELDS);
      const unchanged = fresh
        && String(fresh.account_id || '') === String(matched.account_id || '')
        && STORED_ADDRESS_FIELDS.every((f) => (fresh[f] ?? null) === (matched[f] ?? null));
      if (!unchanged) return { locationFailure: 'address_unresolved' };
      const freshReviewed = await review.reviewedCustomerLocation(fresh, fencedTrx);
      if (freshReviewed.geocode_review_blocked) return { locationFailure: 'address_unresolved' };
      if (freshReviewed.latitude != null && freshReviewed.longitude != null) {
        const coordinates = {
          latitude: Number(freshReviewed.latitude),
          longitude: Number(freshReviewed.longitude),
        };
        if (Number(fresh.latitude) !== coordinates.latitude || Number(fresh.longitude) !== coordinates.longitude) {
          await fencedTrx('customers').where({ id: matched.id }).update({ ...coordinates, updated_at: new Date() });
        }
        return {
          customer: { ...matched, ...freshReviewed, ...coordinates },
          location: { lat: coordinates.latitude, lng: coordinates.longitude },
        };
      }
      const after = { latitude: resolved.location.lat, longitude: resolved.location.lng };
      await fencedTrx('customers').where({ id: matched.id }).update({ ...after, updated_at: new Date() });
      return { customer: { ...matched, ...after }, location: resolved.location };
    }, { lockWhenDisabled: true, wait: false });
    return fenced || { locationFailure: 'address_unresolved' };
  } catch (error) {
    if (error?.code === '55P03') return { locationFailure: 'address_unresolved' };
    throw error;
  }
}

router.get('/:token', async (req, res, next) => {
  if (!leadInspectionLinkLive()) return res.status(404).json({ error: 'not_found' });
  const verified = verifyLeadConsultationToken(req.params.token);
  if (!verified) {
    return verifyIgnoringExpiry(req.params.token)
      ? res.json({ state: 'expired' })
      : res.status(404).json({ error: 'not_found' });
  }

  try {
    const lead = await loadLead(db, verified.leadId);
    if (!lead) return res.json({ state: 'gone' });

    const custRow = await loadTrustedCustomer(db, lead, verified);
    // Customer-page-view log (bots/staff skipped, deduped, never blocks).
    // Only the TRUSTED customer is attributed: leads.customer_id can come
    // from unverified submitted contact info (see loadTrustedCustomer).
    void recordPageView({ req, page: 'inspection', customerId: custRow?.id || null, subjectType: 'lead', subjectId: lead.id });
    const leadPayload = buildLeadPayload(lead, custRow);

    const eligibility = await readEligibility(lead, custRow, verified);
    if (eligibility.state !== 'ok') {
      return res.json(eligibilityResponse(eligibility, leadPayload));
    }

    // GET goes through finalizeBookingLocation like every other producer of a
    // booking location (see its docblock) — a stored address that resolves
    // but sits outside the service area must stop here with the out-of-area
    // page state, not fall through to needs_address:false with an empty
    // calendar (Codex pre-push P1, 2026-09-24).
    const booking = require('./booking');
    booking._internals.readRainOutlook(); // not awaited: the list joins it, so the forecast and the address checks run together
    const resolved = await finalizeBookingLocation(lead, custRow, null);
    // The hero shows the address actually being booked (Codex #4737 r22
    // P2): when the stored one did not geocode and the lead's address won,
    // that fallback is what the times and the commit use.
    if (resolved.address?.line1 && resolved.source !== 'customer') {
      leadPayload.has_address = true;
      leadPayload.address_display = addressDisplay({ line1: resolved.address.line1, city: resolved.address.city, zip: resolved.address.zip });
    }
    if (resolved.failure === 'out_of_area') {
      return res.json({ state: 'out_of_area', county: resolved.county || null, lead: leadPayload, waitlist_ticket: mintWaitlistTicket(lead.id, resolved.county) });
    }
    if (resolved.failure === 'service_area_unavailable') {
      alertStuckLead(lead, custRow, 'times_failed', { req });
      return res.json({
        state: 'ok',
        lead: leadPayload,
        availability: null,
        needs_address: false,
        selfServeNotice: true,
        service_area_unavailable: true,
      });
    }

    const config = await booking._internals.loadBookingConfig();
    const range = bookingRange(config);
    const catalog = await loadAssessmentCatalog();
    // A disabled/archived assessment offers no times at all (Codex #4737 r7
    // P2) — the commit would refuse them anyway.
    if (!catalog.serviceId) {
      alertStuckLead(lead, custRow, 'times_failed', { req });
      return res.json({ state: 'ok', lead: leadPayload, availability: null, needs_address: false, selfServeNotice: true, booking_unavailable: true });
    }

    let availability = null;
    if (resolved.location) {
      try {
        const built = await buildAvailabilityForLead(resolved.location, { ...range, config, duration: catalog.durationMinutes, offer: true, address: resolved.address, customer: custRow, leadId: lead.id });
        availability = built ? shapeAvailability(built, range) : null;
      } catch (err) {
        logger.error(`[inspection-public] availability failed for lead ${lead.id}: ${err.message}`);
      }
      alertStuckLead(lead, custRow, emptyTimesReason(availability), { req });
    }

    return res.json({
      state: 'ok',
      lead: leadPayload,
      availability,
      needs_address: !resolved.location,
      selfServeNotice: true,
      // The catalog duration the visit is actually built and booked with
      // (Codex #4737 r4 P2) — the page shows this, never a hardcoded number.
      durationMinutes: catalog.durationMinutes,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:token/availability', findSlotsLimiter, async (req, res, next) => {
  if (!leadInspectionLinkLive()) return res.status(404).json({ error: 'not_found' });
  // Token before body validation (Codex #4737 r1 P0): an invalid token
  // always gets the generic 404, never a validation 400.
  const verified = verifyLeadConsultationToken(req.params.token);
  if (!verified) return res.status(404).json({ error: 'not_found' });
  const addressInput = typeof req.body?.address === 'string' ? req.body.address.trim() : '';
  if (!addressInput) return res.status(400).json({ error: 'address required' });

  try {
    const lead = await loadLead(db, verified.leadId);
    if (!lead) return res.status(404).json({ error: 'not_found' });
    const custRow = await loadTrustedCustomer(db, lead, verified);
    // Same eligibility predicate as GET / find-slots / commit (Codex #4737
    // r11 P2): a converted or already-booked lead gets the terminal shape
    // before any geocoding or availability work.
    const eligibility = await readEligibility(lead, custRow, verified);
    if (eligibility.state !== 'ok') {
      return res.json(eligibilityResponse(eligibility, buildLeadPayload(lead, custRow)));
    }

    const resolved = await finalizeBookingLocation(lead, custRow, addressInput);
    if (resolved.failure) {
      if (resolved.failure === 'service_area_unavailable') return res.status(503).json({ error: 'service_area_unavailable' });
      if (resolved.failure === 'out_of_area') return res.status(422).json({ error: 'out_of_area', county: resolved.county || null, waitlist_ticket: mintWaitlistTicket(lead.id, resolved.county) });
      return res.status(422).json({ error: 'address_unresolved' });
    }

    const booking = require('./booking');
    const config = await booking._internals.loadBookingConfig();
    const range = bookingRange(config);
    const catalog = await loadAssessmentCatalog();
    if (!catalog.serviceId) return res.status(503).json({ error: 'booking_unavailable' });
    let availability = null;
    try {
      const built = await buildAvailabilityForLead(resolved.location, { ...range, config, duration: catalog.durationMinutes, offer: true, address: resolved.address, customer: custRow, leadId: lead.id });
      availability = built ? shapeAvailability(built, range) : null;
    } catch (err) {
      logger.error(`[inspection-public] address availability failed for lead ${lead.id}: ${err.message}`);
    }
    return res.json({ availability, needs_address: false });
  } catch (err) {
    next(err);
  }
});

// The find-slots-specific copy for a failed finalizeBookingLocation
// resolution (distinct from sendLocationFailure's default — this route's own
// error contract), named out of the route handler so the message choice
// lives in one place instead of an inline ternary in the handler's own
// branch count.
function findSlotsAddressFailureMessage(failure) {
  return failure === 'address_unresolved'
    ? "We couldn't find that address. Please check it and try again."
    : 'An address is needed before we can search for times.';
}

router.post('/:token/find-slots', findSlotsLimiter, async (req, res, next) => {
  if (!leadInspectionLinkLive()) return res.status(404).json({ error: 'not_found' });
  // Token before body validation (Codex #4737 r1 P0): an invalid token
  // always gets the generic 404, never a validation 400.
  const verified = verifyLeadConsultationToken(req.params.token);
  if (!verified) return res.status(404).json({ error: 'not_found' });
  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  if (!query) return res.status(400).json({ error: 'query required' });
  if (query.length > 500) return res.status(400).json({ error: 'query too long' });
  const addressInput = typeof req.body?.address === 'string' ? req.body.address.trim() : '';

  try {
    const lead = await loadLead(db, verified.leadId);
    if (!lead) return res.status(404).json({ error: 'not_found' });
    const custRow = await loadTrustedCustomer(db, lead, verified);

    // Same eligibility predicate GET and the commit's pre-lock fast path run
    // (round-10 P2) — a converted or already-booked lead must stop here,
    // BEFORE the paid parseWhen LLM call and a geocode/availability build,
    // not just be refused by the commit at the end.
    const eligibility = await readEligibility(lead, custRow, verified);
    if (eligibility.state !== 'ok') {
      return res.json(eligibilityResponse(eligibility, buildLeadPayload(lead, custRow)));
    }

    // Routed through finalizeBookingLocation (not a raw resolveServiceAddress
    // call) so a directly-supplied out-of-area address can't be used to pull
    // slot availability for a location that would never survive the commit
    // handler's own area check (Codex pre-push P1, 2026-09-24).
    const resolved = await finalizeBookingLocation(lead, custRow, addressInput);
    if (resolved.failure) {
      if (resolved.failure === 'service_area_unavailable') return res.status(503).json({ error: 'service_area_unavailable' });
      if (resolved.failure === 'out_of_area') return res.status(422).json({ error: 'out_of_area', county: resolved.county || null, waitlist_ticket: mintWaitlistTicket(lead.id, resolved.county) });
      return res.status(400).json({ error: findSlotsAddressFailureMessage(resolved.failure) });
    }

    const booking = require('./booking');
    const config = await booking._internals.loadBookingConfig();
    const range = bookingRange(config);
    const catalog = await loadAssessmentCatalog();
    if (!catalog.serviceId) return res.status(503).json({ error: 'booking_unavailable' });

    const { parseWhen, summarizeWindow } = require('../services/scheduling/parse-when');
    const when = await parseWhen(query, searchParseOpts(config));

    let availability = null;
    try {
      availability = await buildAvailabilityForLead(resolved.location, {
        rangeFrom: when.dateFrom, rangeTo: when.dateTo, config,
        duration: catalog.durationMinutes, timeOfDay: when.timeOfDay, offer: true, address: resolved.address, customer: custRow, leadId: lead.id,
      });
    } catch (err) {
      logger.error(`[inspection-public] find-slots availability failed for lead ${lead.id}: ${err.message}`);
    }
    if (!availability) {
      return res.status(503).json({ error: 'Slot search is unavailable right now. Please pick from the times below.' });
    }

    const slotCount = (availability.days || []).reduce((n, d) => n + (Array.isArray(d.slots) ? d.slots.length : 0), 0);
    return res.json({
      summary: summarizeWindow(when, { count: slotCount, nearby: availability.nearby }),
      understood: when.understood,
      window: { date_from: when.dateFrom, date_to: when.dateTo },
      time_of_day: when.timeOfDay,
      availability: shapeAvailability(availability, range),
    });
  } catch (err) {
    next(err);
  }
});

// Whether a linked profile may take a corrected address in place (see
// provisionLinkedCustomer): no visit history AND this flow's own
// outright-trusted prospect (the lead's latest provenance names this exact
// profile, not merely `requires_verification`). A coordinate-less profile is
// NOT, on its own, grounds for in-place correction (Codex round-12 P2) — an
// address that never geocoded is exactly as true of a legacy LINKED
// customer (another property this account already had on file) as it is of
// a flow-created prospect, and only the latter is safe to overwrite.
async function correctableInPlace(trx, freshLead, profile) {
  const history = await trx('scheduled_services').where({ customer_id: profile.id }).select('id').limit(1);
  if (history.length > 0) return false;
  const prior = await latestProvenance(trx, freshLead.id);
  return outrightProspect(trx, prior, profile.id);
}

// The linked-customer half of phase 1 (split out of provisionCommitCustomer).
// Runs under its locks; returns { custRow, location } or a terminal
// { locationFailure } / { eligibility }.
async function provisionLinkedCustomer(trx, {
  freshLead, freshCustRow, storedCustRow, custRow, resolved, verified,
}) {
  let provisioned = freshCustRow;
  let location = resolved.location;
  // Compare the fresh row's stored-address fields against the
  // PRE-LOCK custRow snapshot `resolved` was actually computed
  // against (Codex pre-push P1, 2026-09-24) — never re-resolve here,
  // which would mean a geocode/county network call while holding the
  // lock. Identical → the pre-lock resolution still describes this
  // exact row, safe to reuse outright, no new work needed.
  const addressUnchanged = STORED_ADDRESS_FIELDS.slice(0, 5).every(
    (f) => (storedCustRow?.[f] ?? null) === (custRow?.[f] ?? null)
  );
  if (!addressUnchanged) {
    // Another commit changed this row's stored address between the
    // pre-lock read and the lock, or the lead linked to a customer
    // in that same window — the pre-lock resolution may no longer
    // describe this row, and re-resolving here is exactly the
    // network call under the lock this rule forbids. Fail closed
    // and recoverable; the client retries.
    return { locationFailure: 'address_unresolved' };
  }
  provisioned = freshCustRow;
  if (reviewRefusesBooking(freshCustRow, storedCustRow, resolved)) {
    return { locationFailure: 'address_unresolved' };
  }
  // A supplied address that is NOT the linked profile's own address is
  // ANOTHER property of the account (Codex #4737 r6 P1) — it reuses that
  // account's matching profile or becomes a new one; the linked profile is
  // never overwritten. The only profile corrected in place is one with no
  // visits yet that is either this flow's OWN outright-trusted prospect
  // (server-owned provenance — Codex #4737 r7 P2) or holds an address that
  // never geocoded (no coordinates: nothing validated to lose).
  // A lead-address fallback is held to the same rule as a typed one
  // (Codex #4737 r11 pre-push P1): neither overwrites an established
  // property. Phase 1 runs only on a resolved location, so any source but
  // this row's own address is one of those two.
  const anotherProperty = resolved.source !== 'customer'
    && Boolean(freshCustRow.address_line1)
    && !profileMatchesAddress(freshCustRow, resolved.address, resolved.location)
    && !(await correctableInPlace(trx, freshLead, freshCustRow));
  if (anotherProperty) {
    const other = await resolveOtherAccountProperty(trx, freshLead, freshCustRow, resolved, verified);
    if (other.eligibility) return { eligibility: other.eligibility };
    if (other.locationFailure) return { locationFailure: other.locationFailure };
    return { custRow: other.customer, location: other.location || resolved.location };
  }
  // verified_by_review (Codex P1): loadTrustedCustomer's reviewedCustomerLocation
  // call returns freshCustRow.latitude/longitude for ANY stored pin, review
  // row or not — without this flag, a customer with no customer_geocode_reviews
  // row at all still counted as "retainReviewedLocation" below, so a caller
  // who explicitly supplied the same normalized street+ZIP to correct a bad
  // pin had their correction silently discarded for an old, never-reviewed
  // point.
  const reviewedLocation = freshCustRow.verified_by_review
    && freshCustRow.latitude != null && freshCustRow.longitude != null
    ? { lat: Number(freshCustRow.latitude), lng: Number(freshCustRow.longitude) }
    : null;
  const matchesStoredAddress = profileMatchesAddress(storedCustRow, resolved.address, resolved.location);
  const retainReviewedLocation = [
    Boolean(reviewedLocation),
    Boolean(storedCustRow.address_line1),
    matchesStoredAddress,
  ].every(Boolean);
  if (resolved.source !== 'customer' && !retainReviewedLocation) {
    // The pre-lock resolution did NOT come from this row's own
    // stored address (it was empty, or the stored one failed to
    // geocode and a lead/supplied fallback won) — write the
    // validated resolution back so a missing/bad address isn't
    // asked for again (this file's own contract — see the header).
    // An address that matches this row (same street and unit, and ZIP or
    // pin) keeps the row's city on file, the city its list read
    // (zoneFallbackCity), only when the far-south funnel's zone comes from
    // it: the typed city is in no zone and the row's city is in a funneled
    // one (slot-zone.js leadBookingZone, isFunnelZone), so a typed name no
    // zone lists would take the property out of the zone its list read, for
    // this commit, its refusal's times and every retry (owner rule B,
    // pre-push P1s on 850a6a79f0 and 7a682696f6). A place the area check
    // refuses (Punta Gorda) is never kept: the typed address passed that
    // check. Nor is any city kept over a typed South Hillsborough town,
    // which the area check may admit by its name. Every other address takes
    // the typed city, the validated
    // correction (pre-push P1s on 63e29d5511 and f344681474: a zone with no
    // truck rule, such as Sarasota, needs no kept city); with the funnel off
    // no zone is read from it. The match reads the trusted view of the row
    // (freshCustRow), as the list does: its pin can be the primary
    // property's (pre-push P1 on c49372bb7d). This branch does not keep the
    // whole profile, so no `retained`.
    const listCity = zoneFallbackCity(freshCustRow, resolved.address, resolved.location);
    const { zone: cityZone, fromCustomer } = funnelOn()
      ? await leadBookingZone(trx, zoneFunnelInputs(resolved.address), listCity) : {};
    const city = fromCustomer && isFunnelZone(cityZone) ? listCity : resolved.address.city;
    const after = {
      address_line1: resolved.address.line1,
      address_line2: resolved.address.line2,
      city,
      state: resolved.address.state,
      zip: resolved.address.zip,
      latitude: resolved.location.lat,
      longitude: resolved.location.lng,
    };
    await trx('customers').where({ id: freshCustRow.id }).update({ ...after, updated_at: new Date() });
    provisioned = { ...freshCustRow, ...after };
  }
  // else resolved.source === 'customer': the pre-lock resolution WAS
  // this row's own stored address. Its text needs no write-back, but
  // coordinates it lacked are persisted (local audit P1) —
  // createSelfBooking reloads the row for its commit-time travel check,
  // which must never run locationless.
  else {
    const after = retainReviewedLocation
      ? { latitude: reviewedLocation.lat, longitude: reviewedLocation.lng }
      : { latitude: resolved.location.lat, longitude: resolved.location.lng };
    const mirrorMatches = sameCoordinates(storedCustRow, after);
    if (!mirrorMatches) {
      await trx('customers').where({ id: freshCustRow.id }).update({ ...after, updated_at: new Date() });
    }
    provisioned = { ...freshCustRow, ...after };
    location = { lat: after.latitude, lng: after.longitude };
  }
  return { custRow: provisioned, location };
}

// Phase 1 of the commit (split out of the handler, Codex #4737 r1 P2): under
// the per-lead advisory lock, re-read the lead + customer, re-run
// eligibility, and provision/link the customer. Returns { eligibility } for a
// terminal state, { locationFailure } for an address that changed under the
// lock, or { custRow, location } to book with. DB work on `trx` only — no
// network I/O while the lock is held (see the handler's phase-1 note).
async function provisionCommitCustomer({ lead, custRow, resolved, verified }) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${COMMIT_LOCK_NS}:${lead.id}`]);

    // Lock order = admin-leads' (utils/customer-comms-lock.js contract #1):
    // for the customer already known pre-lock, the customer-comms fence
    // FIRST, then that customer's row, then the lead row (Codex #4737 r5 P1).
    // The customer's address can then neither change under the comparison
    // and write-back below nor slip past booking.js's own fenced
    // expectedLocation check.
    let storedCustRow = null;
    if (custRow?.id) {
      await lockCustomerComms(trx, custRow.id);
      storedCustRow = await trx('customers').where({ id: custRow.id }).forNoKeyUpdate().first();
    }
    // Row-locked: admin-leads' conversion/booking locks and updates the same
    // lead row — FOR UPDATE makes this read wait for it and see its
    // committed customer link / converted_at, never a stale null.
    const freshLead = await loadLead(trx, lead.id, { forUpdate: true });
    if (!freshLead) return { eligibility: { state: 'gone', visit: null, rescheduleUrl: null } };
    const freshCustRow = await loadTrustedCustomer(trx, freshLead, verified);
    // The trusted customer changed between the pre-lock read and the locks
    // (a conversion, merge, or unlink landed): its row is not the one
    // locked above, so nothing is written — the client retries against the
    // new state. This must also catch a change TO null (Codex #4737 r9
    // P1) — dropping the `&& freshCustRow` guard that used to let a
    // custRow-to-null change fall through and get silently re-provisioned
    // as if no trusted customer had ever existed.
    if ((freshCustRow?.id || null) !== (custRow?.id || null)) {
      return { locationFailure: 'address_unresolved' };
    }

    // includeRescheduleUrl:false — see resolveEligibility's own docblock.
    const eligibility = await resolveEligibility(trx, freshLead, freshCustRow, { includeRescheduleUrl: false });
    if (eligibility.state !== 'ok') return { eligibility };

    let provisioned = freshCustRow;
    let location = resolved.location;

    if (!freshCustRow) {
      // ensureCustomerAccount may resolve an EXISTING customer by phone
      // even though this lead itself was never linked to one — see
      // resolveOrLinkCustomerForLead's docblock (Codex pre-push P1,
      // 2026-09-24). Its eligibility short-circuit (already_booked on
      // the MATCHED customer's own open assessment) takes priority over
      // ever linking or inserting anything. Everything it does is
      // trx-scoped DB work — no network I/O of its own.
      const linkResult = await resolveOrLinkCustomerForLead(trx, freshLead, resolved, verified);
      if (linkResult.eligibility) return { eligibility: linkResult.eligibility };
      if (linkResult.locationFailure) return { locationFailure: linkResult.locationFailure };
      provisioned = linkResult.customer;
      // A reused (verified) profile's OWN stored location, when it has
      // one — never the lead's pre-lock resolved.location — so the
      // post-transaction "location differs from pre-lock" re-check below
      // re-validates the slot against the REAL property and fails
      // closed (SLOT_TAKEN) on any mismatch instead of booking a
      // technician dispatched for a different address (Codex pre-push
      // P1, 2026-09-24).
      if (linkResult.location) location = linkResult.location;
      // Only an UNLINKED lead gets linked here; an existing but unproven
      // link is left exactly as it is (Codex #4737 P0) — this booking
      // lives on its own prospect.
      if (!freshLead.customer_id) {
        await trx('leads').where({ id: lead.id }).update({ customer_id: provisioned.id, updated_at: new Date() });
      }
    } else {
      const linked = await provisionLinkedCustomer(trx, {
        freshLead, freshCustRow, storedCustRow, custRow, resolved, verified,
      });
      if (!linked.custRow) return linked;
      provisioned = linked.custRow;
      location = linked.location;
    }

    return { custRow: provisioned, location };
  });
}

// Commit-handler helpers (split out, Codex #4737 r1 P2) — each maps one
// repeated decision to its response so the handler reads as phases.

function sendLocationFailure(res, failure, county, leadId) {
  if (failure === 'address_required') return res.status(400).json({ error: 'address required' });
  if (failure === 'service_area_unavailable') return res.status(503).json({ error: 'service_area_unavailable' });
  if (failure === 'out_of_area') return res.status(422).json({ error: 'out_of_area', county: county || null, waitlist_ticket: mintWaitlistTicket(leadId, county) });
  return res.status(422).json({ error: 'address_unresolved' });
}

// 409 SLOT_TAKEN with the latest open times at `location` (best-effort
// refresh — answered without it on failure). `leadPayload`/`addressChanged`
// (round-10 P2) let a LOCATION_CHANGED_RETRY/CUSTOMER_CHANGED_RETRY caller
// hand back the customer's CURRENT address alongside the refreshed times —
// every other caller omits them and the body is byte-identical to before.
// `location` null (nextCommitRefresh): no times, so the page reloads its own
// list; a refused booking moved to a matched profile's other stored location
// may pass `addressChanged` with it. `customer`: as the page's own list
// passes it (buildAvailabilityForLead). `failure` (nextCommitRefresh): the
// next commit would refuse the address, so that refusal is the answer.
async function sendSlotTaken(res, { location, address = null, customer, range, config, catalog, leadId, error, leadPayload = null, addressChanged = false, failure = null }) {
  if (failure) return sendLocationFailure(res, failure, null, leadId);
  let refreshed = null;
  try {
    if (location) refreshed = await buildAvailabilityForLead(location, { ...range, config, duration: catalog.durationMinutes, address, customer, leadId });
  } catch (err) {
    logger.warn(`[inspection-public] refresh availability failed for lead ${leadId}: ${err.message}`);
  }
  const body = {
    error: error || 'That time is no longer open. Here are the latest available times.',
    code: 'SLOT_TAKEN',
    availability: refreshed ? shapeAvailability(refreshed, range) : null,
  };
  if (leadPayload) body.lead = leadPayload;
  if (addressChanged) body.address_changed = true;
  return res.status(409).json(body);
}

// The slot a booking takes at its final location and zone address: the
// picked `slot` (the anti-forgery build's, at the typed location and address)
// when nothing that decides it changed, else that start re-checked there — the
// MATCHED slot object (technician/end_time can differ by location), or null
// when it is not open there. `address` and `customer` are the address whose
// zone the booking checks and the customer whose city it falls back to: per
// truck the far-south rule drops the same openings as on the commit's own
// rebuild (zone-day-funnel.js dropOtherTruckDays). Re-checked
// when the location `moved`, and per truck when the customer's city decides
// the zone and the first build read another one (`zoneMoved`, slot-zone.js
// leadBookingZone) and the funnel covers that `zone`: it can leave the hour to
// another truck, which the re-check books (pre-push P1 on 46fd83d04f). With
// one truck, a zone the funnel does not cover, or the city the first build
// read, a same-pin re-check would only repeat the first build and its travel
// lookups (pre-push P1s on 2b747741a9, 5fc5e4d648 and 4eb9c11d2a). It reads
// the customer's city on file as phase 1 left it (`fallbackCity`), the city the
// booking falls back to, so a reused sibling's city on file decides here too.
async function revalidateSlotAt(location, { slot, moved, zoneMoved, zone, date, time, config, catalog, leadId, lineScope = null, address, customer }) {
  if (!moved && !(zoneMoved && perTruckLive() && isFunnelZone(zone))) return slot;
  let refreshedDay = null;
  try {
    refreshedDay = await buildAvailabilityForLead(location, {
      rangeFrom: date, rangeTo: date, config, duration: catalog.durationMinutes, address, customer, leadId, lineScope, fallbackCity: customer.city ?? null, makeRoomTargetStart: time,
    });
  } catch (err) {
    logger.warn(`[inspection-public] slot re-validation failed for lead ${leadId}: ${err.message}`);
  }
  return findSlotIn(refreshedDay, date, time);
}

// The offered slot object for `date` at `time` in an availability build, or null.
function findSlotIn(availability, date, time) {
  const day = availability?.days?.find((d) => d.date === date);
  return day?.slots?.find((s) => s.start_time === time) || null;
}

function sameLocation(a, b) {
  return a.lat === b.lat && a.lng === b.lng;
}

// After a successful createSelfBooking: the reschedule link, the internal
// note, and the response body. Lookups here are best-effort — the booking
// already committed.
async function finishCommittedBooking({ result, notes, date, bookingSlot }) {
  let rescheduleUrl = null;
  let scheduledServiceId = null;
  try {
    const serviceRow = await db('scheduled_services')
      .where({ self_booking_id: result.body?.booking?.id })
      .first('id', 'reschedule_token');
    scheduledServiceId = serviceRow?.id || null;
    if (serviceRow?.reschedule_token) rescheduleUrl = `/reschedule/${serviceRow.reschedule_token}`;
  } catch (err) {
    logger.warn(`[inspection-public] reschedule-link lookup failed for booking ${result.body?.booking?.id}: ${err.message}`);
  }

  if (notes && scheduledServiceId) {
    try {
      await db('scheduled_services').where({ id: scheduledServiceId }).update({ internal_notes: notes });
    } catch (err) {
      logger.warn(`[inspection-public] internal_notes write failed for ${scheduledServiceId}: ${err.message}`);
    }
  }

  return {
    success: true,
    state: 'ok',
    replayed: !!result.body?.replayed,
    visit: { date, window: { start: bookingSlot.start_time, end: bookingSlot.end_time } },
    startLabel: bookingSlot.start_label,
    endLabel: bookingSlot.end_label,
    rescheduleUrl,
  };
}

function parseCommitBody(body) {
  const date = typeof body?.date === 'string' ? body.date.trim() : '';
  const time = typeof body?.time === 'string' ? body.time.trim() : '';
  const addressInput = typeof body?.address === 'string' ? body.address.trim() : '';
  const notes = typeof body?.notes === 'string' ? body.notes.trim().slice(0, MAX_NOTES_LENGTH) : '';
  const invalid = !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):00$/.test(time);
  return { date, time, addressInput, notes, invalid };
}

// Phase 2 — createSelfBooking with the assessment's internal callbackVisit
// (see the handler's phase-2 note for the lane-dedupe contract).
// `source` and `alertLabel` default to this page's; the estimate-token page (estimate-assessment-public.js) passes its
// own and no leadDedupe (its dedupe is the per-customer assessment lane below).
async function bookAssessmentVisit({
  booking, date, bookingSlot, custRow, catalog, bookingLocation, leadDedupe,
  source = 'inspection_link', alertLabel = '🔁 Free consultation self-booked:', estimateGuard = null, slotGuard = null,
  zoneAddress = null, lineLeadId = null,
}) {
  const { createSelfBooking } = booking._internals;
  return createSelfBooking({
    slot_date: date,
    slot_start: bookingSlot.start_time,
    slot_end: bookingSlot.end_time,
    technician_id: bookingSlot.technician_id || null,
    // The customer-VISIBLE `notes` column stays generic — the free-text
    // note rides internal_notes below (never customer/tech visible notes).
    customer_notes: null,
    source,
    // Server-resolved trust context — the token proved the lead's identity.
    authedCustomer: custRow,
    payAtVisit: false,
    customersOnly: false,
    callbackVisit: {
      serviceKey: ASSESSMENT_SERVICE_KEY,
      serviceId: catalog.serviceId,
      serviceType: catalog.serviceType,
      durationMinutes: catalog.durationMinutes,
      // Not a re-service warranty callback — see booking.js's callbackVisit
      // contract. dedupeLane is left at its true default (on): the
      // 'assessment' lane above is what makes this call atomic.
      isCallback: false,
      // The identity the offer side measured the travel gap with, so the
      // commit-time check agrees (Codex #4737 r1 P2).
      expectedIdentity: ASSESSMENT_EXPECTED_IDENTITY,
      // The location this slot was validated for — createSelfBooking
      // refuses (409) under its customer fence if the customer's stored pin
      // has moved since (Codex #4737 r5 P1).
      expectedLocation: bookingLocation,
      allowMakeRoom: bookingSlot.make_room === true,
      alertLabel,
      leadDedupe,
      // The estimate-token page's in-transaction re-check (estimate-assessment-public.js); absent for a lead link.
      ...(estimateGuard ? { estimateGuard } : {}),
      // The page's slot re-check on the booking transaction: the lead link's far-south truck check under the date lock
      // (owner rule B per truck), and both pages' line check (assessmentLineUnchanged).
      ...(slotGuard ? { slotGuard } : {}),
      // The lead this assessment is booked for: the shadow log compares with that inquiry (line-technician).
      ...(lineLeadId ? { lineLeadId } : {}),
      // The lead link's booking address, as its list resolved the zone (zoneFunnelInputs), given the booking's own
      // customer row: the visit's zone, and so the slot guard's, resolves the same way.
      ...(zoneAddress ? { zoneAddress } : {}),
    },
  });
}

// The booking transaction's own re-check (under its lead lock), read on
// `conn`: 'customer_changed' when the token no longer trusts exactly this
// customer; 'ineligible' when the lead is no longer bookable (converted,
// or a visit landed since phase 1 — the same resolveEligibility GET uses,
// Codex #4737 r10 pre-push P1); else 'ok'.
async function commitVerdict(conn, leadId, token, customerId, fencedIds = null) {
  // Row-locked through the booking transaction (Codex #4737 r11 pre-push
  // P1): admin-leads updates the lead's phone/customer_id without the
  // inspection-lead lock, so an unlocked read could be overtaken before the
  // insert. The booking already holds this customer's comms fence, so the
  // order matches admin-leads' (comms → customer → lead).
  const freshLead = await loadLead(conn, leadId, { forUpdate: true });
  const trusted = freshLead ? await loadTrustedCustomer(conn, freshLead, token) : null;
  if (!trusted || String(trusted.id) !== String(customerId)) return 'customer_changed';
  // The whole profile universe was fenced by the booking before this read
  // (leadDedupe.fenceIds); a profile that joined it since is not covered —
  // retry (Codex #4737 r22 P0).
  if (fencedIds) {
    const fenced = new Set(fencedIds.map(String));
    const now = await leadFenceIds(conn, leadId, token, customerId);
    if (now.some((id) => !fenced.has(id))) return 'customer_changed';
  }
  // Every trusted profile, as the read side does (Codex #4737 r17 P0).
  const eligibility = await readEligibility(freshLead, trusted, token, { conn, includeRescheduleUrl: false });
  return eligibility.state === 'ok' ? 'ok' : 'ineligible';
}

// Read-side eligibility across EVERY trusted profile of the lead (Codex
// #4737 r16 P2): the booking dedupes lead-wide, so GET / availability /
// find-slots must show another trusted profile's open assessment BEFORE
// offering times the commit would refuse. Only trusted profiles are read,
// so nothing about an untrusted one is revealed.
// EVERY profile this lead's own consultation flow touches (Codex #4737
// r22 P0s — the one set for existence checks and fences): the booked
// profile, every consultation_prospect provenance profile, and the live
// winner of any of them that was merged away. Used ONLY for yes/no
// existence checks and for comms fences — never to return details. The
// lead's own customer_id is deliberately NOT in it unless trusted (it is
// in the trusted set then): an unverified link can point at a stranger,
// and even a detail-free "already booked" would reveal their booking.
async function leadProfileUniverse(conn, leadId, custId = null) {
  const ids = new Set([custId].filter(Boolean).map(String));
  const rows = await conn('lead_activities').where({ lead_id: leadId, activity_type: CONSULTATION_PROSPECT_ACTIVITY }).select('metadata');
  for (const row of rows || []) {
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
    if (!meta?.customer_id) continue;
    ids.add(String(meta.customer_id));
    const winner = await mergedWinnerId(conn, meta.customer_id);
    if (winner) ids.add(String(winner));
  }
  return [...ids].sort();
}

// The comms fences a booking or waitlist write must hold: this lead's own
// profile universe plus every profile the token is trusted for (a verified
// link included), sorted.
async function leadFenceIds(conn, leadId, token, custId = null) {
  const universe = await leadProfileUniverse(conn, leadId, custId);
  const trusted = await trustedLeadProfileIds(conn, leadId, token, custId);
  return [...new Set([...universe, ...trusted.map(String)])].sort();
}

// A booking on any of these profiles, as a detail-free eligibility: an
// open assessment → already_booked, a future non-assessment visit →
// converted; null when none.
async function detailFreeHold(conn, ids) {
  for (const id of ids) {
    if (await findOpenVisit(conn, id, { assessmentOnly: true })) return { state: 'already_booked', visit: null, rescheduleUrl: null };
  }
  for (const id of ids) {
    if (await findOpenVisit(conn, id, { excludeAssessment: true, futureOnly: true })) return { state: 'converted', visit: null, rescheduleUrl: null };
  }
  return null;
}

async function readEligibility(lead, custRow, token, { conn = db, includeRescheduleUrl = true } = {}) {
  const opts = { includeRescheduleUrl };
  const own = await resolveEligibility(conn, lead, custRow, opts);
  if (own.state !== 'ok') return own;
  const ids = await trustedLeadProfileIds(conn, lead.id, token, custRow?.id || null);
  for (const id of ids) {
    if (custRow && String(id) === String(custRow.id)) continue;
    const profile = await loadCustomer(conn, id);
    const other = profile ? await resolveEligibility(conn, lead, profile, opts) : null;
    if (other && other.state !== 'ok') return other;
  }
  // Every OTHER profile the lead touches (untrusted links, merge-tainted
  // prospects and their winners) still blocks booking — detail-free
  // (Codex #4737 r22 P0).
  const trusted = new Set([custRow?.id, ...ids].filter(Boolean).map(String));
  const others = (await leadProfileUniverse(conn, lead.id, custRow?.id || null)).filter((id) => !trusted.has(id));
  return (await detailFreeHold(conn, others)) || own;
}

// The ALREADY_BOOKED answer from FRESH state only: the lead reloaded, its
// trusted customer re-resolved with the token, and the profile set built
// without any caller-supplied seed — so nothing is revealed about a
// customer the token no longer has authority over.
async function trustedLeadWideEligibility(leadId, token) {
  const freshLead = await loadLead(db, leadId);
  if (!freshLead) return { state: 'gone', visit: null, rescheduleUrl: null };
  const trusted = await loadTrustedCustomer(db, freshLead, token);
  // The SAME lead-wide predicate as GET (Codex #4737 r23 P0): trusted
  // profiles with details, every other profile of the lead detail-free —
  // so a converted lead answers converted, never a guessed already_booked.
  const eligibility = await readEligibility(freshLead, trusted, token);
  if (eligibility.state !== 'ok') return eligibility;
  // The booking refused ALREADY_BOOKED, but no profile shows why now.
  return { state: 'already_booked', visit: null, rescheduleUrl: null };
}

// The lead's property profiles this token is TRUSTED for (Codex #4737 r9
// pre-push P0 — the same rules as loadTrustedCustomer): the profile being
// booked, the lead's verified link, every flow-created prospect in its
// provenance, and a requires_verification provenance profile only under
// the verified-phone proof. Reads on `dbConn` so the booking transaction
// can re-run it inside its lead lock (Codex #4737 r9 pre-push P1).
// includeMergedWinners (the booking DEDUPE only): a merged prospect's
// winner joins the set without verification — the dedupe reads existence,
// never details. Every set that drives a response stays strict (r10
// pre-push P0).
async function trustedLeadProfileIds(dbConn, leadId, token, custId, { includeMergedWinners = false } = {}) {
  const lead = await loadLead(dbConn, leadId);
  const ids = new Set([custId].filter(Boolean).map(String));
  if (!lead) return [...ids];
  const linked = await verifiedLinkedCustomer(dbConn, lead, token);
  if (linked) ids.add(String(linked.id));
  const rows = await dbConn('lead_activities').where({ lead_id: leadId, activity_type: CONSULTATION_PROSPECT_ACTIVITY }).select('metadata');
  for (const row of rows || []) {
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
    if (!meta?.customer_id) continue;
    // Resolved through a merge if the named id was merged away (round-10
    // P1) — gate the dedupe-set check on the LIVE id, not the dead one, or
    // a merged prospect's winner would be added a second time under a
    // different key. Outright trust (no requires_verification) stays a
    // zero-`customers`-query add, exactly as before, when the id was never
    // merged (mergedWinnerId returns null without touching `customers`).
    const winnerId = await mergedWinnerId(dbConn, meta.customer_id);
    const targetId = winnerId || meta.customer_id;
    if (ids.has(String(targetId))) continue;
    const outright = includeMergedWinners
      ? !meta.requires_verification
      : await outrightProspect(dbConn, meta, targetId);
    if (outright) { ids.add(String(targetId)); continue; }
    const profile = await loadCustomer(dbConn, targetId);
    if (profile && await verifiedForCustomer(lead, profile, token, dbConn)) ids.add(String(profile.id));
  }
  return [...ids];
}

// A failed createSelfBooking mapped to the page's responses: ALREADY_BOOKED
// resolves to GET's already_booked shape; a 409 is SLOT_TAKEN with fresh
// times; anything else passes through.
function alertStuckLead(lead, custRow, reason, { req = null, pick = null } = {}) {
  alertStuck({ req, page: 'inspection', reason, subject: { type: 'lead', id: lead?.id }, customerId: custRow?.id || null, person: lead || {}, pick });
}

// The county-roll refusal both assessment pages show: its own words, and how to reach us.
function addressUnverifiedBody(error) {
  return { error: `${error} Call or text us at ${WAVES_SUPPORT_PHONE_DISPLAY}.`, code: 'ADDRESS_UNVERIFIED' };
}

async function sendBookingFailure(res, result, { lead, custRow, leadPayload, nextCommit, range, config, catalog, verified, pick = null }) {
  // A validated, in-area address the lead supplied through their own
  // link stays on the customer even when this attempt fails (owner
  // ruling 2026-09-24): undoing it raced concurrent bookings that had
  // already adopted it (Codex #4737 r3/r4). A retry with a different
  // address simply writes that one.
  if (result.code === 'ALREADY_BOOKED') {
    // The atomic lane dedupe inside createSelfBooking's own insert
    // transaction caught a duplicate — resolve and return the SAME
    // already_booked shape GET returns, pointing at whichever visit is
    // now the open assessment — on ANY of the lead's profiles (the
    // lead-scoped dedupe, Codex #4737 r9 P1).
    //
    // ALREADY_BOOKED also fires for commitVerdict's 'ineligible' (Codex
    // round-12 P2) — which the lead lock's revalidate found under FRESH
    // DB state, e.g. the lead converted since phase 1. Re-deriving
    // eligibility here on the pre-conversion `lead` closure would see a
    // stale converted_at=null, resolveEligibility would come back 'ok' for
    // every profile, and the last-resort fallback
    // (no profile shows why) would then mislabel a genuine conversion as
    // already_booked. Reload the lead fresh so 'converted' resolves
    // directly, matching what actually made the commit ineligible.
    // Every detail in this answer goes through the trust rules afresh
    // (Codex #4737 r12 pre-push P0): the pre-booking custRow / profile set
    // could name a customer this token lost authority over since.
    return res.json(eligibilityResponse(await trustedLeadWideEligibility(lead.id, verified), leadPayload));
  }
  // An address/account edit under the booking fence (Codex #4737 r8 + r9
  // P2s): fresh times at the customer's CURRENT pin.
  if (result.code === 'LOCATION_CHANGED_RETRY' || result.code === 'CUSTOMER_CHANGED_RETRY') {
    // createSelfBooking's own fence found the customer's stored pin had
    // moved AFTER phase 1 committed (Codex #4737 r8 P2) — `bookingLocation`
    // is the pin as it stood then, now stale — no times are offered there.
    // The customer is re-read THROUGH the trust rules (Codex #4737 r10
    // pre-push P0): the race can also be a phone change that ends this
    // token's authority over the customer — then nothing about it is
    // returned (fail closed, recoverable).
    const freshLead = await loadLead(db, lead.id);
    const fresh = freshLead ? await loadTrustedCustomer(db, freshLead, verified) : null;
    if (!fresh || String(fresh.id) !== String(custRow.id)) {
      return res.status(422).json({ error: 'address_unresolved' });
    }
    // Never refresh at a pin here (Codex #4737 r11 P2): the edited address
    // may have no coordinates yet (the admin save clears them and
    // re-geocodes asynchronously) or sit outside the service area. Answer
    // the change with the current address and NO availability — the page
    // reloads through GET, which resolves and area-checks it.
    const currentLeadPayload = fresh.address_line1
      ? { ...leadPayload, has_address: true, address_display: addressDisplay({ line1: fresh.address_line1, city: fresh.city, zip: fresh.zip }) }
      : leadPayload;
    return res.status(409).json({
      error: result.error, code: 'SLOT_TAKEN', availability: null, lead: currentLeadPayload, address_changed: true,
    });
  }
  // The county-roll address refusal (main's ADDRESS_UNVERIFIED, merged in):
  // not a slot race — the office verifies the address first, so the page
  // shows that message as-is with no slot refresh.
  if (result.code === 'ADDRESS_UNVERIFIED') {
    alertStuckLead(lead, custRow, 'address_unverified', { pick });
    return res.status(409).json(addressUnverifiedBody(result.error));
  }
  // With the funnel on, fresh times only where the page's next commit reads this one's inputs, else none and the page
  // reloads its own list (nextCommitRefresh), so the times it shows are times that commit admits (owner rule B per truck).
  if (result.status === 409) {
    return sendSlotTaken(res, { ...(await nextCommitRefresh(nextCommit)), range, config, catalog, leadId: lead.id, error: result.error });
  }
  alertStuckLead(lead, custRow, failedStatusReason(result.status), { pick });
  return res.status(result.status || 500).json({ error: result.error });
}

// Phase 1 ended in a terminal answer: eligibility changed under the lock
// (with the reschedule URL filled in now that the lock is released), or the
// customer's stored address changed under it.
async function sendPhase1Terminal(res, phase1, leadPayload, leadId) {
  if (phase1.eligibility) {
    // The lock-protected eligibility check above skipped the reschedule
    // URL (no second connection while the lock was held) — the lock is
    // released now, so a normal, unlocked call is safe.
    if (phase1.eligibility.visit && !phase1.eligibility.rescheduleUrl) {
      phase1.eligibility.rescheduleUrl = await rescheduleUrlFor(phase1.eligibility.visit.id);
    }
    return res.json(eligibilityResponse(phase1.eligibility, leadPayload));
  }
  if (phase1.locationFailure) return sendLocationFailure(res, phase1.locationFailure, phase1.county, leadId);
}

// The picked date outside the online window, or no assessment catalog row.
function commitWindowFailure(date, range, catalog) {
  if (date < range.rangeFrom || date > range.rangeTo) {
    return { status: 400, error: 'That date is outside the online scheduling window.' };
  }
  if (!catalog.serviceId) return { status: 503, error: 'Booking is temporarily unavailable — please text or call us.' };
  return null;
}

router.post('/:token', commitLimiter, async (req, res, next) => {
  if (!leadInspectionLinkLive()) return res.status(404).json({ error: 'not_found' });
  // Token before body validation (Codex #4737 r1 P0): an invalid token
  // always gets the generic 404, never a validation 400.
  const verified = verifyLeadConsultationToken(req.params.token);
  if (!verified) return res.status(404).json({ error: 'not_found' });

  const { date, time, addressInput, notes, invalid } = parseCommitBody(req.body);
  if (invalid) return res.status(400).json({ error: 'date (YYYY-MM-DD) and time (HH:00) required' });

  let stuck = null;
  try {
    const lead = await loadLead(db, verified.leadId);
    if (!lead) return res.status(404).json({ error: 'not_found' });
    stuck = lead;

    let custRow = await loadTrustedCustomer(db, lead, verified);
    const leadPayload = buildLeadPayload(lead, custRow);

    // Cheap pre-lock fast path: an obviously-ineligible lead (an existing
    // assessment from a previous commit, a converted lead) never needs to
    // geocode, check the service area, or take the lock at all. NOT
    // authoritative on its own — the lock-protected re-checks in phase 1/2
    // below are what actually closes the concurrent-commit race.
    const preCheck = await readEligibility(lead, custRow, verified);
    if (preCheck.state !== 'ok') {
      return res.json(eligibilityResponse(preCheck, leadPayload));
    }

    const resolved = await finalizeBookingLocation(lead, custRow, addressInput);
    if (resolved.failure) return sendLocationFailure(res, resolved.failure, resolved.county, lead.id);

    const booking = require('./booking');
    const config = await booking._internals.loadBookingConfig();
    const range = bookingRange(config);
    const catalog = await loadAssessmentCatalog();
    const windowFailure = commitWindowFailure(date, range, catalog);
    if (windowFailure) return res.status(windowFailure.status).json({ error: windowFailure.error });

    // Anti-forgery: re-validate against a fresh single-day availability
    // build at the CATALOG's real duration (reservice-public's model). It
    // passes the address and the trusted customer like the offered lists: one
    // truck (fleet view), a one-day build funnels to itself and reads nothing;
    // per truck (GATE_MULTI_TECH_CONFIRM, owner rule B) it drops each opening
    // of a truck on another truck's far-south day, with the zone the list read
    // (the customer's city when the address is in no zone), so the start goes
    // to the truck the list offered, or SLOT_TAKEN when that truck lost the
    // hour (pre-push P1 on 4eb9c11d2a: phase 1 can write the typed city onto
    // the profile, and no later check then reads the city the list read).
    // It reads that city once, before phase 1 can write the row
    // (listFallbackCity), and the zone re-check below compares with it.
    const firstCity = await listFallbackCity(db, custRow, resolved.address, resolved.location);
    // The line this commit books on, read once: both builds below and the transaction's re-check use it.
    const lineScope = await assessmentServiceLines(custRow, lead.id);
    const dayAvailability = await buildAvailabilityForLead(resolved.location, {
      rangeFrom: date, rangeTo: date, config, duration: catalog.durationMinutes, address: resolved.address, customer: custRow, leadId: lead.id, lineScope, fallbackCity: firstCity, makeRoomTargetStart: time,
    });
    const slot = findSlotIn(dayAvailability, date, time);
    if (!slot) return sendSlotTaken(res, { location: resolved.location, address: resolved.address, customer: custRow, range, config, catalog, leadId: lead.id });

    // Phase 1 — lock, re-read the lead's customer_id FRESH (a concurrent
    // commit's phase 1 may have just linked one), re-run eligibility, then
    // provision the customer (create for an unlinked lead, or confirm an
    // existing one's stored address is unchanged) INSIDE this transaction
    // so it's a committed fact — never left open across the createSelfBooking
    // call in phase 2, which reloads the customer on a separate connection
    // (see the file header for why that would deadlock). EVERY read/write
    // in here runs on `trx`, and NOTHING in here does network I/O or opens
    // a second connection (Codex pre-push P1, 2026-09-24): the per-lead
    // advisory lock is held for the duration, and a network call (a Google
    // geocode/county lookup, buildAvailabilityForLead's own DB+weather
    // work) or a second pooled connection (resolveEligibility's
    // rescheduleUrlFor, unless told to skip it — see its own docblock)
    // stalling while that lock is held risks exhausting the pool against
    // itself under load. Two consequences of that rule: (1) an existing
    // customer's fresh row is compared against the PRE-LOCK snapshot's own
    // stored-address fields rather than re-resolved — identical, `resolved`
    // (computed before the lock, already geocoded + area-checked) is still
    // valid and reused outright; different (another commit changed it, or
    // the lead linked to a customer between the pre-lock read and the
    // lock) fails closed with a recoverable error instead of re-geocoding
    // under the lock — the client retries, and the retry's own pre-lock
    // resolve sees the row as it stands now. (2) the chosen slot is
    // re-validated AFTER this transaction commits and the lock releases,
    // never inside it — see below.
    const phase1 = await provisionCommitCustomer({ lead, custRow, resolved, verified });

    if (phase1.eligibility || phase1.locationFailure) return sendPhase1Terminal(res, phase1, leadPayload, lead.id);
    custRow = phase1.custRow;
    const bookingLocation = phase1.location;

    // A verified lead reusing an existing property adopts THAT property's
    // stored coordinates, which the pre-lock area check never saw (local
    // audit P1). Area-check it now, after the lock is released — the
    // availability rebuild below checks slots, not county eligibility.
    const locationMoved = !sameLocation(bookingLocation, resolved.location);
    if (locationMoved) {
      const areaFailure = await serviceAreaFailure(bookingLocation, custRow);
      if (areaFailure) return sendLocationFailure(res, areaFailure.failure, areaFailure.county, lead.id);
    }

    // Re-validate the chosen slot when the final location differs from
    // what it was checked against pre-lock — a verified unlinked lead's
    // reused profile (above) can carry a different stored location than
    // the lead's own pre-lock resolution — and use the MATCHED slot
    // object, not just a boolean: a different location can carry a
    // different technician/end_time for the same start_time. This runs
    // AFTER phase 1's transaction has committed and the advisory lock
    // released (Codex pre-push P1, 2026-09-24): buildAvailabilityForLead
    // always uses the global `db` connection and can do real network I/O
    // of its own (a gated weather-outlook call), neither of which may run
    // while that lock is held.
    // The booking address is the profile's own there; at the same pin it stays
    // the typed address, as the list and the next commit's own check read it.
    // With the funnel on, createSelfBooking reads its zone from that address,
    // else from its customer's city on file (slot-zone.js leadBookingZone;
    // owner rule B, pre-push P1s on 3e6fd14320, 3b494d3581 and 46fd83d04f).
    // Phase 1 keeps the profile's city when that city decides the far-south
    // zone of a typed address that matches the profile
    // (provisionLinkedCustomer; pre-push P1s on 850a6a79f0, 7a682696f6,
    // 63e29d5511 and f344681474), so that city stays the one the first build
    // read. A place the area check refuses is not kept, so that booking reads
    // no zone.
    // Every build here passes that address and this customer, so it reads the
    // same zone. When the city decides and is not the city the first build
    // read (`firstCity`: none for another street), the slot is re-checked; a 409 answers fresh times only as
    // nextCommitRefresh says. With the funnel off the booking reads no zone
    // address, so nothing is looked up here. A failed lookup re-checks nothing
    // (logged); the booking still checks its own zone under its date lock
    // (pre-push P1 on 84c9b2d840).
    const bookingAddress = locationMoved ? customerAddressFields(custRow) : resolved.address;
    const { zone: bookingZone, fromCustomer } = funnelOn()
      ? await leadBookingZone(db, zoneFunnelInputs(bookingAddress), custRow.city).catch((err) => {
        logger.warn(`[inspection-public] lead zone lookup failed for lead ${lead.id}: ${err.message}`);
        return { fromCustomer: false };
      })
      : { fromCustomer: false };
    const nextCommit = { lead, verified, resolved, custRow, bookingAddress, bookingLocation, locationMoved };
    const bookingSlot = await revalidateSlotAt(bookingLocation, {
      slot, moved: locationMoved, zoneMoved: fromCustomer && custRow.city !== firstCity, zone: bookingZone,
      date, time, config, catalog, leadId: lead.id, lineScope, address: bookingAddress, customer: custRow,
    });
    if (!bookingSlot) return sendSlotTaken(res, { ...(await nextCommitRefresh(nextCommit)), range, config, catalog, leadId: lead.id });

    // Phase 2 — createSelfBooking's OWN atomic per-customer lane dedupe
    // (dedupeLane, left at its true default — no transaction of ours wraps
    // this call, so no connection of ours is held while it opens its own;
    // see the file header). The lane check and the insert both run inside
    // createSelfBooking's single insert transaction, on ONE connection,
    // under the SAME `pg_advisory_xact_lock(['reservice-lane', custId+':'+
    // serviceKey])` reservice-public.js's pest/lawn lanes use — genuinely
    // atomic, unlike the prior "release the lock, then book, then recheck"
    // design (Codex pre-push P1, 2026-09-24): two concurrent commits at
    // DIFFERENT slots can no longer both insert. `laneForCallbackRow`
    // (services/reservice-scheduler.js) classifies ASSESSMENT_SERVICE_KEY
    // as its own 'assessment' lane — checked before the pest/lawn cases, so
    // it can never fall through to the pest default — and
    // `openCallbackExistsForLane`'s query was widened to also match on
    // that service_key; both are additive changes that leave 'pest'/'lawn'
    // byte-identical (reservice-public's own tests still pass unmodified).
    // A duplicate throws ALREADY_BOOKED, caught below and mapped to the
    // same `{ state: 'already_booked', visit, rescheduleUrl }` shape GET
    // returns, resolved against whichever visit survived.
    // Every trusted property profile of this lead (Codex #4737 r9 P1 + its
    // pre-push P0/P1): the booking transaction re-reads the set INSIDE its
    // lead lock (resolveCustomerIds on its own trx) and dedupes the
    // assessment across all of them, so two commits with different
    // addresses never both book.
    const resolveCustomerIds = (conn, opts) => trustedLeadProfileIds(conn, lead.id, verified, custRow.id, opts);
    let fencedUniverse = null;
    // Owner rule B per truck, under the booking's date lock: two commits can rebuild the same new far-south day
    // before either inserts, each with a different truck; the second finds the first's stop and gets SLOT_TAKEN.
    // createSelfBooking hands over the zone it stamps on the visit, resolved from the booking address as this link's
    // list resolved it (zoneAddress: its city decides, its text only without one), so the list, the check and the row agree.
    // And the line re-check, on the same transaction: the lead's service interest as it is at the save.
    const slotGuard = async (conn, { zone = null } = {}) => (await truckMayTakeDate(conn, {
      estimateZone: zone, date, technicianId: bookingSlot.technician_id ?? null,
    })) && assessmentLineUnchanged(conn, { lineScope, customer: custRow, leadId: lead.id });
    // That address, given createSelfBooking's own customer row: the typed (or the lead's) address, or, when the
    // booking uses the profile's own address, the row's address as the booking reads it, which its lock fences
    // (pre-push P1 on 5fc5e4d648: a copy of the profile read here could be stale by then).
    const zoneAddress = (cust) => zoneFunnelInputs(
      locationMoved || resolved.source === 'customer' ? customerAddressFields(cust) : bookingAddress,
    );
    const result = await bookAssessmentVisit({ booking, date, bookingSlot, custRow, catalog, bookingLocation, slotGuard, zoneAddress, lineLeadId: lead.id, leadDedupe: { leadId: lead.id, resolveCustomerIds: (conn) => resolveCustomerIds(conn, { includeMergedWinners: true }), fenceIds: async (conn) => { fencedUniverse = await leadFenceIds(conn, lead.id, verified, custRow.id); return fencedUniverse; }, revalidate: (conn) => commitVerdict(conn, lead.id, verified, custRow.id, fencedUniverse) } });

    if (!result.ok) {
      return sendBookingFailure(res, result, { lead, custRow, leadPayload, nextCommit, range, config, catalog, verified, pick: { date, startTime: time } });
    }

    return res.json(await finishCommittedBooking({ result, notes, date, bookingSlot }));
  } catch (err) {
    next(err);
    alertStuckLead(stuck, null, 'confirm_failed', { pick: { date, startTime: time } });
  }
});

router.post('/:token/waitlist', findSlotsLimiter, async (req, res, next) => {
  if (!leadInspectionLinkLive()) return res.status(404).json({ error: 'not_found' });
  // Token before body validation (Codex #4737 r1 P0): an invalid token
  // always gets the generic 404, never a validation 400.
  const verified = verifyLeadConsultationToken(req.params.token);
  if (!verified) return res.status(404).json({ error: 'not_found' });
  // The email is validated only AFTER the ticket and current eligibility
  // (Codex #4737 r21 P0): an ineligible lead gets the generic 404 whatever
  // the body looks like.
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const emailValid = Boolean(email) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  try {
    const lead = await loadLead(db, verified.leadId);
    if (!lead) return res.status(404).json({ error: 'not_found' });
    // Only a lead the server itself just found out of area, and that is
    // still bookable-eligible, may join (Codex #4737 r15 P0): the signed
    // ticket minted with that out_of_area answer carries the region — never
    // a caller-supplied county — and anything else is the generic 404.
    const ticket = verifyWaitlistTicket(req.body?.waitlist_ticket, lead.id);
    if (!ticket) return res.status(404).json({ error: 'not_found' });
    // Eligibility and BOTH writes in ONE transaction under the same
    // inspection-lead lock the booking takes (Codex #4737 r19 P0): a
    // concurrent commit either finished first (and is seen here) or waits.
    // The trusted profiles' comms fences FIRST (Codex #4737 r21 P0), sorted
    // — every booking writer (admin scheduling, the booking funnel, this
    // page) holds a customer's comms fence while it inserts a visit, so no
    // visit can land on a trusted profile between the eligibility read and
    // the writes. Same order as the booking: comms, inspection-lead, lead.
    const preIds = await leadFenceIds(db, lead.id, verified, null);
    const written = await db.transaction(async (trx) => {
      for (const id of preIds) await lockCustomerComms(trx, id);
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['inspection-lead', String(lead.id)]);
      // Row-locked too (Codex #4737 r20 P0): staff conversions/closures do
      // not take the advisory lock, so the lead row itself is held until
      // both writes commit.
      const freshLead = await loadLead(trx, lead.id, { forUpdate: true });
      if (!freshLead) return false;
      // Lead-wide, every trusted profile (Codex #4737 r17 P0).
      // A trusted profile that appeared after the fences were taken is not
      // covered by them — fail closed (generic 404), recoverable.
      const lockedIds = new Set(preIds);
      const nowIds = await leadFenceIds(trx, lead.id, verified, null);
      if (nowIds.some((id) => !lockedIds.has(String(id)))) return false;
      const eligibility = await readEligibility(freshLead, await loadTrustedCustomer(trx, freshLead, verified), verified, { conn: trx, includeRescheduleUrl: false });
      if (eligibility.state !== 'ok') return false;
      if (!emailValid) return 'invalid_email';
      const county = ticket.county || '';

      // status: 'waitlist' — deliberately NOT 'active' (Codex pre-push P1,
      // 2026-09-24: an 'active' row enrols in ordinary newsletter sends —
      // buildSubscriberQuery in newsletter-sender.js selects on status='active'
      // with no source exclusion — and this token never proved ownership of
      // the typed email, so it must not be treated as a confirmed subscriber
      // either). Also deliberately NOT 'pending': that status has its own live
      // meaning (server/services/newsletter-subscribers.js's double-opt-in) —
      // a future unrelated admin CSV import matching this email would queue it
      // a REAL confirmation email (admin-newsletter.js's
      // status='pending' AND confirmation_sent_at IS NULL sweep), which is
      // exactly the send this route must never trigger. 'waitlist' is a new,
      // otherwise-unused value on this free-text column (no CHECK constraint)
      // — invisible to every existing status-keyed query, so this row is held
      // only for a future expansion announcement (owner ruling, scope doc
      // lead-inspection-link-scope.md §7), never today's newsletter.
      await trx('newsletter_subscribers')
        .insert({
          email,
          source: `expansion_waitlist:${county || 'unknown'}`,
          status: 'waitlist',
          subscribed_at: new Date(),
        })
        .onConflict('email')
        .ignore();

      // The expansion interest itself lives on the LEAD (local audit P1): the
      // subscriber insert above is ignored for an email already on file
      // (active, unsubscribed, or an earlier waitlist row), and that row's
      // consent/opt-out must stay exactly as it is. This activity row is
      // always written, so the request is never silently lost.
      await trx('lead_activities').insert({
        lead_id: lead.id,
        activity_type: 'expansion_waitlist',
        description: `Asked to hear when Waves serves ${county || 'their area'}`,
        performed_by: 'consultation_page',
        metadata: JSON.stringify({ email, county: county || null }),
      });

      return true;
    });
    if (written === 'invalid_email') return res.status(400).json({ error: 'A valid email is required' });
    if (!written) return res.status(404).json({ error: 'not_found' });
    return res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Production-safe reuse surface (same convention as booking.js's own
// `_internals`) — unlike `_test` below, this is a real caller (the new_lead
// automation email), not test introspection.
router._internals = {
  addressUnverifiedBody,
  computeConsultationSlotsForLead,
  currentBookingState,
  bookingAddressInputs,
  // The estimate-token booking page (estimate-assessment-public.js) books the same Waves Assessment with this page's
  // own catalog, window, availability, slot match, commit and success shape.
  ASSESSMENT_EXPECTED_IDENTITY,
  addressDisplay,
  customerAddressFields,
  zoneFunnelInputs,
  maskPhone,
  serviceAreaFailure,
  bookingRange,
  searchParseOpts,
  loadAssessmentCatalog,
  buildAvailabilityForLead,
  assessmentServiceLines,
  assessmentLineUnchanged,
  shapeAvailability,
  findSlotIn,
  commitWindowFailure,
  parseCommitBody,
  findOpenVisit,
  visitShape,
  rescheduleUrlFor,
  bookAssessmentVisit,
  finishCommittedBooking,
};

router._test = {
  zoneFallbackCity,
  listFallbackCity,
  tokenMayUseProfile,
  outrightProspect,
  loadTrustedCustomer,
  provenanceCustomer,
  trustedLeadProfileIds,
  mergedWinnerId,
  verifyIgnoringExpiry,
  maskPhone,
  addressDisplay,
  buildLeadPayload,
  bookingRange,
  searchParseOpts,
  loadAssessmentCatalog,
  resolveServiceAddress,
  checkServiceArea,
  finalizeBookingLocation,
  findOpenVisit,
  resolveEligibility,
  buildAvailabilityForLead,
  matchExistingAccountProfile,
  leadContactVerified,
  loadLead,
  LEAD_ROW_FIELDS,
  COMMIT_LOCK_NS,
  // Test hooks (geocode review fence P1/P2, PR #5064).
  profileAffirmativelyDiffers,
  reuseMatchedProfile,
  leadOwnIntakeShell,
  provisionLinkedCustomer,
  // Test hooks (geocode review quarantine round 3 P0 fixes, PR #5064).
  profileMatchesOrQuarantined,
  resolveOrLinkCustomerForLead,
  nextCommitRefresh,
  reviewRefusesBooking,
};

module.exports = router;
