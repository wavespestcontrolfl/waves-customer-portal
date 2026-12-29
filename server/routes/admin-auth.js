const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const {
  rateLimitKey,
  unauthenticatedAuthLimitKey,
} = require('../middleware/rate-limit-key');
const logger = require('../services/logger');
const PushService = require('../services/push-notifications');
const {
  RESET_LINK_TTL_MINUTES,
  sendStaffPasswordResetEmail,
} = require('../services/staff-password-reset-email');
const {
  MAX_STAFF_PASSWORD_BYTES,
  isRetiredLegacyStaffPassword,
  validateStaffPassword,
} = require('../utils/staff-password-policy');
const { validDateOnly } = require('../utils/date-only');
const { canonicalStaffEmail, findStaffByLoginEmail } = require('../utils/staff-identity');
const {
  hashResetToken, mintResetToken, resetClosed, redeemClosed, REDEEM_CLOSED_SQL, REDEEM_CLOSED_BINDINGS,
} = require('../services/staff-reset-token');
const { employmentPatch } = require('../services/technician-eligibility');
const { seedNewHireCapabilities } = require('../services/technician-capabilities');
const { lockPayrollMutations } = require('../services/payroll-lock');
const { syncEmploymentPeriods } = require('../services/technician-employment-periods');
const { assertMayChangeFullAccessEmail, ibFullAccess } = require('../services/intelligence-bar/ib-access');
const staffMfa = require('../services/staff-mfa');
const { isStaffSessionRevoked, isValidJti, revokeStaffToken } = require('../services/staff-token-revocation');
const { noStore } = require('../middleware/no-store');
const { loginMfaPreParserGuard } = require('../middleware/staff-mfa-guard');
const googleSignin = require('../services/staff-google-signin');
const { adminMfaLive } = staffMfa;

const RESET_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const RESET_REQUEST_COOLDOWN_MS = 2 * 60 * 1000;
const FAILED_LOGIN_FLOOR_MS = process.env.NODE_ENV === 'test' ? 0 : 750;
const FAILED_LOGIN_JITTER_MS = process.env.NODE_ENV === 'test' ? 0 : 125;
// Cost-12 hash for a fixed, non-credential string. Unknown, duplicate, and
// passwordless accounts still perform the same expensive verification step as
// a real account so the login endpoint does not become a timing oracle.
const DUMMY_STAFF_PASSWORD_HASH = '$2a$12$wVxtRl4tyja/w/3.qCfpfeNQlj08XuIxnyc0J7rm7zHPUpZpL7emG';
const GENERIC_RESET_RESPONSE = {
  message: 'If that address belongs to an active staff account, a reset link is on its way.',
};

const resetRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'Too many reset requests. Please try again in 15 minutes.' },
  // Unauthenticated endpoint: attached JWTs must not create extra buckets.
  keyGenerator: unauthenticatedAuthLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});

const resetSubmitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many reset attempts. Please request a new link later.' },
  // Unauthenticated endpoint: attached JWTs must not create extra buckets.
  keyGenerator: unauthenticatedAuthLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});

const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many password attempts. Please try again in 15 minutes.' },
  keyGenerator: rateLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});

// Two-step setup / recovery-code / turn-off routes (authenticated). The login
// code step itself shares the /api/admin/auth/login limiter in server/index.js
// (app.use prefix match) and the per-account lockout in staff-mfa.js.
const mfaManageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many attempts. Please try again in 15 minutes.' },
  keyGenerator: rateLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});

const MFA_CHALLENGE_TYPE = 'staff_mfa_challenge';
const MFA_CHALLENGE_TTL = '5m';
const STAFF_ACCESS_TOKEN_TTL = '12h';
const STAFF_REFRESH_TOKEN_TTL = '30d';
const REFRESH_COOKIE = 'waves_admin_refresh';
const REFRESH_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many session refresh requests. Please sign in again.' },
  // Unauthenticated endpoint: attached JWTs must not create extra buckets.
  keyGenerator: unauthenticatedAuthLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});

function staffTokenVersion(tech) {
  const version = Number(tech?.auth_token_version);
  if (!Number.isInteger(version) || version < 1) {
    throw new Error('staff account has no valid auth token version');
  }
  return version;
}

function staffUser(tech) {
  return {
    id: tech.id,
    name: tech.name,
    email: tech.email,
    role: tech.role,
    mustChangePassword: Boolean(tech.must_change_password),
    ...(require('../services/tech-billing').techHandlesBilling({ techRole: tech.role, technician: tech }) ? { canManageBilling: true } : {}),
    ...(tech.role === 'technician' && tech.can_use_office_messages === true ? { canUseOfficeMessages: true } : {}),
    ...staffMfa.twoStepProfile(tech),
  };
}

function staffSessionProofClaims({ mfa = false, mfaRecoveryUntil = null, googleAuthAt = null } = {}) {
  return {
    ...(mfa ? { mfa: true } : {}),
    // Epoch seconds until which this recovery-code session may replace a
    // lost authenticator without a second code (staff-mfa.js).
    ...(mfa && Number.isFinite(mfaRecoveryUntil) ? { mfaRecoveryUntil } : {}),
    // Epoch seconds when Google OAuth verified this session (used by
    // Google-only staff hires who have no password to manage two-step MFA).
    ...(Number.isFinite(googleAuthAt) ? { googleAuthAt } : {}),
  };
}

// `mfa: true` marks an access token issued after the two-step code passed, or
// after a Google sign-in from a device that passed the code before
// (GATE_ADMIN_MFA); the claim is omitted otherwise, so gate-off tokens are
// unchanged. Access tokens live 12h (covering a full offline field shift);
// long-lived renewal uses the HttpOnly waves_admin_refresh cookie (30d).
function mintStaffAccessToken(tech, proof = {}) {
  const tokenVersion = staffTokenVersion(tech);
  return jwt.sign({
    technicianId: tech.id,
    role: tech.role,
    name: tech.name,
    type: 'access',
    jti: crypto.randomUUID(),
    ...(isValidJti(proof.sid) ? { sid: proof.sid } : {}),
    tokenVersion,
    ...staffSessionProofClaims(proof),
  }, config.jwt.secret, { expiresIn: STAFF_ACCESS_TOKEN_TTL });
}

function mintStaffTokens(tech, proof = {}) {
  const tokenVersion = staffTokenVersion(tech);
  const sid = isValidJti(proof.sid) ? proof.sid : crypto.randomUUID();
  return {
    token: mintStaffAccessToken(tech, { ...proof, sid }),
    refreshToken: jwt.sign({
      technicianId: tech.id,
      type: 'refresh',
      jti: crypto.randomUUID(),
      sid,
      tokenVersion,
      ...staffSessionProofClaims(proof),
    }, config.jwt.secret, { expiresIn: STAFF_REFRESH_TOKEN_TTL }),
  };
}

function refreshCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/api/admin/auth',
  };
}

function clearRefreshCookie(res) {
  if (typeof res.clearCookie === 'function') {
    res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
  }
}

function setRefreshCookie(res, refreshToken, tech) {
  if (typeof res.cookie !== 'function') return;
  if (!refreshToken || tech?.must_change_password || staffMfa.enrollmentRequired(tech)) {
    clearRefreshCookie(res);
    return;
  }
  res.cookie(REFRESH_COOKIE, refreshToken, {
    ...refreshCookieOptions(),
    maxAge: REFRESH_COOKIE_MAX_AGE_MS,
  });
}

function readCookie(req, name) {
  const header = req.headers?.cookie;
  if (typeof header !== 'string') return '';
  const prefix = `${name}=`;
  return header.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length) || '';
}

function normalizeStaffEmail(value) {
  return canonicalStaffEmail(value);
}

async function rejectInvalidCredentials(res, startedAt) {
  const jitter = FAILED_LOGIN_JITTER_MS > 0
    ? crypto.randomInt(0, FAILED_LOGIN_JITTER_MS + 1)
    : 0;
  const remaining = FAILED_LOGIN_FLOOR_MS + jitter - (Date.now() - startedAt);
  if (remaining > 0) {
    await new Promise((resolve) => { setTimeout(resolve, remaining); });
  }
  return res.status(401).json({ error: 'Invalid credentials' });
}

// Long-lived signed cookie used by the public estimate routes to skip
// counting views from admin-authenticated devices (Virginia / Waves
// previewing estimates). 2-year expiry; refreshed on every /login + /me
// hit so an active admin's marker keeps rolling forward.
const ADMIN_MARKER_MAX_AGE_MS = 2 * 365 * 24 * 60 * 60 * 1000; // 2y
function adminMarkerCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  };
}

function setAdminMarkerCookie(res, technicianId) {
  const token = jwt.sign(
    { kind: 'admin_marker', sub: technicianId },
    config.jwt.secret,
    { expiresIn: '730d' },
  );
  res.cookie('waves_admin', token, {
    ...adminMarkerCookieOptions(),
    maxAge: ADMIN_MARKER_MAX_AGE_MS,
  });
}

function clearAdminMarkerCookie(res) {
  if (typeof res.clearCookie === 'function') {
    res.clearCookie('waves_admin', adminMarkerCookieOptions());
  }
}

// Remembered device for Sign in with Google (owner 2026-11-02, option A): a
// browser or app that passed the authenticator code keeps this cookie, and a
// Google sign-in from it skips the code. A Google session used on any other
// device still meets the code step. The claims tie it to the staff row's
// token version and authenticator enrollment, so a sign-out everywhere, a
// password change, a Google relink or a new authenticator forgets every
// device. Sent only to the Google routes.
const DEVICE_COOKIE = 'waves_staff_device';
const DEVICE_TRUST_TYPE = 'staff_device_trust';
const DEVICE_TRUST_DAYS = 90;

function deviceCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/api/admin/auth/google',
  };
}

function deviceTrustClaims(tech) {
  return {
    technicianId: tech.id,
    tokenVersion: staffTokenVersion(tech),
    mfaAt: new Date(tech.mfa_enabled_at).getTime(),
  };
}

function rememberDevice(res, tech) {
  const token = jwt.sign(
    { type: DEVICE_TRUST_TYPE, ...deviceTrustClaims(tech) },
    config.jwt.secret,
    { expiresIn: `${DEVICE_TRUST_DAYS}d` },
  );
  res.cookie(DEVICE_COOKIE, token, {
    ...deviceCookieOptions(),
    maxAge: DEVICE_TRUST_DAYS * 24 * 60 * 60 * 1000,
  });
}

function clearDeviceCookie(res) {
  if (typeof res.clearCookie === 'function') {
    res.clearCookie(DEVICE_COOKIE, deviceCookieOptions());
  }
}

function deviceRemembered(req, tech) {
  const value = readCookie(req, DEVICE_COOKIE);
  if (!value || !JWT_SHAPE_RE.test(value)) return false;
  let claims;
  try {
    claims = jwt.verify(value, config.jwt.secret);
  } catch {
    return false;
  }
  const expected = deviceTrustClaims(tech);
  return claims?.type === DEVICE_TRUST_TYPE
    && claims.technicianId === expected.technicianId
    && claims.tokenVersion === expected.tokenVersion
    && Number.isFinite(expected.mfaAt)
    && claims.mfaAt === expected.mfaAt;
}

async function login(req, res, next) {
  const startedAt = Date.now();
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (typeof password !== 'string') {
      return res.status(400).json({ error: 'Email and password required' });
    }
    if (Buffer.byteLength(password, 'utf8') > MAX_STAFF_PASSWORD_BYTES) {
      return rejectInvalidCredentials(res, startedAt);
    }
    // Return the same reset direction for every supplied email so the retired
    // repository-known credential cannot become an account-existence oracle.
    if (isRetiredLegacyStaffPassword(password)) {
      return res.status(401).json({
        error: 'This retired staff password cannot be used. Use Forgot password to request a secure reset link.',
        code: 'PASSWORD_RESET_REQUIRED',
      });
    }
    const normalizedEmail = normalizeStaffEmail(email);
    if (!normalizedEmail) return rejectInvalidCredentials(res, startedAt);

    const matches = await db('technicians')
      .whereRaw('LOWER(BTRIM(email)) = ?', [normalizedEmail])
      .whereIn('role', ['admin', 'technician'])
      .where({ active: true })
      .select('*');

    const candidate = matches.length === 1 ? matches[0] : null;
    const ownHash = typeof candidate?.password_hash === 'string' && candidate.password_hash
      ? candidate.password_hash
      : null;
    // The comparison always runs, for timing. A match against the fixed stand-in hash proves nothing about an
    // account: a row with no password of its own (a hire who has not set one yet, or who signs in with Google)
    // never gets a password session.
    const valid = await bcrypt.compare(password, ownHash || DUMMY_STAFF_PASSWORD_HASH) && Boolean(ownHash);

    if (matches.length !== 1) {
      if (matches.length > 1) {
        logger.error(`[staff-auth] Login blocked by canonical email collision (matches=${matches.length})`);
      }
      return rejectInvalidCredentials(res, startedAt);
    }
    const tech = candidate;
    if (!valid) return rejectInvalidCredentials(res, startedAt);

    return await respondWithStaffSession(req, res, tech);
  } catch (err) { next(err); }
}

