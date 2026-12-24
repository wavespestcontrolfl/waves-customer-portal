// admin-ui-standard: v1
import React from "react";
import { CompactStatItem, CompactStatSummary } from "../../../components/admin/CompactStatSummary";
import { Badge, Button, Card, CardHeader, CardTitle, Field, Textarea, cn } from "../../../components/ui";

export const ACTIVITY_STATUSES = {
  pending: "Queued",
  claimed: "Running",
  pending_review: "Processing / held",
  done: "Completed",
  skipped: "Skipped",
  expired: "Expired",
};

export function formatDate(value) {
  if (!value) return "";
  try {
    return new Date(value).toLocaleString(undefined, {
      timeZone: "America/New_York",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function gateTag(summary, qualityGate) {
  if (!summary) return { tone: "neutral", label: "" };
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

export function KpiRow({ children }) {
  return <CompactStatSummary columns={4} className="mb-4">{children}</CompactStatSummary>;
}

export function Kpi({ label, value }) {
  return <CompactStatItem label={label} value={value} />;
}

export function ListHeader({ title, count }) {
  return (
    <h2 className="m-0 mb-2 flex items-center justify-between gap-2 text-16 font-medium text-ink-primary">
      {title}
      {typeof count === "number" && <span className="u-nums text-14 text-ink-secondary">{count}</span>}
    </h2>
  );
}

export function RowCard({ active, onClick, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "ui-card w-full rounded-md border-hairline p-4 text-left u-focus-ring",
        active
          ? "border-[var(--waves-ocean)] bg-[var(--waves-ice)]"
          : "border-zinc-200 bg-white hover:bg-[var(--surface-hover)]",
      )}
    >
      {children}
    </button>
  );
}

export function Panel({ children }) {
  return <Card className="overflow-hidden">{children}</Card>;
}

// On phones the detail takes the list's place, so it carries the way back.
export function PanelHeader({ title, onBack }) {
  return (
    <CardHeader className="flex items-center justify-between gap-2">
      <CardTitle>{title}</CardTitle>
      <Button variant="ghost" className="lg:hidden" onClick={onBack}>Back</Button>
    </CardHeader>
  );
}

export function Empty({ children }) {
  return <p className="m-0 px-4 py-8 text-center text-14 text-ink-secondary">{children}</p>;
}

const TAG_TONES = { forest: "accent", alert: "alert" };

export function Tag({ tone = "neutral", className, children }) {
  return (
    <Badge tone={TAG_TONES[tone] || "neutral"} className={cn(tone === "green" && "!text-[var(--waves-ring-quality)]", className)}>
      {children}
    </Badge>
  );
}

// Label and value pairs. A pair with nothing to say is left out.
export function Facts({ rows }) {
  return (
    <div className="grid gap-2">
      {rows.filter(([, value]) => value).map(([label, value]) => (
        <div key={label} className="grid grid-cols-[84px_minmax(0,1fr)] gap-2 text-14">
          <span className="text-ink-secondary">{label}</span>
          <span className="text-ink-primary [overflow-wrap:anywhere]">{value}</span>
        </div>
      ))}
    </div>
  );
}

export function ReviewNote({ value, onChange }) {
  return (
    <Field label="Reviewer note (optional)">
      <Textarea value={value} onChange={(event) => onChange(event.target.value)} rows={3} />
    </Field>
  );
}

// `ok` marks a section that passed or failed a check; leave it out otherwise.
export function Section({ icon: Icon, ok, title, children }) {
  return (
    <div className="border-t border-hairline border-zinc-200 pt-4">
      <h4 className="m-0 mb-2 flex items-center gap-2 text-14 font-medium text-ink-primary">
        {Icon && ok !== undefined && (
          <Icon
            size={16}
            strokeWidth={2}
            aria-hidden="true"
            className={ok ? "text-[var(--waves-ring-quality)]" : "text-alert-fg"}
          />
        )}
        {title}
      </h4>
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
      className="inline-flex min-h-11 w-fit items-center text-14 font-medium text-[var(--waves-ocean)] u-focus-ring"
    >
      {label}
    </a>
  );
}

export function LinkContext({ title, value }) {
  if (!value) return null;
  return (
    <Section title={title}>
      <div className="max-h-44 overflow-y-auto whitespace-pre-wrap rounded-md bg-[var(--surface-page)] p-3 text-14 leading-relaxed text-ink-secondary">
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

// A reason is a code or free text. Only a code is reworded; text may name a file.
export const reasonText = (value) => (/^\w+$/.test(value || "") ? codeWords(value) : value);

export function yesNo(value) {
  if (value === true) return "yes";
  if (value === false) return "no";
  return "";
}

// A set of answers, one of which can publish, so all of them stay in view:
// a swipe row would hide Dismiss past the edge of a phone.
export function DecisionButtons({ actions, allowed, pending, disabled = false, onDecision }) {
  return (
    <div role="group" aria-label="Review decisions" className="grid grid-cols-2 gap-2 sm:flex">
      {actions.map(({ decision, label, quiet }) => (
        <Button
          key={decision}
          variant={quiet ? "ghost" : "primary"}
          disabled={disabled || !!pending || !allowed[`can_${decision}`]}
          onClick={() => onDecision(decision)}
        >
          {pending === decision ? "Working…" : label}
        </Button>
      ))}
    </div>
  );
}
