// client/src/components/lawn/lawnPhotoRequirement.js
//
// Lawn Care Complete Service requires the Front photo; Close-up and Problem spot are
// optional (owner 2026-12-24, replacing the two-photo rule of 2026-12-18).

export const LAWN_QUICK_SLOTS = [
  { key: 'front', keys: ['front'], label: 'Front', required: true, instruction: 'Required: whole front lawn from the mailbox or driveway.' },
  { key: 'close_up', keys: ['close_up', 'canopy', 'blade_crown'], label: 'Close-up', required: false, instruction: 'Optional: 12-inch close-up of grass blades, weeds, or spots.' },
  { key: 'trouble', keys: ['trouble'], label: 'Problem spot', required: false, instruction: 'Optional: only when something looks wrong.' },
];

export const REQUIRED_LAWN_SLOTS = LAWN_QUICK_SLOTS.filter((slot) => slot.required);

export function slotSatisfied(photos, slot) {
  const keys = slot.keys || [slot.key];
  return (Array.isArray(photos) ? photos : []).some((photo) => keys.includes(photo?.zone));
}

export function missingRequiredLawnSlots(photos = []) {
  return REQUIRED_LAWN_SLOTS.filter((slot) => !slotSatisfied(photos, slot));
}

export function hasRequiredLawnPhotos(photos = []) {
  return missingRequiredLawnSlots(photos).length === 0;
}

export function missingLawnPhotosLabel(missingSlots = []) {
  if (!Array.isArray(missingSlots) || !missingSlots.length) return '';
  return `Add ${missingSlots[0].label} photo`;
}

export function lawnPhotoReadiness(photos = [], { compact = false, hasResult = false } = {}) {
  const missing = compact && !hasResult ? missingRequiredLawnSlots(photos) : [];
  return {
    photosReady: compact ? missing.length === 0 : (Array.isArray(photos) && photos.length > 0),
    missingPhotoLabel: missingLawnPhotosLabel(missing),
  };
}

// When a tech uses the generic "Add turf photos" button without tapping a slot,
// assign the first open slot (Front -> Close-up -> Problem spot), without extra dropdown taps.
export function assignMissingRequiredZones(existingPhotos = [], addedPhotos = [], explicitShot = null, enabled = true) {
  if (!enabled || explicitShot || !Array.isArray(addedPhotos) || !addedPhotos.length) return addedPhotos;
  const taken = new Set((existingPhotos || []).map((p) => p?.zone).filter(Boolean));
  const order = ['front', 'close_up', 'trouble'];
  return addedPhotos.map((photo) => {
    if (photo?.zone) { taken.add(photo.zone); return photo; }
    const nextZone = order.find((zone) => !taken.has(zone)) || null;
    if (nextZone) taken.add(nextZone);
    return nextZone ? { ...photo, zone: nextZone } : photo;
  });
}