// The end of every staff sign-in that proved who the person is (the password
// here, or Google through /google/finish).
async function respondWithStaffSession(req, res, tech, { viaGoogle = false } = {}) {
  const enrolled = adminMfaLive() && staffMfa.mfaEnabled(tech);
  const googleAuthAt = viaGoogle ? Math.floor(Date.now() / 1000) : null;
  // A Google sign-in from a remembered device counts as the code and its
  // session carries the two-step mark (owner 2026-11-02, option A).
  const rememberedGoogle = viaGoogle && enrolled && deviceRemembered(req, tech);
  // Two-step sign-in: otherwise the first factor alone issues no session for
  // an enrolled staff member — only a short-lived challenge for
  // POST /login/mfa, which then remembers the device.
  if (enrolled && !rememberedGoogle) {
    // The challenge is a short-lived bearer: same privacy headers as
    // /login/mfa (gate-off answers keep their headers unchanged).
    noStore(req, res, () => {});
    return res.json({
      mfaRequired: true,
      challengeToken: jwt.sign({
        technicianId: tech.id,
        type: MFA_CHALLENGE_TYPE,
        tokenVersion: staffTokenVersion(tech),
        ...(googleAuthAt ? { googleAuthAt } : {}),
      }, config.jwt.secret, { expiresIn: MFA_CHALLENGE_TTL }),
    });
  }

  const { token, refreshToken } = mintStaffTokens(tech, { mfa: rememberedGoogle, googleAuthAt });

  await db('technicians').where({ id: tech.id }).update({ last_login_at: db.fn.now() });
  setAdminMarkerCookie(res, tech.id);
  setRefreshCookie(res, refreshToken, tech);

  return res.json({
    token,
    user: staffUser(tech),
  });
}

router.post('/login', login);

// ── Sign in with Google (GATE_STAFF_GOOGLE_SIGNIN) ──────────────────────────
// services/staff-google-signin.js holds the flow. Dark (or no Google client
// configured) = the generic 404 on every route but /google/status.

const googleRedirectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many sign-in attempts. Please try again in 15 minutes.' },
  // Unauthenticated endpoint: attached JWTs must not create extra buckets.
  keyGenerator: unauthenticatedAuthLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});

const googleFinishLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { error: 'Too many sign-in attempts. Please try again in 15 minutes.' },
  keyGenerator: unauthenticatedAuthLimitKey,
  skip: () => process.env.NODE_ENV !== 'production',
});

function requireGoogleSignin(req, res, next) {
  if (!googleSignin.googleSigninReady()) {
    return res.status(404).json(require('../middleware/errors').notFoundBody(req));
  }
  return next();
}

// The signed-out sign-in page asks whether to show the button.
router.get('/google/status', (req, res) => {
  res.json({ enabled: googleSignin.googleSigninReady() });
});

async function googleStart(req, res, next) {
  try {
    const started = await googleSignin.startAttempt({
      client: String(req.query.client || ''),
      challenge: String(req.query.challenge || ''),
    });
    if (started.error) {
      return res.status(400).json({ error: 'Start Google sign-in from the Waves sign-in page.' });
    }
    res.cookie(googleSignin.STATE_COOKIE, started.state, googleSignin.stateCookieOptions(googleSignin.ATTEMPT_TTL_MS));
    return res.redirect(302, started.authUrl);
  } catch (err) { return next(err); }
}

async function googleCallback(req, res, next) {
  try {
    const outcome = await googleSignin.completeCallback({
      state: req.query.state,
      cookieState: googleSignin.readStateCookie(req),
      code: req.query.code,
      googleError: req.query.error,
    });
    res.clearCookie(googleSignin.STATE_COOKIE, googleSignin.stateCookieOptions());
    return res.redirect(302, googleSignin.callbackRedirect(outcome));
  } catch (err) { return next(err); }
}

// Every refusal (unknown, used or expired result, a different page's secret,
// a link changed since the callback) is the same 401: the page starts over.
async function googleFinish(req, res, next) {
  try {
    const tech = await googleSignin.consumeResult(req.body || {});
    if (!tech) {
      return res.status(401).json({ error: 'Your Google sign-in expired. Try again.', code: 'GOOGLE_SIGNIN_EXPIRED' });
    }
    return await respondWithStaffSession(req, res, tech, { viaGoogle: true });
  } catch (err) { return next(err); }
}

router.get('/google/start', requireGoogleSignin, noStore, googleRedirectLimiter, googleStart);
router.get('/google/callback', requireGoogleSignin, noStore, googleRedirectLimiter, googleCallback);
router.post('/google/finish', requireGoogleSignin, noStore, googleFinishLimiter, googleFinish);

// `invalidStatus`: the login step answers a wrong code 401 (no session yet);
// the signed-in management routes answer it 400 so a typo never reads as a
// revoked session.
function mfaFailureResponse(res, result, invalidStatus = 401) {
  if (result.reason === 'revoked') {
    return res.status(401).json({ error: 'Session has been revoked', code: 'TOKEN_REVOKED' });
  }
  if (result.reason === 'locked') {
    return res.status(429).json({ error: 'Too many wrong codes. Try again in 15 minutes.', code: 'MFA_LOCKED' });
  }
  if (result.reason === 'unavailable') {
    return res.status(503).json({ error: 'Two-step sign-in cannot check codes right now. Try again shortly.', code: 'MFA_UNAVAILABLE' });
  }
  return res.status(invalidStatus).json({ error: 'That code did not work. Check your authenticator app and try again.', code: 'MFA_INVALID' });
}

// A signed JWT's shape, bounded (the challenge is ~250 characters).
const JWT_SHAPE_RE = /^[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]{1,512}$/;
// An authenticator code or a recovery code, as typed (spaces and dashes).
const MFA_CODE_INPUT_RE = /^[\sA-Za-z0-9-]{6,64}$/;

// Step two of an enrolled staff member's sign-in: the challenge from /login
// plus a 6-digit authenticator code or a recovery code. A malformed body and
// an unknown, expired, revoked or ineligible challenge all answer the same
// generic 404 as the dark route (the public token-route baseline); the
// sign-in page restarts at the password step on it. Only a wrong code for a
// live challenge says so (401 MFA_INVALID).
async function loginMfa(req, res, next) {
  try {
    const { challengeToken, code } = req.body || {};
    const restart = () => res.status(404).json(require('../middleware/errors').notFoundBody(req));
    if (!JWT_SHAPE_RE.test(String(challengeToken ?? '')) || !MFA_CODE_INPUT_RE.test(String(code ?? ''))) {
      return restart();
    }
    let claims;
    try {
      claims = jwt.verify(challengeToken, config.jwt.secret);
    } catch {
      return restart();
    }
    if (claims?.type !== MFA_CHALLENGE_TYPE || !claims.technicianId || !Number.isInteger(claims.tokenVersion)) return restart();

    const tech = await db('technicians')
      .where({ id: claims.technicianId, active: true })
      .whereIn('role', ['admin', 'technician'])
      .first();
    if (!tech || Number(tech.auth_token_version) !== claims.tokenVersion || !staffMfa.mfaEnabled(tech)) return restart();

    const result = await staffMfa.verifySecondFactor(tech.id, code, { expectedTokenVersion: claims.tokenVersion });
    if (result.reason === 'revoked') return restart();
    if (!result.ok) return mfaFailureResponse(res, result);

    const { token, refreshToken } = mintStaffTokens(tech, {
      mfa: true,
      mfaRecoveryUntil: result.method === 'recovery' ? staffMfa.recoveryReplaceDeadline() : null,
      googleAuthAt: Number.isFinite(claims.googleAuthAt) ? claims.googleAuthAt : null,
    });
    // Best-effort: the code (possibly the last recovery code) is already
    // spent, so a failed timestamp write must not withhold the session.
    await db('technicians').where({ id: tech.id }).update({ last_login_at: db.fn.now() })
      .catch((stampErr) => logger.warn(`[staff-auth] last_login_at stamp failed after two-step sign-in (${stampErr?.code || 'db_error'})`));
    setAdminMarkerCookie(res, tech.id);
    setRefreshCookie(res, refreshToken, tech);
    rememberDevice(res, tech);
    return res.json({ token, user: staffUser(tech) });
  } catch (err) { return next(err); }
}

