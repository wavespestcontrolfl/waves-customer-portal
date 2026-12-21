// admin-ui-standard: v1
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adminFetch } from "../../../utils/admin-fetch";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { useHubParams } from "./hubParams";
import { Button, UiSurface } from "../../../components/ui";
import WindowPresets from "./WindowPresets";
import StatusStrip from "./StatusStrip";
import LaneCard from "./LaneCard";
import LaneDetailSheet from "./LaneDetailSheet";

// Agents → Overview → Control center (agent-control PR B). One read —
// GET /admin/agents/control/lanes?area&window&status — gives the status
// counts for the scope, the lane rows, and the basis the numbers rest on
// (which recorders are on, whether a prior window exists). The window and
// status filters live in the URL (hubParams) beside the hub's ?area=, so a
// deep link reproduces the view. Rendered only when the hub probe reports
// the ledger phase (GATE_AGENT_CONTROL_READ); otherwise the hub keeps the
// old Overview. Read-only: nothing here acts on a lane. A lane card is a
// compact summary; tapping it opens LaneDetailSheet with the rest.

export default function AgentControlCenterTab({ areas = [] }) {
  const { area, window: windowKey, status, set: setHubParams } = useHubParams();
  const areaKnown = areas.some((a) => a.key === area);
  // The scope is the query the read is made with. A payload only renders
  // under the controls that asked for it: after a filter change the previous
  // scope's lanes and counts must not sit, mislabelled, beneath the new
  // controls while the read is in flight — or for good, if it fails.
  const scopeKey = useMemo(() => {
    const qs = new URLSearchParams({ window: windowKey, status });
    if (areaKnown) qs.set("area", area);
    return qs.toString();
  }, [area, areaKnown, windowKey, status]);
  const [resolved, setResolved] = useState(null); // { scope, payload }
  const data = resolved?.scope === scopeKey ? resolved.payload : null;
  // A quick run of filter clicks starts several reads; only the newest may
  // land (an older, slower response would paint the wrong scope).
  const requestSeq = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [openLaneId, setOpenLaneId] = useState(null);

  const load = useCallback(async () => {
    const seq = (requestSeq.current += 1);
    setLoading(true);
    setError(null);
    try {
      const next = await adminFetch(`/admin/agents/control/lanes?${scopeKey}`);
      if (seq !== requestSeq.current) return;
      setResolved({ scope: scopeKey, payload: next });
    } catch (e) {
      if (seq !== requestSeq.current) return;
      setError(e?.message || "Failed to load the control center");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [scopeKey]);

  useEffect(() => {
    load();
  }, [load]);

  useVisiblePageRefresh(load, { intervalMs: 30_000, enabled: !loading });

  const grouped = useMemo(() => {
    const lanes = data?.lanes || [];
    const scope = areaKnown ? areas.filter((a) => a.key === area) : areas;
    return scope.map((a) => ({ area: a, lanes: lanes.filter((l) => l.area === a.key) })).filter((g) => g.lanes.length > 0);
  }, [data, areas, area, areaKnown]);

  const errorNotice = error && (
    <div className="flex items-center justify-between gap-3 text-14 text-alert-fg" role="alert">
      <span>{error}</span>
      <Button onClick={load} disabled={loading}>
        {loading ? "Retrying…" : "Retry"}
      </Button>
    </div>
  );
  // The controls stay up while a scope loads (a second click must not wait
  // for the first read); the counts and lanes below them come only from the
  // payload read for this scope — the chips carry no number until then.
  const controls = (
    <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
      <StatusStrip value={status} counts={data?.counts} onChange={(next) => setHubParams({ status: next })} />
      <WindowPresets value={windowKey} onChange={(next) => setHubParams({ window: next })} />
    </div>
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
          errorNotice
        )}
      </UiSurface>
    );
  }

  const basis = data.basis || {};
  const notes = [];
  if (basis.ledgerRecording === false) notes.push("The call ledger is not recording (GATE_LLM_CALL_LEDGER is off) — these are rows already written.");
  if (basis.chainRecording === false) notes.push("The chain recorder is off (GATE_LLM_DISPATCH_METRICS) — fallback rates are not available.");
  if (basis.priorAvailable === false) notes.push("No prior window to compare with: the ledger keeps 30 days.");

  const openLane = openLaneId ? data.lanes.find((l) => l.id === openLaneId) : null;

  return (
    <UiSurface density="comfortable" className="flex flex-col gap-4 px-3 md:px-0 pb-6">
      {errorNotice}
      {controls}
      {notes.length > 0 ? <p className="m-0 text-14 text-ink-secondary">{notes.join(" ")}</p> : null}

      {grouped.length === 0 ? (
        <p className="m-0 text-14 text-ink-secondary">No lanes match this filter.</p>
      ) : (
        grouped.map(({ area: a, lanes }) => (
          <section key={a.key} aria-labelledby={`control-area-${a.key}`} className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-2">
              <h3 id={`control-area-${a.key}`} className="m-0 text-16 font-semibold text-zinc-900">
                {a.label}
              </h3>
              <span className="text-14 text-ink-secondary u-nums">{lanes.length}</span>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {lanes.map((l) => (
                <LaneCard key={l.id} lane={l} onOpen={setOpenLaneId} />
              ))}
            </div>
          </section>
        ))
      )}
      <LaneDetailSheet lane={openLane} basis={basis} onClose={() => setOpenLaneId(null)} />
    </UiSurface>
  );
}
