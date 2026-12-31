'use strict';

// The saved property a portal service request was filed under: POST /requests
// stores it in `metadata.property`, and two otherwise identical tickets may
// name two different homes. Shared by the admin request list and the
// Communications Portal tab so staff can tell those tickets apart. Never
// returns the raw metadata.
function parsedMetadata(metadata) {
  if (typeof metadata !== 'string') return metadata;
  try { return JSON.parse(metadata); } catch { return null; }
}

function requestProperty(metadata) {
  const p = parsedMetadata(metadata)?.property;
  if (!p || typeof p !== 'object') return null;
  return {
    id: p.id != null ? String(p.id) : null,
    isPrimary: p.isPrimary === true,
    label: p.label || null,
    address: p.address || null,
  };
}

// Its id alone. A reschedule request keeps only the id, as `metadata.propertyId`.
function requestPropertyId(metadata) {
  return requestProperty(metadata)?.id || parsedMetadata(metadata)?.propertyId || null;
}

module.exports = { requestProperty, requestPropertyId };
