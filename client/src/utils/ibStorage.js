/**
 * Intelligence Bar localStorage — persistent recents per context.
 * client/src/utils/ibStorage.js
 *
 * Recents are deleted when a staff session ends (lib/adminAuth.js
 * clearStaffDeviceData, by the `ib.recents.` prefix). Nothing reads the older
 * saved prompts (`ib.favorites.*`, `ib.pinned.*`).
 */

const MAX_RECENTS = 5;

function key(kind, context) {
  return `ib.${kind}.${context || 'default'}`;
}

function read(k) {
  try {
    const raw = localStorage.getItem(k);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function write(k, arr) {
  try {
    localStorage.setItem(k, JSON.stringify(arr));
  } catch {
    /* quota exceeded or disabled — silently drop */
  }
}

export function getRecents(context) {
  return read(key('recents', context));
}

export function addRecent(context, prompt) {
  const k = key('recents', context);
  const existing = read(k);
  const filtered = existing.filter((p) => p !== prompt);
  const next = [prompt, ...filtered].slice(0, MAX_RECENTS);
  write(k, next);
  return next;
}
