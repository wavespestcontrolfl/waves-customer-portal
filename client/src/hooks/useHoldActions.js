import { useEffect } from "react";

// Buttons that stay live while words are on the way: they leave the box, they do not read it.
// The whole label must be one of these words ("Save and close" is not): a longer label may send.
const SAFE_BUTTON = /^\s*(cancel|close|back|dismiss|discard|no thanks|×|x)( dialog| modal| window| panel)?\s*$/i;

// Where the mic and its notice are drawn: inside the box's own dialog when it has one, so the
// dialog's focus trap and its hidden-background markers (aria-hidden / inert) include the mic.
export function hostFor(el) {
  // [data-modal-panel] is the panel useModalFocus actually traps (ui/Dialog.jsx); its role=dialog wrapper is outside the trap.
  const dialog = el?.isConnected ? el.closest('[data-modal-panel], [role="dialog"], [aria-modal="true"]') : null;
  return dialog || document.body;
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
export function useHoldActions(box, active, onHeld) {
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
