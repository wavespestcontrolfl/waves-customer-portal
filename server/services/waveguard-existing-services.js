// ============================================================
// waveguard-existing-services.js
//
// Single source of truth for "what WaveGuard-qualifying recurring services
// does this customer already have?" — shared by:
//   - admin-estimate-persistence.js, to reprice a linked customer's estimate
//     at the COMBINED tier (so the charged total honors membership), and
//   - estimate-membership-context.js, to render the membership card.
//
// Keeping the query + key-mapping here guarantees the displayed tier and the
// charged tier are derived from the same rows and can never disagree.
// ============================================================

// Statuses that mean a scheduled visit is not live, active coverage.
// 'rescheduled' is a phantom row the customer-portal reschedule flow leaves in
// place until SmartRebooker actions it (see admin-schedule.js), so it must not
// count toward coverage/tier.
const TERMINAL_STATUSES = ['cancelled', 'completed', 'no_show', 'skipped', 'rescheduled'];

// Tier values that do NOT represent an active WaveGuard plan membership.
// Mirrors hasMembership() in routes/admin-customers.js (the same logic the
// admin "No Plan" badge reads) so the estimate flow and the admin UI agree on
// who counts as a member.
const NON_MEMBERSHIP_TIER_KEYS = new Set(['none', 'onetime', 'na', 'no', 'notset', 'commercial']);

const { isMistingSystemIdentity } = require('../utils/mosquito-misting-system');

function membershipTierKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// A customer is an actual WaveGuard plan member only when their record carries
// a membership tier (Bronze/Silver/Gold/Platinum) — NOT merely because they
// have a scheduled visit. Note (owner directive 2026-07-28): customers with
// UPCOMING recurring qualifying services now get a tier stamped automatically
// (self-booking-plan-sync enrollment path + nightly reconcile, behind
// GATE_AUTO_WAVEGUARD_TIER), so "recurring but tierless" is a transient state
// rather than a policy. Until that stamp lands, such a customer is still
// "No Plan" here and is treated as a new customer for the WaveGuard setup fee
// + annual-prepay decisions.
function isMembershipCustomerRow(customer = {}) {
  const tierKey = membershipTierKey(customer.waveguard_tier ?? customer.tier);
  if (tierKey && NON_MEMBERSHIP_TIER_KEYS.has(tierKey)) return false;
  if (tierKey) return true;
  // No tier set: fall back to a positive recurring monthly rate (legacy members
  // whose tier column was never populated).
  return Number(customer.monthly_rate ?? customer.monthlyRate ?? 0) > 0;
}

// SQL twin of isMembershipCustomerRow, for query-level exclusion of plan
// members where the predicate must run BEFORE a LIMIT and a JS filter can't
// reach (previsit-card-request-sweep's candidate query). Lives HERE so the
// tier vocabulary and the legacy monthly_rate fallback can never fork from
// the JS predicate above. Returns a raw SQL boolean that is TRUE when the
// aliased customers row is NOT a member. Non-membership keys are inlined —
// static lowercase-alphanumeric tokens from NON_MEMBERSHIP_TIER_KEYS,
// nothing user-supplied to bind.
function notMembershipCustomerSql(alias = 'c') {
  const tk = `regexp_replace(lower(coalesce(${alias}.waveguard_tier, '')), '[^a-z0-9]+', '', 'g')`;
  const keys = [...NON_MEMBERSHIP_TIER_KEYS].map((k) => `'${k}'`).join(', ');
  return `(CASE WHEN ${tk} <> '' THEN ${tk} IN (${keys}) ELSE COALESCE(${alias}.monthly_rate, 0) <= 0 END)`;
}

// Live "does this customer hold a WaveGuard plan today?" check. Fail-closed to
// false (treat as a non-member / new customer) on a missing customer or any
// lookup error — the safe default is to charge the setup fee and offer annual
// prepay, never to silently waive them for a non-member.
// strict: a failed read THROWS instead of reading as "no plan" — the
// verification callers (setup-waiver re-check, codex #3591 r68 P1) must tell
// "not a member" apart from "unknown", or a transient outage reprices a
// member's quote.
async function isActivePlanCustomer(database, customerId, { strict = false } = {}) {
  if (!database || !customerId) return false;
  try {
    const customer = await database('customers').where({ id: customerId }).first();
    if (!customer || customer.active === false) return false;
    return isMembershipCustomerRow(customer);
  } catch (err) {
    if (strict) throw err;
    return false;
  }
}

// Map a free-text service name (scheduled_services.service_type or an estimate
// line label) to a WaveGuard qualifying service key. Scoped to the six
// qualifiers (rodent_bait joined 2026-08-29, owner directive) —
// palm_injection is explicitly NOT a qualifier, and one-time treatments
// (one_time_pest etc.) never count toward the tier.
// One rodent-token regex for qualification AND ownership — a second copy
// would drift (the qualifying classifier additionally requires the row to be
// rodent-LED; ownership below must not).
const RODENT_TOKEN_RE = /\b(rodent|rats?|mouse|mice)\b/;

// Rodent-LED text: a rodent token that is not the rodent half of an explicit
// pest-primary combined name ("Pest & Rodent Control"). Single definition —
// toQualifyingKeys and ownershipKeysForRow both read it.
function isRodentLedText(s) {
  return RODENT_TOKEN_RE.test(s) && !/\bpest\b.*\brodent\b/.test(s);
}

