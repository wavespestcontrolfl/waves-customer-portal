// admin-ui-standard: v1
import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';
import { Button } from './ui';
import { isAdminPath, isFieldPath } from '../lib/adminBookmarkMeta';
import { newerBuild, subscribePortalVersion } from '../lib/portalVersion';
import { browserOffline, noteMoveOutcome, pageLoadNote, reloadBlockerAtMove, reloadBlockers, reloadForNewBuild } from '../lib/portalReload';
import { notePageInView, notePageMove, onPageUse, usedOnPageInView } from '../lib/staleChunkReload';

// Wraps the route tree (App.jsx). At a page move that is due a reload
// (lib/portalReload.js) it shows `fallback` in place of the routes, so the old
// page closes and the new one does not start, then reloads. When something
// holds the reload, the routes come back and the Reload bar stays. The first
// page this tab loaded never reloads. The fallback drops nothing a move keeps:
// App.jsx starts every page fresh on its pathname, so a page move already drops
// what the old page held in React state. The admin frame stays mounted, and its
// unsent Ask Waves question holds the reload (useAskDraftHold). Work that outlives a move is in a module,
// in storage or in a send still running, and holds the reload
// (reloadHolds.js). A held move opens the next page in the old code. If the
// deploy removed that page's code, the stale-chunk reload obeys the same
// holds (staleChunkReload.js): the page waits for open work, then reloads
// once or shows its retry screen. Each move in view notes why its page did
// not reload, for the usage beacon (noteMoveOutcome, lib/portalReload.js).
export function PortalUpdateGate({ fallback, children }) {
  const { pathname } = useLocation();
  const navigationType = useNavigationType();
  // `origin`: the page the current move started from. A redirect is a
  // replace, as every <Navigate> in the routes is, and it continues that
  // move. So when the move started on a field page, its redirects leave that
  // page too: Today -> /admin -> the dashboard, Today -> /admin/leads ->
  // Pipeline. A replace after a use of the page continues the move too. A
  // use cannot tell a redirect from a replace the person caused: many
  // redirects wait first, for a sign-in check, their code or their data, and
  // a tap during that wait is a use. The staff layout renders no /admin
  // route, a redirect included, until its session check ends. So a page that
  // a replace opens keeps the rules of the move: a receipt that replaces a
  // payment page that Back from Today opened keeps Today's bar.
  // `from`: the page the move leaves, for the field-page rule. Once a move
  // leaves a field page, each replace after it keeps that page, until the
  // next push or Back: /admin -> Today -> the sign-in page -> the next page
  // leaves Today, as Today -> the sign-in page does.
  // `blocker`: why this page did not reload (lib/portalReload.js), null while
  // its move is due a reload. The page the tab loaded takes the page-load
  // note.
  const [gate, setGate] = useState(() => ({ pathname, origin: pathname, from: null, reloading: false, blocker: pageLoadNote() }));
  if (gate.pathname !== pathname) {
    const replace = navigationType === 'REPLACE';
    const origin = replace ? gate.origin : gate.pathname;
    const from = replace && isFieldPath(gate.from) ? gate.from : gate.pathname;
    // The stale-chunk reload follows the same rule (lib/staleChunkReload.js),
    // from this render on: the new page's code can fail before the move is
    // in view.
    notePageMove(from, pathname, origin);
    const blocker = reloadBlockerAtMove(pathname, Date.now(), from);
    setGate({ pathname, origin, from, reloading: blocker === null, blocker });
  }
  // A layout effect, so that no tap comes between the move and this note.
  useLayoutEffect(() => { notePageInView(gate.from, gate.pathname); }, [gate.from, gate.pathname]);
  // The usage beacon's note, once the move is in view. The router moves in a
  // transition: while the next page's code loads, the old page stays in view
  // and still sends beacons, and Back then drops that render. So a render
  // never notes. A layout effect runs before the page's own effects send its
  // beacon (AdminLayoutV2).
  useLayoutEffect(() => { noteMoveOutcome(gate.pathname, gate.blocker); }, [gate]);

  useEffect(() => {
    if (!gate.reloading) return undefined;
    let current = true;
    reloadForNewBuild({ current: () => current }).then((blocker) => {
      if (current && blocker) setGate((state) => (state === gate ? { ...state, reloading: false, blocker } : state));
    });
    return () => { current = false; };
  }, [gate]);

  return gate.reloading ? fallback : children;
}

