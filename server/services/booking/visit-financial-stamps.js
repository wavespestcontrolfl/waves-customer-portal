/**
 * Financial / lineage stamp helpers for scheduled_services rows.
 *
 * Moved verbatim from routes/admin-schedule.js (Tier 2 booking-consolidation
 * track): these pure field-copy helpers are how a spawned or extended visit
 * inherits the parent's price/discount lineage, Bill-To, and stamped service
 * address — but they lived module-private in the admin route, so admin
 * scheduling was the only booking writer able to stamp discount lineage.
 * Every helper is column-existence-guarded (`cols`) and mutates `target`
 * in place; none reads the DB.
 */

const { stackVisitDiscounts } = require('../discount-stack');

// A discount slot for stackVisitDiscounts — { discountType, amount,
// maxDiscountDollars } — built from a stored row's own TYPED columns
// (line_discount_type/amount, discount_type/amount/max_dollars) or a live
// pricing object's (discountType/discountAmount/maxDiscountDollars), never
// from the row's frozen dollar figure. `null` when there's no discount at
// all — the "no slot" contract stackVisitDiscounts' lineDiscount /
// appointmentDiscount already expect.
function typedDiscountSlot(discountType, amount, maxDiscountDollars = null) {
  if (!discountType) return null;
  const amt = Number(amount);
  if (!Number.isFinite(amt)) return null;
  return { discountType, amount: amt, maxDiscountDollars: maxDiscountDollars ?? null };
}

// Restack a primary line + its due add-ons + one appointment-level slot
// through the canonical engine (server/services/discount-stack.js) — the ONE
// reconstruction every recurring-extension caller (auto-extend, visit-count
// top-up, alert extend/convert) shares instead of copyLineDiscountFields'
// frozen line_discount_dollars / copyAddonDiscountFields' frozen
// discount_dollars, which replay a dollar figure computed against a
// DIFFERENT occurrence's add-on mix (Codex #4405 r7 P1: a later visit
// computed $61.50 instead of $63.00). `lines[0]` is always the primary;
// `lines[1..]` mirror `addonLines`' own order, so a caller can map
// `stacked.lines[i + 1]` straight back to `addonLines[i]`. Eligibility
// (percent-exclusion catalog, "Applies to" scope) is the caller's own — this
// helper only restacks the slots it's handed.
function restackOccurrenceDiscounts({ primaryGross, primaryDiscount, primaryEligible = true, addonLines, appointmentDiscount, compound }) {
  const lines = [
    { gross: primaryGross || 0, lineDiscount: primaryDiscount || null, eligible: primaryEligible !== false },
    ...(Array.isArray(addonLines) ? addonLines : []).map((line) => ({
      gross: line.gross || 0,
      lineDiscount: line.lineDiscount || null,
      eligible: line.eligible !== false,
    })),
  ];
  return stackVisitDiscounts({ lines, appointmentDiscount: appointmentDiscount || null, compound });
}

// Apply a discount to a price. Returns the discounted price (>= 0).
function applyDiscount(price, type, amount) {
  if (price == null || !type || amount == null || amount === '' || isNaN(Number(amount))) return price;
  const p = Number(price);
  const a = Number(amount);
  if (type === 'percentage' || type === 'variable_percentage') return Math.max(0, +(p * (1 - a / 100)).toFixed(2));
  if (type === 'fixed_amount' || type === 'variable_amount') return Math.max(0, +(p - a).toFixed(2));
  if (type === 'free_service') return 0;
  return price;
}

function copyLineDiscountFields(target, source, cols) {
  if (!target || !source || !cols) return;
  if (cols.primary_line_price && source.primary_line_price != null) target.primary_line_price = source.primary_line_price;
  if (cols.line_discount_id && source.line_discount_id) target.line_discount_id = source.line_discount_id;
  if (cols.line_discount_name && source.line_discount_name) target.line_discount_name = source.line_discount_name;
  if (cols.line_discount_type && source.line_discount_type) target.line_discount_type = source.line_discount_type;
  if (cols.line_discount_amount && source.line_discount_amount != null) target.line_discount_amount = source.line_discount_amount;
  if (cols.line_discount_dollars && source.line_discount_dollars != null) target.line_discount_dollars = source.line_discount_dollars;
  if (cols.service_key_snapshot) target.service_key_snapshot = source.service_key_snapshot || null;
  if (cols.service_category_snapshot) target.service_category_snapshot = source.service_category_snapshot || null;
}

