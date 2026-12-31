import { TECHNICIAN_HOME } from '../lib/fieldView';
import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import WavesQr, { makeWavesQr } from '../components/WavesQr';
import {
  clearStaffDeviceData,
  getAdminAuthToken,
  notifyServerLogout,
  releaseWebPushOnSignOut,
} from '../lib/adminAuth';
import {
  finishGoogleSignIn,
  googleSignInMessage,
  startGoogleSignIn,
} from '../native/wavesAdminGoogleSignIn';
import { refetchFlags } from '../hooks/useFeatureFlag';
import { Switch } from '../components/ui/Switch';
import { UiSurface } from '../components/ui/UiSurface';
import { useAdminDialogs } from '../hooks/useAdminDialogs';

// The same key set useStaffSession clears when a session ends. Device data
// (including iOS push unregistration) clears BEFORE the token is removed.
const SESSION_KEYS = ['waves_admin_token', 'adminToken', 'waves_admin_user'];
function clearStoredSession() {
  clearStaffDeviceData();
  for (const key of SESSION_KEYS) {
    try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
  }
}
import { PasswordBox } from '../components/admin/PasswordBox';
import {
  ADMIN_FONT,
  AUTH,
  authCardStyle,
  authErrorStyle,
  authInputStyle,
  authLabelStyle,
  authLinkStyle,
  authPageStyle,
  authPrimaryButton,
  authSecondaryButton,
} from '../components/admin/adminAuthStyles';

// Staff two-step sign-in (GATE_ADMIN_MFA): set up an authenticator app, make
// new recovery codes, replace the authenticator, or turn it off. Standalone
// like the change-password page, because GATE_ADMIN_MFA_ENFORCE holds an
// admin here (every other staff route answers 403) until setup is finished.

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const inputStyle = authInputStyle;
const labelStyle = authLabelStyle;
const cardStyle = { ...authCardStyle, padding: 24, marginBottom: 16 };
const primaryButton = (busy) => ({ ...authPrimaryButton(busy), marginTop: 16 });
const linkButton = {
  ...authLinkStyle,
  display: 'block',
  width: '100%',
  minHeight: 44,
  marginTop: 8,
  background: 'none',
  border: 'none',
  fontFamily: ADMIN_FONT,
  cursor: 'pointer',
};

function ErrorBox({ message }) {
  if (!message) return null;
  return (
    <div role="alert" style={authErrorStyle}>
      {message}
    </div>
  );
}

function groupKey(secret) {
  return String(secret || '').match(/.{1,4}/g)?.join(' ') || '';
}

function destinationFor(user) {
  return user?.role === 'technician' ? TECHNICIAN_HOME : '/admin';
}

function CodeField({ id, label, value, onChange, allowRecovery = false }) {
  return (
    <>
      <label htmlFor={id} style={labelStyle}>{label}</label>
      <input
        id={id}
        type="text"
        inputMode={allowRecovery ? 'text' : 'numeric'}
        autoComplete="one-time-code"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={allowRecovery ? 19 : 7}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={allowRecovery ? '123456 or a recovery code' : '123456'}
        required
        style={{ ...inputStyle, letterSpacing: allowRecovery ? 1 : 4 }}
      />
    </>
  );
}

function PasswordField({ id, value, onChange }) {
  return (
    <>
      <label htmlFor={id} style={labelStyle}>Current password</label>
      <PasswordBox
        id={id}
        autoComplete="current-password"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required
        style={inputStyle}
        gap={16}
      />
    </>
  );
}

const headingStyle = { fontSize: 18, fontWeight: 500, margin: '0 0 6px', color: AUTH.text };
const introStyle = { fontSize: 14, lineHeight: 1.5, color: AUTH.muted, margin: '0 0 16px' };
const monoBox = { background: AUTH.sunken, borderRadius: 6, border: `1px solid ${AUTH.border}`, color: AUTH.text, fontFamily: "'Roboto Mono', ui-monospace, monospace", fontSize: 16 };
const outlineButton = { ...authSecondaryButton, flex: 1 };

