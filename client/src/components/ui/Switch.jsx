// admin-ui-standard: v1
import React, { forwardRef } from 'react';
import { cn } from './cn';
import '../../styles/admin-selection.css';
import { useUiDensity } from './UiSurface';

export const Switch = forwardRef(function Switch(
  { checked, onChange, disabled, className, label, id, ...rest },
  ref
) {
  const density = useUiDensity();
  const toggle = (
    <button
      ref={ref}
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange && onChange(!checked)}
      className={cn(
        // u-touch-hit (tokens.css): 44px hit area on coarse pointers only.
        'ui-switch u-touch-hit relative inline-flex shrink-0 items-center h-4 w-7 p-0 rounded-full transition-colors',
        'focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:ring-offset-1',
        checked ? 'bg-zinc-900' : 'bg-zinc-300',
        // :disabled, not the prop, so a switch inside a disabled fieldset
        // looks locked too (matches Button).
        'disabled:opacity-50 disabled:cursor-not-allowed',
        className
      )}
      {...rest}
    >
      <span
        className={cn(
          'inline-block w-3 h-3 rounded-full bg-white transition-transform',
          checked ? 'translate-x-[14px]' : 'translate-x-[2px]'
        )}
      />
    </button>
  );
  if (!label) return toggle;
  return (
    <label htmlFor={id} data-ui-density={density} className="ui-choice-label inline-flex items-center gap-2 cursor-pointer text-ui-body text-zinc-900">
      {toggle}
      <span>{label}</span>
    </label>
  );
});