function copyAppointmentDiscountFields(target, source, cols) {
  if (!target || !source || !cols) return;
  if (cols.discount_id && source.discount_id) target.discount_id = source.discount_id;
  if (cols.discount_name && source.discount_name) target.discount_name = source.discount_name;
  if (cols.discount_type && source.discount_type) target.discount_type = source.discount_type;
  if (cols.discount_amount && source.discount_amount != null) target.discount_amount = source.discount_amount;
  if (cols.discount_dollars && source.discount_dollars != null) target.discount_dollars = source.discount_dollars;
  if (cols.discount_service_key_filter) target.discount_service_key_filter = source.discount_service_key_filter || null;
  if (cols.discount_service_category_filter) target.discount_service_category_filter = source.discount_service_category_filter || null;
  if (cols.discount_max_dollars) target.discount_max_dollars = source.discount_max_dollars ?? null;
}

// Third-party Bill-To stamp (payer / PO / self-pay override): a spawned
// series row must resolve billing exactly like the rest of the series at
// completion. The PARENT is the canonical source — Bill-To edits propagate
// parent → children (the PUT payer-propagation and update-details child
// spawn both treat it that way), so the parent is never staler than a
// sibling. Without this, a payer-billed series (or an explicit self-pay
// override on a customer with a default payer) refills a visit whose
// completion-time COALESCE(visit payer, customer payer) resolves to the
// WRONG party — invoicing the homeowner instead of the payer, or vice versa.
function copyBillToFields(target, source, cols) {
  if (!target || !source || !cols) return;
  if (cols.payer_id) target.payer_id = source.payer_id ?? null;
  if (cols.po_number) target.po_number = source.po_number ?? null;
  if (cols.self_pay_override) target.self_pay_override = source.self_pay_override === true;
}

// Stamped service address (property linkage): a series booked for a
// secondary/rental property carries a visit-level service_address_* stamp
// plus property_id and stamped coords. A spawned row must inherit the stamp
// or every reader's COALESCE(scheduled_services.service_address_*,
// customers.address_*) falls back to the customer's PRIMARY address and the
// visit is scheduled/dispatched to the wrong property. Future address edits
// live in template overrides so a completed parent keeps its history. Both
// the recurring seeder and route generators use this reader. (scheduled_services has no
// plain address/city/state/zip columns — the seeder's legacy names there
// are inert; these are the live stamp columns from the property-linkage
// migration, plus lat/lng.)
function recurringServiceAddress(source) {
  if (!source) return {};
  let overrides = source.recurring_template_overrides;
  if (typeof overrides === 'string') {
    try { overrides = JSON.parse(overrides); } catch { overrides = null; }
  }
  const address = { ...source, ...overrides?.appointment_address };
  return Object.fromEntries([
    'property_id', 'service_address_line1', 'service_address_line2',
    'service_address_city', 'service_address_state', 'service_address_zip',
    'lat', 'lng', 'zone',
  ].filter((field) => address[field] !== undefined).map((field) => [field, address[field]]));
}

function copyStampedServiceAddressFields(target, source, cols) {
  if (!target || !source || !cols) return;
  for (const [field, value] of Object.entries(recurringServiceAddress(source))) {
    if (cols[field]) target[field] = value;
  }
}