// Shown once after setup or regeneration; the codes live only in this state.
function RecoveryCodesCard({ codes, onDone }) {
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState('');
  const text = codes.join('\n');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Recovery codes copied.');
    } catch {
      setNotice('Copy did not work here. Write the codes down or download them.');
    }
  };
  const download = () => {
    const blob = new Blob([`Waves Pest Control staff recovery codes\nEach code works once.\n\n${text}\n`], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'waves-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div style={cardStyle}>
      <h2 style={headingStyle}>Save your recovery codes</h2>
      <p style={introStyle}>
        If you lose your phone, each of these codes signs you in once. They are shown only now. Keep them somewhere safe, away from your phone.
      </p>
      <ol style={{ ...monoBox, margin: 0, padding: '14px 16px 14px 40px', lineHeight: 1.9 }}>
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ol>
      <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
        <button type="button" onClick={copy} style={outlineButton}>Copy</button>
        <button type="button" onClick={download} style={outlineButton}>Download</button>
      </div>
      {notice && <p role="status" style={{ color: AUTH.muted, fontSize: 14, margin: '10px 0 0' }}>{notice}</p>}
      <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, marginTop: 16, color: AUTH.text, fontSize: 14, minHeight: 48, cursor: 'pointer' }}>
        I saved these codes
        {/* This page has its own dark colours, which the shared switch does not follow. */}
        <Switch aria-label="I saved these codes" checked={saved} onChange={setSaved} style={{ backgroundColor: saved ? '#0a7ebd' : '#71717a' }} />
      </label>
      <button type="button" disabled={!saved} onClick={onDone} style={{ ...primaryButton(false), opacity: saved ? 1 : 0.5, cursor: saved ? 'pointer' : 'not-allowed' }}>
        Done
      </button>
    </div>
  );
}

function ScanCard({ setup, code, setCode, error, busy, onSubmit, onCancel }) {
  const [qr, setQr] = useState('');
  useEffect(() => {
    let cancelled = false;
    makeWavesQr(setup.otpauthUrl)
      .then((url) => { if (!cancelled) setQr(url); })
      .catch(() => { if (!cancelled) setQr(''); });
    return () => { cancelled = true; };
  }, [setup]);
  return (
    <form onSubmit={onSubmit} style={cardStyle}>
      <h2 style={headingStyle}>Scan with your authenticator app</h2>
      <p style={introStyle}>
        In Google Authenticator, Microsoft Authenticator, 1Password or a similar app, add an account and scan this code. Then enter the 6-digit code the app shows.
      </p>
      <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16 }}>
        {qr
          ? <WavesQr src={qr} label="Your authenticator app" />
          : <div style={{ width: 280, height: 280, borderRadius: 14, background: AUTH.sunken }} />}
      </div>
      <p style={{ fontSize: 14, color: AUTH.muted, margin: '0 0 6px' }}>Can't scan? Enter this key in the app instead:</p>
      <div style={{ ...monoBox, padding: '12px 14px', letterSpacing: 1, wordBreak: 'normal', overflowWrap: 'anywhere', marginBottom: 16, userSelect: 'all' }}>
        {groupKey(setup.secret)}
      </div>
      <CodeField id="two-step-confirm-code" label="Code from the app" value={code} onChange={setCode} />
      <ErrorBox message={error} />
      <button type="submit" disabled={busy} style={primaryButton(busy)}>{busy ? 'Checking…' : 'Turn on two-step sign-in'}</button>
      <button type="button" onClick={onCancel} style={{ ...linkButton, color: AUTH.muted }}>Cancel</button>
    </form>
  );
}

function GoogleReauthBox({ valid, busy, onReauth }) {
  if (valid) {
    return (
      <p role="status" style={{ fontSize: 14, lineHeight: 1.5, color: AUTH.muted, margin: '0 0 16px' }}>
        Confirmed with your recent Google sign-in.
      </p>
    );
  }
  return (
    <div style={{ marginBottom: 16 }}>
      <p style={{ fontSize: 14, lineHeight: 1.5, color: AUTH.muted, margin: '0 0 12px' }}>
        Your account signs in with Google. Confirm with your company Google account to continue.
      </p>
      <button type="button" disabled={busy} onClick={onReauth} style={{ ...authSecondaryButton, width: '100%' }}>
        {busy ? 'Opening Google…' : 'Confirm with Google'}
      </button>
    </div>
  );
}

const SETUP_COPY = {
  first: {
    title: 'Set up two-step sign-in',
    intro: 'After your password, Waves Admin will ask for a 6-digit code from an authenticator app on your phone. Confirm your password to start.',
    googleIntro: 'After signing in with Google, Waves Admin will ask for a 6-digit code from an authenticator app on your phone.',
  },
  replace: {
    title: 'Replace your authenticator',
    intro: 'Use this when you get a new phone. Your old authenticator stops working once the new one is confirmed.',
    googleIntro: 'Use this when you get a new phone. Your old authenticator stops working once the new one is confirmed.',
  },
};

