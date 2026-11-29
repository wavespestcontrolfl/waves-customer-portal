import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { quoteRequiredReasonText } from '../../lib/quoteDisplay';
import { applyCommercialExteriorScope, glassCopyActive, glassRowInclusions, glassServiceSlug, glassTierDisplay, treeShrubPalmBulletText, withTreeShrubPalmBullet } from '../../lib/estimate-glass-copy';
import { copyAllowedInScope, serviceGuaranteeScope } from '@estimate-copy-claims';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { fmtMoney, fmtMoneySigned } from '../../lib/money';
import { mistingRefillLine } from '../../lib/mistingPlanText';
import { W, PRICE_FONT, waveGuardChipStyle } from './tokens';

/**
 * Primary price display. Pest frequencies bill by the selected cadence;
 * service-tier programs can keep a monthly bill while showing visit cadence.
 */

const SERVICE_INCLUSIONS = {
  pest_control: [
    'Exterior perimeter protection around entry-prone areas',
    'Interior treatment on the first visit, then whenever you ask',
    'Free re-service between recurring visits',
  ],
  lawn_care: [
    'Seasonal turf treatments matched to the lawn program',
    'Weed, fungus, chinch, and turf-stress observations',
    'Treatment notes carried forward for future visits',
  ],
  mosquito: [
    'Targeted barrier application in mosquito resting zones',
    'Standing-water and breeding-pressure observations',
    'Weather-aware treatment timing',
  ],
  // The misting SYSTEM plan (owner 2026-10-30, item C): its own service, never the barrier list above.
  mosquito_misting: [
    'Every month, we check the tank, the timer, the tubing and the spray from each nozzle.',
    'Every third visit, we clean every nozzle and replace the filter.',
    'Only Waves technicians refill the tank, and the cabinet stays locked.',
  ],
  tree_shrub: [
    'Ornamental inspection during service visits',
    'Targeted insect, mite, and disease observations',
    'Seasonal plant-health treatment support',
  ],
  termite_bait: [
    'Termite bait station monitoring',
    'Activity documentation when stations are checked',
    'Annual termite inspection support',
  ],
  palm_injection: [
    'Palm health and canopy observations',
    'Nutrition and pest-pressure support by palm count',
    'Future visit notes for visible decline or recovery',
  ],
  rodent_bait: [
    'Exterior bait station monitoring',
    'Rodent activity documentation',
    'Entry-point observations when visible',
  ],
  foam_recurring: [
    'Targeted drill-and-foam treatment at active termite points',
    'Recurring coverage at your selected service cadence',
    'Treatment notes carried forward for each visit',
  ],
};


// Row-level WaveGuard tags mirror the server's canonical tier membership
// (discount-engine serviceCountsTowardWaveGuardTier over
// WAVEGUARD.qualifyingServices) — palm lines never tag (outside the
// WaveGuard plan). Rodent bait joined the plan 2026-08-29 (codex #3591 r9
// P2): its row tags ONLY when the server marked it tier-discounted
// (waveGuardDiscountEligible — recurringServiceReceivesTierDiscount), so a
// pinned legacy replay or a bare pre-realignment row (priced with no %)
// never wears a tier it does not receive.
const ROW_TIER_TAG_SERVICES = new Set(['pest_control', 'lawn_care', 'tree_shrub', 'termite_bait', 'mosquito', 'rodent_bait']);
function rowWearsTierTag(row = {}) {
  const key = serviceKey(row);
  if (!ROW_TIER_TAG_SERVICES.has(key)) return false;
  if (key === 'rodent_bait') return row.waveGuardDiscountEligible === true;
  return true;
}

function normalizedTier(value) {
  const raw = String(value || '').replace(/^WaveGuard\s+/i, '');
  return ['Bronze', 'Silver', 'Gold', 'Platinum'].find((tier) => tier.toLowerCase() === raw.toLowerCase()) || raw;
}

function serviceKey(row = {}) {
  const raw = String(row.service || row.key || row.label || '').toLowerCase();
  // The misting system plan carries 'mosquito' in its key and label but is not the barrier program. Same rule as the server's
  // isMistingSystemIdentity: the exact key shape, or "misting system" / "misting service plan"; bare "mosquito misting" is barrier.
  if (/^\s*mosquito_misting(?:_[a-z0-9_]+)?\s*$|\bmisting[\s_-]+(?:systems?|service[\s_-]+plans?)\b/.test(raw)) return 'mosquito_misting';
  if (raw.includes('lawn')) return 'lawn_care';
  if (raw.includes('mosquito')) return 'mosquito';
  if (raw.includes('tree') || raw.includes('shrub')) return 'tree_shrub';
  if (raw.includes('foam')) return 'foam_recurring';
  if (raw.includes('termite')) return 'termite_bait';
  if (raw.includes('palm')) return 'palm_injection';
  if (raw.includes('rodent') || raw.includes('bait station')) return 'rodent_bait';
  return 'pest_control';
}

function serviceInclusions(row = {}) {
  return SERVICE_INCLUSIONS[serviceKey(row)] || SERVICE_INCLUSIONS.pest_control;
}

function billingKeyForFrequency(frequency = {}) {
  return frequency.billingFrequencyKey || frequency.key;
}

function isSeparateServiceCadence(frequency = {}) {
  return !!frequency.billingFrequencyKey
    && frequency.billingFrequencyKey !== frequency.key
    && !!frequency.label;
}

// The standalone guarantee line is retired (owner 2026-07-24): the approve
// CTA's micro line is the one sanctioned plan-level guarantee claim.
const DEFAULT_WORDING = {
  dayLine: "That's just {amount}/day for complete home protection.",
};

