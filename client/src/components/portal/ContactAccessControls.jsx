import React, { useCallback, useState } from 'react';
import { COLORS as B, FONTS } from '../../theme-brand';

export function isContactSession(customer) {
  return Boolean(customer && customer.cancelled !== true && customer.actor?.kind === 'contact');
}

export function isFullAccessContact(customer) {
  return isContactSession(customer) && customer.actor?.accessLevel === 'full_access';
}

export function isViewOnlyContact(customer) {
  return isContactSession(customer) && !isFullAccessContact(customer);
}

export function canUseSavedCardWallet(customer) {
  return Boolean(customer && customer.cancelled !== true && customer.payerWalletLocked !== true);
}

export function isPayerWalletLocked(customer, autopay, cardsLocked = false) {
  return Boolean(customer?.payerWalletLocked || autopay?.payerWalletLocked || cardsLocked);
}

export function canManageHolderAccount(customer) {
  return Boolean(customer && customer.cancelled !== true && !isContactSession(customer));
}

export function applyContactPlanRestrictions(plans, contactSession) {
  if (!contactSession || !Array.isArray(plans)) return plans;
  return plans.map((t) => ({ ...t, canDecline: false }));
}

export function normalizeContactPhoneKey(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

export function readContactFullAccessMeta(data) {
  return {
    available: Boolean(data?.contactFullAccessAvailable),
    disclosureVersion: data?.fullAccessDisclosureVersion || null,
  };
}

export function savedFullAccessPhoneKeySet(contacts = []) {
  const keys = new Set();
  for (const c of (Array.isArray(contacts) ? contacts : [])) {
    if (c?.accessLevel !== 'full_access') continue;
    const key = normalizeContactPhoneKey(c.phone);
    if (key.length === 10) keys.add(key);
  }
  return keys;
}

export function savedFullAccessPhoneKeysByProperty(properties = []) {
  const map = {};
  for (const prop of (Array.isArray(properties) ? properties : [])) {
    if (prop?.id) map[prop.id] = savedFullAccessPhoneKeySet(prop.serviceContacts);
  }
  return map;
}

export function mergeSavedFullAccessKeys(prev, propertyPrefs, sameProfile, savedContacts) {
  const savedSet = savedFullAccessPhoneKeySet(savedContacts);
  const next = { ...prev };
  propertyPrefs.filter(sameProfile).forEach((p) => { next[p.id] = new Set(savedSet); });
  return next;
}

export function makeBlankServiceContact(fullAccessAvailable = false) {
  return {
    firstName: '',
    lastName: '',
    phone: '',
    email: '',
    ...(fullAccessAvailable ? { accessLevel: 'full_access' } : {}),
  };
}

export function effectiveContactAccessChoice(contact) {
  if (contact?.eligibleForFullAccess === false) return 'view_only';
  return contact?.accessLevel === 'full_access' ? 'full_access' : 'view_only';
}

export function needsFullAccessConsent(contacts = [], savedFullKeys = null, fullAccessAvailable = false) {
  if (!fullAccessAvailable) return false;
  const saved = savedFullKeys instanceof Set ? savedFullKeys : new Set();
  return (Array.isArray(contacts) ? contacts : []).some((c) => {
    const key = normalizeContactPhoneKey(c?.phone);
    if (!String(c?.phone || '').trim()) return false;
    if (effectiveContactAccessChoice(c) !== 'full_access') return false;
    return key.length !== 10 || !saved.has(key);
  });
}

export function buildServiceContactsSavePayload(contacts = [], { contactConsent, fullAccessConsent, fullAccessMeta } = {}) {
  const fullAvailable = Boolean(fullAccessMeta?.available);
  const serviceContacts = (Array.isArray(contacts) ? contacts : []).map((c) => ({
    firstName: c.firstName || '',
    lastName: c.lastName || '',
    phone: c.phone || '',
    email: c.email || '',
    ...(fullAvailable ? { accessLevel: effectiveContactAccessChoice(c) } : {}),
  }));
  return {
    serviceContacts,
    serviceContactsConsent: Boolean(contactConsent),
    ...(fullAvailable ? {
      serviceContactsFullAccessConsent: Boolean(fullAccessConsent),
      fullAccessDisclosureVersion: fullAccessMeta.disclosureVersion || undefined,
    } : {}),
  };
}

export function contactSaveValidationError(rawContacts, { contactConsent, fullAccessConsent, savedKeys, fullAccessAvailable }) {
  const hasPhone = (Array.isArray(rawContacts) ? rawContacts : []).some((c) => String(c?.phone || '').trim());
  if (hasPhone && !contactConsent) {
    return 'Please confirm the text-message consent statement before saving a contact with a phone number.';
  }
  if (needsFullAccessConsent(rawContacts, savedKeys, fullAccessAvailable) && !fullAccessConsent) {
    return 'Please confirm the full-access billing authorization before saving a full-access contact.';
  }
  return '';
}

export function contactSaveErrorMessage(err, offlineFallback) {
  if ((err?.status === 400 || err?.status === 409) && err?.message) return err.message;
  return offlineFallback;
}

export function resolveBillingWalletTiles({ payerWalletLocked, cancelledAccount, autopayTile, defaultMethodLabel, cardsCount }) {
  if (payerWalletLocked) {
    return [
      { label: 'Auto Pay', value: 'Managed by payer', sub: 'Third-party billing' },
      { label: 'Default method', value: '—', sub: 'Managed by payer' },
    ];
  }
  const methodTile = cancelledAccount
    ? { label: 'Default method', value: '—', sub: 'Not shown' }
    : { label: 'Default method', value: defaultMethodLabel, sub: cardsCount ? `${cardsCount} saved` : 'None saved' };
  return [autopayTile, methodTile];
}

export function HolderOnlySection({ customer, children }) {
  if (isContactSession(customer)) return null;
  return children;
}

export function BillingPaymentMethodsGate({ locked, children }) {
  return locked ? <PayerWalletLockedBanner /> : children;
}

export function useBillingWalletAccess(customer, autopay) {
  const cancelledAccount = customer?.cancelled === true;
  const [cardsPayerLocked, setCardsPayerLocked] = useState(() => !canUseSavedCardWallet(customer) && !cancelledAccount);
  const payerWalletLocked = isPayerWalletLocked(customer, autopay, cardsPayerLocked);
  return {
    cancelledAccount,
    holderBilling: canManageHolderAccount(customer),
    payerWalletLocked,
    walletWritable: !cancelledAccount && !payerWalletLocked,
    setCardsPayerLocked,
  };
}

export function useContactFullAccessEditor() {
  const [fullAccessConsent, setFullAccessConsent] = useState({});
  const [meta, setMeta] = useState({ available: false, disclosureVersion: null });
  const [savedKeys, setSavedKeys] = useState({});

  const hydrateFromPropertyPrefs = useCallback((data) => {
    setMeta(readContactFullAccessMeta(data));
    setSavedKeys(savedFullAccessPhoneKeysByProperty(data?.properties || []));
  }, []);

  const clearConsent = useCallback((propertyId) => {
    setFullAccessConsent((prev) => (prev[propertyId] ? { ...prev, [propertyId]: false } : prev));
  }, []);

  const setConsent = useCallback((propertyId, checked) => {
    setFullAccessConsent((prev) => ({ ...prev, [propertyId]: checked }));
  }, []);

  const recordSaved = useCallback((propertyId, propertyPrefs, sameProfile, nextContacts) => {
    setSavedKeys((prev) => mergeSavedFullAccessKeys(prev, propertyPrefs, sameProfile, nextContacts));
    setFullAccessConsent((prev) => ({ ...prev, [propertyId]: false }));
  }, []);

  return {
    meta,
    savedKeys,
    fullAccessConsent,
    hydrateFromPropertyPrefs,
    clearConsent,
    setConsent,
    recordSaved,
  };
}

const ACCESS_OPTIONS = [
  { value: 'full_access', title: 'Full access', sub: 'Visits, property & billing' },
  { value: 'view_only', title: 'Visit alerts only', sub: 'Texts & view-only visits' },
];

export function ContactAccessSlotControl({ available = true, contact, propertyId, index, disabled = false, muted = '#475569', onChange }) {
  if (!available) return null;
  const ineligible = contact?.eligibleForFullAccess === false;
  const selected = effectiveContactAccessChoice(contact);
  const labelId = `svc-contact-access-label-${propertyId}-${index}`;
  return (
    <div style={{ marginTop: 10 }}>
      <div id={labelId} style={{ fontSize: 14, fontWeight: 700, color: muted, marginBottom: 6 }}>
        App access
      </div>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}
      >
        {ACCESS_OPTIONS.map((opt) => {
          const isSelected = selected === opt.value;
          const optDisabled = disabled || (opt.value === 'full_access' && ineligible);
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={isSelected}
              disabled={optDisabled}
              onClick={() => { if (!optDisabled) onChange(opt.value); }}
              className="waves-focus-ring"
              style={{
                textAlign: 'left',
                padding: '10px 12px',
                minHeight: 44,
                borderRadius: 8,
                border: `1.5px solid ${isSelected ? B.glassNavy : '#D8D0C0'}`,
                background: isSelected ? '#F2F7FB' : '#fff',
                color: optDisabled ? '#94A3B8' : B.glassNavy,
                cursor: optDisabled ? 'not-allowed' : 'pointer',
                opacity: optDisabled ? 0.65 : 1,
                fontFamily: FONTS.body,
                display: 'grid',
                gap: 2,
              }}
            >
              <span style={{ fontSize: 14, fontWeight: 700, lineHeight: 1.25 }}>{opt.title}</span>
              <span style={{ fontSize: 14, color: optDisabled ? '#94A3B8' : muted, lineHeight: 1.3 }}>{opt.sub}</span>
            </button>
          );
        })}
      </div>
      {ineligible && (
        <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.4 }}>
          Tenants and managed-property contacts can receive visit alerts only.
        </div>
      )}
    </div>
  );
}

