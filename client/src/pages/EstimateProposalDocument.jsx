import React, { useMemo, useState } from 'react';
import { WAVES_FL_LICENSE_LINE, WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } from '../constants/business';
import { fmtMoney, fmtMoneySigned } from '../lib/money';
import { RATE_REVIEW_TERMS_LINE, copyAllowedInScope, guaranteeScope, serviceGuaranteeScope, withoutClaimsOutsideScope } from '@estimate-copy-claims';
import { hasPurchasedTrenchingWarranty, hasIncludedReentryGuarantee, includedReentryTerms, retainOptInRenewalInTerms, INCLUDED_REENTRY_GUARANTEE_BULLET, PURCHASED_TRENCHING_WARRANTY_BULLET } from '@estimate-purchased-warranty';
import { CONTEXT_LINE as MONTHLY_AVERAGE_CONTEXT, monthlyText, buildMonthlyAverage, applicationMonthsBreakdown, planLabel as monthlyAveragePlanLabel } from '@estimate-monthly-average';
import {
  glassCtaMicroForKeys,
  glassRowInclusions,
  glassServiceSlug,
  withTreeShrubPalmBullet,
} from '../lib/estimate-glass-copy';
import { commercialTermRows, proposalHasAuthoredTerms } from '../lib/proposal-sections';
import { formatLineBasis, showsLineBasis } from '@proposal-bid';
import { formatETDateTime } from '../lib/timezone';
import { MISTING_LEGEND_KEYS, mistingLayoutCountsLine } from '../lib/mistingLayoutCounts';
import { pumpLoad, pumpNotice } from '../lib/mistingLayoutLimits';
import ExclusionWorkDiagram, { hasExclusionStudio, pdfVisualFailureCount } from '../components/estimate/ExclusionWorkDiagram';
import WalkthroughPhotosStrip, { documentWalkthroughItems, shouldShowDocIntelligence } from '../components/estimate/WalkthroughPhotosStrip';
import FieldFindingPhotoCard from '../components/estimate/FieldFindingPhotoCard';
import CustomerNoteCard from '../components/estimate/CustomerNoteCard';
import { mistingRefillLine } from '../lib/mistingPlanText';
import { MISTING_SWATCH } from '../components/estimate/MistingLegend';
import { estimateCard, estimateInnerBox } from '../components/estimate/cardStyles';
import { resolveApiAssetUrl } from '../utils/apiAssetUrl';
import { FieldDocument, FieldMasthead, FieldTitle } from '../components/FieldDocument';
import { ACCEPT_MODE_LABELS, NextSteps, acceptanceModeOf, mailtoHref, resolveDocNextSteps } from './estimateDocumentNextSteps';

// Work-order style estimate document (owner direction 2026-08-07, modeled on
// ServiceReportDocument): this is what renders whenever the estimate is
// captured as a PDF — the customer Download button, the admin proposal.pdf
// download, and the proposal email attachment all serve this document once
// GATE_ESTIMATE_DOC_PDF is on (the legacy pdfkit proposal remains the
// fallback for every render failure).
//
// SCOPE — "what you'd be buying", on paper. The document answers the four
// questions a proposal recipient actually asked us (2026-08-07 call):
// what's included, what does it cost on what cadence, how was the price
// determined, and what are the terms. It deliberately does NOT reproduce
// the interactive page's configurator, scheduler, reviews, or app showcase
// — those live online, and every copy of this document links there.
//
// Content rules: pricing lines come verbatim from the server's normalized
// proposal block (the SAME normalizeProposal lines the legacy pdfkit
// document prints — the two documents can never quote different numbers).
// Inclusions/terms come only from the shipped glass copy stacks; the
// commercial identity swaps in the commercial stack, which carries no
// residential guarantee claims.

const NAVY = '#04395E';
const INK = '#04395E'; // sheet ink (theme-doc DOC.ink)
const MUTED = '#3F4A65'; // DOC.muted
const LINE = '#D8D0C0'; // DOC.borderStrong
const PORTAL_FALLBACK = 'https://portal.wavespestcontrol.com';

// Tappable actions (owner 2026-10-19: the emailed PDF must be clickable for a
// customer who cannot open the estimate link). Plain anchors: Chromium's
// page.pdf keeps each one as a PDF link annotation, so the buttons, phone and
// email work inside a phone's PDF viewer as well as on screen.
function DocButton({ href, primary = false, children, testId }) {
  return (
    <a
      href={href}
      data-testid={testId}
      style={{
        display: 'inline-block',
        padding: '8px 16px',
        borderRadius: 8,
        border: `1.5px solid ${NAVY}`,
        background: primary ? NAVY : '#fff',
        color: primary ? '#fff' : NAVY,
        // 14px: the repo's floor for customer-surface text (codex #6343 r1).
        fontSize: 14,
        fontWeight: 700,
        textDecoration: 'none',
        lineHeight: 1.3,
      }}
    >
      {children}
    </a>
  );
}

export { ACCEPT_MODE_LABELS, acceptanceModeOf };

export function SetupFeeBlock({ proposal }) {
  const setupFeeDisplay = proposal ? proposal.setupFeeDisplay : null;
  if (!setupFeeDisplay || !(Number(setupFeeDisplay.amount) > 0)) return null;
  const firstVisitTotal = Number(setupFeeDisplay.firstVisitTotal);
  return (
    <div
      data-setup-fee-display=""
      style={{
        padding: '5px 0 6px',
        borderBottom: `1px solid ${LINE}`,
        fontSize: 11.5,
        lineHeight: 1.5,
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <div data-setup-fee-line="" style={{ color: INK }}>
        One-time setup: <strong style={{ color: NAVY }}>{fmtMoney(setupFeeDisplay.amount)}</strong>
        {setupFeeDisplay.waivedWithPrepay === true ? (
          <span style={{ color: MUTED }}> (waived if you prepay the year)</span>
        ) : null}
      </div>
      {Number.isFinite(firstVisitTotal) && firstVisitTotal > 0 ? (
        <div data-first-visit-total-line="" style={{ color: NAVY, fontWeight: 700, marginTop: 2 }}>
          First visit total: {fmtMoney(firstVisitTotal)}
        </div>
      ) : null}
    </div>
  );
}

function DocActions({ cta, authoredProposal, estimateUrl, estimateNumber, acceptanceMode = 'standard_slot_pick' }) {
  const { primaryLabel } = resolveDocNextSteps({ cta, authoredProposal, acceptanceMode });
  return (
    <div className="doc-keep" data-testid="doc-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
      {primaryLabel ? <DocButton href={estimateUrl} primary testId="doc-action-online">{primaryLabel}</DocButton> : null}
      <DocButton href={WAVES_SUPPORT_PHONE_TEL} testId="doc-action-call">Call {WAVES_SUPPORT_PHONE_DISPLAY}</DocButton>
      <DocButton href={mailtoHref(estimateNumber)} testId="doc-action-email">Email us</DocButton>
    </div>
  );
}

// Shared ET formatter (lib/timezone) — no parallel date utility here.
function formatAcceptedAt(value) {
  if (!value || Number.isNaN(new Date(value).getTime())) return '';
  return formatETDateTime(value, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}

// Same precedence as ServiceReportDocument.portalBase: the headless renderer
// reaches this page through an internal hostname, so window.location.origin
// would bake a non-customer host into the document — the server's canonical
// publicOrigin (shipped on mode=pdf /data payloads) wins.
function portalBase(publicOrigin) {
  const canonical = String(publicOrigin || '').trim().replace(/\/+$/, '');
  if (canonical) return canonical;
  if (typeof window !== 'undefined' && window.location?.origin) return window.location.origin;
  return PORTAL_FALLBACK;
}

// Two formatters, selected by FIELD — never by sniffing the value (codex
// pre-push r4b: a created_at instant landing exactly on 00:00:00Z would
// otherwise format in UTC and display a day off for ET evening sends).
//
// fmtInstant: real timestamps (created_at) format in ET like every
// customer surface (AGENTS.md timezone discipline).
function fmtInstant(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', {
    timeZone: 'America/New_York',
    month: 'long', day: 'numeric', year: 'numeric',
  });
}

// fmtValidThrough: expires_at is usually an instant (send stamp = now+7d,
// formatted in ET), but date-ONLY values (legacy rows, operator-entered
// dates — the legacy PDF's formatDisplayDate deliberately preserves them
// as calendar dates) format in UTC so "valid through Sept 6" never renders
// as Sept 5. The heuristic is confined to THIS field, where a bare date or
// UTC-midnight value genuinely is a calendar date.
function fmtValidThrough(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const isCalendarDate = /T00:00:00(\.000)?(Z|\+00:00)$/.test(String(value))
    || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));
  return date.toLocaleDateString('en-US', {
    timeZone: isCalendarDate ? 'UTC' : 'America/New_York',
    month: 'long', day: 'numeric', year: 'numeric',
  });
}

