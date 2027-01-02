// admin-ui-standard: v1
import { X } from "lucide-react";
import React, { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../components/ui/cn";

export function defaultDesktopOpen() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(min-width: 768px)").matches;
}

// `callBacks`: how many calls wait. The voicemail list does not read them, so it shows no count.
export function CallLogFilterBars({ view, callBackOnly, onShow, callBacks, checks }) {
  const calls = callBackOnly ? "callback" : "calls";
  const shown = view === "voicemail" || view === "checks" ? view : calls;
  return (
    <div className="flex gap-2" role="group" aria-label="Filter calls">
      {[["calls", "All"], ["callback", callBacks && shown === calls ? `Call back (${callBacks})` : "Call back"], ["voicemail", "Voicemail"], ...(checks ? [["checks", "Check"]] : [])].map(([key, label]) => (
        <Button key={key} aria-pressed={shown === key} onClick={() => onShow(key)}>{label}</Button>
      ))}
    </div>
  );
}

export function PhoneSectionDisclosure({ title, meta, mobileActionTarget, children }) {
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
          {open ? <X size={20} role="img" aria-label="Close" /> : title}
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
            {open ? "Hide" : meta}
          </span>
        </summary>
        <div id={panelId} className={cn("space-y-4", !hasTarget && "mt-3 md:mt-0")}>{children}</div>
      </details>
    </>
  );
}
