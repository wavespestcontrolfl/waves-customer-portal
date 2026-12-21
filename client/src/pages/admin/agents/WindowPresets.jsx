// admin-ui-standard: v1
import React from "react";
import { cn } from "../../../components/ui";
import { WINDOWS } from "./hubParams";

// A time window as three equal buttons that fill the row on a phone. The
// Control center's default: Today (ET midnight → now), 7 days, 30 days; the
// Runs section passes its own options.

const LANE_WINDOWS = WINDOWS.map((key) => ({ key, label: { today: "Today", "7d": "7 days", "30d": "30 days" }[key] }));

export default function WindowPresets({ value, onChange, options = LANE_WINDOWS }) {
  return (
    <div role="group" aria-label="Time window" className="grid w-full grid-cols-3 gap-2 md:w-auto">
      {options.map((o) => (
        <button
          key={o.key}
          type="button"
          onClick={() => onChange(o.key)}
          aria-pressed={value === o.key}
          className={cn(
            "inline-flex h-11 cursor-pointer items-center justify-center whitespace-nowrap rounded-md border-hairline px-4 text-14 font-medium transition-colors u-focus-ring",
            value === o.key
              ? "bg-[var(--waves-ice)] text-[var(--waves-ocean)] border-[var(--waves-ice-border)] font-semibold"
              : "bg-surface-card text-ink-secondary border-zinc-200 hover:bg-surface-hover"
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
