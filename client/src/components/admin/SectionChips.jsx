// admin-ui-standard: v1
import React from "react";
import { cn } from "../ui";

// The lists a page is made of (Open, New, Won), all in view: they wrap, and on a phone each line fills the width (owner
// 2026-12-24). The selected list is Waves blue: it is a place, not an action. `options` are { value, label }.
export default function SectionChips({ label, value, options, onChange, className }) {
  return (
    <div role="group" aria-label={label} className={cn("flex flex-wrap gap-2 py-0.5", className)}>
      {options.map((option) => {
        const chosen = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={chosen}
            onClick={() => onChange(option.value)}
            className={cn(
              "min-h-11 cursor-pointer max-md:grow whitespace-nowrap rounded-md border border-solid px-4 font-sans text-14 font-medium u-focus-ring",
              chosen
                ? "border-[var(--waves-ice-border)] bg-[var(--waves-ice)] text-[var(--waves-ocean)]"
                : "border-[var(--border-default)] bg-[var(--surface-primary)] text-[var(--text-secondary)]",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
