import { useState } from 'react';
import { API_BASE } from './reportPanelUtils';

// Live-report pending-agreement card (behind GATE_CLOSEOUT_UNSIGNED_AGREEMENT_EMAIL).
// Never renders in PDF/static modes and never receives raw contract tokens.
const CARD_STYLE = { background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 12, padding: '16px 18px', marginTop: 14 };
const ITEM_STYLE = { background: '#FFFFFF', border: '1px solid #FDE68A', borderRadius: 8, padding: '10px 12px' };
const BTN_BASE = { padding: '9px 14px', fontSize: 14, fontWeight: 700, borderRadius: 8, border: '1px solid #0F6CBD', background: '#0F6CBD', color: '#FFFFFF' };
function PendingAgreementItem({ item, sentTo, errorMsg, busy, onRequest }) {
  return (
    <div style={ITEM_STYLE}>
      <div style={{ fontSize: 15, fontWeight: 700, color: '#0F172A' }}>{item.title}</div>
      {item.recipientEmailHint && (
        <div style={{ fontSize: 12, color: '#64748B', marginTop: 2, overflowWrap: 'anywhere' }}>Sent to {item.recipientEmailHint}</div>
      )}
      <div style={{ marginTop: 10 }}>
        {sentTo ? (
          <div style={{ fontSize: 13, fontWeight: 600, color: '#166534' }}>Signing link emailed to {sentTo}. Check your inbox to review and sign.</div>
        ) : (
          <button type="button" disabled={busy} onClick={() => onRequest(item)} className="review-cta" style={{ ...BTN_BASE, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.7 : 1 }}>
            {busy ? 'Emailing signing link…' : 'Email signing link'}
          </button>
        )}
        {errorMsg && <div style={{ fontSize: 13, color: '#B91C1C', marginTop: 6 }}>{errorMsg}</div>}
      </div>
    </div>
  );
}

export default function PendingAgreementBanner({ data, token, mode }) {
  const [sendingId, setSendingId] = useState(null);
  const [sentMap, setSentMap] = useState({});
  const [errorMap, setErrorMap] = useState({});

  const items = Array.isArray(data?.pendingAgreements) ? data.pendingAgreements : [];
  if (mode !== 'live' || !token || items.length === 0) return null;

  const handleRequestEmail = async (contract) => {
    if (sendingId || !contract?.id) return;
    setSendingId(contract.id);
    setErrorMap((prev) => ({ ...prev, [contract.id]: null }));
    try {
      const resp = await fetch(`${API_BASE}/reports/${encodeURIComponent(token)}/agreement-sign-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contractId: contract.id }),
      });
      const body = await resp.json().catch(() => ({}));
      if (!resp.ok || !body?.ok) {
        setErrorMap((prev) => ({ ...prev, [contract.id]: body?.error || 'Could not send signing link right now. Please try again.' }));
      } else {
        setSentMap((prev) => ({ ...prev, [contract.id]: body.sentTo || contract.recipientEmailHint || 'your email on file' }));
      }
    } catch {
      setErrorMap((prev) => ({ ...prev, [contract.id]: 'Could not reach Waves right now. Please try again.' }));
    } finally {
      setSendingId(null);
    }
  };

  return (
    <section id="pending-agreement" data-testid="pending-agreement-banner" data-section="pending-agreement" className="report-card" style={CARD_STYLE}>
      <div style={{ fontSize: 13, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: '#92400E' }}>
        Action needed — agreement awaiting signature
      </div>
      <p style={{ fontSize: 14, color: '#78350F', margin: '6px 0 12px', lineHeight: 1.5 }}>
        Your service agreement still needs a signature. Tap below to email a fresh signing link to the address on file.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {items.map((item) => (
          <PendingAgreementItem key={item.id} item={item} sentTo={sentMap[item.id]} errorMsg={errorMap[item.id]} busy={sendingId === item.id} onRequest={handleRequestEmail} />
        ))}
      </div>
    </section>
  );
}
