import { useEffect, useRef } from 'react';
import { loadTurnstile, TURNSTILE_SITE_KEY } from '../lib/turnstile';

function measureAvailableWidth(el) {
  let node = el;
  while (node) {
    const w = node.clientWidth;
    if (w > 0) return w;
    node = node.parentElement;
  }
  return 0;
}

// Cloudflare Turnstile widget for public portal forms (e.g. NewsletterSignup).
// Renders nothing when VITE_TURNSTILE_SITE_KEY is unset (local dev / tests).
// Uses appearance='interaction-only' so most real visitors see no box at all.
export default function TurnstileWidget({ onToken, onLoadError, onReady, theme = 'light', style }) {
  const containerRef = useRef(null);
  const widgetIdRef = useRef(null);
  const onTokenRef = useRef(onToken);
  const onLoadErrorRef = useRef(onLoadError);
  const onReadyRef = useRef(onReady);
  onTokenRef.current = onToken;
  onLoadErrorRef.current = onLoadError;
  onReadyRef.current = onReady;

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return undefined;
    let cancelled = false;
    loadTurnstile().then((turnstile) => {
      if (cancelled || !containerRef.current || widgetIdRef.current) return;
      if (!turnstile) {
        onLoadErrorRef.current?.();
        return;
      }
      const width = measureAvailableWidth(containerRef.current);
      widgetIdRef.current = turnstile.render(containerRef.current, {
        sitekey: TURNSTILE_SITE_KEY,
        ...(width > 0 && width < 300 ? { size: 'compact' } : {}),
        appearance: 'interaction-only',
        theme: theme === 'dark' ? 'dark' : 'light',
        callback: (token) => onTokenRef.current(token),
        'expired-callback': () => onTokenRef.current(''),
        'error-callback': () => onTokenRef.current(''),
      });
      onReadyRef.current?.();
    });
    return () => {
      cancelled = true;
      const turnstile = typeof window !== 'undefined' ? window.turnstile : null;
      if (widgetIdRef.current && turnstile?.remove) {
        try { turnstile.remove(widgetIdRef.current); } catch { /* widget already gone */ }
      }
      widgetIdRef.current = null;
      onTokenRef.current('');
    };
  }, [theme]);

  if (!TURNSTILE_SITE_KEY) return null;
  return <div ref={containerRef} style={style} />;
}
