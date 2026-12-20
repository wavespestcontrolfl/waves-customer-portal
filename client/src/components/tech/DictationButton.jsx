import { useEffect, useId } from "react";
import { Button } from "../ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { setDictationPending } from "../../hooks/dictationPending";
import { formatElapsed } from "../../hooks/useMicMeter";

/**
 * DictationButton — small mic that transcribes speech to text.
 *
 * Tap to start, tap to stop. Each transcript chunk is passed to
 * `onAppend(text)`; the caller decides how to merge it into the field value.
 * Mirrors the dictation pattern used on CommunicationsPageV2. Renders nothing
 * on browsers without SpeechRecognition support (e.g. Firefox) so field layout
 * stays clean — on those, techs can fall back to the phone keyboard mic.
 * With GATE_SERVER_DICTATION on, the mic records a clip and our server hears it
 * (words arrive after the tap that stops it, with "Transcribing" showing); off,
 * it is the browser's speech recognition. While a clip is recorded or
 * transcribed the button reports it to `useDictationPending()` so Send / Ask
 * buttons can wait for the words. With GATE_DICTATION_LIVE_WORDS on, the words
 * so far show in a small bubble beside the mic while the person talks (a
 * preview: at most two lines, newest words kept); it goes away when the final
 * words land.
 *
 * Props:
 *   onAppend(text)  required — called with each final transcript chunk
 *   palette         optional — { accent, muted, red, card } for theming
 *   title           optional — accessible label / tooltip (default "Dictate")
 *   size            optional — button diameter in px (default 30)
 *   dictationContext optional — { customerId, serviceId } of the record the field
 *                   belongs to; server dictation spells that customer's name
 *                   right (ids only, never words)
 *   uploadServiceId optional — the visit's id; where SpeechRecognition is
 *                   missing, the hook records a clip and sends it for server
 *                   transcription instead (GATE_TECH_DICTATION_UPLOAD)
 *   clipHandler     optional — async (blob, seconds): the mic always records and
 *                   hands the clip here (the caller sends it to its own
 *                   transcriber and appends the words), never the browser's
 *                   speech recognition
 *   onPendingChange optional — told true from the mic tap until a recorded
 *                   clip is taken and transcribed (the upload path only),
 *                   so the caller can hold a save until the words arrive
 *   resendWanted    optional — () => boolean, true while the field can still
 *                   take the words: a send that got no answer then asks to
 *                   send the same recording again (useSpeechDictation)
 */
export function dictationButtonLabel({ starting, uploading, listening, title = "Dictate" }) {
  if (uploading) return "Transcribing";
  if (starting && !listening) return "Starting microphone…";
  return listening ? "Stop dictation" : title;
}

// The compact inline bubble holds two lines of 14px text; the fullWidth anchored strip holds up to three lines.
const BUBBLE_MAX_CHARS = 160;
const WIDE_BUBBLE_MAX_CHARS = 320;
const BUBBLE_LINE_PX = 20;

function bubbleText(text, maxChars = BUBBLE_MAX_CHARS) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `…${clean.slice(clean.length - maxChars).replace(/^\S*\s/, "")}` : clean;
}

export function MicLevelBars({ level = 0, dark = false, migrated = false }) {
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  const heights = [
    Math.round(4 + clamped * 10),
    Math.round(6 + clamped * 12),
    Math.round(4 + clamped * 9),
  ];
  const color = dark ? "bg-white" : migrated ? "bg-zinc-900" : "bg-red-500";
  return (
    <span className="inline-flex items-end gap-0.5 h-4" aria-hidden="true" data-testid="dictation-mic-level">
      {heights.map((h, i) => (
        <span key={i} className={`w-0.5 rounded-full transition-all duration-75 ${color}`} style={{ height: `${h}px` }} />
      ))}
    </span>
  );
}

