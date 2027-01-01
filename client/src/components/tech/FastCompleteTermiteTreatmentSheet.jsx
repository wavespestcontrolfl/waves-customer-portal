// client/src/components/tech/FastCompleteTermiteTreatmentSheet.jsx
//
// Fast Complete for TERMITE TREATMENTS (trenching, liquid, foam and spot visits),
// laid out like the lawn and tree & shrub sheets (owner 2026-12-23): a note, the
// photos (optional), the feet and trench, the products, the posted notice, who was home. How the work was done and the
// foundation are not asked (owner 2026-12-24): the booked service says the first unless the note does, and the second is left to the note.
// New-construction pre-treats, WDO and the slab certificate keep the full form.
//
// The visit stays a TYPED termite_treatment completion through the full
// /admin/dispatch/:id/complete, so every server rule still runs. The product
// name, EPA number, strength and ounces are worked out (lib/termite-short-form.js),
// and the termite type, evidence and areas are read from the note on the phone:
// what the tech does not say stays blank. No type in the note shows a reminder
// that never holds Complete. No activity score is asked or sent.
//
// The posted notice opens on Yes (owner 2026-12-27) and is never read from the note. A trench or
// rod job marked No waits for Yes (the server refuses it otherwise).
//
// Context, visit identity and the catalog come from GET
// /admin/dispatch/:id/termite-treatment/fast-context. The sheet itself is shared
// with the termite inspection (FastCompleteTermiteParts.jsx).
import React, { useCallback, useId, useMemo } from 'react';
import { amountText, productUnits } from '../../lib/fast-complete-products';
import {
  PROTOCOL_PRODUCTS, SOIL_MIXES, TERMITE_FINDINGS_TYPE, USUAL_DEPTH_FT, WORK_CHOICES, epaOf, hasSoilMixes, isSoilRun, labelGallons, readStopTermiteNote, readTermiteNote,
  rowAmount, strengthOf, termiteFindings, termiteProductKind, termiteProducts, trenchSize, withSoilMix,
} from '../../lib/termite-short-form';
import AmountTile, { useAmountTap } from './AmountTile';
import { ProductSlides, SlideName } from './ProductList';
import { AmountEntry, Chip, OtherProductButton, useProductPicker } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import ProductsHead from './ProductsHead';
import SlideRow from './SlideRow';
import { ChoiceChips, TermiteSheet, TermiteStopPage, TermiteVisitForm, useTermiteForm } from './FastCompleteTermiteParts';
import { Input } from '../ui';
import { useDraftRows, useDraftState } from '../../hooks/useSheetDraft';
import { reentryProductsOf } from '../../lib/fast-complete-wrap-up';

// `photoType` is the record's own before / after; the notice is told apart by its caption.
const PHOTO_SLOTS = [
  { key: 'termite_before', label: 'Before', caption: 'The area before you treat', photoType: 'before' },
  { key: 'termite_after', label: 'After', caption: 'The finished work', photoType: 'after' },
  { key: 'termite_notice', label: 'Posted notice', caption: 'The notice where you placed it', photoType: 'after', reportCaption: 'Posted notice' },
];

// The tech's words for the typed form's posted_notice options.
const NOTICE_CHOICES = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }];

// `active` is null until the tech taps the product: it is on while the work is what it is `usualFor`.
function productRow(product, { usualFor = [], added = false } = {}) {
  const { dimension, unit } = productUnits(product, { method: '' });
  return {
    product, productId: product.id, name: product.name, usualFor, added, active: added || null, info: termiteProductKind(product),
    dimension, totalAmount: '', amountUnit: unit, gallons: null, strength: '', epa: '',
  };
}

const protocolRows = (products) => PROTOCOL_PRODUCTS
  .map(({ pattern, usualFor }) => ({ product: products.find((product) => pattern.test(product.name)), usualFor }))
  .filter(({ product }) => product)
  .map(({ product, usualFor }) => productRow(product, { usualFor }));
