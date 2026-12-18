const express = require('express');
const router = express.Router();
const Sentry = require('@sentry/node');
const Joi = require('joi');
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const { etDateString, etCalendarDayOf } = require('../utils/datetime-et');
const CustomerCredit = require('../services/customer-credit');
const TwilioService = require('../services/twilio');
const {
  authenticate,
  createRefreshSession,
  createContactRefreshSession,
  generateToken,
  reissueRefreshSessionForProperty,
  revokeCustomerRefreshSessions,
  revokeRefreshSession,
  rotateRefreshSession,
} = require('../middleware/auth');
const { accountSavedProperties, appPropertyScopeEnabled, resolveSessionScope, resolvedScopePayload } = require('../services/account-properties');
const logger = require('../services/logger');

// =========================================================================
// App Store reviewer login — lets Apple reviewers sign in without receiving
// an SMS code (the app's login is phone + SMS, which reviewers can't use).
// Active ONLY when BOTH env vars are set, and ONLY for the exact demo phone
// + code. It maps to a real demo customer row (created by the owner) matched
// by REVIEW_LOGIN_PHONE. Zero effect on real customer auth.
//   REVIEW_LOGIN_PHONE = +1XXXXXXXXXX (the demo customer's phone)
//   REVIEW_LOGIN_CODE  = a fixed 6-digit code the reviewer types
// =========================================================================
function normalizePhoneDigits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}
function reviewLoginConfig() {
  const phone = (process.env.REVIEW_LOGIN_PHONE || '').trim();
  const code = (process.env.REVIEW_LOGIN_CODE || '').trim();
  if (!phone || !code) return null;
  return { phoneDigits: normalizePhoneDigits(phone), code };
}
function isReviewPhone(phone) {
  const rl = reviewLoginConfig();
  return Boolean(rl && normalizePhoneDigits(phone) === rl.phoneDigits);
}
function isReviewLogin(phone, code) {
  const rl = reviewLoginConfig();
  return Boolean(rl && normalizePhoneDigits(phone) === rl.phoneDigits && code === rl.code);
}

// =========================================================================
// Rate limiters — protect OTP endpoints from brute force / enumeration
// =========================================================================
const sendCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}:${req.body?.phone || ''}`,
  message: { error: 'Too many requests. Please try again later.' },
});

const verifyCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}:${req.body?.phone || ''}`,
  message: { error: 'Too many verification attempts. Please request a new code.' },
});

const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many refresh attempts.' },
});

// Uniform response used to prevent customer enumeration via /send-code
const UNIFORM_SEND_RESPONSE = {
  success: true,
  message: 'If an account exists for that number, a verification code has been sent.',
};

// Login identity for a phone number: the active profile first; a CANCELLED
// profile only under the C4 read-only allowance (sessionCustomerAdmitted —
// GATE_CANCEL_FLOW_V2 + churned stage), so a churned customer can still sign
// in to see reports and pay a balance. Any other inactive row never logs in.
// Lazy require: the middleware module is mocked wholesale in route tests
// that never exercise login.
async function activeCustomerByPhone(phone) {
  const { sessionCustomerAdmitted } = require('../middleware/auth');
  const digits = String(phone || '').replace(/\D/g, '');
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  const rows = await db('customers')
    .whereNull('deleted_at')
    // Admissibility in SQL, BEFORE the limit: on a phone shared by many
    // inactive profiles, a deactivated pile must not push the one eligible
    // row past the cut. The gate-aware check below still decides.
    .where(function admissible() {
      this.where('active', true).orWhere(function churned() {
        this.where('active', false).where('pipeline_stage', 'churned');
      });
    })
    .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?", [`%${last10}`])
    .orderBy('active', 'desc')
    // NULLS LAST: a legacy row with no flag must never outrank a primary
    // profile (Postgres sorts NULL first on DESC; codex #6363 r3 P2).
    .orderBy('is_primary_profile', 'desc', 'last')
    .orderBy('created_at', 'asc')
    .limit(10);
  return rows.find((row) => sessionCustomerAdmitted(row)) || null;
}

// Contact login (GATE_CONTACT_LOGIN): the ACTIVE customer row that lists this
// number as an on-location contact. Strict active=true — no cancelled
// allowance. When several rows list the same person, the primary profile
// wins, then the oldest, deterministically (owner 2026-10-20: no chooser).
// Consulted only after the holder lookup found nothing: a number that is
// someone's own account always signs in as that account.
async function contactCustomerByPhone(phone) {
  return (await contactCustomersByPhone(phone))[0] || null;
}

// Every ACTIVE row that lists this number as an on-location contact, in
// landing order: [{ customer, contact }]. The first is where the login lands;
// the rest are the contact's switch targets (/auth/properties +
// /auth/select-property, the same switcher a multi-property holder uses).
async function contactCustomersByPhone(phone) {
  const { findServiceContactSlotByPhoneKey, contactSlotMayLogIn } = require('../services/customer-contact');
  const last10 = normalizePhoneDigits(phone);
  if (last10.length < 10) return [];
  const rows = await db('customers')
    .whereNull('deleted_at')
    .where({ active: true })
    .where(function anySlot() {
      for (const col of ['service_contact_phone', 'service_contact2_phone', 'service_contact3_phone']) {
        this.orWhereRaw(`regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g') LIKE ?`, [`%${last10}`]);
      }
    })
    // NULLS LAST: a legacy row with no flag must never outrank a primary
    // profile (Postgres sorts NULL first on DESC; codex #6363 r3 P2). No
    // LIMIT: the eligibility test below runs in JS, and a number reused
    // across many rows (a property manager's) must not have its one
    // eligible row cut off by a cap on the ineligible ones (codex r7 P2).
    .orderBy('is_primary_profile', 'desc', 'last')
    .orderBy('created_at', 'asc');
  const matches = [];
  for (const row of rows) {
    // Only a number the holder attested to may log in (customer-contact.js
    // contactSlotMayLogIn): an inferred, unconsented slot phone is unknown.
    if (!contactSlotMayLogIn(row, last10)) continue;
    const contact = findServiceContactSlotByPhoneKey(row, last10);
    if (contact) matches.push({ customer: row, contact });
  }
  return matches;
}

