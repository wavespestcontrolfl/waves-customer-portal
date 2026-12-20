import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Mic, MicOff } from "lucide-react";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { checkServerDictation, refreshServerDictation } from "../../hooks/serverDictation";
import { readToken } from "../../hooks/useServerDictationMode";
import { setDictationPending } from "../../hooks/dictationPending";
import { DictationStatusPill, dictationButtonLabel, LiveWordsBubble } from "../tech/DictationButton";
import { useIntelligenceBarPageData } from "../../hooks/useIntelligenceBarPageData";
import { boxFits, canAcceptDictatedText, detectDictationChannel, insertDictatedText, isBoxOpen, isEligibleBox, isSingleLineInput, readSelection, restoreBoxValue } from "../../lib/dictationInsert";

// One Waves mic for every staff multi-line text box that has none of its own
// (GATE_SERVER_DICTATION). AdminLayoutV2 mounts it once. While an eligible
// box has focus, a small mic sits inside its bottom-right corner; a tap records
// a clip, our server transcribes it (the same route and word list as every other
// staff mic), and the words go in at the caret the box had at the tap.
// Boxes with their own mic carry `data-own-mic`; `data-no-dictation` opts out.

const Z_INDEX = 10000; // above the modals (9999) the staff pages use
const HANDLE_CLEARANCE = 20; // the textarea's resize handle lives in the corner
const NOTICE_MS = 6000;

const NOTICES = {
  gone: "Dictation: the text box was closed before the words came back, so they were not added.",
  locked: "Dictation: the text box is locked now, so the words were not added.",
  full: "Dictation: the text box is full, so the words were not added.",
  wait: "Dictation: wait for the words to appear in the box, then press that button again.",
};

// Buttons that stay live while words are on the way: they leave the box, they do not read it.
// The whole label must be one of these words ("Save and close" is not): a longer label may send.
const SAFE_BUTTON = /^\s*(cancel|close|back|dismiss|discard|no thanks|×|x)( dialog| modal| window| panel)?\s*$/i;

const RECHECK_MS = 5 * 60 * 1000;

/**
 * Asks the server whether the every-box mic is on: once at mount, then again when
 * the page comes back to the front (at most every five minutes), so turning the
 * gate off reaches an open session without a reload. A failed check turns it off (fail closed).
 * Nothing renders until the server says yes.
 */
function useServerDictation() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const token = readToken();
    if (!token) return undefined;
    let disposed = false;
    let checkedAt = Date.now();
    checkServerDictation(token).then((yes) => {
      if (!disposed) setOn(yes === true);
    });
    const recheck = () => {
      if (document.visibilityState === "hidden" || Date.now() - checkedAt < RECHECK_MS) return;
      checkedAt = Date.now();
      refreshServerDictation(token).then((answer) => {
        // Fail closed: a check that could not reach the server turns the mic off until the next one.
      if (!disposed) setOn(answer === true);
      });
    };
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, []);
  return on;
}

// Where the mic and its notice are drawn: inside the box's own dialog when it has one, so the
// dialog's focus trap and its hidden-background markers (aria-hidden / inert) include the mic.
function hostFor(el) {
  // [data-modal-panel] is the panel useModalFocus actually traps (ui/Dialog.jsx); its role=dialog wrapper is outside the trap.
  const dialog = el?.isConnected ? el.closest('[data-modal-panel], [role="dialog"], [aria-modal="true"]') : null;
  return dialog || document.body;
}

function spotHasControl(x, y, el) {
  if (typeof document.elementsFromPoint !== "function") return false;
  return document.elementsFromPoint(x, y).some(
    (node) => node !== el && !node.closest?.("[data-focused-box-mic]") && Boolean(node.closest?.('button, a, input, select, textarea, [role="button"]')),
  );
}

