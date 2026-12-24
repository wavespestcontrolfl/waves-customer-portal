// admin-ui-standard: v1
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { readSpokenWhen } from "../../hooks/serverDictation";
import { readToken } from "../../hooks/useServerDictationMode";
import { setDictationPending } from "../../hooks/dictationPending";
import { hostFor, useHoldActions } from "../../hooks/useHoldActions";
import { SPOKEN_WHEN_EVENT, matchOptions, pickerKind, setPickerValue, whenLabel } from "../../lib/voicePick";
import { boxArea, insideArea } from "../../lib/rideWithBox";
import { MicGlyph } from "../tech/DictationButton";
import DictationTalkBar, { talkBarPhase } from "../tech/DictationTalkBar";

// A small mic inside every staff date box, time box and long dropdown, so a person can say "Monday at 8" and not
// spin a wheel (owner 2026-12-24). It shows without a tap on the box, because on a phone that tap opens the
// system's own picker. Words only fill the box: they never press a button. FocusedBoxMic mounts this once.

const PICKERS = 'input[type="date"], input[type="time"], input[type="datetime-local"], select';
const MIC = 28;
const RESCAN_MS = 1000; // layout shifts nothing else announces
const SETTLE_MS = 120;
const RESULT_MS = 5000;
const MAX_CHOICES = 4;
const Z_INDEX = 10000; // as FocusedBoxMic: above the modals

const ASK = {
  day: "Say the day too, such as “Monday at 8 AM”.",
  time: "Say a clock time too, such as “8 AM”.",
  range: "That time is not open here. Try another.",
  choice: "That is not one of the choices.",
  gone: "That box closed before the words came back.",
  error: "Could not read that. Try again or tap the box.",
  wait: "Wait for the words, then press that button again.",
};

// The anchor holds the mic right after its box in the page, so Tab reaches it next and a dialog's focus trap has it.
function track(el) {
  const anchor = document.createElement("span");
  anchor.style.display = "contents";
  anchor.setAttribute("data-voice-pick-anchor", "true");
  el.after(anchor);
  return { el, anchor, spot: boxArea(el), id: Math.random().toString(36).slice(2) };
}

function placeMic({ el, spot }, kind) {
  const rect = el.getBoundingClientRect();
  // A dropdown's arrow, and the calendar a computer draws in a date box, keep the right edge.
  const edge = kind === "choice" || window.matchMedia?.("(pointer: fine)").matches ? 30 : 6;
  const { top, left } = insideArea(spot.area, { top: rect.top + (rect.height - MIC) / 2, left: rect.right - MIC - edge });
  return { top: Math.round(top), left: Math.round(left) };
}

const sameMics = (a, b) => a.length === b.length && a.every((mic, i) => mic.id === b[i].id && mic.top === b[i].top && mic.left === b[i].left);

// Every picker on the page that takes the mic, with its place. Scrolling needs nothing: each mic sits in its box's own area.
function usePickers() {
  const [mics, setMics] = useState([]);
  useEffect(() => {
    const tracked = new Map();
    const areas = new Set();
    const drop = (entry) => { entry.anchor.remove(); tracked.delete(entry.el); };
    const scan = () => {
      const kinds = new Map([...document.querySelectorAll(PICKERS)].map((el) => [el, pickerKind(el)]).filter(([, kind]) => kind));
      for (const entry of [...tracked.values()]) {
        if (!kinds.has(entry.el) || entry.anchor.previousSibling !== entry.el) drop(entry);
      }
      const next = [...kinds].map(([el, kind]) => {
        if (!tracked.has(el)) { tracked.set(el, track(el)); areas.add(tracked.get(el).spot); }
        const entry = tracked.get(el);
        return { id: entry.id, el, kind, anchor: entry.anchor, ...placeMic(entry, kind) };
      });
      setMics((now) => (sameMics(now, next) ? now : next));
    };
    let timer = null;
    const soon = () => { clearTimeout(timer); timer = setTimeout(scan, SETTLE_MS); };
    scan();
    const observer = new MutationObserver(soon);
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", soon);
    const slow = setInterval(() => { if (document.visibilityState !== "hidden") scan(); }, RESCAN_MS);
    return () => {
      clearTimeout(timer);
      clearInterval(slow);
      observer.disconnect();
      window.removeEventListener("resize", soon);
      [...tracked.values()].forEach(drop);
      areas.forEach((spot) => spot.release());
    };
  }, []);
  return mics;
}

