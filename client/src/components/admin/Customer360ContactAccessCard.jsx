import React, { useEffect, useRef, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import { ActionFeedback, Badge, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Input } from '../ui';

const ACCESS_LABELS = {
  none: 'No login',
  view_only: 'View only',
  full_access: 'Full access',
};

const ACCESS_CHOICES = [
  { value: 'none', title: 'No app login', desc: 'Texts/emails only; cannot sign into the app.' },
  { value: 'view_only', title: 'View only', desc: 'Visits, service reports, and own alert settings.' },
  { value: 'full_access', title: 'Full access', desc: 'Visits, property details, billing, Auto Pay, and add-ons.' },
];

const VERIFICATION_CHOICES = [
  { value: 'call_back', label: 'Called back primary phone' },
  { value: 'primary_email_reply', label: 'Reply from primary email' },
];

function contactSubline(contact) {
  if (contact.expired && contact.accessLevel !== 'full_access') {
    return 'Full access expired after 12 months inactive';
  }
  if (contact.accessLevel === 'full_access') {
    if (contact.grantedBy === 'admin') return 'Granted by office';
    if (contact.grantedBy === 'holder') return 'Granted by account holder';
    return 'Full portal access active';
  }
  if (!contact.phoneKey) return 'Phone number required for app login';
  if (!contact.eligibleForFullAccess) return 'Visit alerts only (tenant or managed-property slot)';
  return contact.accessLevel === 'view_only' ? 'Can view visits and service reports' : 'Cannot sign into the app';
}

function validateAccessSave(editing, nextLevel, verificationMethod, note) {
  if (nextLevel === 'full_access' && !editing.eligibleForFullAccess) {
    return 'Tenants and managed-property occupants cannot be granted full account access.';
  }
  if (nextLevel !== 'none' && !verificationMethod) {
    return 'Select how you verified the primary account holder.';
  }
  if (nextLevel !== 'none' && note.trim().length < 3) {
    return 'Enter a short verification note before saving.';
  }
  return '';
}

function buildAccessPayload(editing, nextLevel, verificationMethod, note) {
  const trimmedNote = note.trim();
  return {
    phone: editing.phone,
    accessLevel: nextLevel,
    ...(nextLevel !== 'none' ? { verificationMethod } : {}),
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };
}

function ContactAccessRow({ contact, onEdit }) {
  const displayName = contact.name || `Contact #${contact.slot}`;
  const badgeTone = contact.accessLevel === 'full_access' ? 'strong' : 'neutral';
  return (
    <div className="px-3 py-2.5 bg-zinc-50 border-hairline border-zinc-200 rounded-sm mb-1.5">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-label font-medium text-zinc-900 break-words">{displayName}</span>
            <Badge tone={badgeTone}>{ACCESS_LABELS[contact.accessLevel] || 'No login'}</Badge>
            {contact.role && (
              <span className="text-ui-caption text-ink-secondary capitalize">{String(contact.role).replace(/_/g, ' ')}</span>
            )}
          </div>
          {contact.phone && (
            <div className="text-ui-label text-ink-secondary break-all mt-0.5">{contact.phone}</div>
          )}
          <div className="text-ui-label text-ink-secondary mt-0.5">{contactSubline(contact)}</div>
        </div>
        {contact.phoneKey && (
          <Button
            variant="secondary"
            size="sm"
            className="self-start shrink-0"
            onClick={() => onEdit(contact)}
            aria-label={`Manage app access for ${displayName}`}
          >
            Manage app access
          </Button>
        )}
      </div>
    </div>
  );
}

function VerificationFields({ verificationMethod, note, saving, onMethodChange, onNoteChange }) {
  return (
    <>
      <fieldset className="border-0 p-0 m-0 space-y-2">
        <legend className="p-0 text-ui-label font-medium text-zinc-900 mb-1.5">
          Primary holder verification
        </legend>
        {VERIFICATION_CHOICES.map((opt) => (
          <label key={opt.value} className="flex items-center gap-2.5 text-ui-label text-zinc-900 cursor-pointer">
            <input
              type="radio"
              name="contact-verification-method"
              value={opt.value}
              checked={verificationMethod === opt.value}
              disabled={saving}
              onChange={() => onMethodChange(opt.value)}
              className="h-4 w-4 accent-zinc-900"
            />
            <span>{opt.label}</span>
          </label>
        ))}
      </fieldset>
      <label className="block">
        <span className="text-ui-label font-medium text-zinc-900 block mb-1">
          Verification note
        </span>
        <Input
          id="c360-contact-access-note"
          value={note}
          maxLength={300}
          disabled={saving}
          onChange={(e) => onNoteChange(e.target.value)}
          placeholder="Spoke with primary holder on file; confirmed access"
          className="block w-full bg-white text-ui-body text-ink-primary border-hairline border-zinc-300 rounded-sm h-10 px-2.5 focus:outline-none focus:border-zinc-900"
        />
      </label>
    </>
  );
}

function ContactAccessDialog({
  editing, nextLevel, verificationMethod, note, saving, modalErr,
  onLevelChange, onMethodChange, onNoteChange, onClose, onSave,
}) {
  return (
    <Dialog open={Boolean(editing)} onClose={onClose} size="sm" layer={1100}>
      {editing && (
        <form onSubmit={onSave}>
          <DialogHeader onClose={onClose}>
            <div className="min-w-0">
              <DialogTitle>Manage app access</DialogTitle>
              <div className="text-ui-label text-ink-secondary break-words mt-0.5">
                {editing.name || `Contact #${editing.slot}`} · {editing.phone}
              </div>
            </div>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <fieldset className="border-0 p-0 m-0 space-y-2">
              <legend className="p-0 text-ui-label font-medium text-zinc-900 mb-2">Access level</legend>
              {ACCESS_CHOICES.map((choice) => {
                const disabledChoice = saving || (choice.value === 'full_access' && !editing.eligibleForFullAccess);
                return (
                  <label
                    key={choice.value}
                    className={`flex items-start gap-2.5 p-2.5 rounded-sm border-hairline ${
                      nextLevel === choice.value ? 'border-zinc-900 bg-zinc-50' : 'border-zinc-200 bg-white'
                    } ${disabledChoice ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                  >
                    <input
                      type="radio"
                      name="contact-access-level"
                      value={choice.value}
                      checked={nextLevel === choice.value}
                      disabled={disabledChoice}
                      onChange={() => onLevelChange(choice.value)}
                      className="mt-1 h-4 w-4 accent-zinc-900"
                    />
                    <span className="min-w-0">
                      <span className="block text-ui-label font-medium text-zinc-900">{choice.title}</span>
                      <span className="block text-ui-label text-ink-secondary">{choice.desc}</span>
                    </span>
                  </label>
                );
              })}
              {!editing.eligibleForFullAccess && (
                <div className="text-ui-label text-ink-secondary">
                  Tenants and managed-property occupants cannot be granted full account access.
                </div>
              )}
            </fieldset>
            {nextLevel !== 'none' && (
              <VerificationFields
                verificationMethod={verificationMethod}
                note={note}
                saving={saving}
                onMethodChange={onMethodChange}
                onNoteChange={onNoteChange}
              />
            )}
            {modalErr && <div role="alert" className="text-ui-label text-alert-fg">{modalErr}</div>}
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Save access'}</Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}

function useContactAccessList(customerId, isAdmin, refreshKey) {
  const [enabled, setEnabled] = useState(false);
  const [contacts, setContacts] = useState([]);
  const [loadErr, setLoadErr] = useState('');
  const [statusNotice, setStatusNotice] = useState('');
  const seqRef = useRef(0);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!isAdmin || !customerId) return;
    const seq = ++seqRef.current;
    setEnabled(false);
    setContacts([]);
    setLoadErr('');
    setStatusNotice('');
    adminFetch(`/admin/customers/${customerId}/contact-access`)
      .then((data) => {
        if (seqRef.current !== seq) return;
        setEnabled(data?.enabled === true);
        setContacts(Array.isArray(data?.contacts) ? data.contacts : []);
      })
      .catch((e) => {
        if (seqRef.current !== seq) return;
        setEnabled(false);
        setContacts([]);
        setLoadErr(e?.message || 'Could not load contact app access');
      });
  }, [customerId, isAdmin, refreshKey, attempt]);

  return { enabled, contacts, setContacts, loadErr, retryLoad: () => setAttempt((n) => n + 1), statusNotice, setStatusNotice, seqRef };
}

function saveErrorMessage(err) {
  return err?.body?.error || err?.message || 'Could not update app access.';
}

export default function Customer360ContactAccessCard({ customerId, isAdmin, refreshKey }) {
  const { enabled, contacts, setContacts, loadErr, retryLoad, statusNotice, setStatusNotice, seqRef } = useContactAccessList(customerId, isAdmin, refreshKey);
  const [editing, setEditing] = useState(null);
  const [nextLevel, setNextLevel] = useState('view_only');
  const [verificationMethod, setVerificationMethod] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [modalErr, setModalErr] = useState('');

  if (!isAdmin || (!enabled && !loadErr) || (enabled && !contacts.length && !loadErr)) return null;

  const closeModal = () => { if (!saving) { setEditing(null); setModalErr(''); } };
  const openEditor = (contact) => {
    setEditing(contact);
    setNextLevel(contact.accessLevel || 'none');
    setVerificationMethod('');
    setNote('');
    setModalErr('');
    setStatusNotice('');
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!editing || saving) return;
    const validationErr = validateAccessSave(editing, nextLevel, verificationMethod, note);
    if (validationErr) { setModalErr(validationErr); return; }
    setSaving(true);
    setModalErr('');
    const seq = seqRef.current;
    try {
      const res = await adminFetch(`/admin/customers/${customerId}/contact-access`, {
        method: 'PUT',
        body: JSON.stringify(buildAccessPayload(editing, nextLevel, verificationMethod, note)),
      });
      if (seqRef.current !== seq) return;
      if (Array.isArray(res?.contacts)) setContacts(res.contacts);
      setEditing(null);
      setStatusNotice(`Updated app access for ${editing.name || editing.phone}.`);
    } catch (err) {
      if (seqRef.current === seq) setModalErr(saveErrorMessage(err));
    } finally {
      if (seqRef.current === seq) setSaving(false);
    }
  };

  return (
    <div className="mt-3" data-testid="contact-access-card">
      <div className="text-ui-caption ui-label text-ink-tertiary mb-1.5">
        App access (on-location contacts)
      </div>
      {loadErr && <ActionFeedback error onRetry={retryLoad}>{loadErr}</ActionFeedback>}
      {statusNotice && <div role="status" className="text-ui-label text-zinc-900 mb-1.5">{statusNotice}</div>}
      {contacts.map((contact) => (
        <ContactAccessRow
          key={`${contact.slot}-${contact.phoneKey || contact.email || contact.name}`}
          contact={contact}
          onEdit={openEditor}
        />
      ))}
      <ContactAccessDialog
        editing={editing}
        nextLevel={nextLevel}
        verificationMethod={verificationMethod}
        note={note}
        saving={saving}
        modalErr={modalErr}
        onLevelChange={(val) => { setNextLevel(val); setModalErr(''); }}
        onMethodChange={(val) => { setVerificationMethod(val); setModalErr(''); }}
        onNoteChange={(val) => { setNote(val); setModalErr(''); }}
        onClose={closeModal}
        onSave={handleSave}
      />
    </div>
  );
}
