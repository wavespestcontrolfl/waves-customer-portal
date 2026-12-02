import { useEffect, useRef, useState } from 'react';
import api from '../../utils/api';
import { COLORS as B, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE as SHELL } from '../../theme-customer';

// =========================================================================
// Edit my name and email (GATE_CUSTOMER_PROFILE_EDIT, owner 2026-11-26).
// Sits in the Account menu under the customer's name. The server decides
// whether the control exists: /auth/me carries profileEdit: true only while
// the gate is on, and a contact login or a cancelled account never sees it
// (the parent passes `enabled`). The phone number is the login and is not
// editable here. After a save the parent's refreshCustomer re-reads /auth/me.
// A name saves at once. A new email does NOT: the server mails a 6-digit code
// to the new address and writes nothing until it is typed back here (step 2,
// EmailCodeStep): Confirm, or Send a new code (the server limits how often).
// =========================================================================

const linkStyle = {
  background: 'none', border: 'none', padding: '8px 0', minHeight: 44, cursor: 'pointer',
  color: B.glassNavy, fontSize: 14, fontWeight: 700, fontFamily: FONTS.body, textAlign: 'left',
};
const inputStyle = {
  width: '100%', boxSizing: 'border-box', minHeight: 44, padding: '10px 12px', fontSize: 16,
  border: `1px solid ${SHELL.border}`, borderRadius: 8, fontFamily: FONTS.body, color: SHELL.text, background: '#fff',
};
const labelStyle = { display: 'grid', gap: 4, fontSize: 14, fontWeight: 700, color: SHELL.muted };
const saveStyle = {
  minHeight: 44, padding: '10px 18px', borderRadius: 8, border: 'none', background: B.glassNavy, color: '#fff',
  fontSize: 16, fontWeight: 700, fontFamily: FONTS.body, cursor: 'pointer',
};
const cancelStyle = {
  minHeight: 44, padding: '10px 14px', borderRadius: 8, border: `1px solid ${SHELL.border}`, background: 'transparent',
  color: B.glassNavy, fontSize: 16, fontWeight: 600, fontFamily: FONTS.body, cursor: 'pointer',
};

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Which fields the customer changed since the form opened. Only these are sent and checked, so a name-only save
// never rewrites an email another session corrected meanwhile, and a customer with no email can fix a name.
function editedFields(form, opened) {
  const next = { firstName: form.firstName.trim(), lastName: form.lastName.trim(), email: form.email.trim() };
  const edited = {};
  for (const key of Object.keys(next)) if (next[key] !== opened[key]) edited[key] = next[key];
  return edited;
}

function fieldProblem(edited) {
  if ('firstName' in edited && !edited.firstName) return 'Enter your first name.';
  if ('email' in edited && !EMAIL_SHAPE.test(edited.email)) return 'Enter a valid email address.';
  return '';
}

// The card shows only while /auth/me says the gate is on, for an account holder whose account is active.
function profileEditAvailable(customer) {
  return customer?.profileEdit === true && customer?.cancelled !== true && customer?.actor?.kind !== 'contact';
}

const CODE_SHAPE = /^\d{6}$/;

// Terminal step-2 error codes where the server no longer holds an active code for the address:
// - 'blocked': address cannot be mailed or used here (Confirm and Resend both disable).
// - 'send_failed': provider handoff dropped the request (Confirm disables; Resend stays ready to retry).
const CODE_STEP_TERMINAL_ERRORS = {
  email_unavailable_for_code: {
    kind: 'blocked',
    lead: (email) => `We could not send a code to ${email}.`,
  },
  email_unavailable: {
    kind: 'blocked',
    lead: (email) => `We could not update your email to ${email}.`,
  },
  code_send_failed: {
    kind: 'send_failed',
    lead: (email) => `We could not send a new code to ${email}.`,
  },
};

function trimmedProfile(customer) {
  return {
    firstName: (customer?.firstName || '').trim(),
    lastName: (customer?.lastName || '').trim(),
    email: (customer?.email || '').trim(),
  };
}