function boxName(el) {
  return (el.getAttribute("aria-label") || el.labels?.[0]?.textContent || "").trim();
}

const optionLabel = (option) => (option.label || option.textContent).trim();

function fillWhen(el, value) {
  if (el.tagName !== "SELECT") {
    const before = el.value;
    return setPickerValue(el, value) ? () => setPickerValue(el, before) : null;
  }
  const event = new CustomEvent(SPOKEN_WHEN_EVENT, { detail: { value, undo: null } });
  el.dispatchEvent(event);
  return event.detail.undo;
}

function fillOption(el, value) {
  const before = el.value;
  return setPickerValue(el, value) ? () => setPickerValue(el, before) : null;
}

const optionChoices = (options) => options.map((option) => ({ label: optionLabel(option), fill: (el) => fillOption(el, option.value) }));

async function readTime(words, el, kind) {
  const asked = {
    kind, min: el.min || "", max: el.max || "", current: el.tagName === "SELECT" ? "" : el.value,
    future: el.tagName === "SELECT" || el.dataset.voiceFuture === "true",
  };
  const read = await readSpokenWhen(words, asked, readToken());
  if (!read) return { ask: "error" };
  return { ask: read.missing, choices: read.values.map((value) => ({ label: whenLabel(value), fill: (box) => fillWhen(box, value) })) };
}

/** What the words mean for this box: { choices, sure } or { ask }. `sure` fills with no further tap. */
async function readWords(words, el, kind) {
  if (kind === "choice") {
    const strict = el.dataset.voicePick === "when";
    const choices = optionChoices(matchOptions(words, el, { strict }));
    if (!strict) return choices.length ? { choices, sure: false } : { ask: "choice" };
    const when = await readTime(words, el, "datetime");
    if (when.choices?.length) return { ...when, sure: when.choices.length === 1 };
    return choices.length === 1 ? { choices, sure: true } : when;
  }
  const when = await readTime(words, el, kind);
  return { ...when, sure: when.choices?.length === 1 };
}

function ResultCard({ result, onChoose, onUndo, onClose }) {
  const host = hostFor(result.el);
  return createPortal(
    <div
      role="status"
      data-focused-box-mic="true"
      data-testid="voice-pick-result"
      className="waves-dictation-card fixed left-1/2 -translate-x-1/2 box-border flex flex-wrap items-center gap-2 px-3.5 py-2.5 text-ui-body shadow-md"
      style={{ bottom: "var(--admin-float-bottom, 16px)", width: "min(92vw, 420px)", zIndex: Z_INDEX }}
    >
      <span className="mr-auto min-w-0">
        {result.heard ? <span className="block text-ink-secondary">“{result.heard}”</span> : null}
        <span className="block font-medium">{result.text}</span>
      </span>
      {(result.choices || []).map((choice) => (
        <Button key={choice.label} type="button" size="sm" variant="primary" onClick={() => onChoose(choice)}>{choice.label}</Button>
      ))}
      {result.undo ? <Button type="button" size="sm" variant="ghost" onClick={onUndo}>Undo</Button> : null}
      {result.choices ? <Button type="button" size="sm" variant="ghost" onClick={onClose}>Cancel</Button> : null}
    </div>,
    host,
  );
}

function useResult() {
  const [result, setResult] = useState(null);
  useEffect(() => {
    // Choices wait for the person; everything else clears itself.
    if (!result || result.choices) return undefined;
    const timer = setTimeout(() => setResult(null), RESULT_MS);
    return () => clearTimeout(timer);
  }, [result]);
  const fill = useCallback((el, choice, heard) => {
    const undo = el.isConnected ? choice.fill(el) : null;
    const name = boxName(el);
    setResult(undo ? { el, heard, text: name ? `${name}: ${choice.label}` : choice.label, undo } : { el, heard, text: ASK.gone });
  }, []);
  return { result, setResult, fill };
}

