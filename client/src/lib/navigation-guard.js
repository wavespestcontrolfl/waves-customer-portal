// Smallest shared choke point for a control that leaves the WHOLE app —
// sign-out (AdminLayoutV2's handleLogout, shared by the legacy sidebar
// button and AdminWorkspaceNavigation's own Sign out button) is the first
// one — and therefore can't be reached by a page's own in-app guards
// (CustomersPageV2's guardLink/guardHistory/guardNavigateAway, a profile's
// own tab/close guard, …), since those only see popstate and <a href>
// clicks that stay inside the app.
//
// The page with something at stake (today only CustomersPageV2) sets the one
// guard while mounted and clears it on unmount; a control that navigates
// away from everything (never just this page) asks confirmLeaveIfGuarded()
// first. The guard returns true when it's fine to proceed (nothing open, or
// the person just confirmed discarding it) and false to block the leave.
// Multiple mounted cards on one tab (e.g. VisitTimelineSettingsCard +
// ServiceCoverageSettingsTab) may each hold unsaved changes at the same time,
// so keep a Set of active guards rather than a single slot.
const activeGuards = new Set();

export function registerLeaveGuard(confirmLeave) {
  activeGuards.add(confirmLeave);
  return () => {
    activeGuards.delete(confirmLeave);
  };
}

// Settings registers one guard per dirty card. A tab switch can ask once
// for all those cards in the page's own dialog.
export function hasLeaveGuards() {
  return activeGuards.size > 0;
}

export function confirmLeaveIfGuarded() {
  for (const guard of activeGuards) {
    if (!guard()) return false;
  }
  return true;
}

// The browser's Back and Forward. React Router adds its popstate listener when
// <BrowserRouter> mounts. In Chrome a window's listeners run in the order they
// were added, a capture listener added later too, so only a listener added
// before the router's can keep a refused move from it. The app adds this one
// before it renders (main.jsx), and an editor's guard registers with it. A
// guard answers 0 to let the move through, or the history.go() step that
// undoes it.
const historyGuards = new Set();
let installed = false;
let restoring = false;

function onPopState(event) {
  // The step back after a refused move: the router never saw that move.
  if (restoring) {
    restoring = false;
    event.stopImmediatePropagation();
    return;
  }
  for (const guard of historyGuards) {
    const back = guard(event);
    if (back) {
      event.stopImmediatePropagation();
      restoring = true;
      window.history.go(back);
      return;
    }
  }
}

// A refused move between two hashes of one page also fires hashchange before the
// step back. A page that reads its tab from the hash must not follow it.
function onHashChange(event) {
  if (restoring) event.stopImmediatePropagation();
}

export function installHistoryGuard() {
  if (installed) return;
  installed = true;
  window.addEventListener("popstate", onPopState, true);
  window.addEventListener("hashchange", onHashChange, true);
}

// Where nothing added the listener first (a test, a preview page), the first
// guard adds it.
export function registerHistoryGuard(guard) {
  installHistoryGuard();
  historyGuards.add(guard);
  return () => {
    historyGuards.delete(guard);
  };
}
