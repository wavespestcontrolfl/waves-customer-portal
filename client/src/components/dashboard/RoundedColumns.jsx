// admin-ui-standard: v1
// Rounded columns. A column is { key, name, label, text, value, sub, bars }: `text` is the short figure over it, and tapping
// it shows `value` and `sub` in the headline. A bar is { from, to, color, lane, foot }: `from` lifts it off the floor, `lane`
// 0 or 1 puts two bars side by side, and `foot` is the share of it that failed, in red.
import { cn } from "../ui";
import { CHART_ALERT, CHART_BAR, stagger } from "./chartPrimitives";

const LANES = [{ left: 0, right: "52%" }, { left: "52%", right: 0 }];
const topOf = (column) => Math.max(0, ...column.bars.flatMap((bar) => [bar.from, bar.to]));

// One bar a column, for rows of { key, name, value, sub, text, amount }. Only the ends are dated.
export const series = (rows) => rows.map((row, i) => ({
  ...row, label: i === 0 || i === rows.length - 1 ? row.name : "\u00a0", bars: [{ from: 0, to: row.amount, color: CHART_BAR }],
}));

// Every column names its figure while they fit. A longer run names its last, its highest and its first, where there is room.
// A last column shorter than the one before it goes unnamed: its figure would sit over that taller neighbor.
const fits = (columns) => columns.length <= 7 || (columns.length === 8 && columns.every(({ text }) => text?.length <= 4));
export function labelled(columns) {
  if (fits(columns)) return columns.map((_, i) => i);
  const highest = columns.reduce((best, column, i) => (topOf(column) > topOf(columns[best]) ? i : best), 0);
  const last = columns.length - 1;
  const ends = topOf(columns[last]) < topOf(columns[last - 1]) ? [highest, 0] : [last, highest, 0];
  return ends.reduce((kept, i) => (kept.every((k) => Math.abs(k - i) >= 3) ? [...kept, i] : kept), []);
}

// More columns than this are too thin to tap.
const TAPPED = 14;

function Bar({ bar, at, size, faded, delay }) {
  return (
    <span className="waves-chart-col absolute flex flex-col justify-end overflow-hidden rounded-[10px]"
      style={{ ...(LANES[bar.lane] || { left: 0, right: 0 }), ...delay, background: bar.color, opacity: faded ? 0.45 : 1,
        bottom: `${at(Math.min(bar.from, bar.to))}%`, height: `max(${bar.from === bar.to ? 0 : 5}px, ${size(bar)}%)` }}>
      {bar.foot > 0 && <span className="block min-h-1 shrink-0" style={{ height: `${bar.foot * 100}%`, background: CHART_ALERT }} />}
    </span>
  );
}

export default function RoundedColumns({ columns, floor = 0, label, picked, onPick }) {
  const ends = columns.flatMap((column) => column.bars.flatMap((bar) => [bar.from, bar.to]));
  const low = Math.min(floor, ...ends);
  const span = Math.max(...ends, floor) - low || 1;
  const at = (value) => ((value - low) / span) * 86;
  const named = labelled(columns);
  // In a long run a figure is wider than its column, so it sits clear of the neighbors it covers: one each side,
  // or two for an end figure, which stays inside the card.
  const long = !fits(columns);
  const side = (i, first, last, middle) => (long && i === 0 ? first : long && i === columns.length - 1 ? last : middle);
  const clear = (i) => {
    const reach = long ? side(i, 2, 2, 1) : 0;
    return Math.max(...columns.slice(Math.max(0, i - reach), i + reach + 1).map(topOf));
  };
  const tapped = columns.length <= TAPPED;
  const Column = tapped ? "button" : "span";
  const act = ({ key }) => (tapped ? { type: "button", "aria-pressed": picked === key, onClick: () => onPick(picked === key ? null : key) } : { role: "img" });
  return (
    <div role="group" aria-label={label} className={cn("flex justify-around", !long && "gap-1.5", long && (tapped ? "gap-1" : "gap-0.5"))}>
      {columns.map((column, i) => (
        <Column key={column.key} {...act(column)} aria-label={`${column.name}: ${column.value} ${column.sub}`}
          className={cn("min-w-0 max-w-24 flex-1 p-0 text-14 text-ink-secondary", tapped && "u-focus-ring cursor-pointer rounded-xs border-0 bg-transparent")}>
          <span className="relative block h-44">
            {column.bars.map((bar) => (
              <Bar key={`${bar.color}${bar.lane}${bar.from}`} bar={bar} at={at} size={({ from, to }) => (Math.abs(to - from) / span) * 86} faded={picked && picked !== column.key} delay={stagger(i, columns.length)} />
            ))}
            {named.includes(i) && (
              <span className={cn("u-nums absolute whitespace-nowrap pb-1 font-medium text-zinc-900", side(i, "left-0", "right-0", "left-1/2 -translate-x-1/2"))}
                style={{ bottom: `${at(clear(i))}%` }}>{column.text}</span>
            )}
          </span>
          <span className={cn("mt-1.5 flex h-5 whitespace-nowrap", column.label.length > 1 ? side(i, "justify-start", "justify-end", "justify-center") : "justify-center")}>{column.label}</span>
        </Column>
      ))}
    </div>
  );
}
