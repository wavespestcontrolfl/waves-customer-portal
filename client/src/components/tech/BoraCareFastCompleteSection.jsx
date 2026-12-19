import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input } from '../ui';
import { Chip } from './FastCompleteParts';

export const BORA_CARE_DILUTION_OPTIONS = Object.freeze([
  { value: '1:1 mix', label: '1:1 (termite std)', waterParts: 1, totalParts: 2, ratePerGalWater: 1 },
  { value: '2:1 mix', label: '2:1 mix', waterParts: 2, totalParts: 3, ratePerGalWater: 0.5 },
  { value: '3:1 mix', label: '3:1 mix', waterParts: 3, totalParts: 4, ratePerGalWater: 0.33 },
  { value: '5:1 mix', label: '5:1 mix', waterParts: 5, totalParts: 6, ratePerGalWater: 0.2 },
]);

export const BORA_CARE_METHOD_OPTIONS = Object.freeze([
  { value: 'wood_spray', label: 'Wood spray' },
  { value: 'brush_roller', label: 'Brush / roller' },
  { value: 'wood_injection', label: 'Wood injection' },
  { value: 'foam', label: 'Foam' },
]);

export const BORA_CARE_TARGET_OPTIONS = Object.freeze([
  'Drywood termites',
  'Subterranean termites',
  'Wood-boring beetles',
  'Wood-decay fungi',
]);

export const BORA_CARE_TREATED_AREA_OPTIONS = Object.freeze([
  'Attic trusses & rafters',
  'Top plates & decking',
  'Exposed wall framing',
  'Garage framing',
  'Subfloor / crawlspace',
]);

export const BORA_CARE_EXCLUSION_OPTIONS = Object.freeze([
  'Painted or sealed wood',
  'Insulation-covered framing',
  'Inaccessible low eaves',
  'Drywall-enclosed framing',
]);

export const BORA_CARE_NOTICE_PRESETS = Object.freeze([
  'Attic access hatch',
  'Garage scuttle',
  'Electrical panel',
]);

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

export function formatMixedSolutionReadout(concentrateText, dilutionLabel) {
  const conc = Number(concentrateText);
  if (!Number.isFinite(conc) || conc <= 0) return '';
  const opt = findDilutionOption(dilutionLabel);
  const water = conc * opt.waterParts;
  const total = conc * opt.totalParts;
  const ratioShort = opt.value.replace(/\s+mix$/i, '');
  return `${fmtGal(conc)} gal concentrate + ${fmtGal(water)} gal water = ${fmtGal(total)} gal mixed (${ratioShort})`;
}

function numStr(val) {
  return val != null ? String(val) : '';
}

export function createInitialBoraCareState(restoredBody = null) {
  const saved = restoredBody?.boraCare && typeof restoredBody.boraCare === 'object' ? restoredBody.boraCare : {};
  return {
    atticFloorSqFt: numStr(saved.atticFloorSqFt),
    atticTouched: saved.atticFloorSqFt != null,
    concentrateGal: numStr(saved.concentrateAppliedGal),
    dilutionLabel: saved.dilutionLabel || '1:1 mix',
    dilutionTouched: Boolean(saved.dilutionLabel),
    applicationMethod: saved.applicationMethod || 'wood_spray',
    targetOrganism: saved.targetOrganism || '',
    treatedAreas: Array.isArray(saved.treatedAreas) ? saved.treatedAreas : [],
    exclusions: Array.isArray(saved.exclusions) ? saved.exclusions : [],
    noticeLocation: saved.noticeLocation || '',
  };
}

export function applyBoraCareHintsAutofill(state, boraCareHints) {
  if (!state || !boraCareHints) return state;
  let next = state;
  const attic = Number(boraCareHints.atticFloorSqFt);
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
    applicationMethod: state.applicationMethod || 'wood_spray',
  };
  if (Number.isFinite(attic) && attic > 0) payload.atticFloorSqFt = Math.round(attic);
  if (conc != null) payload.concentrateAppliedGal = Number(conc.toFixed(2));
  if (state.targetOrganism) payload.targetOrganism = state.targetOrganism;
  if (state.treatedAreas.length > 0) payload.treatedAreas = state.treatedAreas;
  if (state.exclusions.length > 0) payload.exclusions = state.exclusions;
  if (notice) payload.noticeLocation = notice;
  return payload;
}

