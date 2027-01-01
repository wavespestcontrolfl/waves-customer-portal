// client/src/hooks/useSheetDraft.js
//
// What a technician enters on a Complete service sheet, kept on this phone until the visit is completed (owner 2026-12-28):
// a phone call, a reload or another screen no longer starts the visit over. The sheet's frame opens one draft per visit and
// staff member (FastCompleteFrame `draft`); each piece of the sheet keeps its own answers with the hooks below. Outside a frame
// with a draft they are plain React state.
//
// Only what CHANGED is kept, and it goes onto the sheet as it loads now: labels, stock and the day's plan are always today's.
// The lawn sheet has its own (useLawnFastDraft.js).
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { completionDraftKey } from '../lib/completion-drafts';
import { operatorScope } from '../lib/visit-closeout-packet';

const MAX_AGE_MS = 48 * 3600 * 1000;
const SAVE_DELAY_MS = 250;
const KEY_PATTERN = /^waves_completion_draft_.+_sheet_/;

export const SheetDraftContext = createContext(null);

const pack = (_key, value) => {
  if (value === undefined) return null;
  if (value instanceof Set) return { $set: [...value] };
  return value instanceof Map ? { $map: [...value] } : value;
};
const unpack = (_key, value) => {
  if (value?.$set) return new Set(value.$set);
  return value?.$map ? new Map(value.$map) : value;
};
const text = (value) => JSON.stringify(value, pack);
const same = (a, b) => text(a) === text(b);

// An object with named answers is kept answer by answer; anything else whole.
const kindOf = (value) => Object.prototype.toString.call(value);
const hasFields = (value) => kindOf(value) === '[object Object]' && Object.keys(value).length > 0;
const changedFields = (value, base) => Object.fromEntries(Object.entries(value).filter(([key, field]) => !same(field, base[key])));

function changeOf(value, base) {
  if (same(value, base)) return undefined;
  return hasFields(base) && hasFields(value) ? changedFields(value, base) : value;
}
const withChange = (base, saved) => (hasFields(base) && hasFields(saved) ? { ...base, ...saved } : saved);

// Another customer, day, address or service on the same appointment: the draft was for a different visit.
const visitOf = (service) => text([service?.routedCustomerId, service?.routedScheduledDate, service?.routedPropertyId, service?.routedAddress, service?.serviceType]);

function readStored(key) {
  try {
    const stored = JSON.parse(localStorage.getItem(key), unpack);
    if (stored && Date.now() - stored.savedAt < MAX_AGE_MS) return stored;
    localStorage.removeItem(key);
  } catch { /* no storage, or not ours to read */ }
  return null;
}

// Drafts of visits nobody reopened leave the phone too.
function dropOldDrafts() {
  try {
    Object.keys(localStorage).filter((key) => KEY_PATTERN.test(key)).forEach(readStored);
  } catch { /* no storage */ }
}

export function createSheetDraft({ service, operatorId }) {
  const operator = operatorScope(operatorId);
  const key = completionDraftKey(service?.id, `sheet_${operator}`);
  const visit = visitOf(service);
  const parts = new Map(); // name -> () => what changed, or undefined
  const listeners = new Set();
  const pages = new Set(); // the drafts of the other visits on this sheet, one left open and off the sheet too
  // A visit put back by Undo opens on what was sent, and with nobody signed in there is no one to keep it for.
  let off = !service?.id || !operator || Boolean(service.restoredFromUndo);
  let sent = false;
  let timer = null;
  let untouched = null; // the sheet's changes before the first tap: what it filled in by itself
  dropOldDrafts();
  const found = off ? null : readStored(key);
  let kept = found?.visit === visit ? found.answers : {};
  const restored = found?.visit === visit;
  let status = restored ? 'restored' : '';

  const setStatus = (next) => {
    status = next;
    listeners.forEach((listener) => listener());
  };
  const answers = () => {
    const now = { ...kept };
    parts.forEach((read, name) => {
      const change = read();
      if (change === undefined) delete now[name];
      else now[name] = change;
    });
    return now;
  };
  const remove = () => {
    try { localStorage.removeItem(key); } catch { /* no storage */ }
  };
  const save = () => {
    clearTimeout(timer);
    if (off || sent || untouched === null) return;
    const now = answers();
    const entered = text(now);
    if (entered === '{}' || (!restored && entered === untouched)) {
      remove();
      kept = {};
      setStatus('');
      return;
    }
    try {
      localStorage.setItem(key, text({ visit, savedAt: Date.now(), answers: now }));
      kept = now;
      setStatus('saved');
    } catch { setStatus(''); }
  };
  const drop = () => {
    off = true;
    kept = {};
    clearTimeout(timer);
    remove();
    setStatus('');
  };
  return {
    restored,
    visit,
    saved: (name) => kept[name],
    put: (name, read) => {
      parts.set(name, read);
      clearTimeout(timer);
      timer = setTimeout(save, SAVE_DELAY_MS);
    },
    touch: () => { untouched ??= text(answers()); },
    save,
    // A sent visit keeps no draft. One taken back within Undo is kept again.
    setSent: (next) => {
      sent = next;
      if (sent) { remove(); setStatus(''); } else save();
    },
    drop,
    // "Discard & close": what was entered on the sheet's other pages goes too.
    discard: () => { drop(); pages.forEach((page) => page.drop()); },
    addPage: (page) => { pages.add(page); },
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    status: () => status,
  };
}

