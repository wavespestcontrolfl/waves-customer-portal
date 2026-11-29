// Mosquito Report V2 — single composed section, driven by the `mosquitoReportV2`
// payload key (server/services/service-report/mosquito-report-v2.js). Drop-in:
// render <MosquitoReportV2Section data={data.mosquitoReportV2} /> and it renders
// the yard-usability dashboard, or nothing when the payload is absent (flag off /
// not a mosquito visit).
//
// Like the pest V2 section, this is a visual ENHANCEMENT layer that sits ABOVE
// the existing report. It does NOT re-render sections the legacy report already
// owns (Products Applied + "why selected", Re-entry / readiness, Ask Waves,
// photos, Report Tools). The hero's supporting metric is the at-a-glance version
// of the pressure reading. The composed order tells the mosquito story:
// how you're protected (status + reading + trend + narrative, ONE block) →
// your one move → the weather-driven outlook (kept here, unlike pest,
// because weather IS the mosquito story). The "Where we protected" habitat
// diagram is retired (owner 2026-08-27): the technician-traced satellite map
// in the Service Coverage card is the real where-we-treated picture, and the
// habitat legend duplicated it.

import {
  MosquitoStatusHero,
  MosquitoNextStep,
  MosquitoOutlook,
} from './MosquitoReportV2';
import { FourteenDayTimeline } from '../livingVisuals/LivingVisuals';

export default function MosquitoReportV2Section({ data, print = false, token = null, mode = 'live', pressureTrendSlot = null, reportSections = null, nextVisitLabel = null }) {
  if (!data) return null;
  return (
    // No inset: cards align edge-to-edge with the report's .sr-section cards
    // (same seam decision as the pest section, owner 2026-07-09).
    <div style={{ marginTop: 20 }}>
      <MosquitoStatusHero
        status={data.status}
        statusSummary={data.statusSummary}
        supportingMetric={data.supportingMetric}
        aiSummary={data.aiSummary}
        token={token}
        mode={mode}
        pressureTrendSlot={pressureTrendSlot}
        reportSections={reportSections}
        nextVisitLabel={nextVisitLabel}
        protectionStreak={data.protectionStreak}
        techCareCard={data.techCareCard}
      />
      {data.primaryMove ? <MosquitoNextStep primaryMove={data.primaryMove} /> : null}
      {data.fourteenDayTimeline?.length ? (
        <FourteenDayTimeline stages={data.fourteenDayTimeline} print={print} />
      ) : null}
      {data.outlook ? <MosquitoOutlook outlook={data.outlook} /> : null}
    </div>
  );
}