// Provenance for restackStoredVisitFinancials (admin-schedule.js): marks a
// row as priced under the canonical discount-stack engine
// (GATE_DISCOUNT_STACKING) and freezes the catalog caps it priced against,
// in `scheduled_services.pricing_provenance` (nullable jsonb, migration
// 20260921000002 — GitHub Codex round 1 on #4642, PRRT_kwDOR3YQi86kllyE:
// the ORIGINAL design reused a `metadata` column that does not exist on
// this table — the initial schema and every migration were searched and
// none defines one — so every stamp silently no-opped in production and
// every add-on-only extension kept replaying frozen dollars).
//
// A stored row's null primary_line_price is normally ambiguous: it could
// mean "no primary at all" (an add-on-only or re-service/callback booking
// — safe to restack around a $0 primary) or "a legacy/unstructured total"
// or "the anchored-split marker" (both need calculateStoredVisitFinancials's
// own reconstruction, which a restack starting the primary from gross:0
// cannot replicate — see restackStoredVisitFinancials's own history,
// rounds 8 and 10). Every row THIS SLICE prices while the gate is live —
// creation (the parent, every seeded child/booster) and every extension
// write — carries this marker, so a later restack of an add-on-only
// booking's own extension can tell "I priced this myself, null really
// means zero" apart from a legacy row it never touched (Codex pre-push
// audit P0, round 13: an add-on-only booking with a null primary restacked
// correctly at CREATION — the seeded occurrence read $56 — but its own
// EXTENSION replayed frozen dollars and read $54, because
// restackStoredVisitFinancials could not yet tell the two apart).
//
// `caps` (GitHub Codex round 1, PRRT_kwDOR3YQi86kllyD): a percentage
// discount's cap is never persisted on the row itself — only the catalog's
// `max_discount_dollars`, read live via loadDiscountCapsById — so a marked
// row also freezes the LINE cap and every ADD-ON cap it priced against
// (`{ line, addons: { [discount_id]: cap|null } }`) here. A later
// PUT /api/admin/discounts/:id cap edit on that catalog row must never
// reprice an already-contracted recurring visit: restackStoredVisitFinancials
// restacks a marked row from THIS frozen snapshot, never the live catalog
// value (see resolveStoredDiscountCaps, below).
const PRICING_REGIME_COLUMN = 'pricing_provenance';
// The marker value and its reader live in shared/pricing-regime-marker.cjs
// so the Edit appointment modal reads a marked row with the SAME code
// (GitHub Codex round 26 on #4657, SchedulePage.jsx:3942).
const {
  PRICING_REGIME_VALUE, parsePricingProvenanceValue, isCanonicallyMarkedProvenance,
} = require('../../../shared/pricing-regime-marker.cjs');
const PRICING_ENGINE_VERSION = 1;

function parsePricingProvenance(row) {
  return parsePricingProvenanceValue(row?.[PRICING_REGIME_COLUMN]);
}

function termiteBaitPctExcludedOnStoredRow(row) {
  return parsePricingProvenance(row)?.termite_bait_pct_excluded === true;
}

// Preserve or stamp termite_bait_pct_excluded on scheduled_services.pricing_provenance
// without disturbing pricing_regime / engine_version / caps. New bookings (2026-11-28+)
// stamp true so stored replays & recurring extensions keep Termite Bait out of %
// appointment discounts; unstamped pre-2026-11-28 stored rows keep their sold % discount.
function stampTermiteBaitPctExclusion(target, cols, excluded = true) {
  if (!target || !cols?.[PRICING_REGIME_COLUMN]) return;
  const existing = parsePricingProvenanceValue(target[PRICING_REGIME_COLUMN]);
  if (excluded === true) {
    target[PRICING_REGIME_COLUMN] = { ...(existing || {}), termite_bait_pct_excluded: true };
    return;
  }
  if (!existing || !('termite_bait_pct_excluded' in existing)) return;
  const { termite_bait_pct_excluded: _drop, ...rest } = existing;
  target[PRICING_REGIME_COLUMN] = Object.keys(rest).length ? rest : null;
}

function copyTermiteBaitPctExclusion(target, source, cols) {
  if (termiteBaitPctExcludedOnStoredRow(source)) stampTermiteBaitPctExclusion(target, cols, true);
}

function stampPricingRegimeMarker(target, cols, caps = null) {
  if (!target || !cols?.[PRICING_REGIME_COLUMN]) return;
  const existing = parsePricingProvenanceValue(target[PRICING_REGIME_COLUMN]);
  target[PRICING_REGIME_COLUMN] = {
    pricing_regime: PRICING_REGIME_VALUE,
    engine_version: PRICING_ENGINE_VERSION,
    caps: caps && typeof caps === 'object'
      ? { line: caps.line ?? null, addons: { ...(caps.addons || {}) } }
      : { line: null, addons: {} },
    ...(existing?.termite_bait_pct_excluded === true ? { termite_bait_pct_excluded: true } : {}),
  };
}

function hasPricingRegimeMarker(row) {
  return isCanonicallyMarkedProvenance(row?.[PRICING_REGIME_COLUMN]);
}

