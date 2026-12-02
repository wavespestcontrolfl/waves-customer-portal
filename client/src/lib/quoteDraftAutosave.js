import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export const QUOTE_DRAFT_KEY_PREFIX = 'waves_quote_draft:';
export const QUOTE_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// Only safe, user-entered New Quote fields and their linked customer/lead IDs
// persist locally. Server-derived property measurements (homeSqFt, lotSqFt,
// stories, propertyType) are intentionally excluded so restoring a draft never
// bypasses enrichedProfile / footprintUnknown / suite / unit guards — when a
// restored draft carries an address, the builder re-runs Property Lookup to
// restore full verified provenance. Per-job safety confirmations and internal
// flags also never auto-restore across sessions.
export const QUOTE_DRAFT_PERSISTED_KEYS = [
  'customerId',
  'leadId',
  'propertyId',
  'address',
  'customerName',
  'customerPhone',
  'customerEmail',
  'notes',
  'grassType',
  'lawnFreq',
  'pestFreq',
  'mosquitoProgram',
  'svcPest',
  'svcLawn',
  'svcMosquito',
  'svcTermiteBait',
  'svcTs',
  'svcInjection',
  'svcWdo',
  'svcRodentBait',
  'svcOnetimePest',
  'svcOnetimeLawn',
  'svcOnetimeMosquito',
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
  'svcTs',
  'svcInjection',
  'svcWdo',
  'svcRodentBait',
  'svcOnetimePest',
  'svcOnetimeLawn',
  'svcOnetimeMosquito',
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

export function pickQuoteDraftFields(form) {
  const picked = {};
  for (const key of QUOTE_DRAFT_PERSISTED_KEYS) {
    if (form && Object.prototype.hasOwnProperty.call(form, key)) {
      picked[key] = form[key];
    }
  }
  return picked;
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
    return { savedAt, form: pickQuoteDraftFields(form) };
  } catch {
    try { localStorage.removeItem(storageKey); } catch { /* storage unavailable */ }
    return null;
  }
}

export function saveQuoteDraft(scope, form, nowMs = Date.now()) {
  const storageKey = quoteDraftStorageKey(scope);
  if (!storageKey) return false;
  try {
    if (!hasMeaningfulQuoteDraft(form)) {
      localStorage.removeItem(storageKey);
      return false;
    }
    localStorage.setItem(
      storageKey,
      JSON.stringify({ savedAt: nowMs, form: pickQuoteDraftFields(form) }),
    );
    return true;
  } catch {
    return false;
  }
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

export function useQuoteDraftAutosave({
  editEstimateId,
  editMode,
  moveId,
  prefills,
  form,
  setForm,
  resetBlankForm,
  pendingAutoLookupRef,
  debounceMs = 200,
}) {
  const scope = useMemo(() => quoteDraftStaffScope(), []);
  const hasExternalSeed = Boolean(
    editEstimateId || moveId || (Array.isArray(prefills) && prefills.some(Boolean)),
  );
  const enabled = Boolean(scope && !hasExternalSeed && !editMode?.id);

  const [restoredAt, setRestoredAt] = useState(null);
  const hydratedRef = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const suppressedRef = useRef(false);
  const pendingFormRef = useRef(null);
  const timerRef = useRef(null);

  useEffect(() => {
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    if (!enabled) return;
    const saved = loadQuoteDraft(scope);
    if (!saved) return;
    if (saved.form.address && pendingAutoLookupRef) {
      pendingAutoLookupRef.current = String(saved.form.address).trim();
    }
    setForm((current) => ({ ...current, ...saved.form }));
    setRestoredAt(saved.savedAt);
  }, [enabled, pendingAutoLookupRef, scope, setForm]);

  useEffect(() => {
    if (!hydratedRef.current || !enabled) {
      pendingFormRef.current = null;
      return undefined;
    }
    if (suppressedRef.current) {
      suppressedRef.current = false;
      pendingFormRef.current = null;
      return undefined;
    }
    pendingFormRef.current = form;
    timerRef.current = setTimeout(() => {
      const latest = pendingFormRef.current;
      pendingFormRef.current = null;
      if (latest) saveQuoteDraft(scope, latest);
    }, debounceMs);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [debounceMs, enabled, form, scope]);

  // Flush pending edits on unmount (e.g. switching Pipeline tabs inside the
  // debounce window) as well as on document hide/pagehide, while respecting
  // explicit clearSavedDraft/discardSavedDraft calls.
  useEffect(() => {
    const flushPending = () => {
      if (enabledRef.current && pendingFormRef.current) {
        saveQuoteDraft(scope, pendingFormRef.current);
        pendingFormRef.current = null;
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
    pendingFormRef.current = null;
    clearQuoteDraft(scope);
    setRestoredAt(null);
  }, [scope]);

  const discardSavedDraft = useCallback(() => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm('Discard this restored quote draft?')) return;
    }
    clearSavedDraft();
    resetBlankForm?.();
  }, [clearSavedDraft, resetBlankForm]);

  return { restoredAt, clearSavedDraft, discardSavedDraft };
}

export function useAutoPropertyLookup({ editMode, address, pendingAddressRef, onLookup }) {
  const lookupRef = useRef(onLookup);
  lookupRef.current = onLookup;

  useEffect(() => {
    if (editMode?.id) return;
    const pending = String(pendingAddressRef?.current || '').trim();
    const current = String(address || '').trim();
    if (!pending || current !== pending) return;
    pendingAddressRef.current = '';
    void lookupRef.current?.();
  }, [address, editMode?.id, pendingAddressRef]);
}
