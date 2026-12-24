// admin-ui-standard: v1
import { cn } from "../ui";
import { TONE, delay } from "./exhibits";

// Rates over time as joined dots. The scale fits the data and does not start at zero, so these are never columns.
export function RateDots({ rows, average, format }) {
  const values = [...rows.map((row) => row.value), average];
  const low = Math.min(...values);
  const span = Math.max(...values) - low || 1;
  const up = (value) => 15 + ((value - low) / span) * 65;
  const last = rows.length - 1;
  // A number goes under its dot in a dip, where the line would cross it above.
  const dips = (i) => (i === 0 || rows[i - 1].value > rows[i].value) && (i === last || rows[i + 1].value > rows[i].value);
  const x = (i) => ((i + 0.5) / rows.length) * 100;
  return (
    <div>
      <div className="relative h-40">
        <span aria-hidden="true" className="absolute inset-x-0 border-0 border-t border-dashed border-[color:var(--text-secondary)]" style={{ bottom: `${up(average)}%` }} />
        <svg className="waves-chart-mark absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <polyline points={rows.map((row, i) => `${x(i)},${100 - up(row.value)}`).join(" ")} fill="none" stroke={TONE.pale} strokeWidth="3" vectorEffect="non-scaling-stroke" />
        </svg>
        <ol className="m-0 list-none p-0">
          {rows.map((row, i) => (
            <li key={row.key} aria-label={`${row.label}: ${format(row.value)}`} className="absolute" style={{ left: `${x(i)}%`, bottom: `${up(row.value)}%` }}>
              <span className={cn("waves-chart-pop absolute -translate-x-1/2 -translate-y-1/2 rounded-full", i === last ? "h-4 w-4" : "h-3 w-3")} style={{ background: i === last ? TONE.main : TONE.navy, ...delay(i, rows.length) }} />
              <span aria-hidden="true" className={cn("u-nums absolute -translate-x-1/2 bg-[var(--surface-primary)] px-0.5 text-14 leading-none text-ink-primary", dips(i) ? "top-2.5" : "bottom-2.5", i === last && "font-semibold")}>
                {i === last ? format(row.value) : format(row.value).replace("%", "")}
              </span>
            </li>
          ))}
        </ol>
      </div>
      <div className="mt-2 flex justify-between text-14 text-ink-secondary">
        <span>{rows[0].label}</span>
        <span>Average {format(average)}</span>
        <span>{rows[last].label}</span>
      </div>
    </div>
  );
}
