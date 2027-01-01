// An open staff tab fetches a new version's files in the background, so the reload at its next page move (portalReload.js)
// or its next visit finds them on the device. The service worker saves them (public/sw.js). Nothing reloads here.
//
// Once per page load: the worker keeps a saved build and the one before it. A second version saved over this tab would
// drop the files this tab still runs on.
import { canIdlePrefetch } from './adminRoutePreload';
import { newerBuild, subscribePortalVersion } from './portalVersion';

// Long enough for the answer that named the new build to be on screen first.
const WAIT_MS = 5000;

export function installNewVersionFetch({ nav = navigator, wait = (run) => setTimeout(run, WAIT_MS) } = {}) {
  let planned = false;
  const fetchIt = () => {
    planned = false;
    const worker = nav.serviceWorker?.controller;
    if (!worker || !newerBuild() || !canIdlePrefetch(nav)) return;
    stop();
    worker.postMessage({ type: 'waves-save-new-version' });
  };
  const stop = subscribePortalVersion(() => {
    if (planned || !newerBuild()) return;
    planned = true;
    wait(fetchIt);
  });
  return stop;
}
