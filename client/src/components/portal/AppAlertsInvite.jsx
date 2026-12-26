import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../../utils/api';
import { useBiometricLock } from '../BiometricGate';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { FONTS } from '../../theme-brand';
import { clearAppNotificationCache } from '../../hooks/useAppNotifications';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useModalFocus from '../../hooks/useModalFocus';
import { isNativeApp, nativePushPermissionState, requestNativePushPermission } from '../../native/nativePush';
import { pageBusy } from '../../native/appRating';
import {
  APP_ALERTS_ALLOWED_EVENT, appAlertsSnoozed, moveVisitUpdatesToApp, snoozeAppAlerts, updatesToMove,
} from '../../native/appAlerts';

const ASK_DELAY_MS = 1200;
const FAILED = 'That did not work. Check your connection and try again.';
const TEXT = { color: CUSTOMER_SURFACE.text, fontFamily: FONTS.body };
const BUTTON = { ...TEXT, minHeight: 48, borderRadius: 10, fontSize: 16, fontWeight: 700, cursor: 'pointer', position: 'relative' };

// Ask only when the answer changes something: alerts were never allowed or
// refused on this phone, or they are allowed and visit updates still go by text.
async function shouldAsk(customerId) {
  if (appAlertsSnoozed(customerId)) return false;
  const [prefs, permission] = await Promise.all([api.getNotificationPrefs(), nativePushPermissionState()]);
  return ['prompt', 'prompt-with-rationale', 'granted'].includes(permission) && Object.keys(updatesToMove(prefs)).length > 0;
}

function InviteSheet({ busy, error, onAccept, onLater }) {
  useLockBodyScroll(true);
  const dialogRef = useModalFocus(true, onLater);
  return createPortal(
    <div style={{ position: 'fixed', inset: 0, zIndex: 10000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', background: 'rgba(4,57,94,0.16)' }}>
      <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="app-alerts-title" data-glass="card" style={{
        ...TEXT, width: 'min(520px, 100%)', outline: 'none', maxHeight: '90dvh', overflowY: 'auto', boxSizing: 'border-box', textAlign: 'center',
        padding: '28px 24px calc(12px + env(safe-area-inset-bottom, 0px))', borderRadius: '22px 22px 0 0',
      }}>
        <img src="/waves-logo-ui.png" alt="Waves" style={{ height: 92, display: 'block', margin: '0 auto 14px' }} />
        <h2 id="app-alerts-title" style={{ ...TEXT, margin: '0 0 8px', fontSize: 24, lineHeight: 1.25, fontWeight: 700 }}>Know when we’re coming</h2>
        <p style={{ margin: '0 0 20px', fontSize: 16, lineHeight: 1.5 }}>Get visit reminders, arrival alerts and reports here instead of by text.</p>
        {error && <p role="alert" style={{ margin: '0 0 12px', fontSize: 16, lineHeight: 1.5 }}>{error}</p>}
        <button type="button" data-glass-accent="" disabled={busy} onClick={onAccept} style={{ ...BUTTON, width: '100%' }}>{busy ? 'Turning on…' : 'Turn on alerts'}</button>
        <button type="button" disabled={busy} onClick={onLater} style={{ ...BUTTON, width: '100%', marginTop: 8, border: 0, background: 'none', fontWeight: 600 }}>Not now</button>
      </section>
    </div>,
    document.body,
  );
}

function MovedNotice({ kept, busy, error, onKeep }) {
  return (
    <section data-glass="card" style={{ ...TEXT, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '14px 16px', marginBottom: 16, borderRadius: 14, fontSize: 16, lineHeight: 1.4, fontWeight: 600 }}>
      <span role="status">{error || (kept ? 'Visit updates will keep coming the way they did.' : 'Visit updates now come in the app.')}</span>
      {!kept && <button type="button" data-glass="chip" disabled={busy} onClick={onKeep} style={{ ...BUTTON, minHeight: 44, padding: '0 14px', flexShrink: 0 }}>Keep texts</button>}
    </section>
  );
}

// Waves' own ask, shown before the phone's one-time permission pop-up (owner
// 2026-12-26). Saying yes is the customer's own App choice for visit updates.
export default function AppAlertsInvite({ customerId, quiet }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [moved, setMoved] = useState(null); // what the updates were before they moved
  const [kept, setKept] = useState(false);
  const asked = useRef(false);
  const locked = useBiometricLock();

  useEffect(() => {
    if (!quiet || asked.current || !isNativeApp()) return undefined;
    let current = true;
    const timer = setTimeout(() => {
      shouldAsk(customerId).then((ask) => {
        if (!current || !ask || pageBusy()) return;
        asked.current = true;
        setOpen(true);
      }).catch(() => { /* Could not tell: do not ask. */ });
    }, ASK_DELAY_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [customerId, quiet]);

  const run = async (task) => {
    setBusy(true);
    setError('');
    try { await task(); } catch { setError(FAILED); } finally { setBusy(false); }
  };
  const move = async () => {
    const before = await moveVisitUpdatesToApp();
    clearAppNotificationCache();
    if (Object.keys(before).length) { setKept(false); setMoved(before); }
  };

  useEffect(() => {
    // Allowed from the bell: say what moves before anything does.
    const onAllowed = () => {
      api.getNotificationPrefs().then((prefs) => {
        if (Object.keys(updatesToMove(prefs)).length) setOpen(true);
      }).catch(() => { /* Updates stay as they were; Home asks later. */ });
    };
    window.addEventListener(APP_ALERTS_ALLOWED_EVENT, onAllowed);
    return () => window.removeEventListener(APP_ALERTS_ALLOWED_EVENT, onAllowed);
  }, []);

  const accept = () => run(async () => {
    const permission = await requestNativePushPermission();
    if (permission === 'granted') await move();
    else if (permission !== 'denied') throw new Error(permission);
    setOpen(false);
  });
  const later = () => {
    if (busy) return;
    snoozeAppAlerts(customerId);
    setOpen(false);
  };
  const keepTexts = () => run(async () => {
    await api.updateNotificationPrefs(moved);
    setKept(true);
  });

  return (
    <>
      {open && !locked && <InviteSheet busy={busy} error={error} onAccept={accept} onLater={later} />}
      {moved && <MovedNotice kept={kept} busy={busy} error={error} onKeep={keepTexts} />}
    </>
  );
}
