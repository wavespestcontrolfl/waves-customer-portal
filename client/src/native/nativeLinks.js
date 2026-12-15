/**
 * Universal / App Link handling for the native (Capacitor) shell.
 *
 * When iOS or Android hands the app a verified portal.wavespestcontrol.com
 * URL (universal link / app link), Capacitor emits 'appUrlOpen' on @capacitor/app
 * instead of navigating anywhere. The shell's webview already runs the remote
 * portal (capacitor.config server.url), so honoring the link is a same-origin
 * navigation — the SPA router, auth guards, and the /l/:code short-link 302s
 * all behave exactly as they do in a browser tab, just inside the app.
 *
 * Cold starts can deliver the URL via App.getLaunchUrl() before listeners bind,
 * so both paths are handled. An event delivered during startup takes priority
 * over the launch lookup. On the web this module is an inert no-op.
 *
 * Safety rules (the OS should never hand us a violating URL, but the webview
 * must not be steerable if it does):
 *  - foreign origins are ignored, and navigation uses the origin-checked
 *    ABSOLUTE href — never a derived path. Plain http on our own host is the
 *    one exception: texted links carry no scheme (the SMS link policy strips
 *    https://), iOS turns them into http://portal... and routes http universal
 *    links into the app too, so that form is upgraded to https before the
 *    origin check instead of being refused. A crafted same-origin URL like
 *    https://portal.wavespestcontrol.com//evil.example/x has pathname
 *    //evil.example/x, which location.assign would treat as protocol-relative
 *    and leave the origin; such pathnames are rejected outright.
 *  - /admin, /tech, and /api are never claimed by the association files
 *    (AASA excludes; Android intent-filter allowlists customer paths), and
 *    are refused here too as defense in depth.
 */
import { isNativeApp, nativePlatform } from './platform';
import { reportNativeLink } from '../lib/reportError';
import { markPageNavigating } from '../lib/staleChunkReload';

const STAFF_OR_API_PATH = /^\/(admin|tech|api)(\/|$)/;
const SERVER_REDIRECT_PATH = /^\/(l|r|go|estimate|book)(\/|$)/;
const DOCUMENT_NAV_PARAMS = ['stripe_setup_flow', 'setup_intent', 'payment_intent', 'redirect_status', 'requestEvent'];
const EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:', 'tel:', 'sms:']);
const LINK_ROUTES = new Map([['', 'home'], ['l', 'shortlink'], ['estimate', 'estimate']]);
const ERROR_OUTCOMES = new Set([
  'plugin-error', 'listener-error', 'lookup-timeout', 'lookup-error',
  'storage-unavailable', 'navigation-failed',
]);
export const NATIVE_LINK_REFRESH_EVENT = 'waves:native-link-refresh';

let spaNavigator = null;

export function registerNativeNavigator(fn) {
  spaNavigator = typeof fn === 'function' ? fn : null;
  return () => { if (spaNavigator === fn) spaNavigator = null; };
}

export function safeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const value = rawUrl.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return EXTERNAL_PROTOCOLS.has(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

export function openExternalUrl(rawUrl) {
  const href = safeExternalUrl(rawUrl);
  if (!href) return false;
  if (typeof document !== 'undefined' && document.body) {
    const link = document.createElement('a');
    link.href = href;
    if (href.startsWith('http:') || href.startsWith('https:')) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    link.style.display = 'none';
    document.body.appendChild(link);
    try {
      link.click();
      return true;
    } finally {
      link.remove();
    }
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(href, '_blank', 'noopener,noreferrer');
    return true;
  }
  return false;
}

// http://portal.wavespestcontrol.com/... is our own page reached without TLS;
// hand it over as its https form. Any other host, scheme, or port is left for
// the origin check to refuse.
function upgradeOwnHostHttp(target, loc) {
  if (target.protocol !== 'http:') return target;
  let own;
  try {
    own = new URL(loc.origin);
  } catch {
    return target;
  }
  if (own.protocol !== 'https:' || target.host !== own.host) return target;
  target.protocol = 'https:';
  return target;
}

function traceLink(source, outcome, target) {
  if (!ERROR_OUTCOMES.has(outcome)) return;
  reportNativeLink({
    platform: nativePlatform(),
    source,
    outcome,
    route: LINK_ROUTES.get(window.location.pathname.split('/')[1]) || 'other',
    target: target ? LINK_ROUTES.get(target.pathname.split('/')[1]) || 'other' : 'none',
  });
}

function dispatchLinkRefresh(target) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent(NATIVE_LINK_REFRESH_EVENT, {
    detail: { path: `${target.pathname}${target.search}${target.hash}` },
  }));
}

