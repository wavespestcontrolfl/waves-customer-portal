// client/src/components/tech/VisitMaterials.jsx
// admin-ui-standard: v1
//
// What a visit used that is not a product on its report, so it comes off stock (owner 2026-12-28, "everything to come off stock").
// Tapped, never typed (same day): −1 and +1 for what is counted, the size of a piece of wire mesh, and a slide for how much sealant went. The server lists the items
// (services/visit-stock-usage.js). All optional: none is on the report or holds Complete.
import React, { useId } from 'react';
import { Button } from '../ui';
import { RateSlider } from '../admin/MixParts';
import { BesideProductPhoto } from '../ProductPhoto';
import { Chip } from './FastCompleteParts';
import { useDraftState } from '../../hooks/useSheetDraft';

const MOST = 999;
const SEALANT_STEPS = [[0, '0'], [0.25, '¼'], [0.5, '½'], [0.75, '¾'], [1, '1'], [2, '2'], [3, '3'], [4, '4']].map(([amount, label]) => ({ amount, label }));

const restoredAmounts = (saved) => Object.fromEntries((Array.isArray(saved) ? saved : []).map((line) => [String(line.productId), line.amount]));

/** `items`: [{ label, productIds, step, slide, choices }]. `card(locked)` draws them, `field()` is what the completion sends (nothing when none was used). */
export function useVisitMaterials({ items = [], restored }) {
  const [amounts, setAmounts] = useDraftState('materials', () => restoredAmounts(restored?.materialsUsed));
  const field = () => materialsField(items, amounts);
  const card = (locked) => <VisitMaterialsCard items={items} amounts={amounts} locked={locked} onChange={setAmounts} />;
  return { field, card };
}

/** What the completion sends for `amounts`, a map of product id to amount: nothing when none was used. */
export function materialsField(items, amounts) {
  const materialsUsed = items.flatMap(({ productIds }) => productIds).map((productId) => ({ productId, amount: amounts[productId] })).filter(({ amount }) => amount > 0);
  return materialsUsed.length ? { materialsUsed } : {};
}

/** The lines, for a form that keeps `amounts` itself. `onChange` gets an updater. */
export function VisitMaterialsCard({ title = 'Materials used', items, amounts, locked, onChange }) {
  const pick = (item, amount) => onChange((prev) => ({ ...prev, ...Object.fromEntries(item.productIds.map((id) => [id, amount])) }));
  return items.length > 0 ? <Materials title={title} items={items} amounts={amounts} locked={locked} onPick={pick} /> : null;
}

const lineFor = (item) => (item.slide && SlideLine) || (item.choices && SizeLine) || CountLine;

function Materials({ title, items, amounts, locked, onPick }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="tech-visit-section-title">{title}</h3>
      <div className="tech-material-lines mb-4 grid gap-3">
        {items.map((item) => {
          const Line = lineFor(item);
          return <Line key={item.label} item={item} amount={amounts[item.productIds[0]] || 0} locked={locked} onPick={(amount) => onPick(item, amount)} />;
        })}
      </div>
    </section>
  );
}

const Name = ({ item }) => (
  <BesideProductPhoto productId={item.productIds[0]}>
    <span className="tech-wrapup-stepper-text">{item.label}</span>
  </BesideProductPhoto>
);

function CountLine({ item, amount, locked, onPick }) {
  const { label, step, least = 0, most = MOST } = item;
  return (
    <div className="tech-wrapup-stepper">
      <Name item={item} />
      <Button type="button" variant="row" className="tech-visit-action" aria-label={`${step} less: ${label}`} disabled={locked || amount <= least} onClick={() => onPick(Math.max(least, amount - step))}>{`−${step}`}</Button>
      <span className="tech-material-count" role="status">{String(amount).replace('-', '−')}</span>
      <Button type="button" variant="row" className="tech-visit-action" aria-label={`${step} more: ${label}`} disabled={locked || amount >= most} onClick={() => onPick(Math.min(most, amount + step))}>{`+${step}`}</Button>
    </div>
  );
}

// A size to tap; a second tap takes it off.
function SizeLine({ item, amount, locked, onPick }) {
  return (
    <div className="tech-wrapup-stepper" role="group" aria-label={item.label}>
      <Name item={item} />
      {item.choices.map((choice) => (
        <Chip key={choice.label} label={choice.label} disabled={locked} pressed={amount === choice.amount} onClick={() => onPick(amount === choice.amount ? 0 : choice.amount)} />
      ))}
    </div>
  );
}

function SlideLine({ item, amount, locked, onPick }) {
  const step = Math.max(0, SEALANT_STEPS.findIndex((choice) => choice.amount === amount));
  return (
    <div>
      <Name item={item} />
      <RateSlider steps={SEALANT_STEPS} step={step} label={item.label} disabled={locked} onStep={(next) => onPick(SEALANT_STEPS[next].amount)} />
    </div>
  );
}
