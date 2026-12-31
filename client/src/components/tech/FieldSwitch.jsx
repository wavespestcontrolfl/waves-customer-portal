// admin-ui-standard: v1
//
// The on and off control of the technician screens (rule 29: a switch, never a checkbox or a circle), sized for a thumb
// or a glove. Only the switch answers a tap: a finger on the words while scrolling never flips it (owner 2026-12-19).
import React, { useId } from 'react';
import '../../styles/field-switch.css';

export function FieldSwitch({ checked, onChange, className = '', ...rest }) {
  const on = Boolean(checked);
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)} className={`field-switch ${className}`} {...rest}>
      <span className="field-switch-knob" />
    </button>
  );
}

export function FieldSwitchRow({ label, detail, checked, onChange, disabled, className = '', style }) {
  const id = useId();
  return (
    <div className={`field-switch-row ${className}`} style={style}>
      <div className="field-switch-words">
        <span id={id}>{label}</span>
        {detail && <span id={`${id}-detail`} className="field-switch-detail">{detail}</span>}
      </div>
      <FieldSwitch checked={checked} onChange={onChange} disabled={disabled} aria-labelledby={id} aria-describedby={detail ? `${id}-detail` : undefined} />
    </div>
  );
}