export function applyBoraCareToRows(rows, state) {
  if (!Array.isArray(rows) || !state) return rows;
  const opt = findDilutionOption(state.dilutionLabel);
  const method = state.applicationMethod || 'wood_spray';
  return rows.map((row) => {
    if (!row || !row.active || !isBoraCareProductRow(row)) return row;
    return {
      ...row,
      methodInput: method,
      rateInput: String(opt.ratePerGalWater),
      rateMethod: method,
      rateUnitOverride: 'gal/gal',
    };
  });
}

export function mergeBoraCareHeard(heard, state) {
  if (!state) return heard;
  const base = heard && typeof heard === 'object' ? heard : {};
  const areas = state.treatedAreas.length > 0 ? state.treatedAreas : (base.areas || []);
  const pests = state.targetOrganism ? [state.targetOrganism] : (base.pests || []);
  return { ...base, areas, pests };
}

function toggleItem(list, item) {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

function atticHintCaption(hints) {
  if (!hints) return null;
  if (hints.atticSource === 'accepted_estimate') return 'Auto-filled from accepted estimate — confirm on site.';
  if (hints.atticSource === 'property_lookup') return 'Estimated from property record — confirm on site.';
  if (hints.unacceptedEstimateAtticSqFt) {
    return `Unaccepted estimate lists ${Number(hints.unacceptedEstimateAtticSqFt).toLocaleString('en-US')} sq ft — confirm before using.`;
  }
  return null;
}

function ConcentrateField({ state, hints, locked, onConcentrateChange }) {
  const estConc = Number(hints?.estimatedConcentrateGal);
  const showChip = Number.isFinite(estConc) && estConc > 0;
  const mixedReadout = formatMixedSolutionReadout(state.concentrateGal, state.dilutionLabel);
  const chipLabel = showChip ? `Use ${fmtGal(estConc)} gal estimate` : '';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <label htmlFor="boracare-concentrate-gal" className="tech-visit-section-title" style={{ margin: 0 }}>
          Concentrate used (gal)
        </label>
        {showChip && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={locked}
            onClick={() => onConcentrateChange(fmtGal(estConc))}
            aria-label={chipLabel}
          >
            {chipLabel}
          </Button>
        )}
      </div>
      <Input
        id="boracare-concentrate-gal"
        type="number"
        inputMode="decimal"
        min="0"
        max="15"
        step="0.01"
        disabled={locked}
        placeholder="Enter concentrate gallons (not mixed)"
        value={state.concentrateGal}
        onChange={(e) => onConcentrateChange(e.target.value)}
        className="tech-visit-control"
      />
      {mixedReadout && (
        <div className="tech-visit-hint" data-testid="boracare-mixed-readout" style={{ fontSize: 13 }}>
          {mixedReadout}
        </div>
      )}
    </div>
  );
}

function ChipGroup({ title, options, selected, multi = false, locked, onSelect }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div className="tech-visit-section-title" style={{ margin: 0 }}>{title}</div>
      <div className="tech-visit-chip-row" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {options.map((opt) => {
          const value = typeof opt === 'string' ? opt : opt.value;
          const label = typeof opt === 'string' ? opt : opt.label;
          const pressed = multi ? selected.includes(value) : selected === value;
          return (
            <Chip
              key={value}
              label={label}
              pressed={pressed}
              disabled={locked}
              onClick={() => onSelect(value)}
            />
          );
        })}
      </div>
    </div>
  );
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
  const [state, setState] = useState(() => createInitialBoraCareState(service?.restoredFromUndo || null));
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
      setState((prev) => (prev.concentrateGal === '' ? prev : { ...prev, concentrateGal: '' }));
    }
  }, [enabled, products?.rows, bcRow]);

  const onConcentrateChange = useCallback((rawVal) => {
    setState((prev) => ({ ...prev, concentrateGal: rawVal }));
    applyConcentrateToProducts(rawVal, products, ctx?.products, makeRow);
  }, [products, ctx?.products, makeRow]);

  const effectiveRows = useCallback((rows) => (enabled ? applyBoraCareToRows(rows, state) : rows), [enabled, state]);
  const mergeHeard = useCallback((heard) => (enabled ? mergeBoraCareHeard(heard, state) : heard), [enabled, state]);
  const mergeRecordFields = useCallback((rf) => (
    enabled && rf ? { ...rf, heard: mergeBoraCareHeard(rf.heard, state) } : rf
  ), [enabled, state]);
  const signaturePart = useCallback((basePart, rows) => (
    enabled ? { ...(basePart || {}), boraCare: buildBoraCareSubmissionPayload(state, rows) } : basePart
  ), [enabled, state]);
  const writerExtras = useCallback((rows) => (
    enabled ? { boraCare: buildBoraCareSubmissionPayload(state, rows) } : {}
  ), [enabled, state]);
  const completionField = useCallback((rows) => {
    if (!enabled) return {};
    const boraCare = buildBoraCareSubmissionPayload(state, rows);
    const areas = state.treatedAreas.length > 0 ? { areasServiced: state.treatedAreas } : {};
    return { ...(boraCare ? { boraCare } : {}), ...areas };
  }, [enabled, state]);

  const effectiveVoiceFill = (voiceFillEnabled) => voiceFillEnabled === true && !enabled;

  const renderSection = (locked) => (enabled ? (
    <BoraCareFastCompleteSection
      state={state}
      hints={hints}
      locked={locked}
      onChange={setState}
      onConcentrateChange={onConcentrateChange}
    />
  ) : null);

  return {
    enabled, state, hints,
    effectiveRows, mergeHeard, mergeRecordFields, signaturePart, writerExtras,
    completionField, effectiveVoiceFill, renderSection,
  };
}

