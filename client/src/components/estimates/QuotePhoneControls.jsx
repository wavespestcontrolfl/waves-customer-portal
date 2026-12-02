// Anti-slop mobile/quick controls for New Quote (owner 2026-12-01):
// plain Roboto 400/700, 4px corners, #065A8C active state, zero Lucide icons,
// zero pills, zero em-dashes.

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
      <button
        type="button"
        onClick={onDiscard}
        className="rounded-sm border border-hairline border-[#065A8C] bg-white px-3 text-14 font-bold text-[#065A8C] hover:bg-zinc-50 u-focus-ring"
        style={{ minHeight: 44 }}
      >
        Discard draft
      </button>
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
                  ? 'rounded-sm border border-solid border-[#065A8C] bg-[#065A8C] px-3 text-14 font-bold text-white hover:bg-[#054A73] u-focus-ring'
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
