// Notes spoken into the glasses (app 1.14) wait on the phone with their visit's id. Each one goes into that home's note
// like "Speak note" does: under the note, against the note this page has just read. What cannot be saved stays on the phone.
import { adminFetch } from '../utils/admin-fetch';
import { getAdminAuthToken, getAdminUser } from './adminAuth';
import { HOME_NOTE_MAX, HOME_NOTE_SAVED_EVENT, underNote, visitNotePath } from './home-note';
import { deleteGlassesQueueItem, listGlassesQueue, markGlassesQueueItem, readGlassesQueueItem } from '../native/wavesAdminGlasses';

const KIND = 'house_note';
// "Scratch that" (app 1.15): the words of a note to take out again, with that note's id on the phone in `note`.
const SCRATCH = 'house_note_scratch';
const TRIES = 3;

// Did this phone put the words of a note in the home note? true / false, by the note's id; "scratch that" may come much later,
// and the same words can have been there before. Undefined when nobody knows any more.
const ADDED = 'waves:glasses-notes-added';
function addedHere() {
  try { return new Map(JSON.parse(localStorage.getItem(ADDED))); } catch { return new Map(); }
}
function rememberAdded(id, added) {
  const all = addedHere();
  all.delete(id);
  try { localStorage.setItem(ADDED, JSON.stringify([...all, [id, added]].slice(-50))); } catch { /* then it is not known */ }
}

const isMine = (item) => Boolean(item.takenBy) && item.takenBy === getAdminUser()?.id;
// Somebody else can sign in while a save waits for the server, and every request goes out under the sign-in of that moment.
function stillMine(item) {
  if (!isMine(item)) throw Object.assign(new Error('signed out'), { signedOut: true });
}

