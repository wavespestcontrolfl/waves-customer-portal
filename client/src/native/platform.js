import { Capacitor } from '@capacitor/core';

/**
 * Native-platform helpers shared by the Capacitor integrations
 * (push, biometric lock, camera). `@capacitor/core` is web-safe — these are
 * inert on the web.
 */

/** True only inside the native Capacitor shell (false on the web). */
export function isNativeApp() {
  try { return Capacitor.isNativePlatform(); } catch { return false; }
}

/**
 * True inside the Waves Admin iPhone app (ios/WavesPay), which shows the staff
 * pages in a web view and takes Tap to Pay itself. It is not a Capacitor
 * shell, so isNativeApp() stays false there.
 */
export function isWavesAdminApp() {
  try { return Boolean(window.webkit?.messageHandlers?.wavesAdmin); } catch { return false; }
}

/**
 * True when this page is the report inside the app's own viewer (PortalPage's
 * DocumentPreviewOverlay). iOS gives Capacitor only to the main page, so
 * isNativeApp() can be false in here and the frame asks the page around it.
 */
export function isInAppReportViewer() {
  try { return window.parent !== window && window.parent.Capacitor.isNativePlatform(); } catch { return false; }
}

/** The Capacitor platform: 'ios' | 'android' | 'web'. */
export function nativePlatform() {
  try { return Capacitor.getPlatform(); } catch { return 'web'; }
}

/**
 * Whether a customer session JWT is present. Customer-only on purpose — the
 * native shell is the customer app (staff/tech use WavesPay; /admin + /tech are
 * scoped out), so the Face ID lock keys off the customer token only.
 */
export function hasSessionToken() {
  if (typeof localStorage === 'undefined') return false;
  return Boolean(localStorage.getItem('waves_token'));
}
