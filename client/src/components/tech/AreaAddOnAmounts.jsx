// The treated area and rate of each product on an area add-on visit (Fast Complete), and the total they come to.
import { ProductWarning, useProductWarnings } from '../ProductWarnings';
import React from 'react';
import { Field, Input } from '../ui';
import { addOnRateOf, addOnRowPatch, areaTotal } from '../../lib/area-addon-report-rows';
import { governedRateText, isChemicalAreaAddOnKey, isGovernedProduct } from '../../lib/areaAddOns';
import { amountText } from '../../lib/fast-complete-products';

const unitWords = (unit) => {
  const [amount, basis] = String(unit || '').replace('fl_oz', 'fl oz').split('/');
  if (basis && !/^1000sf$/i.test(basis)) return `${amount} per ${basis}`;
  return `${amount} per 1,000 sq ft`;
};

// `shown` false (product warnings off): not that the grass is wrong for the rate. A missing or unverified rate is still said.
function rateNote(governed, row, shown) {
  if (!isGovernedProduct(governed, row.product)) return governed?.productName ? `This add-on is sold with ${governed.productName}.` : '';
  if (governed.withheld) return [(shown || !/ and the grass /.test(governed.withheld)) && governed.withheld, 'Enter the rate you used.'].filter(Boolean).join(' ');
  return `Label rate: ${governedRateText(governed)}.`;
}

// The label rate is the most this add-on takes: a higher one is flagged for the office after the send.
const isOverRate = (governed, row, rate) => isGovernedProduct(governed, row.product) && !governed.withheld
  && rate.rateUnit === governed.rateUnit && Number(rate.rate) > Number(governed.ratePer1000);

function AddOnProduct({ row, rate, governed, locked, onChange }) {
  const current = { rate: rate.rate, rateUnit: rate.rateUnit, areaSqFt: row.areaSqFt };
  const total = areaTotal(rate.rate, rate.rateUnit, row.areaSqFt);
  const change = (patch) => onChange(addOnRowPatch(patch, current));
  const note = rateNote(governed, row, useProductWarnings());
  return (
    <div className="tech-product-editor" role="group" aria-label={`${row.name} area and rate`}>
      <h4 className="tech-product-editor-name">{row.name}</h4>
      <Field label={row.areaEstimated ? 'Treated sq ft (estimate)' : 'Treated sq ft'} className="tech-visit-field">
        <Input className="tech-visit-control" type="number" inputMode="numeric" min="1" step="1" value={row.areaSqFt ?? ''} disabled={locked} onChange={(e) => change({ areaSqFt: e.target.value })} />
      </Field>
      <Field label={`Rate, ${unitWords(rate.rateUnit)}`} className="tech-visit-field">
        <Input className="tech-visit-control" type="number" inputMode="decimal" min="0" step="any" value={rate.rate ?? ''} disabled={locked} onChange={(e) => change({ rate: e.target.value })} />
      </Field>
      {total && <p className="tech-visit-status" role="status">{`Total: ${amountText(total.totalAmount, total.amountUnit)}`}</p>}
      {isOverRate(governed, row, rate) && <ProductWarning><p className="tech-visit-muted tech-visit-status--warn" role="status">That is over the label rate. The office will review it.</p></ProductWarning>}
      {note && <p className="tech-visit-muted">{note}</p>}
    </div>
  );
}

export default function AreaAddOnAmounts({ own, active, rateOf, locked, onChange }) {
  if (!isChemicalAreaAddOnKey(own?.key)) return null;
  return (
    <section className="tech-visit-choice-section">
      <h3 className="tech-visit-section-title">Area treated</h3>
      {own.governed?.productNote && <p className="tech-visit-muted tech-visit-status--warn" role="status">{own.governed.productNote}</p>}
      {!active.length && <p className="tech-visit-muted">Add the product you applied.</p>}
      {active.map((row) => (
        <AddOnProduct key={row.productId} row={row} rate={addOnRateOf(row, rateOf(row))} governed={own.governed} locked={locked} onChange={(patch) => onChange(row.productId, patch)} />
      ))}
    </section>
  );
}
