// client/src/pages/tech/treeShrubSheetService.js
//
// The `service` prop the tree and shrub Complete service sheet (FastCompleteTreeShrubSheet) is opened with, built from a schedule row.
import { wrapUpSheetFields } from '../../lib/completion-billing-facts';
import { accessSheetFields } from '../../lib/schedule-access';
import { serviceWindowLabel } from './routeStops';
import { shortAddress } from './visitBrief';

export function treeShrubSheetService(row) {
  return {
    id: row.id,
    customerName: row.customer_name || row.customerName,
    serviceType: row.service_type || row.serviceType,
    address: shortAddress(row.address) || row.address || '',
    timeLabel: serviceWindowLabel(row) || '',
    // The Wrap-up: the customer for the next visit, the Time on-site clock, and the billing keys.
    ...wrapUpSheetFields(row),
    // The stop's gate and access codes for the sheet header.
    ...accessSheetFields(row),
    // The visit the user opened, checked against the live context
    routedCustomerId: row.customerId || row.customer_id || null,
    routedScheduledDate: row.scheduledDate || row.scheduled_date || null,
    routedPropertyId: 'propertyId' in row ? row.propertyId : undefined,
    routedAddress: typeof row.address === 'string' ? row.address : null,
    completionInvoiceAlreadySent: !!row.completionInvoiceAlreadySent,
  };
}