// The glass day-lines (wording.dayLineByKey) anchor on concrete cheap items
// ("less than a gas-station drink"), which becomes a false claim at high
// per-day prices. Above this cap the comparison overlay is skipped and the
// section's own service-specific dayLine (server wording) renders instead —
// lawn stays lawn copy, never the pest-flavored module default. Conservative
// on purpose: the comparison is a nice-to-have, a false claim is not.
const DAY_LINE_COMPARISON_MAX = 4;

// Pre-discount anchor for a frequency entry, expressed in the displayed
// billing period. Pest entries carry a per-visit anchor (pest bills one visit
// per interval, so per-visit == per-interval); non-pest entries (own-cadence
// ladders and mirrored bundle rows) never get perVisit — they carry
// monthlyBase, the pre-WaveGuard-discount monthly, so the anchor derives from
// it. Without this fallback a tier-discounted lawn/tree/mosquito/termite
// section shows its member price with no evidence a discount was applied.
function anchorPeriodPrice(frequency = {}, intervalMonths = 1) {
  const perVisit = Number(frequency.perVisit || 0);
  if (perVisit > 0) return perVisit;
  const monthlyBase = Number(frequency.monthlyBase || 0);
  if (!(monthlyBase > 0)) return 0;
  return Math.round(monthlyBase * intervalMonths * 100) / 100;
}

// A frequency whose entry carries a manualDiscount has its `monthly` already
// net of that discount (lawn/tree/mosquito single-service ladders subtract it;
// shapeFromV1 bundle totals do too), and the card renders the manual discount
// as its own labeled row. Subtract the manual slice from the anchor-vs-billed
// gap so a promo is never double-reported or mislabeled as WaveGuard savings.
function manualDiscountPerInterval(frequency = {}, intervalMonths = 1) {
  const md = frequency.manualDiscount;
  if (!md || !(Number(md.amount) > 0)) return 0;
  const recurringAnnual = Number(md.recurringAmount ?? md.amount);
  if (!(recurringAnnual > 0)) return 0;
  return Math.round((recurringAnnual / 12) * intervalMonths * 100) / 100;
}

// Inclusion list for a treatment row. Under glass the pest offer stack is
// an accordion, collapsed by default behind "See everything included (N)"
// (approved blueprint behavior) — the full seven bullets are a wall on
// first paint; the count is the hook.
export function RowInclusions({ items, collapsible = false }) {
  const [open, setOpen] = useState(false);
  // Browser print keeps whatever is on screen: expand before the print
  // dialog so a collapsed list does not drop the inclusions from the printed
  // estimate (codex #3823 r5 P2; same flushSync pattern as LawnProgramCalendar).
  useEffect(() => {
    if (!collapsible) return undefined;
    const onBeforePrint = () => flushSync(() => setOpen(true));
    window.addEventListener('beforeprint', onBeforePrint);
    return () => window.removeEventListener('beforeprint', onBeforePrint);
  }, [collapsible]);
  const list = (
    <ul style={{ listStyle: 'none', margin: '12px 0 0', padding: '12px 0 0', borderTop: `1px solid ${W.offWhite}`, display: 'grid', gap: 8 }}>
      {items.map((item) => (
        <li key={item} style={{ position: 'relative', paddingLeft: 20, color: W.textBody, fontSize: 14, fontWeight: 600, lineHeight: 1.35 }}>
          <span style={{ position: 'absolute', left: 0, top: 7, width: 6, height: 6, borderRadius: 999, background: W.blueDeeper }} />
          {item}
        </li>
      ))}
    </ul>
  );
  if (!collapsible) return list;
  return (
    <>
      <button
        type="button"
        className="gc-svc-hint"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? 'Hide details ▴' : `See everything included (${items.length}) ▾`}
      </button>
      {open ? list : null}
    </>
  );
}

// Applications per year for a frequency, only when unambiguous: the entry's own
// count, else the single visit-bearing treatment row's, else (with no rows at
// all) the cadence key's. Several rows of differing counts resolve to null
// rather than advertising one number for all of them. Shared by the card's
// cadence line and the monthly-average line.
export function perApplicationVisitsForFrequency(frequency) {
  if (!frequency) return null;
  const CADENCE_VISITS = { quarterly: 4, bi_monthly: 6, monthly: 12 };
  const treatmentVisitRows = Array.isArray(frequency.perServiceTreatments)
    ? frequency.perServiceTreatments.filter((row) => Number(row?.visitsPerYear) > 0)
    : [];
  return Number(frequency.visitsPerYear) > 0
    ? Number(frequency.visitsPerYear)
    : (treatmentVisitRows.length === 1
      ? Number(treatmentVisitRows[0].visitsPerYear)
      : (treatmentVisitRows.length === 0 ? (CADENCE_VISITS[frequency.key] || null) : null));
}

// True when a card that leads with a per-application price still CHARGES a flat
// monthly (legacy monthly-billed rows with no billedPerApplication flag whose
// monthly differs from the per-application figure). Such a card shows "Billed
// $X/mo" and must never also say "you pay after each application".
export function perApplicationBilledMonthly(frequency, perAppNet) {
  if (!frequency || perAppNet == null) return false;
  const billingKey = billingKeyForFrequency(frequency);
  const intervalMonths = billingKey === 'quarterly' ? 3 : billingKey === 'bi_monthly' ? 2 : 1;
  if (frequency.quoteRequired === true || frequency.monthly == null) return false;
  const cadencePrice = Math.round(Number(frequency.monthly) * intervalMonths * 100) / 100;
  return intervalMonths === 1
    && !frequency.billedPerApplication
    && Math.abs(cadencePrice - perAppNet) >= 0.05;
}