/** The mic's fixed position for a box, or null when the box is off screen or too small. */
function placeFor(el) {
  const rect = el.getBoundingClientRect();
  if (!boxFits(rect, el)) return null;
  const viewport = window.visualViewport;
  const viewBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
  if (isSingleLineInput(el)) {
    const size = 28;
    const top = rect.top + (rect.height - size) / 2;
    if (top < 0 || top + size > viewBottom || rect.right < 0 || rect.left > window.innerWidth) return null;
    // Place beside the input when viewport space is clear; fall back inside the right edge if an adjacent button sits there.
    const outsideLeft = rect.right + 6;
    const canSitOutside = outsideLeft + size <= window.innerWidth - 4 && !spotHasControl(outsideLeft + size / 2, top + size / 2, el);
    const left = canSitOutside ? outsideLeft : rect.right - size - 6;
    return { top, left, size, room: rect.width };
  }
  const size = rect.height >= 96 ? 40 : 32;
  const bottom = Math.min(rect.bottom, viewBottom);
  const top = bottom - size - 6;
  if (top < rect.top || top < 0 || rect.right < 0 || rect.left > window.innerWidth) return null;
  return { top, left: rect.right - size - HANDLE_CLEARANCE, size, room: rect.width - size - HANDLE_CLEARANCE - 16 };
}

function isMicNode(node, micRef) {
  return Boolean(node && (micRef.current?.contains(node) || (node instanceof Element && node.closest("[data-focused-box-mic]"))));
}

// The focused box, tracked by focusin / focusout. Focus landing on the mic
// itself (keyboard) changes nothing.
function useFocusedBox(micRef) {
  const [box, setBox] = useState(null);
  useEffect(() => {
    const onIn = (event) => {
      if (isMicNode(event.target, micRef)) return;
      setBox(isEligibleBox(event.target) ? event.target : null);
    };
    const onOut = (event) => {
      if (isMicNode(event.relatedTarget, micRef)) return;
      // Focus leaving the mic (Tab, Shift+Tab, a click) ends the box too, unless it goes back to the box.
      if (isMicNode(event.target, micRef)) {
        setBox((current) => (event.relatedTarget === current ? current : null));
        return;
      }
      setBox((current) => (current === event.target ? null : current));
    };
    document.addEventListener("focusin", onIn);
    document.addEventListener("focusout", onOut);
    return () => {
      document.removeEventListener("focusin", onIn);
      document.removeEventListener("focusout", onOut);
    };
  }, [micRef]);
  return box;
}

// Keeps `place` current for `el` through scroll, resize, the box's own size
// changes and layout shifts nothing else announces (a slow check).
function useBoxPlace(el, onGone) {
  const [place, setPlace] = useState(null);
  const onGoneRef = useRef(onGone);
  onGoneRef.current = onGone;
  useEffect(() => {
    if (!el) {
      setPlace(null);
      return undefined;
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      if (!isBoxOpen(el)) onGoneRef.current?.(el);
      const next = isBoxOpen(el) && isEligibleBox(el) ? placeFor(el) : null;
      setPlace((prev) => (prev && next && prev.top === next.top && prev.left === next.left && prev.size === next.size && prev.room === next.room ? prev : next));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    el.addEventListener("input", schedule);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    observer?.observe(el);
    const slow = setInterval(schedule, 300);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      el.removeEventListener("input", schedule);
      observer?.disconnect();
      clearInterval(slow);
    };
  }, [el]);
  return place;
}

// The box's own form, dialog or page area: what a Send / Save / Create button in it would read.
// Always contains the box: an editor portaled straight to body (no dialog role, no form) is
// scoped to its own portal root, never to #admin-main, which would not hold its Save button.
function actionScope(box) {
  const near = box.closest('[role="dialog"], [aria-modal="true"], form');
  if (near) return near;
  const main = document.getElementById("admin-main");
  if (main?.contains(box)) return main;
  let root = box;
  while (root.parentElement && root.parentElement !== document.body) root = root.parentElement;
  return root;
}

/**
 * While words are on the way (recording or transcribing), a button in the
 * box's own form, dialog or page area that would act on its text waits, and so
 * does a form submit or an Enter key. Most Send / Ask buttons already read `useDictationPending`;
 * this covers the boxes that gain the mic here without that wiring.
 */
