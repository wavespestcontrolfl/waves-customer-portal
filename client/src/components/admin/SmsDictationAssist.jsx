import React, { useCallback, useEffect, useState } from "react";
import { Button } from "../ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";

/** Pure cursor-aware text splice preserving surrounding spaces and blank lines. */
export function spliceComposerText(base, start, end, snippet) {
  const text = String(base || "");
  const insStart = typeof start === "number" && start <= text.length ? start : text.length;
  const insEnd = typeof end === "number" && end <= text.length ? end : insStart;
  const before = text.slice(0, insStart);
  const after = text.slice(insEnd);
  const lead = before.length > 0 && !/[\s\n]$/.test(before) && !snippet.startsWith("\n") ? " " : "";
  const trail = after.length > 0 && !/^[\s\n.,!?;:]/.test(after) && !snippet.endsWith("\n") ? " " : "";
  return `${before}${lead}${snippet}${trail}${after}`;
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

function mergeMoneyWarnings(prev, incoming) {
  const changes = [...(prev?.changes || []), ...(incoming?.changes || [])];
  const ambiguous = [...(prev?.ambiguous || []), ...(incoming?.ambiguous || [])];
  return changes.length || ambiguous.length ? { changes, ambiguous } : null;
}

/** Encapsulates SMS dictation, cursor insertion, paragraph breaks, Undo, money warnings, and "send now". */
export function useSmsComposerDictation({ selectedCustomerId, toNumber, msgBody, smsComposerRef, setMsgBody, disabled = false }) {
  const [undo, setUndo] = useState(null);
  const [money, setMoney] = useState(null);
  const [voiceSendConfirm, setVoiceSendConfirm] = useState(false);

  const insertAtCursor = useCallback((snippet, { rawSnippet = null, preserveUndo = false, moveCaret = false } = {}) => {
    if (!snippet) return;
    const el = smsComposerRef.current;
    const start = typeof el?.selectionStart === "number" ? el.selectionStart : null;
    const end = typeof el?.selectionEnd === "number" ? el.selectionEnd : start;
    let nextCaret = null;
    setMsgBody((prev) => {
      const base = String(prev || "");
      const insStart = typeof start === "number" && start <= base.length ? start : base.length;
      if (moveCaret) nextCaret = insStart + snippet.length;
      if (preserveUndo) {
        setUndo({ prevBody: base, rawBody: rawSnippet ? spliceComposerText(base, start, end, rawSnippet) : null });
      }
      return spliceComposerText(base, start, end, snippet);
    });
    if (moveCaret) restoreCaret(el, nextCaret);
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
    setVoiceSendConfirm(false);
  }, [selectedCustomerId, toNumber]);

  // Clear stale Undo/money/confirm state after a successful send empties the composer.
  useEffect(() => {
    if (!String(msgBody || "").trim()) {
      setUndo(null);
      setMoney(null);
      setVoiceSendConfirm(false);
    }
  }, [msgBody]);

  const dictation = useSpeechDictation((text, meta) => {
    if (text) insertAtCursor(text, { rawSnippet: meta?.rawText || null, preserveUndo: true });
    const merged = mergeMoneyWarnings(money, meta?.money);
    setMoney(merged);
    setVoiceSendConfirm(Boolean(meta?.commands?.sendNow && !merged));
  }, { dictationContext: { customerId: selectedCustomerId, phone: toNumber, channel: "sms" } });

  return {
    dictation,
    undo,
    money,
    voiceSendConfirm,
    insertParagraphBreak,
    breakDisabled: Boolean(disabled),
    clearTransient,
    dismissMoney: () => setMoney(null),
    applyMoneyChange: (c) => {
      setMsgBody((prev) => String(prev || "").replace(c.from, c.to));
      setMoney((prev) => {
        if (!prev) return null;
        const idx = (prev.changes || []).indexOf(c);
        const nextChanges = idx >= 0 ? prev.changes.filter((_, i) => i !== idx) : (prev.changes || []);
        const nextAmb = prev.ambiguous || [];
        return nextChanges.length || nextAmb.length ? { changes: nextChanges, ambiguous: nextAmb } : null;
      });
    },
    cancelVoiceSend: () => setVoiceSendConfirm(false),
    useRaw: () => {
      if (undo?.rawBody) setMsgBody(undo.rawBody);
      setUndo(null);
    },
    undoLast: () => {
      if (undo) setMsgBody(undo.prevBody);
      setUndo(null);
      setVoiceSendConfirm(false);
    },
  };
}

function MoneyWarningBanner({ money, busy, onDismiss, onApply }) {
  const changes = money?.changes || [];
  const ambiguous = money?.ambiguous || [];
  if (!changes.length && !ambiguous.length) return null;
  return (
    <div
      className="mt-2 px-3 py-2 bg-amber-50 border border-amber-300 rounded-sm text-ui-label text-amber-950"
      data-testid="dictation-money-warning"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">Check dictated dollar amount before sending</span>
        <button type="button" className="text-12 underline text-amber-900" disabled={busy} onClick={onDismiss}>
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

/** Spoken-money warning, 1-tap voice "send now" confirm bar, and Undo/Raw links for SMS dictation. */
export default function SmsDictationAssist({ dict, msgBody, nameCheck, busyFlags, sendTiming = "now", onConfirmVoiceSend }) {
  const busy = Array.isArray(busyFlags) ? busyFlags.some(Boolean) : Boolean(busyFlags);
  const { money, undo, voiceSendConfirm, dismissMoney, applyMoneyChange, cancelVoiceSend, useRaw, undoLast } = dict;
  const showSendConfirm = Boolean(voiceSendConfirm && sendTiming === "now" && String(msgBody || "").trim() && !nameCheck?.fix);

  return (
    <>
      <MoneyWarningBanner money={money} busy={busy} onDismiss={dismissMoney} onApply={applyMoneyChange} />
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
            <button type="button" className="underline hover:text-zinc-900 disabled:opacity-50" disabled={busy} onClick={useRaw}>
              Use raw text
            </button>
          )}
          <button type="button" className="underline hover:text-zinc-900 disabled:opacity-50" disabled={busy} onClick={undoLast}>
            Undo dictation
          </button>
        </div>
      )}
    </>
  );
}
