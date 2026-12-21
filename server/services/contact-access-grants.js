'use strict';

/**
 * Full-access grants, third-party payer wallet lock, deferred SetupIntent
 * revalidation, and holder email notices for added portal contacts
 * (GATE_CONTACT_FULL_ACCESS, owner 2026-12-18).
 */

const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const {
  getServiceContactSlots,
  findServiceContactSlotByPhoneKey,
  slotWithheldFromReports,
  contactSlotMayLogIn,
  loginAttestedPhoneKeys,
  adminVerifiedLoginPhoneKeys,
  isSecondaryProfile,
  withAccountPrimaryContact,
  loadAccountPrimaryRow,
  phoneKeyOf,
} = require('./customer-contact');
const { phoneFingerprint } = require('./service-contact-events');
const { isContactIdentity } = require('./contact-capabilities');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');

const CONTACT_FULL_ACCESS_DISCLOSURE_VERSION = 'contact_full_access_v1';
const GRANT_INACTIVITY_MS = 365 * 24 * 60 * 60 * 1000;
const LAST_USED_TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const ADMIN_VERIFICATION_METHODS = Object.freeze(['call_back', 'primary_email_reply']);
const CLAIM_CARD_NOTICE_SQL = `
  INSERT INTO contact_card_save_notices (setup_intent_id, customer_id, status, claimed_at)
  VALUES (?, ?, 'sending', NOW())
  ON CONFLICT (setup_intent_id) DO UPDATE
    SET status = 'sending', claimed_at = NOW()
    WHERE contact_card_save_notices.status = 'failed'
       OR (contact_card_save_notices.status = 'sending'
           AND contact_card_save_notices.claimed_at < NOW() - INTERVAL '2 minutes')
  RETURNING setup_intent_id
`;

function isFullAccessLive() {
  return Boolean(featureGates.contactFullAccessLive?.());
}

function isContactLoginLive() {
  return Boolean(featureGates.contactLoginLive?.());
}

function parsedServicePrefs(customer = {}) {
  let prefs = customer?.service_preferences;
  if (typeof prefs === 'string') {
    try { prefs = JSON.parse(prefs); } catch { prefs = null; }
  }
  return prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
}

function readContactAccessGrants(customer = {}) {
  const raw = parsedServicePrefs(customer).contact_access_grants;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = phoneKeyOf(k);
    if (key.length === 10 && v && typeof v === 'object' && !Array.isArray(v)) out[key] = v;
  }
  return out;
}

function hasStoredFullAccessGrant(customer, phoneKey) {
  const key = phoneKeyOf(phoneKey);
  return key.length === 10 && readContactAccessGrants(customer)[key]?.level === 'full_access';
}

function isGrantExpired(grant, now = Date.now()) {
  if (!grant || typeof grant !== 'object') return true;
  const stamp = Date.parse(grant.last_used_at || grant.granted_at || '');
  return !Number.isFinite(stamp) || (now - stamp) > GRANT_INACTIVITY_MS;
}

function slotEligibleForFullAccess(customer, phoneKey) {
  const key = phoneKeyOf(phoneKey);
  if (!customer || key.length !== 10 || phoneKeyOf(customer.phone) === key) return false;
  const matching = getServiceContactSlots(customer).filter((slot) => slot.phone && phoneKeyOf(slot.phone) === key);
  return matching.length > 0 && !matching.some((slot) => slotWithheldFromReports(customer, slot));
}

function activeFullAccessGrant(customer, phoneKey, { now = Date.now() } = {}) {
  if (!isContactLoginLive() || !isFullAccessLive()) return null;
  const key = phoneKeyOf(phoneKey);
  if (!customer || key.length !== 10 || !contactSlotMayLogIn(customer, key)) return null;
  const grant = readContactAccessGrants(customer)[key];
  if (!grant || grant.level !== 'full_access' || isGrantExpired(grant, now)) return null;
  return slotEligibleForFullAccess(customer, key) ? grant : null;
}

function effectiveContactAccessLevel(customer, phoneKey, { now = Date.now() } = {}) {
  const key = phoneKeyOf(phoneKey);
  if (!customer || key.length !== 10 || !findServiceContactSlotByPhoneKey(customer, key)) return 'none';
  if (!contactSlotMayLogIn(customer, key)) return 'none';
  return activeFullAccessGrant(customer, key, { now }) ? 'full_access' : 'view_only';
}

async function hydrateCustomerForContactAccess(customer, { database = db } = {}) {
  if (!customer || !isSecondaryProfile(customer)) return customer;
  return withAccountPrimaryContact(customer, { db: database });
}

async function hydrateProfilesForContactAccess(profiles = [], { database = db } = {}) {
  if (!isFullAccessLive() || !Array.isArray(profiles) || !profiles.length) return profiles;
  return Promise.all(profiles.map((p) => hydrateCustomerForContactAccess(p, { database })));
}

function grantMetadataSummary(grant, nowMs) {
  if (!grant) {
    return { grantedBy: null, grantedAt: null, lastUsedAt: null, verificationMethod: null, expired: false };
  }
  return {
    grantedBy: grant.granted_by || null,
    grantedAt: grant.granted_at || null,
    lastUsedAt: grant.last_used_at || null,
    verificationMethod: grant.verification_method || null,
    expired: grant.level === 'full_access' && isGrantExpired(grant, nowMs),
  };
}

