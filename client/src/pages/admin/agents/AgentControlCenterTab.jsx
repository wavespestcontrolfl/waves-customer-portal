// admin-ui-standard: v1
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adminFetch } from "../../../utils/admin-fetch";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { useHubParams } from "./hubParams";
import { Button, SearchInput, UiSurface } from "../../../components/ui";
import WindowPresets from "./WindowPresets";
import StatusStrip from "./StatusStrip";
import AreaBoard from "./AreaBoard";
import LaneCard from "./LaneCard";
import LaneDetailSheet from "./LaneDetailSheet";

// Agents → Overview → Control center. With every area and every status in
// view it opens on the areas board (GET /admin/agents/control/areas): one row
// per product area, not a card per lane. Picking an area, a status chip or a
// search word shows lane cards from GET /admin/agents/control/lanes
// ?area&window&status, which also gives the status counts for the scope and
// the basis the numbers rest on (which recorders are on, whether a prior
// window exists). The window, status and area live in the URL (hubParams), so
// a deep link reproduces the view. Rendered when the hub probe reports the
// ledger phase. Read-only: nothing here acts on a lane. A lane card is a
// compact summary; tapping it opens LaneDetailSheet with the rest.

const STATUS_RANK = { attention: 0, active: 1, idle: 2 };
const rank = (lane) => STATUS_RANK[lane.status] ?? STATUS_RANK.idle;

const BASIS_NOTES = [
  ["ledgerRecording", "The call ledger is not recording (GATE_LLM_CALL_LEDGER is off) — these are rows already written."],
  ["chainRecording", "The chain recorder is off (GATE_LLM_DISPATCH_METRICS) — fallback rates are not available."],
  ["priorAvailable", "No prior window to compare with: the ledger keeps 30 days."],
];

// Every word typed must be in the lane's name, what it does, its area or a model it runs on.
function laneMatcher(query, areaLabels) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return (lane) => {
    const text = [lane.name, lane.describe, areaLabels.get(lane.area), lane.modelNow, lane.backup].filter(Boolean).join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  };
}

// The scope is the query the reads are made with. A payload only renders
// under the controls that asked for it: after a filter change the previous
// scope's lanes and counts must not sit, mislabelled, beneath the new
// controls while the read is in flight, or for good if it fails. The areas
// read joins only for the board (`boardWindow` set); both land together.
function useControlRead(scopeKey, boardWindow) {
  const [resolved, setResolved] = useState(null); // { scope, lanes, board }
  // A quick run of filter clicks starts several reads; only the newest may
  // land (an older, slower response would paint the wrong scope).
  const requestSeq = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    const seq = (requestSeq.current += 1);
    setLoading(true);
    setError(null);
    try {
      const [lanes, board] = await Promise.all([
        adminFetch(`/admin/agents/control/lanes?${scopeKey}`),
        boardWindow ? adminFetch(`/admin/agents/control/areas?window=${boardWindow}`) : null,
      ]);
      if (seq !== requestSeq.current) return;
      setResolved({ scope: scopeKey, lanes, board });
    } catch (e) {
      if (seq !== requestSeq.current) return;
      setError(e?.message || "Failed to load the control center");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [scopeKey, boardWindow]);

  useEffect(() => {
    load();
  }, [load]);

  useVisiblePageRefresh(load, { intervalMs: 30_000, enabled: !loading });

  const current = resolved?.scope === scopeKey ? resolved : null;
  return { data: current?.lanes || null, board: current?.board || null, loading, error, load };
}

function ReadError({ error, loading, onRetry }) {
  if (!error) return null;
  return (
    <div className="flex items-center justify-between gap-3 text-14 text-alert-fg" role="alert">
      <span>{error}</span>
      <Button onClick={onRetry} disabled={loading}>
        {loading ? "Retrying…" : "Retry"}
      </Button>
    </div>
  );
}

function BasisNotes({ basis }) {
  const notes = BASIS_NOTES.filter(([key]) => basis?.[key] === false).map(([, text]) => text);
  return notes.length > 0 ? <p className="m-0 text-14 text-ink-secondary">{notes.join(" ")}</p> : null;
}

