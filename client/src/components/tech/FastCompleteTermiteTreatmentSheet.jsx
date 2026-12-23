// client/src/components/tech/FastCompleteTermiteTreatmentSheet.jsx
//
// Fast Complete for TERMITE TREATMENTS (trenching, liquid, foam and spot visits),
// laid out like the lawn and tree & shrub sheets (owner 2026-12-23): a note, the
// photos, how the work was done, the products, the posted notice, who was home.
// New-construction pre-treats, WDO and the slab certificate keep the full form.
//
// The visit stays a TYPED termite_treatment completion through the full
// /admin/dispatch/:id/complete, so every server rule still runs. The product
// name, EPA number, strength and ounces are worked out (lib/termite-short-form.js),
// and the termite type, evidence and areas are read from the note on the phone:
// what the tech does not say stays blank. No type in the note shows a reminder
// that never holds Complete. No activity score is asked or sent.
//
// The posted notice is always a tap, never read from the note, and a trench or
// rod job waits for Yes (the server refuses it otherwise).
//
// Context, visit identity and the catalog come from GET
// /admin/dispatch/:id/termite-treatment/fast-context. The sheet itself is shared
// with the termite inspection (FastCompleteTermiteParts.jsx).
import { ProductPhotoById } from '../ProductPhoto';
import React, { useCallback, useId, useMemo, useState } from 'react';
import { amountText, categoryLabel, productUnits } from '../../lib/fast-complete-products';
import {
  PROTOCOL_PRODUCTS, TERMITE_FINDINGS_TYPE, WORK_CHOICES, epaOf, readTermiteNote, rowAmount, strengthOf,
  termiteFindings, termiteProductKind, termiteProducts,
} from '../../lib/termite-short-form';
import { AmountEntry, OtherProductButton, ProductTileButton, useProductPicker } from './FastCompleteParts';
import { ChoiceChips, TermiteSheet, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { Button, Input } from '../ui';

const WORK = 'termite treatment';
// `photoType` is the record's own before / after; the notice is told apart by its caption.
const PHOTO_SLOTS = [
  { key: 'termite_before', label: 'Before', required: true, caption: 'The area before you treat', photoType: 'before' },
  { key: 'termite_after', label: 'After', required: true, caption: 'The finished work', photoType: 'after' },
  { key: 'termite_notice', label: 'Posted notice', required: false, caption: 'The notice where you placed it', photoType: 'after', reportCaption: 'Posted notice' },
];

// The tech's words for the typed form's posted_notice options.
const NOTICE_CHOICES = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }, { value: 'Not applicable', label: 'Not needed' }];
const TYPE_REMINDER = 'Your note doesn’t say which termites. Add it if you know. You can still finish.';

function productRow(product, { where = '', added = false } = {}) {
  const { dimension, unit } = productUnits(product, { method: '' });
  return {
    product, productId: product.id, name: product.name, where, added, active: added, info: termiteProductKind(product),
    dimension, totalAmount: '', amountUnit: unit, gallons: '', strength: '', epa: '',
  };
}

const protocolRows = (products) => PROTOCOL_PRODUCTS
  .map(({ name, where }) => ({ product: products.find((product) => name.test(product.name)), where }))
  .filter(({ product }) => product)
  .map(({ product, where }) => productRow(product, { where }));

function treatmentContext(data) {
  const products = (Array.isArray(data?.products) ? data.products : []).filter(Boolean);
  return {
    products,
    rows: protocolRows(products),
    work: WORK_CHOICES.some((choice) => choice.value === data?.bookedWork) ? data.bookedWork : 'trench',
    tracedFeet: Number(data?.tracedFeet) > 0 ? Number(data.tracedFeet) : null,
  };
}

