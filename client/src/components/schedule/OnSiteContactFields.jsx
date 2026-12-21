import { useState } from 'react';
import { Button, Input, Select, UiSurface } from '../ui';

export const ONSITE_ROLE_OPTIONS = [
  { value: '', label: 'Role (optional)' },
  { value: 'listing_agent', label: 'Listing agent' },
  { value: 'buyers_agent', label: "Buyer's agent" },
  { value: 'property_manager', label: 'Property manager' },
  { value: 'tenant', label: 'Tenant' },
  { value: 'relative', label: 'Relative / family' },
  { value: 'house_sitter', label: 'House sitter' },
  { value: 'contractor', label: 'Contractor' },
  { value: 'other', label: 'Other' },
];

const EMPTY_CONTACT = { name: '', phone: '', role: '', autoText: false };
const VALID_ROLE_VALUES = new Set(ONSITE_ROLE_OPTIONS.map((o) => o.value).filter(Boolean));

export function normalizeOnSiteDraft(contact) {
  if (!contact || typeof contact !== 'object') return { ...EMPTY_CONTACT };
  return {
    name: String(contact.name || ''),
    phone: String(contact.phone || ''),
    role: String(contact.role || ''),
    autoText: contact.autoText === true,
  };
}

export function isOnSiteDraftEmpty(draft) {
  if (!draft) return true;
  return !String(draft.name || '').trim() && !String(draft.phone || '').trim() && !String(draft.role || '').trim();
}

export function optionalOnSiteField(payload) {
  return payload ? { onSiteContact: payload } : {};
}

export function changedOnSitePatch(draft, initialJson) {
  const next = onSiteContactPayload(draft);
  return JSON.stringify(next) !== initialJson ? { onSiteContact: next } : {};
}

export function onSiteContactPayload(draft) {
  if (isOnSiteDraftEmpty(draft)) return null;
  return {
    name: String(draft.name || '').trim(),
    phone: String(draft.phone || '').trim(),
    role: String(draft.role || '').trim() || null,
    ...(draft.autoText === true ? { autoText: true } : {}),
  };
}

export function savedServiceContactsOf(customer) {
  if (!customer || typeof customer !== 'object') return [];
  const slots = [
    [customer.serviceContactName ?? customer.service_contact_name, customer.serviceContactPhone ?? customer.service_contact_phone, customer.serviceContactRole ?? customer.service_contact_role],
    [customer.serviceContact2Name ?? customer.service_contact2_name, customer.serviceContact2Phone ?? customer.service_contact2_phone, customer.serviceContact2Role ?? customer.service_contact2_role],
    [customer.serviceContact3Name ?? customer.service_contact3_name, customer.serviceContact3Phone ?? customer.service_contact3_phone, customer.serviceContact3Role ?? customer.service_contact3_role],
  ];
  return slots
    .map(([name, phone, role]) => ({
      name: String(name || '').trim(),
      phone: String(phone || '').trim(),
      role: String(role || '').trim().toLowerCase(),
    }))
    .filter((s) => s.phone);
}

function SavedContactFillBar({ savedContacts, disabled, onSelect }) {
  if (!savedContacts.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 mb-3">
      <span className="text-14 text-ink-secondary">Fill once:</span>
      {savedContacts.map((sc, idx) => (
        <Button
          key={`${sc.phone}-${idx}`}
          type="button"
          disabled={disabled}
          onClick={() => onSelect(sc)}
          className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
        >
          {sc.name || sc.phone}
        </Button>
      ))}
    </div>
  );
}

function OnSiteContactInputs({ draft, disabled, idPrefix, onField }) {
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 mb-3">
        <div>
          <label htmlFor={`${idPrefix}-name`} className="block text-14 font-medium text-ink-primary mb-1">Name</label>
          <Input
            id={`${idPrefix}-name`} type="text" value={draft.name}
            onChange={(e) => onField('name', e.target.value)} disabled={disabled}
            maxLength={120} placeholder="Chris Carter"
          />
        </div>
        <div>
          <label htmlFor={`${idPrefix}-phone`} className="block text-14 font-medium text-ink-primary mb-1">Phone</label>
          <Input
            id={`${idPrefix}-phone`} type="tel" value={draft.phone}
            onChange={(e) => onField('phone', e.target.value)} disabled={disabled}
            placeholder="(941) 555-0100"
          />
        </div>
      </div>
      <div style={{ marginBottom: 6 }}>
        <label htmlFor={`${idPrefix}-role`} className="block text-14 font-medium text-ink-primary mb-1">Role</label>
        <Select
          id={`${idPrefix}-role`} value={draft.role}
          onChange={(e) => onField('role', e.target.value)} disabled={disabled}
        >
          {ONSITE_ROLE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </Select>
      </div>
    </>
  );
}