// Dark = the generic unknown-route 404 (server/middleware/staff-mfa-guard.js,
// also mounted ahead of every limiter in server/index.js).
router.post('/login/mfa', ...loginMfaPreParserGuard, loginMfa);

// The self-service two-step routes exist only while GATE_ADMIN_MFA is on.
function requireMfaGate(req, res, next) {
  if (!adminMfaLive()) return res.status(404).json({ error: 'Not found' });
  return next();
}

async function currentPasswordMatches(tech, currentPassword) {
  if (typeof currentPassword !== 'string' || !currentPassword) return false;
  if (Buffer.byteLength(currentPassword, 'utf8') > MAX_STAFF_PASSWORD_BYTES) return false;
  if (typeof tech.password_hash !== 'string' || !tech.password_hash) return false;
  return bcrypt.compare(currentPassword, tech.password_hash);
}

// Re-auth gate for self-service two-step setup / turn-off: password accounts
// must confirm their current password; Google-only hires (no password by owner
// ruling) must hold a fresh Google Sign-In proof from the last 10 minutes.
async function authorizeMfaChange(req, res) {
  const tech = req.technician;
  if (staffMfa.isGoogleOnlyStaff(tech)) {
    if (!staffMfa.hasRecentGoogleAuth(req.staffToken)) {
      res.status(403).json({
        error: 'Confirm with Google sign-in to manage two-step sign-in. Sign in with Google again and retry within 10 minutes.',
        code: 'GOOGLE_REAUTH_REQUIRED',
      });
      return false;
    }
    return true;
  }
  const { currentPassword } = req.body || {};
  if (!(await currentPasswordMatches(tech, currentPassword))) {
    res.status(400).json({ error: 'Current password is incorrect' });
    return false;
  }
  return true;
}

async function mfaStatus(req, res, next) {
  try {
    return res.json(await staffMfa.status(req.technician, req.staffToken));
  } catch (err) { return next(err); }
}

// Starts (or, with the current code, replaces) an authenticator. Always asks
// for fresh account proof (current password, or a recent Google sign-in for
// Google-only hires), so a borrowed session alone cannot bind an authenticator
// to the account. A session that just signed in with a recovery code (the
// lost-phone path) may replace it without another code.
async function mfaSetup(req, res, next) {
  try {
    const tech = req.technician;
    const { code } = req.body || {};
    if (!(await authorizeMfaChange(req, res))) return undefined;
    const needsCode = staffMfa.mfaEnabled(tech) && !staffMfa.recoverySessionCanReplace(req.staffToken);
    if (needsCode && (typeof code !== 'string' || !code.trim() || code.length > 64)) {
      return res.status(400).json({ error: 'Enter a code from your current authenticator app to replace it.' });
    }
    // The current code is checked in the same transaction that writes the
    // pending setup: a recovery code is consumed only if the setup starts.
    const started = await staffMfa.startSetup(tech, { expectedTokenVersion: staffTokenVersion(tech), code: needsCode ? code : null });
    if (!started.ok) return mfaFailureResponse(res, started, 400);
    // A recovery code spent here (lost authenticator) gives this session the
    // same replacement window a recovery-code sign-in gets, so a failed,
    // expired or cancelled setup can be retried with the password alone.
    let recoverySession = {};
    if (started.method === 'recovery') {
      const { token, refreshToken } = mintStaffTokens(tech, {
        mfa: true,
        mfaRecoveryUntil: staffMfa.recoveryReplaceDeadline(),
        googleAuthAt: staffMfa.hasRecentGoogleAuth(req.staffToken) ? req.staffToken.googleAuthAt : null,
      });
      setRefreshCookie(res, refreshToken, tech);
      recoverySession = { token, replaceWithoutCode: true };
    }
    return res.json({
      secret: started.secret,
      otpauthUrl: started.otpauthUrl,
      expiresInMinutes: staffMfa.PENDING_SETUP_TTL_MS / 60000,
      ...recoverySession,
    });
  } catch (err) {
    if (err.status === 503) return res.status(503).json({ error: err.message });
    return next(err);
  }
}

async function mfaConfirm(req, res, next) {
  try {
    const { code } = req.body || {};
    if (typeof code !== 'string' || !code.trim() || code.length > 64) {
      return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app.' });
    }
    const result = await staffMfa.confirmSetup(req.technician, code, {
      expectedTokenVersion: staffTokenVersion(req.technician),
    });
    if (!result.ok) {
      if (result.reason === 'revoked') {
        return res.status(401).json({ error: 'Session has been revoked', code: 'TOKEN_REVOKED' });
      }
      if (result.reason === 'no_pending' || result.reason === 'expired') {
        return res.status(409).json({ error: 'This setup expired. Start again to get a new QR code.', code: 'MFA_SETUP_EXPIRED' });
      }
      return mfaFailureResponse(res, result, 400);
    }
    const tech = result.technician;
    // The credential version moved, so every earlier session and device is
    // signed out; this session passed the new factor and continues on a
    // fresh two-step token minted from the row the fence wrote.
    disconnectRevokedStaffSessions(tech.id, 'mfa_enrolled');
    const { token, refreshToken } = mintStaffTokens(tech, {
      mfa: true,
      ...(Number.isInteger(req.staffToken?.googleAuthAt) ? { googleAuthAt: req.staffToken.googleAuthAt } : {}),
    });
    setAdminMarkerCookie(res, tech.id);
    setRefreshCookie(res, refreshToken, tech);
    return res.json({ token, user: staffUser(tech), recoveryCodes: result.recoveryCodes });
  } catch (err) { return next(err); }
}

