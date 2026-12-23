import { Button, cn } from "../../../components/ui";
import { ArrowLeft, ExternalLink } from "lucide-react";

export const ACTIVITY_STATUSES = {
  pending: "Queued",
  claimed: "Running",
  pending_review: "Processing / held",
  done: "Completed",
  skipped: "Skipped",
  expired: "Expired",
};

export function formatDate(value) {
  if (!value) return "—";
  try {
    return new Date(value).toLocaleString(undefined, {
      timeZone: "America/New_York",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

export function gateTag(summary, qualityGate) {
  if (!summary) return { tone: "neutral", label: "—" };
  // comparison_ok === false means the comparison-table gate failed (named
  // competitors); it previously wasn't checked here, so a failing draft
  // could show "Gate passed".
  if (
    (summary.hard_failures || []).length > 0 ||
    qualityGate?.ok === false ||
    (summary.quality_ok === false && summary.quality_score != null) ||
    summary.uniqueness_ok === false ||
    summary.seo_completion_ok === false ||
    summary.comparison_ok === false ||
    summary.topic_ok === false
  ) {
    return { tone: "alert", label: "Needs fix" };
  }
  if ((summary.soft_failures || []).length > 0) return { tone: "neutral", label: "Soft flags" };
  if (summary.quality_ok === true && summary.uniqueness_ok !== false) return { tone: "green", label: "Gate passed" };
  return { tone: "neutral", label: "In review" };
}

export function linkTagTone(status) {
  if (status === "failed" || status === "dismissed") return "alert";
  if (["patch_candidate", "pr_open", "merged", "deployed"].includes(status)) return "forest";
  if (status === "verified" || status === "applied") return "green";
  return "neutral";
}

export function isNamedCompetitor(item) {
  return item?.skip_reason === "named_competitor_review";
}

export function PillTab({ active, onClick, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "min-h-11 rounded-[10px] border px-1 sm:px-4 text-14 font-medium transition-colors u-focus-ring",
        active
          ? "border-[var(--waves-ice-border)] bg-[var(--waves-ice)] text-[var(--waves-ocean)]"
          : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--waves-ice)]",
      )}
    >
      {children}
    </button>
  );
}

export function KpiRow({ children, cols = 4 }) {
  return (
    <div className={cn("mb-4 grid grid-cols-2 gap-2.5 sm:gap-3", cols === 3 ? "sm:grid-cols-3" : "sm:grid-cols-4")}>
      {children}
    </div>
  );
}

export function Kpi({ label, value, emphasize }) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-3 sm:p-4">
      <div className="text-14 uppercase tracking-label text-[var(--text-secondary)]">{label}</div>
      <div
        className={cn(
          "mt-1 text-22 leading-none tabular-nums sm:text-28",
          emphasize ? "font-medium text-[var(--waves-ocean)]" : "text-zinc-900",
        )}
      >
        {value}
      </div>
    </div>
  );
}

export function ListHeader({ icon: Icon, title, count }) {
  return (
    <div className="mb-2.5 flex items-center gap-2">
      <Icon size={15} strokeWidth={2} className="text-[var(--waves-ring-quality)]" />
      <span className="text-14 uppercase tracking-label text-zinc-500">{title}</span>
      {typeof count === "number" && (
        <span className="rounded-full bg-zinc-100 px-2 text-14 tabular-nums text-zinc-500">{count}</span>
      )}
    </div>
  );
}

export function RowCard({ active, onClick, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "w-full rounded-2xl border p-3 text-left transition-colors sm:p-4 u-focus-ring",
        active
          ? "border-[var(--waves-ocean)] bg-[var(--waves-ice)]"
          : "border-zinc-200 bg-white hover:border-[var(--waves-ocean)]",
      )}
    >
      {children}
    </button>
  );
}

export function Panel({ children }) {
  return <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white">{children}</div>;
}

export function PanelHeader({ icon: Icon, title, onBack }) {
  return (
    <div className="flex items-center gap-2 border-b border-zinc-200 px-4 py-3">
      <button
        type="button"
        onClick={onBack}
        className="-ml-1 inline-flex min-h-11 items-center gap-1 rounded-full px-1.5 text-14 text-zinc-600 hover:bg-zinc-100 lg:hidden u-focus-ring"
      >
        <ArrowLeft size={15} strokeWidth={2} /> Back
      </button>
      <Icon size={15} strokeWidth={2} className="text-[var(--waves-ring-quality)]" />
      <span className="text-14 uppercase tracking-label text-zinc-500">{title}</span>
    </div>
  );
}

export function Empty({ children }) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-8 text-center text-14 text-[var(--text-secondary)]">{children}</div>
  );
}

export function Tag({ tone = "neutral", className, children }) {
  const cls = {
    neutral: "bg-zinc-100 text-zinc-600",
    green: "bg-[var(--waves-ice)] text-[var(--waves-ring-quality)]",
    forest: "bg-[var(--waves-ice)] text-[var(--waves-ocean)]",
    alert: "bg-[var(--waves-tint-alert-bg)] text-[var(--waves-ring-alert)]",
  }[tone];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium",
        "text-14",
        cls,
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Field({ label, value }) {
  return (
    <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-2 text-14">
      <span className="text-[var(--text-secondary)]">{label}</span>
      <span className="break-words text-zinc-900">{value}</span>
    </div>
  );
}

export function Section({ icon: Icon, ok, title, children }) {
  return (
    <div className="border-t border-zinc-200 pt-4">
      <div className="mb-2 flex items-center gap-2">
        {Icon && (
          <Icon
            size={15}
            strokeWidth={2}
            className={ok === undefined ? "text-zinc-500" : ok ? "text-[var(--waves-ring-quality)]" : "text-[var(--waves-ring-alert)]"}
          />
        )}
        <span className="text-14 uppercase tracking-label text-zinc-500">{title}</span>
      </div>
      {children}
    </div>
  );
}

export function ExternalAnchor({ href, label }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => event.stopPropagation()}
      className="inline-flex w-fit items-center gap-1.5 text-14 font-medium text-[var(--waves-ring-quality)] hover:underline"
    >
      <ExternalLink size={14} strokeWidth={2} />
      {label}
    </a>
  );
}

export function LinkContext({ title, value }) {
  if (!value) return null;
  return (
    <Section title={title}>
      <div className="max-h-44 overflow-y-auto whitespace-pre-wrap rounded-md bg-[var(--surface-page)] p-3 text-14 leading-relaxed text-zinc-600">
        {value}
      </div>
    </Section>
  );
}

export function scorePercent(value) {
  if (value == null) return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return `${Math.round(n * 100)}% relevance`;
}

// "patch_candidate" reads "patch candidate".
export const codeWords = (value) => String(value || "").replace(/_/g, " ");

export function yesNo(value) {
  if (value === true) return "yes";
  if (value === false) return "no";
  return "—";
}

export function DecisionButtons({ actions, allowed, pending, disabled = false, onDecision }) {
  return (
    <div className="flex flex-wrap gap-2">
      {actions.map(({ decision, label, icon: Icon, variant }) => (
        <Button
          key={decision}
          variant={variant}
          className="flex-1"
          disabled={disabled || !!pending || !allowed[`can_${decision}`]}
          onClick={() => onDecision(decision)}
        >
          <Icon size={15} strokeWidth={2} />
          {pending === decision ? "Working…" : label}
        </Button>
      ))}
    </div>
  );
}
