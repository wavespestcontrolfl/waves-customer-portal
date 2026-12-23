// admin-ui-standard: v1
import ConsultationStatsPanel from "../ConsultationStatsPanel";
import QuotePathPanel from "../QuotePathPanel";
import { CallProcessingCard } from "./CallReports";
import DashboardFeed from "./DashboardFeed";
import FoldCard from "./FoldCard";
import LostReasonsCard from "./LostReasonsCard";

// The lead reports that came from the Quotes Analytics tab, then call processing from the Calls tab. Each has its own dates, so the period buttons do not move them.
export default function LeadReportCards({ reports = {}, feed }) {
  const { lostReasons, quotePaths, consultations } = reports;
  return (
    <>
      <FoldCard title="Why leads were lost" sub="This year">
        <DashboardFeed {...feed("lostReasons", lostReasons, "lost lead reasons")}>
          <LostReasonsCard reasons={lostReasons?.reasons} />
        </DashboardFeed>
      </FoldCard>
      <FoldCard title="Quote request vs quote wizard" sub="Last 90 days">
        <DashboardFeed {...feed("quotePaths", quotePaths, "quote paths")}>
          <QuotePathPanel report={quotePaths} />
        </DashboardFeed>
      </FoldCard>
      <FoldCard title="Consultations" sub="Visits in the last 90 days">
        <DashboardFeed {...feed("consultations", consultations, "consultation stats")}>
          <ConsultationStatsPanel stats={consultations} />
        </DashboardFeed>
      </FoldCard>
      <CallProcessingCard reports={reports} feed={feed} />
    </>
  );
}