const HOLD_TEXT = {
  saving: 'A save is still on its way.',
  request: 'A request is still on its way.',
  'email-draft': 'An email draft or send is still open.',
  'visit-step': 'A visit step is still in progress.',
  'tap-to-pay': 'A Tap to Pay payment is still open.',
  'card-payment': 'A card payment is still going through.',
  'card-on-file-charge': 'A saved-card charge is still going through.',
  'cash-tender': 'A cash payment is still being recorded.',
  'check-tender': 'A check payment is still being recorded.',
  'checkout-invoice-mint': 'A checkout invoice is still being prepared.',
  'in-person-card-handoff': 'An in-person card handoff is still being recorded.',
  'invoice-send': 'An invoice is still being sent.',
  'mark-prepaid': 'A prepaid credit is still being recorded.',
  'prepay-switch': 'A prepay switch is still being started.',
  'prepay-switch-abort': 'A prepay switch is still being cancelled.',
  'prepay-switch-collecting': 'A prepay switch payment is still open.',
  'prepay-switch-confirm': 'A prepay switch payment is still being confirmed.',
  dictation: 'Dictation is still turning into text.',
  'text-draft': 'A text draft is not saved in this tab.',
  'estimate-send': 'Send is locked on an estimate in this tab. A reload unlocks it.',
  'schedule-notice': 'A schedule notice is still open.',
  'recap-upload': 'A recap clip is not uploaded yet.',
  'ask-draft': 'An Ask Waves question is not sent yet.',
  'photo-assessment': 'A photo assessment is still being sent.',
  'misting-layout': 'A misting layout is still being saved.',
  'zone-map': 'A treatment zone map is still being saved.',
  'time-clock': 'A time-clock punch is still being sent.',
  'visual-note': 'A visual note is still being saved.',
  'bank-import': 'A bank statement is still being imported.',
  'bank-link': 'A bank connection is still open.',
  'push-setup': 'Push notifications are still being turned on or off.',
  'text-attachment': 'A photo for a text is still being attached.',
  'page-use': 'Anything not saved on this page will be lost.',
  offline: 'This device is offline. A reload may show an error page.',
};

// The reload button of the Reload bar, of PortalReloadPrompt (below) and of
// the staff retry screen (App.jsx). It obeys the same holds as the automatic
// reload:
// when work holds it, a click names every held work instead of reloading, and
// the button becomes "Reload anyway". Each click asks again, so "Reload
// anyway" reloads only when nothing holds that the button has not named. A
// new resetKey clears the named work, and so does any use of the page after
// the naming (clearNamed): that use can start new work under a name already
// shown, such as more typing after "Anything not saved on this page will be
// lost.", so the next Reload asks again. `pageUsed`: whether the page in
// view was used since it opened (usedOnPageInView,
// lib/staleChunkReload.js). `beforeReload` runs right before the reload.
export function useHoldAwareReload(resetKey, beforeReload) {
  // A new resetKey clears the named work as it renders. An effect would run
  // late on a button that just appeared and wipe what a first click named.
  const [naming, setNaming] = useState({ key: resetKey, held: [] });
  if (naming.key !== resetKey) setNaming({ key: resetKey, held: [] });
  const { held } = naming;
  const clearNamed = useCallback(() => setNaming((state) => (state.held.length ? { ...state, held: [] } : state)), []);
  const tryReload = (pageUsed) => {
    const blockers = [...reloadBlockers(), ...(pageUsed ? ['page-use'] : [])];
    if (blockers.some((name) => !held.includes(name))) {
      setNaming({ key: resetKey, held: blockers });
      return;
    }
    beforeReload?.();
    window.location.reload();
  };
  const heldText = [...new Set(held.map((name) => HOLD_TEXT[name] || 'Something in this tab is still open.'))].join(' ');
  return { named: held.length > 0, heldText, tryReload, clearNamed };
}

// Calls onUse at each use of the page in view, from the tab's one record of
// a use (onPageUse, lib/staleChunkReload.js). A Reload button clears what it
// named, since that use can start new work under a name already shown. The
// bar's Reload reloads the page in place, so it asks once first after a use
// (usedOnPageInView). The automatic reload waits for a move, which ends
// the use, so it never needs this.
export function usePageUse(onUse) {
  useEffect(() => onPageUse(onUse), [onUse]);
}

