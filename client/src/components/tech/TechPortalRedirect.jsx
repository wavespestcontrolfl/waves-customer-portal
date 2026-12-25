import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { isNativeApp } from '../../native/platform';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { FIELD_BOOKMARK_META } from '../../lib/adminBookmarkMeta';
import { ADMIN_FONT, AUTH, authPrimaryButton } from '../admin/adminAuthStyles';

// The standalone /tech portal shell is retired: the field workspace lives at
// /admin/today. Installed PWAs, push notifications and old bookmarks still open
// /tech/*, so every such URL maps to its /admin/today equivalent forever. The
// old icon opens /tech alone: that goes to /admin, which lands a technician on
// Schedule, or on Today with no signal (lib/fieldView.js).
function targetOf({ pathname, search, hash }) {
  const rest = pathname.replace(/^\/tech/i, '').replace(/\/+$/, '');
  return rest || search || hash ? `/admin/today${rest}${search}${hash}` : '/admin';
}

// While the signed-out landing is mounted the document carries the Field Tools
// identity, so Add to Home Screen installs the field app even after a Back
// from the sign-in page restored the customer defaults (Codex #5573 r16).
function useFieldInstallIdentity(active) {
  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined;
    const manifest = document.querySelector('link[rel="manifest"]');
    const meta = (name) => document.querySelector(`meta[name="${name}"]`);
    const before = {
      manifest: manifest?.getAttribute('href'),
      appTitle: meta('apple-mobile-web-app-title')?.getAttribute('content'),
      themeColor: meta('theme-color')?.getAttribute('content'),
      title: document.title,
    };
    manifest?.setAttribute('href', FIELD_BOOKMARK_META.manifest);
    meta('apple-mobile-web-app-title')?.setAttribute('content', FIELD_BOOKMARK_META.appTitle);
    meta('theme-color')?.setAttribute('content', FIELD_BOOKMARK_META.themeColor);
    document.title = FIELD_BOOKMARK_META.documentTitle;
    return () => {
      if (before.manifest != null) manifest?.setAttribute('href', before.manifest);
      if (before.appTitle != null) meta('apple-mobile-web-app-title')?.setAttribute('content', before.appTitle);
      if (before.themeColor != null) meta('theme-color')?.setAttribute('content', before.themeColor);
      document.title = before.title;
    };
  }, [active]);
}

export default function TechPortalRedirect() {
  const location = useLocation();
  // Reactive to a sign-in (or out) in another tab, as the retired shell was:
  // the landing then redirects into /admin (Codex #5573 r18).
  const [hasToken, setHasToken] = useState(() => !!getAdminAuthToken());
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key === null || event.key === 'waves_admin_token') setHasToken(!!getAdminAuthToken());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const signedOutLanding = !isNativeApp() && !hasToken;
  useFieldInstallIdentity(signedOutLanding);
  if (isNativeApp()) return <Navigate to="/" replace />;
  const target = targetOf(location);
  // Signed out: keep this lightweight landing page so /tech bookmarks and
  // deep links hand off cleanly to /admin/login?next=/admin... without
  // an inline Safari install banner (phone setup lives in the technician
  // onboarding runbook, owner 2026-12-19).
  if (signedOutLanding) {
    return (
      // Standalone PWA under viewport-fit=cover: clear the notch / status bar
      // like the retired shell did (Codex #5573 r14).
      <div style={{ minHeight: '100vh', padding: 24, paddingTop: 'calc(24px + env(safe-area-inset-top, 0px))', background: AUTH.page, color: AUTH.text, fontFamily: ADMIN_FONT }}>
        <h1 style={{ fontSize: 24, fontWeight: 500, fontFamily: ADMIN_FONT, color: AUTH.text, margin: '8px 0 16px' }}>Waves Admin</h1>
        <Link to={`/admin/login?next=${encodeURIComponent(target)}`} style={{ ...authPrimaryButton(false), display: 'inline-flex', width: 'auto', marginTop: 0, padding: '10px 20px', fontSize: 16, textDecoration: 'none' }}>
          Sign in
        </Link>
      </div>
    );
  }
  return <Navigate to={target} replace />;
}
