// The lawn web report's two plain-words blocks (owner 2026-12-24): "What we found and what we did", one card per
// finding, and the week's water in one line. The sentences come from lawnFindings.js.
import { COLORS, FONTS } from '../../../theme-brand';
import { CUSTOMER_SURFACE } from '../../../theme-customer';
import {
  Card, CardTitle, CoverageWatchNote, InsightLine, LongerCyclesLine, ScheduleUnconfirmedNote, WaterFacts, WaterRainSensorLine, WaterScheduleCta, WeekPlanCallout, explanationPrinted,
} from './LawnReportV2';
import { STORY_COPY, otherCards, waterLine } from './lawnFindings';
import { bannerCarriesWatering, withoutBannerSentences } from './lawnLayoutRules';

const prose = { margin: 0, fontSize: 16, color: 'var(--text)', lineHeight: 1.5 };

function FindingCard({ title, lines }) {
  return (
    <div className="lawn-glass-inner lawn-glass-accent-left" data-testid="lawn-finding" style={{ border: `1px solid ${CUSTOMER_SURFACE.border}`, borderLeft: `4px solid ${COLORS.glassNavy}`, borderRadius: 12, padding: '14px 16px' }}>
      <div role="heading" aria-level={3} style={{ margin: '0 0 6px', fontFamily: FONTS.heading, fontWeight: 700, fontSize: 17, lineHeight: 1.25, color: COLORS.glassNavy }}>{title}</div>
      <div style={{ display: 'grid', gap: 4 }}>
        {lines.filter(([, value]) => value).map(([label, value]) => <InsightLine key={label} label={label} value={value} size={16} />)}
      </div>
    </div>
  );
}

const foundLines = (card) => [[STORY_COPY.sawLabel, card.saw], [STORY_COPY.didLabel, card.did], [STORY_COPY.expectLabel, card.expect]];
const otherLines = (card) => [
  [STORY_COPY.sawLabel, card.whatWeSaw],
  [STORY_COPY.whyLabel, card.status === 'needs_attention' ? card.whyItMatters : null],
  [STORY_COPY.didLabel, card.wavesAction],
  [STORY_COPY.stepLabel, card.customerAction],
];

export function FoundAndDid({ story, insights, intro, photoFindings }) {
  const others = otherCards(insights, story);
  const empty = !story.cards.length && !others.length;
  // Photo findings print in their own card, and an unproven stored row is never printed: neither is "no problems".
  if (empty && (photoFindings || story.unproven)) return null;
  return (
    <Card>
      <CardTitle>{STORY_COPY.findingsTitle}</CardTitle>
      {intro ? <p className="sr-v2-body" style={{ ...prose, marginBottom: 12 }}>{intro}</p> : null}
      {empty ? <p style={prose}>{STORY_COPY.noFindings}</p> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 }}>
          {story.cards.map((card) => <FindingCard key={`${card.title}-${card.saw}`} title={card.title} lines={foundLines(card)} />)}
          {others.map((card, i) => <FindingCard key={`other-${i}`} title={card.headline} lines={otherLines(card)} />)}
        </div>
      )}
    </Card>
  );
}

// The after-visit label note, less what "Your part" already prints. It ends with the banner: both are about the visit day.
function AfterVisitNote({ banner, aftercare, walkOn, nowMs, printing }) {
  const ended = Boolean(banner?.lines?.length) && !bannerCarriesWatering(banner, nowMs, printing);
  const note = withoutBannerSentences(aftercare?.watering, banner);
  if (ended || !note) return null;
  return (
    <div className="lawn-callout-after" style={{ ...prose, marginTop: 12 }}>
      <strong>After today’s visit:</strong> {note}
      {aftercare.reentry && !walkOn ? <div style={{ marginTop: 4, fontSize: 14, color: 'var(--muted)' }}>{aftercare.reentry}</div> : null}
    </div>
  );
}

export function LawnWaterRow({ v2, story, coverageCardShown, scheduleTip, nowMs, printing }) {
  const { water } = v2;
  const onFile = water.scheduleOnFile !== false;
  const line = waterLine(water);
  return (
    <div className="lawn-weekly-care-row">
      <CardTitle>Water This Week</CardTitle>
      <WaterFacts water={water} />
      {line ? <p data-testid="lawn-water-line" style={{ ...prose, fontWeight: 700, color: COLORS.glassNavy }}>{line}</p> : null}
      {water.rainCard === true && explanationPrinted(water, onFile) ? <p style={prose}>{water.explanation}</p> : null}
      <WaterRainSensorLine water={water} />
      <ScheduleUnconfirmedNote water={water} />
      <WeekPlanCallout weekPlan={water.weekPlan} aftercare={v2.aftercare} />
      <AfterVisitNote banner={v2.banner} aftercare={v2.aftercare} walkOn={story.walkOn} nowMs={nowMs} printing={printing} />
      {coverageCardShown ? null : <CoverageWatchNote water={water} />}
      <LongerCyclesLine water={water} />
      {/* The technician's tip already asks for the schedule on this visit: ask once. */}
      {scheduleTip ? null : <WaterScheduleCta water={water} irrOnFile={onFile} body={STORY_COPY.scheduleCta} />}
    </div>
  );
}
