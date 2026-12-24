// admin-ui-standard: v1
// Messages > Calls and Voicemail: one call as a row (owner 2026-12-23). Name and time on the left, status in the top
// right, then a short preview. A tap opens the whole call in place. The arrow shows only while the preview is cut off.
import React, { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import ActionSlider from "../../../components/admin/ActionSlider";
import { PhoneMark } from "../../../components/admin/brandMarks";
import { Badge, Button, Card, cn } from "../../../components/ui";
import { etDateString, formatETDate, formatETTime } from "../../../lib/timezone";

const DAY_MS = 24 * 60 * 60 * 1000;

export function callTime(value, now = Date.now()) {
  if (!value) return "";
  const at = new Date(value);
  const time = formatETTime(at);
  const day = etDateString(at);
  if (day === etDateString(new Date(now))) return time;
  if (day === etDateString(new Date(now - DAY_MS))) return `Yesterday, ${time}`;
  const year = day.slice(0, 4) === etDateString(new Date(now)).slice(0, 4) ? {} : { year: "numeric" };
  return `${formatETDate(at, { month: "short", day: "numeric", ...year })}, ${time}`;
}

function useCutOff(text, full) {
  const ref = useRef(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || full) return undefined;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text, full]);
  return [ref, cut];
}

function Preview({ name, text, short, strong }) {
  const [full, setFull] = useState(false);
  const [ref, cut] = useCutOff(text, full);
  return (
    <>
      <span ref={ref} className={cn("mt-0.5 leading-normal [overflow-wrap:anywhere]", cut && "mr-9", full ? "block" : short ? "line-clamp-1" : "line-clamp-2",
        strong ? "text-ink-primary" : "text-ink-secondary")}>{text}</span>
      {cut && (
        <button type="button" aria-expanded={full} aria-label={`${full ? "Show less" : "Show all"} of the text from ${name}`} onClick={() => setFull((v) => !v)}
          className="absolute bottom-0 right-1 flex h-11 w-11 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-[var(--waves-ocean)] u-focus-ring">
          <ChevronDown size={20} aria-hidden="true" className={cn(full && "rotate-180")} />
        </button>
      )}
    </>
  );
}

// `quiet` rows (Other calls, Done) are one line with no buttons until opened. `children` is the opened call.
export default function CallRow({ id, name, status, at, preview, strong, quiet, open, onToggle, actions, note, children }) {
  return (
    <div id={`call-row-${id}`} className="scroll-mt-4 border-0 border-t border-solid border-[var(--border-subtle)] first:border-t-0">
      <div className="relative px-4 py-3 text-14 text-ink-primary hover:bg-[var(--surface-hover)]">
        <button type="button" aria-expanded={open} aria-label={`${name}${status ? `, ${status.label}` : ""}`} onClick={onToggle}
          className="absolute inset-0 cursor-pointer border-0 bg-transparent u-focus-ring" />
        <div className="flex items-start justify-between gap-3">
          <span className="min-w-0 text-16 font-medium [overflow-wrap:anywhere]">{name}</span>
          {status && <Badge tone={status.tone || "neutral"} className="shrink-0">{status.label}</Badge>}
        </div>
        {at && <time dateTime={at} className="block text-ink-secondary u-nums">{callTime(at)}</time>}
        {preview && !open && <Preview name={name} text={preview} short={quiet} strong={strong} />}
      </div>
      {(open || !quiet) && <div className="px-4 pb-3 pt-1 empty:hidden"><ActionSlider label={`Actions for ${name}`} actions={actions} /></div>}
      {note && <div className="px-4 pb-3 empty:hidden">{note}</div>}
      {open && children}
    </div>
  );
}

// A titled list. `page` caps how many show until Load is pressed.
export function CallSection({ title, aside, rows, renderRow, page = Infinity, children }) {
  const [limit, setLimit] = useState(page);
  return (
    <section>
      {(title || aside) && (
        <div className="mb-2 flex items-center justify-between gap-3">
          <h2 className="m-0 text-18 font-medium text-ink-primary">{title}</h2>
          {aside}
        </div>
      )}
      {children}
      {rows.length > 0 && <Card className="min-w-0 overflow-hidden">{rows.slice(0, limit).map(renderRow)}</Card>}
      {rows.length > limit && (
        <Button variant="primary" density="comfortable" className="mt-3 w-full" onClick={() => setLimit((n) => n + page)}>Load</Button>
      )}
    </section>
  );
}

const CAPTION = "m-0 text-14 font-medium text-ink-secondary";

// What an opened call says before its recording: next step, summary, then a voicemail in full.
export function CallWords({ step, promise, summary, voicemail }) {
  const promises = step?.promises || [];
  const nextStep = step?.nextStep || promise;
  return (
    <>
      {(nextStep || promises.length > 0) && (
        <div>
          <p className={CAPTION}>Next step</p>
          {nextStep && <p className="m-0 text-16 leading-normal text-ink-primary">{nextStep}</p>}
          {promises.map((text, i) => <p key={i} className="m-0 mt-1 text-14 text-ink-secondary">{step.staffName} said: “{text}”</p>)}
        </div>
      )}
      {summary && (
        <div>
          <p className={CAPTION}>{summary.early ? "Summary from the live call" : "Summary"}</p>
          <p className="m-0 text-14 leading-normal text-ink-primary">{summary.text}</p>
        </div>
      )}
      {voicemail && <p className="m-0 text-16 leading-normal text-ink-primary [overflow-wrap:anywhere]">{voicemail}</p>}
    </>
  );
}

export function CallContact({ name, phone, place }) {
  return (
    <>
      {phone && phone !== name && <span className="flex items-center gap-2"><PhoneMark size={20} />{phone}</span>}
      {place && <span className="block text-ink-secondary">{place}</span>}
    </>
  );
}
