// client/src/components/tech/useLawnFastDraft.js
//
// Persistent localStorage draft for FastCompleteLawnSheet (owner 2026-12-18):
// lets a technician shoot arrival/pre-spray photos, review AI insights, put
// the phone away to perform the service, and return later to close out without
// losing notes, product edits, spot areas, lawn length, customer-home, tip, or
// blog post choices. Cleared immediately on completion or Undo restore.
import { useCallback, useEffect, useRef } from 'react';
import { completionDraftKey } from '../../lib/completion-drafts';
import { clearLawnScoreDraft } from '../lawn/lawnAssessmentDraft';

const MAX_DRAFT_AGE_MS = 48 * 3600 * 1000;
const SAVE_DEBOUNCE_MS = 250;

const ROW_PATCH_FIELDS = [
  'method', 'totalAmount', 'amountUnit', 'fromPlan', 'rateChanged',
  'amountEntered', 'amountPicked', 'unitPicked', 'pickedPlaces', 'spotSqft', 'target',
];

function draftKey(serviceId) {
  return serviceId ? completionDraftKey(serviceId, 'lawn_fast') : '';
}

export function readLawnFastDraft(serviceId, { skip = false } = {}) {
  if (skip) return null;
  const key = draftKey(serviceId);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.savedAt && Date.now() - Number(parsed.savedAt) > MAX_DRAFT_AGE_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function clearLawnFormDraftOnly(serviceId) {
  const key = draftKey(serviceId);
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function clearLawnFastDraft(serviceId) {
  clearLawnScoreDraft(serviceId);
  clearLawnFormDraftOnly(serviceId);
}

function writeLawnFastDraft(serviceId, payload) {
  const key = draftKey(serviceId);
  if (!key || !payload) return;
  try {
    localStorage.setItem(key, JSON.stringify({ ...payload, savedAt: Date.now() }));
  } catch {
    /* ignore storage quota / private mode */
  }
}

function pickRowPatch(row) {
  const patch = {};
  for (const field of ROW_PATCH_FIELDS) {
    if (row[field] !== undefined) patch[field] = row[field];
  }
  return patch;
}

export function serializeLawnProductEdits(rows = [], baselinePlannedIds = [], touchedIds = new Set()) {
  if (!touchedIds || touchedIds.size === 0) return null;
  const lower = (id) => String(id || '').toLowerCase();
  const present = new Set(rows.map((r) => lower(r.productId)));
  const removedIds = baselinePlannedIds.filter((id) => touchedIds.has(lower(id)) && !present.has(lower(id)));
  const added = [];
  const patches = {};
  for (const row of rows) {
    const id = lower(row.productId);
    if (!touchedIds.has(id)) continue;
    if (row.added) {
      added.push({
        productId: row.productId,
        weedGroup: Boolean(row.weedGroup),
        guided: row.guided || null,
        troubleSource: row.troubleSource || null,
        ...pickRowPatch(row),
      });
    } else {
      patches[id] = pickRowPatch(row);
    }
  }
  if (!removedIds.length && !added.length && !Object.keys(patches).length) return null;
  return { removedIds, added, patches };
}

export function applyLawnProductDraft(baseRows, productEdits, { catalog = [], buildAddedRow, touchedSet }) {
  if (!productEdits || typeof productEdits !== 'object') return baseRows;
  const lower = (id) => String(id || '').toLowerCase();
  const removed = new Set((productEdits.removedIds || []).map(lower));
  removed.forEach((id) => touchedSet.add(id));
  const patches = productEdits.patches || {};
  const next = baseRows
    .filter((row) => !removed.has(lower(row.productId)))
    .map((row) => {
      const id = lower(row.productId);
      if (!patches[id]) return row;
      touchedSet.add(id);
      return { ...row, ...patches[id] };
    });
  const byId = new Map((catalog || []).map((p) => [lower(p.id), p]));
  const present = new Set(next.map((r) => lower(r.productId)));
  for (const saved of productEdits.added || []) {
    const id = lower(saved?.productId);
    if (!id || present.has(id)) continue;
    const product = byId.get(id);
    if (!product || typeof buildAddedRow !== 'function') continue;
    touchedSet.add(id);
    present.add(id);
    next.push({ ...buildAddedRow(product, saved), ...pickRowPatch(saved) });
  }
  return next;
}

function hasFormChanges(form, defaults) {
  return Boolean(
    form.note !== defaults.note
    || (form.officeNote || '') !== (defaults.officeNote || '')
    || form.condition !== defaults.condition
    || form.tipId !== defaults.tipId
    || form.customTip !== defaults.customTip
    || (form.blogPost?.id || null) !== (defaults.blogPost?.id || null)
    || form.customerHome !== defaults.customerHome,
  );
}

export function useClearLawnDraftOnSave(service, submission) {
  const serviceId = service?.id;
  const saved = Boolean(submission?.done || submission?.staged);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  useEffect(() => {
    if (saved) clearLawnFastDraft(serviceId);
  }, [serviceId, saved]);
  return savedRef;
}

function isLawnDraftDirty({ form, defaults, gaugeHeightIn, weedArea, weedPlaces, visitArea, productEdits }) {
  return Boolean(
    hasFormChanges(form, defaults)
    || gaugeHeightIn != null
    || String(weedArea || '').trim()
    || (Array.isArray(weedPlaces) ? weedPlaces.length > 0 : Boolean(weedPlaces))
    || visitArea != null
    || productEdits,
  );
}

function resolveDraftControl({ service, serviceId, skip, submission, saved }) {
  return {
    serviceId: serviceId ?? service?.id,
    skip: skip ?? Boolean(service?.restoredFromUndo),
    saved: saved ?? Boolean(submission?.done || submission?.staged),
  };
}

export default function useLawnFastDraft(opts) {
  const { defaults, form, gaugeHeightIn, weedArea, weedPlaces, visitArea, productEdits, savedRef, initialDraft, setVisitArea } = opts;
  const { serviceId, skip, saved } = resolveDraftControl(opts);
  useEffect(() => {
    if (initialDraft?.visitArea != null && typeof setVisitArea === 'function') setVisitArea(initialDraft.visitArea);
  }, [initialDraft, setVisitArea]);
  const payloadRef = useRef(null);
  const timerRef = useRef(null);
  const hadDraftRef = useRef(Boolean(initialDraft));

  const dirty = !skip && !saved && isLawnDraftDirty({ form, defaults, gaugeHeightIn, weedArea, weedPlaces, visitArea, productEdits });
  if (dirty) hadDraftRef.current = true;

  payloadRef.current = dirty
    ? { form, gaugeHeightIn, weedArea, weedPlaces, visitArea, productEdits }
    : null;

  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (savedRef?.current) {
      clearLawnFastDraft(serviceId);
      hadDraftRef.current = false;
      return;
    }
    if (payloadRef.current) {
      writeLawnFastDraft(serviceId, payloadRef.current);
      hadDraftRef.current = true;
    } else if (hadDraftRef.current) {
      clearLawnFormDraftOnly(serviceId);
      hadDraftRef.current = false;
    }
  }, [serviceId, savedRef]);

  useEffect(() => {
    if (skip || saved) {
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
      clearLawnFastDraft(serviceId);
      hadDraftRef.current = false;
      return undefined;
    }
    if (!dirty) {
      if (hadDraftRef.current) {
        clearLawnFormDraftOnly(serviceId);
        hadDraftRef.current = false;
      }
      return undefined;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (payloadRef.current) {
        writeLawnFastDraft(serviceId, payloadRef.current);
        hadDraftRef.current = true;
      }
    }, SAVE_DEBOUNCE_MS);
    return () => {
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    };
  }, [serviceId, skip, saved, dirty, form, gaugeHeightIn, weedArea, weedPlaces, visitArea, productEdits]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHide);
      flush();
    };
  }, [flush]);

  return { hasDraft: dirty, clear: () => clearLawnFastDraft(serviceId) };
}
