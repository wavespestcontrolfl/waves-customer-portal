// GATE_DAY_ONLY_PROMISE part E: the "Customer asked for this time" box and the "Told: ..." badge for the windows that
// use inline styles and a `D` palette (New Appointment, Edit appointment). The Tier 1 windows build theirs from
// components/ui with the same words (dayOnlyPromise.js).
import { ASKED_TIME_LABEL, askedTimeHint, toldBadgeText } from './dayOnlyPromise';

export function AskedTimeBoxLegacy({ id, checked, onChange, disabled = false, style, slot }) {
  return (
    <div style={{ marginBottom: 10, ...style }}>
      <label htmlFor={id} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: disabled ? 'default' : 'pointer', minHeight: 48 }}>
        <input
          id={id}
          type="checkbox"
          checked={checked === true}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="shrink-0 w-[18px] h-[18px] accent-[var(--waves-ocean)]"
        />
        <span className="text-14 text-ink-primary">{ASKED_TIME_LABEL}</span>
      </label>
      <div data-testid="asked-time-hint" className="mt-0.5 text-14 text-ink-secondary">{askedTimeHint(checked, slot)}</div>
    </div>
  );
}

export function ToldBadgeLegacy({ told, currentDate, colors, style }) {
  const text = toldBadgeText(told, currentDate);
  if (!text) return null;
  return (
    <span
      data-testid="told-badge"
      style={{
        display: 'inline-block', fontSize: 12, fontWeight: 500, padding: '2px 8px', borderRadius: 4,
        border: `1px solid ${colors?.border || '#E4E4E7'}`, color: colors?.text || '#18181B', ...style,
      }}
    >
      {text}
    </span>
  );
}
