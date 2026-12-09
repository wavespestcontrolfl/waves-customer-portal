// Durable completion storage: exact committed retry bodies and unsubmitted
// drafts (including photos), using the same IndexedDB transaction adapter.
// Drafts have a separate database: an older open tab prunes every unmarked
// committed-body key, so putting drafts there would let it delete new photos.
// The committed database stays at version 1 for existing browser/native clients.
//
// Why IndexedDB and not localStorage: the committed body carries up to five
// base64 completion photos (~1.5 MB each), which the ~5 MB localStorage
// origin quota cannot hold — that is why the body was never persisted and a
// panel reopened after a reload rebuilt it, 409ing
// completion_resume_payload_mismatch with the report/completion text still
// unsent. The reopen MARKER stays in localStorage (DispatchPageV2 reads it
// synchronously); only the body lives here.
//
// Every call is best-effort and never throws: an environment without
// IndexedDB (or a failing one) resolves null / false, which leaves today's
// behavior — marker only, mismatch on retry → Billing Recovery.

// Every write below counts from its call until it settles, also while it
// waits behind another on the same key, so a reload waits for it
// (deviceWrites.js). Prunes are not counted (`counted: false`): a reload
// that cuts one off loses nothing, and the next prune finishes it.
import { countDeviceWrite } from "./deviceWrites";

const notCounted = (work) => work;

const DB_NAME = "waves-completion-resume";
const STORE = "bodies";
const DB_VERSION = 1;
const DRAFT_DB_NAME = "waves-completion-drafts";
const draftOperations = new Map();
const fastCompletionOperations = new Map();
const FAST_COMPLETION_DB_NAME = "waves-fast-completion-attempts";
const FAST_COMPLETION_PREFIX = "fast-complete:";

// Drafts are private field work: photos, captions and notes a technician
// has not submitted. On a shared tablet or browser profile the next operator
// signing in must not be offered them, so every draft row is keyed by the
// signed-in admin's id (`scope`) as well as the service (Codex P2). A
// missing scope (no stored profile) shares one anonymous bucket.
export function completionDraftScopeKey(serviceId, scope) {
  return `${scope ? String(scope) : "anonymous"}:${String(serviceId)}`;
}

// A draft nobody has reopened for this long is abandoned: the visit was
// cancelled, removed, or closed out elsewhere. Rows are otherwise deleted
// only by that exact service's discard/complete, so without a sweep the
// multi-megabyte photo rows would accumulate until the origin's IndexedDB
// quota starves active drafts of photo durability (Codex P2).
export const DRAFT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

function indexedDbFactory() {
  try {
    return typeof indexedDB !== "undefined" ? indexedDB : null;
  } catch {
    return null;
  }
}

