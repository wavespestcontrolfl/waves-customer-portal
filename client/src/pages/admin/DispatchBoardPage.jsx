// admin-ui-standard: v1
// Board, the office's tab of Schedule for today: a map of every technician's route with a row for each, or one of them with their stops.
// A wide screen has the rows beside the map, and there a visit's pin can be dropped on a technician to give it to them.
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import DispatchMap, { TECH_COLORS } from "../../components/dispatch/DispatchMap";
import JobDrawer from "../../components/dispatch/JobDrawer";
import { ActionFeedback, Card, UiSurface } from "../../components/ui";
import { useDispatchBoard } from "../../hooks/useDispatchBoard";
import useIsMobile from "../../hooks/useIsMobile";
import { adminFetch } from "../../utils/admin-fetch";
import BoardRoster from "./board/BoardRoster";
import TechnicianSheet from "./board/TechnicianSheet";
import { useArrivals, useRoads, useRoutes } from "./board/routes";
import { useStormWarnings } from "./board/stormWarnings";
import { OVER } from "./board/whereabouts";

const ALL = "all";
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

// What is said above the map. It comes and goes between drags only.
function BoardLines({ board, arrivals, storms, dropped: { dragging, said } }) {
  const late = useBetweenDrags(useLasting(!board.loading && board.boardStatus !== "live", LATE_MS), dragging);
  const unread = useBetweenDrags(arrivals.failed, dragging);
  const unwarned = useBetweenDrags(storms.failed, dragging);
  const warned = useBetweenDrags(storms.lines.join("\n"), dragging);
  return (
    <>
      {warned && <ActionFeedback error className="mb-4 whitespace-pre-line font-medium">{warned}</ActionFeedback>}
      {unwarned && <ActionFeedback error className="mb-4" onRetry={storms.read}>The storm warnings did not load.</ActionFeedback>}
      {late && <ActionFeedback className="mb-4">The board may be out of date.</ActionFeedback>}
      {said && <ActionFeedback error={said.error} className="mb-4">{said.text}</ActionFeedback>}
      {unread && <ActionFeedback error className="mb-4" onRetry={arrivals.read}>The arrival times did not load.</ActionFeedback>}
    </>
  );
}

function BoardParts({ board, routes, roads, arrivals, shown, onShow, dropped, wide }) {
  const { jobs, jobsById, selectedJobId, setSelectedJobId, refreshTechs } = board;
  const { dragging, saved, drop, start, end } = dropped;
  const storms = useStormWarnings();
  const one = routes.find((route) => route.tech.id === shown);
  const done = jobs.filter((job) => job.status === "completed" && (!one || job.technician_id === shown));
  const loose = one ? [] : jobs.filter((job) => !job.technician_id && !OVER.includes(job.status));
  return (
    <>
      <BoardLines board={board} arrivals={arrivals} storms={storms} dropped={dropped} />
      <div className="flex flex-1 flex-col gap-4 lg:grid lg:grid-cols-[22rem_minmax(0,1fr)] lg:items-start lg:gap-6">
        <Card className="relative h-[22rem] shrink-0 overflow-hidden lg:sticky lg:top-40 lg:order-last lg:h-[calc(100dvh-16.5rem)]">
          <DispatchMap routes={one ? [one] : routes} roads={roads} storms={storms.areas} done={done} loose={loose} shown={shown} gestureHandling={wide ? "auto" : "greedy"}
            onOpenTech={onShow} onOpenJob={setSelectedJobId} drag={wide && !one ? { start, end, drop } : undefined} />
        </Card>
        {board.loading && <ActionFeedback>Loading</ActionFeedback>}
        {!board.loading && (one
          ? <TechnicianSheet key={shown} route={one} onOpenJob={setSelectedJobId} onAbsenceChanged={refreshTechs} />
          : <BoardRoster routes={routes} jobs={jobs} jobsById={jobsById} dragging={dragging} onOpenTech={onShow} onOpenJob={setSelectedJobId} />)}
      </div>
      <JobDrawer jobId={selectedJobId} onClose={() => setSelectedJobId(null)} refetchSignal={saved} />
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
  if (asking) return <ActionFeedback>Loading</ActionFeedback>;
  return <ActionFeedback error onRetry={again}>The board did not load.</ActionFeedback>;
}

export default function DispatchBoardPage({ renderHubHeader }) {
  const [params, setParams] = useSearchParams();
  const wide = !useIsMobile(1024);
  const board = useDispatchBoard();
  const arrivals = useArrivals(board);
  const dropped = useDrop(board);
  // Times kept from before a failed read may be old: none is said then. The rows keep still during a drag.
  const known = useBetweenDrags(arrivals.failed ? null : arrivals.data, dropped.dragging);
  const routes = useRoutes({ techs: board.techs, jobs: board.jobs, arrivals: known, colors: TECH_COLORS });
  const roads = useRoads(routes);
  const shown = routes.some((route) => route.tech.id === params.get("tech")) ? params.get("tech") : ALL;
  const show = (next) => setParams((had) => {
    const kept = new URLSearchParams(had);
    if (next === ALL) kept.delete("tech"); else kept.set("tech", next);
    return kept;
  }, { replace: true });
  const names = [{ key: ALL, label: "All" }, ...routes.map(({ tech, name }) => ({ key: tech.id, label: name }))];
  // A finger on the map moves the map, so a swipe goes past it.
  const views = { swipe: false, secondarySections: names, secondaryActiveKey: shown, onSecondaryChange: show, secondaryAriaLabel: "Technician" };
  return (
    <UiSurface density="comfortable" className="flex min-h-full flex-1 flex-col text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader(routes.length ? views : {})}
      {/* The map opens with the page, before the routes are known. */}
      {board.error && !board.loading
        ? <BoardNotRead board={board} />
        : <BoardParts board={board} routes={routes} roads={roads} arrivals={arrivals} shown={shown} onShow={show} dropped={dropped} wide={wide} />}
    </UiSurface>
  );
}
