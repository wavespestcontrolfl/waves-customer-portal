// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../components/ui/cn";
import { schedulePresets } from "./scheduleSend";
import TimeChoices from "./TimeChoices";

// The arrow beside Send, as in Gmail: "Schedule send" with three preset times
// and "Pick date & time". Times are Eastern. onSchedule(sendAt) gets the
// Eastern wall-clock string; the parent queues the email. opensDown serves a
// row at the top of the screen, where an upward menu would leave it.
export default function ScheduleSendMenu({ disabled, onSchedule, label = "Schedule send options", opensDown = false }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const close = () => setOpen(false);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (event) => { if (wrapRef.current && !wrapRef.current.contains(event.target)) close(); };
    const escape = (event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  const choose = (sendAt) => { close(); onSchedule(sendAt); };
  return <div ref={wrapRef} className="relative">
    <Button variant="primary" disabled={disabled} aria-label={label} aria-haspopup="true" aria-expanded={open}
      onClick={() => setOpen((value) => !value)} className="min-w-11 px-2">
      <ChevronDown size={16} aria-hidden />
    </Button>
    {open && <div role="group" aria-label="Schedule send"
      className={cn("absolute right-0 z-20 w-72 rounded-md border-hairline border-zinc-200 bg-white p-2 text-ui-body", opensDown ? "top-full mt-2" : "bottom-full mb-2")}>
      <p className="m-0 px-2 py-1 font-medium">Schedule send</p>
      <TimeChoices presets={schedulePresets()} action="Schedule send" onChoose={choose} />
    </div>}
  </div>;
}