const turnedOn = (row, work) => ({ ...row, active: row.active ?? row.usualFor.includes(work) });

function treatmentContext(data) {
  const products = (Array.isArray(data?.products) ? data.products : []).filter(Boolean);
  return {
    products,
    rows: protocolRows(products),
    work: WORK_CHOICES.some((choice) => choice.value === data?.bookedWork) ? data.bookedWork : 'trench',
    // The tech's own trace, else the feet the estimate priced, else the feet on file for the home.
    feet: [data?.tracedFeet, data?.quotedFeet, data?.homeFeet].map(Number).find((feet) => feet > 0) || '',
    depth: Number(data?.quotedDepthFt) > 0 ? String(data.quotedDepthFt) : USUAL_DEPTH_FT,
  };
}

// A mix the tech adds or taps on went down in place of the usual one, unless that one was tapped on too.
const madeWay = (row, added) => (row.active === null && row.info.kind === 'mix' && added.info.kind === 'mix' ? { ...row, active: false } : row);

// What a tap or a keystroke changes on a product. The usual one starts on by itself (`active` null), so that says nothing.
const enteredOn = (rows) => JSON.stringify(rows.map((row) => [row.productId, row.active, row.totalAmount, row.gallons, row.soilStrength, row.strength, row.epa]));

function useProductRows(ctx, form) {
  const [typed, setRows] = useDraftRows('rows', ctx.rows, { products: ctx.products, build: (product) => productRow(product, { added: true }) });
  const rows = useMemo(() => withLabelGallons(typed.map((row) => turnedOn(row, form.work)), form).map((row) => withSoilMix(row, form.work)), [typed, form]);
  const updateRow = useCallback((productId, patch) => setRows((prev) => {
    const turned = patch.active && prev.find((row) => row.productId === productId);
    return prev.map((row) => {
      if (row.productId === productId) return { ...row, ...patch };
      return turned ? madeWay(row, turned) : row;
    });
  }), []);
  const addProduct = useCallback((product) => setRows((prev) => (prev.some((row) => row.productId === product.id)
    ? prev.map((row) => (row.productId === product.id ? { ...row, active: true } : row))
    : [...prev.map((row) => madeWay(row, productRow(product))), productRow(product, { added: true })])), []);
  return { rows, edited: enteredOn(typed) !== enteredOn(ctx.rows), active: useMemo(() => rows.filter((row) => row.active), [rows]), updateRow, addProduct };
}

function noticeHold(work, notice) {
  return isSoilRun(work) && notice !== 'Yes' ? 'Post the notice, then tap Yes.' : '';
}

// Trench and rod work: the feet and depth come before any gallons.
function missingSoil(form) {
  if (!isSoilRun(form.work)) return '';
  if (!(Number(form.feet) > 0)) return 'Enter the feet treated.';
  return Number(form.depth) > 0 ? '' : 'Enter the treatment depth.';
}

// The gallons follow the feet and depth until the tech types their own. Two mixes on one visit have no known split.
function withLabelGallons(rows, form) {
  const gallons = labelGallons(form);
  const mixes = rows.filter((row) => row.active && row.info.kind === 'mix');
  return rows.map((row) => (row.info.kind === 'mix' && row.gallons === null
    ? { ...row, gallons: gallons && mixes.length === 1 && row.active ? String(gallons) : '' } : row));
}

// The first thing about the treatment Complete still waits for, or ''.
function missingTreatment(form, active) {
  const noAmount = active.find((row) => !rowAmount(row));
  const noStrength = active.find((row) => !strengthOf(row));
  const noEpa = active.find((row) => !epaOf(row));
  return [
    !active.length && 'Pick the product you applied.',
    missingSoil(form),
    noAmount && `Enter the ${noAmount.info.kind === 'mix' ? 'gallons of mix' : 'amount'} for ${noAmount.name}.`,
    noStrength && `Enter the strength for ${noStrength.name}.`,
    noEpa && `Enter the EPA number for ${noEpa.name}.`,
    noticeHold(form.work, form.notice),
  ].find(Boolean) || '';
}

