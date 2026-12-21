import React, { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "../ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { tidyDictationText } from "../../hooks/serverDictation";
import { readToken } from "../../hooks/useServerDictationMode";
import { useDictationOutcome } from "../../lib/dictationOutcome";
import { DictationStatusPill, dictationButtonLabel, LiveWordsBubble, MicGlyph } from "../tech/DictationButton";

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

const AMOUNT_NUM_WORDS = "hundred|thousand|million|billion|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety";
const AMOUNT_PREFIX_GUARD = `(?<!\\b(?:${AMOUNT_NUM_WORDS})(?:\\s+and)?[\\s-])(?<!\\w)`;
const AMOUNT_SUFFIX_GUARD = `(?!\\w)(?![\\s-]+(?:and\\s+)?(?:${AMOUNT_NUM_WORDS})\\b)`;

function replaceMoneyPhrase(text, from, to) {
  const escaped = String(from || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escaped) return text;
  const suffix = /\b(?:dollars?|bucks?|cents?)$/i.test(from) ? "(?!\\w)" : AMOUNT_SUFFIX_GUARD;
  const re = new RegExp(`${AMOUNT_PREFIX_GUARD}${escaped}${suffix}`);
  return re.test(text) ? text.replace(re, to) : text;
}

const SUGGESTION_TRAIL_GUARD = "(?!\\w|:|\\.\\d|\\s*(?:a\\.?m\\.?|p\\.?m\\.?|o'?clock|-\\d|\\/|%|\\$|dollars?|bucks?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|gallons?|gals?|oz|ounces?|lbs?|pounds?|ft|feet|inches?|visits?|stops?|coats?|bags?|traps?|stations?))";

export function replaceSuggestionWord(text, found, replacement) {
  const escaped = String(found).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const isTime = /^(?:at|around|by|before|after)\s+\d/i.test(found);
  const re = new RegExp(`(?<!\\w)${escaped}${isTime ? SUGGESTION_TRAIL_GUARD : "(?!\\w)"}`, isTime ? "i" : "");
  return re.test(text) ? text.replace(re, replacement) : text;
}

function unchangedContextOf(snap) {
  const base = String(snap?.prevBody || "");
  if (typeof snap?.start !== "number" || typeof snap?.end !== "number" || snap.end <= snap.start) return base;
  return `${base.slice(0, snap.start)}\n${base.slice(snap.end)}`;
}

function pruneMoneyForBody(money, body) {
  if (!money) return null;
  const text = String(body || "");
  const changes = (money.changes || []).filter((c) => c?.from && text.includes(c.from));
  const ambiguous = (money.ambiguous || []).filter((a) => a?.heard && text.includes(a.heard));
  return changes.length || ambiguous.length ? { changes, ambiguous } : null;
}

function useSmsTidy({ undo, setUndo, selectedCustomerId, toNumber, msgBodyRef, setMsgBody, onTidied }) {
  const [tidying, setTidying] = useState(false);
  const reqIdRef = useRef(0);
  const abortRef = useRef(null);
  const cancelPending = useCallback(() => {
    reqIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);
  useEffect(() => () => cancelPending(), [cancelPending]);
  useEffect(() => { cancelPending(); setTidying(false); }, [cancelPending, selectedCustomerId, toNumber]);
  useEffect(() => { if (!undo) { cancelPending(); setTidying(false); } }, [cancelPending, undo]);
  const tidyLast = useCallback(async () => {
    if (!undo || undo.tidied || tidying || !undo.snippet) return;
    const targetUndo = undo;
    if (msgBodyRef.current !== targetUndo.afterBody) {
      setUndo(null);
      return;
    }
    cancelPending();
    const reqId = reqIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setTidying(true);
    try {
      const res = await tidyDictationText(targetUndo.snippet, { customerId: selectedCustomerId, phone: toNumber, channel: "sms" }, readToken(), controller.signal);
      if (reqIdRef.current !== reqId || !res?.text || msgBodyRef.current !== targetUndo.afterBody) return;
      if (res.text === targetUndo.snippet) { setUndo({ ...targetUndo, tidied: true }); return; }
      const { text: nextBody } = spliceComposerWithCaret(targetUndo.prevBody, targetUndo.start, targetUndo.end, res.text);
      msgBodyRef.current = nextBody;
      const metaSnap = onTidied(nextBody, res, targetUndo);
      setUndo({ ...targetUndo, afterBody: nextBody, rawBody: targetUndo.rawBody || targetUndo.afterBody, snippet: res.text, tidied: true, ...metaSnap });
      setMsgBody((prev) => (String(prev || "") === targetUndo.afterBody ? nextBody : prev));
    } finally {
      if (reqIdRef.current === reqId) { abortRef.current = null; setTidying(false); }
    }
  }, [cancelPending, msgBodyRef, onTidied, selectedCustomerId, setMsgBody, setUndo, tidying, toNumber, undo]);
  return { tidying, tidyLast };
}

function captureSmsSnapshot(el, body, threadKey, draftRev) {
  const base = el ? el.value : String(body || "");
  const start = el && typeof el.selectionStart === "number" ? el.selectionStart : base.length;
  const end = el && typeof el.selectionEnd === "number" ? el.selectionEnd : start;
  return { threadKey, draftRev, baseBody: base, start, end };
}

function useSmsDraftLock({ threadKey, msgBodyRef, smsComposerRef, onInsert }) {
  const [pendingInsert, setPendingInsert] = useState(null);
  const draftRevRef = useRef(0);
  const captureSnapRef = useRef(null);
  const threadKeyRef = useRef(threadKey);
  threadKeyRef.current = threadKey;

  useEffect(() => {
    captureSnapRef.current = null;
    setPendingInsert(null);
  }, [threadKey]);

  const markEdited = useCallback(() => { draftRevRef.current += 1; }, []);
  const captureSnapshot = useCallback(() => {
    setPendingInsert(null);
    captureSnapRef.current = captureSmsSnapshot(smsComposerRef.current, msgBodyRef.current, threadKeyRef.current, draftRevRef.current);
  }, [msgBodyRef, smsComposerRef]);
  const deliverTranscript = useCallback((text, meta) => {
    if (!text) return;
    const snap = captureSnapRef.current;
    captureSnapRef.current = null;
    if (snap && snap.threadKey !== threadKeyRef.current) return;
    const edited = Boolean(snap && (snap.draftRev !== draftRevRef.current || msgBodyRef.current !== snap.baseBody));
    if (edited) { setPendingInsert({ text, meta }); return; }
    onInsert(text, meta, snap);
  }, [msgBodyRef, onInsert]);
  const applyPendingInsert = useCallback(() => {
    if (!pendingInsert) return;
    const item = pendingInsert;
    setPendingInsert(null);
    const len = msgBodyRef.current.length;
    onInsert(item.text, item.meta, { start: len, end: len });
  }, [msgBodyRef, onInsert, pendingInsert]);
  const discardPendingInsert = useCallback(() => setPendingInsert(null), []);
  const clearSnapshot = useCallback(() => { captureSnapRef.current = null; }, []);
  return { pendingInsert, markEdited, captureSnapshot, clearSnapshot, deliverTranscript, applyPendingInsert, discardPendingInsert };
}

function computeInsertRange(el, opts) {
  const start = typeof opts.start === "number" ? opts.start : (el ? el.selectionStart : null);
  const end = typeof opts.end === "number" ? opts.end : (el ? el.selectionEnd : start);
  return { start, end };
}

function buildInsertUndo(opts, { base, nextBody, snippet, start, end, baseMoney, baseSuggestions, prevMoney, prevSuggestions }) {
  if (!opts.preserveUndo) return null;
  const rawBody = opts.rawSnippet && opts.rawSnippet !== snippet ? spliceComposerText(base, start, end, opts.rawSnippet) : null;
  return { prevBody: base, afterBody: nextBody, snippet, start, end, rawBody, tidied: false, prevMoney: baseMoney, prevSuggestions: baseSuggestions, undoMoney: prevMoney, undoSuggestions: prevSuggestions };
}

function useTrackExternalAutomation(outcome, threadKey, msgBody) {
  const ref = useRef({ key: threadKey, body: String(msgBody || ""), human: false });
  useEffect(() => {
    const curr = String(msgBody || "");
    if (ref.current.key !== threadKey) { ref.current = { key: threadKey, body: curr, human: false }; return; }
    if (curr === ref.current.body) { ref.current.human = false; return; }
    const { body: prev, human } = ref.current;
    ref.current.body = curr;
    ref.current.human = false;
    if (!human && outcome.isActive()) outcome.onMachineWrite(prev, curr, "machine");
  }, [outcome, threadKey, msgBody]);
  return {
    markHumanEdit: useCallback(() => { ref.current.human = true; }, []),
    syncBody: useCallback((nextBody) => { ref.current.body = String(nextBody || ""); ref.current.human = false; }, []),
  };
}

/** Encapsulates SMS dictation, cursor/draft-revision locking, inline retry, paragraph breaks, optional 1-tap Tidy, Undo, money warnings, and tap-to-fix chips. */
export function useSmsComposerDictation({ selectedCustomerId, toNumber, msgBody, smsComposerRef, setMsgBody, disabled = false }) {
  const [undo, setUndo] = useState(null);
  const [money, setMoney] = useState(null);
  const [suggestions, setSuggestions] = useState([]);
  const msgBodyRef = useRef(String(msgBody || "")); msgBodyRef.current = String(msgBody || "");
  const moneyRef = useRef(money); moneyRef.current = money;
  const suggestionsRef = useRef(suggestions); suggestionsRef.current = suggestions;
  const threadKey = `${selectedCustomerId || ""}|${toNumber || ""}`;
  const outcome = useDictationOutcome("sms", { key: threadKey, text: msgBody });
  const autoTrack = useTrackExternalAutomation(outcome, threadKey, msgBody);

  const insertAtCursor = useCallback((snippet, opts = {}) => {
    if (!snippet) return;
    const el = smsComposerRef.current;
    const { start, end } = computeInsertRange(el, opts);
    const base = el ? el.value : msgBodyRef.current;
    const { text: nextBody, caret } = spliceComposerWithCaret(base, start, end, snippet);
    msgBodyRef.current = nextBody; autoTrack.syncBody(nextBody);
    if (opts.preserveUndo) outcome.onDictationInsert(base, nextBody, snippet.length);
    else outcome.onMachineWrite(base, nextBody, "machine");
    const untouched = unchangedContextOf({ prevBody: base, start, end });
    const baseMoney = untouched === base ? moneyRef.current : pruneMoneyForBody(moneyRef.current, untouched);
    const baseSuggestions = untouched === base ? suggestionsRef.current : suggestionsRef.current.filter((s) => untouched.includes(s.found));
    if (untouched !== base) { setMoney(baseMoney); setSuggestions(baseSuggestions); }
    setUndo(buildInsertUndo(opts, { base, nextBody, snippet, start, end, baseMoney, baseSuggestions, prevMoney: moneyRef.current, prevSuggestions: suggestionsRef.current }));
    setMsgBody(nextBody); if (opts.moveCaret) restoreCaret(el, caret);
  }, [autoTrack, outcome, setMsgBody, smsComposerRef]);
  const applyDictationPayload = useCallback((text, meta, snap) => {
    if (text) insertAtCursor(text, { rawSnippet: meta?.rawText || null, preserveUndo: true, start: snap?.start, end: snap?.end });
    if (meta?.money) setMoney((prev) => mergeMoneyWarnings(prev, meta.money));
    if (meta?.suggestions?.length) setSuggestions((prev) => mergeSuggestions(prev, meta.suggestions));
  }, [insertAtCursor]);
  const lock = useSmsDraftLock({ threadKey, msgBodyRef, smsComposerRef, onInsert: applyDictationPayload });
  const insertParagraphBreak = useCallback(() => { if (!disabled) { lock.markEdited(); insertAtCursor("\n\n", { moveCaret: true }); } }, [disabled, insertAtCursor, lock]);
  const clearTransient = useCallback(() => { autoTrack.markHumanEdit(); lock.markEdited(); setUndo(null); }, [autoTrack, lock]);
  useEffect(() => { setUndo(null); setMoney(null); setSuggestions([]); }, [threadKey]);
  useEffect(() => {
    if (!String(msgBody || "").trim()) { setUndo(null); setMoney(null); setSuggestions([]); }
    else setUndo((cur) => (cur && String(msgBody || "") !== cur.afterBody ? null : cur));
  }, [msgBody]);
  const rawDictation = useSpeechDictation(lock.deliverTranscript, { dictationContext: { customerId: selectedCustomerId, phone: toNumber, channel: "sms" }, inlineRetry: true });
  const dictation = {
    ...rawDictation,
    toggle: useCallback((event) => { if (!rawDictation.listening && !rawDictation.starting) lock.captureSnapshot(); rawDictation.toggle(event); }, [lock, rawDictation]),
    discardFailedClip: useCallback(() => { lock.clearSnapshot(); rawDictation.discardFailedClip(); }, [lock, rawDictation]),
    retryFailedClip: useCallback(() => { outcome.onRetry(); rawDictation.retryFailedClip(); }, [outcome, rawDictation]),
    abandon: useCallback(() => { lock.clearSnapshot(); rawDictation.abandon(); }, [lock, rawDictation]),
  };
  const handleTidied = useCallback((nextBody, res, targetUndo) => {
    autoTrack.syncBody(nextBody); outcome.onMachineWrite(targetUndo?.afterBody || "", nextBody, "tidy");
    const untouched = unchangedContextOf(targetUndo);
    setMoney(mergeMoneyWarnings(pruneMoneyForBody(targetUndo?.prevMoney, untouched), res?.money));
    setSuggestions(mergeSuggestions((targetUndo?.prevSuggestions || []).filter((s) => untouched.includes(s.found)), res?.suggestions));
    return { rawMoney: moneyRef.current, rawSuggestions: suggestionsRef.current };
  }, [autoTrack, outcome]);
  const { tidying, tidyLast } = useSmsTidy({ undo, setUndo, selectedCustomerId, toNumber, msgBodyRef, setMsgBody, onTidied: handleTidied });
  const busy = Boolean(dictation.uploading || tidying);
  const restoreBody = (body, snapMoney, snapSuggestions, kind) => {
    autoTrack.syncBody(body); outcome.onMachineWrite(msgBodyRef.current, body, kind); setMsgBody(body);
    setMoney((prev) => (snapMoney !== undefined ? snapMoney : pruneMoneyForBody(prev, body)));
    setSuggestions((prev) => (snapSuggestions !== undefined ? snapSuggestions : prev.filter((s) => body.includes(s.found))));
  };
  const applyTrackedEdit = (fn, clear) => {
    const before = msgBodyRef.current; const after = fn(before);
    if (after === before) return;
    autoTrack.syncBody(after); outcome.onMachineWrite(before, after, "machine"); lock.markEdited(); setUndo(null); setMsgBody((prev) => fn(String(prev || ""))); clear();
  };
  return {
    dictation, undo, tidying, busy, hearing: Boolean(dictation.listening || dictation.starting || busy), pendingInsert: lock.pendingInsert, money, suggestions,
    insertParagraphBreak, breakDisabled: Boolean(disabled || tidying), clearTransient, tidyLast,
    applyPendingInsert: lock.applyPendingInsert, discardPendingInsert: lock.discardPendingInsert,
    markSubmitted: outcome.markSubmitted, markDiscarded: outcome.markDiscarded, recordMachineWrite: (b, a) => { autoTrack.syncBody(a); outcome.onMachineWrite(b, a, "machine"); },
    dismissMoney: () => setMoney(null),
    applyMoneyChange: (c) => applyTrackedEdit((s) => replaceMoneyPhrase(s, c.from, c.to), () => setMoney((prev) => dropMoneyChange(prev, c))),
    applySuggestion: (item, opt) => applyTrackedEdit((s) => replaceSuggestionWord(s, item.found, opt), () => setSuggestions((prev) => prev.filter((s) => s.found !== item.found))),
    dismissSuggestion: (found) => setSuggestions((prev) => prev.filter((s) => s.found !== found)),
    useRaw: () => { if (undo?.rawBody) restoreBody(undo.rawBody, undo.rawMoney, undo.rawSuggestions, "raw"); setUndo(null); },
    undoLast: () => { if (undo) restoreBody(undo.prevBody, undo.undoMoney, undo.undoSuggestions, "undo"); setUndo(null); },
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
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || uploading}
      aria-busy={busyIcon || undefined}
      aria-label={label}
      title={label}
      aria-pressed={listening}
      className={`sms-writing-tool ui-mic u-focus-ring${listening || starting ? " animate-pulse" : ""}`}
    >
      {busyIcon ? <Loader2 size={20} strokeWidth={2.2} className="animate-spin" /> : <MicGlyph />}
    </button>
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
          />
          <span className="text-12 text-ink-secondary">{bar.text}</span>
        </div>
      )}
      {liveText && (
        <div className="mt-2" data-testid="sms-dictation-live-strip">
          <LiveWordsBubble text={liveText} fullWidth />
        </div>
      )}
    </>
  );
}