// The property list of a contact session: every row the number is a contact
// on (one entry each, the signed-in row included). The client's switcher
// shows it only when there is more than one.
async function contactPropertiesForSession(req) {
  const matches = await contactCustomersByPhone(req.contactSession.phone);
  const mine = matches.some((m) => String(m.customer.id) === String(req.customer.id));
  const rows = mine ? matches.map((m) => m.customer) : [req.customer, ...matches.map((m) => m.customer)];
  // Each entry names the house that row's contact reads are scoped to — one
  // customer_properties read for every row, not one per row (codex #6364 r2
  // P2: a number on many rows would hold a pool connection per row at once).
  const scopes = await require('../services/contact-session-projection').contactRecordScopes(rows.map((row) => row.id));
  return rows.map((row) => contactPropertyPayload(row, scopes.get(String(row.id))));
}

// Who a phone number signs in as: { customer, contact } — contact null for
// the account holder. Used by BOTH send-code and verify-code so a contact's
// code is actually sent and then accepted.
async function resolveLoginIdentity(phone) {
  const holder = await holderLoginIdentity(phone);
  if (holder) return holder;
  if (!require('../config/feature-gates').contactLoginLive()) return null;
  return contactCustomerByPhone(phone);
}

// The account holder's row alone — the App Store reviewer bypass's only
// identity (codex #6363 r29 security P2): with the fixed REVIEW_LOGIN_CODE
// standing in for the OTP, a contact identity must never be minted through
// it, or a reviewer (or anyone holding the code) with the demo row absent
// would reach a real customer's address, visits and reports as that
// customer's contact. null when no active holder row carries the number.
async function holderLoginIdentity(phone) {
  const holder = await activeCustomerByPhone(phone);
  return holder ? { customer: holder, contact: null } : null;
}

// What /auth/me and verify-code tell the client about WHO is signed in.
function actorPayload(contact) {
  if (!contact) return { kind: 'holder' };
  const base = { kind: 'contact', slot: contact.slot, name: contact.name || '', phone: contact.phone, email: contact.email || '' };
  if (!require('../config/feature-gates').contactFullAccessLive?.()) return base;
  return {
    ...base,
    accessLevel: contact.accessLevel === 'full_access' ? 'full_access' : 'view_only',
  };
}

async function resolveContactAccessForLogin(customer, contact) {
  if (!contact || !customer) return contact;
  const { isSecondaryProfile, withAccountPrimaryContact } = require('../services/customer-contact');
  const { hasStoredFullAccessGrant, activeFullAccessGrant } = require('../services/contact-access-grants');
  let effectiveCustomer = customer;
  if (isSecondaryProfile(customer) && hasStoredFullAccessGrant(customer, contact.phoneKey)) {
    effectiveCustomer = await withAccountPrimaryContact(customer);
  }
  const grant = activeFullAccessGrant(effectiveCustomer, contact.phoneKey);
  return grant ? { ...contact, accessLevel: 'full_access' } : contact;
}

// The signed-in identity. For a CONTACT session (GATE_CONTACT_LOGIN) that is
// the contact's own name, phone and email — never the account holder's
// (codex round 1 on #6363: the login response carried the holder's identity
// to the contact's device), and no plan tier either: the contact UI mounts
// no plan surface, and the tier is the holder's (codex r6 P2).
function authCustomerPayload(customer, contact = null) {
  const [contactFirst, ...contactRest] = String(contact?.name || '').trim().split(/\s+/).filter(Boolean);
  return {
    id: customer.id,
    accountId: customer.account_id,
    profileLabel: customer.profile_label,
    isPrimaryProfile: customer.is_primary_profile,
    firstName: contact ? (contactFirst || '') : customer.first_name,
    lastName: contact ? contactRest.join(' ') : customer.last_name,
    email: contact ? (contact.email || '') : customer.email,
    phone: contact ? contact.phone : customer.phone,
    ...(contact ? {} : { tier: customer.waveguard_tier }),
  };
}

function accountIdForCustomer(customer) {
  return customer?.account_id || customer?.id || null;
}

// A contact session's property entry: the row's label and the address of the
// house the contact's reads are scoped to (contact-session-projection
// contactAddress) — no holder name, no rate, no plan tier (the switcher
// labels by profileLabel / address).
function contactPropertyPayload(customer, scope) {
  const { contactAddress } = require('../services/contact-session-projection');
  const { firstName, lastName, monthlyRate, tier, ...entry } = propertyPayload(customer);
  return { ...entry, address: contactAddress(customer, scope) };
}

function propertyPayload(customer) {
  return {
    id: customer.id,
    accountId: customer.account_id,
    profileLabel: customer.profile_label,
    isPrimaryProfile: customer.is_primary_profile,
    firstName: customer.first_name,
    lastName: customer.last_name,
    tier: customer.waveguard_tier,
    monthlyRate: customer.monthly_rate != null ? parseFloat(customer.monthly_rate) : null,
    address: {
      line1: customer.address_line1,
      line2: customer.address_line2,
      city: customer.city,
      state: customer.state,
      zip: customer.zip,
    },
  };
}

