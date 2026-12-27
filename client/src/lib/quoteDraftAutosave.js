import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { dropSavedFill } from './savedPropertyFacts';

export const QUOTE_DRAFT_KEY_PREFIX = 'waves_quote_draft:';
export const QUOTE_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// Only safe, user-entered New Quote fields, their linked customer/lead IDs,
// and the top 4 residential plans WITH all of their non-safety treatment
// options persist locally. Server-derived property measurements (homeSqFt,
// lotSqFt, stories, propertyType) are excluded so restoring a draft never
// bypasses enrichedProfile / footprintUnknown / suite / unit guards — when a
// restored draft carries an address, the builder re-runs Property Lookup for
// fresh verified provenance. Specialty/one-time toggles with separate
// sub-options (e.g. otLawnType, palm/T&S/WDO/exclusion configs) and per-job
// safety confirmations are also excluded so no restored service silently
// reverts to a default treatment option.
export const QUOTE_DRAFT_PERSISTED_KEYS = [
  'customerId',
  'leadId',
  'propertyId',
  'leadServiceInterest',
  'address',
  'customerName',
  'customerPhone',
  'customerEmail',
  'notes',
  'clientNoteShown',
  'grassType',
  'lawnFreq',
  'pestFreq',
  'mosquitoProgram',
  'mosquitoStationCount',
  'mosquitoDunkCount',
  'termiteBaitSystem',
  'termiteMonitoringTier',
  'termiteBondTerm',
  'termiteOwnership',
  'termiteScope',
  'svcPest',
  'svcLawn',
  'svcMosquito',
  'svcTermiteBait',
];

const TEXT_SIGNAL_KEYS = [
  'customerId',
  'leadId',
  'address',
  'customerName',
  'customerPhone',
  'customerEmail',
  'notes',
];

const SERVICE_SIGNAL_KEYS = [
  'svcPest',
  'svcLawn',
  'svcMosquito',
  'svcTermiteBait',
];

function decodeJwtScope(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    const segment = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, '=')));
    const candidate = payload?.id || payload?.sub || payload?.email || '';
    const trimmed = String(candidate).trim().toLowerCase();
    return trimmed || null;
  } catch {
    return null;
  }
}

export function quoteDraftStaffScope() {
  try {
    const token = localStorage.getItem('waves_admin_token');
    if (!token) return null;
    const rawUser = localStorage.getItem('waves_admin_user');
    if (rawUser) {
      const user = JSON.parse(rawUser);
      const id = String(user?.id || user?.email || '').trim().toLowerCase();
      if (id) return id;
    }
    return decodeJwtScope(token) || 'session';
  } catch {
    return null;
  }
}

export function quoteDraftStorageKey(scope) {
  return scope ? `${QUOTE_DRAFT_KEY_PREFIX}${scope}` : null;
}

// The restored draft looks the property up again: a grass staff picked must stay over the one on file, and one that
// came from the file is left for that lookup to fill.
export function pickQuoteDraftFields(draft) {
  const form = draft && dropSavedFill(draft);
  const picked = form?._manualFields?.includes('grassType') ? { _manualFields: ['grassType'] } : {};
  for (const key of QUOTE_DRAFT_PERSISTED_KEYS) {
    if (form && Object.prototype.hasOwnProperty.call(form, key)) {
      picked[key] = form[key];
    }
  }
  return picked;
}

function sanitizeDraftMeta(meta) {
  const linkedLead = meta?.linkedLead?.id
    ? { id: String(meta.linkedLead.id), name: String(meta.linkedLead.name || '(no name)') }
    : null;
  const pickedContact = {
    customerPhone: String(meta?.pickedContact?.customerPhone || ''),
    customerEmail: String(meta?.pickedContact?.customerEmail || ''),
  };
  return { linkedLead, pickedContact };
}

export function hasMeaningfulQuoteDraft(form) {
  if (!form || typeof form !== 'object') return false;
  if (TEXT_SIGNAL_KEYS.some((key) => String(form[key] || '').trim().length > 0)) return true;
  return SERVICE_SIGNAL_KEYS.some((key) => form[key] === true);
}

export function loadQuoteDraft(scope, nowMs = Date.now()) {
  const storageKey = quoteDraftStorageKey(scope);
  if (!storageKey) return null;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const savedAt = Number(parsed?.savedAt);
    const form = parsed?.form;
    if (!Number.isFinite(savedAt) || nowMs - savedAt > QUOTE_DRAFT_TTL_MS || nowMs < savedAt - 60000) {
      localStorage.removeItem(storageKey);
      return null;
    }
    if (!form || typeof form !== 'object' || !hasMeaningfulQuoteDraft(form)) {
      localStorage.removeItem(storageKey);
      return null;
    }
    return {
      savedAt,
      form: pickQuoteDraftFields(form),
      meta: sanitizeDraftMeta(parsed?.meta),
    };
  } catch {
    try { localStorage.removeItem(storageKey); } catch { /* storage unavailable */ }
    return null;
  }
}

export function saveQuoteDraft(scope, form, nowMs = Date.now(), meta = null) {
  const storageKey = quoteDraftStorageKey(scope);
  if (!storageKey) return false;
  try {
    if (!hasMeaningfulQuoteDraft(form)) {
      localStorage.removeItem(storageKey);
      return false;
    }
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        savedAt: nowMs,
        form: pickQuoteDraftFields(form),
        meta: sanitizeDraftMeta(meta),
      }),
    );
    return true;
  } catch {
    return false;
  }
}

function saveQuoteDraftIfActiveSession(scope, form, meta) {
  // Recheck live session scope before writing so a logout/account switch inside
  // the debounce window can never recreate a wiped draft on unmount or hide.
  if (!scope || quoteDraftStaffScope() !== scope) return false;
  return saveQuoteDraft(scope, form, Date.now(), meta);
}

