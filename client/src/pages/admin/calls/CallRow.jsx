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

// `day` false: the day is the title above the row, so only the time shows.
export function callTime(value, { now = Date.now(), day: showDay = true } = {}) {
  if (!value) return "";
  const at = new Date(value);
  const time = formatETTime(at);
  const day = etDateString(at);
  if (day === etDateString(new Date(now))) return time;
  if (day === etDateString(new Date(now - DAY_MS))) return showDay ? `Yesterday, ${time}` : time;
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

function SideActions({ name, actions }) {
  if (!actions.length) return null;
  return (
    <div role="group" aria-label={`Call or text ${name}`} className="flex shrink-0 gap-2 self-center pr-4">
      {actions.map(({ key, label, ...button }) => <Button key={key} variant="row" {...button}>{label}</Button>)}
    </div>
  );
}

// When the call came. On the Calls list also what happened (`words`), its `tags`, and the `count` of the caller's calls that day.
function CallMoment({ at, day, words, tags = [], count = 0 }) {
  return (
    <>
      {at && <div className="text-ink-secondary"><time dateTime={at} className={cn("u-nums", count > 0 && "font-medium text-ink-primary")}>{callTime(at, { day })}</time>{words && ` · ${words}`}</div>}
      {tags.length > 0 && <div className="flex flex-wrap gap-x-4">{tags.map((tag) => <Badge key={tag.label} tone={tag.tone} active={tag.active}>{tag.label}</Badge>)}</div>}
      {count > 1 && <div className="text-ink-secondary">{count} calls</div>}
    </>
  );
}

// `quiet` rows are one line with no buttons under them until opened. `children` is the opened call. The
// `side` buttons (Call and Text) stay beside the row.
export default function CallRow({ id, name, status, at, words, tags = [], count, day, side = [], preview, strong, quiet, open, onToggle, actions, note, children }) {
  return (
    <div id={`call-row-${id}`} className="scroll-mt-4 border-0 border-t border-solid border-[var(--border-subtle)] first:border-t-0">
      <div className="flex hover:bg-[var(--surface-hover)]">
        <div className="relative min-w-0 flex-1 px-4 py-3 text-14 text-ink-primary">
          <button type="button" aria-expanded={open} aria-label={[name, status?.label, ...tags.map((tag) => tag.label)].filter(Boolean).join(", ")} onClick={onToggle}
            className="absolute inset-0 cursor-pointer border-0 bg-transparent u-focus-ring" />
          <div className="flex items-start justify-between gap-3">
            <span className="min-w-0 text-16 font-medium [overflow-wrap:anywhere]">{name}</span>
            {status && <Badge tone={status.tone || "neutral"} className="shrink-0">{status.label}</Badge>}
          </div>
          <CallMoment at={at} day={day} words={words} tags={tags} count={count} />
          {preview && !open && <Preview name={name} text={preview} short={quiet} strong={strong} />}
        </div>
        <SideActions name={name} actions={side} />
      </div>
      {(open || !quiet) && <div className="px-4 pb-3 pt-1 empty:hidden"><ActionSlider label={`Actions for ${name}`} actions={actions} /></div>}
      {note && <div className="px-4 pb-3 empty:hidden">{note}</div>}
      {open && children}
    </div>
  );
}

// A titled list. `page` caps how many show until Load is pressed.
// `footer` closes the same card.
export function CallSection({ title, aside, rows, renderRow, page = Infinity, footer, children }) {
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
      {(rows.length > 0 || footer) && <Card className="min-w-0 overflow-hidden">{rows.slice(0, limit).map((row) => renderRow(row))}{footer}</Card>}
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