function codeStepLead(email, terminal) {
  if (terminal) return terminal.lead(email);
  return `We sent a code to ${email}. Type it here to confirm the new email. It expires in 15 minutes.`;
}

// Step 2 of an email change: type the code mailed to the new address. Wrong, expired and too-many-tries answers come
// from the server with their own words; "Send a new code" asks again for the same address (with a 30s client cooldown
// after a successful resend to prevent accidental double-requests).
function EmailCodeStep({ email, busy, error, notice, codeErrorCode, onConfirm, onResend, onChangeEmail, onCancel }) {
  const [code, setCode] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  const terminal = codeErrorCode ? CODE_STEP_TERMINAL_ERRORS[codeErrorCode] || null : null;
  const addressUnavailable = terminal?.kind === 'blocked';
  const codeUnavailable = Boolean(terminal);

  useEffect(() => {
    setCode('');
    setResendCooldown(0);
  }, [email]);

  useEffect(() => {
    if (codeUnavailable) setCode('');
  }, [codeUnavailable]);

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const t = setTimeout(() => setResendCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(t);
  }, [resendCooldown]);

  const submit = (e) => {
    e.preventDefault();
    if (busy || codeUnavailable) return;
    if (CODE_SHAPE.test(code.trim())) onConfirm(code.trim());
  };
  const handleResend = async () => {
    if (busy || addressUnavailable || resendCooldown > 0) return;
    setCode('');
    const sent = await onResend();
    if (sent && mountedRef.current) setResendCooldown(30);
  };
  const confirmDisabled = busy || codeUnavailable || !CODE_SHAPE.test(code);
  const resendDisabled = busy || addressUnavailable || resendCooldown > 0;
  return (
    <form data-testid="profile-code-form" noValidate onSubmit={submit} style={{ display: 'grid', gap: 10, marginTop: 10 }}>
      <div style={{ fontSize: 16, color: SHELL.text }}>{codeStepLead(email, terminal)}</div>
      {notice && <div role="status" style={{ fontSize: 14, color: SHELL.muted }}>{notice}</div>}
      <label style={labelStyle}>6-digit code
        <input
          aria-label="Code"
          value={code}
          disabled={busy || codeUnavailable}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          style={{ ...inputStyle, ...(codeUnavailable ? { background: '#F3F4F6', color: SHELL.muted } : {}) }}
        />
      </label>
      {error && <div role="alert" style={{ fontSize: 14, color: '#B42318' }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button type="submit" disabled={confirmDisabled} data-testid="profile-code-confirm" style={{ ...saveStyle, opacity: confirmDisabled ? 0.65 : 1 }}>{busy ? 'Checking' : 'Confirm'}</button>
        <button type="button" disabled={resendDisabled} data-testid="profile-code-resend" onClick={handleResend} style={{ ...cancelStyle, opacity: resendDisabled ? 0.55 : 1 }}>
          {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Send a new code'}
        </button>
        <button type="button" disabled={busy} data-testid="profile-code-change-email" onClick={onChangeEmail} style={addressUnavailable ? saveStyle : cancelStyle}>
          Try another email
        </button>
        <button type="button" disabled={busy} onClick={onCancel} style={cancelStyle}>Cancel</button>
      </div>
    </form>
  );
}

export default function ProfileEditCard({
  customer,
  refreshCustomer,
  pendingEmail: controlledPendingEmail,
  onPendingEmailChange,
  notice: controlledNotice,
  onNoticeChange,
}) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState({ firstName: '', lastName: '', email: '' });
  const [form, setForm] = useState({ firstName: '', lastName: '', email: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [localNotice, setLocalNotice] = useState('');
  // The address a code was mailed to, while step 2 of an email change is open.
  const [localPendingEmail, setLocalPendingEmail] = useState('');
  // Local step-2 fallback after a terminal resend/confirm failure (clears parent pendingEmail so closing and reopening
  // the Account menu never revives a stale "We sent a code..." prompt for a dropped or blocked address).
  const [codeStepError, setCodeStepError] = useState(null);
  const pendingEmail = controlledPendingEmail !== undefined ? controlledPendingEmail : localPendingEmail;
  const setPendingEmail = onPendingEmailChange || setLocalPendingEmail;
  const notice = controlledNotice !== undefined ? controlledNotice : localNotice;
  const setNotice = onNoticeChange || setLocalNotice;

  const customerId = customer?.id ?? null;
  const activeCustomerRef = useRef(customerId);
  activeCustomerRef.current = customerId;
  useEffect(() => {
    setOpen(false);
    setBusy(false);
    setError('');
    setCodeStepError(null);
    setLocalPendingEmail('');
    setLocalNotice('');
  }, [customerId]);

  if (!profileEditAvailable(customer)) return null;

  const activeCodeEmail = pendingEmail || codeStepError?.email || '';
  const activeCodeErrorCode = codeStepError && (!pendingEmail || pendingEmail === codeStepError.email)
    ? codeStepError.code
    : null;

  const begin = () => {
    // Trimmed, as the submitted values are: a stored value with outer spaces must not read as edited (an email-only
    // save would then send the name too, and could put back a name another session corrected meanwhile).
    const current = trimmedProfile(customer);
    setOpened(current);
    setForm(current);
    setCodeStepError(null);
    setError('');
    setNotice('');
    setOpen(true);
  };
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const reload = async () => {
    try { await refreshCustomer?.(); } catch { /* the save worked; the menu updates on the next load */ }
  };

  const applySaveSuccess = async (result, fromCodeStep, originId) => {
    const savedNames = Array.isArray(result?.changed) && result.changed.length > 0;
    const codeSentTo = result?.emailPending?.email;
    // No code went out for an address the code step was waiting on ("Send a new code"): the account already has
    // that address (it was confirmed in another tab), so that is saved too. Leave the code step and show the profile.
    const saved = savedNames || (Boolean(fromCodeStep || pendingEmail) && !codeSentTo);
    if (saved) await reload();
    if (activeCustomerRef.current !== originId) return false;
    setCodeStepError(null);
    if (codeSentTo) {
      setPendingEmail(codeSentTo);
      setNotice(savedNames ? 'Name saved.' : '');
      return true;
    }
    setPendingEmail('');
    setNotice(saved ? 'Saved.' : 'No changes to save.');
    setOpen(false);
    return false;
  };

  const applySaveFailure = async (err, fields, fromCodeStep, originId) => {
    // A name that saved before the code email failed is saved: show it, make it the new baseline, and let the
    // retry send only what is still outstanding (the email).
    if (Array.isArray(err?.changed) && err.changed.length && err.profile) {
      await reload();
      if (activeCustomerRef.current !== originId) return;
      const saved = { firstName: err.profile.firstName ?? '', lastName: err.profile.lastName ?? '' };
      setOpened((o) => ({ ...o, ...saved }));
      setForm((f) => ({ ...f, ...saved }));
    }
    if (fromCodeStep && CODE_STEP_TERMINAL_ERRORS[err?.code]) {
      setPendingEmail('');
      setCodeStepError({ email: fields.email || activeCodeEmail, code: err.code });
      setNotice('');
    }
    setError(err?.message || 'We could not save that. Please try again.');
  };

  // Asks the server to save the edited fields. A name saves now; a new email answers `emailPending` and waits for its code.
  const save = async (fields, { fromCodeStep = false } = {}) => {
    const originId = customerId;
    setBusy(true);
    setError('');
    try {
      const result = await api.updateCustomerProfile(fields);
      if (activeCustomerRef.current !== originId) return false;
      return await applySaveSuccess(result, fromCodeStep, originId);
    } catch (err) {
      if (activeCustomerRef.current !== originId) return false;
      await applySaveFailure(err, fields, fromCodeStep, originId);
      return false;
    } finally {
      if (activeCustomerRef.current === originId) setBusy(false);
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const edited = editedFields(form, opened);
    if (!Object.keys(edited).length) { setNotice('No changes to save.'); setOpen(false); return; }
    const problem = fieldProblem(edited);
    if (problem) { setError(problem); return; }
    await save(edited);
  };

  const confirmCode = async (code) => {
    if (busy || !activeCodeEmail || activeCodeErrorCode) return;
    const originId = customerId;
    const targetEmail = activeCodeEmail;
    setBusy(true);
    setError('');
    try {
      await api.confirmCustomerEmail({ code, email: targetEmail });
      await reload();
      if (activeCustomerRef.current !== originId) return;
      setNotice('Saved.');
      setCodeStepError(null);
      setPendingEmail('');
      setOpen(false);
    } catch (err) {
      if (activeCustomerRef.current !== originId) return;
      const base = err?.message || 'We could not check that code. Please try again.';
      const left = Number.isInteger(err?.attemptsLeft)
        ? ` (${err.attemptsLeft} ${err.attemptsLeft === 1 ? 'try' : 'tries'} left)`
        : '';
      if (CODE_STEP_TERMINAL_ERRORS[err?.code]) {
        setPendingEmail('');
        setCodeStepError({ email: targetEmail, code: err.code });
        setNotice('');
      }
      setError(`${base}${left}`);
    } finally {
      if (activeCustomerRef.current === originId) setBusy(false);
    }
  };

  const tryAnotherEmail = () => {
    const attempted = activeCodeEmail;
    const current = trimmedProfile(customer);
    setPendingEmail('');
    setCodeStepError(null);
    setOpened(current);
    setForm({ ...current, email: attempted || current.email });
    setError('');
    setNotice('');
    setOpen(true);
  };

  const closeCodeStep = () => { setPendingEmail(''); setCodeStepError(null); setError(''); setOpen(false); };

  if (activeCodeEmail) {
    return (
      <EmailCodeStep
        email={activeCodeEmail}
        busy={busy}
        error={error}
        notice={notice}
        codeErrorCode={activeCodeErrorCode}
        onConfirm={confirmCode}
        onResend={() => save({ email: activeCodeEmail }, { fromCodeStep: true })}
        onChangeEmail={tryAnotherEmail}
        onCancel={closeCodeStep}
      />
    );
  }

  if (!open) {
    return (
      <div>
        <button type="button" data-testid="profile-edit-open" onClick={begin} style={linkStyle}>Edit name and email</button>
        {notice && <div role="status" style={{ fontSize: 14, color: SHELL.muted }}>{notice}</div>}
      </div>
    );
  }

  return (
    <form data-testid="profile-edit-form" noValidate onSubmit={submit} style={{ display: 'grid', gap: 10, marginTop: 10 }}>
      <label style={labelStyle}>First name
        <input aria-label="First name" value={form.firstName} onChange={set('firstName')} maxLength={50} autoComplete="given-name" style={inputStyle} />
      </label>
      <label style={labelStyle}>Last name
        <input aria-label="Last name" value={form.lastName} onChange={set('lastName')} maxLength={50} autoComplete="family-name" style={inputStyle} />
      </label>
      <label style={labelStyle}>Email
        <input aria-label="Email" type="email" value={form.email} onChange={set('email')} maxLength={150} autoComplete="email" inputMode="email" style={inputStyle} />
      </label>
      <div style={{ fontSize: 14, color: SHELL.muted }}>Your phone number is how you sign in, so it cannot be changed here. A new email address needs a code we send to it.</div>
      {error && <div role="alert" style={{ fontSize: 14, color: '#B42318' }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button type="submit" disabled={busy} data-testid="profile-edit-save" style={{ ...saveStyle, opacity: busy ? 0.65 : 1 }}>{busy ? 'Saving' : 'Save'}</button>
        <button type="button" disabled={busy} onClick={() => setOpen(false)} style={cancelStyle}>Cancel</button>
      </div>
    </form>
  );
}
