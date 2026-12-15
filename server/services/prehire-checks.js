/** Pre-hire verification checklist validation & normalization (F.S. 768.096(1)(a)-(e) + insurer approval). */
const PREHIRE_CHECK_ITEMS = Object.freeze([
  { key: 'part2_signed', label: 'Job Application, Part 2 + MVR consent signed' },
  { key: 'fdle_reviewed', label: 'FDLE Florida criminal check reviewed' },
  { key: 'mvr_insurer_approved', label: '7-year FL driving record & insurer approval' },
  { key: 'references_called', label: 'Two former-employer / reference calls logged' },
  { key: 'interview_completed', label: 'Personal interview completed' },
]);
const PREHIRE_CHECK_KEYS = Object.freeze(PREHIRE_CHECK_ITEMS.map((item) => item.key));
const PREHIRE_CHECK_LABELS = Object.freeze(Object.fromEntries(PREHIRE_CHECK_ITEMS.map((i) => [i.key, i.label])));
const MAX_INITIALS_CHARS = 10;
const MAX_NOTE_CHARS = 240;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const cleanField = (v) => String(v).replace(CONTROL_CHARS_RE, '').replace(/\s+/g, ' ').trim();
const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });

function parseChecks(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { done: false, checked_at: null, initials: null, note: null, by: null };
  }
  const done = entry.done === true;
  return {
    done,
    checked_at: done && typeof entry.checked_at === 'string' && entry.checked_at ? entry.checked_at : null,
    initials: typeof entry.initials === 'string' && entry.initials.trim() ? entry.initials.trim().slice(0, MAX_INITIALS_CHARS) : null,
    note: typeof entry.note === 'string' && entry.note.trim() ? entry.note.trim().slice(0, MAX_NOTE_CHARS) : null,
    by: typeof entry.by === 'string' && entry.by ? entry.by : null,
  };
}

function normalizePrehireChecks(raw) {
  const parsed = parseChecks(raw);
  return Object.fromEntries(PREHIRE_CHECK_KEYS.map((key) => [key, normalizeEntry(parsed[key])]));
}

function validateText(raw, max, label) {
  if (raw === undefined) return { supplied: false, value: null };
  if (raw === null || raw === '') return { supplied: true, value: null };
  if (typeof raw !== 'string') throw badRequest(`${label} must be text.`);
  const cleaned = cleanField(raw);
  if (cleaned.length > max) throw badRequest(`${label} must be ${max} characters or fewer.`);
  return { supplied: true, value: cleaned || null };
}

function assertValidPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Invalid checklist update.');
  if (typeof body.key !== 'string' || !PREHIRE_CHECK_KEYS.includes(body.key)) throw badRequest('Unknown pre-hire checklist item.');
  if (typeof body.done !== 'boolean') throw badRequest('Checklist done state must be true or false.');
}

function applyPrehireCheckPatch(currentRaw, body = {}, { technicianId = null, now = new Date() } = {}) {
  assertValidPatch(body);
  const { key, done } = body;
  const initials = validateText(body.initials, MAX_INITIALS_CHARS, 'Initials');
  const note = validateText(body.note, MAX_NOTE_CHARS, 'Note');
  const current = normalizePrehireChecks(currentRaw);
  const prev = current[key];
  const nextEntry = done
    ? {
      done: true,
      checked_at: prev.done && prev.checked_at ? prev.checked_at : now.toISOString(),
      initials: initials.supplied ? initials.value : prev.initials,
      note: note.supplied ? note.value : prev.note,
      by: technicianId || prev.by || null,
    }
    : { done: false, checked_at: null, initials: null, note: note.supplied ? note.value : null, by: null };
  const changed = prev.done !== nextEntry.done || prev.initials !== nextEntry.initials || prev.note !== nextEntry.note;
  return {
    key,
    label: PREHIRE_CHECK_LABELS[key],
    entry: nextEntry,
    changed,
    statusChanged: prev.done !== nextEntry.done,
    next: { ...current, [key]: nextEntry },
  };
}

module.exports = { PREHIRE_CHECK_ITEMS, PREHIRE_CHECK_KEYS, PREHIRE_CHECK_LABELS, MAX_INITIALS_CHARS, MAX_NOTE_CHARS, normalizePrehireChecks, applyPrehireCheckPatch };
