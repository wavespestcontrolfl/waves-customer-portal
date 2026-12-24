// admin-ui-standard: v1
import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Card, CardBody, cn } from "../../../components/ui";
import { MEASURES, bucketLabel } from "./usage";

// The Agents charts: a card that opens with what the chart shows (`say`), one gray line on what it is (`sub`), then the marks. Days and
// hours are a line; things compared are bars. Colors and motion
// are the .waves-fig rules in admin-waves.css.

// Marks grow in when the card comes on screen, and again each time it is swiped back to. The words and the labels
// never wait for it. Reduced motion, print and old browsers get the finished chart.
function useGrow() {
  const ref = useRef(null);
  const [grow, setGrow] = useState(undefined);
  useLayoutEffect(() => {
    if (typeof IntersectionObserver === "undefined") return undefined;
    setGrow("wait");
    const observer = new IntersectionObserver(([entry]) => {
      const shown = entry.intersectionRect.width / (entry.boundingClientRect.width || 1);
      if (shown > 0.6) setGrow("go");
      else if (entry.isIntersecting && shown < 0.3) setGrow("wait");
    }, { threshold: [0, 0.05, 0.1, 0.2, 0.3, 0.45, 0.6, 0.75, 0.9, 1] });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, grow];
}

// `name` goes over the headline only where the card needs a name of its own, such as a model.
export function Fig({ name, say, sub, bad = false, children }) {
  const [ref, grow] = useGrow();
  return (
    <div ref={ref} data-grow={grow} className="waves-fig flex w-full min-w-0">
      <Card className="w-full min-w-0"><CardBody>
        {name && <div className="mb-2 text-16 font-medium">{name}</div>}
        <h3 className={cn("m-0 text-22 font-semibold leading-tight u-nums", bad ? "text-alert-fg" : "text-[var(--waves-navy)]")}>{say}</h3>
        <p className="m-0 mb-4 mt-1 text-14 text-ink-secondary">{sub}</p>
        {children}
      </CardBody></Card>
    </div>
  );
}

// A smooth line through the points that never swings past them: each bend is flat where the run turns.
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

const FEW = 8;
const FLOOR = 82; // percent down the chart where zero sits; the room under it is for a low point's number

// How something went over days or hours. A tap on a day shows its number. On calls, the red line is the calls that failed.
export function Line({ points, unit, measure }) {
  const fade = useId();
  const [tapped, setTapped] = useState(null); // the day itself: its place moves when the period changes
  const { short, format } = MEASURES[measure];
  const at = points.findIndex((p) => p.t === tapped);
  const picked = at < 0 ? null : at;
  const values = points.map((p) => p[measure]);
  const most = Math.max(...values) || 1;
  const few = points.length <= FEW;
  const label = (p, brief) => bucketLabel(p.t, unit, brief);
  const failed = (p) => (measure === "calls" ? p.errors : 0);
  const spots = (list) => list.map((value, i) => ({ x: ((i + 0.5) / points.length) * 100, y: FLOOR - (value / most) * (FLOOR - 18) }));
  const main = spots(values);
  const path = curve(main);
  const shown = picked === null ? named(values) : [picked];
  // A number sits outside the bend, so the line never runs through it.
  const under = (i) => main[i].y > ((main[i - 1] ?? main[i]).y + (main[i + 1] ?? main[i]).y) / 2;
  return (
    <div>
      <div className="relative h-40">
        <div aria-hidden="true" className="waves-fig-line absolute inset-0">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
            <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--waves-bar)" stopOpacity="0.28" />
              <stop offset="1" stopColor="var(--waves-bar)" stopOpacity="0" />
            </linearGradient>
            <path d={`${path} L${main.at(-1).x},${FLOOR} L${main[0].x},${FLOOR} Z`} fill={`url(#${fade})`} />
            <path d={path} className="waves-fig-stroke" />
            {points.some(failed) && <path d={curve(spots(points.map(failed)))} className="waves-fig-stroke waves-fig-failed" />}
          </svg>
          {shown.map((i) => <i key={points[i].t} style={{ left: `${main[i].x}%`, top: `${main[i].y}%` }} />)}
        </div>
        {shown.map((i) => (
          <span key={points[i].t} aria-hidden="true" className={cn("absolute -translate-x-1/2 whitespace-nowrap text-14 font-semibold leading-none u-nums", under(i) ? "mt-2.5" : "-mt-2.5 -translate-y-full")} style={{ left: `${main[i].x}%`, top: `${main[i].y}%` }}>
            {short(values[i])}
          </span>
        ))}
        <ol className="absolute inset-0 m-0 flex list-none p-0">
          {points.map((p, i) => (
            <li key={p.t} className="min-w-0 flex-1">
              <button type="button" aria-pressed={picked === i} aria-label={`${label(p)}: ${format(p[measure])}${failed(p) ? `, ${failed(p)} failed` : ""}`}
                onClick={() => setTapped(picked === i ? null : p.t)} className="u-focus-ring h-full w-full cursor-pointer rounded-xs border-0 bg-transparent p-0" />
            </li>
          ))}
        </ol>
      </div>
      <div aria-hidden="true" className={cn("flex justify-between text-14 text-ink-secondary", few && "[&>span]:flex-1 [&>span]:text-center")}>
        {(few ? points : [points[0], ...(picked === null ? [] : [points[picked]]), points.at(-1)]).map((p, i) => <span key={`${p.t}${i}`}>{label(p, few)}</span>)}
      </div>
    </div>
  );
}

