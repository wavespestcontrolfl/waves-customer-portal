// admin-ui-standard: v1
// The one set of admin charts: a short name, the one number that matters, the rest of its sentence, then rounded bars or
// columns with each number beside its mark. Report sentences come from fixed rules: lib/chartHeadlines.js.
import { useLayoutEffect, useRef, useState } from "react";
import { Button, Card, CardBody, UiSurface, cn } from "../ui";
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, DrawIn, stagger } from "./chartPrimitives";
import RoundedColumns from "./RoundedColumns";

export const TONE = {
  main: CHART_BAR,
  soft: CHART_BAR_SOFT,
  bad: CHART_ALERT,
};

const share = (n, most) => `${Math.max(0, Math.min(100, (n / most) * 100 || 0))}%`;

function Headline({ figure, line, bad }) {
  return (
    <>
      <strong className={cn("u-nums block text-28 font-semibold leading-tight", bad ? "text-alert-fg" : "text-[var(--waves-navy)]")}>{figure}</strong>
      <span className="block text-14 text-ink-secondary">{line}</span>
    </>
  );
}

const told = ({ name, value, sub, tone }) => ({ figure: value, line: `${name}, ${sub}`, bad: tone === "bad" });

function Key({ legend = [], note }) {
  if (legend.length === 0 && !note) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-14 text-ink-secondary">
      {legend.map(([words, color]) => (
        <span key={words} className="flex items-center gap-1.5"><span aria-hidden className="h-3 w-3 rounded-[4px]" style={{ background: color }} />{words}</span>
      ))}
      {note}
    </div>
  );
}

// `headline` is { figure, line, bad }. Give it `columns` (RoundedColumns.jsx), `rows` (BarRows below) or children. Tapping a
// column puts its figures in the headline. `card={false}` inside a card that is already there.
export function Exhibit({ label, headline, card = true, className, chart, columns = [], floor, rows = [], max, legend, note, children }) {
  const [picked, setPicked] = useState(null);
  const column = columns.find(({ key }) => key === picked);
  const shown = column ? told(column) : headline;
  const body = (
    <figure className={cn("m-0", !card && className)}>
      <figcaption className={cn(columns.length === 0 && "mb-4")}>
        {label && <h3 className={cn("m-0 text-16 font-medium text-zinc-900", headline && "mb-2")}>{label}</h3>}
        {shown && <div aria-live="polite" className={cn(columns.length > 0 && "min-h-[78px]")}><Headline {...shown} /></div>}
      </figcaption>
      <DrawIn>
        {columns.length > 0 && <RoundedColumns columns={columns} floor={floor} label={chart} picked={column?.key} onPick={setPicked} />}
        {rows.length > 0 && <BarRows rows={rows} max={max} label={chart} />}
        <Key legend={legend} note={note} />
        {children}
      </DrawIn>
    </figure>
  );
  if (!card) return body;
  return <UiSurface as={Card} density="comfortable" className={cn("!rounded-[14px]", className)}><CardBody>{body}</CardBody></UiSurface>;
}

// Related charts, swiped one at a time on a phone with the next one's edge showing. On a computer they sit side by side, or
// with `scroll` stay one row, for a set too long to lay out. `onIndex` hears which chart is in front; where several show,
// a tap picks one.
const SWIPED = "flex snap-x snap-mandatory gap-3 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:shrink-0 [&>*]:snap-start";
const SCROLL = "max-md:-mx-4 max-md:px-4 max-md:scroll-px-4 [&>*]:basis-[max(calc((100%-24px)/3),min(88%,340px))] [&>*:only-child]:basis-full";
const GRID = "[&>*]:basis-[88%] [&>*:only-child]:basis-full md:grid md:grid-cols-2 md:gap-4 md:overflow-visible md:[&>*:only-child]:col-span-full";
export function ChartSlides({ label, className, scroll = false, start = 0, onIndex, children }) {
  const ref = useRef(null);
  const at = useRef(start);
  const step = () => {
    const [first, second] = ref.current.children;
    return second ? second.offsetLeft - first.offsetLeft : 1;
  };
  const show = (i) => {
    if (i === at.current) return;
    at.current = i;
    onIndex(i);
  };
  useLayoutEffect(() => {
    if (start) ref.current.scrollLeft = start * step();
  }, []);
  const follow = () => {
    const row = ref.current;
    if (row.scrollWidth - row.clientWidth < 4) return;
    const end = row.scrollLeft + row.clientWidth >= row.scrollWidth - 4;
    show(end ? row.children.length - 1 : Math.round(row.scrollLeft / step()));
  };
  const pick = ({ target }) => {
    const i = [...ref.current.children].findIndex((slide) => slide.contains(target));
    if (i < 0) return;
    ref.current.scrollTo?.({ left: i * step(), behavior: "smooth" });
    show(i);
  };
  return (
    <div ref={ref} role="group" aria-label={label} tabIndex={0} onScroll={onIndex && follow} onClick={onIndex && pick}
      className={cn("[&>*]:min-w-0", SWIPED, scroll ? SCROLL : GRID, className)}>
      {children}
    </div>
  );
}

const SHOWN = 8;
const partsOf = (row) => row.parts || [{ key: "all", amount: row.amount, color: row.color || TONE.main }];
const sizeOf = (row) => partsOf(row).reduce((sum, part) => sum + part.amount, 0);

// Bars on one scale, longest full width unless `max` is given. A row has an `amount`, or `parts` that make it up, and opens
// what it names when it has `onOpen`. More than ten rows start as eight and Load.
export function BarRows({ rows, max, label }) {
  const [all, setAll] = useState(false);
  const shown = all || rows.length <= SHOWN + 2 ? rows : rows.slice(0, SHOWN);
  const most = max || Math.max(0, ...rows.map(sizeOf)) || 1;
  return (
    <>
      <ul className="m-0 list-none space-y-3 p-0" aria-label={label}>
        {shown.map((row, i) => {
          const Row = row.onOpen ? "button" : "div";
          return (
            <li key={row.key}>
              <Row {...(row.onOpen && { type: "button", onClick: row.onOpen })}
                className={cn("block w-full", row.onOpen && "u-focus-ring min-h-11 cursor-pointer rounded-xs border-0 bg-transparent p-0 text-left")}>
                <span className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3 text-14">
                  <span className="min-w-0 break-words text-zinc-900">{row.label}</span>
                  <span className="u-nums ml-auto text-ink-secondary">{row.value}</span>
                </span>
                <span aria-hidden="true" className="waves-bar-track block h-3.5 overflow-hidden rounded-full">
                  <span className={cn("waves-chart-mark flex h-full overflow-hidden rounded-full", sizeOf(row) > 0 && "min-w-1.5")} style={{ width: share(sizeOf(row), most), ...stagger(i, shown.length) }}>
                    {partsOf(row).filter((part) => part.amount > 0).map((part) => <span key={part.key} style={{ flexGrow: part.amount, background: part.color }} />)}
                  </span>
                </span>
              </Row>
            </li>
          );
        })}
      </ul>
      {shown.length < rows.length && <Button variant="ghost" className="mt-2 w-full" onClick={() => setAll(true)}>Load</Button>}
    </>
  );
}