function openDb(dbName) {
  return new Promise((resolve) => {
    const factory = indexedDbFactory();
    if (!factory) return resolve(null);
    let request;
    try {
      request = factory.open(dbName, dbName === FAST_COMPLETION_DB_NAME ? 2 : DB_VERSION);
    } catch {
      return resolve(null);
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      const store = db.objectStoreNames.contains(STORE)
        ? request.transaction.objectStore(STORE) : db.createObjectStore(STORE);
      if (dbName === FAST_COMPLETION_DB_NAME && !store.indexNames.contains("operatorMetadata")) {
        store.createIndex("operatorMetadata", ["operatorId", "serviceId", "storedAt", "summary"]);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

// Runs one operation inside a transaction on the bodies store and resolves
// the request result, or `fallback` on any failure. The db handle is closed
// when the transaction settles so a later open never blocks on it.
function withStore(dbName, mode, fallback, run) {
  return openDb(dbName).then((db) => {
    if (!db) return fallback;
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        try { db.close(); } catch { /* ignore */ }
        resolve(value);
      };
      try {
        const tx = db.transaction(STORE, mode);
        const request = run(tx.objectStore(STORE));
        let result = fallback;
        request.onsuccess = () => { result = request.result; };
        request.onerror = () => done(fallback);
        tx.oncomplete = () => done(result);
        tx.onerror = () => done(fallback);
        tx.onabort = () => done(fallback);
      } catch {
        done(fallback);
      }
    });
  });
}

// Rows are { body, storedAt }: storedAt lets the prune below leave a row
// alone while its marker write may still be in flight in another tab.
export function putCompletionResumeBody(serviceId, body, now = Date.now()) {
  if (!serviceId || !body || typeof body !== "object") return Promise.resolve(false);
  return countDeviceWrite(withStore(DB_NAME, "readwrite", false, (store) => store.put({ body, storedAt: now }, String(serviceId))))
    .then((result) => result !== false);
}

export function getCompletionResumeBody(serviceId) {
  if (!serviceId) return Promise.resolve(null);
  return withStore(DB_NAME, "readonly", null, (store) => store.get(String(serviceId)))
    .then((row) => (row && typeof row.body === "object" && row.body ? row.body : null));
}

export function deleteCompletionResumeBody(serviceId, { counted = true } = {}) {
  if (!serviceId) return Promise.resolve(false);
  const count = counted ? countDeviceWrite : notCounted;
  return count(withStore(DB_NAME, "readwrite", false, (store) => store.delete(String(serviceId))))
    .then((result) => result !== false);
}

function fastCompletionAttemptKey(serviceId, operatorId) {
  if (!serviceId || !operatorId) return "";
  return `${FAST_COMPLETION_PREFIX}${String(operatorId)}:${String(serviceId)}`;
}

// Which Fast Complete rows exist, kept outside IndexedDB: after a reload a
// device whose store cannot be read still knows a saved attempt is there,
// so Tech Home opens no fresh completion over it (GitHub Codex P2 on #5979).
const FAST_COMPLETION_MARKER_PREFIX = "waves_fast_complete_saved:";
function setFastCompletionMarker(key, present) {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    if (present) storage.setItem(FAST_COMPLETION_MARKER_PREFIX + key, "1");
    else storage.removeItem(FAST_COMPLETION_MARKER_PREFIX + key);
  } catch { /* best effort */ }
}
// The services this operator has a marked saved row for: what a scan can
// still list when IndexedDB cannot be read (GitHub Codex P2 on #5979).
export function listFastCompletionMarkers(operatorId) {
  if (!operatorId) return [];
  const prefix = `${FAST_COMPLETION_MARKER_PREFIX}${FAST_COMPLETION_PREFIX}${String(operatorId)}:`;
  try {
    const storage = globalThis.localStorage;
    if (!storage) return [];
    const ids = [];
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index);
      if (name && name.startsWith(prefix) && storage.getItem(name) === "1") ids.push(name.slice(prefix.length));
    }
    return ids;
  } catch {
    return [];
  }
}
export function hasFastCompletionMarker(serviceId, operatorId) {
  const key = fastCompletionAttemptKey(serviceId, operatorId);
  if (!key) return false;
  try {
    return globalThis.localStorage?.getItem(FAST_COMPLETION_MARKER_PREFIX + key) === "1";
  } catch {
    return false;
  }
}

// A Fast Complete storage operation that has not answered after this long
// counts as unavailable: the per-key queue moves on, so one stalled open or
// read never holds every later read and write for that visit (GitHub Codex
// P2s on #5979). A late answer is ignored; IndexedDB's transaction lock and
// the compare predicates still fence it against the operations after it.
export const FAST_COMPLETION_TIMEOUT_MS = 5000;
function boundedFastCompletion(operation, timedOut) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(timedOut), FAST_COMPLETION_TIMEOUT_MS);
    Promise.resolve().then(operation).then(resolve, () => resolve(timedOut))
      .finally(() => clearTimeout(timer));
  });
}

function withFastCompletionKey(key, operation, timedOut = false) {
  const pending = (fastCompletionOperations.get(key) || Promise.resolve())
    .then(() => boundedFastCompletion(() => operation(key), timedOut));
  fastCompletionOperations.set(key, pending);
  void pending.finally(() => {
    if (fastCompletionOperations.get(key) === pending) fastCompletionOperations.delete(key);
  });
  return pending;
}

function withFastCompletionAttempt(serviceId, operatorId, operation, timedOut) {
  const key = fastCompletionAttemptKey(serviceId, operatorId);
  return key ? withFastCompletionKey(key, operation, timedOut) : Promise.resolve(null);
}