const SHOWN = 5;

// Things compared with each other, longest first; a row opens what it names. More than seven start as five and Load.
export function Bars({ rows }) {
  const [all, setAll] = useState(false);
  const shown = all || rows.length <= SHOWN + 2 ? rows : rows.slice(0, SHOWN);
  const most = Math.max(...rows.map((r) => r.amount)) || 1;
  return (
    <>
      <ul className="m-0 list-none p-0">
        {shown.map((r, i) => {
          const Row = r.onOpen ? "button" : "div";
          return (
            <li key={r.key}>
              <Row {...(r.onOpen ? { type: "button", onClick: r.onOpen } : {})} className={cn("block w-full border-0 bg-transparent px-0 py-2 text-left", r.onOpen && "min-h-11 cursor-pointer u-focus-ring")}>
                <span className="mb-1 flex justify-between gap-3 text-14 font-medium text-zinc-900">
                  <span className="min-w-0 break-words">{r.label}</span>
                  <span className="whitespace-nowrap u-nums">{r.text}</span>
                </span>
                <span className="waves-fig-track">
                  <i className={r.quiet ? "waves-fig-quiet" : undefined} style={{ width: `${Math.max(0.8, (r.amount / most) * 100)}%`, "--delay": `${Math.min(i * 35, 250)}ms` }} />
                </span>
              </Row>
            </li>
          );
        })}
      </ul>
      {shown.length < rows.length && <Button variant="ghost" className="w-full" onClick={() => setAll(true)}>Load</Button>}
    </>
  );
}

// A row of charts to swipe through, the next one showing at the edge. `onIndex` hears which one is in front; on a
// wide screen, where several show at once, a tap picks one.
export function Swipe({ label, start = 0, onIndex, children }) {
  const ref = useRef(null);
  const at = useRef(start);
  const slides = React.Children.toArray(children);
  const step = () => {
    const [first, second] = ref.current.children;
    return second ? second.offsetLeft - first.offsetLeft : 1;
  };
  const show = (i) => {
    if (i === at.current) return;
    at.current = i;
    onIndex?.(i);
  };
  useLayoutEffect(() => {
    if (start) ref.current.scrollLeft = start * step();
  }, []);
  const onScroll = () => {
    const row = ref.current;
    if (row.scrollWidth - row.clientWidth < 4) return;
    const end = row.scrollLeft + row.clientWidth >= row.scrollWidth - 4;
    show(end ? slides.length - 1 : Math.round(row.scrollLeft / step()));
  };
  const pick = (i) => {
    ref.current.scrollTo?.({ left: i * step(), behavior: "smooth" });
    show(i);
  };
  return (
    <div ref={ref} role="region" aria-label={label} tabIndex={0} onScroll={onScroll} className="waves-fig-swipe">
      {slides.map((slide, i) => (
        <div key={slide.key ?? i} onClick={onIndex ? () => pick(i) : undefined}>{slide}</div>
      ))}
    </div>
  );
}
