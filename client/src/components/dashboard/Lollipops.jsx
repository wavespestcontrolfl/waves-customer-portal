// admin-ui-standard: v1
import { cn } from "../ui";
import { TONE, at, delay } from "./exhibits";

// How many of a fixed number of days, as a stick with a round end.
export function Lollipops({ rows, max }) {
  return (
    <ol className="m-0 list-none space-y-2 p-0">
      {rows.map((row, i) => (
        <li key={row.key} className="flex items-center gap-3 text-14">
          <span className={cn("w-28 shrink-0 break-words text-ink-primary", i === 0 && "font-semibold")}>{row.label}</span>
          <span className="relative mr-10 h-6 flex-1">
            <span className="waves-chart-mark absolute inset-y-0 left-0" style={{ width: `calc(${at((row.value / max) * 100)} + 8px)`, ...delay(i, rows.length) }}>
              <span className="absolute left-0 right-2 top-1/2 h-[3px] -translate-y-1/2" style={{ background: i === 0 ? TONE.main : TONE.rest }} />
              <span className="absolute right-0 top-1/2 h-4 w-4 -translate-y-1/2 rounded-full" style={{ background: i === 0 ? TONE.main : TONE.rest }} />
            </span>
            <span className={cn("u-nums absolute ml-4 leading-6 text-ink-primary", i === 0 && "font-semibold")} style={{ left: at((row.value / max) * 100) }}>{row.value}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}
