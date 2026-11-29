// Pest Report V2 — single composed section, driven by the `pestReportV2` payload
// key (server/services/service-report/pest-report-v2.js). Drop-in:
// render <PestReportV2Section data={data.pestReportV2} /> and it renders the
// protection-first dashboard, or nothing when the payload is absent (flag off /
// not a pest visit).
//
// This is a visual ENHANCEMENT layer that sits ABOVE the existing report. It does
// NOT re-render sections the legacy report already owns and keeps (Products
// Applied + "why selected", Re-entry / readiness, the pest-pressure chart, Ask
// Waves, photos, Report Tools). The hero's supporting metric is the at-a-glance
// version of the pressure reading; the full interactive pressure chart stays below.

import {
  PestStatusHero,
  PestPrimaryMove,
  PestCustomerConcern,
  PestSpiderExpectation,
  PestWhatToExpect,
} from './PestReportV2';
import { FourteenDayTimeline } from '../livingVisuals/LivingVisuals';
import { reportSectionsForText } from '../ReportSections';
export default function PestReportV2Section({ data, print = false, token = null, mode = 'live', tracedMap = null, pressureTrendSlot = null, reportSections = null, nextVisitLabel = null }) {
  if (!data) return null;
  // The four-section report carries its own "What to expect"; the card would
  // say the same thing twice.
  const reportSectionsShown = Boolean(reportSectionsForText(reportSections, data.aiSummary?.body));
  return (
    // No inset: cards align edge-to-edge with the report's .sr-section cards — the
    // old maxWidth + side padding rendered this block 32px narrower than every other
    // glass card on the page, with extra dead space at both seams (owner 2026-07-09).
    <div style={{ marginTop: 20 }}>
      <PestStatusHero
        status={data.status}
        statusSummary={data.statusSummary}
        supportingMetric={data.supportingMetric}
        aiSummary={data.aiSummary}
        token={token}
        mode={mode}
        tracedMap={tracedMap}
        pressureTrendSlot={pressureTrendSlot}
        reportSections={reportSections}
        nextVisitLabel={nextVisitLabel}
        protectionStreak={data.protectionStreak}
        techCareCard={data.techCareCard}
      />
      {/* Only a recorded treatment map belongs in the hero. Older payloads
          may still carry defense rows; they no longer create a schematic. */}
      {data.primaryMove ? <PestPrimaryMove primaryMove={data.primaryMove} /> : null}
      {/* What the homeowner flagged during the visit — acknowledged as its own
          card so it never reads as ignored (owner audit 2026-07-29). */}
      {data.customerConcern ? <PestCustomerConcern concern={data.customerConcern} /> : null}
      {/* Interactive 14-day timeline (Wave 2) — driven by server stages; prints
          all stages stacked when print=true. */}
      {data.fourteenDayTimeline?.length ? (
        <FourteenDayTimeline stages={data.fourteenDayTimeline} print={print} />
      ) : null}
      {/* Bug files, seasonal outlook, and the WaveGuard receipt were removed from
          the composed section (owner 2026-07-09) — the components remain exported
          from PestReportV2 for any future re-mount. */}
      {/* Spiders / what-to-expect (GATE_PEST_REPORT_EXPECTATIONS, dark) —
          data.expectations is absent whenever the gate is off or the visit has
          no relevant facts, so these render nothing by default. */}
      {data.expectations?.spiders ? <PestSpiderExpectation spiders={data.expectations.spiders} /> : null}
      {data.expectations?.whatToExpect && !reportSectionsShown ? <PestWhatToExpect whatToExpect={data.expectations.whatToExpect} /> : null}
    </div>
  );
}
