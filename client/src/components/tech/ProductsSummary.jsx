// client/src/components/tech/ProductsSummary.jsx
//
// The pest sheet's folded Products section (owner 2026-12-21): the search box always there, then one product per line
// with its amount on the right, the tank on its own line, and a label limit marked above them. Edit opens the tiles.
import React from 'react';
import { Button } from '../ui';
import { amountText, hasAmount } from '../../lib/fast-complete-products';

function ProductLines({ active, badge }) {
  return (
    <ul className="tech-brief-list">
      {!active.length && <li className="tech-brief-row">None selected</li>}
      {active.map((row) => (
        <li key={row.productId} className="tech-brief-row">
          <strong>{row.name}</strong>
          <strong className="tech-brief-value">{hasAmount(row) ? amountText(row.totalAmount, row.amountUnit) : 'No amount'}</strong>
        </li>
      ))}
      {badge?.tank && <li className="tech-brief-row"><strong>Tank</strong><strong className="tech-brief-value">{badge.tank}</strong></li>}
      {badge && <li className="tech-brief-row tech-brief-source" data-testid="product-sizing-badge">{badge.size ? `Sized for ${badge.size}` : badge.text}</li>}
    </ul>
  );
}

export default function ProductsSummary({ active, locked, onOpen, search, taurusNote = null, sizing = null }) {
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Products</h3>
        <Button type="button" variant="ghost" className="tech-visit-action" aria-expanded={false} disabled={locked} onClick={onOpen}>Edit</Button>
      </div>
      {search}
      {taurusNote && <p className="tech-brief-warning" role="status">{taurusNote}</p>}
      {sizing?.topchoiceNote && <p className="tech-brief-warning" role="status">{sizing.topchoiceNote}</p>}
      <ProductLines active={active} badge={sizing?.badge} />
    </section>
  );
}
