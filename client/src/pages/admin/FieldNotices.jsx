import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useOutletContext } from "react-router-dom";
import { adminFetch } from "../../utils/admin-fetch";
import useStaffDocumentsAvailable from "../../hooks/useStaffDocumentsAvailable";
import OnboardingCard from "../../components/staffDocuments/OnboardingCard";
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

// One line for the alerts and unfinished visits, so the scoreboard shows under it (owner 2026-12-23).
function NoticeLine({ total, late, open, onToggle }) {
  if (!total) return null;
  return (
    <button type="button" className="tf-notice-line" aria-expanded={open} onClick={onToggle}>
      <span>{total} {total === 1 ? "notice" : "notices"}</span>
      {late > 0 && <span className="tf-notice-late">{late} no arrival</span>}
      <ChevronDown aria-hidden="true" />
    </button>
  );
}

// What waits for a technician, above their scoreboard and schedule. These cards showed on Today alone, and a
// technician works from Schedule (owner 2026-12-21). Each is absent until it has something to say.
export default function FieldNotices({ onVisitMoved }) {
  const { user } = useOutletContext() || {};
  // A reply in flight holds the page, as on Today: leaving would lose whether it was sent.
  const lock = useTechNavigationLock();
  const busy = Boolean(lock?.navigationBusy);
  const holdLinks = (event) => { if (busy && event.target.closest("a")) { event.preventDefault(); event.stopPropagation(); } };
  const truck = useTruckKit();
  const techLine = useTechLine();
  const documentsAvailable = useStaffDocumentsAvailable(true);
  const [open, setOpen] = useState(false);
  const [notices, setNotices] = useState({ total: 0, late: 0 });
  const [unfinished, setUnfinished] = useState(0);
  return (
    <div className="tech-field tf-page tf-landing-notices" onClickCapture={holdLinks}>
      <NoticeLine total={notices.total + unfinished} late={notices.late} open={open} onToggle={() => setOpen(!open)} />
      <TechNoticeFeed collapsed={!open} onCount={setNotices} techLine={techLine} onReplySending={lock?.setNavigationBusy} navigationBusy={busy} onVisitMoved={onVisitMoved} />
      <UnfinishedVisits collapsed={!open} onCount={setUnfinished} busy={busy} />
      <OnboardingCard available={documentsAvailable === true} base={BASE} />
      <TechTruckCheckCard kit={truck.data} base={BASE} />
      <TimecardSignoffCard techName={user?.name} />
    </div>
  );
}
