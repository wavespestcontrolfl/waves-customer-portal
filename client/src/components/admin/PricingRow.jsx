// admin-ui-standard: v1
import React from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

// One row of a Pricing list, drawn like the Services and Discounts lists: the name, one line of
// facts, and at most one figure that decides what to do. A tap opens the rest in place.
export default function PricingRow({ name, facts, figure, open, onToggle, children }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  // Leaving a box inside the row saves it, also when the tap does not move the focus.
  const toggle = (event) => {
    if (document.activeElement !== event.currentTarget) document.activeElement?.blur?.();
    onToggle();
  };
  return <div>
    <button type="button" aria-expanded={open} onClick={toggle} className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-[var(--surface-hover)] u-focus-ring">
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary">{name}</span>
        {facts && !open && <span className="u-nums mt-1 block text-14 text-ink-secondary">{facts}</span>}
      </span>
      {figure}
      <Chevron size={20} strokeWidth={1.8} aria-hidden className="shrink-0 text-ink-secondary" />
    </button>
    {open && <div className="max-w-[720px]">{children}</div>}
  </div>;
}
