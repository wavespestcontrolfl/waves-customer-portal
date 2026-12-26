// admin-ui-standard: v1
import { ONE_TIME_LAWN_TREATMENTS, PICK_LAWN_TREATMENT, customerLawnPick } from '../../lib/oneTimeLawnTreatment';
import { cn } from '../ui';

/**
 * What a one-time lawn visit treats (owner 2026-12-26). Nothing is picked on a new estimate, so an
 * estimate is never priced as fertilizer by accident. A website customer's own pick arrives already on.
 * Commercial lawns are quoted by the office, so they show nothing.
 */
export default function LawnTreatmentPicker({ value, serviceInterest, commercial, onPick }) {
  if (commercial) return null;
  const asked = customerLawnPick(serviceInterest);
  return (
    <div role="group" aria-label="Treatment">
      <div className="mb-2 text-14 font-medium text-ink-primary">Treatment</div>
      <div className="grid grid-cols-2 gap-2">
        {ONE_TIME_LAWN_TREATMENTS.map((option) => {
          const on = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={on}
              onClick={() => onPick(option.value)}
              className={cn(
                'min-h-[48px] rounded-sm border px-3 text-14 font-medium u-focus-ring',
                on ? 'border-[color:var(--waves-ocean)] bg-[color:var(--waves-ice)] text-ink-primary' : 'border-[color:var(--border-default)] bg-[color:var(--surface-primary)] text-ink-primary',
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      {!value && <p role="status" className="m-0 mt-2 text-14 text-alert-fg">{PICK_LAWN_TREATMENT}</p>}
      {asked && <p className="m-0 mt-2 text-14 text-ink-secondary">The customer picked {asked.label}.</p>}
    </div>
  );
}
