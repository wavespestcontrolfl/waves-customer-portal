import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input } from '../ui';
import { gallonsOf } from '../../lib/lawn-weed-gallons';
import { gallonsText } from '../../lib/pest-tanks';
import AmountTile, { useAmountTap } from './AmountTile';
import { ProductSlides, useSlide } from './ProductList';
import { Chip } from './FastCompleteParts';
import SlideRow from './SlideRow';
import { useDraftState } from '../../hooks/useSheetDraft';

export const BORA_CARE_DILUTION_OPTIONS = Object.freeze([
  { value: '1:1 mix', label: '1:1', waterParts: 1, totalParts: 2, ratePerGalWater: 1 },
  { value: '2:1 mix', label: '2:1', waterParts: 2, totalParts: 3, ratePerGalWater: 0.5 },
  { value: '3:1 mix', label: '3:1', waterParts: 3, totalParts: 4, ratePerGalWater: 0.33 },
  { value: '5:1 mix', label: '5:1', waterParts: 5, totalParts: 6, ratePerGalWater: 0.2 },
]);

export const BORA_CARE_NOTICE_PRESETS = Object.freeze([
  'Attic access hatch',
  'Garage scuttle',
  'Electrical panel',
]);

const MOST_MIX_GALLONS = 80;

// The one way it goes on. The pest, the places and what was left out are in the technician's own words (owner 2026-12-26).
const METHOD = 'wood_spray';

const BORA_CARE_NAME_RE = /\bbora[\s_-]*care\b/i;

const UNIT_TO_GALLONS = Object.freeze({
  gal: 1,
  gallon: 1,
  gallons: 1,
  qt: 1 / 4,
  quart: 1 / 4,
  quarts: 1 / 4,
  pt: 1 / 8,
  pint: 1 / 8,
  pints: 1 / 8,
  fl_oz: 1 / 128,
  floz: 1 / 128,
  oz: 1 / 128,
  l: 1 / 3.785411784,
  liter: 1 / 3.785411784,
  ml: 1 / 3785.411784,
});

export function isBoraCareProductRow(row) {
  if (!row) return false;
  const epa = String(row.epaReg || row.epa_reg || row.epa_reg_number || '').trim();
  if (epa) return epa === '64405-1';
  return BORA_CARE_NAME_RE.test(String(row.name || row.productName || ''));
}

export function findDilutionOption(dilutionLabel) {
  return BORA_CARE_DILUTION_OPTIONS.find((opt) => opt.value === dilutionLabel) || BORA_CARE_DILUTION_OPTIONS[0];
}

