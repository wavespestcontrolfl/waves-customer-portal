// admin-ui-standard: v1
import { at, delay } from "./exhibits";

// Bars on one scale made of parts, with a label over each and what happened beside it.
export function PartBars({ rows }) {
  const most = Math.max(1, ...rows.map((row) => row.parts.reduce((sum, part) => sum + part.amount, 0)));
  return (
    <ul className="m-0 list-none space-y-4 p-0">
      {rows.map((row, i) => (
        <li key={row.key}>
          <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3 text-14">
            <span className="text-ink-primary">{row.label}</span>
            <span className="u-nums text-ink-secondary">{row.value}</span>
          </div>
          <div aria-hidden="true" className="waves-chart-mark flex h-5 gap-0.5" style={delay(i, rows.length)}>
            {row.parts.filter((part) => part.amount > 0).map((part) => <span key={part.key} style={{ width: at((part.amount / most) * 100), background: part.color }} />)}
          </div>
        </li>
      ))}
    </ul>
  );
}
