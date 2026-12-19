// The Google Maps directions link behind every Directions / address tap on a
// visit (tech field screens, the Fast Complete sheets, the schedule's day
// card and the mobile dispatch list), so they can never drift apart.
//
// Google Maps picks a gated community's entrance from the house address and
// often sends a visitor to a resident-only gate. When a community has a
// verified visitor entrance (`gateGuidance.entryGate`), `gateFirstDirectionsHref`
// routes straight to the gate coordinates with NO waypoint stop so CarPlay /
// Google Maps drives cleanly to the visitor lane. Legacy `gateWaypoint`
// remains supported via `directionsHref`.
const BASE = 'https://www.google.com/maps/dir/?api=1';

function coordinate(value, limit) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

function nonZeroGatePair(gate) {
  const lat = coordinate(gate?.lat, 90);
  const lng = coordinate(gate?.lng, 180);
  if (lat === null || lng === null) return null;
  if (Math.round(lat * 1e6) === 0 && Math.round(lng * 1e6) === 0) return null;
  return { lat, lng };
}

export function directionsHref(address, gateWaypoint = null) {
  const lat = coordinate(gateWaypoint?.lat, 90);
  const lng = coordinate(gateWaypoint?.lng, 180);
  const waypoint = lat !== null && lng !== null ? `&waypoints=${encodeURIComponent(`${lat},${lng}`)}` : '';
  return `${BASE}&destination=${encodeURIComponent(address || '')}${waypoint}&travelmode=driving`;
}

export function plainAddressDirectionsHref(address) {
  return directionsHref(address, null);
}

export function gateFirstDirectionsHref(gate) {
  const pair = nonZeroGatePair(gate);
  if (!pair) return null;
  return `${BASE}&destination=${encodeURIComponent(`${pair.lat},${pair.lng}`)}&travelmode=driving`;
}

export function stopDirectionsHref(service, { sameCommunity = false } = {}) {
  if (sameCommunity) return plainAddressDirectionsHref(service?.address);
  return gateFirstDirectionsHref(service?.gateGuidance?.entryGate)
    || directionsHref(service?.address, service?.gateWaypoint);
}