async function mfaRegenerateRecoveryCodes(req, res, next) {
  try {
    const tech = req.technician;
    const { code } = req.body || {};
    if (!staffMfa.mfaEnabled(tech)) return res.status(409).json({ error: 'Two-step sign-in is not set up.' });
    if (typeof code !== 'string' || !code.trim() || code.length > 64) {
      return res.status(400).json({ error: 'Enter the code from your authenticator app.' });
    }
    // The code is checked and the new batch written in one transaction.
    const regenerated = await staffMfa.regenerateRecoveryCodes(tech.id, { expectedTokenVersion: staffTokenVersion(tech), code });
    if (!regenerated.ok) return mfaFailureResponse(res, regenerated, 400);
    return res.json({ recoveryCodes: regenerated.recoveryCodes });
  } catch (err) { return next(err); }
}

async function mfaDisable(req, res, next) {
  try {
    const tech = req.technician;
    const { code } = req.body || {};
    if (!staffMfa.mfaEnabled(tech)) return res.status(409).json({ error: 'Two-step sign-in is not set up.' });
    if (staffMfa.enrollmentRequired({ ...tech, mfa_enabled_at: null })) {
      return res.status(409).json({ error: 'Two-step sign-in is required for admin accounts. Replace your authenticator instead of turning it off.', code: 'MFA_REQUIRED_FOR_ROLE' });
    }
    if (!(await authorizeMfaChange(req, res))) return undefined;
    if (typeof code !== 'string' || !code.trim() || code.length > 64) {
      return res.status(400).json({ error: 'Enter the code from your authenticator app.' });
    }
    // The code is checked and the factor removed in one transaction.
    const disabled = await staffMfa.disable(tech.id, { expectedTokenVersion: staffTokenVersion(tech), code });
    if (!disabled.ok) return mfaFailureResponse(res, disabled, 400);
    // Every earlier session and device is signed out; this one continues.
    disconnectRevokedStaffSessions(tech.id, 'mfa_disabled');
    const { token, refreshToken } = mintStaffTokens(disabled.technician, {
      ...(Number.isInteger(req.staffToken?.googleAuthAt) ? { googleAuthAt: req.staffToken.googleAuthAt } : {}),
    });
    setAdminMarkerCookie(res, tech.id);
    setRefreshCookie(res, refreshToken, disabled.technician);
    return res.json({ ok: true, token, user: staffUser(disabled.technician) });
  } catch (err) { return next(err); }
}

// noStore: these answers carry sessions, the authenticator secret or
// recovery codes.
router.get('/mfa', noStore, adminAuthenticate, requireMfaGate, mfaStatus);
router.post('/mfa/totp/setup', noStore, adminAuthenticate, requireMfaGate, mfaManageLimiter, mfaSetup);
router.post('/mfa/totp/confirm', noStore, adminAuthenticate, requireMfaGate, mfaManageLimiter, mfaConfirm);
router.post('/mfa/recovery-codes', noStore, adminAuthenticate, requireMfaGate, mfaManageLimiter, mfaRegenerateRecoveryCodes);
router.post('/mfa/disable', noStore, adminAuthenticate, requireMfaGate, mfaManageLimiter, mfaDisable);

async function lockStaffAccountMutations(trx) {
  await trx.raw('LOCK TABLE technicians IN SHARE ROW EXCLUSIVE MODE');
}

function canonicalStaffEmailQuery(connection, email) {
  return connection('technicians')
    .whereNotNull('email')
    .whereRaw('LOWER(BTRIM(email)) = ?', [email]);
}

function disconnectRevokedStaffSessions(technicianId, reason, session = null) {
  try {
    // Lazy require avoids coupling route module initialization to Socket.io's
    // server bootstrap. The helper is a no-op before sockets attach.
    const { disconnectStaffSockets } = require('../sockets');
    if (session) disconnectStaffSockets(technicianId, reason, session);
    else disconnectStaffSockets(technicianId, reason);
  } catch (error) {
    logger.error(`[staff-auth] Live-session disconnect failed for technician id=${technicianId} (${error.message})`);
  }
}

async function issuePasswordReset(email) {
  const normalizedEmail = normalizeStaffEmail(email);
  if (!normalizedEmail) return { issued: false };
  const { token, tokenHash } = mintResetToken();
  const now = new Date();
  const cooldownCutoff = new Date(now.getTime() - RESET_REQUEST_COOLDOWN_MS);
  const expiresAt = new Date(now.getTime() + (RESET_LINK_TTL_MINUTES * 60 * 1000));

  // Serialize every staff identity writer, then fail closed unless the
  // canonical email resolves to exactly one active staff row. Without this,
  // duplicate rows would receive the same token hash and token consumption
  // could reset an arbitrary privilege row.
  const tech = await db.transaction(async (trx) => {
    await lockStaffAccountMutations(trx);
    const matches = await canonicalStaffEmailQuery(trx, normalizedEmail)
      .where({ active: true })
      .whereIn('role', ['admin', 'technician'])
      .select('id', 'email', 'google_only_login_at', 'google_email', 'password_hash');
    if (matches.length !== 1) {
      if (matches.length > 1) {
        logger.error(`[staff-auth] Password reset blocked by canonical email collision (matches=${matches.length})`);
      }
      return null;
    }
    // A Google-only account (the Team tab's Hired press on a row with a linked company Google address) has no
    // password by design. The email on that row can be one typed on a job application, which nobody proved, so a
    // reset request sends it nothing. The table's CHECK refuses a token on such a row as well.
    if (matches[0].google_only_login_at) return null;
    // The same for any row that has a linked Google address and no password (staff-reset-token resetClosed). An admin who
    // wants this person on a password presses Resend link, or clears the Google sign-in.
    if (resetClosed(matches[0])) return null;

    const [updated] = await trx('technicians')
      .where({ id: matches[0].id, active: true })
      .where(function resetCooldown() {
        this.whereNull('password_reset_requested_at')
          .orWhere('password_reset_requested_at', '<=', cooldownCutoff);
      })
      .update({
        password_reset_token_hash: tokenHash,
        password_reset_expires_at: expiresAt,
        password_reset_requested_at: now,
        updated_at: trx.fn.now(),
      })
      .returning(['id']);
    return updated ? { id: updated.id, email: normalizedEmail } : null;
  });

  if (!tech) return { issued: false };

  try {
    await sendStaffPasswordResetEmail({
      technicianId: tech.id,
      email: tech.email,
      token,
    });
  } catch (error) {
    // A provider 5xx/network failure is ambiguous: the message may have been
    // accepted before the response was lost. Keep that short-lived token so a
    // possibly delivered link remains usable. Definite pre-send/4xx failures
    // clear it; the hash condition cannot erase a newer concurrent request.
    const status = Number(error?.status);
    const definitelyNotQueued = error?.definitelyNotQueued === true
      || (Number.isInteger(status) && status >= 400 && status < 500);
    if (definitelyNotQueued) {
      await db('technicians')
        .where({ id: tech.id, password_reset_token_hash: tokenHash })
        .update({
          password_reset_token_hash: null,
          password_reset_expires_at: null,
          password_reset_requested_at: null,
          updated_at: db.fn.now(),
        });
    } else {
      logger.warn(`[staff-auth] Retaining reset token after ambiguous delivery failure (status=${error?.status || 'n/a'})`);
    }
    throw error;
  }

  return { issued: true };
}