function summarizeContactSlot(customer, grants, nowMs, slot, index) {
  if (!slot.name && !slot.phone && !slot.email) return null;
  const key = phoneKeyOf(slot.phone);
  const validKey = key.length === 10;
  return {
    slot: index + 1,
    name: slot.name || '',
    phone: slot.phone || '',
    email: slot.email || '',
    role: slot.contactRole || null,
    phoneKey: validKey ? key : null,
    accessLevel: validKey ? effectiveContactAccessLevel(customer, key, { now: nowMs }) : 'none',
    eligibleForFullAccess: validKey && slotEligibleForFullAccess(customer, key),
    ...grantMetadataSummary(validKey ? grants[key] : null, nowMs),
  };
}

function contactAccessSummary(customer, { now = Date.now() } = {}) {
  if (!customer) return [];
  const grants = readContactAccessGrants(customer);
  return getServiceContactSlots(customer)
    .map((slot, index) => summarizeContactSlot(customer, grants, now, slot, index))
    .filter(Boolean);
}

function makeGrantError(statusCode, code, message) {
  const err = new Error(message);
  err.status = statusCode;
  err.statusCode = statusCode;
  err.code = code;
  err.contactAccessError = true;
  return err;
}

function grantFullAccessForHolder(key, prior, priorActive, eligible, ctx) {
  if (!ctx.fullAccessGateOn) return { key, grant: priorActive && eligible ? prior : null };
  if (!eligible) {
    throw makeGrantError(400, 'FULL_ACCESS_SLOT_INELIGIBLE', 'Tenants and managed-property occupants cannot be granted full account access.');
  }
  if (priorActive) return { key, grant: prior };
  if (!ctx.consentStamped || ctx.fullAccessConsent !== true) {
    throw makeGrantError(400, 'FULL_ACCESS_CONSENT_REQUIRED', 'Granting full access requires confirming both the text consent and the billing authorization.');
  }
  if (ctx.disclosureVersion !== CONTACT_FULL_ACCESS_DISCLOSURE_VERSION) {
    throw makeGrantError(409, 'FULL_ACCESS_DISCLOSURE_STALE', 'Refresh the page to review the current full-access authorization before saving.');
  }
  return {
    key,
    newlyGranted: true,
    grant: {
      level: 'full_access',
      granted_by: 'holder',
      granted_at: ctx.nowIso,
      last_used_at: ctx.nowIso,
      disclosure_version: CONTACT_FULL_ACCESS_DISCLOSURE_VERSION,
    },
  };
}

// Collapse duplicate normalized phone entries with least-privileged precedence:
// an explicit 'view_only' on any slot carrying a phone beats 'full_access' or
// omitted on another slot, so duplicate slots can never defeat a downgrade.
function collapseContactsByLeastPrivilege(contacts = []) {
  const rank = (level) => (level === 'view_only' ? 0 : (level === 'full_access' ? 2 : 1));
  const byKey = new Map();
  for (const contact of contacts) {
    const key = phoneKeyOf(contact?.phone);
    if (key.length !== 10) continue;
    const prev = byKey.get(key);
    if (!prev || rank(contact.accessLevel) < rank(prev.accessLevel)) {
      byKey.set(key, contact);
    }
  }
  return [...byKey.values()];
}

function hasDisqualifyingSlot(row, key) {
  if (!row || key.length !== 10) return false;
  return getServiceContactSlots(row).some((slot) => slot.phone && phoneKeyOf(slot.phone) === key && slotWithheldFromReports(row, slot));
}

function slotEligibleAcrossSave(lockedRow, postSaveRow, key) {
  return slotEligibleForFullAccess(postSaveRow, key) && !hasDisqualifyingSlot(lockedRow, key);
}

function resolveHolderSlotGrant(contact, ctx) {
  const key = phoneKeyOf(contact.phone);
  if (key.length !== 10) return { key: null };
  const prior = ctx.existingGrants[key] || null;
  const priorWasFull = Boolean(prior && prior.level === 'full_access');
  const priorActive = priorWasFull && !isGrantExpired(prior, ctx.nowMs);
  const eligible = slotEligibleAcrossSave(ctx.lockedRow, ctx.postSaveRow, key);
  if (contact.accessLevel === 'full_access') {
    return grantFullAccessForHolder(key, prior, priorActive, eligible, ctx);
  }
  if (contact.accessLevel === 'view_only') return { key, grant: null, downgraded: priorWasFull };
  return priorActive && eligible ? { key, grant: prior } : { key, grant: null, downgraded: priorWasFull };
}

function collectRemovedFullAccessKeys(existingGrants, nextGrants, downgraded) {
  for (const key of Object.keys(existingGrants)) {
    if (existingGrants[key]?.level === 'full_access' && !nextGrants[key]) downgraded.add(key);
  }
  return [...downgraded];
}

