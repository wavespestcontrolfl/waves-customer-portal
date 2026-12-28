// client/src/components/tech/VisitMaterials.jsx
// admin-ui-standard: v1
//
// The boxes for what a visit used that is not a product on its report, so it comes off stock (owner 2026-12-28, "everything to come
// off stock"). The server lists them (services/visit-stock-usage.js). All optional: none is on the report or holds Complete.
import React, { useId, useState } from 'react';
import { Input } from '../ui';

const restoredAmounts = (saved) => Object.fromEntries((Array.isArray(saved) ? saved : []).map((line) => [String(line.productId), String(line.amount)]));

/** `items`: [{ label, productId }]. `card(locked)` draws the boxes, `field()` is what the completion sends (nothing when none was entered). */
export function useVisitMaterials({ items = [], restored }) {
  const [amounts, setAmounts] = useState(() => restoredAmounts(restored?.materialsUsed));
  const field = () => {
    const materialsUsed = items.map(({ productId }) => ({ productId, amount: Number(amounts[productId]) })).filter(({ amount }) => amount > 0);
    return materialsUsed.length ? { materialsUsed } : {};
  };
  const card = (locked) => (items.length > 0
    ? <MaterialBoxes items={items} amounts={amounts} locked={locked} onChange={(id, text) => setAmounts((prev) => ({ ...prev, [id]: text }))} />
    : null);
  return { field, card };
}

function MaterialBoxes({ items, amounts, locked, onChange }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="tech-visit-section-title">Materials used</h3>
      <div className="tech-visit-tile-grid">
        {items.map(({ label, productId }) => (
          <div key={productId}>
            <label htmlFor={`${id}-${productId}`} className="tech-product-editor-label">{label}</label>
            <Input
              id={`${id}-${productId}`} className="tech-visit-control" type="number" inputMode="decimal" min="0" step="any" placeholder="0"
              disabled={locked} value={amounts[productId] || ''} onChange={(e) => onChange(productId, e.target.value)}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
