// client/src/components/tech/ExclusionMaterials.jsx
// admin-ui-standard: v1
//
// How much of each exclusion material the visit used, so it comes off stock (services/visit-stock-usage.js). Counted as
// Inventory stocks it: rolls, bags and tubes. It is not on the report and never holds Complete. Screws and washers are
// too small to count on a visit, so the office counts them on the shelf.
import React, { useId, useState } from 'react';
import { Input } from '../ui';

const MATERIALS = [
  { label: 'Hardware cloth, rolls', name: /hardware cloth/i },
  { label: 'Copper mesh, rolls', name: /copper mesh/i },
  { label: 'Steel wool, bags', name: /steel wool/i },
  // The one for stucco, block and concrete. Inventory's other sealants are for other work.
  { label: 'Concrete sealant, tubes', name: /^dap concrete sealant/i },
];

/** The materials Inventory carries, in the order above: [{ label, productId }]. One it lists twice has no box: the wrong one could come off. */
export function exclusionMaterials(products) {
  const supplies = (products || []).filter((product) => product?.category === 'supplies');
  return MATERIALS.flatMap(({ label, name }) => {
    const matches = supplies.filter((item) => name.test(item.name || ''));
    return matches.length === 1 ? [{ label, productId: String(matches[0].id) }] : [];
  });
}

const restoredAmounts = (saved) => Object.fromEntries((Array.isArray(saved) ? saved : []).map((line) => [String(line.productId), String(line.amount)]));

/** The sheet's materials: `card(locked)` draws the boxes, `field()` is what the completion sends (nothing when none was entered). */
export function useExclusionMaterials({ enabled, products, restored }) {
  const [amounts, setAmounts] = useState(() => restoredAmounts(restored?.materialsUsed));
  const items = enabled ? exclusionMaterials(products) : [];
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