export function clearQuoteDraft(scope) {
  const storageKey = quoteDraftStorageKey(scope);
  if (!storageKey) return;
  try {
    localStorage.removeItem(storageKey);
  } catch { /* storage unavailable */ }
}

export function clearAllQuoteDrafts() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(QUOTE_DRAFT_KEY_PREFIX)) {
        localStorage.removeItem(key);
      }
    }
  } catch { /* storage unavailable */ }
}

function restoredPickedContact(saved) {
  const restoredPick = saved.meta?.pickedContact || { customerPhone: '', customerEmail: '' };
  const hasLink = Boolean(saved.form.customerId || saved.form.leadId);
  return {
    customerPhone: restoredPick.customerPhone || (hasLink ? saved.form.customerPhone || '' : ''),
    customerEmail: restoredPick.customerEmail || (hasLink ? saved.form.customerEmail || '' : ''),
  };
}

function restoredLinkedLead(saved) {
  if (saved.meta?.linkedLead && saved.form.leadId === saved.meta.linkedLead.id) {
    return saved.meta.linkedLead;
  }
  if (saved.form.leadId && !saved.form.customerId) {
    return { id: saved.form.leadId, name: saved.form.customerName || '(no name)' };
  }
  return null;
}

export function useQuoteDraftAutosave({
  editEstimateId,
  editMode,
  moveId,
  prefills,
  form,
  setForm,
  linkedLead = null,
  setLinkedLead,
  pickedContactRef,
  pendingAutoLookupRef,
  // False for a quote that starts with given values: it must not open the
  // unsent draft on top of them, nor replace that draft before an edit.
  restoreSaved = true,
  debounceMs = 200,
}) {
  const scope = useMemo(() => quoteDraftStaffScope(), []);
  const hasExternalSeed = Boolean(
    editEstimateId || moveId || (Array.isArray(prefills) && prefills.some(Boolean)),
  );
  // Only a blank New Quote session owns the local draft slot. Opening an
  // existing estimate, move, or externally prefilled quote must never hydrate
  // from or delete an unrelated unsent New Quote draft.
  const ownsDraftSlot = Boolean(scope && !hasExternalSeed);
  const enabled = Boolean(ownsDraftSlot && !editMode?.id);

  const [restoredAt, setRestoredAt] = useState(null);
  const hydratedRef = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const ownsDraftSlotRef = useRef(ownsDraftSlot);
  ownsDraftSlotRef.current = ownsDraftSlot;
  const suppressedRef = useRef(!restoreSaved);
  const pendingRef = useRef(null);
  const timerRef = useRef(null);

  useEffect(() => {
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    if (!enabled || !restoreSaved) return;
    const saved = loadQuoteDraft(scope);
    if (!saved) return;
    if (saved.form.address && pendingAutoLookupRef) {
      pendingAutoLookupRef.current = String(saved.form.address).trim();
    }
    if (pickedContactRef) {
      pickedContactRef.current = restoredPickedContact(saved);
    }
    const lead = restoredLinkedLead(saved);
    if (lead) setLinkedLead?.(lead);
    setForm((current) => ({ ...current, ...saved.form }));
    setRestoredAt(saved.savedAt);
  }, [enabled, pendingAutoLookupRef, pickedContactRef, restoreSaved, scope, setForm, setLinkedLead]);

  useEffect(() => {
    if (!hydratedRef.current || !enabled) {
      pendingRef.current = null;
      return undefined;
    }
    if (suppressedRef.current) {
      suppressedRef.current = false;
      pendingRef.current = null;
      return undefined;
    }
    const meta = {
      linkedLead,
      pickedContact: pickedContactRef?.current || { customerPhone: '', customerEmail: '' },
    };
    pendingRef.current = { form, meta };
    timerRef.current = setTimeout(() => {
      const latest = pendingRef.current;
      pendingRef.current = null;
      if (latest) saveQuoteDraftIfActiveSession(scope, latest.form, latest.meta);
    }, debounceMs);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [debounceMs, enabled, form, linkedLead, pickedContactRef, scope]);

  // Flush pending edits on unmount (e.g. switching Pipeline tabs inside the
  // debounce window) as well as on document hide/pagehide, while respecting
  // explicit clearSavedDraft calls and live session logout.
  useEffect(() => {
    const flushPending = () => {
      if (enabledRef.current && pendingRef.current) {
        const latest = pendingRef.current;
        pendingRef.current = null;
        saveQuoteDraftIfActiveSession(scope, latest.form, latest.meta);
      }
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flushPending();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', flushPending);
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', flushPending);
        document.removeEventListener('visibilitychange', onVisibility);
      }
      flushPending();
    };
  }, [scope]);

  const clearSavedDraft = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    suppressedRef.current = true;
    pendingRef.current = null;
    if (!ownsDraftSlotRef.current) return;
    clearQuoteDraft(scope);
    setRestoredAt(null);
  }, [scope]);

  return { restoredAt, clearSavedDraft };
}

export function useAutoPropertyLookup({
  editMode,
  address,
  enrichedProfile,
  pendingAddressRef,
  onLookup,
}) {
  const lookupRef = useRef(onLookup);
  lookupRef.current = onLookup;

  useEffect(() => {
    if (editMode?.id) return;
    // Wait until the address-change effect has cleared any previous property's
    // enrichedProfile so doLookup() cannot inherit a prior property's occupancyAnswer.
    if (enrichedProfile) return;
    const pending = String(pendingAddressRef?.current || '').trim();
    const current = String(address || '').trim();
    if (!pending || current !== pending) return;
    pendingAddressRef.current = '';
    void lookupRef.current?.();
  }, [address, editMode?.id, enrichedProfile, pendingAddressRef]);
}
