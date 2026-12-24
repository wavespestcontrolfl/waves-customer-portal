import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Star } from "lucide-react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { adminFetch } from "../../utils/admin-fetch";
import useStaffDocumentsAvailable from "../../hooks/useStaffDocumentsAvailable";
import OnboardingCard from "../../components/staffDocuments/OnboardingCard";
import ClockLine from "../../components/tech/ClockLine";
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

// A tapped phone alert (?notices=1) opens the cards and brings them into view, also when the page is already
// on screen and scrolled down the route. The link is used once.
function useOpenFromAlert() {
  const [params, setParams] = useSearchParams();
  const asked = params.get("notices") === "1";
  const [open, setOpen] = useState(asked);
  const top = useRef(null);
  useEffect(() => {
    if (!asked) return;
    setOpen(true);
    top.current?.scrollIntoView?.({ block: "start" });
    setParams((now) => { const next = new URLSearchParams(now); next.delete("notices"); return next; }, { replace: true });
  }, [asked, setParams]);
  return [open, setOpen, top];
}

// An admin who runs a route has no cards above Schedule, so a tapped alert brings them.
export function AlertCards({ onVisitMoved }) {
  const [open, , top] = useOpenFromAlert();
  const techLine = useTechLine();
  const lock = useTechNavigationLock();
  if (!open) return null;
  return (
    <div ref={top} className="tech-field tf-page tf-landing-notices">
      <TechNoticeFeed techLine={techLine} onReplySending={lock?.setNavigationBusy} navigationBusy={Boolean(lock?.navigationBusy)} onVisitMoved={onVisitMoved} />
    </div>
  );
}

// This month's score and reviews, as the scoreboard shows them. It opens the board. The numbers fill in on a line that is
// already there, so the route under it does not move. They are read once: the board is a slow read.
function ScoreLine() {
  const [board, setBoard] = useState(null);
  useEffect(() => {
    let live = true;
    adminFetch("/tech/rewards-scoreboard").then((d) => { if (live) setBoard(d?.scoreboard || null); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const score = board?.monthly?.score;
  const reviews = board?.reviews?.countedCount;
  return (
    <Link to="/admin/dispatch?tab=scoreboard" className="tf-notice-line">
      <Star aria-hidden="true" />
      <span>{score == null ? "Scoreboard" : `${board.monthLabel.split(" ")[0]} score ${Math.round(score * 10) / 10}`}</span>
      {reviews > 0 && <span className="tf-score-reviews">{reviews} {reviews === 1 ? "review" : "reviews"}</span>}
      <ChevronRight aria-hidden="true" />
    </Link>
  );
}

// One line for what can wait and for unfinished visits, so the route shows under it (owner 2026-12-23). What needs the
// technician now, such as a customer's text, shows above it (TechNoticeFeed NoticeStack).
function NoticeLine({ total, open, onToggle }) {
  if (!total) return null;
  return (
    <button type="button" className="tf-notice-line" aria-expanded={open} onClick={onToggle}>
      <span>Later <span className="u-nums">{total}</span></span>
      <ChevronDown aria-hidden="true" />
    </button>
  );
}

// A technician's time clock, score and what waits for them, above their route (owner 2026-12-23). Each card is absent until it has
// something to say.
export default function FieldNotices({ hasScoreboard, onVisitMoved, today, onToday }) {
  const { user } = useOutletContext() || {};
  // A reply in flight holds the page, as on Today: leaving would lose whether it was sent.
  const lock = useTechNavigationLock();
  const busy = Boolean(lock?.navigationBusy);
  const holdLinks = (event) => { if (busy && event.target.closest("a")) { event.preventDefault(); event.stopPropagation(); } };
  const truck = useTruckKit();
  // The clock follows this person's own stops, as on Today.
  const mine = today?.filter((visit) => String(visit.technicianId) === String(user?.id));
  const techLine = useTechLine();
  const documentsAvailable = useStaffDocumentsAvailable(true);
  const [open, setOpen, top] = useOpenFromAlert();
  const [notices, setNotices] = useState({ total: 0 });
  const [unfinished, setUnfinished] = useState(0);
  return (
    <div className="tech-field tf-page tf-landing-notices" ref={top} onClickCapture={holdLinks}>
      <ClockLine services={mine} />
      {hasScoreboard && <ScoreLine />}
      <TechNoticeFeed laterLine={<NoticeLine total={notices.total + unfinished} open={open} onToggle={() => setOpen(!open)} />} collapsed={!open} onCount={setNotices} techLine={techLine} onReplySending={lock?.setNavigationBusy} navigationBusy={busy} onVisitMoved={onVisitMoved} />
      <UnfinishedVisits collapsed={!open} onCount={setUnfinished} onDay={onToday} busy={busy} />
      <OnboardingCard available={documentsAvailable === true} base={BASE} />
      <TechTruckCheckCard kit={truck.data} base={BASE} />
      <TimecardSignoffCard techName={user?.name} />
    </div>
  );
}
