// One service the customer could add (Home and My Plan). The server writes the
// title, body and any price; RecommendationsCard owns the request and purchase
// state. One row: what it is on the left, the one action on the right.
import { BUTTON_BASE, COLORS as B, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE as SHELL } from '../../theme-customer';

const buttonStyle = {
  ...BUTTON_BASE, letterSpacing: 0, minHeight: 44, padding: '10px 15px', borderRadius: 10, boxShadow: 'none',
  background: SHELL.surface, color: B.glassNavy, border: `1px solid ${SHELL.borderStrong}`,
  fontSize: 14, fontWeight: 700, fontFamily: FONTS.body, position: 'relative',
};
const money = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

function OfferAction({ card, state, oneTap, onRequest, onBuy }) {
  if (state === 'sent') return null;
  if (state === 'stale') {
    return <button type="button" style={buttonStyle} onClick={() => window.location.reload()}>Offer updated, refresh</button>;
  }
  const price = Number(card.option?.perVisit);
  if (oneTap && card.kind === 'offer' && card.mode === 'priced' && price > 0) {
    // The buy action is the offer's only button and stays gold (owner 08-13).
    return (
      <button type="button" onClick={onBuy} data-glass-accent="" data-glass-size="primary" style={{ ...buttonStyle, minHeight: 48 }}>
        Add now, {money(price)} per application
      </button>
    );
  }
  return (
    <button type="button" disabled={state === 'sending'} onClick={onRequest} style={buttonStyle}>
      {state === 'sending' ? 'Sending…' : 'Get a price'}
    </button>
  );
}

export default function ServiceOfferRow({ card, state = 'idle', tierLine = null, oneTap = false, first = false, onRequest, onBuy }) {
  const canAsk = card.kind === 'offer' || card.kind === 'ask';
  return (
    <div style={{ padding: '14px 0', borderTop: first ? 'none' : `1px solid ${SHELL.border}` }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 200px', minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{card.title}</div>
          {card.body && <div style={{ marginTop: 2, fontSize: 14, color: SHELL.muted, lineHeight: 1.45 }}>{card.body}</div>}
          {tierLine && <div style={{ marginTop: 2, fontSize: 14, color: SHELL.muted, lineHeight: 1.45 }}>{tierLine}</div>}
        </div>
        {canAsk && <OfferAction card={card} state={state} oneTap={oneTap} onRequest={onRequest} onBuy={onBuy} />}
      </div>
      <div role="status">
        {state === 'sent' && (
          <div style={{ marginTop: 8, fontSize: 14, fontWeight: 700, color: B.glassNavy }}>
            Request received. We&apos;ll confirm the details with you before anything is scheduled.
          </div>
        )}
        {state === 'failed' && (
          <div style={{ marginTop: 8, fontSize: 14, color: '#9A3412' }}>
            That didn&apos;t go through. Please try again, or call (941) 297-5749.
          </div>
        )}
      </div>
    </div>
  );
}