function toQualifyingKeys(raw) {
  const s = String(raw || '').toLowerCase();
  if (!s) return [];
  if (/one[\s_-]?time|onetime/.test(s)) return [];
  // Commercial auto-priced plans are FLAT and never count toward a WaveGuard
  // tier — otherwise an accepted "Commercial Turf Treatment Program" would feed
  // priorQualifyingServices and unlock WaveGuard discounts on future estimates.
  if (s.includes('commercial')) return [];
  const keys = new Set();
  // Rodent-led names ("Rodent Pest Control" — rodent_general_one_time's
  // canonical label) are rodent service rows, not pest coverage. Mirror
  // detectServiceLine / recurring-appointment-seeder's serviceKeyFor: only a
  // "pest ... rodent" combined name ("Pest & Rodent Control") is pest-primary.
  const rodentService = isRodentLedText(s);
  if (s.includes('pest') && !rodentService) keys.add('pest_control');
  if (s.includes('lawn') || s.includes('turf')) keys.add('lawn_care');
  // A palm token ("Palm Tree Injections") names the non-qualifying palm
  // service and beats tree/shrub wording, same as detectServiceLine.
  // (\bpalms?\b never matches "palmetto", so palmetto-bug pest names pass.)
  const palmService = /\bpalms?\b/.test(s);
  if (!palmService && (s.includes('tree') || s.includes('shrub') || s.includes('ornamental'))) keys.add('tree_shrub');
  // The misting system is not the barrier program and not a WaveGuard qualifier.
  if (s.includes('mosquito') && !isMistingSystemIdentity(s)) keys.add('mosquito');
  if (s.includes('termite') && s.includes('bait')) keys.add('termite_bait');
  // Rodent bait stations joined WaveGuard 2026-08-29 (owner directive): a
  // rodent-LED bait/station/monitoring row is a qualifier. Separators are
  // normalized first so key-shaped text ('rodent_bait_quarterly') fires the
  // \b-anchored rodent token; pest-primary combined names ("Pest & Rodent
  // Bait...") stay pest-only, and trapping/exclusion rows (no bait token)
  // still never qualify.
  // Gated on the LIVE flag (codex #3591 r13 P1): pricing_config.
  // rodent_waveguard.tier_qualifier=false removes rodent_bait from the
  // engine's WAVEGUARD.qualifyingServices — this classifier must stop
  // returning it too, or alignment keeps enrolling on a family the pricing
  // engine no longer recognizes.
  const w = s.replace(/[_-]+/g, ' ');
  if (isRodentLedText(w) && /bait|station|monitor/.test(w) && rodentBaitQualifiesLive()) keys.add('rodent_bait');
  return [...keys];
}

function rodentBaitQualifiesLive() {
  try {
    return require('./pricing-engine/discount-engine').serviceCountsTowardWaveGuardTier('rodent_bait');
  } catch { return true; }
}

function toQualifyingKey(raw) {
  return toQualifyingKeys(raw)[0] || null;
}

// Load every active recurring service row for account recognition/spend. This
// is intentionally broader than WaveGuard qualification: staff still need to
// see a customer's palm/rodent/non-tier recurring work even though those rows
// must never raise a membership tier.
async function loadActiveRecurringServiceRows(database, customerId) {
  if (!database || !customerId) return [];
  const customer = await database('customers').where({ id: customerId }).first();
  if (!customer || customer.active === false) return [];
  const cols = await database('scheduled_services').columnInfo();
  const hasIsRecurring = !!cols.is_recurring;
  let query = database('scheduled_services')
    .where({ customer_id: customerId })
    .whereNotIn('status', TERMINAL_STATUSES);
  if (hasIsRecurring) {
    query = query.where({ is_recurring: true });
  }
  // status: filtered in SQL (whereNotIn TERMINAL) but also read row-side by
  // the ownership lifecycle filter (live en_route/on_site rows bypass the
  // date cutoff — codex #3253 r7).
  const selectCols = ['id', 'service_type', 'scheduled_date', 'status'];
  if (cols.estimated_price) selectCols.push('estimated_price');
  if (cols.annual_prepay_term_id) selectCols.push('annual_prepay_term_id');
  // The DISCOUNTED per-visit allocation of an annual-prepaid term
  // (splitCoverageAmount slice) — the tier-extension credit derives from
  // what was PAID, never the undiscounted estimated_price.
  if (cols.prepaid_amount) selectCols.push('prepaid_amount');
  // Which mechanism paid for the visit. A cash/Zelle prepayment keeps its own
  // method even when attachScheduledServices links the row to an annual term,
  // so the method is what distinguishes annual-prepay coverage from an
  // unrelated out-of-band payment (annual-prepay-renewals' own
  // annualPrepayCoversVisit keys on it first).
  if (cols.prepaid_method) selectCols.push('prepaid_method');
  // Appointment decomposition: estimated_price is the whole visit NET
  // (primary + add-ons − appointment discount), so the primary line's own
  // price and discount are what a per-application figure for the recurring
  // service must be built from.
  if (cols.primary_line_price) selectCols.push('primary_line_price');
  if (cols.line_discount_dollars) selectCols.push('line_discount_dollars');
  // Appointment-LEVEL discount signal (distinct from the primary line's own
  // discount above): it spans the primary and every add-on with no recorded
  // apportionment, so a composite row carrying one cannot honestly quote its
  // primary line as a per-application price and must withhold instead.
  if (cols.discount_id) selectCols.push('discount_id');
  if (cols.discount_type) selectCols.push('discount_type');
  if (cols.discount_dollars) selectCols.push('discount_dollars');
  // Carried for the gated qualifying-row filter below — additive for every
  // other consumer of these rows.
  if (cols.is_callback) selectCols.push('is_callback');
  if (cols.source) selectCols.push('source');
  // Carried for the ownership lifecycle filter (isLiveObligationRow): an
  // included follow-up is not a live recurring obligation. Additive for every
  // other consumer of these rows.
  if (cols.followup_included) selectCols.push('followup_included');
  // For per-property tier scoping: an unstamped row resolves its property via
  // the estimate that created it (codex #3244 r6) — or directly via its
  // customer_properties link (codex #3367 PR r8).
  if (cols.source_estimate_id) selectCols.push('source_estimate_id');
  if (cols.property_id) selectCols.push('property_id');
  if (cols.recurring_pattern) selectCols.push('recurring_pattern', 'recurring_interval_days');
  const hasStampedAddress = !!cols.service_address_line1;
  if (hasStampedAddress) {
    selectCols.push('service_address_line1');
    if (cols.service_address_line2) selectCols.push('service_address_line2');
    if (cols.service_address_city) selectCols.push('service_address_city');
    if (cols.service_address_zip) selectCols.push('service_address_zip');
  }
  const rows = await query.select(selectCols);
  // Carry each row's STAMPED service address so duplicate checks can scope an
  // active service to its property — a multi-property customer's pest plan at
  // one address must not block a quote for another address. An unstamped row
  // stays null (UNKNOWN): substituting the customer's current primary address
  // would let a legacy row that actually covers a secondary property look
  // street-different and slip past the duplicate guard, so unknown rows keep
  // the conservative account-wide block downstream.
  return rows.map((row) => ({
    ...row,
    effective_service_address: (hasStampedAddress && row.service_address_line1)
      ? [
        [row.service_address_line1, row.service_address_line2].filter(Boolean).join(' '),
        row.service_address_city,
        row.service_address_zip,
      ].filter(Boolean).join(', ')
      : null,
  }));
}

