// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import QRCode from 'qrcode';
import { Button } from '../ui';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { getAdminAuthToken } from '../../lib/adminAuth';
import TechWalkupHandPhoneFlow from './TechWalkupHandPhoneFlow';
import './tech-field.css';

export const WALKUP_PAGE_URL = 'https://www.wavespestcontrol.com/walkup/';
const QR_NAVY = '#1b2c5b'; // --waves-navy in light mode; the code never changes with the theme
const API_BASE = import.meta.env.VITE_API_URL || '/api';
const TECH_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GOLD_BTN_CLASS =
  'w-full min-h-[48px] text-14 font-semibold !bg-[var(--waves-gold)] !border-[var(--waves-gold-border)] !text-[var(--waves-gold-ink)]';

export function buildWalkupQrUrl(techId) {
  const params = new URLSearchParams({
    utm_source: 'tech_walkup',
    utm_medium: 'qr',
    utm_campaign: 'onsite',
  });
  const raw = typeof techId === 'string' ? techId.trim() : '';
  if (TECH_UUID_RE.test(raw)) params.set('t', raw.toLowerCase());
  return `${WALKUP_PAGE_URL}?${params.toString()}`;
}

function techFirstName(staffProfile) {
  const full = typeof staffProfile?.name === 'string' ? staffProfile.name.trim() : '';
  return full ? full.split(/\s+/)[0] : '';
}

function RouterNavigateBridge({ navRef }) {
  const navigate = useNavigate();
  useEffect(() => {
    navRef.current = navigate;
    return () => { navRef.current = null; };
  }, [navigate, navRef]);
  return null;
}

function useWalkupQrData(open, url) {
  const [qrSrc, setQrSrc] = useState('');
  const [qrFailed, setQrFailed] = useState(false);
  const [walkupSetup, setWalkupSetup] = useState(null);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setQrFailed(false);
    // Navy on white in light and dark mode, a 4-module white border, and 4x pixels so it stays sharp on a phone.
    QRCode.toDataURL(url, {
      errorCorrectionLevel: 'M',
      margin: 4,
      width: 1040,
      color: { dark: QR_NAVY, light: '#ffffff' },
    })
      .then((dataUrl) => { if (!cancelled) setQrSrc(dataUrl); })
      .catch(() => { if (!cancelled) { setQrSrc(''); setQrFailed(true); } });
    return () => { cancelled = true; };
  }, [open, url]);

  useEffect(() => {
    if (!open || typeof fetch !== 'function') return undefined;
    let cancelled = false;
    const token = getAdminAuthToken();
    fetch(`${API_BASE}/tech/walkup-estimates/setup`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: 'no-store',
    })
      .then((r) => (r.ok ? r.json() : { enabled: false }))
      .then((d) => { if (!cancelled) setWalkupSetup(d?.enabled === true ? d : { enabled: false }); })
      .catch(() => { if (!cancelled) setWalkupSetup({ enabled: false }); });
    return () => { cancelled = true; };
  }, [open]);

  return { qrSrc, qrFailed, walkupSetup };
}

function QrDrawerCard({ qrSrc, qrFailed, hasValidTechId, firstName, canHandPhone, copied, copyFailed, onClose, onHandPhone, onCopy }) {
  return (
    <div
      className="tf-drawer-backdrop admin-shell-v2"
      role="dialog"
      aria-modal="true"
      aria-label="Quote"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="tf-drawer mb-[84px] md:mb-0 rounded-[14px] bg-[var(--surface-primary)] border border-[var(--border-subtle)] text-[var(--text-primary)]">
        <div className="tf-drawer-head border-b border-[var(--border-subtle)]">
          <strong className="text-16 font-semibold text-[var(--text-primary)]">Quote</strong>
          <Button type="button" variant="ghost" className="min-h-[44px]" onClick={onClose}>
            Close
          </Button>
        </div>
        <div className="tf-drawer-body space-y-3">
          <div className="tf-qr-card rounded-[14px]">
            {qrSrc ? (
              <img src={qrSrc} alt="QR code for walk-up quote form" width={260} height={260} className="tf-qr-img" />
            ) : null}
            {qrFailed && <p role="alert" className="tf-qr-error">The code did not load. Close this and open it again.</p>}
          </div>
          {copyFailed && <p role="alert" className="text-14 text-center m-0">The link did not copy. Show the code instead.</p>}
          {hasValidTechId && (
            <p className="text-14 font-medium text-[var(--text-secondary)] text-center m-0">
              {firstName ? `Credited to ${firstName}` : 'Credited to your profile'}
            </p>
          )}
          <div className={canHandPhone ? 'grid grid-cols-2 gap-2' : 'flex'}>
            {canHandPhone && (
              <Button type="button" variant="primary" className={GOLD_BTN_CLASS} onClick={onHandPhone}>
                Hand phone to customer
              </Button>
            )}
            <Button type="button" variant="primary" className={GOLD_BTN_CLASS} onClick={onCopy}>
              {copied ? 'Copied' : 'Copy link'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function TechWalkupQrDrawer({ open, onClose, staffProfile = null }) {
  const inRouter = useInRouterContext();
  const navRef = useRef(null);
  const copyTimerRef = useRef(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [handPhoneOpen, setHandPhoneOpen] = useState(false);

  const rawId = typeof staffProfile?.id === 'string' ? staffProfile.id.trim() : '';
  const hasValidTechId = TECH_UUID_RE.test(rawId);
  const url = buildWalkupQrUrl(hasValidTechId ? rawId : null);
  const firstName = techFirstName(staffProfile);
  const { qrSrc, qrFailed, walkupSetup } = useWalkupQrData(open, url);

  useLockBodyScroll(open && !handPhoneOpen);

  useEffect(() => {
    if (!open || handPhoneOpen) return undefined;
    const onKeyDown = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, handPhoneOpen, onClose]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopy = async () => {
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <>
      {inRouter && <RouterNavigateBridge navRef={navRef} />}
      {open && !handPhoneOpen && (
        <QrDrawerCard
          qrSrc={qrSrc}
          qrFailed={qrFailed}
          copyFailed={copyFailed}
          hasValidTechId={hasValidTechId}
          firstName={firstName}
          canHandPhone={walkupSetup?.enabled === true}
          copied={copied}
          onClose={onClose}
          onHandPhone={() => setHandPhoneOpen(true)}
          onCopy={handleCopy}
        />
      )}
      <TechWalkupHandPhoneFlow
        open={handPhoneOpen}
        setup={walkupSetup}
        staffId={hasValidTechId ? rawId.toLowerCase() : ''}
        onClose={() => { setHandPhoneOpen(false); onClose?.(); }}
        onProceedToEstimate={(intakeId) => {
          setHandPhoneOpen(false);
          onClose?.();
          if (navRef.current) navRef.current(`/admin/walkup-estimate/${encodeURIComponent(intakeId)}`, { replace: true });
        }}
      />
    </>
  );
}