function useHoldActions(box, active, onHeld) {
  useEffect(() => {
    if (!active || !box) return undefined;
    const scope = actionScope(box);
    const onClick = (event) => {
      const button = event.target instanceof Element ? event.target.closest('button, [role="button"], input[type="submit"]') : null;
      if (!button || !scope.contains(button) || button.closest("[data-focused-box-mic]")) return;
      const label = button.getAttribute("aria-label") || button.textContent || button.title || "";
      if (SAFE_BUTTON.test(label)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onHeld();
    };
    const onSubmit = (event) => {
      if (!scope.contains(event.target) && !event.target.contains?.(box)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onHeld();
    };
    // Enter (and Ctrl/Cmd+Enter) sends from a key handler in some boxes, with no click or submit.
    const onKey = (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      if (!(event.target instanceof Element) || !scope.contains(event.target)) return;
      // Enter on a focused button or link activates it as a click, which the click guard above judges
      // (the mic, Cancel and Close stay usable from the keyboard).
      if (event.target.closest('button, [role="button"], a[href], input[type="submit"]')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onHeld();
    };
    document.addEventListener("click", onClick, true);
    document.addEventListener("submit", onSubmit, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("submit", onSubmit, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [box, active, onHeld]);
}

function Notice({ message, host }) {
  if (!message) return null;
  return createPortal(
    <div
      role="status"
      className="fixed left-1/2 -translate-x-1/2 max-w-[90vw] rounded-sm border border-zinc-300 bg-white px-3 py-2 text-ui-body text-zinc-900 shadow-sm"
      style={{ bottom: "var(--admin-float-bottom, 16px)", zIndex: Z_INDEX }}
    >
      {message}
    </div>,
    host,
  );
}

function useDictationShortcuts({ canStart, canStop, onTap, onCancel }) {
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape" && canStop) {
        event.preventDefault();
        event.stopImmediatePropagation();
        onCancel();
        return;
      }
      if (event.repeat) return;
      if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && event.code === "KeyD") {
        if (!canStop && !canStart) return;
        event.preventDefault();
        onTap();
      }
    };
    // Window capture runs before document capture (useModalFocus), so Escape cancels recording instead of closing the dialog.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canStart, canStop, onTap, onCancel]);
}

function MicButton({ micRef, host, place, starting, listening, uploading, liveText, audioLevel, elapsedSeconds, onTap, onCancel }) {
  const isStarting = Boolean(starting && !listening);
  const label = dictationButtonLabel({ starting, uploading, listening, title: "Dictate into this box" });
  const size = place?.size || 40;
  // Pinned to a box that left the screen: the mic stays reachable so a recording can be stopped.
  // A dialog with a transform makes `fixed` relative to itself: measure once per place and shift back.
  const [nudge, setNudge] = useState({ host, x: 0, y: 0 });
  const measuredFor = useRef(null);
  useLayoutEffect(() => {
    if (host === document.body || !place || !micRef.current) return;
    const key = `${place.left},${place.top}`;
    if (measuredFor.current?.key === key && measuredFor.current.host === host) return;
    measuredFor.current = { key, host };
    const rect = micRef.current.getBoundingClientRect();
    const dx = place.left - rect.left;
    const dy = place.top - rect.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    setNudge((n) => ({ host, x: (n.host === host ? n.x : 0) + dx, y: (n.host === host ? n.y : 0) + dy }));
  }, [host, place, micRef]);
  const shift = nudge.host === host ? nudge : { x: 0, y: 0 };
  const style = place
    ? { top: place.top + shift.y, left: place.left + shift.x, width: size, height: size }
    : { bottom: "var(--admin-float-bottom, 16px)", right: 16, width: 40, height: 40 };
  // The recording pill (level bars + timer + Cancel) sits just to the left of the mic.
  const pillStyle = place
    ? { top: place.top + shift.y + Math.max(0, (size - 26) / 2), left: place.left + shift.x - 6, transform: "translateX(-100%)" }
    : { bottom: "calc(var(--admin-float-bottom, 16px) + 6px)", right: 64 };
  // The live preview sits above the mic when recording so it never overlaps the recording pill.
  const bubbleStyle = place
    ? { top: Math.max(8, place.top + shift.y - 54), left: place.left + shift.x + size, maxWidth: Math.max(120, Math.min(260, place.room + size)), transform: "translateX(-100%)" }
    : { bottom: "calc(var(--admin-float-bottom, 16px) + 48px)", right: 16, maxWidth: 224 };
  const statusPill = (
    <DictationStatusPill
      starting={isStarting}
      recording={listening}
      elapsedSeconds={elapsedSeconds}
      audioLevel={audioLevel}
      onCancel={onCancel}
      migrated
    />
  );
  const iconSize = size <= 28 ? 14 : 16;
  return createPortal(
    <>
    {liveText && listening ? (
      <div className="fixed pointer-events-none" style={{ ...bubbleStyle, zIndex: Z_INDEX }}>
        <LiveWordsBubble text={liveText} migrated />
      </div>
    ) : null}
    {listening || isStarting ? (
      <div className="fixed" style={{ ...pillStyle, zIndex: Z_INDEX }}>{statusPill}</div>
    ) : null}
    <button
      ref={micRef}
      type="button"
      data-focused-box-mic="true"
      // The mic must not take focus from the box: that would close the caret the words go to.
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onTap}
      disabled={uploading}
      aria-busy={isStarting || uploading || undefined}
      aria-pressed={listening}
      aria-label={label}
      title={`${label} (Option+Shift+D)`}
      className={
        "fixed inline-flex items-center justify-center rounded-full border border-zinc-300 p-0 shadow-sm " +
        (listening ? "bg-zinc-900 text-white" : "bg-white text-zinc-900 hover:bg-zinc-50") +
        (isStarting || uploading ? " animate-pulse" : "")
      }
      style={{ ...style, zIndex: Z_INDEX }}
    >
      {listening ? <MicOff size={iconSize} strokeWidth={2.2} aria-hidden="true" /> : <Mic size={iconSize} strokeWidth={2.2} aria-hidden="true" />}
    </button>
    </>,
    host,
  );
}

// The mic is rendered into a zero-layout container placed right after the box, so it is the very next
// stop in DOM order: Tab from the box reaches it, Shift+Tab from it returns, and useModalFocus (which
// cycles DOM order inside a dialog panel) includes it. Created when the mic shows for a box, removed
// when it hides, the box changes or the box leaves the page.
function useAnchorAfter(box, active) {
  const [anchor, setAnchor] = useState(null);
  useLayoutEffect(() => {
    if (!box || !active || !box.isConnected) {
      setAnchor(null);
      return undefined;
    }
    const el = document.createElement("span");
    el.style.display = "contents";
    el.setAttribute("data-focused-box-mic-anchor", "true");
    box.after(el);
    setAnchor(el);
    return () => {
      el.remove();
      setAnchor(null);
    };
  }, [box, active]);
  return anchor;
}

function pickMicHost(anchor, busy, fallback) {
  if (anchor?.isConnected) return anchor;
  return busy ? fallback : null;
}

function useAbandonOnGone(recording, uploading, abandon, setNotice) {
  const phaseRef = useRef({});
  phaseRef.current = { recording, uploading };
  return useCallback(() => {
    if (!phaseRef.current.recording || phaseRef.current.uploading) return;
    abandon();
    setNotice(NOTICES.gone);
  }, [abandon, setNotice]);
}

function useAutoClearNotice(notice, setNotice) {
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice, setNotice]);
}