export function DictationRetryBar({ failedClip, busy, onRetry, onDiscard, testId = "dictation-retry-bar" }) {
  if (!failedClip) return null;
  const isNotice = failedClip.kind === "empty" || failedClip.kind === "mic";
  const text = isNotice ? failedClip.message : `Not transcribed — ${failedClip.message}`;
  const closeLabel = isNotice ? "Dismiss" : "Discard";
  return (
    <div
      role="status"
      data-testid={testId}
      data-focused-box-mic="true"
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-amber-300 bg-amber-50 px-3 py-2 text-12 text-amber-950"
    >
      <span>{text}</span>
      <div className="flex items-center gap-2">
        {failedClip.retryable && (
          <Button size="sm" variant="secondary" disabled={busy} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onRetry}>
            Try again
          </Button>
        )}
        <button type="button" className="appearance-none border-0 bg-transparent py-1 px-1 cursor-pointer underline text-amber-900 disabled:opacity-50" disabled={busy} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onDiscard}>
          {closeLabel}
        </button>
      </div>
    </div>
  );
}

export function PendingInsertBar({ label = "Draft changed while transcribing", busy, onInsert, onDiscard, testId = "dictation-pending-insert-bar" }) {
  return (
    <div
      role="status"
      data-testid={testId}
      data-focused-box-mic="true"
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-zinc-300 bg-zinc-50 px-3 py-2 text-12 text-zinc-900"
    >
      <span>{label}</span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" disabled={busy} onMouseDown={(e) => e.preventDefault()} onClick={onInsert}>
          Insert recording
        </Button>
        <button type="button" className="appearance-none border-0 bg-transparent py-1 px-1 cursor-pointer underline text-ink-secondary disabled:opacity-50" disabled={busy} onMouseDown={(e) => e.preventDefault()} onClick={onDiscard}>
          Discard
        </button>
      </div>
    </div>
  );
}

