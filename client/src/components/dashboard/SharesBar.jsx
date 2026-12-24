// admin-ui-standard: v1
import { at } from "./exhibits";

// The parts of a whole on one bar. `bracket` marks how many parts from the left belong together.
export function SharesBar({ parts, bracket }) {
  const total = Math.max(1, parts.reduce((sum, part) => sum + part.amount, 0));
  const inside = parts.slice(0, bracket.parts).reduce((sum, part) => sum + part.amount, 0);
  return (
    <div>
      <div className="mb-1 text-14 font-semibold text-ink-primary">{bracket.label} {Math.round((inside / total) * 100)}%</div>
      <div aria-hidden="true" className="mb-1 h-2 border-0 border-x border-t border-solid border-[color:var(--text-primary)]" style={{ width: at((inside / total) * 100) }} />
      <div aria-hidden="true" className="waves-chart-mark flex h-11 gap-0.5">
        {parts.filter((part) => part.amount > 0).map((part) => <span key={part.label} style={{ flex: part.amount, background: part.color }} />)}
      </div>
      <ul className="m-0 mt-3 grid list-none grid-cols-4 gap-2 p-0 text-14 text-ink-secondary">
        {parts.map((part) => (
          <li key={part.label}>
            <strong className="u-nums flex items-center gap-1.5 text-18 leading-tight text-ink-primary">
              <span aria-hidden="true" className="h-2.5 w-2.5 rounded-xs" style={{ background: part.color }} />{part.amount}
            </strong>
            {part.label}
          </li>
        ))}
      </ul>
    </div>
  );
}
