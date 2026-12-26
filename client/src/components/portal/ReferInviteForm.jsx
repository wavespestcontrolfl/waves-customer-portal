// "Send it for me" on the Refer tab: one form for a text or an email invite.
// An address with an @ goes by email; anything else is a phone number.
import { useState } from 'react';
import { COLORS as B, FONTS } from '../../theme-brand';
import { PortalHeading } from './PortalHeading';

export const REFER_CONTACT_ID = 'portal-referral-contact';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LABEL = { fontSize: 14, fontWeight: 700, color: '#475569', display: 'block', marginBottom: 6 };
const INPUT = {
  width: '100%', padding: '10px 12px', minHeight: 44, borderRadius: 8, border: '1px solid #D8D0C0', marginBottom: 12,
  fontSize: 16, fontFamily: FONTS.body, color: B.glassNavy, background: '#fff', boxSizing: 'border-box',
};

// { phone } or { email }, or null when it is neither.
export function readInviteContact(value) {
  const contact = value.trim();
  if (contact.includes('@')) return EMAIL.test(contact) ? { email: contact } : null;
  return contact.replace(/\D/g, '').length >= 10 ? { phone: contact } : null;
}

// onSend({ name, phone } or { name, email }) resolves true once it is sent.
export default function ReferInviteForm({ onSend, cardStyle, buttonStyle }) {
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const blocked = sending || !name.trim() || !contact.trim();
  const submit = async (event) => {
    event.preventDefault();
    if (blocked) return;
    const to = readInviteContact(contact);
    setError(to ? '' : 'Enter a phone number with area code, or an email address.');
    if (!to) return;
    setSending(true);
    const sent = await onSend({ name: name.trim(), ...to });
    setSending(false);
    if (sent) { setName(''); setContact(''); }
  };
  return (
    <section data-glass="card" style={{ ...cardStyle, padding: 20 }}>
      <PortalHeading>Send it for me</PortalHeading>
      <form onSubmit={submit} noValidate style={{ marginTop: 14 }}>
        <label htmlFor="portal-referral-name" style={LABEL}>Friend&rsquo;s name</label>
        <input id="portal-referral-name" name="referralName" type="text" value={name} onChange={(e) => setName(e.target.value)}
          placeholder="Jane Smith" autoComplete="off" className="waves-focus-ring" style={INPUT} />
        <label htmlFor={REFER_CONTACT_ID} style={LABEL}>Phone number or email</label>
        <input id={REFER_CONTACT_ID} name="referralContact" type="text" inputMode="email" autoCapitalize="none" value={contact}
          onChange={(e) => { setContact(e.target.value); setError(''); }} placeholder="Phone or email" autoComplete="off"
          aria-invalid={!!error} aria-describedby={error ? 'portal-referral-error' : undefined} className="waves-focus-ring" style={INPUT} />
        {error && <div id="portal-referral-error" role="alert" style={{ margin: '-4px 0 12px', fontSize: 14, color: B.red }}>{error}</div>}
        <button type="submit" disabled={blocked} style={{ ...buttonStyle, width: '100%', opacity: blocked ? 0.65 : 1, cursor: blocked ? 'not-allowed' : 'pointer' }}>
          {sending ? 'Sending...' : 'Send invite'}
        </button>
      </form>
    </section>
  );
}
