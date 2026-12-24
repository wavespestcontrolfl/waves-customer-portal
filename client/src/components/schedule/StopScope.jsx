// admin-ui-standard: v1
// Whose stops the phone's day shows (owner 2026-12-22): someone who runs stops and the office opens on their own.
import { cn } from '../ui';

const SCOPES = [{ id: 'mine', label: 'Mine' }, { id: 'everyone', label: 'Everyone' }];
const isMine = (service, staffId) => String(service?.technicianId ?? '') === staffId;

// `onlyTechId` is set while the day shows one person's stops. The choice is offered only on a mixed day.
export function stopScopeOf({ scope, compactDay, isAdminRole, services, staffId }) {
  const mine = compactDay && isAdminRole && staffId ? services.filter((s) => isMine(s, staffId)) : [];
  const offered = mine.length > 0 && mine.length < services.length;
  const narrowed = offered && scope === 'mine';
  return { offered, services: narrowed ? mine : services, onlyTechId: narrowed ? staffId : null };
}

export default function StopScope({ offered, scope, onChange }) {
  if (!offered) return null;
  return (
    <div role="group" aria-label="Whose stops" className="mb-3 flex gap-1.5">
      {SCOPES.map(({ id, label }) => (
        <button key={id} type="button" aria-pressed={scope === id} onClick={() => onChange(id)}
          className={cn('inline-flex min-h-12 flex-1 items-center justify-center rounded-sm border-hairline border-solid px-2 text-14 font-medium u-focus-ring',
            scope === id ? 'waves-pill-selected' : 'waves-seg-btn')}>
          {label}
        </button>
      ))}
    </div>
  );
}