function buildHolderContactAccessPrefs(lockedRow, options) {
  const opts = options || {};
  const existingGrants = readContactAccessGrants(lockedRow);
  const now = opts.now || new Date();
  const ctx = {
    existingGrants,
    lockedRow,
    postSaveRow: { ...lockedRow, ...(opts.slotUpdates || {}) },
    fullAccessGateOn: isFullAccessLive(),
    consentStamped: Boolean(opts.consentStamped),
    fullAccessConsent: opts.fullAccessConsent === true,
    disclosureVersion: opts.disclosureVersion || null,
    nowIso: now.toISOString(),
    nowMs: now.getTime(),
  };
  const nextGrants = {};
  const downgraded = new Set();
  const newlyGrantedKeys = [];

  for (const contact of collapseContactsByLeastPrivilege(opts.contacts || [])) {
    const step = resolveHolderSlotGrant(contact, ctx);
    if (!step.key) continue;
    if (step.grant) nextGrants[step.key] = step.grant;
    if (step.downgraded) downgraded.add(step.key);
    if (step.newlyGranted) newlyGrantedKeys.push(step.key);
  }

  const downgradedKeys = collectRemovedFullAccessKeys(existingGrants, nextGrants, downgraded);
  if (JSON.stringify(existingGrants) === JSON.stringify(nextGrants)) {
    return { prefs: opts.basePrefs || null, changed: false, downgradedKeys: [], newlyGrantedKeys: [] };
  }
  const prefs = { ...(opts.basePrefs || parsedServicePrefs(lockedRow)) };
  if (Object.keys(nextGrants).length) prefs.contact_access_grants = nextGrants;
  else delete prefs.contact_access_grants;
  return { prefs, changed: true, downgradedKeys, newlyGrantedKeys };
}

function validateAdminGrantRequest(lockedRow, { phone, accessLevel, verificationMethod, note }) {
  const key = phoneKeyOf(phone);
  if (key.length !== 10) throw makeGrantError(400, 'INVALID_PHONE', 'Provide a valid 10-digit contact phone number.');
  const slot = findServiceContactSlotByPhoneKey(lockedRow, key);
  if (!slot) throw makeGrantError(404, 'CONTACT_SLOT_NOT_FOUND', 'That phone number is not listed in this customer’s service contact slots.');
  if (!['none', 'view_only', 'full_access'].includes(accessLevel)) {
    throw makeGrantError(400, 'INVALID_ACCESS_LEVEL', 'Access level must be none, view_only, or full_access.');
  }
  if (accessLevel === 'full_access' && !slotEligibleForFullAccess(lockedRow, key)) {
    throw makeGrantError(400, 'FULL_ACCESS_SLOT_INELIGIBLE', 'Tenants and managed-property occupants cannot be granted full account access.');
  }
  if (accessLevel !== 'none' && !ADMIN_VERIFICATION_METHODS.includes(verificationMethod)) {
    throw makeGrantError(400, 'VERIFICATION_REQUIRED', 'Select how you verified the primary account holder (call back or reply from primary email).');
  }
  if (accessLevel !== 'none' && String(note || '').trim().length < 3) {
    throw makeGrantError(400, 'NOTE_REQUIRED', 'Enter a short verification note before granting access.');
  }
  return { key, slot };
}

function phoneKeySetFrom(list) {
  return new Set((Array.isArray(list) ? list : []).map(phoneKeyOf).filter(Boolean));
}

function writeAdminPrefCollections(prefs, { attested, adminVerified, noLogin, grants }) {
  prefs.login_attested_phone_keys = [...attested];
  if (adminVerified.size) prefs.admin_verified_login_phone_keys = [...adminVerified];
  else delete prefs.admin_verified_login_phone_keys;
  if (noLogin.size) prefs.no_login_slot_phone_keys = [...noLogin];
  else delete prefs.no_login_slot_phone_keys;
  if (Object.keys(grants).length) prefs.contact_access_grants = grants;
  else delete prefs.contact_access_grants;
}

// Admin app-access changes NEVER modify TCPA SMS consent columns
// (service_contacts_consent_at / unconsented_slot_phone_keys); portal sign-in
// is authorized separately via admin_verified_login_phone_keys.
function buildAdminContactAccessUpdate(lockedRow, options) {
  const opts = options || {};
  const now = opts.now || new Date();
  const accessLevel = opts.accessLevel;
  const { key, slot } = validateAdminGrantRequest(lockedRow, opts);
  const previousLevel = effectiveContactAccessLevel(lockedRow, key, { now: now.getTime() });
  const prefs = { ...parsedServicePrefs(lockedRow) };
  const attested = new Set(loginAttestedPhoneKeys(lockedRow));
  const adminVerified = new Set(adminVerifiedLoginPhoneKeys(lockedRow));
  const noLogin = phoneKeySetFrom(prefs.no_login_slot_phone_keys);
  const grants = { ...readContactAccessGrants(lockedRow) };
  // The stored grant before this save, whatever the contact's login state:
  // the holder email goes out only when a save creates or renews a lapsed one.
  const hadLiveGrant = grants[key]?.level === 'full_access' && !isGrantExpired(grants[key], now.getTime());

  if (accessLevel === 'none') {
    attested.delete(key);
    adminVerified.delete(key);
    noLogin.add(key);
    delete grants[key];
  } else {
    adminVerified.add(key);
    noLogin.delete(key);
    if (accessLevel === 'full_access') {
      const nowIso = now.toISOString();
      grants[key] = {
        level: 'full_access',
        granted_by: 'admin',
        granted_by_admin_id: opts.adminUserId || null,
        granted_at: nowIso,
        last_used_at: nowIso,
        verification_method: opts.verificationMethod || null,
        disclosure_version: CONTACT_FULL_ACCESS_DISCLOSURE_VERSION,
      };
    } else {
      delete grants[key];
    }
  }

  writeAdminPrefCollections(prefs, { attested, adminVerified, noLogin, grants });
  const shouldRevoke = accessLevel === 'none' || (previousLevel === 'full_access' && accessLevel !== 'full_access');
  return { phoneKey: key, slot, previousLevel, hadLiveGrant, nextLevel: accessLevel, prefs, revokeKeys: shouldRevoke ? [key] : [] };
}

