import { COLORS as B } from '../../theme-brand';

// Gold on/off switch — the ONE toggle idiom for customer notification rows
// (owner 2026-08-28: keep the gold on/off look; 2026-09-06: switches, never
// pill buttons). 44x44 hit target around the 44x24 track. `locked` renders
// the always-on state without a handler.
export function GoldSwitch({ on, onChange, label, disabled = false, locked = false, disabledCursor = 'wait' }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled || locked}
      onClick={locked ? undefined : onChange}
      className="waves-focus-ring"
      style={{
        width: 44, height: 44, border: 'none', padding: 0,
        background: 'transparent',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        cursor: locked ? 'default' : disabled ? disabledCursor : 'pointer',
        opacity: locked ? 0.85 : disabled ? 0.6 : 1,
        flexShrink: 0,
      }}
    >
      <span aria-hidden="true" style={{
        width: 44, height: 24, borderRadius: 12, flexShrink: 0,
        // Gold = on, pale gold = off (owner 2026-08-28)
        background: on ? B.yellow : `${B.yellow}55`,
        position: 'relative', display: 'inline-block', transition: 'background 0.3s',
      }}>
        <span style={{
          position: 'absolute', top: 2, width: 20, height: 20,
          borderRadius: '50%', background: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,0.2)',
          left: on ? 22 : 2, transition: 'left 0.3s',
        }} />
      </span>
    </button>
  );
}

// One choice on its own line. The words are the switch's name, and a tap on them turns it.
export function GoldSwitchRow({ on, onChange, disabled, style, children }) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 48, cursor: disabled ? 'default' : 'pointer', ...style }}>
      <span style={{ minWidth: 0 }}>{children}</span>
      <GoldSwitch on={on} disabled={disabled} disabledCursor="default" onChange={onChange} />
    </label>
  );
}
