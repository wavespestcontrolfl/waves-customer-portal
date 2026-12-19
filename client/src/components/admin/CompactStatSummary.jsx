import { ChevronDown } from "lucide-react";
import { UiSurface, cn } from "../ui";

const VALUE_TONES = {
  neutral: "text-ink-primary", alert: "text-alert-fg", warn: "text-warn-fg",
  success: "text-green-700", muted: "text-ink-secondary",
};
const SUB_TONES = {
  neutral: "text-ink-tertiary", alert: "text-alert-fg", warn: "text-warn-fg",
  success: "text-ink-tertiary", muted: "text-ink-tertiary",
};
const ROW_ACCENTS = {
  alert: "border-l-2 border-l-alert-fg pl-2.5 sm:pl-3",
  warn: "border-l-2 border-l-warn-fg pl-2.5 sm:pl-3",
};
const GRID_COLS = {
  1: "sm:grid-cols-1", 2: "sm:grid-cols-2", 3: "sm:grid-cols-3",
  4: "sm:grid-cols-2 lg:grid-cols-4", 5: "sm:grid-cols-2 lg:grid-cols-5",
};

export function CompactStatItem({ label, value, sub, tone = "neutral", alert = false }) {
  const resolved = alert ? "alert" : VALUE_TONES[tone] ? tone : "neutral";
  const hasSub = sub != null && sub !== "";
  return (
    <div className={cn("min-w-0 grid grid-cols-[minmax(0,1fr)_fit-content(64%)] gap-x-3 gap-y-0.5 items-baseline py-2.5 border-b border-b-[color:var(--border-subtle)] last:border-b-0 sm:border-b-0 sm:flex sm:flex-col sm:items-start sm:justify-start sm:gap-0.5 sm:px-3.5 sm:py-2.5", ROW_ACCENTS[resolved] || "")}>
      <div className="text-14 font-medium text-ink-secondary break-words min-w-0">{label}</div>
      <div className={cn("text-18 sm:text-20 font-semibold u-nums break-words [overflow-wrap:anywhere] text-right sm:text-left min-w-0 max-w-full", VALUE_TONES[resolved])}>{value ?? "—"}</div>
      {hasSub && <div className={cn("col-span-2 text-14 break-words min-w-0 sm:w-full", SUB_TONES[resolved])}>{sub}</div>}
    </div>
  );
}

export function CompactStatSummary({ items, children, columns, className, ariaLabel }) {
  const visibleItems = items ? items.filter(Boolean) : null;
  if (visibleItems && !visibleItems.length) return null;
  const colCount = Math.min(Math.max(columns || (visibleItems ? visibleItems.length : 4), 1), 5);
  return (
    <UiSurface density="compact" className={cn("min-w-0", className)} aria-label={ariaLabel}>
      <div className={cn("grid grid-cols-1 sm:gap-px sm:rounded-[10px] sm:border sm:border-[color:var(--border-default)] sm:bg-[color:var(--surface-primary)]", GRID_COLS[colCount])}>
        {visibleItems ? visibleItems.map(({ key, ...item }) => <CompactStatItem key={key ?? item.label} {...item} />) : children}
      </div>
    </UiSurface>
  );
}

export function CompactStatDisclosure({ label, items = [], columns, className }) {
  const visibleItems = items.filter(Boolean);
  if (!visibleItems.length) return null;
  return (
    <UiSurface density="compact" className={cn("min-w-0 mt-1.5", className)}>
      <details className="group/stats min-w-0">
        <summary className="inline-flex items-center gap-1.5 min-h-[44px] py-2 text-14 font-medium text-[color:var(--waves-ocean)] cursor-pointer select-none u-focus-ring [&::-webkit-details-marker]:hidden">
          {label}
          <ChevronDown aria-hidden="true" size={16} className="group-open/stats:rotate-180" />
        </summary>
        <div className="pt-1"><CompactStatSummary items={visibleItems} columns={columns} /></div>
      </details>
    </UiSurface>
  );
}
