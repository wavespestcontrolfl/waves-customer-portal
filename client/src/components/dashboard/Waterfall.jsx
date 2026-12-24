// admin-ui-standard: v1
import { cn } from "../ui";
import { at, delay } from "./exhibits";

// Steps down from a start to an end. A step has `from` and `to` on one scale; `result` names the share that made it.
export function Waterfall({ steps, result }) {
  const most = Math.max(1, ...steps.map((step) => step.to));
  const from = Math.max(0, steps.findIndex((step) => step.key === result?.from));
  return (
    <div className="flex gap-2">
      <ol className="m-0 min-w-0 flex-1 list-none p-0">
        {steps.map((step, i) => (
          <li key={step.key} className="flex h-9 items-start gap-2 text-14">
            <span className={cn("w-20 shrink-0 leading-6", step.total ? "font-semibold text-ink-primary" : "text-ink-secondary")}>{step.label}</span>
            <span className="relative mr-10 h-6 flex-1">
              <span className="waves-chart-mark absolute inset-y-0" style={{ left: at((step.from / most) * 100), width: at(((step.to - step.from) / most) * 100), background: step.color, ...delay(i, steps.length) }} />
              {i < steps.length - 1 && (
                <span aria-hidden="true" className="absolute top-6 h-3 w-px bg-[var(--border-strong)]" style={{ left: at(((step.total ? step.to : step.from) / most) * 100) }} />
              )}
              <span className={cn("u-nums absolute ml-1.5 leading-6", step.total ? "font-semibold text-ink-primary" : "text-ink-secondary")} style={{ left: at((step.to / most) * 100) }}>
                {step.total ? step.to : `−${step.to - step.from}`}
              </span>
            </span>
          </li>
        ))}
      </ol>
      {result && (
        <div className="relative w-16 shrink-0" style={{ marginTop: from * 36 + 12, height: (steps.length - 1 - from) * 36 }}>
          <span aria-hidden="true" className="absolute inset-y-0 left-0 w-2 border-0 border-y border-r border-solid border-[color:var(--text-primary)]" />
          <span className="absolute left-4 top-1/2 -translate-y-1/2 text-14 leading-tight text-ink-secondary">
            <strong className="u-nums block text-18 text-ink-primary">{result.value}</strong>{result.label}
          </span>
        </div>
      )}
    </div>
  );
}
