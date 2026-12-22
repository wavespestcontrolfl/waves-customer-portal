// admin-ui-standard: v1
import React, { useId } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../../components/ui";

const ROW = "flex w-full min-h-12 cursor-pointer items-center gap-3 border-0 bg-transparent px-4 py-2 text-left text-14 text-[var(--text-primary)] hover:bg-[var(--surface-hover)] u-focus-ring";
const LINE = "border-0 border-t border-solid border-[var(--border-subtle)] first:border-t-0";

function RowText({ title, meta, amount, strong }) {
  return (
    <>
      <span className="min-w-0 flex-1">
        <span className={cn("block", strong && "font-medium")}>{title}</span>
        {meta ? <span className="block text-[var(--text-secondary)]">{meta}</span> : null}
      </span>
      {amount ? <span className={cn("u-nums whitespace-nowrap", strong && "font-medium")}>{amount}</span> : null}
    </>
  );
}

// A row that opens its details in place.
export function DisclosureRow({ open, onToggle, title, meta, amount, children }) {
  const panelId = useId();
  return (
    <div className={LINE}>
      <button type="button" className={ROW} aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={onToggle}>
        <ChevronRight size={16} strokeWidth={1.9} aria-hidden className={cn("shrink-0 text-[var(--text-secondary)]", open && "rotate-90")} />
        <RowText title={title} meta={meta} amount={amount} strong />
      </button>
      {open ? <div id={panelId} className="border-0 border-t border-solid border-[var(--border-subtle)]">{children}</div> : null}
    </div>
  );
}

// A row that opens an account's register.
export function AccountRow({ title, meta, amount, onOpen }) {
  return (
    <div className={LINE}>
      <button
        type="button"
        className={cn(ROW, "pl-11")}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onOpen();
        }}
      >
        <RowText title={title} meta={meta} amount={amount} />
      </button>
    </div>
  );
}
