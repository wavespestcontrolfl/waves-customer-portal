// admin-ui-standard: v1
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { setDictationPending } from "../../hooks/dictationPending";
import DictationTalkBar, { talkBarPhase } from "./DictationTalkBar";
import { boxArea, fitsUncut, insideArea, isCovered, onScrollRest } from "../../lib/rideWithBox";

/**
 * DictationButton — Waves talk-to-text mic for ask bars and dedicated fields.
 *
 * Tap to start: the shared Claude-style Waves talk bar covers the ask line (or
 * docks along the bottom of a non-empty text box) with Cancel (X), a moving
 * sound wave, timer, and a yellow Check button. Tapping Check finishes the
 * recording so words land in the field. A caller that passes `onDone` hears
 * once those words are in (a Waves AI box sends then); everywhere else Send
 * stays a separate tap.
 */
export function dictationButtonLabel({ starting, uploading, listening, title = "Dictate" }) {
  if (uploading) return "Transcribing";
  if (starting && !listening) return "Starting microphone…";
  return listening ? "Stop dictation" : title;
}

const BUBBLE_MAX_CHARS = 160;
const WIDE_BUBBLE_MAX_CHARS = 320;
const BUBBLE_LINE_PX = 20;
const OVERLAY_Z = 10000;
const SLIM_BAR_H = 54;
const FIELD_BAR_H = 64;

function bubbleText(text, maxChars = BUBBLE_MAX_CHARS) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `…${clean.slice(clean.length - maxChars).replace(/^\S*\s/, "")}` : clean;
}

// Retained for legacy HomeNoteSection live-words preview.
export function LiveWordsBubble({ text, fullWidth = false }) {
  const maxChars = fullWidth ? WIDE_BUBBLE_MAX_CHARS : BUBBLE_MAX_CHARS;
  const box = fullWidth
    ? {
        display: "block",
        boxSizing: "border-box",
        width: "100%",
        padding: "8px 12px",
        borderRadius: 12,
        fontSize: 14,
        lineHeight: `${BUBBLE_LINE_PX}px`,
        wordBreak: "break-word",
      }
    : {
        display: "inline-flex",
        flexDirection: "column-reverse",
        overflow: "hidden",
        boxSizing: "border-box",
        height: BUBBLE_LINE_PX * 2 + 12,
        maxWidth: "15rem",
        padding: "6px 10px",
        borderRadius: 12,
        fontSize: 14,
        lineHeight: `${BUBBLE_LINE_PX}px`,
        verticalAlign: "middle",
        wordBreak: "break-word",
      };
  return (
    <span
      data-testid="dictation-live-words"
      data-focused-box-mic="true"
      aria-live="off"
      className="waves-dictation-card text-ui-body text-ink-secondary"
      style={box}
    >
      {fullWidth ? (
        <span style={{ display: "flex", flexDirection: "column-reverse", overflow: "hidden", maxHeight: BUBBLE_LINE_PX * 3 }}>
          <span>{bubbleText(text, maxChars)}</span>
        </span>
      ) : (
        <span>{bubbleText(text, maxChars)}</span>
      )}
    </span>
  );
}

// The one mic drawing every staff talk-to-text button shows.
export function MicGlyph({ size = 23 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
      <line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  );
}