/** The frame's draft for `{ service, operatorId, submission }`, or null for a sheet that passes none. */
export function useSheetDraft(options) {
  const [draft] = useState(() => (options ? createSheetDraft(options) : null));
  const sent = Boolean(options?.submission?.done || options?.submission?.staged);
  const wasSent = useRef(false);
  useEffect(() => {
    if (draft && sent !== wasSent.current) draft.setSent(sent);
    wasSent.current = sent;
  }, [draft, sent]);
  const moved = Boolean(draft) && draft.visit !== visitOf(options?.service);
  useEffect(() => { if (moved) draft.drop(); }, [draft, moved]);
  useEffect(() => {
    if (!draft) return undefined;
    const onHide = () => { if (document.visibilityState === 'hidden') draft.save(); };
    window.addEventListener('pagehide', draft.save);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', draft.save);
      document.removeEventListener('visibilitychange', onHide);
      draft.save();
    };
  }, [draft]);
  return draft;
}

/** The draft of a visit that is one page of another's sheet: the one its own sheet keeps, thrown away with that sheet's. */
export function usePageDraft(options) {
  const sheet = useContext(SheetDraftContext);
  const draft = useSheetDraft(options);
  useEffect(() => { sheet?.addPage(draft); }, [sheet, draft]);
  return draft;
}

const NO_STATUS = { subscribe: () => () => {}, status: () => '' };
/** 'saved', 'restored' or '' for the line on the sheet. */
export function useSheetDraftStatus() {
  const draft = useContext(SheetDraftContext) || NO_STATUS;
  return useSyncExternalStore(draft.subscribe, draft.status);
}

/** Whether this sheet opened on a kept draft. */
export function useDraftRestored() {
  const draft = useContext(SheetDraftContext);
  return Boolean(draft?.restored);
}

/** What the draft held under `name` when this piece opened, or undefined. */
export function useDraftSaved(name) {
  const draft = useContext(SheetDraftContext);
  const [saved] = useState(() => (name ? draft?.saved(name) : undefined));
  return saved;
}

/** Keeps `change` (undefined: nothing to keep) under `name`. */
export function useDraftPart(name, change) {
  const draft = useContext(SheetDraftContext);
  const latest = useRef(change);
  latest.current = change;
  const now = draft && name ? text([change]) : '';
  useEffect(() => { if (draft && name) draft.put(name, () => latest.current); }, [draft, name, now]);
}

function restoredValue(base, saved, restore) {
  if (saved === undefined) return base;
  try {
    const fitted = restore ? restore(saved) : saved;
    // Kept by an older version of the sheet in another form: today's stands.
    return base === null || kindOf(fitted) === kindOf(base) ? withChange(base, fitted) : base;
  } catch { return base; }
}

/** useState that the draft keeps. `restore(saved)` fits what was kept to today's sheet. */
export function useDraftState(name, initial, restore) {
  const saved = useDraftSaved(name);
  const [base] = useState(initial);
  const [value, setValue] = useState(() => restoredValue(base, saved, restore));
  useDraftPart(name, changeOf(value, base));
  return [value, setValue];
}

/** A Map or Set the piece changes in place, kept with the draft. `create` makes an empty one. */
export function useDraftRef(name, create) {
  const draft = useContext(SheetDraftContext);
  const saved = useDraftSaved(name);
  const [start] = useState(() => saved ?? create());
  const ref = useRef(start);
  useEffect(() => { if (draft && name) draft.put(name, () => (ref.current.size ? ref.current : undefined)); }, [draft, name]);
  return ref;
}

const idOf = (row) => String(row.productId);
const rowFields = ({ product: _product, ...fields }) => fields;

function rowChanges(rows, base, build) {
  const before = new Map(base.map((row) => [idOf(row), row]));
  const here = new Set(rows.map(idOf));
  const removed = [...before.keys()].filter((id) => !here.has(id));
  const changed = {};
  for (const row of rows) {
    const known = before.get(idOf(row));
    const change = changedFields(rowFields(row), known || build(row.product));
    if (!known || Object.keys(change).length) changed[idOf(row)] = change;
  }
  return removed.length || Object.keys(changed).length ? { removed, changed } : undefined;
}

function withRowChanges(base, { removed, changed }, products, build) {
  const here = new Set(base.map(idOf));
  // A product no longer in the catalog cannot be recorded, so it does not come back.
  const added = Object.entries(changed).filter(([id]) => !here.has(id))
    .map(([id, change]) => [products.find((product) => String(product.id) === id), change])
    .filter(([product]) => product)
    .map(([product, change]) => ({ ...build(product), ...change }));
  return [...base.filter((row) => !removed.includes(idOf(row))).map((row) => ({ ...row, ...changed[idOf(row)] })), ...added];
}

/** A sheet's product rows, kept as the technician's own changes to them. `build(product)` is the row an added product starts as. */
export function useDraftRows(name, initial, { products, build }) {
  const draft = useContext(SheetDraftContext);
  const saved = useDraftSaved(name);
  const [base] = useState(initial);
  const [rows, setRows] = useState(() => {
    if (!saved) return base;
    try { return withRowChanges(base, saved, products, build); } catch { return base; }
  });
  useDraftPart(name, draft ? rowChanges(rows, base, build) : undefined);
  return [rows, setRows];
}
