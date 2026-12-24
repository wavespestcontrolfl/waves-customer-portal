// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { tidyDictationText } from "../../hooks/serverDictation";
import { readToken } from "../../hooks/useServerDictationMode";
import { useDictationOutcome } from "../../lib/dictationOutcome";
import { dictationButtonLabel, MicGlyph } from "../tech/DictationButton";
import DictationTalkBar, { talkBarPhase } from "../tech/DictationTalkBar";
import useBoxInUse from "../../hooks/useBoxInUse";
import { WavesFace } from "../WavesIcons";
import AskBarTools from "./AskBarTools";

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
      const nextBody = spliceComposerText(targetUndo.prevBody, targetUndo.start, targetUndo.end, res.text);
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

/** Encapsulates SMS dictation, cursor/draft-revision locking, inline retry, optional 1-tap Tidy, Undo, money warnings, and tap-to-fix chips. */
export function useSmsComposerDictation({ selectedCustomerId, toNumber, msgBody, smsComposerRef, setMsgBody }) {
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
    const nextBody = spliceComposerText(base, start, end, snippet);
    msgBodyRef.current = nextBody; autoTrack.syncBody(nextBody);
    if (opts.preserveUndo) outcome.onDictationInsert(base, nextBody, snippet.length, opts.pilotClipId);
    else outcome.onMachineWrite(base, nextBody, "machine");
    const untouched = unchangedContextOf({ prevBody: base, start, end });
    const baseMoney = untouched === base ? moneyRef.current : pruneMoneyForBody(moneyRef.current, untouched);
    const baseSuggestions = untouched === base ? suggestionsRef.current : suggestionsRef.current.filter((s) => untouched.includes(s.found));
    if (untouched !== base) { setMoney(baseMoney); setSuggestions(baseSuggestions); }
    setUndo(buildInsertUndo(opts, { base, nextBody, snippet, start, end, baseMoney, baseSuggestions, prevMoney: moneyRef.current, prevSuggestions: suggestionsRef.current }));
    setMsgBody(nextBody);
  }, [autoTrack, outcome, setMsgBody, smsComposerRef]);
  const applyDictationPayload = useCallback((text, meta, snap) => {
    if (text) insertAtCursor(text, { rawSnippet: meta?.rawText || null, preserveUndo: true, start: snap?.start, end: snap?.end, pilotClipId: meta?.pilotClipId });
    if (meta?.money) setMoney((prev) => mergeMoneyWarnings(prev, meta.money));
    if (meta?.suggestions?.length) setSuggestions((prev) => mergeSuggestions(prev, meta.suggestions));
  }, [insertAtCursor]);
  const lock = useSmsDraftLock({ threadKey, msgBodyRef, smsComposerRef, onInsert: applyDictationPayload });
  const clearTransient = useCallback(() => { autoTrack.markHumanEdit(); lock.markEdited(); setUndo(null); }, [autoTrack, lock]);
  useEffect(() => { setUndo(null); setMoney(null); setSuggestions([]); }, [threadKey]);
  useEffect(() => {
    if (!String(msgBody || "").trim()) { setUndo(null); setMoney(null); setSuggestions([]); }
    else setUndo((cur) => (cur && String(msgBody || "") !== cur.afterBody ? null : cur));
  }, [msgBody]);
  const finishBtnRef = useRef(null);
  const rawDictation = useSpeechDictation(lock.deliverTranscript, { dictationContext: { customerId: selectedCustomerId, phone: toNumber, channel: "sms" }, inlineRetry: true, micRef: finishBtnRef });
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
    dictation, finishBtnRef, undo, tidying, busy, hearing: Boolean(dictation.listening || dictation.starting || busy), pendingInsert: lock.pendingInsert, money, suggestions,
    clearTransient, tidyLast,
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
      className="waves-dictation-warn mt-2 px-3.5 py-2.5 text-ui-body"
      data-testid={testId}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{heading}</span>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
      {changes.map((c, idx) => (
        <div key={`chg-${idx}`} className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span>
            Heard &ldquo;{c.from}&rdquo; &rarr; <strong className="u-nums">{c.to}</strong>
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => onApply(c)}
            className="waves-dictation-choice u-nums inline-flex min-h-[44px] items-center justify-center px-3 py-1 text-ui-body disabled:opacity-50"
          >
            Use {c.to}
          </button>
        </div>
      ))}
      {ambiguous.map((a, idx) => (
        <div key={`amb-${idx}`} className="mt-2">
          Heard &ldquo;{a.heard}&rdquo; — confirm whether you meant {a.candidates.join(" or ")}.
        </div>
      ))}
    </div>
  );
}

