'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const db = require('../models/db');
const onsite = require('../services/onsite-contact');
const migration = require('../models/migrations/20261215153000_visit_onsite_contacts');

const VISIT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';
const CANARY_E164 = '+19415558391';
const CANARY_KEY = '9415558391';

function makeFakeConn(tables = {}) {
  const calls = [];
  const conn = jest.fn((table) => {
    const rows = Array.isArray(tables[table]) ? tables[table] : [];
    const state = { filters: [], whereIns: [], notNulls: [], rawBindings: [] };
    const matches = () => rows.filter((row) => {
      for (const f of state.filters) {
        for (const [k, v] of Object.entries(f)) {
          if (row[k] !== v) return false;
        }
      }
      for (const [k, vals] of state.whereIns) {
        if (!vals.includes(row[k])) return false;
      }
      for (const k of state.notNulls) {
        if (row[k] == null) return false;
      }
      if (table === 'messaging_suppression' && state.rawBindings.length) {
        const digits = String(row.phone || '').replace(/\D/g, '');
        if (!state.rawBindings.includes(digits)) return false;
      }
      if (table === 'customer_reminder_contacts' && state.rawBindings.length >= 2) {
        const [phoneKey, customerId] = state.rawBindings;
        if (row.phone_key !== phoneKey || row.customer_id !== customerId || !row.texts_stopped_at) return false;
      }
      return true;
    });
    const chain = {
      where(arg1, arg2) {
        if (typeof arg1 === 'object' && arg1 !== null) state.filters.push(arg1);
        else if (typeof arg1 === 'string') state.filters.push({ [arg1]: arg2 });
        return chain;
      },
      whereIn(col, vals) { state.whereIns.push([col, vals]); return chain; },
      whereNotNull(col) { state.notNulls.push(col); return chain; },
      whereNull(col) { state.filters.push({ [col]: null }); return chain; },
      whereRaw(_sql, bindings = []) { state.rawBindings.push(...bindings); return chain; },
      forShare() { return chain; },
      forUpdate() { return chain; },
      select() { calls.push({ table, op: 'select' }); return Promise.resolve(matches()); },
      first() { calls.push({ table, op: 'first' }); return Promise.resolve(matches()[0] || null); },
      del() { calls.push({ table, op: 'del', filters: state.filters }); return Promise.resolve(1); },
      insert(payload) {
        calls.push({ table, op: 'insert', payload });
        return {
          onConflict() {
            return {
              merge(mergePayload) { calls.push({ table, op: 'merge', mergePayload }); return Promise.resolve(); },
              ignore() { calls.push({ table, op: 'ignore' }); return Promise.resolve(); },
            };
          },
        };
      },
    };
    return chain;
  });
  conn.fn = { now: () => 'NOW()' };
  conn.raw = jest.fn(async (sql, bindings = []) => {
    calls.push({ table: 'raw', op: 'raw', sql, bindings });
    const stopped = Array.isArray(tables.customer_reminder_contacts) ? tables.customer_reminder_contacts : [];
    const matched = [];
    for (let i = 0; i < bindings.length; i += 2) {
      const customerId = bindings[i];
      const phoneKey = bindings[i + 1];
      if (stopped.some((r) => r.customer_id === customerId && r.phone_key === phoneKey && r.texts_stopped_at)) {
        matched.push({ customer_id: customerId, phone_key: phoneKey });
      }
    }
    return { rows: matched };
  });
  conn._calls = calls;
  return conn;
}