// Pure per-application derivation shared with the sticky book bar so the bar
// quotes exactly the figure this card leads with. Returns the net
// per-application price, or null when no single unambiguous one exists (the
// caller falls back to its cadence total). Callers gate quoteRequired /
// low-confidence themselves — this mirrors only the row/visit resolution.
// Server mirror (the plan-start mint and page reader): displayedPerApplication
// in server/services/estimate-pricing-bundle-utils.js. Change both together.
export function perApplicationNetForFrequency(frequency) {
  if (!frequency) return null;
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const rows = Array.isArray(frequency.perServiceTreatments)
    ? frequency.perServiceTreatments
      .map((row) => ({
        displayPrice: Number(row.displayPrice ?? row.perTreatment),
        monthlyPrice: Number(row.monthly),
        visitsPerYear: Number(row.visitsPerYear),
      }))
      .filter((row) => (Number.isFinite(row.displayPrice) && row.displayPrice > 0)
        || (Number.isFinite(row.monthlyPrice) && row.monthlyPrice > 0))
    : [];
  if (rows.length === 1) {
    return rows[0].displayPrice > 0 && rows[0].visitsPerYear > 0 ? round2(rows[0].displayPrice) : null;
  }
  if (rows.length > 1) return null;
  const CADENCE_VISITS = { quarterly: 4, bi_monthly: 6, monthly: 12 };
  const visitRows = Array.isArray(frequency.perServiceTreatments)
    ? frequency.perServiceTreatments.filter((row) => Number(row?.visitsPerYear) > 0)
    : [];
  const visits = Number(frequency.visitsPerYear) > 0
    ? Number(frequency.visitsPerYear)
    : (visitRows.length === 1
      ? Number(visitRows[0].visitsPerYear)
      : (visitRows.length === 0 ? (CADENCE_VISITS[frequency.key] || null) : null));
  const pt = Number(frequency.perTreatment);
  return pt > 0 && Number.isFinite(visits) && visits > 0 ? round2(pt) : null;
}

// suppressCombinedTotal — the multi-service bundle card's escape from the
// no-combined-plan-totals rule ("per month" audit 2026-08-01): a legacy
// bundle can itemize only ONE member service as a treatment row, so a
// per-application HEADLINE would understate the plan — but the combined
// "$X/mo" it showed instead was a plan total the estimate surface must not
// carry. With the flag the headline names the billing unit and the itemized
// rows below carry the actual per-application prices.
function MinimumPerApplicationNote({ amount }) {
  if (!(amount > 0)) return null;
  const shown = Number.isInteger(amount) ? `$${amount}` : fmtMoney(amount);
  return (
    <div data-testid="minimum-after-discount-note" style={{ fontSize: 13, color: CUSTOMER_SURFACE.muted, marginTop: 6 }}>
      {`${shown}/application minimum applies`}
    </div>
  );
}