function LaneSection({ id, title, lanes, onOpen }) {
  if (lanes.length === 0) return null;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h3 id={id} className="m-0 text-16 font-semibold text-zinc-900">
          {title}
        </h3>
        <span className="text-14 text-ink-secondary u-nums">{lanes.length}</span>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {lanes.map((l) => (
          <LaneCard key={l.id} lane={l} onOpen={onOpen} />
        ))}
      </div>
    </section>
  );
}

function LaneList({ groups, onOpen }) {
  if (groups.length === 0) return <p className="m-0 text-14 text-ink-secondary">No lanes match.</p>;
  return groups.map(({ area, lanes }) => <LaneSection key={area.key} id={`control-area-${area.key}`} title={area.label} lanes={lanes} onOpen={onOpen} />);
}

export default function AgentControlCenterTab({ areas = [] }) {
  const { area, window: windowKey, status, set: setHubParams } = useHubParams();
  const areaKnown = areas.some((a) => a.key === area);
  // The board stands in for the lane list only while nothing narrows it.
  const boardScope = !areaKnown && status === "all";
  const scopeKey = useMemo(() => {
    const qs = new URLSearchParams({ window: windowKey, status });
    if (areaKnown) qs.set("area", area);
    return qs.toString();
  }, [area, areaKnown, windowKey, status]);
  const { data, board, loading, error, load } = useControlRead(scopeKey, boardScope ? windowKey : null);
  const [query, setQuery] = useState("");
  const [openLaneId, setOpenLaneId] = useState(null);

  // Within an area: what needs a look first, then what ran, then the idle rest (the server's order inside each).
  const grouped = useMemo(() => {
    const labels = new Map(areas.map((a) => [a.key, a.label]));
    const lanes = (data?.lanes || []).filter(laneMatcher(query, labels)).sort((a, b) => rank(a) - rank(b));
    const scope = areaKnown ? areas.filter((a) => a.key === area) : areas;
    return scope.map((a) => ({ area: a, lanes: lanes.filter((l) => l.area === a.key) })).filter((g) => g.lanes.length > 0);
  }, [data, areas, area, areaKnown, query]);

  // The controls stay up while a scope loads (a second click must not wait
  // for the first read); the counts and lanes below them come only from the
  // payload read for this scope, so the chips carry no number until then.
  const controls = (
    <>
      <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search lanes" />
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <StatusStrip value={status} counts={data?.counts} onChange={(next) => setHubParams({ status: next })} />
        <WindowPresets value={windowKey} onChange={(next) => setHubParams({ window: next })} />
      </div>
    </>
  );
  if (!data) {
    return (
      <UiSurface density="comfortable" className="flex flex-col gap-4 px-3 md:px-0 pb-6">
        {controls}
        {loading ? (
          <div className="py-6 text-14 text-ink-secondary" role="status">
            Loading…
          </div>
        ) : (
          <ReadError error={error} loading={loading} onRetry={load} />
        )}
      </UiSurface>
    );
  }

  const onBoard = boardScope && query.trim() === "";
  const openLane = openLaneId ? data.lanes.find((l) => l.id === openLaneId) : null;
  const openArea = (key) => {
    setHubParams({ area: key });
    // The lane list replaces the board in place: start it from the top.
    document.getElementById("admin-main")?.scrollTo?.({ top: 0, behavior: "instant" });
  };

  return (
    <UiSurface density="comfortable" className="flex flex-col gap-4 px-3 md:px-0 pb-6">
      <ReadError error={error} loading={loading} onRetry={load} />
      {controls}
      <BasisNotes basis={data.basis} />
      {onBoard && board ? (
        <>
          <LaneSection id="control-attention" title="Needs attention" lanes={data.lanes.filter((l) => l.status === "attention")} onOpen={setOpenLaneId} />
          <AreaBoard areas={board.areas} costed={Boolean(board.basis?.cost)} onOpen={openArea} />
        </>
      ) : (
        <LaneList groups={grouped} onOpen={setOpenLaneId} />
      )}
      <LaneDetailSheet lane={openLane} basis={data.basis} onClose={() => setOpenLaneId(null)} />
    </UiSurface>
  );
}
