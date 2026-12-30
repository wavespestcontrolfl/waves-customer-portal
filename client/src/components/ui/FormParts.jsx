// admin-ui-standard: v1
// The parts every staff form is built from (rule 29 of the phone-first standard).
import { useEffect, useState } from 'react';
import { cn } from './cn';
import { Switch } from './Switch';

export function FormSection({ title, className, children }) {
  return (
    <section aria-label={title} className={cn('space-y-4 border-t border-hairline border-zinc-200 pt-4', className)}>
      <h3 className="m-0 text-ui-body font-medium text-zinc-900">{title}</h3>
      {children}
    </section>
  );
}

// Short boxes sit two to a row, on a phone too. FormWide takes the whole phone row.
export const FormGrid = ({ children }) => <div className="grid grid-cols-2 gap-4">{children}</div>;
export const FormWide = ({ children }) => <div className="col-span-2 min-w-0 md:col-span-1">{children}</div>;

const ROW = 'border-b border-hairline border-zinc-200 last:border-b-0';

// The one control for on and off, and for picking: no checkbox, no radio circle (rule 29). `detail` is a fact under
// the words, `name` what a screen reader says when the words alone are not enough, `children` what belongs to the row.
export function SwitchRow({ label, detail, name = label, checked, onChange, disabled, children }) {
  return (
    <div className={ROW}>
      {/* A label, so a tap anywhere on the row turns it. */}
      <label className="ui-switch-row flex min-h-[48px] cursor-pointer items-center justify-between gap-4 py-1">
        <span className="min-w-0 text-ui-body text-zinc-900">{label}{detail && <span className="block break-words text-14 text-ink-secondary">{detail}</span>}</span>
        <Switch aria-label={name} checked={Boolean(checked)} disabled={disabled} onChange={onChange} />
      </label>
      {children && <div className="space-y-4 pb-4 pt-1">{children}</div>}
    </div>
  );
}

// Rarely used settings. `startOpen` when one of them changes how the saved record works, or would stop the
// save: when it turns true later, the block opens then.
export function AdvancedFields({ startOpen = false, children }) {
  const [open, setOpen] = useState(startOpen);
  useEffect(() => { if (startOpen) setOpen(true); }, [startOpen]);
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="border-t border-hairline border-zinc-200">
      <summary className="u-focus-ring min-h-[44px] cursor-pointer py-3 text-ui-body font-medium text-zinc-900">Advanced</summary>
      <div className="space-y-4">{children}</div>
    </details>
  );
}
