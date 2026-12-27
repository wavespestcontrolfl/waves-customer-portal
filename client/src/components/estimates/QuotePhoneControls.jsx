// Anti-slop mobile/quick controls for New Quote (owner 2026-12-01):
// plain Roboto 400/700, blue marks a picked plan, zero Lucide icons,
// zero pills, zero em-dashes.
import { Button } from '../ui';

export const TOP_PLAN_PICKS = [
  { key: 'svcPest', label: 'General Pest' },
  { key: 'svcLawn', label: 'Lawn Care' },
  { key: 'svcMosquito', label: 'Mosquito' },
  { key: 'svcTermiteBait', label: 'Termite' },
];

export function RestoredQuoteDraftNotice({ restoredAt, onDiscard }) {
  if (!restoredAt) return null;
  return (
    <div
      role="status"
      className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-sm border border-hairline border-zinc-300 bg-zinc-50 px-3 py-2 text-14 text-zinc-900"
    >
      <span>Restored unsent quote draft from this device.</span>
      <Button
        variant="ghost"
        density="comfortable"
        onClick={onDiscard}
      >
        Discard
      </Button>
    </div>
  );
}

export function QuickTopPlansBar({ form, onToggle }) {
  return (
    <div className="mb-4" role="group" aria-label="Quick top plans">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {TOP_PLAN_PICKS.map(({ key, label }) => {
          const selected = Boolean(form?.[key]);
          return (
            <button
              key={key}
              type="button"
              aria-pressed={selected}
              onClick={() => onToggle(key)}
              className={
                selected
                  ? 'rounded-sm border border-solid border-[var(--waves-ocean)] bg-[var(--waves-ocean)] px-3 text-14 font-bold text-[var(--surface-primary)] u-focus-ring'
                  : 'rounded-sm border border-solid border-zinc-300 bg-white px-3 text-14 font-bold text-zinc-900 hover:bg-zinc-50 u-focus-ring'
              }
              style={{ minHeight: 44 }}
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