export default function VoicePickers() {
  const mics = usePickers();
  const { result, setResult, fill } = useResult();
  const [session, setSession] = useState(null);
  const sessionRef = useRef(null);
  const runRef = useRef(0);
  const [reading, setReading] = useState(false);

  const onTranscript = useCallback(async (text) => {
    const { el, kind } = sessionRef.current || {};
    if (!el || !text) return;
    const run = ++runRef.current;
    const heard = text.trim();
    setReading(true);
    const read = await readWords(heard, el, kind).catch(() => ({ ask: "error" }));
    if (run !== runRef.current) return;
    setReading(false);
    if (!el.isConnected) setResult({ el: document.body, heard, text: ASK.gone });
    else if (!read.choices?.length) setResult({ el, heard, text: ASK[read.ask] || ASK.error });
    else if (read.sure) fill(el, read.choices[0], heard);
    else if (read.choices.length > MAX_CHOICES) setResult({ el, heard, text: "Several fit. Say more of the name." });
    else setResult({ el, heard, text: read.choices.length > 1 ? "Which one?" : `Set ${boxName(el) || "it"}?`, choices: read.choices });
  }, [fill, setResult]);

  const dict = useSpeechDictation(onTranscript, { dictationContext: { channel: "general" } });
  const phase = talkBarPhase({ starting: dict.starting && !dict.recording, recording: dict.recording, uploading: dict.uploading || reading });
  const pendingId = useId();
  const busy = Boolean(phase);
  useEffect(() => { setDictationPending(pendingId, busy); return () => setDictationPending(pendingId, false); }, [busy, pendingId]);
  const onHeld = useCallback(() => setResult({ el: sessionRef.current?.el, text: ASK.wait }), [setResult]);
  useHoldActions(session?.el || null, busy, onHeld);

  // The box left the page mid-recording: let the recording go.
  const lost = busy && dict.recording && session && !session.el.isConnected;
  useEffect(() => { if (lost) dict.abandon(); }, [lost, dict.abandon]);

  const start = (mic) => {
    if (busy) return;
    sessionRef.current = { el: mic.el, kind: mic.kind };
    setSession(sessionRef.current);
    setResult(null);
    dict.toggle();
  };

  if (!dict.supported || dict.mode !== "upload") return null;
  return (
    <>
      {mics.map((mic) => createPortal(
        <button
          type="button"
          data-focused-box-mic="true"
          className="ui-mic voice-pick-mic u-focus-ring"
          aria-label={`Say ${boxName(mic.el) || (mic.kind === "choice" ? "a choice" : "a time")}`}
          aria-pressed={busy && session?.el === mic.el}
          disabled={busy}
          style={{ top: mic.top, left: mic.left, "--mic-size": `${MIC}px` }}
          onClick={(event) => { event.preventDefault(); event.stopPropagation(); start(mic); }}
        >
          <MicGlyph size={14} />
        </button>,
        mic.anchor,
        mic.id,
      ))}
      {phase && session ? createPortal(
        <div data-focused-box-mic="true" className="fixed" style={{ left: 8, right: 8, bottom: "var(--admin-float-bottom, 16px)", maxWidth: 420, margin: "0 auto", zIndex: Z_INDEX }}>
          <DictationTalkBar phase={phase} size="slim" docked elapsedSeconds={dict.elapsedSeconds} audioLevel={dict.audioLevel} liveText={dict.liveText} onCancel={dict.abandon} onFinish={dict.toggle} />
        </div>,
        hostFor(session.el),
      ) : null}
      {result && !phase ? (
        <ResultCard
          result={result}
          onChoose={(choice) => fill(result.el, choice, result.heard)}
          onUndo={() => { result.undo(); setResult(null); }}
          onClose={() => setResult(null)}
        />
      ) : null}
    </>
  );
}