function UndoToast({ undoEntry, notice, onUndo }) {
  const toastHost = undoEntry?.el ? hostFor(undoEntry.el) : null;
  if (!undoEntry || notice || !toastHost) return null;
  return createPortal(
    <div
      className="fixed left-1/2 -translate-x-1/2 z-[1200] flex items-center gap-2 rounded-full bg-zinc-900 px-3 py-1.5 text-12 text-white shadow-md"
      style={{ bottom: "var(--admin-float-bottom, 16px)" }}
      data-testid="focused-mic-undo"
    >
      <span>Dictation inserted</span>
      <button type="button" className="font-semibold underline" onMouseDown={(e) => e.preventDefault()} onClick={onUndo}>
        Undo
      </button>
    </div>,
    toastHost,
  );
}

function buildBoxDictationContext(pageData, pinned, focused) {
  return {
    customerId: pageData?.customer_id ? String(pageData.customer_id) : undefined,
    serviceId: pageData?.appointment_id ? String(pageData.appointment_id) : undefined,
    channel: detectDictationChannel(pinned || focused, pageData),
  };
}

function useBoxUndo() {
  const [undoEntry, setUndoEntry] = useState(null);
  useAutoClearNotice(undoEntry, setUndoEntry);
  useEffect(() => {
    const el = undoEntry?.el;
    if (!el) return undefined;
    const onInput = () => {
      if (el.value !== undoEntry.afterValue) setUndoEntry(null);
    };
    el.addEventListener("input", onInput);
    return () => el.removeEventListener("input", onInput);
  }, [undoEntry]);
  const handleUndo = useCallback(() => {
    if (!undoEntry) return;
    if (undoEntry.el?.isConnected && undoEntry.el.value === undoEntry.afterValue) {
      restoreBoxValue(undoEntry.el, undoEntry.prevValue);
    }
    setUndoEntry(null);
  }, [undoEntry]);
  return { undoEntry, setUndoEntry, handleUndo };
}

