// Notes spoken into the glasses (app 1.14) wait on the phone with their visit's id. Each one goes into that home's note
// like "Speak note" does: under the note, against the note this page has just read. What cannot be saved stays on the phone.
import { adminFetch } from '../utils/admin-fetch';
import { getAdminAuthToken } from './adminAuth';
import { HOME_NOTE_MAX, HOME_NOTE_SAVED_EVENT, underNote, visitNotePath } from './home-note';
import { deleteGlassesQueueItem, listGlassesQueue, markGlassesQueueItem, readGlassesQueueItem } from '../native/wavesAdminGlasses';

const KIND = 'house_note';
const TRIES = 3;

async function queuedNotes() {
  const answer = await listGlassesQueue();
  const items = answer?.status === 'ok' && Array.isArray(answer.items) ? answer.items : [];
  return items.filter((item) => item.kind === KIND && item.stopId);
}

async function readWords(item) {
  const answer = await readGlassesQueueItem(item.id);
  const bytes = Uint8Array.from(atob(answer?.dataBase64 || ''), (char) => char.charCodeAt(0));
  const words = new TextDecoder().decode(bytes).trim();
  if (!words) throw new Error('The note could not be read from the phone.');
  return words;
}

const put = (stopId, body, note, customerId) => adminFetch(visitNotePath(stopId), {
  method: 'PUT',
  body: JSON.stringify({ body, expectedNoteId: note?.id || null, expectedRevision: note?.revision || 0, expectedCustomerId: customerId }),
});
const changedMeanwhile = (err) => err?.status === 409 && (err.details || {}).code === 'note_changed';

// Resolves to what Undo needs: the note as it is now, and the text without these words.
async function addToHomeNote(stopId, words) {
  for (let attempt = 1; ; attempt += 1) {
    const { note, customerId, editable } = await adminFetch(visitNotePath(stopId));
    if (editable === false) throw Object.assign(new Error('read only'), { status: 403 });
    const before = note?.body || '';
    const lines = before.split('\n');
    // An earlier save whose answer got lost: the words are in the note already.
    if (lines.includes(words)) {
      lines.splice(lines.lastIndexOf(words), 1);
      return { note, customerId, before: lines.join('\n') };
    }
    const body = underNote(before, words);
    if (body.length > HOME_NOTE_MAX) throw Object.assign(new Error('full'), { full: true });
    try {
      const saved = await put(stopId, body, note, customerId);
      if (!saved?.note) throw new Error('Could not confirm the save.');
      return { note: saved.note, customerId, before };
    } catch (err) {
      if (!changedMeanwhile(err) || attempt === TRIES) throw err;
    }
  }
}

function whyNot(err) {
  if (err.full) return `This home's note is full (${HOME_NOTE_MAX} characters). Open the visit and shorten it, then try again.`;
  if (err.status === 403) return 'You can no longer change this home\'s note. Send the words to the office.';
  if (err.status === 404 || err.status === 422) return 'This visit is gone, so there is no home to put the note with.';
  return 'Not saved yet. Waves tries again when you open the app with a signal.';
}

const announce = (stopId) => window.dispatchEvent(new CustomEvent(HOME_NOTE_SAVED_EVENT, { detail: { serviceId: stopId } }));

async function saveOne(item) {
  const shown = { id: item.id, stopId: item.stopId, home: item.note || '', words: '' };
  try {
    shown.words = await readWords(item);
    const undo = await addToHomeNote(item.stopId, shown.words);
    await markGlassesQueueItem(item.id, 'verified');
    await deleteGlassesQueueItem(item.id);
    announce(item.stopId);
    return { ...shown, saved: true, undo };
  } catch (err) {
    await markGlassesQueueItem(item.id, 'failed', 'Not saved');
    return { ...shown, saved: false, reason: whyNot(err) };
  }
}

async function saveAll() {
  if (!getAdminAuthToken()) return [];
  const results = [];
  for (const item of await queuedNotes()) {
    // The server has it already: it only has to leave the phone.
    if (item.status === 'verified') await deleteGlassesQueueItem(item.id);
    else results.push(await saveOne(item));
  }
  return results;
}

let running = null;
/** Saves every note on the phone, one run at a time: [{ id, stopId, home, words, saved, reason, undo }]. Never rejects. */
export function saveHouseNotes() {
  running = (running || Promise.resolve()).then(saveAll).catch(() => []);
  return running;
}

/** Takes the words out again, unless somebody changed the note since. */
export async function undoHouseNote({ stopId, undo }) {
  await put(stopId, undo.before, undo.note, undo.customerId);
  announce(stopId);
}

export const deleteHouseNote = ({ id }) => deleteGlassesQueueItem(id);