// One readwrite transaction protects a Fast Complete row across browser tabs.
// The local queue above preserves call order in this JS context; IndexedDB's
// transaction lock and the mutation predicate are what keep another tab's
// newer idempotency key from being overwritten or deleted by a late result.
function mutateFastCompletionRow(key, mutate, { counted = true } = {}) {
  // A counted write is counted twice: from the call until the queue answers,
  // and from the open until the transaction settles. The 5 s bound answers
  // the caller, but a write that outlives it still runs, and a reload would
  // cut it off.
  const count = counted ? countDeviceWrite : notCounted;
  return count(withFastCompletionKey(key, () => count(openDb(FAST_COMPLETION_DB_NAME).then((db) => {
    if (!db) return false;
    return new Promise((resolve) => {
      let settled = false;
      let result = false;
      let wrote = null;
      const done = (value) => {
        if (settled) return;
        settled = true;
        try { db.close(); } catch { /* ignore */ }
        resolve(value);
      };
      try {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        const read = store.get(key);
        read.onsuccess = () => {
          try {
            const mutation = mutate(read.result);
            if (!mutation) return;
            wrote = mutation.delete ? "delete" : "put";
            const write = mutation.delete ? store.delete(key) : store.put(mutation.value, key);
            write.onsuccess = () => { result = true; };
            write.onerror = () => done(false);
          } catch {
            done(false);
          }
        };
        read.onerror = () => done(false);
        tx.oncomplete = () => {
          if (result && wrote) setFastCompletionMarker(key, wrote === "put");
          done(result);
        };
        tx.onerror = () => done(false);
        tx.onabort = () => done(false);
      } catch {
        done(false);
      }
    });
  }))));
}

// Fast Complete's final request is a committed retry attempt, not an editable
// form draft. Its separate database is unreachable by older tabs' legacy
// completion pruner; its scoped key keeps it operator-private on a shared
// field device. Reads report storage availability separately from "no row" so
// the sheet can warn when a reload-safe retry cannot be guaranteed.
export function putFastCompletionAttempt(serviceId, operatorId, attempt, now = Date.now()) {
  const attemptKey = String(attempt?.body?.idempotencyKey || "");
  if (!attempt?.body || typeof attempt.body !== "object" || !attemptKey) return Promise.resolve(false);
  const record = {
    version: 1,
    operatorId: String(operatorId || ""),
    serviceId: String(serviceId || ""),
    body: attempt.body,
    summary: String(attempt.summary || ""),
    storedAt: now,
    // The server refused this exact body for good, but the device could not
    // delete it: a reload offers it to discard, never to retry.
    ...(attempt.refused === true ? { refused: true } : {}),
    // The sheet that made the body, when its findings alone cannot say (the
    // lawn visit sheet shares its findings type with the lawn re-service).
    ...(typeof attempt.sheet === "string" && attempt.sheet ? { sheet: attempt.sheet } : {}),
  };
  const key = fastCompletionAttemptKey(serviceId, operatorId);
  if (!key) return Promise.resolve(false);
  return mutateFastCompletionRow(key, (current) => {
    const currentKey = String(current?.body?.idempotencyKey || "");
    const expectedMatched = Boolean(attempt.expectedBody && current && JSON.stringify(current.body) === JSON.stringify(attempt.expectedBody));
    if (current && currentKey !== attemptKey && !(attempt.allowKeyRotation === true && expectedMatched)) return null;
    if (attempt.expectedBody && !current) return null;
    if (current && JSON.stringify(current.body) !== JSON.stringify(attempt.body) && !expectedMatched) return null;
    return { value: record };
  });
}

export function getFastCompletionAttempt(serviceId, operatorId) {
  const key = fastCompletionAttemptKey(serviceId, operatorId);
  if (!key) return Promise.resolve({ available: false, attempt: null });
  const unavailable = {};
  return withFastCompletionAttempt(serviceId, operatorId, (scopedKey) => (
    withStore(FAST_COMPLETION_DB_NAME, "readonly", unavailable, (store) => store.get(scopedKey))
  ), unavailable).then((record) => {
    if (record === unavailable) return { available: false, attempt: null };
    const matches = record?.version === 1
      && record.operatorId === String(operatorId)
      && record.serviceId === String(serviceId)
      && record.body && typeof record.body === "object";
    return { available: true, attempt: matches ? record : null };
  });
}

