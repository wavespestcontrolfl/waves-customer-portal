// admin-ui-standard: v1
// A card of charts you swipe between, or pick by tab. Each slide states its number and one plain sentence, then draws its
// chart when it comes into view. A slide is { name, value, sub, tone, chart, floor, note, legend, columns | rows }.
import { useEffect, useRef, useState } from "react";
import { Card, CardTitle, Tab, TabList, Tabs, UiSurface } from "../ui";
import { Exhibit } from "./exhibits";

function Slide({ slide: { name, value, sub, tone, ...chart }, active }) {
  return (
    <div role="group" aria-label={name} inert={active ? undefined : ""} className="px-4 pb-4 pt-3">
      <Exhibit card={false} headline={{ figure: value, line: sub, bad: tone === "bad" }} {...chart} />
    </div>
  );
}

export default function SliderCard({ title, slides }) {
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
    <UiSurface as={Card} density="comfortable" className="min-w-0 overflow-hidden">
      <CardTitle className="px-4 pt-4 !text-16">{title}</CardTitle>
      {slides.length > 1 && (
        <Tabs value={slides[at].name} onValueChange={pick} className="px-4">
          <TabList aria-label={`${title} charts`}>{slides.map((slide) => <Tab key={slide.name} value={slide.name}>{slide.name}</Tab>)}</TabList>
        </Tabs>
      )}
      <div ref={track} className="waves-slides" onScroll={follow} onPointerDown={release} onWheel={release}>
        {slides.map((slide, i) => <Slide key={slide.name} slide={slide} active={i === at} />)}
      </div>
    </UiSurface>
  );
}
