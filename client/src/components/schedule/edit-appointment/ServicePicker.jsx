// admin-ui-standard: v1
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '../../ui';

const CATEGORY_LABELS = {
  recurring: 'Recurring Services',
  one_time: 'One-Time Treatments',
  assessment: 'Assessments',
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  mosquito: 'Mosquito',
  termite: 'Termite',
  rodent: 'Rodent',
  tree_shrub: 'Tree & Shrub',
  inspection: 'Inspections',
  specialty: 'Specialty',
  other: 'Other',
};
const ROW = 'w-full min-w-0 text-left text-zinc-900 [overflow-wrap:anywhere]';
const normLabel = (value) => String(value || '').trim().toLowerCase();

// A retired-for-sale service stays listed only on the line already on it: the server refuses a switch to one.
// A legacy row has no stored key, so it is matched by its label, the way the server finds its holder.
function offeredServices(group, storedKey, storedLabel) {
  const own = (svc) => (storedKey
    ? svc.serviceKey === storedKey
    : Boolean(normLabel(storedLabel)) && [svc.name, svc.shortName].some((name) => normLabel(name) === normLabel(storedLabel)));
  return group.items.filter((svc) => !svc.retiredForSale || own(svc));
}

function pickService(svc, group, onField) {
  onField('serviceType', svc.name);
  const minutes = svc.duration || svc.default_duration_minutes;
  if (minutes) onField('estimatedDuration', minutes);
  // A fallback item (catalog unavailable) has no id: null lets the server find it by name, and the replaced
  // line's key and percent exclusion never linger.
  onField('serviceId', svc.id || null);
  onField('excludedFromPercentDiscount', svc.excludedFromPercentDiscount === null ? null : svc.excludedFromPercentDiscount === true);
  onField('serviceKey', svc.serviceKey || null);
  // A category-scoped discount compares this; a fallback item takes its group's.
  onField('serviceCategory', svc.serviceCategory || group.category || null);
}

export function ServicePicker({ groups, storedKey, storedLabel, openCategory, onOpenCategory, onField, onPicked, disabled }) {
  return (
    <div className="max-h-[260px] divide-y divide-zinc-200 overflow-y-auto border-y border-hairline border-zinc-200">
      {groups.map((group) => {
        const items = offeredServices(group, storedKey, storedLabel);
        if (!items.length) return null;
        const open = openCategory === group.category;
        const Chevron = open ? ChevronDown : ChevronRight;
        return (
          <div key={group.category}>
            <Button variant="ghost" aria-expanded={open} disabled={disabled} className={`${ROW} !justify-between`}
              onClick={() => onOpenCategory(open ? null : group.category)}>
              <span>{CATEGORY_LABELS[group.category] || group.category} <span className="text-ink-secondary">({items.length})</span></span>
              <Chevron size={16} aria-hidden="true" className="shrink-0" />
            </Button>
            {open && items.map((svc, i) => (
              <Button key={i} variant="ghost" disabled={disabled} className={`${ROW} !justify-start !pl-8`}
                onClick={() => { pickService(svc, group, onField); onPicked(); }}>
                {svc.name}
              </Button>
            ))}
          </div>
        );
      })}
    </div>
  );
}