// The index cursor exposes only metadata keys, so a menu scan never clones
// photo-bearing bodies. The exact request is loaded only on explicit open.
export function listFastCompletionAttempts(operatorId) {
  const unavailable = { available: false, attempts: [] };
  if (!operatorId) return Promise.resolve(unavailable);
  return boundedFastCompletion(() => scanFastCompletionAttempts(operatorId, unavailable), unavailable);
}

async function scanFastCompletionAttempts(operatorId, unavailable) {
  const db = await openDb(FAST_COMPLETION_DB_NAME);
  if (!db) return unavailable;
  return new Promise((resolve) => {
    const attempts = [];
    const done = (available) => {
      db.close();
      resolve(available ? { available, attempts } : unavailable);
    };
    try {
      const tx = db.transaction(STORE, "readonly");
      const range = IDBKeyRange.bound([String(operatorId)], [String(operatorId), []]);
      const read = tx.objectStore(STORE).index("operatorMetadata").openKeyCursor(range);
      read.onsuccess = () => {
        const cursor = read.result;
        if (!cursor) return;
        const [owner, serviceId, storedAt, summary] = cursor.key;
        attempts.push({ operatorId: owner, serviceId, storedAt, summary });
        cursor.continue();
      };
      read.onerror = () => done(false);
      tx.oncomplete = () => done(true);
      tx.onerror = tx.onabort = () => done(false);
    } catch { done(false); }
  });
}

export function deleteFastCompletionAttempt(serviceId, operatorId, expectedBody) {
  const key = fastCompletionAttemptKey(serviceId, operatorId);
  if (!key || !expectedBody?.idempotencyKey) return Promise.resolve(false);
  return mutateFastCompletionRow(key, (current) => (
    current && JSON.stringify(current.body) === JSON.stringify(expectedBody) ? { delete: true } : null
  ));
}

export function pruneFastCompletionAttempts(now = Date.now(), maxAgeMs = DRAFT_RETENTION_MS) {
  return withStore(FAST_COMPLETION_DB_NAME, "readonly", [], (store) => store.getAllKeys())
    .then((keys) => Promise.all(
      (Array.isArray(keys) ? keys : [])
        .map((key) => String(key))
        .filter((key) => key.startsWith(FAST_COMPLETION_PREFIX))
        .map((key) => mutateFastCompletionRow(key, (record) => (
          record && now - Number(record.storedAt || 0) >= maxAgeMs ? { delete: true } : null
        ), { counted: false })),
    ))
    .then((results) => results.filter(Boolean).length);
}

// Order draft writes, reads and deletes across panel mounts. In particular,
// a late autosave must never resurrect a discarded or completed draft.
function withDraftKey(key, operation) {
  const pending = (draftOperations.get(key) || Promise.resolve()).then(() => operation(key));
  draftOperations.set(key, pending);
  void pending.finally(() => {
    if (draftOperations.get(key) === pending) draftOperations.delete(key);
  });
  return pending;
}

function withDraft(serviceId, scope, operation) {
  return withDraftKey(completionDraftScopeKey(serviceId, scope), operation);
}

// Compare-and-set mutation for one draft row. A request that outlives its UI
// can finish after a newer draft has taken the same technician/visit key; the
// draft id check keeps that late result from overwriting or deleting the new
// work. The read and mutation share one IndexedDB readwrite transaction.
function mutateDraftRow(key, mutate, { counted = true } = {}) {
  const count = counted ? countDeviceWrite : notCounted;
  return count(withDraftKey(key, (key) => openDb(DRAFT_DB_NAME).then((db) => {
    if (!db) return false;
    return new Promise((resolve) => {
      let settled = false;
      let result = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        try { db.close(); } catch { /* ignore */ }
        resolve(value);
      };
      try {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        const read = store.get(key);
        read.onsuccess = () => {
          try {
            const mutation = mutate(read.result);
            if (!mutation) return;
            const write = mutation.delete ? store.delete(key) : store.put(mutation.value, key);
            write.onsuccess = () => { result = true; };
            write.onerror = () => done(false);
          } catch {
            done(false);
          }
        };
        read.onerror = () => done(false);
        tx.oncomplete = () => done(result);
        tx.onerror = () => done(false);
        tx.onabort = () => done(false);
      } catch {
        done(false);
      }
    });
  })));
}

