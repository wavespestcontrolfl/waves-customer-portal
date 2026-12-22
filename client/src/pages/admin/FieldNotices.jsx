import { useCallback, useEffect, useState } from "react";
import { useNavigate, useOutletContext } from "react-router-dom";
import { adminFetch } from "../../utils/admin-fetch";
import useStaffDocumentsAvailable from "../../hooks/useStaffDocumentsAvailable";
import OnboardingCard from "../../components/staffDocuments/OnboardingCard";
import TechNoticeFeed from "../../components/tech/TechNoticeFeed";
import TechTruckCheckCard from "../../components/tech/TechTruckCheckCard";
import TimecardSignoffCard from "../../components/tech/TimecardSignoffCard";
import { useTechNavigationLock } from "../../components/tech/TechNavigationLock";
import useTruckKit from "../../components/tech/useTruckKit";
import "../../components/tech/tech-field.css";

const BASE = "/admin/today";

// A failed read keeps a known line and never says "no line": see TechHomePage's fetchTechLine.
function useTechLine() {
  const [line, setLine] = useState({ unknown: true });
  useEffect(() => {
    let live = true;
    adminFetch("/tech/line").then((d) => { if (live) setLine(d?.line ? d : null); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return line;
}

// What waits for a technician, above the scoreboard and the schedule they open to. These cards
// showed on Today alone, which is no longer the first screen (owner 2026-12-21). Each one is
// absent until it has something to say.
export default function FieldNotices() {
  const { user } = useOutletContext() || {};
  const navigate = useNavigate();
  // A reply in flight holds the page, as on Today.
  const lock = useTechNavigationLock();
  const truck = useTruckKit();
  const techLine = useTechLine();
  const documentsAvailable = useStaffDocumentsAvailable(true);
  const openVisit = useCallback((id) => navigate(`${BASE}?alertVisit=${encodeURIComponent(id)}`), [navigate]);
  const trackingActions = useCallback((n) => {
    const id = n.payload?.visit_id || n.payload?.job_id;
    return id ? { onOpenStop: () => openVisit(id) } : null;
  }, [openVisit]);
  return (
    <div className="tech-field tf-page tf-landing-notices">
      <TechNoticeFeed techLine={techLine} request={adminFetch} onReplySending={lock?.setNavigationBusy} navigationBusy={Boolean(lock?.navigationBusy)}
        resolveTrackingActions={trackingActions} onStormReview={(p) => p.job_id && openVisit(p.job_id)} />
      <OnboardingCard available={documentsAvailable === true} base={BASE} />
      <TechTruckCheckCard kit={truck.data} base={BASE} />
      <TimecardSignoffCard techName={user?.name} />
    </div>
  );
}