function AtticFloorField({ value, hints, locked, onChange }) {
  const caption = atticHintCaption(hints);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <label htmlFor="boracare-attic-sqft" className="tech-visit-section-title" style={{ margin: 0 }}>
        Attic floor area (sq ft)
      </label>
      <Input
        id="boracare-attic-sqft"
        type="number"
        inputMode="numeric"
        min="0"
        step="1"
        disabled={locked}
        placeholder="Confirm attic floor sq ft"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="tech-visit-control"
      />
      {caption && <div className="tech-visit-hint" style={{ fontSize: 13 }}>{caption}</div>}
    </div>
  );
}

function NoticeLocationField({ value, locked, onChange }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <label htmlFor="boracare-notice-location" className="tech-visit-section-title" style={{ margin: 0 }}>
        Posted notice location (FL F.S. §482.226(5))
      </label>
      <div className="tech-visit-chip-row" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {BORA_CARE_NOTICE_PRESETS.map((preset) => (
          <Chip
            key={preset}
            label={preset}
            pressed={value === preset}
            disabled={locked}
            onClick={() => onChange(value === preset ? '' : preset)}
          />
        ))}
      </div>
      <Input
        id="boracare-notice-location"
        type="text"
        maxLength={120}
        disabled={locked}
        placeholder="e.g., Attic access hatch"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="tech-visit-control"
      />
    </div>
  );
}

export default function BoraCareFastCompleteSection({ state, hints, locked = false, onChange, onConcentrateChange }) {
  const patch = (next) => onChange((prev) => ({ ...prev, ...next }));
  return (
    <section className="tech-visit-card" aria-label="Bora-Care treatment details" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ fontWeight: 700, fontSize: 15 }}>Bora-Care wood treatment</div>
      <AtticFloorField
        value={state.atticFloorSqFt}
        hints={hints}
        locked={locked}
        onChange={(val) => patch({ atticFloorSqFt: val, atticTouched: true })}
      />
      <ConcentrateField state={state} hints={hints} locked={locked} onConcentrateChange={onConcentrateChange} />
      <ChipGroup
        title="Dilution"
        options={BORA_CARE_DILUTION_OPTIONS}
        selected={state.dilutionLabel}
        locked={locked}
        onSelect={(val) => patch({ dilutionLabel: val, dilutionTouched: true })}
      />
      <ChipGroup
        title="Application method"
        options={BORA_CARE_METHOD_OPTIONS}
        selected={state.applicationMethod}
        locked={locked}
        onSelect={(val) => patch({ applicationMethod: val })}
      />
      <ChipGroup
        title="Target organism"
        options={BORA_CARE_TARGET_OPTIONS}
        selected={state.targetOrganism}
        locked={locked}
        onSelect={(val) => patch({ targetOrganism: state.targetOrganism === val ? '' : val })}
      />
      <ChipGroup
        title="Treated wood areas"
        options={BORA_CARE_TREATED_AREA_OPTIONS}
        selected={state.treatedAreas}
        multi
        locked={locked}
        onSelect={(val) => patch({ treatedAreas: toggleItem(state.treatedAreas, val) })}
      />
      <ChipGroup
        title="Access / exclusions"
        options={BORA_CARE_EXCLUSION_OPTIONS}
        selected={state.exclusions}
        multi
        locked={locked}
        onSelect={(val) => patch({ exclusions: toggleItem(state.exclusions, val) })}
      />
      <NoticeLocationField
        value={state.noticeLocation}
        locked={locked}
        onChange={(val) => patch({ noticeLocation: val })}
      />
    </section>
  );
}
