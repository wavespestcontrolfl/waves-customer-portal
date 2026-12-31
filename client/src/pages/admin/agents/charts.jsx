// admin-ui-standard: v1
import React, { useLayoutEffect, useRef, useState } from "react";
import { Button, Card, CardBody, cn } from "../../../components/ui";
import SmoothLine from "../../../components/dashboard/SmoothLine";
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

// How something went over days or hours. The last one is still running. On calls, the red line is the calls that failed.
export function Line({ points, unit, measure }) {
  const { short, format } = MEASURES[measure];
  const failed = (p) => (measure === "calls" ? p.errors : 0);
  return (
    <SmoothLine unfinished points={points.map((p) => ({
      key: p.t, value: p[measure], text: short(p[measure]), bad: failed(p), label: bucketLabel(p.t, unit, points.length <= 8), name: bucketLabel(p.t, unit),
      spoken: `${format(p[measure])}${failed(p) ? `, ${failed(p)} failed` : ""}`,
    }))} />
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
    <div ref={ref} role="region" aria-label={label} tabIndex={0} onScroll={onScroll} className="waves-fig-swipe u-edge-fade">
      {slides.map((slide, i) => (
        <div key={slide.key ?? i} onClick={onIndex ? () => pick(i) : undefined}>{slide}</div>
      ))}
    </div>
  );
}