async function touchFullAccessLastUsed(customer, phoneKey, { now = new Date(), database = db } = {}) {
  try {
    const hydrated = await hydrateCustomerForContactAccess(customer, { database });
    const grant = activeFullAccessGrant(hydrated, phoneKey, { now: now.getTime() });
    if (!grant) return false;
    const prevMs = Date.parse(grant.last_used_at || grant.granted_at || '');
    if (Number.isFinite(prevMs) && (now.getTime() - prevMs) < LAST_USED_TOUCH_INTERVAL_MS) return false;
    const key = phoneKeyOf(phoneKey);
    await database('customers')
      .where({ id: hydrated.id })
      .whereRaw("jsonb_exists(service_preferences -> 'contact_access_grants', ?)", [key])
      .update({
        service_preferences: database.raw(
          "jsonb_set(service_preferences, ARRAY['contact_access_grants', ?, 'last_used_at'], to_jsonb(?::text), true)",
          [key, now.toISOString()],
        ),
      });
    return true;
  } catch (err) {
    logger.warn(`[contact-access-grants] last_used_at touch skipped for ${customer?.id}: ${err.message}`);
    return false;
  }
}

function touchContactGrantIfFullAccess(customer, contact) {
  if (contact?.accessLevel === 'full_access') void touchFullAccessLastUsed(customer, contact.phoneKey);
}

async function isPayerWalletLocked(customerId, { database = db } = {}) {
  if (!customerId) return true;
  const resolved = await require('./payer').resolveForInvoice({ database, customerId, throwOnError: true });
  return Boolean(resolved?.payerId);
}

// Early fail-closed guard for GET /api/billing/autopay: never reads or exposes
// payment_methods / autopay_log when a contact's property is payer-billed.
async function respondIfContactAutopayLocked(req, res) {
  if (!isContactIdentity(req)) return false;
  try {
    if (!(await isPayerWalletLocked(req.customerId))) return false;
    res.json({
      state: 'locked',
      payerWalletLocked: true,
      autopay_enabled: false,
      paused_until: null,
      pause_reason: null,
      autopay_payment_method_id: null,
      autopay_selected_method_ids: [],
      payment_methods: [],
      recent_events: [],
    });
    return true;
  } catch (err) {
    logger.warn(`[contact-access-grants] payer check failed on GET /autopay for ${req.customerId} (fail closed): ${err.message}`);
    res.status(503).json({
      error: 'Unable to verify billing settings right now. Please try again.',
      code: 'PAYER_CHECK_UNAVAILABLE',
    });
    return true;
  }
}

async function requireContactWalletUnlocked(req, res, next) {
  if (!isContactIdentity(req)) return next();
  try {
    if (await isPayerWalletLocked(req.customerId)) {
      return res.status(403).json({
        error: 'Billing and payment methods are managed by this property’s third-party payer.',
        code: 'PAYER_WALLET_LOCKED',
      });
    }
    return next();
  } catch (err) {
    logger.warn(`[contact-access-grants] payer wallet check failed for ${req.customerId} (fail closed): ${err.message}`);
    return res.status(503).json({
      error: 'Unable to verify billing settings right now. Please try again.',
      code: 'PAYER_CHECK_UNAVAILABLE',
    });
  }
}

function rejectContactCancellation(req, res, next) {
  if (isContactIdentity(req) && String(req.body?.category || '').trim() === 'cancellation') {
    return res.status(403).json({
      error: 'Only the primary account holder can cancel a plan.',
      code: 'ACCOUNT_HOLDER_ONLY',
    });
  }
  return next();
}

function contactStripeMetadata(req) {
  const contact = req?.contactSession;
  if (!contact) return {};
  const fp = contact.phoneKey ? phoneFingerprint(contact.phoneKey) : null;
  const grant = req.customer && contact.phoneKey
    ? readContactAccessGrants(req.customer)[phoneKeyOf(contact.phoneKey)]
    : null;
  return {
    portal_actor_kind: 'contact',
    ...(contact.slot ? { portal_actor_slot: String(contact.slot) } : {}),
    ...(fp ? { portal_actor_fp: fp.slice(0, 32) } : {}),
    ...(grant?.granted_at ? { portal_actor_grant_at: String(grant.granted_at) } : {}),
  };
}

function guardContactAutopayRead(req, res, next) {
  return respondIfContactAutopayLocked(req, res).then((handled) => (handled ? undefined : next())).catch(next);
}

function findMatchingContactSlotByFp(hydrated, targetFp) {
  return getServiceContactSlots(hydrated).find((slot) => {
    const key = phoneKeyOf(slot.phone);
    if (key.length !== 10) return false;
    const fp = phoneFingerprint(key);
    return fp && fp.slice(0, 32) === targetFp;
  }) || null;
}

function isContactSetupIntent(setupIntent) {
  return setupIntent?.metadata?.portal_actor_kind === 'contact';
}

function loadSetupIntentCustomer(database, customerId, lock) {
  const query = database('customers').where({ id: customerId, active: true }).whereNull('deleted_at');
  if (lock) query.forUpdate();
  return query.first();
}

