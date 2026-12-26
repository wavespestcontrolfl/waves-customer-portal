// PDF / Share / Print / Login row for every customer document (owner 2026-12-26:
// one small row, at the top). Reports pass onPdf and onShare to count each tap.
import { useState } from 'react';
import { Download, Share2, Printer, Lock, Home } from 'lucide-react';
import { canSaveNative, canShareNative, isNativeApp, saveUrlNative, shareUrlNative } from '../native/nativeFile';
import { AccountHomeLink, signedInSafe } from './brand/BackToAccount';
import { isInAppReportViewer } from '../native/platform';
import { CUSTOMER_SURFACE } from '../theme-customer';
import { showCustomerAlert } from './brand/CustomerDialogHost';

const ITEM_STYLE = {
  boxSizing: 'border-box',
  minHeight: 44,
  minWidth: 44,
  padding: '6px 6px',
  borderRadius: 10,
  border: `1px solid ${CUSTOMER_SURFACE.border}`,
  background: '#FFFFFF',
  color: '#04395E',
  fontSize: 14,
  fontWeight: 600,
  lineHeight: 1.15,
  cursor: 'pointer',
  textDecoration: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 5,
  whiteSpace: 'nowrap',
};

const BAR_CSS = `
  @media print { .doc-action-bar { display: none !important; } }
  .doc-action-bar-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(64px, 1fr));
    gap: 6px;
  }
  .doc-action-bar-item {
    color: #04395E;
  }
  @media (max-width: 640px) {
    .doc-action-bar-item {
      flex-direction: column;
      gap: 2px;
      padding: 6px 4px !important;
    }
  }
`;

export function canonicalShareUrl(shareUrl = null) {
  return shareUrl || `${window.location.origin}${window.location.pathname}`;
}

export async function shareDocumentLink({ url: shareUrl = null, title, fallback = 'clipboard', skipWebShareInNativeShell = false } = {}) {
  const url = canonicalShareUrl(shareUrl);
  if (canShareNative()) {
    try { await shareUrlNative(url, title); return 'native'; } catch { /* fall through */ }
  } else if (!(skipWebShareInNativeShell && isNativeApp())) {
    try {
      if (navigator.share) {
        await navigator.share({ title, url });
        return 'shared';
      }
    } catch (err) {
      if (!err || err.name === 'AbortError') return 'canceled';
    }
  }
  if (fallback === 'sms') {
    window.location.href = `sms:?&body=${encodeURIComponent(url)}`;
    return 'sms';
  }
  try {
    if (typeof navigator.clipboard?.writeText !== 'function') return 'none';
    await navigator.clipboard.writeText(url);
    return 'copied';
  } catch {
    return 'none';
  }
}

function handleNativePdfClick(event, pdfUrl, pdfFileName) {
  if (!canSaveNative()) return;
  event.preventDefault();
  saveUrlNative(pdfUrl, pdfFileName)
    .catch(() => showCustomerAlert('Could not save the PDF. Please try again.'));
}

function PdfButton({ pdfUrl, printFallbackDownload, pdfPending, pdfFileName, onPdf }) {
  if (pdfUrl && (!isNativeApp() || canSaveNative())) {
    return (
      <a
        data-glass="chip"
        className="doc-action-bar-item"
        aria-label="Download PDF"
        href={pdfUrl}
        download
        onClick={(e) => { onPdf?.(); handleNativePdfClick(e, pdfUrl, pdfFileName); }}
        style={ITEM_STYLE}
      >
        <Download size={16} aria-hidden="true" />
        <span>PDF</span>
      </a>
    );
  }
  if (isNativeApp() || !(printFallbackDownload || pdfPending)) return null;
  return (
    <button data-glass="chip" className="doc-action-bar-item" type="button" aria-label="Download PDF" disabled={pdfPending} onClick={() => window.print()} style={pdfPending ? { ...ITEM_STYLE, opacity: 0.45, cursor: 'not-allowed' } : ITEM_STYLE}>
      <Download size={16} aria-hidden="true" />
      <span>PDF</span>
    </button>
  );
}

function AccountButton() {
  return signedInSafe() ? (
    <AccountHomeLink data-glass="chip" className="doc-action-bar-item" aria-label="My account" style={ITEM_STYLE}>
      <Home size={16} aria-hidden="true" />
      <span>Account</span>
    </AccountHomeLink>
  ) : (
    <a data-glass="chip" className="doc-action-bar-item" aria-label="Portal Login" href="/login" style={ITEM_STYLE}>
      <Lock size={16} aria-hidden="true" />
      <span>Login</span>
    </a>
  );
}

export default function DocumentActionBar({
  pdfUrl = null,
  printFallbackDownload = true,
  pdfFileName = 'Waves_Document.pdf',
  shareTitle = 'Waves',
  shareUrl = null,
  // The PDF is still being made: show the button, but off.
  pdfPending = false,
  onPdf = null,
  onShare = null,
  style = null,
}) {
  const [copied, setCopied] = useState(false);
  const inViewer = isInAppReportViewer();

  const share = async () => {
    const outcome = onShare ? await onShare() : await shareDocumentLink({ url: shareUrl, title: shareTitle, fallback: 'clipboard' });
    if (outcome === 'copied') {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <nav className="doc-action-bar" aria-label="Document tools" style={{ margin: '0 0 14px', ...style }}>
      <style>{BAR_CSS}</style>
      <div className="doc-action-bar-row">
        <PdfButton pdfUrl={pdfUrl} printFallbackDownload={printFallbackDownload} pdfPending={pdfPending} pdfFileName={pdfFileName} onPdf={onPdf} />
        <button data-glass="chip" className="doc-action-bar-item" type="button" aria-label={copied ? 'Link copied' : 'Share'} onClick={share} style={ITEM_STYLE}>
          <Share2 size={16} aria-hidden="true" />
          <span>{copied ? 'Copied' : 'Share'}</span>
        </button>
        {/* window.print() does nothing in the app; its PDF share sheet carries Print. */}
        {isNativeApp() || inViewer ? null : (
          <button data-glass="chip" className="doc-action-bar-item" type="button" aria-label="Print" onClick={() => window.print()} style={ITEM_STYLE}>
            <Printer size={16} aria-hidden="true" />
            <span>Print</span>
          </button>
        )}
        {/* The app's viewer sits on the account already: a link here would open a second one inside it. */}
        {inViewer ? null : <AccountButton />}
      </div>
    </nav>
  );
}
