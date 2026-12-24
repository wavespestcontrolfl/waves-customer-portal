// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import { Button, Sheet, SheetBody, SheetHeader } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";
import { LaneFigures, ModelName } from "./AgentFigures";
import { shortWhen } from "./Metric";
import { UNPIN } from "./modelDraft";

// Everything about one lane: what it does, why it needs a look, its charts, the models it runs on with a way to
// change each, and its latest runs.

// Why a lane has no numbers (agent-control lane policy).
const UNRECORDABLE = {
  audio: "Audio calls are not counted.",
  embedding: "Embedding calls are not counted.",
  image: "Image calls are not counted.",
  video: "Video calls are not counted.",
  search: "Search calls are not counted.",
  direct_sdk: "This lane's calls are not counted yet.",
  no_call_site: "Nothing calls this lane.",
};

const ROW = "flex items-center justify-between gap-3 border-t border-hairline border-zinc-200 py-3 text-14 first:border-t-0";

// On a `skipsEqualLeg` lane a leg on the same model as the one before it is never called. Read from the drafted
// models, so the sheet shows the chain that will run.
function legRows(lane, effectiveLeg) {
  const same = (a, b) => !!(lane.skipsEqualLeg && a && b && effectiveLeg(a) === effectiveLeg(b));
  const unused = same(lane.primary, lane.fallback);
  const name = lane.fanout ? "Alongside" : "Backup";
  return [
    { label: "Runs on", which: "primary", leg: lane.primary },
    { label: unused ? `${name}, not used: same model` : name, which: "backup", leg: lane.fallback },
    { label: !unused && same(lane.fallback, lane.retry) ? "Second backup, not used: same model" : unused ? name : "Second backup", which: "retry", leg: lane.retry },
    ...(lane.also || []).map((leg) => ({ label: "Also runs", which: "parallel arm", leg })),
  ].filter((row) => row.leg);
}

function LegRow({ row, lane, changes, onPick }) {
  const { catalog, draft, effectiveLeg, envForLeg, discardEnv } = changes;
  const { leg, label } = row;
  const env = envForLeg(leg);
  const now = effectiveLeg(leg);
  const drafted = env && draft[env];
  return (
    <li className={ROW}>
      <span className="min-w-0">
        <span className="block text-ink-secondary">{label}</span>
        <ModelName catalog={catalog} id={now} />
        {(now !== leg.model || drafted === UNPIN) && <span className="block text-ink-secondary">Was {catalog[leg.model]?.label || leg.model}</span>}
      </span>
      {env && !lane.lock && (drafted
        ? <Button variant="ghost" onClick={() => discardEnv(env)}>Undo</Button>
        : <Button aria-label={`Change ${label}`} onClick={() => onPick(lane, leg, row.which)}>Change</Button>)}
    </li>
  );
}

// The server's words for a run (server/services/agent-control/taxonomy.js RESULT and LIFECYCLE).
const RESULT = { succeeded: "Done", errored: "Failed", timed_out: "Timed out", budget_exhausted: "Out of budget", canceled: "Stopped" };
const FAILED = ["errored", "timed_out", "budget_exhausted"];
const LIVE = { queued: "Waiting", waiting_human: "Waiting for you" };
const runState = (run) => (run.lifecycle === "terminal" ? RESULT[run.result] || "Ended" : LIVE[run.lifecycle] || "Running");

function LaneRuns({ laneId }) {
  const [runs, setRuns] = useState([]);
  useEffect(() => {
    let disposed = false;
    adminFetch(`/admin/agents/control/runs?lane=${encodeURIComponent(laneId)}&limit=4`)
      .then((d) => { if (!disposed) setRuns(d?.runs || []); })
      .catch(() => {}); // the Runs tab reports its own errors; here the section is left out
    return () => { disposed = true; };
  }, [laneId]);
  if (runs.length === 0) return null;
  return (
    <section>
      <h3 className="m-0 text-16 font-semibold text-zinc-900">Runs</h3>
      <ul className="m-0 list-none p-0">
        {runs.map((run) => (
          <li key={run.key} className={ROW}>
            <span className="text-ink-secondary">{shortWhen(run.startedAt || run.createdAt)}</span>
            <span className={FAILED.includes(run.result) ? "text-alert-fg" : "text-zinc-900"}>{runState(run)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function LaneDetailSheet({ lane, usage, costed, areaOf, changes, onClose }) {
  const setup = changes.data?.lanes.find((l) => l.id === lane.id);
  // The picker opens in this sheet's place, not on top of it.
  const pick = (...args) => {
    onClose();
    changes.openPicker(...args);
  };
  return (
    <Sheet swipeToClose open onClose={onClose} width="sm" ariaLabel={`${lane.name} details`}>
      <SheetHeader className="gap-3">
        <h2 className="m-0 min-w-0 break-words text-18 font-semibold text-zinc-900">{lane.name}</h2>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </SheetHeader>
      <SheetBody className="flex flex-col gap-5">
        {lane.describe && <p className="m-0 text-14 text-ink-secondary">{lane.describe}</p>}
        {lane.status === "attention" && lane.attentionReasons?.length > 0 && (
          <ul className="m-0 list-none p-0 text-14 text-alert-fg" aria-label="Attention reasons">
            {lane.attentionReasons.map((r, i) => <li key={`${r.kind}-${i}`}>{r.detail}</li>)}
          </ul>
        )}
        {lane.ledger === "unrecordable"
          ? <p className="m-0 text-14 text-ink-secondary">{UNRECORDABLE[lane.unrecordableReason] || "This lane's calls are not counted."}</p>
          : usage && <LaneFigures usage={usage} lane={lane} areaOf={areaOf} costed={costed} />}
        {setup && (
          <section>
            <h3 className="m-0 text-16 font-semibold text-zinc-900">Model</h3>
            <ul className="m-0 list-none p-0">
              {legRows(setup, changes.effectiveLeg).map((row) => <LegRow key={`${row.which}:${row.leg.pinEnv || row.leg.model}`} row={row} lane={setup} changes={changes} onPick={pick} />)}
            </ul>
            {setup.lock && <p className="m-0 text-14 text-ink-secondary">Locked: {setup.lock.detail || "not switchable here"}</p>}
          </section>
        )}
        <LaneRuns laneId={lane.id} />
      </SheetBody>
    </Sheet>
  );
}
