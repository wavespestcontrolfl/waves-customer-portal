import { INK, LINE, money, MUTED, s } from './techEstimateParts';

const QUICK_REASONS = [
  'Heavy pressure',
  'Complex property',
  'Hard access',
  'Extra scope',
];
const RAISE_ONLY_MSG = 'Price edits can only raise a price. Ask the office for discounts.';
const REASON_REQUIRED_MSG = 'Enter a short internal reason for this price raise.';
const MAX_SANITY_RAISE = 100000;
const roundMoney = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function unitSuffix(unit) {
  if (unit === 'per_application') return ' / visit';
  if (unit === 'installation') return ' install';
  return '';
}

export function initialRaiseDrafts(raisableLines) {
  const out = {};
  for (const row of raisableLines || []) {
    if (!row?.raisable) continue;
    out[row.service] = row.raiseAmount > 0
      ? { targetPrice: String(roundMoney(row.listPrice + row.raiseAmount)), reason: row.reason || '' }
      : { targetPrice: '', reason: '' };
  }
  return out;
}

function evaluateSingleRaiseRow(row, draft) {
  const rawTarget = String(draft?.targetPrice ?? '').trim();
  const rawReason = String(draft?.reason ?? '').trim();
  const appliedTarget = row.raiseAmount > 0 ? roundMoney(row.listPrice + row.raiseAmount) : null;
  const appliedReason = row.raiseAmount > 0 ? String(row.reason || '').trim() : '';
  if (!rawTarget) return { changed: appliedTarget !== null, error: null, entry: null };
  const parsed = Number(rawTarget);
  const rounded = roundMoney(parsed);
  const delta = roundMoney(rounded - Number(row.listPrice));
  if (!Number.isFinite(parsed) || delta < 0.01 || delta > MAX_SANITY_RAISE) {
    return { changed: true, error: RAISE_ONLY_MSG, entry: null };
  }
  if (!rawReason) return { changed: true, error: REASON_REQUIRED_MSG, entry: null };
  return {
    changed: appliedTarget !== rounded || appliedReason !== rawReason,
    error: null,
    entry: { raiseAmount: delta, reason: rawReason.slice(0, 300) },
  };
}

export function evaluateTechRaiseDrafts(raisableLines, drafts) {
  const payload = {};
  const errors = {};
  let hasChanges = false;
  for (const row of raisableLines || []) {
    if (!row?.raisable) continue;
    const res = evaluateSingleRaiseRow(row, drafts?.[row.service]);
    if (res.changed) hasChanges = true;
    if (res.error) errors[row.service] = res.error;
    if (res.entry) payload[row.service] = res.entry;
  }
  return {
    payload: Object.keys(payload).length > 0 ? payload : null,
    errors,
    hasError: Object.keys(errors).length > 0,
    hasChanges,
  };
}

function QuickReasonPicker({ row, reasonStr, onChange, disabled }) {
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
        {QUICK_REASONS.map((chip) => {
          const active = reasonStr.trim() === chip;
          return (
            <button
              key={chip}
              type="button"
              disabled={disabled}
              onClick={() => onChange(row.service, { reason: chip })}
              style={{
                minHeight: 36, padding: '4px 10px', borderRadius: 4, fontSize: 13, cursor: 'pointer',
                border: active ? `1px solid ${INK}` : `1px solid ${LINE}`,
                background: active ? INK : '#fff', color: active ? '#fff' : INK,
              }}
            >
              {chip}
            </button>
          );
        })}
      </div>
      <input
        aria-label={`Internal reason for ${row.label}`}
        placeholder="Internal reason (never shown to customer)"
        disabled={disabled}
        maxLength={300}
        value={reasonStr}
        onChange={(e) => onChange(row.service, { reason: e.target.value })}
        style={{ ...s.input, marginBottom: 4 }}
      />
    </>
  );
}