// GitHub Codex round 3 on #4642 (PRRT_kwDOR3YQi86kmS5J, P0): `caps` is
// readable WHETHER OR NOT `pricing_regime` is set — a legacy root's null
// primary_line_price is ambiguous (it could be a genuinely-priced $0, or
// it could need calculateStoredVisitFinancials's own reconstruction from
// an unstructured estimated_price), and freezeLegacySeriesRootCaps
// (admin-schedule.js) must be able to freeze that root's catalog caps
// WITHOUT resolving that ambiguity — stamping the full pricing_regime
// marker alongside the caps made hasPricingRegimeMarker true for a row
// this slice never actually priced, so restackStoredVisitFinancials
// treated its null primary as a real, computed $0 and a due add-on
// silently overwrote the legacy reconstructed total (Codex's repro: a
// stored $120 total containing a $20 add-on became $20). `caps` and
// `pricing_regime` are independent facts about the SAME row from here on:
// a caps-only stamp (stampFrozenCapsOnly, below) never flips
// hasPricingRegimeMarker; a full canonical stamp (stampPricingRegimeMarker)
// always carries both.
function frozenCapsFromRow(row) {
  const prov = parsePricingProvenance(row);
  return prov && prov.caps && typeof prov.caps === 'object' && !Array.isArray(prov.caps)
    ? prov.caps
    : null;
}

// Freezes ONLY the caps snapshot — no pricing_regime, no engine_version —
// so hasPricingRegimeMarker stays false and restackStoredVisitFinancials's
// null-primary legacy deferral is untouched. For a legacy series root
// whose own pricing was never canonically computed (freezeLegacySeriesRootCaps,
// admin-schedule.js): the row still gets to keep a stable, catalog-drift-
// proof cap for whenever IT does restack (a non-null primary_line_price),
// without asserting a canonical-pricing fact that isn't true.
function stampFrozenCapsOnly(target, cols, caps) {
  if (!target || !cols?.[PRICING_REGIME_COLUMN]) return;
  const existing = parsePricingProvenanceValue(target[PRICING_REGIME_COLUMN]);
  target[PRICING_REGIME_COLUMN] = {
    caps: caps && typeof caps === 'object'
      ? { line: caps.line ?? null, addons: { ...(caps.addons || {}) } }
      : { line: null, addons: {} },
    ...(existing?.termite_bait_pct_excluded === true ? { termite_bait_pct_excluded: true } : {}),
  };
}

// resolveSeriesExtensionPriceTemplate's anchored-split clear (admin-schedule.js)
// spreads the parent's own provenance onto its template unchanged, so a
// series that priced its PARENT under the canonical engine would otherwise
// carry the marker (and its frozen caps) straight onto the marker-total
// template too — exactly the one case the marker must NOT cover (the
// template's own primary_line_price is cleared to null there for a
// DIFFERENT reason: the marker total already folds the primary's implied
// share in, not because there genuinely is no primary). Called from that
// same clearing branch so the two stay in lockstep.
function clearPricingRegimeMarker(target) {
  if (!target || target[PRICING_REGIME_COLUMN] == null) return;
  const existing = parsePricingProvenanceValue(target[PRICING_REGIME_COLUMN]);
  target[PRICING_REGIME_COLUMN] = existing?.termite_bait_pct_excluded === true
    ? { termite_bait_pct_excluded: true }
    : null;
}