// With the auto-tier gate on, membership pricing evidence uses the SAME
// authoritative predicate as tier derivation: upcoming (scheduled_date >=
// today), not a callback, not a one-time booking source (Codex #3011 r4 P1
// — a stale past nonterminal row in a second family must not grant a Silver
// discount to a customer the reconciler stamped Bronze). Gate off keeps the
// legacy all-nonterminal evidence byte-identical. scheduled_date is a pg
// DATE column arriving as a midnight Date — read the stored calendar day
// directly (repo DATE-column convention), never via ET conversion.
function qualifyingRowDateKey(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.split('T')[0];
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return null;
}

// One callback-truthiness predicate — the gated pricing evidence AND the
// ownership lifecycle filter both read it; a second copy would drift.
function isCallbackRow(row) {
  return row.is_callback === true || row.is_callback === 1 || row.is_callback === '1' || row.is_callback === 'true';
}

function rowPassesGatedPricingEvidence(row, today) {
  const rowDate = qualifyingRowDateKey(row.scheduled_date);
  if (!rowDate || rowDate < today) return false;
  if (isCallbackRow(row)) return false;
  // Lazy require: self-booking-plan-sync requires this module at load time,
  // so a top-level require back at it would be a cycle.
  const { isOneTimeBookingSource } = require('./self-booking-plan-sync');
  if (isOneTimeBookingSource(row.source)) return false;
  return true;
}

// Gated: the commercial predicate must see the same JOINED text as the
// tier-evidence path (Codex #3011 r5 P1) — an imported row can carry a
// generic service_type ("Lawn Care") while its catalog name is "Commercial
// Turf Treatment Program"; classifying service_type alone would count it as
// a qualifying family here after tier derivation rejected it, and price a
// Bronze-stamped customer at Silver. Best-effort: where the catalog is
// absent (older environments) the filter degrades to service_type-only,
// exactly the legacy behavior.
// Returns null on failure — NOT an empty Map — so callers can distinguish
// "no catalog rows" from "the join failed" (codex #3253 r4: a hidden join
// failure misclassifies generic service rows). The qualifying caller keeps
// its legacy degrade-to-empty behavior; the ownership caller fails closed.
async function loadCatalogFieldsByRowId(database, customerId) {
  try {
    const catalogRows = await database('scheduled_services as s')
      .leftJoin('services as svc', 's.service_id', 'svc.id')
      .where({ 's.customer_id': customerId })
      .select('s.id', 'svc.service_key', 'svc.name as service_name', 'svc.billing_type as catalog_billing_type');
    return new Map(catalogRows.map((row) => [row.id, row]));
  } catch {
    return null;
  }
}

