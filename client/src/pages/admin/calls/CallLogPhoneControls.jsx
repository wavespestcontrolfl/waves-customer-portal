// admin-ui-standard: v1
import React, { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../components/ui/cn";

export function defaultDesktopOpen() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(min-width: 768px)").matches;
}

export function CallLogFilterBars({
  callFilter, setCallFilter, total, answered, voicemail, missed, callsError,
}) {
  const emptyOnError = callsError && total === 0;
  const value = (n) => (emptyOnError ? "—" : n);
  const toggle = (key) => setCallFilter((prev) => (key === "all" || prev === key ? "all" : key));
  const pills = [
    { key: "all", label: "All", count: value(total) },
    { key: "missed", label: "Missed", count: value(missed) },
    { key: "voicemail", label: "Voicemail", count: value(voicemail) },
    { key: "answered", label: "Answered", count: value(answered) },
  ];
  return (
    <div
      className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap"
      role="group"
      aria-label="Filter recent calls"
    >
      {pills.map((pill) => (
        <Button key={pill.key} aria-pressed={callFilter === pill.key} onClick={() => toggle(pill.key)}>
          {pill.label}<span className="ml-1.5 font-mono u-nums">{pill.count}</span>
        </Button>
      ))}
    </div>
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
