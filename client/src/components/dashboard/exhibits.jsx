// admin-ui-standard: v1
// Report charts: a short name, the one number that matters, the rest of its sentence, then rounded bars with
// each number beside its bar. Sentences come from fixed rules: lib/chartHeadlines.js.
import { Card, CardBody, UiSurface, cn } from "../ui";
import { CHART_ALERT, DrawIn } from "./chartPrimitives";

export const TONE = {
  main: "var(--waves-sky)",
  soft: "color-mix(in srgb, var(--waves-sky) 40%, var(--surface-primary))",
  bad: CHART_ALERT,
};

const share = (n, most) => `${Math.max(0, Math.min(100, (n / most) * 100 || 0))}%`;
// The last bar starts at 300ms and draws for 400ms, so a chart is finished within the 700ms the contract allows.
const delay = (i, total) => ({ animationDelay: `${Math.round((i / Math.max(1, total - 1)) * 300)}ms` });

// `headline` is { figure, line, bad }. `card={false}` inside a card that is already there, such as a folded Dashboard card.
export function Exhibit({ label, headline, card = true, className, children }) {
  const chart = (
    <figure className={cn("m-0", !card && className)}>
      <figcaption className="mb-4">
        <span className="block text-14 font-medium text-ink-secondary">{label}</span>
        <strong className={cn("waves-exhibit-figure u-nums block", headline.bad && "is-bad")}>{headline.figure}</strong>
        <span className="block text-14 text-ink-secondary">{headline.line}</span>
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
        "max-md:flex max-md:snap-x max-md:snap-mandatory max-md:gap-3 max-md:overflow-x-auto max-md:overscroll-x-contain max-md:[scrollbar-width:none] max-md:[&::-webkit-scrollbar]:hidden",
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
  const sizeOf = (row) => partsOf(row).reduce((sum, part) => sum + part.amount, 0);
  const most = max || Math.max(1, ...rows.map(sizeOf));
  return (
    <ul className="m-0 list-none space-y-3 p-0">
      {rows.map((row, i) => (
        <li key={row.key}>
          <div className="waves-heading mb-1 flex flex-wrap items-baseline justify-between gap-x-3 text-14 font-medium">
            <span className="min-w-0 break-words">{row.label}</span>
            <span className="u-nums ml-auto">{row.value}</span>
          </div>
          <div aria-hidden="true" className="h-3.5 overflow-hidden rounded-full bg-[var(--border-subtle)]">
            <div className="waves-chart-mark flex h-full overflow-hidden rounded-full" style={{ width: share(sizeOf(row), most), ...delay(i, rows.length) }}>
              {partsOf(row).filter((part) => part.amount > 0).map((part) => <span key={part.key} style={{ flexGrow: part.amount, background: part.color }} />)}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

// Columns over time from a zero base, each with its number. Up to 8 fit a phone. Only the ends are dated.
export function BarColumns({ rows, format }) {
  const most = Math.max(...rows.map((row) => row.value), 0) || 1;
  const last = rows.length - 1;
  return (
    <div>
      <ol className="m-0 flex h-44 list-none items-end gap-1.5 p-0">
        {rows.map((row, i) => (
          <li key={row.key} aria-label={`${row.label}: ${format(row.value)}`} className="flex h-full min-w-0 flex-1 flex-col justify-end">
            <span aria-hidden="true" className="waves-heading u-nums mb-1.5 self-center whitespace-nowrap text-14 font-medium leading-none">{format(row.value)}</span>
            <span aria-hidden="true" className="waves-chart-rise w-full max-w-14 self-center rounded-[10px]" style={{ height: `${(row.value / most) * 85}%`, background: TONE.main, ...delay(i, rows.length) }} />
          </li>
        ))}
      </ol>
      <div aria-hidden="true" className="mt-2 flex gap-1.5 text-14 text-ink-secondary">
        {rows.map((row, i) => <span key={row.key} className="flex min-w-0 flex-1 justify-center whitespace-nowrap">{(i === 0 || i === last) && row.label}</span>)}
      </div>
    </div>
  );
}
