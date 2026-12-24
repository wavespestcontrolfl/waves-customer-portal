// admin-ui-standard: v1
// A card of charts you swipe between, or pick by tab. Each slide states its number and one plain sentence, then draws its
// chart when it comes into view. A slide is { name, value, sub, tone, chart, floor, note, legend, columns | rows, whole }.
// `whole` is what a full row bar stands for; without it the longest row fills the width.
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Card, CardTitle, Tab, TabList, Tabs, UiSurface, cn } from "../ui";
import { BarRow, CHART_BAR } from "./chartPrimitives";
import RoundedColumns from "./RoundedColumns";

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

function Rows({ rows, label, whole }) {
  const top = whole ?? Math.max(...rows.map((row) => row.amount));
  return (
    <ul className="m-0 list-none space-y-3 p-0" aria-label={label}>
      {rows.map((row) => (
        <BarRow as="li" key={row.key} thick label={row.label} value={row.value} color={row.color || CHART_BAR} share={top > 0 ? (row.amount / top) * 100 : 0} />
      ))}
    </ul>
  );
}

function Slide({ slide, active }) {
  const [ref, draw] = useDraw(active);
  const [picked, setPicked] = useState(null);
  const column = slide.columns?.find(({ key }) => key === picked);
  const shown = column || slide;
  return (
    <div ref={ref} role="group" aria-label={slide.name} data-chart-draw={draw} inert={active ? undefined : ""} className="px-4 pb-4 pt-3">
      <div aria-live="polite" className="min-h-[86px]">
        <div className={cn("u-nums text-28 font-semibold leading-tight", shown.tone === "bad" ? "text-alert-fg" : "text-[var(--waves-navy)]")}>{shown.value}</div>
        <div className="text-14 text-ink-secondary">{column && `${column.name}, `}{shown.sub}</div>
      </div>
      {slide.columns?.length > 0 && <RoundedColumns columns={slide.columns} floor={slide.floor} label={slide.chart} picked={column ? picked : null} onPick={setPicked} />}
      {slide.rows?.length > 0 && <Rows rows={slide.rows} label={slide.chart} whole={slide.whole} />}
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

function Slides({ title, slides }) {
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
    <>
      {slides.length > 1 && (
        <Tabs value={slides[at].name} onValueChange={pick} className="px-4">
          <TabList aria-label={`${title} charts`}>{slides.map((slide) => <Tab key={slide.name} value={slide.name}>{slide.name}</Tab>)}</TabList>
        </Tabs>
      )}
      <div ref={track} className="waves-slides" onScroll={follow} onPointerDown={release} onWheel={release}>
        {slides.map((slide, i) => <Slide key={slide.name} slide={slide} active={i === at} />)}
      </div>
    </>
  );
}

export default function SliderCard({ title, slides }) {
  return (
    <UiSurface as={Card} density="comfortable" className="min-w-0 overflow-hidden">
      <CardTitle className="px-4 pt-4 !text-16">{title}</CardTitle>
      <Slides title={title} slides={slides} />
    </UiSurface>
  );
}

// The same card above a working list. It is one row with its first slide's number until opened, so the list stays near the top.
export function FoldedSliderCard({ title, slides, className }) {
  const [open, setOpen] = useState(false);
  const [{ value, sub }] = slides;
  return (
    <UiSurface as={Card} density="comfortable" className={cn("min-w-0 overflow-hidden", className)}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="u-focus-ring flex min-h-[60px] w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-4 py-2 text-left">
        <span className="min-w-0 flex-1">
          <span className="block text-16 font-medium text-zinc-900">{title}</span>
          {!open && <span className="block text-14 text-ink-secondary">{sub}</span>}
        </span>
        {!open && <span className="u-nums whitespace-nowrap text-22 font-semibold text-[var(--waves-navy)]">{value}</span>}
        <ChevronDown size={18} aria-hidden className={cn("shrink-0 text-ink-tertiary", open && "rotate-180")} />
      </button>
      {open && <Slides title={title} slides={slides} />}
    </UiSurface>
  );
}
