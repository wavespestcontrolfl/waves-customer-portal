// Photos that a glasses button press saved on the phone (app 1.12): each one goes
// to its own visit. A photo joins a visit only while that visit is open, so nobody
// finds a photo on a customer's report that he has not seen. The rest stay on the
// phone, and the visit's photo window shows them.
import { getAdminAuthToken } from './adminAuth';
import { getServicePhotos, postServicePhoto } from './service-photo-recovery';
import {
  base64ToBlob, deleteGlassesQueueItem, isGlassesBridgeAvailable, listGlassesQueue, markGlassesQueueItem, readGlassesQueueItem,
} from '../native/wavesAdminGlasses';

export const STOP_PHOTOS_EVENT = 'waves:stop-photos';
export const MAX_VISIT_PHOTOS = 10;
const KIND = 'service_photo';

export function onStopPhotosChanged(serviceId, listener) {
  const handler = (event) => { if (String(event.detail?.serviceId) === String(serviceId)) listener(); };
  window.addEventListener(STOP_PHOTOS_EVENT, handler);
  return () => window.removeEventListener(STOP_PHOTOS_EVENT, handler);
}

async function queuedStopPhotos() {
  if (!isGlassesBridgeAvailable()) return [];
  const answer = await listGlassesQueue();
  const items = answer?.status === 'ok' && Array.isArray(answer.items) ? answer.items : [];
  return items.filter((item) => item.kind === KIND && item.stopId);
}

// The server already has a verified photo: it only has to leave the phone.
async function waitingStopPhotos() {
  const waiting = [];
  for (const item of await queuedStopPhotos()) {
    if (item.status === 'verified') await deleteGlassesQueueItem(item.id);
    else waiting.push(item);
  }
  return waiting;
}

export async function removeStopPhoto(item) {
  await markGlassesQueueItem(item.id, 'verified');
  await deleteGlassesQueueItem(item.id);
}

const fileStem = (item) => `glasses-${item.id}.`;

/** True when this saved photo draft holds exactly this glasses photo. */
export const isDraftOfStopPhoto = (draft, item) => Boolean(draft?.fileName?.startsWith(fileStem(item)));

export async function readStopPhotoFile(item) {
  const answer = await readGlassesQueueItem(item.id);
  const blob = answer?.status === 'ok' ? base64ToBlob(answer.dataBase64, 'image/jpeg') : null;
  if (!blob) return null;
  return new File([blob], `${fileStem(item)}jpg`, { type: 'image/jpeg', lastModified: Date.parse(item.createdAtISO) || Date.now() });
}

async function uploadStopPhoto(item, visit, token) {
  try {
    const file = await readStopPhotoFile(item);
    if (!file) throw new Error('The photo could not be read from the phone');
    // The server refuses this photo if the visit was completed meanwhile, and
    // stores the same bytes once if an earlier answer got lost.
    await postServicePhoto({
      file, photoType: 'progress', caption: '', capturedAt: item.createdAtISO, expectedVisit: visit, openVisitOnly: true,
    }, item.stopId, token);
  } catch (error) {
    await markGlassesQueueItem(item.id, 'failed', error.message || 'Upload failed');
    return false;
  }
  await removeStopPhoto(item);
  window.dispatchEvent(new CustomEvent(STOP_PHOTOS_EVENT, { detail: { serviceId: item.stopId } }));
  return true;
}

/** Puts photos on an open visit, as many as it has room for: [{ file, caption, capturedAt }]. Resolves to how many it could not. */
export async function saveVisitPhotos(serviceId, photos) {
  if (!photos.length) return 0;
  const token = getAdminAuthToken();
  let saved = 0;
  try {
    const { visit, photos: held = [] } = await getServicePhotos(serviceId, token);
    for (const { file, caption, capturedAt } of photos.slice(0, Math.max(0, MAX_VISIT_PHOTOS - held.length))) {
      await postServicePhoto({ file, photoType: 'progress', caption: caption || '', capturedAt, expectedVisit: visit, openVisitOnly: true }, serviceId, token);
      saved += 1;
    }
  } catch { /* the rest are counted as not saved */ }
  if (saved) window.dispatchEvent(new CustomEvent(STOP_PHOTOS_EVENT, { detail: { serviceId } }));
  return photos.length - saved;
}

async function uploadForStop(stopId, items, token) {
  let current;
  try { current = await getServicePhotos(stopId, token); } catch { return; }
  // `staged` is true only while the visit has no completion record.
  if (current.staged !== true || current.visit?.status === 'completed') return;
  let room = Math.max(0, MAX_VISIT_PHOTOS - (current.photos || []).length);
  // A failed photo stays on the phone, takes no room and does not hold the ones behind it.
  for (const item of items) {
    if (room === 0) return;
    if (await uploadStopPhoto(item, current.visit, token)) room -= 1;
  }
}

async function uploadAll() {
  const token = getAdminAuthToken();
  if (!token) return;
  const byStop = new Map();
  for (const item of await waitingStopPhotos()) byStop.set(item.stopId, [...(byStop.get(item.stopId) || []), item]);
  for (const [stopId, items] of byStop) await uploadForStop(stopId, items, token);
}

let running = null;
let again = false;
// One run at a time. A photo taken during a run gets one more run. Resolves to
// the photos that are still on the phone; it never rejects.
export function uploadStopPhotos() {
  again = true;
  if (!running) {
    running = (async () => {
      try {
        while (again) { again = false; await uploadAll(); }
        return await waitingStopPhotos();
      } catch { return []; }
    })().finally(() => { running = null; });
  }
  return running;
}
