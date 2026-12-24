// The rules of "About this home" that the visit's own bar and the glasses share (server/services/home-note.js).
export const HOME_NOTE_MAX = 1000;
export const HOME_NOTE_SAVED_EVENT = 'waves:home-note-saved';
export const visitNotePath = (id) => `/admin/schedule/${id}/home-note`;
// New words go under the note, on their own line.
export const underNote = (base, words) => (base && words.trim() ? `${base.trimEnd()}\n${words.trim()}` : base || words);