function OnSiteAutoTextToggle({ checked, disabled, mode, idPrefix, onToggle }) {
  return (
    <label
      htmlFor={`${idPrefix}-auto-text`}
      data-testid={`${idPrefix}-auto-text-toggle`}
      style={{ display: 'flex', alignItems: 'flex-start', gap: 8, margin: '8px 0 6px', cursor: disabled ? 'default' : 'pointer' }}
    >
      <input
        id={`${idPrefix}-auto-text`}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onToggle(e.target.checked)}
        className="mt-0.5 w-5 h-5 shrink-0 accent-[var(--waves-ocean)]"
      />
      <span className="text-16 text-ink-primary leading-snug">
        Auto-send appointment reminders &amp; on-the-way map link to this contact
        <span className="block text-14 text-ink-secondary mt-1">
          {mode === 'edit'
            ? 'Applies to upcoming reminders and on-the-way map link for this visit (saving never sends an immediate text).'
            : 'Single visit only. Informational texts and map-only link — no invoices or account details.'}
        </span>
      </span>
    </label>
  );
}

const hasPartialOnSiteInput = (draft) => Boolean(String(draft.name || '').trim()) !== Boolean(String(draft.phone || '').trim());
const onSiteHelperCopy = (autoTextsEnabled, autoText) => (
  autoTextsEnabled && autoText
    ? 'Single visit only. Uncheck above to keep manual Call/Text only.'
    : 'Single visit only. Saving never texts this person.'
);

const phoneDigitsOf = (value) => String(value || '').replace(/\D/g, '').slice(-10);

export default function OnSiteContactFields(props) {
  const { value, onChange, savedContacts, disabled, hidden, autoTextsEnabled, mode, idPrefix } = props;
  const prefix = idPrefix || 'onsite-contact';
  const draft = normalizeOnSiteDraft(value);
  const hasAny = !isOnSiteDraftEmpty(draft);
  const [expanded, setExpanded] = useState(hasAny);
  if (hidden) return null;
  const isOpen = expanded || hasAny;
  const setField = (key, nextVal) => {
    const phoneChanged = key === 'phone' && phoneDigitsOf(nextVal) !== phoneDigitsOf(draft.phone);
    onChange?.({ ...draft, [key]: nextVal, ...(phoneChanged ? { autoText: false } : {}) });
  };
  const applySaved = (saved) => {
    setExpanded(true);
    const nextPhone = saved.phone || '';
    const phoneChanged = phoneDigitsOf(nextPhone) !== phoneDigitsOf(draft.phone);
    onChange?.({
      name: saved.name || '',
      phone: nextPhone,
      role: VALID_ROLE_VALUES.has(saved.role) ? saved.role : '',
      autoText: phoneChanged ? false : draft.autoText,
    });
  };
  const clearAll = () => { onChange?.({ ...EMPTY_CONTACT }); setExpanded(false); };

  if (!isOpen) {
    return (
      <div style={{ marginBottom: 12 }}>
        <Button
          type="button" disabled={Boolean(disabled)} onClick={() => setExpanded(true)}
          density="touch" className="w-full whitespace-normal"
        >
          + Add on-site contact (this visit only)
        </Button>
      </div>
    );
  }

  return (
    <UiSurface density="touch"
      data-testid={`${prefix}-section`}
      className="mb-3 px-3 pb-3 pt-1 rounded-[14px] border border-[var(--border-default)] bg-surface-page"
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <div className="text-16 font-semibold text-ink-primary">On-site contact (this visit only)</div>
        <Button
          type="button" disabled={Boolean(disabled)} onClick={clearAll}
          variant="ghost" className="shrink-0"
        >
          {hasAny ? 'Clear' : 'Hide'}
        </Button>
      </div>
      <SavedContactFillBar savedContacts={savedContacts || []} disabled={Boolean(disabled)} onSelect={applySaved} />
      <OnSiteContactInputs draft={draft} disabled={Boolean(disabled)} idPrefix={prefix} onField={setField} />
      {autoTextsEnabled && (
        <OnSiteAutoTextToggle
          checked={draft.autoText}
          disabled={Boolean(disabled)}
          mode={mode || 'create'}
          idPrefix={prefix}
          onToggle={(next) => setField('autoText', next)}
        />
      )}
      {hasPartialOnSiteInput(draft) && (
        <div role="status" className="text-14 text-alert-fg mb-1">
          Enter both name and phone to save an on-site contact.
        </div>
      )}
      <div className="text-14 text-ink-secondary">{onSiteHelperCopy(autoTextsEnabled, draft.autoText)}</div>
    </UiSurface>
  );
}