export function ContactFullAccessConsentBox({ contacts, savedKeys, available = false, propertyId, checked, disabled = false, onChange }) {
  if (!needsFullAccessConsent(contacts, savedKeys, available)) return null;
  return (
    <label
      htmlFor={`svc-contact-full-access-consent-${propertyId}`}
      data-testid="contact-full-access-consent"
      style={{
        display: 'flex',
        gap: 10,
        alignItems: 'flex-start',
        margin: '0 0 12px',
        padding: '12px 14px',
        borderRadius: 8,
        background: '#FAF8F3',
        border: '1px solid #D8D0C0',
        cursor: disabled ? 'default' : 'pointer',
      }}
    >
      <input
        id={`svc-contact-full-access-consent-${propertyId}`}
        type="checkbox"
        checked={Boolean(checked)}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        className="waves-focus-ring"
        style={{ width: 20, height: 20, marginTop: 2, accentColor: B.glassNavy, flexShrink: 0 }}
      />
      <span style={{ fontSize: 14, color: B.grayDark, lineHeight: 1.5 }}>
        I authorize anyone marked Full access above to manage visits, property details, billing, Auto Pay, and add-on services using my saved payment method. Waves will email me when they make billing changes. They cannot cancel my plan, delete my account, or sign agreements.
      </span>
    </label>
  );
}

export function PayerWalletLockedBanner() {
  return (
    <div
      role="status"
      data-testid="payer-wallet-locked-banner"
      style={{
        padding: '14px 16px',
        borderRadius: 8,
        background: '#FAF8F3',
        border: '1px solid #D8D0C0',
        color: B.glassNavy,
      }}
    >
      <div style={{ fontSize: 15, fontWeight: 700, lineHeight: 1.3 }}>
        Managed by property payer
      </div>
      <div style={{ marginTop: 4, fontSize: 14, color: '#475569', lineHeight: 1.45 }}>
        Billing and payment methods are managed by the property payer for this account. Contact the Waves office if payment settings need to change.
      </div>
    </div>
  );
}
