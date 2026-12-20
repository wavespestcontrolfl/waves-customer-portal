import { useEffect } from "react";
import { registerLeaveGuard } from "../lib/navigation-guard";

// Guards an editor with unsaved state across all four departure channels:
// tab close / reload (beforeunload), app-wide sign-out (registerLeaveGuard),
// in-app anchor clicks (document click capture), and browser Back/Forward
// (popstate capture using BrowserRouter's history.state.idx).
// `samePageKeepsWork`: for a page whose other URLs leave the editor open, so
// only leaving the page asks.
export function useUnsavedLeaveGuard(dirty, message = "Leave with unsaved changes?", { samePageKeepsWork = false } = {}) {
  useEffect(() => {
    if (!dirty) return undefined;
    const confirmLeave = () => window.confirm(message);
    const pagePath = window.location.pathname;
    const beforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const guardLink = (event) => {
      const link = event.target.closest?.("a[href]");
      // A new tab, a download, a phone number and another site do not come
      // through here: this page stays, or the browser asks by itself.
      if (!link || link.target === "_blank" || link.hasAttribute("download") || link.origin !== window.location.origin) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (link.pathname === pagePath && (samePageKeepsWork || (link.hash && link.search === window.location.search))) return;
      if (!confirmLeave()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    let entryIndex = window.history.state?.idx;
    let restoring = false;
    const guardHistory = (event) => {
      if (restoring) {
        restoring = false;
        event.stopImmediatePropagation();
        return;
      }
      const nextIndex = event.state?.idx;
      if (!Number.isInteger(entryIndex) || !Number.isInteger(nextIndex) || entryIndex === nextIndex) return;
      // The browser has already moved to the other URL here.
      if ((samePageKeepsWork && window.location.pathname === pagePath) || confirmLeave()) {
        entryIndex = nextIndex;
        return;
      }
      event.stopImmediatePropagation();
      restoring = true;
      window.history.go(entryIndex - nextIndex);
    };
    window.addEventListener("popstate", guardHistory, true);
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", guardLink, true);
    const unregister = registerLeaveGuard(confirmLeave);
    return () => {
      window.removeEventListener("popstate", guardHistory, true);
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", guardLink, true);
      unregister();
    };
  }, [dirty, message, samePageKeepsWork]);
}