async function accountPropertiesForCustomer(customer) {
  const query = db('customers')
    .where({ active: true })
    .whereNull('deleted_at')
    .select(
      'id',
      'account_id',
      'profile_label',
      'is_primary_profile',
      'first_name',
      'last_name',
      'address_line1',
      'address_line2',
      'city',
      'state',
      'zip',
      'waveguard_tier',
      'monthly_rate',
      'created_at'
    )
    .orderBy('is_primary_profile', 'desc')
    .orderBy('profile_label', 'asc')
    .orderBy('created_at', 'asc');

  if (customer.account_id) {
    query.where({ account_id: customer.account_id });
  } else {
    query.where({ id: customer.id });
  }

  // C4: a cancelled session lists ONLY the signed-in profile. Active
  // siblings would render a property switcher that cannot work —
  // /auth/select-property is not a cancelled read — and sibling churned
  // profiles are equally unreachable from this session; an account with an
  // active profile logs in AS that profile (activeCustomerByPhone prefers
  // it). A richer multi-property cancelled view is deliberately out of C4.
  if (customer.active !== true) {
    return [propertyPayload(customer)];
  }

  const rows = await query;
  return rows.map(propertyPayload);
}

function dateOnlyForApi(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

const { isPaidDecidedLapseTerm, coverageAwaitsInstallation, whereTermCurrentOrAwaitingInstallation } = require('../services/annual-prepay-renewals');

async function annualPrepayForCustomer(customerId) {
  if (!customerId) return null;
  const hasTable = await db.schema.hasTable('annual_prepay_terms').catch(() => false);
  if (!hasTable) return null;
  const today = etDateString();
  // Codex round-1 P2: a decided-lapse term (status 'cancelled' AND
  // renewal_decision 'cancel', still covered through term_end — e.g. a
  // termite annual plan declined online, slice 6a) keeps the paid-through
  // badge showing until its term_end, same as every other live status.
  // A void/refund 'cancelled' row (renewal_decision NULL) is excluded
  // either way — its coverage never happened.
  //
  // codex pre-push P1: that decided-lapse branch is STATUS-only at the SQL
  // level — a declined term whose invoice was later refunded or disputed
  // still reads 'cancelled' + 'cancel' even though billing
  // (coveredTermsAsOf) has already revoked its coverage. Fetching a
  // bounded candidate LIST (rather than `.first()`) and re-checking every
  // decided-lapse candidate against isPaidDecidedLapseTerm — the SAME
  // live-coverage test billing uses — before accepting it lets the badge
  // fall through to the next-best candidate (or drop entirely) instead of
  // showing "Paid through …" for a term billing no longer covers.
  // Active/renewal_pending/payment_pending candidates are accepted as-is.
  const candidates = await db('annual_prepay_terms as apt')
    .leftJoin('invoices as inv', 'apt.prepay_invoice_id', 'inv.id')
    .where('apt.customer_id', customerId)
    .where(function applicableStatus() {
      this.whereIn('apt.status', ['active', 'renewal_pending', 'payment_pending'])
        .orWhere(function decidedLapse() {
          this.where('apt.status', 'cancelled').andWhere('apt.renewal_decision', 'cancel')
            // Codex r3 P1: a term still awaiting its installation has only a
            // provisional term_end — never a cutoff (the shared portal rule).
            .andWhere((current) => whereTermCurrentOrAwaitingInstallation(current, today, 'apt'));
        });
    })
    .orderByRaw(`
      CASE apt.status
        WHEN 'active' THEN 1
        WHEN 'renewal_pending' THEN 2
        WHEN 'payment_pending' THEN 3
        WHEN 'cancelled' THEN 4
        ELSE 5
      END
    `)
    .orderBy('apt.term_end', 'desc')
    .limit(20)
    .select(
      'apt.id',
      'apt.status',
      'apt.renewal_decision',
      'apt.plan_label',
      'apt.monthly_rate',
      'apt.prepay_amount',
      'apt.term_start',
      'apt.term_end',
      'apt.annual_plan_version',
      'apt.renewed_from_term_id',
      'apt.installation_anchored_at',
      'apt.prepay_invoice_id',
      'inv.status as prepay_invoice_status',
      'inv.total as prepay_invoice_total',
    )
    .catch((err) => {
      logger.warn(`[auth] annual prepay lookup skipped for customer ${customerId}: ${err.message}`);
      return [];
    });
  let term = null;
  // Codex r3 P2: the paid re-check is inside the same fail-soft posture as
  // the lookup above — a thrown error drops the annualPrepay payload (and
  // logs), never 500s /api/auth/me.
  try {
    for (const candidate of candidates) {
      if (candidate.status === 'cancelled' && candidate.renewal_decision === 'cancel') {
        // Bounded (limit 20) and sequential by design — the FIRST covered
        // candidate wins, so this can't be parallelized with Promise.all.
        if (!(await isPaidDecidedLapseTerm(candidate, db))) continue;
      }
      term = candidate;
      break;
    }
  } catch (err) {
    logger.warn(`[auth] annual prepay coverage check skipped for customer ${customerId}: ${err.message}`);
    return null;
  }
  if (!term) return null;
  return {
    id: term.id,
    status: term.status,
    planLabel: term.plan_label,
    monthlyRate: term.monthly_rate != null ? Number(term.monthly_rate) : null,
    prepayAmount: term.prepay_amount != null ? Number(term.prepay_amount) : null,
    termStart: dateOnlyForApi(term.term_start),
    termEnd: dateOnlyForApi(term.term_end),
    prepayInvoiceId: term.prepay_invoice_id,
    prepayInvoiceStatus: term.prepay_invoice_status,
    prepayInvoiceTotal: term.prepay_invoice_total != null ? Number(term.prepay_invoice_total) : null,
    // Codex r2 P1: billing_mode stays 'annual_prepay' after a portal
    // decline, so the Billing tab's "your saved method is used at renewal"
    // copy reads these instead: a decided-lapse term won't renew, and an
    // un-anchored original termite term's termEnd is provisional (coverage
    // runs 12 months from the station installation).
    // A 'cancel' decision on file — also on an unpaid payment_pending plan
    // declined online (Codex #4940 r10: its status stays payment_pending).
    renewalDeclined: term.renewal_decision === 'cancel',
    awaitsInstallation: coverageAwaitsInstallation(term),
  };
}

// =========================================================================
// POST /api/auth/send-code — Send OTP to phone number
// =========================================================================
router.post('/send-code', sendCodeLimiter, async (req, res, next) => {
  try {
    const schema = Joi.object({
      phone: Joi.string().pattern(/^\+1\d{10}$/).required()
        .messages({ 'string.pattern.base': 'Phone must be in +1XXXXXXXXXX format' }),
    });

    const { phone } = await schema.validateAsync(req.body);

    // App Store reviewer demo phone has no real SMS — skip Twilio entirely,
    // but only while the number resolves to the demo HOLDER row (codex #6363
    // r30 P2): verify-code accepts the fixed code for that row alone, so a
    // review number that is only a contact's (the demo row absent or
    // inactive) takes the normal Verify flow and gets the real OTP it needs.
    if (isReviewPhone(phone) && await holderLoginIdentity(phone)) {
      logger.info('[auth] review-login send-code (SMS skipped)');
      return res.json(UNIFORM_SEND_RESPONSE);
    }

    // Check customer exists — but DO NOT leak existence in the response.
    const identity = await resolveLoginIdentity(phone);
    const customer = identity?.customer || null;

    if (customer) {
      try {
        await TwilioService.sendVerificationCode(phone);
      } catch (smsErr) {
        logger.error(`[auth] sendVerificationCode failed for customer ${customer.id}: ${smsErr.message}`);
        // The uniform response (anti-enumeration) swallows this from the
        // Express error path, so report explicitly — a misconfigured or
        // down Verify service must not be invisible to error monitoring
        // while every customer's login quietly fails.
        Sentry.captureException(smsErr);
      }
    } else {
      logger.info(`[auth] send-code attempted for unknown phone (ip=${req.ip})`);
    }

    // Always return the same response regardless of customer existence.
    return res.json(UNIFORM_SEND_RESPONSE);
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /api/auth/verify-code — Verify OTP and return JWT
// =========================================================================
router.post('/verify-code', verifyCodeLimiter, async (req, res, next) => {
  try {
    const schema = Joi.object({
      phone: Joi.string().pattern(/^\+1\d{10}$/).required(),
      code: Joi.string().length(6).required(),
    });

    const { phone, code } = await schema.validateAsync(req.body);

    // App Store reviewer bypass: exact demo phone + fixed code skips Twilio.
    // Still requires a real demo customer row matching REVIEW_LOGIN_PHONE below.
    const reviewBypass = isReviewLogin(phone, code);
    const result = reviewBypass
      ? { success: true }
      : await TwilioService.checkVerificationCode(phone, code);

    // Uniform error for invalid code OR unknown customer to avoid enumeration.
    const invalidResponse = { error: 'Invalid or expired verification code' };

    if (!result.success) {
      return res.status(401).json(invalidResponse);
    }
    if (reviewBypass) logger.info('[auth] review-login verify-code bypass used');

    // The bypass maps to the demo HOLDER row only — never a contact identity
    // (holderLoginIdentity); every real OTP resolves as usual.
    const identity = reviewBypass ? await holderLoginIdentity(phone) : await resolveLoginIdentity(phone);
    const customer = identity?.customer || null;

    if (!customer) {
      return res.status(401).json(invalidResponse);
    }

    const contact = await resolveContactAccessForLogin(customer, identity.contact || null);
    const contactKey = contact ? contact.phoneKey : null;
    const accountId = accountIdForCustomer(customer);
    // A contact's family is minted under the row's lock with the slot
    // re-checked (createContactRefreshSession): a removal that raced the
    // OTP leaves no family to revive (codex #6363 r10 P2).
    const refreshSession = contact
      ? await createContactRefreshSession(customer.id, accountId, contactKey)
      : await createRefreshSession(customer.id, accountId);
    if (!refreshSession) return res.status(401).json(invalidResponse);
    require('../services/contact-access-grants').touchContactGrantIfFullAccess(customer, contact);
    const token = generateToken(customer.id, accountId, refreshSession.familyId, { contactKey });
    const refreshToken = refreshSession.refreshToken;

    logger.info(`[auth] customer login success: id=${customer.id}${contact ? ` (contact slot ${contact.slot})` : ''}`);

    res.json({
      token,
      refreshToken,
      customer: authCustomerPayload(customer, contact),
      actor: actorPayload(contact),
      // A contact session lists the rows the number is a contact on.
      properties: contact
        ? await contactPropertiesForSession({ contactSession: contact, customer })
        : await accountPropertiesForCustomer(customer),
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /api/auth/refresh — Refresh an expired token (rotates refresh token)
// =========================================================================
router.post('/refresh', refreshLimiter, async (req, res, next) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return res.status(400).json({ error: 'Refresh token required' });

    const rotated = await rotateRefreshSession(refreshToken);
    if (!rotated.ok) {
      if (rotated.code === 'REFRESH_TOKEN_ALREADY_ROTATED') {
        return res.status(409).json({
          error: 'Refresh token was already rotated by this session',
          code: rotated.code,
        });
      }
      const code = rotated.code === 'REFRESH_TOKEN_REUSED'
        ? 'REFRESH_TOKEN_REUSED'
        : 'INVALID_REFRESH_TOKEN';
      return res.status(401).json({ error: 'Invalid refresh token', code });
    }

    if (rotated.contactKey) {
      void require('../services/contact-access-grants').touchFullAccessLastUsed(rotated.customer, rotated.contactKey);
    }
    const newToken = generateToken(rotated.customer.id, rotated.accountId, rotated.familyId, {
      propertyId: rotated.propertyId || null,
      contactKey: rotated.contactKey || null,
    });
    res.json({ token: newToken, refreshToken: rotated.refreshToken });
  } catch (err) {
    // Every invalid-token case returns an explicit 401 above — anything
    // landing here is an infrastructure failure (DB hiccup, etc). Answering
    // 401 made clients treat a still-valid 30-day session as rejected and
    // wipe it; a 5xx tells them to keep the token and retry.
    // The error middleware logs req.body — redact the live 30-day bearer
    // credential before it reaches the logs.
    if (req.body && req.body.refreshToken) {
      req.body = { ...req.body, refreshToken: '[redacted]' };
    }
    return next(err);
  }
});

// =========================================================================
// POST /api/auth/logout — revoke the refresh-token family for this device
// =========================================================================
// Access-token auth is intentionally not required: logout still needs to work
// after an access token expires or after the client clears local access state.
// The signed, hashed refresh credential is the authority to revoke its family.
router.post('/logout', refreshLimiter, async (req, res, next) => {
  try {
    const refreshToken = String(req.body?.refreshToken || '');
    if (refreshToken) await revokeRefreshSession(refreshToken, 'logout');
    // Non-enumerating and idempotent: stale/invalid credentials are already
    // logged out from the caller's perspective.
    return res.json({ success: true });
  } catch (err) {
    if (req.body && req.body.refreshToken) {
      req.body = { ...req.body, refreshToken: '[redacted]' };
    }
    return next(err);
  }
});

async function buildContactMePayload(req, customer) {
  const contact = req.contactSession;
  const { contactRecordScope, contactAddress, CONTACT_PROPERTY_SCOPE_ECHO } = require('../services/contact-session-projection');
  const { isViewOnlyContact, contactCapabilities } = require('../services/contact-capabilities');
  const baseContactPayload = {
    ...authCustomerPayload(customer, contact),
    // The house the contact's reads are scoped to, not the row's address
    // (a retired saved primary — codex #6363 r20 P2).
    address: contactAddress(customer, await contactRecordScope(req)),
    memberSince: customer.member_since,
    cancelled: false,
    cancelledAt: null,
    actor: actorPayload(contact),
    notificationPrefs: null,
    propertyScope: CONTACT_PROPERTY_SCOPE_ECHO,
  };
  if (isViewOnlyContact(req)) return baseContactPayload;
  const { isPayerWalletLocked } = require('../services/contact-access-grants');
  const [annualPrepay, creditLedger, payerWalletLocked] = await Promise.all([
    annualPrepayForCustomer(customer.id),
    CustomerCredit.getLedger(customer.id, { limit: 100 }).catch(() => []),
    isPayerWalletLocked(customer.id).catch(() => true),
  ]);
  return {
    ...baseContactPayload,
    property: {
      lawnType: customer.lawn_type,
      propertySqFt: customer.property_sqft,
      lotSqFt: customer.lot_sqft,
      bedSqFt: customer.bed_sqft,
      palmCount: customer.palm_count,
      canopyType: customer.canopy_type,
    },
    tier: customer.waveguard_tier,
    monthlyRate: customer.monthly_rate != null ? parseFloat(customer.monthly_rate) : null,
    referralCode: customer.referral_code,
    accountCredit: CustomerCredit.round2(customer.account_credits || 0),
    autoApplyAccountCredit: customer.auto_apply_account_credit === true,
    profileEdit: false,
    credits: CustomerCredit.portalCreditsFromLedger(creditLedger),
    annualPrepay,
    payerWalletLocked,
    capabilities: contactCapabilities(req),
  };
}

// =========================================================================
// GET /api/auth/me — Get current authenticated customer
// =========================================================================
// C4: a cancelled customer reaches this read (CANCELLED_READ_ROUTES in the
// middleware) — `cancelled` + `cancelledAt` are what the portal renders the
// cancelled banner and plan state from.
router.get('/me', authenticate, async (req, res, next) => {
  try {
  const customer = req.customer;
  if (req.contactSession) return res.json(await buildContactMePayload(req, customer));
  const [prefs, annualPrepay, creditLedger] = await Promise.all([
    db('notification_prefs').where({ customer_id: customer.id }).first().catch(() => null),
    annualPrepayForCustomer(customer.id),
    CustomerCredit.getLedger(customer.id, { limit: 100 }).catch(() => []),
  ]);
  // Portal billing "Credits" card: itemized credit issuances (referral / manual)
  // plus the real net account-credit balance, so the reward — which posts to
  // customer_credit_ledger + customers.account_credits — actually surfaces to
  // the customer instead of only being visible in admin Customer 360.
  const credits = CustomerCredit.portalCreditsFromLedger(creditLedger);
  const accountCredit = CustomerCredit.round2(customer.account_credits || 0);

  res.json({
    id: customer.id,
    accountId: customer.account_id,
    profileLabel: customer.profile_label,
    isPrimaryProfile: customer.is_primary_profile,
    firstName: customer.first_name,
    lastName: customer.last_name,
    email: customer.email,
    phone: customer.phone,
    address: {
      line1: customer.address_line1,
      line2: customer.address_line2,
      city: customer.city,
      state: customer.state,
      zip: customer.zip,
    },
    property: {
      lawnType: customer.lawn_type,
      propertySqFt: customer.property_sqft,
      lotSqFt: customer.lot_sqft,
      bedSqFt: customer.bed_sqft,
      palmCount: customer.palm_count,
      canopyType: customer.canopy_type,
    },
    tier: customer.waveguard_tier,
    monthlyRate: parseFloat(customer.monthly_rate),
    memberSince: customer.member_since,
    referralCode: customer.referral_code,
    accountCredit,
    // Portal slider (owner ruling 2026-08-28): automatic credit application
    // is the customer's choice; default OFF.
    autoApplyAccountCredit: customer.auto_apply_account_credit === true,
    // Edit-profile control (GATE_CUSTOMER_PROFILE_EDIT): active non-cancelled account holders only.
    profileEdit: require('../config/feature-gates').customerProfileEditLive() && req.customerInactive !== true && !req.contactSession && customer.active === true,
    credits,
    annualPrepay,
    // C4: the cancelled state the portal renders read-only. cancelledAt is
    // the calendar date the processor stamped (customers.churned_at) — a pg
    // DATE column (the 0401 CRM migration creates it first; 0414's
    // timestamp variant is skipped on hasColumn), which deserializes as a
    // UTC-midnight Date that etDateString would shift to the PREVIOUS ET
    // day (codex GH r13 P1). etCalendarDayOf reads date-only shapes
    // literally and only converts real timestamps through the ET clock.
    cancelled: req.customerInactive === true,
    cancelledAt: req.customerInactive === true && customer.churned_at
      ? etCalendarDayOf(customer.churned_at)
      : null,
    actor: actorPayload(null),
    notificationPrefs: prefs ? {
      serviceReminder24h: prefs.service_reminder_24h,
      techEnRoute: prefs.tech_en_route,
      serviceCompleted: prefs.service_completed,
      seasonalTips: prefs.seasonal_tips,
      smsEnabled: prefs.sms_enabled,
      emailEnabled: prefs.email_enabled,
    } : null,
    // Saved-property scope (GATE_APP_PROPERTY_SCOPE): the selection the
    // middleware HONORED for this session — null when the token's claim was
    // ignored (retired / foreign property, gate off, cancelled session).
    // The selection the server RESOLVED for this session — the claim when
    // honored, else the fallback it chose (a lone secondary after the primary
    // was retired), else `closed` (every property retired) — never the raw
    // claim alone (uncapped codex r1w P1): the client trusts this when the
    // property list cannot be read, so it must name the same house every
    // scoped read is about to use.
    propertyScope: resolvedScopePayload(await resolveSessionScope(req)),
  });
  } catch (err) { next(err); }
});

// =========================================================================
// PUT /api/auth/credit-preference — the portal's "apply my credit
// automatically" slider (owner ruling 2026-08-28). Scoped to the signed-in
// property's customer row; every automatic apply seam reads this flag
// (customer-credit.applyAccountCreditToInvoice).
// =========================================================================
async function saveCreditPreference(req, autoApplyAccountCredit) {
  if (!require('../services/contact-capabilities').isContactIdentity(req)) {
    await db('customers')
      .where({ id: req.customer.id })
      .update({ auto_apply_account_credit: autoApplyAccountCredit, updated_at: db.fn.now() });
    return;
  }
  await db.transaction(async (trx) => {
    await require('../services/contact-access-grants').assertContactAutopayAuthorizedInTx(trx, req);
    await trx('customers')
      .where({ id: req.customer.id })
      .update({ auto_apply_account_credit: autoApplyAccountCredit, updated_at: trx.fn.now() });
  });
}

router.put('/credit-preference', authenticate, (req, res, next) => require('../services/contact-access-grants').requireContactWalletUnlocked(req, res, next), async (req, res, next) => {
  try {
    const schema = Joi.object({ autoApplyAccountCredit: Joi.boolean().required() });
    const { autoApplyAccountCredit } = await schema.validateAsync(req.body || {});
    await saveCreditPreference(req, autoApplyAccountCredit);
    require('../services/contact-access-grants').notifyHolderIfContact(
      req,
      autoApplyAccountCredit ? 'turned on automatic account credit application' : 'turned off automatic account credit application',
    );
    res.json({ autoApplyAccountCredit });
  } catch (err) { require('../services/contact-access-grants').sendContactAccessError(err, res, next); }
});

// =========================================================================
// GET /api/auth/properties — List service properties for this login account
// =========================================================================
// Default: the sibling-PROFILE list (one entry per customers row on the
// account) — what every shipped client keys on (entry.id === customer.id).
// `?scope=saved` under GATE_APP_PROPERTY_SCOPE: the SAVED-PROPERTY list —
// every active customer_properties row of every profile on the account, each
// entry naming its profile AND property, plus the session's current
// selection. Gate off ignores the parameter, so a client that asks early
// simply gets the profile list it already understands.
router.get('/properties', authenticate, async (req, res, next) => {
  try {
    // A contact session lists the rows its number is a contact on — never
    // the account's sibling profiles or saved-property list.
    if (req.contactSession) {
      return res.json({ properties: await contactPropertiesForSession(req) });
    }
    // A C4 cancelled read-only session is UNSCOPED end to end (its reads are
    // customer-wide, /auth/me reports the scope disabled) — it keeps the
    // profile list so no saved-property label dresses customer-wide visits.
    if (req.query?.scope === 'saved' && appPropertyScopeEnabled() && req.customerInactive !== true) {
      const { properties, selected } = await accountSavedProperties(req);
      return res.json({ scope: 'saved', properties, selected });
    }
    res.json({ properties: await accountPropertiesForCustomer(req.customer) });
  } catch (err) {
    next(err);
  }
});

function redactRefreshTokenBody(req) {
  if (req.body && req.body.refreshToken) {
    req.body = { ...req.body, refreshToken: '[redacted]' };
  }
}

function sendSelectPropertyRotationError(res, result) {
  if (result.code === 'REFRESH_TOKEN_ALREADY_ROTATED') {
    return res.status(409).json({
      error: 'Refresh token was already rotated by this session',
      code: result.code,
    });
  }
  return res.status(401).json({ error: 'Session has been revoked', code: 'TOKEN_REVOKED' });
}

async function raiseAccountDeletionBell(customer, customerId, accountId, deletedProfiles, trx) {
  const { raiseAdminAlert, breaksAlertRules } = require('../services/admin-alert-compose');
  const { fullName, tidyName, fitAction } = require('../services/admin-alert-names');
  const rawName = tidyName(fullName(customer));
  const safeName = rawName && !breaksAlertRules(rawName) ? rawName : '';
  const action = safeName
    ? fitAction('Customers', safeName, [(who) => `offboard ${who}'s deleted account`, (who) => `offboard ${who}`])
    : 'offboard deleted customer account';
  const profileWord = deletedProfiles === 1 ? '1 profile' : `${deletedProfiles} profiles`;
  const created = await raiseAdminAlert('billing', {
    area: 'Customers',
    action,
    why: `Account self-deleted ${profileWord} from the app; review billing and recurring plans.`,
    severity: 'needs-you',
    link: '/admin/invoices',
    subject: { type: 'customer', id: String(customerId) },
    doneWhen: 'account_offboarding_reviewed',
    who: 'person',
  }, {
    bell: true,
    trx,
    dedupeKey: `account-self-deleted:${customerId}`,
    dedupeOpenOnly: true,
    refreshOnDedupe: true,
    bumpOnRefresh: true,
    detail: `Customer ${safeName || customerId} self-deleted ${profileWord} from the app. Review active recurring plans, Stripe subscriptions, and offboarding.`,
    metadata: { customer_id: customerId, account_id: accountId || null, deleted_profiles: deletedProfiles },
  });
  if (!created) throw new Error('account deletion offboarding alert failed to persist');
  return created;
}

// =========================================================================
// POST /api/auth/select-property — Switch portal token to another property
// =========================================================================
router.post('/select-property', authenticate, async (req, res, next) => {
  try {
    const schema = Joi.object({
      customerId: Joi.string().uuid().required(),
      // Saved property on the target profile (GATE_APP_PROPERTY_SCOPE). Null
      // or absent = that profile's primary. Ignored while the gate is off.
      propertyId: Joi.string().uuid().allow(null),
      refreshToken: Joi.string().max(4096).required(),
    });
    const { customerId, propertyId, refreshToken: currentRefreshToken } = await schema.validateAsync(req.body);

    const target = await db('customers')
      .where({ id: customerId, active: true })
      .whereNull('deleted_at')
      .first();

    if (!target) return res.status(404).json({ error: 'Property not found' });

    // Contact session (GATE_CONTACT_LOGIN): the switch target must list this
    // number as a contact; the new family is minted for the target's own
    // account with the same contact claim (a saved-property selection is
    // never a contact's).
    if (req.contactSession) {
      const { findServiceContactSlotByPhoneKey, contactSlotMayLogIn } = require('../services/customer-contact');
      if (!findServiceContactSlotByPhoneKey(target, req.contactSession.phoneKey)
        || !contactSlotMayLogIn(target, req.contactSession.phoneKey)) {
        return res.status(403).json({ error: 'Property is not available for this account' });
      }
      const switched = await rotateRefreshSession(currentRefreshToken, {
        targetCustomerId: target.id,
        expectedCustomerId: req.customerId,
        expectedFamilyId: req.authSessionId,
        contactSwitch: true,
        revokeReason: 'property_switch',
      });
      if (switched.ok === false) {
        return sendSelectPropertyRotationError(res, switched);
      }
      const contactToken = generateToken(target.id, switched.accountId, switched.familyId, { contactKey: req.contactSession.phoneKey });
      const rawTargetContact = findServiceContactSlotByPhoneKey(target, req.contactSession.phoneKey);
      const targetContact = await resolveContactAccessForLogin(target, rawTargetContact);
      return res.json({
        token: contactToken,
        refreshToken: switched.refreshToken,
        customer: authCustomerPayload(target, targetContact),
        actor: actorPayload(targetContact),
        properties: await contactPropertiesForSession({ contactSession: req.contactSession, customer: target }),
      });
    }

    const currentAccountId = req.accountId || accountIdForCustomer(req.customer);
    const targetAccountId = accountIdForCustomer(target);
    if (!currentAccountId || String(currentAccountId) !== String(targetAccountId)) {
      return res.status(403).json({ error: 'Property is not available for this account' });
    }

    // The saved property must be the TARGET profile's and active — the same
    // check the access-token middleware repeats on every request.
    const scopeEnabled = appPropertyScopeEnabled();
    let targetProperty = null;
    if (scopeEnabled && propertyId) {
      targetProperty = await db('customer_properties')
        .where({ id: propertyId, customer_id: target.id, active: true })
        .first();
      if (!targetProperty) return res.status(404).json({ error: 'Property not found' });
    }

    const refreshSession = await reissueRefreshSessionForProperty(
      currentRefreshToken,
      target.id,
      currentAccountId,
      req.customerId,
      req.authSessionId,
      { propertyId: targetProperty ? targetProperty.id : null },
    );
    if (refreshSession.ok === false) {
      return sendSelectPropertyRotationError(res, refreshSession);
    }
    const token = generateToken(target.id, currentAccountId, refreshSession.familyId, {
      propertyId: targetProperty ? targetProperty.id : null,
    });
    const refreshToken = refreshSession.refreshToken;

    res.json({
      token,
      refreshToken,
      customer: authCustomerPayload(target),
      // Profile list for shipped clients; the saved-property client re-reads
      // GET /properties?scope=saved after adopting the tokens.
      properties: await accountPropertiesForCustomer(target),
      ...(scopeEnabled ? { selected: { customerId: target.id, propertyId: targetProperty ? targetProperty.id : null } } : {}),
    });
  } catch (err) {
    redactRefreshTokenBody(req);
    next(err);
  }
});

// =========================================================================
// DELETE /api/auth/account — customer self-service account deletion
// (Apple App Store Guideline 5.1.1(v) requires in-app account deletion.)
//
// Soft-deletes every property profile under the account via the existing
// `deleted_at` column — which the login (activeCustomerByPhone), token auth
// (middleware/auth), and property queries already exclude — so the customer
// immediately loses all access. Billing/service records are retained for the
// owner's offboarding (financial/legal retention); the hard purge is a separate
// admin step governed by Waves' retention policy.
// =========================================================================
router.delete('/account', authenticate, async (req, res, next) => {
  try {
    const customerId = req.customerId;
    const accountId = req.accountId || accountIdForCustomer(req.customer);

    const scopeToAccount = (query) => {
      if (accountId) {
        return query.where(function () {
          this.where('account_id', accountId).orWhere('id', customerId);
        });
      }
      return query.where('id', customerId);
    };

    // Codex #4971 r15 P1 (restructured r21): fence deletion against a live
    // termite-renewal action (a pay-link send, a charge, a mint) — otherwise
    // deleted_at can commit after that action's own eligibility read but
    // before its provider handoff, mailing a usable pay link to an account
    // that no longer exists. withCustomerDeletionGate runs the write INSIDE
    // its own transaction, after taking every affected profile's termite
    // keys as transaction-level advisory locks on that same connection (one
    // pooled connection however many profiles — never a raw lock session
    // per profile, never a lock that can outlive or be lost by its write).
    // The UPDATE re-checks whereNull('deleted_at') inside it so a concurrent
    // double-delete still reports 0 the second time through.
    const affectedIds = await scopeToAccount(db('customers').whereNull('deleted_at')).pluck('id');
    const { withCustomerDeletionGate } = require('../services/termite-annual-renewal-charge');
    // Codex #4971 r29 P1: the gated write deletes exactly the ids the gate
    // was taken for (the frozen snapshot), never a re-derived account scope
    // — a profile attached to the account after the snapshot has no lock in
    // common with this deletion and is left for its own request.
    const { deletedProfiles, pendingLiveSessionIds } = await withCustomerDeletionGate(
      affectedIds,
      async (trx) => {
        const now = new Date();
        const count = await trx('customers')
          .whereIn('id', affectedIds)
          .whereNull('deleted_at')
          .update({ deleted_at: now });
        // Deactivate all push & Lock Screen live-activity registrations for the
        // deleted profiles inside the same transaction. Once deleted_at is set,
        // the client's subsequent logout -> POST /api/push/native-unsubscribe is
        // rejected with 401 by authenticate (whereNull('deleted_at')), which
        // would otherwise leave APNs/FCM tokens orphaned and active.
        let pendingIds = [];
        if (affectedIds.length) {
          await trx('push_subscriptions')
            .whereIn('customer_id', affectedIds)
            .update({
              active: false,
              live_activity_start_token: null,
              live_activity_os_major: null,
            });
          pendingIds = await require('../services/visit-live-activity').markSessionsForDismissal(
            trx,
            (q) => q.whereIn('customer_id', affectedIds),
            'account_deleted',
            now,
          );
        }
        // Persist the durable offboarding alert inside the deletion transaction so
        // it commits atomically with deleted_at and can never be lost on crash/error.
        if (count > 0) {
          await raiseAccountDeletionBell(req.customer, customerId, accountId, count, trx);
        }
        return { deletedProfiles: count, pendingLiveSessionIds: pendingIds };
      },
    );

    // Best-effort immediate APNs dismissal; any transient APNs failure leaves
    // ended_at NULL with end_reason='account_deleted' so the 2-minute repair sweep retries.
    try {
      await require('../services/visit-live-activity').dismissPendingSessions(pendingLiveSessionIds);
    } catch (laErr) {
      logger.warn(`[auth] live-activity end broadcast (account deletion) failed: ${laErr.message}`);
    }

    // Account deletion terminates every portal refresh session for the account.
    // Capture any revocation error so admin push still runs before propagating.
    let revokeErr = null;
    try { await revokeCustomerRefreshSessions(customerId, accountId, 'account_deleted'); } catch (err) { revokeErr = err; }
    logger.warn(`[auth] account self-deletion: customer=${customerId} account=${accountId} profiles=${deletedProfiles}`);
    if (deletedProfiles > 0) {
      try {
        const PushService = require('../services/push-notifications');
        await PushService.sendToAdmins(
          { title: 'Customer deleted their account', body: `An account self-deleted ${deletedProfiles} profile(s) from the app. Review billing/offboarding.`, url: '/admin/invoices' },
          { adminOnly: true },
        );
      } catch (notifyErr) {
        logger.warn(`[auth] admin notify (account deletion) failed: ${notifyErr.message}`);
      }
    }
    if (revokeErr) throw revokeErr;

    res.json({ success: true, deletedProfiles });
  } catch (err) {
    if (err && err.code === 'PARENT_DECISION_LOCK_TIMEOUT') {
      return res.status(409).json({
        error: 'termite_renewal_in_progress',
        message: 'A termite plan renewal is being processed for this account right now. Please try again in a few minutes.',
      });
    }
    next(err);
  }
});

module.exports = router;
module.exports._private = { annualPrepayForCustomer };