function checkSetupIntentSlotGrant(hydrated, meta) {
  const matchingSlot = findMatchingContactSlotByFp(hydrated, String(meta.portal_actor_fp || ''));
  if (!matchingSlot) return { allowed: false, isContact: true, reason: 'contact_removed' };
  const grant = activeFullAccessGrant(hydrated, matchingSlot.phone);
  if (!grant) return { allowed: false, isContact: true, reason: 'grant_revoked_or_expired' };
  if (meta.portal_actor_grant_at && String(grant.granted_at) !== String(meta.portal_actor_grant_at)) {
    return { allowed: false, isContact: true, reason: 'grant_rotated' };
  }
  return { allowed: true, isContact: true, customer: hydrated, contact: matchingSlot };
}

// Re-verify a contact-minted SetupIntent (POST /cards or deferred webhook)
// against the live customer row before persisting or enrolling payment methods.
async function verifyContactSetupIntentStillAuthorized(customerId, setupIntent, { database = db, lock = false } = {}) {
  const meta = setupIntent?.metadata || {};
  if (meta.portal_actor_kind !== 'contact') return { allowed: true, isContact: false };
  if (!isContactLoginLive() || !isFullAccessLive()) {
    return { allowed: false, isContact: true, reason: 'gate_off' };
  }
  const customer = await loadSetupIntentCustomer(database, customerId, lock);
  if (!customer) return { allowed: false, isContact: true, reason: 'customer_inactive' };
  const hydrated = await hydrateCustomerForContactAccess(customer, { database });
  if (await isPayerWalletLocked(customerId, { database })) {
    return { allowed: false, isContact: true, reason: 'payer_wallet_locked' };
  }
  return checkSetupIntentSlotGrant(hydrated, meta);
}

async function contactEnrollmentRefusalInTx(trx, customerId, contactSetupIntent) {
  if (!isContactSetupIntent(contactSetupIntent)) return null;
  const authResult = await verifyContactSetupIntentStillAuthorized(customerId, contactSetupIntent, { database: trx, lock: true });
  return authResult.allowed ? null : { enrolled: false, reason: 'contact_access_revoked' };
}

async function contactSaveOnlyAuthorizedInTx(trx, customerId, contactSetupIntent) {
  if (!isContactSetupIntent(contactSetupIntent)) return true;
  const authResult = await verifyContactSetupIntentStillAuthorized(customerId, contactSetupIntent, { database: trx, lock: true });
  return authResult.allowed;
}

async function recordContactProtectedConsent({ customerId, setupIntent, consentArgs }) {
  const ConsentService = require('./payment-method-consents');
  if (!isContactSetupIntent(setupIntent)) {
    await ConsentService.recordConsent(consentArgs);
    return;
  }
  await db.transaction(async (trx) => {
    const authResult = await verifyContactSetupIntentStillAuthorized(customerId, setupIntent, { database: trx, lock: true });
    if (!authResult.allowed) {
      throw makeGrantError(403, 'CONTACT_ACCESS_REVOKED', 'Authorized contact access changed before setup completed.');
    }
    await ConsentService.recordConsent({ ...consentArgs, database: trx });
  });
}

async function completeContactConsentAndEnrollInTx({ customerId, setupIntent, isBank, needsConsent = true, consentArgs, enrollArgs }) {
  const ConsentService = require('./payment-method-consents');
  const { enrollConsentedMethod } = require('./autopay-enrollment');
  const enrollment = await db.transaction(async (trx) => {
    const authResult = await verifyContactSetupIntentStillAuthorized(customerId, setupIntent, { database: trx, lock: true });
    if (!authResult.allowed) {
      throw makeGrantError(403, 'CONTACT_ACCESS_REVOKED', 'Authorized contact access changed before setup completed.');
    }
    if (isBank) {
      await trx('customers').where({ id: customerId, ach_status: 'needs_verification' }).update({ ach_status: 'active' });
    }
    if (needsConsent && consentArgs) {
      await ConsentService.recordConsent({ ...consentArgs, database: trx });
    }
    if (!enrollArgs) return { enrolled: false, reason: 'no_consent' };
    const res = await enrollConsentedMethod({ ...enrollArgs, contactSetupIntent: setupIntent, dbh: trx });
    if (res && !res.enrolled && res.reason === 'contact_access_revoked') {
      throw makeGrantError(403, 'CONTACT_ACCESS_REVOKED', 'Authorized contact access changed before setup completed.');
    }
    return res;
  });
  if (typeof enrollment?.sendEnrollmentConfirmation === 'function') {
    await Promise.resolve()
      .then(() => enrollment.sendEnrollmentConfirmation())
      .catch((err) => {
        logger.warn(`[contact-access-grants] post-commit enrollment confirmation failed for ${customerId}: ${err.message}`);
      });
  }
  return enrollment;
}

async function assertContactSetupIntentAuthorized(req, setupIntent) {
  const authResult = await verifyContactSetupIntentStillAuthorized(req.customerId, setupIntent);
  if (!authResult.allowed) {
    throw makeGrantError(403, 'CONTACT_ACCESS_REVOKED', 'Authorized contact access changed before setup completed.');
  }
  return authResult;
}

async function authorizePortalAddMethodWebhook(customerId, setupIntent) {
  const authResult = await verifyContactSetupIntentStillAuthorized(customerId, setupIntent);
  if (!authResult.allowed) {
    logger.warn(`[stripe-webhook] portal-add-method SI ${setupIntent?.id} skipped (${authResult.reason}) for ${customerId}`);
    return null;
  }
  return authResult;
}

