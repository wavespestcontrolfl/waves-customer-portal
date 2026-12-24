// admin-ui-standard: v1
import { Field, Input, Select, cn } from "../ui";
import useSpokenWhen from "../../hooks/useSpokenWhen";
import { startCustomTime } from "../../lib/timezone";

const BOX = "w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-16 text-zinc-900 min-h-[44px] focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:border-zinc-900";

// When a text goes out: now, tomorrow at 8, or a time picked or said ("Monday at 8 a.m.").
export default function SmsSendTiming({ timing, customAt, onTiming, onCustomAt }) {
  const voiceRef = useSpokenWhen((value) => {
    onTiming("custom");
    onCustomAt(value);
    return () => { onTiming(timing); onCustomAt(customAt); };
  });
  const pickTiming = (next) => {
    onTiming(next);
    startCustomTime(next, customAt, onCustomAt);
  };
  return (
    <>
      <Field label="Send" className={timing === "custom" ? "mb-2" : "mb-3"}>
        <Select aria-label="Send timing" data-voice-pick="when" ref={voiceRef} value={timing} onChange={(e) => pickTiming(e.target.value)} className={BOX}>
          <option value="now" data-voice-words="now|right now|right away|immediate|asap">Immediately</option>
          <option value="tomorrow_8">Tomorrow at 8 AM</option>
          <option value="custom">Custom time…</option>
        </Select>
      </Field>
      {timing === "custom" && (
        <Input
          type="datetime-local"
          aria-label="Scheduled send time (Eastern)"
          value={customAt}
          onChange={(e) => onCustomAt(e.target.value)}
          className={cn(BOX, "mb-3")}
        />
      )}
    </>
  );
}
