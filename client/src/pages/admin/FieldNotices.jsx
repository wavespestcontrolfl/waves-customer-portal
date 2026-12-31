// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useOutletContext, useSearchParams } from "react-router-dom";
import { adminFetch } from "../../utils/admin-fetch";
import useReadAgain from "../../hooks/useReadAgain";
import useStaffDocumentsAvailable from "../../hooks/useStaffDocumentsAvailable";
import { InfoSheet } from "../../components/protocols/SheetRows";
import { useOutstandingDocuments } from "../../components/staffDocuments/OnboardingCard";
import ClockLine from "../../components/tech/ClockLine";
import TechNoticeFeed from "../../components/tech/TechNoticeFeed";
import { TimecardForm, useSignoffWeek } from "../../components/tech/TimecardSignoffCard";
import useUnfinishedVisits from "../../components/tech/UnfinishedVisits";
import { useTechNavigationLock } from "../../components/tech/TechNavigationLock";
import useTruckKit from "../../components/tech/useTruckKit";
import { UiSurface, cn } from "../../components/ui";
import ToDoRows from "./toDo/ToDoRows";
import "../../components/tech/tech-field.css";

// A failed read keeps a known line and never says "no line".
function useTechLine() {
  const [line, setLine] = useState({ unknown: true });
  const [round, failed] = useReadAgain();
  useEffect(() => {
    let live = true;
    adminFetch("/tech/line").then((d) => { if (live) setLine(d?.line ? d : null); }).catch((err) => { if (live) failed(err); });
    return () => { live = false; };
  }, [round, failed]);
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
    <div ref={top} className="tech-field tf-page tf-landing-notices pb-3 empty:pb-0">
      <TechNoticeFeed techLine={techLine} onReplySending={lock?.setNavigationBusy} navigationBusy={Boolean(lock?.navigationBusy)} onVisitMoved={onVisitMoved} earlierOnPage={false} />
    </div>
  );
}

// One line for everything that waits, so the route shows under it (owner 2026-12-23).
function ToDoLine({ total, open, onToggle }) {
  if (!total) return null;
  return (
    <button type="button" aria-expanded={open} onClick={onToggle}
      className="box-border flex min-h-12 w-full items-center justify-between gap-3 border-0 border-t border-solid border-hairline border-zinc-200 bg-transparent px-4 text-left text-16 font-medium text-zinc-900 u-focus-ring">
      <span className="u-nums">{total} to do</span>
      <ChevronRight size={18} aria-hidden="true" className={cn("shrink-0 text-ink-secondary", open && "rotate-90")} />
    </button>
  );
}

// Everything of a technician that waits, besides their alerts.
function useToDo(onToday) {
  const visits = useUnfinishedVisits(onToday);
  const documents = useOutstandingDocuments(useStaffDocumentsAvailable(true) === true);
  const { week, load } = useSignoffWeek();
  const truck = useTruckKit().data;
  const toSign = week?.pending ? week : null;
  const truckDue = Boolean(truck?.truck && truck.due);
  const photosDue = Boolean(truck?.truck && truck.photosDue);
  const single = [toSign, truckDue, photosDue].filter(Boolean).length;
  return { rows: { visits, documents, week: toSign, truckDue, photosDue }, total: visits.length + documents.length + single, reloadWeek: load };
}

// A technician's time clock and what waits for them, above their route (owner 2026-12-23). What needs them now, such as a customer's
// text or "Leave now", always shows under it; other alerts wait with the rows.
export default function FieldNotices({ onVisitMoved, today, onToday }) {
  const { user } = useOutletContext() || {};
  // A reply in flight holds the page, as on Today: leaving would lose whether it was sent.
  const lock = useTechNavigationLock();
  const busy = Boolean(lock?.navigationBusy);
  const holdLinks = (event) => { if (busy && event.target.closest("a")) { event.preventDefault(); event.stopPropagation(); } };
  // The clock follows this person's own stops, as on Today.
  const mine = today?.filter((visit) => String(visit.technicianId) === String(user?.id));
  const techLine = useTechLine();
  const [open, setOpen, top] = useOpenFromAlert();
  const [notices, setNotices] = useState({ total: 0 });
  const { rows, total, reloadWeek } = useToDo(onToday);
  const [signing, setSigning] = useState(null);
  const signed = () => { reloadWeek(); setSigning((now) => (now === signing ? null : now)); };
  return (
    <div ref={top} onClickCapture={holdLinks} className="space-y-3 pb-3">
      <UiSurface density="comfortable" className="space-y-3">
        <ClockLine services={mine}><ToDoLine total={total + notices.total} open={open} onToggle={() => setOpen(!open)} /></ClockLine>
        {open && <ToDoRows {...rows} busy={busy} onSign={() => setSigning(rows.week)} />}
      </UiSurface>
      <div className="tech-field tf-page tf-landing-notices empty:hidden">
        <TechNoticeFeed collapsed={!open} onCount={setNotices} techLine={techLine} onReplySending={lock?.setNavigationBusy} navigationBusy={busy} onVisitMoved={onVisitMoved} />
      </div>
      {signing && (
        <InfoSheet title="Timecard" swipeToClose={false} onClose={() => setSigning(null)}>
          <TimecardForm week={signing} onSigned={signed} />
        </InfoSheet>
      )}
    </div>
  );
}
