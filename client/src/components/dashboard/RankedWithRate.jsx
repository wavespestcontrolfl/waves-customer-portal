// admin-ui-standard: v1
import { cn } from "../ui";
import { TONE, at, delay } from "./exhibits";

// A ranking with a second figure in its own column; `mark` rings the one figure worth a look.
export function RankedWithRate({ rows, heads }) {
  const most = Math.max(1, ...rows.map((row) => row.amount));
  return (
    <div className="text-14">
      <div className="mb-2 flex justify-between text-ink-secondary"><span>{heads[0]}</span><span>{heads[1]}</span></div>
      <ol className="m-0 list-none space-y-3 p-0">
        {rows.map((row, i) => (
          <li key={row.key} className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex justify-between gap-3">
                <span className={cn("min-w-0 break-words text-ink-primary", i === 0 && "font-semibold")}>{row.label}</span>
                <span className={cn("u-nums text-ink-primary", i === 0 && "font-semibold")}>{row.value}</span>
              </div>
              <div className="waves-chart-mark h-4" style={{ width: at((row.amount / most) * 100), background: i === 0 ? TONE.main : TONE.rest, ...delay(i, rows.length) }} />
            </div>
            <span className={cn("u-nums min-w-14 shrink-0 rounded-full border-2 border-solid px-2 text-center leading-8 text-ink-primary", row.mark ? "border-[color:var(--text-primary)] font-semibold" : "border-transparent")}>{row.rate}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
