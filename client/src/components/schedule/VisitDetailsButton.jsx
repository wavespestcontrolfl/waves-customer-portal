import React, { createContext, useContext } from 'react';
import { ClipboardList } from 'lucide-react';

// Shared by the nested day, week and month grids. Only the office board
// supplies this action. A name and a visit are separate click targets.
export const VisitDetailsContext = createContext({});

export default function VisitDetailsButton({ service, hidden = false }) {
  const { isAdminRole, date, onOpen } = useContext(VisitDetailsContext);
  if (!isAdminRole || hidden || !service.id) return null;
  const label = `Appointment details for ${service.customerName || 'this visit'}`;
  return (
    <button
      type="button" title={label} aria-label={label}
      className="inline-flex shrink-0 items-center justify-center rounded-sm p-1 text-inherit u-focus-ring hover:bg-black/10"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onOpen({ id: service.id, scheduledDate: String(service.scheduledDate || date).slice(0, 10) });
      }}
    >
      <ClipboardList size={16} aria-hidden />
    </button>
  );
}