function forgotPassword(req, res) {
  const email = normalizeStaffEmail(req.body?.email);
  if (email) {
    // Return the same response at the same point for known and unknown
    // addresses. The caught background task avoids an account-existence
    // oracle while preserving operational visibility without logging PII.
    void issuePasswordReset(email).catch((error) => {
      logger.error(`[staff-auth] Password reset issuance failed (status=${error?.status || 'n/a'})`);
    });
  }
  return res.status(200).json(GENERIC_RESET_RESPONSE);
}

async function resetPassword(req, res, next) {
  try {
    const { token, newPassword } = req.body || {};
    const policyError = validateStaffPassword(newPassword);
    if (policyError) return res.status(400).json({ error: policyError });
    if (typeof token !== 'string' || !RESET_TOKEN_RE.test(token)) {
      return res.status(400).json({ error: 'Reset link is invalid or expired' });
    }

    const tokenHash = hashResetToken(token);
    const tech = await db('technicians')
      .where({ password_reset_token_hash: tokenHash, active: true })
      .whereIn('role', ['admin', 'technician'])
      .where('password_reset_expires_at', '>', db.fn.now())
      .first();
    if (!tech || redeemClosed(tech)) return res.status(400).json({ error: 'Reset link is invalid or expired' });
    if (tech.password_hash && await bcrypt.compare(newPassword, tech.password_hash)) {
      return res.status(400).json({ error: 'New password must be different from the current password' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    const currentVersion = staffTokenVersion(tech);
    const updated = await db.transaction(async (trx) => {
      const [row] = await trx('technicians')
        .where({
          id: tech.id,
          active: true,
          auth_token_version: currentVersion,
          password_reset_token_hash: tokenHash,
        })
        .where('password_reset_expires_at', '>', trx.fn.now())
        // The Google address can be linked between the read above and this write.
        .whereRaw(`NOT ${REDEEM_CLOSED_SQL}`, REDEEM_CLOSED_BINDINGS)
        .update({
          password_hash: passwordHash,
          auth_token_version: currentVersion + 1,
          must_change_password: false,
          password_changed_at: trx.fn.now(),
          password_reset_token_hash: null,
          password_reset_expires_at: null,
          password_reset_requested_at: null,
          last_login_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        })
        .returning('*');
      if (row) await PushService.deactivateStaffUser(row.id, trx);
      return row || null;
    });
    if (!updated) return res.status(400).json({ error: 'Reset link is invalid or expired' });

    disconnectRevokedStaffSessions(updated.id, 'password_reset');
    // A reset link proves the inbox, not the authenticator: an enrolled staff
    // member signs in again with the new password and their code.
    if (adminMfaLive() && staffMfa.mfaEnabled(updated)) {
      clearRefreshCookie(res);
      return res.json({ passwordReset: true, signInRequired: true });
    }
    const { token: accessToken, refreshToken } = mintStaffTokens(updated);
    setAdminMarkerCookie(res, updated.id);
    setRefreshCookie(res, refreshToken, updated);
    return res.json({ token: accessToken, user: staffUser(updated) });
  } catch (error) {
    return next(error);
  }
}

router.post('/forgot-password', resetRequestLimiter, forgotPassword);
router.post('/reset-password', resetSubmitLimiter, resetPassword);

async function changePassword(req, res, next) {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || !currentPassword) {
      return res.status(400).json({ error: 'Current password is required' });
    }
    const policyError = validateStaffPassword(newPassword);
    if (policyError) return res.status(400).json({ error: policyError });

    const tech = req.technician;
    if (!tech.password_hash || !(await bcrypt.compare(currentPassword, tech.password_hash))) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }
    if (await bcrypt.compare(newPassword, tech.password_hash)) {
      return res.status(400).json({ error: 'New password must be different from the current password' });
    }

    const nextTokenVersion = staffTokenVersion(tech) + 1;
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const updated = await db.transaction(async (trx) => {
      const [row] = await trx('technicians')
        .where({ id: tech.id, auth_token_version: staffTokenVersion(tech) })
        .update({
          password_hash: passwordHash,
          auth_token_version: nextTokenVersion,
          must_change_password: false,
          password_changed_at: trx.fn.now(),
          password_reset_token_hash: null,
          password_reset_expires_at: null,
          password_reset_requested_at: null,
          updated_at: trx.fn.now(),
        })
        .returning('*');
      if (row) await PushService.deactivateStaffUser(row.id, trx);
      return row || null;
    });
    if (!updated) {
      return res.status(409).json({ error: 'Account changed before the password could be updated. Sign in again.' });
    }

    disconnectRevokedStaffSessions(updated.id, 'password_changed');
    // The replacement session keeps the two-step mark of the session that
    // changed the password (adminAuthenticate already required it).
    // A recovery-code session keeps its replacement window, never extended.
    const { token, refreshToken } = mintStaffTokens(updated, {
      mfa: req.staffToken?.mfa === true,
      mfaRecoveryUntil: staffMfa.recoverySessionCanReplace(req.staffToken) ? req.staffToken.mfaRecoveryUntil : null,
    });
    setAdminMarkerCookie(res, updated.id);
    setRefreshCookie(res, refreshToken, updated);
    res.json({ token, user: staffUser(updated) });
  } catch (err) { next(err); }
}

router.post('/change-password', adminAuthenticate, changePasswordLimiter, changePassword);

function parseRegisterLicenseFields({ fl_applicator_license, license_expiry }) {
  let applicatorLicense = null;
  if (fl_applicator_license !== undefined && fl_applicator_license !== null && fl_applicator_license !== '') {
    if (typeof fl_applicator_license !== 'string' || !fl_applicator_license.trim() || fl_applicator_license.trim().length > 50) {
      return { status: 400, body: { error: 'fl_applicator_license must be a string of at most 50 characters' } };
    }
    applicatorLicense = fl_applicator_license.trim();
  }
  let licenseExpiry = null;
  if (license_expiry !== undefined && license_expiry !== null && license_expiry !== '') {
    if (!validDateOnly(license_expiry)) {
      return { status: 400, body: { error: 'license_expiry must be a valid YYYY-MM-DD date' } };
    }
    licenseExpiry = license_expiry;
  }
  return { applicatorLicense, licenseExpiry };
}

