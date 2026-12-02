import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';

export const WALKUP_PAGE_URL = 'https://www.wavespestcontrol.com/walkup/';

const TECH_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildWalkupQrUrl(techId) {
  const params = new URLSearchParams({
    utm_source: 'tech_walkup',
    utm_medium: 'qr',
    utm_campaign: 'onsite',
  });
  const raw = typeof techId === 'string' ? techId.trim() : '';
  if (TECH_UUID_RE.test(raw)) {
    params.set('t', raw.toLowerCase());
  }
  return `${WALKUP_PAGE_URL}?${params.toString()}`;
}

function techFirstName(staffProfile) {
  const full = typeof staffProfile?.name === 'string' ? staffProfile.name.trim() : '';
  return full ? full.split(/\s+/)[0] : '';
}

export default function TechWalkupQrDrawer({ open, onClose, staffProfile = null }) {
  const [qrSrc, setQrSrc] = useState('');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);

  const rawId = typeof staffProfile?.id === 'string' ? staffProfile.id.trim() : '';
  const hasValidTechId = TECH_UUID_RE.test(rawId);
  const url = buildWalkupQrUrl(hasValidTechId ? rawId : null);
  const firstName = techFirstName(staffProfile);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    QRCode.toDataURL(url, {
      errorCorrectionLevel: 'M',
      margin: 3,
      width: 260,
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then((dataUrl) => { if (!cancelled) setQrSrc(dataUrl); })
      .catch(() => { if (!cancelled) setQrSrc(''); });
    return () => { cancelled = true; };
  }, [open, url]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  if (!open) return null;

  const handleCopy = async () => {
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(url);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts; ignore gracefully.
    }
  };

  return (
    <div
      className="tf-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Walk-up Quote QR"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="tf-drawer">
        <div className="tf-drawer-head">
          <strong>Walk-up Quote QR</strong>
          <button type="button" className="tf-button" onClick={onClose}>Close</button>
        </div>
        <div className="tf-drawer-body">
          <p className="tf-muted" style={{ margin: 0 }}>
            Have them scan with their phone camera to enter their info for a quote.
          </p>
          <div className="tf-qr-card">
            {qrSrc ? (
              <img
                src={qrSrc}
                alt="QR code for walk-up quote form"
                width={260}
                height={260}
                className="tf-qr-img"
              />
            ) : null}
          </div>
          {hasValidTechId && (
            <p className="tf-qr-badge">
              {firstName ? `Credited to ${firstName}` : 'Credited to your profile'}
            </p>
          )}
          <div className="tf-actions">
            <button type="button" className="tf-button" onClick={handleCopy}>
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
