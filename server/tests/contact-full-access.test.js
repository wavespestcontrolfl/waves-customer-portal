'use strict';

/**
 * Backend guard tests for GATE_CONTACT_FULL_ACCESS (owner 2026-12-18):
 *   1. Gate dark = byte-identical view-only posture (no full-access elevation,
 *      admin PUT 404, no holder alert email).
 *   2. Explicit grant lifecycle: zero silent upgrade for existing contacts,
 *      holder requires both TCPA + full-access consent checkboxes, tenant and
 *      managed-account occupant fence blocks full_access at grant and request
 *      time, 12-month inactivity auto-expiry, downgrade revokes refresh tokens.
 *   3. Per-request route elevation + hard holder-only boundaries: full-access
 *      contact reaches billing/visits/requests, STILL gets 403 ACCOUNT_HOLDER_ONLY
 *      on DELETE /api/auth/account, cancel-resolution, profile edit, contacts,
 *      AND on POST /api/requests with category='cancellation'.
 *   4. Third-party payer wallet lock: contacts on a payer-billed account get
 *      403 PAYER_WALLET_LOCKED (and fail closed 503 on payer lookup failure).
 *   5. /api/auth/me never leaks holder's name/phone/email to a full-access
 *      contact; holder email notice fires on billing/grant actions when live.
 *   6. Admin Customer 360 GET/PUT /:id/contact-access is strictly requireAdmin
 *      (technicians rejected 403), requires callback/primary_email_reply + note,
 *      writes non-PII audit_log + masked activity_log, revokes sessions on
 *      downgrade/revoke, and emails the primary holder on grant.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-full-access';

jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));
jest.mock('../services/email', () => ({ send: jest.fn().mockResolvedValue({ ok: true }) }));
jest.mock('../services/payer', () => ({
  resolveForInvoice: jest.fn().mockResolvedValue({ payerId: null }),
}));
jest.mock('../services/customer-credit', () => ({
  getLedger: jest.fn().mockResolvedValue([]),
  portalCreditsFromLedger: jest.fn(() => []),
  round2: (n) => Math.round(Number(n || 0) * 100) / 100,
}));
jest.mock('../services/cancellation-resolution', () => ({
  cancelFlowV2Enabled: () => false,
}));

const express = require('express');
const db = require('../models/db');
const EmailService = require('../services/email');
const PayerService = require('../services/payer');
const auth = require('../middleware/auth');
const authRouter = require('../routes/auth');
const requestsRouter = require('../routes/requests');
const ContactGrants = require('../services/contact-access-grants');

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const FAMILY_ID = '33333333-3333-4333-8333-333333333333';

let tables;

function resetDb(overrides = {}) {
  const nowIso = new Date().toISOString();
  tables = {
    customers: [
      {
        id: CUSTOMER_ID,
        account_id: CUSTOMER_ID,
        is_primary_profile: true,
        active: true,
        deleted_at: null,
        first_name: 'Jordan',
        last_name: 'Holder',
        email: 'holder@example.test',
        phone: '+19415550100',
        address_line1: '100 Palm Ave',
        city: 'Bradenton',
        state: 'FL',
        zip: '34202',
        waveguard_tier: 'silver',
        monthly_rate: '79.00',
        referral_code: 'WAVES123',
        account_credits: 25,
        auto_apply_account_credit: false,
        contact_role: null,
        service_contact_name: 'Taylor Spouse',
        service_contact_phone: '+19415550199',
        service_contact_email: 'taylor@example.test',
        service_contact_role: 'spouse',
        service_contact2_name: 'Casey Tenant',
        service_contact2_phone: '+19415550188',
        service_contact2_email: 'casey@example.test',
        service_contact2_role: 'tenant',
        service_contact3_name: null,
        service_contact3_phone: null,
        service_contact3_email: null,
        service_contact3_role: null,
        service_contacts_consent_at: nowIso,
        service_contacts_consent_source: 'portal_account_holder',
        service_preferences: {
          login_attested_phone_keys: ['9415550199', '9415550188'],
          contact_access_grants: {
            9415550199: {
              level: 'full_access',
              granted_by: 'holder',
              granted_at: nowIso,
              last_used_at: nowIso,
              disclosure_version: 'contact_full_access_v1',
            },
          },
        },
        ...overrides,
      },
    ],
    customer_refresh_tokens: [
      {
        jti: 'jti-1',
        family_id: FAMILY_ID,
        customer_id: CUSTOMER_ID,
        account_id: CUSTOMER_ID,
        contact_key: '9415550199',
        revoked_at: null,
      },
    ],
    customer_properties: [],
    annual_prepay_plans: [],
    audit_log: [],
    activity_log: [],
    service_requests: [],
    contact_card_save_notices: [],
  };
}

const norm = (c) => String(c).replace(/^[a-z_]+\./, '');
function makeBuilder(table) {
  const conds = [];
  const b = {};
  const list = () => (tables[table] || []).filter((r) => conds.every((fn) => fn(r)));
  b.where = (a, op, val) => {
    if (typeof a === 'function') {
      return b;
    }
    if (typeof a === 'object' && a !== null) {
      Object.entries(a).forEach(([k, v]) => conds.push((r) => String(r[norm(k)]) === String(v)));
    } else if (val === undefined) {
      conds.push((r) => String(r[norm(a)]) === String(op));
    } else {
      conds.push((r) => String(r[norm(a)]) === String(val));
    }
    return b;
  };
  b.andWhere = b.where;
  b.orWhere = () => b;
  b.leftJoin = () => b;
  b.orderByRaw = () => b;
  b.whereNull = (col) => { conds.push((r) => r[norm(col)] == null); return b; };
  b.whereNotNull = (col) => { conds.push((r) => r[norm(col)] != null); return b; };
  b.whereIn = (col, vals) => { conds.push((r) => vals.map(String).includes(String(r[norm(col)]))); return b; };
  b.whereRaw = () => b;
  b.orderBy = () => b;
  b.select = () => b;
  b.limit = () => b;
  b.forUpdate = () => b;
  b.first = async () => list()[0] || null;
  b.catch = (fn) => Promise.resolve(list()).catch(fn);
  b.update = async (patch) => {
    const rows = list();
    rows.forEach((r) => {
      Object.entries(patch).forEach(([k, v]) => {
        if (k === 'service_preferences' && typeof v === 'string') {
          try { r[k] = JSON.parse(v); } catch { r[k] = v; }
        } else {
          r[k] = v;
        }
      });
    });
    return rows.length;
  };
  b.insert = (row) => {
    const items = Array.isArray(row) ? row : [row];
    const target = (tables[table] ||= []);
    items.forEach((item) => target.push({ id: `row-${target.length + 1}`, ...item }));
    const ret = { returning: async () => items.map((item, idx) => ({ id: `row-${idx + 1}`, ...item })) };
    return Object.assign(Promise.resolve(items), ret);
  };
  b.then = (resolve, reject) => Promise.resolve(list()).then(resolve, reject);
  return b;
}

async function callRoute(app, method, path, { token = null, body = null } = {}) {
  const srv = app.listen(0, '127.0.0.1');
  if (!srv.listening) await new Promise((resolve) => srv.once('listening', resolve));
  const { port } = srv.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        Connection: 'close',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  } finally {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_CONTACT_LOGIN = 'true';
  process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY = 'true';
  process.env.GATE_CONTACT_FULL_ACCESS = 'true';
  PayerService.resolveForInvoice.mockResolvedValue({ payerId: null });
  resetDb();
  db.mockImplementation((table) => makeBuilder(table));
  db.fn = { now: () => new Date() };
  db.raw = async (sql, bindings = []) => {
    if (String(sql).includes('INSERT INTO contact_card_save_notices')) {
      const [setupIntentId, customerId] = bindings;
      const list = (tables.contact_card_save_notices ||= []);
      const existing = list.find((r) => r.setup_intent_id === setupIntentId);
      if (!existing) {
        list.push({ setup_intent_id: setupIntentId, customer_id: customerId, status: 'sending', claimed_at: new Date(), sent_at: null });
        return { rows: [{ setup_intent_id: setupIntentId }] };
      }
      if (existing.status === 'failed') {
        existing.status = 'sending';
        existing.claimed_at = new Date();
        return { rows: [{ setup_intent_id: setupIntentId }] };
      }
      return { rows: [] };
    }
    return sql;
  };
  db.schema = { hasTable: async () => false };
  db.transaction = async (fn) => fn(db);
});

afterEach(() => {
  delete process.env.GATE_CONTACT_FULL_ACCESS;
  delete process.env.GATE_CONTACT_LOGIN;
  delete process.env.GATE_CONTACT_LOGIN_HOLDER_ONLY;
});

describe('contact-access-grants unit boundaries', () => {
  it('stays dark (view_only) when GATE_CONTACT_FULL_ACCESS is not strictly true', () => {
    process.env.GATE_CONTACT_FULL_ACCESS = 'false';
    expect(ContactGrants.activeFullAccessGrant(tables.customers[0], '9415550199')).toBeNull();
    expect(ContactGrants.effectiveContactAccessLevel(tables.customers[0], '9415550199')).toBe('view_only');
    delete process.env.GATE_CONTACT_FULL_ACCESS;
    expect(ContactGrants.activeFullAccessGrant(tables.customers[0], '9415550199')).toBeNull();
  });

  it('never silently upgrades existing attested contacts without an explicit full_access grant', () => {
    resetDb({
      service_preferences: { login_attested_phone_keys: ['9415550199'] },
    });
    expect(ContactGrants.activeFullAccessGrant(tables.customers[0], '9415550199')).toBeNull();
    expect(ContactGrants.effectiveContactAccessLevel(tables.customers[0], '9415550199')).toBe('view_only');
  });

  it('auto-expires grants inactive for more than 12 months', () => {
    const stale = new Date(Date.now() - 366 * 24 * 60 * 60 * 1000).toISOString();
    resetDb({
      service_preferences: {
        login_attested_phone_keys: ['9415550199'],
        contact_access_grants: {
          9415550199: { level: 'full_access', granted_by: 'holder', granted_at: stale, last_used_at: stale },
        },
      },
    });
    expect(ContactGrants.activeFullAccessGrant(tables.customers[0], '9415550199')).toBeNull();
    expect(ContactGrants.effectiveContactAccessLevel(tables.customers[0], '9415550199')).toBe('view_only');
  });

  it('refuses full_access for tenants and managed-account occupants (deny-wins across slots)', () => {
    // Tenant slot with a forced grant in JSONB still fails closed at request time.
    const nowIso = new Date().toISOString();
    resetDb({
      service_preferences: {
        login_attested_phone_keys: ['9415550188'],
        contact_access_grants: {
          9415550188: { level: 'full_access', granted_by: 'holder', granted_at: nowIso, last_used_at: nowIso },
        },
      },
    });
    expect(ContactGrants.slotEligibleForFullAccess(tables.customers[0], '9415550188')).toBe(false);
    expect(ContactGrants.activeFullAccessGrant(tables.customers[0], '9415550188')).toBeNull();

    // Property manager account occupant without property_manager/landlord role is refused too.
    resetDb({
      contact_role: 'property_manager',
      service_contact_role: null,
    });
    expect(ContactGrants.slotEligibleForFullAccess(tables.customers[0], '9415550199')).toBe(false);
    expect(ContactGrants.activeFullAccessGrant(tables.customers[0], '9415550199')).toBeNull();

    // Holder save attempting to grant full_access to a tenant throws 400 FULL_ACCESS_SLOT_INELIGIBLE.
    resetDb();
    expect(() => ContactGrants.buildHolderContactAccessPrefs(tables.customers[0], {
      contacts: [{ name: 'Casey Tenant', phone: '+19415550188', accessLevel: 'full_access' }],
      slotUpdates: { service_contact_phone: '+19415550188', service_contact_role: 'tenant' },
      consentStamped: true,
      fullAccessConsent: true,
    })).toThrow(/Tenants and managed-property occupants/);
  });

  it('requires BOTH TCPA consent, separate billing consent, and exact current disclosure version for new full_access grants', () => {
    resetDb({ service_preferences: { login_attested_phone_keys: [] } });
    expect(() => ContactGrants.buildHolderContactAccessPrefs(tables.customers[0], {
      contacts: [{ name: 'Taylor Spouse', phone: '+19415550199', accessLevel: 'full_access' }],
      slotUpdates: { service_contact_phone: '+19415550199', service_contact_role: 'spouse' },
      consentStamped: true,
      fullAccessConsent: false,
      disclosureVersion: ContactGrants.CONTACT_FULL_ACCESS_DISCLOSURE_VERSION,
    })).toThrow(/billing authorization/);

    // Missing or stale disclosure version is rejected with 409 FULL_ACCESS_DISCLOSURE_STALE (P1-2).
    expect(() => ContactGrants.buildHolderContactAccessPrefs(tables.customers[0], {
      contacts: [{ name: 'Taylor Spouse', phone: '+19415550199', accessLevel: 'full_access' }],
      slotUpdates: { service_contact_phone: '+19415550199', service_contact_role: 'spouse' },
      consentStamped: true,
      fullAccessConsent: true,
      disclosureVersion: 'stale_v0',
    })).toThrow(/current full-access authorization/);

    const granted = ContactGrants.buildHolderContactAccessPrefs(tables.customers[0], {
      contacts: [{ name: 'Taylor Spouse', phone: '+19415550199', accessLevel: 'full_access' }],
      slotUpdates: { service_contact_phone: '+19415550199', service_contact_role: 'spouse' },
      consentStamped: true,
      fullAccessConsent: true,
      disclosureVersion: ContactGrants.CONTACT_FULL_ACCESS_DISCLOSURE_VERSION,
    });
    expect(granted.changed).toBe(true);
    expect(granted.newlyGrantedKeys).toEqual(['9415550199']);
    expect(granted.prefs.contact_access_grants['9415550199'].level).toBe('full_access');
  });

  it('flags downgraded full_access keys for immediate session revocation, even with duplicate phone slots', () => {
    const res = ContactGrants.buildHolderContactAccessPrefs(tables.customers[0], {
      contacts: [
        { name: 'Taylor Spouse', phone: '+19415550199', accessLevel: 'view_only' },
        { name: 'Taylor Duplicate', phone: '(941) 555-0199', accessLevel: 'full_access' },
      ],
      slotUpdates: { service_contact_phone: '+19415550199', service_contact_role: 'spouse' },
      consentStamped: true,
      fullAccessConsent: true,
      disclosureVersion: ContactGrants.CONTACT_FULL_ACCESS_DISCLOSURE_VERSION,
    });
    expect(res.changed).toBe(true);
    expect(res.downgradedKeys).toEqual(['9415550199']);
    expect(res.prefs.contact_access_grants).toBeUndefined();
  });
});

describe('full-access HTTP route elevation, payer wallet lock, cancel block & /me PII boundary', () => {
  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    app.use('/api/requests', requestsRouter);
    app.post(
      '/api/billing/cards/setup-intent',
      auth.authenticate,
      ContactGrants.requireContactWalletUnlocked,
      (req, res) => res.json({ ok: true, stripeMeta: ContactGrants.contactStripeMetadata(req) }),
    );
    app.put(
      '/api/customer/profile',
      auth.authenticate,
      (_req, res) => res.json({ ok: true }),
    );
    app.post(
      '/api/requests/cancel-resolution',
      auth.authenticate,
      (_req, res) => res.json({ ok: true }),
    );
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message, stack: err.stack }));
    return app;
  }

  it('elevates granted full-access contact to billing routes while keeping holder-only routes 403', async () => {
    const app = buildApp();
    const token = auth.generateToken(CUSTOMER_ID, CUSTOMER_ID, FAMILY_ID, { contactKey: '9415550199' });

    const billingOk = await callRoute(app, 'POST', '/api/billing/cards/setup-intent', { token, body: {} });
    expect(billingOk.status).toBe(200);
    expect(billingOk.body.stripeMeta.portal_actor_kind).toBe('contact');
    expect(billingOk.body.stripeMeta.portal_actor_slot).toBe('1');
    expect(billingOk.body.stripeMeta.portal_actor_fp).toMatch(/^[0-9a-f]{32}$/);

    // Holder-only surfaces stay hard-blocked 403 ACCOUNT_HOLDER_ONLY.
    const profileBlocked = await callRoute(app, 'PUT', '/api/customer/profile', { token, body: {} });
    expect(profileBlocked.status).toBe(403);
    expect(profileBlocked.body.code).toBe('ACCOUNT_HOLDER_ONLY');

    const cancelResBlocked = await callRoute(app, 'POST', '/api/requests/cancel-resolution', { token, body: {} });
    expect(cancelResBlocked.status).toBe(403);
    expect(cancelResBlocked.body.code).toBe('ACCOUNT_HOLDER_ONLY');

    const deleteBlocked = await callRoute(app, 'DELETE', '/api/auth/account', { token });
    expect(deleteBlocked.status).toBe(403);
    expect(deleteBlocked.body.code).toBe('ACCOUNT_HOLDER_ONLY');

    // Gate dark immediately drops the same live token back to view_only (403 on billing).
    delete process.env.GATE_CONTACT_FULL_ACCESS;
    const dropped = await callRoute(app, 'POST', '/api/billing/cards/setup-intent', { token, body: {} });
    expect(dropped.status).toBe(403);
    expect(dropped.body.code).toBe('ACCOUNT_HOLDER_ONLY');
  });

  it('blocks category=cancellation on POST /api/requests for full-access contacts with 403 ACCOUNT_HOLDER_ONLY', async () => {
    const app = buildApp();
    const token = auth.generateToken(CUSTOMER_ID, CUSTOMER_ID, FAMILY_ID, { contactKey: '9415550199' });

    const cancelPost = await callRoute(app, 'POST', '/api/requests', {
      token,
      body: { category: 'cancellation', subject: 'Cancel plan', description: 'Please cancel' },
    });
    expect(cancelPost.status).toBe(403);
    expect(cancelPost.body.code).toBe('ACCOUNT_HOLDER_ONLY');
  });

  it('hard-locks wallet mutations with 403 PAYER_WALLET_LOCKED on third-party payer accounts (and fails closed 503 on error)', async () => {
    const app = buildApp();
    const token = auth.generateToken(CUSTOMER_ID, CUSTOMER_ID, FAMILY_ID, { contactKey: '9415550199' });

    PayerService.resolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-99' });
    const locked = await callRoute(app, 'POST', '/api/billing/cards/setup-intent', { token, body: {} });
    expect(locked.status).toBe(403);
    expect(locked.body.code).toBe('PAYER_WALLET_LOCKED');

    PayerService.resolveForInvoice.mockRejectedValueOnce(new Error('db timeout'));
    const errored = await callRoute(app, 'POST', '/api/billing/cards/setup-intent', { token, body: {} });
    expect(errored.status).toBe(503);
    expect(errored.body.code).toBe('PAYER_CHECK_UNAVAILABLE');

    // Account holder is NOT blocked by requireContactWalletUnlocked.
    const holderToken = auth.generateToken(CUSTOMER_ID, CUSTOMER_ID, FAMILY_ID);
    PayerService.resolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-99' });
    const holderOk = await callRoute(app, 'POST', '/api/billing/cards/setup-intent', { token: holderToken, body: {} });
    expect(holderOk.status).toBe(200);
  });

  it('returns permitted plan/credit fields on GET /api/auth/me without leaking primary holder PII', async () => {
    const app = buildApp();
    const token = auth.generateToken(CUSTOMER_ID, CUSTOMER_ID, FAMILY_ID, { contactKey: '9415550199' });

    const me = await callRoute(app, 'GET', '/api/auth/me', { token });
    expect(me.status).toBe(200);
    expect(me.body.firstName).toBe('Taylor');
    expect(me.body.lastName).toBe('Spouse');
    expect(me.body.email).toBe('taylor@example.test');
    expect(me.body.phone).toBe('+19415550199');
    expect(JSON.stringify(me.body)).not.toContain('holder@example.test');
    expect(JSON.stringify(me.body)).not.toContain('+19415550100');
    expect(JSON.stringify(me.body)).not.toContain('Jordan');
    expect(me.body.profileEdit).toBe(false);
    expect(me.body.actor.accessLevel).toBe('full_access');
    expect(me.body.capabilities.canManageBilling).toBe(true);
    expect(me.body.capabilities.canCancelPlan).toBe(false);
    expect(me.body.tier).toBe('silver');
    expect(me.body.accountCredit).toBe(25);
  });

  it('sends $0 holder alert email when gate is on and skips when gate is off', async () => {
    await ContactGrants.notifyHolderOfContactAction({
      customer: tables.customers[0],
      contact: { name: 'Taylor Spouse', slot: 1 },
      actionSummary: 'enabled Auto Pay',
    });
    expect(EmailService.send).toHaveBeenCalledTimes(1);
    const args = EmailService.send.mock.calls[0][0];
    expect(args.to).toBe('holder@example.test');
    expect(args.subject).toContain('Taylor');
    expect(args.subject).toContain('Waves Pest Control');
    expect(args.body).toContain('enabled Auto Pay');

    EmailService.send.mockClear();
    delete process.env.GATE_CONTACT_FULL_ACCESS;
    const skipped = await ContactGrants.notifyHolderOfContactAction({
      customer: tables.customers[0],
      contact: { name: 'Taylor Spouse', slot: 1 },
      actionSummary: 'enabled Auto Pay',
    });
    expect(skipped).toEqual({ ok: false, skipped: 'gate_off' });
    expect(EmailService.send).not.toHaveBeenCalled();
  });
});

describe('Admin Customer 360 contact access update helper', () => {
  it('requires verification method + note for grants, refuses tenants, and revokes sessions on downgrade/revoke', () => {
    resetDb({ service_preferences: { login_attested_phone_keys: [] } });

    expect(() => ContactGrants.buildAdminContactAccessUpdate(tables.customers[0], {
      phone: '+19415550199',
      accessLevel: 'full_access',
      verificationMethod: null,
      note: 'Verified',
      adminUserId: ADMIN_ID,
    })).toThrow(/verified the primary account holder/);

    expect(() => ContactGrants.buildAdminContactAccessUpdate(tables.customers[0], {
      phone: '+19415550199',
      accessLevel: 'full_access',
      verificationMethod: 'call_back',
      note: '',
      adminUserId: ADMIN_ID,
    })).toThrow(/verification note/);

    expect(() => ContactGrants.buildAdminContactAccessUpdate(tables.customers[0], {
      phone: '+19415550188',
      accessLevel: 'full_access',
      verificationMethod: 'call_back',
      note: 'Owner called back',
      adminUserId: ADMIN_ID,
    })).toThrow(/Tenants and managed-property occupants/);

    const granted = ContactGrants.buildAdminContactAccessUpdate(tables.customers[0], {
      phone: '+19415550199',
      accessLevel: 'full_access',
      verificationMethod: 'primary_email_reply',
      note: 'Primary holder replied from email on file',
      adminUserId: ADMIN_ID,
    });
    expect(granted.nextLevel).toBe('full_access');
    expect(granted.hadLiveGrant).toBe(false);
    expect(granted.prefs.admin_verified_login_phone_keys).toContain('9415550199');
    expect(granted.prefs.contact_access_grants['9415550199'].granted_by).toBe('admin');
    expect(granted.prefs.contact_access_grants['9415550199'].verification_method).toBe('primary_email_reply');
    expect(granted.revokeKeys).toEqual([]);

    // Admin grant NEVER modifies TCPA SMS consent or lifts unconsented_slot_phone_keys (P0-1).
    resetDb({
      service_contacts_consent_at: null,
      service_preferences: { unconsented_slot_phone_keys: ['9415550199'] },
    });
    const unconsentedGrant = ContactGrants.buildAdminContactAccessUpdate(tables.customers[0], {
      phone: '+19415550199',
      accessLevel: 'full_access',
      verificationMethod: 'call_back',
      note: 'Primary holder approved app access on callback',
      adminUserId: ADMIN_ID,
    });
    expect(unconsentedGrant.prefs.unconsented_slot_phone_keys).toEqual(['9415550199']);
    expect(unconsentedGrant.prefs.admin_verified_login_phone_keys).toContain('9415550199');
    expect(unconsentedGrant.consentPatch).toBeUndefined();

    // Saving full access again over a live stored grant: the route sends no second holder email.
    const regranted = ContactGrants.buildAdminContactAccessUpdate(
      { ...tables.customers[0], service_preferences: granted.prefs },
      { phone: '+19415550199', accessLevel: 'full_access', verificationMethod: 'call_back', note: 'Called again', adminUserId: ADMIN_ID },
    );
    expect(regranted.hadLiveGrant).toBe(true);

    const downgraded = ContactGrants.buildAdminContactAccessUpdate(
      { ...tables.customers[0], service_preferences: granted.prefs },
      {
        phone: '+19415550199',
        accessLevel: 'none',
        adminUserId: ADMIN_ID,
      },
    );
    expect(downgraded.nextLevel).toBe('none');
    expect(downgraded.prefs.login_attested_phone_keys).not.toContain('9415550199');
    expect(downgraded.prefs.admin_verified_login_phone_keys).toBeUndefined();
    expect(downgraded.prefs.contact_access_grants).toBeUndefined();
    expect(downgraded.revokeKeys).toEqual(['9415550199']);
  });

  it('compiles touchFullAccessLastUsed with jsonb_exists (1 binding), revalidates deferred SetupIntents, and hides locked autopay wallets', async () => {
    // Verify Knex compiles touchFullAccessLastUsed without binding mismatch (P1-1).
    const knexLib = require('knex');
    const compiler = knexLib({ client: 'pg' });
    const rawSqls = [];
    const mockDb = Object.assign(
      (table) => {
        const q = compiler(table);
        const origWhereRaw = q.whereRaw.bind(q);
        q.whereRaw = (sql, bindings) => {
          rawSqls.push(compiler.raw(sql, bindings).toSQL().sql);
          return origWhereRaw(sql, bindings);
        };
        q.update = async () => 1;
        return q;
      },
      { raw: (...args) => compiler.raw(...args) },
    );
    const oldStamp = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    resetDb({
      service_preferences: {
        login_attested_phone_keys: ['9415550199'],
        contact_access_grants: { 9415550199: { level: 'full_access', granted_at: oldStamp, last_used_at: oldStamp } },
      },
    });
    const touched = await ContactGrants.touchFullAccessLastUsed(tables.customers[0], '9415550199', { database: mockDb });
    expect(touched).toBe(true);
    expect(rawSqls[0]).toContain('jsonb_exists');

    // Deferred SetupIntent revalidation rejects revoked/rotated contact grants (P0-7).
    const meta = ContactGrants.contactStripeMetadata({
      customer: tables.customers[0],
      contactSession: { slot: 1, phoneKey: '9415550199' },
    });
    expect(meta.portal_actor_grant_at).toBe(oldStamp);
    const okIntent = await ContactGrants.verifyContactSetupIntentStillAuthorized(CUSTOMER_ID, { metadata: meta });
    expect(okIntent.allowed).toBe(true);
    tables.customers[0].service_preferences = { login_attested_phone_keys: ['9415550199'] };
    const revokedIntent = await ContactGrants.verifyContactSetupIntentStillAuthorized(CUSTOMER_ID, { metadata: meta });
    expect(revokedIntent.allowed).toBe(false);
    expect(revokedIntent.reason).toBe('grant_revoked_or_expired');
    const enrollmentRefusal = await ContactGrants.contactEnrollmentRefusalInTx(db, CUSTOMER_ID, { metadata: meta });
    expect(enrollmentRefusal).toEqual({ enrolled: false, reason: 'contact_access_revoked' });
    const saveOnlyAllowed = await ContactGrants.contactSaveOnlyAuthorizedInTx(db, CUSTOMER_ID, { metadata: meta });
    expect(saveOnlyAllowed).toBe(false);

    // completeContactConsentAndEnrollInTx tolerates synchronous undefined return from sendEnrollmentConfirmation.
    resetDb();
    const syncMeta = ContactGrants.contactStripeMetadata({
      customer: tables.customers[0],
      contactSession: { slot: 1, phoneKey: '9415550199' },
    });
    const autopayEnrollment = require('../services/autopay-enrollment');
    const syncConfirmSpy = jest.fn(() => undefined);
    const enrollSpy = jest.spyOn(autopayEnrollment, 'enrollConsentedMethod').mockResolvedValueOnce({
      enrolled: true,
      methodId: 'pm-row-1',
      sendEnrollmentConfirmation: syncConfirmSpy,
    });
    try {
      const doneEnroll = await ContactGrants.completeContactConsentAndEnrollInTx({
        customerId: CUSTOMER_ID,
        setupIntent: { metadata: syncMeta },
        isBank: false,
        needsConsent: false,
        enrollArgs: { customerId: CUSTOMER_ID, paymentMethodId: 'pm-row-1', source: 'portal_add_card' },
      });
      expect(doneEnroll.enrolled).toBe(true);
      expect(syncConfirmSpy).toHaveBeenCalledTimes(1);
    } finally {
      enrollSpy.mockRestore();
    }

    // Locked autopay helper returns empty wallet payload without reading cards (P0-6).
    PayerService.resolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-42' });
    let captured = null;
    const lockedHandled = await ContactGrants.respondIfContactAutopayLocked(
      { customerId: CUSTOMER_ID, contactSession: { phoneKey: '9415550199', slot: 1 } },
      { json: (body) => { captured = body; }, status: () => ({ json: (body) => { captured = body; } }) },
    );
    expect(lockedHandled).toBe(true);
    expect(captured.payerWalletLocked).toBe(true);
    expect(captured.payment_methods).toEqual([]);

    // Full-access schedule strips standing /reservice/:token bearer (P0-5).
    const { fullAccessSchedulePayload } = require('../services/contact-session-projection');
    const projected = fullAccessSchedulePayload({
      hasCancellableWork: true,
      reservice: { url: '/reservice/secret-standing-token' },
      overlayHandoff: true,
      upcoming: [{ id: 'v1', rescheduleUrl: '/reservice/tok', calendarUrl: '/cal/tok' }],
    });
    expect(projected.hasCancellableWork).toBe(false);
    expect(projected.reservice).toBeNull();
    expect(projected.overlayHandoff).toBe(false);
    expect(projected.upcoming[0].rescheduleUrl).toBeNull();

    // Secondary profile holder notice routes to primary profile's email, never secondary row (P1-2).
    const PRIMARY_ID = '55555555-5555-4555-8555-555555555555';
    tables.customers = [
      { id: PRIMARY_ID, account_id: PRIMARY_ID, is_primary_profile: true, first_name: 'Primary', email: 'primary-owner@example.test', deleted_at: null },
      { id: CUSTOMER_ID, account_id: PRIMARY_ID, is_primary_profile: false, first_name: 'Rental', email: 'occupant@example.test', deleted_at: null },
    ];
    EmailService.send.mockClear();
    await ContactGrants.notifyHolderOfContactAction({
      customer: tables.customers[1],
      contact: { name: 'Taylor Spouse', slot: 1 },
      actionSummary: 'enabled Auto Pay',
    });
    expect(EmailService.send).toHaveBeenCalledTimes(1);
    expect(EmailService.send.mock.calls[0][0].to).toBe('primary-owner@example.test');

    // Durable SetupIntent card-save notice atomic claim retries after failure and skips once sent (P1).
    resetDb();
    EmailService.send.mockReset();
    EmailService.send.mockResolvedValueOnce({ ok: false, error: 'smtp down' });
    const firstTry = await ContactGrants.notifyHolderOfContactCardSave({
      customer: tables.customers[0],
      contact: { name: 'Taylor Spouse', slot: 1 },
      setupIntentId: 'seti_dedupe_1',
    });
    expect(firstTry.ok).toBe(false);
    expect(tables.contact_card_save_notices[0].status).toBe('failed');
    EmailService.send.mockResolvedValueOnce({ ok: true });
    const secondTry = await ContactGrants.notifyHolderOfContactCardSave({
      customer: tables.customers[0],
      contact: { name: 'Taylor Spouse', slot: 1 },
      setupIntentId: 'seti_dedupe_1',
    });
    expect(secondTry.ok).toBe(true);
    expect(tables.contact_card_save_notices[0].status).toBe('sent');
    const thirdTry = await ContactGrants.notifyHolderOfContactCardSave({
      customer: tables.customers[0],
      contact: { name: 'Taylor Spouse', slot: 1 },
      setupIntentId: 'seti_dedupe_1',
    });
    expect(thirdTry).toEqual({ ok: false, skipped: 'already_claimed' });
    expect(EmailService.send).toHaveBeenCalledTimes(2);
    await compiler.destroy();
  });

  it('enforces primary-home scope on one-tap purchases, property preferences fallback, customer-notifications holder-only, and contact request scope failures', async () => {
    const policy = require('../config/contact-route-policy');
    expect(policy.classifyContactRoute('GET', '/api/customer-notifications')).toBe(policy.CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(policy.classifyContactRoute('PUT', '/api/customer-notifications/read-all')).toBe(policy.CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(policy.classifyContactRoute('GET', '/api/property-score')).toBe(policy.CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(policy.classifyContactRoute('POST', '/api/referrals')).toBe(policy.CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(policy.classifyContactRoute('POST', '/api/referrals/invite')).toBe(policy.CONTACT_ROUTE_TIERS.HOLDER_ONLY);
    expect(policy.classifyContactRoute('POST', '/api/referrals/invite-email')).toBe(policy.CONTACT_ROUTE_TIERS.HOLDER_ONLY);

    // Duplicate phone slots sharing spouse + realtor preserve deny precedence across lockedRow and postSaveRow.
    resetDb({
      service_contact_phone: '+19415550199',
      service_contact_role: 'spouse',
      service_contact2_phone: '+19415550199',
      service_contact2_role: 'realtor',
      service_preferences: { login_attested_phone_keys: ['9415550199'] },
    });
    expect(() => ContactGrants.buildHolderContactAccessPrefs(tables.customers[0], {
      slotUpdates: {
        service_contact_phone: '+19415550199',
        service_contact_role: 'spouse',
        service_contact2_phone: '+19415550199',
        service_contact2_role: 'spouse',
      },
      contacts: [{ phone: '+19415550199', accessLevel: 'full_access' }],
      consentStamped: true,
      fullAccessConsent: true,
      disclosureVersion: ContactGrants.CONTACT_FULL_ACCESS_DISCLOSURE_VERSION,
    })).toThrow(/Tenants and managed-property occupants/);

    // Auto Pay & one-tap purchase locked-tx revalidation reject concurrent grant revocation or payer lock.
    resetDb({ service_preferences: { login_attested_phone_keys: ['9415550199'] } });
    await expect(
      ContactGrants.assertContactAutopayAuthorizedInTx(db, {
        customerId: CUSTOMER_ID,
        contactSession: { slot: 1, phoneKey: '9415550199' },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'CONTACT_ACCESS_REVOKED' });
    await expect(
      ContactGrants.assertContactPurchaseAuthorizedUnderLock(tables.customers[0], '9415550199', { database: db }),
    ).rejects.toMatchObject({ status: 403, code: 'CONTACT_ACCESS_REVOKED' });
    await expect(
      ContactGrants.assertContactBillingAuthorizedInTx(db, CUSTOMER_ID, '9415550199'),
    ).rejects.toMatchObject({ status: 403, code: 'CONTACT_ACCESS_REVOKED' });
    resetDb();
    PayerService.resolveForInvoice.mockResolvedValueOnce({ payerId: 'payer-99' });
    await expect(
      ContactGrants.assertContactAutopayAuthorizedInTx(db, {
        customerId: CUSTOMER_ID,
        contactSession: { slot: 1, phoneKey: '9415550199' },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'PAYER_WALLET_LOCKED' });

    // Retired primary leaving a surviving non-primary fallback home -> 403 PROPERTY_SCOPE_LOCKED.
    resetDb();
    tables.customer_properties = [
      { id: 'prop-old', customer_id: CUSTOMER_ID, active: false, is_primary: true, address_line1: '100 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34202' },
      { id: 'prop-2', customer_id: CUSTOMER_ID, active: true, is_primary: false, address_line1: '200 Oak St', city: 'Bradenton', state: 'FL', zip: '34202' },
    ];
    await expect(
      ContactGrants.assertContactPrimaryPropertyAuthorized(CUSTOMER_ID, { customer: tables.customers[0] }),
    ).rejects.toMatchObject({ status: 403, code: 'PROPERTY_SCOPE_LOCKED' });

    // Property preferences & station-map reject fallback non-primary home for contacts (403).
    const propertyRouter = require('../routes/property');
    const propApp = express();
    propApp.use('/api/property', propertyRouter);
    const fullContactToken = auth.generateToken(CUSTOMER_ID, CUSTOMER_ID, FAMILY_ID, { contactKey: '9415550199' });
    const fallbackPrefRes = await callRoute(propApp, 'GET', '/api/property/preferences', { token: fullContactToken });
    expect(fallbackPrefRes.status).toBe(403);
    const stationMapRes = await callRoute(propApp, 'GET', '/api/property/station-map', { token: fullContactToken });
    expect(stationMapRes.status).toBe(403);

    // POST /api/requests rejects closed contact property scope (403) instead of failing open.
    tables.customer_properties = [
      { id: 'prop-old', customer_id: CUSTOMER_ID, active: false, is_primary: true, address_line1: '100 Palm Ave', city: 'Bradenton', state: 'FL', zip: '34202' },
    ];
    const reqApp = express();
    reqApp.use(express.json());
    reqApp.use('/api/requests', requestsRouter);
    const closedReqRes = await callRoute(reqApp, 'POST', '/api/requests', {
      token: fullContactToken,
      body: { category: 'pest_issue', subject: 'Ants in kitchen', description: 'Near sink' },
    });
    expect(closedReqRes.status).toBe(403);
  });

  it('enforces requireAdmin (403 for technician), gate dark (404), non-PII audit_log, and holder email on PUT /api/admin/customers/:id/contact-access', async () => {
    const jwt = require('jsonwebtoken');
    const adminCustomersRouter = require('../routes/admin-customers');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/customers', adminCustomersRouter);

    const TECH_ID = '44444444-4444-4444-8444-444444444444';
    resetDb({ service_preferences: { login_attested_phone_keys: [] } });
    tables.technicians = [
      { id: ADMIN_ID, name: 'Office Owner', role: 'admin', active: true, employment_status: 'active', auth_token_version: 1 },
      { id: TECH_ID, name: 'Field Tech', role: 'technician', active: true, employment_status: 'active', auth_token_version: 1 },
    ];

    const adminToken = jwt.sign({ technicianId: ADMIN_ID, role: 'admin', type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const techToken = jwt.sign({ technicianId: TECH_ID, role: 'technician', type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });

    // Technician is rejected 403 on BOTH GET and PUT.
    const techGet = await callRoute(app, 'GET', `/api/admin/customers/${CUSTOMER_ID}/contact-access`, { token: techToken });
    expect(techGet.status).toBe(403);
    const techPut = await callRoute(app, 'PUT', `/api/admin/customers/${CUSTOMER_ID}/contact-access`, {
      token: techToken,
      body: { phone: '+19415550199', accessLevel: 'full_access', verificationMethod: 'call_back', note: 'Called' },
    });
    expect(techPut.status).toBe(403);

    // Gate dark -> PUT answers 404.
    delete process.env.GATE_CONTACT_FULL_ACCESS;
    const darkPut = await callRoute(app, 'PUT', `/api/admin/customers/${CUSTOMER_ID}/contact-access`, {
      token: adminToken,
      body: { phone: '+19415550199', accessLevel: 'full_access', verificationMethod: 'call_back', note: 'Called' },
    });
    expect(darkPut.status).toBe(404);

    // Gate live -> admin grants full_access, writes non-PII audit_log + masked activity_log, emails holder.
    process.env.GATE_CONTACT_FULL_ACCESS = 'true';
    const livePut = await callRoute(app, 'PUT', `/api/admin/customers/${CUSTOMER_ID}/contact-access`, {
      token: adminToken,
      body: { phone: '+19415550199', accessLevel: 'full_access', verificationMethod: 'call_back', note: 'Verified with holder by phone' },
    });
    expect(livePut.status).toBe(200);
    expect(livePut.body.accessLevel).toBe('full_access');
    expect(tables.audit_log.length).toBe(1);
    expect(tables.audit_log[0].action).toBe('customer.contact_access_updated');
    expect(JSON.stringify(tables.audit_log[0].metadata)).not.toContain('9415550199');
    expect(JSON.stringify(tables.audit_log[0].metadata)).not.toContain('Taylor');
    expect(tables.audit_log[0].metadata.phone_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(tables.activity_log.length).toBe(1);
    expect(tables.activity_log[0].description).toContain('…0199');
    expect(tables.activity_log[0].description).not.toContain('9415550199');
    expect(EmailService.send).toHaveBeenCalledTimes(1);
  }, 15000);

  it('emails the holder once per real grant: a repeat full-access save sends no second email', async () => {
    const jwt = require('jsonwebtoken');
    const adminCustomersRouter = require('../routes/admin-customers');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/customers', adminCustomersRouter);
    resetDb({ service_preferences: { login_attested_phone_keys: [] } });
    tables.technicians = [
      { id: ADMIN_ID, name: 'Office Owner', role: 'admin', active: true, employment_status: 'active', auth_token_version: 1 },
    ];
    const token = jwt.sign({ technicianId: ADMIN_ID, role: 'admin', type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const save = (accessLevel) => callRoute(app, 'PUT', `/api/admin/customers/${CUSTOMER_ID}/contact-access`, {
      token,
      body: { phone: '+19415550199', accessLevel, verificationMethod: 'call_back', note: 'Verified with holder by phone' },
    });
    const settle = () => new Promise((resolve) => { setImmediate(resolve); });

    expect((await save('full_access')).status).toBe(200);
    await settle();
    expect(EmailService.send).toHaveBeenCalledTimes(1);

    // Saved again with nothing changed: the grant stands and no second email goes out.
    const again = await save('full_access');
    expect(again.status).toBe(200);
    expect(again.body.accessLevel).toBe('full_access');
    await settle();
    expect(EmailService.send).toHaveBeenCalledTimes(1);

    // Lowered to view only, then granted again: a real change emails the holder again.
    expect((await save('view_only')).status).toBe(200);
    expect((await save('full_access')).status).toBe(200);
    await settle();
    expect(EmailService.send).toHaveBeenCalledTimes(2);
  }, 15000);
});
