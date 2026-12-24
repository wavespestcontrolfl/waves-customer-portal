/**
 * Customer-facing estimate view — React redesign (PR B.2), feature-flagged
 * behind estimates.use_v2_view. Server-HTML path remains default; IB tool
 * toggle_estimate_v2_view opts individual estimates into this surface.
 *
 * Fetches GET /api/estimates/:token/data on mount. Renders slider +
 * price card + checklist + add-ons + slot picker + payment preference
 * + guarantee strip. Handles the /reserve → confirm → /accept flow
 * with a countdown between reserve and final commit — the same countdown
 * also covers a reload that lands on the customer's own uncommitted hold
 * (acceptance.mode === 'existing_appointment' with isHold / reservationExpiresAt
 * on the appointment): that case is hydrated into a timed reservation too, not
 * treated as a committed appointment with no expiry.
 *
 * State shape (kept in this one component — the subcomponents are
 * presentational):
 *   data, loading, error
 *   selected             — { [section.key]: frequencyKey }
 *   selectedAddOns       — { [section.key]: Set(addon keys) }
 *   selectedSlotId       — string | null
 *   ctaPhase             — 'configure' | 'review' | 'submitting' | 'success' | 'slot_conflict' | 'reservation_expired'
 *   reservation          — { scheduledServiceId, expiresAt } | { existingAppointmentId, scheduledServiceId, expiresAt, adoptedHold: true } | { existingAppointmentId } | null
 *   paymentPreference    — 'pay_at_visit' | 'prepay_annual' | null
 *   countdownSeconds     — derived from reservation.expiresAt
 *   holdLimitReached     — true once POST .../reserve/:id/extend has 409'd HOLD_LIMIT_REACHED
 *                          (a hold tops out 60 min from creation server-side); the "Keep my
 *                          time" button hides and the bar's copy switches to the ceiling message
 *
 * Extend flow: HoldCountdownBar's "Keep my time" button and three silent
 * auto-extend triggers (entering review, a card-save success, the
 * PREPAY_CHARGE_QUOTE round trip) all call extendHold(), which POSTs
 * /reserve/:scheduledServiceId/extend and is serialized on a ref so
 * overlapping calls collapse to one in-flight request. When the countdown
 * reaches 0 the page attempts one silent extendHold() before declaring the
 * hold gone — the server tolerates a commit up to 10 minutes past expiry
 * (grace window) as long as the slot is still free, so hitting 0 is not
 * automatically fatal.
 *
 * Matches PayPage / TrackPage convention: inline styles + W palette,
 * mobile-first stacked layout, two-column desktop via grid.
 */
import Icon from '../components/Icon';
import PublicLoadError from '../components/PublicLoadError';
import { COLORS, FONTS } from '../theme-brand';
import { CUSTOMER_SURFACE } from '../theme-customer';
import { useEffect, useLayoutEffect, useMemo, useState, useRef, useCallback } from 'react';
import { flushSync } from 'react-dom';
import { useParams } from 'react-router-dom';
import PriceCard, { RowInclusions } from '../components/estimate/PriceCard';
import PromoCodeSection from '../components/estimate/PromoCodeSection';
import BundleTopSummary, { hasEstimateModeChoice, modeChoiceDepKeyFor, useStickyBlockedByModeChoice } from '../components/estimate/BundleTopSummary';
import { CONTEXT_LINE as MONTHLY_AVERAGE_CONTEXT, monthlyText, planLabel as monthlyAveragePlanLabel } from '@estimate-monthly-average';
import { applicationMonthsBreakdown, oneTimeBesidePlan, resolvePageMonthlyAverage, sectionAverageLine, selectedPlanCreditDeclared, singleServiceAverageContext } from '../lib/estimateMonthlyAverage';
import { approveSlotLabel, firstVisitDayAndWindow } from '../lib/estimate-glass-slots';
import AddOnsBlock from '../components/estimate/AddOnsBlock';
import OfferTierPicker from '../components/estimate/OfferTierPicker';
import SlotPicker from '../components/estimate/SlotPicker';
import OnsiteTreatTodayCard from '../components/estimate/OnsiteTreatTodayCard';
import { useOnsiteTreatToday } from '../components/estimate/useOnsiteTreatToday';
import FirstVisitRequest from '../components/estimate/FirstVisitRequest';
import WebsiteCallbackButton from '../components/estimate/WebsiteCallbackButton';
import WebsiteEstimateFlow, { WebsiteEstimateFrame } from '../components/estimate/WebsiteEstimateFlow';
import WhatYouPayBox, { whatYouPayForSelection } from '../components/estimate/WhatYouPayBox';
import PaymentPreferenceButtons, { CARD_SURCHARGE_DISCLOSURE, confirmStepFirstVisitAmount, firstVisitTotalPreview, setupFeeBilledWithFirstVisit, standardInvoiceShape } from '../components/estimate/PaymentPreferenceButtons';
import InlineAutoPayCapture from '../components/estimate/InlineAutoPayCapture';
import { EXPRESS_WALLET_OPTIONS, runDepositExpressConfirm } from '../lib/expressCheckout';
import { FUNNEL_EVENTS, track } from '../lib/analytics/events';
import {
  ACH_CONSENT_TEXT, AFTER_VISIT_CARD_CONSENT_TEXT, AFTER_VISIT_CONSENT_VERSION, AFTER_VISIT_PREPAY_ACH_CONSENT_TEXT, AFTER_VISIT_PREPAY_CARD_CONSENT_TEXT, CARD_CONSENT_TEXT, CONSENT_VERSION, CONSENT_VERSION_STALE_CODE, CONSENT_VERSION_STALE_MESSAGE, PREPAY_ACH_CONSENT_TEXT, PREPAY_CARD_CONSENT_TEXT, clearLatchedConsentVersion, consentAttestation, latchConsentVersion, latchedConsentVersionIsCurrent,
} from '../lib/paymentMethodConsentText';
import { FIRST_INVOICE_AT_CONFIRM_COPY, captureTimingProps, resolvePaymentTiming } from '../lib/paymentTiming';
import CustomerReviews from '../components/estimate/CustomerReviews';
import AppShowcaseCard, { AppStoreBadge, GooglePlayBadge, StoreBadge, APP_STORE_URL, PLAY_STORE_URL } from '../components/estimate/AppShowcaseCard';
import { isNativeApp } from '../native/platform';
import { WAVES_FL_LICENSE_LINE, WAVES_OWNERSHIP_LINE, WAVES_PRODUCTS_SAFETY_URL } from '../constants/business';
import useIsMobile from '../hooks/useIsMobile';
import DocumentActionBar from '../components/DocumentActionBar';
import EstimateGlassTheme, { fireGlassConfetti } from '../components/estimate/glass/EstimateGlassTheme';
import { useWavesShell } from '../components/brand/WavesShellContext';
import { hasPurchasedTrenchingWarranty, hasIncludedReentryGuarantee, includedReentryTerms, retainOptInRenewalInTerms, preSlabSelectedWarrantyPart, INCLUDED_REENTRY_GUARANTEE_BULLET, PURCHASED_TRENCHING_WARRANTY_BULLET } from '@estimate-purchased-warranty';

// Payment Element renders inside Stripe's iframe, so the glass theme can't
// restyle it via CSS — when the theme is mounted the modals pass brand-tuned
// appearance variables instead. Visual-only, applied whenever the glass theme is mounted.
const glassAppearanceActive = () => document.documentElement.hasAttribute('data-glass-theme');
import { estimateCard, estimateInnerBox } from '../components/estimate/cardStyles';
import MistingLayoutCard from '../components/estimate/MistingLayoutCard';
import RoofPointsCard, { hasRoofPoints } from '../components/estimate/RoofPointsCard';
import ExclusionWorkDiagram, { hasExclusionStudio } from '../components/estimate/ExclusionWorkDiagram';
import WalkthroughPhotosStrip, { documentWalkthroughItems, walkthroughPageState } from '../components/estimate/WalkthroughPhotosStrip';
import PhotoAssessmentSection from '../components/estimate/PhotoAssessmentSection';
import CustomerNoteCard from '../components/estimate/CustomerNoteCard';
import FieldFindingPhotoCard, { hasFieldFindingPhoto } from '../components/estimate/FieldFindingPhotoCard';
import TerminalStateCard from '../components/estimate/TerminalStateCard';
import ProposalDetailCard from '../components/estimate/ProposalDetailCard';
import CommercialAgreementSign from '../components/estimate/CommercialAgreementSign';
import { firstVisitLabel } from '../components/estimate/CommercialFirstVisitPicker';
import ConsumerNoticeSign, { ConsumerNoticeHint, CONSUMER_NOTICE_HINT } from '../components/estimate/ConsumerNoticeSign';
import EstimateProposalDocument, { proposalGuaranteeScope } from './EstimateProposalDocument';
import { copyAllowedInScope, guaranteeScope, serviceGuaranteeScope, withoutClaimsOutsideScope } from '@estimate-copy-claims';
import { estimateCopyFor } from '../lib/estimate-copy';
import {
  commercialGlassActive,
  glassCopyActive,
  glassCtaMicroForKeys,
  glassDayLinesFor,
  glassEstimateCopyFor,
  glassOneTimeHeroOverlay,
  glassPackWithoutGuarantee,
  glassPackWithOneTimeHero,
  glassServiceSlug,
  glassTierDisplay,
  setCommercialGlass,
  setGlassDefault,
  useGlassCopyActive,
  useCommercialGlassActive,
  GLASS_COPY,
} from '../lib/estimate-glass-copy';
import {
  GlassProofStrip,
  GlassSectionCta,
  GlassStickyBookBar,
  useFeaturedReviews,
  GlassFrequencyPills,
} from '../components/estimate/glass/GlassEstimateExtras';
import { quoteRequiredReasonNote, quoteRequiredReasonText } from '../lib/quoteDisplay';
import { loadStripeSdk } from '../lib/stripeLoader';
import useModalFocus from '../hooks/useModalFocus';
import useLockBodyScroll from '../hooks/useLockBodyScroll';
import { canonicalShareUrl, shareDocumentLink } from '../components/DocumentActionBar';
import { fmtMoney, fmtMoneySigned } from '../lib/money';
import { proposalHasAuthoredTerms } from '../lib/proposal-sections';
import { formatETDate, formatETDateTime } from '../lib/timezone';
import ReferralShareCard from '../components/referral/ReferralShareCard';
import { resolveApiAssetUrl } from '../utils/apiAssetUrl';
import { PRICE_FONT, W, waveGuardChipStyle } from '../components/estimate/tokens';
import { DOC_FONT, docTransition } from '../theme-doc';
import { CustomerColumn } from '../components/brand';
import { scrollBehavior } from '../lib/scrollMotion';

const FONT_BODY = DOC_FONT; // the one customer body stack (theme-doc alias)
const API_BASE = import.meta.env.VITE_API_URL || '/api';
const WAVES_PHONE_DISPLAY = '(941) 297-5749';
const WAVES_PHONE_TEL = '+19412975749';

/**
 * Build a safe `sms:` link for the EstimateView "Text Us" CTA.
 * Uses the estimate's own sending Waves line (avoiding split threads) and
 * includes only a short non-secret reference code — NEVER the bearer token.
 */
export function buildEstimateTextUsHref(smsPhone, referenceCode) {
  const digits = String(smsPhone || '').replace(/\D/g, '');
  const e164 = digits.length === 11 && digits.startsWith('1')
    ? `+${digits}`
    : (digits.length === 10 ? `+1${digits}` : WAVES_PHONE_TEL);
  const safeRef = typeof referenceCode === 'string' && /^EST-(?:\d{4}-\d{3,6}|[A-Z0-9]{4,12})$/.test(referenceCode.trim())
    ? referenceCode.trim()
    : '';
  const body = safeRef
    ? `Hi Waves, I have a question about estimate ${safeRef}.`
    : 'Hi Waves, I have a question about my estimate.';
  return `sms:${e164}?&body=${encodeURIComponent(body)}`;
}

export function EstimateTextUsBar(props) {
  const {
    smsPhone, smsPhoneDisplay, referenceCode, estimate,
    pdfDocumentMode, readOnlyPreview, ctaPhase,
    inlineConfirmBusy, replacingPaymentMethod, staleQuoteNote,
  } = props;
  if ([pdfDocumentMode, readOnlyPreview, inlineConfirmBusy, replacingPaymentMethod, staleQuoteNote].some(Boolean) || ctaPhase === 'submitting') {
    return null;
  }
  const est = estimate || {};
  const resolvedPhone = smsPhone || est.smsPhone || WAVES_PHONE_TEL;
  const phoneDisplay = smsPhoneDisplay || est.smsPhoneDisplay || WAVES_PHONE_DISPLAY;
  const resolvedRef = referenceCode || est.referenceCode || est.slug || '';
  const smsHref = buildEstimateTextUsHref(resolvedPhone, resolvedRef);
  return (
    <div
      data-testid="estimate-text-us-bar"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 8,
        margin: '12px 0 18px',
        padding: '14px 16px',
        borderRadius: 12,
        background: '#F8FAFC',
        border: `1px solid ${ESTIMATE_BORDER}`,
        textAlign: 'center',
      }}
    >
      <div style={{ fontSize: 14, color: ESTIMATE_BODY, fontWeight: 500 }}>
        Have a quick question before approving?
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
        <a
          href={smsHref}
          data-testid="estimate-text-us-link"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxSizing: 'border-box',
            minHeight: 44,
            minWidth: 116,
            padding: '10px 22px',
            borderRadius: 10,
            border: `1.5px solid ${ESTIMATE_BUTTON_BG}`,
            background: COLORS.white,
            color: ESTIMATE_BUTTON_BG,
            fontSize: 15,
            lineHeight: 1.2,
            fontWeight: 700,
            textDecoration: 'none',
          }}
        >
          Text Us
        </a>
        <span style={{ fontSize: 14, color: ESTIMATE_MUTED }}>
          or call/text <strong style={{ color: ESTIMATE_TEXT }}>{phoneDisplay}</strong>
        </span>
      </div>
    </div>
  );
}
const ESTIMATE_BG = CUSTOMER_SURFACE.page;
const ESTIMATE_BORDER = CUSTOMER_SURFACE.border;
// muted was gray-500 #6B7280 here while the portal used slate-600 #475569 —
// same constant name, drifted value. Normalized to the portal gray.
const ESTIMATE_MUTED = CUSTOMER_SURFACE.muted;
const ESTIMATE_TEXT = CUSTOMER_SURFACE.text;
const ESTIMATE_BODY = CUSTOMER_SURFACE.body;
const ESTIMATE_CHROME = CUSTOMER_SURFACE.chrome;
const ESTIMATE_BUTTON_BG = COLORS.glassNavy;

// THE estimate primary CTA (modal pay/confirm buttons + success links) —
// hoisted so the repeated inline copies can't drift (doc-style unify).
// NOTE: deliberately NOT theme-doc docButton — estimate buttons are a
// different anatomy (16px vertical padding, not minHeight 48).
const estimateCtaStyle = {
  padding: '16px 20px', background: ESTIMATE_BUTTON_BG, color: COLORS.white,
  border: 'none', borderRadius: 12, fontSize: 16, fontWeight: 600, cursor: 'pointer',
};
// Quiet outline secondary ("Not now" / "Go back") — same dedupe.
const estimateSecondaryCtaStyle = {
  padding: '12px 20px', background: 'transparent', color: ESTIMATE_BODY,
  border: `1px solid ${ESTIMATE_BORDER}`, borderRadius: 12, fontSize: 14, fontWeight: 500, cursor: 'pointer',
};
// Call-Waves anchor CTA (AcceptanceModeCard / ReviewBeforeBookingCard).
const estimateCallCtaStyle = {
  display: 'inline-block', marginTop: 16, padding: '12px 20px',
  background: ESTIMATE_BUTTON_BG, color: COLORS.white, borderRadius: 10,
  textDecoration: 'none', fontSize: 14, fontWeight: 700,
};

// Universal hero headline (owner directive 2026-07-03). The eyebrow line
// ("Your estimate · <quoted services>") carries the service specifics, so
// the headline itself never has to guess at per-service phrasing — and can
// never invite a "choose your option" on an estimate with nothing to choose.
const UNIVERSAL_HEADLINE = 'Hello {first}, your estimate is ready!';

// Hero follows the CTA state (estimate audit 2026-07-07, finding #5): a
// terminal page must not promise "your plan is ready!" above a call-us /
// booked / declined card. Status statements only — no service claims, so
// they're category-safe without per-pack copy. A null eyebrow falls back
// to the standard "Your estimate · {service}" kicker.
const TERMINAL_HERO = {
  accepted: { h1: 'Hello {first}, your plan is booked!', eyebrow: 'Your Waves plan' },
  quote_required: { h1: 'Hello {first}, your custom quote is in the works.', eyebrow: 'Your custom quote' },
  declined: { h1: "Hello {first}, here's your Waves estimate.", eyebrow: null },
  expired: { h1: "Hello {first}, here's your Waves estimate.", eyebrow: null },
};

// Small uppercase section kicker — same treatment as "How often?" /
// "Customize your visit" so every card opens with a matching subheader.
const SECTION_KICKER_STYLE = {
  fontSize: 14,
  fontWeight: 700,
  color: ESTIMATE_MUTED,
  textTransform: 'uppercase',
  letterSpacing: '0.12em',
  marginBottom: 8,
};

const BOOKING_SECTION_ID = 'estimate-booking-section';
const PRICE_SECTION_ID = 'estimate-price-section';
const PAYMENT_SECTION_ID = 'estimate-payment-section';
const ASK_SECTION_ID = 'estimate-ask-section';
const REVIEW_SECTION_ID = 'estimate-review-section';
const SLOT_ISSUE_SECTION_ID = 'estimate-slot-issue';

function scrollToPriceSection() {
  const el = typeof document !== 'undefined' ? document.getElementById(PRICE_SECTION_ID) : null;
  if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
}

function scrollToBookingSection() {
  const el = typeof document !== 'undefined' ? document.getElementById(BOOKING_SECTION_ID) : null;
  if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
}

// Scrolls to the Ask box and moves keyboard focus onto it (the box is focusable by script,
// tabIndex -1), so the next Tab lands in the question field instead of walking the booking
// controls in between. The box itself takes the focus, not the field: focusing the field
// would open the on-screen keyboard over a link that only says where the box is.
function scrollToAskSection() {
  const el = typeof document !== 'undefined' ? document.getElementById(ASK_SECTION_ID) : null;
  if (!el) return;
  el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  el.focus({ preventScroll: true });
}

// Once a slot is picked the approve CTAs land on the payment step (the actual
// next action) instead of the top of the slot list — scrolling to the slot
// list leaves the payment card below the fold, still opacity-0 under the
// glass scroll-reveal, and the tap reads as doing nothing. Falls back to the
// booking section when the payment card isn't mounted (no slot picked yet).
function scrollToPaymentSection() {
  if (typeof document === 'undefined') return;
  const el = document.getElementById(PAYMENT_SECTION_ID);
  if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  else scrollToBookingSection();
}

// Primary booking CTA — same navy treatment as the add-service button;
// jumps the customer straight to the scheduling section. onPickTime is the
// page's no-time-yet handler (scroll + "pick a visit time" banner).
function GetServiceTodayCta({ showGuaranteeMicro = false, slotMeta = null, microText = null, onPickTime = scrollToBookingSection, oneTime = false }) {
  const glass = glassCopyActive();
  // Slot-aware label (PR C): once a slot is picked the CTA names it, so the
  // action reads as confirming THAT visit rather than restarting the flow.
  const idleGlassLabel = oneTime ? 'Approve and schedule' : GLASS_COPY.ctaMain;
  const label = glass
    ? (slotMeta ? approveSlotLabel(slotMeta) : idleGlassLabel)
    : 'Get service today!';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', margin: '16px 0 24px' }}>
      <button
        type="button"
        className="gc-main-cta"
        onClick={slotMeta ? scrollToPaymentSection : onPickTime}
        style={{
          minHeight: 44,
          minWidth: 220,
          padding: '0 24px',
          background: ESTIMATE_BUTTON_BG,
          color: COLORS.white,
          border: 'none',
          borderRadius: 10,
          fontSize: 16,
          fontWeight: 700,
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
        }}
      >
        {label}
        {glass && slotMeta ? <Icon name="check" size={16} strokeWidth={2.6} /> : null}
      </button>
      {/* Terms microcopy is opt-in per call site, and the line itself is
          category-aware (glassCtaMicroFor): recurring plans carry the
          contract/callback/guarantee terms, one-time projects carry the
          license + satisfaction-guarantee line instead. Renders in BOTH
          copy modes (owner 2026-07-24 + codex on #2993): with the retired
          PriceCard/standalone fallbacks gone, this micro line is the page's
          single sanctioned guarantee claim — a category-gated non-glass
          page must not lose the terms entirely. The terms are claims, not
          tone; the demotion logic in glassCtaMicroForKeys already keeps
          them truthful per category. */}
      {showGuaranteeMicro ? (
        <div className="gc-cta-micro" style={{ marginTop: 12, fontSize: 14, color: ESTIMATE_MUTED, textAlign: 'center', lineHeight: 1.5 }}>
          {microText || GLASS_COPY.ctaMicro}
        </div>
      ) : null}
    </div>
  );
}


function pricingServices(pricing = {}) {
  if (Array.isArray(pricing?.services) && pricing.services.length > 0) return pricing.services;
  const frequencies = Array.isArray(pricing?.frequencies) ? pricing.frequencies : [];
  if (!frequencies.length) return [];
  return [{
    key: 'pest_control',
    label: 'Pest Control',
    isRecurring: true,
    isPest: true,
    defaultFrequencyKey: frequencies[0]?.key || null,
    frequencies,
    setupFee: pricing?.setupFee || null,
    oneTimeContribution: null,
    intelligence: { metrics: [], chips: [] },
    quoteRequired: pricing?.quoteRequired === true,
    copy: null,
  }];
}

// The opening entry (with pricingServices above) has a server mirror for the
// plan-start mint and page reader: openingEntryForService in
// server/services/estimate-pricing-bundle-utils.js. Change both together.
function defaultSelectedForServices(services = [], previous = {}, preserveSelection = false) {
  return services.reduce((next, section) => {
    const frequencies = Array.isArray(section.frequencies) ? section.frequencies : [];
    const previousKey = previous?.[section.key];
    const canPreserve = preserveSelection && previousKey && frequencies.some((frequency) => frequency.key === previousKey);
    next[section.key] = canPreserve
      ? previousKey
      : (section.defaultFrequencyKey || frequencies[0]?.key || null);
    return next;
  }, {});
}

function selectedFrequencyForSection(section, selected) {
  const frequencies = Array.isArray(section?.frequencies) ? section.frequencies : [];
  const selectedKey = selected?.[section?.key];
  return frequencies.find((frequency) => frequency.key === selectedKey) || frequencies[0] || null;
}

function selectedAddOnsForServices(services = [], selected = {}) {
  return services.reduce((next, section) => {
    const frequency = selectedFrequencyForSection(section, selected);
    next[section.key] = new Set((frequency?.addOns || []).filter((addOn) => addOn.preChecked).map((addOn) => addOn.key));
    return next;
  }, {});
}

function primarySelectedFrequencyKey(services = [], selected = {}) {
  const pestSection = services.find((section) => section.key === 'pest_control');
  const primary = pestSection || services.find((section) => section.isRecurring) || services[0];
  return primary ? selected[primary.key] || primary.defaultFrequencyKey || primary.frequencies?.[0]?.key || null : null;
}

function selectedPricingFrequencyKey(pricing = {}, services = [], selected = {}) {
  const sectionKey = primarySelectedFrequencyKey(services, selected);
  const frequencies = Array.isArray(pricing?.frequencies) ? pricing.frequencies : [];
  if (!frequencies.length) return sectionKey;
  if (frequencies.some((frequency) => frequency.key === sectionKey)) return sectionKey;
  return frequencies[0]?.key || null;
}

// A bundle combo-axis map requesting the seasonal mosquito cadence — prepay
// is rejected for it server-side (accept + /deposit-intent use the same
// token set), so the option must not be advertised for that selection.
function cadencesRequestSeasonal(cadences) {
  return !!cadences && Object.values(cadences).some((value) => ['seasonal9', 'seasonal', 'seasonal_feb_oct']
    .includes(String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_')));
}

function selectedCombinedFrequency(pricing = {}, selectedFrequencyKey) {
  const frequencies = Array.isArray(pricing?.frequencies) ? pricing.frequencies : [];
  return frequencies.find((frequency) => frequency.key === selectedFrequencyKey) || frequencies[0] || null;
}

// Per-service cadence: find the precomputed combo matching the customer's
// independent per-section selections so the combined total reflects EVERY
// service's chosen cadence (not just the pest cadence). Returns null when the
// estimate carries no combos or its sections don't map onto the combo axes.
function selectedServiceCadenceCombo(pricing = {}, services = [], selected = {}) {
  const combos = Array.isArray(pricing?.serviceCadenceCombos) ? pricing.serviceCadenceCombos : [];
  if (!combos.length) return null;
  const axisKeys = Object.keys(combos[0].selection || {});
  if (!axisKeys.length) return null;
  const current = {};
  for (const axis of axisKeys) {
    const section = services.find((s) => s.key === axis);
    if (!section) return null;
    const key = selected[section.key] || section.defaultFrequencyKey || section.frequencies?.[0]?.key;
    if (!key) return null;
    current[axis] = key;
  }
  return combos.find((c) => {
    const sel = c.selection || {};
    return Object.keys(sel).length === axisKeys.length && axisKeys.every((k) => sel[k] === current[k]);
  }) || null;
}

function serviceLabelForKey(key) {
  switch (key) {
    case 'tree_shrub': return 'Tree & Shrub';
    case 'lawn_care': return 'Lawn Care';
    case 'mosquito': return 'Mosquito Control';
    case 'mosquito_misting': return 'Mosquito Misting Service Plan';
    case 'termite_bait': return 'Termite Bait';
    case 'palm_injection': return 'Palm Injection';
    case 'rodent_bait': return 'Rodent Bait Stations';
    case 'pest_control': return 'Pest Control';
    default: return 'Service';
  }
}

// Customer-facing service label — normalizes the server's short section
// labels (owner directive: "Mosquito" always reads "Mosquito Control").
function displayServiceLabel(label) {
  const clean = String(label || '').trim();
  return /^mosquito$/i.test(clean) ? 'Mosquito Control' : clean;
}

function serviceKeysForEstimateSection(section = {}) {
  const keys = new Set();
  // A structural rodent row the server flagged NON-qualifying wins over any
  // earlier string match (the section's raw memberKeys still list
  // 'rodent_bait' when rodent_waveguard.tier_qualifier is off) — codex
  // #3591 r41 P2: the row-level verdict decides, never token order.
  let rodentFlaggedNonQualifying = false;

  const collectText = (value) => {
    if (!value) return;
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value).toLowerCase();
      if (text.includes('pest')) keys.add('pest_control');
      if (text.includes('lawn')) keys.add('lawn_care');
      if (text.includes('mosquito')) keys.add('mosquito');
      if (text.includes('tree') || text.includes('shrub')) keys.add('tree_shrub');
      if (text.includes('termite')) keys.add('termite_bait');
      // Rodent bait stations count toward the WaveGuard tier since
      // 2026-08-29 (codex #3591 r12 P2): pest + rodent is already Silver,
      // so the lawn cross-sell must pick the multi-service copy rather than
      // promising "Silver / 10%". Bait/station-led rodent text only —
      // trapping/exclusion never count.
      if (text.includes('rodent') && (text.includes('bait') || text.includes('station'))) keys.add('rodent_bait');
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(collectText);
      return;
    }
    if (typeof value === 'object') {
      // A rodent row the server marked NON-QUALIFYING (row-level live
      // tier_qualifier posture) contributes nothing to the tier count the
      // cross-sell copy is built on (codex #3591 r15 P2). Discount
      // eligibility is a SEPARATE flag: a tier-counted row that is merely
      // excluded from the % still moves the tier (pest + rodent = Silver,
      // lawn reaches Gold) — codex #3591 r26 P1.
      const rowKey = String(value.service || value.serviceKey || value.service_key || value.key || '').toLowerCase();
      if (rowKey === 'rodent_bait'
        && (value.countsTowardWaveGuardTier === false || value.tierQualifier === false)) {
        rodentFlaggedNonQualifying = true;
        return;
      }
      [
        value.key,
        value.service,
        value.serviceKey,
        value.service_key,
        value.category,
        value.label,
        value.name,
        value.title,
        value.description,
      ].forEach(collectText);
    }
  };

  if (section.isPest) keys.add('pest_control');
  collectText(section.memberKeys);
  collectText(`${section.key || ''} ${section.label || ''}`);
  collectText(section.services);
  collectText(section.serviceRows);
  collectText(section.serviceLines);
  collectText(section.recurringServices);
  const frequencies = Array.isArray(section.frequencies) ? section.frequencies : [];
  frequencies.forEach((frequency) => {
    collectText(frequency.perServiceTreatments);
    collectText(frequency.treatments);
    collectText(frequency.services);
    collectText(frequency.included);
    collectText(frequency.addOns);
  });
  if (rodentFlaggedNonQualifying) keys.delete('rodent_bait');

  return keys;
}

// Which report the showcase card sells (owner ask 2026-07-09): lawn-only
// estimates get the lawn report (health score + turf trends); any mix with
// pest/mosquito keeps the pest report with the tech recap video front and
// center.
//
// Deliberately NOT serviceKeysForEstimateSection: that helper scans marketing
// copy (labels, descriptions, included lines) for substrings, which is the
// right bias for estimateAddServiceOffer (never offer a service the customer
// arguably has) but wrong here — the lawn program's own included line
// "Chinch, sod webworm & turf pest response" would classify every lawn-only
// estimate as pest. Only structural identity fields decide the variant.
export function reportShowcaseVariantForServices(services = []) {
  const keys = new Set();
  const collectId = (id) => {
    const text = String(id || '').toLowerCase();
    if (!text) return;
    if (text.includes('pest')) keys.add('pest_control');
    if (text.includes('lawn')) keys.add('lawn_care');
    if (text.includes('mosquito')) keys.add('mosquito');
  };
  (Array.isArray(services) ? services : []).forEach((section) => {
    if (!section || typeof section !== 'object') return;
    if (section.isPest) keys.add('pest_control');
    [section.key, section.service, section.serviceKey].forEach(collectId);
    (Array.isArray(section.memberKeys) ? section.memberKeys : []).forEach(collectId);
    (Array.isArray(section.frequencies) ? section.frequencies : []).forEach((frequency) => {
      collectId(frequency?.serviceCategory);
    });
  });
  return keys.has('lawn_care') && !keys.has('pest_control') && !keys.has('mosquito')
    ? 'lawn'
    : 'pest';
}

export function estimateAddServiceOffer(services = [], serviceMode = 'recurring', membership = null, suppressKeys = []) {
  if (serviceMode !== 'recurring') return null;
  const currentKeys = new Set();
  services
    .filter((section) => section && section.isRecurring !== false)
    .forEach((section) => {
      serviceKeysForEstimateSection(section).forEach((key) => currentKeys.add(key));
    });
  // Services the customer just opted OUT of. The ladder below is derived from
  // what is MISSING from the rendered sections, so without this the page
  // answers "remove lawn care" with "Add Lawn Care and save more" — in three
  // places, and the reset effect keyed on the offer's serviceKey re-presents it
  // as freshly actionable. Folded into currentKeys rather than filtered at the
  // end so the ladder simply moves on to the next service instead of going
  // silent.
  (Array.isArray(suppressKeys) ? suppressKeys : []).forEach((key) => currentKeys.add(key));

  // Existing customers: never offer a service already on the account.
  // Cross-sell ladder is seasonal mosquito → termite bait stations,
  // whichever they don't have yet (mirrors the server-rendered page).
  if (membership && membership.isExistingCustomer) {
    const combinedKeys = new Set([
      ...currentKeys,
      ...(membership.existingServiceKeys || []),
      ...((membership.existingServices || []).map((s) => s.key)),
      ...((membership.newServices || []).map((s) => s.key)),
    ]);
    if (!combinedKeys.has('mosquito')) {
      return {
        serviceKey: 'mosquito',
        label: 'Seasonal Mosquito',
        icon: 'sparkles',
        title: 'Add Seasonal Mosquito and save more',
        body: 'Seasonal barrier treatments for your lanai and yard — and bundling can unlock the next WaveGuard pricing tier.',
      };
    }
    if (!combinedKeys.has('termite_bait')) {
      return {
        serviceKey: 'termite_bait',
        label: 'Termite Bait Stations',
        icon: 'shield',
        title: 'Add Termite Bait Stations and save more',
        body: 'Year-round termite monitoring around your home perimeter — and bundling can unlock the next WaveGuard pricing tier.',
      };
    }
    return null;
  }

  if (currentKeys.has('pest_control') && !currentKeys.has('lawn_care')) {
    // Glass copy names the actual mechanics instead of the abstract "next
    // pricing tier" — but the Silver/10% claim is only true when lawn would
    // be the SECOND service; a multi-service pest plan is already past
    // Silver, so it gets the tier-agnostic body.
    if (glassCopyActive()) {
      const lawnWouldBeSecondService = currentKeys.size === 1;
      return {
        serviceKey: 'lawn_care',
        label: 'Lawn Care',
        icon: 'leaf',
        title: GLASS_COPY.lawnOfferTitle,
        body: lawnWouldBeSecondService ? GLASS_COPY.lawnOfferBody : GLASS_COPY.lawnOfferBodyMulti,
        buttonLabel: lawnWouldBeSecondService ? GLASS_COPY.lawnOfferButton : GLASS_COPY.lawnOfferButtonMulti,
      };
    }
    return {
      serviceKey: 'lawn_care',
      label: 'Lawn Care',
      icon: 'leaf',
      title: 'Add Lawn Care and save more',
      body: 'Bundling lawn care with your current service can unlock the next WaveGuard pricing tier.',
    };
  }
  if (currentKeys.has('lawn_care') && !currentKeys.has('pest_control')) {
    return {
      serviceKey: 'pest_control',
      label: 'Pest Control',
      icon: 'bug',
      title: 'Add Pest Control for bundled pricing',
      body: 'Add perimeter pest coverage and our team will send a revised bundled option.',
    };
  }
  if (currentKeys.has('pest_control') && currentKeys.has('lawn_care') && !currentKeys.has('mosquito')) {
    return {
      serviceKey: 'mosquito',
      label: 'Mosquito',
      icon: 'sparkles',
      title: 'Add Mosquito and save more',
      body: 'Add mosquito protection and our team will send an updated bundle option.',
    };
  }
  return null;
}

function recurringServiceForEstimate(pricing = {}) {
  const services = Array.isArray(pricing?.services) ? pricing.services : [];
  return services.find((service) => service?.isRecurring) || services[0] || null;
}

function frequencyServiceCategory(frequency = {}, pricing = {}) {
  if (frequency?.serviceCategory) return frequency.serviceCategory;
  const service = recurringServiceForEstimate(pricing);
  return service?.key || pricing?.serviceCategory || 'pest_control';
}

function labelAlreadyIncludesService(frequencyLabel, serviceLabel) {
  const left = String(frequencyLabel || '').toLowerCase();
  const right = String(serviceLabel || '').toLowerCase();
  return !!left && !!right && (left.includes(right) || right.includes(left));
}

// Liquid-glass theme — now unconditional on every estimate (the old page was
// retired at 100% rollout). Only the marketing COPY stays category-scoped via
// glassCopyActive(); the visual theme mounts for all estimates.
function Page({ children, website = false, stage = null }) {
  if (website) return <WebsiteEstimateFrame stage={stage}>{children}</WebsiteEstimateFrame>;
  return (
    <div style={{
      flex: 1, background: ESTIMATE_BG,
      fontFamily: FONT_BODY, color: COLORS.navy,
      display: 'flex', flexDirection: 'column',
    }}>
      <EstimateGlassTheme active />
      {/* Page-local phone/logo bar removed — the WavesShell top bar (App.jsx
          gateway wrap, owner 2026-07-06) provides the standard chrome. */}
      {/* Bottom padding is the gap above the shell footer's rule. */}
      <CustomerColumn>{children}</CustomerColumn>
    </div>
  );
}

function SkeletonBlock({ minHeight = null }) {
  return (
    <div style={estimateCard(minHeight ? { minHeight } : {})}>
      <div style={{ height: 12, width: 120, background: ESTIMATE_CHROME, borderRadius: 6 }} />
      <div style={{ height: 32, width: '60%', background: ESTIMATE_CHROME, borderRadius: 6, marginTop: 16 }} />
      <div style={{ height: 14, width: '40%', background: ESTIMATE_CHROME, borderRadius: 6, marginTop: 12 }} />
    </div>
  );
}

// Loading-state stand-in for the hero's data-dependent tail (subline, four
// contact lines, estimate#/dates) — without it the loaded hero grows ~200px
// when /data lands and everything below jumps (CLS 0.259, estimate audit
// 2026-07-07). Bar sizes approximate the real line boxes; the goal is that
// the swap moves content by pixels, not viewports.
function HeaderTailSkeleton() {
  return (
    <div aria-hidden="true" style={{ padding: '0 0 24px' }}>
      <div style={{ height: 16, width: '90%', maxWidth: 480, background: ESTIMATE_CHROME, borderRadius: 6 }} />
      <div style={{ height: 16, width: '72%', maxWidth: 400, background: ESTIMATE_CHROME, borderRadius: 6, marginTop: 8 }} />
      <div style={{ marginTop: 16, display: 'grid', gap: 8 }}>
        {[120, 180, 140, 220].map((w) => (
          <div key={w} style={{ height: 14, width: w, background: ESTIMATE_CHROME, borderRadius: 6 }} />
        ))}
      </div>
      <div style={{ height: 15, width: 260, maxWidth: '85%', background: ESTIMATE_CHROME, borderRadius: 6, marginTop: 12 }} />
    </div>
  );
}

// Short ET dates for the expired card, or null when the card should keep its
// generic copy (not eligible, a request outcome already showing, no usable
// expiry date). ET like every other estimate-expiry surface, never the
// browser zone. `sent` is null when the row has no send date.
function expiredCardDates({ extensionEligible, requestState, expiresAt, sentAt }) {
  if (!extensionEligible || !expiresAt || !['idle', 'sending', 'failed'].includes(requestState)) return null;
  const shortEt = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime())
      ? null
      : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
  };
  const expired = shortEt(expiresAt);
  if (!expired) return null;
  return { expired, sent: sentAt ? shortEt(sentAt) : null };
}

function ExpiredCardCopy({ dates, selfServe }) {
  return (
    <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
      Your estimate{dates.sent ? ` from ${dates.sent}` : ''} expired on {dates.expired}.
      {selfServe ? ' Tap below to reopen it for 7 days at the same price.' : ' Tap below to ask our office for more time.'}
      {' '}Questions? Call us at{' '}
      <a href={`tel:${WAVES_PHONE_TEL}`} style={{ color: COLORS.blueDark }}>{WAVES_PHONE_DISPLAY}</a>.
    </div>
  );
}

function notFoundHeadline({ extended, expired }) {
  if (extended) return "You're all set";
  return expired ? 'Your estimate expired' : 'Estimate unavailable';
}

function extensionButtonLabel({ expired, selfServe, sending }) {
  if (!expired) return sending ? 'Extending…' : 'Request an extension';
  if (selfServe) return sending ? 'Reopening…' : 'Reopen my estimate';
  return sending ? 'Sending…' : 'Ask for more time';
}

// extensionEligible comes from the /data 404 body: the server only sets it
// when the token maps to a real, published estimate that died of expiry (and
// the GATE_ESTIMATE_EXTENSION_REQUEST gate is on) — so garbage URLs never
// grow a button that can only fail. First click self-serves a 7-day
// extension (the server texts the refreshed link too); once the lifetime
// auto-grant is used, later clicks just notify the office. onExtended lets
// the parent re-fetch /data — the link is live again after an auto-grant.
//
// expiresAt / sentAt / extensionSelfServe also come from that eligible 404 body.
// With an expiry date the card says plainly that the estimate expired (and
// when it was sent) instead of the generic "link may have expired" copy, and
// words the button for what it does: a self-serve reopen when the server says a
// tap wins the lifetime auto-grant (extensionSelfServe), an office request
// otherwise.
function NotFoundCard({ token = null, extensionEligible = false, onExtended = null, expiresAt, sentAt, extensionSelfServe }) {
  // idle | sending | extended | requested | failed. Terminal states render
  // even if a parent re-fetch flips extensionEligible off (a successful
  // auto-grant makes the estimate viewable again, which does exactly that).
  const [requestState, setRequestState] = useState('idle');
  const [newExpiresAt, setNewExpiresAt] = useState(null);
  // The server reports whether the estimate_extended SMS/email actually went
  // out (no phone or email on file / opt-out / suppression / gates / template
  // inactive all block them) — only claim channels that really fired.
  const [smsSent, setSmsSent] = useState(false);
  const [emailSent, setEmailSent] = useState(false);

  const requestExtension = async () => {
    if (requestState !== 'idle' && requestState !== 'failed') return;
    setRequestState('sending');
    try {
      const r = await fetch(`${API_BASE}/estimates/${token}/extension-request`, { method: 'POST' });
      if (!r.ok) throw new Error(`extension_request_failed_${r.status}`);
      const body = await r.json().catch(() => ({}));
      if (body.autoExtended === true) {
        setNewExpiresAt(body.expiresAt || null);
        setSmsSent(body.smsSent === true);
        setEmailSent(body.emailSent === true);
        setRequestState('extended');
      } else {
        setRequestState('requested');
      }
    } catch {
      setRequestState('failed');
    }
  };

  const freshLinkSentence = smsSent && emailSent
    ? ' We also texted and emailed you a fresh link.'
    : smsSent
      ? ' We also texted you a fresh link.'
      : emailSent
        ? ' We also emailed you a fresh link.'
        : '';

  // ET, matching the SMS and every other estimate-expiry surface — a
  // West-Coast browser must not show a "through" date a day earlier than
  // the deadline the text message quotes.
  const expiryLabel = newExpiresAt
    ? new Date(newExpiresAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/New_York' })
    : null;

  // A granted extension flips the whole card's story: the estimate is live
  // again, so the "unavailable / call us" framing would contradict the
  // outcome the customer just got.
  const extendedNow = requestState === 'extended';

  // The expired framing shows only while the request is still open to a tap
  // (idle / sending / failed); the extended and requested outcomes keep their
  // own copy. Dates are ET like every other estimate-expiry surface.
  const expiredDates = expiredCardDates({ extensionEligible, requestState, expiresAt, sentAt });
  const expiredHeadline = Boolean(expiredDates);

  return (
    <div style={estimateCard({ padding: 32, textAlign: 'center', marginTop: 40 })}>
      {/* An h1, not a styled div (G-07 measured h1Count === 0 here). This card
          is deliberately NOT a PublicStateCard: it doubles as the extension
          request flow and flips to a success headline, so role="alert" would
          be wrong on it. It needs the right heading element, not the card. */}
      <h1 style={{ fontSize: 18, fontWeight: 600, marginTop: 8 }}>
        {notFoundHeadline({ extended: extendedNow, expired: expiredHeadline })}
      </h1>
      {expiredHeadline ? (
        <ExpiredCardCopy dates={expiredDates} selfServe={extensionSelfServe === true} />
      ) : !extendedNow ? (
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          This link may have expired or isn't valid. Call us at{' '}
          <a href={`tel:${WAVES_PHONE_TEL}`} style={{ color: COLORS.blueDark }}>{WAVES_PHONE_DISPLAY}</a>{' '}
          and we'll get you sorted.
        </div>
      ) : null}
      {token && (extensionEligible || requestState !== 'idle') ? (
        requestState === 'extended' ? (
          <>
            <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
              Your estimate has been extended{expiryLabel ? ` through ${expiryLabel}` : ' by 7 days'}.
              {freshLinkSentence}
            </div>
            {onExtended ? (
              <button
                type="button"
                onClick={onExtended}
                style={{
                  minHeight: 48,
                  border: 0,
                  borderRadius: 10,
                  padding: '0 24px',
                  marginTop: 16,
                  background: ESTIMATE_BUTTON_BG,
                  color: COLORS.white,
                  fontSize: 16,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                View your estimate
              </button>
            ) : null}
          </>
        ) : requestState === 'requested' ? (
          <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 20, lineHeight: 1.5, fontWeight: 600 }}>
            Request sent — we've let our office know you'd like more time on this estimate. We'll reach out shortly.
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={requestExtension}
              disabled={requestState === 'sending'}
              style={{
                minHeight: 48,
                border: 0,
                borderRadius: 10,
                padding: '0 24px',
                marginTop: 20,
                background: ESTIMATE_BUTTON_BG,
                color: COLORS.white,
                fontSize: 16,
                fontWeight: 700,
                cursor: requestState === 'sending' ? 'not-allowed' : 'pointer',
                opacity: requestState === 'sending' ? 0.8 : 1,
              }}
            >
              {extensionButtonLabel({ expired: expiredHeadline, selfServe: extensionSelfServe === true, sending: requestState === 'sending' })}
            </button>
            {requestState === 'failed' ? (
              <div style={{ fontSize: 14, color: ESTIMATE_BODY, marginTop: 10, lineHeight: 1.5 }}>
                We couldn't extend that just now — give us a call and we'll get it done over the phone.
              </div>
            ) : null}
          </>
        )
      ) : null}
    </div>
  );
}

// Mirrors the server-rendered hero's phone display: 10-digit US numbers get
// the (xxx) xxx-xxxx treatment, anything else renders as stored.
function formatCustomerPhone(phone) {
  const raw = String(phone || '').replace(/\D/g, '');
  const digits = raw.length === 11 && raw.startsWith('1') ? raw.slice(1) : raw;
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  return String(phone || '').trim();
}

// Eyebrow type treatment — shared by the "Your estimate · …" kicker and the
// customer-contact lines under the headline (matches the SSR .hero-contact).
const HEADER_EYEBROW_STYLE = {
  fontSize: 14,
  color: ESTIMATE_MUTED,
  letterSpacing: '0.12em',
  textTransform: 'uppercase',
  fontWeight: 700,
};

function headerLayoutStyles(phone) {
  return phone
    ? { wrap: '0 0 10px', eyebrowMb: 4, h1Size: 'clamp(26px, 7vw, 34px)', subMargin: '8px 0 0', contactMt: 8, contactGap: 1, contactSize: 14, metaMt: 6, metaLh: 1.35 }
    : { wrap: '8px 0 20px', eyebrowMb: 8, h1Size: 'clamp(34px, 5vw, 48px)', subMargin: '14px 0 0', contactMt: 12, contactGap: 2, contactSize: 16, metaMt: 10, metaLh: 1.5 };
}

function headerContactLinesFor(nameLine, { address, phoneDisplay, customerEmail, phone }) {
  const clean = (v) => String(v || '').trim();
  if (!phone) return [nameLine, clean(customerEmail), clean(phoneDisplay), clean(address)].filter(Boolean);
  const contactPair = [clean(phoneDisplay), clean(customerEmail)].filter(Boolean).join(' · ');
  return [nameLine, clean(address), contactPair].filter(Boolean);
}

// `headingAs` lets a state that already owns the page's h1 keep this framing
// without a second one. It is presentation-identical -- only the element
// changes -- and exists because the load-error state below renders its own h1
// on the state card.
function Header({ customerFirstName, customerName, customerEmail, customerPhone, address, serviceLabel, headline, eyebrowOverride = null, subline = null, createdAt = null, expiresAt = null, slug = null, headingAs: HeadingTag = 'h1' }) {
  const firstName = customerFirstName || 'there';
  const headlineText = String(headline || UNIVERSAL_HEADLINE).replace('{first}', firstName);
  const phoneDisplay = formatCustomerPhone(customerPhone);
  const nameLine = String(customerName || '').trim();
  const fmtDate = (value) => {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime())
      ? null
      : formatETDate(d, { month: 'long', day: 'numeric', year: 'numeric' });
  };
  const issuedDisplay = fmtDate(createdAt);
  const expiresDisplay = fmtDate(expiresAt);
  const phone = useIsMobile(560);
  const s = headerLayoutStyles(phone);
  const displayedContactLines = headerContactLinesFor(nameLine, { address, phoneDisplay, customerEmail, phone });
  return (
    <div style={{ padding: s.wrap }}>
      <div style={{ ...HEADER_EYEBROW_STYLE, marginBottom: s.eyebrowMb }}>
        {/* The glass eyebrow carries the plan framing itself, so it drops the
            "· {service}" suffix instead of stacking both. */}
        {eyebrowOverride || `Your estimate${serviceLabel ? ` · ${serviceLabel}` : ''}`}
      </div>
      <HeadingTag style={{
        fontSize: s.h1Size,
        fontWeight: 500,
        letterSpacing: '-0.01em',
        lineHeight: 1.1,
        color: ESTIMATE_TEXT,
        margin: 0,
      }}>
        {headlineText}
      </HeadingTag>
      {subline ? (
        <p style={{ margin: s.subMargin, fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.45, maxWidth: '62ch' }}>
          {subline}
        </p>
      ) : null}
      {displayedContactLines.length ? (
        <div style={{ marginTop: s.contactMt, display: 'grid', gap: s.contactGap }}>
          {displayedContactLines.map((line) => (
            <div key={line} data-gt="" style={{ fontSize: s.contactSize, fontWeight: 600, color: ESTIMATE_TEXT, lineHeight: 1.35 }}>{line}</div>
          ))}
        </div>
      ) : null}
      {(slug || issuedDisplay || expiresDisplay) ? (
        <div style={{ marginTop: s.metaMt, fontSize: 14, lineHeight: s.metaLh }}>
          {slug ? (
            <strong data-gt="" style={{ display: 'block', color: ESTIMATE_TEXT, fontWeight: 600 }}>Estimate #: {slug}</strong>
          ) : null}
          {issuedDisplay ? (
            <strong data-gt="" style={{ display: 'block', color: ESTIMATE_TEXT, fontWeight: 600 }}>Estimate issued: {issuedDisplay}</strong>
          ) : null}
          {expiresDisplay ? (
            <strong data-gt="" style={{ display: 'block', color: ESTIMATE_TEXT, fontWeight: 600 }}>Estimate expiration: {expiresDisplay}</strong>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function IntelligenceVisual({ mistingLayout, mistingFailed, onMistingError, exclusionStudio, roofPoints, roofPointsFailed, onRoofPointsError, satelliteUrl, onSatelliteError, address }) {
  if (Boolean(mistingLayout?.imageUrl) && !mistingFailed) return <MistingLayoutCard layout={mistingLayout} address={address} onImageError={onMistingError} />;
  if (hasExclusionStudio(exclusionStudio)) return <ExclusionWorkDiagram studio={exclusionStudio} address={address} variant="card" />;
  if (!roofPointsFailed && hasRoofPoints(roofPoints)) return <RoofPointsCard points={roofPoints} address={address} onImageError={onRoofPointsError} />;
  if (!satelliteUrl) return null;
  return (
    <img src={resolveApiAssetUrl(satelliteUrl)} alt={`Satellite view of ${address || 'your property'}`} loading="lazy" onError={onSatelliteError} style={{ display: 'block', width: '100%', maxHeight: 320, objectFit: 'cover', borderRadius: 10, border: `1px solid ${ESTIMATE_BORDER}`, background: '#F7F5EE' }} />
  );
}

const isIntelligencePhotoReplaced = ({ mistingLayout, mistingFailed, exclusionStudio, roofPoints, roofPointsFailed, fieldFindingPhoto }) => (
  (Boolean(mistingLayout?.imageUrl) && !mistingFailed) || hasExclusionStudio(exclusionStudio) || (!roofPointsFailed && hasRoofPoints(roofPoints)) || hasFieldFindingPhoto(fieldFindingPhoto)
);
function WaveGuardIntelligenceCard({ intelligence, address, copy, showYourWork = null, lockInCta = null, mistingLayout = null, roofPoints, exclusionStudio = null, fieldFindingPhoto = null, noVisitLine }) {
  const phone = useIsMobile(560);
  const [mistingFailed, setMistingFailed] = useState(false); const [roofPointsFailed, setRoofPointsFailed] = useState(false);
  const [failedSatelliteUrl, setFailedSatelliteUrl] = useState(null);
  const findingCard = <FieldFindingPhotoCard photo={fieldFindingPhoto} variant="card" />;
  if (!intelligence) return findingCard;
  const photoReplaced = isIntelligencePhotoReplaced({ mistingLayout, mistingFailed, exclusionStudio, roofPoints, roofPointsFailed, fieldFindingPhoto });
  const metrics = Array.isArray(intelligence.metrics) ? intelligence.metrics : [];
  const signals = Array.isArray(intelligence.signals) ? intelligence.signals : [];
  const satelliteUrl = showYourWork?.overlaySatelliteUrl || intelligence.satelliteUrl;
  const showNoVisitLine = Boolean(noVisitLine) && Boolean(satelliteUrl) && !photoReplaced && failedSatelliteUrl !== satelliteUrl;
  const showYourWorkFacts = Array.isArray(showYourWork?.facts) ? showYourWork.facts : [];
  return (
    <>{findingCard}<section style={estimateCard()}>
      <div style={{ marginBottom: 12 }}>
        <div style={SECTION_KICKER_STYLE}>
          {intelligence.eyebrow || copy?.aiEyebrow || 'Waves AI'}
        </div>
        <h2 style={{
          fontFamily: FONTS.serif,
          fontSize: 24,
          fontWeight: 500,
          lineHeight: 1.2,
          color: ESTIMATE_TEXT,
          margin: 0,
          letterSpacing: 0,
        }}>
          {intelligence.title || copy?.aiTitle || 'Waves AI reviewed your property before pricing this estimate'}
        </h2>
      </div>

      <p className="gc-lead" style={{
        margin: satelliteUrl || photoReplaced || metrics.length ? '0 0 14px' : '0',
        color: '#3F4A65',
        fontSize: 14,
        lineHeight: 1.5,
      }}>
        {intelligence.body || copy?.aiBody || 'We reviewed the available property details and pricing rules before preparing this estimate.'}
      </p>

      <IntelligenceVisual mistingLayout={mistingLayout} mistingFailed={mistingFailed} onMistingError={() => setMistingFailed(true)} exclusionStudio={exclusionStudio} roofPoints={roofPoints} roofPointsFailed={roofPointsFailed} onRoofPointsError={() => setRoofPointsFailed(true)} satelliteUrl={satelliteUrl} onSatelliteError={() => setFailedSatelliteUrl(satelliteUrl)} address={address} />

      {showNoVisitLine ? (
        <div data-testid="no-visit-line" style={{ marginTop: 8, fontSize: 14, color: ESTIMATE_MUTED, lineHeight: 1.5 }}>
          {noVisitLine}
        </div>
      ) : null}

      {showYourWork?.overlaySatelliteUrl && !photoReplaced ? (
        <div style={{ marginTop: 8, fontSize: 14, color: ESTIMATE_MUTED, lineHeight: 1.5 }}>
          Red outline: your property boundary from county records.
        </div>
      ) : null}

      {metrics.length ? (
        <div className="gc-ai-metrics" style={{
          display: 'grid',
          // 3 metrics = one row of 3 (owner 2026-07-10 — auto-fit orphaned
          // the third tile onto its own row); any other count keeps the
          // responsive auto-fit grid (4 wraps 2×2 on phones).
          gridTemplateColumns: metrics.length === 3
            ? 'repeat(3, 1fr)'
            : 'repeat(auto-fit, minmax(132px, 1fr))',
          gap: 12,
          marginTop: 16,
        }}>
          {metrics.map((metric) => (
            <div
              key={`${metric.label}-${metric.value}`}
              style={estimateInnerBox({ padding: phone ? '10px 10px' : '12px 12px' })}
            >
              <div style={{
                fontSize: 14,
                color: ESTIMATE_MUTED,
                textTransform: 'uppercase',
                letterSpacing: phone ? '0.03em' : '0.06em',
                marginBottom: 2,
              }}>
                {metric.label}
              </div>
              <div style={{
                fontFamily: FONTS.serif,
                fontSize: 16,
                fontWeight: 500,
                color: ESTIMATE_TEXT,
              }}>
                {metric.value}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {/* "Show your work" trust block — mirrors the server-rendered
          .ai-show-work section (facts with friendly source labels, the
          county parcel match line, and the confirm-on-site quality note). */}
      {showYourWork ? (
        <div style={{
          display: 'grid',
          gap: 12,
          marginTop: 16,
          paddingTop: 16,
          borderTop: `1px solid ${ESTIMATE_BORDER}`,
        }}>
          <div style={{
            fontSize: 14,
            color: ESTIMATE_MUTED,
            textTransform: 'uppercase',
            letterSpacing: '0.08em',
            fontWeight: 700,
          }}>
            Where these details came from
          </div>
          {showYourWorkFacts.length ? (
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: 8,
            }}>
              {showYourWorkFacts.map((fact) => (
                <div
                  key={`${fact.label}-${fact.value}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    background: COLORS.white,
                    border: `1px solid ${ESTIMATE_BORDER}`,
                    borderRadius: 10,
                    padding: '12px 12px',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{
                      fontSize: 14,
                      color: ESTIMATE_MUTED,
                      textTransform: 'uppercase',
                      letterSpacing: '0.08em',
                      marginBottom: 4,
                    }}>
                      {fact.label}
                    </div>
                    <div style={{
                      fontFamily: FONTS.serif,
                      fontSize: 18,
                      fontWeight: 500,
                      color: ESTIMATE_TEXT,
                    }}>
                      {fact.value}
                    </div>
                  </div>
                  <span style={{
                    flex: 'none',
                    padding: '4px 8px',
                    borderRadius: 999,
                    background: '#E3F5FD',
                    color: '#065A8C',
                    fontSize: 14,
                    fontWeight: 700,
                    lineHeight: 1,
                    textTransform: 'uppercase',
                    letterSpacing: '0.04em',
                    whiteSpace: 'nowrap',
                  }}>
                    {fact.source}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {showYourWork.parcelLine ? (
            <p style={{ margin: 0, fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
              {showYourWork.parcelLine}
            </p>
          ) : null}
          {showYourWork.qualityNote ? (
            <p style={{ margin: 0, fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
              {showYourWork.qualityNote}
            </p>
          ) : null}
        </div>
      ) : null}

      {signals.length ? (
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 12,
          marginTop: 16,
        }}>
          {signals.map((signal) => (
            <div
              key={signal}
              style={{
                border: `1px solid ${ESTIMATE_BORDER}`,
                /* glass accent blue — the walker recolors text but never
                   border-left, so the old #009CDE survived under glass */
                borderLeft: '4px solid #0A7EC2',
                borderRadius: 10,
                background: COLORS.white,
                padding: '12px 12px',
                color: '#3F4A65',
                fontSize: 16,
                lineHeight: 1.5,
              }}
            >
              {signal}
            </div>
          ))}
        </div>
      ) : null}

      {lockInCta}
    </section></>
  );
}

// The "Welcome back" membership card is RETIRED (owner 2026-08-04): a current
// member's estimate carries no member card at all — the flow is price → slot
// picker → approve, with the member discount itemized inside each section's
// price block (struck-through anchor + "WaveGuard {tier} Discount" row, see
// memberSavingsByServiceKey) and the section corner badge naming the tier.
// estimate.membership still arrives from the server: the price-row
// corroboration and the add-service cross-sell (estimateAddServiceOffer)
// read it. The legacy v1 SSR page keeps renderMembershipBlockHtml — it has
// no in-price savings stack to hand the member story to.

const ESTIMATE_ASK_PROMPTS = [
  'What is included?',
  'How does billing work?',
  'Why this price?',
  'Who is Waves?',
];

// Returning-visitor strip. Renders only when the
// payload carries `returnVisit` (second or later VISIT, sessionized server-
// side). Every change line is server-named from a durable stamp; the strip
// never says "something changed" on its own — and never claims "nothing
// changed" either (pre-push codex P1: only two stamps are recognized, so an
// empty list proves nothing). The empty state just says the page is current. "Text this to someone" is the
// CUSTOMER'S share sheet (navigator.share, else an sms: draft on their phone)
// — never a Waves-sent message.
// `showAsk` — the page passes whether an Ask Waves bar actually renders on
// this presentation: regulated certificate surfaces (WDO / pre-treatment)
// carry no ask bar by contract, and the review-before-booking branch renders
// none, so the action would scroll nowhere (GH codex P1 on #3708).
export function ReturnVisitStrip({ returnVisit, onAsk = scrollToAskSection, showAsk = true }) {
  if (!returnVisit || Number(returnVisit.visitNumber) < 2) return null;
  const lastDate = returnVisit.lastVisitAt ? new Date(returnVisit.lastVisitAt) : null;
  const lastDisplay = lastDate && !Number.isNaN(lastDate.getTime())
    ? formatETDate(lastDate, { month: 'long', day: 'numeric' })
    : null;
  const changes = Array.isArray(returnVisit.changes) ? returnVisit.changes.filter((c) => c && c.label) : [];
  const since = lastDisplay ? ` since ${lastDisplay}` : '';
  // The page's ONE share mechanism (DocumentActionBar's), with the sms:
  // draft as this control's fallback: canonical origin + pathname, so an
  // ?intent=accept or staff-preview marker never rides the shared link (GH
  // codex r6 P1). The href is the same canonical sms: draft for a plain tap.
  const pageUrl = typeof window !== 'undefined' ? canonicalShareUrl() : '';
  const smsHref = `sms:?&body=${encodeURIComponent(pageUrl)}`;
  const share = async (e) => {
    e.preventDefault();
    await shareDocumentLink({ title: 'My Waves estimate', fallback: 'sms', skipWebShareInNativeShell: true });
  };
  const actionStyle = {
    background: 'none', border: 'none', padding: '6px 10px', fontSize: 14, fontWeight: 600,
    color: COLORS.glassNavy, textDecoration: 'underline', cursor: 'pointer',
  };
  return (
    <section data-glass="card" aria-label="Another look" style={{ ...estimateCard(), display: 'grid', gap: 8 }}>
      {/* Estimate-level wording, never "you": the link may be opened by a
          spouse or bookkeeper after the share action, and views carry no
          viewer identity (GH codex P2 on #3708). */}
      <div style={{ ...HEADER_EYEBROW_STYLE }}>Another look</div>
      {changes.length ? (
        <>
          <div style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
            This is visit {returnVisit.visitNumber} to this estimate &mdash; here&rsquo;s what&rsquo;s changed on it{since}:
          </div>
          <ul style={{ margin: 0, paddingLeft: 20, fontSize: 16, color: COLORS.glassNavy, lineHeight: 1.5 }}>
            {changes.map((c, i) => <li key={`${c.kind}-${c.at || i}`}>{c.label}</li>)}
          </ul>
        </>
      ) : (
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
          This is visit {returnVisit.visitNumber} to this estimate{lastDisplay ? ` (the last one was ${lastDisplay})` : ''} &mdash; the estimate below is current as of today.
        </div>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center' }}>
        <a href={smsHref} onClick={share} style={actionStyle}>Text this to someone</a>
        {showAsk ? <button type="button" onClick={onAsk} style={actionStyle}>Ask a question</button> : null}
      </div>
    </section>
  );
}

export function EstimateAskBar({ token, askToken, selectedFrequency, serviceMode = 'recurring', chips, preview = false, glassCard = false }) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  // Abort an in-flight ask on unmount — the AI answer can take several
  // seconds, and its late resolution must not setState (or flash the call-us
  // fallback) against an unmounted bar.
  const askAbortRef = useRef(null);
  useEffect(() => () => { askAbortRef.current?.abort(); }, []);
  const prompts = Array.isArray(chips) && chips.length > 0
    ? chips.map((chip) => String(chip || '').trim()).filter(Boolean).slice(0, 6)
    : ESTIMATE_ASK_PROMPTS;

  const ask = useCallback(async (prompt) => {
    const q = String(prompt ?? question).trim();
    if (preview || !q || asking) return;
    const controller = new AbortController();
    askAbortRef.current = controller;
    setAsking(true);
    setFailed(false);
    setAnswer('Checking...');
    try {
      const response = await fetch(`${API_BASE}/public/estimates/${token}/ask`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(askToken ? { 'X-Estimate-Ask-Token': askToken } : {}),
        },
        body: JSON.stringify({
          question: q,
          selectedFrequency,
          serviceMode,
        }),
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(body.error || 'question_failed');
      setAnswer(body.answer || 'I could not answer that from this estimate.');
      setQuestion('');
    } catch {
      if (controller.signal.aborted) return;
      setFailed(true);
      setAnswer(`I could not answer that right now. Call or text Waves at ${WAVES_PHONE_DISPLAY}.`);
    } finally {
      if (!controller.signal.aborted) setAsking(false);
    }
  }, [asking, askToken, question, selectedFrequency, serviceMode, token, preview]);

  return (
    <section id={ASK_SECTION_ID} tabIndex={-1} {...(glassCard ? { 'data-glass': 'card' } : {})} style={{ ...estimateCard(), display: 'grid', gap: 12, scrollMarginTop: 76, outline: 'none' }}>
      <div>
        <div style={{
          fontSize: 14,
          color: ESTIMATE_MUTED,
          letterSpacing: '0.12em',
          textTransform: 'uppercase',
          fontWeight: 700,
          marginBottom: 8,
        }}>
          Ask Waves
        </div>
        <h2 style={{
          fontFamily: FONTS.serif,
          fontSize: 24,
          fontWeight: 500,
          lineHeight: 1.2,
          color: ESTIMATE_TEXT,
          margin: 0,
          letterSpacing: 0,
        }}>
          {glassCopyActive() ? GLASS_COPY.askTitle : 'Ask Waves'}
        </h2>
        {glassCopyActive() ? (
          <p style={{ margin: '8px 0 0', fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
            {GLASS_COPY.askExcerpt}
          </p>
        ) : null}
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          ask();
        }}
        style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 12, alignItems: 'center' }}
      >
        <input
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Ask about services, pricing, scheduling, or Waves"
          aria-label="Ask Waves about this estimate"
          disabled={preview}
          maxLength={500}
          style={{
            width: '100%',
            minHeight: 48,
            border: '1px solid #CFE7F5',
            borderRadius: 10,
            padding: '12px 16px',
            font: `500 15px/1.35 ${FONT_BODY}`,
            color: ESTIMATE_TEXT,
            background: '#F8FCFE',
                        boxSizing: 'border-box',
          }}
        />
        <button
          type="submit"
          disabled={preview || asking || !question.trim()}
          style={{
            minHeight: 48,
            border: 0,
            borderRadius: 10,
            padding: '0 20px',
            background: ESTIMATE_BUTTON_BG,
            color: COLORS.white,
            fontSize: 16,
            fontWeight: 700,
            cursor: asking || !question.trim() ? 'not-allowed' : 'pointer',
            // Stay clearly navy while disabled — at 0.65 the button read
            // as gray next to the other brand buttons.
            opacity: asking || !question.trim() ? 0.8 : 1,
          }}
        >
          {asking ? 'Asking...' : 'Ask'}
        </button>
      </form>

      <div
        data-glass="soft"
        role="list"
        aria-label="Example questions"
        style={{ display: 'grid', borderRadius: 10, border: '1px solid #CFE7F5', background: '#F8FCFE', padding: '0 14px' }}
      >
        {prompts.map((prompt, i) => (
          <div key={prompt} role="listitem">
          <button
            type="button"
            onClick={() => {
              setQuestion(prompt);
              ask(prompt);
            }}
            disabled={preview || asking}
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr) auto',
              alignItems: 'center',
              gap: 12,
              width: '100%',
              minHeight: 44, // touch audit 2026-07-06
              padding: '10px 0',
              border: 0,
              borderTop: i === 0 ? 0 : '1px solid rgba(4, 57, 94, 0.12)',
              borderRadius: 0,
              background: 'transparent',
              color: ESTIMATE_TEXT,
              fontSize: 14,
              fontWeight: 500,
              lineHeight: 1.35,
              textAlign: 'left',
              cursor: asking ? 'not-allowed' : 'pointer',
              opacity: asking ? 0.65 : 1,
            }}
          >
            <span>{prompt}</span>
            <span aria-hidden="true" style={{ fontSize: 14, fontWeight: 600, color: ESTIMATE_MUTED }}>Ask ›</span>
          </button>
          </div>
        ))}
      </div>

      <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, textAlign: 'center' }}>
        Prefer to read it yourself? See exactly what we apply and why:{' '}
        <a
          href={WAVES_PRODUCTS_SAFETY_URL}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: ESTIMATE_TEXT, fontWeight: 600, whiteSpace: 'nowrap' }}
        >
          Products &amp; Safety
        </a>
      </div>

      {answer ? (
        <div
          aria-live="polite"
          style={{
            borderLeft: `4px solid ${failed ? W.red : ESTIMATE_BUTTON_BG}`,
            background: failed ? '#FFF5F5' : '#F8FCFE',
            borderRadius: 10,
            padding: '12px 16px',
            color: ESTIMATE_TEXT,
            fontSize: 14,
            lineHeight: 1.5,
            whiteSpace: 'pre-line',
          }}
        >
          {answer}
        </div>
      ) : null}
    </section>
  );
}

// `acceptedMode` pins the label to the mode the customer actually accepted
// ('one_time' | 'recurring'): a terminal/success header must not re-offer the
// "X or One-Time X" choice, and an accepted one-time booking on a mixed
// estimate reads "One-Time X", not the default recurring cadence.
export function getServiceLabel(frequency, estimate, pricing, acceptedMode = null) {
  if (estimate?.isOneTimeOnly) {
    // Every billable line belongs in the eyebrow, not just the first —
    // mirrors the SSR page's quotedOneTimeNames.join(' + '). Fee/review rows
    // (inspections, $0 credits, WaveGuard setup) aren't quoted services, but
    // if nothing billable remains they're better than "One-time service".
    const rows = (pricing?.oneTimeBreakdown?.items || [])
      .filter((item) => item && item.kind !== 'discount');
    const billable = rows.filter((item) => !isNonBillableBreakdownRow(item));
    const names = (billable.length ? billable : rows)
      .map((item) => String(item.label || '').trim())
      .filter(Boolean);
    const unique = [...new Set(names)];
    return unique.length ? unique.join(' + ') : 'One-time service';
  }
  // A multi-service plan names every quoted service (SSR parity:
  // quotedServiceNames.join(' + ')) — the per-section cards below carry
  // each service's own cadence, so the eyebrow stays cadence-free here.
  const recurringSections = pricingServices(pricing).filter((section) => section?.isRecurring);
  if (recurringSections.length > 1) {
    return recurringSections.map((section) => displayServiceLabel(section.label) || serviceLabelForKey(section.key)).join(' + ');
  }
  const category = frequencyServiceCategory(frequency, pricing);
  const service = recurringServiceForEstimate(pricing);
  const serviceLabel = displayServiceLabel(service?.label) || serviceLabelForKey(category);
  if (acceptedMode === 'one_time') {
    return `One-Time ${serviceLabel}`;
  }
  if (!acceptedMode && estimate?.showOneTimeOption && (pricing?.anchorOneTimePrice || 0) > 0) {
    const recurringLabel = frequency?.label
      ? (labelAlreadyIncludesService(frequency.label, serviceLabel) ? frequency.label : `${frequency.label} ${serviceLabel}`)
      : serviceLabel;
    return `${recurringLabel} or One-Time ${serviceLabel}`;
  }
  if (frequency?.label) {
    return labelAlreadyIncludesService(frequency.label, serviceLabel)
      ? frequency.label
      : `${frequency.label} ${serviceLabel}`;
  }
  return 'Custom quote';
}

function isPreSlabBreakdownItem(item = {}) {
  const raw = [item.service, item.label, item.name, item.detail]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  return raw.includes('pre slab')
    && (raw.includes('termite') || raw.includes('termiticide') || raw.includes('soil treatment') || raw.includes('termidor'));
}

function isFleaBreakdownItem(item = {}) {
  const raw = [item.service, item.offerKey, item.label, item.name, item.detail]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  return raw.includes('flea');
}

function isGermanRoachCleanoutBreakdownItem(item = {}) {
  if (String(item.service || '').toLowerCase() === 'german_roach') return true;
  const raw = [item.label, item.name, item.displayName].filter(Boolean).join(' ').toLowerCase();
  return raw.includes('german roach') || (raw.includes('roach') && raw.includes('cleanout'));
}

function isBoraCareBreakdownItem(item = {}) {
  if (['bora_care', 'boracare'].includes(String(item.service || '').toLowerCase())) return true;
  const raw = [item.label, item.name, item.displayName]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  return raw.includes('bora care') || raw.includes('boracare');
}

function isWaveGuardSetupBreakdownRow(item = {}) {
  if (item?.service === 'waveguard_setup') return true;
  const raw = [item.label, item.name, item.detail]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  return raw.includes('waveguard setup') || raw.includes('membership setup');
}

// Total for PaymentPreferenceButtons' "one-time services billed separately
// after completion" note. The WaveGuard setup row rides oneTimeBreakdown, but
// it's invoiced up front with the accept (PPB previews it as its own invoice
// line from `setupFee`), so counting it here would claim the same fee a
// second time as an after-completion charge. With showOneTimeOption the
// breakdown is the ALTERNATE one-time price (either/or), not extras on top —
// same gate OneTimeBreakdownCard uses.
export function oneTimeExtrasForPaymentNote(pricing, estimate, serviceMode) {
  if (serviceMode === 'one_time' || estimate?.showOneTimeOption) return 0;
  const breakdown = pricing?.oneTimeBreakdown;
  const total = Number(breakdown?.total) || 0;
  if (total <= 0) return 0;
  // The rodent bait-station setup is invoiced up front too (codex #3591 r33
  // P1) — PPB previews it via extraInvoiceRows, so it is not an "after
  // completion" extra either.
  const setup = (Array.isArray(breakdown?.items) ? breakdown.items : [])
    .filter((row) => isWaveGuardSetupBreakdownRow(row) || isRodentBaitSetupBreakdownRow(row) || isMistingInstallBreakdownRow(row) || isPalmLabTestBreakdownRow(row))
    .reduce((sum, row) => sum + (Number(row.amount ?? row.price ?? row.total) || 0), 0);
  return Math.max(0, Math.round((total - setup) * 100) / 100);
}

// The misting installation rides the one-time breakdown but is invoiced up front with the accept (PPB previews it via
// extraInvoiceRows), so it is not an "after completion" extra either.
export function isMistingInstallBreakdownRow(item = {}) {
  return String(item?.service || '').toLowerCase() === 'mosquito_misting_installation';
}

// The Lethal Bronzing UF lab test pass-through is invoiced up front with the accept (PPB previews it via extraInvoiceRows).
export function isPalmLabTestBreakdownRow(item = {}) {
  return String(item?.service || '').toLowerCase() === 'palm_lethal_bronzing_lab_test';
}

export function isRodentBaitSetupBreakdownRow(item = {}) {
  if (String(item?.service || '').toLowerCase() === 'rodent_bait_setup') return true;
  const raw = [item.label, item.name, item.detail]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  return raw.includes('bait station setup');
}

// Mirrors the server isNonBillableOneTimeRow: inspections, the WaveGuard setup
// fee, and any discount/credit/zero row (amount <= 0) carry no billable service
// of their own. A positive unrecognized charge is intentionally treated as
// billable so it blocks a "Bora-Care-only" classification.
function isNonBillableBreakdownRow(item = {}) {
  const raw = [item.service, item.label, item.name, item.detail]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  if (/(inspection|field review|office review)/.test(raw)) return true;
  if (raw.includes('waveguard setup')) return true;
  const amount = Number(item.amount ?? item.price ?? item.total);
  return Number.isFinite(amount) && amount <= 0;
}

// One-time lawn work: the one_time_lawn engine row plus the lawn specialty
// rows whose keys carry no 'lawn' substring (top-dressing / dethatching /
// plugging) — mirrors serviceCategoryForOneTimeItem's lawn heuristics,
// INCLUDING its rodent-before-lawn ordering: rodent entry-point plugging
// (service 'rodent_plugging') is exclusion work, not turf care (codex P2).
function isLawnOneTimeBreakdownItem(item = {}) {
  // An area add-on is classified by its catalog family, never by its name
  // ("Fire Ant Yard Treatment" matches none of the turf words below).
  if (item.service === 'area_addon') return item.addOnCategory === 'lawn_care';
  const raw = [item.service, item.label, item.name]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  if (/\brodent|\bexclusion\b|entry point/.test(raw)) return false;
  // Turf-curative vocabulary (chinch, webworm, weed, fertilizer, fungicide…)
  // counts as lawn even when the engine row isn't literally named
  // one_time_lawn — a "Chinch Bug Curative" row must not fall through to the
  // pest callback copy (codex r2). `fungus gnats` stays a pest.
  return /\blawn\b|top ?dress|dethatch|\bplugging\b|\bchinch\b|\bsod\s?web\s?worms?\b|\barmy\s?worms?\b|\bgrubs?\b|\bturf\b|\bweed\b|\bfertiliz|\bfungicide\b|\bfungus\b(?!\s*gnats?)|\bfungal\b/.test(raw);
}

function germanRoachVisitPhrase(visits) {
  const n = Number(visits) || 0;
  const words = { 1: 'One visit', 2: 'Two visits', 3: 'Three visits', 4: 'Four visits' };
  return words[n] || (n > 0 ? `${n} visits` : 'Multiple visits');
}

export function oneTimePriceCopy(breakdown = {}, { noGuarantee = false } = {}) {
  const items = Array.isArray(breakdown?.items) ? breakdown.items : [];
  const germanRoachItem = items.find(isGermanRoachCleanoutBreakdownItem);
  if (germanRoachItem) {
    const visitTerms = `${germanRoachVisitPhrase(germanRoachItem.visits)} to break the breeding cycle. Pay on service day, no recurring schedule.`;
    // This card prices every one-time row, so on a noGuaranteeClaims
    // estimate (termite work beside the cleanout) it makes no guarantee.
    return noGuarantee ? visitTerms : `${visitTerms} 100% guaranteed with the Waves Guarantee.`;
  }
  const fleaItems = items.filter(isFleaBreakdownItem);
  if (fleaItems.length > 0) {
    const hasEliminationPackage = fleaItems.some((item) => item.offerKey === 'flea_elimination_two_visit' || Number(item.visits) === 2);
    if (hasEliminationPackage) {
      const visits = 'Includes two interior treatments scheduled about 10-21 days apart.';
      return noGuarantee
        ? visits
        : `${visits} Retreat guarantee applies to treated areas when prep, pet-source, and follow-up requirements are met.`;
    }
    return 'One interior flea treatment for active flea pressure. No retreat warranty included.';
  }
  const preSlabItems = items.filter(isPreSlabBreakdownItem);
  if (preSlabItems.length > 0) {
    const hasExtendedWarranty = preSlabItems.some((item) => {
      const raw = [item.warrantyStatus, item.detail].filter(Boolean).join(' ').toLowerCase();
      if (item.warrantyExtendedSelected === true) return true;
      if (raw.includes('no extended')) return false;
      return raw.includes('extended 5') || raw.includes('5-year') || raw.includes('5yr');
    });
    return 'Includes pre-slab soil treatment for the measured slab area. Certificate/termite-treatment documentation is provided when required. Warranty terms depend on the selected warranty option.'
      + (hasExtendedWarranty ? '' : ' No extended warranty selected.');
  }
  // Bora-Care is a borate wood treatment, not a pest visit — mirror the SSR copy
  // and omit the 30-day pest callback/guarantee line. Gated on Bora-Care-ONLY (like
  // the server hasOnlyBoraCareServiceMix) so a mixed quote with another positive
  // billable row keeps the default callback copy instead of dropping it.
  const boraCareOnly = items.some(isBoraCareBreakdownItem)
    && items.every((it) => isBoraCareBreakdownItem(it) || isNonBillableBreakdownRow(it));
  if (boraCareOnly) {
    return 'Bora-Care is a borate wood treatment applied to the measured attic and surface areas. It treats bare wood for termites, wood-boring beetles, and wood-decay fungi. Pay on the service day, no recurring schedule.';
  }
  // A guarantee-only renewal is a 12-month re-entry warranty with NO service
  // visit — it accepts through the payment-only invoice path, so the default
  // "One visit, pay on service day" copy would contradict the "No appointment
  // needed" acceptance card below it. Gated on guarantee-ONLY (mirrors the
  // server's isRodentGuaranteeOnlyEstimate shape) so a bundled rodent job
  // keeps the visit copy.
  // One-time lawn (e.g. a chinch-bug curative quoted beside the program) is a
  // turf treatment, not a pest-control visit — the default copy's "30-day
  // callback if pests return" is a pest-service term never ratified for lawn
  // work, so the lawn branch states the visit terms without it. Gated
  // lawn-ONLY (like the Bora-Care branch) so mixed quotes keep default copy.
  const lawnOnly = items.some(isLawnOneTimeBreakdownItem)
    && items.every((it) => isLawnOneTimeBreakdownItem(it) || isNonBillableBreakdownRow(it));
  if (lawnOnly) {
    return 'One lawn treatment for the measured turf, pay on service day. No recurring schedule, no tier discount.';
  }
  const rodentGuaranteeOnly = items.some((item) => item?.service === 'rodent_guarantee')
    && items.every((item) => item?.service === 'rodent_guarantee' || isNonBillableBreakdownRow(item));
  if (rodentGuaranteeOnly) {
    // On a noGuaranteeClaims estimate (termite work on an authored proposal)
    // the card states no warranty terms; the row label still names the plan.
    return noGuarantee
      ? 'Annual rodent plan renewal. No service visit to schedule: accept below and we send your invoice.'
      : 'Annual rodent guarantee — 12-month re-entry warranty, renewable annually. No service visit to schedule: accept below and we send your invoice.';
  }
  // A callback period is a guarantee term: an estimate the server marks
  // noGuaranteeClaims (termite, or work it can't classify) states the visit
  // terms without it.
  if (noGuarantee) return 'One visit, pay on service day. No recurring schedule, no tier discount.';
  return 'One visit, pay on service day. No recurring schedule, no tier discount. Includes a 30-day callback period if pests return after this visit.';
}

function SetupFeeCard({ fee, waiverBulletCovered = false }) {
  if (!fee) return null;
  // Under glass, a prepay-waivable setup fee is already stated inside the
  // pest offer stack ("$99 setup disappears with annual billing — waived
  // instantly", glassPestInclusions setup bullet, same waivedWithPrepay
  // eligibility) — rendering this card too said the same thing twice
  // (owner directive 2026-07-05). Hidden ONLY when that bullet actually
  // renders (a pest section exists to carry it — codex rd2: a non-pest
  // estimate with a waivable fee must keep the card or the fee vanishes);
  // non-waivable fees always keep the card.
  if (glassCopyActive() && fee.waivedWithPrepay && waiverBulletCovered) return null;
  return (
    <div style={{
      marginTop: 12,
      marginBottom: 20,
      padding: '16px 16px',
      border: '1px solid #D4CBB8',
      borderRadius: 10,
      background: COLORS.white,
    }}>
      <div style={{ fontSize: 16, fontWeight: 700, color: ESTIMATE_TEXT, lineHeight: 1.35 }}>
        + {fmtMoney(fee.amount)} one-time {fee.label || 'first-visit setup'}
      </div>
      {fee.treatments > 0 ? (
        <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 2, lineHeight: 1.5 }}>
          Includes {fee.treatments} treatment visit{fee.treatments === 1 ? '' : 's'}
        </div>
      ) : null}
      {fee.waivedWithPrepay ? (
        <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 2, lineHeight: 1.5 }}>
          {glassCopyActive() ? GLASS_COPY.setupWaivedNote : 'Waived when you pay the year in full up front.'}
        </div>
      ) : null}
    </div>
  );
}

// Segmented toggle between Recurring and One-time views. Only rendered
// when the estimate has show_one_time_option=true AND oneTimeTotal>0.
// Tap either to switch mode — slider, add-ons, and price card respond
// to the mode change (one-time hides slider + add-ons, shows one-time
// price card content).
// Labels follow the estimate's service category — a lawn-only estimate must
// not offer "One-Time Pest Control" (the 07-15 chinch-bug lawn quote rendered
// pest labels on a lawn program). Bundles and unknown categories keep the
// legacy pest wording: pest is the anchor service there, and unchanged-by-
// default keeps every existing pest estimate rendering byte-identical.
const ONE_TIME_TOGGLE_LABELS = {
  lawn_care: { recurring: 'Recurring Lawn Program', oneTime: 'One-Time Lawn Treatment' },
  mosquito: { recurring: 'Recurring Mosquito Program', oneTime: 'One-Time Mosquito Treatment' },
  tree_shrub: { recurring: 'Recurring Tree & Shrub Care', oneTime: 'One-Time Tree & Shrub Visit' },
};
export function oneTimeToggleLabels(serviceCategory) {
  return ONE_TIME_TOGGLE_LABELS[serviceCategory]
    || { recurring: 'Recurring Pest Control', oneTime: 'One-Time Pest Control' };
}

// Which Good / Better / Best tile the page is on. The tiers are a view over
// two ordinary page states (see OfferTierPicker): 'best' = the estimate as
// quoted; 'pest_only' = lawn removed through the opt-out rail, recurring =
// Better, one-time mode = Good. null when the payload carries no block.
export function selectedOfferTierKey(offerTiers, serviceMode) {
  if (!offerTiers) return null;
  if (offerTiers.state === 'best') return 'best';
  return serviceMode === 'one_time' ? 'good' : 'better';
}

export function OneTimeModeToggle({ mode, oneTimePrice, onChange, disabled = false, serviceCategory = null }) {
  const labels = oneTimeToggleLabels(serviceCategory);
  const pillBase = {
    padding: '12px 16px', borderRadius: 999, fontSize: 14, fontWeight: 600,
    cursor: disabled ? 'wait' : 'pointer', border: 'none', textAlign: 'center', flex: 1,
    transition: docTransition('background', 'color'),
    opacity: disabled ? 0.65 : 1,
  };
  return (
    <div style={{
      background: ESTIMATE_CHROME, borderRadius: 999, padding: 4,
      border: `1px solid ${ESTIMATE_BORDER}`, marginBottom: 20,
      display: 'flex', gap: 4,
      boxShadow: '0 1px 4px rgba(15,23,42,.04)',
    }}>
      <button
        type="button"
        disabled={disabled}
        // The active option is a no-op: a mode change clears the picked visit time.
        onClick={() => { if (mode !== 'recurring') onChange('recurring'); }}
        style={{
          ...pillBase,
          background: mode === 'recurring' ? ESTIMATE_BUTTON_BG : 'transparent',
          color: mode === 'recurring' ? COLORS.white : ESTIMATE_BODY,
        }}
      >{labels.recurring}</button>
      <button
        type="button"
        disabled={disabled}
        onClick={() => { if (mode !== 'one_time') onChange('one_time'); }}
        style={{
          ...pillBase,
          background: mode === 'one_time' ? ESTIMATE_BUTTON_BG : 'transparent',
          color: mode === 'one_time' ? COLORS.white : ESTIMATE_BODY,
        }}
      >{labels.oneTime}</button>
    </div>
  );
}

// When the legacy offer ladder has no candidate for this mix (a mosquito-only
// plan, say) but the server stamped keys addable, the priced card is built
// from the server's stamp — the stamp is the eligibility truth (GH codex r3
// P2). Exported for tests.
export function offerFromAddable(addable = []) {
  const first = (Array.isArray(addable) ? addable : []).find((a) => a && a.key && a.label);
  if (!first) return null;
  return {
    serviceKey: first.key,
    label: first.label,
    title: `Add ${first.label} and save more`,
    body: '',
  };
}

// Confirm panel shared by every "a line joins the plan" moment — a priced add
// (GATE_ESTIMATE_SERVICE_ADD), a customer restore, and a staff-parked offer.
// The dryRun's disclosures show the resulting terms BEFORE the reprice is
// written; the commit echoes previewBasis.
function ServiceJoinConfirmPanel({ label, quote, phase, onConfirm, onCancel, mode = 'add' }) {
  const submitting = phase === 'submitting';
  const restoring = mode === 'restore';
  return (
    <div style={estimateInnerBox({ padding: '14px 16px' })}>
      <div style={{ fontSize: 16, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>
        {restoring ? `Add ${label} back?` : `Add ${label}?`}
      </div>
      {Number(quote.next?.onetimeTotal || 0) !== Number(quote.previous?.onetimeTotal || 0) ? (
        <div style={{ fontSize: 14, color: ESTIMATE_TEXT, lineHeight: 1.55 }}>
          Your first visit becomes{' '}
          <strong>${Number(quote.next?.onetimeTotal || 0).toFixed(2)}</strong>
          {' '}(was ${Number(quote.previous?.onetimeTotal || 0).toFixed(2)}).
        </div>
      ) : null}
      {(quote.disclosures || []).length ? (
        <ul style={{ margin: '10px 0 0', paddingLeft: 18, fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.55 }}>
          {quote.disclosures.map((d, j) => (
            <li key={d.code ? `${d.code}-${j}` : j} style={{ marginBottom: 4 }}>{d.message}</li>
          ))}
        </ul>
      ) : (
        <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.55 }}>
          {restoring ? `${label} comes back at your original quoted terms.` : `${label} joins your plan with no change to your other services.`}
        </div>
      )}
      <div style={{ display: 'flex', gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={onConfirm}
          disabled={submitting}
          style={{
            ...estimateCtaStyle,
            padding: '10px 18px', fontSize: 14,
            opacity: submitting ? 0.6 : 1,
            cursor: submitting ? 'default' : 'pointer',
          }}
        >
          {submitting ? 'Updating…' : restoring ? `Yes, add ${label} back` : `Yes, add ${label}`}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={submitting}
          style={{
            ...estimateSecondaryCtaStyle,
            padding: '10px 18px', fontSize: 14,
            cursor: submitting ? 'default' : 'pointer',
          }}
        >
          Never mind
        </button>
      </div>
    </div>
  );
}

// `priced` (GATE_ESTIMATE_SERVICE_ADD): the server stamped this offer's
// service addable, so the card prices it in place through the opt-out rail
// instead of filing a bundle inquiry for the office. Shape: { phase, quote,
// onPreview, onConfirm, onCancel } — the same optOut state the removal rows
// use.
export function EstimateAddServiceRequestCard({ offer, requestState, onRequest, priced = null }) {
  if (!offer) return null;
  const status = requestState?.status || 'idle';
  const isSubmitting = status === 'submitting';
  const isReceived = status === 'received';
  const isError = status === 'error';
  if (priced) {
    const previewing = priced.phase === 'previewing';
    const showPanel = (priced.phase === 'preview' || priced.phase === 'submitting') && priced.quote;
    return (
      <section style={estimateCard({ padding: 16 })}>
        <div style={{ fontSize: 16, fontWeight: 700, color: ESTIMATE_TEXT, lineHeight: 1.35 }}>
          {offer.title}
        </div>
        <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, marginTop: 4 }}>
          See exactly what {offer.label} adds per application before you decide — nothing changes until you confirm.
        </div>
        {showPanel ? (
          <div style={{ marginTop: 12 }}>
            <ServiceJoinConfirmPanel
              label={offer.label}
              quote={priced.quote}
              phase={priced.phase}
              onConfirm={priced.onConfirm}
              onCancel={priced.onCancel}
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={priced.onPreview}
            disabled={previewing}
            style={{
              margin: '12px auto 0',
              width: 'fit-content',
              minWidth: 220,
              padding: '0 24px',
              minHeight: 44,
              border: 'none',
              borderRadius: 10,
              background: ESTIMATE_BUTTON_BG,
              color: COLORS.white,
              fontSize: 16,
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: previewing ? 'default' : 'pointer',
              opacity: previewing ? 0.72 : 1,
            }}
          >
            {previewing ? 'Checking your price…' : `See my price with ${offer.label}`}
          </button>
        )}
      </section>
    );
  }
  return (
    <section style={estimateCard({ padding: 16 })}>
      {/* Icon chip removed (owner 2026-07-06) — copy carries the offer. */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: ESTIMATE_TEXT, lineHeight: 1.35 }}>
            {offer.title}
          </div>
          <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, marginTop: 4 }}>
            {offer.body}
          </div>
          <button
            type="button"
            onClick={onRequest}
            disabled={isSubmitting || isReceived}
            style={{
              // Centered under the title + body, sized to its label.
              margin: '12px auto 0',
              width: 'fit-content',
              minWidth: 220,
              padding: '0 24px',
              minHeight: 44,
              border: 'none',
              borderRadius: 10,
              background: isReceived ? W.green : ESTIMATE_BUTTON_BG,
              color: COLORS.white,
              fontSize: 16,
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              cursor: isSubmitting || isReceived ? 'default' : 'pointer',
              opacity: isSubmitting ? 0.72 : 1,
            }}
          >
            {/* No plus glyph on the idle label (owner 2026-07-11) — only the
                received state keeps its check. */}
            {isReceived ? <Icon name="check" size={17} strokeWidth={2.4} /> : null}
            {isSubmitting ? 'Sending request...' : isReceived ? 'Request received' : (offer.buttonLabel || `Add ${offer.label}`)}
          </button>
          {isReceived ? (
            <div role="status" style={{
              marginTop: 12,
              background: '#ECFDF5',
              border: '1px solid #86EFAC',
              color: W.green,
              borderRadius: 10,
              padding: '12px 12px',
              fontSize: 14,
              lineHeight: 1.5,
            }}>
              <strong style={{ display: 'block', marginBottom: 2 }}>Request received.</strong>
              {requestState?.message || 'Got it. We are reviewing this service for your property and will follow up with a revised estimate shortly.'}
            </div>
          ) : null}
          {isError ? (
            <div role="alert" style={{
              marginTop: 12,
              background: '#FEF2F2',
              border: `1px solid ${W.red}`,
              color: W.red,
              borderRadius: 10,
              padding: '12px 12px',
              fontSize: 14,
              lineHeight: 1.5,
            }}>
              {requestState?.message || `Could not send the request. Call ${WAVES_PHONE_DISPLAY}.`}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

// Fallback ONLY: a legacy / in-flight tokenized estimate that stored a
// one-time total but no billable breakdown rows must still show its price
// (pre-push P0 on #3521). Every itemized estimate renders
// OneTimeBreakdownCard instead (owner 2026-08-27).
export function OneTimePriceCard({ oneTimePrice, breakdown, noGuarantee = false }) {
  return (
    <div style={estimateCard()}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: FONTS.serif, fontSize: 34, fontWeight: 500, color: ESTIMATE_TEXT, lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>
          {fmtMoney(oneTimePrice)}
        </span>
        <span style={{ fontSize: 16, fontWeight: 500, color: ESTIMATE_MUTED }}>one-time</span>
      </div>
      <div style={{ fontSize: 16, color: '#3F4A65', marginTop: 16, lineHeight: 1.5 }}>
        {oneTimePriceCopy(breakdown, { noGuarantee })}
      </div>
    </div>
  );
}

// Service copy pack (server: estimate-one-time-copy.js, delivered as
// item.copy on the /data contract) — the same outcome + bullet + terms
// shape the recurring PriceCard rows carry, so a one-time service reads
// like a plan card (owner 2026-09-03). Shared by the standalone
// OneTimeBreakdownCard and the rows embedded in a service section.
function oneTimeOutcomeWithoutGuarantee(text, scope = 'none') {
  if (!text) return null;
  // The shipped German-roach outcome appends its guarantee to otherwise
  // useful visit/scope copy in the same sentence. Remove that suffix first,
  // then discard any remaining sentence whose whole point is a guarantee.
  const withoutSuffix = String(text)
    .replace(/,\s*100%\s+guaranteed(?:\s+with the Waves Guarantee)?(?=[.!?]|$)/gi, '')
    .trim();
  const sentences = withoutSuffix.match(/[^.!?]+[.!?]?/g) || [];
  return sentences
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence && copyAllowedInScope(sentence, scope))
    .join(' ')
    .trim() || null;
}

// A row copy under the estimate's guarantee scope ('none' or 'satisfaction';
// shared/estimate-copy-claims.cjs): the claims the scope does not allow are
// removed, the sold scope stays, and a purchased trenching warranty bullet
// is kept.
function oneTimeCopyWithoutGuarantee(copy, item = {}, scope = 'none') {
  if (!copy) return null;
  const retainPurchasedWarranty = hasPurchasedTrenchingWarranty(item);
  // A whole-home exclusion includes its 1-year re-entry guarantee in the price: the row's own flag keeps it.
  const retainReentry = hasIncludedReentryGuarantee(item);
  const reentryTerms = includedReentryTerms(item);
  return {
    ...copy,
    outcome: copyAllowedInScope(copy.outcome, scope) ? copy.outcome : oneTimeOutcomeWithoutGuarantee(copy.outcome, scope),
    includes: Array.isArray(copy.includes)
      ? copy.includes.filter((line) => (
        retainPurchasedWarranty && line === PURCHASED_TRENCHING_WARRANTY_BULLET
      ) || (retainReentry && line === INCLUDED_REENTRY_GUARANTEE_BULLET) || copyAllowedInScope(line, scope))
      : [],
    assurance: scope !== 'none' && copyAllowedInScope(copy.assurance, scope) ? copy.assurance : null,
    terms: copyAllowedInScope(copy.terms, scope) || (reentryTerms && copy.terms === reentryTerms)
      ? copy.terms : retainOptInRenewalInTerms(copy.terms, item, (t) => withoutClaimsOutsideScope(t, scope)),
  };
}

// The scope a component uses: its guaranteeScope prop, else the older
// noGuarantee boolean (true means 'none').
function resolvedGuaranteeScope(scope, noGuarantee) {
  return scope || (noGuarantee ? 'none' : 'all');
}

function OneTimeRowCopy({ copy, item, noGuarantee = false, guaranteeScope: scopeProp = null }) {
  if (!copy) return null;
  const scope = resolvedGuaranteeScope(scopeProp, noGuarantee);
  const visibleCopy = scope === 'all' ? copy : oneTimeCopyWithoutGuarantee(copy, item, scope);
  return (
    <>
      {visibleCopy.outcome ? (
        <div style={{ fontSize: 16, color: '#3F4A65', marginTop: 6, lineHeight: 1.5 }}>
          {visibleCopy.outcome}
        </div>
      ) : null}
      {Array.isArray(visibleCopy.includes) && visibleCopy.includes.length ? (
        <RowInclusions items={visibleCopy.includes} collapsible />
      ) : null}
      {visibleCopy.terms ? (
        <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 10, lineHeight: 1.5 }}>
          {visibleCopy.terms}
        </div>
      ) : null}
    </>
  );
}

// A row priced per application (an area add-on carries priceUnit 'application')
// reads "$X per application" wherever a customer sees its price (AGENTS.md).
// Station setup we do not charge for (server row flag `waived`): named and priced in words, never "$0".
const isNoChargeStationSetup = (item) => item?.service === 'termite_bait_installation' && item.waived === true;

const includedAmountText = (item) => (isNoChargeStationSetup(item) ? 'No charge' : 'Included');

export function oneTimeAmountText(item, amountText) {
  if (isNoChargeStationSetup(item)) return 'No charge';
  return item?.priceUnit === 'application' ? `${amountText} per application` : amountText;
}

// Stable identity for a one-time breakdown row — the exclusion handshake
// between the embedded per-service rows and the standalone card below.
// The identity is the FULL row (service + label + amount + quote state),
// never `service` alone: two rows can share a service (a priced embedded
// install and a quote-required sibling), and a service-only key would drop
// the unembedded sibling from the standalone card so its Quote Required row
// never renders. Serviceless legacy rows (termite "Advance Installation")
// still key on label+amount. Contribution items are the same row objects as
// the breakdown items server-side, so fields match on both sides.
export function oneTimeRowIdentityKey(item = {}) {
  const label = String(item?.label || item?.name || item?.displayName || '').trim().toLowerCase();
  const amount = Number(item?.amount ?? item?.price);
  const quoteState = item?.quoteRequired === true || item?.kind === 'quote_required' ? 'qr' : '';
  return `row:${item?.service || ''}|${label}|${Number.isFinite(amount) ? amount : ''}|${quoteState}`;
}

// One-time lawn specialty rows (engine keys from estimate-one-time-copy.json:
// one_time_lawn, plugging, dethatching, top_dressing) carry the lawn prep &
// service guide too. The server's service-details routes accept 'lawn_care'
// for an estimate carrying any of these rows (estimate-public.js
// ONE_TIME_LAWN_GUIDE_SERVICES) — keep the two lists in step.
const ONE_TIME_LAWN_GUIDE_SERVICES = new Set(['one_time_lawn', 'plugging', 'dethatching', 'top_dressing']);
export function oneTimeLawnGuideOffered(breakdown) {
  return (Array.isArray(breakdown?.items) ? breakdown.items : [])
    .some((item) => item && ONE_TIME_LAWN_GUIDE_SERVICES.has(item.service));
}

export function OneTimeBreakdownCard({ breakdown, excludeServices = [], prepayWaivedServices = [], headlineTotal = null, noGuarantee = false, guaranteeScope: scopeProp = null, serviceDetailsRequest = null }) {
  const scope = resolvedGuaranteeScope(scopeProp, noGuarantee);
  // excludeServices accepts plain service keys (setup-fee callers) and
  // oneTimeRowIdentityKey values (embedded-row callers) — check both.
  const excluded = new Set(excludeServices.filter(Boolean));
  const items = (Array.isArray(breakdown?.items) ? breakdown.items : [])
    .filter((item) => !excluded.has(item?.service) && !excluded.has(oneTimeRowIdentityKey(item)));
  if (items.length === 0) return null;
  // One-time-ONLY pages pass headlineTotal (the big price card's figure).
  // With a single billable row matching it, the row's amount and the total
  // row are pure repeats of the headline (owner 2026-07-23: "$257.00" read
  // three times) — keep the row for the service NAME, drop its dollars.
  const singleHeadlineMatch = headlineTotal != null
    && items.length === 1
    && items[0]?.quoteRequired !== true && items[0]?.kind !== 'quote_required'
    && Math.abs((Number(items[0]?.amount) || 0) - Number(headlineTotal)) < 0.005;
  // Rows whose fee disappears with annual prepay (the WaveGuard setup fee) —
  // fed by pricing.firstVisitFees so the note only shows when the server says
  // the fee is actually waivable. Legacy label-only setup rows carry no
  // `service`, so fall back to the same label match the payment note uses.
  const prepayWaived = new Set(prepayWaivedServices.filter(Boolean));
  const isPrepayWaivedRow = (item) => prepayWaived.size > 0 && (
    prepayWaived.has(item?.service)
    || (prepayWaived.has('waveguard_setup') && isWaveGuardSetupBreakdownRow(item))
  );
  const hasQuoteRequired = items.some((item) => item?.quoteRequired === true || item?.kind === 'quote_required');
  const total = excludeServices.length === 0 && Number.isFinite(Number(breakdown?.total))
    ? Number(breakdown.total)
    : items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
  const totalIsQuoteRequired = hasQuoteRequired && total <= 0;
  const hasTrapOnlyMonitoring = items.some((item) => String(item?.service || '').startsWith('trap_only_'));
  const sectionTitle = hasTrapOnlyMonitoring
    ? (items.every((item) => String(item?.service || '').startsWith('trap_only_')) ? 'Trap-only monitoring plan' : 'Plan services and one-time work')
    : 'One-time services';

  return (
    <div style={estimateCard({ padding: 16 })}>
      <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.navy, marginBottom: 12 }}>
        {sectionTitle}
      </div>
      <div style={{ display: 'grid', gap: 12 }}>
        {items.map((item, i) => {
          const isQuoteRequired = item.quoteRequired === true || item.kind === 'quote_required';
          const amount = Number(item.amount) || 0;
          const isDiscount = !isQuoteRequired && (amount < 0 || item.kind === 'discount');
          const isIncluded = !isQuoteRequired && item.kind === 'included';
          const showPrepayWaiverNote = !isQuoteRequired && !isDiscount && !isIncluded && isPrepayWaivedRow(item);
          const quoteNote = isQuoteRequired ? quoteRequiredReasonNote(item, item.detail || '') : '';
          // Each row states its own service's terms (server termsScope).
          const rowScope = serviceGuaranteeScope(scope, item.termsScope);
          const visibleDetail = copyAllowedInScope(item.detail, rowScope)
            ? item.detail
            : withoutClaimsOutsideScope(item.detail, rowScope, preSlabSelectedWarrantyPart(item));
          return (
            <div key={`${item.service || item.label || 'item'}-${i}`} style={{
              display: 'grid', gridTemplateColumns: '1fr auto', gap: 12,
              alignItems: 'start', paddingBottom: i === items.length - 1 ? 0 : 10,
              borderBottom: i === items.length - 1 ? 'none' : `1px solid ${ESTIMATE_BORDER}`,
            }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, color: COLORS.navy }}>
                  {customerOneTimeLabel(item)}
                </div>
                {visibleDetail ? (
                  <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 2, lineHeight: 1.35 }}>
                    {visibleDetail}
                  </div>
                ) : null}
                <OneTimeRowCopy copy={item.copy} item={item} guaranteeScope={rowScope} />
                {quoteNote ? (
                  <div style={{ fontSize: 14, color: '#92400E', marginTop: 4, lineHeight: 1.35, fontWeight: 700 }}>
                    {quoteNote}
                  </div>
                ) : null}
                {showPrepayWaiverNote ? (
                  <div style={{ fontSize: 14, color: W.green, marginTop: 4, lineHeight: 1.35, fontWeight: 700 }}>
                    * {glassCopyActive() ? GLASS_COPY.setupWaivedNote : 'Waived when you pay the year in full up front.'}
                  </div>
                ) : null}
              </div>
              {singleHeadlineMatch ? null : (
                <div style={{
                  fontSize: 14, fontWeight: 700,
                  color: isQuoteRequired ? W.red : (isDiscount || isIncluded ? W.green : COLORS.navy),
                  whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums',
                }}>
                  {isQuoteRequired ? 'Quote Required' : (isIncluded ? includedAmountText(item) : (isDiscount ? fmtMoneySigned(-Math.abs(amount)) : oneTimeAmountText(item, fmtMoney(Math.abs(amount)))))}
                  {showPrepayWaiverNote ? '*' : ''}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {/* Single-item breakdowns skip the total row (owner 2026-07-23): the
          item line already states the price, so "$199.00 / One-time total
          $199.00" read twice. Quote-required singles keep the status row —
          it carries information the item line doesn't. */}
      {items.length > 1 || totalIsQuoteRequired ? (
        <div style={{
          display: 'flex', justifyContent: 'space-between', gap: 12,
          borderTop: `1px solid ${ESTIMATE_BORDER}`, marginTop: 12, paddingTop: 12,
          fontSize: 16, fontWeight: 700, color: COLORS.navy, fontVariantNumeric: 'tabular-nums',
        }}>
          <span>{totalIsQuoteRequired ? 'Quote status' : 'One-time total'}</span>
          <span style={totalIsQuoteRequired ? { color: W.red } : null}>
            {totalIsQuoteRequired ? 'Quote Required' : fmtMoney(total)}
          </span>
        </div>
      ) : null}
      {totalIsQuoteRequired ? (
        <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 8, lineHeight: 1.5 }}>
          Waves will confirm final pricing before this can be accepted online.
        </div>
      ) : null}
      {/* Lawn prep & service guide for one-time lawn lines (no lawn service
          section renders these rows, so the section's own row never shows).
          Only when the caller opted in — callers skip it when a recurring
          lawn section already carries the row. */}
      <OneTimeGuideRows items={items} serviceDetailsRequest={serviceDetailsRequest} />
    </div>
  );
}

function manualDiscountMonthlyAmount(manualDiscount) {
  if (!manualDiscount) return 0;
  // recurringAmount is the authoritative recurring slice — prefer it over a
  // server-provided monthlyAmount, which older/other bundle paths may still
  // derive from the combined amount that now includes the one-time slice.
  const recurring = Number(manualDiscount.recurringAmount);
  if (Number.isFinite(recurring)) {
    return recurring > 0 ? Math.round((recurring / 12) * 100) / 100 : 0;
  }
  const monthly = Number(manualDiscount.monthlyAmount);
  if (Number.isFinite(monthly) && monthly > 0) return Math.round(monthly * 100) / 100;
  // Legacy estimates saved before the slice fields existed: amount was recurring-only.
  const amount = Number(manualDiscount.amount);
  return Number.isFinite(amount) && amount > 0 ? Math.round((amount / 12) * 100) / 100 : 0;
}

export function CombinedRecurringPriceCard({ combined, selectedFrequency, waveGuardTier }) {
  if (!combined) return null;
  const quoteRequired = selectedFrequency?.quoteRequired === true;
  const quoteReason = quoteRequired ? quoteRequiredReasonText(selectedFrequency || combined) : '';
  const monthly = quoteRequired ? null : (selectedFrequency?.monthly ?? combined.monthlySubtotal);
  const annual = quoteRequired ? null : (selectedFrequency?.annual ?? combined.annualSubtotal);
  const manualDiscount = combined.manualDiscount && Number(combined.manualDiscount.amount) > 0
    ? combined.manualDiscount
    : null;
  const manualDiscountMonthly = manualDiscountMonthlyAmount(manualDiscount);
  // Narrow low-confidence commercial estimate: range the combined recurring total
  // on its aggregate low-confidence share (mirrors PriceCard). The uncertain LOW
  // dollars are FIXED while the exact part moves with the selected cadence, so
  // derive the fraction from the server's raw lowConfidenceMonthly against the
  // SELECTED monthly (band = LOW × pct at every selection); the stamped
  // default-subtotal fraction is only a fallback for older payloads.
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const lowConfidencePct = quoteRequired ? 0 : Number(selectedFrequency?.lowConfidenceRangePct ?? combined.lowConfidenceRangePct) || 0;
  const rawFraction = Number(selectedFrequency?.lowConfidenceFraction ?? combined.lowConfidenceFraction);
  const stampedFraction = Number.isFinite(rawFraction) && rawFraction > 0 ? Math.min(rawFraction, 1) : 1;
  const rawLowMonthly = Number(selectedFrequency?.lowConfidenceMonthly ?? combined.lowConfidenceMonthly);
  const lowConfidenceFraction = Number.isFinite(rawLowMonthly) && rawLowMonthly > 0 && Number(monthly) > 0
    ? Math.min(rawLowMonthly / Number(monthly), 1)
    : stampedFraction;
  const showLowConfidenceRange = lowConfidencePct > 0 && monthly != null && monthly > 0;
  const monthlyBand = showLowConfidenceRange ? monthly * lowConfidenceFraction * lowConfidencePct : 0;
  const rangeLow = showLowConfidenceRange ? round2(monthly - monthlyBand) : null;
  const rangeHigh = showLowConfidenceRange ? round2(monthly + monthlyBand) : null;
  const annualBand = showLowConfidenceRange && annual ? Number(annual) * lowConfidenceFraction * lowConfidencePct : 0;
  const annualRangeLow = showLowConfidenceRange && annual ? round2(Number(annual) - annualBand) : null;
  const annualRangeHigh = showLowConfidenceRange && annual ? round2(Number(annual) + annualBand) : null;
  return (
    <section style={estimateCard()}>
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        gap: 20,
        alignItems: 'flex-start',
        flexWrap: 'wrap',
      }}>
        <div>
          <div style={{
            fontSize: 14,
            fontWeight: 700,
            color: ESTIMATE_MUTED,
            textTransform: 'uppercase',
            letterSpacing: 0.5,
            marginBottom: 8,
          }}>
            Recurring total
          </div>
          <div style={{ fontSize: 16, color: ESTIMATE_MUTED, lineHeight: 1.5 }}>
            Combined recurring services before any one-time items.
          </div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div style={{
                        fontSize: quoteRequired || showLowConfidenceRange ? 34 : PRICE_FONT,
            lineHeight: 1,
            color: ESTIMATE_TEXT,
            fontWeight: 500,
            fontVariantNumeric: 'tabular-nums',
          }}>
            {quoteRequired
              ? 'Quote required'
              : showLowConfidenceRange
              ? `${fmtMoney(rangeLow)}–${fmtMoney(rangeHigh)}`
              : fmtMoney(monthly)}
            {!quoteRequired ? <span style={{ fontFamily: FONT_BODY, fontSize: 20, color: ESTIMATE_MUTED }}> /mo</span> : null}
          </div>
          {!quoteRequired && annual ? (
            <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 8, fontVariantNumeric: 'tabular-nums' }}>
              {showLowConfidenceRange
                ? `${fmtMoney(annualRangeLow)} – ${fmtMoney(annualRangeHigh)} / year`
                : `${fmtMoney(annual)} / year`}
            </div>
          ) : null}
          {showLowConfidenceRange ? (
            <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 8, lineHeight: 1.5, maxWidth: 320 }}>
              Estimated range — we confirm your exact price with a quick site visit.
            </div>
          ) : null}
          {quoteRequired && quoteReason ? (
            <div style={{ fontSize: 14, color: '#92400E', marginTop: 12, lineHeight: 1.5, fontWeight: 700, maxWidth: 320 }}>
              {quoteReason}
            </div>
          ) : null}
          {waveGuardTier ? (
            <div style={{
              display: 'inline-block',
              marginTop: 12,
              padding: '4px 12px',
              ...waveGuardChipStyle(waveGuardTier),
              borderRadius: 6,
              fontSize: 14,
              fontWeight: 700,
            }}>
              WaveGuard {waveGuardTier}
            </div>
          ) : null}
        </div>
      </div>
      {!quoteRequired && manualDiscount && manualDiscountMonthly > 0 ? (
        <div style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: 12,
          alignItems: 'center',
          marginTop: 16,
          padding: '12px 12px',
          border: '1px solid #DCFCE7',
          borderRadius: 10,
          background: '#F0FDF4',
          color: W.green,
          fontSize: 14,
          fontWeight: 700,
          lineHeight: 1.35,
        }}>
          <span>{manualDiscount.label || 'Discount'}</span>
          <strong style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{fmtMoneySigned(-manualDiscountMonthly)} /mo</strong>
        </div>
      ) : null}
    </section>
  );
}

export { BundleTopSummary };

// Monthly average (owner 2026-10-20, option A): the per-service
// "$X a month" lines and the plan average for a multi-service plan, so the
// customer can see the arithmetic. The per-application prices on the cards stay
// the prices; this is an average of the year ("$X/mo" as THE price stays
// banned, and the combined "Plan total" ban below is untouched: nothing here is
// a total the customer pays at once). `model` comes from pageMonthlyAverage and
// its per-service lines add up to the plan line to the cent; a credit prints as
// its own negative line.
export function MonthlyAverageSummary({ model, hasOneTime = false, breakdown = null }) {
  if (!model || !(model.showPlan ?? model.multi)) return null;
  const row = { display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline', fontSize: 16, color: ESTIMATE_TEXT };
  const num = { fontVariantNumeric: 'tabular-nums', textAlign: 'right' };
  if (breakdown) return <ApplicationMonthsSummary model={model} breakdown={breakdown} hasOneTime={hasOneTime} row={row} num={num} />;
  return (
    <section data-monthly-average-summary="" style={estimateCard()}>
      <div style={{ display: 'grid', gap: 8 }}>
        {model.services.map((service) => (
          <div key={service.key} style={row}>
            <span>{service.label}</span>
            <span style={num}>{monthlyText(service.monthly)}</span>
          </div>
        ))}
        {model.credit ? (
          <div style={row}>
            <span>{model.credit.label}</span>
            <span style={num}>{fmtMoneySigned(-model.credit.monthly)} a month</span>
          </div>
        ) : null}
        <div data-monthly-average-plan="" style={{ ...row, fontWeight: 700, paddingTop: 8, borderTop: `1px solid ${W.offWhite}` }}>
          <span>{monthlyAveragePlanLabel(model)}</span>
          <span style={num}>{monthlyText(model.planMonthly)}</span>
        </div>
      </div>
      <div style={{ marginTop: 10, fontSize: 14, color: ESTIMATE_MUTED, lineHeight: 1.5 }}>
        {MONTHLY_AVERAGE_CONTEXT}
        {hasOneTime ? ' One-time charges are not in the average.' : ''}
      </div>
    </section>
  );
}

// Application months (owner 2026-10-21): the per-application
// prices with their cadence, what the customer pays in the months the spaced
// service is applied and in the other months, then the plan average. Every
// amount is one the customer is actually billed except the average, which says
// it is an average. `breakdown` comes from applicationMonthsBreakdown.
function ApplicationMonthsSummary({ model, breakdown, hasOneTime, row, num }) {
  const sub = { fontSize: 14, color: ESTIMATE_MUTED, fontWeight: 500 };
  const heading = { fontSize: 14, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: ESTIMATE_MUTED };
  const monthsRow = (group, attr) => (
    <div {...{ [attr]: '' }} style={row}>
      <span>
        {group.label} ({group.count} a year)
        <div style={sub}>{group.detail}</div>
      </span>
      <span style={num}>{fmtMoney(group.amount)}</span>
    </div>
  );
  return (
    <section data-monthly-average-summary="" data-application-months="" style={estimateCard()}>
      <div style={{ display: 'grid', gap: 8 }}>
        <div style={heading}>Your plan</div>
        {breakdown.services.map((service) => (
          <div key={service.key} style={row}>
            <span>{service.label}</span>
            <span style={num}>
              {fmtMoney(service.perApplication)} per application
              <div style={sub}>{service.cadence}</div>
            </span>
          </div>
        ))}
        <div style={{ ...heading, paddingTop: 8, borderTop: `1px solid ${W.offWhite}` }}>What you pay</div>
        {monthsRow(breakdown.applicationMonths, 'data-application-months-applied')}
        {monthsRow(breakdown.otherMonths, 'data-application-months-other')}
        <div data-monthly-average-plan="" style={{ ...row, fontWeight: 700, paddingTop: 8, borderTop: `1px solid ${W.offWhite}` }}>
          <span>{monthlyAveragePlanLabel(model)}</span>
          <span style={num}>{monthlyText(model.planMonthly)}</span>
        </div>
      </div>
      <div style={{ marginTop: 10, fontSize: 14, color: ESTIMATE_MUTED, lineHeight: 1.5 }}>
        {MONTHLY_AVERAGE_CONTEXT}
        {hasOneTime ? ' One-time charges are not in the average.' : ''}
      </div>
    </section>
  );
}

// Plan-level discount summary for a multi-service plan carrying a plan-wide
// credit (e.g. Referral Credit). The per-service cards quote their WaveGuard-net
// price PRE credit — the credit is applied to the combined plan, not baked into
// each row — so this is the one place the customer sees list subtotal → credit →
// the net they actually pay. Renders ONLY when there's a credit to itemize:
// customer-facing estimates never show a combined "Plan total" (owner rule
// 2026-07-07, re-affirmed 2026-07-23 after a brief same-day reversal).
export function PlanTotalSummary({ combined, selectedFrequency = null, preCreditMonthly = null, planDiscount = null }) {
  if (!combined) return null;
  // The live discount object (selected row first — the server nulls
  // combined.manualDiscount whenever the DEFAULT cadence floor-suppresses the
  // credit — else the default payload's) prices the ranged fallback and
  // corroborates $0 nets; the itemized amounts come from the selected-cadence
  // difference below.
  const liveDiscount = (discount) => (discount && Number(discount.amount) > 0 ? discount : null);
  const manual = liveDiscount(selectedFrequency?.manualDiscount) || liveDiscount(combined.manualDiscount);
  // Render gate: ANY evidence the plan carries a manual credit. Combo rows drop
  // the discount fields and the combinedFrequency overlay keeps only the base
  // row's, so a credit that's suppressed on the default/base row but live in
  // the selected combo's net must gate in via the row's suppressed flag or the
  // payload-level planDiscount — its amount then comes from the diff. A
  // creditless plan carries none of these signals, so reconciliation drift can
  // never conjure a discount line out of nothing.
  const planHasCredit = Boolean(manual)
    || Boolean(selectedFrequency?.manualDiscount)
    || selectedFrequency?.manualDiscountSuppressed === true
    || Boolean(combined.manualDiscount)
    || Boolean(planDiscount);
  // No combined total on a creditless plan — owner rule, re-affirmed
  // 2026-07-23 after a brief same-day reversal: customer-facing estimates
  // never show a "Plan total $X/mo"; the per-application service cards are
  // the only prices. This card exists ONLY to itemize a plan-wide credit.
  if (!planHasCredit) return null;
  const creditLabel = (manual || selectedFrequency?.manualDiscount || combined.manualDiscount || planDiscount)?.label || 'Discount';
  // Quote-required selection: the rest of the estimate hides exact dollars for a
  // quote-required row, so there's no exact subtotal/net to itemize here either.
  if (selectedFrequency?.quoteRequired === true) return null;

  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  // A $0 net is real — a credit can fully comp the plan, and that's exactly when
  // the subtotal → credit → "Your price $0" story matters — so only a
  // negative/non-finite net bails. A zero net must additionally be corroborated
  // by the credit itself before rendering (below).
  const netMonthly = Number(selectedFrequency?.monthly ?? combined.monthlySubtotal);
  if (!Number.isFinite(netMonthly) || netMonthly < 0) return null;

  const row = { display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' };
  const num = { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
  const per = (label) => <span style={{ color: ESTIMATE_MUTED, fontSize: 14, fontWeight: 500 }}> {label}</span>;
  // The derived credit is a MONTHLY slice (subtotal − net below) of a
  // WHOLE-PLAN discount, and this card renders only for multi-service plans
  // (services.length > 1 at the call site) whose combinedFrequency inherits
  // the PRIMARY service's cadence — dividing the plan credit by one service's
  // visit count would assert a per-application figure that is not the
  // discount applied to any application's charge (codex #3128 r4, retiring
  // the r1 numeric path). The credit therefore always renders label-only; the
  // dollar effect is already visible in each service card's discounted price.
  const creditBox = () => (
    <div style={{
      ...row,
      padding: '12px 14px',
      borderRadius: 10,
      border: `1px solid ${W.greenLight}`,
      background: W.successWash,
      color: W.green,
      fontWeight: 700,
      fontSize: 16,
    }}>
      <span>{creditLabel}</span>
      <span style={{ fontWeight: 600, fontSize: 14 }}>Applied to your plan pricing</span>
    </div>
  );

  // Credit = the ACTUAL reduction for the SELECTED cadence: the sum of the
  // pre-credit per-service cards minus the net the accept payload charges.
  // Deriving it as a difference (rather than reading a credit object) is correct
  // for every cadence, cap, and discount type by construction, and guarantees the
  // on-screen subtotal − credit = net reconciles. `preCreditMonthly` is that
  // per-service sum. Both branches below use this so a ranged plan doesn't show a
  // stale default-cadence credit either.
  const subtotalMonthly = round2(Number(preCreditMonthly));
  const hasServiceSum = subtotalMonthly > 0;
  const creditFromDiff = hasServiceSum && subtotalMonthly > netMonthly
    ? round2(subtotalMonthly - netMonthly)
    : null;
  // A $0 net renders only when a plan credit corroborates covering the whole
  // subtotal (1-cent tolerance, same as the split reconciliation): a legacy
  // payload with a zeroed/missing subtotal and an ordinary credit must not
  // render as "fully comped". Corroborate against the LARGEST candidate — a
  // row-level object capped for the BASE cadence must not shadow a payload
  // planDiscount that fully comps the selected combo.
  const corroboratingCreditMonthly = Math.max(
    manualDiscountMonthlyAmount(manual),
    manualDiscountMonthlyAmount(planDiscount),
  );
  if (netMonthly === 0 && corroboratingCreditMonthly < subtotalMonthly - 0.011) return null;

  // Ranged low-confidence (commercial) plan: the page quotes a confirmed-on-site
  // range, not one exact number — but the credit is applied by accept regardless,
  // so keep it visible as a credit-only line rather than printing an exact
  // subtotal/net the rest of the page deliberately avoids. Prefer the selected
  // cadence's difference. Fall back to the plan credit's own amount ONLY when
  // the per-service sum is genuinely unavailable — with a sum in hand, a zero
  // difference means the selected cadence caps/suppresses the credit away, and
  // the fallback would advertise a credit accept won't apply. Same when the
  // selected row itself marks the credit suppressed.
  const lowConfidencePct = Number(selectedFrequency?.lowConfidenceRangePct ?? combined.lowConfidenceRangePct) || 0;
  if (lowConfidencePct > 0) {
    const rangedCredit = hasServiceSum
      ? creditFromDiff
      // Row object first (selection-specific, possibly capped), else the
      // payload planDiscount — the same evidence the render gate accepts, so
      // gating in via planDiscount alone can still price this line.
      : (selectedFrequency?.manualDiscountSuppressed === true ? null : manualDiscountMonthlyAmount(manual || planDiscount));
    if (!(rangedCredit > 0)) return null;
    return (
      <section style={estimateCard()}>
        {creditBox(rangedCredit)}
        <div style={{ marginTop: 10, fontSize: 14, color: ESTIMATE_MUTED, lineHeight: 1.5 }}>
          Applied to your plan — we confirm your exact price with a quick site visit.
        </div>
      </section>
    );
  }

  // Exact case needs the per-service sum to itemize against.
  if (!(creditFromDiff > 0)) return null;
  const creditMonthly = creditFromDiff;
  // Credit-only card (owner directive 2026-07-11): the plan credit stays
  // visible, but a multi-service plan never restates a combined monthly or
  // annual total — per-application pricing on the service cards is the only
  // customer-facing price. The subtotal/net figures above remain solely as
  // reconciliation inputs for the credit amount. The service cards are
  // pre-credit, so the caption points at booking (where accept applies it),
  // not at the card prices.
  return (
    <section style={estimateCard()}>
      {creditBox(creditMonthly)}
      <div style={{ marginTop: 10, fontSize: 14, color: ESTIMATE_MUTED, lineHeight: 1.5 }}>
        Applied to your plan when you book.
      </div>
    </section>
  );
}

// Prominent, escalating hold bar — replaces the old 14px muted CountdownLine
// (the prod incident: a countdown nobody could see and no way to extend it).
// Sits at the top of the review card, sticky so it stays visible while the
// Stripe card sheet/fields are open further down the card. Neutral above
// 3:00, amber (SlotIssueBanner's tones) from 3:00, red-tinted under 1:00 —
// no animation, no modal. `onExtend` renders a "Keep my time" button from
// 3:00 down (SlotIssueBanner's retry-button style); `holdLimitReached` hides
// it and swaps the copy for the hard-ceiling message; `checking` covers the
// brief window where a 0:00 countdown is trying one silent extend before
// falling back to the expired flow.
function HoldCountdownBar({ secondsRemaining, checking = false, holdLimitReached = false, extending = false, onExtend = null, onPickNewTime = null, busy = false, sticky = true }) {
  const m = Math.max(0, Math.floor(secondsRemaining / 60));
  const s = Math.max(0, secondsRemaining % 60);
  const timeLabel = `${m}:${String(s).padStart(2, '0')}`;
  const urgent = secondsRemaining < 60;
  const warm = secondsRemaining < 180;
  const bg = (urgent || holdLimitReached) ? '#fdecea' : warm ? '#fff4e5' : COLORS.white;
  const border = (urgent || holdLimitReached) ? '#e57373' : warm ? '#f5bb5c' : ESTIMATE_BORDER;
  const showButton = warm && !holdLimitReached && !checking && typeof onExtend === 'function';
  // A hold at its 60-minute ceiling cannot be extended again, and an ADOPTED
  // hold's review card offers no "Go back" — so without this the customer sat
  // on a 0:00 screen telling her to pick a new time with no way to do it
  // (codex r3 P2). Offered as soon as the ceiling is known, not only at 0:00:
  // finishing is still possible until the server's grace runs out, and she
  // may prefer to re-pick before then.
  // Hidden while a confirmation is in flight (codex r3 P1), for the same
  // reason "Go back" is disabled then: recovery clears the reservation and
  // unmounts card capture, so a tap during confirmSetup or /accept would
  // race a DELETE against the acceptance it is trying to complete.
  const showPickNewTime = holdLimitReached && !checking && !busy && typeof onPickNewTime === 'function';

  // Threshold-only aria-live announcement (3:00 and 1:00) — not every tick.
  // Reset above 3:00 so an extension that pushes the clock back up can
  // announce the same thresholds again on the way back down. The message is
  // cleared there too, so a stale threshold line never stays in the live region.
  const announcedRef = useRef({ warm: false, urgent: false });
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (secondsRemaining > 180) {
      announcedRef.current = { warm: false, urgent: false };
      setAnnouncement('');
      return;
    }
    if (secondsRemaining <= 60 && !announcedRef.current.urgent) {
      announcedRef.current.urgent = true;
      setAnnouncement('Less than one minute left to keep your held time.');
    } else if (secondsRemaining <= 180 && !announcedRef.current.warm) {
      announcedRef.current.warm = true;
      setAnnouncement('Three minutes left to keep your held time.');
    }
  }, [secondsRemaining]);

  return (
    <div
      // Deliberately NOT role="status" (hold-grace self-audit): an implicit polite live
      // region wrapping a per-second countdown makes assistive tech announce
      // the whole bar every tick. The threshold messages live in the hidden
      // aria-live node below, which is the only thing that should speak.
      style={{
        position: sticky ? 'sticky' : 'static', top: 0, zIndex: 5,
        background: bg, border: `1px solid ${border}`, borderRadius: 10,
        padding: '10px 14px', marginBottom: 16, width: '100%', boxSizing: 'border-box',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12,
      }}
    >
      <span style={{ fontSize: 16, color: COLORS.navy, fontWeight: 600 }}>
        {checking
          ? 'Checking your time…'
          : holdLimitReached
            ? "This time can't be held any longer — finish now or pick a new time."
            : `Your time is held for ${timeLabel}`}
      </span>
      {showPickNewTime ? (
        <button
          type="button"
          onClick={() => onPickNewTime()}
          style={{
            padding: '8px 16px', flexShrink: 0,
            background: COLORS.white, color: COLORS.navy, border: `1px solid ${COLORS.navy}`,
            borderRadius: 8, cursor: 'pointer', fontSize: 14, fontWeight: 600,
          }}
        >Pick a new time</button>
      ) : null}
      {showButton ? (
        <button
          type="button"
          onClick={() => onExtend()}
          disabled={extending}
          style={{
            padding: '8px 16px', flexShrink: 0,
            background: ESTIMATE_BUTTON_BG, color: COLORS.white, border: 'none',
            borderRadius: 8, cursor: extending ? 'wait' : 'pointer', fontSize: 14, fontWeight: 600,
          }}
        >{extending ? 'Extending…' : 'Keep my time'}</button>
      ) : null}
      <div aria-live="polite" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }}>
        {announcement}
      </div>
    </div>
  );
}

// Before the first tick there is no time to show: render nothing, not 0:00.
function HoldCountdownBarWhenTimed(props) {
  return Number.isFinite(props.secondsRemaining) ? <HoldCountdownBar {...props} /> : null;
}

function formatAppointmentLabel(appointment = {}) {
  const date = appointment.scheduledDate
    ? new Date(`${appointment.scheduledDate}T12:00:00Z`).toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      timeZone: 'America/New_York',
    })
    : '';
  // GATE_DAY_ONLY_PROMISE: a day-only visit has no hour; the note stands in its place.
  const time = appointment.windowDisplay || appointment.windowStart || (appointment.day_only ? appointment.arrival_note : '') || '';
  return [date, time].filter(Boolean).join(' · ') || 'Your scheduled appointment';
}

// `appointment.isHold` marks the estimate's OWN uncommitted reservation
// (customer_id is still null), offered through this same shape on a reload.
// Calling that "already on the schedule" is how a customer walked away
// believing she was booked while the hold quietly lapsed (codex r9 P1) — the
// incident this branch exists to fix. A held row gets tentative copy and its
// remaining time, BEFORE payment selection; a committed visit is unchanged.
export function ExistingAppointmentCard({ appointment, secondsRemaining = null, holdLimitReached = false, onPickNewTime = null, busy = false }) {
  // The hold is spent when the server refused another extension or the clock
  // reached zero — either way the configure screen must stop saying it is
  // held (codex r16 P2).
  const holdExhausted = !!appointment?.isHold
    && (holdLimitReached || (Number.isFinite(secondsRemaining) && secondsRemaining <= 0));
  return (
    <div style={estimateCard()}>
      <div style={{ fontSize: 14, fontWeight: 700, color: ESTIMATE_MUTED, textTransform: 'uppercase', letterSpacing: 0.5 }}>
        {appointment?.isHold
          ? (holdExhausted ? 'Time no longer held' : 'Time held for you')
          : 'Existing appointment'}
      </div>
      <div style={{ fontSize: 20, fontWeight: 700, color: ESTIMATE_TEXT, marginTop: 8, lineHeight: 1.35 }}>
        {formatAppointmentLabel(appointment)}
      </div>
      <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 4, lineHeight: 1.5 }}>
        {appointment?.serviceType || 'Service visit'}
      </div>
      <div style={{ fontSize: 14, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
        {appointment?.isHold
          ? (holdExhausted
            // At the ceiling, or out of time, on the CONFIGURE screen — where
            // ReviewPhase's "Pick a new time" is not rendered yet (codex r16
            // P2). Claiming the time is still held here is the same false
            // reassurance the committed-appointment copy was.
            ? 'This time can\'t be held any longer. Pick a new time to finish signing up.'
            : `This time is held while you finish${Number.isFinite(secondsRemaining) && secondsRemaining > 0
              ? ` — ${Math.floor(secondsRemaining / 60)}:${String(secondsRemaining % 60).padStart(2, '0')} left`
              : ''}. It is not booked until you choose how to pay and confirm.`)
          : 'Your visit is already on the schedule. Choose how you want to pay to approve this estimate.'}
      </div>
      {appointment?.isHold && holdExhausted && !busy && typeof onPickNewTime === 'function' ? (
        <button
          type="button"
          onClick={() => onPickNewTime()}
          style={{
            marginTop: 12, padding: '8px 16px',
            background: COLORS.white, color: COLORS.navy, border: `1px solid ${COLORS.navy}`,
            borderRadius: 8, cursor: 'pointer', fontSize: 14, fontWeight: 600,
          }}
        >Pick a new time</button>
      ) : null}
    </div>
  );
}

// Acceptance-deposit Payment Element modal (flat $49/$99, PR #1660).
// `intent` is the POST /deposit-intent response: clientSecret, amount,
// requiredAmount, receivedTotal, paymentIntentId, publishableKey. The PI is
// card-only server-side.
// Surcharge revert (owner ruling 2026-07-13): manual card entry runs the
// two-step /deposit-quote → /deposit-finalize disclosure (credit cards pay
// the 2.9% fee, debit/prepaid pay face value); Apple/Google Pay/Link render
// in an Express Checkout element above the card form and confirm the PI at
// FACE value — Phase-1, the same wallets-surcharge-free rule as PayPageV2.
function DepositModal({ intent, token, onSuccess, onCancel, creditTarget = 'your first invoice' }) {
  // Escape dismisses from anywhere (not only while focus sits inside) and the page behind stays put.
  const dialogRef = useModalFocus(true, () => { if (!submitting) onCancel(); });
  useLockBodyScroll(true);
  const mountRef = useRef(null);
  const expressMountRef = useRef(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [expressAvailable, setExpressAvailable] = useState(false);
  // Pending surcharge quote for the entered card: {quoteToken, base,
  // surcharge, total}. Set after the pricing tap when a fee applies; the
  // confirm tap finalizes it. Cleared on any card edit (stale PM).
  const [quote, setQuote] = useState(null);
  // The Express Checkout handlers live in a mount-time closure ([intent]
  // deps) — route success through a ref so a re-created parent handler
  // (performAccept re-memoizes on its own deps) is never called stale.
  const onSuccessRef = useRef(onSuccess);
  useEffect(() => { onSuccessRef.current = onSuccess; }, [onSuccess]);

  // Accept-gate contract: ensureDepositSatisfied live-verifies the PI and
  // only honors status === 'succeeded' — a processing PI would 402 at
  // accept. So only succeeded advances; processing shows a pending message,
  // and re-taps re-check the PI status instead of re-confirming an
  // in-flight intent.
  const PROCESSING_MSG = 'Your payment is processing — give it a few seconds, then tap Pay again. You will not be charged twice.';

  useEffect(() => {
    let cancelled = false;
    loadStripeSdk().then((StripeCtor) => {
      if (cancelled || !mountRef.current) return;
      const stripe = StripeCtor(intent.publishableKey);
      const elements = stripe.elements({
        clientSecret: intent.clientSecret,
        // Required for the two-step card flow's createPaymentMethod (same
        // as PayPageV2/StatementPayPage) — without it Stripe won't reliably
        // create the PM before /deposit-quote (Codex #2705 P1).
        paymentMethodCreation: 'manual',
        appearance: glassAppearanceActive()
          ? { theme: 'stripe', variables: { borderRadius: '12px', colorPrimary: '#0A7EC2', colorText: '#04395E', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' } }
          : { theme: 'stripe', variables: { borderRadius: '8px', fontFamily: FONTS.body } },
      });
      // Express Checkout — wallets pay the PI at face value (no surcharge;
      // Phase-1 parity with the invoice pay page). googlePay stays 'auto':
      // forcing 'always' renders its button on iOS where the popup flow is
      // blocked and the tap dead-ends (PayPageV2's OR_BIBED_15 trap).
      const express = elements.create('expressCheckout', {
        buttonTheme: { applePay: 'black', googlePay: 'black' },
        buttonType: { applePay: 'buy', googlePay: 'buy' },
        buttonHeight: 48,
        ...EXPRESS_WALLET_OPTIONS,
      });
      express.on('ready', (ev) => {
        if (!cancelled && ev?.availablePaymentMethods) setExpressAvailable(true);
      });
      let expressConfirming = false;
      express.on('confirm', async (event) => {
        if (cancelled || expressConfirming) {
          event?.paymentFailed?.({ reason: 'fail' });
          return;
        }
        expressConfirming = true;
        setError(null);
        setSubmitting(true);
        await runDepositExpressConfirm({
          event,
          apiBase: API_BASE,
          token,
          paymentIntentId: intent.paymentIntentId,
          stripe,
          elements,
          onSuccessRef,
          setError,
          setSubmitting,
          resetLock: () => { expressConfirming = false; },
          processingMsg: PROCESSING_MSG,
        });
      });
      if (expressMountRef.current) express.mount(expressMountRef.current);

      // Manual card entry — wallets hidden here (they live above).
      const paymentElement = elements.create('payment', {
        wallets: { applePay: 'never', googlePay: 'never' },
      });
      paymentElement.mount(mountRef.current);
      paymentElement.on('ready', () => { if (!cancelled) setReady(true); });
      // Any edit invalidates a pending quote — the priced PM is stale.
      paymentElement.on('change', () => { if (!cancelled) setQuote(null); });
      stripeRef.current = stripe;
      elementsRef.current = elements;
    }).catch(() => {
      if (!cancelled) setError('Could not load the secure payment form. Check your connection and try again.');
    });
    return () => { cancelled = true; };
  }, [intent]);

  // Finalize a quoted card payment server-side (the server re-derives the
  // amount from the live PM — the quote token is proof of disclosure, not
  // the pricing authority). 3DS comes back as requiresAction + clientSecret.
  const finalizeQuoted = useCallback(async (activeQuote) => {
    const res = await fetch(`${API_BASE}/public/estimates/${token}/deposit-finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quoteToken: activeQuote.quoteToken }),
    });
    const data = await res.json().catch(() => ({}));
    // Deposit gate flipped off mid-modal — nothing is owed; proceed to
    // accept without a PI (the accept gate re-verifies the policy).
    if (res.status === 409 && data.exemptReason) return null;
    if (!res.ok) throw new Error(data.error || 'Payment did not go through. Try another card.');
    if (data.requiresAction && data.clientSecret) {
      const action = await stripeRef.current.handleNextAction({ clientSecret: data.clientSecret });
      if (action.error) throw new Error(action.error.message || 'Card verification failed. Try another card.');
      if (action.paymentIntent?.status === 'succeeded') return action.paymentIntent.id;
      throw new Error(action.paymentIntent?.status === 'processing' ? PROCESSING_MSG : 'Payment is still pending. Try again in a moment.');
    }
    if (data.status === 'succeeded') return data.paymentIntentId;
    throw new Error(data.status === 'processing' ? PROCESSING_MSG : 'Payment is still pending. Try again in a moment.');
  }, [token]);

  const handlePay = useCallback(async () => {
    if (!stripeRef.current || !elementsRef.current) return;
    setSubmitting(true);
    setError(null);
    try {
      const existing = await stripeRef.current.retrievePaymentIntent(intent.clientSecret);
      if (existing?.paymentIntent?.status === 'succeeded') {
        onSuccess(existing.paymentIntent.id);
        return;
      }
      if (existing?.paymentIntent?.status === 'processing') {
        setError(PROCESSING_MSG);
        setSubmitting(false);
        return;
      }
      if (quote) {
        // Second tap — the disclosed total was on the button.
        const paidId = await finalizeQuoted(quote);
        onSuccess(paidId);
        return;
      }
      // First tap — price the entered card (credit funding pays the fee;
      // debit/prepaid quote $0 and finalize on this same tap).
      // elements.submit() validates + collects the form BEFORE the PM is
      // created — required for the manual-creation flow (PayPageV2 parity).
      const { error: submitError } = await elementsRef.current.submit();
      if (submitError) {
        setError(submitError.message || 'Check your card details and try again.');
        setSubmitting(false);
        return;
      }
      const pmResult = await stripeRef.current.createPaymentMethod({ elements: elementsRef.current });
      if (pmResult.error) {
        setError(pmResult.error.message || 'Check your card details and try again.');
        setSubmitting(false);
        return;
      }
      const res = await fetch(`${API_BASE}/public/estimates/${token}/deposit-quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentIntentId: intent.paymentIntentId, paymentMethodId: pmResult.paymentMethod.id }),
      });
      const priced = await res.json().catch(() => ({}));
      // Deposit gate flipped off mid-modal — nothing owed; proceed without.
      if (res.status === 409 && priced.exemptReason) {
        onSuccess(null);
        return;
      }
      if (!res.ok) throw new Error(priced.error || 'Could not price the deposit payment. Please try again.');
      if (Number(priced.surcharge) > 0) {
        setQuote(priced);
        setSubmitting(false);
        return; // button relabels to the total; next tap confirms
      }
      const paidId = await finalizeQuoted(priced);
      onSuccess(paidId);
    } catch (err) {
      setQuote(null);
      setError(err?.message || 'Payment did not go through. Try again.');
      setSubmitting(false);
    }
  }, [intent, quote, token, finalizeQuoted, onSuccess]);

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Secure payment"
      style={{ position: 'fixed', inset: 0, background: 'rgba(4,57,94,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}
    >
      <div style={{ background: COLORS.white, borderRadius: 16, maxWidth: 440, width: '100%', padding: 24, boxShadow: '0 18px 50px rgba(0,0,0,0.25)', maxHeight: '90vh', overflow: 'auto' }}>
        <div style={{ fontSize: 18, fontWeight: 600, color: COLORS.navy }}>Reserve your appointment</div>
        <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 16px' }}>
          A {fmtMoney(intent.amount)} deposit holds your spot. It is applied to {creditTarget}.
          {Number(intent.receivedTotal) > 0 ? ` (${fmtMoney(intent.receivedTotal)} already received.)` : ''}
        </div>
        <div ref={expressMountRef} />
        {expressAvailable ? (
          <div style={{ textAlign: 'center', fontSize: 14, color: ESTIMATE_BODY, margin: '10px 0' }}>or pay by card</div>
        ) : null}
        <div ref={mountRef} />
        {quote ? (
          <div aria-live="polite" style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, marginTop: 10 }}>
            Credit card payments include a {fmtMoney(quote.surcharge)} processing fee — total {fmtMoney(quote.total)}. Debit cards pay {fmtMoney(quote.base)}.
          </div>
        ) : null}
        {error ? (
          <div role="alert" style={{ color: W.red, fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>{error}</div>
        ) : null}
        <div style={{ display: 'grid', gap: 12, marginTop: 16 }}>
          <button
            type="button"
            onClick={handlePay}
            disabled={!ready || submitting}
            style={{ ...estimateCtaStyle, opacity: !ready || submitting ? 0.6 : 1 }}
          >{submitting ? 'Processing…' : `Pay ${fmtMoney(quote ? quote.total : intent.amount)}${quote ? '' : ' deposit'}`}</button>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            style={estimateSecondaryCtaStyle}
          >Not now</button>
        </div>
      </div>
    </div>
  );
}

// One-time card-on-file hold (dark until ONE_TIME_CARD_HOLD). Mirrors
// DepositModal but captures a card via a SetupIntent — NO money is taken. On a
// succeeded setup the saved card's intent id flows to accept; the card is
// charged the final total on completion, and a flat fee only on a no-show /
// late cancel.
function CardHoldModal({ intent, onSuccess, onCancel }) {
  // Escape dismisses from anywhere (not only while focus sits inside) and the page behind stays put.
  const dialogRef = useModalFocus(true, () => { if (!submitting) onCancel(); });
  useLockBodyScroll(true);
  const mountRef = useRef(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    loadStripeSdk().then((StripeCtor) => {
      if (cancelled || !mountRef.current) return;
      const stripe = StripeCtor(intent.publishableKey);
      const elements = stripe.elements({
        clientSecret: intent.clientSecret,
        appearance: glassAppearanceActive()
          ? { theme: 'stripe', variables: { borderRadius: '12px', colorPrimary: '#0A7EC2', colorText: '#04395E', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' } }
          : { theme: 'stripe', variables: { borderRadius: '8px', fontFamily: FONTS.body } },
      });
      const paymentElement = elements.create('payment');
      paymentElement.mount(mountRef.current);
      paymentElement.on('ready', () => { if (!cancelled) setReady(true); });
      stripeRef.current = stripe;
      elementsRef.current = elements;
    }).catch(() => {
      if (!cancelled) setError('Could not load the secure card form. Check your connection and try again.');
    });
    return () => { cancelled = true; };
  }, [intent]);

  const feeText = fmtMoney(intent.noShowFeeAmount != null ? intent.noShowFeeAmount : 75);
  const windowText = `${intent.cancelWindowHours != null ? intent.cancelWindowHours : 24} hours`;

  const handleSave = useCallback(async () => {
    if (!stripeRef.current || !elementsRef.current) return;
    setSubmitting(true);
    setError(null);
    try {
      // Re-tap after a succeeded setup — honor the captured card instead of
      // re-confirming.
      const existing = await stripeRef.current.retrieveSetupIntent(intent.clientSecret);
      if (existing?.setupIntent?.status === 'succeeded') {
        onSuccess(existing.setupIntent.id);
        return;
      }
      const result = await stripeRef.current.confirmSetup({
        elements: elementsRef.current,
        confirmParams: { return_url: window.location.href },
        redirect: 'if_required',
      });
      if (result.error) {
        setError(result.error.message || 'We could not save that card. Try another card.');
        setSubmitting(false);
        return;
      }
      const si = result.setupIntent;
      if (si && si.status === 'succeeded') {
        onSuccess(si.id);
        return;
      }
      setError('That card could not be saved. Try again in a moment.');
      setSubmitting(false);
    } catch {
      setError('We could not save that card. Try again.');
      setSubmitting(false);
    }
  }, [intent, onSuccess]);

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Secure payment"
      style={{ position: 'fixed', inset: 0, background: 'rgba(4,57,94,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}
    >
      <div style={{ background: COLORS.white, borderRadius: 16, maxWidth: 440, width: '100%', padding: 24, boxShadow: '0 18px 50px rgba(0,0,0,0.25)', maxHeight: '90vh', overflow: 'auto' }}>
        <div style={{ fontSize: 18, fontWeight: 600, color: COLORS.navy }}>Hold your appointment</div>
        <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 16px' }}>
          We won&rsquo;t charge you today. Your card is charged the final total after your visit is completed.
          A {feeText} fee applies only if you cancel within {windowText} or aren&rsquo;t home. Rescheduling is free but doesn&rsquo;t reset the cancellation window.
          {' '}{CARD_SURCHARGE_DISCLOSURE}
        </div>
        <div ref={mountRef} />
        {error ? (
          <div role="alert" style={{ color: W.red, fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>{error}</div>
        ) : null}
        <div style={{ display: 'grid', gap: 12, marginTop: 16 }}>
          <button
            type="button"
            onClick={handleSave}
            disabled={!ready || submitting}
            style={{ ...estimateCtaStyle, opacity: !ready || submitting ? 0.6 : 1 }}
          >{submitting ? 'Saving…' : 'Save card & hold my spot'}</button>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            style={estimateSecondaryCtaStyle}
          >Not now</button>
        </div>
      </div>
    </div>
  );
}

// Recurring card-on-file capture (dark until RECURRING_CARD_ON_FILE). Mirrors
// CardHoldModal — a SetupIntent saves the card, NO money is taken here (the
// deposit is its own modal) — but the authorization is Auto Pay: after each
// completed application the saved card is charged automatically. The locked
// card consent text is rendered verbatim behind a checkbox so the server's
// consent snapshot records exactly what the customer agreed to.
// prepay: in-lane annual-prepay accept (GATE_PREPAY_CARD_AND_CHARGE) — the
// card is charged the 12-month total right after booking, so the modal copy
// and the recorded consent variant must say so (the exact surcharged total
// is quoted in the PREPAY_CHARGE_QUOTE step before any charge).
// onReplace(setupIntentId) → Promise<boolean>: "Use a different payment
// method" after a capture already succeeded — the parent retires the saved
// intent and remounts this modal with a fresh one.
// prepayAfterVisit (GATE_PAF_PREPAY, /data recurringCardPolicy
// .prepayAfterFirstVisit): the annual prepay is charged after the first visit —
// nothing today; the checkbox renders the after_visit_prepay authorization.
// afterVisit (GATE_PAF_EXISTING_CUSTOMERS): existing customer on the
// pay-after-first-visit card rail — the checkbox renders the after_visit_card
// (v12) authorization, the variant the accept records.
// afterVisitSetup (GATE_PAF_SETUP_FEE): the setup fee is billed with the first
// visit — the copy names it and the checkbox renders the after_visit_card text.
export function RecurringCardModal({ intent, onSuccess, onCancel, onReplace, prepay = false, prepayAfterVisit = false, afterVisit = false, paused = false, autopayOff = false, firstInvoiceNow = false, afterVisitSetup = false }) {
  // Escape dismisses from anywhere (not only while focus sits inside) and the page behind stays put.
  const dialogRef = useModalFocus(true, () => { if (!submitting && !replacing) onCancel(); });
  useLockBodyScroll(true);
  const mountRef = useRef(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  const paymentElementRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  // A succeeded REPLAY (the mint returned an intent that already holds a
  // method): there is nothing to enter, so no Payment Element is mounted on
  // the finished intent — the customer continues with what is saved or
  // replaces it. Before this, a re-tap here was a dead end (customer report
  // 2026-09-08: a credit card saved, then no way to switch to a bank account).
  const replay = !!intent?.capturedMethodType && !!intent?.setupIntentId;
  // Stale replay: the element's own retrieve found the intent succeeded but
  // this intent object predates it (no capturedMethodType), so the consent
  // on screen may not match the saved tender — only replacement is offered.
  const [staleReplay, setStaleReplay] = useState(false);
  const [replacing, setReplacing] = useState(false);
  // Tender picked inside the Payment Element — a bank tab only exists when
  // the intent was minted card_or_bank (GATE_ACCEPT_ACH_CAPTURE). Copy and
  // the consent text follow it; the checkbox re-arms on a switch so the
  // recorded ACH authorization is the one that was on screen.
  // A succeeded replay initializes to the tender already on the intent
  // (Codex #3723 r1 P1) — the customer never re-enters it.
  // Bank first (owner 2026-11-01): the Payment Element lists US bank account
  // first when the intent offers it, so a fresh capture starts on bank — the
  // heading, body copy and consent follow the first tab at mount, with no
  // reliance on a Stripe 'change' event.
  const bankOffered = Array.isArray(intent?.paymentMethodTypes) && intent.paymentMethodTypes.includes('us_bank_account');
  const [methodType, setMethodType] = useState(intent?.capturedMethodType || (bankOffered ? 'us_bank_account' : 'card'));
  const bank = methodType === 'us_bank_account';
  // Synchronous mirrors for the save gesture (pre-push Codex P1): a tender
  // switch clears consent inside the change handler itself, and the
  // handler reads the live tick through the ref.
  const methodTypeRef = useRef(methodType);
  const agreedRef = useRef(false);
  const setAgreedSync = (v) => { agreedRef.current = v; setAgreed(v); };
  // The checkbox assents to the RENDERED authorization: a variant change while
  // the modal is open clears it.
  useEffect(() => { agreedRef.current = false; setAgreed(false); }, [prepay, prepayAfterVisit, afterVisitSetup]);

  useEffect(() => {
    let cancelled = false;
    if (replay) {
      setReady(true);
      return undefined;
    }
    loadStripeSdk().then((StripeCtor) => {
      if (cancelled || !mountRef.current) return;
      const stripe = StripeCtor(intent.publishableKey);
      const elements = stripe.elements({
        clientSecret: intent.clientSecret,
        appearance: glassAppearanceActive()
          ? { theme: 'stripe', variables: { borderRadius: '12px', colorPrimary: '#0A7EC2', colorText: '#04395E', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' } }
          : { theme: 'stripe', variables: { borderRadius: '8px', fontFamily: FONTS.body } },
      });
      const paymentElement = elements.create('payment', { paymentMethodOrder: ['us_bank_account', 'card'] });
      paymentElement.mount(mountRef.current);
      paymentElement.on('ready', () => { if (!cancelled) setReady(true); });
      paymentElement.on('change', (event) => {
        if (cancelled) return;
        const next = event?.value?.type || 'card';
        if (next !== methodTypeRef.current) {
          methodTypeRef.current = next;
          setAgreedSync(false);
          setMethodType(next);
        }
      });
      stripeRef.current = stripe;
      elementsRef.current = elements;
      paymentElementRef.current = paymentElement;
    }).catch(() => {
      if (!cancelled) setError('Could not load the secure card form. Check your connection and try again.');
    });
    return () => { cancelled = true; };
  }, [intent, replay]);

  const handleReplace = useCallback(async () => {
    if (!onReplace || !intent?.setupIntentId) return;
    setReplacing(true);
    setError(null);
    // The parent remounts this modal (keyed on the new intent) on success;
    // only the failure path returns here.
    const swapped = await onReplace(intent.setupIntentId);
    if (!swapped) {
      setReplacing(false);
      setError('We could not switch your payment method. Please refresh this page and try again.');
    }
  }, [onReplace, intent]);

  const handleSave = useCallback(async () => {
    if (!agreedRef.current) return;
    if (replay) {
      // Consent was ticked for the tender the server told us is saved; the
      // accept gate re-verifies the intent against Stripe regardless.
      setSubmitting(true);
      onSuccess(intent.setupIntentId, bank ? 'us_bank_account' : 'card');
      return;
    }
    if (!stripeRef.current || !elementsRef.current) return;
    setSubmitting(true);
    setError(null);
    // Lock the Payment Element for the whole confirm (Codex #3723 r2 P1):
    // the tender the consent was ticked for is the one confirmed.
    const lock = (readOnly) => { try { paymentElementRef.current?.update?.({ readOnly }); } catch { /* element gone */ } };
    lock(true);
    try {
      // Re-tap after a succeeded setup — honor the captured card instead of
      // re-confirming.
      const existing = await stripeRef.current.retrieveSetupIntent(intent.clientSecret);
      if (existing?.setupIntent?.status === 'succeeded') {
        // Bank-capable replay with an unresolved captured tender: the
        // consent on screen may not match what Stripe holds — fail closed.
        const replayedTypes = existing.setupIntent.payment_method_types || [];
        if (replayedTypes.includes('us_bank_account') && !intent?.capturedMethodType) {
          lock(false);
          setStaleReplay(true);
          setError('Your payment method was already saved. Choose "Use a different payment method" below, or refresh this page to continue.');
          setSubmitting(false);
          return;
        }
        onSuccess(existing.setupIntent.id, bank ? 'us_bank_account' : 'card');
        return;
      }
      // The consent text version this capture is authorized under, latched
      // for a redirect return (codex #5434 r2 P1).
      latchConsentVersion();
      const result = await stripeRef.current.confirmSetup({
        elements: elementsRef.current,
        confirmParams: { return_url: window.location.href },
        redirect: 'if_required',
      });
      if (result.error) {
        lock(false);
        setError(result.error.message || (bank ? 'We could not save that bank account. Try a card instead.' : 'We could not save that card. Try another card.'));
        setSubmitting(false);
        return;
      }
      const si = result.setupIntent;
      if (si && si.status === 'succeeded') {
        onSuccess(si.id, bank ? 'us_bank_account' : 'card');
        return;
      }
      // Instant-verified banks land 'succeeded' like cards; there is no
      // micro-deposit pending state at accept (GATE_ACCEPT_ACH_CAPTURE).
      lock(false);
      setError(bank
        ? 'That bank account could not be verified instantly. Use a card to finish booking.'
        : 'That card could not be saved. Try again in a moment.');
      setSubmitting(false);
    } catch {
      lock(false);
      setError(bank ? 'We could not save that bank account. Try again or use a card.' : 'We could not save that card. Try again.');
      setSubmitting(false);
    }
  }, [intent, onSuccess, bank, replay]);

  const busy = submitting || replacing;
  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Secure payment"
      data-glass-scrim=""
      style={{ position: 'fixed', inset: 0, background: 'rgba(27,44,91,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}
    >
      {/* data-glass="modal": the estimate page always mounts the glass
          scene, so this dialog picks up the strongest glass surface (owner
          ask 2026-07-12 — Auto Pay mirrors the glass UI); the inline styles
          are the non-glass fallback. */}
      <div data-glass="modal" style={{ background: COLORS.white, borderRadius: 16, maxWidth: 440, width: '100%', padding: 24, boxShadow: '0 18px 50px rgba(0,0,0,0.25)', maxHeight: '90vh', overflow: 'auto' }}>
        <div style={{ fontSize: 18, fontWeight: 600, color: COLORS.navy }}>
          {replay
            ? 'Payment method already saved'
            : prepay
              ? (bankOffered ? 'Save your card or bank account — annual prepay' : 'Save your card — annual prepay')
              // Held cohorts (Auto Pay paused / explicitly off) keep the method
              // on file but are never auto-charged: "Set up Auto Pay" would
              // contradict the body copy below (GitHub Codex #5481 r3 P2).
              : ((paused || autopayOff) ? 'Save a payment method' : 'Set up Auto Pay')}
        </div>
        <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 16px' }}>
          {replay
            ? (prepay && prepayAfterVisit
              ? `Your ${bank ? 'bank account' : 'card'} is already saved for this plan — nothing is charged today. When you continue, we show your exact 12-month total${bank ? ' — bank transfers have no added card surcharge' : ' — including any card surcharge'} — and it is ${bank ? 'debited' : 'charged'} after your first visit.`
              : prepay
              ? `Your ${bank ? 'bank account' : 'card'} is already saved for this plan. When you continue, we show your exact 12-month total${bank ? ' — bank transfers have no added card surcharge' : ' — including any card surcharge'} — before anything is charged.`
              : `Your ${bank ? 'bank account' : 'card'} is already saved for this plan — nothing is charged today.`)
            : (prepay && prepayAfterVisit)
              ? (bank
                ? 'Save your bank account to confirm your plan — nothing is charged today. We show your exact 12-month total before you confirm, and debit it from this account after your first visit. Bank transfers have no added card surcharge.'
                : 'Save your card to confirm your plan — nothing is charged today. We show your exact 12-month total — including any card surcharge — before you confirm, and charge this card after your first visit.')
            : prepay
              ? (bank
                ? 'Save your bank account to confirm your plan. When you confirm, we show your exact 12-month total and debit this account. Bank transfers have no added card surcharge.'
                : 'Save your card to confirm your plan. When you confirm, we show your exact 12-month total — including any card surcharge — and charge this card.')
              : ((paused || autopayOff)
                // Paused / explicitly-off Auto Pay: the method is kept on file
                // but never charged automatically — a pay link follows each visit.
                ? `Save your ${bankOffered ? 'card or bank account' : 'card'} on file to confirm your plan — nothing is charged today. ${firstInvoiceNow ? `${FIRST_INVOICE_AT_CONFIRM_COPY} ` : ''}${paused ? 'Your Auto Pay is paused, so we' : 'We'} send you a pay link after each completed service.`
                : (afterVisitSetup
                  ? (bank
                    ? 'Save your bank account to confirm your recurring plan — nothing is charged today. After your first visit is completed, that visit and your one-time setup fee are debited automatically, then each completed service after that. Bank transfers have no added card surcharge.'
                    : `Save your ${bankOffered ? 'card or bank account' : 'card'} to confirm your recurring plan — nothing is charged today. After your first visit is completed, your card is charged for that visit and your one-time setup fee, then for each completed service after that.`)
                  : (bank
                    ? `Save your bank account to confirm your recurring plan — nothing is charged today. ${firstInvoiceNow ? `${FIRST_INVOICE_AT_CONFIRM_COPY} ` : ''}After each completed service, that service’s amount is debited automatically. Bank transfers have no added card surcharge.`
                    : `Save your ${bankOffered ? 'card or bank account' : 'card'} to confirm your recurring plan — nothing is charged today. ${firstInvoiceNow ? `${FIRST_INVOICE_AT_CONFIRM_COPY} ` : ''}After each completed service, your card is charged that service’s amount automatically.`)))}
        </div>
        <div ref={mountRef} />
        <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', marginTop: 16, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={agreed}
            onChange={(e) => setAgreedSync(e.target.checked)}
            disabled={busy}
            style={{ marginTop: 3, width: 16, height: 16, flex: 'none' }}
          />
          <span style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
            {prepay
              ? (prepayAfterVisit
                ? (bank ? AFTER_VISIT_PREPAY_ACH_CONSENT_TEXT : AFTER_VISIT_PREPAY_CARD_CONSENT_TEXT)
                : (bank ? PREPAY_ACH_CONSENT_TEXT : PREPAY_CARD_CONSENT_TEXT))
              : (bank ? ACH_CONSENT_TEXT : ((afterVisit || afterVisitSetup) ? AFTER_VISIT_CARD_CONSENT_TEXT : CARD_CONSENT_TEXT))}
          </span>
        </label>
        {error ? (
          <div role="alert" style={{ color: W.red, fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>{error}</div>
        ) : null}
        <div style={{ display: 'grid', gap: 12, marginTop: 16 }}>
          <button
            type="button"
            onClick={handleSave}
            disabled={!ready || !agreed || busy}
            style={{ ...estimateCtaStyle, opacity: !ready || !agreed || busy ? 0.6 : 1 }}
          >{submitting
            ? 'Saving…'
            : replay
              ? (bank ? 'Agree & continue with saved bank account' : 'Agree & continue with saved card')
              : (bank ? 'Agree & save bank account' : 'Agree & save card')}</button>
          {(replay || staleReplay) && onReplace ? (
            <button
              type="button"
              onClick={handleReplace}
              disabled={busy}
              style={estimateSecondaryCtaStyle}
            >{replacing ? 'Switching…' : 'Use a different payment method'}</button>
          ) : null}
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            style={estimateSecondaryCtaStyle}
          >Not now</button>
        </div>
      </div>
    </div>
  );
}

// "Does the lawn size look off?" — the customer challenge sheet (owner GO
// 2026-08-12, mockup-approved). Chips + optional note → POST measurement-
// review → the office re-measures. Copy rules: NO tech-visit promise (owner
// ruling — it writes a work order for the field tech) and the estimate
// explicitly stays AS-IS while we re-check (qualified by its normal
// expiration date — a challenge does NOT extend the estimate; codex #3376
// P2: an unqualified validity promise could mislead near expiry). Photo
// upload from the mockup is
// deferred — no public upload path exists on this surface yet.
const MEASUREMENT_REVIEW_CHIPS = [
  { key: 'less_lawn', label: 'We have less lawn than that' },
  { key: 'rock_or_beds', label: 'Part of the yard is rock or beds' },
  { key: 'new_pool_or_landscaping', label: 'New pool or landscaping' },
  { key: 'fenced_area', label: "A fenced area shouldn't be treated" },
  { key: 'bigger', label: "It's bigger than that" },
];

export const TREE_SHRUB_REVIEW_CHIPS = [
  { key: 'different_palm_count', label: 'Palm count looks off' },
  { key: 'leave_palms_out', label: 'Leave palms out' },
  { key: 'smaller_beds', label: 'Plant beds look smaller' },
  { key: 'larger_beds', label: 'Plant beds look larger' },
];

export function treeShrubBasisSummary(measuredBasis) {
  const palms = Number(measuredBasis?.palmCount);
  const hasPalms = Number.isInteger(palms) && palms > 0;
  const bedVal = measuredBasis?.label === 'Plant beds' && measuredBasis?.value ? measuredBasis.value : null;
  const palmText = hasPalms ? `${palms} ${palms === 1 ? 'palm' : 'palms'}` : null;
  if (bedVal && palmText) return `We priced ${palmText} and ${bedVal} of plant beds.`;
  if (bedVal) return `We priced ${bedVal} of plant beds.`;
  if (palmText) return `We priced ${palmText}.`;
  return null;
}

export function parseOptionalPalmCountInput(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^\d{1,3}$/.test(trimmed)) return { value: null, invalid: true };
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 0 || n > 200) return { value: null, invalid: true };
  return { value: n, invalid: false };
}

const DEDUPED_REVIEW_COPY = {
  doneHeading: 'We already have your re-check request',
  doneBody: 'Your earlier request is already with our office and was not overwritten. Call or text us if you want to add another detail while we re-check (your current estimate stays as-is through its normal expiration date).',
};

const MEASUREMENT_REVIEW_COPY = {
  lawn: {
    heading: 'Does the lawn size look off?',
    intro: 'Tell us what we got wrong. We’ll re-measure and send an updated estimate — usually same day.',
    submitLabel: 'Request re-measure',
    doneHeading: 'Got it — we’ll re-check the lawn size',
    doneBody: 'We’ll re-measure and send an updated estimate — usually same day. Your current estimate stays as-is in the meantime (through its normal expiration date).',
    chips: MEASUREMENT_REVIEW_CHIPS,
  },
  tree_shrub: {
    heading: 'Do the palms or plant beds look off?',
    intro: 'Tell us what looks off. We’ll re-check and send an updated estimate — usually same day.',
    submitLabel: 'Request re-check',
    doneHeading: 'Got it — we’ll re-check your palms and plant beds',
    doneBody: 'We’ll re-check and send an updated estimate — usually same day. Your current estimate stays as-is in the meantime (through its normal expiration date).',
    chips: TREE_SHRUB_REVIEW_CHIPS,
  },
};

function ReviewPalmCountField({ inputRef, value, invalid, onChange }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <label htmlFor="measurement-review-palm-count" style={{ display: 'block', fontSize: 14, fontWeight: 600, color: COLORS.glassNavy, marginBottom: 6 }}>
        How many palms do you have? (optional)
      </label>
      <input id="measurement-review-palm-count" ref={inputRef} type="text" inputMode="numeric" pattern="[0-9]*" maxLength={3} value={value} onChange={(e) => onChange(e.target.value)} placeholder="e.g. 6 (enter 0 for none)" style={{ width: '100%', boxSizing: 'border-box', borderRadius: 10, border: `1.5px solid ${invalid ? W.red : ESTIMATE_BORDER}`, padding: '10px 12px', fontSize: 14, fontFamily: 'inherit', color: COLORS.glassNavy }} />
      {invalid ? <div role="alert" style={{ color: W.red, fontSize: 14, marginTop: 4 }}>Enter a whole number from 0 to 200.</div> : null}
    </div>
  );
}

function ReviewChipGroup({ chips, selected, onToggle }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
      {chips.map(({ key, label }) => {
        const on = selected.has(key);
        return <button key={key} type="button" data-glass-pill="" onClick={() => onToggle(key)} aria-pressed={on} style={{ padding: '8px 14px', borderRadius: 999, border: `1.5px solid ${on ? COLORS.glassNavy : ESTIMATE_BORDER}`, background: on ? COLORS.glassNavy : COLORS.white, color: on ? COLORS.white : COLORS.glassNavy, fontSize: 14, cursor: 'pointer' }}>{label}</button>;
      })}
    </div>
  );
}

export function MeasurementReviewSheet({ token, measuredBasis, onClose }) {
  const isTreeShrub = measuredBasis?.scope === 'tree_shrub';
  const scope = isTreeShrub ? 'tree_shrub' : 'lawn';
  const copy = MEASUREMENT_REVIEW_COPY[scope];
  const [selected, setSelected] = useState(() => new Set());
  const [palmCountInput, setPalmCountInput] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [doneCopy, setDoneCopy] = useState(null);
  const [error, setError] = useState('');
  const palmInputRef = useRef(null);
  const dialogRef = useModalFocus(true, () => { if (!submitting) onClose(); });
  useLockBodyScroll(true);

  const parsedPalm = isTreeShrub ? parseOptionalPalmCountInput(palmCountInput) : { value: null, invalid: false };
  const tsSummary = isTreeShrub ? treeShrubBasisSummary(measuredBasis) : null;

  const toggle = (key) => setSelected((prev) => {
    const next = new Set(prev);
    const turningOn = !next.has(key);
    if (turningOn) next.add(key); else next.delete(key);
    if (turningOn && key === 'different_palm_count') setTimeout(() => palmInputRef.current?.focus(), 0);
    return next;
  });

  const submit = async () => {
    if (submitting || parsedPalm.invalid) return;
    setSubmitting(true);
    setError('');
    try {
      // The server derives what the estimate showed from its own authoritative
      // basis — browser-supplied figures are ignored (forgeable), so none are
      // sent (local audit P1).
      const r = await fetch(`${API_BASE}/estimates/${token}/measurement-review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          reasons: Array.from(selected),
          ...(parsedPalm.value !== null ? { reportedPalmCount: parsedPalm.value } : {}),
          note: note.trim() || undefined,
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || 'Request could not be sent. Try again.');
      setDoneCopy(body.deduped === true ? DEDUPED_REVIEW_COPY : copy);
    } catch (err) {
      setError(err.message || 'Request could not be sent. Try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit = !submitting && !parsedPalm.invalid
    && (selected.size > 0 || note.trim().length > 0 || parsedPalm.value !== null);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={copy.heading}
      data-glass-scrim=""
      style={{ position: 'fixed', inset: 0, background: 'rgba(4,57,94,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}
    >
      <div ref={dialogRef} data-glass="modal" style={{ background: COLORS.white, borderRadius: 16, maxWidth: 440, width: '100%', padding: 24, boxShadow: '0 18px 50px rgba(0,0,0,0.25)', maxHeight: '90vh', overflow: 'auto' }}>
        {doneCopy ? (
          <>
            <div style={{ fontSize: 18, fontWeight: 600, color: COLORS.glassNavy }}>{doneCopy.doneHeading}</div>
            <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 16px' }}>
              {doneCopy.doneBody}
            </div>
            {/* data-glass-accent: the gold glass CTA (owner 2026-08-12 —
                primary sheet actions match the estimate's gold CTAs); the
                inline gold is the non-glass fallback. */}
            <button type="button" data-glass-accent="" onClick={onClose} style={{ width: '100%', padding: '12px 16px', borderRadius: 12, border: 'none', background: COLORS.yellow, color: COLORS.glassNavy, fontSize: 16, fontWeight: 700, cursor: 'pointer' }}>
              Done
            </button>
          </>
        ) : (
          <>
            <div style={{ fontSize: 18, fontWeight: 600, color: COLORS.glassNavy }}>{copy.heading}</div>
            <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 14px' }}>
              {tsSummary ? <><strong style={{ color: COLORS.glassNavy }}>{tsSummary}</strong>{' '}</> : null}
              {copy.intro}
            </div>
            <ReviewChipGroup chips={copy.chips} selected={selected} onToggle={toggle} />
            {isTreeShrub ? <ReviewPalmCountField inputRef={palmInputRef} value={palmCountInput} invalid={parsedPalm.invalid} onChange={setPalmCountInput} /> : null}
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={500}
              rows={3}
              placeholder="Anything else we should know? (optional)"
              style={{ width: '100%', boxSizing: 'border-box', borderRadius: 10, border: `1.5px solid ${ESTIMATE_BORDER}`, padding: '10px 12px', fontSize: 14, fontFamily: 'inherit', color: COLORS.glassNavy, resize: 'vertical', marginBottom: 12 }}
            />
            {error ? (
              <div role="alert" style={{ color: W.red, fontSize: 14, lineHeight: 1.5, marginBottom: 12 }}>{error}</div>
            ) : null}
            <div style={{ display: 'grid', gap: 10 }}>
              {/* data-glass-accent: the gold glass CTA (owner 2026-08-12 —
                  primary sheet actions match the estimate's gold CTAs); the
                  inline gold is the non-glass fallback. Disabled state dims
                  via opacity, which the glass override doesn't touch. */}
              <button
                type="button"
                data-glass-accent=""
                onClick={submit}
                disabled={!canSubmit}
                style={{ padding: '12px 16px', borderRadius: 12, border: 'none', background: COLORS.yellow, color: COLORS.glassNavy, fontSize: 16, fontWeight: 700, ...(canSubmit ? { cursor: 'pointer', opacity: 1 } : { cursor: 'default', opacity: 0.55 }) }}
              >
                {submitting ? 'Sending…' : copy.submitLabel}
              </button>
              <button type="button" onClick={onClose} disabled={submitting} style={{ padding: '10px 16px', borderRadius: 10, border: 'none', background: 'none', color: ESTIMATE_BODY, fontSize: 14, cursor: 'pointer' }}>
                Cancel
              </button>
            </div>
            <div style={{ fontSize: 14, color: ESTIMATE_MUTED, lineHeight: 1.5, marginTop: 12, textAlign: 'center' }}>
              Your current estimate stays as-is while we re-check — nothing changes until you see the updated number, and its normal expiration date still applies.
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// Soft exit (GATE_ESTIMATE_SOFT_EXIT) — the "Not ready yet?" sheet.
// Chip keys are the API contract (estimate-disposition.js
// CUSTOMER_DECLINE_REASONS / estimate-change-request.js CHANGE_REQUEST_TOPICS
// and STILL_DECIDING_REASONS); labels are the customer's words. Three exits,
// none of which message the customer: a reason-tagged decline (the only one
// that closes the estimate), a change request the office answers with a
// revision, and a "still deciding" signal. The tap on "I'm still deciding"
// writes one activity row; the step after it asks what would help, and a
// reason sent there goes to the office on one bell (Skip sends nothing more).
// The sheet's words are owner-approved (2026-11-21, estimate page changes,
// change 1): change them only on the owner's word.
export const SOFT_EXIT_REASONS = [
  { key: 'price', label: 'Too expensive' },
  { key: 'timing', label: 'Not the right time' },
  { key: 'competitor', label: 'Going with someone else' },
  { key: 'not_needed', label: "Don't need it after all" },
  { key: 'other', label: 'Something else' },
];
export const SOFT_EXIT_TOPICS = [
  { key: 'price', label: 'The price' },
  { key: 'services', label: 'Which services are included' },
  { key: 'schedule', label: 'How often you visit' },
  { key: 'other', label: 'Something else' },
];

export const SOFT_EXIT_DECIDING_REASONS = [
  { key: 'price', label: 'A lower price' },
  { key: 'person', label: 'Talking to a person first' },
  { key: 'quotes', label: 'Comparing other quotes' },
  { key: 'timing', label: 'Not the right time yet' },
  { key: 'other', label: 'Something else' },
];

const softExitChipStyle = (on) => ({
  padding: '8px 14px',
  borderRadius: 999,
  border: `1.5px solid ${on ? COLORS.glassNavy : ESTIMATE_BORDER}`,
  background: on ? COLORS.glassNavy : COLORS.white,
  color: on ? COLORS.white : COLORS.glassNavy,
  fontSize: 14,
  cursor: 'pointer',
});
const softExitPrimaryStyle = (enabled) => ({
  padding: '12px 16px', borderRadius: 12, border: 'none', background: COLORS.yellow,
  color: COLORS.glassNavy, fontSize: 16, fontWeight: 700,
  cursor: enabled ? 'pointer' : 'default', opacity: enabled ? 1 : 0.55,
});
const softExitOptionStyle = {
  width: '100%', textAlign: 'left', padding: '14px 16px', borderRadius: 12,
  border: `1.5px solid ${ESTIMATE_BORDER}`, background: COLORS.white,
  color: COLORS.glassNavy, fontSize: 16, fontWeight: 600, cursor: 'pointer',
};
const softExitInputStyle = {
  width: '100%', boxSizing: 'border-box', borderRadius: 10, border: `1.5px solid ${ESTIMATE_BORDER}`,
  padding: '10px 12px', fontSize: 14, fontFamily: 'inherit', color: COLORS.glassNavy,
};

// What the sheet says once an exit is done: [heading, text]. `callPromised`: the customer asked to talk to a person
// and the server answered that the estimate has a phone to call.
function softExitDoneCopy(doneKind, callPromised, expiresDisplay) {
  if (doneKind === 'change') {
    return ['Got it — we’ll send a revised estimate',
      'We’ll take a look and send an updated estimate. Your current one stays as-is in the meantime, through its normal expiration date.'];
  }
  if (doneKind === 'decline') {
    return ['Thanks for letting us know', 'We’ve closed this estimate. If anything changes, call (941) 297-5749 and we’ll put together a fresh one.'];
  }
  if (callPromised) return ['We will call you', expiresDisplay ? `This estimate stays open through ${expiresDisplay}.` : ''];
  return ['No rush', `Take your time${expiresDisplay ? ` — this estimate stays open through ${expiresDisplay}` : ''}. Questions? Call (941) 297-5749.`];
}

const softExitQuietButtonStyle = { padding: '10px 16px', borderRadius: 10, border: 'none', background: 'none', color: ESTIMATE_BODY, fontSize: 14, cursor: 'pointer' };

// The two buttons of the "What would help you decide?" step.
function SoftExitDecidingButtons({ picked, submitting, onSend, onSkip }) {
  const canSend = !submitting && picked;
  return (
    <>
      <button type="button" data-glass-accent="" onClick={onSend} disabled={!canSend} style={softExitPrimaryStyle(canSend)}>
        {submitting ? 'Sending…' : 'Send'}
      </button>
      <button type="button" onClick={onSkip} disabled={submitting} style={softExitQuietButtonStyle}>Skip</button>
    </>
  );
}

export function SoftExitSheet({ token, expiresAt = null, changeEligible = true, onClose, onDeclined }) {
  const [step, setStep] = useState('choose'); // choose | deciding | change | decline | done
  const [doneKind, setDoneKind] = useState(null); // change | still_deciding | decline
  const [topics, setTopics] = useState(() => new Set());
  const [reason, setReason] = useState(null);
  const [help, setHelp] = useState(null); // the picked SOFT_EXIT_DECIDING_REASONS key
  const [callPromised, setCallPromised] = useState(false);
  const [note, setNote] = useState('');
  const [competitorName, setCompetitorName] = useState('');
  const [competitorPrice, setCompetitorPrice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const post = async (path, method, body) => {
    const r = await fetch(`${API_BASE}/estimates/${token}/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(payload?.error || 'That didn’t go through. Try again.');
    return payload;
  };

  const run = async (fn, then) => {
    if (submitting) return;
    setSubmitting(true);
    setError('');
    try {
      await fn();
      then();
    } catch (err) {
      setError(err?.message || 'That didn’t go through. Try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const finish = (kind) => {
    // Skip can follow a reason that failed to send: the closing screen never carries that error.
    setError('');
    setDoneKind(kind);
    setStep('done');
  };
  const submitChange = () => run(() => post('change-request', 'POST', {
    kind: 'change',
    topics: Array.from(topics),
    note: note.trim(),
  }), () => finish('change'));
  // The tap is the signal, as before the reasons step existed: a customer who
  // leaves the sheet on that step has still said "still deciding".
  const startStillDeciding = () => run(
    () => post('change-request', 'POST', { kind: 'still_deciding' }),
    () => goTo('deciding'),
  );
  // "We will call you" shows only on the server's word (callPromised): it read the phone as it saved the reason.
  const sendHelp = () => run(
    async () => {
      const saved = await post('change-request', 'POST', { kind: 'still_deciding', reason: help });
      setCallPromised(saved?.callPromised === true);
    },
    () => finish('still_deciding'),
  );
  const submitDecline = () => run(() => post('decline', 'PUT', {
    reason,
    note: note.trim() || undefined,
    ...(reason === 'competitor' ? {
      competitorName: competitorName.trim() || undefined,
      competitorPrice: competitorPrice.trim() || undefined,
    } : {}),
  }), () => finish('decline'));

  const toggleTopic = (key) => setTopics((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const canSubmitChange = !submitting && note.trim().length > 0;
  const canSubmitDecline = !submitting && !!reason && (reason !== 'other' || note.trim().length > 0);
  // ET-pinned like the header's expiration line (codex P1, PR #2439).
  const expiresDate = expiresAt ? new Date(expiresAt) : null;
  const expiresDisplay = expiresDate && !Number.isNaN(expiresDate.getTime())
    ? formatETDate(expiresDate, { month: 'long', day: 'numeric' })
    : null;

  const close = () => {
    if (submitting) return;
    if (step === 'done' && doneKind === 'decline') onDeclined?.();
    onClose();
  };
  // Shared modal focus manager: initial focus, Tab trapping, restoration to
  // the opener, document-level Escape (GH codex P1 — the partial onKeyDown
  // only saw Escape once focus happened to enter the sheet).
  const dialogRef = useModalFocus(true, close);
  useLockBodyScroll(true);
  // Branch-specific fields never cross branches: a decline explanation must
  // not become a change request, and vice versa (GH codex P2).
  const goTo = (next) => {
    setNote('');
    setReason(null);
    setHelp(null);
    setTopics(new Set());
    setCompetitorName('');
    setCompetitorPrice('');
    setError('');
    setStep(next);
  };

  const [doneHeading, doneText] = softExitDoneCopy(doneKind, callPromised, expiresDisplay);
  const heading = step === 'change' ? 'What would you like changed?'
    : step === 'decline' ? 'What made this a no?'
    : step === 'deciding' ? 'What would help you decide?'
    : step === 'done' ? doneHeading
    : 'Not ready yet?';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={heading}
      data-glass-scrim=""
      style={{ position: 'fixed', inset: 0, background: 'rgba(4,57,94,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}
    >
      <div ref={dialogRef} data-glass="modal" style={{ background: COLORS.white, borderRadius: 16, maxWidth: 440, width: '100%', padding: 24, boxShadow: '0 18px 50px rgba(0,0,0,0.25)', maxHeight: '90vh', overflow: 'auto' }}>
        <div style={{ fontSize: 18, fontWeight: 600, color: COLORS.glassNavy }}>{heading}</div>

        {step === 'choose' ? (
          <>
            <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 14px' }}>
              Tell us where you are. Nothing here sends you a message.
            </div>
            <div style={{ display: 'grid', gap: 10 }}>
              {/* A change request needs a customer the office can answer; an
                  unlinked email-only estimate cannot park one (the server
                  says so via softExitChange), so the branch is withheld
                  rather than failing on submit (GH codex P2). */}
              {changeEligible ? (
                <button type="button" onClick={() => goTo('change')} disabled={submitting} style={softExitOptionStyle}>
                  I&rsquo;d like to change something
                </button>
              ) : null}
              <button type="button" onClick={startStillDeciding} disabled={submitting} style={softExitOptionStyle}>
                {submitting ? 'One moment…' : 'I’m still deciding'}
              </button>
              {/* The other two choices are locked while the still-deciding tap is in flight: its answer moves the
                  sheet to the next step, and must not replace a form the customer opened meanwhile. */}
              <button type="button" onClick={() => goTo('decline')} disabled={submitting} style={softExitOptionStyle}>
                This isn&rsquo;t for me
              </button>
            </div>
          </>
        ) : null}

        {step === 'deciding' ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '14px 0' }}>
            {SOFT_EXIT_DECIDING_REASONS.map(({ key, label }) => (
              // Locked while Send is in flight: the request already carries the picked reason.
              <button key={key} type="button" onClick={() => setHelp(key)} disabled={submitting} aria-pressed={help === key} style={softExitChipStyle(help === key)}>
                {label}
              </button>
            ))}
          </div>
        ) : null}

        {step === 'change' ? (
          <>
            <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 14px' }}>
              We&rsquo;ll send a revised estimate &mdash; usually same day. This one stays as-is until then.
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
              {SOFT_EXIT_TOPICS.map(({ key, label }) => (
                <button key={key} type="button" onClick={() => toggleTopic(key)} aria-pressed={topics.has(key)} style={softExitChipStyle(topics.has(key))}>
                  {label}
                </button>
              ))}
            </div>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={500}
              rows={3}
              placeholder="What should be different?"
              aria-label="What should be different?"
              style={{ ...softExitInputStyle, resize: 'vertical', marginBottom: 12 }}
            />
          </>
        ) : null}

        {step === 'decline' ? (
          <>
            <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 14px' }}>
              Pick the closest reason. This closes the estimate; you can always call for a fresh one.
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
              {SOFT_EXIT_REASONS.map(({ key, label }) => (
                <button key={key} type="button" onClick={() => setReason(key)} aria-pressed={reason === key} style={softExitChipStyle(reason === key)}>
                  {label}
                </button>
              ))}
            </div>
            {reason === 'competitor' ? (
              <div style={{ display: 'grid', gap: 10, marginBottom: 12 }}>
                <input
                  value={competitorName}
                  onChange={(e) => setCompetitorName(e.target.value)}
                  maxLength={120}
                  placeholder="Who did you go with? (optional)"
                  aria-label="Who did you go with?"
                  style={softExitInputStyle}
                />
                <input
                  value={competitorPrice}
                  onChange={(e) => setCompetitorPrice(e.target.value)}
                  inputMode="decimal"
                  maxLength={12}
                  placeholder="Their price, if you don’t mind sharing (optional)"
                  aria-label="Their price"
                  style={softExitInputStyle}
                />
              </div>
            ) : null}
            {reason ? (
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={500}
                rows={2}
                placeholder={reason === 'other' ? 'Tell us a little more' : 'Anything else? (optional)'}
                aria-label={reason === 'other' ? 'Tell us a little more' : 'Anything else?'}
                style={{ ...softExitInputStyle, resize: 'vertical', marginBottom: 12 }}
              />
            ) : null}
          </>
        ) : null}

        {step === 'done' ? (
          <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '8px 0 16px' }}>{doneText}</div>
        ) : null}

        {error ? (
          <div role="alert" style={{ color: W.red, fontSize: 14, lineHeight: 1.5, marginBottom: 12 }}>{error}</div>
        ) : null}

        <div style={{ display: 'grid', gap: 10 }}>
          {step === 'change' ? (
            <button type="button" data-glass-accent="" onClick={submitChange} disabled={!canSubmitChange} style={softExitPrimaryStyle(canSubmitChange)}>
              {submitting ? 'Sending…' : 'Request a revised estimate'}
            </button>
          ) : null}
          {step === 'decline' ? (
            <button type="button" data-glass-accent="" onClick={submitDecline} disabled={!canSubmitDecline} style={softExitPrimaryStyle(canSubmitDecline)}>
              {submitting ? 'Sending…' : 'Close this estimate'}
            </button>
          ) : null}
          {step === 'deciding' ? (
            <SoftExitDecidingButtons picked={!!help} submitting={submitting} onSend={sendHelp} onSkip={() => finish('still_deciding')} />
          ) : null}
          {step === 'done' ? (
            <button type="button" data-glass-accent="" onClick={close} style={softExitPrimaryStyle(true)}>Done</button>
          ) : null}
          {step === 'change' || step === 'decline' ? (
            <button type="button" onClick={() => goTo('choose')} disabled={submitting} style={{ padding: '10px 16px', borderRadius: 10, border: 'none', background: 'none', color: ESTIMATE_BODY, fontSize: 14, cursor: 'pointer' }}>
              Back
            </button>
          ) : null}
          {step === 'choose' ? (
            <button type="button" onClick={close} disabled={submitting} style={{ padding: '10px 16px', borderRadius: 10, border: 'none', background: 'none', color: ESTIMATE_BODY, fontSize: 14, cursor: 'pointer' }}>
              Never mind
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// The sheet's entry point — a quiet text link under the approve area and
// again under the page's ask/support blocks. Rendered only when the payload
// stamped `softExit` (gate on, live row, not a staff preview), so the page
// never offers a write it refuses.
// Under the price (owner 2026-11-21, "ok a"). The first-visit line states the first bill
// as one number before a time is picked: the same setup fee, first application and total
// the "Reserve your spot" box lists afterwards (firstVisitTotalPreview), so that total is
// no surprise. It is one real bill, not a plan total. It exists only on a one-service plan
// (the setup fee is charged on a pest-only or mosquito-only plan, never on a bundle), so
// "each visit after that" is that plan's one per-application price. The link goes down to
// the Ask Waves box, which sits at the end of the page.
// The sentence is the owner-approved one, word for word (decision page, 2026-11-21). "First
// visit" and "Each visit after that" name bills; the unit on every price stays "per
// application" (AGENTS.md). Change these words only on the owner's word.
export function PriceFollowUps({ firstVisit = null, onAsk = null }) {
  if (!firstVisit && !onAsk) return null;
  return (
    <div data-price-follow-ups="" style={{ display: 'grid', gap: 4, justifyItems: 'center', textAlign: 'center', margin: '4px 0 12px' }}>
      {firstVisit ? (
        <div data-first-visit-line="" style={{ fontSize: 16, color: ESTIMATE_TEXT, lineHeight: 1.5 }}>
          First visit: <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(firstVisit.total)}</strong>
          {` (${fmtMoney(firstVisit.firstApplication)} application + ${fmtMoney(firstVisit.setup)} one-time setup).`}
          {` Each visit after that: ${fmtMoney(firstVisit.firstApplication)}.`}
        </div>
      ) : null}
      {onAsk ? (
        <button
          type="button"
          onClick={onAsk}
          style={{ background: 'none', border: 'none', padding: '8px 12px', fontSize: 14, fontWeight: 600, color: ESTIMATE_BODY, textDecoration: 'underline', cursor: 'pointer' }}
        >
          Questions about this estimate? Ask Waves
        </button>
      ) : null}
    </div>
  );
}

function SoftExitLink({ onOpen }) {
  return (
    <div style={{ textAlign: 'center', margin: '4px 0 12px' }}>
      <button
        type="button"
        onClick={onOpen}
        style={{ background: 'none', border: 'none', padding: '8px 12px', fontSize: 14, fontWeight: 600, color: ESTIMATE_BODY, textDecoration: 'underline', cursor: 'pointer' }}
      >
        Not ready yet? Tell us why
      </button>
    </div>
  );
}

/**
 * The acceptance-terms SCOPE this tab renders — and attests on accept — for
 * the served payload and the current service mode (owner ruling
 * 2026-09-30, codex #5434 r1 P0): a 'plan' payload (the Services line
 * carries the annual rate review sentence) swaps in its 'base' lines when
 * the customer toggles the plan to a one-time visit, which has no rate to
 * review; the server re-derives the same scope at accept and refuses a
 * mismatch. Returns null when no terms are served.
 */
export function renderedAcceptanceTermsScope(terms, serviceMode) {
  if (!terms || !terms.line) return null;
  if (terms.scope === 'plan' && serviceMode === 'one_time' && Array.isArray(terms.oneTimeTerms)) return 'base';
  return terms.scope === 'plan' ? 'plan' : 'base';
}

/**
 * Acceptance line + inline "View terms" drawer (GATE_ESTIMATE_ACCEPTANCE_TERMS,
 * owner ruling 2026-08-28: same steps, least words, no extra page). Renders
 * the copy the SERVER served (data.acceptanceTerms) — never a client constant —
 * so what the customer reads is what the accept route records. The Accept
 * tap itself is the acceptance; there is deliberately no checkbox. The
 * drawer is a toggle (same pattern as InlineAutoPayCapture's "View full
 * terms"), never a link off the estimate. The drawer lines follow the
 * rendered scope (renderedAcceptanceTermsScope): a one-time accept of a
 * plan estimate shows the served `oneTimeTerms` instead of the plan lines.
 */
function AcceptanceTermsLine({ terms, serviceMode = 'recurring' }) {
  const [open, setOpen] = useState(false);
  if (!terms || !terms.line) return null;
  const scope = renderedAcceptanceTermsScope(terms, serviceMode);
  const lines = scope === 'base' && terms.scope === 'plan' ? terms.oneTimeTerms : (terms.terms || []);
  const toggleId = 'estimate-acceptance-terms';
  return (
    <div data-testid="acceptance-terms" data-terms-scope={scope} style={{ marginTop: 14, fontSize: 14, lineHeight: 1.5, color: ESTIMATE_BODY }}>
      <span>{terms.line} </span>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={toggleId}
        style={{ background: 'none', border: 'none', padding: 0, fontSize: 14, color: ESTIMATE_TEXT, fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap' }}
      >
        {open ? 'Hide terms' : 'View terms'}
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {open ? <path d="m18 15-6-6-6 6" /> : <path d="m6 9 6 6 6-6" />}
        </svg>
      </button>
      {open ? (
        <div id={toggleId} style={{ ...estimateInnerBox({ padding: '12px 14px', marginTop: 10 }), display: 'grid', gap: 8, fontSize: 14, lineHeight: 1.5, color: ESTIMATE_BODY }}>
          <div style={{ fontSize: 14, letterSpacing: '0.06em', textTransform: 'uppercase', color: ESTIMATE_MUTED, fontWeight: 600 }}>Terms · {terms.version}</div>
          {lines.map((t) => (
            <div key={t.label}><strong style={{ color: ESTIMATE_TEXT }}>{t.label}</strong> — {t.text}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The recorded acceptance on the accepted page: the verbatim line + terms
 * the customer tapped Accept under, and the when / version / device of the
 * tap. This is the surface the onboarding email's "full terms" link lands
 * on (GH Codex P1); the PDF prints the same block. Rendered only when the
 * server served a record (data.acceptance) — nothing for pre-gate accepts.
 */
function AcceptanceRecordCard({ acceptance }) {
  if (!acceptance || !acceptance.termsText) return null;
  const lines = String(acceptance.termsText).split('\n').filter(Boolean);
  const meta = [
    acceptance.acceptedAt ? `Accepted electronically · ${formatETDateTime(acceptance.acceptedAt, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })} ET` : null,
    acceptance.termsVersion ? `Terms ${acceptance.termsVersion}` : null,
    acceptance.device || null,
    acceptance.recordId ? `Record ${acceptance.recordId}` : null,
  ].filter(Boolean);
  return (
    <section style={estimateCard()} data-testid="acceptance-record">
      <div style={{ fontSize: 14, letterSpacing: '0.06em', textTransform: 'uppercase', color: ESTIMATE_MUTED, fontWeight: 600, marginBottom: 10 }}>Service &amp; payment authorization</div>
      <div style={{ display: 'grid', gap: 6, fontSize: 14, lineHeight: 1.5, color: ESTIMATE_BODY }}>
        {lines.map((line, i) => <div key={i}>{line}</div>)}
      </div>
      <div style={{ marginTop: 12, fontSize: 14, lineHeight: 1.5, color: ESTIMATE_MUTED }}>{meta.join(' · ')}</div>
    </section>
  );
}

// Missing-contact capture (owner ruling 2026-09-27): rendered in the same
// card as the Accept button, right above it, only for whichever field(s)
// contactGaps actually says are missing. Last name is required — the
// caller gates confirmDisabled on it and this shows the inline error once
// the field has been touched; email is optional/skippable (format is only
// validated when something was typed, which is the caller's job via the
// server's own 400 — this component just collects the value).
export function ContactGapFields({
  gaps = null,
  firstName = '',
  onFirstNameChange,
  onFirstNameBlur,
  firstNameTouched = false,
  lastName = '',
  onLastNameChange,
  onLastNameBlur,
  lastNameTouched = false,
  email = '',
  onEmailChange,
  onEmailBlur,
  emailInvalid = false,
  phone = '',
  onPhoneChange,
  onPhoneSave,
  phoneSaving = false,
  phoneError = '',
  disabled = false,
}) {
  if (!gaps || (!gaps.firstName && !gaps.lastName && !gaps.email && !gaps.phone)) return null;
  const phoneDigits = String(phone).replace(/\D/g, '');
  const phoneReady = phoneDigits.length === 10 || (phoneDigits.length === 11 && phoneDigits.startsWith('1'));
  const firstNameMissing = gaps.firstName && firstNameTouched && !firstName.trim();
  const lastNameMissing = gaps.lastName && lastNameTouched && !lastName.trim();
  return (
    <div style={{ display: 'grid', gap: 12, marginTop: 16 }}>
      {/* Mobile number (owner 2026-10-04): asked only when the estimate has no
          phone and no customer record. It is saved on its own, before the card
          step and the Accept button unlock: the card and the booking are both
          set up against the phone. */}
      {gaps.phone ? (
        <div style={{ display: 'grid', gap: 6 }}>
          <label htmlFor="estimate-contact-phone" style={{ fontSize: 14, fontWeight: 600, color: COLORS.navy }}>Mobile number</label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              id="estimate-contact-phone"
              type="tel"
              value={phone}
              onChange={(e) => onPhoneChange?.(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && phoneReady && !phoneSaving) { e.preventDefault(); onPhoneSave?.(); } }}
              autoComplete="tel"
              inputMode="tel"
              maxLength={20}
              disabled={disabled || phoneSaving}
              aria-required="true"
              aria-invalid={phoneError ? true : undefined}
              aria-describedby="estimate-contact-phone-help"
              placeholder="(941) 555-0142"
              style={{ ...softExitInputStyle, flex: '1 1 180px', minWidth: 0, ...(phoneError ? { borderColor: W.red } : {}) }}
            />
            <button
              type="button"
              onClick={() => onPhoneSave?.()}
              disabled={disabled || phoneSaving || !phoneReady}
              style={{
                minHeight: 44, padding: '0 16px', borderRadius: 10, border: `1px solid ${COLORS.navy}`,
                background: COLORS.navy, color: '#fff', fontSize: 14, fontWeight: 600,
                cursor: disabled || phoneSaving || !phoneReady ? 'default' : 'pointer',
                opacity: disabled || phoneSaving || !phoneReady ? 0.55 : 1,
              }}
            >
              {phoneSaving ? 'Saving…' : 'Save number'}
            </button>
          </div>
          {phoneError ? (
            <span role="alert" style={{ fontSize: 14, color: W.red }}>{phoneError}</span>
          ) : (
            <span id="estimate-contact-phone-help" style={{ fontSize: 14, color: COLORS.navy }}>
              We use it for your appointment reminders and to reach you on service day. Save it to continue.
            </span>
          )}
        </div>
      ) : null}
      {gaps.firstName ? (
        <label style={{ display: 'grid', gap: 6 }}>
          <span style={{ fontSize: 14, fontWeight: 600, color: COLORS.navy }}>First name</span>
          <input
            type="text"
            value={firstName}
            onChange={(e) => onFirstNameChange?.(e.target.value)}
            onBlur={onFirstNameBlur}
            autoComplete="given-name"
            maxLength={50}
            disabled={disabled}
            aria-required="true"
            aria-invalid={firstNameMissing || undefined}
            placeholder="First name"
            style={{ ...softExitInputStyle, ...(firstNameMissing ? { borderColor: W.red } : {}) }}
          />
          {firstNameMissing ? (
            <span role="alert" style={{ fontSize: 14, color: W.red }}>Please enter your first name.</span>
          ) : null}
        </label>
      ) : null}
      {gaps.lastName ? (
        <label style={{ display: 'grid', gap: 6 }}>
          <span style={{ fontSize: 14, fontWeight: 600, color: COLORS.navy }}>Last name</span>
          <input
            type="text"
            value={lastName}
            onChange={(e) => onLastNameChange?.(e.target.value)}
            onBlur={onLastNameBlur}
            autoComplete="family-name"
            maxLength={50}
            disabled={disabled}
            aria-required="true"
            aria-invalid={lastNameMissing || undefined}
            placeholder="Last name"
            style={{ ...softExitInputStyle, ...(lastNameMissing ? { borderColor: W.red } : {}) }}
          />
          {lastNameMissing ? (
            <span role="alert" style={{ fontSize: 14, color: W.red }}>Please enter your last name.</span>
          ) : null}
        </label>
      ) : null}
      {gaps.email ? (
        <label style={{ display: 'grid', gap: 6 }}>
          <span style={{ fontSize: 14, fontWeight: 600, color: COLORS.navy }}>Email (for your service reports and receipts)</span>
          <input
            type="email"
            value={email}
            onChange={(e) => onEmailChange?.(e.target.value)}
            onBlur={onEmailBlur}
            aria-invalid={emailInvalid || undefined}
            autoComplete="email"
            inputMode="email"
            maxLength={150}
            disabled={disabled}
            placeholder="you@example.com (optional)"
            style={{ ...softExitInputStyle, ...(emailInvalid ? { borderColor: W.red } : {}) }}
          />
          {emailInvalid ? (
            <span role="alert" style={{ fontSize: 14, color: W.red }}>Please check your email address, or leave it blank.</span>
          ) : null}
        </label>
      ) : null}
    </div>
  );
}

// The acceptance line on the confirm step says "at the price shown": this shows it,
// the same first-application amount the invoice box above the CTA shows.
function ConfirmFirstVisitAmount({ amount }) {
  if (!(amount > 0)) return null;
  return (
    <div data-testid="confirm-first-visit-amount" style={{ fontSize: 14, color: ESTIMATE_BODY, marginTop: 4 }}>
      First application: <strong>{fmtMoney(amount)}</strong>
    </div>
  );
}

export function ReviewPhase({ website = false, firstVisitAmount, slotId, slotMeta = null, existingAppointment, paymentPreference, secondsRemaining, onConfirm, onCancel, invoiceMode, invoiceOnly = false, siteConfirmationHold = false, manualScheduling = false, serviceMode, depositNote, submitting = false, autoPaySlot = null, acceptanceTermsSlot = null, contactSlot = null, confirmLabelOverride = null, confirmDisabled = false, submittingLabel = null, prefSwitch = null, prepayInLane = false, prepayAfterVisit = false, prepayCardCapture = false, captureMethodType = 'card', paymentTiming = null, holdExpiresAt = null, holdChecking = false, holdLimitReached = false, extendingHold = false, onExtendHold = null, onPickNewTime = null }) {
  const usingExistingAppointment = !!existingAppointment;
  const recurringPayPerApplication = serviceMode !== 'one_time' && paymentPreference === 'pay_at_visit';
  // A held (site-confirmation) recurring accept mints NO invoice whatever the
  // billing mode — the account manager confirms the exact price on site, then
  // the first invoice follows — so the generic "due now / creates your invoice"
  // copy would promise a payment step that never happens. Mirrors
  // PaymentPreferenceButtons' heldRecurring gate (NOT invoice-gated).
  const heldForSiteConfirmation = siteConfirmationHold && serviceMode !== 'one_time';
  const paymentLabel = heldForSiteConfirmation
    ? 'No payment now — price confirmed on site'
    : invoiceMode
      ? 'Invoice due now'
      : recurringPayPerApplication
        ? 'Pay per application'
        : paymentPreference === 'prepay_annual'
          ? 'Prepay 12 months'
          : 'Pay at the visit';
  const confirmLabel = confirmLabelOverride || (invoiceOnly
    ? 'Accept + send invoice'
    : heldForSiteConfirmation
      ? (usingExistingAppointment ? 'Confirm approval' : 'Approve estimate')
    : usingExistingAppointment
      ? recurringPayPerApplication
        ? 'Confirm invoice'
        : paymentPreference === 'prepay_annual'
          ? 'Confirm annual prepay'
          : 'Confirm appointment'
      : 'Confirm booking');
  // A HELD row is not scheduled yet (codex r9 P1): the confirm step is what
  // books it, so the lede must not promise it "stays scheduled".
  const existingApptLede = existingAppointment?.isHold
    ? 'Your held time is confirmed when you finish here.'
    : 'Your existing appointment stays scheduled.';
  const confirmSub = invoiceOnly
    ? 'No appointment needed. Next step creates your invoice and makes secure payment available.'
    : heldForSiteConfirmation
      ? (usingExistingAppointment
        ? `${existingApptLede} No payment needed now — we confirm your exact price on a quick site visit, then send your first invoice.`
        : 'No payment needed now. Your account manager confirms the exact price on a quick site visit, then sends your first invoice.')
    : usingExistingAppointment
      ? recurringPayPerApplication
        // The one payment-timing answer (lib/paymentTiming.js): an after-visit
        // first invoice is neither created nor payable at this step.
        ? (paymentTiming?.firstInvoice === 'after_visit'
          ? `${existingApptLede} Nothing is charged today — ${paymentTiming.held
            ? 'we send you a pay link after your first visit.'
            : 'your payment method on file is billed for your first visit after it is completed.'}`
          : `${existingApptLede} Next step creates your invoice and makes secure payment available.`)
        : paymentPreference === 'prepay_annual'
          ? (prepayInLane && prepayAfterVisit
            // GATE_PAF_PREPAY: nothing is charged at confirm; the year is
            // charged to the saved method after the first performed visit.
            ? `${existingApptLede} Nothing is charged today — your saved ${prepayCardCapture ? (captureMethodType === 'us_bank_account' ? 'bank account' : 'card') : 'payment method'} is ${prepayCardCapture && captureMethodType === 'us_bank_account' ? 'debited' : 'charged'} the 12-month total after your first visit.`
            : prepayInLane
            // Tender-accurate (Codex #3492 r10): the auto-satisfy lane
            // charges the SAVED method — which may be a bank account — so
            // only a capture accept may say "card".
            ? (prepayCardCapture
              // A capture accept says "card" only while the capture holds a
              // card — a bank pick (GATE_ACCEPT_ACH_CAPTURE) reads "bank
              // account" (Codex #3723 r4 P2).
              ? (captureMethodType === 'us_bank_account'
                ? `${existingApptLede} Your bank account is debited the 12-month total when you confirm.`
                : `${existingApptLede} Your saved card is charged the 12-month total when you confirm.`)
              : `${existingApptLede} Your saved payment method on file is charged the 12-month total when you confirm.`)
            : `${existingApptLede} Annual prepay invoice is available for optional payment after confirmation.`)
          : `${existingApptLede} We will collect payment with the tech on-site.`
      : '';
  // Shows whenever this reservation actually carries a timed hold — a fresh
  // slot pick OR a reload that adopted the customer's own uncommitted hold
  // (holdExpiresAt is null for a real committed appointment, invoice-only,
  // and manual scheduling, so those never render the bar).
  const showHoldBar = !website && !invoiceOnly && !manualScheduling && !!holdExpiresAt;
  return (
    <div data-website-card="" style={{ ...estimateCard(), borderTop: `4px solid ${ESTIMATE_BUTTON_BG}` }}>
      {showHoldBar ? (
        <HoldCountdownBarWhenTimed
          secondsRemaining={secondsRemaining}
          checking={holdChecking}
          holdLimitReached={holdLimitReached}
          extending={extendingHold}
          onExtend={onExtendHold}
          onPickNewTime={onPickNewTime}
          busy={submitting}
        />
      ) : null}
      <div hidden={website} style={{ fontSize: 14, fontWeight: 600, color: ESTIMATE_BUTTON_BG, textTransform: 'uppercase', letterSpacing: 0.5 }}>
        {invoiceOnly
          ? 'Confirm your acceptance'
          : (heldForSiteConfirmation || manualScheduling)
            ? 'Confirm your approval'
            : usingExistingAppointment ? 'Confirm invoice option' : 'Confirm your booking'}
      </div>
      <div style={{ fontSize: 18, color: COLORS.navy, marginTop: 12, lineHeight: 1.5 }}>
        {heldForSiteConfirmation ? 'Payment: ' : usingExistingAppointment ? 'Selected invoice option: ' : 'Pay option: '}
        <strong>{paymentLabel}</strong>{usingExistingAppointment ? '.' : null}
      </div>
      <div style={{ fontSize: 14, color: ESTIMATE_BODY, marginTop: 4 }}>
        {invoiceOnly
          ? 'No appointment to schedule.'
          : usingExistingAppointment
            ? `Appointment: ${formatAppointmentLabel(existingAppointment)}`
            : manualScheduling
              ? 'Scheduling: a Waves team member will reach out to set up your visit.'
              : slotMeta?.date
                // Human-readable date/time; the raw internal slot id only
                // appears when the slot metadata is missing.
                ? `Visit: ${new Date(`${slotMeta.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}${slotMeta.time ? ` · ${slotMeta.time}` : ''}`
                : `Slot: ${slotId}`}
      </div>
      <ConfirmFirstVisitAmount amount={firstVisitAmount} />
      {autoPaySlot}
      {acceptanceTermsSlot}
      {contactSlot}
      <div style={{ display: 'grid', gap: 12, marginTop: 16 }}>
        <button
          type="button"
          data-website-confirm=""
          onClick={onConfirm}
          disabled={submitting || confirmDisabled}
          style={(submitting || confirmDisabled) ? { ...estimateCtaStyle, opacity: 0.65, cursor: submitting ? 'wait' : 'default' } : estimateCtaStyle}
        >{submitting && submittingLabel ? submittingLabel : confirmLabel}</button>
        {prefSwitch}
        {confirmSub ? (
          <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, textAlign: 'center' }}>
            {confirmSub}
          </div>
        ) : null}
        {depositNote && !(website && autoPaySlot && serviceMode !== 'one_time') ? (
          <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5, textAlign: 'center' }}>
            {depositNote}
          </div>
        ) : null}
        {!usingExistingAppointment ? (
          // Locked while submitting (Codex #2681 r3 P1): during the inline
          // card confirmation the phase deliberately stays 'review' — a
          // Go back here would unmount the Payment Element mid-confirmSetup,
          // recreating exactly the in-flight Stripe failure inlineConfirmBusy
          // exists to prevent.
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            style={submitting ? { ...estimateSecondaryCtaStyle, opacity: 0.65, cursor: 'default' } : estimateSecondaryCtaStyle}
          >Go back</button>
        ) : null}
        {/* Ownership line (owner 2026-10-02) — one quiet line at the foot
            of the confirm step; below the payment disclosures so it never
            sits between the button and what the tap commits to. */}
        <div data-testid="estimate-ownership-line" style={{ fontSize: 14, color: ESTIMATE_MUTED, lineHeight: 1.5, textAlign: 'center' }}>
          <span style={{ whiteSpace: 'nowrap' }}>{WAVES_OWNERSHIP_LINE}</span>{' '}
          <span style={{ whiteSpace: 'nowrap' }}>{WAVES_FL_LICENSE_LINE}</span>
        </div>
      </div>
    </div>
  );
}

// The website's estimate dialog loads this page with embed=1 in a frame that
// never grows past the estimate: a link that leaves the estimate must open in
// the full window.
function embeddedLinkTarget() {
  return new URLSearchParams(window.location.search).get('embed') === '1' ? '_top' : undefined;
}

// "Mon, Nov 9, 9:00-11:00 AM" for the booked card, from the appointment the
// customer already had or the slot they just booked; null when neither has a start time.
function successFirstVisit(existingAppointment, selectedSlotMeta) {
  return existingAppointment
    ? firstVisitDayAndWindow(existingAppointment.scheduledDate, existingAppointment.windowStart)
    : firstVisitDayAndWindow(selectedSlotMeta?.date, selectedSlotMeta?.windowStart);
}

// The booked card's first-visit line; only for a visit that is actually committed.
function FirstVisitLine({ committed, firstVisit }) {
  if (!committed || !firstVisit) return null;
  return (
    <div style={{ fontSize: 17, fontWeight: 600, color: COLORS.navy, marginTop: 10 }}>
      Your first visit: {firstVisit}.
    </div>
  );
}

export function SuccessCard({ acceptResult, appointmentLabel = null, firstVisit, recurring = false }) {
  const nextStep = acceptResult?.nextStep || (acceptResult?.invoiceMode ? 'pay_invoice' : 'confirmed');
  const bookingUrl = acceptResult?.bookingUrl || null;
  const invoicePayUrl = acceptResult?.invoicePayUrl || null;
  const invoiceLinkDelivered = !!acceptResult?.invoiceLinkDelivered;
  const reservationCommitted = acceptResult?.reservationCommitted === true;
  const isAnnualPrepay = acceptResult?.billingTerm === 'prepay_annual';
  const isOneTimeInvoice = acceptResult?.serviceMode === 'one_time';
  const prepayInvoiceAmount = Number(acceptResult?.prepayInvoiceAmount);
  const prepayAmountText = Number.isFinite(prepayInvoiceAmount) && prepayInvoiceAmount > 0
    ? ` for ${fmtMoney(prepayInvoiceAmount)}`
    : '';

  if (nextStep === 'pay_invoice') {
    const title = reservationCommitted
      ? 'Your appointment is booked.'
      : (invoiceLinkDelivered ? 'Thanks — your invoice is on the way.' : 'Thanks — your estimate is approved.');
    const invoiceLabel = isAnnualPrepay
      ? 'annual prepay invoice'
      : (isOneTimeInvoice ? 'one-time service invoice' : 'setup + first application invoice');
    const payNowLabel = isOneTimeInvoice ? 'Pay invoice' : 'Pay now and save card';
    const serviceProgressLabel = reservationCommitted ? 'Your appointment' : 'Your service request';
    const deferredPaymentCopy = invoicePayUrl || invoiceLinkDelivered
      ? `${serviceProgressLabel} is not held up by payment, and you can use the invoice link later.`
      : `${serviceProgressLabel} is not held up by payment.`;
    return (
      <div style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${W.green}` }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 8 }}>
          {title}
        </div>
        <FirstVisitLine committed={reservationCommitted} firstVisit={firstVisit} />
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          {invoicePayUrl
            ? (isOneTimeInvoice
                ? `Payment is optional right now. Your ${invoiceLabel} is ready if you want to pay online.`
                : `Payment is optional right now. Your ${invoiceLabel} is ready if you want to pay now and save a card for future Waves payments.`)
            : invoiceLinkDelivered
              ? `Use the ${invoiceLabel} link we sent whenever you are ready. Payment is optional right now.`
              : `Our team will follow up with the ${invoiceLabel} details. Payment is optional right now.`}
        </div>
        {invoicePayUrl ? (
          <a
            href={invoicePayUrl}
            // Inside the website's estimate dialog (embed=1) the frame never
            // grows past the estimate, so the pay page opens in the full window.
            target={embeddedLinkTarget()}
            style={{ ...estimateCtaStyle, display: 'inline-block', marginTop: 16, textDecoration: 'none', fontSize: 16 }}
          >{payNowLabel}</a>
        ) : null}
        <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 12, lineHeight: 1.5 }}>
          {deferredPaymentCopy}
        </div>
      </div>
    );
  }

  if (nextStep === 'prepay_invoice') {
    return (
      <div style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${W.green}` }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 8 }}>
          Your annual prepay is approved.
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          Your annual prepay{prepayAmountText} is approved. Our team will follow up with the invoice details and confirm the schedule.
        </div>
      </div>
    );
  }

  if (nextStep === 'sign_agreement') {
    // Sign-before-pay (termite annual-plan restructure, P2): the accept
    // parked — no invoice, no schedule, no charge — until the customer
    // signs the annual agreement. Plain wording, no dollar amount (none is
    // final until signature). Codex #4819 r6: signing starts the plan and
    // its billing, but the coverage year runs from the installation date —
    // never imply coverage is active at signature.
    return (
      <div style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${W.green}` }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 8 }}>
          Next step: sign your plan agreement.
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          We'll send you the signing link. Signing starts your plan; your 12-month coverage begins on your installation date.
          {acceptResult?.annualChargeAfterInstallation
            ? ' Nothing is charged when you sign. Billing for your plan starts after your station installation is completed.'
            : ''}
        </div>
      </div>
    );
  }

  if (nextStep === 'activation_pending') {
    // Signed, but the plan is still being set up (activation running, or
    // with the office) — the signing link is already used, so never ask
    // for a signature again.
    return (
      <div style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${W.green}` }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 8 }}>
          We received your signature.
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          We're setting up your plan now and will follow up with the next steps.
        </div>
      </div>
    );
  }

  if (nextStep === 'offer_closed') {
    // Slice 3b: the customer never signed the annual agreement within the
    // 45-day window, so the offer closed automatically — nothing was
    // billed or booked. Never re-show the sign-your-agreement copy; the
    // signing link is dead.
    return <AnnualOfferClosedCard />;
  }

  if (nextStep === 'site_confirmation') {
    // Narrow low-confidence commercial: approved online, but the exact price is
    // confirmed on site before the first invoice — so no payment step here.
    return (
      <div style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${W.green}` }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 8 }}>
          You're approved — no payment needed yet.
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          Your Waves account manager will confirm the exact price on a quick site visit, then send your first
          invoice. Nothing is charged until that's done.
        </div>
      </div>
    );
  }

  if (nextStep === 'office_schedule') {
    return (
      <div style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${W.green}` }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 8 }}>
          You're approved — we'll call to schedule.
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          Your estimate is approved. A Waves team member will call you to set up a dedicated time block for your service.
        </div>
      </div>
    );
  }

  if (nextStep === 'book_one_time') {
    return (
      <div style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${W.green}` }}>
        <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 8 }}>
          You're approved for a one-time service.
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          {bookingUrl
            ? (acceptResult?.alreadyAccepted
              // Already-accepted retry: /accept returns a fresh booking URL
              // but does NOT re-send the SMS — don't promise a text that
              // never went out; the on-screen button is the real path.
              ? 'This estimate was already accepted — pick your appointment now.'
              : 'Check your phone for the booking link, or pick your appointment now.')
            : 'Our team will follow up to help schedule your appointment.'}
        </div>
        {bookingUrl ? (
          <a
            href={bookingUrl}
            style={{ ...estimateCtaStyle, display: 'inline-block', marginTop: 16, textDecoration: 'none', fontSize: 16 }}
          >Pick appointment</a>
        ) : null}
      </div>
    );
  }

  return (
    // data-glass="card": the booked screen rides the estimate page's glass
    // scene like the Auto Pay modal (owner ask 2026-07-12); inline styles
    // stay as the non-glass fallback. Copy pared down (owner ask
    // 2026-07-12): logo, "You're booked!", the first-visit line, and — for
    // recurring — the app line with store badges. No check-your-phone line.
    <div data-glass="card" style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${W.green}` }}>
      <img src="/waves-logo.png" alt="Waves" style={{ height: 40, display: 'block', margin: '0 auto' }} />
      <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 12 }}>
        You're booked!
      </div>
      {appointmentLabel ? (
        // Date/time only — no "First visit:" prefix (owner ask 2026-07-12).
        <div style={{ fontSize: 17, fontWeight: 600, color: COLORS.navy, marginTop: 10 }}>
          {appointmentLabel}
        </div>
      ) : null}
      {acceptResult?.alreadyAccepted ? (
        // A retry of an already-accepted estimate returns the full success
        // payload with alreadyAccepted: true — say so plainly.
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          This estimate was already accepted — you're all set.
        </div>
      ) : null}
      {acceptResult?.setupFeeAfterFirstVisit ? (
        // GATE_PAF_SETUP_FEE: the setup fee was stamped on the first visit
        // (no invoice, no pay link) — say when it is billed.
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          Nothing is charged today — your setup fee is billed with your first visit.
        </div>
      ) : null}
      {isAnnualPrepay && acceptResult?.invoiceSettled && acceptResult?.prepayChargeStatus ? (
        // Prepay auto-charged at accept (GATE_PREPAY_CARD_AND_CHARGE): the
        // 'confirmed' outcome is a PAID (or ACH-processing) year, not a
        // payer-billed pass-through — say what the money did so the
        // customer isn't left expecting an invoice. Gated on
        // prepayChargeStatus (Codex r5 P1): a settled-but-uncollected state
        // (refunded/canceled) must render neither line. The cited amount is
        // the ACKNOWLEDGED charged total, never the invoice face value
        // (credits/surcharge move them apart); absent, name no number.
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
          {(() => {
            const chargedTotal = Number(acceptResult?.prepayChargedTotal);
            const chargedText = Number.isFinite(chargedTotal) && chargedTotal > 0 ? ` of ${fmtMoney(chargedTotal)}` : '';
            if (acceptResult.prepayChargeStatus === 'after_first_visit') {
              // GATE_PAF_PREPAY: approved, nothing charged yet. The cited
              // amount is the ACKNOWLEDGED total that will be charged (a
              // credit may lower it, never raise it); absent, name no number.
              // "up to": the acknowledged total is a ceiling (GitHub Codex #5595 r1).
              const ceilingText = chargedText ? ` of up to ${fmtMoney(chargedTotal)}` : '';
              return `Your plan is approved. Nothing was charged today — your annual prepay${ceilingText} is charged to your saved card (or debited from your saved bank account) after your first visit. Any account credit lowers it.`;
            }
            if (acceptResult.prepayChargeStatus === 'after_installation') {
              // GATE_PAF_TERMITE: signed and active, charged after the
              // station installation. No amount, no pay link. Neutral about
              // WHO is billed and how: the same agreement wording also goes
              // to an account billed through a third-party payer, or with no
              // saved method (GitHub Codex #5816 r5).
              return 'Your plan agreement is signed. Nothing is charged yet. Billing for your plan starts after your station installation is completed.';
            }
            if (acceptResult.prepayChargeStatus === 'processing') {
              return `Your annual prepay bank payment${chargedText} is processing — we'll confirm when it completes.`;
            }
            if (acceptResult.prepayChargeStatus === 'ambiguous') {
              // Tender-neutral — the attempt may have been a card and may
              // already have succeeded; assert nothing beyond confirmation.
              return `We're confirming your annual prepay payment${chargedText} — we'll follow up shortly.`;
            }
            if (acceptResult.prepayChargeStatus === 'deferred') {
              // No charge was attempted yet (Codex r26 P2) — the recovery
              // sweep completes it. Assert neither an attempt nor its
              // absence; just that nothing is owed from the customer now.
              return `We're finishing up your annual prepay payment${chargedText} on our side — no action is needed, and we'll follow up shortly.`;
            }
            if (acceptResult?.prepayCoveredByCredit) {
              // Account credit covered the whole quoted amount — no card
              // charge ran and no receipt is coming (Codex r9): confirm the
              // coverage instead of promising one.
              return 'Your annual prepay was fully covered by your account credit — nothing was charged.';
            }
            return `Your annual prepay payment${chargedText} went through — your receipt is on the way.`;
          })()}
        </div>
      ) : null}
      {recurring && !isNativeApp() ? (
        // Hidden inside the native WebView (Codex #2680 r6, mirrors
        // AppShowcaseCard's guard): outbound store links from within the
        // installed app are dead weight and an App Store review risk.
        <>
          <div style={{ fontSize: 14, color: ESTIMATE_BODY, marginTop: 14, lineHeight: 1.5 }}>
            Download the Waves app to track visits, reschedule, and manage your
            plan anytime.
          </div>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 12, marginTop: 14, flexWrap: 'wrap' }}>
            <StoreBadge url={APP_STORE_URL} label="Download on the App Store"><AppStoreBadge /></StoreBadge>
            <StoreBadge url={PLAY_STORE_URL} label="Get it on Google Play"><GooglePlayBadge /></StoreBadge>
          </div>
        </>
      ) : null}
    </div>
  );
}

// Staff preview marker. Draft wording uses the verified /data flag. Customer-surface styling (matches
// SlotIssueBanner), not the admin monochrome spec: this banner lives on the
// customer page even though only staff ever see it.
export function DraftPreviewBanner({ draft = true, estimateId = null }) {
  return (
    <div style={{
      background: '#fff4e5', borderRadius: 12, padding: 16,
      border: '1px solid #f5bb5c', marginBottom: 16,
    }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: COLORS.navy }}>
        {draft ? "Draft preview — not sent to the customer yet" : "Saved estimate preview"}
      </div>
      <div style={{ fontSize: 14, color: COLORS.navy, marginTop: 4 }}>
        This shows the saved customer estimate. Booking, payment, and requests are disabled in preview.
      </div>
      {estimateId && <nav aria-label="Edit saved estimate" style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 8 }}>
        {Object.entries({ customer: 'Customer & property', services: 'Services', pricing: 'Pricing & terms', review: 'Review & send' }).map(([key, label]) =>
          <a key={key} href={`/admin/pipeline?tab=new&editEstimateId=${encodeURIComponent(estimateId)}#estimate-${key}`} style={{ display: 'inline-flex', alignItems: 'center', minHeight: 44, fontSize: 14, color: COLORS.navy }}>Edit {label.toLowerCase()}</a>)}
      </nav>}
    </div>
  );
}

// Multi-property group switcher — rendered when /data carries propertyGroup
// (sibling estimates published together under one link, one per service
// address). Live properties keep their own estimate and accept flow; expired
// ones without a reachable link stay as summaries in the strip.
// Plain anchors (not router navigation): /estimate/:token remounts per token
// and the server-side handoff covers a full load.
export function PropertyGroupSwitcher({ group, preview = false }) {
  if (!Array.isArray(group) || group.length < 2) return null;
  // Pricing-copy contract: estimate surfaces show per-application pricing,
  // never combined monthly/annual plan totals (codex #3244 r1). The switcher
  // therefore names one-time totals (a real single charge) but shows no
  // aggregate for recurring plans — the per-application breakdown is on each
  // property's own page, one tap away.
  const priceLabel = (p) => {
    if (p.onetimeTotal > 0 && !(p.monthlyTotal > 0)) return `$${Number(p.onetimeTotal).toFixed(2)} one-time`;
    return null;
  };
  const statusLabel = (p) => {
    if (p.status === 'accepted') return 'Accepted';
    if (p.status === 'declined') return 'Declined';
    if (p.status === 'expired') return 'Expired';
    return null;
  };
  const rowBase = {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
    borderRadius: 10, padding: '12px 14px', textDecoration: 'none',
  };
  return (
    <div style={estimateCard()}>
      <div style={{ fontSize: 16, fontWeight: 600, color: ESTIMATE_TEXT, marginBottom: 4 }}>
        This estimate covers {group.length} properties
      </div>
      <div style={{ fontSize: 14, color: ESTIMATE_BODY, marginBottom: 10 }}>
        Each property has its own plan — switch between available estimates
        here.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {group.map((p, index) => {
          const key = p.token || `${p.address || 'property'}-${index}`;
          const inner = (
            <>
              <span style={{ minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 16, fontWeight: 600, color: ESTIMATE_TEXT, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {p.address || 'Property'}
                </span>
                <span style={{ display: 'block', fontSize: 14, color: ESTIMATE_BODY, marginTop: 2 }}>
                  {[priceLabel(p), statusLabel(p), p.isCurrent ? 'Viewing now' : null]
                    .filter(Boolean).join(' · ') || (p.isCurrent ? 'Viewing now' : 'View estimate')}
                </span>
              </span>
              {!p.isCurrent && p.token && (
                <span style={{ fontSize: 14, fontWeight: 600, color: COLORS.navy, flexShrink: 0 }}>
                  View
                </span>
              )}
            </>
          );
          return p.isCurrent ? (
            <div key={key} style={{ ...rowBase, border: `2px solid ${COLORS.navy}`, background: 'rgba(4, 57, 94, 0.06)' }}>
              {inner}
            </div>
          ) : !p.token ? (
            <div key={key} style={{ ...rowBase, border: '1px solid rgba(4, 57, 94, 0.25)', background: COLORS.white }}>
              {inner}
            </div>
          ) : (
            <a key={key} href={`/estimate/${p.token}${preview ? "?adminPreview=1" : ""}`} style={{ ...rowBase, border: '1px solid rgba(4, 57, 94, 0.25)', background: COLORS.white }}>
              {inner}
            </a>
          );
        })}
      </div>
    </div>
  );
}

// Shared failure banner for the reserve/accept/deposit/card-hold flow.
// Accept-path failures land the customer back in the REVIEW phase, not just
// configure, so both branches must render it — a review-phase 500 used to
// show nothing at all.
export function EstimateErrorBanner({ error }) {
  if (!error) return null;
  return (
    <div style={{
      background: '#fee', borderRadius: 12, padding: 12,
      border: `1px solid ${W.red}`, marginBottom: 16,
      color: W.red, fontSize: 14,
    }}>
      Something went wrong: {String(error).replace(/\.\s*$/, '')}. Try again or call{' '}
      <a href={`tel:${WAVES_PHONE_TEL}`} style={{ color: W.red }}>{WAVES_PHONE_DISPLAY}</a>.
    </div>
  );
}

export function SlotIssueBanner({ kind = 'conflict', note = null, onRetry }) {
  const expired = kind === 'expired';
  // 'stale_hold': the recovery could not release the old hold, so the server
  // may still be offering it and the correct options stay hidden (codex r10
  // P2). Its own copy, because neither "expired" nor "taken" is true.
  const staleHold = kind === 'stale_hold';
  // 'pick_time': an approve tap with no visit time picked. The approve step
  // needs a time, and a bare scroll back to the times read as the page
  // starting over (a customer gave up and phoned in).
  const pickTime = kind === 'pick_time';
  // 'stale_quote': the server refused the customer's own plan quote as
  // changed. No time fixes that, so the banner gives the server's reason and
  // a link back to the portal for a fresh quote, never "Refresh times".
  const staleQuote = kind === 'stale_quote';
  return (
    <div role="status" style={{
      background: '#fff4e5', borderRadius: 12, padding: 16,
      border: `1px solid #f5bb5c`, marginBottom: 16,
    }}>
      <div style={{ fontSize: 14, color: COLORS.navy }}>
        {staleQuote ? (note || 'This quote changed since it was created — please go back to your portal for a current quote.') : pickTime ? (
          <>
            <strong>Pick a visit time below to approve your plan.</strong>{' '}
            Starting later? Use &ldquo;Can&apos;t find a date?&rdquo; under the times, or call{' '}
            <a href={`tel:${WAVES_PHONE_TEL}`} style={{ color: COLORS.navy, fontWeight: 600 }}>{WAVES_PHONE_DISPLAY}</a>
            {' '}and we&apos;ll set it up.
          </>
        ) : staleHold
          ? "We couldn't release your earlier time hold, so your options may be out of date. Tap refresh to try again."
          : expired
            ? 'Your held time ran out and nothing was booked. Pick a time below to finish.'
            : note || "That slot was just taken. We've refreshed the options below — pick another."}
      </div>
      {staleQuote ? (
        <a
          href="/"
          style={{
            display: 'inline-block', marginTop: 12, padding: '8px 16px',
            background: ESTIMATE_BUTTON_BG, color: COLORS.white, textDecoration: 'none',
            borderRadius: 8, fontSize: 14, fontWeight: 600,
          }}
        >Back to your Waves portal</a>
      ) : onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          style={{
            marginTop: 12, padding: '8px 16px',
            background: ESTIMATE_BUTTON_BG, color: COLORS.white, border: 'none',
            borderRadius: 8, cursor: 'pointer', fontSize: 14, fontWeight: 600,
          }}
        >Refresh times</button>
      ) : null}
    </div>
  );
}

function AcceptanceModeCard({ acceptance }) {
  if (!acceptance || acceptance.mode === 'standard_slot_pick' || acceptance.mode === 'existing_appointment') return null;
  if (acceptance.mode === 'invoice_only') {
    // Payment-only accept (guarantee-only renewal) — informational, no call
    // CTA: the accept button below handles the whole flow.
    return (
      <div style={estimateCard()}>
        <div style={{ fontSize: 20, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>
          No appointment needed.
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
          This renews your annual guarantee coverage — there is no service visit to
          schedule. Accept below and we will send your invoice by text and email.
        </div>
      </div>
    );
  }
  // Held (site-confirmation) commercial estimate: the customer approves online
  // WITHOUT picking a slot — the accept CTA renders right below this card — so
  // this is informational (no call-to-book), explaining who schedules the visit.
  if (acceptance.mode === 'commercial_site_confirmation') {
    return (
      <div style={estimateCard()}>
        <div style={{ fontSize: 20, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>
          Approve online — we handle the scheduling.
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
          No appointment to pick here: after you approve, a Waves team member reaches out to
          schedule your commercial service, and your account manager confirms the exact price
          on a quick site visit before your first invoice.
        </div>
      </div>
    );
  }
  if (acceptance.mode === 'multi_hour_office_schedule') {
    const isBaitInstall = acceptance.reason === 'termite_bait_install_office_schedule';
    return (
      <div style={estimateCard()}>
        <div style={{ fontSize: 20, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>
          {isBaitInstall
            ? 'Approve online — our office will schedule your installation.'
            : 'Approve online — our office will schedule your visit.'}
        </div>
        <div style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
          {isBaitInstall
            ? 'We confirm station inventory and your yard layout before locking in your installation time. Approve below and a Waves team member will call to schedule your visit.'
            : 'This service takes over 2 hours, so we reserve a dedicated time block rather than a standard arrival window. Approve below and a Waves team member will call to schedule your visit.'}
        </div>
      </div>
    );
  }
  const title = acceptance.mode === 'quote_required'
    ? 'This treatment needs a custom quote.'
    : acceptance.mode === 'contact_office'
      ? 'Call Waves to finish this renewal.'
      : 'Waves will help schedule this estimate.';
  const body = acceptance.mode === 'inspection_request'
    ? 'This plan needs an inspection before a normal service slot can be reserved online.'
    : acceptance.mode === 'contact_office'
      ? 'No appointment is needed — call and we will set up your invoice and activate your coverage.'
      : 'Call Waves and we will finish the next step with you.';
  return (
    <div style={{
      background: COLORS.white,
      borderRadius: 16,
      padding: 24,
      border: `1px solid ${ESTIMATE_BORDER}`,
      marginBottom: 16,
    }}>
      <div style={{ fontSize: 20, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>{title}</div>
      <div style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5 }}>{body}</div>
      <a href={`tel:${WAVES_PHONE_TEL}`} style={estimateCallCtaStyle}>
        {acceptance.ctaLabel || 'Call Waves'}
      </a>
    </div>
  );
}

function SlotPickerFooter({ acceptance, token, serviceMode, selectedSlotId, firstVisitRequestOffered, existingAppointment, pendingFirstVisitRequest, readOnlyPreview, ctaPhase, onSent }) {
  if (acceptance.mode === 'multi_hour_office_schedule') {
    return <AcceptanceFallbackSection acceptance={acceptance} token={token} firstVisitRequestOffered={firstVisitRequestOffered} existingAppointment={existingAppointment} pendingFirstVisitRequest={pendingFirstVisitRequest} readOnlyPreview={readOnlyPreview} ctaPhase={ctaPhase} onSent={onSent} />;
  }
  if (!firstVisitRequestOffered || serviceMode === 'one_time' || selectedSlotId || existingAppointment) return null;
  return <FirstVisitRequest token={token} pending={pendingFirstVisitRequest} disabled={readOnlyPreview || ctaPhase === 'submitting'} onSent={onSent} />;
}

function AcceptanceFallbackSection({ acceptance, token, firstVisitRequestOffered, existingAppointment, pendingFirstVisitRequest, readOnlyPreview, ctaPhase, onSent }) {
  const showMultiHourRequest = acceptance.mode === 'multi_hour_office_schedule' && firstVisitRequestOffered && !existingAppointment;
  return (
    <>
      <AcceptanceModeCard acceptance={acceptance} />
      {showMultiHourRequest ? (
        <FirstVisitRequest
          token={token}
          multiHour
          pending={pendingFirstVisitRequest}
          disabled={readOnlyPreview || ctaPhase === 'submitting'}
          onSent={onSent}
        />
      ) : null}
    </>
  );
}

// Rendered in place of the slot picker / accept CTA when the estimate is
// review-before-booking (cta.reviewBeforeBooking — e.g. a priced termite
// trenching quote): NOT a terminal state. The price cards and Ask-Waves stay
// live; only self-booking is gated — a Waves specialist confirms the plan and
// schedules the visit. Mirrors the server-rendered page's review card.
function ReviewBeforeBookingCard({ reason }) {
  const isTrenching = reason === 'termite_trenching_review';
  return (
    <div style={{
      background: COLORS.white,
      borderRadius: 16,
      padding: 24,
      border: `1px solid ${ESTIMATE_BORDER}`,
      marginBottom: 16,
    }}>
      <div style={{ fontSize: 20, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>
        {isTrenching
          ? 'Waves will confirm & schedule your trenching'
          : 'Waves will confirm & schedule this service'}
      </div>
      <div style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
        {isTrenching
          ? 'Your price is set from the measured treatment path. A Waves specialist confirms the treatment plan, access, exact footage, and product with you before scheduling your visit, so it can’t be self-booked online.'
          : 'A Waves specialist reviews this quote with you and schedules your visit — it can’t be self-booked online.'}
      </div>
      <a href={`tel:${WAVES_PHONE_TEL}`} style={estimateCallCtaStyle}>
        Call Waves to confirm — {WAVES_PHONE_DISPLAY}
      </a>
      <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 12, lineHeight: 1.5 }}>
        Prefer we reach out? We’ll follow up to confirm and schedule your visit.
        {/* The payment-timing sentence stays for the trenching review only. A contact_review estimate (its phone belongs to
            another customer) can be an invoice-only guarantee renewal or a recurring plan that may prepay, so "you pay on
            service day" is not known to be true: that one sentence is simply not shown (no new wording). */}
        {reason === 'contact_review' ? '' : ' You pay on service day; no card or deposit now.'}
      </div>
    </div>
  );
}

// "Want us to come look first?" (consultation-first lane, owner ruling
// 2026-09-23): renders ONLY from the server-composed `consultationOffer`
// field (`/data`'s `{ url }`, dark behind GATE_ESTIMATE_CONSULTATION_OFFER +
// GATE_LEAD_INSPECTION_LINK) — every eligibility decision (open lead,
// recurring intent, strong lead linkage, an open/customer-actionable
// estimate, the /inspection page's own availability) is server-side; this
// component makes none of its own. Absent field → renders nothing, so a
// gate-off or ineligible response is byte-identical. Opens the same
// /inspection/:token self-booking page the recurring-lead email offers in a
// new tab, so a customer mid-configuration here never loses their
// in-progress choices. Placed near the accept/decision area but never
// disables or replaces the estimate's own accept CTA.
// A /data refresh keeps what the first load showed for the two projections
// the server composes on a fresh open only — returnVisit (withheld on a
// refresh it cannot place in a recorded sitting, GH codex r6 P2) and
// consultationOffer (composed on the first load only, GH codex #4853 r2 P2)
// — unless the refreshed payload turned terminal, where the server's
// active-only eligibility wins (GH codex r8 P2).
export function carryRefreshProjections(prev, body, isRefresh) {
  if (!isRefresh || body?.cta?.terminalState != null) return body;
  const carried = {};
  if (prev?.returnVisit && !body.returnVisit) carried.returnVisit = prev.returnVisit;
  // The offer is bound to the property it was matched against (GH codex
  // #4853 r3 P0): a staff revision to another address drops it. A refresh
  // that now offers the free Waves Assessment (composed on
  // every load) drops it too: the page carries one offer, never two.
  if (prev?.consultationOffer && !body.consultationOffer && !body.assessmentFirst
    && prev?.estimate?.address === body?.estimate?.address) carried.consultationOffer = prev.consultationOffer;
  return Object.keys(carried).length ? { ...body, ...carried } : body;
}

export function ConsultationOfferSection({ consultationOffer }) {
  if (!consultationOffer?.url) return null;
  return (
    <section aria-label="Want us to come look first?" style={{
      background: COLORS.white,
      borderRadius: 16,
      padding: 24,
      border: `1px solid ${ESTIMATE_BORDER}`,
      marginBottom: 16,
    }}>
      <div style={{ fontSize: 20, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>
        Want us to come look first?
      </div>
      <div style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
        A Waves technician can stop by for a free consultation, look at the property with you, and walk through the plan — no commitment.
      </div>
      <a
        href={consultationOffer.url}
        target="_blank"
        rel="noopener noreferrer"
        style={estimateCallCtaStyle}
      >
        Pick a time
      </a>
    </section>
  );
}

// "Book a free Waves Assessment first" (owner 2026-10-26 decision page choice 3A):
// renders ONLY from /data's `assessmentFirst` ({ url }); the server decides eligibility (an open estimate the customer
// is viewing, a customer account at the estimate's property, no open assessment). It links to the estimate-token
// booking page (/estimate/:token/assessment) in a new tab, so a customer mid-configuration keeps their choices. It
// replaces the lead-only consultation offer and never disables or replaces the estimate's own accept CTA. Glass card
// (owner 2026-10-26: web pages keep the glass UI).
export function AssessmentFirstSection({ assessmentFirst }) {
  if (!assessmentFirst?.url) return null;
  return (
    <section data-glass="card" data-testid="assessment-first" aria-labelledby="assessment-first-title" style={estimateCard()}>
      <h2 id="assessment-first-title" style={{ fontSize: 26, lineHeight: 1.25, fontWeight: 600, color: W.navy, margin: '0 0 8px' }}>
        Book a free Waves Assessment first
      </h2>
      <p style={{ fontSize: 16, color: W.textBody, lineHeight: 1.5, margin: 0 }}>
        Want us to look before you decide? A Waves technician can visit, walk the property with you and answer your
        questions. It&rsquo;s free, and there&rsquo;s no commitment.
      </p>
      <a
        href={assessmentFirst.url}
        target="_blank"
        rel="noopener noreferrer"
        data-glass-accent=""
        style={{ ...estimateCallCtaStyle, display: 'block', width: 'fit-content', marginLeft: 'auto', marginRight: 'auto' }}
      >
        Pick a time
      </a>
    </section>
  );
}

// Service-related card headlines (owner directive 2026-07-10): every service
// box leads with copy about ITS service — the generic "Same protection" line
// only survives as the fallback for unmapped/bundle sections. Pest keeps its
// original line.
const SERVICE_CARD_HEADLINES = {
  pest_control: 'Pest Protection by Waves — whatever\u2019s getting inside, it stops here',
  commercial_pest: 'Commercial Pest Protection by Waves — priced from your property, built for your business',
  mosquito: 'Mosquito Defense by Waves — evenings outside, mosquito-free',
  // The misting SYSTEM plan is its own service (owner 2026-10-30, item A): never the barrier line above.
  mosquito_misting: 'Mosquito Misting Service Plan',
  termite_bait: 'Termite Defense by Waves — protecting the biggest investment you own',
  lawn_care: 'Lawn Care by Waves — pick the program that fits your turf',
  tree_shrub: 'Tree & Shrub Care by Waves — ornamental protection through the seasons',
  foam_recurring: 'Targeted Foam Treatment by Waves — recurring protection at the source',
  rodent_bait: 'Rodent Defense by Waves — exterior stations monitored on schedule',
  palm_injection: 'Palm Care by Waves — injection care timed to your palms',
};
// A card with one choice does not ask the customer to pick a program.
const HEADLINES_BY_CHOICES = { 1: { lawn_care: 'Lawn Care by Waves' } };

// One-time work that belongs to a service renders INSIDE that service's box
// (owner directive 2026-07-10: the Advance Installation lives with Termite
// Bait Monitoring, not in a detached card). Plain charges only — quote-
// required and waiver rows stay on the standalone breakdown card paths.
// Per-service "send me the full details" row (GATE_SERVICE_DETAILS_PDF,
// renderFlags.showServiceDetailsRequest). Customer-initiated transactional
// send to the contact info ALREADY on the estimate — the destination is
// never chosen client-side. Only services with a packet defined server-side
// render the row (SERVICE_DETAILS_KEYS mirrors SERVICE_DETAILS_COPY).
const SERVICE_DETAILS_KEYS = new Set([
  'pest_control', 'mosquito', 'termite_bait', 'lawn_care', 'tree_shrub',
  'bora_care', 'termite_trenching', 'pre_slab_termiticide', 'commercial_proposal', 'termite_foam', 'rodent',
  'german_roach', 'bed_bug', 'flea', 'wasp', 'mosquito_misting',
]);

const ONE_TIME_SPECIALTY_GUIDE_MAP = {
  bora_care: 'bora_care', boracare: 'bora_care',
  termite_trenching: 'termite_trenching', trenching: 'termite_trenching',
  pre_slab_termiticide: 'pre_slab_termiticide', pre_slab_termidor: 'pre_slab_termiticide', termite_slab_pretreat: 'pre_slab_termiticide',
  termite_foam: 'termite_foam', foam_drill: 'termite_foam',
  rodent: 'rodent', rodent_exclusion: 'rodent', exclusion: 'rodent', exclusion_v2: 'rodent',
  rodent_trapping: 'rodent', trap_only: 'rodent', trap_only_retainer: 'rodent',
  rodent_sanitation: 'rodent', rodent_inspection: 'rodent',
  rodent_dead_animal_removal: 'rodent', rodent_bait_setup: 'rodent', rodent_bait: 'rodent', rodent_monitoring: 'rodent',
  rodent_guarantee: 'rodent', rodent_guarantee_combo: 'rodent',
  rodent_plugging: 'rodent', rodent_wire_mesh: 'rodent', rodent_bird_box: 'rodent',
  german_roach: 'german_roach', roach_cleanout: 'german_roach', german_cockroach: 'german_roach',
  roach_2_visit: 'german_roach', roach_4_visit: 'german_roach', commercial_roach: 'german_roach',
  bed_bug: 'bed_bug', bedbug: 'bed_bug', bed_bug_heat: 'bed_bug', bed_bug_chemical: 'bed_bug', bed_bug_hybrid: 'bed_bug', bed_bugs: 'bed_bug',
  flea: 'flea', flea_treatment: 'flea', flea_cleanout: 'flea', flea_interior: 'flea', flea_yard: 'flea', flea_tick: 'flea', flea_package: 'flea',
  wasp: 'wasp', wasp_nest: 'wasp', wasp_hornet: 'wasp', hornet: 'wasp', yellow_jacket: 'wasp', yellowjacket: 'wasp', stinging_insect: 'wasp', stinging_insect_v2: 'wasp',
  mosquito_misting: 'mosquito_misting', mosquito_misting_install: 'mosquito_misting', mosquito_misting_installation: 'mosquito_misting', mosquito_misting_service: 'mosquito_misting',
  mosquito_misting_refill: 'mosquito_misting', mosquito_misting_system: 'mosquito_misting', misting_system: 'mosquito_misting',
  misting_install: 'mosquito_misting', misting_service: 'mosquito_misting',
};

const SPECIALTY_GUIDE_META = {
  bora_care: { label: 'Bora-Care Wood Treatment', bullets: ['Applies glycol-borate treatment only to bare, accessible wood framing scoped on your estimate (painted or sealed surfaces cannot absorb borate).', 'Clear boxes and stored items from attic hatches and treatment areas before arrival.', 'Keep people and pets off treated surfaces until dry — carries no retreatment warranty or damage repair unless stated in writing.'] },
  termite_trenching: { label: 'Termite Trenching', bullets: ['Excavates and treats a continuous soil barrier around exterior foundation walls plus scoped slab joints and drill points.', 'Move hoses, planters, and items away from the foundation and disclose buried irrigation, utility, or pool lines before arrival.', 'Confirmed by phone ((941) 297-5749) prior to scheduling; retreatment applies only if a separate written bond is active.'], warrantyBullets: ['Excavates and treats a continuous soil barrier around exterior foundation walls plus scoped slab joints and drill points.', 'Move hoses, planters, and items away from the foundation and disclose buried irrigation, utility, or pool lines before arrival.', 'Confirmed by phone ((941) 297-5749) prior to scheduling; includes the termite retreatment warranty tier on your quote (retreatment only; no damage repair).'] },
  pre_slab_termiticide: { label: 'Pre-Slab Termite', bullets: ['Building pad must be compacted, leveled, dry, and clear of vapor barrier ahead of horizontal soil pretreatment under Florida Rule 5E-14.106.', 'Any heavy rain washout or soil disturbance before concrete pour requires re-evaluation before placing the slab.', 'Governed by your signed New Construction Termite Warranty, F.S. 482.226(5) site posting, and FDACS-13692 (Rule 5E-14.105).'] },
  commercial_proposal: {
    label: 'Commercial Service',
    bullets: ['Work covers only the commercial services, scoped areas, and corrective steps outlined in your commercial proposal.', 'Delivers audit-ready digital service logs recording findings, corrective notes, and exact EPA-registered products after every visit.', 'Service cadence, billing terms, and cancellation rules follow your signed Commercial Service Agreement.'],
    pestRecurringBullets: ['Covers the exterior barrier, IPM monitoring, and interior sensitive zones outlined in your commercial proposal.', 'Delivers audit-ready digital service logs recording findings, corrective notes, and exact EPA-registered products after every visit.', 'Service cadence, billing terms, and cancellation rules follow your signed Commercial Service Agreement.'],
  },
  termite_foam: { label: 'Termite Foam Treatment', bullets: ['Injects expanding termiticide foam into accessible drywood termite galleries and framing voids without tenting.', 'Move furniture, storage boxes, and wall items away from scoped trim, framing, or walls ahead of arrival.', 'Treats accessible galleries only (no warranty or damage repair; widespread hidden activity refers to a fumigation company).'] },
  rodent: {
    label: 'Rodent Remediation',
    bullets: ['Work covers only the trapping, exclusion sealing, sanitation, or odor steps listed on your estimate.', 'Provide clear attic-hatch and perimeter access, and keep pets clear of traps and active work areas.', 'Trapping-only and spot sealing carry no 1-year re-entry guarantee unless explicitly included on your quote.'],
    reentryBullets: ['Covers the trapping, structural exclusion sealing, and cleanup steps listed on your estimate, with photo-documented closures.', 'Provide clear attic-hatch and perimeter access, trim roofline branches where accessible, and keep pets indoors during service.', 'Includes a 1-year re-entry guarantee covering up to 4 callback visits within 12 months on sealed points.'],
  },
  german_roach: { label: 'German Roach Cleanout', bullets: ['Applies targeted gel bait, IGR, and non-repellent crack-and-crevice treatments across kitchens, baths, and harborages.', 'Clear sink cabinets and pull light appliances away from walls before arrival; avoid household sprays over treated baits.', 'Visit 2 follows ~14 days later to inspect monitors and treat newly hatched nymphs.'] },
  bed_bug: { label: 'Bed Bug Treatment', bullets: ['Delivers thermal and/or residual treatment scoped to affected bedrooms, furniture seams, and harborages.', 'Finish bagging, hot-water laundering, and floor clearance before arrival.', 'Keep people and pets clear during treatment; 10–14 day egg-hatch verification follows where quoted.'] },
  flea: { label: 'Flea Treatment', bullets: ['Breaks the flea egg cycle using interior IGR/adulticide and shaded yard harborage treatment when quoted.', 'Treat pets with vet-approved flea control on or before service day, wash bedding hot, and clear/mow yard areas if included.', 'Vacuum daily for 10–14 days after drying to trigger cocooned pupae emergence into the treated surface residual.'] },
  wasp: { label: 'Wasp & Hornet', bullets: ['Knocks down active nests on eaves, shrubs, or ground harborages and removes reachable spent comb when quoted.', 'Keep people and pets indoors during treatment; stays within extension-pole reach without opening siding or masonry.', 'Honeybee colonies are referred to a licensed local beekeeper for live relocation.'] },
  mosquito_misting: { label: 'Mosquito Misting', bullets: ['Installs perimeter nozzle lines and tank or performs concentrate recharge and nozzle/filter calibration as quoted.', 'New installations require a nearby outdoor GFCI outlet and accessible exterior hose spigot.', 'Cycles run primarily at dawn/dusk with nozzles aimed away from pools, koi ponds, and dining areas.'] },
};

const SERVICE_DETAILS_GUIDE_META = {
  ...SPECIALTY_GUIDE_META,
  pest_control: {
    label: 'Pest Protection',
    bullets: [
      'Inspects the exterior perimeter and treats eaves, accessible entry points, and harborage zones based on inspection findings, weather, and label directions; interior coverage depends on your selected plan (exterior-only plans can contact the office to add interior visits).',
      'Someone needs to be home or provide access when interior service is scheduled; no need to be home for exterior-only visits.',
      'Keep people and pets off treated surfaces until dry — your tech confirms product timing on site.',
    ],
  },
  lawn_care: {
    label: 'Lawn Care',
    bullets: [
      'Covers the recurring lawn services listed on your estimate (matched to your turf) — mowing is not included.',
      'Keep people and pets off treated turf until liquid sprays dry or granular products are watered in — follow the product instructions in your visit report.',
      'Weed control results develop over 10–14 days when included; stubborn weeds may need a follow-up spot round.',
    ],
    oneTimeBullets: [
      'Covers the one-time lawn treatment listed on your quote — mowing is not included and no ongoing visits are billed unless you choose a plan.',
      'Clear the yard before service, follow the mowing wait in your visit report (wait 2 uncut days after weed sprays), and follow your county watering schedule.',
      'Keep people and pets off treated turf until liquid sprays dry or granular products are watered in — follow your tech’s product instructions on site.',
    ],
    mechanicalOnlyBullets: [
      'Covers the mechanical turf work listed on your quote only (such as plugging, dethatching, or top-dressing) — no ongoing chemical program.',
      'Clear toys, furniture, and pet waste before arrival, and flag shallow sprinkler heads, valve boxes, or invisible pet fences.',
      'Follow the watering and mowing instructions on your visit report so fresh turf work settles cleanly.',
    ],
  },
  mosquito: {
    label: 'Mosquito Defense',
    bullets: [
      'Targets shaded foliage and resting zones around your yard plus standing-water checks.',
      'Empty flower saucers, toys, and tarps holding water before service to help treatments last.',
      'Keep people and pets off treated foliage until dry — your tech confirms re-entry on site.',
    ],
  },
  tree_shrub: {
    label: 'Tree & Shrub',
    bullets: [
      'Inspects ornamentals and palms for scale, whitefly, mites, and nutrient stress at every visit.',
      'Applies targeted sprays or root-zone drenches matched to the plants on your property.',
      'Follow your technician’s product instructions in your visit report before allowing people and pets back onto treated plants or soil (until sprays dry or drenches are watered in).',
    ],
  },
  termite_bait: {
    label: 'Termite Defense',
    bullets: [
      'In-ground perimeter bait stations installed below grade with locked lids — no interior disruption.',
      'Stations are checked on schedule and cartridges are replaced based on consumption and condition.',
      'Keep landscaping and mulch from burying station caps, and never move or open a station.',
    ],
  },
};

function PdfDocIcon() {
  return (
    <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M8 13h8M8 17h5" />
    </svg>
  );
}

// Details-packet action pill — labeled gold CTA button (`DO SIMPLE BUTTON`).
const DETAILS_ACTION_STYLE = (disabled) => ({
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8,
  padding: '12px 18px', fontSize: 14, fontWeight: 700,
  textDecoration: 'none',
  pointerEvents: disabled ? 'none' : 'auto', opacity: disabled ? 0.6 : 1,
});

// `scope="one_time"` (the one-time breakdown card's lawn row) asks the server
// for the one-time variant of the guide; the server honors it only when a
// one-time lawn row is on the estimate, so a lawn toggle estimate in one-time
// mode never serves the recurring program guide under the one-time row.
function guideBulletsFor(serviceKey, meta, { scope, mechanicalOnly, rodentReentry, trenchingWarranty, pestRecurringOnly }) {
  if (serviceKey === 'lawn_care' && scope === 'one_time') return mechanicalOnly ? meta.mechanicalOnlyBullets : meta.oneTimeBullets;
  if (serviceKey === 'rodent' && rodentReentry) return meta.reentryBullets;
  if (serviceKey === 'termite_trenching' && trenchingWarranty) return meta.warrantyBullets;
  if (serviceKey === 'commercial_proposal' && pestRecurringOnly) return meta.pestRecurringBullets;
  return meta.bullets;
}

function ServiceDetailsRequestRow({ token, serviceKey, disabled = false, preview = false, scope = null, mechanicalOnly = false, rodentReentry = false, trenchingWarranty = false, pestRecurringOnly = false }) {
  const resolvedKey = serviceKey === 'rodent_bait' ? 'rodent' : serviceKey;
  if (!SERVICE_DETAILS_KEYS.has(resolvedKey)) return null;
  const meta = SERVICE_DETAILS_GUIDE_META[resolvedKey] || { label: 'Service', bullets: [] };
  const bullets = guideBulletsFor(resolvedKey, meta, { scope, mechanicalOnly, rodentReentry, trenchingWarranty, pestRecurringOnly });
  const pdfHref = preview
    ? undefined
    : `${API_BASE}/estimates/${token}/service-details/${resolvedKey}/pdf${scope === 'one_time' ? '?scope=one_time' : ''}`;
  return (
    <div style={{ borderTop: `1px solid ${ESTIMATE_BORDER}`, marginTop: 16, paddingTop: 14 }}>
      {bullets.length > 0 ? (
        <details style={{ marginBottom: 12, textAlign: 'left', background: '#F8FAFC', borderRadius: 10, padding: '8px 12px', border: `1px solid ${ESTIMATE_BORDER}` }}>
          <summary style={{ cursor: 'pointer', fontSize: 14, fontWeight: 700, color: COLORS.navy }}>
            What to expect &amp; how to prepare
          </summary>
          <ul style={{ margin: '8px 0 2px', paddingLeft: 18, fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.45 }}>
            {bullets.map((line) => (
              <li key={line} style={{ marginBottom: 4 }}>{line}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
        <a
          className="gc-section-cta"
          data-glass-pill=""
          href={pdfHref}
          target={preview ? undefined : '_blank'}
          rel={preview ? undefined : 'noopener noreferrer'}
          onClick={preview ? (e) => e.preventDefault() : undefined}
          style={{ ...DETAILS_ACTION_STYLE(preview ? false : disabled), ...(preview ? { cursor: 'pointer' } : null) }}
        >
          <PdfDocIcon />
          <span>Read {meta.label} Guide (PDF)</span>
        </a>
        {preview ? (
          <div style={{ flexBasis: '100%', fontSize: 14, color: ESTIMATE_MUTED, marginTop: 4, fontStyle: 'italic', textAlign: 'center' }}>
            Preview only. This is exactly what the customer sees; the button becomes active once the estimate is sent.
          </div>
        ) : null}
      </div>
    </div>
  );
}

const posGuideNum = (v) => v !== '' && v != null && Number.isFinite(Number(v)) && Number(v) > 0;
function guideRowHasPositivePrice(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.quoteRequired === true || item.kind === 'quote_required' || item.status === 'quote_required') return false;
  if (item.unitPrice != null || item.unit_price != null) {
    const qty = posGuideNum(item.qty) ? Number(item.qty) : (posGuideNum(item.quantity) ? Number(item.quantity) : 1);
    return posGuideNum(qty * Number(item.unitPrice ?? item.unit_price));
  }
  if (['amount', 'price', 'total', 'mo', 'monthly', 'annual', 'setup', 'perTreatment'].some((k) => posGuideNum(item[k]))) return true;
  return posGuideNum(item.pricePerApplication) && posGuideNum(item.frequencyPerYear ?? item.visitsPerYear);
}

const GUIDE_TEXT_MATCHERS = [
  [/\bpre[- ]?slab\b|\bpreslab\b/i, 'pre_slab_termiticide'],
  [/\btermite\s+trench\w*\b|\btrenching\b/i, 'termite_trenching'],
  [/\bbora[- ]?care\b|\bboracare\b/i, 'bora_care'],
  [/\b(?:termite|drywood)\s+foam\b/i, 'termite_foam'],
  [/\brodent\b|\bexclusion\b|\btrap_only\b|\bdead\s+rodent\b|\bdead\s+animal\b/i, 'rodent'],
  [/\bgerman\s+(?:roach|cockroach)\b|\broach\s+cleanout\b|\bcommercial\s+roach\b/i, 'german_roach'],
  [/\bbed\s*bugs?\b/i, 'bed_bug'],
  [/\bfleas?\b/i, 'flea'],
  [/\b(?:mosquito\s+misting|misting\s+(?:system|install|service|refill))\b/i, 'mosquito_misting'],
  [/\bwasps?\b|\bhornets?\b|\byellow\s*jackets?\b|\bstinging\s+insect/i, 'wasp'],
];

const GENERIC_GUIDE_RAW_KEYS = new Set(['', 'one_time', 'custom', 'pest', 'commercial', 'other']);

function guideKeyForOneTimeItem(item) {
  if (!guideRowHasPositivePrice(item)) return null;
  const raw = String(item.service || item.serviceKey || '').toLowerCase().trim();
  const text = `${item.label || ''} ${item.name || ''} ${item.description || ''}`;
  const isHoneybee = /\bhoney\s*bees?\b|\bbeehive\b/i.test(text) && !/\bwasps?\b|\bhornets?\b|\byellow\s*jackets?\b/i.test(text);
  if (raw && ONE_TIME_SPECIALTY_GUIDE_MAP[raw]) {
    const mapped = ONE_TIME_SPECIALTY_GUIDE_MAP[raw];
    return mapped === 'wasp' && isHoneybee ? null : mapped;
  }
  if (!GENERIC_GUIDE_RAW_KEYS.has(raw)) return null;
  if (/\b(wdo|wdo_inspection|wood\s+destroying\s+organism|palm_injection|lethal\s+bronzing)\b/i.test(text) || isHoneybee) return null;
  const match = GUIDE_TEXT_MATCHERS.find(([re]) => re.test(text));
  return match ? match[1] : null;
}

function OneTimeGuideRows({ items, serviceDetailsRequest }) {
  if (!serviceDetailsRequest) return null;
  const keys = [];
  const seen = new Set();
  if (!serviceDetailsRequest.skipLawn && oneTimeLawnGuideOffered({ items })) { seen.add('lawn_care'); keys.push('lawn_care'); }
  for (const item of items) { const k = guideKeyForOneTimeItem(item); if (k && !seen.has(k)) { seen.add(k); keys.push(k); } }
  if (!keys.length) return null;
  const oneTimeLawnItems = items.filter((item) => item && ONE_TIME_LAWN_GUIDE_SERVICES.has(item.service));
  const mechanicalOnly = oneTimeLawnItems.length > 0 && oneTimeLawnItems.every((item) => item.service !== 'one_time_lawn');
  const priced = items.filter(guideRowHasPositivePrice);
  const rodentReentry = priced.some((item) => hasIncludedReentryGuarantee(item));
  const trenchingWarranty = priced.some((item) => hasPurchasedTrenchingWarranty(item));
  return keys.map((key) => (
    <ServiceDetailsRequestRow
      key={key} token={serviceDetailsRequest.token} serviceKey={key}
      disabled={serviceDetailsRequest.disabled === true} preview={serviceDetailsRequest.preview === true}
      scope={key === 'lawn_care' ? 'one_time' : null}
      mechanicalOnly={key === 'lawn_care' ? mechanicalOnly : false}
      rodentReentry={key === 'rodent' ? rodentReentry : false}
      trenchingWarranty={key === 'termite_trenching' ? trenchingWarranty : false}
    />
  ));
}

export function ProposalGuideRows({ proposal, token, terminalState, preview, enabled }) {
  if (!enabled || proposal?.enabled !== true) return null;
  const rows = [
    ...(Array.isArray(proposal.buildings) ? proposal.buildings.flatMap((b) => (Array.isArray(b?.lineItems) ? b.lineItems : [])) : []),
    ...(Array.isArray(proposal.programs) ? proposal.programs : []),
    ...(Array.isArray(proposal.correctiveWork) ? proposal.correctiveWork : []),
  ];
  const priced = rows.filter(guideRowHasPositivePrice);
  if (!priced.length) return null;
  const disabled = terminalState === 'expired' || terminalState === 'declined';
  const keys = Array.isArray(proposal.guideKeys)
    ? [...new Set(proposal.guideKeys)]
    : (() => {
      const s = new Set(['commercial_proposal']);
      for (const r of priced) { const k = guideKeyForOneTimeItem(r); if (k) s.add(k); }
      return [...s];
    })();
  if (!keys.length) return null;
  const rodentReentry = priced.some((r) => hasIncludedReentryGuarantee(r));
  const trenchingWarranty = priced.some((r) => hasPurchasedTrenchingWarranty(r));
  const pestRecurringOnly = proposal.pestRecurringOnly === true;
  return keys.map((key) => <ServiceDetailsRequestRow key={key} token={token} serviceKey={key} disabled={disabled} preview={preview} rodentReentry={key === 'rodent' ? rodentReentry : false} trenchingWarranty={key === 'termite_trenching' ? trenchingWarranty : false} pestRecurringOnly={key === 'commercial_proposal' ? pestRecurringOnly : false} />);
}

// Customer-facing one-time labels: product names mean nothing to customers —
// "Advance Installation" / "Trelona Installation" render as "Termite Bait
// Installation" (owner 2026-07-10); the detail line keeps stations/LF.
function customerOneTimeLabel(item = {}) {
  if (isNoChargeStationSetup(item)) return 'Station setup';
  const label = String(item.label || '').trim();
  const isTermiteInstall = item.service === 'termite_bait_installation'
    || /\b(advance|trelona)\s+installation\b/i.test(label);
  if (isTermiteInstall) return 'Termite Bait Installation';
  if (item.service === 'wdo_inspection' || item.service === 'wdo') return 'WDO Inspection';
  if (item.service === 'termite_foam' || item.service === 'foam_drill') return 'Termite Foam Treatment';
  return label || 'One-time service';
}

export function SectionOneTimeBlock({ contribution, variant = 'trailing', noGuarantee = false, guaranteeScope: scopeProp = null }) {
  const scope = resolvedGuaranteeScope(scopeProp, noGuarantee);
  const items = Array.isArray(contribution?.items)
    ? contribution.items.filter((item) => item && item.quoteRequired !== true && item.kind !== 'quote_required')
    : [];
  if (!items.length) return null;
  const lead = variant === 'lead';
  // Owner copy (2026-07-10, investment framing): the termite install price
  // reads as a sentence, not a bare figure — "$639 gets every station in the
  // ground." Only the lead-variant termite install gets sentence treatment.
  const isTermiteInstall = (item) => item?.service === 'termite_bait_installation'
    || /\binstallation\b/i.test(String(item?.label || ''));
  return (
    <div style={lead
      ? { margin: '16px 0 4px' }
      : { borderTop: `1px solid ${ESTIMATE_BORDER}`, marginTop: 16, paddingTop: 14 }}>
      {/* No "One-time services" header inside a service box (owner
          2026-07-10) — the rows speak for themselves. */}
      <div style={{ display: 'grid', gap: 10 }}>
        {items.map((item, i) => {
          const amount = fmtMoney(Math.abs(Number(item.amount) || 0));
          // Each row states its own service's terms (server termsScope).
          const rowScope = serviceGuaranteeScope(scope, item.termsScope);
          const visibleDetail = copyAllowedInScope(item.detail, rowScope)
            ? item.detail
            : withoutClaimsOutsideScope(item.detail, rowScope, preSlabSelectedWarrantyPart(item));
          if (lead && isTermiteInstall(item) && !isNoChargeStationSetup(item)) {
            return (
              <div key={`${item.service || item.label || 'item'}-${i}`}>
                <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.navy }}>{customerOneTimeLabel(item)}</div>
                {visibleDetail ? (
                  <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 2, lineHeight: 1.35 }}>{visibleDetail}</div>
                ) : null}
                <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.navy, marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                  {amount} gets every station in the ground.
                </div>
                <OneTimeRowCopy copy={item.copy} item={item} guaranteeScope={rowScope} />
              </div>
            );
          }
          return (
            <div key={`${item.service || item.label || 'item'}-${i}`} style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 12, alignItems: 'start' }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, color: COLORS.navy }}>{customerOneTimeLabel(item)}</div>
                {visibleDetail ? (
                  <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 2, lineHeight: 1.35 }}>{visibleDetail}</div>
                ) : null}
                <OneTimeRowCopy copy={item.copy} item={item} guaranteeScope={rowScope} />
              </div>
              <div style={{ fontSize: 14, fontWeight: 700, color: COLORS.navy, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                {oneTimeAmountText(item, amount)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Calendar-day string (YYYY-MM-DD) rendered directly — no Date parsing,
// which would shift the stored day across the UTC/ET boundary (repo
// DATE-column convention).
const VISIT_MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtVisitDay(day) {
  const [y, m, d] = String(day || '').split('-').map(Number);
  if (!y || !m || !d || !VISIT_MONTH_SHORT[m - 1]) return null;
  return `${VISIT_MONTH_SHORT[m - 1]} ${d}, ${y}`;
}

// Existing-plan tier extension card (owner decision 2026-08-10): a
// tier-raising estimate for a current member lists the services they
// already have — the exact upcoming visits — struck through at today's
// contracted per-visit price with the combined tier's price beside it.
// Data is the FROZEN membership snapshot's existingServices (populated
// only when GATE_WAVEGUARD_EXTEND_EXISTING is on and this estimate raises
// the tier); accept applies the same frozen rows, so this card can never
// advertise a discount billing doesn't deliver. Renders nothing for
// leads, non-upgrades, or snapshots frozen while the gate was off.
export function ExistingPlanUpgradeCard({ membership, waveGuardTier, readOnly = false }) {
  const rows = (membership?.isExistingCustomer === true && Array.isArray(membership.existingServices)
    ? membership.existingServices
    : []).filter((svc) => Number(svc?.currentPerVisit) > 0 && Number(svc?.newPerVisit) > 0);
  if (!rows.length || !waveGuardTier) return null;
  const tierDisplay = glassCopyActive() ? glassTierDisplay(waveGuardTier) : waveGuardTier;
  return (
    <div style={estimateCard({ marginTop: 16 })}>
      {/* Inline header row (title + tier chip) — flex-wrap instead of the
          ServiceSection corner-pin, so no clearance dance on phones. */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between' }}>
        <h2 style={{ fontSize: 20, fontWeight: 500, lineHeight: 1.2, color: W.blueDeeper, margin: 0 }}>
          Your current services get the {tierDisplay} rate too
        </h2>
        {/* marginLeft:auto keeps the chip right-aligned even when the long
            title forces it onto its own wrapped row. */}
        <span style={{
          display: 'inline-block', padding: '4px 12px', marginLeft: 'auto',
          ...waveGuardChipStyle(waveGuardTier),
          borderRadius: 6, fontSize: 14, fontWeight: 700, letterSpacing: '0.02em',
          whiteSpace: 'nowrap',
        }}>
          WaveGuard {tierDisplay}
        </span>
      </div>
      {rows.map((svc) => {
        const visitDays = (Array.isArray(svc.upcomingVisitDates) ? svc.upcomingVisitDates : [])
          .map(fmtVisitDay).filter(Boolean);
        return (
          <div key={svc.key || svc.label} style={{ marginTop: 14 }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.navy }}>{svc.label}</div>
            {visitDays.length ? (
              <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 2 }}>
                {visitDays.length === 1 ? 'Upcoming visit: ' : 'Upcoming visits: '}
                {visitDays.join(' · ')}
              </div>
            ) : null}
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginTop: 6, fontVariantNumeric: 'tabular-nums' }}>
              <span style={{ fontSize: 16, color: ESTIMATE_MUTED, textDecoration: 'line-through', lineHeight: 1 }}>
                {fmtMoney(svc.currentPerVisit)}
              </span>
              <span style={{ fontSize: 20, fontWeight: 700, color: W.blueDeeper, lineHeight: 1 }}>
                {fmtMoney(svc.newPerVisit)}
              </span>
              {/* "/ application" is the estimate surface's one billing unit
                  (owner 2026-07-11) — PriceCard and the SSR membership block
                  both say it; "visit" stays schedule language only. */}
              <span style={{ fontSize: 14, color: ESTIMATE_MUTED }}>/ application</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 12, marginTop: 4, fontSize: 14, lineHeight: 1.35 }}>
              <span style={{ color: W.textBody, fontWeight: 600 }}>WaveGuard {tierDisplay} Discount</span>
              <span style={{ color: W.textBody, fontWeight: 600, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                −{fmtMoney(svc.perVisitSavings)}
              </span>
            </div>
            {svc.prepaid === true ? (
              <div style={{ fontSize: 14, color: W.textBody, marginTop: 4 }}>
                This service is prepaid — the difference is credited to your account instead.
              </div>
            ) : null}
          </div>
        );
      })}
      {!readOnly ? (
        <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 14 }}>
          Applied automatically when you approve this plan — your visit schedule doesn&apos;t change.
        </div>
      ) : null}
    </div>
  );
}

// Referral share card on the accepted / just-accepted screens
// (GATE_ESTIMATE_SUCCESS_REFERRAL). The render payload carries only the
// headline + CTA (and the offer line while GATE_REFERRAL_STEP2 is on); the tap
// POSTs /:token/referral-link, which enrolls the promoter — so a render never does. Same shared card as the service report.
// `staffView` — a staff preview of a PUBLISHED accepted estimate
// (?adminPreview=1) must never enroll the customer as a promoter: the card
// renders its staff state and never fetches, and the fetch it would make
// carries the same marker so the route refuses it too (GH codex P1 on #3710).
export function EstimateReferralCard({ referral, token, staffView = false }) {
  const fetchLink = async () => {
    const url = `${API_BASE}/estimates/${token}/referral-link${staffView ? '?adminPreview=1' : ''}`;
    const response = await fetch(url, { method: 'POST' });
    if (!response.ok) throw new Error(`referral link ${response.status}`);
    return response.json();
  };
  return (
    <ReferralShareCard
      referral={referral}
      fetchLink={fetchLink}
      staffView={staffView}
      className="estimate-referral-card"
      style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), marginTop: 16 }}
      // The estimate page has no report stylesheet — the card's class hooks
      // are inert here, so the estimate's own card typography rides inline.
      styles={{
        heading: { fontSize: 20, lineHeight: 1.35, fontWeight: 600, color: COLORS.navy, margin: '0 0 14px' },
        offer: { fontSize: 16, lineHeight: 1.5, color: COLORS.navy, margin: '-6px 0 14px' },
        button: { ...estimateCtaStyle, display: 'inline-block', fontSize: 16 },
        link: { ...estimateCtaStyle, display: 'inline-block', fontSize: 16, textDecoration: 'none', margin: '10px 6px 0' },
        code: { fontSize: 20, fontWeight: 700, color: COLORS.navy, letterSpacing: '0.04em', marginRight: 10 },
        copy: { ...estimateSecondaryCtaStyle, padding: '6px 12px', fontSize: 14 },
      }}
    />
  );
}

// Promo code field / note (GATE_ESTIMATE_PROMO_CODE): renders only from the
// payload's `promoCode` block. The page owns the endpoint; a staff preview
// never posts, and the request it would make carries the same marker so the
// route refuses it too.
// `onApplied` tells the page a code went on in this session: the section keeps its own
// state, so without it the page would still read the served `promoCode` until a reload.
// Next-step target for an applied promo or referral code card on an open
// configure-phase estimate (owner 2026-11-29: one-tap button, no forced scroll).
export function promoCodeNextStep({
  readOnlyPreview = false,
  submitting = false,
  ctaPhase = null,
  consumerNoticeBlocked = false,
  canShowSlotPicker = false,
  selectedSlotId = null,
  hasPaymentSection = false,
  onBooking = scrollToBookingSection,
  onPayment = scrollToPaymentSection,
} = {}) {
  if (readOnlyPreview || submitting || ctaPhase === 'submitting') return null;
  if (consumerNoticeBlocked) return { label: 'Sign notice to continue', onClick: onBooking };
  if (canShowSlotPicker && !selectedSlotId) return { label: 'Pick your first visit', onClick: onBooking };
  if (hasPaymentSection) return { label: 'Continue to approve', onClick: onPayment };
  return null;
}

export function EstimatePromoCode({ promoCode, token, staffView = false, onApplied = null, nextStep = null }) {
  if (!promoCode) return null;
  const submitCode = async (code) => {
    const url = `${API_BASE}/estimates/${token}/promo-code${staffView ? '?adminPreview=1' : ''}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const result = await response.json().catch(() => ({}));
    if (response.ok && result.promoCode?.applied && onApplied) onApplied();
    return response.ok ? { ok: true, promoCode: result.promoCode } : { ok: false, error: result.error };
  };
  // Keyed on the served state so a /data reload that changes it (the accept,
  // a code entered in another tab) replaces the section's own state.
  const stateKey = `${promoCode.applied?.code || ''}:${promoCode.applied?.credited === true}:${promoCode.canEnter === true}`;
  return <PromoCodeSection key={stateKey} promoCode={promoCode} submitCode={submitCode} staffView={staffView} nextStep={nextStep} />;
}

// Lawn program seasons (GATE_ESTIMATE_LAWN_CALENDAR): what each of the four
// SWFL turf seasons is FOR, as customer-facing education under the lawn
// price card. Owner 2026-09-05: the per-season application counts, month
// ranges, "now" marker, and the interval line read as a schedule promise
// and crowded the summer row on phones — the block now keeps only the
// program's annual count and four plain rows in calendar order. The count
// still comes from the /data payload (`lawnCalendar.programs[frequencyKey]`,
// built from the scheduling catalog) so the page never derives a program
// itself. No product, step, or fertilizer names — the per-visit program is
// owner-owned business logic, and the summer row stays jurisdiction-neutral
// because the fertilizer restriction window differs by county and city.
const LAWN_SEASONS = [
  { key: 'spring', label: 'Spring', focus: 'Support new growth', detail: 'Assess winter stress, manage weeds, and provide nutrition suited to your lawn as growth resumes.' },
  { key: 'summer', label: 'Summer', focus: 'Manage seasonal stress', detail: 'Monitor insects, disease, and irrigation stress. During local fertilizer restrictions, use permitted nutrients and targeted treatments as conditions warrant.' },
  { key: 'fall', label: 'Fall', focus: 'Adjust as conditions change', detail: 'Reassess nutrition as fertilizer restrictions lift, manage weeds, and monitor disease as temperatures change.' },
  { key: 'winter', label: 'Winter', focus: 'Maintain lawn health', detail: 'Adjust care for slower growth, manage weeds where needed, and monitor turf condition and irrigation needs.' },
];
const LAWN_SEASONS_INTRO = 'We inspect your lawn at each application and select treatments for its current conditions and local fertilizer rules. What we apply changes throughout the year.';

// `program` = { visitsPerYear } from the /data payload.
export function LawnProgramCalendar({ program }) {
  const [open, setOpen] = useState(false);
  // The browser print path keeps whatever is on screen: open the seasons
  // before the print dialog so a collapsed block does not drop the program
  // from the printed estimate (GH Codex P2). flushSync so the DOM is
  // expanded before beforeprint returns — a batched update could land after
  // the browser captured the page (pre-push Codex P1).
  useEffect(() => {
    const onBeforePrint = () => flushSync(() => setOpen(true));
    window.addEventListener('beforeprint', onBeforePrint);
    return () => window.removeEventListener('beforeprint', onBeforePrint);
  }, []);
  const n = Math.round(Number(program?.visitsPerYear) || 0);
  if (!(n > 0)) return null;
  // Softer than the card hairline so four stacked rows read as one list, not
  // four boxes; the block keeps clearance below it so the approval button
  // does not sit on the last row.
  const rowDivider = '1px solid rgba(4, 57, 94, 0.12)';
  return (
    <div aria-label="Your lawn program calendar" style={{ borderTop: `1px solid ${ESTIMATE_BORDER}`, marginTop: 16, paddingTop: 14, marginBottom: 8 }}>
      <div style={{ fontSize: 14, fontWeight: 700, color: ESTIMATE_MUTED, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
        Your program
      </div>
      <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 4, lineHeight: 1.5 }}>
        {n} applications a year
      </div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls="lawn-program-seasons"
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 8, padding: 0, border: 'none', background: 'transparent',
          fontSize: 16, fontWeight: 600, color: COLORS.glassNavy, cursor: 'pointer', fontFamily: 'inherit',
        }}
      >
        What each season covers
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 150ms' }}>
          <path d="M3 6l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <div id="lawn-program-seasons" hidden={!open}>
        <p style={{ fontSize: 15, color: ESTIMATE_BODY, lineHeight: 1.55, margin: '10px 0 4px' }}>
          {LAWN_SEASONS_INTRO}
        </p>
        <div role="list">
          {LAWN_SEASONS.map((s, i) => (
            <div key={s.key} role="listitem" data-season={s.key} style={{ padding: '12px 0', borderTop: i === 0 ? 'none' : rowDivider }}>
              <div style={{ fontSize: 16, lineHeight: 1.4, color: ESTIMATE_BODY }}>
                <span style={{ fontWeight: 600 }}>{s.label}</span>
                <span style={{ color: ESTIMATE_MUTED }}> · {s.focus}</span>
              </div>
              <div style={{ fontSize: 15, color: ESTIMATE_MUTED, lineHeight: 1.55, marginTop: 4 }}>
                {s.detail}
              </div>
            </div>
          ))}
        </div>
        <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 4, lineHeight: 1.5 }}>
          Timing shifts a little with weather and turf condition.
        </div>
      </div>
    </div>
  );
}

export function ServiceSection({
  section,
  servicesLength = 1,
  // The plan is charged BY THE MONTH — commercial (proposal or auto-priced) or
  // a current monthly member whose accept preserves membership billing. Either
  // way the bundle card keeps its combined total (codex #3128 r6).
  billsMonthly = false,
  // Monthly average: the "$X a month" line for this
  // service (and the one-time context sentence on a single-service page).
  // Null when the plan has no average, so the card is unchanged.
  monthlyAverageLine = null,
  monthlyAverageContext = null,
  waveGuardDiscountPct = null,
  memberPerApplicationSavings = null,
  selectedFrequencyKey,
  selectedAddOns = new Set(),
  onFrequencyChange,
  onAddOnToggle,
  disabled = false,
  // C4 plan-restart quote: the offer is frozen server-side (every repricing
  // mutation 409s restart_quote_frozen), so the cadence renders as fixed
  // text and the add-on / bond / interior pickers are omitted rather than
  // shown inert. Informational rows (details packet, comparison sheet) and
  // the price itself are unaffected.
  frozen = false,
  renderFlags = {},
  waveGuardTier,
  afterPrice = null,
  showGetServiceCta = false,
  noGuarantee = false,
  // The estimate's guarantee scope ('all' | 'satisfaction' | 'none'); older
  // callers pass the noGuarantee boolean instead.
  guaranteeScope: guaranteeScopeProp = null,
  showAddOns: showAddOnsProp = true,
  glassSetupBulletEligible = false,
  ctaSlotMeta = null,
  onPickTime,
  oneTimeEmbed = null,
  serviceDetailsRequest = null,
  termiteComparison = null,
  onSelectBondTerm = null,
  bondBusy = false,
  onToggleInteriorService = null,
  interiorBusy = false,
  // "I don't want this service" — wired only for sections the server stamped
  // removable (gate on, estimate still active, more than one recurring line).
  // { phase, quote, onPreview, onConfirm, onCancel }
  serviceOptOut = null,
  // Opens the "Does the lawn size look off?" sheet. Wired only when the
  // server payload flags measurementReviewEnabled (gate-on, non-preview).
  onMeasurementChallenge = null,
  // Lawn program calendar under the lawn price card — the payload's
  // lawnCalendar block ({ programs: { [frequencyKey]: { visitsPerYear } } },
  // gate on) when the plan is recurring, else null.
  lawnCalendar = null, walkthroughPhotos,
}) {
  // The estimate's scope governs lines that cover the whole estimate, such
  // as the approve CTA below (its approval covers every service, one-time
  // work included). The section's own rows state its own terms (server
  // termsScope) within it: a pest section beside rodent work keeps them.
  const estimateGuaranteeScope = resolvedGuaranteeScope(guaranteeScopeProp, noGuarantee);
  const sectionGuaranteeScope = serviceGuaranteeScope(estimateGuaranteeScope, section?.termsScope);
  // On phones the corner-pinned WaveGuard badge's 170px heading clearance
  // eats most of the card width and crunches the headline — stack the badge
  // in flow instead. Hook must precede the early return (rules of hooks).
  const compactTierBadge = useIsMobile(560);
  if (!section) return null;
  const frequencies = Array.isArray(section.frequencies) ? section.frequencies : [];
  const current = frequencies.find((frequency) => frequency.key === selectedFrequencyKey) || frequencies[0] || null;
  const copy = section.copy || {};
  // Glass cards restate the per-day figure with a value-anchor comparison
  // tail (pest keeps its cadence-matched trio; other programs get their
  // service-matched line). Sections without a glass line — and every
  // section when glass is off — keep their server-provided wording.
  // Resolved from the section KEY, not isPest: the server's unsplittable
  // multi-service section is keyed 'bundle' with isPest:true whenever pest
  // is among the services, and that section must keep its server bundle
  // wording rather than pest value copy (codex rd2).
  const sectionSlug = glassServiceSlug(section.key || section.label);
  const glassDayLines = glassCopyActive() ? glassDayLinesFor(sectionSlug) : null;
  const priceWording = glassDayLines
    ? { ...copy.priceWording, dayLineByKey: glassDayLines }
    : copy.priceWording;
  const showSlider = frequencies.length > 1 && !frozen;
  const showAddOns = showAddOnsProp
    && !frozen
    && section.isPest
    && section.isRecurring
    && renderFlags.showPestRecurringAddOns === true
    && Array.isArray(current?.addOns)
    && current.addOns.length > 0;
  // A one-line checklist that just re-states the quoted service name tells
  // the customer nothing ("What's included: Pest Control") — only render
  // when the list actually adds information (lawn/tree/mosquito programs
  // describe their applications here and nowhere else). Bundle boxes stay
  // checklist-free (owner directive), so single-service layouts only.

  // The synthetic unsplittable multi-service section (key 'bundle') keeps
  // waveGuardTierEligible=true whenever ANY member service is eligible, but
  // badging it would resurrect the deleted plan-level badge on the whole
  // "Recurring services" card (owner directive: recurring pest + mosquito
  // lines badge individually ONLY) — real per-service sections only.
  const sectionTierEligible = section?.waveGuardTierEligible !== false && section?.key !== 'bundle';
  const showTierBadge = !!waveGuardTier && sectionTierEligible;
  return (
    <section>
      {/* Frequency choice + price live in ONE shadow-box card, same
          treatment as every other section (owner: "all boxes should
          render like" the Waves AI card). */}
      <div style={estimateCard({ position: 'relative' })}>
        {/* WaveGuard membership badge pinned to the box's top-right corner
            (owner directive 2026-07-10 — was inline next to the price). On
            phones it stacks above the headline in flow (owner 2026-07-19 —
            the pinned badge's clearance crunched the headline). */}
        {showTierBadge ? (
          <div style={compactTierBadge
            ? { display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }
            : { position: 'absolute', top: 16, right: 16 }}>
            <span style={{
              display: 'inline-block', padding: '4px 12px',
              ...waveGuardChipStyle(waveGuardTier),
              borderRadius: 6, fontSize: 14, fontWeight: 700, letterSpacing: '0.02em',
              whiteSpace: 'nowrap',
            }}>
              WaveGuard {glassCopyActive() ? glassTierDisplay(waveGuardTier) : waveGuardTier}
            </span>
          </div>
        ) : null}
        {/* Every service box leads with its own service-related headline —
            the "HOW OFTEN?" eyebrow is gone and no-selector services
            (termite monitoring) get a headline too (owner 2026-07-10). The
            small service-name subheader that used to precede this on
            multi-service estimates is gone too (owner 2026-07-23): the
            headline already names the service, so "Tree & Shrub" over
            "Tree & Shrub Care by Waves" read double. */}
        <h2 style={{
          fontSize: 20, fontWeight: 500, lineHeight: 1.2,
          color: '#04395E', margin: '0 0 4px',
          // Corner-badge clearance — the headline is now the first line in
          // the card on every composition, so it always needs to clear the
          // absolutely-positioned WaveGuard chip (sized for the widest chip,
          // "WaveGuard Platinum"). None needed when the badge stacks in
          // flow on phones.
          paddingRight: showTierBadge && !compactTierBadge ? 170 : 0,
        }}>
          {{ ...SERVICE_CARD_HEADLINES, ...HEADLINES_BY_CHOICES[frequencies.length] }[sectionSlug]
            || (frozen ? 'Same protection — at today\'s price' : 'Same protection — pick the rhythm that fits your home')}
        </h2>
        {showSlider ? (
          <GlassFrequencyPills
            frequencies={frequencies}
            selected={selectedFrequencyKey}
            onChange={(next) => onFrequencyChange(section.key, next)}
            disabled={disabled}
          />
        ) : null}
        {frozen && frequencies.length > 1 && current?.label ? (
          <div data-testid="frozen-cadence" style={{ fontSize: 14, color: ESTIMATE_MUTED, margin: '2px 0 6px' }}>
            Cadence: <strong style={{ color: '#04395E' }}>{current.label}</strong>
          </div>
        ) : null}

        {/* Termite reads install-first (owner copy 2026-07-10, investment
            framing): stations go in once, then the bridge line hands off to
            the monitoring price so the two figures read as ONE plan. */}
        {sectionSlug === 'termite_bait' && oneTimeEmbed ? (
          <>
            <SectionOneTimeBlock contribution={oneTimeEmbed} variant="lead" guaranteeScope={sectionGuaranteeScope} />
            <div style={{ fontSize: 16, fontWeight: 700, color: '#04395E', margin: '14px 0 0' }}>
              Monitoring is what keeps them working:
            </div>
          </>
        ) : null}

        {current ? (
          <PriceCard
            frequency={current}
            // Commercial interior selection — drives the scope-aware
            // inclusions bullet. Falls back to the UNGATED sold-state flag so
            // an exterior-only plan keeps honest bullets even when the
            // selector gate is off (codex #3432 r9).
            commercialInteriorSelected={section.interiorOption
              ? section.interiorOption.selected !== false
              : (section.interiorScopeExcluded === true ? false : null)}
            // Every eligible section badges its own card — multi-service
            // plans no longer hoist one plan-level badge (owner directive
            // 2026-07-10). The server's waveGuardTierEligible flag keeps
            // palm/rodent cards badge-free, and the synthetic 'bundle'
            // fallback section never badges (see sectionTierEligible).
            waveGuardTier={sectionTierEligible ? waveGuardTier : null}
            // Authoritative tier pct so the savings stack can corroborate the
            // anchor gap before labeling it a WaveGuard discount (codex #3183
            // P1) — an ambiguous gap keeps the unlabeled strike-through.
            waveGuardDiscountPct={sectionTierEligible ? waveGuardDiscountPct : null}
            // Current-member estimates: the membership snapshot's applied
            // per-application saving for this service — corroborates the gap
            // when the margin guard capped the rate below the tier pct
            // (owner 2026-08-04: member savings show in the price itself).
            memberPerApplicationSavings={sectionTierEligible ? memberPerApplicationSavings : null}
            // The card corner carries the badge now — PriceCard keeps the
            // tier only for its per-row service tags.
            showTierBadge={false}
            // Every recurring service bills per application (owner directive
            // 2026-07-11) — all real service cards lead with the
            // per-application price, not just pest/mosquito/termite. PriceCard
            // still falls back to the cadence rate when no unambiguous
            // per-application price exists (multi-row bundles, flat-monthly
            // monitoring, ranged or quote-required pricing).
            //
            // The synthetic unsplittable 'bundle' section is excluded: it
            // carries the combined recurring total, but a legacy bundle can
            // itemize only ONE member service as a treatment row (an
            // unitemized lawn slice — see server buildServiceSection key
            // 'bundle'). PriceCard would then read that lone row as the whole
            // bundle's per-application headline and understate the plan vs the
            // cadence total accept/billing charges, so the bundle card keeps
            // its combined /mo total.
            preferPerApplicationPrice={section.key !== 'bundle'}
            // The area this section's price was computed from, next to the
            // price it explains (owner 2026-08-12). Never on the 'bundle'
            // card: that card carries a combined total, so hanging one
            // member service's area off it would read as the basis for the
            // whole plan — the same over-claim preferPerApplicationPrice
            // excludes bundles for.
            measuredBasis={section.key === 'bundle' ? null : (section.intelligence?.measuredBasis || null)}
            // The challenge link renders only where the basis line does.
            // Wrapped so the sheet receives the BASIS, not the click event.
            onMeasurementChallenge={section.key !== 'bundle' && section.intelligence?.measuredBasis && onMeasurementChallenge
              ? () => onMeasurementChallenge(section.intelligence.measuredBasis)
              : null}
            // The bundle card used to keep its combined /mo total here; that
            // is a plan total the estimate surface must not carry ("per
            // month" audit 2026-08-01) — its headline now names the billing
            // unit and the itemized rows carry the per-application prices.
            // Monthly-billed plans are the exemption: commercial approval is
            // explicitly monthly (and rows may carry no application count),
            // and a preserved monthly member's accept keeps monthly dues —
            // for both, the combined total IS the charge. Mirrors the SSR
            // recurringBilledMonthly fork (codex #3128 r4/r6).
            suppressCombinedTotal={section.key === 'bundle' && !billsMonthly}
            monthlyAverageLine={monthlyAverageLine}
            monthlyAverageContext={monthlyAverageContext}
            // The misting plan's refill line (null on every other section).
            refill={section.refill || null}
            wording={priceWording}
            glassSetupBullet={glassSetupBulletEligible}
            // showSavings only governs the struck-through pre-discount anchor
            // next to the member price now — the "You save" line is gone
            // (anchor−cadence delta misattributed to the tier; owner
            // directive to remove).
            showSavings={servicesLength === 1 || section?.waveGuardTierEligible !== false}
            guaranteeScope={sectionGuaranteeScope}
            // Guarantee line off under glass (owner 2026-07-23) — the approve
            // CTA's glass micro line states the same money-back guarantee
            // immediately below, so the in-card line read twice. Non-glass
            // single-service cards keep it: the CTA micro is glass-gated, so
            // removing it there would drop the page's only guarantee claim
            // (codex P2 r3).
          />
        ) : null}

        {section.key === 'lawn_care' && current && lawnCalendar?.programs?.[current.key] ? (
          <LawnProgramCalendar program={lawnCalendar.programs[current.key]} />
        ) : null}

        {/* Termite station rental rider (owner 2026-07-26): stations are
            rented, not purchased — $0 install, Waves retains ownership, and
            the uplift rides the same quarterly check. The server suppresses
            the rental's own section and stamps it here (same rider posture
            as the bond below); on solo termite estimates its figures are
            already folded into the price card above, and on bundles the
            plan totals carry it — so this row itemizes, it never adds.
            Keyed on the stamp alone, not the termite slug: the server also
            hosts it on the unsplittable 'bundle' fallback card (codex r1
            P1 — suppressed rental must always have a rendered disclosure). */}
        {section.stationRental ? (
          <div
            aria-label="Termite station rental"
            style={{ borderTop: `1px solid ${ESTIMATE_BORDER}`, marginTop: 16, paddingTop: 14 }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 12, alignItems: 'start' }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, color: COLORS.navy }}>
                  {section.stationRental.label || 'Termite Station Rental'}
                </div>
                {section.stationRental.detail ? (
                  <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 2, lineHeight: 1.35 }}>
                    {section.stationRental.detail}
                  </div>
                ) : null}
              </div>
              {/* priceItemized (GH codex r2 P1): the bundle ladder's own
                  treatment row already shows this amount — the rider then
                  carries only the ownership terms, never a second price. */}
              {section.stationRental.priceItemized ? null : (
                <div style={{ fontSize: 14, fontWeight: 700, color: COLORS.navy, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                  {fmtMoney(section.stationRental.perApplicationAdd)} / application
                </div>
              )}
            </div>
            <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 4, lineHeight: 1.35 }}>
              Included in your plan pricing.
            </div>
          </div>
        ) : null}

        {/* Termite bond selector (owner 2026-07-20): optional re-treatment
            warranty riding the same quarterly station check. Amounts come
            from the section's quote-time bondOptions snapshot; a pick calls
            PUT /:token/bond (server-side re-total) and the page reloads
            server truth — the displayed price and the billed price can never
            diverge. */}
        {sectionSlug === 'termite_bait' && Array.isArray(section.bondOptions)
          && section.bondOptions.length > 0 && onSelectBondTerm && !frozen ? (
          <div style={{ marginTop: 6 }} aria-label="Termite bond options">
            <div style={{ fontSize: 16, fontWeight: 700, color: '#04395E', margin: '10px 0 2px' }}>
              Termite Bond — optional re-treatment warranty
            </div>
            <GlassFrequencyPills
              frequencies={[
                { key: 'none', label: 'No bond' },
                ...section.bondOptions.map((opt) => ({
                  key: opt.key,
                  label: `${opt.label} · +$${opt.perApplicationAdd}/application`,
                })),
              ]}
              selected={section.selectedBondTerm || 'none'}
              onChange={(term) => onSelectBondTerm(term)}
              disabled={disabled || bondBusy}
            />
          </div>
        ) : null}

        {/* Commercial interior-service toggle (owner 2026-08-17): the interior
            component is priced from the building's size and customer-removable.
            Amounts come from the section's quote-time interiorOption snapshot;
            a toggle calls PUT /:token/interior-service (server-side re-total)
            and the page reloads server truth — the displayed price and the
            billed price can never diverge. Gated on the RAW section key: the
            glass slug normalizes commercial_pest to pest_control. */}
        {section.key === 'commercial_pest' && section.interiorOption
          && onToggleInteriorService && !frozen ? (
          <div style={{ marginTop: 6 }} aria-label="Interior service options">
            <div style={{ fontSize: 16, fontWeight: 700, color: '#04395E', margin: '10px 0 2px' }}>
              Interior service — treatments inside the building
            </div>
            {section.interiorOption.detail ? (
              <div style={{ fontSize: 14, color: '#3f6584', margin: '0 0 6px' }}>
                {section.interiorOption.detail}
              </div>
            ) : null}
            <GlassFrequencyPills
              frequencies={[
                {
                  key: 'included',
                  label: `Interior included · +$${section.interiorOption.perApplicationAdd}/application`,
                },
                { key: 'excluded', label: 'Exterior only' },
              ]}
              selected={section.interiorOption.selected ? 'included' : 'excluded'}
              onChange={(key) => {
                const next = key === 'included';
                if (next !== Boolean(section.interiorOption.selected)) onToggleInteriorService(next);
              }}
              disabled={disabled || interiorBusy}
            />
          </div>
        ) : null}

        {/* One-time work belonging to THIS service lives inside its service
            box — multi-service plans no longer detach it into a separate card
            (owner 2026-07-10). Termite renders its install ABOVE the price
            (lead variant above); everything else trails the price block. */}
        {sectionSlug === 'termite_bait' ? null : <SectionOneTimeBlock contribution={oneTimeEmbed} guaranteeScope={sectionGuaranteeScope} />}<WalkthroughPhotosStrip items={walkthroughPhotos} variant="card" />

        {serviceDetailsRequest ? (
          <ServiceDetailsRequestRow
            token={serviceDetailsRequest.token}
            serviceKey={section.key}
            disabled={serviceDetailsRequest.disabled === true}
            preview={serviceDetailsRequest.preview === true}
          />
        ) : null}

        {/* Buy-vs-rent options sheet (GATE_TERMITE_COMPARISON_SHEET, dark).
            Same tokenized-PDF pattern as the details packet above; the
            server's fail-closed builder 404s when the rental can't actually
            price, so this link only ships where both columns are real. */}
        {termiteComparison ? (
          <div style={{ marginTop: 10, textAlign: 'center' }}>
            <a
              href={termiteComparison.preview ? undefined : `${API_BASE}/estimates/${termiteComparison.token}/warranty-comparison/pdf`}
              target={termiteComparison.preview ? undefined : '_blank'}
              rel={termiteComparison.preview ? undefined : 'noopener noreferrer'}
              onClick={termiteComparison.preview ? (e) => e.preventDefault() : undefined}
              style={{ fontSize: 14, fontWeight: 600, color: ESTIMATE_TEXT, textDecoration: 'underline', cursor: 'pointer' }}
            >
              Buying vs. renting your bait stations — see both side by side (PDF)
            </a>
          </div>
        ) : null}

        {/* Service opt-out. Quiet text action, never a destructive-red button:
            red on this page is reserved for error banners, and a red control
            here would be a new visual precedent on a customer surface. The
            confirm panel shows the REAL post-removal numbers from the server's
            dryRun — a removal can raise the price of the services they keep,
            and that must never happen silently. */}
        {serviceOptOut ? (
          <div style={{ marginTop: 12 }}>
            {/* 'submitting' keeps the panel up: dropping back to the plain
                link mid-commit would flash the price the customer is in the
                middle of changing. */}
            {(serviceOptOut.phase === 'preview' || serviceOptOut.phase === 'submitting') && serviceOptOut.quote ? (
              <div style={estimateInnerBox({ padding: '14px 16px' })}>
                <div style={{ fontSize: 16, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>
                  Remove {section.label}?
                </div>
                {/* No combined plan totals here — the owner's price-copy rule
                    bans "$X/mo"/"$X/yr" on customer estimate surfaces. The
                    dryRun's disclosures carry the real changes in
                    per-application terms; the first-visit line is an invoice
                    preview (exempt class). */}
                <div style={{ fontSize: 14, color: ESTIMATE_TEXT, lineHeight: 1.55 }}>
                  {Number(serviceOptOut.quote.next?.onetimeTotal || 0)
                    !== Number(serviceOptOut.quote.previous?.onetimeTotal || 0) ? (
                      <>Your first visit becomes{' '}
                        <strong>${Number(serviceOptOut.quote.next?.onetimeTotal || 0).toFixed(2)}</strong>
                        {' '}(was ${Number(serviceOptOut.quote.previous?.onetimeTotal || 0).toFixed(2)}).
                      </>
                    ) : (serviceOptOut.quote.disclosures || []).length === 0 ? (
                      <>Your estimate updates right away, and you can add it back anytime before accepting.</>
                    ) : null}
                </div>
                {(serviceOptOut.quote.disclosures || []).length ? (
                  <ul style={{ margin: '10px 0 0', paddingLeft: 18, fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.55 }}>
                    {serviceOptOut.quote.disclosures.map((d, i) => (
                      <li key={d.code ? `${d.code}-${i}` : i} style={{ marginBottom: 4 }}>{d.message}</li>
                    ))}
                  </ul>
                ) : null}
                <div style={{ display: 'flex', gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={serviceOptOut.onConfirm}
                    disabled={serviceOptOut.phase === 'submitting'}
                    style={{
                      ...estimateCtaStyle,
                      padding: '10px 18px', fontSize: 14,
                      opacity: serviceOptOut.phase === 'submitting' ? 0.6 : 1,
                      cursor: serviceOptOut.phase === 'submitting' ? 'default' : 'pointer',
                    }}
                  >
                    {serviceOptOut.phase === 'submitting' ? 'Updating…' : `Yes, remove ${section.label}`}
                  </button>
                  <button
                    type="button"
                    onClick={serviceOptOut.onCancel}
                    disabled={serviceOptOut.phase === 'submitting'}
                    style={{
                      ...estimateSecondaryCtaStyle,
                      padding: '10px 18px', fontSize: 14,
                      cursor: serviceOptOut.phase === 'submitting' ? 'default' : 'pointer',
                    }}
                  >
                    Keep it
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ textAlign: 'center' }}>
                <button
                  type="button"
                  onClick={serviceOptOut.onPreview}
                  disabled={serviceOptOut.phase === 'previewing'}
                  style={{
                    background: 'none', border: 'none', padding: 0,
                    fontSize: 14, fontWeight: 600, color: ESTIMATE_BODY,
                    textDecoration: 'underline', cursor: 'pointer',
                  }}
                >
                  {serviceOptOut.phase === 'previewing'
                    ? 'Checking your new price…'
                    : `I don't want ${section.label}`}
                </button>
              </div>
            )}
          </div>
        ) : null}

        {showGetServiceCta ? (
          <GetServiceTodayCta
            showGuaranteeMicro
            slotMeta={ctaSlotMeta}
            onPickTime={onPickTime}
            // Synthetic unsplit-bundle sections resolve their terms from the
            // member services; a lone unresolvable key stays terms-neutral.
            microText={glassCtaMicroForKeys(
              Array.isArray(section.memberKeys) && section.memberKeys.length
                ? section.memberKeys
                : [section.key || section.label],
              { scope: estimateGuaranteeScope },
            )}
          />
        ) : null}
      </div>

      {afterPrice}

      {/* "What's included" checklist removed (owner 2026-07-06) — the plan
          card's inclusions already carry this. */}

      {showAddOns ? (
        <AddOnsBlock
          addOns={current?.addOns || []}
          selectedKeys={selectedAddOns}
          onToggle={(key) => onAddOnToggle(section.key, key)}
          disabled={disabled}
        />
      ) : null}
    </section>
  );
}

// Phases where slot (re)selection must be inert: 'submitting' has a
// reserve/accept in flight, 'review' holds a live reservation, 'success' is
// booked. 'configure' / 'slot_conflict' / 'reservation_expired' stay out of
// this set — those render the picker for the customer to (re)pick a slot,
// and every path back to them clears the reservation first.
const SLOT_SELECTION_LOCKED_PHASES = new Set(['submitting', 'review', 'success']);
// The two codes a refused plan quote answers with, from the accept and from both card steps: the page keeps the
// server's message in its stale-quote banner and links back to the portal (docs/public-route-contracts.md).
const STALE_QUOTE_CODES = new Set(['RESTART_STATE_CHANGED', 'PLAN_START_STATE_CHANGED']);

// Remount the estimate view whenever the bearer :token changes, so NO state
// survives an A→B navigation: reservation, the live Stripe deposit / card-hold
// / recurring-card / inline-card intents (and their setup-intent id refs), the
// CTA phase, the success/accept result, the selected slot, and every child
// component's own state. React reuses this instance when only the :token param
// changes, so without the remount those atoms carry A's held reservation and
// payment intents into B. It also neutralizes a slow /:token/data fetch: a
// response for A that resolves after navigating to B lands on the unmounted
// old tree and is dropped, instead of rendering A's PII/pricing under B's URL.
// The server's decision (estimate.regulatedCertificateSurface, computed from
// the raw one-time rows before any breakdown alignment) wins outright; the
// row-based derivation below is the fail-closed fallback for payloads that
// predate the flag and for the dev-preview fixtures.
export function estimateHasRegulatedCertificateSurface(serviceCategory, services = [], oneTimeItems = [], serverAffirmed = false) {
  if (serverAffirmed === true) return true;
  const regulatedCategories = new Set(['wdo_inspection', 'pre_slab_termiticide']);
  return regulatedCategories.has(serviceCategory)
    || services.some((service) => regulatedCategories.has(glassServiceSlug(service?.key || service?.name)))
    || oneTimeItems.some((item) => regulatedCategories.has(glassServiceSlug(item?.service || item?.label || item?.name)));
}

function isRegulatedSurfaceForData(data) {
  if (!data?.estimate) return false;
  const servicesNow = pricingServices(data.pricing);
  const serviceCategory = data.estimate.serviceCategory
    || (servicesNow.length > 1 ? 'bundle' : servicesNow[0]?.key)
    || 'pest_control';
  return estimateHasRegulatedCertificateSurface(
    serviceCategory,
    servicesNow,
    data.pricing?.oneTimeBreakdown?.items || [],
    data.estimate.regulatedCertificateSurface === true,
  );
}

// Slice 3b: a termite annual offer that closed unsigned — shown both after
// an accept retry (nextStep 'offer_closed') and on a normal reload
// (/data estimate.annualPlanOfferClosed).
function AnnualOfferClosedCard() {
  return (
    <div style={{ ...estimateCard({ padding: 24, textAlign: 'center' }), borderTop: `4px solid ${ESTIMATE_MUTED}` }}>
      <div style={{ fontSize: 24, fontWeight: 700, color: COLORS.navy, marginTop: 8 }}>
        This plan offer has closed.
      </div>
      <div style={{ fontSize: 16, color: ESTIMATE_BODY, marginTop: 12, lineHeight: 1.5 }}>
        The signing window closed before a signature came in. Nothing was charged or booked. Contact Waves
        if you'd still like the annual plan — we're happy to send a new quote.
      </div>
    </div>
  );
}

function useRefusedSlotKeys(serviceMode, selectedFrequency, serviceCadences, firstVisitService) {
  const [excludedSlotKeys, setExcludedSlotKeys] = useState([]);
  useEffect(() => { setExcludedSlotKeys([]); }, [serviceMode, selectedFrequency, serviceCadences, firstVisitService]);
  const recordRefusedSlot = useCallback((body, fallbackSlotId) => {
    const refusedKey = body?.offerExpired ? '' : String(body?.slotId || fallbackSlotId || '').split('.')[0];
    if (refusedKey) setExcludedSlotKeys((prev) => (prev.includes(refusedKey) ? prev : [...prev, refusedKey]));
  }, []);
  return [excludedSlotKeys, recordRefusedSlot];
}

function EstimateModeChoice({
  modeChoiceRef, show, tiered, offerTiers, serviceMode, onSelectOfferTier, disabled,
  estimate, pricing, tierCurrentRows, tierCadenceIsDefault, pendingTier, tierCommitting,
  optOut, tierCompanionKey, confirmTierMove, cancelTierMove, onModeChange,
}) {
  if (!show) return null;
  const pendingChange = pendingTier ? {
    phase: tierCommitting || (optOut.sectionKey === tierCompanionKey && optOut.phase === 'submitting')
      ? 'committing'
      : (optOut.sectionKey === tierCompanionKey ? optOut.phase : 'idle'),
    targetKey: pendingTier,
    quote: optOut.sectionKey === tierCompanionKey ? optOut.quote : null,
    onConfirm: confirmTierMove,
    onCancel: cancelTierMove,
  } : null;
  return (
    <div ref={modeChoiceRef} data-mode-choice="">
      {tiered ? (
        <OfferTierPicker
          tiers={offerTiers}
          selectedKey={selectedOfferTierKey(offerTiers, serviceMode)}
          onSelect={onSelectOfferTier}
          disabled={disabled}
          estimate={estimate}
          currentRows={tierCurrentRows}
          cadenceIsDefault={tierCadenceIsDefault}
          change={pendingChange}
        />
      ) : (
        <OneTimeModeToggle
          mode={serviceMode}
          oneTimePrice={pricing.anchorOneTimePrice}
          serviceCategory={estimate.serviceCategory}
          disabled={disabled}
          onChange={onModeChange}
        />
      )}
    </div>
  );
}

export default function EstimateViewPage() {
  const { token } = useParams();
  const { setFooterNoGuarantee } = useWavesShell();
  const websiteMode = new URLSearchParams(window.location.search).get('website') === '1';
  return <EstimateViewPageInner key={token || 'no-token'} websiteMode={websiteMode} setFooterNoGuarantee={setFooterNoGuarantee} />;
}

function AuthoredProposalExclusionCard({ studio, address }) {
  if (!hasExclusionStudio(studio)) return null;
  return <section style={estimateCard()}><ExclusionWorkDiagram studio={studio} address={address} variant="card" /></section>;
}
const sameDayCreditAcceptField = (data) => (data?.estimate?.sameDayCreditActive !== undefined ? { acceptedSameDayCreditActive: data.estimate.sameDayCreditActive } : {});
const isRefreshableTermsOrCredit409 = (code) => code === 'TERMS_VERSION_STALE' || code === 'SAME_DAY_CREDIT_EXPIRED';

function recurringCardIntentBody(serviceMode, paymentMethodPreference, firstVisitService, extra = {}) {
  return JSON.stringify({
    serviceMode,
    paymentMethodPreference,
    ...(serviceMode !== 'one_time' && firstVisitService ? { firstVisitService } : {}),
    ...extra,
  });
}

export function resolveEffectiveRecurringCardPolicy(basePolicy, multiHourManualScheduleAccept) {
  if (!multiHourManualScheduleAccept || !(basePolicy?.required || basePolicy?.afterVisitExisting)) return basePolicy;
  return {
    ...basePolicy,
    required: false,
    exemptReason: 'multi_hour_office_schedule',
    afterVisitExisting: false,
    afterVisitConsent: false,
    afterVisitPaused: false,
    afterVisitAutopayOff: false,
    setupFeeAfterFirstVisit: false,
    prepayAfterFirstVisit: false,
  };
}

function toMultiHourAcceptance(base, src) {
  return {
    ...base,
    mode: 'multi_hour_office_schedule',
    ctaLabel: 'Approve estimate',
    reason: src.reason || null,
    ...(src.estimatedMinutes ? { estimatedMinutes: src.estimatedMinutes } : {}),
    ...(src.multiDay === true ? { multiDay: true } : {}),
  };
}

function resolveEffectiveAcceptance(rawAcceptance, modeMultiHourOverride, serviceMode, slotMultiHourOverride) {
  let resolved = rawAcceptance;
  if (modeMultiHourOverride) {
    if (modeMultiHourOverride.multiHourOfficeSchedule === true && rawAcceptance.mode === 'standard_slot_pick') {
      resolved = toMultiHourAcceptance(rawAcceptance, modeMultiHourOverride);
    } else if (modeMultiHourOverride.multiHourOfficeSchedule === false && rawAcceptance.mode === 'multi_hour_office_schedule') {
      resolved = { ...rawAcceptance, mode: 'standard_slot_pick', ctaLabel: 'Pick appointment', reason: null };
    }
  }
  if (serviceMode !== 'one_time' && slotMultiHourOverride === false && resolved.mode === 'multi_hour_office_schedule') {
    return { ...resolved, mode: 'standard_slot_pick', ctaLabel: 'Pick appointment', reason: null };
  }
  if (serviceMode !== 'one_time' && slotMultiHourOverride?.multiHourManualScheduling
    && (resolved.mode === 'standard_slot_pick' || resolved.mode === 'multi_hour_office_schedule')) {
    return toMultiHourAcceptance(resolved, slotMultiHourOverride);
  }
  return resolved;
}

function resolveLoadedServiceMode(body, prev, preserveSelection) {
  const est = body && body.estimate ? body.estimate : {};
  const defaultMode = est.defaultServiceMode || (body && body.pricing && body.pricing.defaultServiceMode);
  if (est.acceptedServiceMode === 'one_time' || est.acceptedServiceMode === 'recurring') return est.acceptedServiceMode;
  if (est.isOneTimeOnly === true || defaultMode === 'one_time') return 'one_time';
  if (preserveSelection) return prev;
  return (est.initialServiceMode || defaultMode) === 'one_time' ? 'one_time' : 'recurring';
}

function EstimateViewPageInner({ websiteMode = false, setFooterNoGuarantee = null }) {
  const { token } = useParams();
  // Root subscription to the module-global glass-copy flag: a change
  // (setGlassDefault from a /data load) re-renders this tree, so every
  // descendant's render-time glassCopyActive() read stays consistent — no
  // memo boundaries exist below. Without this, a flag flip never scheduled a
  // re-render and siblings painted torn glass/plain copy.
  useGlassCopyActive();
  // Same root subscription for the commercial glass release flag — its
  // render-time commercialGlassActive() reads (copy category, PriceCard row
  // slugs) need the identical torn-paint guarantee.
  useCommercialGlassActive();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState(false);
  // Set from the /data 404 body — true only when the server confirms this
  // token is a real published estimate that expired (see NotFoundCard).
  const [extensionEligible, setExtensionEligible] = useState(false);
  // Extra details the eligible-expired 404 body carries for the expired card.
  const [expiredInfo, setExpiredInfo] = useState(null);
  // Staff draft preview (?adminPreview=1 — opened from the estimate tool's
  // "Customer View" / the estimates list's Preview). Makes the /data fetch
  // attach the staff session's Bearer token so the server will serve an
  // UNPUBLISHED draft through this page — the real customer renderer —
  // instead of the diverging legacy SSR preview. Read once; the 3DS param
  // scrub below leaves unrelated params (incl. this one) in place.
  const [adminPreviewRequested] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('adminPreview') === '1';
    } catch {
      return false;
    }
  });
  // Preview mode is verified by the server. A copied query marker or an
  // expired staff token must not disable an ordinary customer view.
  const adminDraftPreview = data?.adminDraftPreview === true;
  const readOnlyPreview = data?.verifiedStaffPreview === true || adminDraftPreview;
  // Florida consumer notice: /data carries cta.consumerNotice only for a
  // termite line on an open estimate. Until it reads 'signed' EVERY accept control is held off through this one flag
  // (slot-to-payment choice, confirm, the prepay confirm, the accept itself); the server refuses the accept too.
  const consumerNoticeBlocked = !!data?.cta?.consumerNotice && data.cta.consumerNotice.state !== 'signed';
  // Headless document capture (?mode=pdf — mirrors /report/:token?mode=pdf):
  // renders EstimateProposalDocument instead of the interactive page. The
  // /data fetch carries the mode (plus the optional signed valid-through pin)
  // so the server skips view side effects and ships the proposal block.
  const [pdfDocumentMode] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('mode') === 'pdf';
    } catch {
      return false;
    }
  });
  const [pdfDocPin] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('dpin') || null;
    } catch {
      return null;
    }
  });
  // The footer's "Backed by the Waves Guarantee" covers the whole estimate,
  // so it needs every service to carry the plan terms: the server's
  // noEstimateWideGuarantee (a rodent, commercial, termite or unknown service
  // anywhere). The document it renders reads the same scope as its own terms
  // line (proposalGuaranteeScope, which also honors the page's decision).
  const footerNoGuaranteeClaims = data === null
    ? null
    : (pdfDocumentMode && data?.documentRender === true
        ? proposalGuaranteeScope(data) !== 'all'
        : data?.estimate?.noGuaranteeClaims === true || data?.estimate?.noEstimateWideGuarantee === true);
  useLayoutEffect(() => {
    setFooterNoGuarantee?.(footerNoGuaranteeClaims);
    return () => setFooterNoGuarantee?.(false);
  }, [footerNoGuaranteeClaims, setFooterNoGuarantee]);

  const [selected, setSelected] = useState({});
  const [selectedAddOns, setSelectedAddOns] = useState({});
  const [selectedSlotId, setSelectedSlotId] = useState(null);
  const [firstVisitService, setFirstVisitService] = useState(null);
  const [slotMultiHourOverride, setSlotMultiHourOverride] = useState(null);
  // GATE_ESTIMATE_APPROVE_PREFERRED_TIME: the first-visit request this tab just sent ({ days, window }). Nothing is stored, so a
  // reopened link shows the normal picker and the request link again.
  const [sentFirstVisitRequest, setSentFirstVisitRequest] = useState(null);
  // Website flow: counts customer time picks. The payment choices mount under
  // the slot list, far below a phone screen, so a pick scrolls to them. A
  // selection restored at mount or after a review cancel never bumps it.
  const [websitePickTick, setWebsitePickTick] = useState(0);
  useEffect(() => {
    if (websitePickTick === 0) return undefined;
    // Next frame: the payment section mounts with the pick's own render.
    const frame = window.requestAnimationFrame(() => scrollToPaymentSection());
    return () => window.cancelAnimationFrame(frame);
  }, [websitePickTick]);
  // First open slot ymd, reported up by SlotPicker for the hero {date} token.
  const [firstSlotDate, setFirstSlotDate] = useState(null);
  // Slot metadata for the glass slot-aware CTAs/tech chip ("Approve — Tue
  // 9:00 AM") — SlotPicker reports it alongside the id; cleared with it.
  const [selectedSlotMeta, setSelectedSlotMeta] = useState(null);
  const [pickTimePrompt, setPickTimePrompt] = useState(0);
  useEffect(() => { if (selectedSlotId) setPickTimePrompt(0); }, [selectedSlotId]);
  const promptPickTime = useCallback(() => { if (!selectedSlotId) setPickTimePrompt((n) => n + 1); scrollToBookingSection(); }, [selectedSlotId]);
  // Curated Google-review pool for the glass hero proof strip (PR C) —
  // fetched only when the glass copy is active.
  const featuredReviews = useFeaturedReviews(glassCopyActive(), 12);
  // serviceMode: 'recurring' | 'one_time'. Most estimates default to
  // recurring; structurally one-time estimates are forced to one_time after
  // the data endpoint loads.
  const [serviceMode, setServiceMode] = useState('recurring');
  const [paymentPreference, setPaymentPreference] = useState(null);
  const [ctaPhase, setCtaPhaseState] = useState('configure');
  // "Does the lawn size look off?" sheet — holds the measuredBasis the
  // customer challenged (null = closed). Only openable when the server
  // payload flags measurementReviewEnabled.
  const [measurementReviewBasis, setMeasurementReviewBasis] = useState(null);
  const [softExitOpen, setSoftExitOpen] = useState(false);
  // A promo or referral code applied in this session (the served promoCode block is older).
  const [codeAppliedHere, setCodeAppliedHere] = useState(false);
  const modeChoiceRef = useRef(null);
  const modeChoiceInStickyZone = useStickyBlockedByModeChoice(modeChoiceRef, modeChoiceDepKeyFor(data, ctaPhase, serviceMode));
  // Mirrors ctaPhase SYNCHRONOUSLY. ctaPhase is React state, so async work
  // started before a phase change — e.g. a SlotPicker AI slot search —
  // captures the OLD phase in its closure: when it resolved mid-submission
  // (or after the page entered review with a live reservation) its
  // selectSlot(null) passed the state guard and cleared the slot the
  // in-flight accept / held reservation was committing. The ref object is
  // stable across renders, so even a stale callback reads the live value.
  // Every phase transition goes through setCtaPhase below, keeping the ref
  // in lockstep on all submit/exit paths.
  const ctaPhaseRef = useRef('configure');
  // Serializes add-on toggle PUT+reload sequences (see onToggleAddOn).
  const addOnMutationChainRef = useRef(Promise.resolve());
  // Bumped by every repricing mutation run (add-on/bond/interior, success or
  // failure) — performAccept compares it across its chain-settle wait: a
  // moved epoch means the totals/payment options the customer reviewed were
  // repriced underneath the approval click, so the accept aborts back to
  // configure instead of resuming its pre-toggle closure and sending a
  // payment preference the repricing flow deliberately cleared
  // (codex #3432 r13 P2).
  const repriceEpochRef = useRef(0);
  const setCtaPhase = useCallback((phase) => {
    ctaPhaseRef.current = phase;
    setCtaPhaseState(phase);
  }, []);
  const [reservation, setReservation] = useState(null);
  const [acceptResult, setAcceptResult] = useState(null);
  const [error, setError] = useState(null);
  // Missing-contact capture (owner ruling 2026-09-27): rendered only when
  // the server's contactGaps says a field is actually missing. Last name is
  // required client-side (Accept stays disabled / shows an inline error
  // until filled); email is optional and skippable. contactLastNameTouched
  // gates the inline error to after the customer has actually left the
  // field, so it doesn't render red on first paint.
  const [contactFirstName, setContactFirstName] = useState('');
  const [contactFirstNameTouched, setContactFirstNameTouched] = useState(false);
  const [contactLastName, setContactLastName] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactLastNameTouched, setContactLastNameTouched] = useState(false);
  const [contactEmailTouched, setContactEmailTouched] = useState(false);
  // Mobile number for an estimate that has none (contactGaps.phone). Saved by
  // its own request (PUT /contact-phone) before the card step and Accept.
  const [contactPhone, setContactPhone] = useState('');
  const [contactPhoneSaving, setContactPhoneSaving] = useState(false);
  const [contactPhoneError, setContactPhoneError] = useState('');
  // Acceptance deposit (flat $49/$99). depositIntent holds the live
  // POST /deposit-intent response while the Payment Element modal is open;
  // the ref carries the paid PI id into accept (server live-verifies it —
  // the id is flow plumbing, not trust).
  const [depositIntent, setDepositIntent] = useState(null);
  const depositPaymentIntentIdRef = useRef(null);
  // One-time card-on-file hold (dark until ONE_TIME_CARD_HOLD). cardHoldIntent
  // holds the live POST /card-hold-intent response while the capture modal is
  // open; the succeeded SetupIntent id rides to accept via the ref.
  const [cardHoldIntent, setCardHoldIntent] = useState(null);
  const cardHoldSetupIntentIdRef = useRef(null);
  // Live-ref accept lock (same reasoning as ctaPhaseRef): performAccept is
  // also reached with ctaPhaseRef already 'submitting' (handleConfirm's
  // deposit/card-hold exempt fall-through), so it carries its own synchronous
  // single-flight latch — a double-invoke must not double-PUT /accept.
  const acceptInFlightRef = useRef(false);
  // Recurring card-on-file (dark until RECURRING_CARD_ON_FILE).
  // recurringCardIntent holds the live POST /recurring-card-intent response
  // while the Auto Pay capture modal is open.
  const [recurringCardIntent, setRecurringCardIntent] = useState(null);
  // Ref mirror for async guards (r3 P2): the inline pre-mint's fetch can
  // resolve AFTER the customer confirmed via the modal fallback — the
  // resolve-time check needs the live modal state, not its closure snapshot.
  const recurringCardIntentOpenRef = useRef(false);
  const recurringCardSetupIntentIdRef = useRef(null);
  // GATE_PAF_SETUP_FEE: whether THIS RENDER shows the "setup fee billed with your
  // first visit" promise (set from the render-time value below); /accept attests
  // it and the server refuses (409 SETUP_FEE_TERMS_REFRESH) on any difference.
  const setupFeeAfterVisitShownRef = useRef(false);
  // A SETUP_FEE_TERMS_REFRESH 409 returns the promise the accept would apply
  // (it reads the post-conversion lane, which /data cannot always predict);
  // it wins for THIS selection so the next confirm attests it instead of
  // refusing again.
  const [setupFeePromiseOverride, setSetupFeePromiseOverride] = useState(null);
  const setupFeeSelectionKeyRef = useRef('');
  // GitHub Codex #5481 r3: the collection promise the capture UI RENDERED for
  // the captured intent — { tender, variant, version } — recorded at the moment
  // of capture, never recomputed at accept (a plan switch after the capture must
  // not change what the customer is said to have seen). afterVisitRenderedRef
  // is the render-time promise the capture surfaces are currently showing.
  const recurringCardRenderedConsentRef = useRef(null);
  const afterVisitRenderedRef = useRef({ afterVisit: false, version: AFTER_VISIT_CONSENT_VERSION });
  // GATE_PAF_PREPAY: whether the capture surfaces currently render the
  // after_visit_prepay timing (GitHub Codex #5595 r1): a capture only stands in
  // for the quote's consent when it showed the same charge timing.
  const prepayAfterVisitRenderedRef = useRef(false);
  // The accept's in-transaction promise can be narrower than /data's best
  // case for reasons the page cannot see (an existing customer whose series
  // already exists gets an UNATTACHED first invoice, paid by link at accept).
  // A CONSENT_VARIANT_STALE 409 returns that promise; remember it for THIS
  // selection so the next capture renders the base text instead of looping.
  // The accept's per-selection timing answer from a refused confirm:
  // { key, deferred } (lib/paymentTiming.js). Honored for that selection only.
  const [timingAnswer, setTimingAnswer] = useState(null);
  const afterVisitSelectionKeyRef = useRef('');
  // Whether THIS render shows "billed after your first visit" payment timing;
  // attested on /accept, which refuses (PAYMENT_TIMING_REFRESH) when the
  // standard invoice would actually go out payable at accept.
  const afterVisitTimingShownRef = useRef(false);
  const noteRenderedRecurringConsent = useCallback((tender) => {
    const t = tender === 'us_bank_account' ? 'us_bank_account' : 'card';
    const cur = afterVisitRenderedRef.current;
    const afterVisit = cur.afterVisit === true && t === 'card';
    recurringCardRenderedConsentRef.current = {
      tender: t,
      variant: afterVisit ? 'after_visit_card' : null,
      // The base card / ACH text this bundle rendered carries its own version
      // (GitHub Codex #5481 r5 P1), attested like the after-visit one.
      version: afterVisit ? cur.version : CONSENT_VERSION,
      prepayAfterVisit: prepayAfterVisitRenderedRef.current === true,
    };
  }, []);
  // Server said RECURRING_CARD_REQUIRED but our /data snapshot predates the
  // requirement (flag flipped mid-session, or an exemption changed between
  // /data and /accept) — force the capture branch on the next confirm so the
  // customer isn't stuck re-submitting the same 402 until a full reload.
  const recurringCardForceRef = useRef(false);
  // In-lane prepay exact-total quote (PREPAY_CHARGE_QUOTE 402): the server
  // computes the exact surcharged total for the card that will actually be
  // charged and refuses to accept until the customer acknowledges it. The
  // quote renders as a "Confirm & pay $T" step in review; the ref carries
  // the acknowledged cents into the re-submitted accept. Server-authoritative:
  // a stale ack simply earns a fresh quote.
  const [prepayChargeQuote, setPrepayChargeQuote] = useState(null);
  // Auto-satisfy quote step's authorization checkbox (Codex #3492 r11):
  // those accepts have no capture UI, so the v11 immediate-charge
  // authorization renders HERE with a required checkbox; the ack carries
  // the attestation and the server 402s without it.
  const [prepayConsentChecked, setPrepayConsentChecked] = useState(false);
  const prepayChargeAckRef = useRef(null);
  // A quote is scoped to the preference it was minted for (pre-push Codex
  // P0 r2): switching prepay ↔ pay-per-application (prefSwitch, bond reset,
  // interior toggle) must drop it, or a stale "Confirm & pay $X" tap would
  // submit the OTHER preference under a payment authorization the customer
  // no longer sees. The server re-quotes authoritatively regardless.
  useEffect(() => {
    prepayChargeAckRef.current = null;
    setPrepayChargeQuote(null);
    setPrepayConsentChecked(false);
    // Consent-variant boundary (Codex r5 P1): a card captured or a checkbox
    // agreed under one authorization (per-application Auto Pay vs immediate
    // annual charge) must not silently ride into the other — drop the
    // captured SetupIntent and the mounted inline element so the switched
    // preference re-captures under ITS consent text.
    recurringCardSetupIntentIdRef.current = null;
    setInlineCardIntent(null);
    // Un-latch the pre-mint guard with the intent it guarded (Codex r30
    // P2): leaving it true would skip the replacement inline mint after a
    // preference switch, silently demoting the single-screen flow to the
    // fallback modal on the next confirm.
    inlineIntentMintRef.current = false;
  }, [paymentPreference]);
  // Seamless single-screen booking (owner 2026-07-12): when the review card
  // owes an Auto Pay card, the Payment Element renders INLINE in the review
  // (one tap saves the card and books). inlineCardIntent holds the pre-minted
  // SetupIntent; the ref drives confirmSetup from the combined CTA. The modal
  // stays as the fallback (inline mint failure, stale-402 force path).
  const [inlineCardIntent, setInlineCardIntent] = useState(null);
  const [inlineCardState, setInlineCardState] = useState({ ready: false, agreed: false, methodType: 'card' });
  const inlineCaptureRef = useRef(null);
  const inlineIntentMintRef = useRef(false);
  // Inline confirmSetup in flight: drives the CTA's submitting state WITHOUT
  // leaving the 'review' phase (leaving it would unmount the Payment
  // Element mid-confirm). Ref = synchronous double-tap latch.
  const [inlineConfirmBusy, setInlineConfirmBusy] = useState(false);
  // "Use a different payment method" in flight (pre-push Codex P1 on this
  // PR): the ref is the SYNCHRONOUS latch every confirm gesture checks, the
  // state disables the checkout controls until the swap settles — a confirm
  // racing the retirement would otherwise accept the old method or fail
  // against its retired id.
  const replacingPaymentMethodRef = useRef(false);
  const [replacingPaymentMethod, setReplacingPaymentMethod] = useState(false);
  const inlineConfirmBusyRef = useRef(false);
  // Server said DEPOSIT_REQUIRED while our refs say the card lane owns the
  // accept — the lane lost (flag kill / exemption change); force the
  // deposit consult on the next confirm (server 409-exempts if it's wrong).
  const depositRequiredOverrideRef = useRef(false);
  // One review_viewed event per review entry, not per re-render.
  const reviewViewedRef = useRef(false);
  // One auto-advance per slot selection: going Back from review must land on
  // the configure page, not bounce straight back into review.
  const autoAdvancedSlotRef = useRef(null);
  const [slotsRefreshSignal, setSlotsRefreshSignal] = useState(0);
  const [addServiceRequestState, setAddServiceRequestState] = useState({ status: 'idle', message: '' });

  // null = no clock yet (no hold, or the first tick has not run). Starting at
  // 0 made a new hold read as "less than one minute left" for one render.
  const [countdownSeconds, setCountdownSeconds] = useState(null);
  const countdownRef = useRef(null);
  // Hold-extend state (fix/reservation-hold-expiry). holdLimitReached mirrors
  // the server's 60-min-from-creation ceiling (POST .../extend 409
  // HOLD_LIMIT_REACHED) — once set, the "Keep my time" button hides and the
  // bar shows the ceiling copy for the rest of this reservation. holdChecking
  // covers only the brief silent extend attempted when the countdown reaches
  // 0 (the "Checking your time…" copy) — NOT the manual button tap, which
  // uses extendingHold alone. reservationRef mirrors `reservation` so
  // extendHold and the countdown effect always read the live scheduledServiceId/
  // expiresAt without needing `reservation` in their own dependency arrays.
  const [holdLimitReached, setHoldLimitReached] = useState(false);
  const [extendingHold, setExtendingHold] = useState(false);
  const [holdChecking, setHoldChecking] = useState(false);
  const reservationRef = useRef(null);
  // Holds the scheduledServiceId whose 60-min ceiling the server refused —
  // never a bare boolean, so a verdict cannot leak onto a replaced hold.
  const holdLimitReachedRef = useRef(null);
  // The hold a recovery could not finish releasing/refreshing — the banner's
  // Retry re-runs that recovery instead of only re-fetching slots.
  const pendingRecoveryHoldRef = useRef(null);
  // The hold a refused plan quote's /data load already released (the hydration effect): once per hold, so a /data
  // that still lists it cannot start a release-and-reload loop.
  const refusedQuoteHoldReleaseRef = useRef(null);
  // Rendered state for the same fact: a ref cannot drive the banner, and a
  // no_booking recovery lands on 'configure', which has no slot banner — so
  // a failed release left the stale contract in place with nothing to tap
  // (codex r10 P2).
  const [recoveryStuck, setRecoveryStuck] = useState(false);
  // The server's reason for a slot_conflict recovery that is not a taken
  // slot (a visit before the move-in date); null keeps the default copy.
  const [deadHoldNote, setDeadHoldNote] = useState(null);
  // The server's reason when it refused the customer's own plan quote as
  // changed (RESTART_STATE_CHANGED / PLAN_START_STATE_CHANGED). No time on
  // this page can accept that quote, so its banner stays up and links back
  // to the portal for a fresh quote; null = no such refusal. /data marks a
  // quote staff changed before this load (estimate.quoteRefusal), so that
  // banner is up from the start (codex pre-push P1).
  const [staleQuoteReply, setStaleQuoteNote] = useState(null);
  const staleQuoteNote = staleQuoteReply || data?.estimate?.quoteRefusal?.error || null;
  // The /data mark alone (the hold hydration below releases the hold such a load still offers).
  const quoteRefusalCode = data?.estimate?.quoteRefusal?.code || null;
  // Recovery releases the hold and re-reads the contract. Until BOTH land,
  // `data.estimate.acceptance` still describes the dead hold, so leaving the
  // payment buttons live let a customer re-adopt the very hold being deleted
  // — or, when stuck, one that could not be deleted — and walk back into
  // review with stale scheduling state (codex r11 P2).
  const [recoveryInFlight, setRecoveryInFlight] = useState(false);
  // Live mirrors for the synchronous guard in handlePaymentChoice (state
  // lags a retained callback in the same frame).
  const recoveryInFlightRef = useRef(false);
  const recoveryStuckRef = useRef(false);
  // Blocks a SECOND Confirm while a card capture hands off to the awaited
  // hold extension and then to /accept (codex r5 P1). Deliberately NOT
  // inlineConfirmBusyRef: that ref also suppresses the extend's own dead-hold
  // recovery, so latching it here would trade one race for a stuck page.
  const confirmHandoffRef = useRef(false);
  // The in-flight extendHoldAndSettle() — awaited at the single acceptance
  // boundary (codex r6 P1) so no accept can race an extension, whichever
  // trigger started it (review entry, the manual button, the 0:00 rescue).
  const extendSettleRef = useRef(null);
  // Holds the IN-FLIGHT extend's promise, not a boolean: a second trigger
  // must be able to AWAIT the running one. A bare busy-flag made the 0:00
  // fallback return with no verdict while an auto-extend was mid-flight,
  // leaving the bar stuck on "Checking your time…" with the countdown
  // interval already cleared — the hold then lapsed silently, which is the
  // very failure this whole change exists to remove.
  const extendPromiseRef = useRef(null);
  const selectedRef = useRef({});
  // Only the first /data fetch of a session is a real customer "view"; every
  // later re-fetch (preference/slot/accept refresh) passes ?refresh=1 so the
  // server doesn't inflate view_count / estimate_views. Reset per token.
  const initialViewCountedRef = useRef(false);
  const selectedFrequencyRef = useRef(null);
  const reserveAttemptRef = useRef(0);

  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  // Email-drip accept intent (?intent=accept): the engage emails' accept
  // CTAs land here — bring the customer straight to the scheduling/accept
  // step so the email tap and the on-page approve are the only two touches.
  // Scroll-only, NEVER auto-accept: mail scanners prefetch email links, and
  // acceptance runs the card step. One-shot after load; scrollToBooking
  // no-ops when the booking section isn't rendered (already accepted,
  // terminal, invoice-only), so no state guard is needed here.
  const acceptIntentFiredRef = useRef(false);
  useEffect(() => {
    if (!data || acceptIntentFiredRef.current) return;
    try {
      if (new URLSearchParams(window.location.search).get('intent') !== 'accept') return;
      acceptIntentFiredRef.current = true;
      // Let the glass scroll-reveal mount before jumping.
      window.setTimeout(scrollToBookingSection, 450);
    } catch {
      // The scroll intent is decoration — never let it break the page.
    }
  }, [data]);

  // Email-drip soft-exit intent (?action=not-ready): the Day-3 quiet and
  // Expiring emails link here so a customer who wants a change or is still
  // deciding lands directly on the "Not ready yet?" sheet. Zero state
  // mutation on GET — safe against corporate email link scanners. One-shot
  // via ref so closing the sheet never re-opens it, and scrubs `action`
  // from the URL cleanly via replaceState.
  const notReadyIntentFiredRef = useRef(false);
  useEffect(() => {
    if (!data || notReadyIntentFiredRef.current) return;
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('action') !== 'not-ready') return;
      notReadyIntentFiredRef.current = true;
      const canOpen = data.softExit === true
        && !readOnlyPreview
        && !isRegulatedSurfaceForData(data)
        && !websiteMode
        && !pdfDocumentMode
        && !data.cta?.terminalState
        && ctaPhaseRef.current !== 'submitting';
      if (canOpen) setSoftExitOpen(true);
      params.delete('action');
      const qs = params.toString();
      window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash);
    } catch {
      // Deep-link sheet opening is decoration — never let it break the page.
    }
  }, [data, readOnlyPreview, websiteMode, pdfDocumentMode]);

  // 3DS redirect return: Stripe sends the customer back with
  // ?payment_intent=...&redirect_status=succeeded after a challenge.
  // Carry the paid PI forward and scrub the params from the URL.
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const piFromRedirect = params.get('payment_intent');
      if (piFromRedirect && params.get('redirect_status') === 'succeeded') {
        depositPaymentIntentIdRef.current = piFromRedirect;
      }
      // confirmSetup (one-time card hold, 3DS cards) returns with
      // ?setup_intent=...&redirect_status=succeeded — carry it forward so the
      // captured card isn't lost on the redirect and we don't re-mint a hold.
      const siFromRedirect = params.get('setup_intent');
      if (siFromRedirect && params.get('redirect_status') === 'succeeded') {
        // Only one SetupIntent flow is ever live per accept (one-time → card
        // hold; recurring → Auto Pay card), so restore the id into BOTH refs —
        // accept sends each in its own field and the server pins trust to the
        // intent's purpose metadata, so the wrong-lane echo is ignored.
        cardHoldSetupIntentIdRef.current = siFromRedirect;
        // The Auto Pay capture is restored ONLY when the consent text version
        // it was authorized under (latched before confirmSetup) is this
        // bundle's (codex #5434 r2 P1): a return into a newer bundle, or from
        // a bundle that latched nothing, re-authorizes under the current text
        // — this bundle never attests its version for a capture consented
        // under older copy. The hold is not a consent-text capture.
        if (latchedConsentVersionIsCurrent()) {
          recurringCardSetupIntentIdRef.current = siFromRedirect;
        } else {
          recurringCardSetupIntentIdRef.current = null;
          recurringCardForceRef.current = true;
        }
        clearLatchedConsentVersion();
        // (The restore above is the latch's decision alone — never
        // unconditional, or recurringCardForceRef could not force a fresh
        // authorization after a copy change; pre-push Codex on the merge.)
        // The tender the customer rendered is unknown after a redirect; the
        // attestation falls back to the current render (card) and the server
        // verifies it against the intent's real tender.
        recurringCardRenderedConsentRef.current = null;
      }
      if (piFromRedirect || siFromRedirect) {
        ['payment_intent', 'payment_intent_client_secret', 'setup_intent', 'setup_intent_client_secret', 'redirect_status']
          .forEach((k) => params.delete(k));
        const qs = params.toString();
        window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : ''));
      }
    } catch { /* non-fatal */ }
  }, []);

  const services = useMemo(() => pricingServices(data?.pricing), [data]);
  const rawAcceptance = data?.estimate?.acceptance || { mode: 'standard_slot_pick' };
  const modeMultiHourOverride = rawAcceptance.multiHourByMode?.[serviceMode] || null;
  const acceptance = useMemo(
    () => resolveEffectiveAcceptance(rawAcceptance, modeMultiHourOverride, serviceMode, slotMultiHourOverride),
    [rawAcceptance, modeMultiHourOverride, serviceMode, slotMultiHourOverride],
  );
  // C4 plan-restart quote: server-frozen offer (see /data planRestart) —
  // the repricing controls and the one-time mode toggle are omitted.
  // A plan offer's quote (/data planOffer: the quarterly plan with the setup fee waived) is frozen the same way.
  const restartQuote = data?.estimate?.planRestart === true || data?.estimate?.planOffer === true;
  const existingAppointment = acceptance.mode === 'existing_appointment' ? acceptance.appointment : null;
  // Payment-only accept (guarantee-only renewal): no slot picker, no
  // reservation — accept goes straight to review, then invoice.
  const invoiceOnlyAccept = acceptance.mode === 'invoice_only';
  // Held (site-confirmation) commercial or multi-hour (>2h) estimate with no
  // linked appointment: no self-servable slots exist, so the accept CTA renders
  // WITHOUT a slot pick — the team schedules after approval.
  const commercialManualScheduleAccept = acceptance.mode === 'commercial_site_confirmation';
  const multiHourManualScheduleAccept = (
    acceptance.mode === 'multi_hour_office_schedule' && slotMultiHourOverride !== false
  ) || (serviceMode !== 'one_time' && Boolean(slotMultiHourOverride?.multiHourManualScheduling));
  const effectiveRecurringCardPolicy = useMemo(
    () => resolveEffectiveRecurringCardPolicy(data?.recurringCardPolicy, multiHourManualScheduleAccept),
    [data?.recurringCardPolicy, multiHourManualScheduleAccept],
  );
  const manualScheduleAccept = commercialManualScheduleAccept || multiHourManualScheduleAccept;
  const firstVisitRequestOffered = acceptance.preferredTime?.offered === true && !restartQuote;
  const pendingFirstVisitRequest = sentFirstVisitRequest;
  const selectedFrequency = useMemo(() => selectedPricingFrequencyKey(data?.pricing, services, selected), [data?.pricing, services, selected]);
  // Per-service cadence (bundles): the precomputed combo matching every section's
  // independent selection, plus the non-pest selection map sent on accept.
  const serviceCadenceCombos = useMemo(
    () => (Array.isArray(data?.pricing?.serviceCadenceCombos) ? data.pricing.serviceCadenceCombos : []),
    [data?.pricing],
  );
  // The combo's selection keys are the only INDEPENDENTLY selectable sections
  // (pest + lawn/tree). Any other recurring section (e.g. mosquito, which isn't
  // a combo axis) must mirror the pest cadence and stay locked — otherwise the
  // customer could change it but accept would ignore it (not in serviceCadences).
  const comboAxisKeys = useMemo(
    () => (serviceCadenceCombos.length ? new Set(Object.keys(serviceCadenceCombos[0].selection || {})) : null),
    [serviceCadenceCombos],
  );
  // Combo behavior (independent selection + non-axis locking) applies ONLY when
  // every combo axis is actually rendered as its own section. If the bundle fell
  // back to a single synthetic `bundle` section (split validation failed,
  // pest-only choice, …), combos don't apply to this render — stay fully legacy
  // so the one cadence slider keeps working.
  const comboModeActive = useMemo(
    () => !!comboAxisKeys && Array.from(comboAxisKeys).every((axis) => services.some((s) => s.key === axis)),
    [comboAxisKeys, services],
  );
  const selectedCombo = useMemo(
    () => selectedServiceCadenceCombo(data?.pricing, services, selected),
    [data?.pricing, services, selected],
  );
  const serviceCadences = useMemo(() => {
    if (!serviceCadenceCombos.length) return null;
    const axisKeys = Object.keys(serviceCadenceCombos[0].selection || {}).filter((k) => k !== 'pest_control');
    if (!axisKeys.length) return null;
    const out = {};
    for (const axis of axisKeys) {
      const section = services.find((s) => s.key === axis);
      if (!section) continue;
      const key = selected[section.key] || section.defaultFrequencyKey || section.frequencies?.[0]?.key;
      if (key) out[axis] = key;
    }
    return Object.keys(out).length ? out : null;
  }, [serviceCadenceCombos, services, selected]);
  const [excludedSlotKeys, recordRefusedSlot] = useRefusedSlotKeys(serviceMode, selectedFrequency, serviceCadences, firstVisitService);
  const currentFrequency = useMemo(() => {
    const pestSection = services.find((section) => section.key === 'pest_control');
    const primarySection = pestSection || services.find((section) => section.isRecurring) || services[0];
    return selectedFrequencyForSection(primarySection, selected);
  }, [services, selected]);
  // Good / Better / Best (GATE_ESTIMATE_OFFER_TIERS): absent block = no
  // picker and the page is exactly what it was before.
  const offerTiers = data?.offerTiers || null;
  const tiered = !!offerTiers;
  const tierCompanionKey = offerTiers?.companionKey || null;
  // The picker owns the companion's remove / add-back, so its "add it back"
  // mirror offer is suppressed the way a removed service's is.
  const addOfferSuppressKeys = useMemo(() => {
    const removed = data?.serviceOptOut?.removedKeys;
    if (!tierCompanionKey) return removed;
    return Array.from(new Set([...(Array.isArray(removed) ? removed : []), tierCompanionKey]));
  }, [data?.serviceOptOut?.removedKeys, tierCompanionKey]);
  const addServiceOffer = useMemo(
    // Accepted estimates always evaluate the offer in recurring terms (owner
    // ask 2026-07-09): the accepted page upsells the next recurring service
    // regardless of which mode the customer originally booked. data?.cta —
    // the destructured `cta` binding doesn't exist until after the early
    // returns below.
    () => estimateAddServiceOffer(
      services,
      data?.cta?.terminalState === 'accepted' ? 'recurring' : serviceMode,
      data?.estimate?.membership,
      addOfferSuppressKeys,
    ),
    [services, serviceMode, data?.cta?.terminalState, data?.estimate?.membership, addOfferSuppressKeys]
  );
  // Priced add (GATE_ESTIMATE_SERVICE_ADD): the offer prices in place when the
  // server stamped its key addable — same optOut state and rail as a restore.
  // Never on a terminal/accepted page (the accept-time reprice is frozen);
  // the server never stamps `addable` on a staff draft preview.
  // serviceOptOut.addable is the eligibility truth: the legacy ladder's pick
  // is used only when the stamp covers it; otherwise the priced offer is
  // built from the stamp — a ladder pick the server did not stamp must
  // never hide a priced add-on behind the office inquiry (pre-push codex P1).
  const addableStamp = (data?.serviceOptOut?.addable || [])
    .filter((a) => !(tierCompanionKey && a?.key === tierCompanionKey));
  // Recurring mode only, like the legacy ladder: a priced add rewrites the
  // estimate as a recurring bundle, never from the one-time flow (GH codex
  // r4 P2).
  // Frozen restart quotes refuse every self-serve mutation
  // (refuseFrozenRestartMutation), so no priced offer there (GH codex r5 P2).
  const pricedAddOffer = data?.cta?.terminalState == null && serviceMode === 'recurring' && !restartQuote && addableStamp.length
    ? (addServiceOffer && addableStamp.some((a) => a?.key === addServiceOffer.serviceKey)
      ? addServiceOffer
      : offerFromAddable(addableStamp))
    : null;
  // The priced offer wins the card whenever one exists; the inquiry card is
  // the fallback for mixes with no stamped add.
  const offerCardOffer = pricedAddOffer || addServiceOffer;
  useEffect(() => {
    selectedFrequencyRef.current = selectedFrequency;
  }, [selectedFrequency]);

  useEffect(() => {
    setAddServiceRequestState({ status: 'idle', message: '' });
  }, [token, addServiceOffer?.serviceKey]);

  // Component-lifetime abort controller, owned by the fetch-on-mount effect
  // below. EVERY loadEstimate call reads it — mount fetch, preference refresh,
  // accept/reserve recovery, retry, extension refresh — so navigating away
  // aborts whichever load is in flight, not just the mount-time one.
  const lifetimeAbortRef = useRef(null);

  // countView: keep the refresh UI semantics (no skeleton) but let the server
  // COUNT this open — the revived fetch after an expired-screen extension is
  // a real visit, and tagging it refresh=1 would leave the returning-visitor
  // projection one session behind (GH codex P2 on #3708).
  const loadEstimate = useCallback(async ({ preserveSelection = false, countView = false, documentMode = pdfDocumentMode } = {}) => {
    const signal = lifetimeAbortRef.current?.signal;
    const isRefresh = initialViewCountedRef.current;
    // Refreshes keep the loaded UI on screen instead of dropping back to the
    // skeleton — a failed refresh used to leave the skeleton up forever
    // because nothing on the error path reset `loading`.
    if (!isRefresh) setLoading(true);
    setLoadError(false);
    const params = [];
    if (isRefresh && !countView) params.push('refresh=1');
    if (documentMode) {
      params.push('mode=pdf');
      if (pdfDocPin) params.push(`dpin=${encodeURIComponent(pdfDocPin)}`);
    }
    let fetchOpts;
    if (adminPreviewRequested) {
      params.push('adminPreview=1');
      // Same-origin SPA: the staff session token lives in localStorage. An
      // absent/expired token just means the server ignores the preview param
      // and an unpublished draft 404s into the normal "link isn't valid"
      // screen — never an error state.
      const staffToken = localStorage.getItem('waves_admin_token');
      if (staffToken) fetchOpts = { headers: { Authorization: `Bearer ${staffToken}` } };
    }
    const r = await fetch(`${API_BASE}/estimates/${token}/data${params.length ? `?${params.join('&')}` : ''}`, { ...fetchOpts, signal });
    if (r.status === 404) {
      const notFoundBody = await r.json().catch(() => ({}));
      setExtensionEligible(notFoundBody?.extensionRequestEligible === true);
      setExpiredInfo(notFoundBody?.extensionRequestEligible === true && notFoundBody?.expiresAt
        ? { expiresAt: notFoundBody.expiresAt, sentAt: notFoundBody.sentAt || null, extensionSelfServe: notFoundBody.extensionSelfServe === true }
        : null);
      setNotFound(true);
      setLoadError(false);
      setLoading(false);
      return;
    }
    if (!r.ok) {
      setLoading(false);
      throw new Error(`estimate fetch failed: ${r.status}`);
    }
    initialViewCountedRef.current = true;
    // A load can succeed AFTER a 404 set notFound — the expired-screen
    // extension auto-grant revives the estimate and re-fetches — so clear
    // the dead-end state or the loaded data would render the NotFoundCard.
    setNotFound(false);
    setExtensionEligible(false);
    setExpiredInfo(null);
    const body = await r.json();
    // Aborted mid-flight (the caller navigated to a different :token and this
    // instance is unmounting): stop before ANY side effect. React drops
    // setState on the unmounted tree, but setGlassDefault mutates MODULE-GLOBAL
    // state that would otherwise survive the remount and make the new token's
    // page render this (stale) token's glass-copy mode.
    if (signal?.aborted) return;
    // Glass COPY default: set the module state BEFORE setData so every
    // glassCopyActive() consumer sees it on the render that paints the loaded
    // page. The marketing copy stays category-scoped server-side; the old
    // ?glass URL override is retired. (The glass THEME itself is unconditional.)
    setGlassDefault(body.glassDefault === true);
    // Commercial glass release rides the same module-state mechanism (and the
    // same ordering rule — before setData) so the commercial copy pack and
    // the residential fallback can never render torn on one paint.
    setCommercialGlass(body?.cta?.commercialGlass === true);
    // A refresh keeps the first load's returnVisit / consultationOffer
    // unless the payload turned terminal (carryRefreshProjections).
    setData((prev) => carryRefreshProjections(prev, body, isRefresh));
    setLoading(false);
    setServiceMode((prev) => resolveLoadedServiceMode(body, prev, preserveSelection));
    const nextServices = pricingServices(body?.pricing);
    let nextSelected = defaultSelectedForServices(nextServices, selectedRef.current, preserveSelection);
    // For a reopened ACCEPTED estimate, pin the recurring frequency to the one
    // booked (acceptedFrequencyKey) so the read-only recap shows the agreed plan
    // and price, not the section default (quarterly). selectedFrequency and the
    // combined price both derive from `selected`, so seeding it here propagates
    // through the whole recap. Only set for accepted rows (null otherwise).
    const acceptedFreqKey = body?.estimate?.acceptedFrequencyKey;
    if (acceptedFreqKey) {
      nextSelected = { ...nextSelected };
      for (const section of nextServices) {
        if ((section.frequencies || []).some((f) => f.key === acceptedFreqKey)) {
          nextSelected[section.key] = acceptedFreqKey;
        }
      }
    }
    setSelected(nextSelected);
    setSelectedAddOns(selectedAddOnsForServices(nextServices, nextSelected));
    // Callers that must act on the reloaded payload (the offer-tier picker)
    // read it from the resolved value; every other caller ignores it.
    return body;
  }, [token, adminPreviewRequested, pdfDocumentMode, pdfDocPin]);

  const [staffPrintRequested, setStaffPrintRequested] = useState(false);
  const [staffPrintError, setStaffPrintError] = useState('');
  const staffPrintRestoreStartedRef = useRef(false);

  const restoreStaffPrintPreview = useCallback(() => {
    if (staffPrintRestoreStartedRef.current) return;
    staffPrintRestoreStartedRef.current = true;
    setStaffPrintRequested(false);
    // Put the inert interactive preview back after printing (or from the
    // screen-only fallback). This is another GET through the same verified
    // staff route; it does not select, reserve, accept, or record a view.
    loadEstimate({ preserveSelection: true, documentMode: false }).catch(() => {
      setStaffPrintError('The print preview closed, but the on-screen estimate could not be refreshed.');
    });
  }, [loadEstimate]);

  // A staff preview's ordinary /data payload intentionally does not carry the
  // normalized proposal for a residential draft. Printing that interactive
  // tree would both lose the Field document and tempt a second client-side
  // pricing projection. Re-enter the same server-verified payload route in
  // document mode instead: the server keeps staff auth/viewability, proposal
  // normalization, snapshot and render-pin decisions authoritative.
  const handleStaffPrintPreview = useCallback(async () => {
    if (!readOnlyPreview || staffPrintRequested) return;
    staffPrintRestoreStartedRef.current = false;
    setStaffPrintError('');
    setStaffPrintRequested(true);
    try {
      const body = await loadEstimate({ preserveSelection: true, documentMode: true });
      const verifiedPreview = body?.adminDraftPreview === true || body?.verifiedStaffPreview === true;
      if (body?.documentRender !== true || !verifiedPreview) {
        setStaffPrintRequested(false);
        setStaffPrintError('Print preview is unavailable right now. Refresh the staff preview and try again.');
      }
    } catch {
      setStaffPrintRequested(false);
      setStaffPrintError('Print preview is unavailable right now. Refresh the staff preview and try again.');
    }
  }, [loadEstimate, readOnlyPreview, staffPrintRequested]);

  // The state above swaps in EstimateProposalDocument only after the server
  // affirms `documentRender`. Effects run after that document is committed;
  // additionally wait for its Inter face before asking the browser to capture
  // pages, otherwise the print dialog can snapshot fallback-font line wraps.
  useEffect(() => {
    if (!staffPrintRequested || data?.documentRender !== true || !readOnlyPreview) return undefined;
    let cancelled = false;
    // Register before print(): some browsers dispatch afterprint while the
    // call is still on the stack. Successful return is NOT a completion
    // signal — Safari and resource-deferred printing may return immediately.
    const onAfterPrint = () => restoreStaffPrintPreview();
    window.addEventListener('afterprint', onAfterPrint, { once: true });
    const printWhenReady = async () => {
      try {
        if (document.fonts?.ready) await document.fonts.ready;
      } catch {
        // Font loading is best-effort; a browser without FontFaceSet support
        // still gets the fully committed canonical document.
      }
      // Let the font-ready layout reach a paint boundary before print() asks
      // the browser for pagination. (The fallback covers older WebViews.)
      await new Promise((resolve) => {
        if (typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => resolve());
        } else {
          window.setTimeout(resolve, 0);
        }
      });
      if (cancelled) return;
      try {
        window.print();
      } catch {
        setStaffPrintError('Your browser could not open the print dialog. Please try again.');
        if (!cancelled) restoreStaffPrintPreview();
      }
    };
    void printWhenReady();
    return () => {
      cancelled = true;
      window.removeEventListener('afterprint', onAfterPrint);
    };
  }, [data, readOnlyPreview, restoreStaffPrintPreview, staffPrintRequested]);

  // Download PDF / Share / Print / Portal Login at the top of every estimate
  // render (owner ask 2026-07-09, live review screen) — the same shared bar
  // as the report/pay/receipt/contract pages. Staff Print preview uses the
  // canonical document-mode projection above, never the interactive page.
  const estimateActionBar = readOnlyPreview ? (
    <div style={{ marginBottom: 16 }}>
      <button
        type="button"
        onClick={handleStaffPrintPreview}
        disabled={staffPrintRequested}
        style={{ minHeight: 44, padding: '10px 16px', fontSize: 16 }}
      >
        {staffPrintRequested ? 'Preparing print preview…' : 'Print preview'}
      </button>
      {staffPrintError ? <div role="alert" style={{ marginTop: 8, color: ESTIMATE_BODY, fontSize: 14 }}>{staffPrintError}</div> : null}
    </div>
  ) : (
    // /data may serve an expired group anchor for navigation, while /pdf
    // still withholds its expired offer. Keep the other document tools.
    <DocumentActionBar
      compact
      pdfUrl={data?.cta?.terminalState === 'expired' ? null : `${API_BASE}/estimates/${token}/pdf`}
      printFallbackDownload={data?.cta?.terminalState !== 'expired'}
      pdfFileName="Waves_Estimate.pdf"
      shareTitle="Your Waves estimate"
    />
  );

  // Back from the signing page (a bfcache restore or a tab switch), a customer waiting on the Florida consumer notice
  // sees it signed without a manual reload; so does the signer of a commercial agreement, whose page then shows the
  // signed card (or the first-visit picker) instead of a sign button the server now
  // refuses as already signed. Listens only while one of them waits.
  const commercialAgreementUnsigned = data?.cta?.commercialAgreement?.canSign === true
    && data.cta.commercialAgreement.state !== 'signed';
  const awaitingSignature = consumerNoticeBlocked || commercialAgreementUnsigned
    || data?.cta?.commercialFirstVisit?.state === 'after_signing';
  useEffect(() => {
    if (!awaitingSignature) return undefined;
    const refresh = () => {
      if (ctaPhaseRef.current === 'submitting') return;
      loadEstimate({ preserveSelection: true }).catch(() => {});
    };
    const onPageShow = (event) => { if (event.persisted) refresh(); };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [awaitingSignature, loadEstimate]);


  // A different estimate token is a fresh session — let its first load count.
  useEffect(() => { initialViewCountedRef.current = false; }, [token]);

  // Fetch on mount. This effect owns the component-lifetime AbortController
  // (lifetimeAbortRef): unmounting (= a token change, via the key={token}
  // remount) aborts whichever /data request is in flight — otherwise a late
  // response for the previous token would still run loadEstimate's global
  // side effects (setGlassDefault) after unmount. An AbortError is swallowed
  // (not a load error) since the abort is deliberate.
  useEffect(() => {
    const controller = new AbortController();
    lifetimeAbortRef.current = controller;
    let cancelled = false;
    loadEstimate().catch((err) => {
      if (!cancelled && err?.name !== 'AbortError') {
        setLoadError(true);
        setLoading(false);
      }
    });
    return () => { cancelled = true; controller.abort(); };
  }, [loadEstimate]);

  // Rebuild add-on defaults when the customer changes frequency — but
  // preserve any manual toggles the customer already made by keying off
  // only defaults, not clobbering their selections outright. Simpler v1:
  // reset to the new frequency's defaults. Revisit if Virginia reports
  // "I kept unchecking inside spray and it kept re-checking."
  // Live-ref mirror (same reasoning as ctaPhaseRef): extendHold and the
  // countdown effect's zero-tick both need the CURRENT scheduledServiceId/
  // expiresAt without retriggering on every reservation identity change.
  useEffect(() => { reservationRef.current = reservation; }, [reservation]);
  // A new hold (fresh slot pick, or a different adopted appointment) starts
  // its own 60-min ceiling — the flag from a PRIOR reservation must not
  // suppress this one's "Keep my time" button.
  useEffect(() => {
    holdLimitReachedRef.current = null;
    setHoldLimitReached(false);
  }, [reservation?.scheduledServiceId]);

  // Extends the live hold by POSTing .../reserve/:scheduledServiceId/extend.
  // Serialized on extendingHoldRef so the manual button, the three silent
  // auto-triggers, and the 0:00 fallback can never overlap. No-ops (returns
  // false) for the draft preview, a reservation with no scheduledServiceId
  // (existingAppointmentId without an adopted hold, invoiceOnly,
  // manualScheduling — none of these are timed holds), and once
  // holdLimitReached is set for this hold. `onOutcome`, when passed, is
  // called with 'ok' | 'limit_reached' | 'slot_unavailable' | 'expired' —
  // the silent auto-triggers omit it (a failure there is simply not
  // extended; the countdown keeps running toward its own 0:00 handling),
  // the 0:00 fallback uses it to choose reservation_expired vs slot_conflict.
  const extendHold = useCallback(async () => {
    if (readOnlyPreview) return 'skipped';
    // No new extension once an accept is in flight (codex r6 P1). /accept
    // may have read the hold but not yet taken its locks; an extension
    // landing in that gap can delete a conflicting hold first, leaving the
    // accept to throw RESERVATION_NOT_FOUND while this rescue's own recovery
    // is suppressed by the 'submitting' phase. The accept is authoritative
    // from here: its own 409 handling drives recovery.
    if (acceptInFlightRef.current) return 'skipped';
    const scheduledServiceId = reservationRef.current?.scheduledServiceId;
    // No scheduledServiceId = not a timed hold (a committed existing
    // appointment, invoiceOnly, manualScheduling) — nothing to extend.
    if (!scheduledServiceId) return 'skipped';
    // The ceiling belongs to ONE hold (codex r3 P1): a delayed
    // HOLD_LIMIT_REACHED for a hold the customer has since replaced must not
    // disable extensions for the new one.
    if (holdLimitReachedRef.current === scheduledServiceId) return 'limit_reached';
    // Coalesce per HOLD, never across holds (codex r3 P1). Sharing one
    // promise let a re-pick adopt the previous hold's in-flight request: its
    // SLOT_UNAVAILABLE then passed the new hold's staleness check (the
    // reservation had not changed since THAT call started) and discarded a
    // perfectly good hold. A request for a superseded hold is simply not
    // reused.
    if (extendPromiseRef.current && extendPromiseRef.current.holdId === scheduledServiceId) {
      return extendPromiseRef.current.promise;
    }
    const run = (async () => {
      try {
        const r = await fetch(`${API_BASE}/public/estimates/${token}/reserve/${encodeURIComponent(scheduledServiceId)}/extend`, {
          method: 'POST',
        });
        const body = await r.json().catch(() => ({}));
        if (r.ok) {
          // ONLY when the expiry actually advances (codex r7 P2). The server's
          // capped no-op answers 200 with the unchanged expiry, and a new
          // reservation object re-runs the countdown effect — which, at a
          // sub-second remainder, immediately fires another zero-tick rescue
          // and POSTs /extend again. That loop is state-driven, not
          // interval-driven, and on a fast connection it burns the 10/min
          // reserve limiter before the ceiling timestamp is even reached,
          // leaving the real recovery attempts rate-limited.
          setReservation((prev) => {
            if (!prev || prev.scheduledServiceId !== scheduledServiceId) return prev;
            const next = body.expiresAt ? new Date(body.expiresAt).getTime() : NaN;
            const current = prev.expiresAt ? new Date(prev.expiresAt).getTime() : NaN;
            if (!Number.isFinite(next) || (Number.isFinite(current) && next <= current)) return prev;
            return { ...prev, expiresAt: body.expiresAt };
          });
          return 'ok';
        }
        if (r.status === 409 && body.code === 'HOLD_LIMIT_REACHED') {
          holdLimitReachedRef.current = scheduledServiceId;
          // Only the hold still on screen may disable its own button.
          if ((reservationRef.current?.scheduledServiceId || null) === scheduledServiceId) {
            setHoldLimitReached(true);
          }
          if (body.expiresAt) {
            setReservation((prev) => (prev && prev.scheduledServiceId === scheduledServiceId
              ? { ...prev, expiresAt: body.expiresAt } : prev));
          }
          return 'limit_reached';
        }
        if (r.status === 409 && body.code === 'SLOT_UNAVAILABLE') return 'slot_unavailable';
        // B18: the phone turned contradictory while the hold was being extended - the route answers the coded
        // office-review 409 and has released the hold. The ONE transition (like every other park call site) commits
        // the review state locally from this body, then refreshes best effort; it never rejects. The callers' own
        // guards stop on the cleared reservation, so no generic dead-hold recovery runs over it.
        if (r.status === 409 && body.code === 'ACCEPT_NEEDS_OFFICE_REVIEW') {
          await enterContactReviewRef.current(body);
          return 'contact_review';
        }
        // A refused plan quote (codex pre-push P1) is a no-booking answer too:
        // the settle releases the hold and reloads, and the reload's /data
        // marks the quote (estimate.quoteRefusal), so the page shows its banner.
        // A recurring card the recovery drops here is retired server-side: such
        // a quote is never accepted, so its setup_intent.succeeded webhook
        // retires the capture (stripe-webhook.js), whichever request saw it.
        if (STALE_QUOTE_CODES.has(body.code)) return 'no_booking';
        // The route's specialized no-booking bodies (codex r7 P2): staff can
        // reshape an estimate mid-checkout into a commercial-manual,
        // guarantee-only or trenching-review contract, and /extend preserves
        // those bodies deliberately. Reporting them as a hold expiry told the
        // customer to pick a time again for a contract that needs no
        // appointment — or cannot be self-booked at all. Reload instead: the
        // server's own acceptance mode is the truth.
        if (body.commercialManualScheduling || body.invoiceOnlyAcceptance || body.reviewBeforeBooking
          || body.code === 'BERMUDA_SUPPRESSION_GATED' || isAreaAddOnNoBookingCode(body.code)) {
          // The suppression gate belongs here too (codex r9 P2): every later
          // reserve and accept stays gated, so "pick another time" is a
          // futile loop — reload and let the server's own
          // temporarily-unavailable / contact-the-office copy speak.
          return 'no_booking';
        }
        // A 5xx says nothing about the hold — the server never reached a
        // verdict (codex r2 P2). Treating that as an expiry would throw a
        // customer back to the slot picker during a transient outage even
        // though the commit grace still accepts her confirm, i.e. it would
        // recreate the very loss this PR prevents. Only an authoritative
        // answer — 404 (row gone), or a terminal estimate state — is an
        // expiry.
        // A 429 from the shared reserve limiter is not a verdict on the hold
        // either (codex r3 P1) — the request never reached the extend logic.
        if (r.status === 429 || r.status >= 500) return 'retryable';
        return 'expired';
      } catch {
        // Network/abort: no verdict either. Same reasoning as the 5xx above.
        return 'retryable';
      }
    })();
    extendPromiseRef.current = { holdId: scheduledServiceId, promise: run };
    setExtendingHold(true);
    try {
      return await run;
    } finally {
      // Clear only OUR entry: a newer hold's request may already own the ref.
      if (extendPromiseRef.current?.promise === run) extendPromiseRef.current = null;
      setExtendingHold(false);
    }
  }, [readOnlyPreview, token]);

  // Returns the request so a caller that must observe server truth
  // afterwards (recoverFromDeadHold's refresh) can await it; the
  // fire-and-forget callers simply ignore it.
  // Resolves TRUE only when the hold is provably gone (codex r4 P2): fetch
  // resolves normally for a 429/500, and swallowing a network error looked
  // identical to success — so recoverFromDeadHold refreshed anyway and could
  // re-adopt the very hold it was recovering from. A 404 counts as released:
  // nothing is left to delete.
  const releaseHeldReservation = useCallback((scheduledServiceId) => {
    if (readOnlyPreview) return Promise.resolve(true);
    if (!scheduledServiceId) return Promise.resolve(true);
    return fetch(`${API_BASE}/public/estimates/${token}/reserve/${encodeURIComponent(scheduledServiceId)}`, {
      method: 'DELETE',
    }).then((r) => r.ok || r.status === 404).catch(() => false);
  }, [token, readOnlyPreview]);
  const treatToday = useOnsiteTreatToday({ data, existingAppointment, readOnlyPreview, ctaPhaseRef, lockedPhases: SLOT_SELECTION_LOCKED_PHASES, reservationRef, releaseHeldReservation, setReservation, setSelectedSlotId, setSelectedSlotMeta, setPaymentPreference, setCtaPhase, setError, loadEstimate });

  // B18: the server parked this estimate for the office (ACCEPT_NEEDS_OFFICE_REVIEW: its phone belongs to another
  // customer) - answered by the accept PUT AND by both card-intent routes. ONE transition for all three call sites:
  // drop every captured or minted card (Auto Pay card, one-time hold, open modals), release the slot hold the way the
  // accept recovery does, and refetch /data, which now answers with the page's existing review-before-booking state
  // (cta.reviewBeforeBooking, reviewReason 'contact_review'). Returns the sentence to show. A ref, assigned every
  // render, so the handlers need no dependency on it.
  const enterContactReviewRef = useRef(null);
  enterContactReviewRef.current = async (body) => {
    recurringCardSetupIntentIdRef.current = null;
    setInlineCardIntent(null);
    recurringCardIntentOpenRef.current = false;
    setRecurringCardIntent(null);
    cardHoldSetupIntentIdRef.current = null;
    setCardHoldIntent(null);
    const heldId = reservationRef.current?.scheduledServiceId || null;
    setReservation(null);
    setSelectedSlotId(null);
    setSelectedSlotMeta(null);
    treatToday.clear();
    setPaymentPreference(null);
    // The review state is committed HERE, from the 409 body, before any network call: `data.cta` otherwise still
    // carries the old bookable payload until the /data refetch lands, and a refetch that fails would send the customer
    // back to a stale booking UI that only ever answers the same 409. These are the cta fields the page reads for
    // its review card (the same ones /data sets for a contact_review park); the server's sentence is the one returned.
    const sentence = body?.error || 'A Waves specialist reviews this quote with you and schedules your visit.';
    setData((prev) => (prev ? {
      ...prev,
      cta: { ...(prev.cta || {}), canAccept: false, reviewBeforeBooking: true, reviewReason: 'contact_review', reviewMessage: sentence },
    } : prev));
    // A release that fails (network / 5xx) leaves the hold live and its id otherwise lost: retry once, and if it
    // still fails keep the id in the page's existing pending-recovery ref - the same one recoverFromDeadHold
    // sets before its release and falls back to on a retry - rather than dropping it.
    let released = await releaseHeldReservation(heldId);
    if (!released) released = await releaseHeldReservation(heldId);
    if (!released && heldId) pendingRecoveryHoldRef.current = heldId;
    // The refetch only refreshes the rest of the page and is best effort: the review state is already on screen.
    try { await loadEstimate({ preserveSelection: true }); } catch { /* the local review state stands */ }
    return sentence;
  };

  // The ONE recovery for a hold that is definitively gone (codex r3 P1).
  // Clearing `reservation` alone was not enough: `data.estimate.acceptance`
  // still described the adopted hold, and canShowSlotPicker only renders the
  // picker for `standard_slot_pick` — so the customer was told to pick a new
  // time with no picker on screen, Retry only re-fetched slots, and choosing
  // a payment method re-adopted the dead hold. Refreshing the contract is
  // what actually reopens the picker, so every caller goes through here
  // rather than repeating the reset.
  const recoverFromDeadHold = useCallback((phase, note = null, holdId = null) => {
    // Never DURING Stripe's confirmation (codex r16 P1): recovery clears the
    // reservation, unmounts payment capture and DELETEs the hold, which
    // mid-confirmSetup would cancel a hold the confirmation is about to use
    // and overwrite the confirmation UI. Guarded HERE rather than at each
    // button, so a new caller inherits it.
    //
    // Scoped to `inlineConfirmBusyRef` alone, on purpose. The card/deposit
    // handoffs set `confirmHandoffRef` (and the busy STATE, which hides the
    // buttons) around their awaited extend — settling a definitive verdict
    // there is exactly what should happen, and blocking it left a customer on
    // review with a dead hold and no banner after paying a deposit. Same
    // reason `acceptInFlightRef` is not here: the accept's own 409 handler
    // recovers while that latch is still set.
    if (inlineConfirmBusyRef.current) return;
    // Captured before the reset: an accept-time SLOT_UNAVAILABLE rolls its
    // transaction back and leaves the hold row LIVE (codex r3 P1), so a bare
    // refresh would hand that same row straight back as
    // `existing_appointment` — picker still hidden, and choosing a payment
    // method re-adopting the very hold the commit just rejected. Releasing
    // it first is what returns the contract to standard_slot_pick. A hold
    // that is already gone (expired, swept) just 404s the release.
    // On a retry the reservation is already cleared, so fall back to the
    // hold the previous attempt could not release. A caller that names the
    // hold releases that one (codex pre-push P1): the refused-quote
    // hydration names the hold /data lists, which another tab may have
    // swapped for the one this tab still holds.
    const deadHoldId = holdId
      || reservationRef.current?.scheduledServiceId
      || pendingRecoveryHoldRef.current
      || null;
    setCtaPhase(phase);
    setDeadHoldNote(note);
    // Remembered until the release AND the refresh both succeed (codex r4
    // P1): otherwise an adopted hold's acceptance mode stays
    // `existing_appointment`, the picker stays hidden, and the banner's
    // Retry — which only re-fetched slots — could never dig the customer out.
    pendingRecoveryHoldRef.current = deadHoldId;
    setRecoveryStuck(false);
    recoveryStuckRef.current = false;
    setRecoveryInFlight(true);
    recoveryInFlightRef.current = true;
    setReservation(null);
    setSelectedSlotId(null);
    setSelectedSlotMeta(null);
    treatToday.clear();
    setPaymentPreference(null);
    setSlotsRefreshSignal((v) => v + 1);
    // Release, THEN read server truth — the refresh must not race the delete.
    // Best-effort throughout: a failure leaves the recovery copy up (the
    // phase is already set) rather than throwing inside a countdown tick.
    releaseHeldReservation(deadHoldId)
      .then((released) => {
        // A failed release means the row may still be live: refreshing would
        // hand it straight back as `existing_appointment` (codex r4 P2). The
        // recovery copy stays up instead, and the customer's next action —
        // Refresh times, or the accept itself — re-enters recovery.
        if (!released) {
          // Surfaced, not swallowed: the hold may still be live and the
          // contract still stale, so the customer needs a way to retry — and
          // the booking controls stay locked (recoveryStuck), because
          // choosing one would re-adopt that hold.
          setRecoveryStuck(true);
          recoveryStuckRef.current = true;
          setRecoveryInFlight(false);
          recoveryInFlightRef.current = false;
          return null;
        }
        return loadEstimate({ preserveSelection: false }).then(() => {
          // Fully recovered — the contract no longer offers the dead hold.
          pendingRecoveryHoldRef.current = null;
          setRecoveryStuck(false);
          recoveryStuckRef.current = false;
          setRecoveryInFlight(false);
          recoveryInFlightRef.current = false;
        });
      })
      .catch(() => {
        setRecoveryStuck(true);
        recoveryStuckRef.current = true;
        setRecoveryInFlight(false);
        recoveryInFlightRef.current = false;
      });
  }, [loadEstimate, releaseHeldReservation]);
  // A refused plan quote (STALE_QUOTE_CODES), from the accept or a card step: keep the server's message in the
  // stale-quote banner, release the hold and re-read the estimate. True when it took the answer. A ref, like
  // enterContactReviewRef, so every handler and effect reads the live callback.
  const refuseStaleQuoteRef = useRef(null);
  refuseStaleQuoteRef.current = (status, body) => {
    if (status !== 409 || !STALE_QUOTE_CODES.has(body?.code)) return false;
    setStaleQuoteNote(body.error || 'This quote changed since it was created — please go back to your portal for a current quote.');
    recoverFromDeadHold('configure');
    return true;
  };

  // A RELOADED page must start the clock immediately (codex r9 P1). The
  // adopted hold used to be hydrated only inside handlePaymentChoice, so a
  // customer who reopened the estimate and read it for a while saw no
  // remaining time and got no 0:00 rescue until they picked a payment
  // option — long enough to lose the hold exactly as the incident did.
  // Keyed on the hold id + expiry so a later /data refresh that advances the
  // expiry re-seeds, and a committed appointment (neither field) is ignored.
  useEffect(() => {
    // Never while a recovery is pending (codex r12 P1): recoverFromDeadHold
    // clears `reservation` BEFORE awaiting the DELETE and the refresh, and
    // `existingAppointment` still describes the hold being released — so
    // hydrating here restored that hold and restarted its countdown, which
    // for an already-lapsed recovery meant repeated rescue extensions while
    // the refresh was still in flight. Terminal phases are likewise not
    // places to start a clock.
    if (recoveryInFlightRef.current || recoveryStuckRef.current) return;
    if (['submitting', 'success', 'slot_conflict', 'reservation_expired'].includes(ctaPhase)) return;
    const held = existingAppointment?.isHold && existingAppointment?.reservationExpiresAt
      ? existingAppointment
      : null;
    // A refused plan quote holds no time (codex pre-push P1): when /data marks it (estimate.quoteRefusal) and still
    // offers a live hold, the hold is released through the same release-then-refresh recovery a refused answer runs
    // (refuseStaleQuoteRef), and never adopted. Not mid-confirmSetup (recoverFromDeadHold refuses then, and the
    // confirm's own extend or accept gets the refusal). A recurring card this tab restored (a 3DS return) is never
    // used on such a quote, and the setup_intent.succeeded webhook retires it (stripe-webhook.js). Only the customer's
    // own page releases it: a staff preview (its print view included) and the headless PDF capture (?mode=pdf) never
    // act on the customer's hold (codex pre-push P1).
    if (held && quoteRefusalCode) {
      if (!readOnlyPreview && !pdfDocumentMode
        && !inlineConfirmBusyRef.current && refusedQuoteHoldReleaseRef.current !== held.id) {
        refusedQuoteHoldReleaseRef.current = held.id;
        recoverFromDeadHold('configure', null, held.id);
      }
      return;
    }
    if (!held) {
      // Refreshed server data no longer offers a hold: drop an adopted one we
      // seeded earlier rather than leaving a countdown on a row that is gone.
      // A fresh slot pick (no adoptedHold flag) is never touched.
      setReservation((prev) => (prev?.adoptedHold ? null : prev));
      return;
    }
    // The one picked before a reload: accept is judged on it. A newer reservation keeps its own.
    setFirstVisitService((picked) => ((reservation?.scheduledServiceId || held.id) === held.id && held.firstVisitService) || picked);
    setReservation((prev) => {
      // Never clobber a live reservation the customer just created, nor re-seed the same hold+expiry (re-runs the countdown).
      if (prev?.scheduledServiceId && (prev.scheduledServiceId !== held.id || prev.expiresAt === held.reservationExpiresAt)) return prev;
      return {
        existingAppointmentId: held.id,
        scheduledServiceId: held.id,
        expiresAt: held.reservationExpiresAt,
        adoptedHold: true,
      };
    });
    // `reservation?.scheduledServiceId` is a dependency (codex r12 P1): "Go
    // back" and a frequency/service-mode change clear `reservation` WITHOUT
    // releasing the server hold, and without this the effect never re-ran —
    // the countdown stopped while the page still said the time was held, and
    // the hold could lapse or be taken while the customer kept configuring.
    // Re-seeding is idempotent: the updater returns `prev` unchanged once the
    // same hold+expiry is in place, so this cannot loop.
  }, [existingAppointment?.id, existingAppointment?.isHold, existingAppointment?.reservationExpiresAt,
    reservation?.scheduledServiceId, ctaPhase, quoteRefusalCode, readOnlyPreview, pdfDocumentMode,
    recoverFromDeadHold]);

  // ONE place that turns an extend outcome into page state (codex r7 P1).
  // The wrapper and the 0:00 rescue both needed identical handling three
  // rounds running — staleness, dead-hold recovery, and now the no-booking
  // reshape — so the decision lives here and both callers pass the hold they
  // started on. Non-definitive outcomes ('ok' / 'limit_reached' /
  // 'retryable' / 'skipped') are returned untouched.
  const settleExtendOutcome = useCallback((outcome, holdIdAtStart) => {
    if (outcome !== 'slot_unavailable' && outcome !== 'expired' && outcome !== 'no_booking') return outcome;
    // BEFORE any state change, for every verdict: a verdict that lands after
    // the accept committed, after a re-pick, or mid-confirmSetup must not
    // overwrite what it finds — inlineConfirmBusyRef included, since
    // handleConfirm keeps the phase at 'review' across confirmSetup().
    const stale = inlineConfirmBusyRef.current
      || ['submitting', 'success', 'slot_conflict', 'reservation_expired'].includes(ctaPhaseRef.current)
      || (reservationRef.current?.scheduledServiceId || null) !== holdIdAtStart;
    if (stale) return outcome;
    if (outcome === 'no_booking') {
      // Staff reshaped the estimate mid-checkout: not a hold problem, and
      // "pick a time again" is wrong for a contract that books nothing. The
      // same release-then-refresh recovery, landing on 'configure' instead of
      // an expiry banner — the DB hold MUST go first (codex r7 P1):
      // buildEstimateAcceptanceContract prioritises existingAppointment over
      // the invoice-only and commercial-manual modes, so a refresh that left
      // the hold alive would re-offer it, and choosing payment would re-adopt
      // it into the same refusal. recoverFromDeadHold also keeps the retry
      // path when the release fails.
      recoverFromDeadHold('configure');
      return outcome;
    }
    recoverFromDeadHold(outcome === 'slot_unavailable' ? 'slot_conflict' : 'reservation_expired');
    return outcome;
  }, [recoverFromDeadHold]);

  // Every silent/manual extend consumes its DEFINITIVE outcome (codex r2 P1).
  // `slot_unavailable` means extendReservation found a committed visit in the
  // window and DELETED the hold — the slot is gone for good. Discarding that
  // left the page claiming the time was still held, so a customer could
  // finish card entry against a reservation that no longer existed and only
  // learn at confirm (or at 0:00). Anything non-definitive is left to the
  // countdown's own 0:00 rescue, which is the single place that decides
  // between an expiry and a retryable miss.
  const extendHoldAndSettle = useCallback(() => {
    const holdIdAtStart = reservationRef.current?.scheduledServiceId || null;
    const settling = extendHold().then((outcome) => settleExtendOutcome(outcome, holdIdAtStart));
    // Published for the acceptance boundary; cleared only if still ours.
    extendSettleRef.current = settling;
    const clear = () => { if (extendSettleRef.current === settling) extendSettleRef.current = null; };
    settling.then(clear, clear);
    return settling;
  }, [extendHold, settleExtendOutcome]);

  // Countdown timer tied to reservation.expiresAt
  useEffect(() => {
    if (!reservation?.expiresAt) {
      setCountdownSeconds(null);
      if (countdownRef.current) clearInterval(countdownRef.current);
      return undefined;
    }
    const tick = () => {
      const remaining = Math.max(0, Math.floor((new Date(reservation.expiresAt).getTime() - Date.now()) / 1000));
      setCountdownSeconds(remaining);
      if (remaining === 0) {
        clearInterval(countdownRef.current);
        // The server tolerates a commit up to 10 minutes past expiry (grace
        // window) as long as the slot is still free, so 0:00 is not
        // automatically fatal — try one silent extend first.
        setHoldChecking(true);
        // Identity of the hold this rescue is for. The accept can commit
        // WHILE the rescue is in flight (the customer taps Confirm at 0:00):
        // the extend then 404s on a now-committed row and would, unguarded,
        // overwrite the rendered success phase with "your hold expired" —
        // telling a customer who was just booked and charged that nothing
        // happened (hold-grace self-audit). Anything that moved on — a committed or
        // in-flight accept, or a different reservation — discards this
        // stale verdict.
        const rescuedHoldId = reservationRef.current?.scheduledServiceId || null;
        // 'ok' restarts the countdown (a new expiresAt re-runs this effect).
        // 'limit_reached' keeps the customer on the review card with the
        // ceiling copy — the server's commit grace still accepts a confirm
        // for several more minutes, so throwing them back to the slot picker
        // here would discard a hold that is still good.
        const rescue = extendHold().then((outcome) => {
          setHoldChecking(false);
          // Delegated to the shared settle (codex r7 P1) — staleness, dead
          // hold, and the no-booking reshape are decided in ONE place, so
          // this path can't drift from the wrapper's again. 'ok' /
          // 'limit_reached' / 'retryable' come back untouched: the hold may
          // still be good and the commit grace still accepts a confirm, so
          // the customer stays on the review card.
          return settleExtendOutcome(outcome, rescuedHoldId);
        }).catch(() => { setHoldChecking(false); return 'retryable'; });
        // Tracked like the wrapper's settlement (codex r6 P1): the rescue
        // calls extendHold directly, so without publishing it here an accept
        // could still start mid-rescue and hit the unmapped
        // RESERVATION_NOT_FOUND while the rescue's own recovery was
        // suppressed by the 'submitting' phase.
        extendSettleRef.current = rescue;
        const clearRescue = () => {
          if (extendSettleRef.current === rescue) extendSettleRef.current = null;
        };
        rescue.then(clearRescue, clearRescue);
      }
      // Reported so the effect can tell an initial zero from a running
      // clock (codex r5 P2).
      return remaining;
    };
    // The first tick can ALREADY be at zero — an adopted hold that lapsed
    // between /data loading and the customer choosing a payment option.
    // Installing an interval on top of that fired the 0:00 rescue every
    // second (codex r5 P2), and a `retryable`/429 answer leaves the
    // reservation in place, so it hammered the shared reserve limiter
    // instead of leaving the manual "Keep my time" / "Pick a new time" path.
    // The zero branch is one-shot by design: its own outcome either
    // re-arms this effect with a new expiry or recovers.
    const startedAtZero = tick() === 0;
    if (startedAtZero) return undefined;
    countdownRef.current = setInterval(tick, 1000);
    return () => clearInterval(countdownRef.current);
  }, [reservation, extendHold, settleExtendOutcome]);

  // Auto-extend trigger 1/3: entering the review phase with a timed
  // reservation — silent/best-effort, and the outcome is deliberately
  // ignored (a failure here just leaves the countdown running toward its own
  // 0:00 handling). Keyed on ctaPhase alone so it fires once per transition
  // INTO review, not on every render while it stays there.
  useEffect(() => {
    if (ctaPhase === 'review' && reservationRef.current?.expiresAt) {
      extendHoldAndSettle();
    }
  }, [ctaPhase, extendHoldAndSettle]);

  const onToggleAddOn = useCallback(async (sectionKey, key) => {
    // Live-ref submit lock (mirror of the SlotPicker onSelect guards): the
    // disabled prop freezes the rendered toggles, but a callback retained
    // from before the submit — or a keyboard/synthetic change that skips the
    // disabled attribute — must not reprice the estimate underneath an
    // in-flight reserve/accept.
    if (ctaPhaseRef.current === 'submitting') return;
    // Draft preview: PUT /preferences persists into estimate_data, and the
    // server 400s a draft anyway (isEstimateAcceptActive) — but its "no
    // longer active" message reads like a broken draft. Explain instead.
    if (readOnlyPreview) {
      setError('Draft preview — add-on choices are the customer\'s to make once the estimate is sent.');
      return;
    }
    const sectionAddOns = selectedAddOns[sectionKey] || new Set();
    const nextChecked = !sectionAddOns.has(key);
    setSelectedAddOns((prev) => {
      const current = prev[sectionKey] || new Set();
      const nextForSection = new Set(current);
      if (nextForSection.has(key)) nextForSection.delete(key); else nextForSection.add(key);
      return { ...prev, [sectionKey]: nextForSection };
    });
    // The optimistic flip above stays immediate; the PUT + reload SEQUENCE is
    // serialized through the chain ref so two rapid toggles order
    // deterministically — un-sequenced, an earlier toggle's reload could win
    // and the displayed price/discount would reflect an add-on set the
    // switches no longer show.
    const run = async () => {
      try {
        const r = await fetch(`${API_BASE}/estimates/${token}/preferences`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [key]: nextChecked }),
        });
        if (!r.ok) throw new Error(`preferences failed: ${r.status}`);
        await loadEstimate({ preserveSelection: true });
        // The toggles sit below the schedule card — jump back up so the
        // customer sees the price adjust (owner directive).
        scrollToPriceSection();
      } catch (err) {
        setError(err.message);
        setSelectedAddOns((prev) => {
          const current = prev[sectionKey] || new Set();
          const nextForSection = new Set(current);
          if (nextChecked) nextForSection.delete(key); else nextForSection.add(key);
          return { ...prev, [sectionKey]: nextForSection };
        });
        // Resync the displayed price to server truth: the PUT may have
        // landed despite the error surfacing here (e.g. a network blip after
        // the server applied), and the old revert-only path left the price
        // showing a set the server no longer prices.
        await loadEstimate({ preserveSelection: true }).catch(() => {});
      } finally {
        // Completion-time bump (not start-time): a run already in flight
        // when performAccept captures the epoch must still move it before
        // the settle-wait compare.
        repriceEpochRef.current += 1;
      }
    };
    const chained = addOnMutationChainRef.current.then(run, run);
    addOnMutationChainRef.current = chained;
    await chained;
  }, [readOnlyPreview, loadEstimate, selectedAddOns, token]);

  // Termite bond term picker (owner 2026-07-20). Mirrors onToggleAddOn:
  // draft preview stays inert with an explanation, the PUT + reload sequence
  // rides the SAME mutation chain (bond and add-on toggles both reprice the
  // estimate — unserialized, a stale reload could win), and any error path
  // resyncs to server truth.
  const [bondBusy, setBondBusy] = useState(false);
  const onSelectBondTerm = useCallback(async (term) => {
    if (ctaPhaseRef.current === 'submitting') return;
    if (readOnlyPreview) {
      setError('Draft preview — the bond choice is the customer\'s to make once the estimate is sent. Preset it with the estimator\'s Bond selector.');
      return;
    }
    const run = async () => {
      setBondBusy(true);
      try {
        const r = await fetch(`${API_BASE}/estimates/${token}/bond`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ term }),
        });
        if (!r.ok) throw new Error(`bond update failed: ${r.status}`);
        // Annual prepay doesn't support bond riders (the converter fails that
        // conversion closed) — a customer who already chose prepay and then
        // adds a bond must come back through the payment choice, or the next
        // confirm posts a combination the server rejects mid-flow (codex
        // #2915 r3). The reloaded payload stops advertising prepay
        // (annualPrepayEligible flips false), so resetting here is enough.
        if (term !== 'none' && paymentPreference === 'prepay_annual') {
          setPaymentPreference(null);
          setCtaPhase('configure');
          setError('Annual prepay isn’t available with a termite bond — pick a payment option again.');
        }
        await loadEstimate({ preserveSelection: true });
        scrollToPriceSection();
      } catch (err) {
        setError(err.message);
        // Resync to server truth — the PUT may have landed despite the error
        // surfacing here (same rationale as the add-on path).
        await loadEstimate({ preserveSelection: true }).catch(() => {});
      } finally {
        setBondBusy(false);
        repriceEpochRef.current += 1;
      }
    };
    const chained = addOnMutationChainRef.current.then(run, run);
    addOnMutationChainRef.current = chained;
    await chained;
  }, [readOnlyPreview, loadEstimate, token, paymentPreference, setCtaPhase, scrollToPriceSection]);

  // Commercial interior-service toggle (owner 2026-08-17). Mirrors the bond
  // picker above: draft preview stays inert, the PUT + reload sequence rides
  // the SAME mutation chain, and any error path resyncs to server truth.
  const [interiorBusy, setInteriorBusy] = useState(false);
  const onToggleInteriorService = useCallback(async (included) => {
    if (ctaPhaseRef.current === 'submitting') return;
    if (readOnlyPreview) {
      setError('Draft preview — the interior-service choice is the customer\'s to make once the estimate is sent. Preset it with the estimator\'s Pest interior service selector.');
      return;
    }
    const run = async () => {
      setInteriorBusy(true);
      try {
        const r = await fetch(`${API_BASE}/estimates/${token}/interior-service`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ included }),
        });
        if (!r.ok) throw new Error(`interior service update failed: ${r.status}`);
        // The plan amount just changed — a payment choice made against the
        // old amount (prepay especially) must be re-made against the new one.
        if (paymentPreference) {
          setPaymentPreference(null);
          setCtaPhase('configure');
        }
        await loadEstimate({ preserveSelection: true });
        scrollToPriceSection();
      } catch (err) {
        setError(err.message);
        // Resync to server truth — the PUT may have landed despite the error
        // surfacing here (same rationale as the bond/add-on paths).
        await loadEstimate({ preserveSelection: true }).catch(() => {});
      } finally {
        setInteriorBusy(false);
        repriceEpochRef.current += 1;
      }
    };
    const chained = addOnMutationChainRef.current.then(run, run);
    addOnMutationChainRef.current = chained;
    await chained;
  }, [readOnlyPreview, loadEstimate, token, paymentPreference, setCtaPhase, scrollToPriceSection]);


  // ── Service opt-out (owner 2026-08-31) ────────────────────────────────
  // Same handler anatomy as onToggleInteriorService above — inert under draft
  // preview with an explaining error, serialized on the shared mutation chain,
  // repriceEpochRef bumped in finally so an in-flight accept aborts, and every
  // error path resyncs to server truth.
  //
  // Two-step by design: the preview call is a dryRun that writes nothing and
  // returns the real post-removal numbers, so a price that goes UP is a
  // disclosed number rather than a surprise on the next screen.
  const [optOut, setOptOut] = useState({ sectionKey: null, phase: 'idle', quote: null, message: '' });

  const submitOptOut = useCallback(async (sectionKey, included, dryRun, previewBasis = null) => {
    const r = await fetch(`${API_BASE}/estimates/${token}/service-opt-out`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceKey: sectionKey,
        included,
        ...(dryRun ? { dryRun: true } : {}),
        // Binds a removal commit to the preview the customer confirmed — the
        // server refuses if the estimate changed in between, so the number on
        // the confirm panel is the number that persists.
        ...(previewBasis ? { previewBasis } : {}),
      }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(
        body?.error === 'bundled_item_would_be_charged'
          // Owner ruling: this one goes to the office rather than becoming a
          // self-serve charge on the first invoice.
          ? `Removing this would end an included item on your plan. Give us a call at ${WAVES_PHONE_DISPLAY} and we'll sort it out with you.`
          : body?.error === 'service_not_removable'
            ? 'This service can\'t be removed online. Give us a call and we\'ll take care of it.'
            : body?.error === 'service_not_addable' || body?.error === 'add_unavailable'
              ? 'We can\'t price this add-on online for your property just yet. Give us a call and we\'ll quote it for you.'
            : body?.error === 'estimate_changed_since_preview'
              ? 'Your estimate changed since this preview. Please take another look at the updated numbers and try again.'
              : 'We couldn\'t update your estimate just now. Please try again.',
      );
      err.code = body?.error;
      throw err;
    }
    return body;
  }, [token]);

  const onPreviewRemoveService = useCallback(async (sectionKey) => {
    if (ctaPhaseRef.current === 'submitting') return;
    if (readOnlyPreview) {
      setError('Draft preview — removing a service is the customer\'s choice once the estimate is sent.');
      return;
    }
    setOptOut({ sectionKey, phase: 'previewing', quote: null, message: '' });
    try {
      const quote = await submitOptOut(sectionKey, false, true);
      setOptOut({ sectionKey, phase: 'preview', quote, message: '' });
      return true;
    } catch (err) {
      setOptOut({ sectionKey: null, phase: 'idle', quote: null, message: '' });
      setError(err.message);
      return false;
    }
  }, [readOnlyPreview, submitOptOut]);

  const cancelRemoveService = useCallback(() => {
    setOptOut({ sectionKey: null, phase: 'idle', quote: null, message: '' });
  }, []);

  // Restores go through the SAME preview-and-confirm flow as removals — a
  // restore is the same whole-estimate reprice, so "Add it back" must show
  // the resulting terms (tier, setup fee, per-application prices) before
  // anything is written, and its commit is bound to the same previewBasis.
  const onPreviewRestoreService = useCallback(async (sectionKey) => {
    if (ctaPhaseRef.current === 'submitting') return;
    if (readOnlyPreview) {
      setError('Draft preview — restoring a service is the customer\'s choice once the estimate is sent.');
      return;
    }
    setOptOut({ sectionKey, phase: 'previewing', quote: null, message: '' });
    try {
      const quote = await submitOptOut(sectionKey, true, true);
      setOptOut({ sectionKey, phase: 'preview', quote, message: '' });
      return true;
    } catch (err) {
      setOptOut({ sectionKey: null, phase: 'idle', quote: null, message: '' });
      setError(err.message);
      return false;
    }
  }, [readOnlyPreview, submitOptOut]);

  const commitOptOut = useCallback(async (sectionKey, included, previewBasis = null) => {
    if (ctaPhaseRef.current === 'submitting') return;
    if (readOnlyPreview) {
      setError('Draft preview — removing a service is the customer\'s choice once the estimate is sent.');
      return;
    }
    const run = async () => {
      setOptOut((prev) => ({ ...prev, sectionKey, phase: 'submitting' }));
      try {
        await submitOptOut(sectionKey, included, false, previewBasis);
        // The plan changed shape, so everything chosen against the old shape
        // goes: the slot was sized from the old service mix, and a payment
        // preference was made against the old amount.
        releaseHeldReservation(reservation?.scheduledServiceId);
        setSelectedSlotId(null);
        setSelectedSlotMeta(null);
        setPaymentPreference(null);
        setReservation(null);
        setAcceptResult(null);
        setError(null);
        setCtaPhase('configure');
        setSlotsRefreshSignal((v) => v + 1);
        setOptOut({ sectionKey: null, phase: 'idle', quote: null, message: '' });
        // preserveSelection: FALSE — a locally-picked cadence was chosen
        // against the old mix, and the preview the customer just confirmed
        // priced from the STORED cadence. Keeping the local pick would let
        // accept charge a different per-application amount than the panel
        // disclosed (codex #3684 r4 P1); the reload resets every section to
        // the server's cadence, the one the confirmed numbers describe.
        const reloaded = await loadEstimate({ preserveSelection: false });
        scrollToPriceSection();
        return { ok: true, body: reloaded || null };
      } catch (err) {
        setOptOut({ sectionKey: null, phase: 'idle', quote: null, message: '' });
        setError(err.message);
        // Resync to server truth — the PUT may have landed despite the error
        // surfacing here (same rationale as the bond/interior/add-on paths).
        await loadEstimate({ preserveSelection: true }).catch(() => {});
        return { ok: false, body: null };
      } finally {
        repriceEpochRef.current += 1;
      }
    };
    const chained = addOnMutationChainRef.current.then(run, run);
    addOnMutationChainRef.current = chained;
    // Resolves { ok, body } once the reload settled (body = the reloaded
    // /data payload) — the offer-tier picker acts on it; other callers ignore it.
    return chained;
  }, [readOnlyPreview, submitOptOut, loadEstimate, scrollToPriceSection, releaseHeldReservation, reservation]);

  // ── Good / Better / Best (GATE_ESTIMATE_OFFER_TIERS) ───────────────────
  // The picker drives the SAME opt-out rail the per-service controls use
  // (dry-run preview → confirm with previewBasis → reload); it adds no fetch
  // of its own. A move between Better and Good is only the page's one-time
  // mode; every move that adds or removes the companion goes through the rail.
  const resetForServiceModeChange = useCallback((nextMode) => {
    reserveAttemptRef.current += 1;
    setServiceMode(nextMode);
    // Reset selection state that doesn't apply in the other mode
    setSelectedSlotId(null);
    setSelectedSlotMeta(null);
    treatToday.clear();
    setPaymentPreference(null);
    setReservation(null);
    setAcceptResult(null);
    setError(null);
    setCtaPhase('configure');
    setSlotsRefreshSignal((v) => v + 1);
  }, [setCtaPhase]);

  // The tile the customer is moving to while the rail change is previewed /
  // committed (null | 'good' | 'better' | 'best').
  const [pendingTier, setPendingTier] = useState(null);
  const [tierCommitting, setTierCommitting] = useState(false);

  const cancelTierMove = useCallback(() => {
    setPendingTier(null);
    cancelRemoveService();
  }, [cancelRemoveService]);

  const onSelectOfferTier = useCallback(async (key) => {
    if (!offerTiers || tierCommitting) return;
    if (ctaPhaseRef.current === 'submitting') return;
    const companionKey = offerTiers.companionKey;
    const companionBusy = optOut.sectionKey === companionKey;
    if (companionBusy && (optOut.phase === 'previewing' || optOut.phase === 'submitting')) return;
    if (companionBusy && optOut.phase === 'preview' && pendingTier) {
      // An open confirm: the tile it targets is a no-op; any other tile closes it first.
      if (key === pendingTier) return;
      cancelTierMove();
    }
    if (key === selectedOfferTierKey(offerTiers, serviceMode)) return;
    if (offerTiers.state === 'pest_only' && key !== 'best') {
      // Better <-> Good: only the page's one-time mode changes.
      if (key === 'good') {
        const oneTimeAvailable = !!data?.estimate?.showOneTimeOption
          && Number(data?.pricing?.anchorOneTimePrice || 0) > 0;
        if (!oneTimeAvailable) return;
      }
      resetForServiceModeChange(key === 'good' ? 'one_time' : 'recurring');
      return;
    }
    if (offerTiers.state === 'best' && key === 'best') return;
    setPendingTier(key);
    const started = offerTiers.state === 'pest_only'
      ? await onPreviewRestoreService(companionKey)
      : await onPreviewRemoveService(companionKey);
    if (!started) setPendingTier(null);
  }, [
    offerTiers, tierCommitting, optOut.sectionKey, optOut.phase, pendingTier, serviceMode, data?.estimate?.showOneTimeOption,
    data?.pricing?.anchorOneTimePrice, cancelTierMove, resetForServiceModeChange, onPreviewRestoreService, onPreviewRemoveService,
  ]);

  // Selection-aware figures for the tile the customer is on: the rows of the
  // matched cadence combo, else of the selected pest cadence.
  const tierCurrentRows = useMemo(() => {
    if (!offerTiers || serviceMode === 'one_time') return null;
    const source = Array.isArray(selectedCombo?.perServiceTreatments) && selectedCombo.perServiceTreatments.length
      ? selectedCombo.perServiceTreatments
      : selectedCombinedFrequency(data?.pricing, selectedFrequency)?.perServiceTreatments;
    const rows = (Array.isArray(source) ? source : [])
      .map((row) => ({
        service: row?.service,
        perApplication: Number(row?.displayPrice) > 0 ? Number(row.displayPrice) : (Number(row?.perTreatment) > 0 ? Number(row.perTreatment) : null),
        visitsPerYear: Number(row?.visitsPerYear) || null,
      }))
      .filter((row) => row.service && row.perApplication != null);
    return rows.length ? rows : null;
  }, [offerTiers, serviceMode, selectedCombo, data?.pricing, selectedFrequency]);
  const tierCadenceIsDefault = useMemo(() => {
    const defaults = defaultSelectedForServices(services);
    return services.every((section) => (selected?.[section.key] || defaults[section.key]) === defaults[section.key]);
  }, [services, selected]);

  const confirmTierMove = useCallback(async () => {
    const target = pendingTier;
    const companionKey = offerTiers?.companionKey;
    if (!target || !companionKey || tierCommitting) return;
    setTierCommitting(true);
    try {
      const restoring = offerTiers.state === 'pest_only';
      const result = await commitOptOut(
        companionKey,
        restoring,
        optOut.sectionKey === companionKey ? optOut.quote?.previewBasis || null : null,
      );
      if (!result?.ok) return;
      const reloaded = result.body;
      if (target === 'good') {
        if (reloaded?.estimate?.showOneTimeOption && Number(reloaded?.pricing?.anchorOneTimePrice || 0) > 0) {
          resetForServiceModeChange('one_time');
        } else {
          // The move was saved (lawn care is off the estimate) but the server
          // did not open the one-time visit — say so rather than leaving the
          // customer on the pest plan as if they had picked it.
          setError('The one-time visit isn\'t available on this estimate right now. Your estimate now shows the pest control plan; you can add lawn care back above, or call us and we\'ll set up a single visit.');
        }
      } else if (target === 'best' && serviceMode === 'one_time') {
        resetForServiceModeChange('recurring');
      }
    } finally {
      setTierCommitting(false);
      setPendingTier(null);
    }
  }, [pendingTier, offerTiers, tierCommitting, commitOptOut, optOut.sectionKey, optOut.quote, serviceMode, resetForServiceModeChange]);

  const handlePaymentChoice = useCallback(async (pref) => {
    // Staff draft preview: every booking path starts here — keep it inert
    // (no reservation, no deposit/card-hold intent) with an explaining error.
    if (readOnlyPreview) {
      setError('Draft preview — this estimate has not been sent yet. Send it to the customer to enable booking.');
      return;
    }
    // No hold is reserved until the Florida consumer notice is signed.
    if (consumerNoticeBlocked) {
      setError(CONSUMER_NOTICE_HINT);
      return;
    }
    // A refused plan quote takes no hold (codex pre-push P1): its banner sends the customer to the portal.
    if (staleQuoteNote) return;
    // Belt and braces behind the disabled buttons (codex r11 P2): a retained
    // callback or a keyboard event that skips `disabled` must not re-adopt a
    // hold that recovery is deleting, or one it failed to delete.
    if (recoveryInFlightRef.current || recoveryStuckRef.current) return;
    if (existingAppointment) {
      setPaymentPreference(pref);
      // A reload can land on the customer's OWN uncommitted hold rather than
      // a genuinely committed appointment (the prod incident this guards
      // against): the server marks that case isHold + reservationExpiresAt.
      // Hydrate it as a timed reservation too, so the countdown effect runs
      // and the hold bar renders — a real committed appointment carries
      // neither field and falls through to the untimed sentinel below,
      // unchanged. The accept request body is unaffected either way
      // (existingAppointmentId is still what's sent; scheduledServiceId here
      // only drives the client-side timer/extend calls).
      setReservation(existingAppointment.isHold && existingAppointment.reservationExpiresAt
        ? {
          existingAppointmentId: existingAppointment.id,
          scheduledServiceId: existingAppointment.id,
          expiresAt: existingAppointment.reservationExpiresAt,
          adoptedHold: true,
        }
        : { existingAppointmentId: existingAppointment.id });
      setCtaPhase('review');
      setError(null);
      return;
    }
    if (invoiceOnlyAccept) {
      // Nothing to reserve — the synthetic reservation only satisfies the
      // review-phase render gate; accept sends no slot/appointment.
      setPaymentPreference(pref);
      setReservation({ invoiceOnly: true });
      setCtaPhase('review');
      setError(null);
      return;
    }
    if (multiHourManualScheduleAccept || (commercialManualScheduleAccept && serviceMode !== 'one_time')) {
      // Held commercial or >2h multi-hour accept: no slot to reserve — the team
      // schedules after approval. The sentinel keeps the review phase rendered
      // and shows the manual-scheduling line instead of a slot + countdown.
      setPaymentPreference(pref);
      setReservation({ manualScheduling: true });
      setCtaPhase('review');
      setError(null);
      return;
    }
    if (treatToday.enterReviewIfSelected(pref)) return;
    if (!selectedSlotId) return;
    const attemptId = reserveAttemptRef.current + 1;
    reserveAttemptRef.current = attemptId;
    const slotIdForAttempt = selectedSlotId;
    const serviceModeForAttempt = serviceMode;
    const selectedFrequencyForAttempt = selectedFrequency;
    setPaymentPreference(pref);
    setCtaPhase('submitting');
    setError(null);

    try {
      const reservePayload = { slotId: slotIdForAttempt, serviceMode: serviceModeForAttempt };
      if (serviceModeForAttempt !== 'one_time') {
        if (selectedFrequencyForAttempt) reservePayload.selectedFrequency = selectedFrequencyForAttempt;
        // Bundle combo axes: the mosquito tier travels here (not in the pest
        // selectedFrequency) — the server's seasonal redemption check needs it.
        if (serviceCadences) reservePayload.serviceCadences = serviceCadences;
        if (firstVisitService) reservePayload.firstVisitService = firstVisitService;
      }
      const r = await fetch(`${API_BASE}/public/estimates/${token}/reserve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reservePayload),
      });
      if (r.status === 409) {
        const body = await r.json().catch(() => ({}));
        if (reserveAttemptRef.current !== attemptId) return;
        if (body.code === 'ACCEPT_NEEDS_OFFICE_REVIEW') {
          // Parked for the office (B18): leave the booking UI for the review state, same transition as the accept.
          await enterContactReviewRef.current(body);
          return;
        }
        // A refused plan quote holds no time (codex pre-push P1): the shared answer shows the portal banner.
        if (refuseStaleQuoteRef.current(r.status, body)) return;
        const message = body.error || 'Unable to reserve this slot.';
        if (body.code === 'CUSTOMER_BUSY_RETRY') {
          // The matched customer row was being updated for a moment (nothing was reserved): retryable, with the
          // server's own sentence - the customer's picked slot and payment choice stay, so they just tap again.
          setError(message);
          setCtaPhase('configure');
          return;
        }
        setPaymentPreference(null);
        setSelectedSlotId(null);
        setSelectedSlotMeta(null);
        if (/slot no longer available/i.test(message)) {
          // A taken slot: the default copy, never a reason an earlier accept
          // refusal left behind. Server already invalidated the estimate's cache;
          // record the refused slot key so it can never reappear on refresh.
          setDeadHoldNote(null);
          setCtaPhase('slot_conflict');
          recordRefusedSlot(body, selectedSlotId);
          setSlotsRefreshSignal((v) => v + 1);
        } else if (/estimate is no longer active/i.test(message)) {
          setCtaPhase('configure');
          await loadEstimate();
        } else {
          setError(message);
          setCtaPhase('configure');
        }
        return;
      }
      if (!r.ok) throw new Error(`reserve failed: ${r.status}`);
      const body = await r.json();
      if (reserveAttemptRef.current !== attemptId) {
        releaseHeldReservation(body.scheduledServiceId);
        return;
      }
      setReservation({ scheduledServiceId: body.scheduledServiceId, expiresAt: body.expiresAt });
      setCtaPhase('review');
    } catch (err) {
      if (reserveAttemptRef.current !== attemptId) return;
      setError(err.message);
      setCtaPhase('configure');
    }
  }, [readOnlyPreview, consumerNoticeBlocked, staleQuoteNote, existingAppointment, invoiceOnlyAccept, commercialManualScheduleAccept, multiHourManualScheduleAccept, loadEstimate, releaseHeldReservation, selectedSlotId, treatToday.enterReviewIfSelected, serviceMode, selectedFrequency, serviceCadences, token]);

  const handleFrequencyChange = useCallback((sectionKey, nextFrequency) => {
    // With per-service combos: combo-axis sections (pest + lawn/tree) are
    // INDEPENDENT — only the changed section moves (so sections sharing a tier
    // key, e.g. lawn + tree both having "standard", don't move together). But
    // NON-axis recurring sections (e.g. mosquito) still mirror the pest cadence,
    // so a pest change carries them along (they're locked from direct change).
    // Legacy bundles (no combos) keep the all-share-the-key mirror behavior.
    const affectedSections = comboModeActive
      ? services.filter((section) => (
        section.key === sectionKey
        || (!comboAxisKeys.has(section.key) && section.frequencies?.some((item) => item.key === nextFrequency))
      ))
      : services.filter((section) => (
        section.key === sectionKey
        || section.frequencies?.some((item) => item.key === nextFrequency)
      ));
    // Re-tapping the cadence already chosen changes nothing, so it keeps the
    // picked visit time and add-ons (it used to clear both and refetch slots).
    if (affectedSections.every((section) => selected[section.key] === nextFrequency)) return;
    reserveAttemptRef.current += 1;
    setSelected((prev) => affectedSections.reduce((next, section) => ({
      ...next,
      [section.key]: nextFrequency,
    }), { ...prev }));
    setSelectedAddOns((prev) => ({
      ...prev,
      ...affectedSections.reduce((next, section) => {
        const frequency = section.frequencies?.find((item) => item.key === nextFrequency);
        next[section.key] = new Set((frequency?.addOns || []).filter((addOn) => addOn.preChecked).map((addOn) => addOn.key));
        return next;
      }, {}),
    }));
    setSelectedSlotId(null);
    setSelectedSlotMeta(null);
    treatToday.clear();
    setPaymentPreference(null);
    setReservation(null);
    setAcceptResult(null);
    setError(null);
    setCtaPhase('configure');
    setSlotsRefreshSignal((v) => v + 1);
  }, [services, comboAxisKeys, comboModeActive, selected]);

  // contactGaps is booleans-only (server never sends the linked customer's
  // real name/email) — lastName is REQUIRED (Accept stays disabled and shows
  // an inline error until filled); email is optional/skippable, so a blank
  // field never blocks the confirm.
  const contactFirstNameGap = !!data?.contactGaps?.firstName;
  const contactFirstNameMissing = contactFirstNameGap && !contactFirstName.trim();
  const contactLastNameGap = !!data?.contactGaps?.lastName;
  const contactEmailGap = !!data?.contactGaps?.email;
  const contactLastNameMissing = contactLastNameGap && !contactLastName.trim();
  // A typed-but-malformed email blocks Accept HERE, before handleConfirm can
  // mint a card hold / prepay charge — the server's 400 would otherwise land
  // after that step. Same shape as the server's EMAIL_RE; blank stays fine.
  const contactEmailInvalid = contactEmailGap && !!contactEmail.trim()
    && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactEmail.trim());
  // While the estimate has no phone, the card step and Accept stay locked:
  // the server refuses both until a phone is on the estimate.
  const contactPhoneGap = !!data?.contactGaps?.phone;
  const saveContactPhone = useCallback(async () => {
    if (readOnlyPreview || contactPhoneSaving) return;
    setContactPhoneSaving(true);
    setContactPhoneError('');
    try {
      const r = await fetch(`${API_BASE}/estimates/${token}/contact-phone`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactPhone }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        setContactPhoneError(body.error || 'We could not save that number. Please try again, or call our office.');
        return;
      }
      // The estimate now has a phone: reload so the gap, the card policy and
      // every phone-dependent option reflect it.
      await loadEstimate({ preserveSelection: true });
    } catch {
      setContactPhoneError('We could not save that number. Please check your connection and try again.');
    } finally {
      setContactPhoneSaving(false);
    }
  }, [readOnlyPreview, contactPhoneSaving, contactPhone, token, loadEstimate]);

  const performAccept = useCallback(async () => {
    // Defense in depth for the draft preview — handlePaymentChoice already
    // blocks the flow before review, and the server 409s a draft accept.
    if (readOnlyPreview) {
      setError('Draft preview — this estimate has not been sent yet. Send it to the customer to enable booking.');
      return;
    }
    if (consumerNoticeBlocked) {
      setError(CONSUMER_NOTICE_HINT);
      return;
    }
    // A refused plan quote accepts nothing, also from a card or deposit
    // step that finishes later (codex pre-push P1).
    if (staleQuoteNote) return;
    // Required-field guard mirrors confirmDisabled below (defense in depth —
    // the button is disabled while this is true, but a stale disabled-state
    // read should never let a request through with a required field blank).
    if (contactPhoneGap) {
      setError('Please save your mobile number to continue.');
      return;
    }
    if (contactFirstNameMissing) {
      setContactFirstNameTouched(true);
      setError('Please enter your first name to continue.');
      return;
    }
    if (contactLastNameGap && !contactLastName.trim()) {
      setContactLastNameTouched(true);
      setError('Please enter your last name to continue.');
      return;
    }
    // Same boundary check for a typed-but-malformed optional email: the
    // annual-prepay "Confirm & pay" button reaches here without the review
    // button's disabled state (codex #5102 r3 P2).
    if (contactEmailInvalid) {
      setContactEmailTouched(true);
      setError('Please check your email address, or leave it blank.');
      return;
    }
    // Synchronous single-flight guard: React state (`processing`-style flags)
    // lags a double-tap in the same frame — the ref flips before any await,
    // so a second entry can never double-PUT /accept.
    if (acceptInFlightRef.current) return;
    // THE acceptance boundary for outstanding extensions (codex r6 P1).
    // Per-trigger awaits cover the card paths, but review entry, the manual
    // "Keep my time" button and the 0:00 rescue can all still be in flight
    // when a saved-card confirm walks straight in here. If /accept reads the
    // hold before such an extension deletes it, commitReservation throws an
    // unmapped RESERVATION_NOT_FOUND — and the extension's own recovery is
    // suppressed once this function sets the phase to 'submitting'. So:
    // settle first, recover on a definitive answer, and only then proceed.
    // Deliberately BEFORE acceptInFlightRef flips: this is not an accept
    // attempt yet, and a definitive failure must leave the page able to
    // accept again after the customer re-picks.
    if (extendSettleRef.current) {
      const holdBeforeBoundary = reservationRef.current?.scheduledServiceId || null;
      const pending = await extendSettleRef.current.catch(() => 'retryable');
      // IDENTITY FIRST (codex r6 P1). Go back is clickable across this wait —
      // nothing is busy yet — and handleReviewCancel leaves the hold live
      // server-side, so the customer can be on a DIFFERENT hold by now.
      // Acting on the old verdict first would release that new reservation
      // and wipe its selections; continuing would accept the abandoned
      // review's slot and payment preference from this closure. Either way
      // the only safe move is to stop: the extension that matters is the one
      // the new hold will run for itself.
      const holdChanged = (reservationRef.current?.scheduledServiceId || null) !== holdBeforeBoundary;
      const phaseMovedOn = ['configure', 'slot_conflict', 'reservation_expired', 'success']
        .includes(ctaPhaseRef.current);
      if (holdChanged || phaseMovedOn) return;
      if (pending === 'slot_unavailable' || pending === 'expired') {
        // Still the same hold and still in review: this verdict is ours. The
        // wrapper recovers unless its own staleness guard fired, and calling
        // it again is idempotent (the reservation is already cleared).
        recoverFromDeadHold(pending === 'slot_unavailable' ? 'slot_conflict' : 'reservation_expired');
        return;
      }
    }
    if (acceptInFlightRef.current) return;
    acceptInFlightRef.current = true;
    setCtaPhase('submitting');
    setError(null);
    try {
      // Settle any in-flight repricing mutation (add-on/bond/interior) before
      // accepting: un-awaited, the accept can win the server race and lock the
      // estimate at the pre-toggle scope while the customer's last click 409s
      // behind it (codex #3432 r12 P2). Re-await until the chain ref is
      // stable — a click queued during the first await joins the chain.
      const repriceEpochAtEntry = repriceEpochRef.current;
      let settledChain;
      do {
        settledChain = addOnMutationChainRef.current;
        await settledChain.catch(() => {});
      } while (settledChain !== addOnMutationChainRef.current);
      // A repricing mutation ran while we waited — the totals and payment
      // options the customer approved were rebuilt underneath the click (a
      // successful toggle deliberately clears the payment choice; a failed
      // one may have landed server-side before erroring). This closure's
      // paymentPreference predates that, so abort back to configure and let
      // the customer re-confirm against the current amount
      // (codex #3432 r13 P2).
      if (repriceEpochRef.current !== repriceEpochAtEntry) {
        setCtaPhase('configure');
        setError('Your plan was just updated — review the new price and confirm again.');
        return;
      }
      const r = await fetch(`${API_BASE}/estimates/${token}/accept`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...treatToday.acceptScheduleFields(existingAppointment, selectedSlotId),
          ...(serviceMode !== 'one_time' && firstVisitService ? { firstVisitService } : {}),
          paymentMethodPreference: paymentPreference,
          // Attests which card-hold fee-policy copy THIS TAB RENDERED —
          // render-bound, never a constant: sent only under the same
          // predicate that renders the card-hold disclosure (depositNote /
          // capture modal). A tab loaded while the hold wasn't required
          // never saw the sentence and must not attest (saved-method holds
          // have no other consent surface). Bump in lockstep with the
          // disclosure sentence.
          cardHoldDisclosureVersion: (serviceMode === 'one_time' && data?.cardHoldPolicy?.requiredForOneTime) ? 'sticky_v1' : undefined,
          // Attests which acceptance-terms copy THIS TAB RENDERED above the
          // Accept button — render-bound like cardHoldDisclosureVersion: sent
          // only when the server served acceptanceTerms (gate on), with the
          // version it served. The server records the verbatim text for that
          // version, or 409s TERMS_VERSION_STALE if the copy moved under us.
          // Never for annual prepay: the line is not shown for that lane (paid
          // up front), so nothing is attested and nothing is recorded.
          termsVersion: (paymentPreference !== 'prepay_annual' && data?.acceptanceTerms?.version) || undefined,
          // …and which SCOPE of that version it rendered — 'plan' (the
          // Services line carried the annual rate review sentence) or
          // 'base' — under the same predicate. The server re-derives the
          // scope from the estimate and this accept's service mode and
          // 409s TERMS_VERSION_STALE on a mismatch (codex #5434 r1 P0).
          termsScope: (paymentPreference !== 'prepay_annual' && renderedAcceptanceTermsScope(data?.acceptanceTerms, serviceMode)) || undefined,
          // The saved-payment-method consent text version THIS BUNDLE
          // renders beside every capture checkbox (inline Auto Pay capture,
          // the capture modal, the prepay exact-total step — card, ACH and
          // both prepay variants). The server refuses a consent-bearing
          // accept whose version is not its current one with 409
          // CONSENT_VERSION_STALE (codex #5434 r1 P1), so a tab left open
          // across a copy change is never recorded under text it never
          // showed; a plain accept with no capture ignores it.
          ...consentAttestation(),
          // Attests which card-authorization copy THIS TAB RENDERED for the
          // captured intent (GATE_PAF_EXISTING_CUSTOMERS) — {variant, version,
          // tender}, taken from what the capture UI showed when the card was
          // saved: the after_visit_card (v12) text only for a CARD tender when
          // the promise held (never prepay, never the paused / Auto-Pay-off
          // cohorts, never a setup-only invoice), the tender-specific base text
          // otherwise. The server recomputes the promise in the accept
          // transaction and 409s CONSENT_VARIANT_STALE on any difference.
          ...(() => {
            // Every after-visit cohort attests what its capture rendered — the
            // held ones (Auto Pay paused / off) their base card / ACH text too
            // (GitHub Codex #5481 r7). Gate-off policies carry none of these.
            const pol = effectiveRecurringCardPolicy;
            // ...and so does a capture that rendered the setup-fee promise
            // (GATE_PAF_SETUP_FEE), the PR-B cohort or not.
            if (paymentPreference === 'prepay_annual'
              || !(pol?.afterVisitConsent === true || pol?.afterVisitPaused === true || pol?.afterVisitAutopayOff === true
                || setupFeeAfterVisitShownRef.current)) return {};
            const rendered = recurringCardSetupIntentIdRef.current ? recurringCardRenderedConsentRef.current : null;
            const cur = afterVisitRenderedRef.current;
            const tender = rendered ? rendered.tender : 'card';
            const afterVisit = rendered ? rendered.variant === 'after_visit_card' : cur.afterVisit === true;
            const version = rendered ? rendered.version : (afterVisit ? cur.version : CONSENT_VERSION);
            return {
              recurringCardConsentVariant: afterVisit ? 'after_visit_card' : undefined,
              // Sent with every attested capture, the base text's version too.
              recurringCardConsentVersion: (afterVisit || recurringCardSetupIntentIdRef.current) ? version : undefined,
              recurringCardConsentTender: recurringCardSetupIntentIdRef.current ? tender : undefined,
            };
          })(),
          afterVisitTimingShown: (paymentPreference !== 'prepay_annual' && afterVisitTimingShownRef.current) ? true : undefined,
          serviceMode,
          selectedFrequency,
          serviceCadences: serviceCadences || undefined,
          depositPaymentIntentId: depositPaymentIntentIdRef.current || undefined,
          cardHoldSetupIntentId: cardHoldSetupIntentIdRef.current || undefined,
          recurringCardSetupIntentId: recurringCardSetupIntentIdRef.current || undefined,
          // Attests the after-first-visit setup-fee promise this tab rendered
          // (render-bound: sent only while the copy is on screen).
          setupFeeAfterFirstVisitShown: setupFeeAfterVisitShownRef.current ? true : undefined,
          prepayChargeAcknowledgedTotalCents: prepayChargeAckRef.current?.totalCents ?? undefined,
          // Binds the ack to the method the quote displayed — a default
          // switch server-side re-quotes instead of charging a card the
          // customer never saw.
          prepayChargeAcknowledgedMethodKey: prepayChargeAckRef.current?.methodKey ?? undefined,
          // Attests the quote step's authorization checkbox was checked
          // (auto-satisfy accepts — Codex #3492 r11); server-enforced.
          ...sameDayCreditAcceptField(data), prepayChargeConsentAccepted: prepayChargeAckRef.current?.consentAccepted === true ? true : undefined,
          // GATE_PAF_PREPAY: attests the after-first-visit authorization the
          // quote step displayed; sent only when the quote named it.
          prepayChargeConsentVariant: prepayChargeAckRef.current?.consentVariant ?? undefined,
          prepayChargeConsentVersion: prepayChargeAckRef.current?.consentVersion ?? undefined,
          // Missing-contact capture: only sent when the field was actually
          // rendered (a real contactGaps gap) and the customer typed
          // something — email is optional/skippable, so a blank field sends
          // nothing rather than an empty string.
          contactFirstName: contactFirstNameGap && contactFirstName.trim() ? contactFirstName.trim() : undefined,
          contactLastName: contactLastNameGap && contactLastName.trim() ? contactLastName.trim() : undefined,
          contactEmail: contactEmailGap && contactEmail.trim() ? contactEmail.trim() : undefined,
        }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        if (r.status === 402 && body.code === 'DEPOSIT_REQUIRED') {
          // Ledger disagrees with what we collected (refund or partial under
          // us) — drop the cached PI; the next confirm mints a fresh top-up.
          depositPaymentIntentIdRef.current = null;
          // The server is authoritative: a DEPOSIT_REQUIRED means the card
          // lane does NOT supersede this accept (kill-switch flip after the
          // inline capture, exemption change) — the captured SetupIntent ref
          // must not keep suppressing the deposit consult or every retry
          // loops on this same 402 (Codex #2681 r6 P2).
          depositRequiredOverrideRef.current = true;
          throw new Error(body.error || 'A deposit is required to confirm your booking.');
        }
        if (r.status === 402 && body.code === 'CARD_HOLD_REQUIRED') {
          // The captured card couldn't be verified — drop it so the next
          // confirm re-opens the capture modal and mints a fresh SetupIntent.
          cardHoldSetupIntentIdRef.current = null;
          throw new Error(body.error || 'Add a card to hold your appointment to confirm this visit.');
        }
        if (r.status === 402 && body.code === 'PREPAY_CHARGE_QUOTE' && body.quote) {
          // In-lane prepay: the server quoted the exact surcharged total for
          // the card on file — show it and require an explicit "Confirm &
          // pay" tap before re-submitting with the acknowledged cents.
          prepayChargeAckRef.current = null;
          setPrepayChargeQuote(body.quote);
          setPrepayConsentChecked(false);
          setCtaPhase('review');
          // Auto-extend trigger 3/3: this round trip (server quote render +
          // the customer reading it before tapping "Confirm & pay") can burn
          // real time against a timed hold. AWAITED behind the confirm latch
          // (codex r6 P1): left fire-and-forget, a customer who taps
          // "Confirm & pay" immediately could start /accept while this
          // extension was still running — and if it found a conflict and
          // deleted the hold, the accept failed with an unmapped
          // RESERVATION_NOT_FOUND while the extension's own recovery was
          // suppressed by the 'submitting' phase. The latch disables the CTA
          // for the moment it takes, and extendHoldAndSettle consumes a
          // definitive verdict itself.
          // This accept attempt is OVER — the quote commits nothing — so the
          // single-flight latch must drop before the extension (codex r7 P1):
          // extendHold refuses to run while an accept is in flight, so the
          // promised extension was silently 'skipped'. The confirm handoff
          // latch stays, so a "Confirm & pay" tap still waits for it.
          acceptInFlightRef.current = false;
          confirmHandoffRef.current = true;
          setInlineConfirmBusy(true);
          try {
            await extendHoldAndSettle();
          } finally {
            confirmHandoffRef.current = false;
            setInlineConfirmBusy(false);
          }
          return;
        }
        if (r.status === 402 && body.code === 'RECURRING_CARD_REQUIRED') {
          // The Auto Pay card couldn't be verified — drop it so the next
          // confirm re-opens the capture modal. The server is authoritative:
          // force the capture branch even if our /data policy snapshot is
          // stale and still says no card is owed. The inline capture's
          // SetupIntent failed that verification too — drop it so the force
          // path mints fresh through the modal instead of replaying it.
          recurringCardSetupIntentIdRef.current = null;
          recurringCardForceRef.current = true;
          setInlineCardIntent(null);
          // Any prepay quote/ack belonged to the dropped card.
          prepayChargeAckRef.current = null;
          setPrepayChargeQuote(null);
          setPrepayConsentChecked(false);
          throw new Error(body.error || 'Save a card for Auto Pay to confirm your recurring plan.');
        }
        if (r.status === 409) {
          if (body.code === 'ACCEPT_NEEDS_OFFICE_REVIEW') {
            throw new Error(await enterContactReviewRef.current(body));
          }
          if (body.code === 'PAYMENT_TIMING_REFRESH') {
            // The server bills this selection now (afterVisitDeferred false) or
            // after the visit (true): show that timing for it, drop the
            // captured intent (its checkbox was for the other terms) and refetch.
            setTimingAnswer({ key: afterVisitSelectionKeyRef.current, deferred: body.afterVisitDeferred === true });
            recurringCardSetupIntentIdRef.current = null;
            setInlineCardIntent(null);
            await loadEstimate({ preserveSelection: true });
            throw new Error(body.error || 'Your payment terms were updated — please review them and confirm again.');
          }
          if (body.code === 'CONSENT_VARIANT_STALE' || body.code === 'ACCEPT_BILLING_CHANGED') {
            // The base card / ACH copy lives in this bundle: when the server
            // would record a newer version of it, only a full reload shows
            // that text (a /data refetch would re-render the old wording).
            if (body.code === 'CONSENT_VARIANT_STALE' && body.collectionPromise?.version
              && body.collectionPromise.version !== (body.collectionPromise.variant ? AFTER_VISIT_CONSENT_VERSION : CONSENT_VERSION)) {
              recurringCardSetupIntentIdRef.current = null;
              window.location.reload();
              throw new Error(body.error || 'Your payment terms were updated — reloading the page.');
            }
            if (body.code === 'CONSENT_VARIANT_STALE' && body.collectionPromise?.tender === 'card') {
              // Only an explicit "first invoice goes out now" changes the
              // timing; a base-consent answer alone (e.g. Auto Pay paused since
              // the capture) keeps it.
              if (body.collectionPromise.deferred === false) {
                setTimingAnswer({ key: afterVisitSelectionKeyRef.current, deferred: false });
              }
            }
            // The card-authorization text (or the account's billing cohort) moved
            // since this tab loaded — refetch so the capture UI renders exactly
            // what the server will record, drop the captured intent (its
            // checkbox was for the old text) and keep the plan selections.
            // An earlier setup-fee refresh answer is stale now too: the
            // refetched /data decides the setup-fee promise again.
            setSetupFeePromiseOverride(null);
            recurringCardSetupIntentIdRef.current = null;
            setInlineCardIntent(null);
            await loadEstimate({ preserveSelection: true });
            throw new Error(body.error || 'Your payment terms were updated — please review them and confirm again.');
          }
          if (body.code === 'consumer_notice_required') {
            // The Florida consumer notice is not on file (this tab loaded before it was asked for, or it was never
            // signed): nothing was accepted. Refetch so the notice card shows the real state, keep the reservation.
            await loadEstimate({ preserveSelection: true });
            throw new Error(body.error || CONSUMER_NOTICE_HINT);
          }
          if (isRefreshableTermsOrCredit409(body.code)) {
            // The acceptance copy changed since this tab loaded — refetch so
            // the line above Accept is the one the server will record, keep
            // the reservation, preference and plan selections, and ask for
            // one more tap.
            await loadEstimate({ preserveSelection: true });
            throw new Error(body.error || 'The terms were updated — please review the line above Accept and confirm again.');
          }
          if (body.code === CONSENT_VERSION_STALE_CODE) {
            // The saved-payment-method authorization text changed since
            // this tab loaded: nothing was accepted or recorded. A reload
            // renders the current text; the reservation survives in the
            // server-side hold.
            throw new Error(body.error || CONSENT_VERSION_STALE_MESSAGE);
          }
          if (body.code === 'SETUP_FEE_TERMS_REFRESH') {
            if (typeof body.setupFeePromise === 'boolean') {
              setSetupFeePromiseOverride({ key: setupFeeSelectionKeyRef.current, value: body.setupFeePromise });
            }
            // The first-visit setup-fee terms this tab rendered no longer match
            // what the accept would bill (a rail, gate or lane difference). The
            // acceptance rolled back; refetch so the page shows the terms the
            // server will apply, keep the reservation and selections, and ask
            // for one more tap. The card authorization the customer ticked was
            // for the OLD terms (the refreshed page may render a different
            // consent text): drop the captured intent so the capture remounts
            // unticked and the new terms are agreed to fresh.
            recurringCardSetupIntentIdRef.current = null;
            setInlineCardIntent(null);
            prepayChargeAckRef.current = null;
            setPrepayChargeQuote(null);
            setPrepayConsentChecked(false);
            await loadEstimate({ preserveSelection: true });
            throw new Error(body.error || 'Your billing terms were updated — please review them and confirm again.');
          }
          if (body.code === 'PREPAY_QUOTE_STALE') {
            // The acknowledged prepay total drifted (credit/deposit change
            // during the round trip — Codex #3492 r17). NOT a scheduling
            // conflict: keep the reservation and preference; drop the
            // stale quote/ack so the next Confirm re-quotes and reopens
            // the exact-total confirmation with the fresh amount.
            prepayChargeAckRef.current = null;
            setPrepayChargeQuote(null);
            setPrepayConsentChecked(false);
            throw new Error(body.error || 'Your total changed while confirming — please confirm the updated amount.');
          }
          if (['ACCEPT_INVOICE_BUSY_RETRY', 'DEPOSIT_LEDGER_BUSY_RETRY', 'PLAN_START_RECHECK_RETRY', 'RESTART_RECHECK_RETRY'].includes(body.code)) {
            // Invoice/deposit settlement is briefly holding a lock, or the
            // plan start or plan restart re-check could not read its state (a
            // read failure, not a changed account). The
            // acceptance transaction rolled back without invalidating this
            // reservation, so keep the held time, plan selections, payment
            // preference and any acknowledged prepay quote intact. Falling
            // through to the generic slot-conflict recovery would DELETE the
            // valid hold and make the customer pick again for a billing race.
            throw new Error(body.error || 'We’re finishing another invoice update. Your time is still held — please try again.');
          }
          if (['PER_APPLICATION_ADD_ON_UNPRICED', 'LEGACY_MONTHLY_TERMITE_UNCONVERTIBLE', 'INVOICE_MODE_PER_APPLICATION_UNRESOLVED', 'ANNUAL_PREPAY_OVERLAP'].includes(body.code)) {
            // A fail-closed billing refusal (docs/public-route-
            // contracts.md): nothing was booked and the office must resolve
            // the billing issue. Keep the reservation,
            // preference and plan selections, and surface the server's
            // call-the-office message instead of a slot-picker retry loop.
            throw new Error(body.error || 'We couldn\'t confirm this plan\'s pricing online — please call the office and we\'ll finish it for you.');
          }
          // The customer's own plan quote no longer fits the account, or
          // staff changed it (docs/public-route-contracts.md). No new time
          // or reload can accept it, so the slot-conflict recovery below
          // offered "Refresh times" on a dead quote (codex pre-push P1).
          // The shared answer releases the hold like the no-booking
          // refusals do, and keeps a banner that links back to the portal.
          if (refuseStaleQuoteRef.current(r.status, body)) return;
          if (/estimate is no longer active/i.test(body.error || '')) {
            setCtaPhase('configure');
            setReservation(null);
            setSelectedSlotId(null);
            setSelectedSlotMeta(null);
            setPaymentPreference(null);
            await loadEstimate();
            return;
          }
          if (await treatToday.handleUnavailable409(body)) return;
          if (/existing appointment is no longer available/i.test(body.error || '')) {
            // Not a slot conflict: the customer's already-scheduled visit
            // changed underneath them — there's no slot picker to "pick
            // another" from. Reload so acceptance mode re-derives.
            setCtaPhase('configure');
            setReservation(null);
            setSelectedSlotId(null);
            setSelectedSlotMeta(null);
            setPaymentPreference(null);
            await loadEstimate();
            return;
          }
          // Server-supplied code first (RESERVATION_EXPIRED / SLOT_UNAVAILABLE)
          // — the regex is a fallback only, for legacy 409 bodies that predate
          // the code field.
          const slotGone = body.code === 'SLOT_UNAVAILABLE'
            || (body.code == null && /slot no longer available/i.test(body.error || ''));
          const expired = body.code === 'RESERVATION_EXPIRED'
            || (body.code == null && /expired|no active reservation/i.test(body.error || ''));
          // The accept path returns the SAME no-booking bodies /reserve and
          // /extend do, for a reshape that landed after the last successful
          // extension (codex r17 P2). Routing those through slot_conflict
          // told the customer their slot was taken and offered slot-retry UX
          // for a flow that now books nothing — so they take the same
          // 'configure' + reload recovery the extend verdict does.
          if (body.commercialManualScheduling || body.invoiceOnlyAcceptance || body.reviewBeforeBooking
            || body.code === 'BERMUDA_SUPPRESSION_GATED' || isAreaAddOnNoBookingCode(body.code)) {
            recoverFromDeadHold('configure');
            return;
          }
          // Same shared recovery as the countdown paths (codex r3 P1): a
          // RELOADED page's adopted hold leaves acceptance.mode at
          // existing_appointment, so clearing the reservation alone left the
          // customer with recovery copy and no slot picker — and choosing a
          // payment method re-adopted the dead hold.
          if (expired || slotGone) {
            recoverFromDeadHold(expired ? 'reservation_expired' : 'slot_conflict');
            return;
          }
          // Every other 409 is about the estimate, not the time: a discount
          // refresh, a re-price, a retired plan option, a visit before the
          // move-in date. Read as "That slot was just taken", it sent the
          // customer back to pick a time into the same refusal (estimate page
          // audit 2026-11-05). Same recovery (some of these need its reload),
          // but the banner says the server's reason.
          recoverFromDeadHold('slot_conflict', body.error || null);
          return;
        }
        throw new Error(body.error || `accept failed: ${r.status}`);
      }
      const body = await r.json();
      setAcceptResult(body);
      setCtaPhase('success');
      setReservation(null);
      // Funnel telemetry — estimate.id only, never the bearer token.
      track(FUNNEL_EVENTS.ESTIMATE_ACCEPTED, {
        estimate_id: data?.estimate?.id || null,
        recurring: serviceMode !== 'one_time',
      });
      // Booking-confirmed celebration — visual-only and isolated: the accept
      // has already succeeded, so an animation failure (e.g. a WebView
      // without Element.animate) must never surface as a booking error.
      try {
        fireGlassConfetti(window.innerWidth / 2, window.innerHeight * 0.35);
      } catch { /* visual only */ }
    } catch (err) {
      setError(err.message);
      setCtaPhase('review');
    } finally {
      acceptInFlightRef.current = false;
    }
  }, [readOnlyPreview, consumerNoticeBlocked, staleQuoteNote, data, existingAppointment, loadEstimate, token, selectedSlotId, treatToday.acceptScheduleFields, treatToday.handleUnavailable409, paymentPreference, serviceMode, selectedFrequency, serviceCadences, extendHoldAndSettle, recoverFromDeadHold, contactPhoneGap, contactFirstNameGap, contactFirstNameMissing, contactFirstName, contactLastNameGap, contactEmailGap, contactLastName, contactEmail, contactEmailInvalid]);

  // Deposit-gated confirm (flat $49/$99, PR #1660). When the resolved policy
  // requires a deposit and none is collected yet, mint the intent and open
  // the Payment Element modal; accept continues from the modal's onSuccess.
  // Dark-safe: depositPolicy.required is false while ESTIMATE_DEPOSIT_REQUIRED
  // is off, so this falls straight through to performAccept.
  const handleConfirm = useCallback(async () => {
    if (readOnlyPreview) return;
    // Before any card or deposit step mints an intent.
    if (consumerNoticeBlocked) {
      setError(CONSUMER_NOTICE_HINT);
      return;
    }
    // A refused plan quote mints no intent and accepts nothing (codex pre-push P1).
    if (staleQuoteNote) return;
    // No card step and no accept while the estimate has no phone: the server
    // refuses both. The review button is disabled for it; this covers every
    // other entry (the annual-prepay confirm).
    if (data?.contactGaps?.phone) {
      setError('Please save your mobile number to continue.');
      return;
    }
    // Live-ref submit lock (mirror of the onToggleAddOn/SlotPicker guards):
    // a double-tap on Confirm must not double-enter the flow — the second
    // entry would re-mint a deposit/card-hold intent and re-PUT /accept.
    if (ctaPhaseRef.current === 'submitting') return;
    // A payment-method replacement is retiring the captured intent — no
    // confirm may run against it until the fresh intent is in hand.
    if (replacingPaymentMethodRef.current) return;
    // A fresh 409 exemption from a card/hold intent endpoint that does NOT
    // itself supersede the deposit (feature_disabled after a kill-switch
    // flip, payer_check_uncertain during a lookup outage, …) means the
    // stale /data flags must not suppress the deposit step — consult
    // /deposit-intent and let the server's live resolution decide (it
    // 409-exempts when the lane/hold genuinely supersedes) (Codex #2680 r4).
    let depositConsultForced = false;
    // Prepay sits outside the card lane only while the server's legacy
    // carve-out holds (no prepayInLane flag / GATE_PREPAY_CARD_AND_CHARGE
    // off) — declared up top because both the inline and modal capture
    // branches below key off it.
    const prepayOutsideCardLane = paymentPreference === 'prepay_annual'
      && !data?.recurringCardPolicy?.prepayInLane;
    // One-time card-on-file hold (dark until ONE_TIME_CARD_HOLD). When a card
    // is required to book this one-time visit and none is captured yet, mint
    // the SetupIntent and open the capture modal; accept continues from the
    // modal's onSuccess. Dark-safe: cardHoldPolicy.requiredForOneTime is false
    // while the flag is off, so this falls straight through.
    const cardHoldPolicy = data?.cardHoldPolicy;
    if (serviceMode === 'one_time' && cardHoldPolicy?.requiredForOneTime && !cardHoldSetupIntentIdRef.current) {
      setCtaPhase('submitting');
      setError(null);
      try {
        const r = await fetch(`${API_BASE}/public/estimates/${token}/card-hold-intent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serviceMode, paymentMethodPreference: paymentPreference }),
        });
        const body = await r.json().catch(() => ({}));
        if (r.status === 409 && body.code === 'ACCEPT_NEEDS_OFFICE_REVIEW') {
          throw new Error(await enterContactReviewRef.current(body));
        }
        // A refused plan quote takes no card: its banner sends the customer back to the portal.
        if (refuseStaleQuoteRef.current(r.status, body)) return;
        if (r.status === 409 && body.exemptReason) {
          // Policy says no hold owed — fall through to accept. 'saved_method'
          // means the hold still stands (a saved card backs it); any other
          // exemption removes the hold, so the deposit may be owed again.
          if (body.exemptReason !== 'saved_method') depositConsultForced = true;
        } else if (!r.ok) {
          throw new Error(body.error || 'Could not start the card hold. Please try again.');
        } else {
          setCardHoldIntent(body);
          setCtaPhase('review');
          return; // modal takes over; accept continues from onSuccess
        }
      } catch (err) {
        setError(err.message);
        setCtaPhase('review');
        return;
      }
    }
    // Seamless inline Auto Pay (owner 2026-07-12): when the Payment Element
    // is embedded in the review card, this single tap saves the card AND
    // books — confirm the SetupIntent first, then continue into the standard
    // preflights (the modal branch below is skipped once the ref is set; it
    // remains the fallback for inline mint failure and the stale-402 force
    // path, which drops inlineCardIntent so this branch can't replay a
    // rejected SetupIntent).
    if (serviceMode !== 'one_time' && !recurringCardSetupIntentIdRef.current
        && !recurringCardForceRef.current
        && !prepayOutsideCardLane
        && inlineCardIntent && inlineCaptureRef.current) {
      if (!inlineCaptureRef.current.isReady()) {
        setError('Enter your card details and check the Auto Pay authorization to confirm your booking.');
        return;
      }
      // The phase STAYS 'review' while Stripe confirms (Codex #2681 r2 P1):
      // flipping to 'submitting' here unmounts the review branch and the
      // mounted Payment Element mid-confirmSetup. inlineConfirmBusy drives
      // the CTA's disabled/label state instead; the ref is the synchronous
      // double-tap latch (ctaPhaseRef still reads 'review' during the await).
      if (inlineConfirmBusyRef.current || confirmHandoffRef.current) return;
      inlineConfirmBusyRef.current = true;
      setInlineConfirmBusy(true);
      setError(null);
      let cardResult;
      try {
        cardResult = await inlineCaptureRef.current.confirmSetup();
      } finally {
        inlineConfirmBusyRef.current = false;
        setInlineConfirmBusy(false);
      }
      if (!cardResult.ok) {
        setError(cardResult.error || 'We could not save that card. Try another card.');
        return;
      }
      recurringCardSetupIntentIdRef.current = cardResult.setupIntentId;
      noteRenderedRecurringConsent(cardResult.methodType);
      track(FUNNEL_EVENTS.ESTIMATE_CARD_STEP_COMPLETED, { estimate_id: data?.estimate?.id || null });
      // Auto-extend trigger 2/3: the inline seamless capture just spent real
      // time confirming the SetupIntent. Awaited, and a definitive answer
      // stops this accept (codex r4 P1) — see handleCardHoldSuccess.
      const holdBeforeExtend = reservationRef.current?.scheduledServiceId || null;
      // Latched across the handoff (codex r5 P1): the capture latch is
      // already released and the SetupIntent id is populated, so a second
      // Confirm tap would skip capture and start /accept alongside the
      // running extension — the very race this await exists to close. The
      // disabled state comes along; the recovery-suppressing ref does not.
      confirmHandoffRef.current = true;
      setInlineConfirmBusy(true);
      let holdOutcome;
      try {
        holdOutcome = await extendHoldAndSettle();
      } finally {
        confirmHandoffRef.current = false;
        setInlineConfirmBusy(false);
      }
      if (holdOutcome === 'slot_unavailable' || holdOutcome === 'expired') return;
      // Same abandoned-review guard as the modal paths (codex r4 P1).
      if (ctaPhaseRef.current !== 'review'
        || (reservationRef.current?.scheduledServiceId || null) !== holdBeforeExtend) return;
    }
    // Recurring card-on-file (dark until RECURRING_CARD_ON_FILE). When this
    // recurring accept owes an Auto Pay card and none is captured yet, mint
    // the SetupIntent and open the capture modal; the modal's onSuccess
    // re-enters handleConfirm so the deposit step (still owed alongside the
    // card) runs next. Prepay-annual is exempt only while the server says so
    // (prepayInLane, GATE_PREPAY_CARD_AND_CHARGE) — the server re-resolves
    // with the actual preference either way, and /recurring-card-intent
    // 409-exempts when nothing is owed, so a stale snapshot degrades
    // gracefully in both directions.
    const recurringCardPolicy = effectiveRecurringCardPolicy;
    if (serviceMode !== 'one_time' && !recurringCardSetupIntentIdRef.current
        && (recurringCardForceRef.current
          || (recurringCardPolicy?.required && !prepayOutsideCardLane))) {
      setCtaPhase('submitting');
      setError(null);
      try {
        const r = await fetch(`${API_BASE}/public/estimates/${token}/recurring-card-intent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: recurringCardIntentBody(serviceMode, paymentPreference, firstVisitService),
        });
        const body = await r.json().catch(() => ({}));
        if (r.status === 409 && body.code === 'ACCEPT_NEEDS_OFFICE_REVIEW') {
          throw new Error(await enterContactReviewRef.current(body));
        }
        // A refused plan quote takes no card: its banner sends the customer back to the portal.
        if (refuseStaleQuoteRef.current(r.status, body)) return;
        if (r.status === 409 && body.exemptReason) {
          // Policy says no card owed — fall through to the deposit/accept.
          // Only saved_method_consented / autopay_already_active keep the
          // lane active at the accept gate (deposit stays superseded); any
          // other exemption deactivates the lane server-side.
          if (!['saved_method_consented', 'autopay_already_active'].includes(body.exemptReason)) {
            depositConsultForced = true;
          }
        } else if (!r.ok) {
          throw new Error(body.error || 'Could not start the card setup. Please try again.');
        } else {
          recurringCardIntentOpenRef.current = true;
          setRecurringCardIntent(body);
          setCtaPhase('review');
          return; // modal takes over; confirm continues from onSuccess
        }
      } catch (err) {
        setError(err.message);
        setCtaPhase('review');
        return;
      }
    }
    const depositPolicy = data?.depositPolicy;
    // requiredForOneTime: a site-confirmation-held estimate zeroes `required`
    // (its recurring accept collects nothing) but a one-time switch still owes
    // that mode's deposit — keep consulting /deposit-intent, which re-resolves
    // per mode and 409-exempts when nothing is owed.
    // Card lane supersedes the deposit ("$0 today"): /data already reports
    // required:false when the lane is active, but a stale snapshot (flag
    // flipped mid-session) or a just-captured card must not open the
    // deposit modal — /deposit-intent and the accept gate both 409/exempt
    // it server-side regardless. PREPAY is outside the card lane only while
    // the legacy carve-out holds (Codex #2680 r2): there the server exempts
    // prepay from the card policy but still requires its deposit, so
    // suppressing it would 402-loop the prepay checkout. With
    // GATE_PREPAY_CARD_AND_CHARGE on (prepayInLane), prepay rides the lane
    // and the supersede applies to it like per-application.
    const recurringCardLaneActive = serviceMode !== 'one_time'
      && !prepayOutsideCardLane
      && (effectiveRecurringCardPolicy?.required || !!recurringCardSetupIntentIdRef.current);
    // One-time: a REQUIRED card hold supersedes the deposit server-side
    // whether it is satisfied by a captured SetupIntent OR a saved consented
    // card (the /card-hold-intent 409 'saved_method' path sets no ref) —
    // never pre-collect a deposit the accept gate will refuse (Codex #2680
    // r2).
    const oneTimeHoldSupersedes = serviceMode === 'one_time' && !!data?.cardHoldPolicy?.requiredForOneTime;
    const depositRequired = !recurringCardLaneActive && !oneTimeHoldSupersedes && (depositPolicy?.required
      || (serviceMode === 'one_time' && depositPolicy?.requiredForOneTime)
      // Card-lane supersede zeroes `required` on /data, but a prepay accept
      // sits OUTSIDE the lane and still owes its deposit — requiredForPrepay
      // preserves it (Codex #2680 r3; /deposit-intent re-resolves with the
      // prepay preference and mints normally).
      || (paymentPreference === 'prepay_annual' && depositPolicy?.requiredForPrepay));
    // Prepay-annual owes the deposit too — it credits against the annual
    // invoice minted at accept; the server accept gate re-verifies either way.
    if ((depositRequired || depositConsultForced || depositRequiredOverrideRef.current) && !depositPaymentIntentIdRef.current) {
      setCtaPhase('submitting');
      setError(null);
      try {
        const r = await fetch(`${API_BASE}/public/estimates/${token}/deposit-intent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // selectedFrequency + serviceCadences let the server apply per-tier
          // prepay rules (mosquito seasonal9 — top-level OR a bundle combo
          // axis — refuses the prepay deposit BEFORE money moves).
          body: JSON.stringify({
            serviceMode,
            paymentMethodPreference: paymentPreference,
            ...(selectedFrequency ? { selectedFrequency } : {}),
            ...(serviceCadences ? { serviceCadences } : {}),
          }),
        });
        const body = await r.json().catch(() => ({}));
        if (r.status === 409 && body.exemptReason) {
          // Policy says nothing owed — fall through to accept.
        } else if (!r.ok) {
          throw new Error(body.error || 'Could not start the deposit. Please try again.');
        } else if (!body.alreadySatisfied) {
          setDepositIntent(body);
          setCtaPhase('review');
          return; // modal takes over; accept continues from onSuccess
        }
      } catch (err) {
        setError(err.message);
        setCtaPhase('review');
        return;
      }
    }
    await performAccept();
  }, [data, inlineCardIntent, paymentPreference, serviceMode, token, performAccept, readOnlyPreview, consumerNoticeBlocked, staleQuoteNote, extendHoldAndSettle, noteRenderedRecurringConsent]);

  const handleDepositSuccess = useCallback(async (paymentIntentId) => {
    depositPaymentIntentIdRef.current = paymentIntentId;
    setDepositIntent(null);
    // The deposit is PAID by the time we get here, so this is the one path
    // where a dead hold costs the customer money (codex r8 P1): the modal can
    // outlast the hold, and a rescue that already settled on a retryable miss
    // leaves the acceptance boundary with nothing to await — /accept then
    // answers RESERVATION_EXPIRED and a paying customer has no visit. Extend
    // first, exactly like the card-success paths.
    //
    // On a definitive failure the shared settle has already put the customer
    // on the slot picker; depositPaymentIntentIdRef is deliberately NOT
    // cleared, so the accept after they re-pick replays the SAME payment
    // intent rather than charging again.
    const holdBeforeExtend = reservationRef.current?.scheduledServiceId || null;
    confirmHandoffRef.current = true;
    setInlineConfirmBusy(true);
    let holdOutcome;
    try {
      holdOutcome = await extendHoldAndSettle();
    } finally {
      confirmHandoffRef.current = false;
      setInlineConfirmBusy(false);
    }
    if (holdOutcome === 'slot_unavailable' || holdOutcome === 'expired' || holdOutcome === 'no_booking') return;
    if (ctaPhaseRef.current !== 'review'
      || (reservationRef.current?.scheduledServiceId || null) !== holdBeforeExtend) return;
    await performAccept();
  }, [performAccept, extendHoldAndSettle]);

  const handleDepositCancel = useCallback(() => setDepositIntent(null), []);

  const handleCardHoldSuccess = useCallback(async (setupIntentId) => {
    cardHoldSetupIntentIdRef.current = setupIntentId;
    setCardHoldIntent(null);
    // Auto-extend trigger 2/3: the card-hold capture modal just spent real
    // time confirming the SetupIntent.
    // AWAITED, and acceptance stops on a definitive answer (codex r4 P1):
    // launching the extend and starting /accept together let the accept
    // preflight read a row the extend was about to delete, and once accept
    // set the phase to 'submitting' the extend's own staleness guard
    // suppressed its conflict recovery — so the customer got an unmapped
    // failure instead of "that time is gone, pick another".
    // Go back is clickable across this await — inlineConfirmBusy is already
    // cleared and the phase is still 'review' (codex r4 P1) — and
    // handleReviewCancel leaves the server hold live, so continuing would
    // accept the ABANDONED review's selections. Re-validate both the phase
    // and the hold identity after the wait.
    const holdBeforeExtend = reservationRef.current?.scheduledServiceId || null;
    // Same handoff latch as the inline path (codex r5 P1).
    confirmHandoffRef.current = true;
    setInlineConfirmBusy(true);
    let holdOutcome;
    try {
      holdOutcome = await extendHoldAndSettle();
    } finally {
      confirmHandoffRef.current = false;
      setInlineConfirmBusy(false);
    }
    if (holdOutcome === 'slot_unavailable' || holdOutcome === 'expired') return;
    if (ctaPhaseRef.current !== 'review'
      || (reservationRef.current?.scheduledServiceId || null) !== holdBeforeExtend) return;
    await performAccept();
  }, [performAccept, extendHoldAndSettle]);

  const handleCardHoldCancel = useCallback(() => setCardHoldIntent(null), []);

  // Unlike the card-hold success (which goes straight to accept — the hold
  // supersedes the deposit), the Auto Pay card rides ALONGSIDE the deposit:
  // re-enter handleConfirm so the deposit preflight runs next.
  const handleRecurringCardSuccess = useCallback(async (setupIntentId, renderedTender) => {
    recurringCardSetupIntentIdRef.current = setupIntentId;
    noteRenderedRecurringConsent(renderedTender);
    recurringCardIntentOpenRef.current = false;
    setRecurringCardIntent(null);
    track(FUNNEL_EVENTS.ESTIMATE_CARD_STEP_COMPLETED, { estimate_id: data?.estimate?.id || null });
    // Auto-extend trigger 2/3: the recurring-card capture modal just spent
    // real time confirming the SetupIntent.
    // AWAITED, and acceptance stops on a definitive answer (codex r4 P1):
    // launching the extend and starting /accept together let the accept
    // preflight read a row the extend was about to delete, and once accept
    // set the phase to 'submitting' the extend's own staleness guard
    // suppressed its conflict recovery — so the customer got an unmapped
    // failure instead of "that time is gone, pick another".
    // Go back is clickable across this await — inlineConfirmBusy is already
    // cleared and the phase is still 'review' (codex r4 P1) — and
    // handleReviewCancel leaves the server hold live, so continuing would
    // accept the ABANDONED review's selections. Re-validate both the phase
    // and the hold identity after the wait.
    const holdBeforeExtend = reservationRef.current?.scheduledServiceId || null;
    // Same handoff latch as the inline path (codex r5 P1).
    confirmHandoffRef.current = true;
    setInlineConfirmBusy(true);
    let holdOutcome;
    try {
      holdOutcome = await extendHoldAndSettle();
    } finally {
      confirmHandoffRef.current = false;
      setInlineConfirmBusy(false);
    }
    if (holdOutcome === 'slot_unavailable' || holdOutcome === 'expired') return;
    if (ctaPhaseRef.current !== 'review'
      || (reservationRef.current?.scheduledServiceId || null) !== holdBeforeExtend) return;
    await handleConfirm();
  }, [data, handleConfirm, extendHoldAndSettle, noteRenderedRecurringConsent]);

  const handleRecurringCardCancel = useCallback(() => {
    recurringCardIntentOpenRef.current = false;
    setRecurringCardIntent(null);
  }, []);

  // "Use a different payment method" after a capture already succeeded
  // (customer report 2026-09-08): the deterministic mint replays the
  // succeeded intent on every reopen and refresh, so without this the first
  // tender saved was the only one the accept could enroll. The server
  // retires that intent in Stripe and mints a fresh one; whichever capture
  // surface is live (inline element or modal) remounts on it, and any prepay
  // quote — priced for the retired method — is dropped so the next confirm
  // re-quotes. Returns true on success; the caller shows the failure copy.
  const handleReplacePaymentMethod = useCallback(async (setupIntentId) => {
    if (!setupIntentId) return false;
    if (replacingPaymentMethodRef.current || ctaPhaseRef.current === 'submitting') return false;
    replacingPaymentMethodRef.current = true;
    setReplacingPaymentMethod(true);
    // Drop the captured id and the quote/ack priced for it BEFORE the
    // request: from here the old capture is being retired, and nothing may
    // ride an accept on it whether or not the swap lands (a retired id
    // 402s at the accept gate and re-mints; an un-retired one is simply
    // re-captured through the replay panel).
    recurringCardSetupIntentIdRef.current = null;
    prepayChargeAckRef.current = null;
    setPrepayChargeQuote(null);
    setPrepayConsentChecked(false);
    setError(null);
    try {
      const r = await fetch(`${API_BASE}/public/estimates/${token}/recurring-card-intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: recurringCardIntentBody(serviceMode, paymentPreference, firstVisitService, { replaceSetupIntentId: setupIntentId }),
      });
      const body = await r.json().catch(() => ({}));
      if (r.status === 409 && body.code === 'ACCEPT_NEEDS_OFFICE_REVIEW') {
        await enterContactReviewRef.current(body);
        return false;
      }
      if (refuseStaleQuoteRef.current(r.status, body)) return false;
      if (!r.ok || !body?.clientSecret) return false;
      if (recurringCardIntentOpenRef.current) {
        setRecurringCardIntent(body);
      } else if (inlineCardIntent) {
        // The inline element is the live surface (it stays mounted through
        // the prepay quote step) — swap its intent; the key remounts it.
        setInlineCardIntent(body);
      } else {
        recurringCardIntentOpenRef.current = true;
        setRecurringCardIntent(body);
      }
      return true;
    } catch {
      return false;
    } finally {
      replacingPaymentMethodRef.current = false;
      setReplacingPaymentMethod(false);
    }
  }, [token, serviceMode, paymentPreference, inlineCardIntent]);

  // Stable identity (Codex #2681 r2 P1): an inline arrow here re-created the
  // handler every render, and the capture's onStateChange effect re-fired on
  // that new identity with a fresh state object — render loop to max depth.
  // Functional bail-out keeps identical states from re-rendering at all.
  const handleInlineCardState = useCallback((st) => {
    setInlineCardState((prev) => (
      prev.ready === st.ready && prev.agreed === st.agreed && !!prev.loadFailed === !!st.loadFailed
        && (prev.methodType || 'card') === (st.methodType || 'card')
        ? prev
        : st
    ));
    // Stripe.js load failure: drop the inline capture so the CTA reverts to
    // the plain confirm — handleConfirm's modal branch then mints fresh and
    // opens RecurringCardModal, which has its own retry UX. The mint guard
    // ref stays set, so the inline form never thrashes.
    if (st.loadFailed) setInlineCardIntent(null);
  }, []);

  const handleReviewCancel = useCallback(() => {
    setCtaPhase('configure');
    setReservation(null);
    setPaymentPreference(null);
    setError(null);
    // A prepay quote/ack is scoped to the abandoned review — drop it (the
    // server re-quotes authoritatively on the next confirm regardless).
    prepayChargeAckRef.current = null;
    setPrepayChargeQuote(null);
    setPrepayConsentChecked(false);
    // Don't clear selectedSlotId — the customer usually goes back to tweak
    // something and continues with the same slot. The hold stays live
    // server-side (up to 15 min) and is intentionally NOT released here:
    // continuing re-POSTs /reserve, which is idempotent for the customer's
    // own same-slot hold (returns/refreshes it) and supersedes it when a
    // different slot is picked. A /reserve 409 therefore still means a
    // genuine conflict (someone else holds the slot) and keeps its
    // slot_conflict handling.
  }, []);

  // An expired hold's banner renders right above the time list, and the page
  // scrolls to it (owner 2026-11-20, D2 B). At the page top it sat far above
  // the confirm card, and a customer whose hold ran out at Confirm read the
  // page as done (Sep 11). A refused quote keeps its place. The website flow
  // already shows the banner above its time list and scrolls to its own top.
  const slotIssueInBooking = !websiteMode && ctaPhase === 'reservation_expired' && !staleQuoteNote;

  // Entering review (and success) swaps the tall configure page for a much
  // shorter layout, but the browser keeps the old scroll offset — the
  // customer who tapped a payment option ~2000px down was left staring at
  // the footer while "Confirm booking" rendered far above the viewport, a
  // dead end they read as "approve does nothing". Bring the active step to
  // them on each phase entry (re-entry after an accept error re-surfaces
  // the confirm card too).
  useEffect(() => {
    if (ctaPhase === 'review' && reservation) {
      const el = document.getElementById(REVIEW_SECTION_ID);
      if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    } else if (ctaPhase === 'success') {
      window.scrollTo({ top: 0, behavior: scrollBehavior() });
    } else if (slotIssueInBooking) {
      const el = document.getElementById(SLOT_ISSUE_SECTION_ID);
      if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    }
  }, [ctaPhase, reservation, slotIssueInBooking]);

  // Seamless single-screen booking (owner 2026-07-12). All UX below is gated
  // on the RECURRING_CARD_ON_FILE flag (recurringCardPolicy.enforced) so the
  // live experience is unchanged until Adam lights it.
  const seamlessAutoPay = data?.recurringCardPolicy?.enforced === true;
  // Prepay sits outside the card lane only while the server's legacy
  // carve-out holds (no prepayInLane flag / GATE_PREPAY_CARD_AND_CHARGE off);
  // in-lane prepay uses the same inline capture as per-application.
  const prepayOutsideCardLaneView = paymentPreference === 'prepay_annual'
    && !data?.recurringCardPolicy?.prepayInLane;
  const inlineAutoPayActive = seamlessAutoPay
    && serviceMode !== 'one_time'
    && !prepayOutsideCardLaneView
    && effectiveRecurringCardPolicy?.required === true;

  // Pre-mint the Auto Pay SetupIntent as the review renders so the Payment
  // Element is interactive by the time the customer reads the card. A mint
  // failure (or a saved-card 409 exemption) is non-fatal: confirm falls into
  // the existing modal branch, which re-mints or 409-falls-through.
  useEffect(() => {
    if (ctaPhase !== 'review' || !reservation) return;
    if (readOnlyPreview || !inlineAutoPayActive || inlineCardIntent) return;
    // No card intent while the estimate has no phone: the server refuses it.
    // The effect reruns when the saved number closes the gap.
    if (data?.contactGaps?.phone) return;
    if (recurringCardSetupIntentIdRef.current || recurringCardForceRef.current) return;
    if (inlineIntentMintRef.current) return;
    inlineIntentMintRef.current = true;
    (async () => {
      try {
        const r = await fetch(`${API_BASE}/public/estimates/${token}/recurring-card-intent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: recurringCardIntentBody(serviceMode, paymentPreference, firstVisitService),
        });
        const body = await r.json().catch(() => ({}));
        // Parked for the office (B18): the page leaves checkout for the review state whatever the staleness below says.
        if (r.status === 409 && body.code === 'ACCEPT_NEEDS_OFFICE_REVIEW') {
          await enterContactReviewRef.current(body);
          return;
        }
        if (refuseStaleQuoteRef.current(r.status, body)) return;
        // Staleness re-check at RESOLVE time (r3 P2): a confirm tapped before
        // this pre-mint resolved fell back to the modal path with its own
        // intent — accepting this late response would render the inline
        // element AND the modal for the same SetupIntent. Refs carry the
        // live state; the closure's snapshots are stale by definition here.
        if (recurringCardIntentOpenRef.current
          || recurringCardSetupIntentIdRef.current
          || recurringCardForceRef.current
          || ctaPhaseRef.current !== 'review') return;
        if (r.ok && body?.clientSecret) {
          setInlineCardIntent(body);
          track(FUNNEL_EVENTS.ESTIMATE_CARD_STEP_STARTED, { estimate_id: data?.estimate?.id || null });
        }
      } catch { /* modal fallback at confirm */ }
    })();
  }, [ctaPhase, reservation, inlineAutoPayActive, inlineCardIntent, token, serviceMode, paymentPreference, data, readOnlyPreview]);

  // Funnel telemetry: one review_viewed per review entry (estimate.id only —
  // never the bearer token).
  useEffect(() => {
    if (ctaPhase !== 'review' || !reservation) {
      // Any phase that lands the customer back in the booking flow is a
      // fresh funnel entry — slot conflicts and expired reservations
      // re-enter review via a NEW reservation and must count again
      // (Codex #2681 r1 P3). 'submitting' stays excluded: a failed accept
      // returning to review is the same review visit, not a new one.
      if (ctaPhase === 'configure' || ctaPhase === 'slot_conflict' || ctaPhase === 'reservation_expired') {
        reviewViewedRef.current = false;
      }
      return;
    }
    if (reviewViewedRef.current) return;
    reviewViewedRef.current = true;
    track(FUNNEL_EVENTS.ESTIMATE_REVIEW_VIEWED, {
      estimate_id: data?.estimate?.id || null,
      recurring: serviceMode !== 'one_time',
      card_step: inlineAutoPayActive,
    });
  }, [ctaPhase, reservation, serviceMode, inlineAutoPayActive, data]);

  // Preference preselect (owner-approved 2026-07-12): for a standard
  // recurring booking under the flag, tapping a slot IS the payment choice —
  // pay per application is the default and the review card offers the
  // annual-prepay switch. One advance per slot selection: Back from review
  // lands on configure (with the payment buttons visible) instead of
  // bouncing straight back into review.
  useEffect(() => {
    if (!seamlessAutoPay || serviceMode === 'one_time') return;
    if (ctaPhase !== 'configure' || !selectedSlotId) return;
    if (readOnlyPreview || consumerNoticeBlocked || existingAppointment || invoiceOnlyAccept || manualScheduleAccept) return;
    if (data?.estimate?.billByInvoice || data?.estimate?.siteConfirmationHold) return;
    if (autoAdvancedSlotRef.current === selectedSlotId) return;
    autoAdvancedSlotRef.current = selectedSlotId;
    handlePaymentChoice('pay_at_visit');
  }, [seamlessAutoPay, serviceMode, ctaPhase, selectedSlotId, readOnlyPreview, consumerNoticeBlocked, existingAppointment, invoiceOnlyAccept, manualScheduleAccept, data, handlePaymentChoice]);

  const handleAddServiceRequest = useCallback(async () => {
    // Draft preview: don't file a real bundle inquiry (it notifies the team)
    // from a staff preview click — show what the customer would get instead.
    if (readOnlyPreview) {
      setAddServiceRequestState({
        status: 'error',
        message: 'Draft preview — customer requests are disabled until the estimate is sent.',
      });
      return;
    }
    if (!addServiceOffer || addServiceRequestState.status === 'submitting') return;
    setAddServiceRequestState({ status: 'submitting', message: '' });
    try {
      const r = await fetch(`${API_BASE}/estimates/${token}/bundle-inquiry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestedService: addServiceOffer.serviceKey,
          suggestedService: addServiceOffer.label,
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `request failed: ${r.status}`);
      setAddServiceRequestState({
        status: 'received',
        message: body?.confirmation?.message || `Got it. We're reviewing ${addServiceOffer.label.toLowerCase()} for your property and will follow up shortly.`,
      });
    } catch (err) {
      setAddServiceRequestState({
        status: 'error',
        message: err.message || `Could not send the request. Call ${WAVES_PHONE_DISPLAY}.`,
      });
    }
  }, [readOnlyPreview, addServiceOffer, addServiceRequestState.status, token]);

  // Mirror of the bond-rider reset (codex #2915 r3): switching to a tier that
  // can't prepay (mosquito seasonal9) while annual prepay is chosen must send
  // the customer back through the payment choice — the next confirm would 400
  // mid-flow against a combination the server rejects. ABOVE the loading/
  // error early returns (hooks must run on every render — codex r11 P1);
  // inputs derive from state, tolerating missing data during load.
  useEffect(() => {
    if (paymentPreference !== 'prepay_annual') return;
    const pricingState = data?.pricing || {};
    const frequency = selectedCombinedFrequency(pricingState, selectedFrequency);
    // Same adjudication order as annualPrepayEligibleEffective below: the
    // matched combo's server-stamped flag wins (codex r18 P1), a seasonal
    // axis without one disables, then the tier/estimate-level flags.
    let eligible;
    if (multiHourManualScheduleAccept && pricingState.annualPrepayEligible !== true) {
      eligible = false;
    } else if (selectedCombo && typeof selectedCombo.annualPrepayEligible === 'boolean') {
      eligible = selectedCombo.annualPrepayEligible;
    } else {
      eligible = !cadencesRequestSeasonal(serviceCadences)
        && (typeof frequency?.annualPrepayEligible === 'boolean'
          ? frequency.annualPrepayEligible
          : pricingState.annualPrepayEligible === true);
    }
    if (!eligible) {
      setPaymentPreference(null);
      setCtaPhase('configure');
      setError('Annual prepay isn’t available for the seasonal program — pick a payment option again.');
    }
  }, [data?.pricing, selectedFrequency, serviceCadences, selectedCombo, paymentPreference]);

  if (loading) {
    return (
      <Page website={websiteMode}>
        <Header customerFirstName={null} address={null} />
        <HeaderTailSkeleton />
        {/* First card ≈ the price card's real height at mobile widths. */}
        <SkeletonBlock minHeight={320} />
        <SkeletonBlock minHeight={200} />
      </Page>
    );
  }
  if (loadError) {
    return (
      // The header stays: it is NOT blank on a failed load — Header falls back
      // to "there" for the name and to UNIVERSAL_HEADLINE, so removing it
      // deleted the page's framing from the outage state. What it must not do
      // is render a second `h1`, since the state card now carries one (the
      // `r2b` evidence run measured h1:2 here), so it renders the same copy as
      // a <p>.
      <Page website={websiteMode}>
        <Header customerFirstName={null} address={null} headingAs="p" />
        <PublicLoadError resource="estimate" onRetry={() => loadEstimate().catch(() => {
          setLoadError(true);
          setLoading(false);
        })} />
      </Page>
    );
  }
  if (notFound || !data) {
    return (
      <Page website={websiteMode}>
        <NotFoundCard
          token={token}
          extensionEligible={extensionEligible && !readOnlyPreview}
          expiresAt={expiredInfo?.expiresAt || null}
          sentAt={expiredInfo?.sentAt || null}
          extensionSelfServe={expiredInfo?.extensionSelfServe === true}
          onExtended={() => {
            // Refresh semantics, NOT a first load: the initial 404 never
            // marked the view counted, so a bare loadEstimate() would flip
            // loading=true — swapping this card for the skeleton, stranding
            // the skeleton forever on a network rejection, and losing the
            // "You're all set" state on a 5xx. As a refresh the card stays
            // up until /data actually 200s (then the live estimate renders
            // in place); on failure nothing changes and the card—with its
            // success copy and retry button—survives. The server counts the
            // revived estimate's open as a real view: countView keeps the
            // refresh UI but omits ?refresh=1, so the returning-visitor
            // projection sees this sitting (GH codex P2 on #3708).
            initialViewCountedRef.current = true;
            loadEstimate({ countView: true }).catch(() => {});
          }}
        />
      </Page>
    );
  }

  // Headless document capture (?mode=pdf): the loaded data renders as the
  // print document — no shell, no configurator, no side effects. Mirrors
  // ReportViewPage's mode==='pdf' branch. SERVER-AFFIRMED: documentRender
  // only exists on the payload while GATE_ESTIMATE_DOC_PDF is on, so the
  // kill switch also kills this mode (fail-closed — a bare ?mode=pdf with
  // the gate off falls through to the normal page rather than rendering an
  // official-looking document with no pricing).
  if ((pdfDocumentMode || staffPrintRequested) && data.documentRender === true) {
    return (
      <>
        {staffPrintRequested ? (
          <div className="waves-field-no-print" style={{ maxWidth: 816, margin: '16px auto 0', padding: '0 16px', textAlign: 'right' }}>
            <button type="button" onClick={restoreStaffPrintPreview} style={{ minHeight: 44, padding: '10px 16px', fontSize: 16 }}>
              Return to preview
            </button>
          </div>
        ) : null}
        <EstimateProposalDocument data={data} token={token} />
      </>
    );
  }

  const { estimate, pricing, cta } = data;
  // The owner's "no visit needed" sentence for the Waves AI card: the words the server sent (/data `noVisitLine`), or ''.
  const noVisitLine = typeof data.noVisitLine === 'string' ? data.noVisitLine.trim() : '';
  const canAccept = cta?.canAccept === true;
  // Review-before-booking (e.g. priced termite trenching) is NOT terminal: the
  // price + Ask-Waves stay visible and only self-booking is gated. A genuine
  // terminal state (accepted/declined/expired/quote_required) always wins.
  const reviewBeforeBooking = cta?.reviewBeforeBooking === true && !cta?.terminalState;
  const showAskBar = !['accepted', 'declined', 'expired'].includes(cta?.terminalState);
  // Commercial identity for COPY selection — resolved here (before the copy
  // packs) rather than reusing isCommercialEstimate below, which doesn't
  // exist yet at this point in the render. Under the server's commercial
  // glass release, commercial estimates read the commercial pack instead of
  // inheriting residential guarantee claims; gate off → exactly today's
  // category resolution.
  // Authored proposal present in the payload — /data ships `proposal` only
  // for authored (enabled) proposals under the commercial glass gate. Part
  // of the commercial identity below because a HIGHER-priority quote reason
  // (manager approval, quote-required line) outranks commercial_proposal in
  // resolveEstimateQuoteRequirement, zeroing all three cta predicates while
  // the authored proposal still renders — the surrounding hero/Ask copy
  // must not fall back to residential guarantee claims beside it (codex
  // #3281 r5; same payload-flag rule as the ProposalDetailCard render).
  const authoredProposalOnPage = data?.proposal?.enabled === true;
  // cta.commercialOneTimePriced = scoped one-time rows priced for a commercial
  // property (GATE_COMMERCIAL_ONETIME_SCOPED). Copy identity ONLY — it is
  // deliberately absent from isCommercialEstimate/billsMonthly below, which
  // carry the approval-only recurring-commercial billing semantics (codex
  // #3594 r2 P1). Its rows are never all-pest-recurring, so it always lands
  // on the terms-neutral commercial pack.
  const copyCommercial = commercialGlassActive()
    && (cta?.commercialProposal === true
      || cta?.commercialAutoPriced === true
      || cta?.commercialOneTimePriced === true
      || cta?.quoteRequiredReason === 'commercial_proposal'
      || authoredProposalOnPage);
  // Truth scope WITHIN the commercial identity (codex #3281 r3): the
  // commercial pack's hero/chips promise interior treatment, tenant
  // re-service, and no-contract terms — claims that only hold for a
  // recurring commercial-PEST plan with no authored terms. Authored
  // proposals key on the server's truth-scope classification plus
  // terms-govern rule (the SAME condition the SSR card and the PDF
  // document apply); auto-priced commercial keys on its actual service
  // rows — every row must classify as pest work (commercial identity is
  // already established, so plain pest rows qualify; any lawn/tree/
  // mosquito/termite/rodent row demotes). Everything else reads the
  // terms-neutral commercial pack, which makes no claims at all.
  const commercialRowSlugs = services.map((s) => glassServiceSlug(s?.key || s?.name));
  const copyCommercialPest = copyCommercial && (
    authoredProposalOnPage
      // Structured commercialTerms are authored terms too — the page copy
      // must demote to the terms-neutral pack beside them exactly like it
      // does beside free-text terms (codex #3297 r2; shared predicate with
      // the card/document/SSR renderers).
      ? (data.proposal.pestRecurringOnly === true && !proposalHasAuthoredTerms(data.proposal))
      : (commercialRowSlugs.length > 0
        && commercialRowSlugs.every((slug) => slug === 'commercial_pest' || slug === 'pest_control'))
  );
  const serviceCategory = copyCommercial
    ? (copyCommercialPest ? 'commercial' : 'commercial_neutral')
    : estimate?.serviceCategory || (services.length > 1 ? 'bundle' : services[0]?.key) || 'pest_control';
  const isRegulatedCertificateSurface = estimateHasRegulatedCertificateSurface(
    serviceCategory,
    services,
    pricing?.oneTimeBreakdown?.items || [],
    estimate?.regulatedCertificateSurface === true,
  );
  const copy = estimateCopyFor(serviceCategory);
  // Glass copy pack — null unless glass is active; every service category
  // has a pack now (unknown categories fall back to the property-generic
  // bundle pack), and every use below still falls back to the standard copy
  // when glass is off. `glassContent` alone gates the service-agnostic swaps.
  const glassContent = glassCopyActive();
  // One-time-only estimates overlay a terms-neutral hero on the category
  // pack — the packs' recurring promises (unlimited callbacks, money-back
  // guarantee) don't apply to a one-visit quote (owner 2026-07-23).
  // Review-gated quotes get the confirm-with-you variant instead of
  // "approve online and pick a day" (codex P2 r3).
  const serviceSpecificOneTimeHero = new Set([
    'termite_trenching', 'pre_slab_termiticide', 'bora_care',
    'wdo_inspection', 'termite_foam', 'trap_only',
  ]).has(serviceCategory);
  // The claims this page may make, from the server's two decisions:
  // 'none' (noGuaranteeClaims — termite work, or a service it can't
  // classify, anywhere on the estimate), 'satisfaction'
  // (noEstimateWideGuarantee — a rodent or commercial service) or 'all'.
  // Every copy surface reads it; under 'none' the one-time hero drops
  // "satisfaction guaranteed" too.
  const pageGuaranteeScope = guaranteeScope(estimate || {});
  const categoryGlassPack = estimate.isOneTimeOnly === true
    ? glassOneTimeHeroOverlay(glassEstimateCopyFor(serviceCategory), {
      reviewBeforeBooking,
      preserveServiceHero: serviceSpecificOneTimeHero,
      noGuarantee: pageGuaranteeScope === 'none',
    })
    : glassEstimateCopyFor(serviceCategory);
  // One-time-only service copy (server contract pricing.oneTimeServiceCopy —
  // roach cleanout, flea, wasp, bed bug, …): its hero names the service
  // actually quoted, replacing the category hero ("your service quote is
  // ready" / "One visit, priced from…") that misdescribed a multi-visit
  // program. Same pack the server-rendered hero reads.
  const oneTimeServiceCopy = estimate.isOneTimeOnly === true && pricing.oneTimeServiceCopy?.hero
    ? pricing.oneTimeServiceCopy
    : null;
  // Applied with or without the category glass pack — the server-rendered
  // page applies the service hero unconditionally (codex #3823 deferred P2).
  const heroGlassPack = glassPackWithOneTimeHero(categoryGlassPack, oneTimeServiceCopy, { reviewBeforeBooking });
  // Apply the estimate-wide rule last: an authored proposal can add termite
  // work while stale engine pricing still supplies a guaranteed one-time
  // service hero, and that overlay must not restore the removed claim.
  const glassPack = glassPackWithoutGuarantee(heroGlassPack, pageGuaranteeScope);
  // Personalization tokens (owner 2026-07-06): {city} from the service
  // address, {date} from the first open slot (SlotPicker reports it up via
  // onFirstSlotDate; 'tomorrow' until it loads). {first} stays Header's job.
  const estimateCity = (() => {
    const m = /,\s*([^,]+),\s*FL\b/i.exec(String(estimate.address || ''));
    return m ? m[1].trim() : null;
  })();
  const soonestSlotLabel = firstSlotDate
    ? new Date(`${firstSlotDate}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })
    : null;
  // Until a REAL first slot is known (still loading, request failed, or no
  // openings), the "as soon as {date}" clause is dropped rather than guessed
  // — a "tomorrow" placeholder can contradict the slot picker below (codex
  // P2, PR #2439). The residual-token replace guards any future pack string
  // that uses {date} outside that phrase. {city} gets the same treatment:
  // when the address doesn't parse, strip the clause position-safely — a
  // literal 'your city' substitution rendered "your pest-free your city
  // plan is ready!".
  const fillGlassTokens = (str) => {
    if (!str) return str;
    const withCity = estimateCity
      ? String(str).replace(/\{city\}/g, estimateCity)
      : String(str)
        .replace(/\s+in \{city\}/gi, '')
        .replace(/\{city\}\s+home/gi, 'home')
        .replace(/\s*\{city\}\s*/g, ' ')
        .replace(/ {2,}/g, ' ');
    return soonestSlotLabel
      ? withCity.replace(/\{date\}/g, soonestSlotLabel)
      : withCity.replace(/\s*as soon as \{date\}/gi, '').replace(/\{date\}/g, 'soon');
  };
  const headline = fillGlassTokens(glassPack?.heroH1) || UNIVERSAL_HEADLINE;
  // The server's intelligence.title/body outrank the static copy fallbacks in
  // WaveGuardIntelligenceCard, so the glass headline has to be applied to the
  // intelligence payload itself — metrics/signals/satellite stay untouched.
  // The same one-time pack outranks the glass hero pack for the Waves AI
  // card (where it carries AI copy) and the Ask Waves chips, so the card
  // describes the service actually quoted instead of the generic pest plan.
  const intelligenceDisplay = isRegulatedCertificateSurface
    ? null
    : oneTimeServiceCopy?.aiTitle && estimate.intelligence
    ? { ...estimate.intelligence, title: oneTimeServiceCopy.aiTitle, body: oneTimeServiceCopy.aiBody }
    : glassPack?.aiTitle && estimate.intelligence
    ? { ...estimate.intelligence, title: fillGlassTokens(glassPack.aiTitle), body: glassPack.aiBody }
    : estimate.intelligence;
  const askChips = oneTimeServiceCopy?.askChips?.length
    ? oneTimeServiceCopy.askChips
    : (glassPack?.askChips || pricing.askChips);
  const headerContactProps = {
    customerFirstName: estimate.customerFirstName,
    customerName: estimate.customerName,
    customerEmail: estimate.customerEmail,
    customerPhone: estimate.customerPhone,
    address: estimate.address,
    createdAt: estimate.createdAt,
    expiresAt: estimate.expiresAt,
    slug: estimate.slug,
  };
  const renderFlags = pricing?.renderFlags || {};
  // A refused plan quote (staleQuoteNote) books nothing: the picker, the pick-a-time prompts, the sticky
  // booking bar and every "book" button read this one condition, so the banner's portal link is the
  // only way forward (codex pre-push P1).
  const canShowSlotPicker = acceptance.mode === 'standard_slot_pick' && !staleQuoteNote;
  const canShowFirstVisitSlotPicker = canShowSlotPicker || (
    acceptance.mode === 'multi_hour_office_schedule'
    && serviceMode !== 'one_time'
    && Array.isArray(services)
    && services.length > 1
    && !staleQuoteNote
  );
  // Resolve the tier label unconditionally; whether the badge actually renders
  // is decided by per-section eligibility (server-authoritative
  // section.waveGuardTierEligible — true iff the section covers >=1 WaveGuard
  // service), so an excluded section (palm/rodent) never shows it even alongside
  // an eligible service, and an eligible single service / bundle always can.
  const waveGuardTier = pricing.combinedRecurring?.waveGuardTierLabel || pricing.waveGuardTier || null;
  // Current-member estimates: per-service applied member savings from the
  // frozen membership snapshot (margin caps included). Keyed by the same
  // service keys the sections use, so each section's price block can
  // corroborate — and label — its own member discount (owner 2026-08-04:
  // member savings show in the price itself, not a separate green card).
  const memberSavingsByServiceKey = (() => {
    const membership = estimate.membership;
    if (!membership || membership.isExistingCustomer !== true) return null;
    const map = {};
    for (const row of (Array.isArray(membership.newServices) ? membership.newServices : [])) {
      if (row?.key && Number(row.perApplicationSavings) > 0) map[row.key] = Number(row.perApplicationSavings);
    }
    return Object.keys(map).length ? map : null;
  })();
  // The whole-plan tier badge and combined summary show the tier only if any
  // section in the bundle is eligible, so an excluded-only bundle (e.g.
  // palm + rodent) stays badge-free.
  const combinedTierEligible = services.some((s) => s?.waveGuardTierEligible === true);
  // Combined card total reflects EVERY service's chosen cadence: when a combo
  // matches the per-section selections, use its authoritative total; otherwise
  // fall back to the pest-cadence entry (single-cadence / legacy bundles).
  const combinedBaseFrequency = selectedCombinedFrequency(pricing, selectedFrequency);
  const combinedFrequency = selectedCombo
    ? {
      ...combinedBaseFrequency,
      monthly: selectedCombo.monthly,
      annual: selectedCombo.annual,
      perServiceTreatments: selectedCombo.perServiceTreatments ?? combinedBaseFrequency?.perServiceTreatments,
      sameDayTreatmentTotal: selectedCombo.sameDayTreatmentTotal ?? combinedBaseFrequency?.sameDayTreatmentTotal,
    }
    : combinedBaseFrequency;
  // Per-tier prepay override (codex r10 P1): mosquito ladder entries carry
  // their own annualPrepayEligible (seasonal9 can't prepay; monthly12 can) —
  // the estimate-level flag only reflects the stored default row. The server
  // enforces the same per-tier rule at accept and /deposit-intent.
  // The mosquito tier can arrive on the top-level frequency (solo mosquito —
  // stamped per tier) OR as a bundle combo axis (codex r14 P1). The matched
  // combo's server-stamped flag is authoritative when present (codex r18 P1:
  // it can RESTORE prepay for a monthly12 axis on a seasonal-default
  // estimate, which the estimate-level flag alone cannot); a seasonal axis
  // without a stamped combo still disables prepay.
  const annualPrepayEligibleEffective = (() => {
    if (multiHourManualScheduleAccept && pricing.annualPrepayEligible !== true) return false;
    if (selectedCombo && typeof selectedCombo.annualPrepayEligible === 'boolean') {
      return selectedCombo.annualPrepayEligible;
    }
    if (cadencesRequestSeasonal(serviceCadences)) return false;
    if (typeof combinedFrequency?.annualPrepayEligible === 'boolean') {
      return combinedFrequency.annualPrepayEligible;
    }
    return pricing.annualPrepayEligible === true;
  })();
  // The WaveGuard setup fee's waiver disclosure follows the SELECTED tier,
  // not the stored default (codex r11 P1): a monthly-default estimate
  // switched to seasonal9 must not promise "waived when you pay the year"
  // (prepay is rejected for it), and a seasonal-default estimate switched to
  // monthly12 earns the waiver its stored flag doesn't carry. Other fees
  // (roach knockdown) keep their server-stated flag.
  const tierAwareFee = (fee) => (fee && fee.service === 'waveguard_setup'
    ? { ...fee, waivedWithPrepay: annualPrepayEligibleEffective }
    : fee);
  const setupFeeEffective = tierAwareFee(pricing.setupFee || null);
  // Up-front rows beyond the WaveGuard setup (codex #3591 r33 P1): the
  // frozen rodent bait-station setup is invoiced beside the first
  // application by BOTH accept paths, so the payment choice previews it.
  const rodentSetupInvoiceRows = [
    ...(Number(pricing?.rodentBaitSetupFee?.amount) > 0
      ? [{ label: pricing.rodentBaitSetupFee.label || 'Bait Station Setup', amount: Number(pricing.rodentBaitSetupFee.amount) }]
      : []),
    // The mosquito misting installation (misting PR 2a) is invoiced up front beside the first application on the standard,
    // invoice-mode and annual-prepay invoices, never prepay-waived: PPB previews it as its own row, labeled by the tier.
    ...(Number(pricing?.mistingInstallFee?.amount) > 0
      ? [{ label: pricing.mistingInstallFee.label || 'Mosquito Misting System Installation', amount: Number(pricing.mistingInstallFee.amount) }]
      : []),
    // Lethal Bronzing UF lab test pass-through (GATE_PALM_PRICING_V2) is invoiced up front on standard, invoice-mode, and annual-prepay invoices.
    ...(Number(pricing?.palmLabTestFee?.amount) > 0
      ? [{ label: pricing.palmLabTestFee.label || 'UF Lethal Bronzing Lab Test', amount: Number(pricing.palmLabTestFee.amount) }]
      : []),
  ];
  // The after-visit card promise the capture surfaces render (GitHub Codex #5481
  // r3): the server's best-case promise (/data afterVisitConsent + version) AND
  // an invoice shape that is actually deferred to the first visit — a setup-only
  // invoice goes out as a pay link at accept, so the "billed after your first
  // visit" text must not render for it. The accept re-checks all of it.
  const afterVisitInvoiceShape = standardInvoiceShape({
    setupFee: setupFeeEffective,
    extraInvoiceRows: rodentSetupInvoiceRows,
    selectedFrequency: combinedFrequency,
  });
  // GATE_PAF_SETUP_FEE: this selection is the setup-only (monthly-tier) shape
  // on the card rail — the accept stamps the setup fee on the first visit and
  // bills it with that visit, so the capture copy and consent text say so.
  // One selection key for every per-selection answer (setup fee, timing).
  const afterVisitSelectionKey = `${paymentPreference || ''}|${selectedFrequency || ''}|${JSON.stringify(serviceCadences || null)}`;
  afterVisitSelectionKeyRef.current = afterVisitSelectionKey;
  setupFeeSelectionKeyRef.current = afterVisitSelectionKey;
  const setupFeeServerAnswer = setupFeePromiseOverride?.key === afterVisitSelectionKey ? setupFeePromiseOverride.value : null;
  // Every surface that renders the setup-fee promise reads THIS, so the copy,
  // the payment options and the attestation always agree.
  const setupFeePromiseEnabled = setupFeeServerAnswer ?? !!effectiveRecurringCardPolicy?.setupFeeAfterFirstVisit;
  // GATE_PAF_PREPAY: the in-lane annual prepay is charged after the first
  // visit (server implies prepayInLane). Absent = today's charge-at-confirm copy.
  const prepayAfterVisit = !!effectiveRecurringCardPolicy?.prepayAfterFirstVisit;
  prepayAfterVisitRenderedRef.current = prepayAfterVisit;
  const setupFeeAfterVisitCopy = paymentPreference !== 'prepay_annual' && setupFeeBilledWithFirstVisit({
    enabled: setupFeePromiseEnabled,
    serviceMode,
    invoiceMode: !!estimate.billByInvoice,
    siteConfirmationHold: !!estimate.siteConfirmationHold,
    setupFee: setupFeeEffective,
    extraInvoiceRows: rodentSetupInvoiceRows,
    selectedFrequency: combinedFrequency,
  });
  setupFeeAfterVisitShownRef.current = !!setupFeeAfterVisitCopy;
  // The ONE payment-timing answer every surface below renders from.
  const paymentTiming = resolvePaymentTiming({
    policy: effectiveRecurringCardPolicy,
    paymentPreference,
    serviceMode,
    // A setup fee stamped on the first visit (GATE_PAF_SETUP_FEE) leaves
    // nothing to bill at confirm: the setup-only shape is not "at confirm".
    invoiceShape: setupFeeAfterVisitCopy ? { ...afterVisitInvoiceShape, setupOnly: false } : afterVisitInvoiceShape,
    selectionKey: afterVisitSelectionKey,
    timingAnswer,
  });
  const captureTiming = { ...captureTimingProps(paymentTiming), afterVisitSetup: !!setupFeeAfterVisitCopy };
  // The setup-fee capture renders the after_visit_card text too.
  const afterVisitRendered = captureTiming.afterVisit || captureTiming.afterVisitSetup;
  afterVisitTimingShownRef.current = paymentTiming?.attestTiming === true;
  afterVisitRenderedRef.current = {
    afterVisit: afterVisitRendered,
    // The version of the text THIS BUNDLE renders (AFTER_VISIT_CARD_CONSENT_TEXT
    // ships with it), never the server's: an older tab must not attest newer
    // copy it never showed (GitHub Codex #5481 r6 audit).
    version: AFTER_VISIT_CONSENT_VERSION,
  };
  // A recurring section that isn't a combo axis (e.g. mosquito when only
  // lawn/tree are independently selectable) mirrors the pest cadence and is
  // locked from direct change — its slider would otherwise let the customer
  // pick a cadence that accept ignores (not in serviceCadences/the combo).
  const isLockedMirrorSection = (section) => (
    comboModeActive && section?.isRecurring && section.key !== 'pest_control' && !comboAxisKeys.has(section.key)
  );
  // Render gate for the glass sticky book bar. The bar displays NO price
  // (owner 2026-07-10) — this only decides whether the selection is PRICED:
  // quote-required and ranged (low-confidence commercial) selections keep
  // the bar hidden, everything else keeps its approve CTA. Multi-service
  // plans gate off the combined frequency's priced-ness WITHOUT computing a
  // displayable total (owner 2026-07-11: no combined totals anywhere;
  // codex 2639 r1: hiding the bar itself for multi-service was a bug).
  const stickyBarPriced = (() => {
    const src = services.length > 1 ? combinedFrequency : currentFrequency;
    if (!src || src.quoteRequired === true || src.monthly == null) return false;
    if (Number(src.lowConfidenceRangePct) > 0) return false;
    return true;
  })();
  const quoteRequiredReason = cta?.quoteRequiredReason || pricing?.quoteRequiredReason || pricing?.quoteRequiredItems?.[0]?.reason || '';
  const isCommercialProposal = cta?.commercialProposal === true || quoteRequiredReason === 'commercial_proposal';
  // Commercial identity for pricing display: formal proposals OR auto-priced
  // commercial estimates (cta.commercialAutoPriced) — the bundle card keeps
  // the monthly contract price for both, mirroring the SSR fork (codex #3128
  // r5: commercialProposal alone covered only quote-required proposals).
  const isCommercialEstimate = isCommercialProposal || cta?.commercialAutoPriced === true;
  // The second monthly-billed identity (codex #3128 r6): a current monthly
  // member keeps membership billing at accept, so their bundle's combined
  // total is the real charge — suppressing it would replace a true monthly
  // amount with a per-application headline the account never bills. Resolved
  // server-side from the live customer lane (the same predicate that strips
  // billedPerApplication flags); absent → false → today's behavior.
  const billsMonthly = isCommercialEstimate || cta?.monthlyBilled === true;
  const proposalPdfEmailed = cta?.proposalPdfEmailed === true;
  // Monthly average (owner 2026-10-20): the monthly average beside
  // the per-application prices, for an open, recurring, per-application plan: not commercial, not billed monthly,
  // not the annual-prepay choice, not a one-time pick. pageMonthlyAverage
  // returns null whenever the per-service averages cannot be made to add up to
  // the plan's own monthly, and the page then shows nothing new.
  const monthlyAverage = resolvePageMonthlyAverage({
    serviceMode, estimate, billsMonthly, isCommercialEstimate, cta, paymentPreference,
    services, selected, selectedCombo, combinedFrequency, pricing, renderFlags,
  }, manualDiscountMonthlyAmount);
  // Application months: computed once, whenever the monthly average applies. When the plan
  // shape is covered, the summary card carries the per-application prices and month
  // amounts, so the cards above drop their per-service "$X a month" slices (codex #6399 r2).
  const applicationMonths = monthlyAverage ? applicationMonthsBreakdown(monthlyAverage.model) : null;
  // First-visit line under the price: the inputs are the ones the "Reserve your spot" box
  // gets below, so the line and that box's "Invoice total" are one figure. The monthly
  // average is the proof the helper asks for: its model exists only when the card price
  // adds up to the plan's own monthly, and a plan credit shows as `credit`. One service
  // only: the setup fee is never charged on a bundle.
  const averageModel = monthlyAverage?.model || null;
  // Credits the accept takes off the first invoice, which the box does not show: the booking
  // deposit, a promo or referral code on this estimate (served, or entered in this session),
  // a plan credit on the selected cadence and a pest service the customer turned off. The
  // last two are read directly, not through the average: its rounding band would let a very
  // small credit pass.
  // Known limit: deposit collection is retired, so `required` is always false now, yet the
  // accept still credits a deposit paid before that. /data carries no ledger balance, so the
  // page cannot see one (the "Reserve your spot" box has the same blind spot). No open
  // estimate held such a deposit on 2026-11-21. If deposits return, send the balance in
  // /data and add it here.
  const serviceTurnedOff = services.filter((section) => section?.isRecurring).some((section) => {
    const chosen = selectedAddOns[section.key];
    return (selectedFrequencyForSection(section, selected)?.addOns || [])
      .some((addOn) => (chosen ? !chosen.has(addOn.key) : addOn.preChecked === false));
  });
  const firstBillCreditApplies = data?.depositPolicy?.required === true
    || !!data?.promoCode?.applied
    || codeAppliedHere
    || serviceTurnedOff
    || !!(pricing?.firstVisitDiscount && Number(pricing.firstVisitDiscount.amount) > 0)
    || selectedPlanCreditDeclared({ services, selected, selectedCombo, combinedFrequency, pricing });
  const firstVisitLine = invoiceOnlyAccept ? null : firstVisitTotalPreview({
    serviceMode,
    paymentPreference,
    invoiceMode: !!estimate.billByInvoice,
    siteConfirmationHold: !!estimate.siteConfirmationHold,
    setupFee: setupFeeEffective,
    extraInvoiceRows: rodentSetupInvoiceRows,
    selectedFrequency: combinedFrequency,
    oneTimeExtrasTotal: oneTimeExtrasForPaymentNote(pricing, estimate, serviceMode),
    firstVisitFees: pricing.firstVisitFees,
    creditApplies: firstBillCreditApplies,
    cardPerApplicationTotal: averageModel && !averageModel.credit && averageModel.services.length === 1
      ? averageModel.services[0].perApplication
      : null,
  });
  // "What you pay" under the price (owner 2026-11-23): the server's own figures (/data whatYouPay), printed as
  // given while the customer is on the selection the server priced. Hidden for the same reasons the first-visit
  // line hides: a one-time pick, the annual prepay choice (the Reserve your spot box owns it), and a credit, code
  // or deposit the server cannot see per selection.
  const whatYouPay = invoiceOnlyAccept || serviceMode !== 'recurring' || paymentPreference === 'prepay_annual' || firstBillCreditApplies
    ? null
    : whatYouPayForSelection(data?.whatYouPay, { frequency: selectedFrequency, serviceCadences });
  const walkthroughState = walkthroughPageState(data, services, serviceMode, intelligenceDisplay);

  // Service/price cards — shared by the live configurator (below) and the
  // read-only recap on an accepted estimate, so reopening an accepted link
  // still shows the services + pricing the customer booked (legacy parity).
  // `readOnly` disables every selector (incl. the add-on toggles) and drops
  // booking-only extras (one-time add-on pickers).
  // `modeOverride` pins the recap to the mode actually accepted — the live
  // `serviceMode` can derive 'recurring' for a one-time acceptance on a mixed
  // estimate, so the accepted recap passes `acceptedServiceMode`.
  const renderQuoteDetailCards = (readOnly = false, modeOverride = null) => {
    const cardsDisabled = readOnly || ctaPhase === 'submitting';
    const mode = modeOverride || serviceMode;
    // Tier-aware waiver disclosure — see tierAwareFee at component scope.
    const feeList = (pricing.firstVisitFees && pricing.firstVisitFees.length > 0
      ? pricing.firstVisitFees
      : (pricing.setupFee ? [pricing.setupFee] : [])).map(tierAwareFee);
    // Service keys whose one-time fee is waived with annual prepay (the
    // WaveGuard setup fee) — the breakdown card marks these rows with an
    // asterisk + waiver note when they render inside the one-time list.
    const prepayWaivedServices = feeList
      .filter((fee) => fee?.waivedWithPrepay === true)
      .map((fee) => fee.service);
    // Guide row for one-time lawn lines, under the one-time breakdown card.
    // `lawnSectionCarriesRow` = a recurring lawn_care section is rendered
    // (recurring mode) and already shows its own row — skip so the page never
    // offers the same guide twice. The staff draft preview mirrors the row
    // inert, same as the section rows.
    const oneTimeLawnGuideRequest = (skipLawn) => (
      renderFlags.showServiceDetailsRequest && !readOnly
        ? { token, disabled: cardsDisabled, preview: readOnlyPreview, skipLawn: Boolean(skipLawn && services.some((s) => s?.isRecurring && s.key === 'lawn_care')) }
        : null
    );
    // Charges that sit beside the plan and never enter the monthly average
    // (monthly average): a setup / first-visit fee, or an ADDITIVE
    // one-time breakdown row (a flea treatment). When the estimate offers a
    // one-time option, the breakdown rows are the either/or alternative to the
    // plan, not an extra charge, so they do not count.
    const hasOneTimeBesidePlan = oneTimeBesidePlan({ feeList, estimate, pricing });
    if (mode === 'recurring') {
      return (
        <>
          <BundleTopSummary monthlyAverage={monthlyAverage} services={services} hasOneTime={hasOneTimeBesidePlan} />
          <div>
          {services.map((section) => {
            // section.setupFee is strictly the WaveGuard membership row, but
            // feeList can carry a Cockroach Treatment fee with NO WaveGuard
            // beside it (existing customer: prepay-ineligible, membership fee
            // waived outright). The roach fee renders on its own evidence —
            // gating it on the unrelated WaveGuard fee left the configured
            // charge, name, and treatment count invisible whenever the
            // membership fee was suppressed (codex #3078 r3).
            const setupFees = renderFlags.showWaveGuardSetupFee
              && (section.setupFee || feeList.some((fee) => fee?.service === 'pest_initial_roach'))
              ? feeList
              : [];
            const afterPrice = services.length === 1 ? (
              <>
                {setupFees.map((fee, i) => <SetupFeeCard key={`${fee.label || 'fee'}-${i}`} fee={fee} waiverBulletCovered={section.isPest === true} />)}
                {!estimate.showOneTimeOption ? (
                  <OneTimeBreakdownCard
                    breakdown={pricing.oneTimeBreakdown}
                    guaranteeScope={pageGuaranteeScope}
                    // Only exclude fees that actually render their own
                    // SetupFeeCard — a glass-suppressed card must stay in
                    // this list or the one-time total understates itself
                    // and stops reconciling with the surcharge line.
                    excludeServices={setupFees
                      .filter((fee) => !(glassContent && fee.waivedWithPrepay && section.isPest === true))
                      .map((fee) => fee.service)}
                    prepayWaivedServices={prepayWaivedServices}
                    serviceDetailsRequest={oneTimeLawnGuideRequest(true)}
                  />
                ) : null}
              </>
            ) : null;
            return (
              <ServiceSection
                key={section.key}
                section={section}
                servicesLength={services.length}
                billsMonthly={billsMonthly}
                monthlyAverageLine={applicationMonths ? null : sectionAverageLine(monthlyAverage, section.key)}
                monthlyAverageContext={singleServiceAverageContext(monthlyAverage, hasOneTimeBesidePlan)}
                glassSetupBulletEligible={setupFees.some((fee) => fee?.waivedWithPrepay === true)}
                ctaSlotMeta={glassContent ? selectedSlotMeta : null}
                onPickTime={promptPickTime}
                selectedFrequencyKey={selected[section.key]}
                selectedAddOns={selectedAddOns[section.key] || new Set()}
                onFrequencyChange={handleFrequencyChange}
                onAddOnToggle={onToggleAddOn}
                onSelectBondTerm={onSelectBondTerm}
                bondBusy={bondBusy}
                onToggleInteriorService={onToggleInteriorService}
                interiorBusy={interiorBusy}
                lawnCalendar={serviceMode === 'recurring' ? data?.lawnCalendar || null : null} walkthroughPhotos={walkthroughState.bySectionKey[section.key]}
                onMeasurementChallenge={data?.measurementReviewEnabled && !readOnlyPreview
                  ? (basis) => setMeasurementReviewBasis(basis || {})
                  : null}
                disabled={cardsDisabled || isLockedMirrorSection(section)}
                frozen={restartQuote}
                renderFlags={renderFlags}
                waveGuardTier={waveGuardTier}
                waveGuardDiscountPct={Number(pricing.combinedRecurring?.waveGuardDiscountPct) || null}
                memberPerApplicationSavings={memberSavingsByServiceKey?.[section.key] ?? null}
                // Multi-service plans embed each service's one-time work in
                // its own box; single-service keeps the afterPrice breakdown.
                oneTimeEmbed={services.length > 1 ? section.oneTimeContribution : null}
                // Details-packet request buttons (GATE_SERVICE_DETAILS_PDF
                // kill switch, on by default). The staff draft preview shows
                // the row for customer-view parity but in an inert `preview`
                // state (no real sends, no draft PDF); the read-only accepted
                // recap still omits it entirely.
                serviceDetailsRequest={renderFlags.showServiceDetailsRequest && section.isRecurring && !readOnly
                  ? { token, customerEmail: estimate.customerEmail, customerPhone: estimate.customerPhone, disabled: cardsDisabled, preview: readOnlyPreview }
                  : null}
                // Buy-vs-rent options sheet link (GATE_TERMITE_COMPARISON_SHEET,
                // dark). RAW key on purpose, like the details row above —
                // commercial termite (commercial_termite_bait) has no rental
                // option and must not link. Unsplit bundles carry the real
                // services in memberKeys, so a bundled termite program still
                // links from its bundle card (codex P2).
                termiteComparison={renderFlags.showTermiteComparison && !readOnly
                  && (section.key === 'termite_bait'
                    || (Array.isArray(section.memberKeys) && section.memberKeys.includes('termite_bait')))
                  ? { token, preview: readOnlyPreview }
                  : null}
                // Service opt-out. Server-stamped `removable` is the single
                // source of eligibility — the same resolver the PUT uses, so
                // the control can never offer what the write refuses. Never on
                // the read-only accepted recap (an accepted plan's price is
                // frozen), and never while the cards are locked mid-submit.
                serviceOptOut={section.removable === true && !readOnly && !cardsDisabled && !restartQuote
                  && !(tiered && section.key === tierCompanionKey)
                  ? {
                    phase: optOut.sectionKey === section.key ? optOut.phase : 'idle',
                    quote: optOut.sectionKey === section.key ? optOut.quote : null,
                    onPreview: () => onPreviewRemoveService(section.key),
                    onConfirm: () => commitOptOut(
                      section.key,
                      false,
                      optOut.sectionKey === section.key ? optOut.quote?.previewBasis || null : null,
                    ),
                    onCancel: cancelRemoveService,
                  }
                  : null}
                afterPrice={afterPrice}
                showGetServiceCta={!readOnly && canShowSlotPicker && services.length === 1}
                guaranteeScope={pageGuaranteeScope}
                // Glass removes the customize section everywhere — including
                // this accepted read-only recap (owner directive; the booked
                // add-ons still price into the totals shown).
                showAddOns={readOnly && !glassContent}
              />
            );
          })}
          </div>

          {/* Services this customer removed, with the way back. Sits directly
              under the remaining service boxes so the reversal is where the
              removal happened. */}
          {/* restoreBlocked / restoreBlockedKeys: the server still ships removedKeys (they suppress
              the mirror add-service offer above) but the write refuses
              restores — an itemized proposal, a standing tier selection, or
              an annual termite plan whose priced baseline forbids removal —
              so the "Add it back" control must not render. */}
          {!readOnly && !restartQuote && data?.serviceOptOut?.restoreBlocked !== true
            && (data?.serviceOptOut?.removedKeys || []).some((key) =>
              !(data?.serviceOptOut?.restoreBlockedKeys || []).includes(key)
              && !(tiered && key === tierCompanionKey)) ? (
            <div style={{ marginTop: 12 }}>
              {data.serviceOptOut.removedKeys.map((key, i) => {
                if ((data.serviceOptOut.restoreBlockedKeys || []).includes(key)) return null;
                // The picker owns the companion's add-back when tiers are offered.
                if (tiered && key === tierCompanionKey) return null;
                const label = data.serviceOptOut.removedLabels?.[i] || key;
                const active = optOut.sectionKey === key;
                // A line Waves parked at send time (GATE_ESTIMATE_LEAD_SERVICE_SEND)
                // reads as an offer, not as something the customer took off.
                const staffOffered = (data.serviceOptOut.staffOfferedKeys || []).includes(key);
                // Restore confirm panel — same two-step as a removal: the
                // dryRun's disclosures show the resulting terms BEFORE the
                // reprice is written, and the commit echoes previewBasis.
                if (active && (optOut.phase === 'preview' || optOut.phase === 'submitting') && optOut.quote) {
                  if (staffOffered) {
                    return (
                      <ServiceJoinConfirmPanel
                        key={key}
                        label={label}
                        quote={optOut.quote}
                        phase={optOut.phase}
                        onConfirm={() => commitOptOut(key, true, optOut.quote?.previewBasis || null)}
                        onCancel={cancelRemoveService}
                      />
                    );
                  }
                  return (
                    <div key={key} style={estimateInnerBox({ padding: '14px 16px' })}>
                      <div style={{ fontSize: 16, fontWeight: 700, color: ESTIMATE_TEXT, marginBottom: 8 }}>
                        Add {label} back?
                      </div>
                      {Number(optOut.quote.next?.onetimeTotal || 0)
                        !== Number(optOut.quote.previous?.onetimeTotal || 0) ? (
                          <div style={{ fontSize: 14, color: ESTIMATE_TEXT, lineHeight: 1.55 }}>
                            Your first visit becomes{' '}
                            <strong>${Number(optOut.quote.next?.onetimeTotal || 0).toFixed(2)}</strong>
                            {' '}(was ${Number(optOut.quote.previous?.onetimeTotal || 0).toFixed(2)}).
                          </div>
                        ) : null}
                      {(optOut.quote.disclosures || []).length ? (
                        <ul style={{ margin: '10px 0 0', paddingLeft: 18, fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.55 }}>
                          {optOut.quote.disclosures.map((d, j) => (
                            <li key={d.code ? `${d.code}-${j}` : j} style={{ marginBottom: 4 }}>{d.message}</li>
                          ))}
                        </ul>
                      ) : (
                        <div style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.55 }}>
                          {label} comes back at your original quoted terms.
                        </div>
                      )}
                      <div style={{ display: 'flex', gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          onClick={() => commitOptOut(key, true, optOut.quote?.previewBasis || null)}
                          disabled={optOut.phase === 'submitting'}
                          style={{
                            ...estimateCtaStyle,
                            padding: '10px 18px', fontSize: 14,
                            opacity: optOut.phase === 'submitting' ? 0.6 : 1,
                            cursor: optOut.phase === 'submitting' ? 'default' : 'pointer',
                          }}
                        >
                          {optOut.phase === 'submitting' ? 'Updating…' : `Yes, add ${label} back`}
                        </button>
                        <button
                          type="button"
                          onClick={cancelRemoveService}
                          disabled={optOut.phase === 'submitting'}
                          style={{
                            ...estimateSecondaryCtaStyle,
                            padding: '10px 18px', fontSize: 14,
                            cursor: optOut.phase === 'submitting' ? 'default' : 'pointer',
                          }}
                        >
                          Never mind
                        </button>
                      </div>
                    </div>
                  );
                }
                return (
                  <div
                    key={key}
                    style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      gap: 10, flexWrap: 'wrap', padding: '10px 14px',
                      fontSize: 14, color: ESTIMATE_BODY,
                    }}
                  >
                    <span>{staffOffered ? `Also available: ${label}` : `${label} removed`}</span>
                    <button
                      type="button"
                      onClick={() => onPreviewRestoreService(key)}
                      disabled={active && optOut.phase === 'previewing'}
                      style={{
                        background: 'none', border: 'none', padding: 0,
                        fontSize: 14, fontWeight: 600, color: ESTIMATE_TEXT,
                        textDecoration: 'underline', cursor: 'pointer',
                      }}
                    >
                      {active && optOut.phase === 'previewing'
                        ? 'Checking your new price…'
                        : staffOffered ? `See my price with ${label}` : 'Add it back'}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          {/* Existing services at the combined tier (owner 2026-08-10) —
              after the quoted boxes, before the plan-level summaries: the
              extension rides the same approve action as the plan itself. */}
          <ExistingPlanUpgradeCard
            membership={estimate.membership}
            waveGuardTier={waveGuardTier}
            readOnly={readOnly}
          />

          {/* No combined "Plan total" on customer estimates (owner rule
              2026-07-07, re-affirmed 2026-07-23) — the per-service boxes and
              the sticky book bar carry the plan's price. This renders ONLY
              to itemize a plan-wide credit (e.g. Referral Credit) and its
              net; creditless bundles render nothing here. When the server
              itemized the credit INTO the per-service sections (owner ruling
              2026-08-03: the discount shows within each section, per
              application), this card would restate the same credit — skip. */}
          {services.length > 1 && renderFlags.manualDiscountItemizedInSections !== true ? (
            <PlanTotalSummary
              combined={pricing.combinedRecurring}
              selectedFrequency={combinedFrequency}
              // Payload-level plan credit: gate/label evidence for selections
              // whose row-level discount fields are unavailable (combo overlays
              // keep only the base row's) — survives unless EVERY priced
              // frequency suppresses the credit.
              planDiscount={pricing.manualDiscount || null}
              // Sum of the per-service cards at their SELECTED cadence — these are
              // pre-credit (WaveGuard-net), so subtotal − net = the actual credit.
              // Mirrors each ServiceSection's frequency resolution.
              preCreditMonthly={services.reduce((sum, s) => {
                if (!s?.isRecurring) return sum;
                const freqs = Array.isArray(s.frequencies) ? s.frequencies : [];
                const cur = freqs.find((f) => f.key === selected[s.key]) || freqs[0] || null;
                const m = Number(cur?.monthly);
                return sum + (Number.isFinite(m) ? m : 0);
              }, 0)}
            />
          ) : null}

          {/* The standalone "Try us risk-free — money-back guarantee."
              line is fully retired (owner 2026-07-24, extending the 2026-07-23
              glass dedupe): the approve CTA's micro line is the one sanctioned
              plan-level guarantee claim. The non-glass fallback rendered dead
              code in prod (glass active for all categories) and contradicted
              the standing dedupe ruling. */}

          {(monthlyAverage?.model.showPlan) && mode === 'recurring' ? (
            <MonthlyAverageSummary
              model={monthlyAverage.model}
              hasOneTime={hasOneTimeBesidePlan}
              breakdown={applicationMonths}
            />
          ) : null}

          {!readOnly && canShowSlotPicker && services.length > 1 ? <GetServiceTodayCta showGuaranteeMicro slotMeta={glassContent ? selectedSlotMeta : null} onPickTime={promptPickTime} microText={glassCtaMicroForKeys(services.map((s) => s?.key || s?.label), { scope: pageGuaranteeScope })} /> : null}

          {services.length > 1 && renderFlags.showWaveGuardSetupFee ? (
            // Tier-aware fee state on the plan-level card too (codex r24 P2):
            // a combo selection that disables prepay must not keep promising
            // the waiver — or, under glass, suppress the fee card entirely.
            (pricing.firstVisitFees && pricing.firstVisitFees.length > 0
              ? pricing.firstVisitFees
              : (pricing.setupFee ? [pricing.setupFee] : [])
            ).map(tierAwareFee)
              // Multi-service plans embed the Cockroach Treatment row inside
              // the pest section's own one-time block (oneTimeEmbed above) —
              // rendering a plan-level card too showed the identical charge
              // and treatment count twice (codex #3078 r3). Skip it here only
              // when it genuinely renders embedded, so a payload whose
              // breakdown never classified the row keeps the plan-level card
              // instead of losing the fee entirely.
              .filter((fee) => !(fee?.service === 'pest_initial_roach'
                && services.some((s) => (s?.oneTimeContribution?.items || [])
                  .some((item) => item && item.service === 'pest_initial_roach'))))
              .map((fee, i) => <SetupFeeCard key={`${fee.label || 'fee'}-${i}`} fee={fee} waiverBulletCovered={services.some((s) => s?.isPest === true)} />)
          ) : null}

          {services.length > 1 && !estimate.showOneTimeOption ? (
            <OneTimeBreakdownCard
              breakdown={pricing.oneTimeBreakdown}
              guaranteeScope={pageGuaranteeScope}
              // Mirror of the single-service path: keep glass-suppressed
              // setup fees in the breakdown so the total stays honest.
              // Items embedded inside their own service box
              // (section.oneTimeContribution) are excluded — this card only
              // keeps one-time work that has no rendered service section,
              // and hides entirely when nothing is left.
              excludeServices={[
                // Tier-aware fees here too (codex r25 P2): the card above
                // renders from tierAwareFee, so the exclusion must judge the
                // SAME waivedWithPrepay or a non-prepay combo shows the
                // setup fee twice (card + breakdown row).
                ...(pricing.firstVisitFees || [])
                  .map(tierAwareFee)
                  .filter((fee) => !(glassContent && fee.waivedWithPrepay && services.some((s) => s?.isPest === true)))
                  .map((fee) => fee.service),
                // Identity keys, not bare service strings — embedded rows
                // without a `service` (label-normalized termite installs)
                // must still be excluded or they'd total twice. Mirror
                // SectionOneTimeBlock's quote-required filter: rows it
                // refuses to render never actually embed, so excluding them
                // here would make the required work vanish from the page
                // entirely instead of showing its "Quote Required" row.
                ...services.flatMap((s) => (s?.oneTimeContribution?.items || [])
                  .filter((item) => item && item.quoteRequired !== true && item.kind !== 'quote_required')
                  .map((item) => oneTimeRowIdentityKey(item))),
              ]}
              prepayWaivedServices={prepayWaivedServices}
              serviceDetailsRequest={oneTimeLawnGuideRequest(true)}
            />
          ) : null}

        </>
      );
    }
    // One-time-only pages lead with the itemized card (owner 2026-08-27):
    // the big price card repeated the card's own total, so the breakdown
    // is the headline and the approve CTA follows it. No headlineTotal —
    // with no price card above, a single-row breakdown must keep its
    // dollars or the page shows no price at all.
    const hasOneTimeRows = (Array.isArray(pricing.oneTimeBreakdown?.items) ? pricing.oneTimeBreakdown.items : []).length > 0;
    return (
      <>
        {hasOneTimeRows
          ? <OneTimeBreakdownCard breakdown={pricing.oneTimeBreakdown} guaranteeScope={pageGuaranteeScope} serviceDetailsRequest={oneTimeLawnGuideRequest(false)} />
          : (
            <OneTimePriceCard
              oneTimePrice={pricing.anchorOneTimePrice || pricing.oneTimeBreakdown?.total || 0}
              breakdown={pricing.oneTimeBreakdown}
              // Its copy (the 30-day callback) covers every one-time row, so it
              // follows the page-wide decision: rodent or commercial work
              // carries no callback term.
              noGuarantee={pageGuaranteeScope !== 'all'}
            />
          )}
        {!readOnly && canShowSlotPicker ? <GetServiceTodayCta oneTime slotMeta={glassContent ? selectedSlotMeta : null} onPickTime={promptPickTime} /> : null}
        {!readOnly && !glassContent && renderFlags.showOneTimePestAddOns === true ? (
          services
            .filter((section) => section.isPest)
            .map((section) => {
              const frequency = selectedFrequencyForSection(section, selected);
              return (
                <AddOnsBlock
                  key={`${section.key}-one-time-addons`}
                  addOns={frequency?.addOns || []}
                  selectedKeys={selectedAddOns[section.key] || new Set()}
                  onToggle={(key) => onToggleAddOn(section.key, key)}
                  // This one-time configure layout is what renders while
                  // ctaPhase is 'submitting' (reserve/accept in flight) — a
                  // toggle mid-submit would reprice the booking underneath
                  // the request. readOnly is false on this branch, so this
                  // is exactly the submit lock.
                  disabled={cardsDisabled}
                />
              );
            })
        ) : null}
      </>
    );
  };

  // PhotoAssessmentSection (/data `photoAssessment`) is mounted below on existing lines, as WalkthroughPhotosStrip is:
  // above the price while the estimate is on offer, under the booking once it is accepted, so the customer can still
  // read it. It renders nothing without the key.
  if (!canAccept && !reviewBeforeBooking) {
    // An accepted estimate keeps a read-only recap of the booked services +
    // pricing below the banner (legacy parity) so the customer/bookkeeper can
    // reopen the link and see what they agreed to. Gate on a STORED accepted
    // mode: pre-column legacy accepts have none, and deriving mode/frequency
    // from the live configurator default could misrepresent a one-time or
    // non-default-frequency booking — better to show just the terminal card
    // than a wrong recap. (New accepts always persist it.) Declined/expired
    // keep just the terminal card too.
    // A commercial proposal is quote_required by design but its terminal card
    // says "Your formal proposal is ready." — the generic "in the works" hero
    // would contradict it, so proposals get their own status statement.
    const stateHero = cta.terminalState === 'quote_required' && isCommercialProposal
      ? { h1: 'Hello {first}, your formal proposal is ready.', eyebrow: 'Your commercial proposal' }
      : TERMINAL_HERO[cta.terminalState] || null;
    if (cta.terminalState === 'accepted' && estimate.annualPlanOfferClosed) {
      // Slice 3b: accepted, but the termite annual offer closed unsigned —
      // nothing was booked or billed, so never the booked page (Codex #4922
      // r3 P1). No host stage: "booked" would tell an embedding website the
      // flow converted (Codex #4922 r4) — like the other non-booked
      // terminal pages, it sends none.
      return (
        <Page website={websiteMode}>
          {readOnlyPreview ? <DraftPreviewBanner draft={adminDraftPreview} estimateId={data?.estimate?.id} /> : null}
          {estimateActionBar}
          <Header
            customerFirstName={estimate.customerFirstName}
            serviceLabel={getServiceLabel(currentFrequency, estimate, pricing, estimate.acceptedServiceMode || null)}
            headline="This plan offer has closed."
            eyebrowOverride={null}
          />
          <AnnualOfferClosedCard />
        </Page>
      );
    }
    if (cta.terminalState === 'accepted') {
      // Accepted = concise onboarding page (owner ask 2026-07-09): booked
      // hero, the booked-visit card, the Waves app invite, and the
      // add-service upsell. The sales machinery — contact/estimate-# block,
      // AI price-intelligence, pricing recap, report showcase, reviews, GBP
      // proof — is deliberately GONE: they already said yes, and the PDF in
      // the action bar carries the what-did-I-agree-to reference.
      return (
        <Page website={websiteMode} stage="booked">
          {readOnlyPreview ? <DraftPreviewBanner draft={adminDraftPreview} estimateId={data?.estimate?.id} /> : null}
          {/* Doc tools ABOVE the hero on every estimate (owner 2026-07-09). */}
          {estimateActionBar}
          <Header
            customerFirstName={estimate.customerFirstName}
            serviceLabel={getServiceLabel(currentFrequency, estimate, pricing, estimate.acceptedServiceMode || null)}
            headline={stateHero?.h1 || headline}
            eyebrowOverride={stateHero ? stateHero.eyebrow : null}
          />
          {data.propertyGroup ? <PropertyGroupSwitcher group={data.propertyGroup} preview={readOnlyPreview} /> : null}
          <TerminalStateCard
            state="accepted"
            customerFirstName={estimate.customerFirstName}
            address={estimate.address}
            // Booked + upcoming visit → show the date, not "we'll follow up". A commercial proposal's
            // self-booked first visit rides cta.commercialFirstVisit.
            appointmentLabel={existingAppointment
              ? formatAppointmentLabel(existingAppointment)
              : (cta?.commercialFirstVisit?.state === 'booked' ? firstVisitLabel(cta.commercialFirstVisit.visit) : null)}
            appointmentServiceType={existingAppointment?.serviceType || null}
          />
          <AcceptanceRecordCard acceptance={data.acceptance} /><CustomerNoteCard note={data.estimate.customerNote} /><PhotoAssessmentSection assessment={data.photoAssessment} hidePhotos={documentWalkthroughItems(data).length > 0} />
          <EstimatePromoCode promoCode={data.promoCode} token={token} staffView={readOnlyPreview} />
          {data.referral ? <EstimateReferralCard referral={data.referral} token={token} staffView={readOnlyPreview} /> : null}
          <AppShowcaseCard />
          <EstimateAddServiceRequestCard
            offer={addServiceOffer}
            requestState={addServiceRequestState}
            onRequest={handleAddServiceRequest}
          />
        </Page>
      );
    }
    return (
      <Page website={websiteMode}>
        {readOnlyPreview ? <DraftPreviewBanner draft={adminDraftPreview} estimateId={data?.estimate?.id} /> : null}
        {estimateActionBar}
        <Header
          {...headerContactProps}
          serviceLabel={getServiceLabel(currentFrequency, estimate, pricing)}
          headline={stateHero?.h1 || headline}
          eyebrowOverride={stateHero ? stateHero.eyebrow : (glassPack?.eyebrow || null)}
        />
        {data.propertyGroup ? <PropertyGroupSwitcher group={data.propertyGroup} preview={readOnlyPreview} /> : null}
        {/* Returning-visitor strip: the server projects it for any accept-active
            row, which includes quote-required presentations that land here
            (GH codex P2 on #3708). The Ask action follows this branch's own
            ask-bar condition below. */}
        {data.returnVisit
          ? <ReturnVisitStrip returnVisit={data.returnVisit} showAsk={showAskBar && !isRegulatedCertificateSurface} />
          : null}<CustomerNoteCard note={data.estimate.customerNote} /><PhotoAssessmentSection assessment={data.photoAssessment} hidePhotos={documentWalkthroughItems(data).length > 0} />
        {data.consultationOffer ? <ConsultationOfferSection consultationOffer={data.consultationOffer} /> : null}
        {data.assessmentFirst ? <AssessmentFirstSection assessmentFirst={data.assessmentFirst} /> : null}
        <EstimatePromoCode promoCode={data.promoCode} token={token} staffView={readOnlyPreview} />
        {/* Authored commercial proposal, on-page (/data ships `proposal`): the line items + totals + included-service
            terms the customer used to get only inside the emailed PDF. Rendered
            BEFORE the AI card — the price-before-AI ordering rule applies to a
            proposal's price content too. Keyed off the payload's own enabled
            flag, NOT isCommercialProposal: a higher-priority quote reason
            (manager approval, quote-required line) outranks commercial_proposal
            in resolveEstimateQuoteRequirement, and exactly those customers
            still need their itemization (codex #3281 r1). It stays glass: the
            Field layout is the emailed / printed PDF only (owner 2026-10-26). */}
        {data.proposal?.enabled === true
          ? <ProposalDetailCard proposal={data.proposal} pdfEmailed={proposalPdfEmailed} />
          : null}
        <ProposalGuideRows
          proposal={data.proposal}
          token={token}
          terminalState={cta.terminalState}
          preview={readOnlyPreview}
          enabled={renderFlags.showServiceDetailsRequest}
        />
        {/* Commercial proposal: the what-happens-next card sits below the
            proposal (owner 2026-10-26; it replaces the 2026-08-08 slot under the
            hero) and above the Accept & sign card its wording points to
            ("below"). Every other terminal state keeps the card in its original
            slot below the content. */}
        {isCommercialProposal ? (
          <TerminalStateCard
            state={cta.terminalState}
            customerFirstName={estimate.customerFirstName}
            address={estimate.address}
            quoteReason={quoteRequiredReason}
            isProposal
            // The browser PDF's own next-step wording (online signing offered
            // or not), not the legacy "no online checkout" copy.
            cta={cta}
          />
        ) : null}
        {/* "Accept & sign agreement" (GATE_COMMERCIAL_PROPOSAL_SIGN): only when /data carries
            cta.commercialAgreement — absent with the gate off, so the page is unchanged. */}
        <CommercialAgreementSign
          token={token}
          commercialAgreement={cta?.commercialAgreement}
          firstVisit={cta?.commercialFirstVisit}
          // Booking the first visit accepts the proposal: reload, so the page shows the accepted card with the visit.
          onFirstVisitBooked={() => { loadEstimate({ preserveSelection: true }).catch(() => {}); }}
        />
        {/* Residential Waves AI property card (HOME sq ft / POOL-LANAI / COMPLEXITY):
            not for an authored commercial proposal — the PDF document drops
            `intelligence` for it the same way. */}
        {authoredProposalOnPage ? <AuthoredProposalExclusionCard studio={data.exclusionStudio} address={estimate.address} /> : (
          <WaveGuardIntelligenceCard intelligence={intelligenceDisplay} address={estimate.address} copy={copy} showYourWork={data.showYourWork || null} mistingLayout={data.mistingLayout || null} roofPoints={data.roofPoints || null} exclusionStudio={data.exclusionStudio} fieldFindingPhoto={data.fieldFindingPhoto} noVisitLine={noVisitLine} />
        )}
        {showAskBar && !isRegulatedCertificateSurface ? (
          <EstimateAskBar
            preview={readOnlyPreview}
            token={token}
            askToken={estimate.askToken}
            selectedFrequency={selectedFrequency}
            serviceMode={serviceMode}
            chips={askChips}
            glassCard={authoredProposalOnPage}
          />
        ) : null}
        {isCommercialProposal ? null : (
          <TerminalStateCard
            state={cta.terminalState}
            customerFirstName={estimate.customerFirstName}
            address={estimate.address}
            quoteReason={quoteRequiredReason}
            isProposal={isCommercialProposal}
          />
        )}
        {/* The Waves app pitch ("the whole household") is residential: hidden on an
            authored commercial proposal. Its reviews show only the ones that fit a
            business, under a business heading (owner 2026-10-26, choice 2A). */}
        {authoredProposalOnPage ? <CustomerReviews commercial /> : (
          <>
            <AppShowcaseCard />
            <CustomerReviews />
          </>
        )}
      </Page>
    );
  }

  if (ctaPhase === 'success') {
    const successCard = (
      <SuccessCard
          acceptResult={acceptResult}
          // First-visit line (owner ask 2026-07-12, re-confirmed): the slot
          // the customer just booked (kept in state through accept) or their
          // validated existing appointment.
          appointmentLabel={existingAppointment
            ? formatAppointmentLabel(existingAppointment)
            : (selectedSlotMeta?.date
              ? `${new Date(`${selectedSlotMeta.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}${selectedSlotMeta.time ? ` · ${selectedSlotMeta.time}` : ''}`
              : null)}
          firstVisit={successFirstVisit(existingAppointment, selectedSlotMeta)}
          recurring={serviceMode !== 'one_time'}
        />
    );
    if (websiteMode) return <WebsiteEstimateFrame stage="booked">{successCard}</WebsiteEstimateFrame>;
    return (
      <Page website={websiteMode}>
        {estimateActionBar}
        <Header
          {...headerContactProps}
          serviceLabel={getServiceLabel(currentFrequency, estimate, pricing, serviceMode)}
          // Just accepted — the booked hero, not the sales pitch.
          headline={TERMINAL_HERO.accepted.h1}
          eyebrowOverride={TERMINAL_HERO.accepted.eyebrow}
        />
        {data.propertyGroup ? <PropertyGroupSwitcher group={data.propertyGroup} preview={readOnlyPreview} /> : null}
        {successCard}
        {/* The success screen renders from the accept response without a
            /data refetch, so the referral card rides acceptResult.referral. */}
        <EstimatePromoCode promoCode={acceptResult?.promoCode} token={token} staffView={readOnlyPreview} />
        {acceptResult?.referral ? <EstimateReferralCard referral={acceptResult.referral} token={token} staffView={readOnlyPreview} /> : null}
      </Page>
    );
  }

  // Waves AI property-review panel + "Ask Waves" bar. Rendered AFTER the price
  // (configure branch) and also after the confirmation card (review branch) so
  // the price-before-AI ordering holds while the panel + ask stay available
  // during the held-slot review step too.
  // One prop object for EVERY active offer-card site (glass tail and the
  // non-glass / review aiPanelBlock alike), so a category outside the glass
  // pack still gets the dry-run price preview (GH codex P2 r2).
  const pricedAddProps = pricedAddOffer ? {
    phase: optOut.sectionKey === pricedAddOffer.serviceKey ? optOut.phase : 'idle',
    quote: optOut.sectionKey === pricedAddOffer.serviceKey ? optOut.quote : null,
    onPreview: () => onPreviewRestoreService(pricedAddOffer.serviceKey),
    onConfirm: () => commitOptOut(pricedAddOffer.serviceKey, true, optOut.quote?.previewBasis || null),
    onCancel: cancelRemoveService,
  } : null;
  const aiPanelBlock = (
    <>
      {!isRegulatedCertificateSurface ? (
        <>
          <WaveGuardIntelligenceCard intelligence={intelligenceDisplay} address={estimate.address} copy={copy} showYourWork={data.showYourWork || null} mistingLayout={data.mistingLayout || null} roofPoints={data.roofPoints || null} exclusionStudio={data.exclusionStudio} fieldFindingPhoto={data.fieldFindingPhoto} noVisitLine={noVisitLine} />
          <EstimateAskBar
            preview={readOnlyPreview}
            token={token}
            askToken={estimate.askToken}
            selectedFrequency={selectedFrequency}
            serviceMode={serviceMode}
            chips={askChips}
          />
        </>
      ) : null}
      <EstimateAddServiceRequestCard
        offer={offerCardOffer}
        requestState={addServiceRequestState}
        onRequest={handleAddServiceRequest}
        priced={pricedAddProps}
      />
    </>
  );

  // Review-before-booking (priced termite trenching): the price cards + Waves AI
  // panel + Ask bar all stay visible — this is NOT quoteRequired — but the slot
  // picker / payment CTAs are replaced by the review card, mirroring the
  // server-rendered page. Without this branch, !canAccept fell through to
  // TerminalStateCard's null-state default and told the customer their quote
  // had expired.
  if (reviewBeforeBooking) {
    return (
      <Page website={websiteMode}>
        {readOnlyPreview ? <DraftPreviewBanner draft={adminDraftPreview} estimateId={data?.estimate?.id} /> : null}
        {estimateActionBar}
        <Header
          {...headerContactProps}
          serviceLabel={getServiceLabel(currentFrequency, estimate, pricing)}
          headline={headline}
          eyebrowOverride={glassPack?.eyebrow || null}
          subline={fillGlassTokens(glassPack?.heroSub) || null}
        />
        {data.propertyGroup ? <PropertyGroupSwitcher group={data.propertyGroup} preview={readOnlyPreview} /> : null}
        {/* aiPanelBlock below renders the Ask bar on this branch (regulated
            certificate surfaces excepted), so the action follows that. */}
        {data.returnVisit ? <ReturnVisitStrip returnVisit={data.returnVisit} showAsk={!isRegulatedCertificateSurface} /> : null}<CustomerNoteCard note={data.estimate.customerNote} /><PhotoAssessmentSection assessment={data.photoAssessment} hidePhotos={documentWalkthroughItems(data).length > 0} />
        {data.consultationOffer ? <ConsultationOfferSection consultationOffer={data.consultationOffer} /> : null}
        {data.assessmentFirst ? <AssessmentFirstSection assessmentFirst={data.assessmentFirst} /> : null}
        <EstimatePromoCode promoCode={data.promoCode} token={token} staffView={readOnlyPreview} />
        {renderQuoteDetailCards(true)}<WalkthroughPhotosStrip items={walkthroughState.generalItems} variant="standalone" />
        {aiPanelBlock}
        <ReviewBeforeBookingCard reason={cta?.reviewReason} />
        <AppShowcaseCard />
        <CustomerReviews />
      </Page>
    );
  }

  // Below Accept (owner 2026-12-03): direct Text Us to the estimate's own
  // sending line with only a short human ref (never the secret token).
  // Declared before reviewContent so both review and configure paths read it
  // cleanly without a TDZ ReferenceError.
  const textUsBelowAccept = (
    <EstimateTextUsBar
      estimate={estimate}
      pdfDocumentMode={pdfDocumentMode}
      readOnlyPreview={readOnlyPreview}
      ctaPhase={ctaPhase}
      inlineConfirmBusy={inlineConfirmBusy}
      replacingPaymentMethod={replacingPaymentMethod}
      staleQuoteNote={staleQuoteNote}
    />
  );

  const reviewContent = (
    <>
          {/* The booking step (with the notice card) is hidden during review: a notice asked for after the customer
              reached review (the gate turned on, or a refused accept) is signed right here. */}
          {consumerNoticeBlocked ? <ConsumerNoticeSign token={token} consumerNotice={cta?.consumerNotice} onRefusal={(status, body) => refuseStaleQuoteRef.current(status, body)} /> : null}
          <ConsumerNoticeHint blocked={consumerNoticeBlocked} />
          {existingAppointment ? (
            <>
              <ExistingAppointmentCard
                appointment={existingAppointment}
                secondsRemaining={countdownSeconds}
                holdLimitReached={holdLimitReached}
                onPickNewTime={() => recoverFromDeadHold('reservation_expired')}
                busy={ctaPhase === 'submitting' || inlineConfirmBusy || replacingPaymentMethod}
              />
              <PaymentPreferenceButtons
                onSelect={handlePaymentChoice}
                // Locked while an accept or the inline card confirmation is
                // in flight (Codex #2681 r4): a preference switch here
                // unmounts the inline Payment Element mid-confirmSetup and
                // the in-flight handleConfirm closure would book the OLD
                // choice the UI no longer shows.
                disabled={readOnlyPreview || consumerNoticeBlocked || !!staleQuoteNote || ctaPhase === 'submitting' || inlineConfirmBusy || recoveryInFlight || recoveryStuck}
                serviceMode={serviceMode}
                oneTimeExtrasTotal={oneTimeExtrasForPaymentNote(pricing, estimate, serviceMode)}
                extraInvoiceRows={rodentSetupInvoiceRows}
                setupFee={setupFeeEffective}
                annualPrepayEligible={annualPrepayEligibleEffective}
                invoiceMode={!!estimate.billByInvoice}
                siteConfirmationHold={!!estimate.siteConfirmationHold}
                selectedFrequency={combinedFrequency}
                cardHold={data?.cardHoldPolicy || null}
                prepayInLane={!!effectiveRecurringCardPolicy?.prepayInLane}
                prepayAfterFirstVisit={prepayAfterVisit}
                prepayCardCapture={!!effectiveRecurringCardPolicy?.required}
                paymentTiming={paymentTiming}
                setupFeeAfterFirstVisit={setupFeePromiseEnabled}
                firstVisitDiscount={pricing?.firstVisitDiscount || null}
              />
            </>
          ) : null}
          {/* Anchor sits directly on the confirm card — in the existing-
              appointment mode the appointment + payment cards stack above
              ReviewPhase, and anchoring the group leaves the confirm action
              below the fold on mobile (Codex #2545). */}
          <div id={REVIEW_SECTION_ID} style={{ scrollMarginTop: 76 }}>
          {/* Inside the scroll anchor so a failed confirm scrolls the error
              into view along with the confirm card. Cleared on every retry
              (performAccept/handleConfirm) and on Go back (handleReviewCancel). */}
          <EstimateErrorBanner error={error} />
          {prepayChargeQuote ? (() => {
            // In-lane prepay exact-total step (consent v11 promise: "the
            // exact surcharge and total will be shown before payment"). The
            // server refused the accept until this total is acknowledged;
            // the button re-submits with the acknowledged cents and the
            // charge is frozen to them server-side. The server also
            // requires a consent attestation on EVERY in-lane charge (hook
            // P0 r12) — which surface satisfies it depends on the accept:
            //   • fresh INLINE capture: the capture UI stays mounted and
            //     its checkbox is still editable — attest its LIVE state
            //     (unchecking the visible authorization disables confirm).
            //   • MODAL capture: the checkbox was required to save the
            //     card and the modal is gone — the attestation stands.
            //   • auto-satisfy (no capture): render the tender-correct v11
            //     authorization checkbox right here.
            // Capture consent only stands for the method it captured
            // (Codex r30 P1): the server marks the quote capturedMethod
            // when the quoted method IS this accept's fresh capture. A
            // quote bound to a DIFFERENT saved method (e.g. Auto Pay
            // enabled in another tab between capture and requote) must
            // render its own quote-step authorization — the capture
            // checkbox authorized "this card", not that one.
            // GATE_PAF_PREPAY: the server deferred the charge to after the
            // first visit — the quote step must not say "due today"/"pay".
            const afterVisitQuote = prepayChargeQuote.consentVariant === 'after_visit_prepay';
            // The capture authorized the charge TIMING it showed (GitHub Codex
            // #5595 r1): a gate change between capture and quote, or a capture
            // whose rendering is unknown (a redirect), needs the quote's own
            // checkbox for the timing the quote names.
            const captureRenderedAfterVisit = (inlineAutoPayActive && inlineCardIntent)
              ? prepayAfterVisit
              : (recurringCardRenderedConsentRef.current
                ? recurringCardRenderedConsentRef.current.prepayAfterVisit === true
                : null);
            const captureConsentLive = (prepayChargeQuote.capturedMethod === true && captureRenderedAfterVisit === afterVisitQuote)
              ? ((inlineAutoPayActive && inlineCardIntent)
                ? inlineCardState.agreed === true
                : (recurringCardSetupIntentIdRef.current ? true : null))
              : null;
            const quoteCheckboxNeeded = captureConsentLive === null;
            const consentSatisfied = quoteCheckboxNeeded ? prepayConsentChecked === true : captureConsentLive === true;
            const quoteBank = ['us_bank_account', 'ach'].includes(prepayChargeQuote.methodType);
            return (
            <div style={{ ...estimateCard(), borderTop: `4px solid ${ESTIMATE_BUTTON_BG}`, textAlign: 'center' }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: ESTIMATE_BUTTON_BG, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                Confirm your annual prepay total
              </div>
              <div style={{ fontSize: 22, fontWeight: 700, color: COLORS.navy, marginTop: 12 }}>
                {afterVisitQuote ? `${fmtMoney(prepayChargeQuote.total)} after your first visit` : `${fmtMoney(prepayChargeQuote.total)} due today`}
              </div>
              <div style={{ fontSize: 14, color: ESTIMATE_BODY, marginTop: 8, lineHeight: 1.5 }}>
                {afterVisitQuote
                  ? (Number(prepayChargeQuote.surcharge) > 0
                    ? `${fmtMoney(prepayChargeQuote.base)} annual prepay + ${fmtMoney(prepayChargeQuote.surcharge)} credit card surcharge. Your card${prepayChargeQuote.last4 ? ` ending in ${prepayChargeQuote.last4}` : ''} is charged after your first visit — nothing is charged today. If account credit applies, it can only lower the amount.`
                    : `${quoteBank ? 'Your saved bank account' : 'Your saved payment method'}${prepayChargeQuote.last4 ? ` ending in ${prepayChargeQuote.last4}` : ''} is ${quoteBank ? 'debited' : 'charged'} after your first visit — nothing is charged today, and no card surcharge applies. If account credit applies, it can only lower the amount.`)
                  : (Number(prepayChargeQuote.surcharge) > 0
                    ? `${fmtMoney(prepayChargeQuote.base)} annual prepay + ${fmtMoney(prepayChargeQuote.surcharge)} credit card surcharge, charged to your card${prepayChargeQuote.last4 ? ` ending in ${prepayChargeQuote.last4}` : ''}.`
                    : `Charged to your saved payment method${prepayChargeQuote.last4 ? ` ending in ${prepayChargeQuote.last4}` : ''} — no card surcharge.`)}
              </div>
              {quoteCheckboxNeeded ? (
                <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 12, textAlign: 'left', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={prepayConsentChecked}
                    onChange={(e) => setPrepayConsentChecked(e.target.checked)}
                    style={{ marginTop: 3, flexShrink: 0 }}
                  />
                  <span style={{ fontSize: 14, color: ESTIMATE_BODY, lineHeight: 1.5 }}>
                    {afterVisitQuote
                      ? (quoteBank ? AFTER_VISIT_PREPAY_ACH_CONSENT_TEXT : AFTER_VISIT_PREPAY_CARD_CONSENT_TEXT)
                      : (quoteBank ? PREPAY_ACH_CONSENT_TEXT : PREPAY_CARD_CONSENT_TEXT)}
                  </span>
                </label>
              ) : null}
              <button
                type="button"
                disabled={consumerNoticeBlocked || ctaPhase === 'submitting' || replacingPaymentMethod || !consentSatisfied}
                onClick={() => {
                  prepayChargeAckRef.current = {
                    totalCents: prepayChargeQuote.totalCents,
                    methodKey: prepayChargeQuote.methodKey || null,
                    consentAccepted: consentSatisfied,
                    consentVariant: afterVisitQuote ? 'after_visit_prepay' : null,
                    // The after-visit text's own version label this bundle
                    // rendered (GitHub Codex #5567 r11).
                    consentVersion: afterVisitQuote ? AFTER_VISIT_CONSENT_VERSION : null,
                  };
                  setPrepayChargeQuote(null);
                  handleConfirm();
                }}
                style={{ ...estimateCtaStyle, display: 'inline-block', marginTop: 16, fontSize: 16 }}
              >{afterVisitQuote ? 'Confirm' : `Confirm & pay ${fmtMoney(prepayChargeQuote.total)}`}</button>
              {/* The quoted method is THIS accept's fresh capture: offer the
                  way out of it here, where the surcharge is first seen (the
                  customer who saved a credit card and wants the no-surcharge
                  bank rail). A quote bound to a different saved method has
                  no capture to replace. */}
              {prepayChargeQuote.capturedMethod === true && recurringCardSetupIntentIdRef.current ? (
                <div style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    disabled={ctaPhase === 'submitting' || replacingPaymentMethod}
                    onClick={async () => {
                      const swapped = await handleReplacePaymentMethod(recurringCardSetupIntentIdRef.current);
                      if (!swapped) setError('We could not switch your payment method. Please refresh this page and try again.');
                    }}
                    style={{ background: 'none', border: 'none', padding: '8px 12px', fontSize: 14, fontWeight: 600, color: ESTIMATE_BODY, textDecoration: 'underline', cursor: 'pointer' }}
                  >{replacingPaymentMethod ? 'Switching…' : 'Use a different payment method'}</button>
                </div>
              ) : null}
            </div>
            );
          })() : null}
          <ReviewPhase
            website={websiteMode}
            paymentTiming={paymentTiming}
            firstVisitAmount={confirmStepFirstVisitAmount({
              serviceMode, paymentPreference, siteConfirmationHold: !!estimate.siteConfirmationHold, selectedFrequency: combinedFrequency,
            })}
            slotId={selectedSlotId}
            slotMeta={selectedSlotMeta}
            existingAppointment={existingAppointment}
            paymentPreference={paymentPreference}
            secondsRemaining={countdownSeconds}
            holdExpiresAt={reservation?.expiresAt || null}
            holdChecking={holdChecking}
            holdLimitReached={holdLimitReached}
            extendingHold={extendingHold}
            onExtendHold={extendHoldAndSettle}
            onPickNewTime={() => recoverFromDeadHold('reservation_expired')}
            onConfirm={handleConfirm}
            onCancel={handleReviewCancel}
            submitting={ctaPhase === 'submitting' || inlineConfirmBusy || replacingPaymentMethod}
            invoiceMode={!!estimate.billByInvoice}
            invoiceOnly={invoiceOnlyAccept}
            siteConfirmationHold={!!estimate.siteConfirmationHold}
            manualScheduling={!!reservation?.manualScheduling}
            serviceMode={serviceMode}
            prepayInLane={!!effectiveRecurringCardPolicy?.prepayInLane}
            prepayAfterVisit={prepayAfterVisit}
            prepayCardCapture={!!effectiveRecurringCardPolicy?.required}
            captureMethodType={inlineAutoPayActive && inlineCardIntent ? inlineCardState.methodType : 'card'}
            depositNote={serviceMode === 'one_time' && data?.cardHoldPolicy?.requiredForOneTime
              ? `A card on file holds your visit — not charged today. We charge the final total after completion; a ${fmtMoney(data.cardHoldPolicy.noShowFeeAmount)} fee applies only if you cancel within ${data.cardHoldPolicy.cancelWindowHours} hours or aren't home. Rescheduling is free but doesn't reset the cancellation window. ${CARD_SURCHARGE_DISCLOSURE}`
              : ((data?.depositPolicy?.required || (serviceMode === 'one_time' && data?.depositPolicy?.requiredForOneTime))
                ? (invoiceOnlyAccept
                  ? `A ${fmtMoney(data.depositPolicy.oneTimeAmount)} deposit is due today — it is applied to your invoice.`
                  : paymentPreference === 'prepay_annual'
                    ? `A ${fmtMoney(data.depositPolicy.recurringAmount)} deposit is due today to hold your spot — it is applied to your annual prepay invoice.`
                    : `A ${fmtMoney(serviceMode === 'one_time' ? data.depositPolicy.oneTimeAmount : data.depositPolicy.recurringAmount)} deposit is due today to hold your spot — it is applied to your first invoice.${serviceMode !== 'one_time' && effectiveRecurringCardPolicy?.required ? ' You’ll also save a card for Auto Pay — after each completed service, it’s charged automatically.' : ''}`)
                // Deposit retired (card-on-file booking spec): the Auto Pay
                // disclosure must stand on its own once no deposit is owed —
                // the recurring accept is "$0 today, charged per application".
                // When the capture renders INLINE, its own copy carries the
                // Auto Pay disclosure — keep only the surcharge line here.
                : (serviceMode !== 'one_time' && effectiveRecurringCardPolicy?.required && !prepayOutsideCardLaneView
                  ? (paymentPreference === 'prepay_annual'
                    // In-lane prepay (GATE_PREPAY_CARD_AND_CHARGE): the card
                    // IS charged at confirm — never show the "$0 today" story.
                    ? (prepayAfterVisit
                      // GATE_PAF_PREPAY: nothing is charged at confirm.
                      ? (inlineAutoPayActive && inlineCardIntent && inlineCardState.methodType === 'us_bank_account'
                        ? 'Nothing is charged today. Your bank account is debited the 12-month prepay total after your first visit. Bank transfers have no added card surcharge.'
                        : `Nothing is charged today. Your card on file is charged the 12-month prepay total after your first visit. ${CARD_SURCHARGE_DISCLOSURE}`)
                      : inlineAutoPayActive && inlineCardIntent
                      // Tender-aware (GATE_ACCEPT_ACH_CAPTURE): the inline
                      // capture reports the selected method — a bank pick
                      // must not sit under a "your card is charged" line.
                      ? (inlineCardState.methodType === 'us_bank_account'
                        ? 'Your bank account is debited the 12-month prepay total when you confirm. Bank transfers have no added card surcharge.'
                        : `Your card is charged the 12-month prepay total when you confirm. ${CARD_SURCHARGE_DISCLOSURE}`)
                      : `A card on file is required to book. It is charged the 12-month prepay total when you confirm. ${CARD_SURCHARGE_DISCLOSURE}`)
                    : (inlineAutoPayActive && inlineCardIntent
                      ? (inlineCardState.methodType === 'us_bank_account'
                        ? 'Bank transfers have no added card surcharge.'
                        : CARD_SURCHARGE_DISCLOSURE)
                      : (setupFeeAfterVisitCopy
                        ? `Nothing is charged today. Your card on file is charged after your first visit is completed — that visit's amount plus your one-time setup fee — and after each completed service. ${CARD_SURCHARGE_DISCLOSURE}`
                        : (() => {
                          // Read from the one timing answer (null outside the
                          // existing-customer cohort: today's sentence).
                          const firstNow = paymentTiming?.firstInvoice === 'at_confirm' ? `${FIRST_INVOICE_AT_CONFIRM_COPY} ` : '';
                          if (paymentTiming?.held === 'paused') return `Nothing is charged today. ${firstNow}Your Auto Pay is paused, so we keep your card on file and send you a pay link after each completed service. ${CARD_SURCHARGE_DISCLOSURE}`;
                          if (paymentTiming?.held === 'off') return `Nothing is charged today. ${firstNow}We keep your card on file and send you a pay link after each completed service. ${CARD_SURCHARGE_DISCLOSURE}`;
                          return `Nothing is charged today. ${firstNow}Your card on file powers Auto Pay — after each completed service, that service's amount is charged automatically. ${CARD_SURCHARGE_DISCLOSURE}`;
                        })())))
                  : null))}
            autoPaySlot={inlineAutoPayActive && inlineCardIntent ? (
              <InlineAutoPayCapture
                // A replaced intent remounts the capture from scratch
                // (fresh ready/agreed/tender state for the new element).
                key={inlineCardIntent.clientSecret || 'inline-capture'}
                ref={inlineCaptureRef}
                intent={inlineCardIntent}
                loadStripeSdk={loadStripeSdk}
                website={websiteMode}
                glassActive={!websiteMode && !!glassContent}
                bodyColor={websiteMode ? '#1b2c5b' : undefined}
                borderColor={websiteMode ? '#e2e8f0' : undefined}
                busy={ctaPhase === 'submitting' || inlineConfirmBusy || replacingPaymentMethod}
                onStateChange={handleInlineCardState} onWalletBusyChange={(active) => { inlineConfirmBusyRef.current = active; setInlineConfirmBusy(active); }}
                onReplace={handleReplacePaymentMethod}
                prepay={paymentPreference === 'prepay_annual'}
                prepayAfterVisit={prepayAfterVisit}
                {...captureTiming}
              />
            ) : null}
            acceptanceTermsSlot={data?.acceptanceTerms && paymentPreference !== 'prepay_annual' ? (
              <AcceptanceTermsLine terms={data.acceptanceTerms} serviceMode={serviceMode} />
            ) : null}
            contactSlot={data?.contactGaps ? (
              <ContactGapFields
                gaps={data.contactGaps}
                firstName={contactFirstName}
                onFirstNameChange={setContactFirstName}
                onFirstNameBlur={() => setContactFirstNameTouched(true)}
                firstNameTouched={contactFirstNameTouched}
                lastName={contactLastName}
                onLastNameChange={setContactLastName}
                onLastNameBlur={() => setContactLastNameTouched(true)}
                lastNameTouched={contactLastNameTouched}
                email={contactEmail}
                onEmailChange={setContactEmail}
                onEmailBlur={() => setContactEmailTouched(true)}
                emailInvalid={contactEmailTouched && contactEmailInvalid}
                phone={contactPhone}
                onPhoneChange={(value) => { setContactPhone(value); setContactPhoneError(''); }}
                onPhoneSave={saveContactPhone}
                phoneSaving={contactPhoneSaving}
                phoneError={contactPhoneError}
                // Locked for the whole confirm, including the inline card
                // confirmSetup() wait (ctaPhase stays 'review' there) — the
                // running confirm already captured these values.
                disabled={ctaPhase === 'submitting' || inlineConfirmBusy || replacingPaymentMethod}
              />
            ) : null}
            confirmLabelOverride={inlineAutoPayActive && inlineCardIntent
              ? (paymentPreference === 'prepay_annual'
                ? (prepayAfterVisit ? 'Confirm the 12-month plan' : 'Confirm & pay the 12-month plan')
                : (inlineCardState.methodType === 'us_bank_account' ? 'Confirm booking & save bank account' : 'Confirm booking & save card'))
              : null}
            confirmDisabled={consumerNoticeBlocked
              || !!prepayChargeQuote
              // While the exact-total quote card is up, ITS button is the
              // only confirm — the underlying review CTA stays disabled so
              // a plain confirm can't race the payment authorization
              // (pre-push Codex P0 r2).
              || contactPhoneGap
              || contactFirstNameMissing
              || contactLastNameMissing
              || contactEmailInvalid
              || (inlineAutoPayActive && inlineCardIntent
                ? !(inlineCardState.ready && inlineCardState.agreed)
                : false)}
            submittingLabel={seamlessAutoPay && !invoiceOnlyAccept ? 'Booking your visit…' : null}
            prefSwitch={seamlessAutoPay && !existingAppointment && serviceMode !== 'one_time'
              && !estimate.billByInvoice && !estimate.siteConfirmationHold
              // Tier-aware: the stored setupFee flag reflects the default
              // tier; the effective flag already folds the selected one in
              // (and closes prepay for non-sign-before-pay >2h holds).
              && annualPrepayEligibleEffective
              ? (
                <button
                  type="button"
                  className={websiteMode ? 'website-link' : undefined}
                  onClick={() => setPaymentPreference(paymentPreference === 'prepay_annual' ? 'pay_at_visit' : 'prepay_annual')}
                  // Also locked during the inline card confirmation (r3 P2):
                  // the in-flight handleConfirm closure carries the OLD
                  // preference — a mid-await switch would book against a
                  // billing choice the customer just changed away from.
                  // And during a payment-method replacement (GitHub Codex
                  // #4144 r3 P2): the preference effect re-mints, and a late
                  // pre-mint response could overwrite the replacement with
                  // the intent being retired.
                  disabled={ctaPhase === 'submitting' || inlineConfirmBusy || replacingPaymentMethod}
                  style={{ background: 'none', border: 'none', padding: 0, fontSize: 14, color: COLORS.navy, textDecoration: 'underline', cursor: 'pointer', justifySelf: 'center' }}
                >
                  {paymentPreference === 'prepay_annual'
                    ? 'Switch back to pay per application'
                    : (websiteMode ? 'Switch to annual prepay' : 'Prefer to pay the year up front? Switch to annual prepay')}
                </button>
              ) : null}
          />
          </div>
          {depositIntent ? (
            <DepositModal
              intent={depositIntent}
              token={token}
              onSuccess={handleDepositSuccess}
              onCancel={handleDepositCancel}
              creditTarget={paymentPreference === 'prepay_annual' ? 'your annual prepay invoice' : 'your first invoice'}
            />
          ) : null}
          {cardHoldIntent ? (
            <CardHoldModal
              intent={cardHoldIntent}
              onSuccess={handleCardHoldSuccess}
              onCancel={handleCardHoldCancel}
            />
          ) : null}
          {recurringCardIntent ? (
            <RecurringCardModal
              key={recurringCardIntent.clientSecret || 'recurring-card'}
              intent={recurringCardIntent}
              onSuccess={handleRecurringCardSuccess}
              onCancel={handleRecurringCardCancel}
              onReplace={handleReplacePaymentMethod}
              prepay={paymentPreference === 'prepay_annual'}
              prepayAfterVisit={prepayAfterVisit}
              {...captureTiming}
            />
          ) : null}
          {textUsBelowAccept}
          {websiteMode ? null : aiPanelBlock}
        </>
  );
  const treatTodayView = treatToday.viewFlags(canShowFirstVisitSlotPicker, selectedSlotId);
  const bookingContent = (
    <div id={BOOKING_SECTION_ID} style={{ scrollMarginTop: 76 }}><WalkthroughPhotosStrip items={walkthroughState.generalItems} variant="standalone" />
            <ConsumerNoticeSign token={token} consumerNotice={cta?.consumerNotice} onRefusal={(status, body) => refuseStaleQuoteRef.current(status, body)} />
            {canShowSlotPicker && pickTimePrompt > 0 && !treatTodayView.hasPick ? <SlotIssueBanner key={pickTimePrompt} kind="pick_time" /> : null}
            <OnsiteTreatTodayCard offer={treatTodayView.cardOffer} selected={Boolean(treatToday.selectedId)} disabled={ctaPhase === 'submitting'} onSelectToday={treatToday.selectToday} onPickOtherDay={treatToday.pickOtherDay} />
            {treatTodayView.showPicker ? (
              <div aria-disabled={ctaPhase === 'submitting' || undefined} style={ctaPhase === 'submitting' ? { pointerEvents: 'none', opacity: 0.65 } : undefined}>
                <SlotPicker
                  website={websiteMode}
                  preview={readOnlyPreview}
                  firstVisitFrom={data?.estimate?.planOffer === true ? data.estimate.planOfferFirstVisitFrom || null : null}
                  token={token}
                  askToken={estimate.askToken}
                  selectedSlotId={selectedSlotId}
                  onSelect={(slotId) => {
                    if (SLOT_SELECTION_LOCKED_PHASES.has(ctaPhaseRef.current)) return;
                    setSelectedSlotId(slotId);
                    if (websiteMode && slotId) setWebsitePickTick((t) => t + 1);
                  }}
                  onSelectMeta={(meta) => { if (!SLOT_SELECTION_LOCKED_PHASES.has(ctaPhaseRef.current)) setSelectedSlotMeta(meta); }}
                  selectedSlotFallbackMeta={selectedSlotMeta}
                  licenseNumber={estimate.licenseNumber}
                  refreshSignal={slotsRefreshSignal}
                  excludedSlotKeys={excludedSlotKeys}
                  serviceMode={serviceMode}
                  selectedFrequency={selectedFrequency}
                  serviceCadences={serviceCadences}
                  firstVisitService={firstVisitService}
                  onFirstVisitServiceChange={(svc) => {
                    if (SLOT_SELECTION_LOCKED_PHASES.has(ctaPhaseRef.current)) return;
                    setFirstVisitService(svc);
                    setSlotMultiHourOverride(null);
                    setSelectedSlotId(null);
                    setSelectedSlotMeta(null);
                  }}
                  onMultiHourStatus={setSlotMultiHourOverride}
                  onFirstSlotDate={setFirstSlotDate}
                  cityLabel={estimateCity}
                  onContactReview={(body) => enterContactReviewRef.current(body).catch(() => {})}
                  // A refused plan quote from a slot read (codex pre-push P1): the same banner.
                  onRefusal={(status, body) => refuseStaleQuoteRef.current(status, body)}
                />
                <SlotPickerFooter acceptance={acceptance} token={token} serviceMode={serviceMode} selectedSlotId={selectedSlotId} firstVisitRequestOffered={firstVisitRequestOffered} existingAppointment={existingAppointment} pendingFirstVisitRequest={pendingFirstVisitRequest} readOnlyPreview={readOnlyPreview} ctaPhase={ctaPhase} onSent={setSentFirstVisitRequest} />
              </div>
            ) : (
              <AcceptanceFallbackSection acceptance={acceptance} token={token} firstVisitRequestOffered={firstVisitRequestOffered} existingAppointment={existingAppointment} pendingFirstVisitRequest={pendingFirstVisitRequest} readOnlyPreview={readOnlyPreview} ctaPhase={ctaPhase} onSent={setSentFirstVisitRequest} />
            )}
          </div>
  );
  const softExitLink = data?.softExit === true && !readOnlyPreview && !isRegulatedCertificateSurface && ctaPhase !== 'submitting'
    ? <SoftExitLink onOpen={() => setSoftExitOpen(true)} /> : null;

  const paymentContent = (
    (existingAppointment || invoiceOnlyAccept || (canShowSlotPicker && treatTodayView.hasPick) || multiHourManualScheduleAccept || (commercialManualScheduleAccept && serviceMode !== 'one_time')) ? (
            <div id={PAYMENT_SECTION_ID} style={{ scrollMarginTop: 76 }}>
              <ConsumerNoticeHint blocked={consumerNoticeBlocked} />
              <PaymentPreferenceButtons
                onSelect={handlePaymentChoice}
                // Draft preview: dead from first render (Codex rd 1), not just
                // guarded on click — but rendered, so staff still see the exact
                // payment options the customer will get. Forcing cta.canAccept
                // false server-side would fall through to the null-terminal
                // "expired" card and destroy the preview's purpose.
                disabled={readOnlyPreview || consumerNoticeBlocked || !!staleQuoteNote || ctaPhase === 'submitting' || recoveryInFlight || recoveryStuck}
                serviceMode={serviceMode}
                oneTimeExtrasTotal={oneTimeExtrasForPaymentNote(pricing, estimate, serviceMode)}
                extraInvoiceRows={rodentSetupInvoiceRows}
                setupFee={setupFeeEffective}
                annualPrepayEligible={annualPrepayEligibleEffective}
                invoiceMode={!!estimate.billByInvoice}
                invoiceOnly={invoiceOnlyAccept}
                siteConfirmationHold={!!estimate.siteConfirmationHold}
                selectedFrequency={combinedFrequency}
                cardHold={data?.cardHoldPolicy || null}
                prepayInLane={!!effectiveRecurringCardPolicy?.prepayInLane}
                prepayAfterFirstVisit={prepayAfterVisit}
                prepayCardCapture={!!effectiveRecurringCardPolicy?.required}
                paymentTiming={paymentTiming}
                setupFeeAfterFirstVisit={setupFeePromiseEnabled}
                firstVisitDiscount={pricing?.firstVisitDiscount || null}
              />
            </div>
          ) : null
  );

  // A stuck recovery outranks the phase-specific banners: it is the reason
  // the options on screen may be wrong (codex r10 P2). A refused plan quote
  // comes next: no time or retry on this page can accept it, so the way
  // forward is a fresh quote from the portal (codex pre-push P1).
  const slotIssueBanner = recoveryStuck ? (
    <SlotIssueBanner
      kind="stale_hold"
      onRetry={() => recoverFromDeadHold(ctaPhase === 'slot_conflict' || ctaPhase === 'reservation_expired'
        ? ctaPhase
        : 'configure', ctaPhase === 'slot_conflict' ? deadHoldNote : null)}
    />
  ) : staleQuoteNote ? (
    <SlotIssueBanner kind="stale_quote" note={staleQuoteNote} />
  ) : ctaPhase === 'slot_conflict' || ctaPhase === 'reservation_expired' ? (
    <SlotIssueBanner
      kind={ctaPhase === 'reservation_expired' ? 'expired' : 'conflict'}
      note={ctaPhase === 'slot_conflict' ? deadHoldNote : null}
      onRetry={() => {
        // A recovery that failed its release or refresh is what actually
        // blocks the picker (codex r4 P1) — retry THAT, not just the slots.
        if (pendingRecoveryHoldRef.current) {
          recoverFromDeadHold(ctaPhase === 'slot_conflict' ? 'slot_conflict' : 'reservation_expired',
            ctaPhase === 'slot_conflict' ? deadHoldNote : null);
          return;
        }
        setSlotsRefreshSignal((v) => v + 1);
      }}
    />
  ) : null;

  const showModeChoice = hasEstimateModeChoice({ estimate, pricing, tiered, commercialManualScheduleAccept, restartQuote });
  const stickyBlockedByModeChoice = showModeChoice && modeChoiceInStickyZone;

  if (websiteMode) {
    return (
      <WebsiteEstimateFlow
        services={services} selected={selected} onFrequencyChange={handleFrequencyChange}
        // A fixed quote (a restart, a plan offer) has no cadence step: the accept refuses any other cadence.
        lockedSection={(section) => restartQuote || isLockedMirrorSection(section)} oneTime={serviceMode === 'one_time'}
        oneTimeBreakdown={pricing.oneTimeBreakdown} combinedFrequency={combinedFrequency}
        serviceCadenceCombos={serviceCadenceCombos}
        fees={(pricing.firstVisitFees?.length ? pricing.firstVisitFees : (setupFeeEffective ? [setupFeeEffective] : [])).map(tierAwareFee).filter(fee => Number(fee.amount) > 0)}
        bookingContent={<>{slotIssueBanner}{bookingContent}{paymentContent}</>} reviewContent={reviewContent}
        // A refused plan quote turns booking off, so the booking step (and its banner) is never offered: the quote
        // step shows the banner with the portal link instead of "Our team will contact you" (codex pre-push P1).
        quoteNotice={staleQuoteNote ? slotIssueBanner : null}
        reviewing={!!reservation && (ctaPhase === 'review' || (ctaPhase === 'submitting' && !!inlineCardIntent))}
        busy={ctaPhase === 'submitting'} timer={reservation?.expiresAt ? (
          <HoldCountdownBarWhenTimed
            secondsRemaining={countdownSeconds}
            checking={holdChecking}
            holdLimitReached={holdLimitReached}
            extending={extendingHold}
            onExtend={extendHoldAndSettle}
            onPickNewTime={() => recoverFromDeadHold('reservation_expired')}
            busy={ctaPhase === 'submitting' || inlineConfirmBusy || replacingPaymentMethod}
            sticky={false}
          />
        ) : null}
        phone={WAVES_PHONE_DISPLAY} phoneHref={`tel:${WAVES_PHONE_TEL}`}
        callbackContent={<WebsiteCallbackButton token={token} />}
        textUsContent={textUsBelowAccept}
        canBook={(canShowSlotPicker || (multiHourManualScheduleAccept && !staleQuoteNote)) && cta.canAccept}
        bookLabel={multiHourManualScheduleAccept ? 'Approve Estimate →' : undefined}
        bookingTitle={multiHourManualScheduleAccept ? 'Approve Your Estimate' : undefined}
        reviewTitle={multiHourManualScheduleAccept ? 'Confirm Your Approval' : undefined}
        error={<EstimateErrorBanner error={error} />}
      />
    );
  }

  return (
    <Page website={websiteMode}>
      {readOnlyPreview ? <DraftPreviewBanner draft={adminDraftPreview} estimateId={data?.estimate?.id} /> : null}
      {estimateActionBar}
      <Header
        {...headerContactProps}
        serviceLabel={getServiceLabel(currentFrequency, estimate, pricing)}
        headline={headline}
        eyebrowOverride={glassPack?.eyebrow || null}
        // The booking-forward subline only belongs where booking is still on
        // the table — terminal and success states keep the plain hero.
        subline={fillGlassTokens(glassPack?.heroSub) || null}
      />

      {data.propertyGroup ? <PropertyGroupSwitcher group={data.propertyGroup} preview={readOnlyPreview} /> : null}

      {data.returnVisit ? <ReturnVisitStrip returnVisit={data.returnVisit} showAsk={!isRegulatedCertificateSurface} /> : null}

      {slotIssueInBooking ? null : slotIssueBanner}

      {measurementReviewBasis ? (
        <MeasurementReviewSheet
          token={token}
          measuredBasis={measurementReviewBasis}
          onClose={() => setMeasurementReviewBasis(null)}
        />
      ) : null}
      {softExitOpen ? (
        <SoftExitSheet
          token={token}
          expiresAt={estimate.expiresAt || null}
          changeEligible={data?.softExitChange === true}
          onClose={() => setSoftExitOpen(false)}
          // A decline is terminal: reload so the server's terminal state
          // (declined card, no CTAs) paints from truth, not local state.
          onDeclined={() => loadEstimate({ preserveSelection: true })}
        />
      ) : null}

      {/* Keep the captured payment form mounted during accept/requote so its
          authorization survives the round trip to the exact-total step. */}
      {(ctaPhase === 'review' || (ctaPhase === 'submitting' && inlineCardIntent)) && reservation ? (
        reviewContent
      ) : (
        <><CustomerNoteCard note={data.estimate.customerNote} /><PhotoAssessmentSection assessment={data.photoAssessment} hidePhotos={documentWalkthroughItems(data).length > 0} />
          {/* One-time mode toggle — only rendered when admin opted this
              estimate into the one-time option AND there's a non-zero
              one-time price to offer. Default mode is 'recurring' so
              estimates without the flag behave identically to before.
              Hidden for the no-slot (site-confirmation) commercial mode: its
              ranged price is a recurring concept, and a one-time accept there
              dead-ends — no slots exist, and the one-time card-hold/deposit
              gates require a booked appointment the customer can't pick. */}
          <EstimateModeChoice
            modeChoiceRef={modeChoiceRef} show={showModeChoice} tiered={tiered} offerTiers={offerTiers}
            serviceMode={serviceMode} onSelectOfferTier={onSelectOfferTier} disabled={ctaPhase === 'submitting'}
            estimate={estimate} pricing={pricing} tierCurrentRows={tierCurrentRows} tierCadenceIsDefault={tierCadenceIsDefault}
            pendingTier={pendingTier} tierCommitting={tierCommitting} optOut={optOut} tierCompanionKey={tierCompanionKey}
            confirmTierMove={confirmTierMove} cancelTierMove={cancelTierMove} onModeChange={resetForServiceModeChange}
          />

          {/* Glass (PR C): proof before price — continuous five-star ticker. */}
          {glassContent ? <GlassProofStrip reviews={featuredReviews} /> : null}

          <div id={PRICE_SECTION_ID} style={{ scrollMarginTop: 76 }}>
            {renderQuoteDetailCards()}
            <WhatYouPayBox box={whatYouPay} />
            <PriceFollowUps
              firstVisit={firstVisitLine}
              // The link exists only where this layout renders the Ask bar at its end.
              onAsk={glassContent && !isRegulatedCertificateSurface ? scrollToAskSection : null}
            />
          </div>

          {/* Waves AI panel + Ask bar render AFTER the price/plan (matches the
              server-rendered estimate's order: price → Waves AI → booking) so
              the customer sees the price first. Glass reorders per the
              approved section positioning (schedule directly after price;
              why-price-custom, reviews, app, Ask, and the lawn upsell follow
              below) — nothing holds this spot under glass since the member
              card was retired (owner 2026-08-04: a member's estimate goes
              price → slot picker → approve, with the member discount
              itemized in the price block itself). */}
          {glassContent ? null : aiPanelBlock}

          {data.consultationOffer ? <ConsultationOfferSection consultationOffer={data.consultationOffer} /> : null}
          {data.assessmentFirst ? <AssessmentFirstSection assessmentFirst={data.assessmentFirst} /> : null}

          {slotIssueInBooking ? (
            <div id={SLOT_ISSUE_SECTION_ID} style={{ scrollMarginTop: 76 }}>{slotIssueBanner}</div>
          ) : null}
          {bookingContent}

          {/* Pest visit-preference toggles ("Skip parts you don't need")
              live BELOW the schedule card (owner directive). Glass removes
              the customize section entirely — zero lifetime toggle clicks
              (owner directive); pre-checked defaults still apply. A fixed quote
              (a restart, a plan offer) shows none: PUT /preferences refuses it. */}
          {serviceMode === 'recurring' && !glassContent && !restartQuote && renderFlags.showPestRecurringAddOns === true
            ? services
              .filter((section) => section.isPest && section.isRecurring)
              .map((section) => {
                const frequency = selectedFrequencyForSection(section, selected);
                const addOns = Array.isArray(frequency?.addOns) ? frequency.addOns : [];
                if (!addOns.length) return null;
                return (
                  <AddOnsBlock
                    key={`${section.key}-visit-prefs`}
                    addOns={addOns}
                    selectedKeys={selectedAddOns[section.key] || new Set()}
                    onToggle={(key) => onToggleAddOn(section.key, key)}
                    disabled={ctaPhase === 'submitting'}
                  />
                );
              })
            : null}

          {existingAppointment ? (
            <ExistingAppointmentCard
                appointment={existingAppointment}
                secondsRemaining={countdownSeconds}
                holdLimitReached={holdLimitReached}
                onPickNewTime={() => recoverFromDeadHold('reservation_expired')}
                busy={ctaPhase === 'submitting' || inlineConfirmBusy || replacingPaymentMethod}
              />
          ) : null}

          <EstimatePromoCode
            promoCode={data.promoCode}
            token={token}
            staffView={readOnlyPreview}
            onApplied={() => {
              setCodeAppliedHere(true);
              loadEstimate({ preserveSelection: true }).catch(() => {});
            }}
            nextStep={promoCodeNextStep({
              readOnlyPreview,
              ctaPhase,
              consumerNoticeBlocked,
              canShowSlotPicker,
              selectedSlotId,
              hasPaymentSection: Boolean(paymentContent),
            })}
          />

          {paymentContent}

          <EstimateErrorBanner error={error} />

          {/* Beside the decision: under the Approve button once a time is
              picked, under the time list before that (owner 2026-11-21). */}
          {softExitLink}
          {textUsBelowAccept}

          {/* Glass-ordered tail (approved section positioning): why-price-
              custom with its lock-in CTA, reviews with the join CTA, the app
              section, Ask, then the lawn upsell — replaces both the
              aiPanelBlock spot above and the shared tail below. */}
          {glassContent ? (
            <>
              <WaveGuardIntelligenceCard intelligence={walkthroughState.effectiveIntelligence}
                address={estimate.address}
                copy={copy}
                showYourWork={data.showYourWork || null}
                mistingLayout={data.mistingLayout || null}
                roofPoints={data.roofPoints || null} exclusionStudio={data.exclusionStudio} fieldFindingPhoto={data.fieldFindingPhoto}
                noVisitLine={noVisitLine}
                lockInCta={canShowSlotPicker
                  ? <GlassSectionCta label="This price fits my home — lock it in →" onClick={promptPickTime} style={{ justifyContent: 'center' }} />
                  : null}
              />
              {/* GBP proof directly after the review quotes. The report
                  showcase card was removed from the estimate page entirely
                  (owner 2026-07-11). This branch's approved reviews-before-app
                  order is preserved. */}
              {/* GBP proof now rides inside CustomerReviews (owner 2026-08-08
                  — the standalone card read as a duplicate review section). */}
              <CustomerReviews onJoinNeighbors={canShowSlotPicker ? scrollToBookingSection : null} />
              <AppShowcaseCard onBookToday={canShowSlotPicker ? scrollToBookingSection : null} />
              {!isRegulatedCertificateSurface ? (
                <EstimateAskBar
            preview={readOnlyPreview}
                  token={token}
                  askToken={estimate.askToken}
                  selectedFrequency={selectedFrequency}
                  serviceMode={serviceMode}
                  chips={askChips}
                />
              ) : null}
              {softExitLink}
              <EstimateAddServiceRequestCard
                offer={offerCardOffer}
                requestState={addServiceRequestState}
                onRequest={handleAddServiceRequest}
                priced={pricedAddProps}
              />
            </>
          ) : null}
        </>
      )}

      {/* During slot review the booking section isn't rendered, so the app
          card's "Book today!" would scroll nowhere — drop it for that phase.
          The glass configure branch renders app + reviews in its own ordered
          tail above, so only the contact hatch + guarantee remain here. */}
      {glassContent && !(ctaPhase === 'review' && reservation) ? null : (
        <>
          <AppShowcaseCard onBookToday={canShowSlotPicker && !(ctaPhase === 'review' && reservation) ? scrollToBookingSection : null} />
          <CustomerReviews />
          {ctaPhase === 'review' && reservation ? null : softExitLink}
        </>
      )}
      {/* Sticky mobile book bar (glass, ≤640px via CSS): live price/period +
          slot-aware approve. Configure phase only — during slot review it
          would cover the confirm/cancel buttons. */}
      {glassContent && canShowSlotPicker && serviceMode === 'recurring' && !(ctaPhase === 'review' && reservation) ? (
        <GlassStickyBookBar
          // Hidden while a remove/restore confirm is open or while the Recurring /
          // One-Time choice is on screen so the bar never covers those controls.
          show={stickyBarPriced && !stickyBlockedByModeChoice && !((optOut.phase === 'preview' || optOut.phase === 'submitting') && optOut.quote)}
          slotMeta={selectedSlotMeta}
          onApprove={selectedSlotMeta ? scrollToPaymentSection : promptPickTime}
        />
      ) : null}
    </Page>
  );
}

// The area add-on refusals that mean "this estimate books nothing online right now" (the add-on gate is off, an add-on's
// yearly limit is reached or its history cannot be read, or the estimate cannot be accepted in this mode). They are NOT a
// taken slot: the page reloads and the server's own contact-the-office copy speaks, as for the Bermuda gate.
// The mosquito misting system's refusals (gate off; acceptance pending; a priced plan whose install amount cannot be read) are the
// same kind of permanent no-booking state, never a taken slot.
export function isAreaAddOnNoBookingCode(code) {
  return ['AREA_ADDONS_GATED', 'AREA_ADDON_YEARLY_LIMIT_REACHED', 'AREA_ADDON_HISTORY_UNAVAILABLE', 'AREA_ADDONS_ONE_TIME_ACCEPT_ONLY',
    'MOSQUITO_MISTING_GATED', 'MOSQUITO_MISTING_ACCEPT_PENDING', 'MOSQUITO_MISTING_INSTALL_UNRESOLVED'].includes(code);
}
