const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../models/db');
const { installStaffCallRecordingPrivacy } = require('./staff-call-recording-privacy');
const { stampPortalBuild } = require('./portal-build-header');
const { enforceTechnicianScope } = require('./technician-scope');
const { sessionMfaBlock } = require('../services/staff-mfa');
const { isStaffSessionRevoked } = require('../services/staff-token-revocation');

function isStaffAccessToken(decoded) {
  return decoded?.type === 'access'
    && Number.isInteger(decoded.tokenVersion)
    && decoded.tokenVersion >= 1;
}

function staffTokenVersionMatches(decoded, tech) {
  if (!isStaffAccessToken(decoded)) return false;
  const currentVersion = Number(tech?.auth_token_version);
  return Number.isInteger(currentVersion)
    && currentVersion >= 1
    && decoded.tokenVersion === currentVersion;
}

function passwordChangeRouteAllowed(req) {
  const routePath = `${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, '');
  return routePath === '/api/admin/auth/me'
    || routePath === '/api/admin/auth/change-password'
    || routePath === '/api/admin/auth/logout'
    || routePath === '/api/admin/auth/logout-all';
}

// While GATE_ADMIN_MFA_ENFORCE holds an admin on enrollment, only the profile,
// the two-step setup routes, sign-out and a forced password change answer (a
// forced change runs first; the password check above still applies).
function mfaEnrollmentRouteAllowed(req) {
  const routePath = `${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, '');
  return routePath === '/api/admin/auth/me'
    || routePath === '/api/admin/auth/change-password'
    || routePath === '/api/admin/auth/logout'
    || routePath === '/api/admin/auth/logout-all'
    || routePath === '/api/admin/auth/mfa'
    || routePath === '/api/admin/auth/mfa/totp/setup'
    || routePath === '/api/admin/auth/mfa/totp/confirm';
}

function isActiveStaffAccount(tech) {
  return Boolean(tech && tech.employment_status === 'active' && ['admin', 'technician'].includes(tech.role));
}

function isLogoutRoute(req) {
  const routePath = `${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, '');
  return routePath === '/api/admin/auth/logout' && (!req.method || req.method === 'POST');
}

function verifyAccessToken(rawToken, allowExpired) {
  return allowExpired
    ? jwt.verify(rawToken, config.jwt.secret, { algorithms: ['HS256'], ignoreExpiration: true })
    : jwt.verify(rawToken, config.jwt.secret);
}

// Field view (owner 2026-12-22): an admin's phone asks to be answered as a technician. Only ever lowers an admin to a
// technician; no header value raises anyone. Account routes (sign-in, two-step, password) keep the real role.
function fieldViewAccount(req, tech) {
  if (tech.role !== 'admin' || req.headers['x-waves-field-view'] !== 'technician') return tech;
  if (`${req.baseUrl || ''}${req.path || ''}`.toLowerCase().startsWith('/api/admin/auth/')) return tech;
  // Office messages stay on: the admin reads them anyway, and it is how the owner checks what the switch gives.
  return { ...tech, role: 'technician', can_manage_billing: false, can_use_office_messages: true };
}

async function adminAuthenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Admin authentication required' });
  }

  const logoutRequest = isLogoutRoute(req);
  try {
    // Ordinary single-device sign-out accepts a validly signed EXPIRED staff
    // access JWT so signing out after the 12h access window still revokes and
    // clears the 30-day HttpOnly waves_admin_refresh cookie.
    const decoded = verifyAccessToken(authHeader.split(' ')[1], logoutRequest);
    if (!isStaffAccessToken(decoded)) return res.status(401).json({ error: 'Invalid token type' });
    if (!decoded.technicianId) return res.status(401).json({ error: 'Invalid admin token' });
    if (decoded.scope === 'terminal') return res.status(401).json({ error: 'Terminal-scoped token not accepted here' });

    const tech = await db('technicians').where({ id: decoded.technicianId }).first();
    // Sign-in follows employment_status alone (prospective = not started,
    // inactive = offboarded); field eligibility is a separate question.
    if (!isActiveStaffAccount(tech)) {
      return res.status(401).json({ error: 'Account not found or inactive' });
    }
    if (!staffTokenVersionMatches(decoded, tech)) {
      return res.status(401).json({ error: 'Session has been revoked', code: 'TOKEN_REVOKED' });
    }
    if (!logoutRequest && await isStaffSessionRevoked(decoded)) {
      return res.status(401).json({ error: 'Session has been revoked', code: 'TOKEN_REVOKED' });
    }
    if (tech.must_change_password && !passwordChangeRouteAllowed(req)) {
      return res.status(403).json({
        error: 'Password change required',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }
    if (!logoutRequest) {
      const mfaBlock = sessionMfaBlock(decoded, tech);
      if (mfaBlock && !(mfaBlock.code === 'MFA_ENROLLMENT_REQUIRED' && mfaEnrollmentRouteAllowed(req))) {
        return res.status(mfaBlock.status).json({ error: mfaBlock.error, code: mfaBlock.code });
      }
    }

    req.technician = fieldViewAccount(req, tech);
    req.technicianId = tech.id;
    req.techRole = req.technician.role;
    req.staffToken = decoded;
    installStaffCallRecordingPrivacy(res);
    // Names the live client build on every signed-in staff answer, so an open
    // staff tab knows when its code is out of date. Public routes never come
    // through here, so their answers stay as documented.
    stampPortalBuild(res);
    // Technician reach is an allow-list (GATE_STAFF_DEFAULT_DENY, owner
    // 2026-10-02). Runs here, at the one chokepoint every staff route shares,
    // so a router that forgot requireAdmin is still closed. Admins pass.
    if (enforceTechnicianScope(req, res)) return undefined;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function requireAdmin(req, res, next) {
  if (req.techRole !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}

// Non-middleware variant for PUBLIC routes that offer an optional staff-
// authenticated upgrade (e.g. the estimate tool's draft preview on the public
// /:token/data endpoint). Runs the same checks as adminAuthenticate +
// requireTechOrAdmin — Bearer JWT, non-terminal scope, active technician row,
// staff role — but never writes a response: returns the technician row on
// success and null on ANY failure, so the caller's public behavior is
// unchanged for everyone else.
async function verifyStaffBearer(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  try {
    const decoded = jwt.verify(authHeader.split(' ')[1], config.jwt.secret);
    if (!isStaffAccessToken(decoded)) return null;
    if (!decoded.technicianId) return null;
    if (decoded.scope === 'terminal') return null;
    const tech = await db('technicians').where({ id: decoded.technicianId }).first();
    if (!isActiveStaffAccount(tech)) return null;
    if (!staffTokenVersionMatches(decoded, tech)) return null;
    if (await isStaffSessionRevoked(decoded)) return null;
    if (tech.must_change_password) return null;
    if (sessionMfaBlock(decoded, tech)) return null;
    return fieldViewAccount(req, tech);
  } catch {
    return null;
  }
}

function requireTechOrAdmin(req, res, next) {
  if (!['admin', 'technician'].includes(req.techRole)) return res.status(403).json({ error: 'Staff access required' });
  next();
}

module.exports = {
  adminAuthenticate,
  isStaffAccessToken,
  requireAdmin,
  requireTechOrAdmin,
  staffTokenVersionMatches,
  verifyStaffBearer,
};
