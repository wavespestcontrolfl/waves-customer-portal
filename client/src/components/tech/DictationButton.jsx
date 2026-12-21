import { useEffect, useId } from "react";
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
 *   title           optional — accessible label / tooltip (default "Dictate")
 *   size            optional — button width and height in px (default 44; a mic inside a text box passes a smaller one)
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

export function MicLevelBars({ level = 0, dark = false }) {
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  const heights = [
    Math.round(4 + clamped * 10),
    Math.round(6 + clamped * 12),
    Math.round(4 + clamped * 9),
  ];
  const color = dark ? "bg-white" : "bg-zinc-900";
  return (
    <span className="inline-flex items-end gap-0.5 h-4" aria-hidden="true" data-testid="dictation-mic-level">
      {heights.map((h, i) => (
        <span key={i} className={`w-0.5 rounded-full transition-all duration-75 ${color}`} style={{ height: `${h}px` }} />
      ))}
    </span>
  );
}

export function StartingStatusPill({ onCancel }) {
  return (
    <span
      data-testid="dictation-starting-status"
      data-focused-box-mic="true"
      className="inline-flex items-center gap-1.5 rounded-full border border-zinc-300 bg-white px-2 py-0.5 text-xs text-zinc-700 shadow-sm"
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

export function RecordingStatusPill({ elapsedSeconds = 0, audioLevel = 0, onCancel }) {
  return (
    <span
      data-testid="dictation-recording-status"
      data-focused-box-mic="true"
      className="inline-flex items-center gap-1.5 rounded-full border border-zinc-300 bg-white px-2 py-0.5 text-xs font-mono tabular-nums text-zinc-800 shadow-sm"
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      <MicLevelBars level={audioLevel} />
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

export function DictationStatusPill({ starting, recording, elapsedSeconds = 0, audioLevel = 0, onCancel }) {
  if (recording && typeof onCancel === "function") {
    return <RecordingStatusPill elapsedSeconds={elapsedSeconds} audioLevel={audioLevel} onCancel={onCancel} />;
  }
  if (starting) return <StartingStatusPill onCancel={onCancel} />;
  return null;
}

// column-reverse pins the text to the bottom of the box, so when it runs past its max lines the oldest words scroll off the top.
export function LiveWordsBubble({ text, fullWidth = false }) {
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
      };
  return (
    <span
      data-testid="dictation-live-words"
      aria-live="off"
      className="border border-hairline bg-zinc-100 text-zinc-600"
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

export default function DictationButton({
  onAppend,
  title = "Dictate",
  size = 44,
  disabled = false,
  uploadServiceId,
  dictationContext,
  clipHandler,
  onPendingChange,
  resendWanted,
  pillPosition = "before",
}) {
  const { listening, recording, supported, toggle, cancel, abandon, mode, starting, uploading, liveText, audioLevel, elapsedSeconds } = useSpeechDictation(onAppend, { uploadServiceId, clipHandler, dictationContext, resendWanted });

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
      {liveText && <LiveWordsBubble text={liveText} />}
      <DictationStatusPill starting={starting} recording={recording} elapsedSeconds={elapsedSeconds} audioLevel={audioLevel} onCancel={abandon} />
    </>
  );
  const control = (
    <button
      type="button"
      onClick={toggle}
      disabled={disabled || uploading}
      aria-busy={starting || uploading || undefined}
      title={label}
      aria-label={label}
      aria-pressed={listening}
      className="ui-mic u-focus-ring"
      style={{ "--mic-size": `${size}px` }}
    >
      <MicGlyph size={Math.round(size * 0.52)} />
    </button>
  );

  return pillPosition === "after" ? <>{control}{extras}</> : <>{extras}{control}</>;
}