function fmtGal(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return '';
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

export function rowQuantityInGallons(row) {
  if (!row || row.active === false) return null;
  const amount = Number(row.totalAmount);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const rawUnit = String(row.amountUnit || 'gal').trim().toLowerCase().replace(/\/gal$/i, '').replace(/\s+/g, '_');
  const factor = UNIT_TO_GALLONS[rawUnit];
  if (!factor) return null;
  return Number((amount * factor).toFixed(4));
}

function numStr(val) {
  return val != null ? String(val) : '';
}

const twoDecimals = (value) => Math.round(value * 100) / 100;
const mixOf = (concentrate, dilutionLabel) => (Number(concentrate) > 0 ? twoDecimals(Number(concentrate) * findDilutionOption(dilutionLabel).totalParts) : '');
const savedMixGallons = (saved) => Number(saved.finishedSolutionGal) || mixOf(saved.concentrateAppliedGal, saved.dilutionLabel);
const mixGallonsOf = (state) => gallonsOf(state, MOST_MIX_GALLONS);

// The Bora-Care in the gallons of mix, as the amount it is recorded in; '' with no gallons.
function concentrateIn(state) {
  const gallons = mixGallonsOf(state);
  return gallons ? String(Math.round((gallons / findDilutionOption(state.dilutionLabel).totalParts) * 1000) / 1000) : '';
}

/** The gallons of mix this home needs: its attic floor at the estimate's own rate, else the estimate's gallons. Null when neither is known. */
export function plannedMixGallons(state, hints) {
  const worked = Number(state.atticFloorSqFt) * Number(hints?.mixGalPerAtticSqFt);
  const gallons = worked > 0 ? worked : Number(hints?.estimatedFinishedGal);
  return gallons > 0 ? Math.max(0.1, Math.round(gallons * 10) / 10) : null;
}

export function createInitialBoraCareState(restoredBody = null) {
  const saved = restoredBody?.boraCare && typeof restoredBody.boraCare === 'object' ? restoredBody.boraCare : {};
  return {
    atticFloorSqFt: numStr(saved.atticFloorSqFt),
    atticTouched: saved.atticFloorSqFt != null,
    concentrateGal: numStr(saved.concentrateAppliedGal),
    sprayedGallons: savedMixGallons(saved),
    gallonsOther: false,
    dilutionLabel: saved.dilutionLabel || '1:1 mix',
    dilutionTouched: Boolean(saved.dilutionLabel),
    // A closed visit being sent again keeps the gallons it was closed with.
    mixTouched: Boolean(restoredBody),
    noticeLocation: saved.noticeLocation || '',
  };
}

export function applyBoraCareHintsAutofill(state, boraCareHints) {
  if (!state || !boraCareHints) return state;
  let next = state;
  const attic = Number(boraCareHints.atticFloorSqFt || boraCareHints.unacceptedEstimateAtticSqFt);
  if (!next.atticTouched && !next.atticFloorSqFt && Number.isFinite(attic) && attic > 0) {
    next = { ...next, atticFloorSqFt: String(Math.round(attic)) };
  }
  if (!next.dilutionTouched && boraCareHints.dilutionLabel && boraCareHints.dilutionLabel !== next.dilutionLabel) {
    next = { ...next, dilutionLabel: boraCareHints.dilutionLabel };
  }
  return next;
}

export const applyBoraCareAtticAutofill = applyBoraCareHintsAutofill;

function resolveConcentrateValue(state, rows) {
  if (Array.isArray(rows)) {
    const activeBc = rows.filter((r) => isBoraCareProductRow(r) && r.active !== false);
    if (activeBc.length === 0) return null;
    const total = activeBc.reduce((sum, r) => sum + (rowQuantityInGallons(r) || 0), 0);
    return total > 0 ? total : null;
  }
  const fromState = Number(state.concentrateGal);
  return Number.isFinite(fromState) && fromState > 0 ? fromState : null;
}

export function buildBoraCareSubmissionPayload(state, rows) {
  if (!state) return null;
  const conc = resolveConcentrateValue(state, rows);
  const attic = Number(state.atticFloorSqFt);
  const notice = String(state.noticeLocation || '').trim();
  const payload = {
    dilutionLabel: state.dilutionLabel || '1:1 mix',
    applicationMethod: METHOD,
  };
  if (Number.isFinite(attic) && attic > 0) payload.atticFloorSqFt = Math.round(attic);
  if (conc != null) payload.concentrateAppliedGal = Number(conc.toFixed(2));
  if (conc != null && mixGallonsOf(state)) payload.finishedSolutionGal = mixGallonsOf(state);
  if (notice) payload.noticeLocation = notice;
  return payload;
}

export function applyBoraCareToRows(rows, state) {
  if (!Array.isArray(rows) || !state) return rows;
  const opt = findDilutionOption(state.dilutionLabel);
  return rows.map((row) => {
    if (!row || !row.active || !isBoraCareProductRow(row)) return row;
    return {
      ...row,
      methodInput: METHOD,
      rateInput: String(opt.ratePerGalWater),
      rateMethod: METHOD,
      rateUnitOverride: 'gal/gal',
    };
  });
}

export function normalizeBoraCareRows(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (!isBoraCareProductRow(row)) return row;
    const rawUnit = String(row.amountUnit || '').trim().toLowerCase();
    const fixUnit = !rawUnit || rawUnit === 'gal/gal' || rawUnit === 'gal per gal';
    return fixUnit ? { ...row, amountUnit: 'gal' } : row;
  });
}

