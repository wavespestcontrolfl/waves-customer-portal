import React, { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, MicOff } from "lucide-react";
import { Button } from "../ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { DictationStatusPill, dictationButtonLabel, LiveWordsBubble } from "../tech/DictationButton";

function spliceComposerWithCaret(base, start, end, snippet) {
  const text = String(base || "");
  const insStart = typeof start === "number" && start <= text.length ? start : text.length;
  const insEnd = typeof end === "number" && end <= text.length ? end : insStart;
  const before = text.slice(0, insStart);
  const after = text.slice(insEnd);
  const lead = before.length > 0 && !/[\s\n]$/.test(before) && !snippet.startsWith("\n") ? " " : "";
  const trail = after.length > 0 && !/^[\s\n.,!?;:]/.test(after) && !snippet.endsWith("\n") ? " " : "";
  return {
    text: `${before}${lead}${snippet}${trail}${after}`,
    caret: insStart + lead.length + snippet.length,
  };
}

/** Pure cursor-aware text splice preserving surrounding spaces and blank lines. */
export function spliceComposerText(base, start, end, snippet) {
  return spliceComposerWithCaret(base, start, end, snippet).text;
}

function restoreCaret(el, nextCaret) {
  if (!el) return;
  el.focus();
  const raf = typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
    ? window.requestAnimationFrame
    : (fn) => setTimeout(fn, 0);
  raf(() => {
    if (nextCaret != null && typeof el.setSelectionRange === "function") el.setSelectionRange(nextCaret, nextCaret);
  });
}

export function mergeMoneyWarnings(prev, incoming) {
  const changes = [...(prev?.changes || []), ...(incoming?.changes || [])];
  const ambiguous = [...(prev?.ambiguous || []), ...(incoming?.ambiguous || [])];
  return changes.length || ambiguous.length ? { changes, ambiguous } : null;
}

export function mergeSuggestions(prev, incoming) {
  const list = [...(prev || []), ...(Array.isArray(incoming) ? incoming : [])];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item?.found || seen.has(item.found)) continue;
    seen.add(item.found);
    out.push(item);
    if (out.length >= 4) break;
  }
  return out;
}

export function dropMoneyChange(prev, item) {
  if (!prev) return null;
  const idx = (prev.changes || []).indexOf(item);
  const changes = idx >= 0 ? prev.changes.filter((_, i) => i !== idx) : (prev.changes || []);
  const ambiguous = prev.ambiguous || [];
  return changes.length || ambiguous.length ? { changes, ambiguous } : null;
}

