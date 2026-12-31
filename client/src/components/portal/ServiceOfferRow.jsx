// One service the customer could add (Home and My Plan). The server writes the
// title, body and any price; RecommendationsCard owns the request and purchase
// state. One row: what it is on the left, the one action on the right. A service
// sold at more than one visit count (`card.choices`) shows one option for each,
// and the action buys the picked one.
import { useState } from 'react';
import { BUTTON_BASE, COLORS as B, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE as SHELL } from '../../theme-customer';

const buttonStyle = {
  ...BUTTON_BASE, letterSpacing: 0, minHeight: 44, padding: '10px 15px', borderRadius: 10, boxShadow: 'none',
  background: SHELL.surface, color: B.glassNavy, border: `1px solid ${SHELL.borderStrong}`,
  fontSize: 14, fontWeight: 700, fontFamily: FONTS.body, position: 'relative',
};
const money = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

const visitsAYear = (cadence) => String(cadence || '').replace(/\/(yr|year)$/, ' a year');

// What the action buys: the picked choice, with its own price and fingerprint.
function usePickedOffer(offered, oneTap) {
  const [pickedId, pick] = useState(null);
  const choices = oneTap && offered.choices?.length > 1 ? offered.choices : null;
  if (!choices) return { card: offered, choices };
  const picked = choices.find(({ option }) => option.id === pickedId) || choices[0];
  return { card: { ...offered, body: '', ...picked }, choices, pick };
}

function VisitChoice({ card, pickedId, onPick }) {
  return (
    <div role="radiogroup" aria-label={`${card.title}: visits a year`}
      style={{ marginTop: 10, maxWidth: 420, display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
      {card.choices.map(({ option }) => {
        const picked = option.id === pickedId;
        return (
          <button key={option.id} type="button" role="radio" aria-checked={picked} onClick={() => onPick(option.id)}
            className="waves-focus-ring"
            style={{
              textAlign: 'left', padding: '10px 12px', minHeight: 44, borderRadius: 8, cursor: 'pointer',
              border: `1.5px solid ${picked ? B.glassNavy : '#D8D0C0'}`, background: picked ? '#F2F7FB' : '#fff',
              color: B.glassNavy, fontFamily: FONTS.body, display: 'grid', gap: 2,
            }}>
            <span style={{ fontSize: 14, fontWeight: 700, lineHeight: 1.25 }}>{visitsAYear(option.cadence)}</span>
            <span style={{ fontSize: 14, color: SHELL.muted, lineHeight: 1.3 }}>{money(option.perVisit)} per application</span>
          </button>
        );
      })}
    </div>
  );
}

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

export default function ServiceOfferRow({ card: offered, state = 'idle', tierLine = null, oneTap = false, first = false, onRequest, onBuy }) {
  const { card, choices, pick } = usePickedOffer(offered, oneTap);
  const canAsk = card.kind === 'offer' || card.kind === 'ask';
  return (
    <div style={{ padding: '14px 0', borderTop: first ? 'none' : `1px solid ${SHELL.border}` }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 200px', minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{card.title}</div>
          {card.body && <div style={{ marginTop: 2, fontSize: 14, color: SHELL.muted, lineHeight: 1.45 }}>{card.body}</div>}
          {tierLine && <div style={{ marginTop: 2, fontSize: 14, color: SHELL.muted, lineHeight: 1.45 }}>{tierLine}</div>}
          {choices && <VisitChoice card={card} pickedId={card.option.id} onPick={pick} />}
        </div>
        {canAsk && <OfferAction card={card} state={state} oneTap={oneTap} onRequest={onRequest} onBuy={() => onBuy(card)} />}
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