export function isBoraCareSheetService(service) {
  return service?.boraCareFlow === true;
}

export function fastCompleteServiceLineFor(service) {
  return isBoraCareSheetService(service) ? 'termite' : 'pest';
}

function buildFallbackBoraCareRow(catalogBc, rawVal, makeRow) {
  if (typeof makeRow === 'function') {
    const built = makeRow(catalogBc, { added: false, totalAmount: rawVal });
    return { ...built, active: true, totalAmount: rawVal, amountUnit: 'gal' };
  }
  return {
    productId: catalogBc.id,
    name: catalogBc.name,
    epaReg: catalogBc.epa_reg || catalogBc.epa_reg_number || '64405-1',
    product: catalogBc,
    dimension: 'liquid',
    catalogMethod: 'wood_spray',
    labelUnit: String(catalogBc.default_unit || catalogBc.rate_unit || 'gal/gal').trim(),
    active: true,
    added: false,
    totalAmount: rawVal,
    amountUnit: 'gal',
    methodInput: null,
    rateInput: null,
  };
}

function syncConcentrateDisplayFromRow(prev, bcRow) {
  if (!bcRow || bcRow.active === false) {
    return prev.concentrateGal === '' ? prev : { ...prev, concentrateGal: '' };
  }
  const unit = String(bcRow.amountUnit || 'gal').trim().toLowerCase();
  const nextVal = unit === 'gal'
    ? String(bcRow.totalAmount ?? '')
    : fmtGal(rowQuantityInGallons(bcRow));
  return prev.concentrateGal === nextVal ? prev : { ...prev, concentrateGal: nextVal };
}

function findBoraCareRow(products) {
  return (products?.rows || []).find((r) => isBoraCareProductRow(r)) || null;
}

function applyConcentrateToProducts(rawVal, products, ctxProducts, makeRow) {
  if (!products?.rows) return;
  const existing = findBoraCareRow(products);
  if (existing && products.updateRow) {
    products.updateRow(existing.productId, { active: true, totalAmount: rawVal, amountUnit: 'gal' });
    return;
  }
  const catalogBc = (ctxProducts || []).find((p) => isBoraCareProductRow(p));
  if (catalogBc && products.applyFill) {
    products.applyFill([buildFallbackBoraCareRow(catalogBc, rawVal, makeRow)], {});
  }
}