describe('onsite-contact service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('parseOnSiteContactInput', () => {
    test('omits when undefined and clears when null or all blank', () => {
      expect(onsite.parseOnSiteContactInput(undefined)).toEqual({ action: 'omit' });
      expect(onsite.parseOnSiteContactInput(null)).toEqual({ action: 'clear' });
      expect(onsite.parseOnSiteContactInput({ name: '  ', phone: '', role: '' })).toEqual({ action: 'clear' });
    });

    test('validates and normalizes valid on-site contact', () => {
      const res = onsite.parseOnSiteContactInput(
        { name: 'Chris Carter', phone: '(941) 555-8391', role: 'listing_agent' },
        { customerPhone: '+19415550001' },
      );
      expect(res).toEqual({
        action: 'set',
        contact: {
          name: 'Chris Carter',
          phone_e164: CANARY_E164,
          phone_key: CANARY_KEY,
          role: 'listing_agent',
        },
      });
    });

    test('rejects missing name, digits smuggled in name, Waves internal number, customer own phone, and invalid role', () => {
      expect(onsite.parseOnSiteContactInput({ name: '', phone: '9415558391' })).toMatchObject({ action: 'error', status: 422 });
      // Guard: prevents staff typing raw phone digits into name and leaking them on Tech Today
      expect(onsite.parseOnSiteContactInput({ name: 'Chris 941-555-8391', phone: '9415558391' })).toMatchObject({ action: 'error', status: 422 });
      expect(onsite.parseOnSiteContactInput({ name: 'Chris 5558391', phone: '9415558391' })).toMatchObject({ action: 'error', status: 422 });
      // Waves internal office number rejected
      expect(onsite.parseOnSiteContactInput({ name: 'Chris', phone: '+19412975749' })).toMatchObject({ action: 'error', status: 422 });
      // Matching paying customer phone rejected
      expect(onsite.parseOnSiteContactInput(
        { name: 'Chris', phone: '(941) 555-0001' },
        { customerPhone: '+19415550001' },
      )).toMatchObject({ action: 'error', status: 422 });
      // Guard: prevents staff typing access codes into name and leaking them on Tech Today
      expect(onsite.parseOnSiteContactInput({ name: 'Sam, lockbox 1234', phone: '9415558391' })).toMatchObject({ action: 'error', status: 422 });
      // International customer phone sharing last 10 digits does NOT collide with a US on-site number
      expect(onsite.parseOnSiteContactInput(
        { name: 'Chris', phone: '(941) 555-8391' },
        { customerPhone: '+449415558391' },
      )).toMatchObject({ action: 'set' });
      // Unknown role rejected (fixed allowlist)
      expect(onsite.parseOnSiteContactInput({ name: 'Chris', phone: '9415558391', role: 'neighbor_9415551234' })).toMatchObject({ action: 'error', status: 422 });
    });
  });

  describe('allowlisted projection & tech phone-leak canary', () => {
    test('allowAdminPhone only allows admin role and fails closed for technician or unknown roles', () => {
      expect(onsite.allowAdminPhone({ techRole: 'admin' })).toBe(true);
      expect(onsite.allowAdminPhone({ techRole: 'technician' })).toBe(false);
      expect(onsite.allowAdminPhone({ techRole: 'office_read' })).toBe(false);
      expect(onsite.allowAdminPhone({ techRole: '' })).toBe(false);
      expect(onsite.allowAdminPhone(null)).toBe(false);
    });

    test('canary phone digits NEVER appear in non-admin projection', async () => {
      const conn = makeFakeConn({
        visit_onsite_contacts: [{
          scheduled_service_id: VISIT_ID,
          name: 'Chris Carter',
          phone_e164: CANARY_E164,
          phone_key: CANARY_KEY,
          role: 'listing_agent',
        }],
      });
      const techMap = await onsite.loadOnSiteContactsByVisitIds(
        conn,
        [{ id: VISIT_ID, customer_id: CUSTOMER_ID }],
        { includePhone: onsite.allowAdminPhone({ techRole: 'technician' }) },
      );
      const projected = techMap.get(VISIT_ID);
      expect(projected).toEqual({
        name: 'Chris Carter',
        role: 'listing_agent',
        roleLabel: 'Listing agent',
      });
      const serialized = JSON.stringify(projected);
      expect(serialized).not.toContain('9415558391');
      expect(serialized).not.toContain('5558391');
      expect(serialized).not.toContain('8391');
      expect(serialized).not.toContain('phone');
    });

    test('admin projection includes formatted phone and unified opt-out flag', async () => {
      const conn = makeFakeConn({
        visit_onsite_contacts: [{
          scheduled_service_id: VISIT_ID,
          name: 'Chris Carter',
          phone_e164: CANARY_E164,
          phone_key: CANARY_KEY,
          role: 'listing_agent',
        }],
        messaging_suppression: [{ phone: CANARY_E164, active: true }],
      });
      const adminMap = await onsite.loadOnSiteContactsByVisitIds(
        conn,
        [{ id: VISIT_ID, customer_id: CUSTOMER_ID }],
        { includePhone: onsite.allowAdminPhone({ techRole: 'admin' }) },
      );
      expect(adminMap.get(VISIT_ID)).toEqual({
        name: 'Chris Carter',
        role: 'listing_agent',
        roleLabel: 'Listing agent',
        phone: CANARY_E164,
        formattedPhone: '(941) 555-8391',
        smsOptedOut: true,
      });
    });
  });

  describe('single opt-out authority matches badge and server refusal', () => {
    test('blocks on global messaging_suppression, customer-scoped recipient_optin decline, and reminder stop', async () => {
      const connSupp = makeFakeConn({ messaging_suppression: [{ phone: CANARY_E164, active: true }] });
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: CUSTOMER_ID, conn: connSupp })).toBe(true);

      const connDecline = makeFakeConn({
        recipient_optin: [{ customer_id: CUSTOMER_ID, phone_key: CANARY_KEY, status: 'declined' }],
      });
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: CUSTOMER_ID, conn: connDecline })).toBe(true);
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: OTHER_CUSTOMER_ID, conn: connDecline })).toBe(false);

      const connPref = makeFakeConn({
        service_contact_notification_prefs: [{ customer_id: CUSTOMER_ID, phone_key: CANARY_KEY, sms_enabled: false }],
      });
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: CUSTOMER_ID, conn: connPref })).toBe(true);
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: OTHER_CUSTOMER_ID, conn: connPref })).toBe(false);

      const connStopped = makeFakeConn({
        customer_reminder_contacts: [{ customer_id: CUSTOMER_ID, phone_key: CANARY_KEY, texts_stopped_at: new Date().toISOString() }],
      });
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: CUSTOMER_ID, conn: connStopped })).toBe(true);
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: OTHER_CUSTOMER_ID, conn: connStopped })).toBe(false);

      const connIntlSupp = makeFakeConn({ messaging_suppression: [{ phone: '+449415558391', active: true }] });
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: CUSTOMER_ID, conn: connIntlSupp })).toBe(false);

      const connClean = makeFakeConn({});
      expect(await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: CUSTOMER_ID, conn: connClean })).toBe(false);

      // Sender check defaults to strict=true (fails closed when suppression table is missing)
      const missingTableErr = Object.assign(new Error('relation "messaging_suppression" does not exist'), { code: '42P01' });
      const missingConn = jest.fn(() => ({
        where: () => ({ whereRaw: () => ({ select: () => Promise.reject(missingTableErr) }) }),
      }));
      await expect(onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: CUSTOMER_ID, conn: missingConn }))
        .rejects.toThrow(/code=42P01/);
    });
  });

  describe('resolveVisitContact', () => {
    test('rejects unknown target instead of silently resolving customer', async () => {
      const conn = makeFakeConn({});
      const resolved = await onsite.resolveVisitContact(conn, { scheduledServiceId: VISIT_ID, target: 'on_site' });
      expect(resolved).toMatchObject({ status: 400, code: 'INVALID_CONTACT_TARGET' });
    });
    test('resolves onsite contact with logCustomerId=null and customer=null', async () => {
      const conn = makeFakeConn({
        scheduled_services: [{ id: VISIT_ID, customer_id: CUSTOMER_ID, technician_id: null, status: 'pending', scheduled_date: '2026-12-20' }],
        visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, name: 'Chris Carter', phone_e164: CANARY_E164, phone_key: CANARY_KEY, role: 'listing_agent' }],
      });
      const resolved = await onsite.resolveVisitContact(conn, { scheduledServiceId: VISIT_ID, target: 'onsite' });
      expect(resolved).toMatchObject({
        target: 'onsite',
        phone: CANARY_E164,
        phoneKey: CANARY_KEY,
        name: 'Chris Carter',
        role: 'listing_agent',
        roleLabel: 'Listing agent',
        customer: null,
        logCustomerId: null,
        consentSubject: CANARY_E164,
      });
    });

    test('refuses stored on-site phone if buyer main phone later matches it', async () => {
      const conn = makeFakeConn({
        scheduled_services: [{ id: VISIT_ID, customer_id: CUSTOMER_ID, technician_id: null, status: 'pending', scheduled_date: '2026-12-20' }],
        customers: [{ id: CUSTOMER_ID, phone: CANARY_E164, deleted_at: null }],
        visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, name: 'Chris Carter', phone_e164: CANARY_E164, phone_key: CANARY_KEY, role: 'listing_agent' }],
      });
      const resolved = await onsite.resolveVisitContact(conn, { scheduledServiceId: VISIT_ID, target: 'onsite' });
      expect(resolved).toMatchObject({ status: 409, code: 'MATCHES_CUSTOMER_PHONE' });
    });

    test('refuses Waves internal phone stored on onsite row', async () => {
      const conn = makeFakeConn({
        scheduled_services: [{ id: VISIT_ID, customer_id: CUSTOMER_ID, technician_id: null, status: 'pending', scheduled_date: '2026-12-20' }],
        visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, name: 'Bad Row', phone_e164: '+19412975749', phone_key: '9412975749', role: 'other' }],
      });
      const resolved = await onsite.resolveVisitContact(conn, { scheduledServiceId: VISIT_ID, target: 'onsite' });
      expect(resolved).toMatchObject({ status: 409, code: 'INTERNAL_PHONE' });
    });
  });

  describe('DB error redaction (zero PII in propagated errors)', () => {
    test('strips bound contact name and phone from thrown DB errors while preserving pg error code', async () => {
      const piiErr = Object.assign(
        new Error(`insert into "visit_onsite_contacts" values ('${VISIT_ID}', 'Chris Carter', '${CANARY_E164}') - deadlock detected`),
        { code: '40P01' },
      );
      const failingTrx = jest.fn((table) => {
        if (table === 'scheduled_services') return { where: () => ({ first: () => Promise.resolve(null) }) };
        return { insert: () => ({ onConflict: () => ({ merge: () => Promise.reject(piiErr) }) }) };
      });
      failingTrx.fn = { now: () => 'NOW()' };
      const parsed = onsite.parseOnSiteContactInput({ name: 'Chris Carter', phone: CANARY_E164, role: 'listing_agent' });
      let caught = null;
      try {
        await onsite.saveOnSiteContactInTx(failingTrx, { scheduledServiceId: VISIT_ID, parsed });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect(caught.code).toBe('40P01');
      expect(caught.message).toContain('code=40P01');
      expect(caught.message).not.toContain('Chris Carter');
      expect(caught.message).not.toContain(CANARY_KEY);
      expect(caught.message).not.toContain('8391');

      const failingStrict = jest.fn(() => ({
        where: () => ({ whereRaw: () => ({ select: () => Promise.reject(piiErr) }) }),
      }));
      let strictErr = null;
      try {
        await onsite.isOnSiteSmsBlocked({ phoneE164: CANARY_E164, customerId: CUSTOMER_ID, conn: failingStrict, strict: true });
      } catch (err) {
        strictErr = err;
      }
      expect(strictErr?.code).toBe('40P01');
      expect(strictErr?.message).not.toContain(CANARY_KEY);
      expect(strictErr?.message).not.toContain('Chris Carter');
    });
  });

  describe('migration 20261215153000_visit_onsite_contacts', () => {
    test('creates visit_onsite_contacts table with cascade FK and phone_key index and drops cleanly on down', async () => {
      const cols = [];
      const indexes = [];
      let createdName = null;
      let droppedName = null;
      const fakeKnex = {
        fn: { now: () => 'NOW()' },
        schema: {
          hasTable: jest.fn(async () => false),
          createTable: jest.fn(async (name, cb) => {
            createdName = name;
            const colBuilder = () => {
              const b = {
                primary: () => b,
                notNullable: () => b,
                references: () => b,
                inTable: () => b,
                onDelete: () => b,
                defaultTo: () => b,
              };
              return b;
            };
            cb({
              uuid: (c) => { cols.push(c); return colBuilder(); },
              string: (c) => { cols.push(c); return colBuilder(); },
              timestamp: (c) => { cols.push(c); return colBuilder(); },
              index: (fields, idxName) => indexes.push({ fields, idxName }),
            });
          }),
          dropTableIfExists: jest.fn(async (name) => { droppedName = name; }),
        },
      };

      await migration.up(fakeKnex);
      expect(createdName).toBe('visit_onsite_contacts');
      expect(cols).toEqual([
        'scheduled_service_id', 'name', 'phone_e164', 'phone_key', 'role', 'updated_by', 'created_at', 'updated_at',
      ]);
      expect(indexes).toEqual([{ fields: ['phone_key'], idxName: 'idx_visit_onsite_contacts_phone_key' }]);

      await migration.down(fakeKnex);
      expect(droppedName).toBe('visit_onsite_contacts');
    });
  });

  describe('saveOnSiteContactInTx', () => {
    test('omits without DB write, clears with DELETE, sets with upsert', async () => {
      const trx = makeFakeConn({});
      expect(await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: VISIT_ID, parsed: { action: 'omit' } }))
        .toEqual({ changed: false, action: 'omit' });
      expect(trx._calls).toHaveLength(0);

      expect(await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: VISIT_ID, parsed: { action: 'clear' } }))
        .toEqual({ changed: true, action: 'clear' });
      expect(trx._calls[0]).toMatchObject({ table: 'visit_onsite_contacts', op: 'del' });

      const parsed = onsite.parseOnSiteContactInput({ name: 'Chris Carter', phone: '9415558391', role: 'tenant' });
      expect(await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: VISIT_ID, parsed, updatedBy: 'admin-1' }))
        .toEqual({ changed: true, action: 'set' });
      expect(trx._calls.some((c) => c.op === 'insert' && c.payload.phone_e164 === CANARY_E164)).toBe(true);
      expect(trx._calls.some((c) => c.op === 'merge' && c.mergePayload.name === 'Chris Carter')).toBe(true);

      // Re-validates against the live locked customer phone inside the transaction
      const matchingTrx = makeFakeConn({
        scheduled_services: [{ id: VISIT_ID, customer_id: CUSTOMER_ID }],
        customers: [{ id: CUSTOMER_ID, phone: CANARY_E164, deleted_at: null }],
      });
      await expect(onsite.saveOnSiteContactInTx(matchingTrx, { scheduledServiceId: VISIT_ID, parsed }))
        .rejects.toMatchObject({ status: 422, code: 'INVALID_ONSITE_CONTACT', isOperational: true });
    });
  });

  test('unused db mock sanity', () => {
    expect(db).toBeDefined();
  });
});