function useProductRows(ctx) {
  const [rows, setRows] = useState(ctx.rows);
  const updateRow = useCallback((productId, patch) => setRows((prev) => prev.map((row) => (row.productId === productId ? { ...row, ...patch } : row))), []);
  const addProduct = useCallback((product) => setRows((prev) => (prev.some((row) => row.productId === product.id)
    ? prev.map((row) => (row.productId === product.id ? { ...row, active: true } : row))
    : [...prev, productRow(product, { added: true })])), []);
  const removeRow = useCallback((productId) => setRows((prev) => prev.filter((row) => row.productId !== productId)), []);
  return { rows, active: useMemo(() => rows.filter((row) => row.active), [rows]), updateRow, addProduct, removeRow };
}

function noticeHold(work, notice) {
  if (!notice) return 'Was the notice posted?';
  return work === 'trench' && notice !== 'Yes' ? 'Post the notice, then tap Yes.' : '';
}

// The first thing about the treatment Complete still waits for, or ''.
function missingTreatment(form, active) {
  const noAmount = active.find((row) => !rowAmount(row));
  const noStrength = active.find((row) => !strengthOf(row));
  const noEpa = active.find((row) => !epaOf(row));
  return [
    !active.length && 'Pick the product you applied.',
    noAmount && `Enter the ${noAmount.info.kind === 'mix' ? 'gallons of mix' : 'amount'} for ${noAmount.name}.`,
    noStrength && `Enter the strength for ${noStrength.name}.`,
    noEpa && `Enter the EPA number for ${noEpa.name}.`,
    form.work === 'trench' && !(Number(form.feet) > 0) && 'Enter the feet treated.',
    noticeHold(form.work, form.notice),
  ].find(Boolean) || '';
}

export default function FastCompleteTermiteTreatmentSheet(props) {
  return <TermiteSheet {...props} work={WORK} contextPath="termite-treatment" contextExtra={treatmentContext} form={TreatmentForm} />;
}

function TreatmentForm(props) {
  const { service, ctx, locked, dictationPending, onFullForm, isMobile } = props;
  const products = useProductRows(ctx);
  const { active } = products;
  const state = useTermiteForm({ service, initial: { work: ctx.work, feet: ctx.tracedFeet ? String(ctx.tracedFeet) : '', notice: '' }, readNote: readTermiteNote });
  const { form, setField, said, heard } = state;
  const picker = useProductPicker({ products: ctx.products, commonProducts: [], rows: products.rows, locked: locked || dictationPending, isMobile, onFullForm, onPick: products.addProduct });
  const record = () => {
    const visit = { work: form.work, rows: active, feet: form.feet, notice: form.notice, heard };
    return { products: termiteProducts(visit), structuredFindings: { type: TERMITE_FINDINGS_TYPE, values: termiteFindings(visit) } };
  };

  return (
    <TermiteVisitForm
      {...props}
      placeholder="What you treated, where, and what you saw"
      slots={PHOTO_SLOTS}
      state={state}
      heardNames={[said.termite, ...said.evidence, ...said.areas].filter(Boolean)}
      missing={missingTreatment(form, active)}
      reminder={heard.termite ? '' : TYPE_REMINDER}
      record={record}
      summary={active.map((row) => row.name).join(', ')}
      applicationsRecorded={active.length > 0}
      picker={picker}
    >
      <ChoiceChips title="How" choices={WORK_CHOICES} value={form.work} locked={locked} onPick={(value) => setField('work', value)} />
      <ProductsSection products={products} form={form} traced={ctx.tracedFeet} locked={locked} picker={picker} onFeet={(value) => setField('feet', value)} />
      <ChoiceChips title="Notice posted?" columns={3} choices={NOTICE_CHOICES} value={form.notice} locked={locked} onPick={(value) => setField('notice', value)} />
    </TermiteVisitForm>
  );
}

function tileDetail(row) {
  const amount = row.active ? rowAmount(row) : null;
  if (amount) return row.info.kind === 'mix' ? `${row.gallons} gal of mix` : amountText(row.totalAmount, row.amountUnit);
  if (row.active) return 'How much?';
  return [row.where, 'Tap if applied'].filter(Boolean).join(' · ');
}