// The per-application minimum that set this price (new quotes only; the server stamps it). Customer copy says "application".
function lawnMinimumPerApplication(frequency, treatmentRows, perAppNet, quoteRequired, suppressCombinedTotal) {
  if (perAppNet == null || quoteRequired || suppressCombinedTotal) return 0;
  const row = treatmentRows.length === 1 ? treatmentRows[0] : null;
  const source = frequency?.minimumAfterDiscountApplied ? frequency : (row?.minimumAfterDiscountApplied ? row : null);
  const amount = Number(source?.minimumAfterDiscountPerVisit);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

export default function PriceCard({ frequency, waveGuardTier, waveGuardDiscountPct = null, memberPerApplicationSavings = null, wording = DEFAULT_WORDING, showSavings = true, glassSetupBullet = false, preferPerApplicationPrice = false, perApplicationNoun = 'application', showTierBadge = true, suppressCombinedTotal = false, measuredBasis = null, onMeasurementChallenge = null, commercialInteriorSelected = null, noGuarantee = false, guaranteeScope: guaranteeScopeProp = null, monthlyAverageLine = null, monthlyAverageContext = null, refill = null }) {
  // The estimate's guarantee scope; older callers pass the noGuarantee boolean.
  const inclusionScope = guaranteeScopeProp || (noGuarantee ? 'none' : 'all');
  if (!frequency) return null;

  // Glass copy pack (PR B): tier display + pest inclusion swaps
  // live here because they're card-internal content the parent never
  // threads through props.
  const glass = glassCopyActive();
  const monthly = frequency.monthly;
  const annual = frequency.annual;
  const quoteRequired = frequency.quoteRequired === true;
  const quoteReason = quoteRequired ? quoteRequiredReasonText(frequency) : '';
  const billingKey = billingKeyForFrequency(frequency);
  const intervalMonths = billingKey === 'quarterly' ? 3 : billingKey === 'bi_monthly' ? 2 : 1;
  const periodLabel = wording?.periodLabelByKey?.[billingKey]
    || (billingKey === 'quarterly' ? '/quarter' : billingKey === 'bi_monthly' ? '/bi-monthly' : '/mo');
  const cadencePrice = quoteRequired || monthly == null ? null : Math.round(Number(monthly) * intervalMonths * 100) / 100;
  const anchorPrice = anchorPeriodPrice(frequency, intervalMonths);
  // cadencePrice round-trips through the rounded monthly figure (e.g. a $94
  // quarterly visit → $31.33/mo → $93.99/quarter), so a 0%-discount tier
  // (WaveGuard Bronze) can land a phantom cent or two under the per-visit
  // anchor. Anything below this threshold is rounding noise, not a member
  // discount — show no anchor strike-through for it.
  const SAVINGS_ROUNDING_NOISE = 0.05;
  const rawSavings = cadencePrice != null && anchorPrice > cadencePrice
    ? Math.round((anchorPrice - cadencePrice - manualDiscountPerInterval(frequency, intervalMonths)) * 100) / 100
    : 0;
  const savings = rawSavings >= SAVINGS_ROUNDING_NOISE ? rawSavings : 0;
  // True daily rate: annual cost / 365 (monthly * 12 / 365).
  // No day-rate on a suppressed-total (bundle) card: it derives from the
  // hidden combined monthly, so it would re-expose the plan total in a
  // different unit (codex #3128 r1).
  const dayPrice = quoteRequired || suppressCombinedTotal || monthly == null ? null : Math.round((Number(monthly) * 12 / 365) * 100) / 100;
  // Applications-per-year count — only when unambiguous. Feeds the anchor
  // math below; the count itself renders only in the per-row sub-label
  // (owner 2026-07-23: no "N applications per year included" headline line).
  const CADENCE_VISITS = { quarterly: 4, bi_monthly: 6, monthly: 12 };
  const treatmentVisitRows = Array.isArray(frequency.perServiceTreatments)
    ? frequency.perServiceTreatments.filter((row) => Number(row?.visitsPerYear) > 0)
    : [];
  // The cadence-key fallback only applies when there are NO per-service
  // treatment rows: an unsplit combined frequency with several rows of
  // differing counts must not advertise one number for all of them.
  const visitsPerYear = Number(frequency.visitsPerYear) > 0
    ? Number(frequency.visitsPerYear)
    : (treatmentVisitRows.length === 1
      ? Number(treatmentVisitRows[0].visitsPerYear)
      : (treatmentVisitRows.length === 0 ? (CADENCE_VISITS[frequency.key] || null) : null));
  // A narrow low-confidence commercial line prices as a ±pct RANGE tied to the
  // displayed cadence price ("$X–$Y/mo, confirmed on site"). The server flags the
  // frequency with lowConfidenceRangePct; the WIDE case is already quote-required
  // upstream (site-confirmation), so this only fires for the self-serve narrow band.
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const lowConfidenceRangePct = quoteRequired ? 0 : Number(frequency.lowConfidenceRangePct) || 0;
  // Band only the LOW-confidence SHARE of the price. fraction is 1 for a single
  // all-LOW commercial line and < 1 when the card mixes LOW + exact MEDIUM lines,
  // so a mixed card never overstates the range (e.g. LOW $400 + MED $500 → ±$80,
  // not ±$180). Defaults to 1 if the server didn't send a fraction.
  const rawFraction = Number(frequency.lowConfidenceFraction);
  const lowConfidenceFraction = Number.isFinite(rawFraction) && rawFraction > 0 ? Math.min(rawFraction, 1) : 1;
  const showLowConfidenceRange = lowConfidenceRangePct > 0 && cadencePrice != null && cadencePrice > 0;
  const monthlyBand = showLowConfidenceRange ? cadencePrice * lowConfidenceFraction * lowConfidenceRangePct : 0;
  const rangeLow = showLowConfidenceRange ? round2(cadencePrice - monthlyBand) : null;
  const rangeHigh = showLowConfidenceRange ? round2(cadencePrice + monthlyBand) : null;
  const annualBand = showLowConfidenceRange && annual ? Number(annual) * lowConfidenceFraction * lowConfidenceRangePct : 0;
  const annualRangeLow = showLowConfidenceRange && annual ? round2(Number(annual) - annualBand) : null;
  const annualRangeHigh = showLowConfidenceRange && annual ? round2(Number(annual) + annualBand) : null;
  const manualDiscount = frequency.manualDiscount && Number(frequency.manualDiscount.amount) > 0
    ? frequency.manualDiscount
    : null;
  // Only the recurring slice belongs on a per-interval recurring price card; the
  // one-time slice (recurringAmount vs amount) is shown with one-time services.
  const manualDiscountRecurringAnnual = manualDiscount
    ? Number(manualDiscount.recurringAmount ?? manualDiscount.amount)
    : 0;
  const manualDiscountInterval = manualDiscountRecurringAnnual > 0
    ? Math.round((manualDiscountRecurringAnnual / 12) * intervalMonths * 100) / 100
    : 0;
  // Per-application treatment rows expose EXACT per-visit prices, which would
  // contradict the "confirmed on site" range — so drop them while ranging.
  // Flat-monthly rows (termite bait monitoring) have no per-visit price but
  // carry a discounted monthly — keep them so a charged service is never an
  // invisible line item.
  const treatmentRows = !showLowConfidenceRange && Array.isArray(frequency.perServiceTreatments)
    ? frequency.perServiceTreatments
      .map((row) => ({
        ...row,
        displayPrice: Number(row.displayPrice ?? row.perTreatment),
        monthlyPrice: Number(row.monthly),
      }))
      .filter((row) => (Number.isFinite(row.displayPrice) && row.displayPrice > 0)
        || (Number.isFinite(row.monthlyPrice) && row.monthlyPrice > 0))
    : [];

  // Per-application headline (owner directive 2026-07-10): pest and mosquito
  // cards lead with the price per application, not the per-interval rate
  // ("$93.50 / application" instead of "$351.06/quarter"). Only when ONE
  // unambiguous net per-application price exists: the single visit-bearing
  // treatment row's net displayPrice, or — with no rows (split-section
  // entries) — the frequency's own net perTreatment. frequency.perTreatment
  // is skipped when rows are present because unsplit entries alias it to the
  // PRE-discount pest perVisit.
  const perAppNet = (!preferPerApplicationPrice || quoteRequired || showLowConfidenceRange)
    ? null
    : perApplicationNetForFrequency(frequency);
  const perAppAnchor = perAppNet != null
    ? (Number(frequency.perVisit) > 0
      ? round2(frequency.perVisit)
      : (Number(frequency.monthlyBase) > 0 && visitsPerYear > 0
        ? round2((Number(frequency.monthlyBase) * 12) / visitsPerYear)
        : 0))
    : 0;
  // Mirror of manualDiscountPerInterval for the per-application headline:
  // the net per-app figure already reflects a manual promo (the ladder
  // builders subtract it), and the promo renders as its own labeled row
  // below — subtract its per-application slice from the anchor gap so the
  // promo is never double-reported as anchor savings.
  const manualDiscountPerApplication = (() => {
    if (perAppNet == null) return 0;
    const md = frequency.manualDiscount;
    if (!md || !(Number(md.amount) > 0)) return 0;
    const recurringAnnual = Number(md.recurringAmount ?? md.amount);
    const visits = Number(visitsPerYear);
    if (!(recurringAnnual > 0) || !(visits > 0)) return 0;
    return round2(recurringAnnual / visits);
  })();
  const perAppSavingsRaw = perAppNet != null
    ? round2(perAppAnchor - perAppNet - manualDiscountPerApplication)
    : 0;
  const perAppSavings = perAppSavingsRaw >= SAVINGS_ROUNDING_NOISE ? perAppSavingsRaw : 0;
  // Legacy monthly-billed rows (no billedPerApplication flag: mosquito
  // seasonal spreads, pre-flag termite monitoring payloads) still CHARGE a
  // flat monthly on accept (estimate-public.js frequencyFromTreatmentRow) —
  // a bare per-application headline would misstate the charge (codex P1).
  // Flagged per-application rows bill exactly the headline: no note. The
  // phrasing drops the retired "spread across the year" framing (owner
  // 2026-07-23); the fact that the charge is monthly stays.
  const showBilledMonthlyNote = perAppNet != null && intervalMonths === 1
    && !frequency.billedPerApplication
    && cadencePrice != null && Math.abs(cadencePrice - perAppNet) >= SAVINGS_ROUNDING_NOISE;
  const monthlyAverageShown = !!monthlyAverageLine && perAppNet != null && !showBilledMonthlyNote;
  // Per-application cards show the muted applications-per-year count directly
  // under the price. Originally rowless split-section entries only (codex P2 —
  // no per-row sub-label to carry cadence); extended to glass single-row cards
  // (owner 2026-08-03: pest said "4 applications per year" under its price
  // while lawn's count hid inside the details box — the sections must read the
  // same). The count then drops from that row's sub-label below, mirroring the
  // existing single-row price dedup. Muted count only, no "included" phrasing;
  // the bold headline stays removed (owner 2026-07-23). Multi-row cards keep
  // per-row counts — there the split is the information (and visitsPerYear
  // resolves null for differing counts anyway).
  const isRowless = !Array.isArray(frequency.perServiceTreatments) || frequency.perServiceTreatments.length === 0;
  // Engine-backed split T&S card (buildPricingServices → frequencyFromTreatmentRow):
  // rowless by construction (no perServiceTreatments), so the row-level
  // palm bullet below never fires for it. It carries its palm count on the
  // frequency itself instead (server-side, lower risk than giving the split
  // card a synthetic row — see frequencyFromTreatmentRow). Only rendered
  // when rowless: a rows-based card already gets the bullet appended to its
  // row's own inclusion list.
  const rowlessPalmBullet = isRowless ? treeShrubPalmBulletText(frequency.palmCount) : null;
  const showCadenceLine = perAppNet != null
    && Number.isFinite(visitsPerYear) && visitsPerYear > 0
    && (isRowless || (glass && treatmentRows.length === 1));
  // Lawn minimum (owner 2026-11-28): when the per-application minimum is what set this price, say so beside it.
  const minimumPerApplication = lawnMinimumPerApplication(frequency, treatmentRows, perAppNet, quoteRequired, suppressCombinedTotal);

  // Savings stack (owner 2026-08-01): every discount that shapes this price,
  // itemized in the same unit as the price, directly beneath it — rather than
  // a struck-through anchor whose gap is never explained plus a separate
  // discount card elsewhere on the page. Reconciles by construction, since
  // perAppSavings is defined as anchor − net − manual slice:
  //     anchor − WaveGuard slice − manual slice = the headline net.
  // Recomputed from `frequency` on every render, so switching cadence restates
  // the whole stack against the newly selected per-application price.
  // The WaveGuard row needs a tier to name AND the tier's authoritative
  // discount pct to corroborate the amount (codex #3183 P1): perAppSavings is
  // only the residual anchor-to-net gap after the manual slice — preference
  // removals and floor adjustments shape it too, and labeling those dollars
  // "WaveGuard <tier> Discount" would misattribute them. When the residual
  // isn't the tier slice (±$0.06 rounding budget), the anchor keeps its
  // existing unlabeled strike-through rather than inventing a label.
  // Current-member estimates (owner 2026-08-04, same ruling as the discounts):
  // the membership snapshot's per-application saving for this service is the
  // rate ACTUALLY applied at save — margin-guard caps included — so it can
  // corroborate a residual the plan-level tier pct can't (a capped rate is
  // below the tier pct, and the snapshot's whole-% discountPct rounds too
  // coarsely to reconcile against dollars). Amount-match within the same
  // rounding budget; a cadence switch away from the saved selection changes
  // the anchor and simply falls back to the unlabeled strike-through.
  const memberSavingsConfirmed = Number(memberPerApplicationSavings) > 0
    && perAppSavings > 0
    && Math.abs(perAppSavings - round2(Number(memberPerApplicationSavings))) <= 0.06;
  const waveGuardRowConfirmed = waveGuardTier
    && ((Number(waveGuardDiscountPct) > 0
      && perAppSavings > 0
      && Math.abs(perAppSavings - round2(perAppAnchor * Number(waveGuardDiscountPct))) <= 0.06)
      || memberSavingsConfirmed);
  const savingsStack = perAppNet != null && showSavings
    ? [
      waveGuardRowConfirmed
        ? {
          key: 'waveguard',
          // "WaveGuard Silver Discount", not "WaveGuard Silver" (owner
          // 2026-08-01): the tier name alone reads like the plan badge it sits
          // under, so the row has to say outright that this is a discount —
          // same for Gold, Platinum, and any future tier.
          label: `WaveGuard ${glass ? glassTierDisplay(normalizedTier(waveGuardTier)) : normalizedTier(waveGuardTier)} Discount`,
          amount: perAppSavings,
        }
        : null,
      manualDiscountPerApplication > 0
        ? { key: 'manual', label: manualDiscount?.label || 'Discount', amount: manualDiscountPerApplication }
        : null,
    ].filter(Boolean)
    : [];

  return (
    <div style={{
      padding: '8px 0 16px',
      marginBottom: 8,
    }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        {perAppNet != null && showSavings && perAppSavings > 0 ? (
          <span style={{
            fontSize: 15,
            color: '#64748B',
            textDecoration: 'line-through',
            lineHeight: 1,
            fontVariantNumeric: 'tabular-nums',
          }}>
            {fmtMoney(perAppAnchor)} / {perApplicationNoun}
          </span>
        ) : null}
        {perAppNet == null && showSavings && savings > 0 && !showLowConfidenceRange && !suppressCombinedTotal ? (
          <span style={{
            fontSize: 15,
            color: '#64748B',
            textDecoration: 'line-through',
            lineHeight: 1,
            fontVariantNumeric: 'tabular-nums',
          }}>
            {fmtMoney(anchorPrice)}{periodLabel}
          </span>
        ) : null}
        <span style={{
          // Promoted 26->40 (design audit 2026-07-06): the price is the
          // decision number — SSR renders it 62-84px; 26px lost to headings.
          fontSize: quoteRequired || suppressCombinedTotal ? 24 : showLowConfidenceRange ? 34 : PRICE_FONT,
          fontWeight: 600,
          color: W.blueDeeper,
          lineHeight: 1,
          fontVariantNumeric: 'tabular-nums',
        }}>
        {quoteRequired
          ? 'Quote required'
          : suppressCombinedTotal
          ? 'Priced per application'
          : showLowConfidenceRange
          ? `${fmtMoney(rangeLow)}–${fmtMoney(rangeHigh)}`
          : fmtMoney(perAppNet != null ? perAppNet : cadencePrice)}
        </span>
        {!quoteRequired && !suppressCombinedTotal ? (
          <span style={{ fontSize: 14, fontWeight: 500, color: CUSTOMER_SURFACE.muted, whiteSpace: 'nowrap' }}>
            {perAppNet != null ? `/ ${perApplicationNoun}` : periodLabel}
          </span>
        ) : null}
        {/* showTierBadge=false when the parent card pins the badge to its
            top-right corner (owner directive 2026-07-10); the tier prop still
            drives the per-row service tags below. */}
        {waveGuardTier && showTierBadge ? (
          <span style={{
            display: 'inline-block',
            padding: '4px 12px',
            ...waveGuardChipStyle(waveGuardTier),
            borderRadius: 6,
            fontSize: 14,
            fontWeight: 700,
            letterSpacing: '0.02em',
          }}>
            WaveGuard {glass ? glassTierDisplay(waveGuardTier) : waveGuardTier}
          </span>
        ) : null}
      </div>

      {showBilledMonthlyNote ? (
        <div style={{ fontSize: 14, color: CUSTOMER_SURFACE.muted, marginTop: 8, fontVariantNumeric: 'tabular-nums' }}>
          Billed {fmtMoney(cadencePrice)}/mo
        </div>
      ) : null}

      {/* Monthly average (owner 2026-10-20): a second, smaller
          line under the per-application price. The price above stays the
          price; this is an average of the year, never "$X/mo" as the price.
          Absent (null) when the plan has no average, so the card is unchanged. */}
      {monthlyAverageShown ? (
        <div data-monthly-average-line="" style={{ fontSize: 14, fontWeight: 500, color: CUSTOMER_SURFACE.muted, marginTop: 6, fontVariantNumeric: 'tabular-nums' }}>
          {monthlyAverageLine}
        </div>
      ) : null}
      {monthlyAverageContext && monthlyAverageShown ? (
        <div style={{ fontSize: 14, color: CUSTOMER_SURFACE.muted, marginTop: 4, lineHeight: 1.5 }}>
          {monthlyAverageContext}
        </div>
      ) : null}

      <MinimumPerApplicationNote amount={minimumPerApplication} />

      {showCadenceLine ? (
        <div style={{ fontSize: 14, color: CUSTOMER_SURFACE.muted, marginTop: 8 }}>
          {/* Count only — no combined annual dollar total. Customer-facing
              estimate surfaces never show "$X/yr" plan totals (owner rule
              2026-07-23, AGENTS.md); the cadences are distinguished by the
              per-application discount itself plus this count. */}
          {visitsPerYear} {perApplicationNoun}{visitsPerYear === 1 ? '' : 's'} per year
        </div>
      ) : null}

      {/* The measured basis behind an area-priced service (owner ask
          2026-08-12). Lawn is priced per treatable sq ft, so the area IS the
          explanation for the per-application price — it belongs next to that
          price, not only in the AI property card further down the page.
          Server-supplied and already rounded; absent when the section has no
          area basis, so a service priced some other way shows nothing. */}
      {measuredBasis?.label && measuredBasis?.value ? (
        <div style={{ fontSize: 14, color: CUSTOMER_SURFACE.muted, marginTop: 6, lineHeight: 1.5 }}>
          {measuredBasis.label}: <strong style={{ color: CUSTOMER_SURFACE.text }}>{measuredBasis.value}</strong>
          {/* Source must WRAP on narrow phones (~230px content width) — a
              nowrap span overflows the card (codex #3376 r1). */}
          {measuredBasis.source ? <> · {measuredBasis.source}</> : null}
          {/* "Does this look off?" — deliberately quiet: it's a relief valve
              for the customer who disagrees with the number, not an invite
              to renegotiate. Renders only when the parent wires the sheet
              (gate-on, non-preview). */}
          {onMeasurementChallenge ? (
            <>
              {' '}
              <button
                type="button"
                onClick={onMeasurementChallenge}
                style={{
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  font: 'inherit',
                  fontSize: 14,
                  color: CUSTOMER_SURFACE.muted,
                  textDecoration: 'underline',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                Does this look off?
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {savingsStack.length ? (
        <div style={{
          marginTop: 14,
          paddingTop: 12,
          borderTop: `1px solid ${W.borderCool}`,
          display: 'grid',
          gap: 9,
        }}>
          {savingsStack.map((item) => (
            <div
              key={item.key}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 12,
                alignItems: 'baseline',
                fontSize: 14,
                lineHeight: 1.35,
              }}
            >
              <span style={{ color: W.textBody, fontWeight: 600 }}>{item.label}</span>
              {/* No per-row unit: the anchor and the headline directly above
                  both read "/ application", so repeating it here only squeezed
                  long catalog labels into three ragged lines on a phone.
                  Navy, not green (owner 2026-08-01): the glass surface is a
                  navy/gold system with no green in it, and these rows are part
                  of the price block — they take the price's own color rather
                  than reading as a separate "savings" callout. The minus sign
                  and the struck anchor above already say these come off. */}
              <strong style={{
                color: W.blueDeeper,
                fontWeight: 700,
                whiteSpace: 'nowrap',
                fontVariantNumeric: 'tabular-nums',
              }}>
                {fmtMoneySigned(-item.amount)}
              </strong>
            </div>
          ))}
        </div>
      ) : null}

      {/* Standard exact prices show no annual figure (owner directive
          2026-07-03) — only the site-confirmation commercial range keeps
          its annual band, since the ranged /mo figure alone understates
          the commitment being confirmed on site. */}
      {!quoteRequired && annual && showLowConfidenceRange ? (
        <div style={{ fontSize: 14, color: CUSTOMER_SURFACE.muted, marginTop: 8, fontVariantNumeric: 'tabular-nums' }}>
          {`${fmtMoney(annualRangeLow)} – ${fmtMoney(annualRangeHigh)} / year`}
        </div>
      ) : null}

      {showLowConfidenceRange ? (
        <div style={{ fontSize: 14, color: W.textCaption, marginTop: 12, lineHeight: 1.5, fontWeight: 600 }}>
          Estimated range — we confirm your exact price with a quick site visit before your first service.
        </div>
      ) : null}

      {quoteRequired && quoteReason ? (
        <div style={{ fontSize: 15, color: W.noticeText, marginTop: 12, lineHeight: 1.5, fontWeight: 700 }}>
          {quoteReason}
        </div>
      ) : null}

      {/* The standalone row is the fallback for cards the savings stack can't
          serve — a flat-monthly service with no per-application price, the
          bundle card, or a card rendered with showSavings off. When the stack
          itemizes the discount, this would restate it a second time. */}
      {manualDiscount && manualDiscountInterval > 0
        && !savingsStack.some((item) => item.key === 'manual') ? (
        <div style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: 12,
          alignItems: 'center',
          marginTop: 12,
          padding: '12px 12px',
          border: '1px solid #DCFCE7',
          borderRadius: 10,
          background: W.successWash,
          color: W.green,
          fontSize: 14,
          fontWeight: 700,
          lineHeight: 1.35,
        }}>
          <span>{manualDiscount.label || 'Discount'}</span>
          {/* Denominate the promo in the same unit as the headline it reduces
              ("per month" audit 2026-08-01): per application on per-app cards;
              the interval label only where the charge genuinely follows the
              cadence (legacy monthly cards); bare dollars on the bundle card,
              whose combined cadence total is suppressed. */}
          <strong style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
            {perAppNet != null && manualDiscountPerApplication > 0
              ? <>{fmtMoneySigned(-manualDiscountPerApplication)} / {perApplicationNoun}</>
              : suppressCombinedTotal
                // Bundle card: the interval slice has no honest unit here — a
                // bare figure reads as per-application or one-time (codex
                // #3128 r2, same rule as PlanTotalSummary).
                ? <span style={{ fontWeight: 600, fontSize: 14 }}>Applied to your plan pricing</span>
                : <>{fmtMoneySigned(-manualDiscountInterval)}{periodLabel}</>}
          </strong>
        </div>
      ) : null}

      {dayPrice && !showLowConfidenceRange ? (
        <div style={{ fontSize: 15, color: CUSTOMER_SURFACE.muted, marginTop: 8, lineHeight: 1.5 }}>
          {((dayPrice <= DAY_LINE_COMPARISON_MAX && wording?.dayLineByKey?.[billingKey])
            || wording?.dayLine
            || DEFAULT_WORDING.dayLine
          ).replace('{amount}', fmtMoney(dayPrice))}
        </div>
      ) : null}

      {/* The misting plan's refill line (owner 2026-10-30, item D): the refill price is billed per fill, beside the plan, so it
          states itself under the price. Null for every other service, so their cards are unchanged. */}
      {mistingRefillLine(refill) ? (
        <div data-testid="misting-refill-line" style={{ fontSize: 14, color: CUSTOMER_SURFACE.muted, marginTop: 8, lineHeight: 1.5 }}>
          {mistingRefillLine(refill)}
        </div>
      ) : null}

      {rowlessPalmBullet ? (
        <div data-testid="rowless-palm-bullet" style={{ marginTop: 12, fontSize: 14, fontWeight: 600, color: W.textBody, lineHeight: 1.35 }}>
          {rowlessPalmBullet}
        </div>
      ) : null}

      {treatmentRows.length ? (
        <div style={{ display: 'grid', gap: 12, marginTop: 20 }}>
          {treatmentRows.map((row, index) => {
            // When the header already shows the muted count line (glass
            // single-row dedup, owner 2026-08-03), the sub-label keeps only
            // the tier tag — restating the count read twice.
            const subLabelParts = [
              showCadenceLine && !isRowless
                ? null
                : (Number(row.visitsPerYear) > 0
                  ? `${row.visitsPerYear} applications/year`
                  : (row.displayPrice > 0 ? 'Service applications/year' : 'Billed monthly')),
              waveGuardTier && rowWearsTierTag(row)
                ? `WaveGuard ${glass ? glassTierDisplay(normalizedTier(waveGuardTier)) : normalizedTier(waveGuardTier)}`
                : null,
            ].filter(Boolean);
            return (
            <div
              key={`${row.service || row.label || 'service'}-${index}`}
              style={{
                border: `1px solid ${W.border}`,
                borderRadius: 10,
                padding: 16,
                background: W.white,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: W.blueDeeper, lineHeight: 1.35 }}>
                  {row.label || 'Service application'}
                </div>
                {/* Single-service glass cards quote ONE price — the header
                    cadence price. Restating it per-application here showed a
                    second, independently-rounded figure next to the real one
                    ($94 vs $93.99; owner directive 2026-07-05). Multi-row
                    breakdowns keep per-row prices — there the split IS the
                    information. */}
                {glass && treatmentRows.length === 1 ? null : (
                  <div style={{ fontSize: 15, fontWeight: 700, color: W.blueDeeper, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                    {row.displayPrice > 0
                      ? <>{fmtMoney(row.displayPrice)} <span style={{ color: W.textCaption, fontWeight: 500 }}>/ application</span></>
                      : <>{fmtMoney(row.monthlyPrice)} <span style={{ color: W.textCaption, fontWeight: 500 }}>/ month</span></>}
                  </div>
                )}
              </div>
              {subLabelParts.length ? (
                <div style={{ marginTop: 4, fontSize: 14, color: W.textCaption, lineHeight: 1.35 }}>
                  {subLabelParts.join(glass ? ' · ' : ' - ')}
                </div>
              ) : null}
              {/* Scope line the server attaches to a residential-unit
                  (bedroom-band) row: the quote is interior-only and says so
                  before accept — never implied by the inclusions list. */}
              {row.scopeNote ? (
                <div data-testid="row-scope-note" style={{ marginTop: 6, fontSize: 14, color: W.textCaption, lineHeight: 1.4 }}>
                  {row.scopeNote}
                </div>
              ) : null}
              <RowInclusions
                // Glass classifies via glassServiceSlug, not serviceKey():
                // lawn_pest_* rows are PEST (server recurringServiceKey
                // semantics) but serviceKey checks 'lawn' first — the glass
                // stack must match the priced service (codex rd2). Null
                // slug → baseline list, unchanged.
                // Scope-aware commercial interior bullets (codex #3432 r8/r9):
                // classified off the RAW row key, not the glass slug — the
                // slug resolves commercial_pest to pest_control while
                // GATE_ESTIMATE_COMMERCIAL_GLASS is off, and the swap must
                // hold on every stack (glass, residential-slug glass,
                // baseline non-glass alike).
                items={(() => {
                  const glassSlug = glassServiceSlug(String(row.service || row.key || row.label || ''));
                  const base = applyCommercialExteriorScope(
                    (glass && glassRowInclusions(glassSlug, row.visitsPerYear, glassSetupBullet))
                      || serviceInclusions(row),
                    /commercial/.test(String(row.service || row.key || '').toLowerCase())
                      && /pest/.test(String(row.service || row.key || '').toLowerCase()),
                    commercialInteriorSelected,
                  );
                  // Palm-care bullet (owner 2026-09-24: palms priced inside
                  // T&S via routine palm-care reserve) — classified the same
                  // way as the inclusion-list swap above: glassServiceSlug
                  // under glass, serviceKey(row) for the baseline list.
                  const isTreeShrubRow = glass ? glassSlug === 'tree_shrub' : serviceKey(row) === 'tree_shrub';
                  const withPalmCare = isTreeShrubRow ? withTreeShrubPalmBullet(base, row.palmCount) : base;
                  // Each service row states its own terms (server termsScope).
                  const rowScope = serviceGuaranteeScope(inclusionScope, row.termsScope);
                  return withPalmCare.filter((line) => copyAllowedInScope(line, rowScope));
                })()}
                collapsible={glass}
              />
            </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
