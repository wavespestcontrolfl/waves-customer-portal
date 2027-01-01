// admin-ui-standard: v1
import { inputStyles } from '../../ui';
import { formatETDate } from '../../../lib/timezone';
import OnSiteContactFields, { savedServiceContactsOf } from '../OnSiteContactFields';
import { ScheduleAppointmentNoteField } from '../ScheduleAppointmentNoteField';
import { InvoiceOnCompletion } from '../VisitEditChoices';
import { BillToFields } from './BillToFields';
import { EditSection } from './EditSection';

/** `children`: what stands at the end of the section. */
export function NotesSection({
  service, customer, saving, notes, onNotes, onSiteContact, setOnSiteContact, createInvoice, setCreateInvoice, billTo, children,
}) {
  return (
    <EditSection section="notes" title="Notes" className="order-4">
      <ScheduleAppointmentNoteField
        aria-label="Appointment notes" rows={5} value={notes} service={service} disabled={saving} onChange={onNotes}
        className={inputStyles({ density: 'comfortable', className: 'resize-y' })} hintClassName="mt-1 text-14 text-ink-secondary"
      />
      <div className="[&>*]:!mb-0">
        <OnSiteContactFields
          value={onSiteContact} onChange={setOnSiteContact} savedContacts={savedServiceContactsOf(customer)}
          autoTextsEnabled={Boolean(service.onsiteContactAutoTextsEnabled)} mode="edit" disabled={saving} idPrefix="edit-appt-onsite"
        />
      </div>
      <div><InvoiceOnCompletion on={createInvoice} onChange={setCreateInvoice} /></div>
      <BillToFields accountPayerId={customer.payerId} visitPayer={service.billedToPayer} {...billTo} />
      {service.createdAt && (
        <p className="m-0 text-14 text-ink-secondary">Booked {formatETDate(service.createdAt, { month: 'short', day: 'numeric', year: 'numeric' })}</p>
      )}
      {children}
    </EditSection>
  );
}