export function SuggestionChips({ suggestions, busy, onApply, onDismiss, testId = "dictation-suggestion-chips" }) {
  if (!Array.isArray(suggestions) || !suggestions.length) return null;
  return (
    <div className="mt-2 flex flex-col gap-2" data-testid={testId}>
      {suggestions.map((item) => (
        <div
          key={item.found}
          className="waves-dictation-card flex flex-wrap items-center gap-2 px-3.5 py-2.5 text-ui-body"
        >
          <span className="text-ink-secondary">Fix &ldquo;{item.found}&rdquo;:</span>
          {item.options.map((opt) => (
            <button
              key={opt}
              type="button"
              disabled={busy}
              onClick={() => onApply(item, opt)}
              className="waves-dictation-choice inline-flex min-h-[44px] items-center justify-center px-3 py-1 text-ui-body disabled:opacity-50"
            >
              {opt}
            </button>
          ))}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onDismiss(item.found)}
            className="ml-auto"
          >
            Keep
          </Button>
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
  return (
    <button
      type="button"
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      disabled={disabled || uploading}
      aria-busy={starting || uploading || undefined}
      aria-label={label}
      title={label}
      aria-pressed={listening}
      className="ui-mic u-focus-ring"
      style={{ "--mic-size": "38px" }}
    >
      <MicGlyph />
    </button>
  );
}

function activeSmsCancel(dictation) {
  if (!dictation) return undefined;
  const useCancel = Boolean((dictation.starting && !dictation.listening) || dictation.mode === "speech");
  return useCancel && typeof dictation.cancel === "function" ? dictation.cancel : dictation.abandon;
}

// The box grows with its words up to here, then scrolls.
export const MESSAGE_BOX_MAX_HEIGHT = 240;

// A dialog opened from the box (Quick Links, Analyze photos) belongs to it. A
// dialog the box itself sits in, such as a customer record, does not.
export function inOwnDialog(box, target) {
  const dialog = target.closest?.('[role="dialog"]');
  return Boolean(dialog && !dialog.contains(box));
}

/**
 * The message box, the same as Waves AI and the search bar: only the Waves face
 * at rest; the gray words and the round yellow buttons inside it once tapped,
 * and for as long as it holds words or one of them is working (`busy`).
 * `children(inUse)` draws the text area. `extra` goes before the plus and mic.
 */
export function SmsTalkComposer({ dict, hasDraft = false, dictationSupported = false, disabled = false, busy = false, attaching, addAttachments, extra, onToggle, keepOpen = hasDraft, children }) {
  const boxRef = useRef(null);
  const { open, stayOpen, onBlur } = useBoxInUse(boxRef, (target) => inOwnDialog(boxRef.current, target));
  const hearing = Boolean(dict?.hearing);
  // keepOpen: a box that opens already written passes false, so its buttons wait for a tap.
  const inUse = open || keepOpen || hearing || busy;
  return (
    <div ref={boxRef} className={`ask-bar ui-talk-composer${inUse ? " ask-bar--active" : ""}${hearing ? " ui-talk-composer--hearing" : ""}`} onFocus={stayOpen} onBlur={onBlur}>
      <div className="ask-bar__line">
        <WavesFace className="ask-bar__face" />
        {children(inUse)}
      </div>
      <AskBarTools shown={inUse} attaching={attaching} addAttachments={addAttachments} extra={extra}>
        {dictationSupported && !hearing && (
          <SmsMicButton
            dictation={dict.dictation}
            listening={Boolean(dict.dictation?.listening)}
            disabled={disabled}
            onClick={onToggle}
          />
        )}
      </AskBarTools>
      <SmsTalkBarOverlay dict={dict} hasDraft={hasDraft} onFinish={onToggle} />
    </div>
  );
}

/** Talk bar overlay inside the bordered SMS composer: full-box when empty, docked along the bottom when a draft exists. */
export function SmsTalkBarOverlay({ dict, hasDraft = false, onFinish }) {
  const dictation = dict?.dictation;
  const phase = talkBarPhase(dictation);
  if (!phase) return null;
  return (
    <div
      className={hasDraft ? "ui-talk-composer__overlay--docked" : "ui-talk-composer__overlay"}
      data-testid="sms-talk-bar-overlay"
      data-docked={hasDraft ? "true" : "false"}
    >
      <DictationTalkBar
        phase={phase}
        size={hasDraft ? "slim" : "default"}
        docked={hasDraft}
        preserveFocus
        elapsedSeconds={dictation.elapsedSeconds}
        audioLevel={dictation.audioLevel}
        liveText={dictation.liveText}
        onCancel={activeSmsCancel(dictation)}
        onFinish={onFinish || dictation.toggle}
        finishRef={dict?.finishBtnRef}
      />
    </div>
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
      className="waves-dictation-warn mt-2 flex flex-col gap-2 px-3.5 py-2.5 text-ui-body sm:flex-row sm:items-center sm:justify-between"
    >
      <span>{text}</span>
      <div className={failedClip.retryable ? "grid grid-cols-2 gap-2 sm:flex sm:items-center" : "flex items-center justify-end"}>
        {failedClip.retryable && (
          <Button type="button" size="sm" variant="primary" disabled={busy} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onRetry}>
            Retry
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" disabled={busy} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onDiscard}>
          {closeLabel}
        </Button>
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
      className="waves-dictation-card mt-2 flex flex-col gap-2 px-3.5 py-2.5 text-ui-body sm:flex-row sm:items-center sm:justify-between"
    >
      <span>{label}</span>
      <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
        <Button type="button" size="sm" variant="primary" disabled={busy} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onInsert}>
          Insert recording
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onDiscard}>
          Discard
        </Button>
      </div>
    </div>
  );
}

function SmsUndoBar({ undo, showTidy, tidying, busy, onTidy, onUseRaw, onUndo }) {
  if (!undo) return null;
  const locked = busy || tidying;
  return (
    <div className="u-mobile-slider mt-2 flex flex-wrap items-center gap-2 text-ui-body" data-testid="dictation-undo-bar">
      {showTidy && (
        <Button type="button" size="sm" variant="primary" data-testid="dictation-tidy-btn" loading={tidying || undefined} disabled={locked} onClick={onTidy}>
          {tidying ? "Tidying…" : "Tidy"}
        </Button>
      )}
      {undo.rawBody && <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={onUseRaw}>Use raw text</Button>}
      <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={onUndo}>Undo dictation</Button>
    </div>
  );
}

/** Spoken-money warning, inline retry, draft-edit hold, tap-to-fix chips and Escape-to-cancel for SMS dictation. `undoBar`: Tidy / Undo, for a box with no Rewrite star (staff chat). */
export default function SmsDictationAssist({ dict, busyFlags, undoBar = false }) {
  const busy = Array.isArray(busyFlags) ? busyFlags.some(Boolean) : Boolean(busyFlags);
  const { dictation, money, suggestions, undo, tidying, pendingInsert, dismissMoney, applyMoneyChange, applySuggestion, dismissSuggestion, tidyLast, applyPendingInsert, discardPendingInsert, useRaw, undoLast } = dict;
  const phase = talkBarPhase(dictation);
  useSmsEscapeAbandon(phase === "starting" || phase === "recording", activeSmsCancel(dictation));
  const showTidy = Boolean(dictation?.tidyAvailable && undo && !undo.tidied);

  return (
    <>
      <DictationRetryBar failedClip={dictation?.failedClip} busy={busy} onRetry={dictation?.retryFailedClip} onDiscard={dictation?.discardFailedClip} />
      {pendingInsert && <PendingInsertBar busy={busy} onInsert={applyPendingInsert} onDiscard={discardPendingInsert} />}
      <MoneyWarningBanner money={money} busy={busy} onDismiss={dismissMoney} onApply={applyMoneyChange} />
      <SuggestionChips suggestions={suggestions} busy={busy} onApply={applySuggestion} onDismiss={dismissSuggestion} />
      {undoBar && <SmsUndoBar undo={undo} showTidy={showTidy} tidying={tidying} busy={busy} onTidy={tidyLast} onUseRaw={useRaw} onUndo={undoLast} />}
    </>
  );
}