export default function FastCompleteTermiteTreatmentSheet(props) {
  return <TermiteSheet {...props} kind="termite_treatment" contextPath="termite-treatment" contextExtra={treatmentContext} form={TreatmentForm} />;
}

/** The same form as a page of a stop's sheet. */
export const TreatmentStopPage = (props) => <TermiteStopPage {...props} contextPath="termite-treatment" contextExtra={treatmentContext} form={TreatmentForm} />;

// Whether the tech did anything on the visit's page of a stop's sheet (`stop`): a tap or a keystroke there, also one that changes nothing
// ("Yes" on Yes), or answers kept from the visit's own sheet. What the form opens with never counts: this is a regulated record.
function useWorked({ stop, state, initial, products }) {
  const [worked, setWorked] = useDraftState('worked', false);
  const onStop = !!stop;
  const marking = (change) => (...args) => {
    if (onStop) setWorked(true);
    change(...args);
  };
  const answered = ['feet', 'depth', 'notice', 'trenchWidth', 'trenchDepth'].some((key) => state.form[key] !== initial[key]);
  return {
    touched: [worked, answered, products.edited].some(Boolean),
    setField: marking(state.setField),
    products: { ...products, updateRow: marking(products.updateRow), addProduct: marking(products.addProduct) },
  };
}

function TreatmentForm(props) {
  const { service, ctx, locked, dictationPending, onFullForm, isMobile } = props;
  const initial = { feet: String(ctx.feet), depth: ctx.depth, notice: 'Yes' };
  const sharesNote = [props.stop, service?.alsoFinish?.length].some(Boolean);
  const state = useTermiteForm({ stop: props.stop, service, initial, readNote: sharesNote ? readStopTermiteNote : readTermiteNote });
  const { heard } = state;
  const form = useMemo(() => ({ ...state.form, work: heard.work || ctx.work }), [state.form, heard.work, ctx.work]);
  const { touched, setField, products } = useWorked({ stop: props.stop, state, initial, products: useProductRows(ctx, form) });
  const { active } = products;
  const picker = useProductPicker({ line: 'termite', products: ctx.products, commonProducts: [], rows: products.rows, locked: locked || dictationPending, isMobile, onFullForm, onPick: products.addProduct });
  const record = () => {
    const visit = { ...form, rows: active, heard };
    return { products: termiteProducts(visit), structuredFindings: { type: TERMITE_FINDINGS_TYPE, values: termiteFindings(visit) } };
  };

  return (
    <TermiteVisitForm
      {...props}
      slots={PHOTO_SLOTS}
      capture="termite_treatment"
      state={state}
      touched={touched}
      missing={missingTreatment(form, active)}
      record={record}
      summary={active.map((row) => row.name).join(', ')}
      applicationsRecorded={active.length > 0}
      reentryProducts={reentryProductsOf(active)}
      picker={picker}
    >
      <ProductsSection products={products} form={form} locked={locked} setField={setField} picker={picker} />
      <ChoiceChips title="Notice posted?" choices={NOTICE_CHOICES} value={form.notice} locked={locked} onPick={(value) => setField('notice', value)} />
    </TermiteVisitForm>
  );
}

function lineDetail(row) {
  if (!row.active) return 'Not used';
  const amount = rowAmount(row);
  if (!amount) return 'How much?';
  const used = amountText(amount.totalAmount, amount.amountUnit);
  return row.info.kind === 'mix' ? `${row.gallons} gal · ${used}` : used;
}

