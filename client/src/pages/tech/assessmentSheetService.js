// client/src/pages/tech/assessmentSheetService.js
//
// The `service` prop the Waves Assessment's Complete service sheet (FastCompleteAssessmentSheet) is opened with, built from a schedule row.
import { accessSheetFields } from '../../lib/schedule-access';
import { serviceWindowLabel } from './routeStops';
import { shortAddress } from './visitBrief';

export function assessmentSheetService(row) {
  return {
    // `recoveryOnly`: a saved closeout whose visit is not on this day can be sent again or dropped, never started over.
    id: row.id, recoveryOnly: row.fastCompletionRecoveryOnly === true,
    customerName: row.customer_name || row.customerName,
    serviceType: row.service_type || row.serviceType,
    address: shortAddress(row.address) || row.address || '',
    // The whole address, for the "Create estimate" prefill (the line above is display only).
    fullAddress: row.address || '',
    // Call and Text in the contact row, and the same prefill.
    customerPhone: row.customerPhone || '',
    // The stop's gate and access codes for the sheet header.
    ...accessSheetFields(row),
    timeLabel: serviceWindowLabel(row) || '',
    // The visit the user opened. The sheet sends it with the completion
    // for the server to check against the live visit.
    routedCustomerId: row.customerId || row.customer_id || null,
    routedScheduledDate: row.scheduledDate || row.scheduled_date || null,
    routedPropertyId: 'propertyId' in row ? row.propertyId : undefined,
    routedServiceType: row.serviceTypeRaw || null,
    // What decides whether the sheet shows the inspection credit.
    completionProfile: row.completionProfile || null,
    inspectionCreditAvailable: row.inspectionCreditAvailable === true,
  };
}