// Load the customer's active, recurring, WaveGuard-qualifying rows. The plan
// gate prevents a lead/one-time buyer with a stray recurring visit from
// receiving membership pricing.
// opts.planGate: false skips the membership-stamp gate (isActivePlanCustomer)
// and qualifies on the LIVE rows alone. The rodent SETUP-WAIVER reads pass
// this (codex #3591 r73 P1): the owner rule is "any OTHER qualifying
// recurring service on the account", not plan membership — a customer whose
// qualifying row is active but whose tier/monthly-rate stamp has not landed
// yet (direct admin booking enrolls AFTER resolving the setup, or auto-enroll
// is gated off) must not be stamped a $99 the rule waives. TIER derivation
// always keeps the gate.
// opts.catalogFieldsByRowId: a caller that ALSO classifies rows by catalog
// identity (the spend panel) passes its already-loaded map — including a
// null from a failed load — so qualification and that caller's own
// classification are guaranteed to see the SAME catalog snapshot (codex
// #3359 r4: two sequential loads meant one could transiently fail while the
// other succeeded, splitting tier and spend onto different identities).
// Omitted (every other caller), the loader fetches its own.
async function loadExistingRecurringQualifyingRows(database, customerId, { catalogFieldsByRowId, strict = false, planGate = true } = {}) {
  if (planGate && !(await isActivePlanCustomer(database, customerId, { strict }))) return [];
  const rows = await loadActiveRecurringServiceRows(database, customerId);
  const { isEnabled } = require('../config/feature-gates');
  // The legacy label-only branch is TIER-read behavior under the rollout
  // gate. A planGate: false read is the rodent SETUP-WAIVER (codex #3591
  // r79 P1) — it exists precisely for accounts the auto-tier rollout has
  // not stamped, so it must run the canonical qualification (catalog join,
  // date/callback/source predicates, commercial and non-bait-rodent
  // exclusions) regardless of the gate, or a stale past row or a
  // generically-labelled commercial row waives the $99.
  if (planGate && !isEnabled('autoWaveguardTierEnroll')) {
    return rows.filter((r) => toQualifyingKeys(r.service_type).length > 0);
  }
  const { etDateString } = require('../utils/datetime-et');
  // Lazy require — self-booking-plan-sync requires this module at load time.
  // The commercial AND rodent-led classifiers both run against the JOINED
  // row (Codex #3011 r8: a generic service_type 'Pest Control' whose catalog
  // fields say rodent_general_one_time / "Rodent Pest Control" must be
  // excluded from pricing evidence exactly as tier derivation excludes it —
  // otherwise pricing counts a family the tier does not).
  // isNonBaitRodentServiceRow since 2026-08-29: bait-station rows ARE
  // qualifying/pricing evidence now; only trapping/exclusion/one-time
  // rodent rows stay excluded (mirrors the tier-derivation change).
  const { isCommercialServiceRow, isNonBaitRodentServiceRow } = require('./self-booking-plan-sync');
  // Legacy degrade: a failed join classifies on service_type alone here,
  // exactly the pre-null-return behavior (ownership fails closed instead).
  const catalogLoaded = catalogFieldsByRowId !== undefined
    ? catalogFieldsByRowId
    : await loadCatalogFieldsByRowId(database, customerId);
  // strict: an unreadable catalog is UNKNOWN evidence, never a degrade.
  if (strict && catalogLoaded === null) throw new Error('qualifying-service catalog read failed');
  const catalogById = catalogLoaded || new Map();
  const today = etDateString();
  // The kept rows are returned ENRICHED with their catalog identity (Codex
  // #3011 r11 P1): downstream reducers (qualifyingKeysFromRows and the
  // repricing paths built on it) must derive families from the same joined
  // identity this filter qualified on, or a generic 'Lawn Care' row linked
  // to lawn_care_monthly contributes no family and a stale different-family
  // label contributes the wrong one.
  const kept = [];
  for (const r of rows) {
    if (!rowPassesGatedPricingEvidence(r, today)) continue;
    const joined = { ...r, ...(catalogById.get(r.id) || {}) };
    if (isCommercialServiceRow(joined) || isNonBaitRodentServiceRow(joined)) continue;
    // Qualify from the same catalog-authoritative classifier the downstream
    // reducer uses (Codex #3011 r10-r12): a stale 'Tree & Shrub Care'
    // service_type linked to palm_injection resolves no family, and a
    // 'Pest Control' service_type linked to lawn_care_monthly resolves only
    // lawn_care.
    if (qualifyingKeysForRow(joined).length === 0) continue;
    kept.push(joined);
  }
  return kept;
}

// Qualifying keys for a row, with CATALOG FAMILY AUTHORITY (Codex #3011
// r12): when the catalog identity (service_key / catalog name) resolves to a
// family, stale service_type text must not contribute ANOTHER — a
// 'Pest Control' service_type linked to lawn_care_monthly is one lawn
// service, never pest + lawn. When the catalog resolves no family
// (palm/rodent/uninformative), classification falls to the joined text so
// catalog exclusion tokens (palm) still veto service_type families while an
// uninformative catalog leaves service_type classification intact. Plain
// rows (no catalog fields) classify on service_type alone — byte-identical
// to the legacy behavior.
function qualifyingKeysForRow(row = {}) {
  const catalogText = [row.service_key, row.service_name]
    .filter(Boolean).join(' ').replace(/[_-]+/g, ' ');
  if (!catalogText) return toQualifyingKeys(row.service_type);
  const catalogKeys = toQualifyingKeys(catalogText);
  if (catalogKeys.length) return catalogKeys;
  // A RECOGNIZED rodent bait catalog identity that resolved no key means the
  // live rodent_waveguard.tier_qualifier flag is off — the row is a
  // non-qualifying bait plan, never "fall back to the stale label" (a
  // generic 'Pest Control' service_type would otherwise re-admit it as pest
  // evidence and waive setups / raise tiers while rodent is disabled —
  // codex #3591 r25 P1).
  const catalogLower = catalogText.toLowerCase();
  if (isRodentLedText(catalogLower) && /bait|station|monitor/.test(catalogLower)) return [];
  return toQualifyingKeys(`${String(row.service_type || '')} ${catalogText}`.trim());
}

// Distinct qualifying service keys from a set of rows.
function qualifyingKeysFromRows(rows = []) {
  const keys = new Set();
  for (const r of rows) {
    qualifyingKeysForRow(r).forEach((key) => keys.add(key));
  }
  return [...keys];
}

// Convenience: just the distinct qualifying keys for a customer.
//
// streetScope ({ estimateStreet, customerPrimaryStreet }, both from
// normalizedEstimateStreet) scopes the keys to ONE property (codex #3244 r6):
// a grouped/secondary-property estimate must count qualifying services already
// active at THAT property (same-property add-ons keep their real tier) while
// excluding the other properties' plans. Stamped rows compare by
// service_address_line1; unstamped rows resolve via their creating estimate's
// address, then the customer's primary street; a row that still can't be
// located is EXCLUDED (counting an unlocatable plan toward another property's
// tier would hand out an unearned discount).
async function loadExistingQualifyingServiceKeys(database, customerId, { streetScope = null, strict = false, planGate = true } = {}) {
  const rows = await loadExistingRecurringQualifyingRows(database, customerId, { strict, planGate });
  return qualifyingKeysFromRows(await filterRowsToStreet(database, rows, streetScope));
}

// A custom schedule counts by its days, as the coverage and invoice screens read it.
function isQuarterlyRow(row) {
  const pattern = require('./recurring-appointment-seeder').normalizeRecurringPattern(row.recurring_pattern);
  if (pattern !== 'custom') return pattern === 'quarterly';
  return require('./annual-prepay-renewals')._private.cadenceFromIntervalDays(row.recurring_interval_days) === 'quarterly';
}