// Trench and rod work: what the gallons come from.
function SoilFields({ form, locked, setField }) {
  const size = trenchSize(form);
  const box = (label, key, value = form[key]) => <NumberBox label={label} value={value} locked={locked} onChange={(next) => setField(key, next)} />;
  return (
    <div className="tech-soil-fields">
      {box('Feet treated', 'feet')}
      {box('Treatment depth (ft)', 'depth')}
      {size && box('Trench width (in)', 'trenchWidth', size.width)}
      {size && box('Trench depth (in)', 'trenchDepth', size.depth)}
    </div>
  );
}

function ProductsSection({ products, form, locked, setField, picker }) {
  const { rows, updateRow } = products;
  return (
    <section className="tech-visit-choice-section">
      <ProductsHead search={picker.inlineSearch} />
      {isSoilRun(form.work) && <SoilFields form={form} locked={locked} setField={setField} />}
      <ProductSlides rows={rows.map((row) => ({ ...row, ...rowAmount(row) }))}>
        {rows.map((row) => <ProductLine key={row.productId} row={row} work={form.work} locked={locked} onChange={(patch) => updateRow(row.productId, patch)} />)}
      </ProductSlides>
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

/** A tap on the product takes it off or puts it back; a tap on its amount opens the box that changes it. */
function ProductLine({ row, work, locked, onChange }) {
  const { groupRef, editing, tap, shut } = useAmountTap();
  return (
    <div ref={groupRef} role="group" aria-label={row.name} className="tech-product-line">
      <AmountTile
        productId={row.productId} row={row} detail={lineDetail(row)} off={!row.active} added={row.active} disabled={locked}
        ariaProps={{ 'aria-pressed': row.active, 'aria-label': row.active ? undefined : `${row.name}, not used` }}
        onClick={() => { shut(); onChange({ active: !row.active }); }}
        onAmount={row.active ? tap : undefined}
      />
      {row.active && (
        <div className="tech-product-line-editor">
          <SlideName name={row.name} />
          {row.info.kind === 'mix' ? <MixAmount row={row} work={work} editing={editing} locked={locked} onChange={onChange} /> : <UsedAmount row={row} locked={locked} onChange={onChange} />}
          {!row.info.strength && <TextBox label="Strength" placeholder="e.g. 0.06%" value={row.strength} locked={locked} onChange={(strength) => onChange({ strength })} />}
          {!row.product?.epa_reg_number && <TextBox label="EPA number" placeholder="On the label" value={row.epa} locked={locked} onChange={(epa) => onChange({ epa })} />}
        </div>
      )}
    </div>
  );
}

function UsedAmount(props) {
  const id = useId();
  return <AmountEntry id={id} oneUnit {...props} />;
}

// A concentrate: its rate, its strength where the label has more than one, and its gallons.
function MixAmount({ row, work, editing, locked, onChange }) {
  const soil = isSoilRun(work);
  const typed = row.gallons ?? '';
  return (
    <>
      <p className="tech-visit-muted">{`${row.info.ozPerGal} fl oz per gallon`}</p>
      {hasSoilMixes(row, work) && (
        <SlideRow role="group" aria-label="Strength">
          {SOIL_MIXES.map(({ strength }) => <Chip key={strength} label={strength} pressed={row.info.strength === strength} disabled={locked} onClick={() => onChange({ soilStrength: strength })} />)}
        </SlideRow>
      )}
      {/* Along the foundation the gallons come from the feet and depth, so they are typed only to change them. */}
      {!soil && <GallonsPicker row={{ sprayedGallons: typed, gallonsOther: row.gallonsOther }} ask="Gallons sprayed" locked={locked} onChange={({ sprayedGallons = typed, gallonsOther = row.gallonsOther }) => onChange({ gallons: sprayedGallons, gallonsOther })} />}
      {soil && (editing || !(Number(typed) > 0)) && <Input className="tech-visit-control" type="number" inputMode="decimal" min="0" step="any" aria-label="Gallons sprayed" placeholder="Gallons" disabled={locked} value={typed} onChange={(e) => onChange({ gallons: e.target.value })} />}
    </>
  );
}
