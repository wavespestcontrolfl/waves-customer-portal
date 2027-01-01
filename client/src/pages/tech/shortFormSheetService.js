// client/src/pages/tech/shortFormSheetService.js
//
// The `service` prop the lawn re-service sheet and the short forms (termite, trapping, mosquito) are opened with, built from a schedule row.
import { wrapUpSheetFields } from '../../lib/completion-billing-facts';
import { offersInspectionCredit } from '../../lib/pest-fast-complete';
import { accessSheetFields } from '../../lib/schedule-access';
import { serviceWindowLabel } from './routeStops';
import { shortAddress } from './visitBrief';

// What the lawn re-service, termite, trapping and mosquito sheets read from the schedule row: its labels, and
// the visit the user opened, checked against the live context.
export function onSiteAtOf(row) {
  return [row?.onSiteAt, row?.arrivedAt, row?.arrived_at, row?.actualStartTime, row?.actual_start_time, row?.checkInTime, row?.check_in_time].find(Boolean) || null;
}

export function shortFormSheetService(row) {
  return {
    // What the Wrap-up reads: billing facts, the customer, the check-in time.
    ...wrapUpSheetFields(row),
    // The stop's gate and access codes for the sheet header.
    ...accessSheetFields(row),
    id: row.id,
    customerName: row.customer_name || row.customerName,
    serviceType: row.service_type || row.serviceType,
    address: shortAddress(row.address) || row.address || '',
    timeLabel: serviceWindowLabel(row) || '',
    onSiteAt: onSiteAtOf(row),
    routedCustomerId: row.customerId || row.customer_id || null,
    routedScheduledDate: row.scheduledDate || row.scheduled_date || null,
    routedPropertyId: 'propertyId' in row ? row.propertyId : undefined,
    routedAddress: typeof row.address === 'string' ? row.address : null,
    // Already invoiced from the payment flow: the sheet posts the full form's
    // invoiceAlreadySent (lib/completion-invoice-fields.js).
    completionInvoiceAlreadySent: !!row.completionInvoiceAlreadySent,
    // GATE_RESERVICE_ASKS rides the same row: only an exact true shows 'They told us' on the sheet.
    reserviceAsksEnabled: row.reserviceAsksEnabled === true,
    inspectionCredit: offersInspectionCredit(row),
  };
}