// Quarterly recurring pest at ONE address: the termite price match's lower floor (termite-operator-terms.js). It moves a
// price, so only a live upcoming visit counts (planGate: false runs those checks whatever the tier rollout says) and its
// street must be on the visit, its property or its estimate: the customer's main address is no proof, so a visit no one
// can place is skipped. A failed read throws.
async function hasQuarterlyPestAtAddress(database, customerId, address) {
  const estimateStreet = require('./estimate-property-linkage').normalizedEstimateStreet(address);
  if (!customerId || !estimateStreet) return false;
  const { normalizedStampedStreet, sameScopeKey } = require('./estimate-property-linkage');
  const rows = (await loadExistingRecurringQualifyingRows(database, customerId, { strict: true, planGate: false }))
    .filter((row) => qualifyingKeysForRow(row).includes('pest_control') && isQuarterlyRow(row));
  for (const row of rows) {
    // A street on the visit itself must agree: filterRowsToStreet lets the property or estimate replace one with no city or ZIP.
    const stamped = normalizedStampedStreet(row.service_address_line1, row.service_address_line2, row.service_address_city, row.service_address_zip);
    if (stamped && !sameScopeKey(stamped, estimateStreet)) continue;
    const here = await filterRowsToStreet(database, [row], { estimateStreet, requireSharedLocality: true }).catch((err) => {
      if (err.code === 'STREET_UNPROVABLE') return [];
      throw err;
    });
    if (here.length) return true;
  }
  return false;
}

// Existing-customer qualifying evidence for an estimate, split by PURPOSE
// (codex #3591 r34 P1) — one resolver for the save
// (admin-estimate-persistence) and the estimator preview
// (/calculate-estimate) so the two can never scope differently:
//   • tierKeys — the WaveGuard TIER context. Per-property (codex #3244
//     r1/r5/r6; owner ruling 2026-08-06: each property is its OWN plan at
//     its OWN service-count tier): a grouped estimate, or one quoting a
//     NON-primary street, counts only the qualifying services already
//     active at THAT street; other properties' plans stay excluded.
//   • setupWaiverKeys — the rodent bait-station SETUP WAIVER. ACCOUNT-wide
//     (owner 2026-08-29: "member" = any OTHER qualifying recurring service on
//     the account, on the estimate or already active), so a plan at another
//     address still waives the $99.
// Both streets must parse cleanly to flip to per-property scope — parse
// uncertainty keeps the long-standing combined behavior for same-property
// requotes with formatting drift (address check is best-effort; the key
// LOOKUPS throw so callers refuse retryably instead of pricing a member as
// a non-member). `loadKeys` lets a caller thread its own (mockable) loader.
async function resolveCustomerQualifyingEvidence(database, {
  customerId,
  address = null,
  groupedEstimate = false,
  logger = null,
  loadKeys = null,
} = {}) {
  const out = { tierKeys: [], setupWaiverKeys: [], groupedEstimate: !!groupedEstimate, perPropertyStreetScope: null };
  if (customerId == null || String(customerId).trim() === '') return out;
  const load = loadKeys || module.exports.loadExistingQualifyingServiceKeys;
  if (address) {
    try {
      const { normalizedEstimateStreet, normalizedStampedStreet, sameScopeKey } = require('./estimate-property-linkage');
      const custRow = await database('customers').where({ id: customerId }).first('address_line1', 'address_line2', 'city', 'zip');
      const estimateStreet = normalizedEstimateStreet(address);
      const customerStreet = normalizedStampedStreet(custRow?.address_line1, custRow?.address_line2, custRow?.city, custRow?.zip);
      if (estimateStreet) {
        out.perPropertyStreetScope = { estimateStreet, customerPrimaryStreet: customerStreet };
      }
      if (!out.groupedEstimate && estimateStreet && customerStreet && !sameScopeKey(estimateStreet, customerStreet)) {
        out.groupedEstimate = true;
      }
    } catch (err) {
      if (logger) logger.warn(`[waveguard-existing-services] per-property tier address check skipped: ${err.message}`);
    }
  }
  const clean = (keys) => (Array.isArray(keys) ? keys.filter((k) => typeof k === 'string' && k) : []);
  // The WAIVER purpose reads live qualifying rows without the membership-
  // stamp gate (codex #3591 r73 P1 — see loadExistingRecurringQualifyingRows
  // planGate): the owner's waiver rule is "any OTHER qualifying recurring
  // service", so a not-yet-enrolled customer's active plan still waives the
  // $99. The TIER purpose keeps the plan gate below.
  // STRICT throughout (codex #3591 r75 P1): the default loader converts a
  // failed membership/catalog read into [] — an empty tier list and a
  // label-only waiver — so the callers' 503/catch refusal paths (estimate
  // save, /calculate-estimate) would never run and an existing customer
  // could be priced without their tier or with a spurious $99 setup.
  out.setupWaiverKeys = clean(await load(database, customerId, { planGate: false, strict: true }));
  if (!out.groupedEstimate) {
    out.tierKeys = clean(await load(database, customerId, { strict: true }));
  } else if (out.perPropertyStreetScope) {
    out.tierKeys = clean(await load(database, customerId, { streetScope: out.perPropertyStreetScope, strict: true }));
  }
  return out;
}

