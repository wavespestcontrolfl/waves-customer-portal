// client/src/lib/diagnose-waiting.js
//
// Photos Diagnose could not send for want of a signal wait on the phone, for the login that took them, until they are read (owner
// 2026-12-27). They sit in the phone's own photo queue, under a name no visit's arrival photos have.
import { getAdminUser } from './adminAuth';
import { clearGuidedPhotoQueue, loadGuidedPhotoState, saveGuidedPhoto } from './photo-local-queue';

/** Whose photos they are: taken before the read is sent, since the login can change while it is on its way. */
export const photoOwner = () => ({ operatorId: getAdminUser()?.id });
const keyOf = ({ visitId, line }) => `diagnose:${visitId || `off:${line || 'any'}`}`;

/** Keeps the photos of one read. False when the phone would not store every one of them. */
export async function keepPhotos(place, photos, owner) {
  const key = keyOf(place);
  try {
    await clearGuidedPhotoQueue(key);
    for (const { id, file, data, mediaType } of photos) await saveGuidedPhoto(key, { id, file, data, mediaType }, owner);
    return true;
  } catch {
    await clearGuidedPhotoQueue(key); // never some of them: a read is of all its photos
    return false;
  }
}

/** The photos waiting here for this login, as Diagnose holds them. */
export async function waitingPhotos(place) {
  const { photos } = await loadGuidedPhotoState(keyOf(place), photoOwner());
  return photos.map(({ id, file, data, mediaType }) => ({ id, file, data, mediaType, previewUrl: `data:${mediaType};base64,${data}` }));
}

export const dropWaiting = (place) => clearGuidedPhotoQueue(keyOf(place));