// Rows are { draft, storedAt, serviceId, scope }: storedAt ages the row for
// the retention sweep independently of the draft's own fields; serviceId
// and scope let the sweep report what it removed.
export function putCompletionDraft(serviceId, draft, scope, now = Date.now()) {
  const row = { draft, storedAt: now, serviceId: String(serviceId), scope: scope ? String(scope) : "" };
  return countDeviceWrite(withDraft(serviceId, scope, (key) => withStore(DRAFT_DB_NAME, "readwrite", false, (store) => store.put(row, key))))
    .then((result) => result !== false);
}

export function getCompletionDraft(serviceId, scope) {
  return withDraft(serviceId, scope, (key) => withStore(DRAFT_DB_NAME, "readonly", null, (store) => store.get(key)))
    .then((row) => (row && typeof row.draft === "object" && row.draft ? row.draft : null));
}

export function deleteCompletionDraft(serviceId, scope) {
  return countDeviceWrite(withDraft(serviceId, scope, (key) => withStore(DRAFT_DB_NAME, "readwrite", false, (store) => store.delete(key))))
    .then((result) => result !== false);
}

// Visit closeout forms are unsubmitted field drafts too. Keep them in the
// draft database so an older open CompletionPanel tab, whose committed-body
// pruner knows nothing about visit keys, cannot delete them as unmarked
// completion retries. Namespace the scope while retaining the signed-in
// operator id so a shared browser never restores one technician's visit forms
// for the next technician.
function visitDraftScope(operatorScope) {
  return `visit:${operatorScope ? String(operatorScope) : "anonymous"}`;
}

export function putVisitCompletionDraft(visitId, draft, operatorScope, now = Date.now()) {
  return putCompletionDraft(visitId, draft, visitDraftScope(operatorScope), now);
}

export function getVisitCompletionDraft(visitId, operatorScope) {
  return getCompletionDraft(visitId, visitDraftScope(operatorScope));
}

export function deleteVisitCompletionDraft(visitId, operatorScope) {
  return deleteCompletionDraft(visitId, visitDraftScope(operatorScope));
}

// Recap clips (TechRecapCapture) a technician captured but has not finished
// uploading: the clip File itself, its tag and how far its upload got, with
// the message shown beside it. Same draft database, retention sweep and
// per-operator scoping as visit closeout forms, under their own namespace,
// so a clip survives the app being closed or the phone restarting in a dead
// zone and comes back with its Retry button.
function recapDraftScope(operatorScope) {
  return `recap:${operatorScope ? String(operatorScope) : "anonymous"}`;
}

export function putRecapClipDraft(serviceId, record, operatorScope, now = Date.now()) {
  return putCompletionDraft(serviceId, record, recapDraftScope(operatorScope), now);
}

export function getRecapClipDraft(serviceId, operatorScope) {
  return getCompletionDraft(serviceId, recapDraftScope(operatorScope));
}

export function deleteRecapClipDraft(serviceId, operatorScope) {
  return deleteCompletionDraft(serviceId, recapDraftScope(operatorScope));
}

// The retention sweep for recap clips only, run by the tech home page: a
// tech who never opens the admin schedule (whose completion panel runs the
// full sweep) must not keep abandoned clips — videos included — forever.
export function pruneRecapClipDrafts(now = Date.now(), maxAgeMs = DRAFT_RETENTION_MS) {
  return pruneCompletionDrafts(now, maxAgeMs, "recap:");
}

// Service photos selected in TechServicePhotosModal use the same durable
// draft database and retention policy as recap clips. Keep a separate
// namespace because both surfaces can hold work for the same visit at once.
// The record itself also carries serviceId + technicianId; the scoped key is
// the first identity fence and the modal validates the record before restore.
function servicePhotoDraftScope(operatorScope) {
  return `service-photo:${operatorScope ? String(operatorScope) : "anonymous"}`;
}

export function putServicePhotoDraft(serviceId, record, operatorScope, now = Date.now()) {
  return putCompletionDraft(serviceId, record, servicePhotoDraftScope(operatorScope), now);
}

export function putServicePhotoDraftIfCurrent(serviceId, record, operatorScope, draftId, { allowMissing = false, now = Date.now() } = {}) {
  if (!serviceId || !record || !operatorScope || !draftId) return Promise.resolve(false);
  const scope = servicePhotoDraftScope(operatorScope);
  const row = { draft: record, storedAt: now, serviceId: String(serviceId), scope };
  return mutateDraftRow(completionDraftScopeKey(serviceId, scope), (current) => {
    const currentId = current?.draft?.draftId;
    if (currentId ? currentId !== draftId : !allowMissing) return null;
    return { value: row };
  });
}

