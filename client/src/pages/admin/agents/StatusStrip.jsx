// admin-ui-standard: v1
import React from "react";
import { cn } from "../../../components/ui";

// Count chips: All / Active / Needs attention / Idle, one swipe row on a
// phone. The counts come from the server for the whole scope (an area or
// every lane), not from the rows currently shown, so a chip never reads 0
// because a filter hid its rows. The alert variant is reserved for "Needs
// attention" while it is the active chip AND its count is above zero — red
// nowhere else on this surface.

export const STATUS_CHIPS = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "attention", label: "Needs attention" },
  { key: "idle", label: "Idle" },
];

// Without counts (a scope still loading, or its read failed) the chips carry
// no number: a zero, or the previous scope's count, would be a claim. The
// Runs section passes its own chips, label and alert keys (failed, blocked).
export default function StatusStrip({ value, counts, onChange, chips = STATUS_CHIPS, label = "Lane status", alertKeys = ["attention"] }) {
  return (
    <div className="flex gap-2 md:flex-wrap u-mobile-slider" role="group" aria-label={label}>
      {chips.map((chip) => {
        const active = value === chip.key;
        const count = counts ? counts[chip.key] ?? 0 : null;
        const alert = alertKeys.includes(chip.key) && active && count > 0;
        return (
          <button
            key={chip.key}
            type="button"
            onClick={() => onChange(chip.key)}
            aria-pressed={active}
            className={cn(
              "inline-flex h-11 cursor-pointer items-center gap-1.5 rounded-md border-hairline px-4 text-14 font-medium transition-colors u-focus-ring",
              alert
                ? "bg-alert-bg text-alert-fg border-alert-fg"
                : active
                  ? "bg-[var(--waves-ice)] text-[var(--waves-ocean)] border-[var(--waves-ice-border)] font-semibold"
                  : "bg-surface-card text-ink-secondary border-zinc-200 hover:bg-surface-hover"
            )}
          >
            {chip.label}
            <span className="u-nums">{count === null ? "" : count}</span>
          </button>
        );
      })}
    </div>
  );
}
