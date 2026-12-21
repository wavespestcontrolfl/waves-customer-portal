import React, { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../components/ui/cn";

export function defaultDesktopOpen() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(min-width: 768px)").matches;
}

function StatButton({ label, value, active, onClick, alert }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex-1 min-w-[110px] bg-white border-hairline rounded-md p-3 text-center transition-colors hover:bg-zinc-50",
        active ? "border-zinc-900" : "border-zinc-200",
      )}
    >
      <div className="text-11 uppercase tracking-label text-ink-tertiary mb-1">{label}</div>
      <div className={cn("text-22 font-mono u-nums", alert && Number(value) > 0 ? "text-alert-fg" : "text-ink-primary")}>
        {value}
      </div>
    </button>
  );
}

export function CallLogFilterBars({
  callFilter, setCallFilter, total, answered, voicemail, missed, callsError,
}) {
  const emptyOnError = callsError && total === 0;
  const value = (n) => (emptyOnError ? "—" : n);
  const toggle = (key) => setCallFilter((prev) => (key === "all" || prev === key ? "all" : key));
  const pills = [
    { key: "all", label: "All", count: value(total), alert: false },
    { key: "missed", label: "Missed", count: value(missed), alert: Number(missed) > 0 },
    { key: "voicemail", label: "Voicemail", count: value(voicemail), alert: false },
    { key: "answered", label: "Answered", count: value(answered), alert: false },
  ];
  return (
    <>
      <div
        className="flex md:hidden gap-2 overflow-x-auto pb-1 -mx-1 px-1"
        role="group"
        aria-label="Filter recent calls"
      >
        {pills.map((pill) => {
          const active = callFilter === pill.key;
          return (
            <button
              key={pill.key}
              type="button"
              aria-pressed={active}
              onClick={() => toggle(pill.key)}
              className={cn(
                "ui-btn-secondary inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full px-3.5 text-14 font-medium transition-colors u-focus-ring",
                active
                  ? "bg-zinc-900 text-white border border-zinc-900"
                  : "bg-white text-ink-primary border-hairline border-zinc-200 hover:bg-zinc-50",
              )}
            >
              <span>{pill.label}</span>
              <span
                className={cn(
                  "font-mono u-nums text-13",
                  active ? "text-current" : pill.alert ? "text-alert-fg font-semibold" : "text-ink-tertiary",
                )}
              >
                {pill.count}
              </span>
            </button>
          );
        })}
      </div>
      <div className="hidden md:flex gap-2 flex-wrap">
        <StatButton label="Recent calls" value={value(total)} active={callFilter === "all"} onClick={() => setCallFilter("all")} />
        <StatButton label="Answered" value={value(answered)} active={callFilter === "answered"} onClick={() => toggle("answered")} />
        <StatButton label="Voicemail" value={value(voicemail)} active={callFilter === "voicemail"} onClick={() => toggle("voicemail")} />
        <StatButton label="Missed" value={value(missed)} active={callFilter === "missed"} alert onClick={() => toggle("missed")} />
      </div>
    </>
  );
}

export function PhoneSectionDisclosure({ title, meta, currentMonth, mobileActionTarget, children }) {
  const [open, setOpen] = useState(defaultDesktopOpen);
  const panelId = useId();
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = (event) => { if (event.matches) setOpen(true); };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);
  const closedLabel = meta || (currentMonth ? `${currentMonth.total} this mo` : "Show");
  const hasTarget = Boolean(mobileActionTarget);
  return (
    <>
      {mobileActionTarget && createPortal(
        <Button
          variant="primary"
          density="comfortable"
          className="md:hidden w-full"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((prev) => !prev)}
        >
          {title}
        </Button>,
        mobileActionTarget,
      )}
      <details
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
        className={cn("group min-w-0", hasTarget && !open && "hidden md:block")}
      >
        <summary
          hidden={hasTarget}
          className={hasTarget ? "hidden" : "md:hidden u-focus-ring flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-3 rounded-md border-hairline border-zinc-200 bg-white px-4 py-3 text-14 font-medium text-ink-primary"}
        >
          <span>{title}</span>
          <span className="text-14 font-normal text-ink-secondary u-nums">
            {open ? "Hide" : closedLabel}
          </span>
        </summary>
        <div id={panelId} className={cn("space-y-4", !hasTarget && "mt-3 md:mt-0")}>{children}</div>
      </details>
    </>
  );
}