// Resolves the caps ONE stored restack must use (GitHub Codex round 1,
// PRRT_kwDOR3YQi86kllyD): a row carrying the pricing-regime marker restacks
// from its OWN frozen snapshot, ignoring a live catalog cap for any
// discount id it already froze — a later catalog edit must not reprice a
// contracted recurring visit. A discount id the row has never frozen
// before (a newly-added add-on discount this occurrence is seeing for the
// first time) still reads live and joins the returned snapshot, so the
// row's NEXT stamp freezes it too. An unmarked (legacy, or gate-was-off-
// at-creation) row has nothing to freeze from yet: every cap reads live,
// exactly as before this fix, and becomes that row's own first frozen
// snapshot once it is stamped. `liveDiscountCaps` is loadDiscountCapsById's
// `Map<discountId, cap|null>` (or null/undefined when the gate is off, or
// nothing was fetched).
function resolveStoredDiscountCaps(parent, liveDiscountCaps) {
  // Deliberately NOT gated on hasPricingRegimeMarker (round 3 fix, above):
  // a caps-only-frozen legacy root has real frozen caps to honor even
  // though it is not canonically-priced.
  const frozen = frozenCapsFromRow(parent);
  const addons = { ...(frozen?.addons || {}) };
  if (liveDiscountCaps) {
    // GitHub Codex round 2 on #4642 (PRRT_kwDOR3YQi86kl-X3): an EARLIER
    // version of this loop skipped any discount id equal to
    // parent.line_discount_id, reasoning the line's own cap already lives
    // in `caps.line` and shouldn't be duplicated into `caps.addons`. That
    // skip was wrong the moment the SAME catalog discount is reused on
    // BOTH the primary line and an add-on (a real, supported shape —
    // liveDiscountCaps has only ONE entry for that shared id either way):
    // it silently dropped the add-on's own cap entry too, so addonCap()
    // read it as uncapped and froze that wrong (uncapped) value into the
    // very first gate-on extension's snapshot. Each slot's cap is kept
    // independently, keyed only by discount id — never deduped against
    // the line's own id — even though this means a genuinely line-only id
    // also lands (harmlessly, unread) in `addons`.
    for (const [discountId, cap] of liveDiscountCaps) {
      if (!(discountId in addons)) addons[discountId] = cap ?? null;
    }
  }
  const liveLineCap = (discountId) => (
    liveDiscountCaps && discountId != null ? (liveDiscountCaps.get(discountId) ?? null) : null
  );
  const currentLineId = parent?.line_discount_id ?? null;
  // GitHub Codex round 4 on #4642 (PRRT_kwDOR3YQi86kmS5J follow-up /
  // PUT :id/update-details fix): the LINE slot's frozen cap is now keyed
  // to the discount id it was frozen FOR — { id, cap }, not a bare
  // number — closing the gap the round-2 addons-side fix already closed
  // for add-ons (keyed by discount_id, the object's own key). Without
  // this, an edit that swapped the appointment's/row's line_discount_id
  // to a DIFFERENT discount (without clearing pricing_provenance) would
  // have applied the OLD discount's frozen cap ceiling to whatever the
  // NEW discount id resolves to — a wrong ceiling silently misapplied.
  // A frozen line entry only counts when its own id still matches the
  // row's CURRENT line_discount_id; any mismatch (a changed discount, or
  // a legacy bare-number entry written before this shape existed) reads
  // live instead — never trusts a cap frozen for a different discount.
  const frozenLineMatches = frozen?.line && typeof frozen.line === 'object' && !Array.isArray(frozen.line)
    && frozen.line.id === currentLineId;
  const lineCap = frozenLineMatches ? (frozen.line.cap ?? null) : liveLineCap(currentLineId);
  return {
    lineCap,
    addonCap: (discountId) => (discountId != null && discountId in addons ? addons[discountId] : null),
    snapshot: { line: { id: currentLineId, cap: lineCap }, addons },
  };
}

// GitHub Codex round 16 P1 (#4657, :10128): resolveStoredDiscountCaps
// merges a row's frozen caps.addons forward on EVERY restack but never
// prunes an entry whose discount id is no longer in play on any current
// line — so removing (or replacing) an add-on's catalog-backed discount
// left that id's stale frozen cap sitting in the snapshot forever. A
// LATER save that freshly re-picks the SAME preset resolves the live
// (possibly since-changed) catalog cap for that pick, but the canonical
// restack's own merge (frozen wins) then overwrote it right back with the
// stale frozen figure — silently saving the wrong discount. Callers that
// mutate a row's line/add-on discounts (today: the PUT /:id/update-details
// path, via resolveUpdateDetailsAddonFinancials) call this BEFORE handing
// the row's pricing_provenance.caps to resolveStoredDiscountCaps, so the
// merge never sees an obsolete id to resurrect.
//
// Pure: `frozen` is a caps object shaped like frozenCapsFromRow's return
// (`{ line, addons }`) or null/undefined (tolerated, returned as-is).
// `liveAddonIds` is every add-on line's CURRENT discount id after this
// save (any iterable; null/undefined entries ignored). `lineDiscountId` is
// the primary line's CURRENT line_discount_id after this save. An id kept
// on ANY current line — including the still-shared-with-the-primary-line
// case resolveStoredDiscountCaps' own comment documents as supported — is
// left untouched; only an id absent from every current line is dropped.
//
// GitHub Codex round 24 (#4657, :2973) asked this helper to ALSO drop an
// id that was not live on any add-on row BEFORE the save (an add-on
// switched straight from A to a historical B). Tried and reverted in that
// round: it breaks the owner-ruled contract pinned by :13285 in
// admin-schedule-discount-provenance-fields.test.js — a fresh pick of an
// id this row froze (a brand-new line included) takes the FROZEN cap; the
// only thing that forgets a frozen cap is the id leaving every current
// line. That carve-out is Adam's ruling, not a code change here.
function pruneObsoleteFrozenAddonCaps(frozen, liveAddonIds, lineDiscountId) {
  const addons = frozen?.addons && typeof frozen.addons === 'object' && !Array.isArray(frozen.addons)
    ? frozen.addons
    : null;
  if (!addons) return frozen ?? null;
  const keepIds = new Set();
  for (const id of (liveAddonIds || [])) {
    if (id != null) keepIds.add(String(id));
  }
  if (lineDiscountId != null) keepIds.add(String(lineDiscountId));
  const prunedAddons = {};
  let changed = false;
  for (const [id, cap] of Object.entries(addons)) {
    if (keepIds.has(String(id))) {
      prunedAddons[id] = cap;
    } else {
      changed = true;
    }
  }
  if (!changed) return frozen;
  return { ...frozen, addons: prunedAddons };
}

