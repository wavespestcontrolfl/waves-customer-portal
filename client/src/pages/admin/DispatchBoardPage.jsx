// admin-ui-standard: v1
// Board, the office's tab of Schedule for today: the roster and the map. A phone shows one of them, a wide screen both, and there a
// visit's pin can be dropped on a technician to give it to them.
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import DispatchMap from "../../components/dispatch/DispatchMap";
import JobDrawer from "../../components/dispatch/JobDrawer";
import { ActionFeedback, Card, UiSurface, cn } from "../../components/ui";
import { useDispatchBoard } from "../../hooks/useDispatchBoard";
import useIsMobile from "../../hooks/useIsMobile";
import { adminFetch } from "../../utils/admin-fetch";
import BoardRoster from "./board/BoardRoster";
import TechnicianSheet from "./board/TechnicianSheet";

const VIEWS = [{ key: "roster", label: "Roster" }, { key: "map", label: "Map" }];
const LATE_MS = 3000;

const assignTo = (jobId, technicianId) => (
  adminFetch(`/admin/dispatch/jobs/${jobId}/assign`, { method: "PUT", body: JSON.stringify({ technicianId }) })
);

// Every deploy cuts the live feed for a moment, and opening the page starts without it: only what lasts is said.
function useLasting(on, ms) {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!on) return undefined;
    const timer = setTimeout(() => setLasting(true), ms);
    return () => { clearTimeout(timer); setLasting(false); };
  }, [on, ms]);
  return lasting;
}

// A line above the roster comes or goes only between drags: it would push the rows, and the map, from under the pin.
function useBetweenDrags(line, dragging) {
  const [shown, setShown] = useState(line);
  if (!dragging && shown !== line) setShown(line);
  return shown;
}

// What a dropped pin does. The server tells every open board, so the pin gets its new color from there; the counts are read again, and
// so is the visit when it is open. It may save with a warning, such as a technician who does not work that day.
function useDrop({ selectedJobId, refreshTechs }) {
  const [dragging, setDragging] = useState(false);
  const [said, setSaid] = useState(null);
  const [saved, setSaved] = useState(0);
  const drop = async (jobId, technicianId) => {
    setSaid(null);
    try {
      const answer = await assignTo(jobId, technicianId);
      const warnings = [].concat(answer?.warnings).filter((line) => line && typeof line === "string");
      setSaid(warnings.length ? { text: warnings.join(" ") } : null);
      void refreshTechs();
      if (jobId === selectedJobId) setSaved((times) => times + 1);
    } catch (failure) {
      setSaid({ error: true, text: `Not assigned. ${failure.status ? failure.message : "Check your connection and try again."}` });
    }
  };
  return { dragging, said: useBetweenDrags(said, dragging), saved, drop, start: () => setDragging(true), end: () => setDragging(false) };
}

function BoardParts({ board, view, wide }) {
  const { techs, jobs, jobsById, selectedTechId, setSelectedTechId, selectedJobId, setSelectedJobId, refreshTechs } = board;
  const { dragging, said, saved, drop, start, end } = useDrop(board);
  const late = useBetweenDrags(useLasting(board.boardStatus !== "live", LATE_MS), dragging);
  // Google bills each map it draws, so a phone draws it when Map opens, and keeps it.
  const [drawn, setDrawn] = useState(false);
  const mapOpen = wide || view === "map";
  if (mapOpen && !drawn) setDrawn(true);
  const tech = techs.find((row) => row.id === selectedTechId);
  return (
    <>
      {late && <ActionFeedback className="mb-4">The board may be out of date.</ActionFeedback>}
      {said && <ActionFeedback error={said.error} className="mb-4">{said.text}</ActionFeedback>}
      <div className="flex flex-1 flex-col lg:grid lg:grid-cols-[22rem_minmax(0,1fr)] lg:items-start lg:gap-6">
        <BoardRoster techs={techs} jobs={jobs} jobsById={jobsById} dragging={dragging} onOpenTech={setSelectedTechId} onOpenJob={setSelectedJobId}
          className={cn(!wide && view === "map" && "hidden")} />
        {drawn && (
          <Card className={cn("relative min-h-[22rem] flex-1 overflow-hidden lg:sticky lg:top-40 lg:h-[calc(100dvh-16.5rem)]", !mapOpen && "hidden")}>
            <DispatchMap techs={techs} jobs={jobs} selectedTechId={selectedTechId} onSelectTech={setSelectedTechId} onSelectJob={setSelectedJobId}
              onJobDragStart={start} onJobDragEnd={end} onJobDropOnTech={wide ? drop : undefined} />
          </Card>
        )}
      </div>
      <JobDrawer jobId={selectedJobId} onClose={() => setSelectedJobId(null)} refetchSignal={saved} />
      {tech && (
        <TechnicianSheet key={tech.id} tech={tech} jobs={jobs} jobsById={jobsById} onAbsenceChanged={refreshTechs}
          onOpenJob={(id) => { setSelectedTechId(null); setSelectedJobId(id); }} onClose={() => setSelectedTechId(null)} />
      )}
    </>
  );
}

function BoardNotRead({ board }) {
  const [asking, setAsking] = useState(false);
  const again = async () => {
    setAsking(true);
    await board.refreshTechs();
    setAsking(false);
  };
  if (board.loading || asking) return <ActionFeedback>Loading</ActionFeedback>;
  return <ActionFeedback error onRetry={again}>The board did not load.</ActionFeedback>;
}

export default function DispatchBoardPage({ renderHubHeader }) {
  const [params, setParams] = useSearchParams();
  const wide = !useIsMobile(1024);
  const view = params.get("view") === "map" ? "map" : "roster";
  const board = useDispatchBoard();
  const setView = (next) => setParams((had) => {
    const kept = new URLSearchParams(had);
    if (next === "map") kept.set("view", next); else kept.delete("view");
    return kept;
  }, { replace: true });
  // A finger on the map moves the map, so a swipe goes past it.
  const views = { swipe: false, secondarySections: VIEWS, secondaryActiveKey: view, onSecondaryChange: setView, secondaryAriaLabel: "Board view" };
  return (
    <UiSurface density="comfortable" className="flex min-h-full flex-1 flex-col text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader(wide ? {} : views)}
      {board.loading || board.error ? <BoardNotRead board={board} /> : <BoardParts board={board} view={view} wide={wide} />}
    </UiSurface>
  );
}
