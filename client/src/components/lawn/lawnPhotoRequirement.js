// client/src/components/lawn/lawnPhotoRequirement.js
//
// Owner ruling 2026-12-18: Lawn Care Complete Service requires 2 turf photos
// (Front + Close-up), with Problem spot kept optional. A one-time lawn service
// asks for none (owner 2026-12-24): `photosOptional`.

export const LAWN_QUICK_SLOTS = [
  { key: 'front', keys: ['front'], label: 'Front', required: true, instruction: 'Whole front lawn from the mailbox or driveway.' },
  { key: 'close_up', keys: ['close_up', 'canopy', 'blade_crown'], label: 'Close-up', required: true, instruction: '12-inch close-up of grass blades, weeds, or spots.' },
  { key: 'trouble', keys: ['trouble'], label: 'Problem spot', required: false, instruction: 'Only when something looks wrong.' },
];

const OPTIONAL_LAWN_SLOTS = LAWN_QUICK_SLOTS.map((slot) => ({ ...slot, required: false }));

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
  if (missingSlots.length >= 2) return 'Add Front & Close-up photos';
  return `Add ${missingSlots[0].label} photo`;
}

// A re-service shares the one-time findings form and keeps its own rule.
export const lawnPhotosOptional = (profile) => profile?.findingsType === 'one_time_lawn_treatment' && profile.serviceKey !== 'lawn_re_service';

export function lawnPhotoReadiness(photos = [], { compact = false, hasResult = false, photosOptional = false } = {}) {
  const slotsNeeded = compact && !photosOptional;
  const missing = slotsNeeded && !hasResult ? missingRequiredLawnSlots(photos) : [];
  return {
    photosReady: slotsNeeded ? missing.length === 0 : (Array.isArray(photos) && photos.length > 0),
    missingPhotoLabel: missingLawnPhotosLabel(missing),
    slots: photosOptional ? OPTIONAL_LAWN_SLOTS : LAWN_QUICK_SLOTS,
  };
}

// When a tech uses the generic "Add turf photos" button without tapping a slot,
// assign the first open required slot (Front -> Close-up -> Problem spot) so
// picking two photos at once satisfies the 2-photo rule without extra dropdown taps.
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