// The build the server names when it is newer than this tab's
// (lib/portalVersion.js), else null. The Reload bar shows while there is one,
// and only then do the screens for missing code say the portal has a new
// version (App.jsx, LazyPanel.jsx).
export function useNewerBuild() {
  return useSyncExternalStore(subscribePortalVersion, newerBuild, () => null);
}

function subscribeOnlineState(listener) {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

// Whether the browser reports itself offline (browserOffline). A screen for
// missing code that reads it changes as the device goes offline or comes
// back (App.jsx, LazyPanel.jsx).
export function useBrowserOffline() {
  return useSyncExternalStore(subscribeOnlineState, browserOffline, () => false);
}

// A staff page can fail before the admin layout and its gold button theme load.
export const PORTAL_RELOAD_CARD_CLASS =
  'box-border rounded-[14px] border-hairline border-[color:var(--border-default,#d7e4ef)] ' +
  'bg-[var(--surface-primary,#fff)] text-[color:var(--text-primary,#1b2c5b)] font-sans text-sm';
const RELOAD_ROW = `${PORTAL_RELOAD_CARD_CLASS} flex flex-wrap items-center gap-x-3 gap-y-2 px-4`;
const RELOAD_MESSAGE = 'min-w-0 flex-[1_1_10rem] max-h-[30vh] overflow-y-auto break-words leading-snug';

export function PortalReloadButton({ onClick, children }) {
  return (
    <Button
      variant="primary"
      density="touch"
      onClick={onClick}
      className="!min-h-12 w-full max-w-full shrink-0 md:w-auto [[data-portal-update-bar]_&]:w-auto !rounded-[10px] !font-semibold
        !bg-[var(--waves-gold,#ffd700)] !text-[color:var(--waves-gold-ink,#04395e)] !border-[color:var(--waves-gold-border,#e0bd00)]
        hover:!bg-[var(--waves-gold-hover,#f2cb00)] active:!bg-[var(--waves-gold-active,#e5bf00)]"
    >
      {children}
    </Button>
  );
}

// Every staff page, Waves Admin and the field pages included: says that a
// newer version is live. A page move or a new build clears the named work.
// The full-page retry already offers Reload. Keep the floating bar off its
// warning and button, especially on a phone held sideways.
export function PortalUpdateBar() {
  const { pathname } = useLocation();
  const build = useNewerBuild();
  const { named, heldText, tryReload, clearNamed } = useHoldAwareReload(`${build} ${pathname}`);
  usePageUse(clearNamed);
  if (!build || !isAdminPath(pathname)) return null;

  return (
    <div
      role="status"
      data-portal-update-bar=""
      className={`${RELOAD_ROW} fixed left-1/2 z-[10990] w-max max-w-[min(36rem,calc(100vw-1.5rem))] -translate-x-1/2 py-2.5 shadow-lg
        bottom-[calc(140px_+_env(safe-area-inset-bottom,0px))] md:bottom-[calc(80px_+_env(safe-area-inset-bottom,0px))]
        [body:has([data-portal-reload-prompt=page])_&]:hidden`}
    >
      <span className={RELOAD_MESSAGE}>
        {named ? heldText : 'A new version of the portal is ready.'}
      </span>
      <PortalReloadButton onClick={() => tryReload(usedOnPageInView())}>
        {named ? 'Reload anyway' : 'Reload'}
      </PortalReloadButton>
    </div>
  );
}

// Shown in place of a part of a staff page whose code the live build no
// longer serves (components/LazyPanel.jsx): a Reload like the bar's. The part
// failed as it was opened, so the page was in use, and the first Reload asks
// once about the page, with what holds the tab, as the bar does after a use.
// A later use of the page clears what it named.
export function PortalReloadPrompt({ message }) {
  const { pathname } = useLocation();
  const { named, heldText, tryReload, clearNamed } = useHoldAwareReload(pathname);
  usePageUse(clearNamed);
  return (
    <div role="status" data-portal-reload-prompt="" className={`${RELOAD_ROW} w-full py-3`}>
      <span className={RELOAD_MESSAGE}>
        {named ? heldText : message}
      </span>
      <PortalReloadButton onClick={() => tryReload(true)}>
        {named ? 'Reload anyway' : 'Reload'}
      </PortalReloadButton>
    </div>
  );
}
