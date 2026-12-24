// admin-ui-standard: v1
// How something went over time: one smooth line that draws itself in, with its last, highest and lowest point named. A tap
// names any other. A point is { key, name, label, value, text, spoken, bad }: `label` is under the chart, `name` and
// `spoken` are read aloud, and `bad` is the part of the value that failed, drawn as a red line. Colors and motion are the
// .waves-line rules in admin-waves.css.
import { useId, useState } from "react";
import { cn } from "../ui";

// The curve never swings past its points: each bend is flat where the run turns.
export function curve(spots) {
  const slope = (i) => {
    const [before, at, after] = [spots[i - 1], spots[i], spots[i + 1]];
    if (!before || !after || (at.y - before.y) * (after.y - at.y) <= 0) return 0;
    const [a, b] = [at.y - before.y, after.y - at.y];
    return (2 * a * b) / (a + b);
  };
  return spots.slice(1).reduce((path, to, i) => {
    const from = spots[i];
    const third = (to.x - from.x) / 3;
    return `${path} C${from.x + third},${from.y + slope(i) / 3} ${to.x - third},${to.y - slope(i + 1) / 3} ${to.x},${to.y}`;
  }, `M${spots[0].x},${spots[0].y}`);
}

// The points that carry their number: the last, the highest and the lowest, where they do not crowd each other.
export function named(values) {
  const room = Math.ceil(values.length / 7);
  return [values.length - 1, values.lastIndexOf(Math.max(...values)), values.lastIndexOf(Math.min(...values))]
    .reduce((kept, i) => (kept.every((k) => Math.abs(k - i) >= room) ? [...kept, i] : kept), []);
}

const FLOOR = 82; // percent down the chart where zero sits; the room under it is for a low point's number
const TOP = 18;

function Marks({ main, bad, shown }) {
  const fade = useId();
  const path = curve(main);
  return (
    <div aria-hidden="true" className="waves-line absolute inset-0">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
        <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--waves-bar)" stopOpacity="0.28" />
          <stop offset="1" stopColor="var(--waves-bar)" stopOpacity="0" />
        </linearGradient>
        <path d={`${path} L${main.at(-1).x},${FLOOR} L${main[0].x},${FLOOR} Z`} fill={`url(#${fade})`} />
        <path d={path} className="waves-line-stroke" />
        {bad && <path d={curve(bad)} className="waves-line-stroke waves-line-bad" />}
      </svg>
      {shown.map((i) => <i key={i} style={{ left: `${main[i].x}%`, top: `${main[i].y}%` }} />)}
    </div>
  );
}

export default function SmoothLine({ points }) {
  const [tapped, setTapped] = useState(null); // the point itself: its place moves when the period changes
  const at = points.findIndex((p) => p.key === tapped);
  const picked = at < 0 ? null : at;
  const values = points.map((p) => p.value);
  const most = Math.max(...values) || 1;
  const spots = (list) => list.map((value, i) => ({ x: ((i + 0.5) / points.length) * 100, y: FLOOR - (value / most) * (FLOOR - TOP) }));
  const main = spots(values);
  const shown = picked === null ? named(values) : [picked];
  // A number sits outside the bend, so the line never runs through it.
  const under = (i) => main[i].y > ((main[i - 1] ?? main[i]).y + (main[i + 1] ?? main[i]).y) / 2;
  const every = points.length <= 8 && points.every((p) => p.label.length <= 5);
  const labels = every || points.length === 1 ? points : [points[0], points[picked], points.at(-1)].filter((p, i, all) => p && all.indexOf(p) === i);
  return (
    <div>
      <div className="relative h-40">
        <Marks main={main} bad={points.some((p) => p.bad > 0) && spots(points.map((p) => p.bad || 0))} shown={shown} />
        {shown.map((i) => (
          <span key={points[i].key} aria-hidden="true" className={cn("absolute -translate-x-1/2 whitespace-nowrap text-14 font-semibold leading-none u-nums", under(i) ? "mt-2.5" : "-mt-2.5 -translate-y-full")} style={{ left: `${main[i].x}%`, top: `${main[i].y}%` }}>
            {points[i].text}
          </span>
        ))}
        <ol className="absolute inset-0 m-0 flex list-none p-0">
          {points.map((p, i) => (
            <li key={p.key} className="min-w-0 flex-1">
              <button type="button" aria-pressed={picked === i} aria-label={`${p.name}: ${p.spoken ?? p.text}`} onClick={() => setTapped(picked === i ? null : p.key)}
                className="u-focus-ring h-full w-full cursor-pointer rounded-xs border-0 bg-transparent p-0" />
            </li>
          ))}
        </ol>
      </div>
      <div aria-hidden="true" className={cn("flex justify-between text-14 text-ink-secondary", every && "[&>span]:flex-1 [&>span]:text-center")}>
        {labels.map((p) => <span key={p.key}>{p.label}</span>)}
      </div>
    </div>
  );
}
