// admin-ui-standard: v1
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { searchWords, spokenSearch } from "../../lib/spokenSearch";
import { Button } from "../ui";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { checkServerDictation, refreshServerDictation, tidyDictationText } from "../../hooks/serverDictation";
import { readToken } from "../../hooks/useServerDictationMode";
import { setDictationPending } from "../../hooks/dictationPending";
import { dictationButtonLabel, MicGlyph } from "../tech/DictationButton";
import DictationTalkBar, { talkBarPhase } from "../tech/DictationTalkBar";
import { DictationRetryBar, PendingInsertBar } from "./SmsDictationAssist";
import { useIntelligenceBarPageData } from "../../hooks/useIntelligenceBarPageData";
import { DICTATED_EVENT, boxFits, canAcceptDictatedText, detectDictationChannel, insertDictatedText, isBoxOpen, isEligibleBox, isSearchBar, isSingleLineInput, readSelection, restoreBoxValue } from "../../lib/dictationInsert";
import { boxArea, fitsUncut, insideArea, isCovered, onScrollRest } from "../../lib/rideWithBox";

// One Waves mic for every staff multi-line text box that has none of its own
// (GATE_SERVER_DICTATION). AdminLayoutV2 mounts it once. While an eligible
// box has focus, a small mic sits inside its bottom-right corner; a tap records
// a clip, our server transcribes it (the same route and word list as every other
// staff mic), and the words go in at the caret the box had at the tap.
// Boxes with their own mic carry `data-own-mic`; `data-no-dictation` opts out.

const Z_INDEX = 10000; // above the modals (9999) the staff pages use
const RIDE_Z = 3; // inside the box's own area: over the box, under the page's bars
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

// True when the mic may not sit beside the box: a control is already there, or the box is a search bar.
function besideTaken(x, y, el) {
  if (isSearchBar(el)) return true;
  if (typeof document.elementsFromPoint !== "function") return false;
  return document.elementsFromPoint(x, y).some(
    (node) => node !== el && !node.closest?.("[data-focused-box-mic]") && Boolean(node.closest?.('button, a, input, select, textarea, [role="button"]')),
  );
}

