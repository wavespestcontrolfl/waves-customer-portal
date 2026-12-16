// On-phone photo queue for guided arrival capture (owner 2026-12-08 "okdo your picks").
// Stores captured arrival photos in IndexedDB (not localStorage) so up to 5 full-size
// 1.5 MiB base64 camera photos fit reliably without hitting localStorage's ~5 MiB quota.
// Binds queued entries to (customerId, propertyId, operatorId) so reassigned visits never restore stale photos.
import { countDeviceWrite } from './deviceWrites';

const DB_NAME = 'waves-guided-photos';
const STORE = 'visits';
const DB_VERSION = 1;
const MAX_PHOTOS = 10;

const memoryStore = new Map();
const pendingOps = new Map();

function emptyState(identity = null) {
  return { photos: [], skips: {}, identity: normalizeIdentity(identity) };
}

function normalizeKey(serviceId) {
  return String(serviceId || '').trim();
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

function indexedDbFactory() {
  try {
    return typeof indexedDB !== 'undefined' ? indexedDB : null;
  } catch {
    return null;
  }
}

function openDb(factory) {
  return new Promise((resolve, reject) => {
    let req;
    try { req = factory.open(DB_NAME, DB_VERSION); } catch (err) { reject(err); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

function runIdb(mode, op) {
  const factory = indexedDbFactory();
  if (!factory) return Promise.resolve({ usedIdb: false, value: null });
  return openDb(factory).then((db) => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      try { db.close(); } catch { /* ignore */ }
      fn(arg);
    };
    try {
      const tx = db.transaction(STORE, mode);
      const req = op(tx.objectStore(STORE));
      let result;
      req.onsuccess = () => { result = req.result; };
      req.onerror = () => finish(reject, req.error || new Error('IndexedDB request failed'));
      tx.oncomplete = () => finish(resolve, { usedIdb: true, value: result });
      tx.onerror = () => finish(reject, tx.error || new Error('IndexedDB transaction failed'));
      tx.onabort = () => finish(reject, tx.error || new Error('IndexedDB transaction aborted'));
    } catch (err) {
      finish(reject, err);
    }
  }));
}

async function readRaw(key) {
  if (!indexedDbFactory()) return memoryStore.get(key) || null;
  try {
    const res = await runIdb('readonly', (store) => store.get(key));
    return res.value && typeof res.value === 'object' ? res.value : null;
  } catch {
    return null;
  }
}

async function writeRaw(key, state) {
  const payload = { ...state, storedAt: Date.now() };
  if (!indexedDbFactory()) { memoryStore.set(key, payload); return true; }
  await countDeviceWrite(runIdb('readwrite', (store) => store.put(payload, key)));
  return true;
}

async function deleteRaw(key) {
  if (!indexedDbFactory()) { memoryStore.delete(key); return; }
  await countDeviceWrite(runIdb('readwrite', (store) => store.delete(key)));
}

function serialize(key, task) {
  const prev = pendingOps.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  const tracked = next.catch(() => {}).finally(() => { if (pendingOps.get(key) === tracked) pendingOps.delete(key); });
  pendingOps.set(key, tracked);
  return next;
}

async function loadStateUnlocked(key, expectedIdentity) {
  const raw = await readRaw(key);
  if (!raw || !identityMatches(raw.identity, expectedIdentity)) return emptyState(expectedIdentity);
  return {
    photos: Array.isArray(raw.photos) ? raw.photos : [],
    skips: raw.skips && typeof raw.skips === 'object' ? raw.skips : {},
    identity: normalizeIdentity(raw.identity),
  };
}

export async function loadGuidedPhotoState(serviceId, expectedIdentity = null) {
  const key = normalizeKey(serviceId);
  if (!key) return emptyState(null);
  return serialize(key, () => loadStateUnlocked(key, expectedIdentity));
}

export async function saveGuidedPhoto(serviceId, entry, visitIdentity = null) {
  const key = normalizeKey(serviceId);
  if (!key) return emptyState(visitIdentity);
  return serialize(key, async () => {
    const identity = normalizeIdentity(visitIdentity);
    const state = await loadStateUnlocked(key, identity);
    const others = state.photos.filter((p) => p.id !== entry.id && (!entry.slot || p.slot !== entry.slot));
    if (others.length >= MAX_PHOTOS) {
      throw new Error('Maximum 10 arrival photos reached. Remove one before adding another.');
    }
    const nextSkips = { ...state.skips };
    if (entry.slot) delete nextSkips[entry.slot];
    const next = { photos: [...others, { ...entry, status: 'saved_local' }], skips: nextSkips, identity: identity || state.identity };
    try {
      await writeRaw(key, next);
    } catch {
      throw new Error('Could not save photo on phone (storage full). Clear old photos and try again.');
    }
    return next;
  });
}

export async function removeGuidedPhoto(serviceId, photoId, visitIdentity = null) {
  const key = normalizeKey(serviceId);
  if (!key) return emptyState(visitIdentity);
  return serialize(key, async () => {
    const state = await loadStateUnlocked(key, visitIdentity);
    const next = { ...state, photos: state.photos.filter((p) => p.id !== photoId) };
    await writeRaw(key, next).catch(() => {});
    return next;
  });
}

export async function removeGuidedSlot(serviceId, slot, visitIdentity = null) {
  const key = normalizeKey(serviceId);
  if (!key || !slot) return loadGuidedPhotoState(serviceId, visitIdentity);
  return serialize(key, async () => {
    const state = await loadStateUnlocked(key, visitIdentity);
    const next = { ...state, photos: state.photos.filter((p) => p.slot !== slot) };
    await writeRaw(key, next).catch(() => {});
    return next;
  });
}

export async function recordGuidedSkip(serviceId, slot, reason, visitIdentity = null) {
  const key = normalizeKey(serviceId);
  if (!key) return emptyState(visitIdentity);
  return serialize(key, async () => {
    const identity = normalizeIdentity(visitIdentity);
    const state = await loadStateUnlocked(key, identity);
    const next = { ...state, skips: { ...state.skips, [slot]: reason }, identity: identity || state.identity };
    await writeRaw(key, next).catch(() => {});
    return next;
  });
}

export async function clearGuidedPhotoQueue(serviceId) {
  const key = normalizeKey(serviceId);
  if (!key) return;
  await serialize(key, () => deleteRaw(key).catch(() => {}));
}

export async function flushGuidedPhotoQueue(serviceId, uploadFn, visitIdentity = null) {
  const key = normalizeKey(serviceId);
  if (!key) return emptyState(visitIdentity);
  const state = await loadGuidedPhotoState(serviceId, visitIdentity);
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
  await serialize(key, () => writeRaw(key, next).catch(() => {}));
  return next;
}