function SetupCard({ replacing, needsCode, googleOnly, googleReauthValid, onGoogleReauth, form, setField, error, busy, onSubmit, onCancel }) {
  const copy = SETUP_COPY[replacing ? 'replace' : 'first'];
  const submitDisabled = busy || (googleOnly && !googleReauthValid);
  return (
    <form onSubmit={onSubmit} style={cardStyle}>
      <h2 style={headingStyle}>{copy.title}</h2>
      <p style={introStyle}>{googleOnly ? copy.googleIntro : copy.intro}</p>
      {googleOnly
        ? <GoogleReauthBox valid={googleReauthValid} busy={busy} onReauth={onGoogleReauth} />
        : <PasswordField id="two-step-setup-password" value={form.password} onChange={setField('password')} />}
      {needsCode && <CodeField id="two-step-setup-code" label="Code from your current authenticator" allowRecovery value={form.code} onChange={setField('code')} />}
      <ErrorBox message={error} />
      <button type="submit" disabled={submitDisabled} style={{ ...primaryButton(busy), opacity: submitDisabled ? 0.6 : 1 }}>
        {busy ? 'Starting…' : 'Continue'}
      </button>
      {replacing && <button type="button" onClick={onCancel} style={{ ...linkButton, color: AUTH.muted }}>Cancel</button>}
    </form>
  );
}

function OverviewCards({ status, notice, form, setField, errorFor, busy, onReplace, onRegenerate, onTurnOff, onGoogleReauth }) {
  const remaining = status.recoveryCodesRemaining;
  const googleOnly = status.googleOnly === true;
  const googleReauthValid = status.googleReauthValid === true;
  const offDisabled = busy || (googleOnly && !googleReauthValid);
  return (
    <>
      <div style={cardStyle}>
        <h2 style={headingStyle}>Two-step sign-in is on</h2>
        <p style={{ ...introStyle, margin: 0 }}>
          Signing in asks for a code from your authenticator app. {remaining} unused recovery {remaining === 1 ? 'code' : 'codes'} left.
        </p>
        {notice && <p role="status" style={{ color: AUTH.text, fontSize: 14, margin: '10px 0 0' }}>{notice}</p>}
        <button type="button" onClick={onReplace} style={{ ...linkButton, textAlign: 'left', paddingLeft: 0 }}>Replace authenticator (new phone)</button>
      </div>
      <form onSubmit={onRegenerate} style={cardStyle}>
        <h2 style={{ ...headingStyle, fontSize: 16 }}>New recovery codes</h2>
        <p style={introStyle}>Makes 10 new codes. Your old codes stop working.</p>
        <CodeField id="two-step-regen-code" label="Code from your authenticator" value={form.code} onChange={setField('code')} />
        <ErrorBox message={errorFor('regen')} />
        <button type="submit" disabled={busy} style={primaryButton(busy)}>Make new codes</button>
      </form>
      {!status.enforced && (
        <form onSubmit={onTurnOff} style={cardStyle}>
          <h2 style={{ ...headingStyle, fontSize: 16 }}>Turn off</h2>
          {googleOnly
            ? <GoogleReauthBox valid={googleReauthValid} busy={busy} onReauth={onGoogleReauth} />
            : <PasswordField id="two-step-off-password" value={form.offPassword} onChange={setField('offPassword')} />}
          <CodeField id="two-step-off-code" label="Code from your authenticator" allowRecovery value={form.offCode} onChange={setField('offCode')} />
          <ErrorBox message={errorFor('off')} />
          <button
            type="submit"
            disabled={offDisabled}
            style={{ ...primaryButton(busy), background: AUTH.card, color: AUTH.text, border: `1px solid ${AUTH.control}`, opacity: offDisabled ? 0.6 : 1 }}
          >
            Turn off two-step sign-in
          </button>
        </form>
      )}
    </>
  );
}

const EMPTY_FORM = { password: '', code: '', offPassword: '', offCode: '' };

