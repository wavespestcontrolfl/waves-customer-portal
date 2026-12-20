// admin-ui-standard: v1
import React, { useLayoutEffect, useRef } from "react";
import { cn } from "../ui";

// One swipe row of the lists a page is made of (Open, New, Won). The selected list is Waves blue: it is a place, not an
// action. `options` are { value, label }.
export default function SectionChips({ label, value, options, onChange, className }) {
  const row = useRef(null);
  // A link can open on a list that starts off screen.
  useLayoutEffect(() => {
    const strip = row.current;
    const chosen = strip.querySelector('[aria-pressed="true"]');
    if (!chosen) return;
    const end = chosen.offsetLeft + chosen.offsetWidth;
    if (chosen.offsetLeft < strip.scrollLeft || end > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = chosen.offsetLeft - 16;
    }
  }, [value]);
  return (
    <div ref={row} role="group" aria-label={label} className={cn("u-scroll-strip relative flex gap-2 py-0.5", className)}>
      {options.map((option) => {
        const chosen = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={chosen}
            onClick={() => onChange(option.value)}
            className={cn(
              "min-h-11 shrink-0 cursor-pointer whitespace-nowrap rounded-md border border-solid px-4 font-sans text-14 font-medium u-focus-ring",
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
