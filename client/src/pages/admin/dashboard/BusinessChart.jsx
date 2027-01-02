// admin-ui-standard: v1
// DRAFT for the owner's picture. The one look of every card on the Business tab, made of the shared report parts: the point
// in one sentence, one gray line, the same gap, then the chart. Number boxes with nothing to compare share one row.
import { MoneySummaryGrid } from "../../../components/admin/MoneyLayout";
import { CHART_BAR, CHART_BAR_SOFT, SplitBar } from "../../../components/dashboard/chartPrimitives";
import { BarRows, Exhibit } from "../../../components/dashboard/exhibits";
import SmoothLine from "../../../components/dashboard/SmoothLine";
import { cn } from "../../../components/ui";

export const PAIR = "grid gap-3 empty:hidden md:grid-cols-2 md:[&>:last-child:nth-child(odd)]:col-span-2";

/** `title`, `sub` and `bad` are what section-headlines.js answers. */
export function ReportCard({ title, sub, bad, className, children }) {
  const gray = sub?.replaceAll(" · ", "\u00a0· "); // a wrapped line never starts with a dot
  return <Exhibit headline={{ say: title, sub: gray, bad }} className={cn("min-w-0", className)}>{children}</Exhibit>;
}

// The parts of one whole as one bar, as round as every other bar.
export const Split = ({ parts }) => <div className="[&_.waves-chart-mark]:overflow-hidden [&_.waves-chart-mark]:rounded-full"><SplitBar parts={parts} /></div>;

/** One bar for a part and the rest of its whole. */
export function PartOfWhole({ pct, label, rest, color = CHART_BAR }) {
  const left = Math.max(0, Math.round((100 - pct) * 10) / 10);
  return (
    <Split parts={[
      { label, amount: Math.min(pct, 100), value: `${pct}%`, color },
      ...(left > 0 ? [{ label: rest, amount: left, value: `${left}%`, color: CHART_BAR_SOFT }] : []),
    ]} />
  );
}

/** A slide of tile-charts.js: `line` over time, `parts` of one whole, or `rows` to compare. */
export function ChartBody({ slide: { name, line, parts, rows, whole, unfinished } }) {
  if (line) return <SmoothLine points={line} label={name} unfinished={unfinished} />;
  if (parts) return <Split parts={parts} />;
  return rows ? <BarRows rows={rows} max={whole} /> : null;
}

const pointOf = (point) => ({ ...point, value: point.amount, spoken: point.value });
// business-slides.js writes its cards for the swiping card: the same numbers, in this look. Who did the stops is one whole.
function fromSlide({ name, say, note, line, rows, ...slide }) {
  const whole = name === "Without you";
  return { ...slide, name, title: say || name, sub: [say && name, note].filter(Boolean).join(" · "), line: line?.map(pointOf), parts: whole ? rows : undefined, rows: whole ? undefined : rows };
}

/** Chart cards, two to a row on a computer. */
export const ChartCards = ({ slides }) => <div className={PAIR}>{slides.map((slide) => <ReportCard key={slide.name} {...slide}><ChartBody slide={slide} /></ReportCard>)}</div>;
/** The first cards of the Business tab. */
export const FirstCards = ({ slides, old }) => <div aria-busy={old} className={cn(old && "opacity-60")}><ChartCards slides={slides.map(fromSlide)} /></div>;

// Two to a row on a phone and never cut at the edge, as the Mixing calculator does; a last box alone fills its row.
const BOXES = cn(
  "[--money-gap:0px] [--money-inset:16px] !flex flex-wrap gap-px !overflow-hidden !bg-[var(--border-default)]",
  "[&>*]:relative [&>*]:!px-4 [&>*]:!border-0 [&>*]:bg-[var(--surface-primary)] [&>*]:![flex:1_1_40%]",
);
// On a computer three or four to a row, so that no box is left alone.
const wide = (n) => (n === 5 || n === 6 || n === 9 ? "md:[&>*]:![flex:1_1_30%]" : "md:[&>*]:![flex:1_1_22%]");
export const NumberBoxes = ({ items }) => (items.length > 0 ? <MoneySummaryGrid items={items} className={cn(BOXES, wide(items.length))} /> : null);
