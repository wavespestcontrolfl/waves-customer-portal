// admin-ui-standard: v1
// A card of charts you swipe between, or pick by tab. Each slide opens with what its chart shows (`say`), then draws when
// it comes into view. `title` and the gray line on what a chart is (`sub`) are optional. Without a `sub`, a tapped point says
// its name before its value. A slide is { name, say, sub, tone, floor, note, legend, line | columns | rows | table, whole }.
// `line` is anything over time: points of { key, name, label, amount, text, value, sub, soft, bad }, and `unfinished` when the last is still running.
// `whole` is what a full row bar stands for; without it the longest row fills the width.
// A slide whose answer is a list of facts takes `table`: { columns, rows } of ready words, in place of a chart.
import { useEffect, useRef, useState } from "react";
import { Card, CardTitle, TBody, TD, TH, THead, TR, Tab, TabList, Table, Tabs, UiSurface, cn } from "../ui";
import { BarRow, CHART_BAR } from "./chartPrimitives";
import RoundedColumns from "./RoundedColumns";
import SmoothLine from "./SmoothLine";

// Draws the marks each time the slide is brought into view. A slide put away waits to be drawn again; scrolling the page
// past the card does not redraw it. Without an observer, with reduced motion and in print, the chart is simply there.
function useDraw(active) {
  const ref = useRef(null);
  const current = useRef(active);
  const [draw, setDraw] = useState(undefined);
  current.current = active;
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return undefined;
    setDraw("wait");
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setDraw("go");
      else if (!current.current) setDraw("wait");
    }, { threshold: 0.15 });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, draw];
}

// A row that opens its list is one button; any other row is just the bar.
function RowBox({ onPick, children }) {
  if (!onPick) return children;
  return <button type="button" onClick={onPick} className="block min-h-11 w-full rounded-md text-left hover:bg-[var(--surface-hover)] u-focus-ring">{children}</button>;
}

function Rows({ rows, label, whole }) {
  const top = whole ?? Math.max(...rows.map((row) => row.amount));
  return (
    <ul className="m-0 list-none space-y-3 p-0" aria-label={label}>
      {rows.map((row) => (
        <li key={row.key}>
          <RowBox onPick={row.onPick}>
            <BarRow as="span" thick label={row.label} value={row.value} color={row.color || CHART_BAR} share={top > 0 ? (row.amount / top) * 100 : 0} />
          </RowBox>
        </li>
      ))}
    </ul>
  );
}

function Facts({ table: { columns, rows }, label }) {
  return (
    <Table layout="records" aria-label={label}>
      <THead><TR>{columns.map((name) => <TH key={name}>{name}</TH>)}</TR></THead>
      <TBody>
        {rows.map((cells, i) => <TR key={i}>{cells.map((words, c) => <TD key={columns[c]} nums data-label={columns[c]}>{words}</TD>)}</TR>)}
      </TBody>
    </Table>
  );
}

function Chart({ slide: { name, line, columns, rows, table, sub, floor, whole, unfinished }, picked, onPick }) {
  if (table) return <Facts table={table} label={sub || name} />;
  if (line?.length > 0) {
    const points = line.map((p) => ({ ...p, value: p.amount, spoken: p.sub ? `${p.value} ${p.sub}` : p.value }));
    return <SmoothLine points={points} label={sub || name} unfinished={unfinished} picked={picked} onPick={onPick} />;
  }
  if (columns?.length > 0) return <RoundedColumns columns={columns} floor={floor} label={sub || name} picked={picked} onPick={onPick} />;
  return rows?.length > 0 ? <Rows rows={rows} label={sub || name} whole={whole} /> : null;
}

// The headline and the gray line, for the whole chart or for the point tapped.
function wordsOf(slide, column) {
  if (!column) return [slide.say, slide.sub];
  return column.sub ? [column.value, `${column.name}, ${column.sub}`] : [`${column.name}: ${column.value}`];
}

function Slide({ slide, active }) {
  const [ref, draw] = useDraw(active);
  const [picked, setPicked] = useState(null);
  const column = (slide.line || slide.columns)?.find(({ key }) => key === picked);
  const { tone } = column || slide;
  const [say, sub] = wordsOf(slide, column);
  return (
    <div ref={ref} role="group" aria-label={slide.name} data-chart-draw={draw} inert={active ? undefined : ""} className="px-4 pb-4 pt-3">
      <div aria-live="polite" className={slide.sub ? "min-h-[76px] pb-3" : "min-h-[60px] pb-2"}>
        <div className={cn("u-nums text-22 font-semibold leading-tight", tone === "bad" ? "text-alert-fg" : "text-[var(--waves-navy)]")}>{say}</div>
        {sub && <div className="mt-1 text-14 text-[var(--text-secondary)]">{sub}</div>}
      </div>
      <Chart slide={slide} picked={column ? picked : null} onPick={setPicked} />
      {(slide.legend || slide.note) && (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-14 text-ink-secondary">
          {slide.legend?.map(([words, color]) => (
            <span key={words} className="flex items-center gap-1.5"><span aria-hidden className="h-3 w-3 rounded-[4px]" style={{ background: color }} />{words}</span>
          ))}
          {slide.note}
        </div>
      )}
    </div>
  );
}

/** `flat` is for charts already inside a card: no second box. `label` names the tabs of a card with no title. */
export default function SliderCard({ title, label = title, flat, slides }) {
  const [name, setName] = useState(slides[0].name);
  const track = useRef(null);
  const aim = useRef(null); // the slide a tab is moving to; the slides passed on the way are not picked
  const at = Math.max(0, slides.findIndex((slide) => slide.name === name));
  const place = useRef(at);
  place.current = at;

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return undefined;
    const node = track.current;
    const observer = new ResizeObserver(() => node.scrollTo({ left: place.current * node.clientWidth, behavior: "instant" }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const pick = (next) => {
    const index = slides.findIndex((slide) => slide.name === next);
    const node = track.current;
    aim.current = index === at ? null : index;
    setName(next);
    node.scrollTo?.({ left: index * node.clientWidth });
  };
  const follow = () => {
    const spot = track.current.scrollLeft / (track.current.clientWidth || 1);
    if (aim.current === null) setName(slides[Math.round(spot)]?.name ?? name);
    else if (Math.abs(spot - aim.current) < 0.02) aim.current = null;
  };
  const release = () => { aim.current = null; };
  return (
    <UiSurface as={flat ? "div" : Card} density="comfortable" className="min-w-0 overflow-hidden">
      {title && <CardTitle className="px-4 pt-4 !text-16">{title}</CardTitle>}
      {slides.length > 1 && (
        <Tabs value={slides[at].name} onValueChange={pick} className="px-4">
          <TabList scrollable={slides.length > 4} aria-label={`${label} charts`}>{slides.map((slide) => <Tab key={slide.name} value={slide.name}>{slide.name}</Tab>)}</TabList>
        </Tabs>
      )}
      <div ref={track} className="waves-slides" onScroll={follow} onPointerDown={release} onWheel={release}>
        {slides.map((slide, i) => <Slide key={slide.name} slide={slide} active={i === at} />)}
      </div>
    </UiSurface>
  );
}
