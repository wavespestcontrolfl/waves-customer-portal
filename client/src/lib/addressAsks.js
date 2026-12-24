// The "check this address" box on New Appointment and the estimate screen. The
// server decides what, if anything, is wrong with the selected address
// (server/services/address-ask-notice.js); both screens only show its answer.

/** The /admin/triage question. serviceAddress: the text on the screen; propertyId: a saved home. */
export function addressAskQuery({ customerId, propertyId, serviceAddress }) {
  // active = open OR in_progress: a card the office already claimed is still owed.
  const params = new URLSearchParams({ address_confirmation: 'true', status: 'active', customer_id: customerId });
  if (propertyId) params.set('property_id', propertyId);
  if (serviceAddress !== undefined) params.set('service_address', serviceAddress || '');
  return params.toString();
}

export const ADDRESS_ASK_FOOTER = 'Check the address with the customer before a tech goes out. Details are in the Triage Inbox.';