export default function AdminTwoStepPage() {
  const navigate = useNavigate();
  const [token, setToken] = useState(() => getAdminAuthToken());
  const { ask, dialog } = useAdminDialogs(token);
  const [status, setStatus] = useState(null);
  const [loadError, setLoadError] = useState('');
  // view: overview | setup | scan | codes
  const [view, setView] = useState('overview');
  // The turn-off form has its own fields so typing in one form never fills another.
  const [form, setForm] = useState(EMPTY_FORM);
  const [setup, setSetup] = useState(null);
  const [recoveryCodes, setRecoveryCodes] = useState([]);
  const [signedInUser, setSignedInUser] = useState(null);
  // The error and the form it belongs to (setup | scan | regen | off).
  const [failure, setFailure] = useState({ at: '', message: '' });
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const busyRef = useRef(false);
  busyRef.current = busy;
  const viewRef = useRef(view);
  viewRef.current = view;
  const pendingExit = useRef(null);
  const setField = (key) => (value) => setForm((current) => ({ ...current, [key]: value }));
  const errorFor = (at) => (failure.at === at ? failure.message : '');
  const show = (next) => {
    setForm(EMPTY_FORM);
    setFailure({ at: '', message: '' });
    viewRef.current = next;
    setView(next);
  };

  // `authToken`: a request made right after this page replaced its own
  // session passes the new token (state updates land on the next render).
  // A response carrying a fresh session (a recovery code spent to replace
  // the authenticator) becomes this page's session, unless another tab
  // changed the session meanwhile.
  const adoptSession = (data, usedToken) => {
    if (!data?.token || !data.replaceWithoutCode || localStorage.getItem('waves_admin_token') !== usedToken) return;
    localStorage.setItem('waves_admin_token', data.token);
    setToken(data.token);
    setStatus((current) => (current ? { ...current, replaceWithoutCode: true } : current));
  };

  const call = async (path, { method = 'GET', body, authToken = token } = {}) => {
    const response = await fetch(`${API_BASE}/admin/auth/mfa${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${authToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    // Only an authentication failure ends the session; a wrong code is a 400.
    // A 401 for a token another tab already replaced (a password change or a
    // new authenticator there) never signs that newer session out: this page
    // picks the newer token up instead.
    if (response.status === 401) {
      const stored = localStorage.getItem('waves_admin_token');
      if (stored && stored !== authToken) {
        setToken(stored);
        throw new Error('You signed in again in another tab. Try that once more.');
      }
      clearStoredSession();
      navigate('/admin/login', { replace: true });
      throw new Error(data.error || 'Sign in again.');
    }
    adoptSession(data, authToken);
    if (!response.ok) {
      throw Object.assign(new Error(data.error || 'Two-step sign-in did not answer. Try again.'), { status: response.status, code: data.code });
    }
    return data;
  };

  const loadStatus = async (authToken = token) => {
    try {
      setStatus(await call('', { authToken }));
      setLoadError('');
    } catch (err) {
      setLoadError(err.status === 404 ? 'Two-step sign-in is not turned on for Waves yet.' : err.message);
    }
  };

  useEffect(() => {
    if (token) loadStatus();
  }, []);

  // Another tab signing out, or in as someone (or something) else, ends this
  // page's session, like the staff shell's storage listener: the controls
  // here never act on a session the device no longer holds. While a request
  // is in flight or the one-time recovery codes are on screen, the exit
  // waits until Done, so codes from a change that already committed are
  // never lost to another tab reacting to that same change.
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key !== null && event.key !== 'waves_admin_token') return;
      const stored = localStorage.getItem('waves_admin_token');
      if (stored === token) return;
      const target = stored ? '/admin' : '/admin/login';
      if (busyRef.current || viewRef.current === 'codes') {
        pendingExit.current = target;
        return;
      }
      navigate(target, { replace: true });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [token, navigate]);

  if (!token) return <Navigate to="/admin/login" replace />;

  // One submit path for every form: busy state, and the error kept with the
  // form that raised it.
  const submit = (at, action) => async (event) => {
    event.preventDefault();
    setBusy(true);
    busyRef.current = true;
    setFailure({ at: '', message: '' });
    try {
      await action();
    } catch (err) {
      setFailure({ at, message: err.message });
    } finally {
      setBusy(false);
      busyRef.current = false;
      // Another tab ended the session while this ran; leave now unless the
      // one-time codes are on screen (then Done leaves).
      if (pendingExit.current && viewRef.current !== 'codes') navigate(pendingExit.current, { replace: true });
    }
  };

  // Replacing asks for the current code, except right after a recovery-code
  // sign-in (the lost-phone path; the server allows it for a short window).
  const replaceNeedsCode = Boolean(status?.enabled && !status.replaceWithoutCode);
  const googleOnly = status?.googleOnly === true;

  const handleGoogleReauth = async () => {
    setBusy(true);
    busyRef.current = true;
    setFailure({ at: '', message: '' });
    try {
      const outcome = await startGoogleSignIn({ next: '/admin/two-step' });
      if (!outcome) return;
      if (outcome.error) throw new Error(googleSignInMessage(outcome.error));
      const data = await finishGoogleSignIn(outcome.result);
      if (data.error) throw new Error(googleSignInMessage(data.error));
      if (data.mfaRequired && data.challengeToken) {
        navigate('/admin/login?next=%2Fadmin%2Ftwo-step', {
          replace: true,
          state: { challengeToken: data.challengeToken },
        });
        return;
      }
      if (data.token) {
        // Google's account picker can return a different linked staff account.
        // Switching accounts clears the previous login's device data (Ask
        // recents, offline pass, push) and the flag cache, as sign-in does.
        let previousId = null;
        try { previousId = JSON.parse(localStorage.getItem('waves_admin_user') || 'null')?.id ?? null; } catch { /* unreadable stored user */ }
        const switchedAccount = !data.user?.id || String(previousId) !== String(data.user.id);
        if (switchedAccount) clearStaffDeviceData();
        localStorage.setItem('waves_admin_token', data.token);
        if (data.user) localStorage.setItem('waves_admin_user', JSON.stringify(data.user));
        if (switchedAccount) {
          try { await refetchFlags(); } catch { /* flags fail closed */ }
        }
        setToken(data.token);
        await loadStatus(data.token);
      }
    } catch (err) {
      setFailure({ at: status?.enabled && view !== 'setup' ? 'off' : 'setup', message: err.message });
    } finally {
      setBusy(false);
      busyRef.current = false;
    }
  };

  const startSetup = submit('setup', async () => {
    let data;
    try {
      const body = googleOnly
        ? { ...(replaceNeedsCode ? { code: form.code.trim() } : {}) }
        : { currentPassword: form.password, ...(replaceNeedsCode ? { code: form.code.trim() } : {}) };
      data = await call('/totp/setup', { method: 'POST', body });
    } catch (err) {
      // The recovery-code or Google re-auth window may have closed while the
      // page sat open: re-read status so the prompt updates.
      if ((status.replaceWithoutCode && err.status === 400) || err.code === 'GOOGLE_REAUTH_REQUIRED') {
        await loadStatus();
      }
      throw err;
    }
    setSetup(data);
    show('scan');
  });

  const confirmSetup = submit('scan', async () => {
    let data;
    try {
      data = await call('/totp/confirm', { method: 'POST', body: { code: form.code.trim() } });
    } catch (err) {
      if (err.status !== 409) throw err;
      // The setup expired: back to its first step, with the reason shown there.
      setSetup(null);
      show('setup');
      setFailure({ at: 'setup', message: err.message });
      return;
    }
    // The server signed out every earlier session; this one continues on the
    // fresh two-step token — unless another tab signed out or signed in while
    // this was pending, whose choice stands (the codes still show once).
    if (localStorage.getItem('waves_admin_token') === token) {
      localStorage.setItem('waves_admin_token', data.token);
      localStorage.setItem('waves_admin_user', JSON.stringify(data.user));
      setToken(data.token);
      setSignedInUser(data.user);
    } else {
      setSignedInUser({ superseded: true });
    }
    setRecoveryCodes(data.recoveryCodes || []);
    setSetup(null);
    show('codes');
    try { await refetchFlags(); } catch { /* flags fail closed */ }
  });

  const newRecoveryCodes = submit('regen', async () => {
    const data = await call('/recovery-codes', { method: 'POST', body: { code: form.code.trim() } });
    setRecoveryCodes(data.recoveryCodes || []);
    show('codes');
  });

  const turnOff = async (event) => {
    event.preventDefault();
    const confirmed = await ask(googleOnly
      ? 'Turn off two-step sign-in? Your account will rely on Google sign-in alone.'
      : 'Turn off two-step sign-in? Your account will be protected by its password alone.', { cancelLabel: 'Keep it on', confirmLabel: 'Turn off' });
    if (!confirmed || busyRef.current || getAdminAuthToken() !== token) return;
    await submit('off', async () => {
      let data;
      try {
        const body = googleOnly
          ? { code: form.offCode.trim() }
          : { currentPassword: form.offPassword, code: form.offCode.trim() };
        data = await call('/disable', { method: 'POST', body });
      } catch (err) {
        if (err.code === 'GOOGLE_REAUTH_REQUIRED') await loadStatus();
        throw err;
      }
      // The server signed out every earlier session; this one continues on
      // the fresh token unless another tab changed the session meanwhile.
      let current = token;
      if (data.token && localStorage.getItem('waves_admin_token') === token) {
        localStorage.setItem('waves_admin_token', data.token);
        localStorage.setItem('waves_admin_user', JSON.stringify(data.user));
        setToken(data.token);
        current = data.token;
      }
      show('overview');
      setNotice('Two-step sign-in is off.');
      await loadStatus(current);
    })(event);
  };

  const finishCodes = async () => {
    setRecoveryCodes([]);
    setNotice('');
    if (pendingExit.current) {
      navigate(pendingExit.current, { replace: true });
      return;
    }
    if (signedInUser) {
      // A superseded confirmation goes to /admin, where the shell checks
      // whatever session the other tab left (or sends to sign in).
      navigate(signedInUser.superseded ? '/admin' : destinationFor(signedInUser), { replace: true });
      return;
    }
    show('overview');
    await loadStatus();
  };

  const signOut = () => {
    const activeToken = getAdminAuthToken();
    void notifyServerLogout(activeToken);
    void releaseWebPushOnSignOut(activeToken);
    clearStoredSession();
    Promise.resolve(refetchFlags()).catch(() => {});
    navigate('/admin/login', { replace: true });
  };

  const renderBody = () => {
    if (loadError) {
      return (
        <div style={cardStyle}>
          <p style={{ margin: 0, color: AUTH.text, fontSize: 14, lineHeight: 1.5 }}>{loadError}</p>
          <Link to="/admin" style={{ ...linkButton, textAlign: 'center', lineHeight: '44px' }}>Back to Waves Admin</Link>
        </div>
      );
    }
    if (!status) return <div style={{ ...cardStyle, color: AUTH.muted, fontSize: 14 }}>Loading…</div>;
    if (view === 'codes') return <RecoveryCodesCard codes={recoveryCodes} onDone={finishCodes} />;
    if (view === 'scan' && setup) {
      return (
        <ScanCard
          setup={setup}
          code={form.code}
          setCode={setField('code')}
          error={errorFor('scan')}
          busy={busy}
          onSubmit={confirmSetup}
          onCancel={() => { setSetup(null); show(status.enabled ? 'overview' : 'setup'); }}
        />
      );
    }
    if (!status.enabled || view === 'setup') {
      return (
        <SetupCard
          replacing={status.enabled}
          needsCode={replaceNeedsCode}
          googleOnly={googleOnly}
          googleReauthValid={status.googleReauthValid === true}
          onGoogleReauth={handleGoogleReauth}
          form={form}
          setField={setField}
          error={errorFor('setup')}
          busy={busy}
          onSubmit={startSetup}
          onCancel={() => show('overview')}
        />
      );
    }
    return (
      <OverviewCards
        status={status}
        notice={notice}
        form={form}
        setField={setField}
        errorFor={errorFor}
        busy={busy}
        onReplace={() => show('setup')}
        onRegenerate={newRecoveryCodes}
        onTurnOff={turnOff}
        onGoogleReauth={handleGoogleReauth}
      />
    );
  };

  const held = status?.enrollmentRequired && view !== 'codes';
  return (
    <UiSurface as="main" className="admin-auth-page" style={authPageStyle}>
      {dialog}
      <div style={{ maxWidth: 440, width: '100%' }}>
        <div style={{ textAlign: 'center', marginBottom: 24 }}>
          <img src="/waves-logo-ui.png" alt="Waves" style={{ height: 48, marginBottom: 12 }} />
          <h1 style={{ fontSize: 22, fontWeight: 500, margin: 0, color: AUTH.text }}>Two-step sign-in</h1>
          {held && (
            <p style={{ fontSize: 14, lineHeight: 1.5, color: AUTH.text, margin: '8px 0 0' }}>
              Your account needs two-step sign-in before Waves Admin opens.
            </p>
          )}
        </div>
        {renderBody()}
        <div style={{ textAlign: 'center' }}>
          {held && <button type="button" onClick={signOut} style={{ ...linkButton, color: AUTH.muted }}>Sign out</button>}
          {!held && view !== 'codes' && <Link to="/admin/settings" style={{ ...authLinkStyle, display: 'inline-block', minHeight: 44, lineHeight: '44px' }}>Back to Settings</Link>}
        </div>
      </div>
    </UiSurface>
  );
}
