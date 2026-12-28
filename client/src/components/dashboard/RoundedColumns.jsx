// admin-ui-standard: v1
// Rounded columns. A column is { key, label, text, value, sub, bars }: `text` is the short figure over it, and tapping it
// shows `value` and `sub` in the card. A bar is { from, to, color, lane }: `from` lifts it off the floor, and `lane` 0 or 1
// puts two bars side by side. `text` names the lane 1 bar when there is one, and sits over that bar.
import { cn } from "../ui";

const LANES = [{ left: 0, right: "52%" }, { left: "52%", right: 0 }];
const beside = (column) => column.bars.find((bar) => bar.lane === 1);
const topOf = (column) => Math.max(0, ...column.bars.flatMap((bar) => [bar.from, bar.to]));

// Every column names its figure while they fit. A longer run names its last, its highest and its first, where there is room.
// A last column shorter than the one before it goes unnamed: its figure would sit over that taller neighbor.
export function labelled(columns) {
  if (columns.length <= 7) return columns.map((_, i) => i);
  const highest = columns.reduce((best, column, i) => (topOf(column) > topOf(columns[best]) ? i : best), 0);
  const last = columns.length - 1;
  const ends = topOf(columns[last]) < topOf(columns[last - 1]) ? [highest, 0] : [last, highest, 0];
  return ends.reduce((kept, i) => (kept.every((k) => Math.abs(k - i) >= 3) ? [...kept, i] : kept), []);
}

export default function RoundedColumns({ columns, floor = 0, label, picked, onPick }) {
  const ends = columns.flatMap((column) => column.bars.flatMap((bar) => [bar.from, bar.to]));
  const low = Math.min(floor, ...ends);
  const span = Math.max(...ends, floor) - low || 1;
  const at = (value) => ((value - low) / span) * 86;
  const named = labelled(columns);
  // In a long run a figure is wider than its column, so it sits clear of the neighbors it covers: one each side,
  // or two for an end figure, which stays inside the card.
  const long = columns.length > 7;
  const side = (i, first, last, middle) => (long && i === 0 ? first : long && i === columns.length - 1 ? last : middle);
  const clear = (i) => {
    const reach = long ? side(i, 2, 2, 1) : 0;
    return Math.max(...columns.slice(Math.max(0, i - reach), i + reach + 1).map(topOf));
  };
  return (
    <div role="group" aria-label={label} className={cn("flex", long ? "gap-1" : "gap-1.5")}>
      {columns.map((column, i) => (
        <button key={column.key} type="button" aria-label={`${column.name}: ${column.value} ${column.sub}`} aria-pressed={picked === column.key}
          onClick={() => onPick(picked === column.key ? null : column.key)}
          className="u-focus-ring min-w-0 flex-1 cursor-pointer rounded-xs border-0 bg-transparent p-0 text-14 text-ink-secondary">
          <span className="relative block h-[210px]">
            {column.bars.map((bar) => (
              <span key={`${bar.color}${bar.lane}${bar.from}`} className="waves-chart-col absolute rounded-[10px]"
                style={{ ...(LANES[bar.lane] || { left: 0, right: 0 }), background: bar.color, opacity: picked && picked !== column.key ? 0.45 : 1,
                  bottom: `${at(Math.min(bar.from, bar.to))}%`, height: `max(${bar.from === bar.to ? 0 : 5}px, ${(Math.abs(bar.to - bar.from) / span) * 86}%)` }} />
            ))}
            {named.includes(i) && (
              <span className={cn("u-nums absolute whitespace-nowrap pb-1 font-medium text-zinc-900", beside(column) ? "left-[76%] -translate-x-1/2" : side(i, "left-0", "right-0", "left-1/2 -translate-x-1/2"))}
                style={{ bottom: `${at(beside(column) ? topOf({ bars: [beside(column)] }) : clear(i))}%` }}>{column.text}</span>
            )}
          </span>
          <span className={cn("mt-1.5 flex h-5 whitespace-nowrap", column.label.length > 1 ? side(i, "justify-start", "justify-end", "justify-center") : "justify-center")}>{column.label}</span>
        </button>
      ))}
    </div>
  );
}
