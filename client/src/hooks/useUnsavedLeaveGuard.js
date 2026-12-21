import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { registerLeaveGuard } from "../lib/navigation-guard";

// Guards an editor with unsaved state across all four departure channels:
// tab close / reload (beforeunload), app-wide sign-out (registerLeaveGuard),
// in-app anchor clicks (document click capture), and browser Back/Forward
// (popstate capture using BrowserRouter's history.state.idx).
// `samePageKeepsWork`: for a page whose other URLs leave the editor open, so
// only leaving the page asks. A function answers for one URL of the page, for a
// page where some of them close the editor.
export function useUnsavedLeaveGuard(dirty, message = "Leave with unsaved changes?", { samePageKeepsWork = false } = {}) {
  // This page's place in the history. A push inside the page fires no popstate,
  // so the place is read again after every settled route change.
  const { key } = useLocation();
  const entryIndex = useRef();
  useEffect(() => { entryIndex.current = window.history.state?.idx; }, [key]);
  const keepsWork = useRef(samePageKeepsWork);
  useEffect(() => { keepsWork.current = samePageKeepsWork; });
  useEffect(() => {
    if (!dirty) return undefined;
    const confirmLeave = () => window.confirm(message);
    const pagePath = window.location.pathname;
    const staysOpen = (url) => url.pathname === pagePath
      && (typeof keepsWork.current === "function" ? keepsWork.current(url) : keepsWork.current);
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
      if (staysOpen(new URL(link.href)) || (link.pathname === pagePath && link.hash && link.search === window.location.search)) return;
      if (!confirmLeave()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    let restoring = false;
    const guardHistory = (event) => {
      if (restoring) {
        restoring = false;
        event.stopImmediatePropagation();
        return;
      }
      const nextIndex = event.state?.idx;
      if (!Number.isInteger(entryIndex.current) || !Number.isInteger(nextIndex) || entryIndex.current === nextIndex) return;
      // The browser has already moved to the other URL here.
      if (staysOpen(new URL(window.location.href)) || confirmLeave()) {
        entryIndex.current = nextIndex;
        return;
      }
      event.stopImmediatePropagation();
      restoring = true;
      window.history.go(entryIndex.current - nextIndex);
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
  }, [dirty, message]);
}
