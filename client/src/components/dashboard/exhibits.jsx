// admin-ui-standard: v1
// Report charts: a headline, one gray line, then rounded bars with each number beside its bar, or a SmoothLine for
// anything over time. Same type, colors and track as the Dashboard's SliderCard. The words come from fixed rules: lib/chartHeadlines.js.
import { Card, CardBody, UiSurface, cn } from "../ui";
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, DrawIn } from "./chartPrimitives";

export const TONE = {
  main: CHART_BAR,
  soft: CHART_BAR_SOFT,
  bad: CHART_ALERT,
};

const share = (n, most) => `${Math.max(0, Math.min(100, (n / most) * 100 || 0))}%`;
// The last bar starts at 300ms and draws for 400ms, so a chart is finished within the 700ms the contract allows.
const delay = (i, total) => ({ animationDelay: `${Math.round((i / Math.max(1, total - 1)) * 300)}ms` });

// `headline` is { say, sub, bad }: what the chart shows, then one gray line on what it is. `card={false}` inside a card
// that is already there, such as a folded Dashboard card.
export function Exhibit({ headline: { say, sub, bad }, card = true, className, children }) {
  const chart = (
    <figure className={cn("m-0", !card && className)}>
      <figcaption className="mb-4">
        <strong className={cn("block text-22 font-semibold leading-tight u-nums", bad ? "text-alert-fg" : "text-[var(--waves-navy)]")}>{say}</strong>
        {sub && <span className="mt-1 block text-14 text-[var(--text-secondary)]">{sub}</span>}
      </figcaption>
      <DrawIn>{children}</DrawIn>
    </figure>
  );
  if (!card) return chart;
  return <UiSurface as={Card} density="comfortable" className={className}><CardBody>{chart}</CardBody></UiSurface>;
}

// Related charts: swiped one at a time on a phone, with the next one's edge showing, and side by side on a computer.
// The edge is too thin to start the next chart's motion, so each draws as it is swiped in.
export function ChartSlides({ label, className, children }) {
  return (
    <div
      role="group"
      aria-label={label}
      tabIndex={0}
      className={cn(
        "grid grid-cols-2 gap-4 [&>*]:min-w-0 [&>*:only-child]:col-span-full",
        "u-edge-fade max-md:flex max-md:snap-x max-md:snap-mandatory max-md:gap-3 max-md:overflow-x-auto max-md:overscroll-x-contain max-md:[scrollbar-width:none] max-md:[&::-webkit-scrollbar]:hidden",
        "max-md:[&>*]:shrink-0 max-md:[&>*]:basis-[88%] max-md:[&>*]:snap-start max-md:[&>*:only-child]:basis-full",
        className,
      )}
    >
      {children}
    </div>
  );
}

// Bars on one scale, longest full width unless `max` is given. A row has an `amount`, or `parts` that make it up.
export function BarRows({ rows, max }) {
  const partsOf = (row) => row.parts || [{ key: "all", amount: row.amount, color: row.color || TONE.main }];
  const sizeOf = (row) => partsOf(row).reduce((sum, part) => sum + (part.amount || 0), 0);
  const most = max || Math.max(1, ...rows.map(sizeOf));
  return (
    <ul className="m-0 list-none space-y-3 p-0">
      {rows.map((row, i) => (
        <li key={row.key}>
          <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3 text-14">
            <span className="min-w-0 break-words text-zinc-900">{row.label}</span>
            <span className="u-nums ml-auto text-ink-secondary">{row.value}</span>
          </div>
          <div aria-hidden="true" className="h-3.5 waves-bar-track overflow-hidden rounded-full">
            <div className="waves-chart-mark flex h-full overflow-hidden rounded-full" style={{ width: share(sizeOf(row), most), ...delay(i, rows.length) }}>
              {partsOf(row).filter((part) => part.amount > 0).map((part) => <span key={part.key} style={{ flexGrow: part.amount, background: part.color }} />)}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}