// A NEW booking row's primary-line discount, stamped from
// buildAppointmentPricing's own result. The Schedule create
// (admin-schedule POST /) and the Intelligence Bar's create_appointment
// write the same columns through here (owner 2026-09-27: the Intelligence
// Bar books like the Schedule screen).
function stampPrimaryLineDiscount(target, pricing, cols) {
  const discount = pricing?.primaryDiscount;
  if (!target || !discount) return;
  if (cols.line_discount_id && discount.discountId) target.line_discount_id = discount.discountId;
  if (cols.line_discount_name && discount.discountName) target.line_discount_name = String(discount.discountName).slice(0, 200);
  if (cols.line_discount_type && discount.discountType) target.line_discount_type = String(discount.discountType).slice(0, 30);
  if (cols.line_discount_amount && discount.discountAmount != null) target.line_discount_amount = Number(discount.discountAmount);
  if (cols.line_discount_dollars && discount.discountDollars != null) target.line_discount_dollars = Number(discount.discountDollars);
}

// The caps a CREATE-time booking priced against (GitHub Codex round 1,
// PRRT_kwDOR3YQi86kllyD): pricing.primaryDiscount / pricing.addonLines[i]
// .discount already carry the catalog's max_discount_dollars, resolved
// live once per request by resolveLineDiscount — the SAME set every
// seeded child/booster in this request shares (a due-add-on subset never
// changes which catalog cap a given discount_id maps to), so one snapshot
// built here is reused across the parent + every child/booster's own
// stampPricingRegimeMarker call, matching resolveStoredDiscountCaps'
// { line, addons } shape exactly.
function capsSnapshotFromPricing(pricing) {
  const addons = {};
  for (const line of pricing?.addonLines || []) {
    if (line.discount?.discountId != null) addons[line.discount.discountId] = line.discount.maxDiscountDollars ?? null;
  }
  // Round 4: the line slot is keyed to its own discount id (matching
  // resolveStoredDiscountCaps' { id, cap } shape) — see that function's
  // own comment for why a bare cap number is no longer trustworthy.
  return {
    line: { id: pricing?.primaryDiscount?.discountId ?? null, cap: pricing?.primaryDiscount?.maxDiscountDollars ?? null },
    addons,
  };
}

module.exports = {
  stampPrimaryLineDiscount,
  capsSnapshotFromPricing,
  applyDiscount,
  copyLineDiscountFields,
  copyAppointmentDiscountFields,
  copyBillToFields,
  copyStampedServiceAddressFields,
  recurringServiceAddress,
  typedDiscountSlot,
  restackOccurrenceDiscounts,
  stampPricingRegimeMarker,
  stampFrozenCapsOnly,
  termiteBaitPctExcludedOnStoredRow,
  stampTermiteBaitPctExclusion,
  copyTermiteBaitPctExclusion,
  hasPricingRegimeMarker,
  clearPricingRegimeMarker,
  frozenCapsFromRow,
  resolveStoredDiscountCaps,
  pruneObsoleteFrozenAddonCaps,
};
