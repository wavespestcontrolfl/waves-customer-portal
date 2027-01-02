// admin-ui-standard: v1
// The one look of every card on the Business tab, made of the shared report parts: the point
// in one sentence, one gray line, the same gap, then the chart. Number boxes with nothing to compare share one row.
import { Fragment } from "react";
import { MoneySummaryGrid } from "../../../components/admin/MoneyLayout";
import { CHART_BAR, CHART_BAR_SOFT, SplitBar } from "../../../components/dashboard/chartPrimitives";
import { BarRows, ChartSlides, Exhibit } from "../../../components/dashboard/exhibits";
import SmoothLine from "../../../components/dashboard/SmoothLine";
import { cn } from "../../../components/ui";
import { businessSlides } from "../business-slides";

// Side by side on a computer: three to a row where they fit, and never a hole beside the last one.
const ROW = "md:gap-3 max-xl:[&>*:last-child:nth-child(odd)]:col-span-full";
const THREE = "xl:!grid-cols-3";

/** Cards on one subject, swiped on a phone. A card is { key, urgent, node }; an `urgent` one (a loss, a missed goal, a number
 * that could not be read) is never behind a swipe: it stands above the others. */
export function Swipe({ label, cards }) {
  const shown = cards.filter(Boolean);
  const calm = shown.filter((card) => !card.urgent);
  const draw = ({ key, node }) => <Fragment key={key}>{node}</Fragment>;
  return (
    <div className="grid grid-cols-1 gap-3 empty:hidden">
      {shown.filter((card) => card.urgent).map(draw)}
      {calm.length > 0 && <ChartSlides label={label} className={cn(ROW, calm.length === 3 && THREE)}>{calm.map(draw)}</ChartSlides>}
    </div>
  );
}

/** `title`, `sub` and `bad` are what section-headlines.js answers. */
export function ReportCard({ title, sub, bad, className, children }) {
  const gray = sub && (sub[0].toUpperCase() + sub.slice(1)).replaceAll(" · ", "\u00a0· "); // a wrapped line never starts with a dot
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
export function ChartBody({ slide: { name, line, parts, rows, whole, unfinished, unread } }) {
  if (unread) return <div className="text-22 font-medium leading-tight text-[var(--waves-navy)]">—</div>;
  if (line) return <SmoothLine points={line} label={name} unfinished={unfinished} />;
  if (parts) return <Split parts={parts} />;
  return rows ? <BarRows rows={rows} max={whole} /> : null;
}

const pointOf = (point) => ({ ...point, value: point.amount, spoken: point.value });
// business-slides.js writes its cards for the swiping card: the same numbers, in this look. Who did the stops is one whole.
function fromSlide({ name, state, say, note, line, rows, ...slide }) {
  const whole = name === "Without you";
  return { ...slide, name, title: say || name, sub: state ? name : note, line: line?.map(pointOf), parts: whole ? rows : undefined, rows: whole ? undefined : rows };
}

export const cardOf = (slide) => ({ key: slide.name, urgent: slide.bad || slide.unread || slide.urgent, node: <ReportCard {...slide}><ChartBody slide={slide} /></ReportCard> });
/** One figure with no goal, past or whole to set it against is no chart: a full bar alone proves nothing, so it is a number box. */
export const isLone = ({ rows, whole }) => rows?.length === 1 && whole == null;
export const boxOf = ({ name, rows: [{ value }], sub, bad }) => ({ label: name, value, sub: sub?.split(" · ").filter((fact) => fact !== name).join(" · "), alert: bad });

/** The first cards of the Business tab: the two lines in one row, and the split bar, half as tall, under them. */
export function firstCards(value, { waiting, old }) {
  if (!value && !waiting) return null; // the read failed: its red line stands alone
  const slides = businessSlides({ value }).map(fromSlide);
  const cards = slides.filter((slide) => !isLone(slide)).map(cardOf);
  const split = cards.filter(({ key }) => key === "Without you");
  return (
    <div aria-busy={old} className={cn("grid min-w-0 grid-cols-1 gap-3", old && "opacity-60")}>
      <Swipe label="Office cost and stops an hour" cards={cards.filter((card) => !split.includes(card))} />
      {split.map(({ key, node }) => <Fragment key={key}>{node}</Fragment>)}
      <NumberBoxes items={slides.filter(isLone).map(boxOf)} />
    </div>
  );
}

// Two to a row on a phone and never cut at the edge, as the Mixing calculator does; a last box alone fills its row.
const BOXES = cn(
  "[--money-gap:0px] [--money-inset:16px] !flex flex-wrap gap-px !overflow-hidden !bg-[var(--border-default)]",
  "[&>*]:relative [&>*]:!px-4 [&>*]:!border-0 [&>*]:bg-[var(--surface-primary)] [&>*]:![flex:1_1_40%]",
);
// On a computer three or four to a row, so that no box is left alone.
const wide = (n) => (n === 5 || n === 6 || n === 9 ? "md:[&>*]:![flex:1_1_30%]" : "md:[&>*]:![flex:1_1_22%]");
export const NumberBoxes = ({ items }) => (items.length > 0 ? <MoneySummaryGrid items={items} className={cn(BOXES, wide(items.length))} /> : null);