function FocusedBoxMicInner() {
  const pageData = useIntelligenceBarPageData();
  const micRef = useRef(null);
  const focused = useFocusedBox(micRef);
  const sessionRef = useRef(null);
  const [pinned, setPinned] = useState(null);
  const [notice, setNotice] = useState(null);
  const { undoEntry, setUndoEntry, handleUndo } = useBoxUndo();
  const dictationContext = buildBoxDictationContext(pageData, pinned, focused);

  const onTranscript = useCallback((text) => {
    const session = sessionRef.current;
    if (!session) return;
    const prevValue = session.el?.value ?? "";
    const result = insertDictatedText(session.el, text, session.selection);
    if (!result.ok) setNotice(NOTICES[result.reason]);
    else if (text) setUndoEntry({ el: session.el, prevValue, afterValue: session.el?.value ?? "" });
  }, [setUndoEntry]);
  const resendWanted = useCallback(() => canAcceptDictatedText(sessionRef.current?.el, sessionRef.current?.selection), []);
  const { listening, recording, starting, uploading, toggle, abandon, mode, supported, liveText, audioLevel, elapsedSeconds } = useSpeechDictation(onTranscript, { dictationContext, resendWanted });
  const uploadMode = supported && mode === "upload";
  const busy = uploadMode && (starting || listening || uploading);

  const pendingId = useId();
  useEffect(() => {
    setDictationPending(pendingId, busy);
    return () => setDictationPending(pendingId, false);
  }, [busy, pendingId]);

  useEffect(() => {
    if (busy) return;
    sessionRef.current = null;
    setPinned(null);
  }, [busy]);

  useAutoClearNotice(notice, setNotice);

  const holdNotice = useCallback(() => setNotice(NOTICES.wait), []);
  useHoldActions(pinned, busy, holdNotice);

  const activeCapture = starting || listening;
  // The box left the page. Still recording: abandon the clip (nothing is sent or transcribed) and say so.
  // Already transcribing: the upload finishes and insertDictatedText drops the words with the same notice.
  const onGone = useAbandonOnGone(activeCapture, uploading, abandon, setNotice);

  const target = busy ? pinned : focused;
  const place = useBoxPlace(target, busy ? onGone : undefined);
  const host = hostFor(target);
  const show = Boolean(busy || (focused && place));
  const anchor = useAnchorAfter(show ? target : null, show);
  // The mic's own host: the container after its box. If that box is gone (an upload still running),
  // the mic falls back to the notice host so the state stays visible.
  const micHost = pickMicHost(anchor, busy, host);

  const onTap = useCallback(() => {
    if (!sessionRef.current && focused) {
      sessionRef.current = { el: focused, selection: readSelection(focused) };
      setPinned(focused);
    }
    toggle();
  }, [focused, toggle]);

  useDictationShortcuts({
    canStart: Boolean(uploadMode && !busy && focused && place),
    canStop: Boolean(uploadMode && activeCapture),
    onTap,
    onCancel: abandon,
  });

  if (!uploadMode) return <Notice message={notice} host={host} />;
  return (
    <>
      {show && micHost ? (
        <MicButton
          micRef={micRef}
          host={micHost}
          place={place}
          starting={starting}
          listening={recording}
          uploading={uploading}
          liveText={liveText}
          audioLevel={audioLevel}
          elapsedSeconds={elapsedSeconds}
          onTap={onTap}
          onCancel={abandon}
        />
      ) : null}
      <Notice message={notice} host={host} />
      <UndoToast undoEntry={undoEntry} notice={notice} onUndo={handleUndo} />
    </>
  );
}

export default function FocusedBoxMic() {
  const available = useServerDictation();
  return available ? <FocusedBoxMicInner /> : null;
}