export function useBoraCareSheetState(service, ctx, products, makeRow = null) {
  const enabled = isBoraCareSheetService(service);
  const [state, setState] = useDraftState('boraCare', () => createInitialBoraCareState(service?.restoredFromUndo || null));
  const hints = enabled ? (ctx?.dosageHints?.boraCare || null) : null;
  const bcRow = enabled ? findBoraCareRow(products) : null;

  useEffect(() => {
    if (enabled && hints) setState((prev) => applyBoraCareHintsAutofill(prev, hints));
  }, [enabled, hints]);

  const hadBcRowRef = useRef(false);
  useEffect(() => {
    if (!enabled || !products?.rows) return;
    if (bcRow) {
      hadBcRowRef.current = true;
      setState((prev) => syncConcentrateDisplayFromRow(prev, bcRow));
    } else if (hadBcRowRef.current) {
      hadBcRowRef.current = false;
      setState((prev) => ({ ...prev, concentrateGal: '', sprayedGallons: '', gallonsOther: false }));
    }
  }, [enabled, products?.rows, bcRow]);

  const record = (rawVal) => applyConcentrateToProducts(rawVal, products, ctx?.products, makeRow);
  // The gallons of mix or its strength changed: the Bora-Care in it follows.
  const setMix = (patch) => {
    const next = { ...state, ...patch };
    setState((prev) => ({ ...prev, ...patch }));
    record(concentrateIn(next));
  };
  // Another strength is not another number of gallons: those still follow the attic size.
  const onMix = (patch) => setMix({ ...patch, ...('dilutionLabel' in patch ? {} : { mixTouched: true }) });

  // Bora-Care is on from the start with the gallons this attic needs, and they follow its size until the technician changes them.
  const planned = enabled ? plannedMixGallons(state, hints) : null;
  const ready = enabled && !state.mixTouched && (ctx?.products || []).length > 0;
  const { dilutionLabel } = state;
  useEffect(() => {
    if (ready) setMix({ sprayedGallons: planned || '' });
  }, [ready, planned, dilutionLabel]);
  const onTile = () => {
    if (!bcRow) return record(concentrateIn(state));
    setState((prev) => ({ ...prev, mixTouched: true }));
    return products.updateRow(bcRow.productId, { active: !bcRow.active });
  };

  const effectiveRows = useCallback((rows) => (enabled ? applyBoraCareToRows(rows, state) : rows), [enabled, state]);
  const signaturePart = useCallback((basePart, rows) => (
    enabled ? { ...(basePart || {}), boraCare: buildBoraCareSubmissionPayload(state, rows) } : basePart
  ), [enabled, state]);
  const writerExtras = useCallback((rows) => (
    enabled ? { boraCare: buildBoraCareSubmissionPayload(state, rows) } : {}
  ), [enabled, state]);
  const completionField = useCallback((rows) => {
    if (!enabled) return {};
    const boraCare = buildBoraCareSubmissionPayload(state, rows);
    return boraCare ? { boraCare } : {};
  }, [enabled, state]);

  const effectiveVoiceFill = (voiceFillEnabled) => voiceFillEnabled === true && !enabled;

  const renderSection = (locked) => (enabled ? (
    <BoraCareFastCompleteSection
      state={state}
      hints={hints}
      locked={locked}
      row={bcRow}
      onChange={setState}
      onMix={onMix}
      onTile={onTile}
    />
  ) : null);

  // Bora-Care has its own line above, so the list below holds only what else was used.
  const otherProducts = enabled ? { ...products, rows: products.rows.filter((row) => !isBoraCareProductRow(row)) } : products;
  const otherPicks = (dosageCtx) => (enabled ? { ...dosageCtx, pickerProducts: (dosageCtx.pickerProducts || []).filter((item) => !isBoraCareProductRow(item)) } : dosageCtx);

  return {
    otherProducts, otherPicks,
    enabled, state, hints,
    effectiveRows, signaturePart, writerExtras,
    completionField, effectiveVoiceFill, renderSection,
  };
}

function AtticFloorField({ state, locked, onChange }) {
  const filledIn = !state.atticTouched && !!state.atticFloorSqFt;
  return (
    <div className="tech-home-feet">
      <label htmlFor="boracare-attic-sqft" className="tech-product-editor-label">{filledIn ? 'Attic floor, sq ft (estimate)' : 'Attic floor, sq ft'}</label>
      <Input
        id="boracare-attic-sqft" className="tech-visit-control" type="number" inputMode="numeric" min="0" step="1"
        disabled={locked} value={state.atticFloorSqFt} onChange={(e) => onChange({ atticFloorSqFt: e.target.value, atticTouched: true })}
      />
    </div>
  );
}

function mixDetail(state, row) {
  if (row && !row.active) return 'Not used';
  return state.concentrateGal && mixGallonsOf(state) ? `${gallonsText(mixGallonsOf(state))} mixed` : 'How much?';
}

const BORA_LINE = 'bora-care';

