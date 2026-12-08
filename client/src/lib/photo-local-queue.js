// On-phone photo queue for guided arrival capture (owner 2026-12-08 "okdo your picks").
// Saves captured photos immediately on-device so 1-bar LTE never blocks stop completion.
// Binds queued entries to (customerId, propertyId, operatorId) so reassigned visits never restore stale photos.
const PREFIX = 'waves_guided_photos_v1:';
const MAX_PHOTOS = 5;

function storageKey(serviceId) {
  return `${PREFIX}${String(serviceId || '').trim()}`;
}

function normalizeIdentity(id) {
  if (!id || typeof id !== 'object') return null;
  return {
    customerId: String(id.customerId || '').trim(),
    propertyId: String(id.propertyId || '').trim(),
    operatorId: String(id.operatorId || '').trim(),
  };
}

function identityMatches(stored, expected) {
  const exp = normalizeIdentity(expected);
  if (!exp) return true;
  const cur = normalizeIdentity(stored);
  if (!cur) return false;
  return cur.customerId === exp.customerId && cur.propertyId === exp.propertyId && cur.operatorId === exp.operatorId;
}

function safeRead(key) {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : { photos: [], skips: {}, identity: null };
  } catch {
    return { photos: [], skips: {}, identity: null };
  }
}

function safeWrite(key, state) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(key, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function loadGuidedPhotoState(serviceId, expectedIdentity = null) {
  if (!serviceId) return { photos: [], skips: {}, identity: null };
  const s = safeRead(storageKey(serviceId));
  if (!identityMatches(s.identity, expectedIdentity)) return { photos: [], skips: {}, identity: normalizeIdentity(expectedIdentity) };
  return {
    photos: Array.isArray(s.photos) ? s.photos : [],
    skips: s.skips && typeof s.skips === 'object' ? s.skips : {},
    identity: normalizeIdentity(s.identity),
  };
}

export function saveGuidedPhoto(serviceId, entry, visitIdentity = null) {
  const identity = normalizeIdentity(visitIdentity);
  const state = loadGuidedPhotoState(serviceId, identity);
  const others = state.photos.filter((p) => p.id !== entry.id && (!entry.slot || p.slot !== entry.slot));
  if (others.length >= MAX_PHOTOS) {
    throw new Error('Maximum 5 arrival photos reached. Remove one before adding another.');
  }
  const nextPhotos = [...others, { ...entry, status: 'saved_local' }];
  const nextSkips = { ...state.skips };
  if (entry.slot) delete nextSkips[entry.slot];
  const next = { photos: nextPhotos, skips: nextSkips, identity: identity || state.identity };
  if (!safeWrite(storageKey(serviceId), next)) {
    throw new Error('Could not save photo on phone (storage full). Clear old photos and try again.');
  }
  return next;
}

export function removeGuidedPhoto(serviceId, photoId, visitIdentity = null) {
  const state = loadGuidedPhotoState(serviceId, visitIdentity);
  const next = { ...state, photos: state.photos.filter((p) => p.id !== photoId) };
  safeWrite(storageKey(serviceId), next);
  return next;
}

export function removeGuidedSlot(serviceId, slot, visitIdentity = null) {
  if (!serviceId || !slot) return loadGuidedPhotoState(serviceId, visitIdentity);
  const state = loadGuidedPhotoState(serviceId, visitIdentity);
  const next = { ...state, photos: state.photos.filter((p) => p.slot !== slot) };
  safeWrite(storageKey(serviceId), next);
  return next;
}

export function recordGuidedSkip(serviceId, slot, reason, visitIdentity = null) {
  const identity = normalizeIdentity(visitIdentity);
  const state = loadGuidedPhotoState(serviceId, identity);
  const next = { ...state, skips: { ...state.skips, [slot]: reason }, identity: identity || state.identity };
  safeWrite(storageKey(serviceId), next);
  return next;
}

export function clearGuidedPhotoQueue(serviceId) {
  if (!serviceId) return;
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(storageKey(serviceId));
  } catch { /* ignore storage errors on cleanup */ }
}

export async function flushGuidedPhotoQueue(serviceId, uploadFn, visitIdentity = null) {
  const state = loadGuidedPhotoState(serviceId, visitIdentity);
  const updated = [];
  for (const photo of state.photos) {
    if (photo.status === 'uploaded') { updated.push(photo); continue; }
    try {
      await uploadFn(photo);
      updated.push({ ...photo, status: 'uploaded' });
    } catch {
      updated.push(photo);
    }
  }
  const next = { ...state, photos: updated };
  safeWrite(storageKey(serviceId), next);
  return next;
}