function useEscapeAbandon(active, abandon) {
  useEffect(() => {
    if (!active) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      abandon();
    };
    // Window capture beats document capture (useModalFocus), so Escape cancels recording instead of closing a dialog.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, abandon]);
}

function findCompanionField(anchorEl) {
  let node = anchorEl?.parentElement || null;
  for (let depth = 0; depth < 4 && node && node !== document.body; depth += 1) {
    const field = node.querySelector('textarea, input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"])');
    if (field) return field;
    if (node.matches?.("form, [data-own-mic]")) break;
    node = node.parentElement;
  }
  return null;
}

function overlayHostFor(el) {
  const modal = el?.isConnected ? el.closest('[data-modal-panel], [role="dialog"], [aria-modal="true"]') : null;
  return modal || (typeof document !== "undefined" ? document.body : null);
}

function computeOverlayBox(anchorEl, field, barHeight, { area, clippers }) {
  const fieldRect = field.getBoundingClientRect();
  if (fieldRect.width < 100 || fieldRect.height < 24) return null;
  const micRect = anchorEl.getBoundingClientRect();
  const sameRow = micRect.width > 0 && Math.abs(micRect.top - fieldRect.top) < 80;
  const leftRaw = sameRow ? Math.min(fieldRect.left, micRect.left) : fieldRect.left;
  const rightRaw = sameRow ? Math.max(fieldRect.right, micRect.right) : fieldRect.right;
  const viewW = window.innerWidth;
  const viewport = window.visualViewport;
  const viewBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
  const width = Math.min(Math.max(200, viewW - 16), Math.max(200, rightRaw - leftRaw));
  const left = Math.max(8, Math.min(viewW - width - 8, leftRaw));
  const hasDraft = field.tagName === "TEXTAREA" && String(field.value || "").trim().length > 0 && fieldRect.height >= 80;
  const rawTop = hasDraft
    ? fieldRect.bottom - barHeight
    : fieldRect.top + (fieldRect.height - barHeight) / 2;
  const top = Math.max(8, Math.min(viewBottom - barHeight - 8, rawTop));
  // Over its box, the bar sits in the box's own area and scrolls with it. When the box is off screen, or something
  // would cover the bar or cut it off, it floats over the page so a recording can always be finished.
  const barBox = { top, left, width, height: barHeight };
  if (top === rawTop && fitsUncut(clippers, barBox) && !isCovered({ area, clippers }, barBox)) {
    return { style: { ...insideArea(area, { top, left }), width, margin: 0, zIndex: 3 }, docked: hasDraft, host: area, rides: true };
  }
  return { style: { top, left, width, zIndex: OVERLAY_Z }, docked: hasDraft, host: overlayHostFor(field), rides: false };
}

function useTalkOverlay(anchorRef, active, barHeight) {
  const [overlay, setOverlay] = useState(null);
  useLayoutEffect(() => {
    if (!active) {
      setOverlay(null);
      return undefined;
    }
    const field = findCompanionField(anchorRef.current);
    if (!field) return undefined;
    const spot = boxArea(field);
    let rides = false;
    const update = () => {
      const next = computeOverlayBox(anchorRef.current, field, barHeight, spot);
      rides = Boolean(next?.rides);
      setOverlay(next);
    };
    const rest = onScrollRest(update);
    const onScroll = () => (rides ? rest.moved() : update());
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      rest.stop();
      spot.release();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [anchorRef, active, barHeight]);
  return overlay;
}

function ActiveTalkBar({ spacerRef, size, overlay, barProps }) {
  const portalRef = useRef(null);
  const [nudge, setNudge] = useState({ host: null, x: 0, y: 0 });
  const measuredFor = useRef(null);
  useLayoutEffect(() => {
    const host = overlay?.host;
    if (!host || overlay.rides || host === document.body || !portalRef.current) return;
    const key = `${overlay.style.left},${overlay.style.top}`;
    if (measuredFor.current?.key === key && measuredFor.current.host === host) return;
    measuredFor.current = { key, host };
    const rect = portalRef.current.getBoundingClientRect();
    const dx = overlay.style.left - rect.left;
    const dy = overlay.style.top - rect.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    setNudge((n) => ({ host, x: (n.host === host ? n.x : 0) + dx, y: (n.host === host ? n.y : 0) + dy }));
  }, [overlay]);

  const talkBar = <DictationTalkBar {...barProps} docked={Boolean(overlay?.docked)} preserveFocus={Boolean(overlay)} />;
  if (!overlay?.host) {
    return <span ref={spacerRef} className="inline-flex min-w-0 flex-1">{talkBar}</span>;
  }
  const shift = nudge.host === overlay.host && !overlay.rides ? nudge : { x: 0, y: 0 };
  const style = { ...overlay.style, left: overlay.style.left + shift.x, top: overlay.style.top + shift.y };
  return (
    <>
      <span
        ref={spacerRef}
        aria-hidden="true"
        className="inline-block shrink-0"
        style={{ width: size, height: size, visibility: "hidden", pointerEvents: "none" }}
      />
      {createPortal(
        <div ref={portalRef} className={overlay.rides ? "absolute" : "fixed"} data-focused-box-mic="true" style={style}>
          {talkBar}
        </div>,
        overlay.host,
      )}
    </>
  );
}

function useDictationPendingSync(pending, onPendingChange) {
  useEffect(() => { onPendingChange?.(pending); return () => onPendingChange?.(false); }, [pending, onPendingChange]);
  const pendingId = useId();
  useEffect(() => { setDictationPending(pendingId, pending); return () => setDictationPending(pendingId, false); }, [pending, pendingId]);
}

// Calls `onDone` once per recording: the user tapped Check and its words have
// landed. A cancel, or a recording that ended by itself, leaves the words in
// the field for the user to read and send.
function useDone(onDone, landed, setLanded, phase) {
  const finishedRef = useRef(false);
  useEffect(() => {
    if (!landed || phase) return;
    setLanded(false);
    if (finishedRef.current) onDone?.();
    finishedRef.current = false;
  }, [landed, phase, onDone, setLanded]);
  return finishedRef;
}

export default function DictationButton({
  onAppend,
  onDone,
  title = "Dictate",
  size = 44,
  disabled = false,
  uploadServiceId,
  dictationContext,
  clipHandler,
  onPendingChange,
  onActiveChange,
  resendWanted,
}) {
  const spacerRef = useRef(null);
  const finishRef = useRef(null);
  const [landed, setLanded] = useState(false);
  const append = (...args) => { onAppend?.(...args); setLanded(true); };
  const dict = useSpeechDictation(append, { uploadServiceId, clipHandler, dictationContext, resendWanted, micRef: finishRef });

  const phase = talkBarPhase(dict);
  const finishedRef = useDone(onDone, landed, setLanded, phase);
  const start = (event) => { finishedRef.current = false; dict.toggle(event); };
  const finish = (event) => { finishedRef.current = true; dict.toggle(event); };
  // Running in either mode; `onPendingChange` covers uploaded recordings only.
  const active = Boolean(phase);
  useEffect(() => { onActiveChange?.(active); return () => onActiveChange?.(false); }, [active, onActiveChange]);
  useDictationPendingSync(Boolean(dict.mode === "upload" && phase), onPendingChange);
  useEffect(() => { if (disabled && dict.listening) dict.cancel(); }, [disabled, dict.listening, dict.cancel]);

  const stopActive = (phase === "starting" || dict.mode === "speech") ? dict.cancel : dict.abandon;
  const cancelActive = useCallback(() => { finishedRef.current = false; stopActive(); }, [finishedRef, stopActive]);
  useEscapeAbandon(phase === "starting" || phase === "recording", cancelActive);

  const barSize = size >= 48 ? "default" : "slim";
  const overlay = useTalkOverlay(spacerRef, Boolean(dict.supported && phase), barSize === "default" ? FIELD_BAR_H : SLIM_BAR_H);

  if (!dict.supported) return null;
  if (phase) {
    return (
      <ActiveTalkBar
        spacerRef={spacerRef}
        size={size}
        overlay={overlay}
        barProps={{ phase, size: barSize, elapsedSeconds: dict.elapsedSeconds, audioLevel: dict.audioLevel, liveText: dict.liveText, onCancel: cancelActive, onFinish: finish, finishRef }}
      />
    );
  }
  const label = dictationButtonLabel({ starting: dict.starting, uploading: dict.uploading, listening: dict.listening, title });
  return (
    <button ref={spacerRef} type="button" onClick={start} disabled={disabled} title={label} aria-label={label} aria-pressed={false} className="ui-mic u-focus-ring" style={{ "--mic-size": `${size}px` }}>
      <MicGlyph size={Math.round(size * 0.52)} />
    </button>
  );
}