function notifyWebhookContactCardSave(contactAuth, setupIntent) {
  if (!contactAuth?.isContact) return;
  notifyHolderOfContactCardSave({
    customer: contactAuth.customer,
    contact: contactAuth.contact,
    setupIntentId: setupIntent?.id || null,
  });
}

function shouldOfferReservicePicker(req, secondarySelection) {
  return !secondarySelection && !isContactIdentity(req);
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function firstNameOr(raw, fallback) {
  return String(raw || '').trim().split(/\s+/)[0] || fallback;
}

async function resolvePrimaryHolderRecipient(customer, { database = db } = {}) {
  if (!customer) return { email: '', firstName: 'there' };
  if (isSecondaryProfile(customer)) {
    const primary = await loadAccountPrimaryRow(customer, { db: database });
    if (primary && String(primary.email || '').trim()) {
      return { email: String(primary.email).trim(), firstName: firstNameOr(primary.first_name, 'there') };
    }
    return { email: '', firstName: firstNameOr(primary?.first_name || customer.first_name, 'there') };
  }
  return { email: String(customer.email || '').trim(), firstName: firstNameOr(customer.first_name, 'there') };
}

async function notifyHolderOfContactAction({ customer, contact, actionSummary, detail = '', database = db } = {}) {
  if (!isFullAccessLive()) return { ok: false, skipped: 'gate_off' };
  const recipient = await resolvePrimaryHolderRecipient(customer, { database });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient.email)) return { ok: false, skipped: 'no_holder_email' };
  const actorName = firstNameOr(contact?.name, 'An authorized contact on your account');
  const summary = String(actionSummary || 'updated your account').trim();
  const detailLine = String(detail || '').trim();
  const bodyHtml = [
    `<p style="margin:0 0 14px 0;">Hi ${escapeHtml(recipient.firstName)},</p>`,
    `<p style="margin:0 0 14px 0;"><strong>${escapeHtml(actorName)}</strong> ${escapeHtml(summary)} on your Waves Pest Control account.</p>`,
    detailLine ? `<p style="margin:0 0 14px 0;">${escapeHtml(detailLine)}</p>` : '',
    `<p style="margin:0;">You can review or change authorized contacts anytime in the Waves app, or call us at ${escapeHtml(WAVES_SUPPORT_PHONE_DISPLAY)} if this was not expected.</p>`,
  ].filter(Boolean).join('');

  try {
    return await require('./email').send({
      to: recipient.email,
      subject: `Account update by ${actorName} — Waves Pest Control`,
      heading: 'Account activity notice',
      body: bodyHtml,
    });
  } catch (err) {
    logger.warn(`[contact-access-grants] holder notice email failed for ${customer?.id}: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

function notifyHolderIfContact(req, actionSummary, detail = '') {
  if (!isContactIdentity(req)) return;
  void notifyHolderOfContactAction({ customer: req.customer, contact: req.contactSession, actionSummary, detail });
}

function addressesMatchCustomerPrimary(property, customer) {
  if (!customer) return true;
  const linkage = require('./estimate-property-linkage');
  const propStreet = linkage.normalizedStampedStreet(
    property.address_line1, property.address_line2, property.city, property.zip,
  );
  const custStreet = linkage.normalizedStampedStreet(
    customer.address_line1, customer.address_line2, customer.city, customer.zip,
  );
  return Boolean(propStreet && custStreet && propStreet === custStreet);
}

async function assertContactPrimaryPropertyAuthorized(customerId, { database = db, customer = null } = {}) {
  const { contactRecordScopes } = require('./contact-session-projection');
  const scope = (await contactRecordScopes([customerId], database)).get(String(customerId));
  if (!scope || !scope.scoped) return scope;
  if (scope.closed || !scope.property || scope.property.is_primary !== true) {
    throw makeGrantError(403, 'PROPERTY_SCOPE_LOCKED', 'This action is not available for this property.');
  }
  if (!addressesMatchCustomerPrimary(scope.property, customer)) {
    throw makeGrantError(403, 'PROPERTY_SCOPE_LOCKED', 'This action is not available for this property.');
  }
  return scope;
}

async function assertContactPurchaseAuthorizedUnderLock(customer, contactPhoneKey, { database = db } = {}) {
  const hydrated = await hydrateCustomerForContactAccess(customer, { database });
  if (!activeFullAccessGrant(hydrated, contactPhoneKey)) {
    throw makeGrantError(403, 'CONTACT_ACCESS_REVOKED', 'Authorized contact access changed.');
  }
  await assertContactPrimaryPropertyAuthorized(customer.id, { database, customer });
}

async function assertContactBillingAuthorizedInTx(trx, customerId, contactPhoneKey) {
  const locked = await trx('customers').where({ id: customerId, active: true }).whereNull('deleted_at').forUpdate().first();
  if (!locked) {
    throw makeGrantError(403, 'CONTACT_ACCESS_REVOKED', 'Authorized contact access changed.');
  }
  const hydrated = await hydrateCustomerForContactAccess(locked, { database: trx });
  if (!activeFullAccessGrant(hydrated, contactPhoneKey)) {
    throw makeGrantError(403, 'CONTACT_ACCESS_REVOKED', 'Authorized contact access changed.');
  }
  let payerLocked = true;
  try {
    payerLocked = await isPayerWalletLocked(customerId, { database: trx });
  } catch (err) {
    logger.warn(`[contact-access-grants] locked-tx payer check failed for ${customerId}: ${err.message}`);
    throw makeGrantError(503, 'PAYER_CHECK_UNAVAILABLE', 'Unable to verify billing settings right now. Please try again.');
  }
  if (payerLocked) {
    throw makeGrantError(403, 'PAYER_WALLET_LOCKED', 'Billing and payment methods are managed by the property payer for this account.');
  }
}

async function assertContactAutopayAuthorizedInTx(trx, req) {
  if (!isContactIdentity(req)) return;
  await assertContactBillingAuthorizedInTx(trx, req.customerId, req.contactSession?.phoneKey);
}

function sendContactAccessError(err, res, next) {
  if (err && err.contactAccessError && err.status) {
    return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  return next(err);
}

async function requireContactPrimaryPropertyScope(req, res, next) {
  if (!isContactIdentity(req)) return next();
  try {
    await assertContactPrimaryPropertyAuthorized(req.customerId, { customer: req.customer });
    return next();
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    logger.warn(`[contact-access-grants] primary property scope check failed for ${req.customerId}: ${err.message}`);
    return res.status(503).json({ error: 'Unable to verify property access right now. Please try again.', code: 'PROPERTY_SCOPE_UNAVAILABLE' });
  }
}

async function claimCardNoticeSend(customerId, resourceId, database) {
  const result = await database.raw(CLAIM_CARD_NOTICE_SQL, [resourceId, customerId]);
  const rows = result?.rows || result || [];
  return Array.isArray(rows) && rows.length > 0;
}

async function finalizeCardNoticeClaim(resourceId, ok, database) {
  const patch = ok
    ? { status: 'sent', sent_at: database.fn ? database.fn.now() : new Date() }
    : { status: 'failed' };
  const query = database('contact_card_save_notices').where({ setup_intent_id: resourceId });
  if (!ok) query.where({ status: 'sending' });
  await query.update(patch)
    .catch((err) => logger.warn(`[contact-access-grants] card notice status update skipped: ${err.message}`));
}

// Durably deduplicate payment-method save notices across POST /cards early
// returns and deferred Stripe webhooks across multiple workers using an atomic
// Postgres INSERT ... ON CONFLICT claim on Stripe's text SetupIntent ID.
async function notifyHolderOfContactCardSave(opts = {}) {
  const { customer, contact, setupIntentId } = opts;
  if (!customer || !contact || !isFullAccessLive()) return { ok: false, skipped: 'ineligible' };
  const actionSummary = opts.actionSummary || 'added a saved payment method';
  const database = opts.database || db;
  const resourceId = setupIntentId ? String(setupIntentId) : null;
  if (!resourceId) return notifyHolderOfContactAction({ customer, contact, actionSummary, database });
  let claimed = false;
  try {
    claimed = await claimCardNoticeSend(customer.id, resourceId, database);
  } catch (err) {
    logger.warn(`[contact-access-grants] card notice claim failed for ${customer.id}: ${err.message}`);
    return { ok: false, skipped: 'claim_error' };
  }
  if (!claimed) return { ok: false, skipped: 'already_claimed' };
  try {
    const sent = await notifyHolderOfContactAction({ customer, contact, actionSummary, database });
    await finalizeCardNoticeClaim(resourceId, Boolean(sent?.ok), database);
    return sent;
  } catch (err) {
    await finalizeCardNoticeClaim(resourceId, false, database);
    return { ok: false, error: err.message };
  }
}

function notifyAutopayChangeIfContact(req, updates = {}) {
  if (!isContactIdentity(req) || Object.keys(updates).length === 0) return;
  const actionSummary = updates.autopay_enabled === true
    ? 'enabled Auto Pay'
    : (updates.autopay_enabled === false ? 'disabled Auto Pay' : 'updated Auto Pay settings');
  notifyHolderIfContact(req, actionSummary);
}

async function persistHolderContactAccess(trx, { customerId, lockedBefore, contacts, slotUpdates, consentUpdates, updates, loginPrefs, lockedAt }) {
  const lockedWithPrimary = await hydrateCustomerForContactAccess(lockedBefore, { database: trx });
  const accessResult = buildHolderContactAccessPrefs(lockedWithPrimary, {
    basePrefs: loginPrefs,
    contacts,
    slotUpdates,
    consentStamped: !!consentUpdates.service_contacts_consent_at,
    fullAccessConsent: updates.serviceContactsFullAccessConsent === true,
    disclosureVersion: updates.fullAccessDisclosureVersion || null,
    now: lockedAt,
  });
  if (accessResult.downgradedKeys.length) {
    await require('../middleware/auth').revokeContactKeysRefreshSessions(
      trx,
      customerId,
      accessResult.downgradedKeys,
      'contact_access_downgraded',
    );
  }
  return accessResult.changed ? accessResult.prefs : loginPrefs;
}

function enrichPortalContactSlot(customerRow, slot, basePayload) {
  if (!isFullAccessLive()) return basePayload;
  const key = phoneKeyOf(slot.phone);
  const validKey = key.length === 10;
  const grant = validKey ? (readContactAccessGrants(customerRow)[key] || null) : null;
  return {
    ...basePayload,
    accessLevel: validKey ? effectiveContactAccessLevel(customerRow, key) : 'none',
    eligibleForFullAccess: validKey && slotEligibleForFullAccess(customerRow, key),
    grantedBy: grant?.granted_by || null,
  };
}

function fullAccessPreferenceMeta() {
  if (!isFullAccessLive()) return {};
  return {
    contactFullAccessAvailable: true,
    fullAccessDisclosureVersion: CONTACT_FULL_ACCESS_DISCLOSURE_VERSION,
  };
}

async function applyAdminContactAccessChange(trx, { customerId, body, adminUserId, ip, userAgent, recordAuditEvent }) {
  const locked = await trx('customers').where({ id: customerId }).forUpdate().first();
  if (!locked) return { status: 404, body: { error: 'Customer not found' } };
  if (locked.deleted_at) {
    return { status: 409, body: { error: 'This customer record was merged into another one', code: 'CUSTOMER_RETIRED' } };
  }
  const hydrated = await hydrateCustomerForContactAccess(locked, { database: trx });
  const plan = buildAdminContactAccessUpdate(hydrated, {
    phone: body.phone,
    accessLevel: body.accessLevel,
    verificationMethod: body.verificationMethod || null,
    note: body.note || '',
    adminUserId,
  });
  await trx('customers').where({ id: customerId }).update({
    service_preferences: JSON.stringify(plan.prefs),
    updated_at: new Date(),
  });
  if (plan.revokeKeys.length) {
    await require('../middleware/auth').revokeContactKeysRefreshSessions(trx, customerId, plan.revokeKeys, 'admin_contact_access_changed');
  }
  await recordAdminContactAccessLogs(trx, { customerId, plan, body, adminUserId, ip, userAgent, recordAuditEvent });
  return {
    status: 200,
    customer: hydrated,
    plan,
    contacts: contactAccessSummary({ ...hydrated, service_preferences: plan.prefs }),
  };
}

async function recordAdminContactAccessLogs(trx, { customerId, plan, body, adminUserId, ip, userAgent, recordAuditEvent }) {
  const fp = phoneFingerprint(plan.phoneKey);
  await recordAuditEvent({
    actor_type: 'technician',
    actor_id: adminUserId || null,
    action: 'customer.contact_access_updated',
    resource_type: 'customer',
    resource_id: customerId,
    metadata: {
      slot: plan.slot.slot,
      phone_fingerprint: fp,
      previous_level: plan.previousLevel,
      access_level: plan.nextLevel,
      verification_method: body.verificationMethod || null,
    },
    ip_address: ip,
    user_agent: userAgent,
    critical: true,
    trx,
  });
  const first = firstNameOr(plan.slot.name, `Contact #${plan.slot.slot}`);
  const maskedPhone = `…${plan.phoneKey.slice(-4)}`;
  const verifyLabel = body.verificationMethod === 'primary_email_reply' ? 'primary email reply' : 'primary phone callback';
  const description = plan.nextLevel === 'none'
    ? `Revoked app access for ${first} (${maskedPhone})`
    : `Set app access to ${plan.nextLevel} for ${first} (${maskedPhone}) — verified via ${verifyLabel}`;
  await trx('activity_log').insert({
    customer_id: customerId,
    admin_user_id: adminUserId || null,
    action: 'service_contact_access_updated',
    description,
    metadata: JSON.stringify({
      slot: plan.slot.slot,
      phone: maskedPhone,
      phone_fingerprint: fp,
      previous_level: plan.previousLevel,
      access_level: plan.nextLevel,
      verification_method: body.verificationMethod || null,
      note: String(body.note || '').trim().slice(0, 300) || null,
    }),
  });
}

module.exports = {
  CONTACT_FULL_ACCESS_DISCLOSURE_VERSION,
  GRANT_INACTIVITY_MS,
  LAST_USED_TOUCH_INTERVAL_MS,
  ADMIN_VERIFICATION_METHODS,
  readContactAccessGrants,
  hasStoredFullAccessGrant,
  isGrantExpired,
  slotEligibleForFullAccess,
  activeFullAccessGrant,
  effectiveContactAccessLevel,
  hydrateCustomerForContactAccess,
  hydrateProfilesForContactAccess,
  contactAccessSummary,
  buildHolderContactAccessPrefs,
  persistHolderContactAccess,
  enrichPortalContactSlot,
  fullAccessPreferenceMeta,
  buildAdminContactAccessUpdate,
  applyAdminContactAccessChange,
  touchFullAccessLastUsed,
  touchContactGrantIfFullAccess,
  isPayerWalletLocked,
  respondIfContactAutopayLocked,
  guardContactAutopayRead,
  requireContactWalletUnlocked,
  assertContactBillingAuthorizedInTx,
  assertContactAutopayAuthorizedInTx,
  assertContactPurchaseAuthorizedUnderLock,
  sendContactAccessError,
  assertContactPrimaryPropertyAuthorized,
  requireContactPrimaryPropertyScope,
  rejectContactCancellation,
  shouldOfferReservicePicker,
  contactStripeMetadata,
  isContactSetupIntent,
  verifyContactSetupIntentStillAuthorized,
  contactEnrollmentRefusalInTx,
  contactSaveOnlyAuthorizedInTx,
  recordContactProtectedConsent,
  completeContactConsentAndEnrollInTx,
  assertContactSetupIntentAuthorized,
  authorizePortalAddMethodWebhook,
  notifyHolderOfContactAction,
  notifyHolderIfContact,
  notifyHolderOfContactCardSave,
  notifyWebhookContactCardSave,
  notifyAutopayChangeIfContact,
};
