// Shared Download PDF / Share / Print row for tokened customer documents
// (owner ask 2026-07-09, live review screen) — the buttons-only twin of the
// report page's action bar (post-#2525: no title line). Self-contained so it
// drops into any of the customer style systems (data-glass inline, BrandCard
// pages, the Tailwind outline page) without page-local CSS.
import { useState } from 'react';
import { Download, Share2, Printer, Lock, Home } from 'lucide-react';
import { canSaveNative, canShareNative, isNativeApp, saveUrlNative, shareUrlNative } from '../native/nativeFile';
import { AccountHomeLink, signedInSafe } from './brand/BackToAccount';
import { CUSTOMER_SURFACE } from '../theme-customer';
import { docButton } from '../theme-doc';
import { showCustomerAlert } from './brand/CustomerDialogHost';

function buttonStyle(kind = 'primary') {
  return docButton(kind);
}

const COMPACT_BTN_STYLE = {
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

const COMPACT_BAR_CSS = `
  @media print { .doc-action-bar { display: none !important; } }
  .doc-action-bar--compact .doc-action-bar-compact-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(64px, 1fr));
    gap: 6px;
  }
  .doc-action-bar--compact .doc-action-bar-compact-item {
    color: #04395E;
  }
  @media (max-width: 640px) {
    .doc-action-bar--compact .doc-action-bar-compact-item {
      flex-direction: column;
      gap: 2px;
      padding: 6px 4px !important;
    }
  }
`;

const DEFAULT_BAR_CSS = `
  @media print { .doc-action-bar { display: none !important; } }
  .doc-action-bar-buttons { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .doc-action-bar-buttons > a, .doc-action-bar-buttons > button { width: 100%; }
  @media (max-width: 640px) {
    .doc-action-bar { padding: 18px 16px; }
    .doc-action-bar-buttons { grid-template-columns: 1fr; }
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

function CompactPdfButton({ pdfUrl, printFallbackDownload, pdfFileName }) {
  if (pdfUrl && (!isNativeApp() || canSaveNative())) {
    return (
      <a
        className="doc-action-bar-compact-item"
        aria-label="Download PDF"
        href={pdfUrl}
        download
        onClick={(e) => handleNativePdfClick(e, pdfUrl, pdfFileName)}
        style={COMPACT_BTN_STYLE}
      >
        <Download size={16} aria-hidden="true" />
        <span>PDF</span>
      </a>
    );
  }
  if (!printFallbackDownload || isNativeApp()) return null;
  return (
    <button className="doc-action-bar-compact-item" type="button" aria-label="Download PDF" onClick={() => window.print()} style={COMPACT_BTN_STYLE}>
      <Download size={16} aria-hidden="true" />
      <span>PDF</span>
    </button>
  );
}

function CompactDocumentActionBar({ pdfUrl, printFallbackDownload, pdfFileName, copied, onShare, style }) {
  return (
    <nav className="doc-action-bar doc-action-bar--compact" aria-label="Document tools" style={{ margin: '0 0 10px', ...style }}>
      <style>{COMPACT_BAR_CSS}</style>
      <div className="doc-action-bar-compact-row">
        <CompactPdfButton pdfUrl={pdfUrl} printFallbackDownload={printFallbackDownload} pdfFileName={pdfFileName} />
        <button className="doc-action-bar-compact-item" type="button" aria-label="Share" onClick={onShare} style={COMPACT_BTN_STYLE}>
          <Share2 size={16} aria-hidden="true" />
          <span>{copied ? 'Copied' : 'Share'}</span>
        </button>
        {isNativeApp() ? null : (
          <button className="doc-action-bar-compact-item" type="button" aria-label="Print" onClick={() => window.print()} style={COMPACT_BTN_STYLE}>
            <Printer size={16} aria-hidden="true" />
            <span>Print</span>
          </button>
        )}
        {signedInSafe() ? (
          <AccountHomeLink className="doc-action-bar-compact-item" aria-label="My account" style={COMPACT_BTN_STYLE}>
            <Home size={16} aria-hidden="true" />
            <span>Account</span>
          </AccountHomeLink>
        ) : (
          <a className="doc-action-bar-compact-item" aria-label="Portal Login" href="/login" style={COMPACT_BTN_STYLE}>
            <Lock size={16} aria-hidden="true" />
            <span>Login</span>
          </a>
        )}
      </div>
    </nav>
  );
}

function DefaultPdfButton({ pdfUrl, printFallbackDownload, pdfFileName }) {
  if (pdfUrl && (!isNativeApp() || canSaveNative())) {
    return (
      <a
        data-glass-accent=""
        data-glass-size="primary"
        href={pdfUrl}
        download
        onClick={(e) => handleNativePdfClick(e, pdfUrl, pdfFileName)}
        style={buttonStyle()}
      ><Download size={16} /> Download PDF</a>
    );
  }
  if (!printFallbackDownload || isNativeApp()) return null;
  return (
    <button data-glass-accent="" data-glass-size="primary" type="button" onClick={() => window.print()} style={buttonStyle()}>
      <Download size={16} /> Download PDF
    </button>
  );
}

function DefaultDocumentActionBar({ pdfUrl, printFallbackDownload, pdfFileName, copied, onShare, style }) {
  return (
    <section
      data-glass="card"
      className="doc-action-bar"
      aria-label="Document tools"
      style={{
        background: '#FFFFFF',
        border: `1px solid ${CUSTOMER_SURFACE.border}`,
        borderRadius: 16,
        padding: '20px 22px',
        margin: '0 0 18px',
        ...style,
      }}
    >
      <style>{DEFAULT_BAR_CSS}</style>
      <div className="doc-action-bar-buttons">
        <DefaultPdfButton pdfUrl={pdfUrl} printFallbackDownload={printFallbackDownload} pdfFileName={pdfFileName} />
        <button data-glass="chip" type="button" onClick={onShare} style={buttonStyle('chip')}>
          <Share2 size={16} /> {copied ? 'Link copied' : 'Share'}
        </button>
        {isNativeApp() ? null : (
          <button data-glass="chip" type="button" onClick={() => window.print()} style={buttonStyle('chip')}>
            <Printer size={16} /> Print
          </button>
        )}
        {signedInSafe() ? (
          <AccountHomeLink data-glass="chip" style={buttonStyle('chip')}>
            <Home size={16} /> My account
          </AccountHomeLink>
        ) : (
          <a data-glass="chip" href="/login" style={buttonStyle('chip')}>
            <Lock size={16} /> Portal Login
          </a>
        )}
      </div>
    </section>
  );
}

export default function DocumentActionBar({
  pdfUrl = null,
  printFallbackDownload = true,
  pdfFileName = 'Waves_Document.pdf',
  shareTitle = 'Waves',
  shareUrl = null,
  compact = false,
  style = null,
}) {
  const [copied, setCopied] = useState(false);

  const share = async () => {
    const outcome = await shareDocumentLink({ url: shareUrl, title: shareTitle, fallback: 'clipboard' });
    if (outcome === 'copied') {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const props = { pdfUrl, printFallbackDownload, pdfFileName, copied, onShare: share, style };
  return compact ? <CompactDocumentActionBar {...props} /> : <DefaultDocumentActionBar {...props} />;
}
