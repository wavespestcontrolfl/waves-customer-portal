// Termite Report V2 — section composer.
//
// Card order (owner 2026-08-29 — exceptions first, complete record second):
//   1. Today's result (headline · body · three metrics)
//   2. Bait station map (satellite, numbered navy pins, live web only)
//   3. Station details — ONE card: exceptions ("Needs attention") first,
//      normals collapsed behind "View all stations"
//   4. What happens next (the tech's required next-step commitment)
//   5. Your one move (tech's top recommendation)
//   6. Your termite protection (program · same-line next visit · warranty)
// The typed findings card (activity signs, bait/station issues and actions,
// conducive conditions, recommendations) still renders below the dashboard
// from ReportViewPage, minus the fields the hero already carries.
import { StationMapCard } from '../../StationMapCard';
import {
  TermiteStatusHero,
  TermiteStationRecord,
  TermiteStationSyncNote,
  TermiteWhatsNext,
  TermiteNextStep,
  TermiteProtection,
} from './TermiteReportV2';

export default function TermiteReportV2Section({
  data,
  print = false,
  token = null,
  mode = 'live',
  stationMap = null,
  stationPins = false,
  nextVisitLabel = null,
  bondLines = [],
  // Tech-reviewed narrative, cleaned by the page (cleanVisitSummary) — the
  // dashboard is the report's one summary surface.
  narrative = null,
  // The four-section report's sections (payload reportSections); the hero
  // shows them when the narrative is that report, with the property-scoped
  // next visit opening "What's next" (the page passes it, and then no
  // nextVisitLabel of the dashboard's own).
  reportSections = null,
  reportNextVisitLabel = null,
  // Activity gauge payload (score / trend / isBaseline) — the hero prints
  // its cross-visit trend sentence; the reading itself is the hero status.
  activityTrend = null,
}) {
  if (!data) return null;
  return (
    <div style={{ marginTop: 20 }} data-print={print ? 'true' : undefined} data-mode={mode} data-token={token || undefined}>
      <TermiteStatusHero
        status={data.status}
        statusSummary={data.statusSummary}
        metrics={data.metrics}
        narrative={narrative}
        reportSections={reportSections}
        reportNextVisitLabel={reportNextVisitLabel}
        /* the gauge trend describes the frozen select; when the status was
           reconciled away from it, the trend is stale (codex P2 r22 / r25) */
        activityTrend={data.statusReconciled ? null : activityTrend}
        visitSequence={data.visitSequence}
        mode={mode}
        protectionStreak={data.protectionStreak}
        techCareCard={data.techCareCard}
      />
      {/* Live web only — pdf/static have no satellite basemap to pin against
          (provider ToS), same rule as the standalone StationMapCard mount.
          The wrapper carries the 20px card rhythm: the report's .sr-section
          has no bottom margin of its own (the page grid spaces top-level
          cards), so an unwrapped map sat flush against the card below. */}
      {/* Partial station sync (builder flag): the hero counts come from the
          technician's typed record, so the map and per-station rows — which
          would draw only the synced subset — stay off (codex P2 #3600 r20). */}
      {data.stationSyncPartial ? (
        <TermiteStationSyncNote />
      ) : (
        <>
          {mode === 'live' && (
            <div style={{ marginBottom: 20 }}>
              <StationMapCard stationMap={stationMap} stationPins={stationPins} />
            </div>
          )}
          <TermiteStationRecord stationMap={stationMap} />
        </>
      )}
      <TermiteWhatsNext nextStep={data.nextStep} />
      <TermiteNextStep primaryMove={data.primaryMove} />
      <TermiteProtection nextVisitLabel={nextVisitLabel} bondLines={bondLines} />
    </div>
  );
}