function requiresDocumentNavigation(target, loc) {
  if (SERVER_REDIRECT_PATH.test(target.pathname)) return true;
  if (target.hash && (target.pathname === loc.pathname || /^\/(report\/|$)/.test(target.pathname))) return true;
  const tab = target.searchParams.get('tab');
  if (tab === 'request' || tab === 'billing') return true;
  return DOCUMENT_NAV_PARAMS.some((k) => target.searchParams.has(k));
}

function canUseSpaNavigator(target, loc) {
  return typeof spaNavigator === 'function'
    && loc === window.location
    && !requiresDocumentNavigation(target, loc);
}

export function sameOriginUrl(rawUrl, loc = window.location) {
  if (!rawUrl) return null;
  let target;
  try {
    target = upgradeOwnHostHttp(new URL(rawUrl), loc);
  } catch {
    return null;
  }
  if (target.origin !== loc.origin) return null;
  // Protocol-relative smuggling: pathname beginning with '//' would be read
  // by location.assign as a scheme-relative URL to a foreign host.
  if (target.pathname.startsWith('//')) return null;
  return target;
}

// Push payloads commonly use a portal-relative path (for example
// /?tab=documents), while universal links are absolute. Accept both forms,
// but only after proving that the final URL stays on this exact origin and is
// a customer route. Bare strings such as "evil.example/login" are rejected
// instead of being reinterpreted as a same-origin pathname.
export function customerAppUrl(rawUrl, loc = window.location) {
  if (typeof rawUrl !== 'string') return null;
  const value = rawUrl.trim();
  if (!value) return null;
  const absolute = /^[a-z][a-z\d+.-]*:/i.test(value);
  if (!absolute && (!value.startsWith('/') || value.startsWith('//'))) return null;

  let target;
  try {
    target = upgradeOwnHostHttp(new URL(value, loc.origin), loc);
  } catch {
    return null;
  }
  if (target.origin !== loc.origin) return null;
  if (target.pathname.startsWith('//') || STAFF_OR_API_PATH.test(target.pathname)) return null;
  return target;
}

export function navigateToCustomerUrl(rawUrl, loc = window.location) {
  const target = customerAppUrl(rawUrl, loc);
  if (!target) return false;
  if (isCurrentUrl(target, loc)) {
    dispatchLinkRefresh(target);
    return false;
  }
  if (canUseSpaNavigator(target, loc)) {
    try {
      spaNavigator(`${target.pathname}${target.search}${target.hash}`);
      return true;
    } catch {
      /* fall back to document navigation */
    }
  }
  // WebKit cancels this page's in-flight chunk loads as the navigation starts;
  // the mark stops the stale-chunk handler from reloading over it.
  const closeNavigationWindow = markPageNavigating();
  try {
    loc.assign(target.href);
    return true;
  } catch {
    closeNavigationWindow();
    return false;
  }
}

function isCurrentUrl(target, loc = window.location) {
  const dest = `${target.pathname}${target.search}${target.hash}`;
  const current = `${loc.pathname || ''}${loc.search || ''}${loc.hash || ''}`;
  return dest === current;
}

// The native launch lookup can replay its URL across document reloads. A short
// link redirects, so isCurrentUrl cannot prevent assign -> 302 -> boot loops.
// Preserve the existing marker across reloads; do not assume a retained marker
// proves this is the same native session. Explicit appUrlOpen events always
// bypass it. Storage persistence on a real cold start needs device evidence.
export const LAUNCH_URL_CONSUMED_KEY = 'waves-native-launch-url-consumed';

