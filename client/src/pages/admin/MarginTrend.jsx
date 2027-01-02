// admin-ui-standard: v1
// Pricing > Margins, the first chart: how far a service was over or under its target margin, month by month
// (server/services/margin-trend.js). It is read after the margins under it, so they never wait for it. Changes nothing.
import { useState } from "react";
import { ActionFeedback, Button, Card, CardBody, Select, UiSurface } from "../../components/ui";
import { Exhibit } from "../../components/dashboard/exhibits";
import SmoothLine from "../../components/dashboard/SmoothLine";
import { longMonth } from "../../components/dashboard/slide-parts";
import useKeptRead from "../../hooks/useKeptRead";
import { adminFetch } from "../../lib/adminFetch";
import { requestReason } from "../../lib/requestReason";
import { problem } from "./margin-heads";
import { gapOf, trendHead } from "./margin-trend-head";

const readTrend = () => adminFetch("/admin/job-costs/margins/trend")
  .then((response) => (response.ok ? response.json() : Promise.reject(Object.assign(new Error(requestReason("", response.status)), { status: response.status }))));

const nameOf = ({ month }) => longMonth(`${month}-01`);
const signed = (gap) => `${gap > 0 ? "+" : ""}${gap}`;

/** A gap in the line is a month with too little on file to say. */
function pointOf(month, every) {
  const gap = gapOf(month);
  const percent = gap != null && `${Math.round(month.margin)}% against a ${Math.round(month.target)}% target`;
  return { key: month.month, name: nameOf(month), label: nameOf(month).slice(0, every > 8 ? 1 : 3), value: gap, text: gap == null ? "" : signed(gap), spoken: percent || "Not enough visits" };
}

// As tall as the chart that comes, so nothing under it moves.
const Waiting = ({ children }) => <UiSurface as={Card} density="comfortable"><CardBody className="min-h-[367px] max-md:min-h-[423px]">{children}</CardBody></UiSurface>;

export default function MarginTrend() {
  const { value, error, reread } = useKeptRead("pricing:margins:trend", readTrend, { anyWidth: true });
  const [picked, setPicked] = useState(null);
  const lines = value?.lines || [];
  if (!value && error) return <Waiting><div className="space-y-3"><ActionFeedback error>The chart did not load.</ActionFeedback><Button onClick={reread}>Retry</Button></div></Waiting>;
  if (!value) return <Waiting><ActionFeedback>Loading chart…</ActionFeedback></Waiting>;
  if (!lines.length) return null;
  const service = lines.find(({ name }) => name === picked) || lines[0];
  const last = service.months.findLast(({ margin }) => margin != null);
  const wrong = problem({ ...last, noTime: 0 });
  return (
    <Exhibit headline={{ say: trendHead(service), sub: "Points against target margin" }}>
      <div className="mb-4 w-[190px]"><Select data-swipe-free className="waves-ice-select" aria-label="Service" value={service.name} onChange={(event) => setPicked(event.target.value)}>{lines.map(({ name }) => <option key={name} value={name}>{name}</option>)}</Select></div>
      <SmoothLine key={service.name} label="Margin against target by month" points={service.months.map((month) => pointOf(month, service.months.length))} zeroName="Target" />
      {wrong?.alert && <p className="u-nums mb-0 mt-3 text-14 text-alert-fg">{`${nameOf(last)}: ${wrong.text}`}</p>}
    </Exhibit>
  );
}
