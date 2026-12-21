// admin-ui-standard: v1
import React from "react";
import { useNavigate } from "react-router-dom";
import { Badge, Button, Sheet, SheetBody, SheetFooter, SheetHeader } from "../../../components/ui";
import { CONTINUITY } from "./LaneModelCard";
import { STATUS, metricCells } from "./LaneCard";
import LaneSparkline from "./LaneSparkline";
import { Metric, MetricDash, shortWhen } from "./Metric";

// Everything about one lane that does not fit on its card: what it does, why
// it needs a look, the window's numbers (a metric with nothing behind it is a
// dash with the reason), the model it runs on, and the two ways on from here.

function Row({ label, children }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t border-hairline border-zinc-200 py-3 text-14">
      <dt className="shrink-0 text-ink-secondary">{label}</dt>
      <dd className="m-0 min-w-0 break-words text-right font-medium text-zinc-900">{children}</dd>
    </div>
  );
}

export default function LaneDetailSheet({ lane, basis, onClose }) {
  const navigate = useNavigate();
  if (!lane) return null;
  const status = STATUS[lane.status] || STATUS.idle;
  const cont = CONTINUITY[lane.continuity] || CONTINUITY.unchecked;
  const reasons = lane.status === "attention" ? lane.attentionReasons || [] : [];

  return (
    <Sheet open onClose={onClose} width="sm" ariaLabel={`${lane.name} details`}>
      <SheetHeader className="gap-3">
        <h2 className="m-0 min-w-0 break-words text-18 font-semibold text-zinc-900">{lane.name}</h2>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </SheetHeader>
      <SheetBody className="flex flex-col gap-4">
        <div>
          <Badge tone={status.tone} dot>
            {status.label}
          </Badge>
        </div>
        {lane.describe ? <p className="m-0 text-14 text-ink-secondary">{lane.describe}</p> : null}
        {reasons.length > 0 ? (
          <ul className="m-0 list-none p-0 text-14 text-alert-fg" aria-label="Attention reasons">
            {reasons.map((r, i) => (
              <li key={`${r.kind}-${i}`}>{r.detail}</li>
            ))}
          </ul>
        ) : null}
        <div className="grid grid-cols-2 gap-4">
          {metricCells(lane, basis).map((c) => (c.reason ? <MetricDash key={c.label} label={c.label} reason={c.reason} /> : <Metric key={c.label} label={c.label} value={c.value} sub={c.sub} />))}
        </div>
        <div className="flex items-end justify-between gap-3">
          <LaneSparkline spark={lane.spark} />
          <span className="text-14 text-ink-secondary">{lane.lastActiveAt ? `Last active ${shortWhen(lane.lastActiveAt)}` : "No activity in this window"}</span>
        </div>
        <dl className="m-0">
          <Row label="Runs on">{lane.modelNow || "—"}</Row>
          <Row label="Backup">{lane.backup || "None"}</Row>
          <Row label="After a switch">{cont.label}</Row>
        </dl>
        <p className="m-0 text-14 text-ink-secondary">{cont.help}</p>
      </SheetBody>
      <SheetFooter>
        <Button onClick={() => navigate("/admin/agents?tab=activity")}>Runs</Button>
        <Button onClick={() => navigate(`/admin/agents?tab=models&lane=${encodeURIComponent(lane.id)}`)}>Change model</Button>
      </SheetFooter>
    </Sheet>
  );
}
