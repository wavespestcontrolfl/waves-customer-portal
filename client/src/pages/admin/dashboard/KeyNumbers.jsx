// admin-ui-standard: v1
// The dashboard's first screen: today, the money cards, then four numbers. The number you pick fills the chart beside the
// list; on a phone it opens under its own row.
import { Suspense, useState } from "react";
import { BarChart3, ChevronDown, ChevronRight, Table2 } from "lucide-react";
import { ActionFeedback, Button, Card, CardBody, CardHeader, CardTitle, Tab, TabList, Table, TBody, TD, TH, THead, TR, Tabs, cn } from "../../../components/ui";
import { lazyPanel } from "../../../components/LazyPanel";
import { CHART_ALERT, CHART_INK, CHART_PRIMARY } from "../../../components/dashboard/chartPrimitives";
import SliderCard from "../../../components/dashboard/SliderCard";
import { buildKeyNumbers, buildToday, money } from "./key-numbers";
import { buildMoneyCards } from "./money-cards";
import { RowLink } from "./RowLink";

const KeyNumberChart = lazyPanel(() => import("./KeyNumberChart"));
const LINE = "border-0 border-solid border-[var(--border-default)]";
const NAVY = "text-[var(--waves-navy)]";
const toneClass = (tone) => cn("u-nums font-semibold", tone === "bad" ? "text-alert-fg" : NAVY);

function stopsText(stops) {
  if (!stops) return "—";
  if (stops.total === 0) return "No stops today";
  return <><b className="u-nums font-semibold text-zinc-900">{stops.done} of {stops.total}</b> stops done</>;
}

