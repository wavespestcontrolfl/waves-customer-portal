import React from 'react';
import ReactDOM from 'react-dom/client';
// The order the styles apply in, all of them here: the build puts them in one file (lib/appSharedChunk.js).
import './styles/admin-selection.css';
import './index.css';
import './styles/brand-tokens.css';
import './styles/admin-dark.css';
import './styles/admin-waves.css';
import './glass/glass-theme.css';
import App from './App';
import { initNativePush } from './native/nativePush';
import { initNativeLinks } from './native/nativeLinks';
import { initNativeBackButton } from './native/nativeBackButton';
import { initNativeChrome } from './native/nativeChrome';
import { clearStaffDeviceData, getAdminAuthToken, handleExpiredStaffToken } from './lib/adminAuth';
import { installFieldViewHeader } from './lib/fieldViewRole';
import { installStaffSessionGuard } from './lib/staffSessionGuard';
import { installPortalVersionWatch } from './lib/portalVersion';
import { handleVitePreloadError, stripNetworkOnlyParam, watchPageUse } from './lib/staleChunkReload';
import { installHistoryGuard } from './lib/navigation-guard';

// A heal reload marks its address so the service worker fetches the page
// from the network (lib/staleChunkReload.js); drop the mark before the router
// reads the address.
stripNetworkOnlyParam();

// Reads which client build the server runs from each staff API answer, so an
// out-of-date staff tab can tell (lib/portalVersion.js). First, so later
// fetch wrappers (the staff session guards) wrap it and can still remove
// themselves.
installPortalVersionWatch();

// Field view: staff requests ask for a technician's answer. Inside the guards below, so their retries ask for it too.
installFieldViewHeader({ getToken: getAdminAuthToken });

// A staff session the server refuses anywhere in the app (admin pages too)
// deletes the offline route copy and offline pass, so a later no-signal
// reopen of /tech cannot show customer data from a refused session.
installStaffSessionGuard({
  getToken: getAdminAuthToken,
  onRejected: clearStaffDeviceData,
  onEnrollmentRequired: clearStaffDeviceData,
  onExpired: handleExpiredStaffToken,
});

// Stale-chunk healing for tabs that live across a deploy: Vite's dependency
// preloader throws a plain Error that lazyWithRetry's chunk-message regex never
// sees, so an open tab whose hashed chunks 404 after a release crashed straight
// to the error screen (2026-07-23: /admin/dispatch chunk 404s post-deploy).
// Vite emits vite:preloadError for exactly this case — reuse lazyWithRetry's
// one-shot sessionStorage guard (App.jsx clears it on a successful load) so a
// genuine outage still surfaces instead of reload-looping. The handler also
// marks the reload pending so the import it swallows (it resolves undefined)
// shows a loading placeholder, not the crash screen — see staleChunkReload.js.
// On a staff page it never reloads: the import fails, and the page or part
// that asked for the code decides.
window.addEventListener('vite:preloadError', (event) => handleVitePreloadError(event));
// A staff tab used on the page in view since the last page move keeps the
// tab at a missing page's code: its retry screen asks before it reloads.
watchPageUse();

// Before the app renders: React Router adds its own popstate listener when it
// mounts, and only a listener added before it can keep a browser Back or
// Forward from it when an unsaved editor is kept (lib/navigation-guard.js).
installHistoryGuard();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

// Native (iOS + Android Capacitor) push registration. No-op on the web — see
// client/src/native/nativePush.js.
initNativePush();

// Universal/App Link → in-app navigation. No-op on the web — see
// client/src/native/nativeLinks.js.
initNativeLinks();

// Android hardware/gesture Back button → close dialogs/sheets before exiting.
// No-op on web and iOS — see client/src/native/nativeBackButton.js.
initNativeBackButton();

// Native StatusBar light-background icon styling (iOS + Android edge-to-edge).
// No-op on web — see client/src/native/nativeChrome.js.
initNativeChrome();

// Register PWA service worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js?v=20260909-cache-prune')
      .then(reg => console.log('SW registered:', reg?.scope || 'scope unavailable'))
      .catch(err => console.error('SW failed:', err));
  });
}
// rebuild 1775255633
