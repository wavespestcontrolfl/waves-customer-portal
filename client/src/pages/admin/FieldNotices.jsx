import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useOutletContext } from "react-router-dom";
import { adminFetch } from "../../utils/admin-fetch";
import useStaffDocumentsAvailable from "../../hooks/useStaffDocumentsAvailable";
import OnboardingCard from "../../components/staffDocuments/OnboardingCard";
import RainOutSheet from "../../components/schedule/RainOutSheet";
import { MessageOffice } from "../../components/tech/MessageOffice";
import TechNoticeFeed from "../../components/tech/TechNoticeFeed";
import TechTruckCheckCard from "../../components/tech/TechTruckCheckCard";
import TimecardSignoffCard from "../../components/tech/TimecardSignoffCard";
import UnfinishedVisits from "../../components/tech/UnfinishedVisits";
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

// What waits for a technician, above their scoreboard and schedule. These cards showed on Today alone, and a
// technician works from Schedule (owner 2026-12-21). Each is absent until it has something to say.
export default function FieldNotices({ onVisitMoved }) {
  const { user } = useOutletContext() || {};
  const navigate = useNavigate();
  // A reply in flight holds the page, as on Today: leaving would lose whether it was sent.
  const lock = useTechNavigationLock();
  const busy = Boolean(lock?.navigationBusy);
  const holdLinks = (event) => { if (busy && event.target.closest("a")) { event.preventDefault(); event.stopPropagation(); } };
  // A storm warning opens the move options for its visit, with Rain picked, as on Today.
  const [stormVisit, setStormVisit] = useState(null);
  const moved = useRef(false);
  const closeStorm = () => {
    setStormVisit(null);
    if (moved.current) onVisitMoved?.();
    moved.current = false;
  };
  const truck = useTruckKit();
  const techLine = useTechLine();
  const documentsAvailable = useStaffDocumentsAvailable(true);
  const openVisit = useCallback((id) => { if (!busy) navigate(`${BASE}?alertVisit=${encodeURIComponent(id)}`); }, [busy, navigate]);
  const trackingActions = useCallback((n) => {
    const id = n.payload?.visit_id || n.payload?.job_id;
    return id ? { onOpenStop: () => openVisit(id) } : null;
  }, [openVisit]);
  return (
    <div className="tech-field tf-page tf-landing-notices" onClickCapture={holdLinks}>
      <MessageOffice />
      <TechNoticeFeed techLine={techLine} request={adminFetch} onReplySending={lock?.setNavigationBusy} navigationBusy={busy}
        resolveTrackingActions={trackingActions} onStormReview={(p) => p.job_id && setStormVisit({ id: p.job_id, customerName: p.city ? `${p.city} stop` : 'Upcoming stop' })} />
      <UnfinishedVisits />
      <OnboardingCard available={documentsAvailable === true} base={BASE} />
      <TechTruckCheckCard kit={truck.data} base={BASE} />
      <TimecardSignoffCard techName={user?.name} />
      {stormVisit && <RainOutSheet service={stormVisit} initialReason="weather_rain" allowRouteScope={false}
        onClose={closeStorm}
        onDone={(result) => {
          moved.current = result?.movedCount > 0;
          // The sheet stays open to say what went wrong; closing it then refreshes the schedule.
          if (!result?.failedCount && !result?.notTexted && !result?.overlapCount) closeStorm();
        }} />}
    </div>
  );
}