export function getServicePhotoDraft(serviceId, operatorScope) {
  return getCompletionDraft(serviceId, servicePhotoDraftScope(operatorScope));
}

// Ownership checks before a cross-tab upload must distinguish a missing row
// (another tab completed/deleted it) from an unavailable IndexedDB read. A
// null-only read cannot safely make that decision.
export function inspectServicePhotoDraft(serviceId, operatorScope) {
  const unavailable = {};
  const scope = servicePhotoDraftScope(operatorScope);
  return withDraft(serviceId, scope, (key) => (
    withStore(DRAFT_DB_NAME, "readonly", unavailable, (store) => store.get(key))
  )).then((row) => ({
    available: row !== unavailable,
    draft: row && row !== unavailable && typeof row.draft === "object" ? row.draft : null,
  }));
}

export function deleteServicePhotoDraft(serviceId, operatorScope) {
  return deleteCompletionDraft(serviceId, servicePhotoDraftScope(operatorScope));
}

export function deleteServicePhotoDraftIfCurrent(serviceId, operatorScope, draftId) {
  if (!serviceId || !operatorScope || !draftId) return Promise.resolve(false);
  const scope = servicePhotoDraftScope(operatorScope);
  return mutateDraftRow(completionDraftScopeKey(serviceId, scope), (current) => (
    current?.draft?.draftId === draftId ? { delete: true } : null
  ));
}

export function pruneServicePhotoDrafts(now = Date.now(), maxAgeMs = DRAFT_RETENTION_MS) {
  return pruneCompletionDrafts(now, maxAgeMs, "service-photo:");
}

// Deletes aged draft rows and returns the identities actually removed. The
// age read and delete share one readwrite transaction: another tab cannot
// refresh a row between the check and deletion. The per-key queue additionally
// preserves the write ordering of panels in this tab.
export function pruneCompletionDrafts(now = Date.now(), maxAgeMs = DRAFT_RETENTION_MS, keyPrefix = "") {
  return withStore(DRAFT_DB_NAME, "readonly", [], (store) => store.getAllKeys())
    .then((keys) => Promise.all(
      (Array.isArray(keys) ? keys : []).filter((key) => String(key).startsWith(keyPrefix)).map(async (key) => {
        let removed = null;
        const deleted = await mutateDraftRow(String(key), (row) => {
          if (!row || now - Number(row.storedAt || 0) < maxAgeMs) return null;
          removed = { serviceId: row.serviceId, scope: row.scope };
          return { delete: true };
        }, { counted: false });
        return deleted ? removed : null;
      }),
    ))
    .then((results) => results.filter(Boolean));
}

// A row younger than this is never pruned: persistCompletionResumeOwed
// writes the body and THEN the marker, so a sibling tab mounting a panel
// in between would otherwise see an un-owed row and delete it, leaving the
// marker-without-body state the store exists to prevent (Codex r4 P2).
// Far longer than the write→marker gap; far shorter than a real orphan's
// life (it is pruned by the next mount after the window).
export const PRUNE_GRACE_MS = 5 * 60 * 1000;

// Removes every stored body whose marker is gone. The success paths clear
// the marker synchronously but the body delete is asynchronous, so a page
// killed in between leaves an unreachable multi-megabyte row behind; run
// once when a completion panel mounts so those rows never accumulate
// (Codex r3 P2). `isOwed(serviceId)` is the marker predicate.
export function pruneCompletionResumeBodies(isOwed, now = Date.now()) {
  const rowFor = (key) => withStore(DB_NAME, "readonly", null, (store) => store.get(key));
  return withStore(DB_NAME, "readonly", [], (store) => store.getAllKeys())
    .then((keys) => Promise.all(
      (Array.isArray(keys) ? keys : [])
        .map((key) => String(key))
        .filter((key) => !isOwed(key))
        .map((key) => rowFor(key).then((row) => (
          row && now - Number(row.storedAt || 0) < PRUNE_GRACE_MS
            ? false
            : deleteCompletionResumeBody(key, { counted: false })
        ))),
    ))
    .then((results) => results.filter(Boolean).length);
}
