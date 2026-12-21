// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import AddressAutocomplete, { sameAutocompleteAddress } from '../AddressAutocomplete';
import { ActionFeedback, Button, Checkbox, Field, Input } from '../ui';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { WALKUP_INTAKE_DRAFT_PREFIX, getAdminAuthToken } from '../../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
export const WALKUP_DRAFT_KEY = 'waves_walkup_intake_draft_v1';
export const WALKUP_DRAFT_TTL_MS = 15 * 60 * 1000;

function resolveStaffDraftScope(staffId) {
  const direct = typeof staffId === 'string' ? staffId.trim() : '';
  if (direct) return direct;
  try {
    const token = getAdminAuthToken();
    const parts = String(token || '').split('.');
    if (parts.length === 3 && parts[1]) {
      const seg = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const parsed = JSON.parse(atob(seg.padEnd(Math.ceil(seg.length / 4) * 4, '=')));
      const fromJwt = String(parsed?.technicianId || parsed?.id || parsed?.sub || '').trim();
      if (fromJwt) return fromJwt;
    }
  } catch {
    // Fall back to unauthenticated/sessionless scope.
  }
  return 'default';
}

export function walkupDraftStorageKey(staffId = '') {
  return `${WALKUP_INTAKE_DRAFT_PREFIX}${resolveStaffDraftScope(staffId)}`;
}

export const DEFAULT_WALKUP_CONSENT_VERSION = 'walkup_device_v1';
export const DEFAULT_WALKUP_CONSENT_TEXT =
  'By tapping Get my quote, you agree to our Terms of Service and Privacy Policy, and consent to receive automated service notifications and promotional offers via SMS and email. Consent is not a condition of purchase. Message frequency varies. Msg & data rates may apply. Text HELP for help, STOP to unsubscribe.';

function generateIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `wk-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function emptyDraft() {
  return {
    firstName: '',
    lastName: '',
    phone: '',
    email: '',
    address: '',
    unit: '',
    unitAddress: null,
    city: '',
    state: 'FL',
    zip: '',
    typedByTech: false,
    idempotencyKey: generateIdempotencyKey(),
  };
}

export function loadWalkupDraft(nowMs = Date.now(), staffId = '') {
  const scope = resolveStaffDraftScope(staffId);
  const key = `${WALKUP_INTAKE_DRAFT_PREFIX}${scope}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return emptyDraft();
    const parsed = JSON.parse(raw);
    const expired = !parsed || typeof parsed !== 'object' || nowMs - Number(parsed.savedAt || 0) > WALKUP_DRAFT_TTL_MS;
    const wrongStaff = parsed?.staffId && parsed.staffId !== scope;
    if (expired || wrongStaff) {
      localStorage.removeItem(key);
      return emptyDraft();
    }
    return {
      ...emptyDraft(),
      ...parsed.fields,
      idempotencyKey: parsed.fields?.idempotencyKey || generateIdempotencyKey(),
    };
  } catch {
    return emptyDraft();
  }
}

export function clearWalkupDraft(staffId = '') {
  try {
    localStorage.removeItem(walkupDraftStorageKey(staffId));
    localStorage.removeItem(WALKUP_DRAFT_KEY);
  } catch {
    // Ignore storage unavailability.
  }
}

function saveWalkupDraft(fields, staffId = '') {
  const scope = resolveStaffDraftScope(staffId);
  try {
    localStorage.setItem(
      `${WALKUP_INTAKE_DRAFT_PREFIX}${scope}`,
      JSON.stringify({ savedAt: Date.now(), staffId: scope, fields }),
    );
  } catch {
    // Ignore quota errors on restricted devices.
  }
}

