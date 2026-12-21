// GATE_LAWN_REPORT_LAYOUT: the lawn web report, ordered for a phone.
//
// ReportViewPage builds every section as an element it already knows how to render (the status
// card, "Your plan", the review ask, the products section, ...) and hands them over as `slots`.
// While the gate is live LawnLayoutSwitch renders LawnLayoutBody instead of the standard page body,
// and the body is an ORDERED LIST (LAYOUT_ORDER) of those sections plus the lawn blocks that the
// standard page keeps inside the lead card and the lawn section. Nothing is rewritten: the blocks
// are the same components, picked and ordered here. Gate off: LawnLayoutSwitch returns its children,
// so the page is exactly what it was.
//
// Hidden here, not deleted: the Visit Timeline, the Weather call block, "Your documents", the
// re-entry card (its sentence moves into "Your part"). The PDF document never uses this file.
//
// The order is the story order (owner 2026-10-23/24): the review invitation and the technician's note lead, each
// applied product is explained inside "what we did" (visible, with its Poison Control note), Ask Waves sits
// in the page, and the plan, the next visit, the re-service card and the blog follow the lawn sections.

import { cloneElement, useEffect, useState } from 'react';
import ReportText, { reportSectionsForText } from '../ReportSections';
import { PrintContext } from './lawnPrintContext';
import { COLORS, FONTS } from '../../../theme-brand';
import { CUSTOMER_SURFACE } from '../../../theme-customer';
import Icon from '../../Icon';
import { usePrintRequested } from '../usePrintRequested';
import {
  Card,
  CardTitle,
  KeyLine,
  LawnFollowUpCard,
  LawnInsightCards,
  LawnPhotoFindings,
  LawnPhotoStrip,
  LawnProgramLine,
  LawnProgressionSlider,
  LawnTrends,
  LawnWateringBanner,
  MowingHeightGauge,
  RainLast7DaysChart,
  ScoreRing,
  VisualDiagnosisCards,
  WaterIntakeBar,
  hasMowingContent,
  hasWaterIntakeContent,
  nextVisitSentence,
  scoreStatus,
  sinceLastLabel,
  statusMeta,
} from './LawnReportV2';
import {
  LAYOUT_COPY,
  OFFICE_PHONE,
  appliedRepeatsResult,
  bannerCarriesWatering,
  bannerRepeatsAftercare,
  insightsWithoutRepeats,
  mowingLine,
  pageCarriesInstruction,
  nextVisitPlacement,
  treatmentMayHaveBeenApplied,
  watchingLine,
  whenToCallLines,
  withoutRepeatedApplied,
} from './lawnLayoutRules';

const TEXT = 'var(--text)';
const BODY = 'var(--text)';
const MUTED = 'var(--muted)';
const BORDER = CUSTOMER_SURFACE.border;
const TAN = '#F2EEE0';

