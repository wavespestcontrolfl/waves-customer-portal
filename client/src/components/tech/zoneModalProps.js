import { detectServiceCategory } from '../../lib/service-colors';

// What the treatment-zone screen needs to know about a visit.
export function zoneModalProps(service) {
  // Shared category detection (mirrors server service-normalizer): a bare lawn|turf regex missed lawn jobs like Weed Control
  // and Dethatching (codex P1 #3038 r3).
  const category = detectServiceCategory(service.service_type || service.serviceType);
  return {
    serviceId: service.id,
    // The property the schedule row was loaded at: a save that lands after the office moved the visit is refused (Codex #5538).
    expectedPropertyId: 'propertyId' in service ? (service.propertyId ?? null) : undefined,
    customerName: service.customer_name || service.customerName || 'Customer',
    address: service.address || '',
    lat: service.lat,
    lng: service.lng,
    // Mosquito uses the outline workflow in YARD mode: the traced boundary is turf + landscape beds, saved as captureMode 'yard'
    // (owner 2026-08-11). The feed's captionKey wins when present (codex P2 on #3354): a mosquito ADD-ON rescuing an ineligible
    // primary carries 'yardCoverage', which the primary's name cannot reveal.
    lawnMode: service.traceVariant ? service.traceVariant === 'outline' : ['lawn', 'mosquito'].includes(category),
    yardMode: service.traceCaptionKey ? service.traceCaptionKey === 'yardCoverage' : category === 'mosquito',
  };
}
