/**
 * The estimate page's Waves app card: what the app is for and the store
 * badges. Hidden inside the native app, where the badges have nowhere to go.
 *
 * Store URLs mirror the server's WAVES_IOS_APP_URL / WAVES_ANDROID_APP_URL
 * envs (VITE_-prefixed for the client build, same defaults). Both stores
 * are live (Play went live 2026-07-09, owner confirmed).
 */
import { estimateCard } from './cardStyles';
import { isNativeApp } from '../../native/platform';
import { W } from './tokens';

const APP_STORE_URL = import.meta.env.VITE_IOS_APP_URL
  || 'https://apps.apple.com/us/app/waves-pest-control/id6782775654';
const PLAY_STORE_URL = import.meta.env.VITE_ANDROID_APP_URL
  || 'https://play.google.com/store/apps/details?id=com.wavespestcontrol.portal';

function AppStoreBadge() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="132" height="40" viewBox="0 0 132 40" role="img" aria-label="Download on the App Store" style={{ display: 'block', height: 40, width: 'auto' }}>
      <rect width="132" height="40" rx="7" fill="#000" />
      <rect x="0.75" y="0.75" width="130.5" height="38.5" rx="6.25" fill="none" stroke="#5A5A5A" />
      <path fill="#fff" transform="translate(12 8.5) scale(0.92)" d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z" />
      <text x="40" y="17" fill="#fff" fontFamily="Inter,Helvetica,Arial,sans-serif" fontSize="7.5" letterSpacing="0.2">Download on the</text>
      <text x="39" y="31" fill="#fff" fontFamily="Inter,Helvetica,Arial,sans-serif" fontSize="16.5" fontWeight="600">App Store</text>
    </svg>
  );
}

function GooglePlayBadge() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="135" height="40" viewBox="0 0 135 40" role="img" aria-label="Get it on Google Play" style={{ display: 'block', height: 40, width: 'auto' }}>
      <rect width="135" height="40" rx="7" fill="#000" />
      <rect x="0.75" y="0.75" width="133.5" height="38.5" rx="6.25" fill="none" stroke="#5A5A5A" />
      <g transform="translate(11 9) scale(0.92)">
        <path fill="#00C3FF" d="M4 3 13 12 4 21Z" />
        <path fill="#00E676" d="M4 3 16.5 9.8 13 12Z" />
        <path fill="#FFD500" d="M16.5 9.8 20.5 12 16.5 14.2Z" />
        <path fill="#FF3D00" d="M13 12 16.5 14.2 4 21Z" />
      </g>
      <text x="40" y="17" fill="#fff" fontFamily="Inter,Helvetica,Arial,sans-serif" fontSize="7.5" letterSpacing="0.6">GET IT ON</text>
      <text x="39.5" y="31" fill="#fff" fontFamily="Inter,Helvetica,Arial,sans-serif" fontSize="16" fontWeight="600">Google Play</text>
    </svg>
  );
}

function StoreBadge({ url, label, children }) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" aria-label={label} style={{ display: 'inline-flex', lineHeight: 0, borderRadius: 7 }}>
      {children}
    </a>
  );
}

// Reused by the booked-success card (owner ask 2026-07-12: store badges
// under the app line) — one badge source, no duplicated SVGs.
export { AppStoreBadge, GooglePlayBadge, StoreBadge, APP_STORE_URL, PLAY_STORE_URL };

export default function AppShowcaseCard() {
  if (isNativeApp()) return null;
  return (
    <section style={estimateCard()}>
      <h3 style={{ fontSize: 20, fontWeight: 600, lineHeight: 1.2, color: W.blueDeeper, margin: '0 0 4px' }}>
        Track visits in the Waves app
      </h3>
      <p style={{ fontSize: 16, color: W.textBody, margin: '0 0 16px', lineHeight: 1.5 }}>
        See when your technician is on the way, read reports and pay.
      </p>
      <div style={{ display: 'flex', gap: 8 }}>
        <StoreBadge url={APP_STORE_URL} label="Download Waves on the App Store"><AppStoreBadge /></StoreBadge>
        <StoreBadge url={PLAY_STORE_URL} label="Get Waves on Google Play"><GooglePlayBadge /></StoreBadge>
      </div>
    </section>
  );
}