// One street filter for every per-property consumer (qualifying keys AND the
// pricing-AI ownership set below) — a second copy of the stamped → creating
// estimate → primary-street resolution would drift from this one. Matching
// carries main's #3248 locality-qualified scope-key semantics (city/zip
// segments, sameScopeKey wildcard-on-empty, locality-less stamped keys
// re-resolved via the creating estimate).
// The rows were read, but one cannot be placed at a street: a caller may tell this from a failed read.
const unprovableStreet = (message) => Object.assign(new Error(message), { code: 'STREET_UNPROVABLE' });
async function filterRowsToStreet(database, rows, streetScope) {
  if (!streetScope || !streetScope.estimateStreet) return rows;
  const { normalizedEstimateStreet, normalizedStampedStreet, sameScopeKey, scopeKeyLacksLocality, scopeKeysShareLocality } = require('./estimate-property-linkage');
  const kept = [];
  const propKeyCache = new Map();
  for (const row of rows) {
    let street = normalizedStampedStreet(row.service_address_line1, row.service_address_line2, row.service_address_city, row.service_address_zip);
    // Dispatch's resolution order for an unstamped row: property row first
    // (linkAcceptedEstimateProperty stamps FROM it), then the creating
    // estimate, then the primary default (codex #3367 PR r8 — a recurring
    // family linked only to a secondary customer_properties row must not
    // count at the primary property).
    if ((!street || scopeKeyLacksLocality(street)) && row.property_id) {
      try {
        if (!propKeyCache.has(row.property_id)) {
          const prop = await database('customer_properties')
            .where({ id: row.property_id })
            .first('address_line1', 'address_line2', 'city', 'zip');
          propKeyCache.set(row.property_id, prop
            ? normalizedStampedStreet(prop.address_line1, prop.address_line2, prop.city, prop.zip)
            : null);
        }
      } catch (propErr) {
        // Strict scopes must not degrade a property-LINKED row to the
        // primary default (pre-push P0): a swallowed lookup failure would
        // pass requireSharedLocality trivially and count a secondary
        // property's plan at the primary. Default consumers keep the
        // legacy fall-through.
        if (streetScope.requireSharedLocality) throw propErr;
      }
      const propKey = propKeyCache.get(row.property_id);
      if (propKey) {
        street = propKey;
      } else if (streetScope.requireSharedLocality && propKeyCache.has(row.property_id)) {
        // Linked to a property row that is missing or cannot be keyed —
        // unprovable premises for a strict scope.
        throw unprovableStreet('property-linked row unresolvable for strict street scope');
      }
    }
    if ((!street || scopeKeyLacksLocality(street)) && row.source_estimate_id) {
      try {
        const src = await database('estimates').where({ id: row.source_estimate_id }).first('address');
        street = normalizedEstimateStreet(src?.address) || street;
      } catch (estErr) {
        // Same strict fail-closed rule as the property_id leg (pre-push
        // P0 ×2): an estimate-LINKED row that cannot resolve must not
        // relabel itself as the primary property.
        if (streetScope.requireSharedLocality) throw estErr;
      }
      if (streetScope.requireSharedLocality && (!street || scopeKeyLacksLocality(street))) {
        throw unprovableStreet('estimate-linked row unresolvable for strict street scope');
      }
    }
    street = street || String(streetScope.customerPrimaryStreet || '');
    if (street && sameScopeKey(street, streetScope.estimateStreet)) {
      // Opt-in property-equality proof (codex #3367 PR r7): sameScopeKey's
      // per-field wildcard accepts disjoint locality evidence (a city-only
      // primary against a zip-only stamp) across cities. Consumers pricing
      // MONEY off this scope (report cross-sell) set requireSharedLocality:
      // a same-street row that cannot be localized may be another
      // property's obligation, and both keeping and dropping it can be
      // wrong (unearned combined tier vs offering an owned family) — so
      // the frame fails loudly and the caller's fail-closed machinery
      // suppresses. Default consumers (the never-re-price panel scope,
      // where over-recognition is the documented safe direction) are
      // unchanged.
      if (streetScope.requireSharedLocality && !scopeKeysShareLocality(street, streetScope.estimateStreet)) {
        throw unprovableStreet('recurring row locality unprovable for street scope');
      }
      kept.push(row);
    }
  }
  return kept;
}

// Ownership classification for the portal pricing AI (codex #3253 r2): a
// customer "has" a service for never-re-price purposes even when the row can
// never raise a WaveGuard tier — recurring Rodent Monitoring is the canonical
// case. Reuses the catalog-authoritative row classifier and adds ONLY the
// rodent family that toQualifyingKeys deliberately excludes; qualification
// itself stays untouched.
// Ownership families in one text: the qualifying families PLUS the recurring
// families qualification deliberately excludes. Over-recognition of an OWNED
// family is the safe direction (routes to a Waves conversation instead of a
// self-serve re-quote) — but only for products that ARE the same obligation:
//  - commercial recurring rows never qualify (flat pricing, no tier) yet the
//    customer owns the family — Commercial Pest Control must block a fresh
//    residential pest quote (codex #3253 r3). Tokens mirror
//    recurringServiceKey's commercial block (estimate-converter.js), mapped
//    to residential families. Direct reuse is not possible: that classifier
//    returns ONE primary key (cannot express combined pest+rodent
//    ownership), requires the literal 'bait' token for residential termite
//    (would drop "Termite Monitoring Service"), and estimate-converter
//    already requires this module at load.
//  - the rodent COMPONENT counts whether the row is rodent-led or a
//    pest-primary combined plan.
//  - termite counts ONLY for bait/station/monitoring products — a recurring
//    termite BOND (termite_bond_1yr) is a distinct warranty product and must
//    not block a bait-monitoring quote (codex #3253 r3).
// The commercial auto-priced families a row OWNS (never qualifies): each check is independent, so a combined
// "Commercial Tree & Shrub + Mosquito" row owns both (Codex #6503 r10); a misting-system row is owned under its own key
// by the caller and never claims barrier mosquito here.
function addCommercialOwnedFamilies(s, raw, add) {
  if (s.includes('pest') && !isRodentLedText(s)) add('pest_control');
  if (s.includes('lawn') || s.includes('turf')) add('lawn_care');
  if (!/\bpalms?\b/.test(s) && (s.includes('tree') || s.includes('shrub') || s.includes('ornamental'))) add('tree_shrub');
  if (s.includes('mosquito') && !isMistingSystemIdentity(raw)) add('mosquito');
}