export function replaceSuggestionWord(text, found, replacement) {
  const escaped = String(found).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<!\\w)${escaped}(?!\\w)`);
  return re.test(text) ? text.replace(re, replacement) : text.replace(found, replacement);
}

/** Encapsulates SMS dictation, cursor insertion, paragraph breaks, Undo, money warnings, tap-to-fix chips, and "send now". */
export function useSmsComposerDictation({ selectedCustomerId, toNumber, msgBody, smsComposerRef, setMsgBody, disabled = false }) {
  const [undo, setUndo] = useState(null);
  const [money, setMoney] = useState(null);
  const [suggestions, setSuggestions] = useState([]);
  const [voiceSendConfirm, setVoiceSendConfirm] = useState(false);
  const msgBodyRef = useRef(msgBody);
  msgBodyRef.current = msgBody;

  const insertAtCursor = useCallback((snippet, options) => {
    if (!snippet) return;
    const opts = options || {};
    const el = smsComposerRef.current;
    const start = el ? el.selectionStart : null;
    const end = el ? el.selectionEnd : start;
    const base = el ? el.value : String(msgBodyRef.current || "");
    const { text: nextBody, caret } = spliceComposerWithCaret(base, start, end, snippet);
    msgBodyRef.current = nextBody;
    if (opts.preserveUndo) {
      setUndo({ prevBody: base, rawBody: opts.rawSnippet ? spliceComposerText(base, start, end, opts.rawSnippet) : null });
    }
    setMsgBody(nextBody);
    if (opts.moveCaret) restoreCaret(el, caret);
  }, [setMsgBody, smsComposerRef]);

  const insertParagraphBreak = useCallback(() => {
    if (disabled) return;
    setVoiceSendConfirm(false);
    insertAtCursor("\n\n", { moveCaret: true });
  }, [disabled, insertAtCursor]);

  const clearTransient = useCallback(() => {
    setUndo(null);
    setVoiceSendConfirm(false);
  }, []);

  useEffect(() => {
    setUndo(null);
    setMoney(null);
    setSuggestions([]);
    setVoiceSendConfirm(false);
  }, [selectedCustomerId, toNumber]);

  // Clear stale Undo/money/confirm state after a successful send empties the composer.
  useEffect(() => {
    if (!String(msgBody || "").trim()) {
      setUndo(null);
      setMoney(null);
      setSuggestions([]);
      setVoiceSendConfirm(false);
    }
  }, [msgBody]);

  const dictation = useSpeechDictation((text, meta) => {
    if (text) insertAtCursor(text, { rawSnippet: meta?.rawText || null, preserveUndo: true });
    const merged = mergeMoneyWarnings(money, meta?.money);
    setMoney(merged);
    if (meta?.suggestions?.length) setSuggestions((prev) => mergeSuggestions(prev, meta.suggestions));
    setVoiceSendConfirm(Boolean(meta?.commands?.sendNow && !merged));
  }, { dictationContext: { customerId: selectedCustomerId, phone: toNumber, channel: "sms" } });

  return {
    dictation,
    undo,
    money,
    suggestions,
    voiceSendConfirm,
    insertParagraphBreak,
    breakDisabled: Boolean(disabled),
    clearTransient,
    dismissMoney: () => setMoney(null),
    applyMoneyChange: (c) => {
      setMsgBody((prev) => String(prev || "").replace(c.from, c.to));
      setMoney((prev) => dropMoneyChange(prev, c));
    },
    applySuggestion: (item, option) => {
      setMsgBody((prev) => replaceSuggestionWord(String(prev || ""), item.found, option));
      setSuggestions((prev) => prev.filter((s) => s.found !== item.found));
    },
    dismissSuggestion: (found) => setSuggestions((prev) => prev.filter((s) => s.found !== found)),
    cancelVoiceSend: () => setVoiceSendConfirm(false),
    useRaw: () => { if (undo?.rawBody) setMsgBody(undo.rawBody); setUndo(null); },
    undoLast: () => { if (undo) setMsgBody(undo.prevBody); setUndo(null); setVoiceSendConfirm(false); },
  };
}

export function MoneyWarningBanner({ money, busy, onDismiss, onApply, testId = "dictation-money-warning", heading = "Check dictated dollar amount before sending" }) {
  const changes = money?.changes || [];
  const ambiguous = money?.ambiguous || [];
  if (!changes.length && !ambiguous.length) return null;
  return (
    <div
      className="mt-2 px-3 py-2 bg-amber-50 border border-amber-300 rounded-sm text-ui-label text-amber-950"
      data-testid={testId}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{heading}</span>
        <button type="button" className="appearance-none border-0 bg-transparent p-0 cursor-pointer text-12 underline text-amber-900" disabled={busy} onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      {changes.map((c, idx) => (
        <div key={`chg-${idx}`} className="mt-1 flex items-center justify-between gap-2">
          <span>
            Heard &ldquo;{c.from}&rdquo; &rarr; <strong>{c.to}</strong>
          </span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => onApply(c)}>
            Use {c.to}
          </Button>
        </div>
      ))}
      {ambiguous.map((a, idx) => (
        <div key={`amb-${idx}`} className="mt-1">
          Heard &ldquo;{a.heard}&rdquo; — confirm whether you meant {a.candidates.join(" or ")}.
        </div>
      ))}
    </div>
  );
}

export function SuggestionChips({ suggestions, busy, onApply, onDismiss, testId = "dictation-suggestion-chips" }) {
  if (!Array.isArray(suggestions) || !suggestions.length) return null;
  return (
    <div className="mt-2 flex flex-col gap-1.5" data-testid={testId}>
      {suggestions.map((item) => (
        <div
          key={item.found}
          className="flex flex-wrap items-center gap-1.5 px-2.5 py-1.5 bg-zinc-50 border border-zinc-200 rounded-sm text-12 text-zinc-800"
        >
          <span className="text-ink-secondary">Fix &ldquo;{item.found}&rdquo;:</span>
          {item.options.map((opt) => (
            <button
              key={opt}
              type="button"
              disabled={busy}
              onClick={() => onApply(item, opt)}
              className="px-2 py-0.5 rounded-sm bg-white border border-zinc-300 font-medium text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
            >
              {opt}
            </button>
          ))}
          <button
            type="button"
            disabled={busy}
            onClick={() => onDismiss(item.found)}
            className="ml-auto appearance-none border-0 bg-transparent p-0 cursor-pointer text-12 underline text-ink-tertiary hover:text-zinc-900 disabled:opacity-50"
          >
            Keep
          </button>
        </div>
      ))}
    </div>
  );
}

function useSmsEscapeAbandon(active, abandon) {
  useEffect(() => {
    if (!active || typeof abandon !== "function") return undefined;
    const onKeyDown = (event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      abandon();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, abandon]);
}

export function SmsMicButton({ dictation, listening, disabled, onClick }) {
  const starting = Boolean(dictation?.starting);
  const uploading = Boolean(dictation?.uploading);
  const label = dictationButtonLabel({ starting, uploading, listening, title: "Start voice dictation" });
  const busyIcon = starting || uploading;
  return (
    <Button
      variant={listening ? "danger" : "secondary"}
      onClick={onClick}
      disabled={disabled || uploading}
      aria-busy={busyIcon || undefined}
      aria-label={label}
      title={label}
      className={`sms-writing-tool ui-icon-action${listening || starting ? " animate-pulse" : ""}`}
    >
      {busyIcon ? <Loader2 size={16} strokeWidth={2.2} className="animate-spin" /> : listening ? <MicOff size={16} strokeWidth={2.2} /> : <Mic size={16} strokeWidth={2.2} />}
    </Button>
  );
}

const SMS_CAPTURE_BAR = {
  starting: { testId: "sms-dictation-starting-bar", text: "Starting microphone… tap × or Esc to cancel" },
  recording: { testId: "sms-dictation-recording-bar", text: "Recording… tap mic to finish or Esc to cancel" },
};

function SmsLivePreviewBar({ dictation }) {
  const state = dictation?.recording ? "recording" : dictation?.starting ? "starting" : null;
  const bar = state ? SMS_CAPTURE_BAR[state] : null;
  const liveText = String(dictation?.liveText || "");
  useSmsEscapeAbandon(Boolean(bar), dictation?.abandon);
  return (
    <>
      {bar && (
        <div className="mt-2 flex items-center gap-2" data-testid={bar.testId}>
          <DictationStatusPill
            starting={state === "starting"}
            recording={state === "recording"}
            elapsedSeconds={dictation.elapsedSeconds}
            audioLevel={dictation.audioLevel}
            onCancel={dictation.abandon}
            migrated
          />
          <span className="text-12 text-ink-secondary">{bar.text}</span>
        </div>
      )}
      {liveText && (
        <div className="mt-2" data-testid="sms-dictation-live-strip">
          <LiveWordsBubble text={liveText} migrated fullWidth />
        </div>
      )}
    </>
  );
}

/** Spoken-money warning, live preview strip, recording status, tap-to-fix chips, 1-tap voice "send now" confirm bar, and Undo/Raw links for SMS dictation. */
export default function SmsDictationAssist({ dict, msgBody, nameCheck, busyFlags, sendTiming = "now", onConfirmVoiceSend }) {
  const busy = Array.isArray(busyFlags) ? busyFlags.some(Boolean) : Boolean(busyFlags);
  const { dictation, money, suggestions, undo, voiceSendConfirm, dismissMoney, applyMoneyChange, applySuggestion, dismissSuggestion, cancelVoiceSend, useRaw, undoLast } = dict;
  const showSendConfirm = Boolean(voiceSendConfirm && sendTiming === "now" && String(msgBody || "").trim() && !nameCheck?.fix);

  return (
    <>
      <SmsLivePreviewBar dictation={dictation} />
      <MoneyWarningBanner money={money} busy={busy} onDismiss={dismissMoney} onApply={applyMoneyChange} />
      <SuggestionChips suggestions={suggestions} busy={busy} onApply={applySuggestion} onDismiss={dismissSuggestion} />
      {showSendConfirm && (
        <div
          className="mt-2 px-3 py-2 bg-zinc-900 text-white rounded-sm flex items-center justify-between gap-2"
          data-testid="voice-send-confirm"
        >
          <span className="text-ui-label font-medium">Voice command: ready to send?</span>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={cancelVoiceSend}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => {
                cancelVoiceSend();
                onConfirmVoiceSend();
              }}
            >
              Send Now
            </Button>
          </div>
        </div>
      )}
      {undo && (
        <div className="mt-2 flex items-center gap-2 text-12 text-ink-secondary" data-testid="dictation-undo-bar">
          {undo.rawBody && (
            <button type="button" className="appearance-none border-0 bg-transparent p-0 cursor-pointer underline hover:text-zinc-900 disabled:opacity-50" disabled={busy} onClick={useRaw}>
              Use raw text
            </button>
          )}
          <button type="button" className="appearance-none border-0 bg-transparent p-0 cursor-pointer underline hover:text-zinc-900 disabled:opacity-50" disabled={busy} onClick={undoLast}>
            Undo dictation
          </button>
        </div>
      )}
    </>
  );
}
