// admin-ui-standard: v1
import { cn } from "../../../components/ui";

// The card-footer answer to "What happened?" and "What should I do?" — every
// major dashboard card renders one. `verdict` comes from a pure builder in
// scorecard-metrics.js ({ happened, action, tone, caveat? }); null hides the
// block entirely (the card's own empty state covers the nothing-to-judge case).
// Red is for a failing verdict only.
export default function Verdict({ verdict }) {
  if (!verdict) return null;
  return (
    <div className="mt-3 flex items-start gap-2 border-0 border-t border-solid border-[var(--border-default)] pt-3 text-ui-caption">
      <span
        className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", verdict.tone === "bad" ? "bg-[var(--waves-ring-alert)]" : "bg-[var(--text-tertiary)]")}
        aria-hidden="true"
      />
      <div className="min-w-0">
        <p className="m-0 text-ink-secondary">{verdict.happened}</p>
        <p className="m-0 mt-1 font-medium text-zinc-900">Do next: {verdict.action}</p>
        {verdict.caveat && <p className="m-0 mt-1 text-ink-secondary">{verdict.caveat}</p>}
      </div>
    </div>
  );
}
