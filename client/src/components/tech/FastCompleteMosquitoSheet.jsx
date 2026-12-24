// client/src/components/tech/FastCompleteMosquitoSheet.jsx
//
// Fast Complete for MOSQUITO visits (owner 2026-12-23): the monthly and seasonal
// plans and the one-time spray, laid out like the other short forms it shares its
// sheet with (FastCompleteTermiteParts.jsx). A note, optional photos, one question
// (standing water) and the protocol's products, their amounts worked out from the
// size of the yard. Misting systems and combined visits keep what they had.
//
// Every visit completes through the full /admin/dispatch/:id/complete, so every
// server rule still runs. The mosquito level is not asked, and what is read from
// the note (lib/mosquito-short-form.js) is not shown (both owner 2026-12-23).
import React, { useCallback, useId, useState } from 'react';
import { amountText, categoryLabel, productUnits } from '../../lib/fast-complete-products';
import { MOSQUITO_SHORT_FORM, WATER_CHOICES, isCounted, mosquitoRecord, protocolRows, readMosquitoNote, rowAmount, tankGallons } from '../../lib/mosquito-short-form';
import { AmountEntry, OtherProductButton, ProductTileButton, useProductPicker } from './FastCompleteParts';
import { ChoiceChips, TermiteSheet, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { ProductPhotoById } from '../ProductPhoto';
import { Button, Input } from '../ui';

const WORK = 'mosquito visit';
const PHOTO_SLOTS = [
  { key: 'mosquito_treated', label: 'Treated area', required: false, caption: 'The shrubs or shade you sprayed', photoType: 'after', reportCaption: 'Treated area' },
  { key: 'mosquito_water', label: 'Water or problem spot', required: false, caption: 'Standing water, or where they rest', photoType: 'progress', reportCaption: 'What we found' },
  { key: 'mosquito_other', label: 'Anything else', required: false, caption: 'Whatever is worth showing', photoType: 'progress', reportCaption: 'Also from today' },
];

function mosquitoContext(data) {
  return { products: (Array.isArray(data?.products) ? data.products : []).filter(Boolean), typed: data?.typed === true, yardSqft: Number(data?.yardSqft) > 0 ? Number(data.yardSqft) : null };
}

function addedRow(product) {
  const { dimension, unit } = isCounted(product) ? { dimension: 'count', unit: 'each' } : productUnits(product, { method: '' });
  return { product, productId: product.id, name: product.name, kind: 'other', active: true, dimension, totalAmount: '', amountUnit: unit };
}

function useProductRows(ctx) {
  const [rows, setRows] = useState(() => protocolRows(ctx.products));
  const updateRow = useCallback((productId, patch) => setRows((prev) => prev.map((row) => (row.productId === productId ? { ...row, ...patch } : row))), []);
  const addProduct = useCallback((product) => setRows((prev) => (prev.some((row) => row.productId === product.id)
    ? prev.map((row) => (row.productId === product.id ? { ...row, active: true } : row))
    : [...prev, addedRow(product)])), []);
  const removeRow = useCallback((productId) => setRows((prev) => prev.filter((row) => row.productId !== productId)), []);
  return { rows, active: rows.filter((row) => row.active), updateRow, addProduct, removeRow };
}

// The first answer Complete still waits for, or ''.
function missingAnswer(water, active, amounts) {
  if (!water) return 'Any standing water?';
  const row = active.find((item) => !rowAmount(item, amounts));
  if (!row) return '';
  return { tank: 'How many gallons did you spray?', dunk: 'How many dunks did you use?' }[row.kind] || `Enter the amount for ${row.name}.`;
}

// What is worth a second look: never a hold.
function reminderFor({ water, active, heard }) {
  return [
    heard.refused && `The report can’t say “${heard.refused}”, so that line is left off. Reword it if the customer should see it.`,
    water === 'none' && active.some((row) => row.kind === 'dunk') && 'You used a dunk, but standing water says None found.',
  ].find(Boolean);
}

export default function FastCompleteMosquitoSheet(props) {
  return <TermiteSheet {...props} work={WORK} contextPath="mosquito" contextExtra={mosquitoContext} serviceLine="mosquito" savedAs={MOSQUITO_SHORT_FORM} form={MosquitoForm} />;
}

function MosquitoForm(props) {
  const { service, ctx, locked, dictationPending, onFullForm, isMobile } = props;
  const products = useProductRows(ctx);
  const { rows, active } = products;
  const fromYard = tankGallons(ctx.yardSqft);
  const state = useTermiteForm({ service, initial: { water: '', gallons: String(fromYard || ''), gallonsTyped: false, dunks: '1' }, readNote: readMosquitoNote });
  const { form, setField, heard } = state;
  const { water, gallons, gallonsTyped, dunks } = form;
  const picker = useProductPicker({ products: ctx.products, commonProducts: [], rows, locked: locked || dictationPending, isMobile, onFullForm, onPick: products.addProduct });
  const yardSqft = Number(gallons) === fromYard ? ctx.yardSqft : null;

  return (
    <TermiteVisitForm
      {...props}
      placeholder="What you sprayed, any water you found, what you recommend"
      slots={PHOTO_SLOTS}
      state={state}
      missing={missingAnswer(water, active, form)}
      reminder={reminderFor({ water, active, heard })}
      record={() => mosquitoRecord({ typed: ctx.typed, water, rows: active, gallons, gallonsTyped, dunks, yardSqft, heard })}
      summary={active.map((row) => row.name).join(', ') || 'Mosquito visit'}
      applicationsRecorded={active.length > 0}
      picker={picker}
    >
      <ChoiceChips title="Standing water?" columns={1} choices={WATER_CHOICES} value={water} locked={locked} onPick={(value) => setField('water', value)} />
      <ProductsSection products={products} form={form} fromYard={fromYard} yardSqft={yardSqft} locked={locked} picker={picker} setField={setField} />
    </TermiteVisitForm>
  );
}

function tileDetail(row, amounts) {
  if (!row.active) return `${row.where} · Tap if applied`;
  const amount = rowAmount(row, amounts);
  if (!amount) return 'How much?';
  return row.kind === 'dunk' ? `${amount.totalAmount} dunk${amount.totalAmount === 1 ? '' : 's'}` : amountText(amount.totalAmount, amount.amountUnit);
}

function ProductsSection({ products, form, fromYard, yardSqft, locked, picker, setField }) {
  const { rows, active, updateRow, removeRow } = products;
  const [editing, setEditing] = useState(false);
  const has = (kind) => active.some((row) => row.kind === kind);
  // With no size for the property the tech types the gallons.
  const boxes = [
    has('tank') && (editing || !fromYard) && { key: 'gallons', label: 'Gallons sprayed', mode: 'decimal' },
    has('dunk') && editing && { key: 'dunks', label: 'Dunks', mode: 'numeric' },
  ].filter(Boolean);
  const offersEdit = !editing && ((has('tank') && fromYard) || has('dunk'));
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Products used</h3>
        {rows.some((row) => row.kind !== 'other') && <span className="tech-visit-muted">Mosquito protocol</span>}
      </div>
      {picker.inlineSearch}
      <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-product-lines--suggested">
        {rows.map((row) => (
          <ProductTileButton key={row.productId} row={row} detail={tileDetail(row, form)} off={!row.active} added={row.kind === 'other' && row.active} ariaProps={{ 'aria-pressed': row.active }} disabled={locked} onClick={() => updateRow(row.productId, { active: !row.active })} />
        ))}
      </div>
      {has('tank') && yardSqft && <p className="tech-visit-muted">{`From the property: ${yardSqft.toLocaleString('en-US')} sq ft of yard, ${form.gallons} gallons`}</p>}
      {boxes.length > 0 && (
        <div className="tech-visit-tile-grid">
          {boxes.map((box) => <AmountBox key={box.key} label={box.label} mode={box.mode} value={form[box.key]} locked={locked} onChange={(value) => { setField(box.key, value); if (box.key === 'gallons') setField('gallonsTyped', true); }} />)}
        </div>
      )}
      {offersEdit && <Button type="button" variant="secondary" className="tech-visit-action" disabled={locked} onClick={() => setEditing(true)}>Used a different amount</Button>}
      {active.filter((row) => row.kind === 'other').map((row) => (
        <OtherProduct key={row.productId} row={row} locked={locked} onChange={(patch) => updateRow(row.productId, patch)} onRemove={() => removeRow(row.productId)} />
      ))}
      {!picker.inlineSearch && <OtherProductButton {...picker.button} popover={picker.popover} />}
    </section>
  );
}

function AmountBox({ label, mode, value, locked, onChange }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="tech-product-editor-label">{label}</label>
      <Input id={id} className="tech-visit-control" type="number" inputMode={mode} min="0" step={mode === 'numeric' ? '1' : 'any'} disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

function OtherProduct({ row, locked, onChange, onRemove }) {
  const nameId = useId();
  const amountId = useId();
  return (
    <div role="group" aria-labelledby={nameId} className="tech-product-editor">
      <div className="tech-product-editor-head">
        <ProductPhotoById productId={row.productId} size={44} />
        <h4 id={nameId} className="tech-product-editor-name">{row.name}</h4>
        <span className="tech-visit-muted">{categoryLabel(row.product)}</span>
      </div>
      <AmountEntry id={amountId} row={row} locked={locked} onChange={onChange} />
      <div className="tech-product-editor-actions">
        <Button type="button" variant="secondary" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
      </div>
    </div>
  );
}
