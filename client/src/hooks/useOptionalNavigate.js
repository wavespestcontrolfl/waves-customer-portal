import { useCallback, useContext } from 'react';
import { UNSAFE_NavigationContext } from 'react-router-dom';

const NON_SPA_PATH = /^\/(api|l|r)(\/|$)/;

export function sameOriginSpaPath(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const value = rawUrl.trim();
  if (!value || value.startsWith('//')) return null;
  try {
    const origin = typeof window !== 'undefined' ? window.location?.origin : '';
    if (!origin || origin === 'null') return null;
    const parsed = new URL(value, origin);
    if (parsed.origin !== origin) return null;
    if (parsed.pathname.startsWith('//') || NON_SPA_PATH.test(parsed.pathname)) return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function isPlainPrimaryClick(event) {
  return Boolean(event) && event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
}

// Whatever would stop a full page load on this page (a send in progress, a photo
// not saved yet, an unsaved draft) listens for beforeunload. Ask it first.
const pageHoldsWork = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

// Whether a staff link can open inside the app. The browser follows it with a full
// load in two cases: this page holds work, so its own warning shows, and the link
// is to the page already open, which may read its address only when it opens.
export function opensInApp(href) {
  return new URL(href, window.location.href).pathname !== window.location.pathname && !pageHoldsWork();
}

export function navigateSpaOrFallback(navigate, href, fallback) {
  const spaTarget = navigate ? sameOriginSpaPath(href) : null;
  if (spaTarget) {
    navigate(spaTarget);
    return true;
  }
  fallback(href);
  return false;
}

export function handleSpaAnchorClick(navigate, href) {
  return (event) => {
    if (!navigate || !isPlainPrimaryClick(event)) return;
    const spaTarget = sameOriginSpaPath(href);
    if (!spaTarget) return;
    event.preventDefault();
    navigate(spaTarget);
  };
}

// Returns a React Router navigate function when mounted inside a Router,
// or null when rendered standalone (for example in isolated unit tests).
export default function useOptionalNavigate() {
  const ctx = useContext(UNSAFE_NavigationContext);
  const navigator = ctx?.navigator || null;
  const go = useCallback((to, options) => {
    if (!navigator) return false;
    if (options?.replace) navigator.replace(to);
    else navigator.push(to);
    return true;
  }, [navigator]);
  return navigator ? go : null;
}
