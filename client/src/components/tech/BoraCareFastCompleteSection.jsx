import React, { useCallback, useEffect, useState } from 'react';
import { Button, Input } from '../ui';
import { Chip } from './FastCompleteParts';

export const BORA_CARE_DILUTION_OPTIONS = Object.freeze([
  { value: '1:1 mix', label: '1:1 (termite std)', waterParts: 1, totalParts: 2 },
  { value: '2:1 mix', label: '2:1 mix', waterParts: 2, totalParts: 3 },
  { value: '3:1 mix', label: '3:1 mix', waterParts: 3, totalParts: 4 },
  { value: '5:1 mix', label: '5:1 mix', waterParts: 5, totalParts: 6 },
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

export function isBoraCareProductRow(row) {
  if (!row) return false;
  const epa = String(row.epaReg || row.epa_reg || row.epa_reg_number || '').trim();
  if (epa === '64405-1') return true;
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
    applicationMethod: saved.applicationMethod || 'wood_spray',
    targetOrganism: saved.targetOrganism || '',
    treatedAreas: Array.isArray(saved.treatedAreas) ? saved.treatedAreas : [],
    exclusions: Array.isArray(saved.exclusions) ? saved.exclusions : [],
    noticeLocation: saved.noticeLocation || '',
  };
}

export function applyBoraCareAtticAutofill(state, boraCareHints) {
  if (!state || state.atticTouched || state.atticFloorSqFt) return state;
  const attic = Number(boraCareHints?.atticFloorSqFt);
  if (!Number.isFinite(attic) || attic <= 0) return state;
  return { ...state, atticFloorSqFt: String(Math.round(attic)) };
}

function resolveConcentrateValue(state, activeRows) {
  const fromState = Number(state.concentrateGal);
  if (Number.isFinite(fromState) && fromState > 0) return fromState;
  const bcRow = activeRows.find((r) => isBoraCareProductRow(r)) || null;
  const fromRow = Number(bcRow?.totalAmount);
  return Number.isFinite(fromRow) && fromRow > 0 ? fromRow : null;
}

export function buildBoraCareSubmissionPayload(state, activeRows = []) {
  if (!state) return null;
  const conc = resolveConcentrateValue(state, activeRows);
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

export function useBoraCareSheetState(service, ctx, products) {
  const enabled = isBoraCareSheetService(service);
  const restoredBody = service?.restoredFromUndo || null;
  const [state, setState] = useState(() => createInitialBoraCareState(restoredBody));
  const hints = enabled ? (ctx?.dosageHints?.boraCare || null) : null;

  useEffect(() => {
    if (!enabled || !hints) return;
    setState((prev) => applyBoraCareAtticAutofill(prev, hints));
  }, [enabled, hints]);

  const onConcentrateChange = useCallback((rawVal) => {
    setState((prev) => ({ ...prev, concentrateGal: rawVal }));
    if (!products?.rows) return;
    const bcRow = products.rows.find((row) => isBoraCareProductRow(row));
    if (bcRow && products.updateRow) {
      products.updateRow(bcRow.productId, { active: true, totalAmount: rawVal, amountUnit: 'gal' });
      return;
    }
    const catalogBc = (ctx?.products || []).find((p) => isBoraCareProductRow(p));
    if (catalogBc && products.applyFill) {
      products.applyFill([{
        productId: catalogBc.id,
        name: catalogBc.name,
        epaReg: catalogBc.epa_reg || catalogBc.epa_reg_number || '64405-1',
        product: catalogBc,
        active: true,
        added: false,
        totalAmount: rawVal,
        amountUnit: 'gal',
        methodInput: 'spot_treatment',
        rateInput: '1',
        rateUnitOverride: 'gal/gal',
      }], {});
    }
  }, [products, ctx?.products]);

  const completionField = useCallback((activeRows) => {
    if (!enabled) return {};
    const boraCare = buildBoraCareSubmissionPayload(state, activeRows);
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

  return { enabled, state, hints, completionField, effectiveVoiceFill, renderSection };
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
        Florida posted notice location (F.S. §482.226)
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
        placeholder="Where the 3×5 yellow notice was posted"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="tech-visit-control"
      />
    </div>
  );
}

export default function BoraCareFastCompleteSection({
  state,
  hints = null,
  locked = false,
  onChange,
  onConcentrateChange,
}) {
  if (!state) return null;
  const update = (patch) => onChange({ ...state, ...patch });

  return (
    <section
      className="tech-visit-section"
      data-testid="boracare-fast-complete-section"
      style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
    >
      <AtticFloorField
        value={state.atticFloorSqFt}
        hints={hints}
        locked={locked}
        onChange={(val) => update({ atticFloorSqFt: val, atticTouched: true })}
      />
      <ConcentrateField state={state} hints={hints} locked={locked} onConcentrateChange={onConcentrateChange} />
      <ChipGroup title="Dilution" options={BORA_CARE_DILUTION_OPTIONS} selected={state.dilutionLabel} locked={locked} onSelect={(val) => update({ dilutionLabel: val })} />
      <ChipGroup title="Application method" options={BORA_CARE_METHOD_OPTIONS} selected={state.applicationMethod} locked={locked} onSelect={(val) => update({ applicationMethod: val })} />
      <ChipGroup title="Target organism" options={BORA_CARE_TARGET_OPTIONS} selected={state.targetOrganism} locked={locked} onSelect={(val) => update({ targetOrganism: state.targetOrganism === val ? '' : val })} />
      <ChipGroup title="Treated wood areas" options={BORA_CARE_TREATED_AREA_OPTIONS} selected={state.treatedAreas} multi locked={locked} onSelect={(val) => update({ treatedAreas: toggleItem(state.treatedAreas, val) })} />
      <ChipGroup title="Access exclusions" options={BORA_CARE_EXCLUSION_OPTIONS} selected={state.exclusions} multi locked={locked} onSelect={(val) => update({ exclusions: toggleItem(state.exclusions, val) })} />
      <NoticeLocationField value={state.noticeLocation} locked={locked} onChange={(val) => update({ noticeLocation: val })} />
    </section>
  );
}