function fmtPhone(value) {
  const digits = String(value || '').replace(/\D/g, '').replace(/^1/, '');
  if (digits.length !== 10) return value || '';
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

// Annual visit count for a line's cadence — drives the pest inclusions
// stack's "Protected N× a year" bullet. per_application lines carry their
// own count; unknown cadences return null and the stack falls back to its
// default visit count.
const FREQUENCY_VISITS = {
  weekly: 52, bi_weekly: 26, twice_monthly: 24, monthly: 12, bi_monthly: 6,
  quarterly: 4, semi_annual: 2, annual: 1,
};

function acceptedFrequencyKeyOf(data) {
  const est = data && data.estimate ? data.estimate : {};
  const acc = data && data.acceptance ? data.acceptance : {};
  return String(est.acceptedFrequencyKey || acc.selectedFrequency || '').trim();
}

function matchingPricingFrequency(data) {
  const freqs = data && data.pricing && Array.isArray(data.pricing.frequencies) ? data.pricing.frequencies : [];
  if (!freqs.length) return null;
  const acceptedKey = acceptedFrequencyKeyOf(data);
  if (acceptedKey) {
    const byKey = freqs.find((f) => f && (f.key === acceptedKey || f.billingFrequencyKey === acceptedKey));
    if (byKey) return byKey;
  }
  if (freqs.length === 1) return freqs[0];
  const totals = data.proposal && data.proposal.totals ? data.proposal.totals : null;
  const annual = totals ? Number(totals.annualRecurring) : 0;
  return annual > 0 ? (freqs.find((f) => f && Math.abs(Number(f.annual) - annual) < 0.01) || null) : null;
}

function pestVisitsFromPricing(data) {
  const match = matchingPricingFrequency(data);
  if (!match) return null;
  const rows = Array.isArray(match.perServiceTreatments) ? match.perServiceTreatments : [];
  const pestRow = rows.find((r) => r && r.service === 'pest_control');
  const visits = Number(pestRow?.visitsPerYear ?? match.visitsPerYear);
  if (Number.isFinite(visits) && visits > 0) return Math.round(visits);
  return FREQUENCY_VISITS[match.key] || null;
}

function inclusionVisitsForLine(item, isSynthesized, data) {
  if (item.frequency === 'per_application') return Number(item.visitsPerYear) || null;
  if (isSynthesized && item.frequency === 'monthly') {
    const explicit = Number(item.visitsPerYear);
    return explicit > 0 ? explicit : pestVisitsFromPricing(data);
  }
  return FREQUENCY_VISITS[item.frequency] || null;
}

// The palms the shrub price includes. The server stamps one count
// (stampTreeShrubPalmCount) on every Tree & Shrub row, plan combinations
// included, or on the frequency itself when a shrub card has no rows.
function pricedPalmCount(data) {
  const pricing = data?.pricing || {};
  const frequencies = [pricing, ...(pricing.services || [])]
    .flatMap((group) => (group?.frequencies || []).map((freq) => ({ service: group.key || freq?.serviceCategory, ...freq })));
  const holders = [...frequencies, ...(pricing.serviceCadenceCombos || [])]
    .flatMap((holder) => [...(holder?.perServiceTreatments || []), holder]);
  return holders.find((holder) => Number.isInteger(holder?.palmCount) && holder.palmCount > 0
    && glassServiceSlug(holder.service || holder.label) === 'tree_shrub')?.palmCount ?? null;
}

function inclusionItemsForRecurringLine(slug, item, isSynthesized, data, rowScope) {
  const visits = inclusionVisitsForLine(item, isSynthesized, data);
  const stack = proposalInclusions(glassRowInclusions(slug, visits, false), rowScope);
  if (!stack) return null;
  // An authored proposal's line may cover other work, so only our own priced line names its palms.
  const items = slug === 'tree_shrub' && isSynthesized ? withTreeShrubPalmBullet(stack, pricedPalmCount(data)) : stack;
  if (isSynthesized && item.frequency === 'monthly' && !visits) {
    const filtered = items.filter((line) => !/^Protected \d+× a year\b/.test(line));
    return filtered.length ? filtered : null;
  }
  return items;
}

function InfoRow({ label, children }) {
  if (children == null || children === '') return null;
  return (
    <div className="field-info-row" style={{ display: 'flex', gap: 8 }}>
      <span className="field-info-label">{label}</span>
      <span className="field-info-value">{children}</span>
    </div>
  );
}

function SectionHeader({ children }) {
  return (
    <div className="doc-keep-with-next field-section-heading" style={{
      borderBottom: `1.5px solid ${NAVY}`, margin: '14px 0 6px', paddingBottom: 3,
      color: NAVY, fontSize: 10.5, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase',
    }}>{children}</div>
  );
}

function Bullet({ children }) {
  return (
    <div className="field-document-bullet" style={{ display: 'flex', gap: 7, padding: '1.5px 0', color: INK }}>
      <span aria-hidden="true" style={{ color: MUTED }}>&bull;</span>
      <span>{children}</span>
    </div>
  );
}

const SCOPE_BREADTH = { none: 0, satisfaction: 1, all: 2 };
function narrowerScope(a, b) {
  if (!a) return b;
  return SCOPE_BREADTH[b] < SCOPE_BREADTH[a] ? b : a;
}

function proposalInclusions(items, scope = 'all') {
  if (!Array.isArray(items)) return null;
  const visible = items.filter((line) => copyAllowedInScope(line, scope));
  return visible.length ? visible : null;
}

function filterOneTimeDocCopy(copy, item, rowScope) {
  if (!copy || !Array.isArray(copy.includes) || !copy.includes.length) return null;
  if (rowScope === 'all') {
    return { outcome: copy.outcome || null, items: copy.includes, terms: copy.terms || null };
  }
  const retainPurchasedWarranty = hasPurchasedTrenchingWarranty(item);
  const retainReentry = hasIncludedReentryGuarantee(item);
  const reentryTerms = includedReentryTerms(item);
  const items = copy.includes.filter((line) => (
    (retainPurchasedWarranty && line === PURCHASED_TRENCHING_WARRANTY_BULLET)
    || (retainReentry && line === INCLUDED_REENTRY_GUARANTEE_BULLET)
    || copyAllowedInScope(line, rowScope)
  ));
  if (!items.length) return null;
  const outcome = copy.outcome && copyAllowedInScope(copy.outcome, rowScope) ? copy.outcome : null;
  const terms = copy.terms && (copyAllowedInScope(copy.terms, rowScope) || (reentryTerms && copy.terms === reentryTerms))
    ? copy.terms
    : retainOptInRenewalInTerms(copy.terms, item, (t) => withoutClaimsOutsideScope(t, rowScope));
  return { outcome, items, terms };
}

function normalizeOneTimeDesc(value) {
  return String(value || '').trim().toLowerCase();
}

function indexPrintedOneTimeLines(buildings) {
  const printedByDesc = new Map();
  for (const building of buildings) {
    for (const li of (building.lineItems || [])) {
      if (li && li.frequency === 'one_time') {
        const key = normalizeOneTimeDesc(li.description);
        if (key) printedByDesc.set(key, li);
      }
    }
  }
  return printedByDesc;
}

function matchPrintedOneTimeLine(label, printedByDesc) {
  const normalized = normalizeOneTimeDesc(label);
  return printedByDesc.get(normalized)
    || printedByDesc.get(`${normalized} (included)`)
    || printedByDesc.get('one-time service')
    || null;
}

function buildOneTimeInclusionStacks(buildings, oneTimeItems, scope, isSynthesized) {
  if (!isSynthesized || !Array.isArray(oneTimeItems) || !oneTimeItems.length) return [];
  const printedByDesc = indexPrintedOneTimeLines(buildings);
  if (!printedByDesc.size) return [];
  const keyCounts = new Map();
  const stacks = [];
  for (const row of oneTimeItems) {
    if (!row?.copy?.includes?.length) continue;
    const label = String(row.label || row.name || '').trim();
    const matchedLine = matchPrintedOneTimeLine(label, printedByDesc);
    if (!matchedLine) continue;
    const rowScope = serviceGuaranteeScope(scope, matchedLine.termsScope || row.termsScope);
    const filtered = filterOneTimeDocCopy(row.copy, row, rowScope);
    if (!filtered) continue;
    // Server resolveOneTimeRowCopies already subsumes component rows and
    // deliberately preserves separate purchased jobs sharing a copy pack
    // (e.g., weed treatment + lawn pest treatment); keep each row distinct.
    const baseKey = row.copy.key || normalizeOneTimeDesc(label) || 'service';
    const seen = keyCounts.get(baseKey) || 0;
    keyCounts.set(baseKey, seen + 1);
    stacks.push({
      key: seen === 0 ? `one-time-${baseKey}` : `one-time-${baseKey}-${seen + 1}`,
      title: label ? `What ${label} includes` : 'What this service includes',
      outcome: filtered.outcome,
      items: filtered.items,
      terms: filtered.terms,
    });
  }
  return stacks;
}

export function proposalMakesNoGuaranteeClaim(data = {}) {
  return typeof data?.proposal?.noGuaranteeClaims === 'boolean'
    ? data.proposal.noGuaranteeClaims
    : data?.estimate?.noGuaranteeClaims === true;
}

// The document's guarantee scope ('all' | 'satisfaction' | 'none') for the
// lines that cover the whole document, from the server's decisions about the
// rows it prints: an authored (commercial), rodent or mixed-neutral proposal
// keeps only "satisfaction guaranteed". The page's own decision also counts:
// it sees engine commercial marks that the printed rows drop.
export function proposalGuaranteeScope(data = {}) {
  const proposal = data?.proposal;
  return guaranteeScope({
    noGuaranteeClaims: proposalMakesNoGuaranteeClaim(data),
    noEstimateWideGuarantee: (proposal && typeof proposal === 'object' && proposal.noEstimateWideGuarantee === true)
      || data?.estimate?.noEstimateWideGuarantee === true,
  });
}

function DocumentVisualSlot({ mistingLayout, misting, exclusionStudio, onExclusionError, estimate, satelliteFailed, onSatelliteError }) {
  if (mistingLayout) return misting;
  if (exclusionStudio) return <div style={{ marginTop: 10 }}><ExclusionWorkDiagram studio={exclusionStudio} address={estimate.address} variant="document" onImageError={onExclusionError} /></div>;
  if (!estimate.satelliteUrl || satelliteFailed) return null;
  return <img src={resolveApiAssetUrl(estimate.satelliteUrl)} alt={`Satellite view of ${estimate.address || 'the property'}`} style={{ marginTop: 8, width: '100%', maxHeight: 260, objectFit: 'cover', borderRadius: 10, border: `1px solid ${LINE}` }} onError={onSatelliteError} />;
}

function DocumentStandaloneVisual({ intelligence, misting, exclusionStudio, data, address, onExclusionError, onFieldFindingError }) {
  const fieldFindingPhoto = data?.fieldFindingPhoto || null;
  const findingEl = (
    <>
      <CustomerNoteCard note={data?.estimate?.customerNote} variant="document" />
      {fieldFindingPhoto && <FieldFindingPhotoCard photo={fieldFindingPhoto} variant="document" onImageError={onFieldFindingError} />}
    </>
  );
  if (intelligence) return findingEl;
  if (misting) return <>{findingEl}{misting}</>;
  if (!exclusionStudio) return findingEl;
  return (
    <>
      {findingEl}
      <div style={estimateCard({ padding: 16, marginBottom: 0, marginTop: 14 })}>
        <SectionHeader>Confirmed exclusion work plan</SectionHeader>
        <div style={{ marginTop: 8 }}><ExclusionWorkDiagram studio={exclusionStudio} address={address} variant="document" onImageError={onExclusionError} /></div>
      </div>
    </>
  );
}

export default function EstimateProposalDocument({ data, token }) {
  const estimate = data?.estimate || {};
  const proposal = data?.proposal || null;
  const cta = data?.cta || {};
  const acceptanceMode = acceptanceModeOf(data);
  const totals = proposal?.totals || {};
  const isCommercial = cta.commercialProposal === true
    || cta.commercialAutoPriced === true
    // Scoped one-time commercial rows: commercial document identity (title,
    // terms-neutral line) — never pestRecurringOnly (codex #3594 r2 P1).
    || cta.commercialOneTimePriced === true
    || String(estimate.category || '').toUpperCase() === 'COMMERCIAL';
  const authoredProposal = proposal?.enabled === true;
  const buildings = Array.isArray(proposal?.buildings) ? proposal.buildings : [];
  const multiBuilding = buildings.length > 1;
  // "How your price was built" comes from the ESTIMATOR's inputs (satellite
  // measurement, property specs). An authored proposal's lines and prices are
  // operator-entered and may have nothing to do with those inputs, so the
  // section would claim a methodology that didn't set this price — omit it
  // for authored proposals (codex #3281 r4). Synthesized/engine-priced
  // documents keep it: there the claim is true.
  const intelligence = authoredProposal ? null : (estimate.intelligence || null);

  // The misting system plan's own facts, from the page's pricing section (/data pricing.services, key mosquito_misting): the
  // refill line prints under the plan's line and the install's "21 nozzles · 2 risers" under the install's line (owner
  // 2026-10-30, items D and the install detail). Empty for every estimate without the plan, so nothing else changes.
  const mistingSection = (Array.isArray(data?.pricing?.services) ? data.pricing.services : []).find((section) => section?.key === 'mosquito_misting') || null;
  const mistingRefillText = mistingRefillLine(mistingSection?.refill);
  const mistingInstallDetails = new Map(
    (mistingSection?.oneTimeContribution?.items || [])
      .filter((row) => row?.label && row?.detail)
      .map((row) => [row.label, row.detail]),
  );
  const isMistingPlanLine = (item) => !!mistingSection && item?.frequency !== 'one_time' && /^Mosquito Misting Service Plan\b/.test(String(item?.description || ''));

  // Failed-image accounting for the render pipeline (parity with
  // ServiceReportDocument): the satellite snapshot is the one remote image;
  // if it fails it drops itself and reports through the counter the
  // renderer reads.
  const [satelliteFailed, setSatelliteFailed] = useState(false);
  // Saved misting layout sketch (GATE_MISTING_LAYOUT_DESIGNER, /data `mistingLayout`): a remote image counted the
  // same way, in the satellite photo's place. Absent key = the satellite photo and its count, exactly as before.
  const [mistingFailed, setMistingFailed] = useState(false); const [exclusionFailed, setExclusionFailed] = useState(false); const [fieldFindingFailed, setFieldFindingFailed] = useState(false); const [walkthroughFailed, setWalkthroughFailed] = useState(0);
  const mistingLayout = data?.mistingLayout?.imageUrl ? data.mistingLayout : null; const exclusionStudio = hasExclusionStudio(data?.exclusionStudio) ? data.exclusionStudio : null; const walkthroughItems = documentWalkthroughItems(data);
  if (typeof window !== 'undefined') {
    window.__WAVES_PDF_IMAGE_FAILURES = pdfVisualFailureCount({ mistingLayout, mistingFailed, exclusionStudio, exclusionFailed, data, fieldFindingFailed, satelliteFailed }) + walkthroughFailed;
  }

  // Distinct service stacks across the proposal lines. Commercial estimates
  // read the commercial PEST stack only when the server classified this
  // proposal's recurring lines as pest work (proposal.pestRecurringOnly —
  // truth-scope rule: a termite/rodent/mixed commercial proposal shows its
  // line items with NO inclusions claims). Residential lines map per-line
  // through glassServiceSlug; unmappable lines simply contribute no stack.
  const pestRecurringOnly = proposal?.pestRecurringOnly === true;
  // Authored proposal terms GOVERN — the operator may have written a
  // 12-month commitment, written-notice cancellation, or per-visit interior
  // billing, and any canned inclusions bullet beside them could state the
  // opposite (codex #3281 r1). Terms present → no inclusions stacks at all;
  // the line items + authored terms speak for themselves. The structured
  // commercialTerms block (slice 1A-i) is authored terms in exactly that
  // sense, so it suppresses the stacks the same way.
  const authoredTermsPresent = proposalHasAuthoredTerms(proposal);
  // Structured agreement sections (slice 1A-i/ii) — all optional; a legacy
  // proposal renders this document exactly as before. Programs carry their
  // OWN authored inclusions, so they suppress the canned stacks like
  // authored terms do.
  const programList = Array.isArray(proposal?.programs) ? proposal.programs : [];
  const propertyScopeItems = proposal?.propertyScope?.items || [];
  const correctiveWork = Array.isArray(proposal?.correctiveWork) ? proposal.correctiveWork : [];
  const responsibilities = Array.isArray(proposal?.customerResponsibilities)
    ? proposal.customerResponsibilities : [];
  const termRows = commercialTermRows(proposal?.commercialTerms, { recurring: Number(totals.annualRecurring) > 0 });
  // Document mode classifies the normalized proposal rows it actually prints.
  // An explicit false matters too: the ordinary page may classify a different
  // current service mix than a retained proposal itemization. Older payloads
  // keep the estimate-level flag as their compatibility fallback.
  const scope = proposalGuaranteeScope(data);
  const oneTimeBreakdownItems = data?.pricing?.oneTimeBreakdown?.items;
  const isSynthesized = proposal?.synthesized === true && !authoredProposal;
  const inclusionStacks = useMemo(() => {
    if (authoredTermsPresent || programList.length) return [];
    const oneTimeStacks = buildOneTimeInclusionStacks(buildings, oneTimeBreakdownItems, scope, isSynthesized);
    // Each stack states its own service's terms: commercial work carries
    // only its satisfaction clause, and a residential line the server's
    // termsScope (an unstamped line follows the document).
    if (isCommercial) {
      const stack = pestRecurringOnly ? glassRowInclusions('commercial_pest') : null;
      const items = proposalInclusions(stack, serviceGuaranteeScope(scope, 'satisfaction'));
      const commercialStacks = items ? [{ key: 'commercial_pest', title: 'What your commercial pest service includes', items }] : [];
      return [...commercialStacks, ...oneTimeStacks];
    }
    const recurringLines = buildings
      .flatMap((building) => (building.lineItems || []))
      .filter((item) => item.frequency !== 'one_time')
      .map((item) => ({ item, slug: glassServiceSlug(String(item.description || '')) }))
      .filter(({ slug }) => slug);
    // A stack speaks for every line it covers: the narrowest of their scopes.
    const slugScopes = new Map();
    for (const { item, slug } of recurringLines) {
      slugScopes.set(slug, narrowerScope(slugScopes.get(slug), serviceGuaranteeScope(scope, item.termsScope)));
    }
    const seen = new Map();
    for (const { item, slug } of recurringLines) {
      if (seen.has(slug)) continue;
      const items = inclusionItemsForRecurringLine(slug, item, isSynthesized, data, slugScopes.get(slug));
      if (items) seen.set(slug, { key: slug, title: 'What this service includes', items });
    }
    return [...seen.values(), ...oneTimeStacks];
  }, [isCommercial, pestRecurringOnly, authoredTermsPresent, buildings, programList, scope, oneTimeBreakdownItems, isSynthesized, data]);

  // Terms line — only claims the estimate page itself already makes for the
  // same services. Authored terms govern (neutral line beside them, never a
  // competing plan claim). Commercial PEST plans get the commercial terms;
  // other commercial work stays terms-neutral. Residential recurring
  // resolves through glassCtaMicroForKeys off the actual line services —
  // the SAME distinct-micros rule the live page applies, so a lawn or
  // rodent document never prints the pest callbacks/guarantee line the
  // page deliberately withholds (codex #3281 r1). One-time-only (no
  // recurring lines) resolves to the neutral line the same way.
  // A termite (or unclassifiable) estimate makes no guarantee claim: the
  // server's proposal.noGuaranteeClaims decision, based on the normalized
  // rows this document renders.
  const NEUTRAL_TERMS = scope === 'none' ? 'Licensed & insured' : 'Licensed & insured · Satisfaction guaranteed';
  const recurringLineDescriptions = buildings
    .flatMap((b) => (b.lineItems || []))
    .filter((li) => li.frequency !== 'one_time')
    .map((li) => String(li.description || ''));
  // Programs are authored content: their inclusions state the plan terms,
  // so the canned no-long-term-contract claim must not print beside them
  // (codex 1A-ii r3d).
  // The terms line speaks for the whole document, so a no-guarantee estimate
  // prints the neutral line on every path, as its estimate emails do.
  const termsLine = (scope !== 'all' || authoredTermsPresent || programList.length > 0)
    ? NEUTRAL_TERMS
    : isCommercial
      // Structural terms only — commercial accepts run the MANUAL invoicing
      // lane (commercial_manual_billing), so no billing-method claims here
      // (codex #3281 r2).
      ? (pestRecurringOnly
        ? 'No long-term contract · Licensed & insured · Satisfaction guaranteed'
        : NEUTRAL_TERMS)
      : recurringLineDescriptions.length === 0
        ? NEUTRAL_TERMS
        : glassCtaMicroForKeys(recurringLineDescriptions);

  // Annual rate review disclosure (owner ruling 2026-09-30): appended to the
  // terms line under the SAME scope rule the money-back guarantee keys on —
  // every printed line carries the recurring residential plan terms (scope
  // 'all': pest, lawn, mosquito, tree & shrub) and at least one line recurs
  // — never beside authored, program or commercial terms. A termite-only
  // ('none'), rodent or commercial ('satisfaction') or one-time-only
  // document never prints it (no rate to review).
  //
  // Which lines carry the plan terms is the SERVER's call, never a client
  // reclassification of descriptions (codex #5434 r1 P1: "Weed Control" is
  // a lawn row to the server and nothing to glassServiceSlug): the
  // projected proposal.rateReviewTermsEligible — the pdfkit fallback's own
  // decision (proposalRateReviewTermsEligible), so the two renderers cannot
  // drift — and, for a payload without it (the dev harness), the stamped
  // per-line termsScope under the document's scope. The structural checks
  // mirror estimate-pdf.js termsBlock's cannedTermsAllowed.
  const recurringLines = buildings
    .flatMap((b) => (b.lineItems || []))
    .filter((li) => li.frequency !== 'one_time');
  const linesCarryPlanTerms = typeof proposal?.rateReviewTermsEligible === 'boolean'
    ? proposal.rateReviewTermsEligible
    : recurringLines.every((li) => serviceGuaranteeScope(scope, li.termsScope) === 'all');
  const rateReviewEligible = scope === 'all'
    && !isCommercial
    && !authoredTermsPresent
    && programList.length === 0
    && recurringLines.length > 0
    && linesCarryPlanTerms;
  const termsLineText = rateReviewEligible ? `${termsLine} · ${RATE_REVIEW_TERMS_LINE}` : termsLine;

  // Combined plan totals ("$X/mo" / "$X/yr") are prohibited on customer-facing
  // estimate surfaces (AGENTS.md "Per application price copy"); commercial
  // proposals are the exemption. Mirrors estimate-pdf.js's suppressPlanTotals
  // + totalsBlock exactly: a synthesized per-application proposal prints its
  // per-application line items and NO recurring roll-up, monthly equivalent,
  // or first-year fold-in — one-time work (a single real charge) and its tax
  // still print, with a plain "Total".
  const quotesPerApp = buildings.some((b) => (b.lineItems || []).some((li) => li.frequency === 'per_application'));
  const suppressPlanTotals = !authoredProposal && quotesPerApp;
  // Taxable-line identification (codex #3281 r3) — parity with the pdfkit
  // document it replaces: a mixed taxable/exempt proposal marks each taxed
  // amount with '*', prints the rate beside the tax total, and explains the
  // marker, so the customer can verify the calculation line by line.
  const anyTaxableLine = buildings.some((b) => (b.lineItems || []).some((li) => li.taxable === true))
    || correctiveWork.some((work) => work.taxable === true)
    || programList.some((program) => program.taxable === true);
  const taxRatePct = Number(totals.taxRate) > 0 ? (Number(totals.taxRate) * 100).toFixed(2) : null;
  // Monthly average (owner 2026-10-20): "$X a month" under
  // each per-application line, plus one plan line when there are two or more
  // services. The server sends the inputs only when the gate is on and the
  // lines reconcile to the stored monthly total; the shared builder (also used
  // by the email) then yields per-service averages that add up to the plan
  // average to the cent. The per-application price stays the price.
  const monthlyAverage = (() => {
    const inputs = proposal?.monthlyAverage;
    if (!inputs || authoredProposal || isCommercial || !quotesPerApp) return null;
    const lines = buildings.flatMap((b) => (b.lineItems || [])).filter((li) => li.frequency !== 'one_time');
    if (lines.length === 0 || !lines.every((li) => li.frequency === 'per_application')) return null;
    const model = buildMonthlyAverage({
      services: lines.map((li, i) => ({
        key: String(i),
        label: li.description,
        perApplication: li.amount,
        visits: li.visitsPerYear,
      })),
      planMonthly: inputs.planMonthly,
      credit: inputs.credit || null,
      bundleDiscountPct: inputs.bundleDiscountPct || 0,
    });
    if (!model) return null;
    return { model, byLine: new Map(lines.map((li, i) => [li, model.services[i]])), oneTime: inputs.oneTime || null };
  })();
  // The page's "What you pay" rows (the months with the spaced service and the other
  // months), from the same shared function, only for the plan shape it covers.
  const applicationMonths = monthlyAverage ? applicationMonthsBreakdown(monthlyAverage.model) : null;
  const showRecurringTotals = !suppressPlanTotals && Number(totals.annualRecurring) > 0;
  const showGrandTotal = !suppressPlanTotals || Number(totals.annualRecurring) <= 0;
  const grandTotalLabel = Number(totals.annualRecurring) > 0 ? 'First-year total' : 'Total';

  const estimateUrl = `${portalBase(data?.publicOrigin)}/estimate/${encodeURIComponent(token || estimate.token || '')}`;
  const docTitle = authoredProposal
    ? (proposal.title || 'Commercial Service Proposal')
    : (isCommercial ? 'Commercial Service Estimate' : 'Service Estimate');
  const validThroughText = fmtValidThrough(proposal.validThrough || estimate.expiresAt);
  const estimateNumber = estimate.slug
    || String(estimate.id || '').split('-')[0].toUpperCase()
    || '';

  // GATE_MISTING_LAYOUT_DESIGNER: the staff-drawn misting layout (server /data `mistingLayout`, document render only;
  // absent with the gate off, no saved layout, no misting system, or a layout drawn for another address). The drawing is
  // plain; its title, counts, legend and concept note sit in the estimate card around it (the estimate template's card
  // and inner box). It takes the satellite photo's place in the document, same position, and the separate satellite photo
  // is not shown then. A layout image that fails to load drops the whole card and counts as a failed image.
  // Over what one pump runs (Pynamite: 60 nozzles, 120 with a Zone Kit): every nozzle plus every riser, from the saved counts.
  const mistingPumpNotice = mistingLayout ? pumpNotice(pumpLoad(mistingLayout.counts?.nozzles, mistingLayout.counts?.risers)) : null;
  const misting = mistingLayout && !mistingFailed ? (
    <div className="doc-keep" data-testid="doc-misting-layout" style={estimateCard({ padding: 16, marginBottom: 0, marginTop: 14 })}>
      <SectionHeader>Proposed misting layout</SectionHeader>
      <div style={estimateInnerBox({ marginTop: 8, padding: 6 })}>
        <img
          src={mistingLayout.imageUrl}
          alt={`Proposed misting layout for ${mistingLayout.address || estimate.address || 'the property'}`}
          style={{ display: 'block', width: '100%', maxHeight: 640, objectFit: 'contain', borderRadius: 8 }}
          onError={() => setMistingFailed(true)}
        />
      </div>
      <p style={{ margin: '8px 0 0', fontSize: 11.5, lineHeight: 1.5, color: INK }}>{mistingLayoutCountsLine(mistingLayout.counts)}</p>
      {mistingPumpNotice ? (
        <p data-testid="doc-misting-pump-notice" style={{ margin: '4px 0 0', fontSize: 11.5, lineHeight: 1.5, fontWeight: 700, color: mistingPumpNotice.level === 'red' ? '#B91C1C' : '#92400E' }}>{mistingPumpNotice.text}</p>
      ) : null}
      <ul data-testid="doc-misting-legend" aria-label="Legend" style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'flex', flexWrap: 'wrap', gap: '3px 16px' }}>
        {MISTING_LEGEND_KEYS.map((k) => (
          <li key={k.key} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 10.5, lineHeight: 1.4, color: MUTED }}>
            <i aria-hidden="true" style={{ display: 'inline-block', flexShrink: 0, boxSizing: 'content-box', width: 8, height: 8, ...MISTING_SWATCH[k.key] }} />
            {k.label}
          </li>
        ))}
      </ul>
      <p style={{ margin: '6px 0 0', fontSize: 11, lineHeight: 1.5, color: MUTED }}>Concept layout — final placement at the design visit and install.</p>
    </div>
  ) : null;

  return (
    <FieldDocument className="estimate-document-v1" sheetClassName="doc-page">
      <style>{`
        @media screen and (max-width: 600px) {
          .estimate-document-v1 .doc-title-row { flex-direction: column; gap: 4px !important; }
          .estimate-document-v1 .doc-info-grid { grid-template-columns: 1fr !important; gap: 0 !important; }
          .estimate-document-v1 .doc-number { white-space: normal !important; }
        }
        @media print {
          [data-waves-shell-header],
          footer[role="contentinfo"],
          .waves-skip-link { display: none !important; }
          html[data-glass-theme] .glass-scene-orbs,
          html[data-glass-theme] .glass-scene-grain { display: none !important; }
          .estimate-document-v1 .doc-keep { break-inside: avoid; page-break-inside: avoid; }
          .estimate-document-v1 .doc-keep-with-next { break-after: avoid-page; page-break-after: avoid; }
          .estimate-document-v1 .doc-byb { break-before: page; page-break-before: always; }
        }
      `}</style>
      <div className="doc-keep" data-testid="doc-letterhead"><FieldMasthead /></div>
      {data?.adminDraftPreview === true ? (
        <div
          className="doc-keep estimate-document-draft-mark"
          data-testid="estimate-document-draft-mark"
          style={{
            margin: '0 0 14px', padding: '8px 12px', border: '2px solid var(--field-gold)',
            background: 'var(--field-soft)', color: 'var(--field-navy)', fontSize: 14, fontWeight: 700,
            lineHeight: 1.35, letterSpacing: '0.04em', textAlign: 'center',
          }}
        >
          DRAFT — INTERNAL PREVIEW · NOT SENT TO CUSTOMER
        </div>
      ) : null}
      <FieldTitle
        eyebrow={authoredProposal ? 'Service proposal' : 'Service estimate'}
        title={docTitle}
        subtitle={proposal?.propertyAddress || estimate.address || null}
        reference={(
          <>
            <div>{fmtInstant(estimate.createdAt)}</div>
            {validThroughText ? <strong>Valid through {validThroughText}</strong> : null}
            {estimateNumber ? <div>Estimate {estimateNumber}</div> : null}
          </>
        )}
      />

        {/* Info grid */}
        <div className="doc-keep doc-info-grid field-info-grid" style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr' }}>
          <div style={{ minWidth: 0 }}>
            <SectionHeader>Prepared for</SectionHeader>
            <InfoRow label="Name">{proposal?.preparedFor || estimate.customerName}</InfoRow>
            <InfoRow label="Address">{proposal?.propertyAddress || estimate.address}</InfoRow>
            <InfoRow label="Phone">{fmtPhone(estimate.customerPhone)}</InfoRow>
            <InfoRow label="Email">{estimate.customerEmail}</InfoRow>
          </div>
          <div style={{ minWidth: 0 }}>
            <SectionHeader>Estimate details</SectionHeader>
            <InfoRow label="Date">{fmtInstant(estimate.createdAt)}</InfoRow>
            <InfoRow label="Valid through">{validThroughText || '7 days after sending'}</InfoRow>
            <InfoRow label="Prepared by">Waves Pest Control, LLC</InfoRow>
            {estimate.licenseNumber ? <InfoRow label="License">{estimate.licenseNumber}</InfoRow> : null}
          </div>
        </div>

        <DocActions cta={cta} authoredProposal={authoredProposal} estimateUrl={estimateUrl} estimateNumber={estimateNumber} acceptanceMode={acceptanceMode} />

        {/* Property scope (slice 1A-i) — the estimator-captured facts the
            price was scoped against. Authored proposals only; absent →
            nothing renders. */}
        {propertyScopeItems.length > 0 && (
          <div className="doc-keep">
            <SectionHeader>Property scope</SectionHeader>
            <div className="doc-scope-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '2px 22px' }}>
              {propertyScopeItems.map((item, idx) => (
                <InfoRow key={`${item.label}-${idx}`} label={item.label}>{item.value}</InfoRow>
              ))}
            </div>
          </div>
        )}

        {/* Service programs (slice 1A-ii) — the recurring itemization when
            authored; the PUT guard keeps building line items out beside
            them, so this and the buildings table never render together. */}
        {programList.length > 0 && (
          <div>
            <SectionHeader>Service programs</SectionHeader>
            <div style={{ fontSize: 11.5, color: MUTED, margin: '2px 0 4px' }}>
              {programList.reduce((acc, p) => acc + (Number(p.frequencyPerYear) || 0), 0)} applications
              per year across {programList.length} program{programList.length === 1 ? '' : 's'}.
            </div>
            {programList.map((program, pIdx) => (
              <div className="doc-keep" key={`${program.label}-${pIdx}`} style={{ marginTop: pIdx === 0 ? 0 : 8 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: NAVY, padding: '4px 0 2px' }}>{program.label}</div>
                {program.note ? (
                  <div style={{ fontSize: 11, color: MUTED, lineHeight: 1.5 }}>{program.note}</div>
                ) : null}
                <div data-estimate-document-line="" style={{
                  display: 'flex', justifyContent: 'space-between', gap: 14,
                  padding: '4px 0', borderBottom: `1px solid ${LINE}`, fontSize: 11.5,
                }}>
                  <span style={{ color: INK }}>{program.frequencyPerYear} application{program.frequencyPerYear === 1 ? '' : 's'} per year</span>
                  <span style={{ whiteSpace: 'nowrap', fontWeight: 700, color: NAVY, fontVariantNumeric: 'tabular-nums' }}>
                    {fmtMoney(program.pricePerApplication)}
                    {program.taxable === true ? ' *' : ''}
                    <span style={{ fontWeight: 400, color: MUTED }}> per application</span>
                  </span>
                </div>
                <div style={{
                  display: 'flex', justifyContent: 'space-between', gap: 14,
                  padding: '4px 0', borderBottom: `1px solid ${LINE}`, fontSize: 11.5,
                }}>
                  <span style={{ color: MUTED }}>Annual program total</span>
                  <span style={{ fontWeight: 700, color: INK, fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(program.annual)}</span>
                </div>
                {(program.buildings || []).length > 0 && (
                  <div style={{ fontSize: 10.5, color: MUTED, marginTop: 2, lineHeight: 1.5 }}>
                    Covers: {program.buildings.map((b) => (b.note ? `${b.name} — ${b.note}` : b.name)).join(' · ')}
                  </div>
                )}
                {(program.inclusions || []).map((line) => <Bullet key={line}>{line}</Bullet>)}
                {(program.exclusions || []).length > 0 && (
                  <div style={{ fontSize: 10.5, color: MUTED, marginTop: 2, lineHeight: 1.5 }}>
                    Not included (quoted separately): {program.exclusions.join(' · ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Pricing — no outer doc-keep wrapper so multi-building proposals can
            paginate cleanly across pages instead of clipping or blanking. */}
        {(buildings.length > 0 || programList.length > 0 || correctiveWork.length > 0) && (
          <div>
            <SectionHeader>
              {buildings.length > 0
                ? (authoredProposal ? 'Your proposal' : 'Your services & pricing')
                : 'Investment'}
            </SectionHeader>
            {buildings.map((building, bIdx) => (
              <div className="doc-keep" key={`${building.name || 'b'}-${bIdx}`} style={{ marginTop: bIdx === 0 ? 0 : 8 }}>
                {multiBuilding ? (
                  <div style={{ fontSize: 12, fontWeight: 700, color: NAVY, padding: '4px 0 2px' }}>{building.name || 'Service location'}</div>
                ) : null}
                {building.note ? (
                  <div style={{ fontSize: 11, color: MUTED, padding: '0 0 2px', lineHeight: 1.5 }}>{building.note}</div>
                ) : null}
                {(building.lineItems || []).map((item, iIdx) => (
                  <div key={`${item.description || 'line'}-${iIdx}`} data-estimate-document-line="" style={{
                    display: 'flex', justifyContent: 'space-between', gap: 14,
                    padding: '5px 0', borderBottom: `1px solid ${LINE}`, fontSize: 11.5, lineHeight: 1.5,
                  }}>
                    <span style={{ minWidth: 0, color: INK }}>
                      {item.description || 'Service'}
                      {showsLineBasis(item) ? <span style={{ display: 'block', color: MUTED }}>{formatLineBasis(item)}</span> : ''}
                      {isMistingPlanLine(item) && mistingRefillText ? (
                        <span data-testid="doc-misting-refill" style={{ display: 'block', color: MUTED }}>{mistingRefillText}</span>
                      ) : ''}
                      {item.frequency === 'one_time' && mistingInstallDetails.get(item.description) ? (
                        <span data-testid="doc-misting-install-detail" style={{ display: 'block', color: MUTED }}>{mistingInstallDetails.get(item.description)}</span>
                      ) : ''}
                      {monthlyAverage?.byLine.get(item) && !applicationMonths ? (
                        <span data-monthly-average-line="" style={{ display: 'block', color: MUTED, fontVariantNumeric: 'tabular-nums' }}>
                          {monthlyText(monthlyAverage.byLine.get(item).monthly)}
                        </span>
                      ) : ''}
                    </span>
                    <span style={{ whiteSpace: 'nowrap', fontWeight: 700, color: NAVY, fontVariantNumeric: 'tabular-nums' }}>
                      {item.noCharge ? 'No charge' : fmtMoney(item.amount)}
                      {item.taxable === true ? ' *' : ''}
                      {item.frequencyLabel ? (
                        <span style={{ fontWeight: 400, color: MUTED }}> {String(item.frequencyLabel).toLowerCase()}</span>
                      ) : null}
                    </span>
                  </div>
                ))}
              </div>
            ))}
            {correctiveWork.length > 0 && (
              <div>
                <div style={{ fontSize: 12, fontWeight: 700, color: NAVY, padding: '6px 0 2px' }}>Corrective work (one-time)</div>
                {correctiveWork.map((work, idx) => (
                  <div key={`${work.label}-${idx}`} data-estimate-document-line="" style={{
                    display: 'flex', justifyContent: 'space-between', gap: 14,
                    padding: '5px 0', borderBottom: `1px solid ${LINE}`, fontSize: 11.5, lineHeight: 1.5,
                  }}>
                    <span style={{ minWidth: 0, color: INK }}>
                      {work.label}
                      {(work.includes || []).length > 0 && (
                        <div style={{ marginTop: 1 }}>
                          {work.includes.map((inc) => (
                            <div key={inc} style={{ fontSize: 10.5, color: MUTED, lineHeight: 1.45 }}>&bull; {inc}</div>
                          ))}
                        </div>
                      )}
                    </span>
                    <span style={{ whiteSpace: 'nowrap', fontWeight: 700, color: NAVY, fontVariantNumeric: 'tabular-nums' }}>
                      {fmtMoney(work.amount)}
                      {work.taxable === true ? ' *' : ''}
                      <span style={{ fontWeight: 400, color: MUTED }}> one-time</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div style={{ marginTop: 8 }}>
              {monthlyAverage ? (
                <div data-monthly-average="" style={{ padding: '3px 0 6px', fontSize: 11.5, lineHeight: 1.5 }}>
                  {monthlyAverage.model.credit ? (
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, padding: '3px 0' }}>
                      <span style={{ color: MUTED }}>{monthlyAverage.model.credit.label}</span>
                      <span style={{ fontWeight: 700, color: INK, fontVariantNumeric: 'tabular-nums' }}>
                        {fmtMoneySigned(-monthlyAverage.model.credit.monthly)} a month
                      </span>
                    </div>
                  ) : null}
                  {applicationMonths ? (
                    <div data-application-months="" style={{ padding: '3px 0' }}>
                      <div style={{ color: MUTED, fontWeight: 700, padding: '3px 0 1px' }}>What you pay</div>
                      {[['data-application-months-applied', applicationMonths.applicationMonths], ['data-application-months-other', applicationMonths.otherMonths]].map(([attr, group]) => (
                        <div key={attr} {...{ [attr]: '' }} style={{ display: 'flex', justifyContent: 'space-between', gap: 14, padding: '3px 0' }}>
                          <span style={{ color: INK }}>
                            {group.label} ({group.count} a year)
                            <span style={{ display: 'block', color: MUTED }}>{group.detail}</span>
                          </span>
                          <span style={{ fontWeight: 700, color: NAVY, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{fmtMoney(group.amount)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {monthlyAverage.model.showPlan ? (
                    <div data-monthly-average-plan="" style={{ display: 'flex', justifyContent: 'space-between', gap: 14, padding: '3px 0' }}>
                      <span style={{ color: INK, fontWeight: 700 }}>{monthlyAveragePlanLabel(monthlyAverage.model)}</span>
                      <span style={{ fontWeight: 700, color: NAVY, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                        {monthlyText(monthlyAverage.model.planMonthly)}
                      </span>
                    </div>
                  ) : null}
                  <div style={{ fontSize: 10.5, color: MUTED }}>
                    {MONTHLY_AVERAGE_CONTEXT}
                    {monthlyAverage.oneTime ? ' One-time charges are not in the average.' : ''}
                  </div>
                </div>
              ) : null}<SetupFeeBlock proposal={proposal} />
              {showRecurringTotals ? (
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '3px 0', fontSize: 11.5 }}>
                  <span style={{ color: MUTED }}>Recurring service (per year)</span>
                  <span style={{ fontWeight: 700, color: INK, fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(totals.annualRecurring)}</span>
                </div>
              ) : null}
              {Number(totals.oneTime) > 0 ? (
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '3px 0', fontSize: 11.5 }}>
                  <span style={{ color: MUTED }}>One-time services</span>
                  <span style={{ fontWeight: 700, color: INK, fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(totals.oneTime)}</span>
                </div>
              ) : null}
              {totals.hasTax ? (
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '3px 0', fontSize: 11.5 }}>
                  <span style={{ color: MUTED }}>
                    {proposal?.taxLabel || 'Sales tax'}
                    {taxRatePct ? ` (${taxRatePct}%)` : ''}
                  </span>
                  <span style={{ fontWeight: 700, color: INK, fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(totals.totalTax)}</span>
                </div>
              ) : null}
              {showGrandTotal ? (
                <div style={{
                  display: 'flex', justifyContent: 'space-between', padding: '5px 0 3px', fontSize: 13,
                  borderTop: `1.5px solid ${NAVY}`, marginTop: 4, fontWeight: 700, color: NAVY,
                }}>
                  <span>{grandTotalLabel}</span>
                  <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(totals.firstYearTotal)}</span>
                </div>
              ) : null}
              {/* Monthly-equivalent budgeting line is an authored-proposal
                  exemption only (mirrors ctx.showMonthlyEquivalent — boards
                  budget monthly; residential plans never show a flat spread). */}
              {authoredProposal && showRecurringTotals ? (
                <div style={{ fontSize: 10.5, color: MUTED, marginTop: 2 }}>
                  Averages {fmtMoney(totals.monthlyEquivalent)}/month across the year for the recurring service.
                </div>
              ) : null}
              {totals.hasTax || anyTaxableLine ? (
                <div style={{ fontSize: 10, color: MUTED, marginTop: 3, lineHeight: 1.5 }}>
                  * Taxable line. Tax applies only to lines marked taxable, at the Florida state rate plus
                  the service county surtax. Residential pest control and residential lawn maintenance are
                  tax-exempt in Florida; commercial services may be taxable.
                </div>
              ) : null}
            </div>
            {/* Free-text terms render here only on legacy proposals — once
                structured terms exist they demote to "Additional terms" in
                the Terms section below. */}
            {proposal?.terms && termRows.length === 0 ? (
              <div style={{ marginTop: 8, fontSize: 11, color: INK, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{proposal.terms}</div>
            ) : null}
          </div>
        )}

        {/* Customer responsibilities (slice 1A-i) */}
        {responsibilities.length > 0 && (
          <div className="doc-keep">
            <SectionHeader>Customer responsibilities</SectionHeader>
            {responsibilities.map((line) => <Bullet key={line}>{line}</Bullet>)}
          </div>
        )}

        {/* What's included */}
        {inclusionStacks.map((stack) => (
          <div className="doc-keep" key={stack.key} data-testid={`doc-inclusions-${stack.key}`}>
            <SectionHeader>{stack.title}</SectionHeader>
            {stack.outcome ? (
              <p style={{ margin: '3px 0 4px', fontSize: 11.5, lineHeight: 1.5, color: INK }}>{stack.outcome}</p>
            ) : null}
            {stack.items.map((line) => <Bullet key={line}>{line}</Bullet>)}
            {stack.terms ? (
              <p style={{ margin: '4px 0 0', fontSize: 10.5, lineHeight: 1.45, color: MUTED }}>{stack.terms}</p>
            ) : null}
          </div>
        ))}

        <WalkthroughPhotosStrip items={walkthroughItems} variant="document" onImageError={() => setWalkthroughFailed((n) => n + 1)} />
        {shouldShowDocIntelligence(intelligence, walkthroughItems, mistingLayout, exclusionStudio) ? (
          <div className="doc-keep">
            <SectionHeader>How your price was built</SectionHeader>
            {intelligence.body ? (
              <p style={{ margin: '3px 0', fontSize: 11.5, lineHeight: 1.5, color: INK }}>{intelligence.body}</p>
            ) : null}
            {Array.isArray(intelligence.metrics) && intelligence.metrics.length ? (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '4px 16px', marginTop: 4 }}>
                {intelligence.metrics.map((metric) => (
                  <div key={`${metric.label}-${metric.value}`} style={{ fontSize: 11 }}>
                    <span style={{ color: MUTED }}>{metric.label}: </span>
                    <span style={{ color: INK, fontWeight: 700 }}>{metric.value}</span>
                  </div>
                ))}
              </div>
            ) : null}
            <DocumentVisualSlot mistingLayout={mistingLayout} misting={misting} exclusionStudio={exclusionStudio} onExclusionError={() => setExclusionFailed(true)} estimate={estimate} satelliteFailed={satelliteFailed} onSatelliteError={() => setSatelliteFailed(true)} />
          </div>
        ) : null}

        {/* No "How your price was built" block to hold it: the layout still prints, here. */}
        <DocumentStandaloneVisual intelligence={intelligence} misting={misting} exclusionStudio={exclusionStudio} data={data} address={estimate.address} onExclusionError={() => setExclusionFailed(true)} onFieldFindingError={() => setFieldFindingFailed(true)} />

        {/* Terms + next steps — avoid outer doc-keep on long commercial terms
            so multi-paragraph terms paginate cleanly instead of clipping. */}
        <div>
          <SectionHeader>{termRows.length ? 'Service terms' : 'Terms'}</SectionHeader>
          {termRows.map(([label, value]) => (
            <div key={label} style={{ display: 'flex', gap: 8, padding: '2px 0', fontSize: 11.5, lineHeight: 1.45 }}>
              <span style={{ color: MUTED, flex: 'none', width: 110 }}>{label}</span>
              <span style={{ color: INK, minWidth: 0, overflowWrap: 'anywhere' }}>{value}</span>
            </div>
          ))}
          {proposal?.terms && termRows.length > 0 ? (
            <div style={{ marginTop: 4 }}>
              <div style={{ fontSize: 10.5, fontWeight: 700, color: NAVY }}>Additional terms</div>
              <div style={{ fontSize: 11, color: INK, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{proposal.terms}</div>
            </div>
          ) : null}
          <p style={{ margin: '3px 0', fontSize: 11.5, lineHeight: 1.5, color: INK, overflowWrap: 'anywhere' }}>{termsLineText}</p>
        </div>

        <div className="doc-keep">
          <SectionHeader>Next steps</SectionHeader>
          {/* Next-step copy follows the CTA state (codex #3281 r1) and the
              acceptance mode (codex #6343 r5/r7): see estimateDocumentNextSteps. */}
          <NextSteps
            cta={cta}
            authoredProposal={authoredProposal}
            acceptanceMode={acceptanceMode}
            estimateUrl={estimateUrl}
            estimateNumber={estimateNumber}
            validThroughText={validThroughText}
          />
        </div>

        {/* Acceptance record (GATE_ESTIMATE_ACCEPTANCE_TERMS): only when the
            server served one — an accepted estimate recorded under the gate.
            Prints the verbatim line + terms the customer saw and the
            when/where/what-device of the tap, on this last page (owner
            2026-08-28: never an added page). */}
        {cta.terminalState === 'accepted' && data?.acceptance?.termsText ? (
          <div className="doc-keep" data-testid="acceptance-record">
            <SectionHeader>Service &amp; payment authorization</SectionHeader>
            {String(data.acceptance.termsText).split('\n').map((line, i) => (
              <p key={i} style={{ margin: '3px 0', fontSize: 11, lineHeight: 1.5, color: INK }}>{line}</p>
            ))}
            <div style={{ marginTop: 8, fontSize: 10.5, lineHeight: 1.6, color: MUTED }}>
              <div><strong style={{ color: INK }}>Accepted electronically</strong> · {formatAcceptedAt(data.acceptance.acceptedAt)}</div>
              <div>Terms {data.acceptance.termsVersion}{data.acceptance.device ? ` · ${data.acceptance.device}` : ''}{data.acceptance.ipMasked ? ` · IP ${data.acceptance.ipMasked}` : ''} · Record {data.acceptance.recordId}</div>
            </div>
          </div>
        ) : null}

        {/* "Before you book": one last page of answers that apply to this estimate (server copy, /data
            `beforeYouBook`, already chosen and trimmed to fit one page; absent on a decided estimate). Only this
            document prints it: the interactive estimate page never reads the key. */}
        {Array.isArray(data?.beforeYouBook?.sections) && data.beforeYouBook.sections.length > 0 ? (
          <div className="doc-byb" data-testid="doc-before-you-book">
            <SectionHeader>{data.beforeYouBook.title || 'Before you book'}</SectionHeader>
            {data.beforeYouBook.sections.map((section) => (
              <div className="doc-keep" key={section.key} style={{ marginTop: 8 }}>
                {/* 14px: the customer readability floor (waves-design); the server trims the page for this size. */}
                <div style={{ fontSize: 14, fontWeight: 700, color: NAVY }}>{section.heading}</div>
                {(section.lines || []).map((line) => (
                  <div key={line} style={{ display: 'flex', gap: 7, padding: '2px 0', fontSize: 14, lineHeight: 1.45, color: INK }}>
                    <span aria-hidden="true" style={{ color: MUTED }}>&bull;</span>
                    <span>{line}</span>
                  </div>
                ))}
              </div>
            ))}
            {data.beforeYouBook.closing ? (
              <p style={{ margin: '10px 0 0', fontSize: 14, lineHeight: 1.5, color: INK }}>{data.beforeYouBook.closing}</p>
            ) : null}
          </div>
        ) : null}

        {/* Footer */}
        <div style={{ marginTop: 16, paddingTop: 6, borderTop: `1px solid ${LINE}`, fontSize: 9.5, color: MUTED, lineHeight: 1.5 }}>
          Thank you for considering Waves Pest Control &middot; {WAVES_FL_LICENSE_LINE}
        </div>
    </FieldDocument>
  );
}