async function queuedNotes() {
  const answer = await listGlassesQueue();
  const items = answer?.status === 'ok' && Array.isArray(answer.items) ? answer.items : [];
  // A note somebody else took on this phone waits, unseen, until they are signed in again.
  return items.filter((item) => [KIND, SCRATCH].includes(item.kind) && item.stopId && isMine(item));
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

// Resolves to what Undo needs: the note as it is now, and the text before these words.
async function addToHomeNote(item, words) {
  const { stopId, customerId: takenFor } = item;
  for (let attempt = 1; ; attempt += 1) {
    const { note, customerId, editable } = await adminFetch(visitNotePath(stopId));
    if (customerId !== takenFor) throw Object.assign(new Error('other home'), { otherHome: true });
    if (editable === false) throw Object.assign(new Error('read only'), { status: 403 });
    const before = note?.body || '';
    // In the note already: an earlier save whose answer got lost, or somebody wrote the same. Nobody knows which, so no Undo.
    if (before.split('\n').includes(words)) {
      if (!addedHere().get(item.id)) rememberAdded(item.id, false);
      return null;
    }
    const body = underNote(before, words);
    if (body.length > HOME_NOTE_MAX) throw Object.assign(new Error('full'), { full: true });
    stillMine(item);
    rememberAdded(item.id, true); // before the request: its answer can get lost
    try {
      const saved = await put(stopId, body, note, customerId);
      if (!saved?.note) throw new Error('Could not confirm the save.');
      return { note: saved.note, customerId, before };
    } catch (err) {
      if (changedMeanwhile(err)) rememberAdded(item.id, false);
      if (!changedMeanwhile(err) || attempt === TRIES) throw err;
    }
  }
}

function whyNot(err) {
  if (err.full) return `This home's note is full (${HOME_NOTE_MAX} characters). Open the visit and shorten it, then try again.`;
  if (err.otherHome) return 'This visit now belongs to another customer. Open the right home and write the note there.';
  if (err.status === 403) return 'You can no longer change this home\'s note. Send the words to the office.';
  if (err.status === 404 || err.status === 422) return 'This visit is gone, so there is no home to put the note with.';
  return 'Not saved yet. Waves tries again when you open the app with a signal.';
}

const announce = (stopId) => window.dispatchEvent(new CustomEvent(HOME_NOTE_SAVED_EVENT, { detail: { serviceId: stopId } }));

async function saveOne(item) {
  const shown = { id: item.id, stopId: item.stopId, home: item.note || '', takenBy: item.takenBy, words: '' };
  try {
    shown.words = await readWords(item);
    stillMine(item);
    const undo = await addToHomeNote(item, shown.words);
    await markGlassesQueueItem(item.id, 'verified');
    await deleteGlassesQueueItem(item.id);
    announce(item.stopId);
    return { ...shown, saved: true, undo };
  } catch (err) {
    if (err.signedOut) return null;
    await markGlassesQueueItem(item.id, 'failed', 'Not saved');
    return { ...shown, saved: false, reason: whyNot(err) };
  }
}

// The last line with exactly these words. Nothing to do when it is not there: never saved, or taken out already.
async function takeOutOfHomeNote(item, words, added) {
  const { stopId, customerId: takenFor } = item;
  for (let attempt = 1; ; attempt += 1) {
    const { note, customerId, editable } = await adminFetch(visitNotePath(stopId));
    if (customerId !== takenFor) throw Object.assign(new Error('other home'), { otherHome: true });
    const lines = (note?.body || '').split('\n');
    const at = lines.lastIndexOf(words);
    if (at < 0) return;
    if (added === undefined) throw Object.assign(new Error('unsure'), { unsure: true });
    if (editable === false) throw Object.assign(new Error('read only'), { status: 403 });
    stillMine(item);
    try {
      await put(stopId, lines.filter((_, i) => i !== at).join('\n'), note, customerId);
      return;
    } catch (err) {
      if (!changedMeanwhile(err) || attempt === TRIES) throw err;
    }
  }
}

async function scratchOne(item, target) {
  const shown = { id: item.id, stopId: item.stopId, home: '', takenBy: item.takenBy, words: '', scratch: true };
  try {
    shown.words = await readWords(item);
    stillMine(item);
    // Only words that this phone put there. A note still on the phone goes last: until then "Keep the note" keeps it.
    const added = target?.status === 'saved_local' ? false : addedHere().get(item.note);
    if (added !== false) await takeOutOfHomeNote(item, shown.words, added);
    if (target) await deleteGlassesQueueItem(target.id);
    await deleteGlassesQueueItem(item.id);
    announce(item.stopId);
    return { ...shown, saved: true, scratched: item.note };
  } catch (err) {
    if (err.signedOut) return null;
    await markGlassesQueueItem(item.id, 'failed', 'Not scratched');
    if (err.unsure) return { ...shown, saved: false, reason: 'These words are in the home note, but Waves cannot tell if you just added them. Open the visit to take them out.' };
    const forGood = err.otherHome || [403, 404, 422].includes(err.status);
    return { ...shown, saved: false, reason: forGood ? 'These words are still in the home note, and you can no longer change it here. Tell the office.' : 'Not scratched yet. Waves tries again when you open the app with a signal.' };
  }
}

async function saveAll() {
  if (!getAdminAuthToken()) return [];
  const results = [];
  const items = await queuedNotes();
  const scratched = new Set(items.filter((item) => item.kind === SCRATCH).map((item) => item.note));
  for (const item of items) {
    if (item.kind === SCRATCH) {
      results.push(await scratchOne(item, items.find((note) => note.kind === KIND && note.id === item.note)));
      continue;
    }
    if (scratched.has(item.id)) continue; // its "scratch that" comes later in this list
    // The server has it already: it only has to leave the phone.
    if (item.status === 'verified') await deleteGlassesQueueItem(item.id);
    else results.push(await saveOne(item));
  }
  // Nothing of theirs goes on the screen of the next person.
  return results.filter((result) => result && isMine(result));
}

// One at a time: a note that is being saved is never discarded in the middle.
let running = Promise.resolve();
const inTurn = (work) => { running = running.then(work, work); return running; };

/** Saves every note on the phone: [{ id, stopId, home, words, saved, reason, undo }]. Never rejects. */
export const saveHouseNotes = () => inTurn(() => saveAll().catch(() => []));

/** Takes the words out again, unless somebody changed the note since. */
export async function undoHouseNote({ stopId, undo }) {
  await put(stopId, undo.before, undo.note, undo.customerId);
  announce(stopId);
}

/** True once the note is off the phone unsaved; false when it could not be, or was saved meanwhile. */
export const deleteHouseNote = ({ id }) => inTurn(async () => {
  const waiting = (await queuedNotes()).some((item) => item.id === id && item.status !== 'verified');
  return waiting && (await deleteGlassesQueueItem(id))?.status === 'ok';
}).catch(() => false);
