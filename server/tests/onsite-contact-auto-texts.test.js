/**
 * PR 2 — GATE_ONSITE_CONTACT_AUTO_TEXTS guard suite.
 *
 * Pins:
 *  - Gate OFF (dark default): autoText=true rejected (409 ONSITE_AUTO_TEXTS_GATE_OFF),
 *    vr_ tracker pre-parser returns 404, admin_onsite_contact rows never send,
 *    and clear/untick STILL revokes existing admin_onsite_contact rows even when gate is OFF.
 *  - 4-way gate matrix (GATE_CALL_GIVEN_VISIT_TEXTS x GATE_ONSITE_CONTACT_AUTO_TEXTS):
 *    OFF/OFF, ON/OFF, OFF/ON (materializeForVisit never runs), ON/ON.
 *  - Stale-phone send-time guard skips & deletes mismatched admin_onsite_contact rows;
 *    tracker link read stays strictly read-only and returns null.
 *  - Consent blocks: pending + declined recipient_optin, messaging_suppression,
 *    service_contact_notification_prefs sms_enabled=false, disclaimed hold.
 *  - Pre-claiming already-passed reminder stages on Edit (zero immediate texts) vs Create.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/contact-notification-prefs', () => ({
  contactAllows: jest.fn(() => true),
  getContactPrefRow: jest.fn(async () => null),
}));
jest.mock('../services/disclaimed-number-holds', () => ({
  disclaimedNumberHeld: jest.fn(async () => false),
  disclaimedNumberHeldForVisit: jest.fn(async () => false),
}));
jest.mock('../services/messaging/auto-text-holds', () => ({
  callVetoesForNumber: jest.fn(async () => ({ doNotContact: false, smsDeclined: false })),
}));

const featureGates = require('../config/feature-gates');
const onsite = require('../services/onsite-contact');
const cvr = require('../services/call-visit-recipient');
const { trackPublicPreparser } = require('../middleware/track-public-preparser');
const { disclaimedNumberHeld } = require('../services/disclaimed-number-holds');
const { contactAllows } = require('../services/contact-notification-prefs');

const VISIT_ID = '11111111-1111-4111-8111-111111111111';
const CUST_ID = '22222222-2222-4222-8222-222222222222';
const ONSITE_E164 = '+19415558391';
const ONSITE_KEY = '9415558391';
const CALL_E164 = '+19415558399';
const CALL_KEY = '9415558399';
const BUYER_E164 = '+19415550100';
const VR_TOKEN = `vr_${'a'.repeat(48)}`;

function makeFakeConn(state = {}) {
  const ops = [];
  const conn = jest.fn((table) => {
    const t = String(table).split(/\s+as\s+/i)[0];
    const rows = state[table] ?? state[t] ?? [];
    const chain = { _where: [], _whereNot: [] };
    chain.where = jest.fn((...args) => { chain._where.push(args); return chain; });
    chain.whereNot = jest.fn((...args) => { chain._whereNot.push(args); return chain; });
    chain.whereNull = jest.fn(() => chain);
    chain.whereNotNull = jest.fn(() => chain);
    chain.whereIn = jest.fn((col, vals) => { chain._whereIn = [col, vals]; return chain; });
    chain.whereRaw = jest.fn(() => chain);
    chain.forShare = jest.fn(() => chain);
    chain.forUpdate = jest.fn(() => chain);
    chain.orderBy = jest.fn(() => chain);
    chain.onConflict = jest.fn(() => ({
      merge: jest.fn(async (data) => { ops.push({ op: 'upsert', table: t, data }); return [1]; }),
    }));
    chain.first = jest.fn(async () => {
      if (typeof rows === 'function') return rows(chain);
      return Array.isArray(rows) ? rows[0] : rows;
    });
    chain.select = jest.fn(async () => (Array.isArray(rows) ? rows : (rows ? [rows] : [])));
    chain.insert = jest.fn((data) => {
      ops.push({ op: 'insert', table: t, data });
      const p = Promise.resolve([1]);
      p.onConflict = () => ({ merge: async () => { ops.push({ op: 'merge', table: t, data }); return [1]; } });
      return p;
    });
    chain.update = jest.fn(async (data) => { ops.push({ op: 'update', table: t, data }); return 1; });
    chain.del = jest.fn(async () => {
      ops.push({ op: 'del', table: t, where: chain._where, whereNot: chain._whereNot });
      return typeof state._delCount === 'number' ? state._delCount : 1;
    });
    chain.then = (resolve, reject) => Promise.resolve(Array.isArray(rows) ? rows : (rows ? [rows] : [])).then(resolve, reject);
    return chain;
  });
  conn.raw = jest.fn(async () => ({ rows: [] }));
  conn.fn = { now: () => 'NOW()' };
  conn.transaction = jest.fn(async (fn) => fn(conn));
  conn.ops = ops;
  return conn;
}

const savedEnv = {};
beforeEach(() => {
  jest.clearAllMocks();
  savedEnv.callGiven = process.env.GATE_CALL_GIVEN_VISIT_TEXTS;
  savedEnv.onsiteAuto = process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS;
  delete process.env.GATE_CALL_GIVEN_VISIT_TEXTS;
  delete process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS;
  disclaimedNumberHeld.mockResolvedValue(false);
  contactAllows.mockReturnValue(true);
});
afterEach(() => {
  if (savedEnv.callGiven === undefined) delete process.env.GATE_CALL_GIVEN_VISIT_TEXTS;
  else process.env.GATE_CALL_GIVEN_VISIT_TEXTS = savedEnv.callGiven;
  if (savedEnv.onsiteAuto === undefined) delete process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS;
  else process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = savedEnv.onsiteAuto;
});

describe('GATE_ONSITE_CONTACT_AUTO_TEXTS — dark default & revocation', () => {
  test('gate defaults OFF and parseOnSiteContactInput rejects autoText=true with 409', () => {
    expect(featureGates.onsiteContactAutoTextsLive()).toBe(false);
    const parsed = onsite.parseOnSiteContactInput(
      { name: 'Sarah Agent', phone: '(941) 555-8391', role: 'listing_agent', autoText: true },
      { customerPhone: BUYER_E164 },
    );
    expect(parsed).toMatchObject({ action: 'error', status: 409, code: 'ONSITE_AUTO_TEXTS_GATE_OFF' });
  });

  test('clear or untick ALWAYS revokes existing admin_onsite_contact rows even while gate is OFF', async () => {
    const trx = makeFakeConn({
      scheduled_services: [{ id: VISIT_ID, customer_id: CUST_ID, scheduled_date: '2026-12-20', window_start: '09:00', status: 'confirmed' }],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
    });
    await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: VISIT_ID, parsed: { action: 'clear' } });
    expect(trx.ops).toContainEqual(expect.objectContaining({
      op: 'del',
      table: 'visit_text_recipients',
      where: [[{ scheduled_service_id: VISIT_ID, source: 'admin_onsite_contact' }]],
    }));

    const trx2 = makeFakeConn({
      scheduled_services: [{ id: VISIT_ID, customer_id: CUST_ID, scheduled_date: '2026-12-20', window_start: '09:00', status: 'confirmed' }],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
    });
    const parsed = onsite.parseOnSiteContactInput(
      { name: 'Sarah Agent', phone: '(941) 555-8391', role: 'listing_agent', autoText: false },
      { customerPhone: BUYER_E164 },
    );
    await onsite.saveOnSiteContactInTx(trx2, { scheduledServiceId: VISIT_ID, parsed, mode: 'edit' });
    expect(trx2.ops).toContainEqual(expect.objectContaining({
      op: 'del',
      table: 'visit_text_recipients',
      where: [[{ scheduled_service_id: VISIT_ID, source: 'admin_onsite_contact' }]],
    }));
  });

  test('saveOnSiteContactInTx writes admin_onsite_contact row with pre-claimed stages on Edit (and leaves confirmation open on Create)', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const parsed = onsite.parseOnSiteContactInput(
      { name: 'Sarah Agent', phone: '(941) 555-8391', role: 'listing_agent', autoText: true },
      { customerPhone: BUYER_E164 },
    );
    expect(parsed.action).toBe('set');

    const editTrx = makeFakeConn({
      scheduled_services: [{ id: VISIT_ID, customer_id: CUST_ID, scheduled_date: '2026-12-20', window_start: '09:00', status: 'confirmed', en_route_at: null }],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      appointment_reminders: [{ confirmation_sent: true, reminder_72h_sent: true, reminder_24h_sent: false }],
      visit_text_recipients: [],
    });
    await onsite.saveOnSiteContactInTx(editTrx, { scheduledServiceId: VISIT_ID, parsed, mode: 'edit' });
    const editInsert = editTrx.ops.find((o) => o.op === 'insert' && o.table === 'visit_text_recipients');
    expect(editInsert.data).toMatchObject({
      scheduled_service_id: VISIT_ID,
      customer_id: CUST_ID,
      phone_key: ONSITE_KEY,
      phone_e164: ONSITE_E164,
      source: 'admin_onsite_contact',
      consent_version: 'third-party-provided-admin-entered',
      call_log_id: null,
    });
    const editDeliveries = JSON.parse(editInsert.data.deliveries);
    expect(editDeliveries['confirmation:2026-12-20T09:00']).toBe('preclaimed_past_stage');
    expect(editDeliveries['reminder_72h:2026-12-20T09:00']).toBe('preclaimed_past_stage');
    expect(editDeliveries['reminder_24h:2026-12-20T09:00']).toBeUndefined();
    // Never writes customer_reminder_contacts or recipient_optin
    expect(editTrx.ops.some((o) => o.table === 'customer_reminder_contacts' || o.table === 'recipient_optin')).toBe(false);

    const createTrx = makeFakeConn({
      scheduled_services: [{ id: VISIT_ID, customer_id: CUST_ID, scheduled_date: '2026-12-20', window_start: '09:00', status: 'pending', en_route_at: null }],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      appointment_reminders: [],
      visit_text_recipients: [],
    });
    await onsite.saveOnSiteContactInTx(createTrx, { scheduledServiceId: VISIT_ID, parsed, mode: 'create' });
    const createInsert = createTrx.ops.find((o) => o.op === 'insert' && o.table === 'visit_text_recipients');
    expect(JSON.parse(createInsert.data.deliveries)).toEqual({});
  });

  test('blocks pending recipient_optin or disclaimed number on save with 409 ONSITE_SMS_OPTED_OUT', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const parsed = onsite.parseOnSiteContactInput(
      { name: 'Sarah Agent', phone: '(941) 555-8391', role: 'listing_agent', autoText: true },
      { customerPhone: BUYER_E164 },
    );
    const pendingTrx = makeFakeConn({
      scheduled_services: [{ id: VISIT_ID, customer_id: CUST_ID, scheduled_date: '2026-12-20', window_start: '09:00', status: 'confirmed' }],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      recipient_optin: (chain) => (chain._where.some((w) => w[0]?.status === 'pending') ? { status: 'pending' } : null),
    });
    await expect(onsite.saveOnSiteContactInTx(pendingTrx, { scheduledServiceId: VISIT_ID, parsed, mode: 'edit' }))
      .rejects.toMatchObject({ status: 409, code: 'ONSITE_SMS_OPTED_OUT' });

    disclaimedNumberHeld.mockResolvedValueOnce(true);
    const heldTrx = makeFakeConn({
      scheduled_services: [{ id: VISIT_ID, customer_id: CUST_ID, scheduled_date: '2026-12-20', window_start: '09:00', status: 'confirmed' }],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
    });
    await expect(onsite.saveOnSiteContactInTx(heldTrx, { scheduledServiceId: VISIT_ID, parsed, mode: 'edit' }))
      .rejects.toMatchObject({ status: 409, code: 'ONSITE_SMS_OPTED_OUT' });
  });
});

describe('4-way gate matrix & stale-phone guard in call-visit-recipient + track-public-preparser', () => {
  const visitRow = { id: VISIT_ID, status: 'confirmed', scheduled_date: '2026-12-20', window_start: '09:00', customer_id: CUST_ID, service_type: 'Rodent Inspection' };
  const adminRow = { id: 'r-admin', scheduled_service_id: VISIT_ID, customer_id: CUST_ID, phone_key: ONSITE_KEY, phone_e164: ONSITE_E164, first_name: 'Sarah', last_name: 'Agent', role: 'listing_agent', source: 'admin_onsite_contact' };
  const callRow = { id: 'r-call', scheduled_service_id: VISIT_ID, customer_id: CUST_ID, phone_key: CALL_KEY, phone_e164: CALL_E164, first_name: 'Bob', last_name: 'Spouse', role: 'spouse', source: 'call_caller_provided' };

  test.each([
    ['OFF / OFF', false, false, []],
    ['ON / OFF', true, false, ['r-call']],
    ['OFF / ON', false, true, ['r-admin']],
    ['ON / ON', true, true, ['r-admin', 'r-call']],
  ])('gate matrix %s returns exact eligible row ids', async (_label, callOn, onsiteOn, expectedIds) => {
    if (callOn) process.env.GATE_CALL_GIVEN_VISIT_TEXTS = 'true';
    if (onsiteOn) process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const conn = makeFakeConn({
      scheduled_services: [visitRow],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      visit_text_recipients: [adminRow, callRow],
      visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, phone_key: ONSITE_KEY }],
    });
    const contacts = await cvr.contactsForVisit(VISIT_ID, 'reminder_24h', { conn, enforceRowGate: true });
    expect(contacts.map((c) => c.visitRecipientId)).toEqual(expectedIds);
  });

  test('OFF / ON skips materializeForVisit (never reads customer_reminder_contacts for materialization)', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const conn = makeFakeConn({
      scheduled_services: [visitRow],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      visit_text_recipients: [],
    });
    await cvr.notifyVisitRecipients({ scheduledServiceId: VISIT_ID, kind: 'reminder_24h', customerId: CUST_ID, conn });
    expect(conn.transaction).not.toHaveBeenCalled();
  });

  test('adminOnSiteOnly=true (buyer 0 SMS contacts) sends ONLY admin_onsite_contact rows even when both gates are ON', async () => {
    process.env.GATE_CALL_GIVEN_VISIT_TEXTS = 'true';
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const conn = makeFakeConn({
      scheduled_services: [visitRow],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      visit_text_recipients: [adminRow, callRow],
      visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, phone_key: ONSITE_KEY }],
    });
    const contacts = await cvr.contactsForVisit(VISIT_ID, 'reminder_24h', { conn, adminOnSiteOnly: true });
    expect(contacts.map((c) => c.visitRecipientId)).toEqual(['r-admin']);
  });

  test('send-time stale-phone guard skips and deletes mismatched admin_onsite_contact row; readOnly skips without deleting', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const conn = makeFakeConn({
      scheduled_services: [visitRow],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      visit_text_recipients: [adminRow],
      visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, phone_key: '9415550000' }],
    });
    const contacts = await cvr.contactsForVisit(VISIT_ID, 'reminder_24h', { conn, enforceRowGate: true });
    expect(contacts).toEqual([]);
    expect(conn.ops).toContainEqual(expect.objectContaining({
      op: 'del', table: 'visit_text_recipients', where: [[{ id: 'r-admin', source: 'admin_onsite_contact' }]],
    }));

    const readOnlyConn = makeFakeConn({
      scheduled_services: [visitRow],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      visit_text_recipients: [adminRow],
      visit_onsite_contacts: [],
    });
    expect(await cvr.contactsForVisit(VISIT_ID, 'en_route', { conn: readOnlyConn, readOnly: true })).toEqual([]);
    expect(readOnlyConn.ops.filter((o) => o.op === 'del')).toEqual([]);
  });

  test('declinedByRecipient blocks pending recipient_optin for admin_onsite_contact', async () => {
    const conn = makeFakeConn({
      recipient_optin: [{ status: 'pending' }],
    });
    const blocked = await cvr.declinedByRecipient({
      customerId: CUST_ID, phoneKey: ONSITE_KEY, phoneE164: ONSITE_E164,
      purpose: 'appointment_reminder_24h', source: 'admin_onsite_contact', conn,
    });
    expect(blocked).toBe(true);
  });

  test('track-public-preparser admits vr_ token when GATE_ONSITE_CONTACT_AUTO_TEXTS is ON and 404s when both gates are OFF', () => {
    const runPreparser = () => {
      const req = { path: `/${VR_TOKEN}`, method: 'GET', headers: {} };
      const res = { statusCode: 200, set: jest.fn(), status: jest.fn(function st(c) { this.statusCode = c; return this; }), json: jest.fn() };
      const next = jest.fn();
      trackPublicPreparser(req, res, next);
      return { res, next };
    };
    const off = runPreparser();
    expect(off.res.statusCode).toBe(404);
    expect(off.next).not.toHaveBeenCalled();

    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const on = runPreparser();
    expect(on.next).toHaveBeenCalledTimes(1);
  });

  test('refuses to overwrite or delete an existing call-based recipient row (409 ONSITE_CALL_RECIPIENT_CONFLICT)', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const trx = makeFakeConn({
      scheduled_services: [visitRow],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      visit_text_recipients: [{
        id: 'r-call-keep', scheduled_service_id: VISIT_ID, customer_id: CUST_ID,
        phone_key: ONSITE_KEY, source: 'call_recording_extraction', deliveries: {},
      }],
    });
    const parsed = onsite.parseOnSiteContactInput(
      { name: 'Sarah Agent', phone: ONSITE_E164, role: 'listing_agent', autoText: true },
      { customerPhone: BUYER_E164 },
    );
    await expect(onsite.saveOnSiteContactInTx(trx, {
      scheduledServiceId: VISIT_ID, parsed, updatedBy: 'admin-1', mode: 'edit',
    })).rejects.toMatchObject({ status: 409, code: 'ONSITE_CALL_RECIPIENT_CONFLICT' });
    const deletedCallRow = trx.ops.find((o) => o.op === 'del' && o.table === 'visit_text_recipients'
      && JSON.stringify(o.where).includes('r-call-keep'));
    expect(deletedCallRow).toBeUndefined();
  });

  test('loadOnSiteContactsByVisitIds does not show autoText=true when recipient customer_id differs from reassigned visit customer', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const conn = makeFakeConn({
      visit_onsite_contacts: [{
        scheduled_service_id: VISIT_ID, name: 'Sarah Agent', phone_e164: ONSITE_E164, phone_key: ONSITE_KEY, role: 'listing_agent',
      }],
      visit_text_recipients: [{
        scheduled_service_id: VISIT_ID, customer_id: 'old-customer-id', phone_key: ONSITE_KEY, source: 'admin_onsite_contact',
      }],
    });
    const byId = await onsite.loadOnSiteContactsByVisitIds(conn, [{ id: VISIT_ID, customer_id: CUST_ID }], { includePhone: true });
    expect(byId.get(VISIT_ID).autoText).toBe(false);
  });

  test('adminOnSiteOnly dispatch enforces expected customerId even when materializeForVisit is skipped', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const conn = makeFakeConn({
      scheduled_services: [{ ...visitRow, customer_id: 'new-customer-id' }],
      customers: [{ id: 'new-customer-id', phone: BUYER_E164 }],
      visit_text_recipients: [{ ...adminRow, customer_id: 'new-customer-id' }],
      visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, phone_key: ONSITE_KEY }],
    });
    const sentCalls = [];
    const scm = require('../services/messaging/send-customer-message');
    const spy = jest.spyOn(scm, 'sendCustomerMessage').mockImplementation(async (args) => {
      sentCalls.push(args);
      return { sent: true, providerMessageId: `SM${'a'.repeat(32)}` };
    });
    try {
      await cvr.notifyVisitRecipients({
        scheduledServiceId: VISIT_ID, kind: 'reminder_24h', customerId: CUST_ID, adminOnSiteOnly: true, conn,
      });
      expect(sentCalls).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('consent validator allows admin_onsite_contact appointment SMS when buyer sms_enabled=false and fails closed if suppression unloaded', async () => {
    const { checkConsentForPurpose } = require('../services/messaging/validators/consent');
    const { resolvePolicy } = require('../services/messaging/policy');
    const policy = resolvePolicy('customer', 'appointment_reminder_24h', 'sms');
    const input = {
      channel: 'sms',
      audience: 'customer',
      purpose: 'appointment_reminder_24h',
      customerId: CUST_ID,
      to: ONSITE_E164,
      metadata: { appointment_contact_role: 'visit_text_recipient', visit_recipient_source: 'admin_onsite_contact' },
    };
    const buyerOptedOutState = {
      customer: { id: CUST_ID, phone: BUYER_E164 },
      prefs: { sms_enabled: false, service_reminder_24h: false, appointment_confirmation: false, tech_en_route: false },
      suppressionLoaded: true,
    };
    expect(await checkConsentForPurpose(input, policy, buyerOptedOutState)).toEqual({ ok: true });
    expect(await checkConsentForPurpose(input, policy, { ...buyerOptedOutState, suppressionLoaded: false })).toMatchObject({
      ok: false, code: 'CONSENT_LOOKUP_FAILED', retryable: true,
    });
  });

  test('explicit autoTextOnSiteContact:false without onSiteContact revokes recipient row and closes vr_ tracker while keeping visit_onsite_contacts', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const parsed = onsite.parseOnSiteContactInput(undefined, { customerPhone: BUYER_E164, autoTextOnSiteContact: false });
    expect(parsed).toEqual({ action: 'revoke_auto_text' });
    const trx = makeFakeConn({
      scheduled_services: [visitRow],
      visit_text_recipients: [adminRow],
    });
    const res = await onsite.saveOnSiteContactInTx(trx, { scheduledServiceId: VISIT_ID, parsed, updatedBy: 'admin-1', mode: 'edit' });
    expect(res).toEqual({ changed: true, action: 'revoke_auto_text' });
    expect(trx.ops).toContainEqual(expect.objectContaining({
      op: 'del', table: 'visit_text_recipients', where: [[{ scheduled_service_id: VISIT_ID, source: 'admin_onsite_contact' }]],
    }));
    expect(trx.ops.find((o) => o.op === 'del' && o.table === 'visit_onsite_contacts')).toBeUndefined();

    // Once revoked, visitForTrackToken returns null for that vr_ token
    const afterRevokeConn = makeFakeConn({
      scheduled_services: [visitRow],
      visit_text_recipients: [],
      visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, phone_key: ONSITE_KEY }],
    });
    expect(await cvr.visitForTrackToken(VR_TOKEN, { conn: afterRevokeConn })).toBeNull();
  });

  test('kindForNotice accepts 72h and 24h (matching appointment-reminders buyer-skip dispatch)', () => {
    expect(cvr.kindForNotice('confirmation')).toBe('confirmation');
    expect(cvr.kindForNotice('72h')).toBe('reminder_72h');
    expect(cvr.kindForNotice('24h')).toBe('reminder_24h');
  });

  test('explicit autoTextOnSiteContact:false overrides stale nested autoText:true on edit', () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const parsed = onsite.parseOnSiteContactInput(
      { name: 'Sarah Agent', phone: ONSITE_E164, role: 'listing_agent', autoText: true },
      { customerPhone: BUYER_E164, autoTextOnSiteContact: false },
    );
    expect(parsed).toMatchObject({ action: 'set', contact: { name: 'Sarah Agent', phone_e164: ONSITE_E164 } });
    expect(parsed.contact.auto_text).toBeUndefined();
  });

  test('pre-opening QUIET_HOURS_HOLD queues admin_onsite_contact 24h reminder for same-day 8 AM open while evening hold does not', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const scm = require('../services/messaging/send-customer-message');
    const makeConn = () => makeFakeConn({
      scheduled_services: [{ ...visitRow, scheduled_date: '2026-12-20', window_start: '09:00' }],
      customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      visit_text_recipients: [adminRow],
      visit_onsite_contacts: [{ scheduled_service_id: VISIT_ID, phone_key: ONSITE_KEY }],
    });
    // 1) Pre-opening hold: nextAllowedAt is Dec 19 08:00 ET (< Dec 20 visit date) -> queued in sms_log!
    const preOpenConn = makeConn();
    const spy1 = jest.spyOn(scm, 'sendCustomerMessage').mockResolvedValueOnce({
      sent: false, code: 'QUIET_HOURS_HOLD', deferred: true, nextAllowedAt: '2026-12-19T13:00:00.000Z',
    });
    try {
      await cvr.notifyVisitRecipients({ scheduledServiceId: VISIT_ID, kind: 'reminder_24h', customerId: CUST_ID, adminOnSiteOnly: true, conn: preOpenConn });
    } finally {
      spy1.mockRestore();
    }
    expect(preOpenConn.ops).toContainEqual(expect.objectContaining({ op: 'insert', table: 'sms_log' }));

    // 2) Evening hold: nextAllowedAt is Dec 20 08:00 ET (== Dec 20 visit date) -> NOT queued!
    const eveConn = makeConn();
    const spy2 = jest.spyOn(scm, 'sendCustomerMessage').mockResolvedValueOnce({
      sent: false, code: 'QUIET_HOURS_HOLD', deferred: true, nextAllowedAt: '2026-12-20T13:00:00.000Z',
    });
    try {
      await cvr.notifyVisitRecipients({ scheduledServiceId: VISIT_ID, kind: 'reminder_24h', customerId: CUST_ID, adminOnSiteOnly: true, conn: eveConn });
    } finally {
      spy2.mockRestore();
    }
    expect(eveConn.ops.find((o) => o.op === 'insert' && o.table === 'sms_log')).toBeUndefined();
  });

  test('grouped sibling fan-out: unsent primary call-given row never suppresses sibling admin_onsite_contact; covered phone deduplicates; en_route fans out', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    const scm = require('../services/messaging/send-customer-message');
    const SIB_ID = '33333333-3333-4333-8333-333333333333';
    const GRP_ID = '44444444-4444-4444-8444-444444444444';
    const todayEt = require('../utils/datetime-et').etDateString(new Date());
    const makeGroupedConn = (recipients, onsiteRows, customSvcs) => {
      const liveEnRoute = {
        scheduled_date: todayEt, window_start: '09:00', status: 'en_route', track_state: 'en_route',
        en_route_at: new Date(), track_token_expires_at: new Date(Date.now() + 3600000),
      };
      const svcs = customSvcs || [
        { ...visitRow, ...liveEnRoute, id: VISIT_ID, visit_id: GRP_ID },
        { ...visitRow, ...liveEnRoute, id: SIB_ID, visit_id: GRP_ID },
      ];
      const match = (rows, wh, whNot) => rows.filter((row) => wh.every((a) => {
        if (a.length === 1 && typeof a[0] === 'object') return Object.entries(a[0]).every(([k, v]) => row[k] === v);
        return a.length === 2 ? row[a[0]] === a[1] : true;
      }) && whNot.every((a) => (a.length === 1 && typeof a[0] === 'object' ? Object.entries(a[0]).every(([k, v]) => row[k] !== v) : true)));
      const data = {
        scheduled_services: svcs, visit_text_recipients: recipients, visit_onsite_contacts: onsiteRows,
        customers: [{ id: CUST_ID, phone: BUYER_E164 }],
      };
      const conn = jest.fn((table) => {
        const t = String(table).split(/\s+as\s+/i)[0];
        const rows = data[t] || [];
        const wh = [];
        const whNot = [];
        const c = {
          _wh: wh,
          where: jest.fn((...a) => { wh.push(a); return c; }),
          whereNot: jest.fn((...a) => { whNot.push(a); return c; }),
          whereNull: jest.fn(() => c), whereNotNull: jest.fn(() => c),
          whereIn: jest.fn(() => c), whereRaw: jest.fn(() => c), whereExists: jest.fn(() => c),
          orderBy: jest.fn(() => c), forUpdate: jest.fn(() => c), forShare: jest.fn(() => c),
          first: jest.fn(async () => match(rows, wh, whNot)[0]),
          pluck: jest.fn(async (col) => match(rows, wh, whNot).map((r) => r[col])),
          select: jest.fn(async () => match(rows, wh, whNot)),
          update: jest.fn(() => {
            const p = Promise.resolve(1);
            p.returning = jest.fn(async () => match(rows, wh, whNot));
            return p;
          }),
          del: jest.fn(async () => 1),
          then: (res, rej) => Promise.resolve(match(rows, wh, whNot)).then(res, rej),
        };
        return c;
      });
      conn.raw = jest.fn(async () => ({ rows: [] }));
      conn.transaction = jest.fn(async (fn) => fn(conn));
      return conn;
    };

    // 1) Primary has call_caller_provided row for ONSITE_E164 (skipped because GATE_CALL_GIVEN_VISIT_TEXTS is OFF);
    //    sibling has admin_onsite_contact for the SAME phone -> sibling MUST still send.
    const spy = jest.spyOn(scm, 'sendCustomerMessage').mockResolvedValue({ sent: true, deliveryOutcome: 'accepted' });
    try {
      const conn1 = makeGroupedConn(
        [
          { ...callRow, id: 'rec-call-same', scheduled_service_id: VISIT_ID, phone_key: ONSITE_KEY, phone_e164: ONSITE_E164 },
          { ...adminRow, id: 'rec-sib-admin', scheduled_service_id: SIB_ID, phone_key: ONSITE_KEY, phone_e164: ONSITE_E164 },
        ],
        [{ scheduled_service_id: SIB_ID, phone_key: ONSITE_KEY }],
      );
      const covered1 = new Set();
      await cvr.notifyVisitRecipients({ scheduledServiceId: VISIT_ID, kind: 'reminder_24h', customerId: CUST_ID, coveredPhones: covered1, conn: conn1 });
      expect(covered1.has(ONSITE_E164)).toBe(false);
      await cvr.notifyGroupedSiblingAdminOnSite({ scheduledServiceId: VISIT_ID, kind: 'reminder_24h', customerId: CUST_ID, coveredPhones: covered1, conn: conn1 });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ to: ONSITE_E164, appointmentId: SIB_ID, purpose: 'appointment_reminder_24h' }));
      expect(covered1.has(ONSITE_E164)).toBe(true);

      // 2) Already-claimed primary (sendOnce returns already_sent) STILL marks phone covered so sibling does not double-text.
      spy.mockClear();
      const connAlready = makeGroupedConn(
        [
          { ...adminRow, id: 'rec-prim-already', scheduled_service_id: VISIT_ID },
          { ...adminRow, id: 'rec-sib-dup', scheduled_service_id: SIB_ID },
        ],
        [
          { scheduled_service_id: VISIT_ID, phone_key: ONSITE_KEY },
          { scheduled_service_id: SIB_ID, phone_key: ONSITE_KEY },
        ],
      );
      const origConnAlready = connAlready;
      const wrappedConnAlready = jest.fn((table) => {
        const c = origConnAlready(table);
        if (String(table).startsWith('visit_text_recipients')) {
          c.update = jest.fn(() => {
            const matched = c._wh.some((a) => a[0] && a[0].id === 'rec-prim-already');
            const p = Promise.resolve(matched ? 0 : 1);
            p.returning = jest.fn(async () => []);
            return p;
          });
        }
        return c;
      });
      wrappedConnAlready.raw = origConnAlready.raw;
      wrappedConnAlready.transaction = origConnAlready.transaction;
      const coveredAlready = new Set();
      await cvr.notifyVisitRecipients({ scheduledServiceId: VISIT_ID, kind: 'reminder_24h', customerId: CUST_ID, coveredPhones: coveredAlready, conn: wrappedConnAlready });
      expect(coveredAlready.has(ONSITE_E164)).toBe(true);
      await cvr.notifyGroupedSiblingAdminOnSite({ scheduledServiceId: VISIT_ID, kind: 'reminder_24h', customerId: CUST_ID, coveredPhones: coveredAlready, conn: wrappedConnAlready });
      expect(spy).not.toHaveBeenCalled();

      // 3) En-route ordering: sibling still in track_state='scheduled' is NOT texted prematurely without a map link;
      //    once sibling transitions to track_state='en_route', it sends with its own vr_ map link and deduplicates.
      spy.mockClear();
      const sibSvc = { ...visitRow, id: SIB_ID, visit_id: GRP_ID, scheduled_date: todayEt, window_start: '09:00', status: 'confirmed', track_state: 'scheduled' };
      const conn2 = makeGroupedConn(
        [{ ...adminRow, id: 'rec-sib-enroute', scheduled_service_id: SIB_ID, track_token: VR_TOKEN }],
        [{ scheduled_service_id: SIB_ID, phone_key: ONSITE_KEY }],
        [{ ...visitRow, id: VISIT_ID, visit_id: GRP_ID, scheduled_date: todayEt, window_start: '09:00', status: 'en_route', track_state: 'en_route', en_route_at: new Date(), track_token_expires_at: new Date(Date.now() + 3600000) }, sibSvc],
      );
      const covered2 = new Set();
      const ctx = { techName: 'Tom', etaMinutes: 15, trackUrlFor: async () => 'https://wvs.co/sibmap' };
      await cvr.notifyGroupedSiblingAdminOnSite({ scheduledServiceId: VISIT_ID, kind: 'en_route', customerId: CUST_ID, coveredPhones: covered2, context: ctx, conn: conn2 });
      expect(spy).not.toHaveBeenCalled();
      // Now applyStopFanOutOrDrivewaySync transitions sibling to en_route with live expiry:
      Object.assign(sibSvc, { status: 'en_route', track_state: 'en_route', en_route_at: new Date(), track_token_expires_at: new Date(Date.now() + 3600000) });
      await cvr.notifyGroupedSiblingAdminOnSite({ scheduledServiceId: VISIT_ID, kind: 'en_route', customerId: CUST_ID, coveredPhones: covered2, context: ctx, conn: conn2 });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        to: ONSITE_E164, appointmentId: SIB_ID, purpose: 'tech_en_route', body: expect.stringContaining('https://wvs.co/sibmap'),
      }));
      // Deduped when already covered:
      spy.mockClear();
      await cvr.notifyGroupedSiblingAdminOnSite({ scheduledServiceId: VISIT_ID, kind: 'en_route', customerId: CUST_ID, coveredPhones: covered2, context: ctx, conn: conn2 });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const TwilioService = require('../services/twilio');
    expect(typeof TwilioService.dispatchAdminOnSiteEnRoute).toBe('function');
    expect(typeof TwilioService.dispatchGroupedSiblingEnRoute).toBe('function');
  });

  test('repair coverage ignores historical en_route deliveries from an earlier rescheduled slot and restricts sms_log to current attempt', async () => {
    const SIB_ID = '33333333-3333-4333-8333-333333333333';
    const GRP_ID = '44444444-4444-4444-8444-444444444444';
    const currentAt = new Date('2026-12-20T14:00:00.000Z');
    const smsLogWhere = [];
    let covered;
    jest.isolateModules(() => {
      const fakeDb = jest.fn((table) => {
        const t = String(table).split(/\s+as\s+/i)[0];
        const c = {
          where: jest.fn((...a) => { if (t === 'sms_log') smsLogWhere.push(a); return c; }),
          whereIn: jest.fn(() => c),
          whereRaw: jest.fn(() => c),
          select: jest.fn(async () => {
            if (t === 'scheduled_services') {
              return [
                { id: VISIT_ID, scheduled_date: '2026-12-20', window_start: '09:00', en_route_at: currentAt, track_state: 'en_route' },
                { id: SIB_ID, scheduled_date: '2026-12-20', window_start: '09:00', en_route_at: new Date('2026-12-15T14:00:00.000Z'), track_state: 'scheduled' },
              ];
            }
            if (t === 'visit_text_recipients') {
              return [
                // Old rescheduled slot delivery MUST be ignored:
                { scheduled_service_id: SIB_ID, phone_e164: ONSITE_E164, deliveries: { 'en_route:2026-12-15T09:00': 'old-tok' } },
                // Current slot delivery on primary MUST be included:
                { scheduled_service_id: VISIT_ID, phone_e164: CALL_E164, deliveries: { 'en_route:2026-12-20T09:00': 'cur-tok' } },
              ];
            }
            return [];
          }),
          pluck: jest.fn(async () => [BUYER_E164]),
        };
        return c;
      });
      jest.doMock('../models/db', () => fakeDb);
      const isolatedTwilio = require('../services/twilio');
      covered = isolatedTwilio._seedGroupEnRouteCovered({ id: VISIT_ID, visit_id: GRP_ID, customer_id: CUST_ID, en_route_at: currentAt });
    });
    const seen = await covered;
    expect(seen.has(ONSITE_E164)).toBe(false);
    expect(seen.has(CALL_E164)).toBe(true);
    expect(seen.has(BUYER_E164)).toBe(true);
    const createdFloor = smsLogWhere.find((a) => a[0] === 'created_at' && a[1] === '>=');
    expect(createdFloor).toBeDefined();
    expect(createdFloor[2].getTime()).toBe(currentAt.getTime() - 5000);
  });

  test('when GATE_ONE_TEXT_PER_CUSTOMER_DAY covers the buyer without calling sendTechEnRoute, on-site en-route still dispatches independently', async () => {
    process.env.GATE_ONSITE_CONTACT_AUTO_TEXTS = 'true';
    let dispatched = null;
    await new Promise((resolve, reject) => {
      jest.isolateModules(async () => {
        try {
          const fakeTwilio = {
            sendTechEnRoute: jest.fn(async () => ({ success: true })),
            dispatchAdminOnSiteEnRoute: jest.fn(async (arg) => { dispatched = arg; arg.coveredPhones?.add(ONSITE_E164); }),
            dispatchGroupedSiblingEnRoute: jest.fn(async () => {}),
          };
          jest.doMock('../services/twilio', () => fakeTwilio);
          jest.doMock('../services/one-text-per-day', () => ({
            sendTrackTextOnce: jest.fn(async () => ({ success: true, coveredByDay: true })),
          }));
          jest.doMock('../services/geocoder', () => ({ ensureCustomerGeocoded: jest.fn(async () => null) }));
          jest.doMock('../services/visit-live-activity', () => ({ poke: jest.fn(), pushUpdate: jest.fn(async () => {}) }));
          jest.doMock('../services/recurring-app-intro-email', () => ({ maybeSendOnEnRoute: jest.fn(async () => {}) }));
          jest.doMock('../services/street-level-hold', () => ({ isStreetLevelHoldVisit: jest.fn(async () => false) }));
          const todayEt = require('../utils/datetime-et').etDateString(new Date());
          const fakeSvc = {
            id: VISIT_ID, customer_id: CUST_ID, technician_id: 'tech-1', visit_id: null,
            scheduled_date: todayEt, window_start: '09:00', status: 'confirmed', track_state: 'scheduled',
            track_view_token: 'tok-1', track_sms_sent_at: null,
          };
          const fakeDb = jest.fn((table) => {
            const c = {
              where: jest.fn(() => c), whereNull: jest.fn(() => c), whereNotNull: jest.fn(() => c),
              whereIn: jest.fn(() => c), whereRaw: jest.fn(() => c), whereNot: jest.fn(() => c),
              leftJoin: jest.fn(() => c), orderBy: jest.fn(() => c), limit: jest.fn(() => c),
              forUpdate: jest.fn(() => c), forShare: jest.fn(() => c),
              first: jest.fn(async () => (String(table).startsWith('technicians') ? { name: 'Tom Tech' } : (String(table).startsWith('scheduled_services') ? fakeSvc : null))),
              update: jest.fn(async () => 1),
              insert: jest.fn(() => ({ onConflict: () => ({ merge: async () => [1], ignore: async () => [1] }), returning: async () => [{ id: '1' }] })),
              select: jest.fn(() => c),
              then: (res, rej) => Promise.resolve([]).then(res, rej),
            };
            return c;
          });
          fakeDb.transaction = jest.fn(async (fn) => fn(fakeDb));
          fakeDb.raw = jest.fn(async () => ({ rows: [] }));
          fakeDb.fn = { now: () => new Date() };
          jest.doMock('../models/db', () => fakeDb);
          const tt = require('../services/track-transitions');
          const res = await tt.markEnRoute(VISIT_ID, { actorType: 'tech', actorId: 'tech-1' });
          expect(res).toMatchObject({ ok: true, state: 'en_route' });
          expect(fakeTwilio.sendTechEnRoute).not.toHaveBeenCalled();
          expect(fakeTwilio.dispatchAdminOnSiteEnRoute).toHaveBeenCalledTimes(1);
          expect(dispatched).toMatchObject({ scheduledServiceId: VISIT_ID, customerId: CUST_ID, techName: 'Tom Tech' });
          expect(dispatched.coveredPhones.has(ONSITE_E164)).toBe(true);
          resolve();
        } catch (err) { reject(err); }
      });
    });
  });
});
