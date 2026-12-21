// admin-ui-standard: v1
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

export function MicLevelBars({ level = 0 }) {
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  const heights = [
    Math.round(4 + clamped * 10),
    Math.round(6 + clamped * 12),
    Math.round(4 + clamped * 9),
  ];
  return (
    <span className="inline-flex items-end gap-0.5 h-4" aria-hidden="true" data-testid="dictation-mic-level">
      {heights.map((h, i) => (
        <span key={i} className="w-0.5 rounded-full bg-current transition-all duration-75" style={{ height: `${h}px` }} />
      ))}
    </span>
  );
}

export function StartingStatusPill({ onCancel }) {
  return (
    <span
      data-testid="dictation-starting-status"
      data-focused-box-mic="true"
      className="waves-dictation-pill inline-flex min-h-[36px] items-center gap-2 px-2.5 py-1 text-ui-body"
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      <span className="waves-dictation-dot h-2.5 w-2.5 shrink-0 rounded-full" aria-hidden="true" />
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
          className="waves-dictation-cancel inline-flex min-h-[36px] min-w-[36px] -my-1 -mr-1.5 items-center justify-center text-ui-body font-semibold"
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
      className="waves-dictation-pill waves-dictation-pill--recording u-nums inline-flex min-h-[36px] items-center gap-2 px-2.5 py-1 text-ui-body font-semibold"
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
          className="waves-dictation-cancel inline-flex min-h-[36px] min-w-[36px] -my-1 -mr-1.5 items-center justify-center text-ui-body font-semibold"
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
