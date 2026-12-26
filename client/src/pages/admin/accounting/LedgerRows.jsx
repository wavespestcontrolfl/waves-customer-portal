// admin-ui-standard: v1
import React, { useId } from "react";
import { ChevronRight } from "lucide-react";
import { Checkbox, cn } from "../../../components/ui";

// A row that cannot be used right now keeps its shape and drops the pointer and hover cues.
const STILL_ROW = "flex w-full min-h-12 items-center gap-3 border-0 bg-transparent px-4 py-2 text-left text-14 text-[var(--text-primary)]";
const ROW = `${STILL_ROW} cursor-pointer hover:bg-[var(--surface-hover)] u-focus-ring`;
const LINE = "border-0 border-t border-solid border-[var(--border-subtle)] first:border-t-0";

// `share` is a percentage that only fits beside the amount on wider screens.
function RowText({ title, meta, amount, share, strong }) {
  return (
    <>
      <span className="min-w-0 flex-1">
        <span className={cn("block", strong && "font-medium")}>{title}</span>
        {meta ? <span className="block text-[var(--text-secondary)]">{meta}</span> : null}
      </span>
      {amount ? <span className={cn("u-nums whitespace-nowrap", strong && "font-medium")}>{amount}</span> : null}
      {share ? <span className="hidden w-20 text-right text-[var(--text-secondary)] u-nums md:block">{share}</span> : null}
    </>
  );
}

// A row that opens its details in place.
export function DisclosureRow({ open, onToggle, title, meta, amount, share, children }) {
  const panelId = useId();
  return (
    <div className={LINE}>
      <button type="button" className={ROW} aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={onToggle}>
        <ChevronRight size={16} strokeWidth={1.9} aria-hidden className={cn("shrink-0 text-[var(--text-secondary)]", open && "rotate-90")} />
        <RowText title={title} meta={meta} amount={amount} share={share} strong />
      </button>
      {open ? <div id={panelId} className="border-0 border-t border-solid border-[var(--border-subtle)]">{children}</div> : null}
    </div>
  );
}

// A row that opens an account's register.
export function AccountRow({ title, meta, amount, share, onOpen }) {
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
        <RowText title={title} meta={meta} amount={amount} share={share} />
      </button>
    </div>
  );
}

// A row that opens a record: in place of the list, or in a popup when `popup` is set.
export function RecordRow({ title, meta, amount, onOpen, popup = false, disabled = false }) {
  return (
    <div className={LINE}>
      <button
        type="button"
        className={disabled ? STILL_ROW : ROW}
        aria-haspopup={popup ? "dialog" : undefined}
        disabled={disabled}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onOpen();
        }}
      >
        <RowText title={title} meta={meta} amount={amount} />
        <ChevronRight size={16} strokeWidth={1.9} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      </button>
    </div>
  );
}

// A row ticked as a whole: the box and its text are one target.
export function TickRow({ label, title, meta, amount, checked, disabled = false, onChange }) {
  return (
    <div className={LINE}>
      <label className={disabled ? STILL_ROW : ROW}>
        <Checkbox data-swipe-free aria-label={label} checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
        <RowText title={title} meta={meta} amount={amount} />
      </label>
    </div>
  );
}

// A figure with nothing behind it to open.
export function FigureRow({ title, meta, amount, share, highlight = false, indent = false }) {
  return (
    <div
      className={cn(
        LINE,
        STILL_ROW,
        indent && "pl-11",
        highlight && "border-[var(--waves-ice-border)] bg-[var(--waves-ice)] text-[var(--waves-navy)]",
      )}
    >
      <RowText
        title={title}
        // A total keeps its percentage on a phone: gross and net margin.
        meta={highlight && share ? <span className="md:hidden">{share} of revenue</span> : meta}
        amount={amount}
        share={share}
        strong={highlight}
      />
    </div>
  );
}