const eyebrow = { fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' };

// The white sub-boxes the standard lead card uses inside its tan card.
function LeadBox({ label, testId, children }) {
  return (
    <div data-testid={testId} className="lawn-glass-inner" style={{ padding: '11px 13px', background: COLORS.white, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
      <div data-gt="eyebrow" style={eyebrow}>{label}</div>
      <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{children}</div>
    </div>
  );
}

// A card that opens and closes; opened for a browser print so the printed page keeps its content.
function Collapsible({ summary, className, children }) {
  const printRequested = usePrintRequested();
  return (
    <details open={printRequested} className={`lawn-layout-collapse ${className || ''}`.trim()} style={{ marginBottom: 16 }}>
      <summary data-glass="card" style={{ cursor: 'pointer', listStyle: 'none', WebkitTapHighlightColor: 'transparent', padding: '16px 20px', background: COLORS.white, border: `1px solid ${BORDER}`, borderRadius: 16 }}>
        {summary}
      </summary>
      <div style={{ marginTop: 16 }}>{children}</div>
    </details>
  );
}

function yourPartState({ banner, reentry, lines, nowMs, printing }) {
  const hasActiveBanner = bannerCarriesWatering(banner, nowMs ?? Date.now(), Boolean(printing)) || Boolean(banner?.mowHold?.line);
  const empty = !hasActiveBanner && !reentry && !(lines && lines.length);
  return { hasActiveBanner, empty };
}

// ── (b) Your part ───────────────────────────────────────────────────────────
// What the customer does after this visit, from data the report already has: the re-entry sentence
// (the report's own, timed or condition), the watering banner (its active water-in or hold lines and
// a label mow hold, printed once, here), and the lead's own homeowner step. Expired visit-day
// watering notes hide on screen (returning in browser Print). Nothing to do = one quiet fixed line.
export function LawnYourPartCard({ banner, reentry, lines, othersCarryInstruction, nowMs, printing, style }) {
  const stepLines = lines || [];
  const { hasActiveBanner, empty } = yourPartState({ banner, reentry, lines: stepLines, nowMs, printing });
  if (empty && othersCarryInstruction) return null;
  return (
    <Card className={empty ? 'lawn-your-part-quiet' : 'lawn-your-part-action'} style={style}>
      <div data-testid="lawn-your-part">
        <CardTitle>{LAYOUT_COPY.yourPartTitle}</CardTitle>
        {empty ? (
          <p style={{ margin: 0, fontSize: 16, color: BODY, lineHeight: 1.5 }}>{LAYOUT_COPY.nothingToDo}</p>
        ) : (
          <div style={{ display: 'grid', gap: 12 }}>
            {reentry ? (
              <KeyLine
                label={LAYOUT_COPY.walkOnLabel}
                dot={COLORS.glassNavy}
                valueSize={16}
                value={(
                  <>
                    {reentry.text ? <div>{reentry.text}</div> : null}
                    {reentry.pets ? <div style={reentry.text ? { marginTop: 4 } : null}>{reentry.pets}</div> : null}
                  </>
                )}
              />
            ) : null}
            {hasActiveBanner ? <LawnWateringBanner banner={banner} hideExpired style={{ marginBottom: 0 }} /> : null}
            {stepLines.length ? (
              <KeyLine
                label={LAYOUT_COPY.alsoLabel}
                dot={COLORS.glassNavy}
                valueSize={16}
                value={stepLines.map((line, i) => <div key={i} style={i ? { marginTop: 4 } : null}>{line}</div>)}
              />
            ) : null}
          </div>
        )}
      </div>
    </Card>
  );
}

// True when the Visit Summary below prints its own "Next visit: <date>" line: the four-section technician report
// (whose "What's next" section opens with it) is on the page and the slot carries the label.
function summaryPrintsNextVisit(slots) {
  const summary = slots.visitSummary;
  return Boolean(summary && summary.nextVisitLabel && reportSectionsForText(summary.sections, summary.text)
    && summary.sections.some((section) => section.key === 'whatsNext'));
}

// ── (a) the next lawn visit's reason ────────────────────────────────────────
function NextVisit({ data, slots }) {
  const { lead, snapshot } = data.reportV2;
  const dateLine = nextVisitPlacement(data, { summaryPrintsNext: summaryPrintsNextVisit(slots) }).leadDrops ? null : nextVisitSentence(snapshot?.nextVisit);
  const value = [dateLine, lead.next].filter(Boolean).join(' — ');
  if (!value) return null;
  return (
    <Card>
      <KeyLine label="Next visit" value={value} dot={COLORS.glassNavy} valueSize={16} />
    </Card>
  );
}

// ── (c) what we did + why now ───────────────────────────────────────────────
// The parts this section prints: the lead's "since last visit" lines, the technician paragraph (less an applied
// sentence the lead says in full) and the Visit Summary card.
const normLine = (value) => String(value || '').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').toLowerCase();

function resolvedVisitSummaryText({ summary, whole, applied, recordedFindings, todaysResult }) {
  if (!summary) return null;
  const text = whole ? summary.text || null : withoutRepeatedApplied(summary.text, applied);
  if (!whole && !recordedFindings && text && normLine(text) === normLine(todaysResult)) return null;
  return text;
}

function whatWeDidParts(data, slots) {
  const v2 = data.reportV2;
  const { lead } = v2;
  const sinceLast = Array.isArray(lead.sinceLast?.lines) ? lead.sinceLast.lines.filter(Boolean) : [];
  const tech = withoutRepeatedApplied(lead.techParagraph, lead.applied);
  const summary = slots.visitSummary;
  const whole = Boolean(summary && reportSectionsForText(summary.sections, summary.text)) || data.summaryIsOwnNote === true;
  const summaryNextLabel = summary && !nextVisitPlacement(data, { summaryPrintsNext: summaryPrintsNextVisit(slots) }).summaryDrops ? summary.nextVisitLabel : null;
  const summaryText = resolvedVisitSummaryText({ summary, whole, applied: lead.applied, recordedFindings: slots.recordedFindings, todaysResult: v2.todaysResult });
  const sinceLastBox = sinceLast.length ? (
    <LeadBox label={sinceLastLabel(lead.sinceLast)} testId="lawn-since-last">
      {sinceLast.map((line, i) => <div key={i} style={i ? { marginTop: 4 } : null}>{line}</div>)}
    </LeadBox>
  ) : null;
  const visitSummary = summaryText || slots.recordedFindings ? (
    <section data-glass="card" className="sr-section visit-summary-section" id="visit-summary">
      <h2>Visit Summary</h2>
      {summaryText ? <ReportText text={summaryText} sections={summary.sections} nextVisitLabel={summaryNextLabel} /> : null}
      {slots.recordedFindings}
    </section>
  ) : null;
  return { v2, lead, sinceLastBox, tech, visitSummary };
}

// Owner 2026-10-23: "we dont incorporate the products along with the content". The
// applied sentence opens the products section, which explains each product where the customer reads about the
// visit ("Your treatment, explained", visible, with its Poison Control note). An applied sentence with no
// product cards to open stays in the card. The Visit Summary card is collapsed under one line.
function StoryWhatWeDid({ data, slots }) {
  const { v2, lead, sinceLastBox, tech, visitSummary } = whatWeDidParts(data, slots);
  const applied = appliedRepeatsResult(lead.applied, v2.todaysResult) ? null : lead.applied;
  const appliedWithoutProducts = applied && slots.productsKind !== 'products';
  return (
    <>
      {sinceLastBox || tech || appliedWithoutProducts ? (
        <Card style={{ background: TAN, display: 'grid', gap: 10 }}>
          {sinceLastBox}
          {tech ? <LeadBox label="What we noticed" testId="lawn-lead-tech">{tech}</LeadBox> : null}
          {appliedWithoutProducts ? <p style={{ margin: 0 }}>{applied}</p> : null}
        </Card>
      ) : null}
      {cloneElement(slots.products, { presentation: 'story', intro: applied })}
      <LawnProgramLine snapshot={v2.snapshot} />
      {visitSummary ? (
        <Collapsible summary={<span className="lawn-story-summary-label">{LAYOUT_COPY.storySummaryToggle} <Icon name="chevronDown" size={20} className="lawn-story-chevron" aria-hidden="true" /></span>} className="lawn-story-summary">
          {visitSummary}
        </Collapsible>
      ) : null}
    </>
  );
}

const isBaselineLawnPhotos = (v2) => !v2.beforeAfter && !(v2.progression?.length >= 2);

// ── (d) photos + findings ───────────────────────────────────────────────────
function PhotosAndFindings({ data, slots, nowMs, printing }) {
  const v2 = data.reportV2;
  const { lead } = v2;
  const hasPhotos = v2.photos?.length || v2.photoSet?.length || v2.photoSummary;
  const insights = insightsWithoutRepeats(v2.insights, { banner: v2.banner, aftercare: v2.aftercare, nowMs, printing });
  return (
    <>
      {hasPhotos ? <LawnPhotoStrip photos={v2.photos} photoSet={v2.photoSet} summary={v2.photoSummary} lead baselineNote={isBaselineLawnPhotos(v2)} /> : null}
      <LawnProgressionSlider frames={v2.progression} note={v2.progressionNote} />
      {v2.photoSet?.length && v2.photoFindings?.length ? <LawnPhotoFindings findings={v2.photoFindings} /> : null}
      {v2.followUp?.scheduled && v2.followUp.reason && !lead.next ? <LawnFollowUpCard followUp={v2.followUp} showYourPart={false} /> : null}
      {insights.length ? <LawnInsightCards insights={insights} lead={lead} /> : null}
      {slots.markedPhotos}
      {slots.highlights}
      {slots.recommendations}
    </>
  );
}

// ── (e) score, collapsed ────────────────────────────────────────────────────
function ScoreSection({ data }) {
  const v2 = data.reportV2;
  const { lead } = v2;
  const snapshot = v2.snapshot || {};
  const status = snapshot.status || scoreStatus(snapshot.overallScore);
  const explanation = snapshot.scoreExplanation && snapshot.scoreExplanation !== lead.why ? snapshot.scoreExplanation : null;
  const hasNext = Boolean(snapshot.nextVisit?.label && snapshot.nextVisit.label !== 'Invalid Date');
  const scoreShownAbove = Number.isFinite(snapshot.overallScore);
  const summary = scoreShownAbove ? (
    <div data-testid="lawn-layout-score" className="lawn-story-summary-label">
      {LAYOUT_COPY.scoreToggle} <Icon name="chevronDown" size={20} className="lawn-story-chevron" aria-hidden="true" />
    </div>
  ) : (
    <div data-testid="lawn-layout-score" className="report-template-column" style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
      <div style={{ flex: 'none' }}><ScoreRing value={snapshot.overallScore} status={status} size={72} stroke={8} /></div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div data-gt="eyebrow" style={{ ...eyebrow, marginBottom: 2 }}>Overall Lawn Status</div>
        <div style={{ fontFamily: FONTS.serif, fontSize: 19, fontWeight: 500, lineHeight: 1.2, color: TEXT }}>{lead.headline || statusMeta(status).label}</div>
        <div style={{ fontSize: 14, color: MUTED, marginTop: 4 }}>{LAYOUT_COPY.scoreToggle} <span aria-hidden="true">▾</span></div>
      </div>
    </div>
  );
  return (
    <Collapsible summary={summary} className="lawn-layout-score">
      {lead.why ? <Card><p style={{ margin: 0, fontSize: 16, color: BODY, lineHeight: 1.5 }}>{lead.why}</p></Card> : null}
      {v2.diagnosis?.length ? <VisualDiagnosisCards categories={v2.diagnosis} lead scoreExplanation={explanation} /> : null}
      {v2.trends ? <LawnTrends trends={v2.trends} baselineScore={snapshot.overallScore} hasNextVisit={hasNext} /> : null}
    </Collapsible>
  );
}

// ── (f) what to expect, when to call ────────────────────────────────────────
function WhatToExpect({ data }) {
  const v2 = data.reportV2;
  const watching = watchingLine(v2.lead, v2.insights);
  if (!v2.lead.whatToExpect && !watching) return null;
  return (
    <Card style={{ background: TAN, display: 'grid', gap: 10 }}>
      {v2.lead.whatToExpect ? <LeadBox label="What to expect" testId="lawn-lead-expect">{v2.lead.whatToExpect}</LeadBox> : null}
      {watching ? <LeadBox label="Watching" testId="lawn-lead-watching">{watching}</LeadBox> : null}
    </Card>
  );
}

// The first approved line is about "the area we treated", so it prints only when a treatment may have been
// applied (the products section's own verdict). With no treatment the damage line stands alone; the office
// number then prints by itself (no new sentence), the way the footer prints it.
function WhenToCall({ treated }) {
  return (
    <Card>
      <div data-testid="lawn-when-to-call">
        <CardTitle>{LAYOUT_COPY.whenToCallTitle}</CardTitle>
        {whenToCallLines({ treated }).map((line) => (
          <p key={line} className="sr-v2-body" style={{ margin: '0 0 8px', fontSize: 16, color: BODY, lineHeight: 1.5 }}>{line}</p>
        ))}
        {treated ? null : (
          <p style={{ margin: 0, fontSize: 16, lineHeight: 1.5 }}>
            <a data-testid="lawn-when-to-call-phone" href={OFFICE_PHONE.tel} style={{ color: COLORS.glassNavy, fontWeight: 700 }}>{OFFICE_PHONE.display}</a>
          </p>
        )}
      </div>
    </Card>
  );
}

// ── (g) Lawn care this week (water, 7-day rain, mowing stacked in one card) ──
function WaterAndMowing({ data }) {
  const v2 = data.reportV2;
  const line = mowingLine(data.lawnLayout.mowingRange, v2.mowing);
  const coverageCardShown = (v2.insights || []).some((card) => card && card.kind === 'coverage_watch');
  const hasWater = hasWaterIntakeContent(v2.water);
  const hasRain = Array.isArray(v2.rain7d) && v2.rain7d.some((d) => d && Number.isFinite(Number(d.in)));
  const hasMowing = hasMowingContent(v2.mowing);
  if (!hasWater && !hasRain && !hasMowing && !line) return null;
  return (
    <Card className="lawn-weekly-care-card">
      <div data-testid="lawn-weekly-care">
        <CardTitle>Lawn care this week</CardTitle>
        {hasWater ? <WaterIntakeBar water={v2.water} aftercare={v2.aftercare} lead coverageCardShown={coverageCardShown} embedded /> : null}
        {hasRain ? <RainLast7DaysChart days={v2.rain7d} confidence={v2.rain7dConfidence} source={v2.rain7dSource} embedded /> : null}
        {hasMowing ? <MowingHeightGauge mowing={v2.mowing} embedded /> : null}
        {line ? (
          <div className="lawn-weekly-care-row">
            <p data-testid="lawn-mowing-line" style={{ margin: 0, fontSize: 16, color: BODY, lineHeight: 1.5 }}>{line}</p>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

// The ordered list. Hybrid Glass story order (owner 2026-12-21):
//   status (unified hero + score), then review (Visit 3+) and technician note (personal)
//   Your part (solid Waves Yellow action card), new sod
//   photos, comparison slider, and findings first (above chemical specs), recap, treatment map
//   what we did with compact tap-open product & safety details, program line, Visit Summary (collapsed)
//   score (collapsed), cross-sell (middle ask — owner 2026-12-20 segmented front/middle/last)
//   what to expect, Lawn care this week (Water + Rain + Mowing stacked), Ask Waves
//   plan, upcoming visits, next lawn visit, re-service
//   when to call, near you, blog post, referral (last ask)
export const LAYOUT_ORDER = [
  'status', 'personal',
  'yourPart', 'newSod',
  'photos', 'recap', 'treatmentMap',
  'whatWeDidStory',
  'score', 'crossSell',
  'expect', 'water', 'ask',
  'plan', 'upcoming', 'nextVisit', 'reservice',
  'whenToCall', 'nearYou', 'blog', 'referral',
];

const SECTIONS = {
  status: ({ slots }) => slots.status,
  personal: ({ slots }) => <div className="lawn-story-personal">{slots.review}{slots.techNote}</div>,
  ask: ({ slots }) => slots.ask,
  whatWeDidStory: (props) => <StoryWhatWeDid {...props} />,
  blog: ({ slots }) => slots.blog,
  reservice: ({ slots }) => slots.reservice,
  plan: ({ slots }) => slots.plan,
  upcoming: ({ slots }) => slots.upcoming,
  nextVisit: (props) => <NextVisit {...props} />,
  newSod: ({ slots }) => slots.newSod,
  yourPart: ({ data, slots, nowMs, printing }) => cloneElement(slots.yourPart, { othersCarryInstruction: pageCarriesInstruction(data, nowMs, printing), nowMs, printing }),
  photos: (props) => <PhotosAndFindings {...props} />,
  recap: ({ slots }) => slots.recap,
  treatmentMap: ({ data, slots }) => (data.treatmentMap?.traced?.snapshotUrl ? slots.tracedMap : null),
  score: (props) => <ScoreSection {...props} />,
  expect: (props) => <WhatToExpect {...props} />,
  whenToCall: ({ data, slots }) => <WhenToCall treated={treatmentMayHaveBeenApplied(data, slots.productsKind)} />,
  crossSell: ({ slots }) => slots.crossSell,
  water: (props) => <WaterAndMowing {...props} />,
  nearYou: ({ slots }) => slots.nearYou,
  referral: ({ slots }) => slots.referral,
};

const LAYOUT_CSS = `
  /* The Weather call block is not part of the lawn layout (hidden, not deleted). */
  .lawn-layout .hero-conditions { display: none; }
  /* The water card's copy of the watering instruction (the line inside the weekly plan's condition note)
     is hidden, not deleted, only when every sentence of it is a sentence "Your part" prints from the
     banner (bannerRepeatsAftercare). The "After today's visit" note also carries the label's re-entry
     text, so it is never hidden. */
  .lawn-layout-banner [data-testid="lawn-week-plan-condition"] > div { display: none; }
  .lawn-layout-collapse > summary::-webkit-details-marker { display: none; }
  .lawn-story-summary-label { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 16px; font-weight: 600; color: ${COLORS.glassNavy}; }
  .lawn-story-chevron { flex: none; }
  .lawn-layout-collapse[open] > summary .lawn-story-chevron { transform: rotate(180deg); }
  .lawn-story-personal { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; margin: 0 0 16px; }
  .lawn-story-personal #tech-note .tech-photo { width: 48px !important; height: 48px !important; }
  .lawn-story-personal #tech-note blockquote { padding-left: 22px !important; }
  .lawn-story-personal #tech-note p { font-size: 16px; line-height: 1.6; }
  .lawn-story-personal .review-request-card { display: flex; flex-direction: column; align-items: flex-start; justify-content: flex-start; gap: 20px; }
  .lawn-story-personal .review-request-card h3 { font-size: 24px !important; line-height: 1.25; text-align: left !important; }
  .lawn-story-personal .review-request-card .review-cta { min-height: 48px; width: 100%; text-align: center; }
  .lawn-story-section { min-width: 0; scroll-margin-top: 80px; }
  .lawn-story-section:empty { display: none; }
  .lawn-story-section > .sr-section:first-child { margin-top: 0; }
  .lawn-story-section[data-story-section="ask"] { margin: 16px 0; }
  .lawn-story-section[data-story-section="blog"] .blog-post-image { max-height: 240px; }
  .lawn-story-section .treatment-story { margin: 0 0 16px; }
  .lawn-story-section .lawn-layout-collapse { margin: 16px 0; }
  @media (max-width: 600px) {
    .lawn-story-personal .review-request-card { gap: 16px; padding: 20px; }
    .lawn-story-personal .review-request-card h3 { font-size: 20px !important; }
  }
  @media print {
    .lawn-story-personal { display: block; }
    .lawn-story-section { break-inside: auto; }
  }
`;

// "Now" for every rule that depends on the watering banner. The banner ends at its expiresAt and then
// prints one fine-print note instead of its lines (LawnWateringBanner re-renders itself at that moment);
// this one timer makes the layout's own rules (the finding dedupe, the water card's hidden line, the
// "nothing to do" test) re-evaluate at the same moment, with no refresh.
function useBannerClock(banner) {
  const expiresMs = banner?.expiresAt ? Date.parse(banner.expiresAt) : NaN;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!Number.isFinite(expiresMs)) return undefined;
    const wait = expiresMs - Date.now() + 1000;
    // Already past expiry by the time this effect runs (a slow first paint): re-read the clock now, once, or the
    // state keeps the value from the first render and the rules would never see the expiry.
    if (wait <= 0) { setNowMs(Date.now()); return undefined; }
    if (wait > 2147483647) return undefined;
    const timer = setTimeout(() => setNowMs(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [expiresMs]);
  return nowMs;
}

export function LawnLayoutBody({ data, slots }) {
  const nowMs = useBannerClock(data.reportV2?.banner);
  // The same signal LawnWateringBanner reads (usePrintRequested: the browser's print pass): while printing, the
  // banner prints its lines even after expiry, so the dedupe must follow it.
  const printing = usePrintRequested();
  const banner = bannerRepeatsAftercare(data.reportV2?.banner, data.reportV2?.aftercare, nowMs, printing) ? ' lawn-layout-banner' : '';
  return (
    <PrintContext.Provider value={false}>
      <div className={`lawn-layout${banner} lawn-story-layout`} style={{ display: 'contents' }}>
        <style>{LAYOUT_CSS}</style>
        {LAYOUT_ORDER.map((key) => <div className="lawn-story-section" data-story-section={key} id={`lawn-section-${key}`} key={key}>{SECTIONS[key]({ data, slots, nowMs, printing })}</div>)}
      </div>
    </PrintContext.Provider>
  );
}
