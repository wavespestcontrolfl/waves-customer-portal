import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { registerReloadHold } from '../../lib/reloadHolds';

const NavigationLock = createContext(null);
// A locked visit step also holds the automatic reload of an out-of-date tab.
let busyLocks = 0;
registerReloadHold('visit-step', () => busyLocks > 0);

// Shared ref-counted handle for surfaces outside TechFieldShell (e.g.
// DispatchPageV2 closeout/checkout sheets) so they participate in the same
// 'visit-step' hold without overwriting TechNavigationLock's registration.
export function acquireVisitStepReloadHold() {
  let released = false;
  busyLocks += 1;
  return () => {
    if (released) return;
    released = true;
    busyLocks = Math.max(0, busyLocks - 1);
  };
}

function HistoryGuard({ lockedIndex }) {
  useLayoutEffect(() => {
    const guardHistory = (event) => {
      const current = lockedIndex.current;
      const next = event.state?.idx;
      if (!Number.isInteger(current) || !Number.isInteger(next) || current === next) return;
      event.stopImmediatePropagation();
      window.history.go(current - next);
    };
    window.addEventListener('popstate', guardHistory);
    return () => window.removeEventListener('popstate', guardHistory);
  }, [lockedIndex]);
  return null;
}

// The guard mounts BEFORE BrowserRouter's history listener. Window POP
// listeners run in registration order in Chromium, even with capture=true.
// Registering only after staff verification allows the route to unmount first.
export default function TechNavigationLock({ children }) {
  const [stepBusy, setNavigationBusy] = useState(false);
  // A staff message being sent holds the page apart from its own step, so neither releases the other.
  const [messageSending, setMessageSending] = useState(false);
  const navigationBusy = stepBusy || messageSending;
  const lockedIndex = useRef(null);
  useLayoutEffect(() => {
    lockedIndex.current = navigationBusy ? window.history.state?.idx : null;
    if (!navigationBusy) return undefined;
    busyLocks += 1;
    // Leaving this document has no router index to restore (direct/PWA
    // entry, reload, or closing the tab). Let the browser confirm departure.
    const guardUnload = (event) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', guardUnload);
    return () => {
      busyLocks -= 1;
      window.removeEventListener('beforeunload', guardUnload);
    };
  }, [navigationBusy]);
  return <NavigationLock.Provider value={{ navigationBusy, setNavigationBusy, setMessageSending }}>
    <HistoryGuard lockedIndex={lockedIndex} />
    {children}
  </NavigationLock.Provider>;
}

export function useTechNavigationLock() { return useContext(NavigationLock); }
