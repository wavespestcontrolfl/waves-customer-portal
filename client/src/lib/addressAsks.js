// The "check this address" box (components/schedule/AddressAskBox.jsx). The
// server decides what, if anything, is wrong with the selected address
// (server/services/address-ask-notice.js); the screens only show its answer.

/** The /admin/triage question. serviceAddress: the text on the screen; propertyId: a saved home; visitId: a booked visit. */
export function addressAskQuery({ customerId, propertyId, serviceAddress, visitId }) {
  // active = open OR in_progress: a card the office already claimed is still owed.
  const params = new URLSearchParams({ address_confirmation: 'true', status: 'active', customer_id: customerId });
  if (propertyId) params.set('property_id', propertyId);
  if (serviceAddress !== undefined) params.set('service_address', serviceAddress || '');
  if (visitId) params.set('service_id', visitId);
  return params.toString();
}

/** "12 Oak St Apt 4, Bradenton, FL 34205": the shape both screens show. */
export function formatPickedAddress({ line1, line2, city, zip }) {
  return [[line1, line2].filter(Boolean).join(' '), city, ['FL', zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
}