/** The mic's position in the window and host box rect, or null when off screen or too small. */
function placeFor(el, clippers) {
  const rect = el.getBoundingClientRect();
  if (!boxFits(rect, el)) return null;
  // The iOS keyboard can pan the visible area down the page, so its top is not always 0.
  const { offsetTop: viewTop, height: viewHeight } = window.visualViewport || { offsetTop: 0, height: window.innerHeight };
  const viewBottom = viewTop + viewHeight;
  const box = {
    boxLeft: rect.left,
    boxTop: rect.top,
    roomAbove: rect.top - viewTop,
    boxBottom: Math.min(rect.bottom, viewBottom),
    boxWidth: rect.width,
    boxHeight: rect.height,
    viewBottom,
  };
  if (isSingleLineInput(el)) {
    const size = 28;
    const top = rect.top + (rect.height - size) / 2;
    if (top < 0 || top + size > viewBottom || rect.right < 0 || rect.left > window.innerWidth) return null;
    // A search bar always carries the mic inside its right edge (owner 2026-12-22). Other one-line boxes place it beside
    // the input when viewport space is clear, and inside if an adjacent button sits there.
    const outsideLeft = rect.right + 6;
    const canSitOutside = outsideLeft + size <= window.innerWidth - 4 && !besideTaken(outsideLeft + size / 2, top + size / 2, el)
      && fitsUncut(clippers, { left: outsideLeft, top, width: size, height: size });
    const left = canSitOutside ? outsideLeft : rect.right - size - 6;
    return { top, left, size, room: rect.width, singleLine: true, ...box };
  }
  const size = rect.height >= 96 ? 40 : 32;
  const bottom = Math.min(rect.bottom, viewBottom);
  const top = bottom - size - 6;
  if (top < Math.max(rect.top, 0) || rect.right < 0 || rect.left > window.innerWidth) return null;
  return { top, left: rect.right - size - HANDLE_CLEARANCE, size, room: rect.width - size - HANDLE_CLEARANCE - 16, singleLine: false, ...box };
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

// The same place inside the box's own scrolling area, where the mic (`rideTop`, `rideLeft`) and, when nothing
// would cut it off, the recording bar (`barTop`, `barLeft`) scroll with the box by themselves.
function placeInArea(el, { area, clippers }) {
  const place = placeFor(el, clippers);
  if (!place) return null;
  const mic = insideArea(area, place);
  const spot = talkBarStyleFor(place, { x: 0, y: 0 });
  const barBox = { ...spot, height: DOCKED_BAR_H };
  const bar = fitsUncut(clippers, barBox) && !isCovered({ area, clippers }, barBox) ? insideArea(area, spot) : null;
  return { ...place, rideTop: mic.top, rideLeft: mic.left, barTop: bar?.top, barLeft: bar?.left };
}

// The mic's own place. Scrolling moves it with its box, so it is measured again only once the scroll rests;
// a recording bar that had to float over the page still follows every frame.
function useRidingPlace(el, onGone, floating) {
  const [place, setPlace] = useState(null);
  const latest = useRef({});
  latest.current = { onGone, follow: floating && place?.barTop === undefined };
  useLayoutEffect(() => {
    if (!el?.isConnected) {
      setPlace(null);
      return undefined;
    }
    const spot = boxArea(el);
    const stop = watchBox(el, () => {
      const open = isBoxOpen(el);
      if (!open) latest.current.onGone?.(el);
      return open && isEligibleBox(el) ? placeInArea(el, spot) : null;
    }, setPlace, () => latest.current.follow);
    return () => { stop(); spot.release(); };
  }, [el]);
  return place;
}

const samePlace = (a, b) => Boolean(a && b && Object.keys(b).every((key) => a[key] === b[key]));

// Measures now, on resize, on the box's own size changes and on layout shifts nothing else announces (a slow
// check). A scroll measures every frame while `follow()` is true, otherwise once it rests.
function watchBox(el, measure, setPlace, follow) {
  let frame = 0;
  const update = () => {
    frame = 0;
    const next = measure();
    setPlace((prev) => (samePlace(prev, next) ? prev : next));
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
  const rest = onScrollRest(schedule);
  const onScroll = () => (follow() ? schedule() : rest.moved());
  const onSlow = () => { if (!rest.moving()) schedule(); };
  update();
  const viewport = window.visualViewport;
  window.addEventListener("scroll", onScroll, true);
  viewport?.addEventListener("scroll", onScroll);
  window.addEventListener("resize", schedule);
  viewport?.addEventListener("resize", schedule);
  el.addEventListener("input", schedule);
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
  observer?.observe(el);
  const slow = setInterval(onSlow, 300);
  return () => {
    cancelAnimationFrame(frame);
    rest.stop();
    window.removeEventListener("scroll", onScroll, true);
    viewport?.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", schedule);
    viewport?.removeEventListener("resize", schedule);
    el.removeEventListener("input", schedule);
    observer?.disconnect();
    clearInterval(slow);
  };
}

// The window place of `el`, for a card that floats over the page beside it.
function useBoxPlace(el) {
  const [place, setPlace] = useState(() => (isBoxOpen(el) && isEligibleBox(el) ? placeFor(el, []) : null));
  useEffect(() => {
    if (!el) {
      setPlace(null);
      return undefined;
    }
    return watchBox(el, () => (isBoxOpen(el) && isEligibleBox(el) ? placeFor(el, []) : null), setPlace, () => true);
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
      data-focused-box-mic="true"
      className="waves-dictation-card fixed left-1/2 -translate-x-1/2 max-w-[90vw] px-3.5 py-2.5 text-ui-body shadow-md"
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

const DOCKED_BAR_H = 54;

function talkBarStyleFor(place, shift) {
  if (!place) {
    return { bottom: "var(--admin-float-bottom, 16px)", left: 8, right: 8, maxWidth: 420, margin: "0 auto", zIndex: Z_INDEX };
  }
  const viewWidth = typeof window !== "undefined" ? window.innerWidth : 390;
  const maxWidth = Math.max(200, viewWidth - 16);
  const width = Math.min(maxWidth, Math.max(220, place.boxWidth));
  const rawLeft = place.boxLeft + shift.x;
  const left = Math.max(8, Math.min(viewWidth - width - 8, rawLeft));
  const rawTop = place.singleLine
    ? place.boxTop + (place.boxHeight - DOCKED_BAR_H) / 2 + shift.y
    : place.boxBottom - DOCKED_BAR_H + shift.y;
  const top = Math.max(8, Math.min(place.viewBottom - DOCKED_BAR_H - 8, rawTop));
  return { top, left, width, zIndex: Z_INDEX };
}

// A dialog with a transform makes `fixed` relative to itself: measure once per place and shift back.
// `edge` is the side of the node that `target.top` names.
function useFixedShift(ref, host, target, phase, edge = "top") {
  const [nudge, setNudge] = useState({ host, x: 0, y: 0 });
  const measuredFor = useRef(null);
  const left = target?.left;
  const top = target?.top;
  useLayoutEffect(() => {
    if (host === document.body || left === undefined || !ref.current) return;
    const key = `${left},${top},${phase}`;
    if (measuredFor.current?.key === key && measuredFor.current.host === host) return;
    measuredFor.current = { key, host };
    const rect = ref.current.getBoundingClientRect();
    const dx = left - rect.left;
    const dy = top - rect[edge];
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    setNudge((n) => ({ host, x: (n.host === host ? n.x : 0) + dx, y: (n.host === host ? n.y : 0) + dy }));
  }, [host, left, top, phase, edge, ref]);
  return nudge.host === host ? nudge : { x: 0, y: 0 };
}

const CARD_ROOM = 120; // the tallest card (two lines and its buttons) plus its gap

/**
 * A dictation card (Undo, retry, pending words) sits just above a multi-line box, so it never covers
 * the words or the button under them. With no room above, or for a one-line box, it floats at the bottom.
 */
function BoxCard({ el, host, className = "", children, ...rest }) {
  const ref = useRef(null);
  const place = useBoxPlace(el);
  const above = Boolean(place && !place.singleLine && place.roomAbove >= CARD_ROOM);
  const width = above ? Math.min(window.innerWidth - 16, Math.max(320, Math.min(420, place.boxWidth))) : 0;
  const target = above ? { left: Math.max(8, Math.min(window.innerWidth - width - 8, place.boxLeft)), top: place.boxTop - 6 } : null;
  const shift = useFixedShift(ref, host, target, "card", "bottom");
  const style = target
    ? { left: target.left + shift.x, top: target.top + shift.y, width, transform: "translateY(-100%)" }
    : { left: "50%", bottom: "var(--admin-float-bottom, 16px)", width: "min(92vw, 420px)", transform: "translateX(-50%)" };
  return createPortal(
    <div ref={ref} data-focused-box-mic="true" className={`fixed box-border ${className}`} style={{ ...style, zIndex: Z_INDEX }} {...rest}>
      {children}
    </div>,
    host,
  );
}

function MicButton({ micRef, host, anchored, place, starting, listening, uploading, liveText, audioLevel, elapsedSeconds, onTap, onCancel }) {
  const isStarting = Boolean(starting && !listening);
  const phase = talkBarPhase({ starting: isStarting, recording: listening, uploading });
  const label = dictationButtonLabel({ starting, uploading, listening, title: "Dictate into this box" });
  const size = place?.size || 40;
  // Beside its box the bar scrolls with it. When the box leaves the screen, or something would cut the bar off,
  // it floats over the page instead, so a recording can always be finished or cancelled.
  const rides = Boolean(anchored && place?.barTop !== undefined);
  const floating = phase && place && !rides ? talkBarStyleFor(place, { x: 0, y: 0 }) : null;
  const shift = useFixedShift(micRef, host, floating, phase || "idle");

  if (phase) {
    return createPortal(
      <div
        ref={micRef}
        data-focused-box-mic="true"
        className={rides ? "absolute" : "fixed"}
        style={rides ? { ...talkBarStyleFor(place, shift), top: place.barTop, left: place.barLeft, zIndex: RIDE_Z } : talkBarStyleFor(place, shift)}
      >
        <DictationTalkBar
          phase={phase}
          size="slim"
          docked
          preserveFocus
          elapsedSeconds={elapsedSeconds}
          audioLevel={audioLevel}
          liveText={liveText}
          onCancel={onCancel}
          onFinish={onTap}
        />
      </div>,
      host,
    );
  }

  if (!place) return null;
  const iconSize = size <= 28 ? 14 : 16;
  return createPortal(
    <button
      ref={micRef}
      type="button"
      data-focused-box-mic="true"
      // The mic must not take focus from the box: that would close the caret the words go to.
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onTap}
      aria-pressed={false}
      aria-label={label}
      title={`${label} (Option+Shift+D)`}
      className="ui-mic absolute shadow-sm"
      style={{ top: place.rideTop, left: place.rideLeft, "--mic-size": `${size}px`, zIndex: RIDE_Z }}
    >
      <MicGlyph size={iconSize} />
    </button>,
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

function UndoToast({ undoEntry, notice, busy, failedClip, pendingInsert, tidyAvailable, tidying, onTidy, onUseRaw, onUndo }) {
  const toastHost = undoEntry?.el ? hostFor(undoEntry.el) : null;
  if (!toastHost || [notice, failedClip, pendingInsert, busy && !tidying].some(Boolean)) return null;
  const showTidy = Boolean(tidyAvailable && !undoEntry.tidied && undoEntry.snippet);
  const keepFocus = (e) => e.preventDefault();
  return (
    <BoxCard el={undoEntry.el} host={toastHost} className="waves-dictation-card flex items-center gap-2 px-3.5 py-2 text-ui-body shadow-md" data-testid="focused-mic-undo">
      <span className="mr-auto font-medium">Dictation inserted</span>
      {showTidy && (
        <Button type="button" size="sm" variant="primary" data-testid="focused-mic-tidy" loading={tidying || undefined} disabled={tidying} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={onTidy}>
          {tidying ? "Tidying…" : "Tidy"}
        </Button>
      )}
      {undoEntry.tidied && undoEntry.rawValue && (
        <Button type="button" size="sm" variant="ghost" disabled={tidying} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={onUseRaw}>
          Use raw
        </Button>
      )}
      <Button type="button" size="sm" variant="ghost" disabled={tidying} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={onUndo}>
        Undo
      </Button>
    </BoxCard>
  );
}

function FloatingAssistBar({ el, host, failedClip, uploading, onRetry, onDiscardRetry, pendingInsert, onApplyPending, onDiscardPending }) {
  const validPending = pendingInsert?.el?.isConnected ? pendingInsert : null;
  const activeHost = validPending ? hostFor(validPending.el) : host;
  if (!activeHost || (!failedClip && !validPending)) return null;
  return (
    <BoxCard el={validPending?.el || el} host={activeHost}>
      <DictationRetryBar failedClip={failedClip} busy={uploading} onRetry={onRetry} onDiscard={onDiscardRetry} testId="focused-mic-retry-bar" />
      {validPending && (
        <PendingInsertBar label="Box edited while transcribing" busy={uploading} onInsert={onApplyPending} onDiscard={onDiscardPending} testId="focused-mic-pending-insert-bar" />
      )}
    </BoxCard>
  );
}

function buildBoxDictationContext(pageData, pinned, focused) {
  const activeEl = pinned || focused;
  const attr = (name) => activeEl?.getAttribute?.(name) || undefined;
  const customerId = attr("data-dictation-customer-id");
  const phone = attr("data-dictation-phone");
  if (attr("data-dictation-channel") === "sms") {
    return { customerId, phone, serviceId: undefined, channel: "sms" };
  }
  return {
    customerId: customerId || (pageData?.customer_id ? String(pageData.customer_id) : undefined),
    phone,
    serviceId: pageData?.appointment_id ? String(pageData.appointment_id) : undefined,
    channel: detectDictationChannel(activeEl, pageData),
  };
}

function entryStillMatches(entry) {
  return Boolean(entry?.el?.isConnected && entry.el.value === entry.afterValue);
}

function useBoxTidy({ undoEntry, setUndoEntry, mutatingRef }) {
  const [tidying, setTidying] = useState(false);
  const reqIdRef = useRef(0);
  const abortRef = useRef(null);
  const cancelPending = useCallback(() => {
    reqIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);
  useEffect(() => () => cancelPending(), [cancelPending]);
  useEffect(() => { if (!undoEntry) { cancelPending(); setTidying(false); } }, [cancelPending, undoEntry]);

  const handleTidy = useCallback(async () => {
    if (!undoEntry || undoEntry.tidied || tidying || !undoEntry.snippet) return;
    const entry = undoEntry;
    if (!entryStillMatches(entry)) { setUndoEntry(null); return; }
    cancelPending();
    const reqId = reqIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setTidying(true);
    try {
      const res = await tidyDictationText(entry.snippet, entry.context || {}, readToken(), controller.signal);
      if (reqIdRef.current !== reqId || !res?.text || !entryStillMatches(entry)) return;
      if (res.text === entry.snippet) { setUndoEntry({ ...entry, tidied: true }); return; }
      mutatingRef.current = true;
      let inserted;
      try {
        restoreBoxValue(entry.el, entry.prevValue);
        inserted = insertDictatedText(entry.el, res.text, entry.selection);
      } finally {
        mutatingRef.current = false;
      }
      if (inserted.ok) setUndoEntry({ ...entry, afterValue: entry.el.value, rawValue: entry.rawValue || entry.afterValue, snippet: res.text, tidied: true });
    } finally {
      if (reqIdRef.current === reqId) { abortRef.current = null; setTidying(false); }
    }
  }, [cancelPending, mutatingRef, setUndoEntry, tidying, undoEntry]);

  return { tidying, handleTidy };
}

const contextSignature = (ctx) => `${ctx?.customerId || ""}|${ctx?.serviceId || ""}|${ctx?.phone || ""}|${ctx?.channel || ""}`;

function useBoxUndo(pageData, setNotice) {
  const [undoEntry, setUndoEntry] = useState(null);
  const [pendingInsert, setPendingInsert] = useState(null);
  const mutatingRef = useRef(false);
  const { tidying, handleTidy } = useBoxTidy({ undoEntry, setUndoEntry, mutatingRef });
  useAutoClearNotice(undoEntry && !tidying ? undoEntry : null, setUndoEntry);
  useEffect(() => { setPendingInsert(null); }, [pageData?.customer_id, pageData?.appointment_id]);
  useEffect(() => {
    const el = undoEntry?.el;
    if (!el) return undefined;
    const onInput = () => {
      if (!mutatingRef.current && el.value !== undoEntry.afterValue) setUndoEntry(null);
    };
    el.addEventListener("input", onInput);
    return () => el.removeEventListener("input", onInput);
  }, [undoEntry]);
  const insertNow = useCallback((el, text, selection, context) => {
    const prevValue = el?.value ?? "";
    const result = insertDictatedText(el, text, selection);
    if (!result.ok) setNotice(NOTICES[result.reason]);
    else if (text) {
      setUndoEntry({ el, prevValue, afterValue: el?.value ?? "", rawValue: null, snippet: text, selection, context, tidied: false });
      el.dispatchEvent(new Event(DICTATED_EVENT, { bubbles: true }));
    }
    return result.ok;
  }, [setNotice]);
  const applyPendingInsert = useCallback(() => {
    if (!pendingInsert) return;
    const { el, text, context } = pendingInsert;
    if (contextSignature(buildBoxDictationContext(pageData, null, el)) !== contextSignature(context)) {
      setPendingInsert(null);
      return;
    }
    const prev = el?.value ?? "";
    if (insertNow(el, text, el ? { start: prev.length, end: prev.length, value: prev } : null, context)) {
      setPendingInsert(null);
    }
  }, [insertNow, pageData, pendingInsert]);
  const clearUndo = useCallback(() => setUndoEntry(null), []);
  const handleUndo = useCallback(() => {
    if (!undoEntry) return;
    if (undoEntry.el?.isConnected && undoEntry.el.value === undoEntry.afterValue) restoreBoxValue(undoEntry.el, undoEntry.prevValue);
    setUndoEntry(null);
  }, [undoEntry]);
  const handleUseRaw = useCallback(() => {
    if (!undoEntry?.rawValue) return;
    if (undoEntry.el?.isConnected && undoEntry.el.value === undoEntry.afterValue) restoreBoxValue(undoEntry.el, undoEntry.rawValue);
    setUndoEntry(null);
  }, [undoEntry]);
  return { undoEntry, clearUndo, pendingInsert, setPendingInsert, insertNow, applyPendingInsert, tidying, handleTidy, handleUseRaw, handleUndo };
}

function boxMicFlags(dict, tidying, { pinned, focused, undoEl }) {
  const uploadMode = dict.supported && dict.mode === "upload";
  const activeCapture = dict.starting || dict.listening;
  const busy = uploadMode && (activeCapture || dict.uploading || tidying);
  const holdBox = busy || Boolean(dict.failedClip);
  const target = busy ? pinned : focused;
  const hostEl = target || pinned || undoEl;
  const actionBox = tidying ? undoEl : pinned;
  return { uploadMode, activeCapture, busy, holdBox, target, hostEl, actionBox };
}

function FocusedBoxMicInner() {
  const pageData = useIntelligenceBarPageData();
  const micRef = useRef(null);
  const focused = useFocusedBox(micRef);
  const sessionRef = useRef(null);
  const [pinned, setPinned] = useState(null);
  const [notice, setNotice] = useState(null);
  const busyRef = useRef(false);
  const dictationContext = buildBoxDictationContext(pageData, busyRef.current ? pinned : null, focused || pinned);
  const { undoEntry, clearUndo, pendingInsert, setPendingInsert, insertNow, applyPendingInsert, tidying, handleTidy, handleUseRaw, handleUndo } = useBoxUndo(pageData, setNotice);

  const onTranscript = useCallback((text) => {
    const session = sessionRef.current;
    if (!session) return;
    if (isBoxOpen(session.el) && session.selection && session.el.value !== session.selection.value && text) {
      setPendingInsert({ el: session.el, text: isSearchBar(session.el) ? searchWords(text).words : text, context: session.context });
      return;
    }
    if (isSearchBar(session.el) && text) {
      const { handled, words, whole } = spokenSearch(session.el, text);
      if (handled) return;
      const all = { start: 0, end: session.el.value.length, value: session.el.value };
      insertNow(session.el, words, whole ? all : session.selection, session.context);
      return;
    }
    insertNow(session.el, text, session.selection, session.context);
  }, [insertNow, setPendingInsert]);
  const resendWanted = useCallback(() => canAcceptDictatedText(sessionRef.current?.el, sessionRef.current?.selection), []);
  const dict = useSpeechDictation(onTranscript, { dictationContext, resendWanted, inlineRetry: true });
  const { uploadMode, activeCapture, busy, holdBox, target, hostEl, actionBox } = boxMicFlags(dict, tidying, { pinned, focused, undoEl: undoEntry?.el });
  busyRef.current = busy;

  const pendingId = useId();
  useEffect(() => { setDictationPending(pendingId, busy); return () => setDictationPending(pendingId, false); }, [busy, pendingId]);
  useEffect(() => { if (!holdBox) { sessionRef.current = null; setPinned(null); } }, [holdBox]);
  useAutoClearNotice(notice, setNotice);
  const holdNotice = useCallback(() => setNotice(NOTICES.wait), []);
  useHoldActions(actionBox, busy, holdNotice);

  const onGone = useAbandonOnGone(activeCapture, dict.uploading, dict.abandon, setNotice);
  const place = useRidingPlace(target, holdBox ? onGone : undefined, busy);
  const host = hostFor(hostEl);
  const show = Boolean(busy || (focused && place));
  const micHost = pickMicHost(useAnchorAfter(show ? target : null, show), busy, host);

  const onTap = useCallback(() => {
    if (tidying) return;
    if (!activeCapture && !dict.uploading && focused) {
      sessionRef.current = { el: focused, selection: readSelection(focused), context: buildBoxDictationContext(pageData, null, focused) };
      setPinned(focused);
      clearUndo();
    }
    setPendingInsert(null);
    dict.toggle();
  }, [activeCapture, clearUndo, dict, focused, pageData, setPendingInsert, tidying]);

  useDictationShortcuts({ canStart: Boolean(uploadMode && !busy && focused && place), canStop: Boolean(uploadMode && activeCapture), onTap, onCancel: dict.abandon });

  const assist = (
    <>
      <Notice message={notice} host={host} />
      <FloatingAssistBar el={hostEl} host={host} failedClip={dict.failedClip} uploading={dict.uploading} onRetry={dict.retryFailedClip} onDiscardRetry={dict.discardFailedClip} pendingInsert={pendingInsert} onApplyPending={applyPendingInsert} onDiscardPending={() => setPendingInsert(null)} />
    </>
  );
  if (!uploadMode) return assist;
  return (
    <>
      {show && micHost ? (
        <MicButton micRef={micRef} host={micHost} anchored={micHost !== host} place={place} starting={dict.starting} listening={dict.recording} uploading={dict.uploading || tidying} liveText={dict.liveText} audioLevel={dict.audioLevel} elapsedSeconds={dict.elapsedSeconds} onTap={onTap} onCancel={dict.abandon} />
      ) : null}
      {assist}
      <UndoToast undoEntry={undoEntry} notice={notice} busy={busy} failedClip={dict.failedClip} pendingInsert={pendingInsert} tidyAvailable={dict.tidyAvailable} tidying={tidying} onTidy={handleTidy} onUseRaw={handleUseRaw} onUndo={handleUndo} />
    </>
  );
}

export default function FocusedBoxMic() {
  const available = useServerDictation();
  return available ? <FocusedBoxMicInner /> : null;
}
