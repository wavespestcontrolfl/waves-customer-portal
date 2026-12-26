// client/src/components/tech/FastCompleteMosquitoSheet.jsx
//
// Fast Complete for MOSQUITO visits (owner 2026-12-23): the monthly and seasonal
// plans and the one-time spray, laid out like the other short forms it shares its
// sheet with (FastCompleteTermiteParts.jsx). A note, optional photos and
// the protocol's products, their amounts worked out from the
// size of the yard. Misting systems and combined visits keep what they had.
//
// Every visit completes through the full /admin/dispatch/:id/complete, so every
// server rule still runs. The mosquito level is not asked, and what is read from
// the note (lib/mosquito-short-form.js) is not shown (both owner 2026-12-23). Standing
// water is not asked either: the note says it (owner 2026-12-24).
import React, { useCallback, useId, useMemo, useState } from 'react';
import { amountText, productUnits } from '../../lib/fast-complete-products';
import { MOSQUITO_SHORT_FORM, isCounted, mosquitoRecord, protocolRows, readMosquitoNote, rowAmount, tankGallons } from '../../lib/mosquito-short-form';
import { AmountEntry, OtherProductButton, useProductPicker } from './FastCompleteParts';
import ProductList, { useOpenProduct } from './ProductList';
import ProductsHead from './ProductsHead';
import { TermiteSheet, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { Button, Input } from '../ui';

const WORK = 'mosquito visit';
const PHOTO_SLOTS = [
  { key: 'mosquito_treated', label: 'Treated area', caption: 'The shrubs or shade you sprayed', photoType: 'after', reportCaption: 'Treated area' },
  { key: 'mosquito_water', label: 'Water or problem spot', caption: 'Standing water, or where they rest', photoType: 'progress', reportCaption: 'What we found' },
  { key: 'mosquito_other', label: 'Anything else', caption: 'Whatever is worth showing', photoType: 'progress', reportCaption: 'Also from today' },
];

function mosquitoContext(data) {
  return {
    products: (Array.isArray(data?.products) ? data.products : []).filter(Boolean), typed: data?.typed === true,
    yardSqft: Number(data?.yardSqft) > 0 ? Number(data.yardSqft) : null, yardEstimated: data?.yardEstimated === true, mix: data?.mix, mixNote: data?.mixNote || '',
  };
}

function addedRow(product) {
  const { dimension, unit } = isCounted(product) ? { dimension: 'count', unit: 'each' } : productUnits(product, { method: '' });
  return { product, productId: product.id, name: product.name, kind: 'other', active: true, dimension, totalAmount: '', amountUnit: unit };
}

function useProductRows(ctx) {
  const [rows, setRows] = useState(() => protocolRows(ctx.products, ctx.mix));
  const updateRow = useCallback((productId, patch) => setRows((prev) => prev.map((row) => (row.productId === productId ? { ...row, ...patch } : row))), []);
  const addProduct = useCallback((product) => setRows((prev) => (prev.some((row) => row.productId === product.id)
    ? prev.map((row) => (row.productId === product.id ? { ...row, active: true } : row))
    : [...prev, addedRow(product)])), []);
  const removeRow = useCallback((productId) => setRows((prev) => prev.filter((row) => row.productId !== productId)), []);
  return { rows, active: rows.filter((row) => row.active), updateRow, addProduct, removeRow };
}

// The first answer Complete still waits for, or ''.
function missingAnswer(active, amounts) {
  const row = active.find((item) => !rowAmount(item, amounts));
  if (!row) return '';
  return { tank: 'How many gallons did you spray?', dunk: 'How many dunks did you use?' }[row.kind] || `Enter the amount for ${row.name}.`;
}

// What is worth a second look: never a hold.
const reminderFor = (heard) => (heard.refused
  ? `The report can’t say “${heard.refused}”, so that line is left off. Reword it if the customer should see it.` : '');

export default function FastCompleteMosquitoSheet(props) {
  return <TermiteSheet {...props} work={WORK} contextPath="mosquito" contextExtra={mosquitoContext} serviceLine="mosquito" savedAs={MOSQUITO_SHORT_FORM} form={MosquitoForm} />;
}

function MosquitoForm(props) {
  const { service, ctx, locked, dictationPending, onFullForm, isMobile } = props;
  const products = useProductRows(ctx);
  const { rows, active } = products;
  const fromYard = tankGallons(ctx.yardSqft, ctx.mix);
  const state = useTermiteForm({ service, initial: { gallons: String(fromYard || ''), gallonsTyped: false, dunks: '1' }, readNote: readMosquitoNote });
  const { form, setField, heard } = state;
  const { gallons, gallonsTyped, dunks } = form;
  const picker = useProductPicker({ products: ctx.products, commonProducts: [], rows, locked: locked || dictationPending, isMobile, onFullForm, onPick: products.addProduct });
  const yardSqft = Number(gallons) === fromYard ? ctx.yardSqft : null;

  return (
    <TermiteVisitForm
      {...props}
      placeholder="What you sprayed and saw"
      slots={PHOTO_SLOTS}
      state={state}
      missing={missingAnswer(active, form)}
      reminder={reminderFor(heard)}
      record={() => mosquitoRecord({ typed: ctx.typed, rows: active, gallons, gallonsTyped, dunks, yardSqft, heard })}
      summary={active.map((row) => row.name).join(', ') || 'Mosquito visit'}
      applicationsRecorded={active.length > 0}
      picker={picker}
    >
      <ProductsSection products={products} form={form} ctx={ctx} locked={locked} picker={picker} setField={setField} />
    </TermiteVisitForm>
  );
}

function tileDetail(row, amounts, estimated) {
  if (!row.active) return `${row.where} · Tap if applied`;
  const amount = rowAmount(row, amounts);
  if (!amount) return 'How much?';
  if (row.kind === 'dunk') return `${amount.totalAmount} dunk${amount.totalAmount === 1 ? '' : 's'}`;
  return `${amountText(amount.totalAmount, amount.amountUnit)}${row.kind === 'tank' && estimated ? ' · Estimate' : ''}`;
}

function ProductsSection({ products, form, ctx, locked, picker, setField }) {
  const { rows, updateRow, removeRow } = products;
  const estimated = ctx.yardEstimated && !form.gallonsTyped;
  const shown = useMemo(() => rows.map((row) => ({ ...row, added: row.kind === 'other', toggles: row.kind === 'dunk' })), [rows]);
  const [openId, setOpenId] = useOpenProduct(shown);
  const editor = (row) => {
    if (row.kind === 'dunk') return <AmountBox label="Dunks" mode="numeric" value={form.dunks} locked={locked} onChange={(value) => setField('dunks', value)} />;
    if (row.kind === 'tank') return <AmountBox label="Gallons sprayed" mode="decimal" value={form.gallons} locked={locked} onChange={(value) => { setField('gallons', value); setField('gallonsTyped', true); }} />;
    return <OtherProduct row={row} locked={locked} onChange={(patch) => updateRow(row.productId, patch)} onRemove={() => removeRow(row.productId)} />;
  };
  return (
    <section className="tech-visit-choice-section">
      <ProductsHead search={picker.inlineSearch} />
      {ctx.mixNote && <p className="tech-brief-warning" role="status">{ctx.mixNote}</p>}
      <ProductList
        suggested rows={shown} locked={locked} openId={openId} onOpen={setOpenId}
        detail={(row) => tileDetail(row, form, estimated)} onActive={(row, active) => updateRow(row.productId, { active })} editor={editor}
      />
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
  const amountId = useId();
  return (
    <div className="tech-product-editor">
      <AmountEntry id={amountId} row={row} locked={locked} onChange={onChange} />
      <div className="tech-product-editor-actions">
        <Button type="button" variant="secondary" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
      </div>
    </div>
  );
}