function ownershipFamiliesFromText(raw) {
  // Key-shaped text ('rodent_bait', 'pest_rodent_quarterly' in an unlinked
  // row's service_type) must match the token regexes — underscores are word
  // characters, so without this normalization \brodent\b never fires and a
  // key-shaped owned row goes unrecognized (codex #3253 r5). Catalog text
  // arrives pre-normalized; doing it again is harmless.
  const s = String(raw || '').toLowerCase().replace(/[_-]+/g, ' ');
  // One-time identities are never an owned recurring obligation — mirrors
  // toQualifyingKeys' own first check, which only guards the qualifying
  // families; without this, rodent_general_one_time's repeated joined text
  // defeats the pest-before-rodent ordering heuristic and reads as the
  // combined plan (codex #3253 r4).
  if (/one[\s_-]?time|onetime/.test(s)) return [];
  const keys = toQualifyingKeys(s);
  const add = (key) => { if (!keys.includes(key)) keys.push(key); };
  // The misting system is OWNED under its own canonical key, residential or commercial (plan context, recommendations and
  // duplicate-coverage checks see the live plan), but never claims barrier-mosquito ownership and never qualifies for a
  // WaveGuard tier: toQualifyingKeys above leaves it out (Codex #6503 r9).
  if (isMistingSystemIdentity(raw)) add('mosquito_misting');
  if (s.includes('commercial')) addCommercialOwnedFamilies(s, raw, add);
  // Rodent ownership means the BAIT-MONITORING product (codex #3253 r4):
  // trapping / exclusion / rodent_general_one_time are distinct specialties
  // (estimate-converter maps only bait|station|monitor identities to
  // rodent_bait) and must not suppress a bait-station quote. The explicit
  // pest-primary combined plan ("Pest & Rodent Control") is the one carrier
  // of rodent coverage without those tokens.
  if (RODENT_TOKEN_RE.test(s)) {
    const combinedPestRodent = /\bpest\b/.test(s) && !isRodentLedText(s);
    if (/\b(bait|station|monitor)/.test(s) || combinedPestRodent) add('rodent_bait');
  }
  if (/\btermite\b/.test(s) && /\b(bait|station|monitor)/.test(s)) add('termite_bait');
  // Recurring spot-foam termite program (foam_recurring — catalog name
  // "Recurring Termite Foam Service"; legacy rows still say "Recurring Foam
  // Treatment", which carries no termite token). Its OWN family,
  // NOT termite_bait: foam coverage must never suppress a bait-station
  // quote. No pricing consumer keys off this today (mapKey passes unknown
  // keys through and they only ever equality-match) — it exists so the
  // Property Score's termite component sees foam coverage through the same
  // lifecycle-filtered ownership path as every other family. The adjacency
  // requirement keeps rodent-exclusion foam-sealing work unmatched.
  if (/recurring[\s_-]*(?:termite[\s_-]*)?foam|foam[\s_-]*recurring/.test(s)) add('termite_foam');
  return keys;
}

function ownershipKeysForRow(row = {}) {
  // Same catalog-authority shape as qualifyingKeysForRow (pre-push P1 #2): a
  // catalog identity that resolves ownership families on its own is the
  // truth — a rodent_monitoring or termite_monitoring catalog row under a
  // stale generic 'Pest Control' service_type must not inherit pest from
  // that stale text and falsely block a valid pest quote. Only an
  // uninformative catalog falls back to the joined text.
  const catalogText = [row.service_key, row.service_name]
    .filter(Boolean).join(' ').replace(/[_-]+/g, ' ');
  if (catalogText) {
    // An INFORMATIVE catalog identity — one naming any service family — is
    // authoritative even when it resolves to NO owned family (pre-push P1
    // ×2): termite bonds, rodent trapping/exclusion, palm and other
    // recognized specialties must stay unowned rather than fall through and
    // inherit a stale service_type family (a rodent_trapping row under a
    // stale 'Pest Control' must own NOTHING, not pest). Only a catalog with
    // no family tokens at all ("Premium Home Plan") defers to service_type.
    const s = catalogText.toLowerCase();
    const informative = /\b(pest|lawn|turf|tree|shrub|ornamental|mosquito|termite|palms?)\b/.test(s)
      || RODENT_TOKEN_RE.test(s)
      // foam_recurring is an informative termite identity despite carrying
      // no termite token — without this, a foam row under a stale generic
      // 'Pest Control' service_type would fall through to the joined text
      // and claim pest coverage on top of termite_foam.
      || /recurring[\s_-]*foam|foam[\s_-]*recurring/.test(s);
    if (informative) return ownershipFamiliesFromText(catalogText);
  }
  return ownershipFamiliesFromText(`${String(row.service_type || '')} ${catalogText}`.trim());
}

// Distinct owned recurring service keys — BROADER than qualification (all
// active recurring rows, rodent included; no membership gate, because a
// non-member with recurring rodent still owns rodent service). streetScope
// behaves exactly as in loadExistingQualifyingServiceKeys.
async function loadOwnedRecurringServiceKeys(database, customerId, { streetScope = null } = {}) {
  const joined = await loadLiveRecurringObligationRows(database, customerId);
  const scoped = await filterRowsToStreet(database, joined, streetScope);
  const keys = new Set();
  for (const row of scoped) ownershipKeysForRow(row).forEach((key) => keys.add(key));
  return [...keys];
}

