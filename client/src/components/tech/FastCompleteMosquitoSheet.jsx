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
import React, { useCallback, useState } from 'react';
import { productUnits } from '../../lib/fast-complete-products';
import { MOSQUITO_SHORT_FORM, isCounted, mosquitoRecord, protocolRows, readMosquitoNote, readMosquitoStopNote, rowAmount, yardPatches } from '../../lib/mosquito-short-form';
import { OtherProductButton, useProductPicker } from './FastCompleteParts';
import { ProductWarning } from '../ProductWarnings';
import PestProductLines from './PestProductLines';
import ProductsHead from './ProductsHead';
import ValueRow from './ValueRow';
import { TermiteSheet, TermiteStopPage, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { useDraftRows, useDraftSaved, useDraftState } from '../../hooks/useSheetDraft';
import { reentryProductsOf } from '../../lib/fast-complete-wrap-up';

// The barrier tank is sized from the yard, never from the feet around the home.
const NO_HOUSE_MIX = {};
const noMethod = () => '';
const noDose = () => null;
const PHOTO_SLOTS = [
  { key: 'mosquito_treated', label: 'Treated area', caption: 'The shrubs or shade you sprayed', photoType: 'after', reportCaption: 'Treated area' },
  { key: 'mosquito_water', label: 'Water or problem spot', caption: 'Standing water, or where they rest', photoType: 'progress', reportCaption: 'What we found' },
  { key: 'mosquito_other', label: 'Anything else', caption: 'Whatever is worth showing', photoType: 'progress', reportCaption: 'Also from today' },
];

function mosquitoContext(data) {
  return {
    products: (Array.isArray(data?.products) ? data.products : []).filter(Boolean), typed: data?.typed === true,
    yardSqft: Number(data?.yardSqft) > 0 ? Number(data.yardSqft) : null, yardEstimated: data?.yardEstimated === true, mix: data?.mix, mixNote: data?.mixNote || '', mixUnread: data?.mixUnread === true,
  };
}

function addedRow(product) {
  const { dimension, unit } = isCounted(product) ? { dimension: 'count', unit: 'each' } : productUnits(product, { method: '' });
  return { product, productId: product.id, name: product.name, kind: 'other', added: true, active: true, dimension, totalAmount: '', amountUnit: unit };
}

// `onStop`: on a stop's sheet the technician's own work here is what finishes the visit (`touched`), never what the protocol put on.
function useProductRows(ctx, onStop) {
  const [rows, setRows] = useDraftRows('rows', () => protocolRows(ctx.products, ctx.mix, ctx.yardSqft), { products: ctx.products, build: addedRow });
  const [yard, setYard] = useDraftState('yard', () => String(ctx.yardSqft || ''));
  const [worked, setWorked] = useDraftState(onStop ? 'worked' : null, false);
  const kept = [useDraftSaved('rows'), useDraftSaved('yard')].some((saved) => saved !== undefined);
  const [editingId, setEditingId] = useState(null);
  const scaleRows = useCallback((patches) => setRows((prev) => prev.map((row) => ({ ...row, ...patches[row.productId] }))), []);
  // A typed amount still leaves the tank's gallons there to tap.
  const updateRow = useCallback((productId, patch) => setRows((prev) => prev.map((row) => (row.productId === productId ? { ...row, ...patch, tapGallons: row.kind === 'tank' } : row))), []);
  const changeYard = (value) => {
    setYard(value);
    scaleRows(yardPatches(rows, value, ctx.mix));
  };
  const asWork = (change) => (...args) => { setWorked(true); change(...args); };
  const addProduct = useCallback((product) => {
    setEditingId(product.id);
    setRows((prev) => (prev.some((row) => row.productId === product.id)
      ? prev.map((row) => (row.productId === product.id ? { ...row, active: true } : row))
      : [...prev, addedRow(product)]));
  }, []);
  return { rows, active: rows.filter((row) => row.active), yard, editingId, touched: worked || kept, changeYard: asWork(changeYard), updateRow: asWork(updateRow), scaleRows: asWork(scaleRows), addProduct: asWork(addProduct) };
}

// The first answer Complete still waits for, or ''.
function missingAnswer(active) {
  const row = active.find((item) => !rowAmount(item));
  if (!row) return '';
  return { tank: !row.ownMix && 'How many gallons did you spray?', dunk: 'How many dunks did you use?' }[row.kind] || `Enter the amount for ${row.name}.`;
}

// What is worth a second look: never a hold.
const reminderFor = (heard) => (heard.refused
  ? `The report can’t say “${heard.refused}”, so that line is left off. Reword it if the customer should see it.` : '');

export default function FastCompleteMosquitoSheet(props) {
  return <TermiteSheet {...props} kind="mosquito" contextPath="mosquito" contextExtra={mosquitoContext} serviceLine="mosquito" savedAs={MOSQUITO_SHORT_FORM} form={MosquitoForm} />;
}

/** The same form as a page of a stop's sheet. */
export const MosquitoStopPage = (props) => <TermiteStopPage {...props} contextPath="mosquito" contextExtra={mosquitoContext} form={MosquitoForm} />;

function MosquitoForm(props) {
  const { service, ctx, locked, dictationPending, onFullForm, isMobile } = props;
  const products = useProductRows(ctx, !!props.stop);
  const { rows, active } = products;
  const state = useTermiteForm({ stop: props.stop, service, readNote: props.stop || service?.alsoFinish ? readMosquitoStopNote : readMosquitoNote });
  const { heard } = state;
  const picker = useProductPicker({ line: 'mosquito', products: ctx.products, commonProducts: [], rows, locked: locked || dictationPending, isMobile, onFullForm, onPick: products.addProduct });

  return (
    <TermiteVisitForm
      {...props}
      slots={PHOTO_SLOTS}
      capture="mosquito"
      state={state}
      touched={products.touched}
      missing={missingAnswer(active)}
      reminder={reminderFor(heard)}
      record={() => mosquitoRecord({ typed: ctx.typed, rows: active, yardSqft: Number(products.yard) || null, heard })}
      summary={active.map((row) => row.name).join(', ') || 'Mosquito visit'}
      applicationsRecorded={active.length > 0}
      reentryProducts={reentryProductsOf(active)}
      picker={picker}
    >
      <ProductsSection products={products} ctx={ctx} locked={locked} picker={picker} />
    </TermiteVisitForm>
  );
}

// The size the planned gallons come from.
function YardField({ estimated, value, locked, onChange }) {
  return <ValueRow label={estimated ? 'Square feet to spray (estimate)' : 'Square feet to spray'} min="0" disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />;
}

function ProductsSection({ products, ctx, locked, picker }) {
  const { rows, yard, editingId, changeYard, updateRow, scaleRows } = products;
  const estimated = ctx.yardEstimated && yard === String(ctx.yardSqft);
  // Past sprays that did not load are a failed read, not a product warning.
  const mixNote = ctx.mixNote && <p className="tech-brief-warning" role="status">{ctx.mixNote}</p>;
  return (
    <section className="tech-visit-choice-section">
      <ProductsHead search={picker.inlineSearch} />
      <ProductWarning instead={ctx.mixUnread && mixNote}>{mixNote}</ProductWarning>
      {rows.some((row) => row.kind === 'tank') && <YardField estimated={estimated} value={yard} locked={locked} onChange={changeYard} />}
      <PestProductLines rows={rows} dosageCtx={NO_HOUSE_MIX} editingId={editingId} locked={locked} methodOf={noMethod} doseOf={noDose} how={noDose} onRow={updateRow} onScale={scaleRows} />
      {!picker.inlineSearch && <OtherProductButton {...picker.button} popover={picker.popover} />}
    </section>
  );
}
