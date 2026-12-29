// client/src/components/tech/FullFormStock.jsx
// admin-ui-standard: v1
//
// The full completion form's stock lines, the short sheets' own (owner 2026-12-29, "fix the ones that doesn't come off"): materials
// used, Victor traps on a check, and the gallons of a lawn spot spray. The form keeps the values, so its draft holds them.
import React from 'react';
import GallonsPicker from './GallonsPicker';
import { VisitMaterialsCard, materialsField } from './VisitMaterials';
import { countsTrapsUsed } from '../../lib/full-form-stock';
import { trapsUsedOf } from '../../lib/rodent-trapping-short-form';

const MOST_TRAPS = 99;
export const NO_STOCK_USED = { materials: {}, traps: '' };

/** The saved draft's lines, or none. */
export const restoredStockUsed = (saved) => ({ materials: { ...saved?.materials }, traps: String(saved?.traps || '') });
export const anyStockUsed = ({ materials, traps }) => trapsUsedOf(traps) !== 0 || Object.values(materials).some((amount) => amount > 0);

const NO_WORK = ['incomplete', 'inspection_only', 'customer_declined'];
/** What this visit can count: the server's materials, its typed findings (its own and each companion's), and whether it did work. */
export const stockLinesOf = ({ defaults, visitOutcome, schema, values, companions, companionState }) => ({
  items: defaults?.materials || [],
  worked: !NO_WORK.includes(visitOutcome),
  sections: [{ type: schema?.type, values }, ...companions.map(({ type }) => ({ type, values: companionState[type]?.values }))],
});

/** What the completion sends: only what the visit's own lines hold, and nothing for a visit that did no work. */
export function stockUsedFields({ materials, traps }, { items = [], sections, worked }) {
  if (!worked) return {};
  const trapsUsed = countsTrapsUsed(sections) ? trapsUsedOf(traps) : 0;
  return { ...materialsField(items.filter((item) => !item.traps), materials), ...(trapsUsed ? { trapsUsed } : {}) };
}

export function FullFormStock({ value, items = [], sections, worked, locked, onChange }) {
  if (!worked) return null;
  const onCheck = countsTrapsUsed(sections);
  const lines = items.filter((item) => !item.traps || onCheck).map((item) => (item.traps ? { ...item, least: -MOST_TRAPS, most: MOST_TRAPS } : item));
  const trapId = items.find((item) => item.traps)?.productIds[0];
  const setAmounts = (update) => onChange((prev) => {
    const { [trapId]: traps = 0, ...materials } = update({ ...prev.materials, [trapId]: trapsUsedOf(prev.traps) });
    return { materials, traps: traps ? String(traps) : '' };
  });
  return (
    <VisitMaterialsCard title={onCheck ? 'Traps and materials used' : undefined} items={lines} locked={locked}
      amounts={{ ...value.materials, [trapId]: trapsUsedOf(value.traps) }} onChange={setAmounts} />
  );
}

export const SpotGallons = ({ row, shown, locked, onChange }) => (shown ? (
  <div style={{ flex: '1 1 100%', minWidth: 0 }}>
    <GallonsPicker row={row} ask="Gallons sprayed" named={`Gallons sprayed: ${row.name}`} locked={locked} onChange={onChange} />
  </div>
) : null);
