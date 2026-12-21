// admin-ui-standard: v1
import React from "react";
import { cn } from "../../../components/ui";
import { WINDOWS } from "./hubParams";

// The Control center's time window: Today (ET midnight → now), 7 days,
// 30 days. Three equal buttons that fill the row on a phone.

const LABELS = { today: "Today", "7d": "7 days", "30d": "30 days" };

export default function WindowPresets({ value, onChange }) {
  return (
    <div role="group" aria-label="Time window" className="grid w-full grid-cols-3 gap-2 md:w-auto">
      {WINDOWS.map((key) => (
        <button
          key={key}
          type="button"
          onClick={() => onChange(key)}
          aria-pressed={value === key}
          className={cn(
            "inline-flex h-11 cursor-pointer items-center justify-center whitespace-nowrap rounded-md border-hairline px-4 text-14 font-medium transition-colors u-focus-ring",
            value === key
              ? "bg-[var(--waves-ice)] text-[var(--waves-ocean)] border-[var(--waves-ice-border)] font-semibold"
              : "bg-surface-card text-ink-secondary border-zinc-200 hover:bg-surface-hover"
          )}
        >
          {LABELS[key]}
        </button>
      ))}
    </div>
  );
}