function parseRegisterRequest(req) {
  const { name, email, password, role, fl_applicator_license, license_expiry } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || !email || !password) {
    return { status: 400, body: { error: 'Name, email, password required' } };
  }
  const normalizedName = name.trim();
  const normalizedEmail = normalizeStaffEmail(email);
  if (!normalizedEmail) return { status: 400, body: { error: 'A valid staff email is required' } };
  const fullAccessEmailGuard = assertMayChangeFullAccessEmail(req, { fromEmail: null, toEmail: normalizedEmail });
  if (fullAccessEmailGuard) return { status: 403, body: fullAccessEmailGuard };
  const staffRole = role || 'technician';
  if (!['admin', 'technician'].includes(staffRole)) {
    return { status: 400, body: { error: 'Role must be admin or technician' } };
  }
  if (staffRole === 'admin' && !ibFullAccess(req)) {
    return { status: 403, body: { error: 'Only the owner account can create an admin account.' } };
  }
  const policyError = validateStaffPassword(password);
  if (policyError) return { status: 400, body: { error: policyError } };
  const license = parseRegisterLicenseFields({ fl_applicator_license, license_expiry });
  if (license.status) return license;
  return {
    normalizedName,
    normalizedEmail,
    password,
    staffRole,
    applicatorLicense: license.applicatorLicense,
    licenseExpiry: license.licenseExpiry,
  };
}

async function register(req, res, next) {
  try {
    const parsed = parseRegisterRequest(req);
    if (parsed.status) return res.status(parsed.status).json(parsed.body);
    const { normalizedName, normalizedEmail, password, staffRole, applicatorLicense, licenseExpiry } = parsed;

    const hash = await bcrypt.hash(password, 12);
    const outcome = await db.transaction(async (trx) => {
      // Canonical lock order matching job-offers.js & admin-timetracking.js: payroll BEFORE staff identity.
      await lockPayrollMutations(trx);
      await lockStaffAccountMutations(trx);
      // One mailbox, one staff row: not another row's email and not another row's linked Google address.
      const existing = await findStaffByLoginEmail(trx, normalizedEmail);
      if (existing) return { conflict: true };
      const [tech] = await trx('technicians').insert({
        name: normalizedName,
        email: normalizedEmail,
        password_hash: hash,
        role: staffRole,
        // employmentPatch keeps the legacy `active` column in step; a
        // registered hire signs in but takes no field work until the Team
        // tab marks them field-dispatchable.
        ...employmentPatch('active'),
        // The register password is chosen by the owner and handed over
        // out-of-band — force the hire to set their own at first login
        // (middleware 403s everything else until they do). The rotation
        // pairing matches rotate-legacy-staff-passwords: flag armed,
        // password_changed_at NULL until the hire actually rotates (the
        // reset/change handlers stamp it).
        must_change_password: true,
        password_changed_at: null,
        fl_applicator_license: applicatorLicense,
        license_expiry: licenseExpiry,
      }).returning('*');
      // Same start as a Team-tab hire: every category pending review until
      // the Capabilities editor marks it Qualified.
      await seedNewHireCapabilities(trx, tech.id);
      await syncEmploymentPeriods(trx, {
        technicianId: tech.id,
        previousStatus: null,
        nextStatus: 'active',
        hireDate: null,
        createdAt: tech.created_at || null,
        currentEmploymentEndedOn: null,
      });
      return { tech };
    });
    if (outcome.conflict) return res.status(409).json({ error: 'Email already in use' });
    const { tech } = outcome;

    res.status(201).json({
      id: tech.id,
      name: tech.name,
      email: tech.email,
      role: tech.role,
      mustChangePassword: Boolean(tech.must_change_password),
      flApplicatorLicense: tech.fl_applicator_license || null,
      licenseExpiry: tech.license_expiry || null,
    });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email already in use' });
    return next(err);
  }
}

function verifyRefreshCookie(req) {
  const raw = readCookie(req, REFRESH_COOKIE);
  if (!raw || !JWT_SHAPE_RE.test(raw)) return { error: 'Refresh session required', code: 'REFRESH_REQUIRED' };
  let claims;
  try {
    claims = jwt.verify(raw, config.jwt.secret, { algorithms: ['HS256'] });
  } catch {
    return { error: 'Refresh session expired', code: 'REFRESH_INVALID' };
  }
  if (
    claims?.type !== 'refresh'
    || !claims.technicianId
    || claims.scope === 'terminal'
    || !Number.isInteger(claims.tokenVersion)
    || claims.tokenVersion < 1
    || !isValidJti(claims.jti)
  ) {
    return { error: 'Invalid refresh token', code: 'REFRESH_INVALID' };
  }
  return { claims };
}

