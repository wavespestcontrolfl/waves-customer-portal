import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { tidyDictationText } from "../../hooks/serverDictation";
import { readToken } from "../../hooks/useServerDictationMode";
import { LiveWordsBubble, RecordingStatusPill } from "../tech/DictationButton";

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

function useSmsTidy({ undo, setUndo, selectedCustomerId, toNumber, msgBodyRef, setMsgBody }) {
  const [tidying, setTidying] = useState(false);
  const reqIdRef = useRef(0);
  useEffect(() => { reqIdRef.current += 1; setTidying(false); }, [selectedCustomerId, toNumber]);
  const tidyLast = useCallback(async () => {
    if (!undo || undo.tidied || tidying || !undo.snippet) return;
    const reqId = reqIdRef.current + 1;
    reqIdRef.current = reqId;
    const targetUndo = undo;
    setTidying(true);
    try {
      const res = await tidyDictationText(
        targetUndo.snippet,
        { customerId: selectedCustomerId, phone: toNumber, channel: "sms" },
        readToken(),
      );
      if (reqIdRef.current !== reqId || !res?.text || String(msgBodyRef.current || "") !== targetUndo.afterBody) return;
      const changed = res.text !== targetUndo.snippet;
      const { text: nextBody } = changed
        ? spliceComposerWithCaret(targetUndo.prevBody, targetUndo.start, targetUndo.end, res.text)
        : { text: targetUndo.afterBody };
      if (changed) {
        msgBodyRef.current = nextBody;
        setMsgBody(nextBody);
      }
      setUndo({
        ...targetUndo,
        afterBody: nextBody,
        rawBody: changed ? targetUndo.afterBody : targetUndo.rawBody,
        snippet: res.text,
        tidied: true,
      });
    } finally {
      if (reqIdRef.current === reqId) setTidying(false);
    }
  }, [msgBodyRef, selectedCustomerId, setMsgBody, setUndo, tidying, toNumber, undo]);
  return { tidying, tidyLast };
}

/** Encapsulates SMS dictation, cursor insertion, paragraph breaks, optional 1-tap Tidy, Undo, money warnings, and tap-to-fix chips. */
export function useSmsComposerDictation({ selectedCustomerId, toNumber, msgBody, smsComposerRef, setMsgBody, disabled = false }) {
  const [undo, setUndo] = useState(null);
  const [money, setMoney] = useState(null);
  const [suggestions, setSuggestions] = useState([]);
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
      setUndo({
        prevBody: base,
        afterBody: nextBody,
        snippet,
        start,
        end,
        rawBody: opts.rawSnippet && opts.rawSnippet !== snippet ? spliceComposerText(base, start, end, opts.rawSnippet) : null,
        tidied: false,
      });
    }
    setMsgBody(nextBody);
    if (opts.moveCaret) restoreCaret(el, caret);
  }, [setMsgBody, smsComposerRef]);

  const insertParagraphBreak = useCallback(() => {
    if (disabled) return;
    insertAtCursor("\n\n", { moveCaret: true });
  }, [disabled, insertAtCursor]);

  const clearTransient = useCallback(() => {
    setUndo(null);
  }, []);

  useEffect(() => {
    setUndo(null);
    setMoney(null);
    setSuggestions([]);
  }, [selectedCustomerId, toNumber]);

  useEffect(() => {
    if (!String(msgBody || "").trim()) {
      setUndo(null);
      setMoney(null);
      setSuggestions([]);
    }
  }, [msgBody]);

  const dictation = useSpeechDictation((text, meta) => {
    if (text) insertAtCursor(text, { rawSnippet: meta?.rawText || null, preserveUndo: true });
    if (meta?.money) setMoney((prev) => mergeMoneyWarnings(prev, meta.money));
    if (meta?.suggestions?.length) setSuggestions((prev) => mergeSuggestions(prev, meta.suggestions));
  }, { dictationContext: { customerId: selectedCustomerId, phone: toNumber, channel: "sms" } });

  const { tidying, tidyLast } = useSmsTidy({ undo, setUndo, selectedCustomerId, toNumber, msgBodyRef, setMsgBody });

  return {
    dictation, undo, tidying, money, suggestions, insertParagraphBreak,
    breakDisabled: Boolean(disabled), clearTransient, tidyLast,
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
    useRaw: () => { if (undo?.rawBody) setMsgBody(undo.rawBody); setUndo(null); },
    undoLast: () => { if (undo) setMsgBody(undo.prevBody); setUndo(null); },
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

function SmsLivePreviewBar({ dictation }) {
  const isRecording = Boolean(dictation?.recording && typeof dictation?.abandon === "function");
  const liveText = String(dictation?.liveText || "");
  useSmsEscapeAbandon(isRecording, dictation?.abandon);
  return (
    <>
      {isRecording && (
        <div className="mt-2 flex items-center gap-2" data-testid="sms-dictation-recording-bar">
          <RecordingStatusPill
            elapsedSeconds={dictation.elapsedSeconds}
            audioLevel={dictation.audioLevel}
            onCancel={dictation.abandon}
            migrated
          />
          <span className="text-12 text-ink-secondary">Recording… tap mic to finish or Esc to cancel</span>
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

function SmsUndoBar({ undo, showTidy, tidying, busy, onTidy, onUseRaw, onUndo }) {
  if (!undo) return null;
  const locked = busy || tidying;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 text-12 text-ink-secondary" data-testid="dictation-undo-bar">
      {showTidy && (
        <button
          type="button"
          data-testid="dictation-tidy-btn"
          className="rounded-sm border border-zinc-300 bg-white px-2.5 py-1 text-12 font-medium text-zinc-900 hover:bg-zinc-50 disabled:opacity-50"
          disabled={locked}
          onClick={onTidy}
        >
          {tidying ? "Tidying…" : "Tidy"}
        </button>
      )}
      {undo.rawBody && (
        <button type="button" className="appearance-none border-0 bg-transparent py-1 px-0 cursor-pointer underline hover:text-zinc-900 disabled:opacity-50" disabled={locked} onClick={onUseRaw}>
          Use raw text
        </button>
      )}
      <button type="button" className="appearance-none border-0 bg-transparent py-1 px-0 cursor-pointer underline hover:text-zinc-900 disabled:opacity-50" disabled={locked} onClick={onUndo}>
        Undo dictation
      </button>
    </div>
  );
}

/** Spoken-money warning, live preview strip, recording status, tap-to-fix chips, and optional 1-tap Tidy / Undo links for SMS dictation. */
export default function SmsDictationAssist({ dict, busyFlags }) {
  const busy = Array.isArray(busyFlags) ? busyFlags.some(Boolean) : Boolean(busyFlags);
  const { dictation, money, suggestions, undo, tidying, dismissMoney, applyMoneyChange, applySuggestion, dismissSuggestion, tidyLast, useRaw, undoLast } = dict;
  const showTidy = Boolean(dictation?.tidyAvailable && undo && !undo.tidied);

  return (
    <>
      <SmsLivePreviewBar dictation={dictation} />
      <MoneyWarningBanner money={money} busy={busy} onDismiss={dismissMoney} onApply={applyMoneyChange} />
      <SuggestionChips suggestions={suggestions} busy={busy} onApply={applySuggestion} onDismiss={dismissSuggestion} />
      <SmsUndoBar undo={undo} showTidy={showTidy} tidying={tidying} busy={busy} onTidy={tidyLast} onUseRaw={useRaw} onUndo={undoLast} />
    </>
  );
}