function TodayStrip({ perTech, stops, needs }) {
  return (
    <Card className="overflow-hidden lg:grid lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-5 p-4">
        <div>
          <div className={cn("u-nums text-28 font-semibold leading-none", NAVY)}>{perTech}</div>
          <div className="mt-1.5 text-14 text-ink-secondary">per tech today</div>
        </div>
        <div>
          {stops?.total > 0 && (
            <div className={cn("mb-1.5 flex", stops.total > 16 ? "gap-0.5" : "gap-1")} aria-hidden>
              {Array.from({ length: stops.total }, (_, i) => (
                <span key={i} className="h-3 min-w-0 flex-1 rounded-[3px]" style={{ background: i < stops.done ? "var(--waves-ocean)" : "var(--border-default)" }} />
              ))}
            </div>
          )}
          <div className="text-14 text-ink-secondary">{stopsText(stops)}</div>
        </div>
      </div>
      <ul aria-label="Needs you" className={cn(LINE, "m-0 list-none border-t p-0 md:flex lg:border-l lg:border-t-0")}>
        {needs.map(({ id, value, label, href }, i) => (
          <li key={id} className={cn(LINE, "md:flex-1", i > 0 && "border-t md:border-l md:border-t-0")}>
            <RowLink href={href} className="u-focus-ring flex min-h-[48px] items-center gap-2 px-4 text-16 no-underline hover:bg-zinc-50 md:h-full">
              <b className={cn("u-nums font-semibold", NAVY)}>{value}</b>
              <span className="min-w-0 flex-1 text-14 text-ink-secondary">{label}</span>
              <ChevronRight size={18} aria-hidden className="shrink-0 text-ink-tertiary" />
            </RowLink>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function MiniLine({ values }) {
  const [low, high] = [Math.min(...values), Math.max(...values)];
  const points = values.map((v, i) => `${2 + (i / (values.length - 1)) * 96},${92 - ((v - low) / (high - low || 1)) * 84}`).join(" ");
  return <polyline fill="none" stroke={CHART_PRIMARY} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" points={points} />;
}

function MiniBars({ values }) {
  const [low, high] = [Math.min(0, ...values), Math.max(0, ...values)];
  const y = (v) => ((high - v) / (high - low || 1)) * 100;
  const step = 100 / values.length;
  return values.map((v, i) => (
    <rect key={i} x={i * step + step * 0.14} width={step * 0.72} y={Math.min(y(v), y(0))} height={Math.max(2, Math.abs(y(v) - y(0)))}
      fill={v < 0 ? CHART_ALERT : CHART_PRIMARY} opacity={i === values.length - 1 ? 1 : 0.5} />
  ));
}

function MiniRows({ values }) {
  const top = Math.max(...values);
  return values.map((v, i) => <rect key={i} x="0" y={i * 26} width={(v / top) * 100} height="16" fill={CHART_PRIMARY} />);
}

const MINIS = { line: MiniLine, bars: MiniBars, rows: MiniRows };

// The small shape beside a number: decoration, since the chart and the table hold the figures.
function Mini({ mini }) {
  const Shape = mini && mini.values.length > 1 ? MINIS[mini.kind] : null;
  return (
    <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="block h-7 w-16 shrink-0">
      {Shape && <Shape values={mini.values} />}
    </svg>
  );
}

function ViewTable({ label, view, rows }) {
  return (
    <Table aria-label={`${label}: ${view.name}`}>
      <THead><TR>{view.head.map((h, i) => <TH key={h} align={i ? "right" : "left"}>{h}</TH>)}</TR></THead>
      <TBody>{rows.map((row) => <TR key={row[0]}>{row.map((cell, i) => <TD key={view.head[i]} nums align={i ? "right" : "left"}>{cell}</TD>)}</TR>)}</TBody>
    </Table>
  );
}

function Explore({ item, height }) {
  const [name, setName] = useState(item.views[0].name);
  const [table, setTable] = useState(false);
  const view = item.views.find((v) => v.name === name) || item.views[0];
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {item.views.length > 1 && (
          <Tabs value={view.name} onValueChange={setName}>
            <TabList aria-label={`${item.label} views`}>{item.views.map((v) => <Tab key={v.name} value={v.name}>{v.name}</Tab>)}</TabList>
          </Tabs>
        )}
        {view.average != null && (
          <span className="flex items-center gap-1.5 text-14 text-ink-secondary">
            <svg width="22" height="2" aria-hidden><line x1="0" x2="22" y1="1" y2="1" stroke={CHART_INK} strokeWidth="2" strokeDasharray="5 4" /></svg>
            28-day average {money(view.average)}
          </span>
        )}
        <span className="ml-auto flex items-center">
          <Button variant="ghost" className="!px-3" onClick={() => setTable(!table)} aria-label={table ? "Show chart" : "Show table"}>
            {table ? <BarChart3 size={18} aria-hidden /> : <Table2 size={18} aria-hidden />}
          </Button>
        </span>
      </div>
      {table && view.rows.length > 0
        ? <ViewTable label={item.label} view={view} rows={view.rows} />
        : (
          <Suspense fallback={<div className="py-10 text-center text-14 text-ink-secondary" style={{ minHeight: height }}>Loading chart…</div>}>
            <KeyNumberChart key={view.name} view={view} height={height} />
          </Suspense>
        )}
    </div>
  );
}

function NumberRow({ item, open, phone, onSelect }) {
  const hasDetail = item.views.length > 0;
  return (
    <li className={cn(LINE, "border-t first:border-t-0 lg:flex-1")}>
      <button type="button" disabled={!hasDetail} aria-expanded={phone ? open : undefined} aria-pressed={phone ? undefined : open} onClick={() => onSelect(phone && open ? null : item.id)}
        className={cn("u-focus-ring flex min-h-[72px] w-full items-center gap-3 border-0 px-4 py-3 text-left enabled:cursor-pointer lg:h-full",
          open && !phone ? "bg-[var(--waves-ice)]" : "bg-transparent enabled:hover:bg-zinc-50")}>
        <span className="min-w-0 flex-1">
          <span className="block text-16 font-medium text-zinc-900">{item.label}</span>
          <span className="block text-14 text-ink-secondary">{item.state ? item.sub : item.caveat ?? item.when}</span>
        </span>
        {!phone && <Mini mini={item.mini} />}
        <span className={cn("min-w-[68px] text-right text-22", toneClass(item.tone))}>{item.value}</span>
        {phone && hasDetail && <ChevronDown size={18} aria-hidden className={cn("shrink-0 text-ink-tertiary transition-transform", open && "rotate-180")} />}
      </button>
      {phone && open && hasDetail && (
        <div className="px-4 pb-4">
          <p className="m-0 mb-2 text-14 text-ink-secondary">{item.caveat ? item.when : item.sub}</p>
          <Explore item={item} height={220} />
        </div>
      )}
    </li>
  );
}

function ChartPanel({ item }) {
  return (
    <Card>
      <CardHeader><CardTitle>{item.label}, {item.when.replace(/^(This|Last)/, (word) => word.toLowerCase())}</CardTitle></CardHeader>
      <CardBody>
        <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className={cn("text-[40px] leading-none", toneClass(item.tone))}>{item.value}</span>
          <span className="text-14 text-ink-secondary">{item.sub}</span>
        </div>
        {item.views.length > 0 && <Explore key={item.id} item={item} height={236} />}
      </CardBody>
    </Card>
  );
}

const FEEDS = ["recurringPlansBridge", "opsMetrics", "capAlloc", "buyerView", "today", "staleVisits", "aging", "alerts", "compare", "revenueByMonth", "cashForecast"];

export default function KeyNumbers({ values, errors, phone, onRetry }) {
  const [picked, setPicked] = useState("route");
  const items = buildKeyNumbers(values, errors);
  const failed = FEEDS.some((key) => errors[key] && !(key === "cashForecast" && errors[key].status === 403)) || items.some((item) => item.state === "unavailable");
  const open = items.find((item) => item.id === picked);
  return (
    <div className="space-y-4">
      {failed && <ActionFeedback error onRetry={onRetry}>Some numbers could not be refreshed.</ActionFeedback>}
      <TodayStrip {...buildToday(values)} />
      <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
        {buildMoneyCards(values, errors).map((card) => <SliderCard key={card.id} title={card.title} slides={card.slides} />)}
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <Card className="overflow-hidden">
          <ul aria-label="Key numbers" className="m-0 flex h-full list-none flex-col p-0">
            {items.map((item) => <NumberRow key={item.id} item={item} open={item.id === picked} phone={phone} onSelect={setPicked} />)}
          </ul>
        </Card>
        {!phone && open && <ChartPanel item={open} />}
      </div>
    </div>
  );
}
