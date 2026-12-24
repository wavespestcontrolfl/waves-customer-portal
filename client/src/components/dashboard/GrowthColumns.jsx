// admin-ui-standard: v1
import { cn } from "../ui";
import { TONE, delay } from "./exhibits";

export function Ends({ labels, className }) {
  return (
    <div className={cn("mt-2 flex justify-between text-14 text-ink-secondary", className)}>
      <span>{labels[0]}</span>
      <span>{labels[1]}</span>
    </div>
  );
}

// Twelve numbers share a phone's width, so 1,240 is written 1.2K.
const short = (value) => value.toLocaleString("en-US", { notation: "compact" });

// Columns for each week with the latest one marked, and an arrow from the first to the last when `change` is given.
export function GrowthColumns({ rows, change, labels }) {
  const most = Math.max(1, ...rows.map((row) => row.value));
  const last = rows.length - 1;
  const edge = `${50 / rows.length}%`;
  const LINE = "absolute border-0 border-solid border-[color:var(--text-primary)]";
  return (
    <div>
      <div className="relative h-52">
        {change && (
          <div className="waves-chart-pop" style={delay(1, 2)}>
            <span aria-hidden="true" className={cn(LINE, "top-4 border-l border-t")} style={{ left: edge, right: edge, bottom: `calc(${(rows[0].value / most) * 72}% + 28px)` }} />
            <span aria-hidden="true" className={cn(LINE, "top-4 h-3 border-r")} style={{ right: edge }} />
            <span aria-hidden="true" className="absolute top-6 h-0 w-0 translate-x-1/2 border-x-4 border-b-0 border-t-[7px] border-solid border-x-transparent border-t-[color:var(--text-primary)]" style={{ right: edge }} />
            <strong className="u-nums absolute left-1/2 top-0 -translate-x-1/2 rounded-full border border-solid border-[color:var(--text-primary)] bg-[var(--surface-primary)] px-3 text-14 leading-8 text-ink-primary">{change}</strong>
          </div>
        )}
        <ol className="absolute inset-0 m-0 flex list-none items-end gap-1 p-0">
          {rows.map((row, i) => (
            <li key={row.key} aria-label={`${row.label}: ${row.value}`} className="relative h-full flex-1">
              <span className="waves-chart-rise absolute inset-x-0 bottom-0" style={{ height: `${(row.value / most) * 72}%`, background: i === last ? TONE.main : TONE.rest, ...delay(i, rows.length) }} />
              <span aria-hidden="true" className={cn("u-nums absolute left-1/2 -translate-x-1/2 text-14 text-ink-primary", (i === 0 || i === last) && "font-semibold")} style={{ bottom: `calc(${(row.value / most) * 72}% + 4px)` }}>{short(row.value)}</span>
            </li>
          ))}
        </ol>
      </div>
      <Ends labels={labels} />
    </div>
  );
}