async function refreshSession(req, res, next) {
  try {
    const header = typeof req.get === 'function'
      ? req.get('x-waves-refresh')
      : req.headers?.['x-waves-refresh'];
    if (header !== '1') {
      return res.status(403).json({ error: 'Refresh header required', code: 'CSRF_REQUIRED' });
    }
    const parsed = verifyRefreshCookie(req);
    if (parsed.error) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: parsed.error, code: parsed.code });
    }
    const { claims } = parsed;
    const tech = await db('technicians').where({ id: claims.technicianId }).first();
    const activeStaff = Boolean(tech && tech.employment_status === 'active' && ['admin', 'technician'].includes(tech.role));
    const versionOk = activeStaff && Number(tech.auth_token_version) === claims.tokenVersion;
    const revoked = versionOk ? await isStaffSessionRevoked(claims) : true;
    if (!activeStaff || !versionOk || revoked) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Session has been revoked', code: 'TOKEN_REVOKED' });
    }
    if (tech.must_change_password) {
      clearRefreshCookie(res);
      return res.status(403).json({ error: 'Password change required', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    const mfaBlock = staffMfa.sessionMfaBlock(claims, tech);
    if (mfaBlock) {
      clearRefreshCookie(res);
      return res.status(mfaBlock.status).json({ error: mfaBlock.error, code: mfaBlock.code });
    }
    const token = mintStaffAccessToken(tech, {
      sid: resolveSessionSid(claims),
      mfa: claims.mfa === true,
      mfaRecoveryUntil: staffMfa.recoverySessionCanReplace(claims) ? claims.mfaRecoveryUntil : null,
      googleAuthAt: staffMfa.hasRecentGoogleAuth(claims) ? claims.googleAuthAt : null,
    });
    setAdminMarkerCookie(res, tech.id);
    return res.json({ token, user: staffUser(tech) });
  } catch (err) {
    return next(err);
  }
}

function resolveSessionSid(claims) {
  return isValidJti(claims?.sid) ? claims.sid : claims?.jti;
}

const LEGACY_TERMINAL_REVOCATION_FLOOR_MS = 15 * 60 * 1000;

function legacyAccessRevocationExpiry(expSeconds) {
  const claimMs = Number.isInteger(expSeconds) ? expSeconds * 1000 : 0;
  return Math.max(claimMs, Date.now() + LEGACY_TERMINAL_REVOCATION_FLOOR_MS);
}

function sessionRevocationExpiry(expSeconds) {
  const claimMs = Number.isInteger(expSeconds) ? expSeconds * 1000 : 0;
  return Math.max(claimMs, Date.now() + REFRESH_COOKIE_MAX_AGE_MS);
}

async function revokeRefreshCookieToken(req, techId) {
  const rawRefresh = readCookie(req, REFRESH_COOKIE);
  if (!rawRefresh || !JWT_SHAPE_RE.test(rawRefresh)) return;
  let claims;
  try { claims = jwt.verify(rawRefresh, config.jwt.secret, { algorithms: ['HS256'] }); } catch { return; }
  if (claims?.type !== 'refresh' || String(claims.technicianId) !== String(techId) || !isValidJti(claims.jti)) return;
  const refreshExpiry = sessionRevocationExpiry(claims.exp);
  await revokeStaffToken({ jti: claims.jti, technicianId: techId, expiresAt: refreshExpiry });
  if (isValidJti(claims.sid)) await revokeStaffToken({ jti: claims.sid, technicianId: techId, expiresAt: refreshExpiry });
}

async function logout(req, res, next) {
  clearRefreshCookie(res);
  clearDeviceCookie(res);
  clearAdminMarkerCookie(res);
  const token = req.staffToken || {};
  const techId = req.technicianId || req.technician?.id;
  try {
    if (techId) {
      const expiresAt = isValidJti(token.sid)
        ? (Number.isInteger(token.exp) ? token.exp * 1000 : null)
        : legacyAccessRevocationExpiry(token.exp);
      await revokeStaffToken({ jti: token.jti, technicianId: techId, expiresAt });
      if (isValidJti(token.sid)) {
        await revokeStaffToken({ jti: token.sid, technicianId: techId, expiresAt: sessionRevocationExpiry(token.exp) });
      }
      await revokeRefreshCookieToken(req, techId);
    }
  } catch (err) { return next(err); }
  // Ordinary sign-out ends only this device's live channel; the account's other
  // sessions stay valid, so their sockets stay up (logout-all sweeps them all).
  const session = {
    issuedAt: Number.isInteger(token.iat) ? token.iat * 1000 : null,
    expiresAt: Number.isInteger(token.exp) ? token.exp * 1000 : null,
    ...(typeof token.jti === 'string' && token.jti ? { jti: token.jti } : {}),
    ...(typeof token.sid === 'string' && token.sid ? { sid: token.sid } : {}),
  };
  disconnectRevokedStaffSessions(techId, 'staff_logout', session);
  return res.json({ ok: true });
}

// A sign-out that never reached the server (no signal, a restart) is finished
// here from the refresh cookie, since the page no longer holds the access token.
// It ends only the login the page names, so a late retry cannot end the login of
// whoever signed in after it. For the same reason it leaves the refresh cookie in
// place: that cookie is refused from now on, and clearing it could remove a newer one.
async function finishMissedLogout(req, res, next) {
  if (req.headers?.authorization || req.headers?.['x-waves-refresh'] !== '1') return next();
  const { claims } = verifyRefreshCookie(req);
  if (!claims || resolveSessionSid(claims) !== req.body?.sid) return res.json({ ok: true });
  try {
    await revokeRefreshCookieToken(req, claims.technicianId);
  } catch (err) { return next(err); }
  clearDeviceCookie(res);
  clearAdminMarkerCookie(res);
  disconnectRevokedStaffSessions(claims.technicianId, 'staff_logout', { sid: req.body.sid });
  return res.json({ ok: true });
}

async function logoutAll(req, res, next) {
  try {
    const tech = req.technician;
    const currentVersion = staffTokenVersion(tech);
    const updated = await db.transaction(async (trx) => {
      await trx.raw('LOCK TABLE technicians IN ROW EXCLUSIVE MODE');
      const [row] = await trx('technicians')
        .where({ id: tech.id, auth_token_version: currentVersion })
        .update({
          auth_token_version: currentVersion + 1,
          updated_at: trx.fn.now(),
        })
        .returning(['id', 'auth_token_version']);
      if (row) await PushService.deactivateStaffUser(row.id, trx);
      return row || null;
    });
    clearRefreshCookie(res);
    clearDeviceCookie(res);
    clearAdminMarkerCookie(res);
    if (!updated) {
      return res.status(401).json({ error: 'Session has been revoked', code: 'TOKEN_REVOKED' });
    }
    disconnectRevokedStaffSessions(updated.id, 'logout_all');
    return res.json({ ok: true });
  } catch (err) { return next(err); }
}

router.post('/refresh', noStore, refreshLimiter, refreshSession);
router.post('/logout', noStore, finishMissedLogout, adminAuthenticate, logout);
router.post('/logout-all', noStore, adminAuthenticate, logoutAll);

router.post('/register', adminAuthenticate, requireAdmin, register);

router.get('/me', adminAuthenticate, (req, res) => {
  const t = req.technician;
  // Refresh the admin marker on every authenticated /me — covers admins
  // who were logged in before the cookie was introduced and rolls the
  // 2-year expiry forward on every active session.
  setAdminMarkerCookie(res, t.id);
  const { callScreenPopLive, saveTimePromiseGuardLive } = require('../config/feature-gates');
  const screenPopEnabled = t.role === 'admin' && callScreenPopLive();
  const saveTimePromiseGuardEnabled = t.role === 'admin' && saveTimePromiseGuardLive();
  res.json({
    ...staffUser(t),
    hasPassword: Boolean(t.password_hash),
    googleOnly: staffMfa.isGoogleOnlyStaff(t),
    ...(ibFullAccess(req) ? { ownerLogin: true } : {}), // the menus show Approvals to this login only
    ...(screenPopEnabled ? { callScreenPopEnabled: true } : {}),
    ...(saveTimePromiseGuardEnabled ? { saveTimePromiseGuardEnabled: true } : {}),
  });
});

module.exports = router;
module.exports._handlers = {
  changePassword,
  finishMissedLogout,
  forgotPassword,
  googleCallback,
  googleFinish,
  googleStart,
  issuePasswordReset,
  lockStaffAccountMutations,
  login,
  loginMfa,
  logout,
  logoutAll,
  mfaConfirm,
  mfaDisable,
  mfaRegenerateRecoveryCodes,
  mfaSetup,
  refreshSession,
  register,
  resetPassword,
};
module.exports._deviceTrust = { DEVICE_COOKIE, clearDeviceCookie, deviceCookieOptions, rememberDevice };
module.exports._refreshCookie = { REFRESH_COOKIE, clearRefreshCookie, refreshCookieOptions, setRefreshCookie };