function useBlockBackNavigation(active) {
  useEffect(() => {
    if (!active || typeof window === 'undefined' || !window.history?.pushState) return undefined;
    try {
      window.history.replaceState({ ...(window.history.state || {}), walkupLocked: true }, '');
      window.history.pushState({ walkupLocked: true }, '');
    } catch {
      return undefined;
    }
    const onPopState = () => {
      try {
        window.history.pushState({ walkupLocked: true }, '');
      } catch {
        // Ignore history restriction.
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [active]);
}

function trimOptional(value) {
  const s = String(value || '').trim();
  return s || undefined;
}

function buildWalkupIntakePayload(draft, consentVersion) {
  return {
    idempotencyKey: draft.idempotencyKey,
    consentTextVersion: consentVersion,
    firstName: String(draft.firstName || '').trim(),
    lastName: String(draft.lastName || '').trim(),
    phone: String(draft.phone || '').trim(),
    email: trimOptional(draft.email),
    address: String(draft.address || '').trim(),
    unit: trimOptional(draft.unit),
    city: trimOptional(draft.city),
    state: trimOptional(draft.state),
    zip: trimOptional(draft.zip),
    typedByTech: draft.typedByTech === true,
  };
}

async function submitWalkupIntake(payload) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}/tech/walkup-estimates/intakes`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.intakeId) {
    throw new Error(data?.error || 'Could not save your details. Check your signal and tap Get my quote again.');
  }
  return data.intakeId;
}

function WalkupContactFields({ draft, setField, submitting }) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="First name" htmlFor="walkup-first-name" required>
          <Input
            id="walkup-first-name"
            name="firstName"
            autoComplete="given-name"
            className="min-h-[48px] text-16"
            value={draft.firstName}
            disabled={submitting}
            onChange={(e) => setField('firstName', e.target.value)}
            required
          />
        </Field>
        <Field label="Last name" htmlFor="walkup-last-name" required>
          <Input
            id="walkup-last-name"
            name="lastName"
            autoComplete="family-name"
            className="min-h-[48px] text-16"
            value={draft.lastName}
            disabled={submitting}
            onChange={(e) => setField('lastName', e.target.value)}
            required
          />
        </Field>
      </div>

      <Field label="Mobile phone" htmlFor="walkup-phone" required>
        <Input
          id="walkup-phone"
          name="phone"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          className="min-h-[48px] text-16"
          placeholder="(941) 555-0100"
          value={draft.phone}
          disabled={submitting}
          onChange={(e) => setField('phone', e.target.value)}
          required
        />
      </Field>

      <Field
        label={draft.typedByTech ? 'Email (required for email-only)' : 'Email'}
        htmlFor="walkup-email"
        required={draft.typedByTech}
      >
        <Input
          id="walkup-email"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          className="min-h-[48px] text-16"
          placeholder="you@example.com"
          value={draft.email}
          disabled={submitting}
          onChange={(e) => setField('email', e.target.value)}
          required={draft.typedByTech}
        />
      </Field>
    </>
  );
}

function WalkupAddressFields({ draft, setField, onAddressSelect, submitting }) {
  return (
    <>
      <Field label="Home address" htmlFor="walkup-address" required>
        <AddressAutocomplete
          id="walkup-address"
          name="address"
          value={draft.address}
          onChange={(val) => setField('address', val)}
          onSelect={onAddressSelect}
          appearance="admin"
          disabled={submitting}
          placeholder="123 Main St, Bradenton, FL"
          className="block box-border w-full min-h-[48px] rounded-[10px] border border-[var(--border-default)] bg-[var(--surface-primary)] px-3.5 text-16 text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--waves-ocean)]"
          required
        />
      </Field>

      <Field label="Unit / Apt (optional)" htmlFor="walkup-unit">
        <Input
          id="walkup-unit"
          name="unit"
          autoComplete="address-line2"
          className="min-h-[48px] text-16"
          placeholder="Apt, Suite, or Unit"
          value={draft.unit}
          disabled={submitting}
          onChange={(e) => setField('unit', e.target.value)}
        />
      </Field>

      <label className="flex items-start gap-3 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--surface-hover)] p-3.5 cursor-pointer min-h-[48px]">
        <Checkbox
          id="walkup-typed-by-tech"
          checked={draft.typedByTech}
          disabled={submitting}
          onChange={(e) => setField('typedByTech', e.target.checked)}
          className="mt-0.5 shrink-0"
        />
        <span className="text-14 text-[var(--text-primary)] leading-snug">
          <span className="font-medium block">I&apos;m typing for them</span>
          <span className="text-[var(--text-secondary)]">
            Sends the quote by email only (no SMS consent captured on device).
          </span>
        </span>
      </label>
    </>
  );
}

function WalkupHandBackScreen({ onBuildEstimate }) {
  return (
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-6 px-5 py-8 text-center">
      <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-6 space-y-3">
        <h1 className="text-24 font-semibold text-[var(--text-primary)]">
          Hand the phone back
        </h1>
        <p className="text-16 text-[var(--text-secondary)] leading-relaxed">
          Your info is saved. Hand the phone back to your Waves Pest Control technician to build your quote.
        </p>
      </div>
      <Button
        type="button"
        variant="primary"
        className="w-full min-h-[48px] text-16 font-semibold"
        onClick={onBuildEstimate}
      >
        Build estimate
      </Button>
    </div>
  );
}

function WalkupIntakeFormBody({
  draft,
  error,
  submitting,
  consentText,
  setField,
  onAddressSelect,
  onCancel,
  onSubmit,
}) {
  return (
    <form onSubmit={onSubmit} className="mx-auto flex w-full max-w-md flex-col gap-4 px-5 pb-8">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-22 font-semibold text-[var(--text-primary)]">Waves Pest Control</h1>
        <Button type="button" variant="ghost" className="min-h-[44px]" onClick={onCancel} disabled={submitting}>
          Cancel
        </Button>
      </div>

      {error && <ActionFeedback error>{error}</ActionFeedback>}

      <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-4">
        <div className="space-y-4">
          <WalkupContactFields draft={draft} setField={setField} submitting={submitting} />
          <WalkupAddressFields
            draft={draft}
            setField={setField}
            onAddressSelect={onAddressSelect}
            submitting={submitting}
          />
        </div>
      </div>

      <Button
        type="submit"
        variant="primary"
        loading={submitting}
        disabled={submitting}
        className="w-full min-h-[48px] text-16 font-semibold"
      >
        Get my quote
      </Button>

      <p className="text-14 text-[var(--text-secondary)] leading-relaxed text-center m-0">
        {consentText}
      </p>
    </form>
  );
}

function previousAddressForUnit(prev) {
  if (prev.unitAddress) return prev.unitAddress;
  const line1 = prev.address.split(',')[0].trim();
  return line1 ? { line1, city: prev.city, state: prev.state, zip: prev.zip } : null;
}

function pickOptionalField(nextValue, prevValue, keep) {
  if (nextValue) return nextValue;
  return keep ? prevValue : '';
}

function applyWalkupAddressSelection(prev, parts) {
  const prevAddr = previousAddressForUnit(prev);
  const keepUnit = !prevAddr || sameAutocompleteAddress(prevAddr, parts);
  const address = parts.formatted || parts.line1 || prev.address;
  return {
    ...prev,
    address,
    unit: pickOptionalField(parts.line2, prev.unit, keepUnit),
    unitAddress: {
      line1: parts.line1 || address,
      city: parts.city || '',
      state: parts.state || '',
      zip: parts.zip || '',
    },
    city: pickOptionalField(parts.city, prev.city, keepUnit),
    state: pickOptionalField(parts.state, prev.state, keepUnit) || 'FL',
    zip: pickOptionalField(parts.zip, prev.zip, keepUnit),
  };
}

function useWalkupIntakeState(open, consentVersion, staffId) {
  const [draft, setDraft] = useState(() => loadWalkupDraft(Date.now(), staffId));
  const [step, setStep] = useState('form');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submittedIntakeId, setSubmittedIntakeId] = useState(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!open) return;
    setDraft(loadWalkupDraft(Date.now(), staffId));
    setStep('form');
    setError('');
    setSubmittedIntakeId(null);
  }, [open, staffId]);

  const setField = (key, value) => {
    setError('');
    setDraft((prev) => {
      const next = { ...prev, [key]: value };
      saveWalkupDraft(next, staffId);
      return next;
    });
  };

  const handleAddressSelect = (parts) => {
    setError('');
    setDraft((prev) => {
      const next = applyWalkupAddressSelection(prev, parts);
      saveWalkupDraft(next, staffId);
      return next;
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const intakeId = await submitWalkupIntake(buildWalkupIntakePayload(draft, consentVersion));
      clearWalkupDraft(staffId);
      if (!mountedRef.current) return;
      setSubmittedIntakeId(intakeId);
      setStep('handback');
    } catch (err) {
      if (mountedRef.current) {
        setError(err?.message || 'Weak signal. Your details are still here — try again.');
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return { draft, step, submitting, error, submittedIntakeId, setField, handleAddressSelect, handleSubmit };
}

export default function TechWalkupHandPhoneFlow({
  open,
  setup = null,
  staffId = '',
  onClose,
  onProceedToEstimate,
}) {
  const consentVersion = setup?.consentVersion || DEFAULT_WALKUP_CONSENT_VERSION;
  const consentText = setup?.consentText || DEFAULT_WALKUP_CONSENT_TEXT;
  const state = useWalkupIntakeState(open, consentVersion, staffId);

  useLockBodyScroll(open);
  useBlockBackNavigation(open);

  if (!open) return null;

  const handleCancel = () => {
    if (state.submitting) return;
    clearWalkupDraft(staffId);
    onClose?.();
  };

  const overlay = (
    <div
      className="admin-shell-v2 fixed inset-0 z-[200] flex flex-col bg-[var(--surface-page)] text-[var(--text-primary)] overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-label={state.step === 'handback' ? 'Hand the phone back' : 'Get your quote'}
      style={{
        paddingTop: 'calc(16px + env(safe-area-inset-top, 0px))',
        paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))',
      }}
    >
      {state.step === 'handback' ? (
        <WalkupHandBackScreen onBuildEstimate={() => onProceedToEstimate?.(state.submittedIntakeId)} />
      ) : (
        <WalkupIntakeFormBody
          draft={state.draft}
          error={state.error}
          submitting={state.submitting}
          consentText={consentText}
          setField={state.setField}
          onAddressSelect={state.handleAddressSelect}
          onCancel={handleCancel}
          onSubmit={state.handleSubmit}
        />
      )}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay;
}
