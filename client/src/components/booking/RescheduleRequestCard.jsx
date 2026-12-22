import { useState } from 'react';
import { COLORS, FONTS } from '../../theme-brand';
import { estimateCard } from '../estimate/cardStyles';
import { WAVES_SUPPORT_PHONE_DISPLAY } from '../../constants/business';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const TEXT = '#04395E';
const BODY = '#3F4A65';
const SEND_BUTTON = {
  minHeight: 48, padding: '0 20px', marginTop: 12, background: COLORS.white, color: COLORS.glassNavy,
  border: '1px solid #E7E2D7', borderRadius: 10, fontFamily: FONTS.ui, fontWeight: 700, fontSize: 16, cursor: 'pointer',
};

// "None of these work": the customer's words go to the office. It never changes the visit.
const REQUEST_FAILED = `We couldn't send that just now. Please text or call us at ${WAVES_SUPPORT_PHONE_DISPLAY} and we'll help.`;
export default function RescheduleRequestCard({ token, data }) {
  const [message, setMessage] = useState('');
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState(null);
  const send = async () => {
    setStatus('sending');
    setError(null);
    try {
      const res = await fetch(`${API_BASE}/public/reschedule/${token}/request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: message.trim() }),
      });
      if (res.ok) { setStatus('sent'); return; }
      const body = await res.json().catch(() => ({}));
      setError(res.status >= 500 || res.status === 404 ? REQUEST_FAILED : body.error || REQUEST_FAILED);
    } catch {
      setError(REQUEST_FAILED);
    }
    setStatus('idle');
  };
  if (!data?.canAsk) return null;
  if (status === 'sent') {
    return (
      <div data-glass="card" style={estimateCard()}>
        <div role="status" style={{ fontSize: 16, color: BODY, lineHeight: 1.55 }}>
          <strong style={{ color: TEXT }}>We got your message.</strong> Our team will call or text you. Your visit has not changed.
        </div>
      </div>
    );
  }
  return (
    <div data-glass="card" style={estimateCard()}>
      <label htmlFor="reschedule-request" style={{ display: 'block', fontSize: 18, fontWeight: 600, color: TEXT, marginBottom: 6 }}>None of these work?</label>
      <div id="reschedule-request-help" style={{ fontSize: 16, color: BODY, lineHeight: 1.55, marginBottom: 12 }}>
        Tell us what you need, such as a later week or a pause. Our team will call or text you. This does not change your visit.
      </div>
      <textarea
        id="reschedule-request"
        aria-describedby="reschedule-request-help"
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        maxLength={500}
        rows={3}
        style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', border: '1px solid #E7E2D7', borderRadius: 10, padding: '10px 12px', font: 'inherit', fontSize: 16, color: TEXT, background: '#fff' }}
      />
      {error ? <div role="alert" style={{ marginTop: 8, fontSize: 16, color: '#B42318', lineHeight: 1.5 }}>{error}</div> : null}
      <button
        type="button"
        data-glass="chip"
        onClick={send}
        disabled={!message.trim() || status === 'sending'}
        style={SEND_BUTTON}
      >
        {status === 'sending' ? 'Sending…' : 'Send to our team'}
      </button>
    </div>
  );
}
