// admin-ui-standard: v1
// The chart for one view of a key number. Tap or point at a mark and the line above the chart names it. Loaded on demand,
// so the numbers paint before the chart library arrives.
import { useState } from "react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, ReferenceLine, ResponsiveContainer, XAxis, YAxis } from "recharts";
import {
  BarRow, CHART_ALERT, CHART_GRID, CHART_INK, CHART_PRIMARY, CHART_SUCCESS, CHART_TICK_STYLE, EmptyState, fmtMoneyCompact,
} from "../../../components/dashboard/chartPrimitives";
import { money, percent, signedMoney } from "./key-numbers";

const compact = (v) => (v < 0 ? `−${fmtMoneyCompact(-v)}` : fmtMoneyCompact(v));
const bar = { maxBarSize: 24, radius: [4, 4, 0, 0], isAnimationActive: false };
const customers = (n) => (n === 1 ? "customer" : "customers");

// What each kind of chart says about a mark ([number, words, swatch]), and how its axis reads.
const KINDS = {
  gainedLost: {
    label: "Recurring revenue gained and lost by month", tick: compact,
    items: (d) => [[signedMoney(d.net), "net"], [money(d.gained), "gained", CHART_SUCCESS], [money(-d.lost), "lost", CHART_ALERT]],
  },
  total: {
    label: "Total monthly recurring revenue", line: "total", tick: compact, domain: ["auto", "auto"],
    items: (d) => [[money(d.total), "a month"], [signedMoney(d.net), "change"]],
  },
  days: {
    label: "Revenue per route day, by day", tick: compact,
    items: (d) => [[money(d.value), d.techs === 1 ? "revenue" : `per tech, ${d.techs} techs`], [d.stops, d.stops === 1 ? "stop" : "stops"]],
  },
  stayed: {
    label: "Plan customers still here after 90 days, by month they joined", line: "value", tick: percent,
    domain: [(min) => Math.max(0, Math.floor((min - 5) / 10) * 10), 100],
    items: (d) => [[percent(d.value), `still here after 90 days, ${d.kept} of ${d.joined} ${customers(d.joined)}`]],
  },
  profit: {
    label: "Profit after your pay, by month", line: "value", tick: percent, domain: [(min) => Math.min(0, Math.floor(min)), "auto"],
    items: (d) => [[percent(d.value), d.unpaid ? "profit, your pay not counted" : "of revenue kept as profit"]],
  },
};

function Readout({ title, items }) {
  return (
    <div className="mb-2 min-h-[46px]" aria-live="polite">
      <div className="text-14 text-ink-secondary">{title}</div>
      <div className="flex flex-wrap items-center gap-x-4">
        {items.map(([value, words, color]) => (
          <span key={words} className="flex items-center gap-1.5 text-14 text-ink-secondary">
            {color && <span aria-hidden className="h-2.5 w-2.5 rounded-[3px]" style={{ background: color }} />}
            <b className="u-nums text-16 font-semibold text-zinc-900">{value}</b>{words}
          </span>
        ))}
      </div>
    </div>
  );
}

function marks(view, picked) {
  const cells = view.data.map((d, i) => <Cell key={d.label} fillOpacity={i === picked ? 1 : 0.5} />);
  if (view.kind === "gainedLost") {
    return [
      <Bar key="gained" dataKey="gained" stackId="a" fill={CHART_SUCCESS} {...bar}>{cells}</Bar>,
      <Bar key="lost" dataKey="lost" stackId="a" fill={CHART_ALERT} {...bar}>{cells}</Bar>,
      <ReferenceLine key="zero" y={0} stroke={CHART_INK} strokeOpacity={0.5} />,
    ];
  }
  if (view.kind === "days") {
    return [
      <Bar key="value" dataKey="value" fill={CHART_PRIMARY} {...bar}>{cells}</Bar>,
      <ReferenceLine key="average" y={view.average} stroke={CHART_INK} strokeDasharray="5 4" />,
    ];
  }
  return (
    <Area type="linear" dataKey={KINDS[view.kind].line} stroke={CHART_PRIMARY} strokeWidth={2} fillOpacity={0} isAnimationActive={false}
      dot={({ cx, cy, index }) => (
        <circle key={index} cx={cx} cy={cy} r={index === picked ? 6 : 3} fill={CHART_PRIMARY} stroke="var(--surface-primary)" strokeWidth={index === picked ? 2 : 0} />
      )} />
  );
}

function RankedRows({ data }) {
  const top = Math.max(1, ...data.map((d) => d.value));
  return (
    <div className="space-y-4 py-1">
      {data.map((d) => <BarRow key={d.label} label={d.label} value={d.text} share={Math.max(0, (d.value / top) * 100)} color={d.good ? CHART_SUCCESS : CHART_PRIMARY} />)}
    </div>
  );
}

export default function KeyNumberChart({ view, height }) {
  const { data, kind } = view;
  const [pick, setPick] = useState(null);
  if (!data.length) return <EmptyState>No data yet</EmptyState>;
  if (kind === "ranked") return <RankedRows data={data} />;
  const picked = pick != null && pick < data.length ? pick : data.length - 1;
  const spec = KINDS[kind];
  const Chart = spec.line ? AreaChart : BarChart;
  const choose = (state) => {
    const index = Number(state?.activeTooltipIndex ?? NaN);
    if (data[index]) setPick(index);
  };
  return (
    <>
      <Readout title={data[picked].full} items={spec.items(data[picked])} />
      <div role="img" aria-label={spec.label} style={{ height }} className="cursor-pointer">
        <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 320, height: 200 }}>
          <Chart data={data} stackOffset="sign" barCategoryGap="22%" margin={{ top: 8, right: 18, bottom: 0, left: 0 }} onClick={choose} onMouseMove={choose}>
            <CartesianGrid strokeDasharray="3 3" stroke={CHART_GRID} vertical={false} />
            <XAxis dataKey="label" interval="equidistantPreserveStart" minTickGap={10} tick={CHART_TICK_STYLE} tickLine={false} tickMargin={8} axisLine={{ stroke: CHART_GRID }} />
            <YAxis tick={CHART_TICK_STYLE} tickFormatter={spec.tick} tickLine={false} axisLine={false} width={56} domain={spec.domain} />
            {marks(view, picked)}
          </Chart>
        </ResponsiveContainer>
      </div>
    </>
  );
}
