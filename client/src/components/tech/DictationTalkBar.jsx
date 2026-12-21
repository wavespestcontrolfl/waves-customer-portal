// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { formatElapsed } from "../../hooks/useMicMeter";

const WAVE_BARS = 64;
const WAVE_POLL_MS = 100;
const STATIC_WAVE = Array.from(
  { length: WAVE_BARS },
  (_, i) => 22 + Math.round(68 * Math.abs(Math.sin(i * 0.72)) * (0.45 + 0.55 * Math.abs(Math.sin(i * 0.21 + 1)))),
);

function prefersReducedMotion() {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

/** Resolves the active talk-bar phase from dictation hook flags, or null at rest. */
export function talkBarPhase({ starting, recording, listening, uploading, busy } = {}) {
  if (uploading || busy) return "uploading";
  if (recording || listening) return "recording";
  if (starting) return "starting";
  return null;
}

function useWaveHistory(active, audioLevel) {
  const [samples, setSamples] = useState(() => Array(WAVE_BARS).fill(0));
  const [reduced, setReduced] = useState(prefersReducedMotion);
  const levelRef = useRef(0);
  levelRef.current = Math.max(0, Math.min(1, Number(audioLevel) || 0));

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(Boolean(mq.matches));
    sync();
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, []);

  useEffect(() => {
    if (!active) {
      setSamples(Array(WAVE_BARS).fill(0));
      return undefined;
    }
    if (reduced) return undefined;
    const push = () => setSamples((prev) => [...prev.slice(1), levelRef.current]);
    push();
    const id = setInterval(push, WAVE_POLL_MS);
    return () => clearInterval(id);
  }, [active, reduced]);

  if (reduced) return { heights: STATIC_WAVE, reduced: true };
  return { heights: samples.map((lvl) => Math.round(16 + lvl * 80)), reduced: false };
}

export function CancelGlyph({ size = 22 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="6" y1="6" x2="18" y2="18" />
      <line x1="18" y1="6" x2="6" y2="18" />
    </svg>
  );
}

export function CheckGlyph({ size = 22 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="5 12.5 10 17.5 19 7" />
    </svg>
  );
}

function cleanLiveLine(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > 160 ? `…${clean.slice(clean.length - 160).replace(/^\S*\s/, "")}` : clean;
}

function focusGuardProps(preserveFocus) {
  if (!preserveFocus) return {};
  const prevent = (e) => e.preventDefault();
  return { "data-focused-box-mic": "true", onPointerDown: prevent, onMouseDown: prevent };
}

function CancelButton({ onCancel, iconSize, focusProps }) {
  if (typeof onCancel !== "function") return null;
  return (
    <button
      type="button"
      className="ui-talk-bar__cancel u-focus-ring"
      aria-label="Cancel dictation"
      title="Cancel dictation (Esc)"
      onClick={onCancel}
      {...focusProps}
    >
      <CancelGlyph size={iconSize} />
    </button>
  );
}

function StatusTalkBar({ testId, barClasses, style, focusProps, text, onCancel, iconSize }) {
  return (
    <div aria-live="polite" data-testid={testId} className={barClasses} style={style} {...focusProps}>
      <CancelButton onCancel={onCancel} iconSize={iconSize} focusProps={focusProps} />
      <div className="ui-talk-bar__busy">
        <span className="ui-talk-bar__spin" aria-hidden="true" />
        <span>{text}</span>
      </div>
    </div>
  );
}

function RecordingTalkBar({ testId, barClasses, style, focusProps, heights, reduced, liveLine, elapsedSeconds, onCancel, onFinish, finishRef, iconSize }) {
  return (
    <div data-testid={testId} className={barClasses} style={style} {...focusProps}>
      <CancelButton onCancel={onCancel} iconSize={iconSize} focusProps={focusProps} />
      <div className="ui-talk-bar__center">
        <span className="ui-talk-bar__wave" aria-hidden="true" data-testid="dictation-mic-level" data-reduced-motion={reduced ? "true" : undefined}>
          {heights.map((pct, i) => (
            <i key={i} className="ui-talk-bar__bar" style={{ height: `${pct}%` }} />
          ))}
        </span>
        {liveLine && (
          <span className="ui-talk-bar__live" data-testid="dictation-live-words" aria-live="off">
            {liveLine}
          </span>
        )}
      </div>
      <span className="ui-talk-bar__time" data-testid="dictation-timer">
        {formatElapsed(elapsedSeconds)}
      </span>
      {typeof onFinish === "function" && (
        <button
          ref={finishRef}
          type="button"
          className="ui-talk-bar__finish u-focus-ring"
          aria-label="Finish dictation"
          title="Finish dictation"
          onClick={onFinish}
          {...focusProps}
        >
          <CheckGlyph size={iconSize} />
        </button>
      )}
    </div>
  );
}

function barClassesFor(size, docked, className) {
  return ["ui-talk-bar", size === "slim" ? "ui-talk-bar--slim" : "", docked ? "ui-talk-bar--docked" : "", className].filter(Boolean).join(" ");
}

/**
 * Shared Claude-style Waves dictation talk bar used across all 4 staff mic surfaces:
 * SMS composer, Fast Complete visit notes, FocusedBoxMic, and ask bars (DictationButton).
 * The yellow Check only finishes recording so words land in the box; it never sends or asks.
 */
export default function DictationTalkBar(props) {
  const phase = props.phase ?? talkBarPhase(props);
  const { heights, reduced } = useWaveHistory(phase === "recording", props.audioLevel);
  if (!phase) return null;

  const focusProps = focusGuardProps(props.preserveFocus);
  const barClasses = barClassesFor(props.size, props.docked, props.className);
  const iconSize = props.size === "slim" ? 20 : 22;

  if (phase === "uploading") {
    return (
      <StatusTalkBar
        testId={props.testId || "dictation-uploading-status"}
        barClasses={barClasses}
        style={props.style}
        focusProps={focusProps}
        text={props.busyText || "Writing your words…"}
        iconSize={iconSize}
      />
    );
  }
  if (phase === "starting") {
    return (
      <StatusTalkBar
        testId={props.testId || "dictation-starting-status"}
        barClasses={barClasses}
        style={props.style}
        focusProps={focusProps}
        text={props.startingText || "Starting…"}
        onCancel={props.onCancel}
        iconSize={iconSize}
      />
    );
  }
  return (
    <RecordingTalkBar
      testId={props.testId || "dictation-recording-status"}
      barClasses={barClasses}
      style={props.style}
      focusProps={focusProps}
      heights={heights}
      reduced={reduced}
      liveLine={cleanLiveLine(props.liveText)}
      elapsedSeconds={props.elapsedSeconds || 0}
      onCancel={props.onCancel}
      onFinish={props.onFinish}
      finishRef={props.finishRef}
      iconSize={iconSize}
    />
  );
}