function MixGallonsBox({ state, locked, onMix }) {
  return (
    <div>
      <label htmlFor="boracare-mix-gallons" className="tech-product-editor-label">Gallons of mix sprayed</label>
      <Input id="boracare-mix-gallons" className="tech-visit-control" type="number" inputMode="decimal" min="0" max={MOST_MIX_GALLONS} step="any" disabled={locked} value={state.sprayedGallons ?? ''} onChange={(e) => onMix({ sprayedGallons: e.target.value, gallonsOther: true })} />
      {Number(state.sprayedGallons) > MOST_MIX_GALLONS && <p className="tech-visit-warning" role="status">Enter {MOST_MIX_GALLONS} gallons or less.</p>}
    </div>
  );
}

// Bora-Care's own line: how strong, how many gallons of mix, and the concentrate and water in them.
function BoraCareLine({ state, row, planned, locked, onMix, onTile }) {
  const { groupRef, open, tap } = useAmountTap(BORA_LINE);
  // On a phone the tile opens this editor, so the way to the gallons is in it.
  const slide = useSlide(BORA_LINE);
  const asksGallons = state.gallonsOther || !planned;
  const on = row?.active === true;
  const mix = findDilutionOption(state.dilutionLabel);
  return (
    <div ref={groupRef} role="group" aria-label="Bora-Care" className="tech-product-line">
      <AmountTile
        productId={BORA_LINE} row={row || { name: 'Bora-Care' }} detail={mixDetail(state, row)} off={!!row && !on} added={on} disabled={locked}
        ariaProps={{ 'aria-pressed': on }} onClick={onTile} onAmount={on ? () => { onMix({ gallonsOther: true }); tap(); } : undefined}
      />
      {(on || !row) && open && (
        <div className="tech-product-line-editor">
          <p className="tech-visit-muted">Water to Bora-Care · 1 gal covers 400 sq ft</p>
          <SlideRow role="group" aria-label="Water to Bora-Care">
            {BORA_CARE_DILUTION_OPTIONS.map((opt) => (
              <Chip key={opt.value} label={opt.label} pressed={opt.value === mix.value} disabled={locked} onClick={() => onMix({ dilutionLabel: opt.value, dilutionTouched: true })} />
            ))}
          </SlideRow>
          {/* The gallons follow the attic's size. A tap on the amount opens the box to correct them (owner 2026-12-28). */}
          {asksGallons && <MixGallonsBox state={state} locked={locked} onMix={onMix} />}
          {!asksGallons && slide && <Button type="button" variant="primary" className="tech-visit-action" disabled={locked} onClick={() => onMix({ gallonsOther: true })}>Change amount</Button>}
          {on && Number(state.concentrateGal) > 0 && <p className="tech-weed-result">{`${fmtGal(state.concentrateGal)} gal Bora-Care + ${fmtGal(state.concentrateGal * mix.waterParts)} gal water`}</p>}
        </div>
      )}
    </div>
  );
}

export default function BoraCareFastCompleteSection({ state, hints, row = null, locked = false, onChange, onMix, onTile }) {
  const patch = (next) => onChange((prev) => ({ ...prev, ...next }));
  return (
    <section aria-label="Bora-Care treatment details">
      <AtticFloorField state={state} locked={locked} onChange={patch} />
      <ProductSlides rows={[{ ...row, productId: BORA_LINE }]}>
        <BoraCareLine state={state} row={row} planned={plannedMixGallons(state, hints)} locked={locked} onMix={onMix} onTile={onTile} />
      </ProductSlides>
      <div role="group" aria-labelledby="boracare-notice" className="tech-notice-row">
        <p id="boracare-notice" className="tech-product-editor-label">Notice posted</p>
        <SlideRow>
          {BORA_CARE_NOTICE_PRESETS.map((place) => (
            <Chip key={place} label={place} pressed={state.noticeLocation === place} disabled={locked} onClick={() => patch({ noticeLocation: state.noticeLocation === place ? '' : place })} />
          ))}
        </SlideRow>
      </div>
    </section>
  );
}