function RaiseLineRow({ row, draft, error, onChange, disabled }) {
  const suffix = unitSuffix(row.unit);
  if (!row.raisable) {
    const blockedText = row.blockedReason === 'coverage_unavailable'
      ? 'Could not confirm existing plan coverage — price raises are disabled on this line.'
      : 'Active plan on file — existing plan prices stay on the office 30-day notice.';
    return (
      <div style={{ padding: '8px 0', borderTop: `0.5px solid ${LINE}` }}>
        <div style={{ fontSize: 14, fontWeight: 500, color: INK }}>{row.label}</div>
        <div style={s.muted}>{blockedText}</div>
      </div>
    );
  }
  const targetStr = String(draft?.targetPrice ?? '');
  const reasonStr = String(draft?.reason ?? '');
  const parsed = Number(targetStr.trim());
  const delta = targetStr.trim() && Number.isFinite(parsed) ? roundMoney(parsed - Number(row.listPrice)) : 0;
  return (
    <div style={{ padding: '10px 0', borderTop: `0.5px solid ${LINE}` }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 14, fontWeight: 500, color: INK }}>{row.label}</span>
        <span style={{ fontSize: 13, color: MUTED, flexShrink: 0 }}>List: {money(row.listPrice)}{suffix}</span>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
        <input
          aria-label={`New price for ${row.label}`}
          inputMode="decimal"
          placeholder={`Above ${money(row.listPrice)}${suffix}`}
          disabled={disabled}
          value={targetStr}
          onChange={(e) => onChange(row.service, { targetPrice: e.target.value })}
          style={{ ...s.input, marginBottom: 0, flex: 1, minWidth: 0 }}
        />
        {targetStr.trim() && (
          <button
            type="button"
            disabled={disabled}
            aria-label={`Clear price raise for ${row.label}`}
            style={s.small}
            onClick={() => onChange(row.service, { targetPrice: '', reason: '' })}
          >
            Clear
          </button>
        )}
      </div>
      {delta >= 0.01 && (
        <>
          <div style={{ fontSize: 13, fontWeight: 500, color: INK, marginBottom: 6 }}>+{money(delta)}{suffix} above list</div>
          <QuickReasonPicker row={row} reasonStr={reasonStr} onChange={onChange} disabled={disabled} />
        </>
      )}
      {error && <div role="alert" style={{ fontSize: 13, color: '#a32d2d', marginTop: 2 }}>{error}</div>}
    </div>
  );
}

export default function TechPriceRaiseCard({ raisableLines, drafts, evaluation, onChange, onUpdate, onCancel, disabled, factBlocked = false }) {
  if (!Array.isArray(raisableLines) || raisableLines.length === 0) return null;
  const anyRaisable = raisableLines.some((r) => r.raisable);
  const inputsDisabled = disabled || factBlocked;
  const updateOff = inputsDisabled || evaluation.hasError;
  return (
    <div style={s.card}>
      <h4 style={{ margin: '0 0 4px', fontSize: 16, color: INK }}>Raise price (optional)</h4>
      <p style={{ ...s.muted, marginBottom: 8 }}>
        {anyRaisable
          ? 'Raise a line above list price. Lowering prices stays with office discounts. Reasons stay internal.'
          : 'No lines on this quote can be raised here.'}
      </p>
      {factBlocked && (
        <p role="status" style={{ ...s.notice, marginBottom: 8 }}>
          Update or cancel your measured fact change first so list prices stay accurate before raising a price.
        </p>
      )}
      {raisableLines.map((row) => (
        <RaiseLineRow
          key={row.service}
          row={row}
          draft={drafts?.[row.service]}
          error={evaluation.errors[row.service]}
          onChange={onChange}
          disabled={inputsDisabled}
        />
      ))}
      {evaluation.hasChanges && (
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <button
            type="button"
            disabled={updateOff}
            onClick={() => onUpdate(evaluation.payload)}
            style={{ ...s.secondary, marginBottom: 0, flex: 1, opacity: updateOff ? 0.5 : 1 }}
          >
            Update price
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={onCancel}
            style={{ ...s.small, flexShrink: 0 }}
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
