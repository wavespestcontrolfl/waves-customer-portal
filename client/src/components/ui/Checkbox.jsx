import React, { forwardRef } from 'react';
import { cn } from './cn';
import { useUiDensity } from './UiSurface';

export const Checkbox = forwardRef(function Checkbox(
  { className, label, id, ...rest },
  ref
) {
  const density = useUiDensity();
  const input = (
    <input
      ref={ref}
      type="checkbox"
      id={id}
      className={cn(
        // u-touch-hit (tokens.css): 44px hit area on coarse pointers only.
        'u-touch-hit appearance-none w-4 h-4 shrink-0 rounded-[3px] bg-white',
        'border-hairline border-zinc-400',
        'checked:bg-zinc-900 checked:border-zinc-900',
        'focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:ring-offset-1',
        'relative cursor-pointer',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        "checked:after:content-[''] checked:after:absolute checked:after:left-[3px] checked:after:top-[0px]",
        'checked:after:w-[6px] checked:after:h-[10px]',
        // Preflight is disabled in this app; the check needs an explicit stroke.
        'checked:after:border-solid checked:after:border-0',
        'checked:after:border-r-[1.5px] checked:after:border-b-[1.5px] checked:after:border-white',
        'checked:after:rotate-45',
        className
      )}
      {...rest}
    />
  );
  if (!label) return input;
  return (
    <label htmlFor={id} data-ui-density={density} className="ui-choice-label inline-flex items-center gap-2 cursor-pointer text-ui-body text-zinc-900">
      {input}
      <span>{label}</span>
    </label>
  );
});
