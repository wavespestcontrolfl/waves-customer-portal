// admin-ui-standard: v1
// For the office: how much of what is required at onboarding each active staff member has signed. Nothing shows while the gate
// is off, on a failed read, or when no document is required.
import { useState } from 'react';
import { formatETDate } from '../../lib/timezone';
import { OpenRow, RowCard } from '../protocols/SheetRows';
import useStaffRead from './useStaffRead';

const day = (value) => formatETDate(value, { month: 'short', day: 'numeric', year: 'numeric' });

export default function OnboardingStatus({ reload, className }) {
  const { data } = useStaffRead('/onboarding/team', reload);
  const [open, setOpen] = useState(null);
  const people = (data?.enabled === true ? data.technicians : []).filter(({ signed, outstanding }) => signed.length + outstanding.length > 0);
  if (!people.length) return null;
  return (
    <RowCard title="Signatures" className={className}>
      {people.map(({ technician_id: id, name, signed, outstanding }) => (
        <OpenRow key={id} name={name} note={`${signed.length} of ${signed.length + outstanding.length} signed`} expanded={open === id} onOpen={() => setOpen(open === id ? null : id)}>
          <ul className="m-0 list-none space-y-1 px-4 pb-3 text-14 text-ink-secondary">
            {outstanding.map((item) => <li key={item.document_id}>{item.title}: not signed{item.due_at ? `, due ${day(item.due_at)}` : ''}</li>)}
            {signed.map((item) => <li key={item.document_id}>{item.title}: signed {day(item.completed_at)}</li>)}
          </ul>
        </OpenRow>
      ))}
    </RowCard>
  );
}