function ProductsSection({ products, form, traced, locked, picker, onFeet }) {
  const { rows, active, updateRow, removeRow } = products;
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Products used</h3>
        {rows.some((row) => !row.added) && <span className="tech-visit-muted">Termite protocol</span>}
      </div>
      {picker.inlineSearch}
      <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-product-lines--suggested">
        {rows.map((row) => (
          <ProductTileButton key={row.productId} row={row} detail={tileDetail(row)} off={!row.active} added={row.added && row.active} ariaProps={{ 'aria-pressed': row.active }} disabled={locked} onClick={() => updateRow(row.productId, { active: !row.active })} />
        ))}
      </div>
      {active.map((row, index) => (
        <ProductEditor key={row.productId} row={row} locked={locked} onChange={(patch) => updateRow(row.productId, patch)} onRemove={() => removeRow(row.productId)}>
          {/* One length for the visit, asked once. */}
          {form.work === 'trench' && index === 0 && (
            <div>
              <NumberBox label="Feet treated" value={form.feet} locked={locked} onChange={onFeet} />
              {traced && Number(form.feet) === traced && <p className="tech-visit-muted">From your map trace</p>}
            </div>
          )}
        </ProductEditor>
      ))}
      {!picker.inlineSearch && <OtherProductButton {...picker.button} popover={picker.popover} />}
    </section>
  );
}

function NumberBox({ label, value, locked, onChange }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="tech-product-editor-label">{label}</label>
      <Input id={id} className="tech-visit-control" type="number" inputMode="decimal" min="0" step="any" disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

// Asked only when the app does not know it for this product.
function TextBox({ label, placeholder, value, locked, onChange }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="tech-product-editor-label">{label}</label>
      <Input id={id} className="tech-visit-control" type="text" maxLength={60} placeholder={placeholder} disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

// "51.2 fl oz Termidor SC · 0.06% · EPA 7969-210": what goes on the record.
function recordLine(row) {
  const amount = rowAmount(row);
  if (!amount) return '';
  const known = [strengthOf(row), epaOf(row) && `EPA ${epaOf(row)}`].filter(Boolean);
  return [`${amountText(amount.totalAmount, amount.amountUnit)} ${row.name}`, ...known].join(' · ');
}

function ProductEditor({ row, locked, onChange, onRemove, children }) {
  const nameId = useId();
  const amountId = useId();
  const mix = row.info.kind === 'mix';
  const line = recordLine(row);
  return (
    <div role="group" aria-labelledby={nameId} className="tech-product-editor">
      <div className="tech-product-editor-head">
        <ProductPhotoById productId={row.productId} size={44} />
        <h4 id={nameId} className="tech-product-editor-name">{row.name}</h4>
        <span className="tech-visit-muted">{categoryLabel(row.product)}</span>
      </div>
      {mix ? (
        <div className="tech-product-editor-actions">
          <NumberBox label="Gallons of mix" value={row.gallons} locked={locked} onChange={(gallons) => onChange({ gallons })} />
          {children}
        </div>
      ) : (
        <>
          <AmountEntry id={amountId} row={row} locked={locked} onChange={onChange} />
          {children}
        </>
      )}
      {!row.info.strength && <TextBox label="Strength" placeholder="e.g. 0.06%" value={row.strength} locked={locked} onChange={(strength) => onChange({ strength })} />}
      {!row.product?.epa_reg_number && <TextBox label="EPA number" placeholder="On the label" value={row.epa} locked={locked} onChange={(epa) => onChange({ epa })} />}
      {line && <p className="tech-visit-muted" role="status">{line}</p>}
      {row.added && (
        <div className="tech-product-editor-actions">
          <Button type="button" variant="secondary" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
        </div>
      )}
    </div>
  );
}
