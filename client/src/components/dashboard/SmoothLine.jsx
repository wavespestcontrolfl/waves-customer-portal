// admin-ui-standard: v1
// How something went over time: one smooth line that draws itself in, with its last, highest and lowest point named. A tap
// names any other. A point is { key, name, label, value, text, spoken, bad }: `label` is under the chart, `name` and
// `spoken` are read aloud. Two more lines can be drawn: `bad` in red (what failed or was lost) and `soft` in pale blue
// (what to compare with). A `value` or `soft` that is null is not known: the line leaves a gap there, never joined over. `unfinished` dashes the way to the last point, for a month still running. A card that shows the
// tapped point itself passes `picked` and `onPick`. `zeroName` names the line at zero, such as a target, and dashes it: pass it when a value is how far from it. Colors and motion are the .waves-line rules in admin-waves.css.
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

// The points that carry their number: the last, the highest and the lowest, where they do not crowd each other. An
// unfinished last point gives way to the highest. The lowest goes unnamed when
// a second line runs through where its number would be.
export function named(values, { unfinished = false, crowded = false } = {}) {
  const room = Math.ceil(values.length / 7);
  const known = values.filter((value) => value !== null);
  const ends = [values.lastIndexOf(known.at(-1)), values.lastIndexOf(Math.max(...known))];
  return [...(unfinished ? ends.reverse() : ends), ...(crowded ? [] : [values.lastIndexOf(Math.min(...known))])]
    .reduce((kept, i) => (i >= 0 && kept.every((k) => Math.abs(k - i) >= room) ? [...kept, i] : kept), []);
}

const FLOOR = 82; // percent down the chart where the lowest value or zero sits; the room under it is for a low point's number
const TOP = 18;
const NUMBER_ROOM = 18; // percent of the chart a number under its point takes up

// The curve in two parts: the finished run, and the way to a last point that is still open.
function parts(spots, unfinished) {
  const [start, ...bends] = curve(spots).split(" C");
  if (!unfinished || bends.length === 0) return [curve(spots)];
  const from = spots.at(-2);
  return [[start, ...bends.slice(0, -1)].join(" C"), `M${from.x},${from.y} C${bends.at(-1)}`];
}

function Marks({ main, lines, soft, bad, shown, zero, under, unfinished, zeroName }) {
  const fade = useId();
  const alone = lines.filter((run) => run.length === 1).map(([spot]) => main.indexOf(spot));
  return (
    <div aria-hidden="true" className="waves-line absolute inset-0">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
        <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--waves-bar)" stopOpacity="0.28" />
          <stop offset="1" stopColor="var(--waves-bar)" stopOpacity="0" />
        </linearGradient>
        {under && <path d={`M0,${zero} L100,${zero}`} className={zeroName ? "waves-line-target" : "waves-line-zero"} />}
        {lines.map((run) => <path key={run[0].x} d={`${curve(run)} L${run.at(-1).x},${zero} L${run[0].x},${zero} Z`} fill={`url(#${fade})`} />)}
        {soft && soft.map((run) => <path key={run[0].x} d={curve(run)} className="waves-line-stroke waves-line-soft" />)}
        {lines.map((run) => parts(run, unfinished && run.includes(main.at(-1))).map((d, i) => <path key={d} d={d} className={cn("waves-line-stroke", i === 1 && "waves-line-open")} />))}
        {bad && <path d={curve(bad)} className="waves-line-stroke waves-line-bad" />}
      </svg>
      {zeroName && <span className={cn("absolute left-0 text-14 leading-none text-ink-secondary", main[0].y < zero ? "pt-1" : "-translate-y-full pb-1")} style={{ top: `${zero}%` }}>{zeroName}</span>}
      {[...new Set([...shown, ...alone])].map((i) => <i key={i} className={main[i].y > zero ? "waves-line-below" : undefined} style={{ left: `${main[i].x}%`, top: `${main[i].y}%` }} />)}
    </div>
  );
}

const lineOf = (points, name) => points.some((p) => p[name]) && points.map((p) => (p[name] === null ? null : p[name] || 0));

// A second line in the stretches where it is known: a point whose figure is null leaves a gap.
function runs(spots, values) {
  const out = [[]];
  spots.forEach((spot, i) => (values[i] === null ? out.push([]) : out.at(-1).push(spot)));
  return out.filter((run) => run.length > 0);
}

export default function SmoothLine({ points, unfinished = false, label, picked: held, onPick, zeroName }) {
  const [own, setOwn] = useState(null); // the point itself: its place moves when the period changes
  const [tapped, setTapped] = onPick ? [held, onPick] : [own, setOwn];
  const at = points.findIndex((p) => p.key === tapped);
  const picked = at < 0 ? null : at;
  const values = points.map((p) => p.value);
  const [soft, bad] = [lineOf(points, "soft"), lineOf(points, "bad")];
  const all = [...values.filter((value) => value !== null), ...(soft || []), ...(bad || []), 0];
  const low = Math.min(...all);
  const span = Math.max(...all) - low || 1;
  const yOf = (value) => FLOOR - ((value - low) / span) * (FLOOR - TOP);
  const spots = (list) => list.map((value, i) => ({ x: ((i + 0.5) / points.length) * 100, y: yOf(value) }));
  const main = spots(values);
  const lowest = values.lastIndexOf(Math.min(...values.filter((value) => value !== null)));
  const beside = (i, step) => (values[i + step] == null ? main[i] : main[i + step]);
  // Whether a second line runs through where the number under a point would be, or over it with `side` -1.
  const crowded = (i, side = 1) => [soft, bad].some((line) => {
    const gap = line && line[i] != null ? (yOf(line[i]) - main[i].y) * side : -1;
    return gap >= 0 && gap < NUMBER_ROOM;
  });
  const shown = picked === null ? named(values, { unfinished, crowded: crowded(lowest) }) : [picked];
  // A number sits outside the bend, so the line never runs through it, and above its point when a second line is just below, and under it when one is just above.
  const under = (i) => !crowded(i) && (crowded(i, -1) || main[i].y > (beside(i, -1).y + beside(i, 1).y) / 2);
  const every = points.every((p) => p.label.length <= (points.length <= 8 ? 5 : 1));
  const labels = every || points.length === 1 ? points : [points[0], points[picked], points.at(-1)].filter((p, i, all) => p && all.indexOf(p) === i);
  return (
    <div role={label && "group"} aria-label={label}>
      <div className="relative h-40">
        <Marks main={main} lines={runs(main, values)} soft={soft && runs(spots(soft), soft)} bad={bad && spots(bad)} shown={shown} zero={yOf(0)} under={low < 0 || Boolean(zeroName)} zeroName={zeroName} unfinished={unfinished} />
        {shown.map((i) => (
          <span key={points[i].key} aria-hidden="true" className={cn("absolute -translate-x-1/2 whitespace-nowrap text-14 font-semibold leading-none u-nums", values[i] < 0 && "text-alert-fg", under(i) ? "mt-2.5" : "-mt-2.5 -translate-y-full")} style={{ left: `${main[i].x}%`, top: `${main[i].y}%` }}>
            {points[i].text}
          </span>
        ))}
        <ol className="absolute inset-0 m-0 flex list-none p-0">
          {points.map((p, i) => (
            <li key={p.key} className="min-w-0 flex-1">
              <button type="button" aria-pressed={picked === i} aria-label={`${p.name}: ${p.spoken ?? p.text}`} onClick={() => p.value !== null && setTapped(picked === i ? null : p.key)}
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