function navigateTo(rawUrl, source) {
  const target = customerAppUrl(rawUrl);
  if (!target) return false;

  let previousUrl;
  let markerWritten = false;
  // iOS updates ApplicationDelegateProxy.lastURL on every event. Android's
  // Bridge.intentUri remains the original launch URL: an event must not replace
  // its marker, or the next document would navigate back to that old link.
  if (source === 'launch' || nativePlatform() === 'ios') {
    try {
      previousUrl = sessionStorage.getItem(LAUNCH_URL_CONSUMED_KEY);
      if (source === 'launch' && previousUrl === target.href) return false;
      sessionStorage.setItem(LAUNCH_URL_CONSUMED_KEY, target.href);
      markerWritten = true;
    } catch {
      // Preserve the existing best-effort behavior, but make missing loop
      // protection visible instead of silently assuming storage works.
      traceLink(source, 'storage-unavailable', target);
    }
  }

  if (isCurrentUrl(target)) {
    dispatchLinkRefresh(target);
    return true;
  }
  if (navigateToCustomerUrl(target.href)) return true;

  // A synchronous navigation failure must not burn a valid URL. Restore only
  // our own marker, retaining protection for a previously consumed link.
  if (markerWritten) {
    try {
      if (sessionStorage.getItem(LAUNCH_URL_CONSUMED_KEY) === target.href) {
        if (previousUrl === null) sessionStorage.removeItem(LAUNCH_URL_CONSUMED_KEY);
        else sessionStorage.setItem(LAUNCH_URL_CONSUMED_KEY, previousUrl);
      }
    } catch {
      traceLink(source, 'storage-unavailable', target);
    }
  }
  traceLink(source, 'navigation-failed', target);
  return false;
}

export async function initNativeLinks() {
  if (!isNativeApp()) return;

  let App;
  try {
    ({ App } = await import('@capacitor/app'));
  } catch {
    traceLink('boot', 'plugin-error');
    return;
  }

  let handledEvent = false;
  let androidLaunchPending = nativePlatform() === 'android';
  let pendingAndroidEvent;
  try {
    // Registration is asynchronous. Handle its rejection independently so a
    // missing listener cannot prevent the cold-start lookup from running.
    void App.addListener('appUrlOpen', (event) => {
      // A redirect tears down this document. Android must learn and consume
      // its original intent before a newer event can navigate away from it.
      if (androidLaunchPending && customerAppUrl(event?.url)) {
        pendingAndroidEvent = event.url;
        return;
      }
      handledEvent = navigateTo(event?.url, 'event') || handledEvent;
    }).catch(() => traceLink('boot', 'listener-error'));
  } catch {
    traceLink('boot', 'listener-error');
  }

  // A bridge call can hang without rejecting. Report that separately, without
  // cancelling a delayed result. Android startup events wait for this lookup
  // to settle so a document unload cannot lose the original intent's marker.
  const lookupTimer = setTimeout(() => traceLink('launch', 'lookup-timeout'), 5000);
  try {
    const launch = await App.getLaunchUrl();
    // Android keeps its original launch URL even after a newer event. Consume
    // the superseded lookup so the event's destination survives the next boot.
    const supersededAndroidUrl = pendingAndroidEvent
      ? customerAppUrl(launch?.url) : null;
    if (supersededAndroidUrl) {
      try {
        sessionStorage.setItem(LAUNCH_URL_CONSUMED_KEY, supersededAndroidUrl.href);
      } catch {
        traceLink('launch', 'storage-unavailable', supersededAndroidUrl);
      }
    }
    if (!handledEvent && !pendingAndroidEvent && launch?.url) {
      navigateTo(launch.url, 'launch');
    }
  } catch {
    traceLink('launch', 'lookup-error');
  } finally {
    clearTimeout(lookupTimer);
    androidLaunchPending = false;
    if (pendingAndroidEvent) navigateTo(pendingAndroidEvent, 'event');
  }
}