export function StartingStatusPill({ onCancel, migrated = false }) {
  return (
    <span
      data-testid="dictation-starting-status"
      data-focused-box-mic="true"
      className={
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs shadow-sm " +
        (migrated ? "border-zinc-300 bg-white text-zinc-700" : "border-sky-200 bg-white text-zinc-700")
      }
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse" aria-hidden="true" />
      <span>Starting…</span>
      {typeof onCancel === "function" ? (
        <button
          type="button"
          data-focused-box-mic="true"
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onCancel}
          aria-label="Cancel dictation"
          title="Cancel dictation (Esc)"
          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

export function RecordingStatusPill({ elapsedSeconds = 0, audioLevel = 0, onCancel, migrated = false }) {
  return (
    <span
      data-testid="dictation-recording-status"
      data-focused-box-mic="true"
      className={
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-mono tabular-nums shadow-sm " +
        (migrated ? "border-zinc-300 bg-white text-zinc-800" : "border-red-200 bg-white text-zinc-800")
      }
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      <MicLevelBars level={audioLevel} migrated={migrated} />
      <span>{formatElapsed(elapsedSeconds)}</span>
      {typeof onCancel === "function" ? (
        <button
          type="button"
          data-focused-box-mic="true"
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onCancel}
          aria-label="Cancel dictation"
          title="Cancel dictation (Esc)"
          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

export function DictationStatusPill({ starting, recording, elapsedSeconds = 0, audioLevel = 0, onCancel, migrated = false }) {
  if (recording && typeof onCancel === "function") {
    return <RecordingStatusPill elapsedSeconds={elapsedSeconds} audioLevel={audioLevel} onCancel={onCancel} migrated={migrated} />;
  }
  if (starting) return <StartingStatusPill onCancel={onCancel} migrated={migrated} />;
  return null;
}

// column-reverse pins the text to the bottom of the box, so when it runs past its max lines the oldest words scroll off the top.
export function LiveWordsBubble({ text, migrated, palette, fullWidth = false }) {
  const { muted = "#94a3b8" } = palette || {};
  const maxChars = fullWidth ? WIDE_BUBBLE_MAX_CHARS : BUBBLE_MAX_CHARS;
  const box = fullWidth
    ? {
        display: "block",
        boxSizing: "border-box",
        width: "100%",
        padding: "6px 10px",
        borderRadius: 4,
        fontSize: 14,
        lineHeight: `${BUBBLE_LINE_PX}px`,
        wordBreak: "break-word",
        ...(migrated ? {} : { color: muted, border: `1px solid ${muted}55` }),
      }
    : {
        display: "inline-flex",
        flexDirection: "column-reverse",
        overflow: "hidden",
        boxSizing: "border-box",
        height: BUBBLE_LINE_PX * 2 + 8,
        maxWidth: "14rem",
        padding: "4px 8px",
        borderRadius: 4,
        fontSize: 14,
        lineHeight: `${BUBBLE_LINE_PX}px`,
        verticalAlign: "middle",
        wordBreak: "break-word",
        ...(migrated ? {} : { color: muted, border: `1px solid ${muted}55` }),
      };
  return (
    <span
      data-testid="dictation-live-words"
      aria-live="off"
      className={migrated ? "border border-hairline bg-zinc-100 text-zinc-600" : undefined}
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

function legacyMicStyle({ size, listening, palette }) {
  const {
    accent = "#0ea5e9",
    muted = "#94a3b8",
    red = "#ef4444",
    card = "#ffffff",
  } = palette || {};
  return {
    width: size,
    height: size,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "50%",
    border: `1px solid ${listening ? red : muted}`,
    background: listening ? red : card,
    color: listening ? "#fff" : accent,
    cursor: "pointer",
    padding: 0,
    boxShadow: listening ? `0 0 0 4px ${red}33` : "none",
    transition: "background 0.15s, box-shadow 0.15s",
    flex: "0 0 auto",
  };
}

function micButtonProps({ migrated, listening, size, palette }) {
  if (!migrated) return { Control: "button", pressed: listening, style: legacyMicStyle({ size, listening, palette }) };
  // Only a pressed state turns a yellow button into a quiet choice, so it is left off until recording starts.
  return { Control: Button, pressed: listening || undefined, className: "min-w-11 !p-0" };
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

export default function DictationButton({
  onAppend,
  palette,
  title = "Dictate",
  size = 30,
  presentation = "legacy",
  disabled = false,
  uploadServiceId,
  dictationContext,
  clipHandler,
  onPendingChange,
  resendWanted,
  pillPosition = "before",
}) {
  const migrated = presentation === "admin";
  const { listening, recording, supported, toggle, cancel, abandon, mode, starting, uploading, liveText, audioLevel, elapsedSeconds } = useSpeechDictation(onAppend, { uploadServiceId, clipHandler, dictationContext, resendWanted });
  const btnProps = micButtonProps({ migrated, listening, size, palette });
  const Control = btnProps.Control;

  const pending = mode === "upload" && (starting || listening || uploading);
  useEffect(() => {
    onPendingChange?.(pending);
    return () => onPendingChange?.(false);
  }, [pending, onPendingChange]);
  const pendingId = useId();
  useEffect(() => {
    setDictationPending(pendingId, pending);
    return () => setDictationPending(pendingId, false);
  }, [pending, pendingId]);

  useEffect(() => {
    if (disabled && listening) cancel();
  }, [disabled, listening, cancel]);

  useEscapeAbandon(Boolean(recording || starting), abandon);

  if (!supported) return null;

  const label = dictationButtonLabel({ starting, uploading, listening, title });
  const extras = (
    <>
      {liveText && <LiveWordsBubble text={liveText} migrated={migrated} palette={palette} />}
      <DictationStatusPill starting={starting} recording={recording} elapsedSeconds={elapsedSeconds} audioLevel={audioLevel} onCancel={abandon} migrated={migrated} />
    </>
  );
  const control = (
    <Control
      type="button"
      onClick={toggle}
      disabled={disabled || uploading}
      aria-busy={starting || uploading || undefined}
      title={label}
      aria-label={label}
      aria-pressed={btnProps.pressed}
      className={btnProps.className}
      style={btnProps.style}
    >
      <svg
        width={Math.round(size * 0.52)}
        height={Math.round(size * 0.52)}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="9" y="2" width="6" height="12" rx="3" />
        <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
        <line x1="12" y1="19" x2="12" y2="22" />
      </svg>
    </Control>
  );

  return pillPosition === "after" ? <>{control}{extras}</> : <>{extras}{control}</>;
}