function SmsUndoBar({ undo, showTidy, tidying, busy, onTidy, onUseRaw, onUndo }) {
  if (!undo) return null;
  const locked = busy || tidying;
  const linkCls = "appearance-none border-0 bg-transparent py-1 px-0 cursor-pointer underline hover:text-zinc-900 disabled:opacity-50";
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 text-12 text-ink-secondary" data-testid="dictation-undo-bar">
      {showTidy && (
        <button type="button" data-testid="dictation-tidy-btn" className="rounded-sm border border-zinc-300 bg-white px-2.5 py-1 text-12 font-medium text-zinc-900 hover:bg-zinc-50 disabled:opacity-50" disabled={locked} onClick={onTidy}>
          {tidying ? "Tidying…" : "Tidy"}
        </button>
      )}
      {undo.rawBody && <button type="button" className={linkCls} disabled={locked} onClick={onUseRaw}>Use raw text</button>}
      <button type="button" className={linkCls} disabled={locked} onClick={onUndo}>Undo dictation</button>
    </div>
  );
}

/** Spoken-money warning, live preview strip, recording status, inline retry, draft-edit hold, tap-to-fix chips, and optional 1-tap Tidy / Undo links for SMS dictation. */
export default function SmsDictationAssist({ dict, busyFlags }) {
  const busy = Array.isArray(busyFlags) ? busyFlags.some(Boolean) : Boolean(busyFlags);
  const { dictation, money, suggestions, undo, tidying, pendingInsert, dismissMoney, applyMoneyChange, applySuggestion, dismissSuggestion, tidyLast, applyPendingInsert, discardPendingInsert, useRaw, undoLast } = dict;
  const showTidy = Boolean(dictation?.tidyAvailable && undo && !undo.tidied);

  return (
    <>
      <SmsLivePreviewBar dictation={dictation} />
      <DictationRetryBar failedClip={dictation?.failedClip} busy={busy} onRetry={dictation?.retryFailedClip} onDiscard={dictation?.discardFailedClip} />
      {pendingInsert && <PendingInsertBar busy={busy} onInsert={applyPendingInsert} onDiscard={discardPendingInsert} />}
      <MoneyWarningBanner money={money} busy={busy} onDismiss={dismissMoney} onApply={applyMoneyChange} />
      <SuggestionChips suggestions={suggestions} busy={busy} onApply={applySuggestion} onDismiss={dismissSuggestion} />
      <SmsUndoBar undo={undo} showTidy={showTidy} tidying={tidying} busy={busy} onTidy={tidyLast} onUseRaw={useRaw} onUndo={undoLast} />
    </>
  );
}