// The customer's live recurring obligations: active recurring rows, joined
// to the catalog, through the ownership lifecycle below. A row counts here
// even when it maps to no ownership family (palm injection, a termite bond):
// "does this customer have a live recurring plan?" is this set being
// non-empty, never the owned-keys set.
async function loadLiveRecurringObligationRows(database, customerId) {
  const rows = await loadActiveRecurringServiceRows(database, customerId);
  // Same catalog join as the qualifying loader: a generic service_type
  // ("Pest Control") whose catalog identity is rodent must classify as
  // rodent here too, not as owned pest coverage. FAIL CLOSED on a join
  // failure (codex #3253 r4) — classifying on service_type alone could
  // misread what the customer owns, so the caller must not price at all.
  const catalogById = await loadCatalogFieldsByRowId(database, customerId);
  if (!catalogById) throw new Error('ownership catalog join failed');
  let joined = rows.map((r) => ({ ...r, ...(catalogById.get(r.id) || {}) }));
  // Same lifecycle evidence as the qualifying loader, applied
  // UNCONDITIONALLY (pre-push P1 ×2): a past phantom row, a callback, or a
  // one-time booking source is not a live recurring obligation and must not
  // suppress a legitimate quote. Neither is an included follow-up
  // (isLiveObligationRow). Ownership is a NEW rule with no legacy
  // behavior to preserve, so the autoWaveguardTierEnroll gate — which exists
  // to keep the QUALIFYING path byte-identical when off — does not apply.
  // Only the lifecycle predicate is shared; the qualifying loader's
  // commercial/rodent exclusions are qualification-only.
  const { etDateString } = require('../utils/datetime-et');
  const today = etDateString();
  return joined.filter((r) => isLiveObligationRow(r, today));
}

// One row's lifecycle test for "a live recurring obligation": upcoming, not a
// callback, not a one-time booking source (rowPassesGatedPricingEvidence).
// EXCEPT live in-progress rows (codex #3253 r7, same precedent as the
// billed-plan logic per #3241 r5): a visit still en_route/on_site across
// ET midnight is the customer's plan all the same — those bypass the date
// cutoff but never the callback/one-time exclusions.
// An included follow-up (the $0 visit a one-time job's price already paid
// for) is never one, whatever its recurring flag says: it rides a job, not a
// plan. Same exclusion as the plan's own row rule (isPlanSeriesRow in
// recurring-series-cancel-reseed.js) and the rate review's PLAN_ROW_SQL. No
// writer saves an included follow-up with the recurring flag set, so this
// guards a row shape, not a live case. It is here, and not in
// rowPassesGatedPricingEvidence, because that predicate is also the gated
// TIER evidence, which this must not change.
// Exported so a reader of another row SHAPE (a legacy plan visit: no
// recurring flag, a recurring parent) judges "live" by this one rule. `today`
// is the ET calendar day (etDateString()).
// A visit in a TERMINAL_STATUSES state is never live, whatever its date. The
// calendar read drops those in SQL (loadActiveRecurringServiceRows), so its
// rows never get here; a reader that brings its own rows gets the same answer
// from the rule and cannot count a cancelled visit of next week as a plan.
const LIVE_IN_PROGRESS_STATUSES = new Set(['en_route', 'on_site', 'in_progress']);
function isLiveObligationRow(row, today) {
  const status = String(row.status || '').toLowerCase();
  if (TERMINAL_STATUSES.includes(status)) return false;
  if (row.followup_included === true) return false;
  if (!LIVE_IN_PROGRESS_STATUSES.has(status)) return rowPassesGatedPricingEvidence(row, today);
  const { isOneTimeBookingSource } = require('./self-booking-plan-sync');
  return !isCallbackRow(row) && !isOneTimeBookingSource(row.source);
}

// monthly_nth_weekday (e.g. 2nd Tuesday) advances one month per visit in
// recurring-appointment-seeder nextRecurringDate(), so it is a monthly plan too.
const MONTHLY_PLAN_PATTERNS = new Set(['monthly', 'every_month', '12', 'monthly_nth_weekday']);
async function hasActiveMonthlyCommercialPestPlan(database, customerId) {
  if (!database || !customerId) return false;
  try {
    const cols = await database('scheduled_services').columnInfo();
    const freqCol = cols.recurring_pattern
      ? 'recurring_pattern'
      : (cols.recurrence_pattern ? 'recurrence_pattern' : (cols.frequency ? 'frequency' : null));
    if (!freqCol) return false;
    const selectCols = ['service_type', 'status', 'scheduled_date', freqCol];
    if (cols.source) selectCols.push('source');
    if (cols.followup_included) selectCols.push('followup_included');
    if (cols.is_callback) selectCols.push('is_callback');
    let q = database('scheduled_services')
      .where({ customer_id: customerId })
      .whereNotIn('status', TERMINAL_STATUSES);
    if (cols.is_recurring) q = q.where({ is_recurring: true });
    const rows = await q.select(selectCols);
    const today = require('../utils/datetime-et').etDateString();
    return rows.some((r) => {
      if (!isLiveObligationRow(r, today)) return false;
      const svc = String(r.service_type || '').toLowerCase();
      const freq = String(r[freqCol] || '').toLowerCase();
      return svc.includes('commercial') && svc.includes('pest') && MONTHLY_PLAN_PATTERNS.has(freq);
    });
  } catch {
    return false;
  }
}

module.exports = {
  TERMINAL_STATUSES,
  loadLiveRecurringObligationRows,
  isLiveObligationRow,
  toQualifyingKey,
  toQualifyingKeys,
  filterRowsToStreet,
  loadActiveRecurringServiceRows,
  loadCatalogFieldsByRowId,
  loadExistingRecurringQualifyingRows,
  qualifyingKeysForRow,
  qualifyingKeysFromRows,
  loadExistingQualifyingServiceKeys,
  hasQuarterlyPestAtAddress,
  resolveCustomerQualifyingEvidence,
  loadOwnedRecurringServiceKeys,
  ownershipKeysForRow,
  isMembershipCustomerRow,
  isActivePlanCustomer,
  hasActiveMonthlyCommercialPestPlan,
  NON_MEMBERSHIP_TIER_KEYS,
  notMembershipCustomerSql,
};
