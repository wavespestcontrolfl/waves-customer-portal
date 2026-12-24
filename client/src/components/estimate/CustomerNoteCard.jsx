import { FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { estimateCard } from './cardStyles';

// The note a technician or the office wrote to this customer on their estimate.
export default function CustomerNoteCard({ note, variant = 'card' }) {
  const text = typeof note === 'string' ? note.trim() : '';
  if (!text) return null;
  if (variant === 'document') {
    return (
      <div className="doc-keep" style={{ marginTop: 12, padding: 12, borderRadius: 10, border: '1px solid #D9D3C4', background: '#FAF8F2' }}>
        <div style={{ fontSize: 16, fontWeight: 700, color: '#0F172A', marginBottom: 4 }}>A note for you</div>
        <p style={{ margin: 0, fontSize: 16, lineHeight: 1.5, color: '#0F172A', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</p>
      </div>
    );
  }
  return (
    <section data-glass="card" aria-labelledby="customer-note-title" style={estimateCard()}>
      <h2 id="customer-note-title" style={{ fontFamily: FONTS.serif, fontSize: 22, fontWeight: 500, lineHeight: 1.25, color: CUSTOMER_SURFACE.text, margin: '0 0 8px' }}>
        A note for you
      </h2>
      <p style={{ fontFamily: FONTS.body, fontSize: 16, lineHeight: 1.5, color: CUSTOMER_SURFACE.text, margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</p>
    </section>
  );
}
