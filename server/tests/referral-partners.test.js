'use strict';

const {
  normalizePartnerPhone,
  validateOptionalUrl,
  validatePartnerInput,
  buildCustomerReferralText,
  buildPartnerHeadsUpText,
  toQuickLinkRow,
  createPartner,
  updatePartner,
  findPartnerByPhone,
  sendPartnerHeadsUp,
} = require('../services/referral-partners');

function makeDbMock(rows = [], notifRows = []) {
  const tables = {
    referral_partners: [...rows],
    referral_partner_notifications: [...notifRows],
  };
  let nextId = Math.max(
    rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0),
    notifRows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0),
  ) + 1;
  const forUpdateCalls = [];

  const makeBuilder = (tableName = 'referral_partners') => {
    const store = tables[tableName] || (tables[tableName] = []);
    let whereObj = null;
    let whereNotObj = null;
    let whereInCol = null;
    let whereInVals = null;
    const matches = (r) => {
      if (whereObj) {
        for (const [k, v] of Object.entries(whereObj)) {
          if (r[k] !== v) return false;
        }
      }
      if (whereNotObj) {
        for (const [k, v] of Object.entries(whereNotObj)) {
          if (r[k] === v) return false;
        }
      }
      if (whereInCol && !whereInVals.includes(r[whereInCol])) return false;
      return true;
    };
    const b = {
      select() { return b; },
      orderBy() { return Promise.resolve(store.filter(matches)); },
      where(obj) { whereObj = { ...(whereObj || {}), ...obj }; return b; },
      whereNot(obj) { whereNotObj = { ...(whereNotObj || {}), ...obj }; return b; },
      whereIn(col, vals) { whereInCol = col; whereInVals = vals; return b; },
      forUpdate() { forUpdateCalls.push({ table: tableName, ...whereObj }); return b; },
      first() { return Promise.resolve(store.find(matches) || null); },
      insert(data) {
        const defaults = tableName === 'referral_partners' ? { active: true, notify_sms_enabled: false } : {};
        const row = { id: nextId++, ...defaults, ...data };
        store.push(row);
        return { returning: () => Promise.resolve([row]) };
      },
      update(patch) {
        const hit = store.find(matches);
        if (!hit) return { returning: () => Promise.resolve([]), catch: () => Promise.resolve(0) };
        Object.assign(hit, patch);
        const p = Promise.resolve([hit]);
        p.returning = () => Promise.resolve([hit]);
        return p;
      },
      del() {
        const idx = store.findIndex(matches);
        if (idx === -1) return Promise.resolve(0);
        store.splice(idx, 1);
        return Promise.resolve(1);
      },
    };
    return b;
  };

  const conn = (tableName) => makeBuilder(tableName);
  conn.transaction = async (fn) => fn(conn);
  conn._store = tables.referral_partners;
  conn._notifications = tables.referral_partner_notifications;
  conn._forUpdateCalls = forUpdateCalls;
  return conn;
}

describe('referral-partners service', () => {
  test('normalizes valid US phones and rejects invalid numbers', () => {
    expect(normalizePartnerPhone('941-555-0142')).toEqual({
      phoneE164: '+19415550142',
      phoneDisplay: '(941) 555-0142',
    });
    expect(normalizePartnerPhone('+1 (863) 555-0199')).toEqual({
      phoneE164: '+18635550199',
      phoneDisplay: '(863) 555-0199',
    });
    expect(normalizePartnerPhone('')).toHaveProperty('error');
    expect(normalizePartnerPhone('12345')).toHaveProperty('error');
  });

  test('validates optional Google Business Profile and website URLs strictly', () => {
    expect(validateOptionalUrl('', 'GBP')).toEqual({ url: null });
    expect(validateOptionalUrl('https://maps.google.com/?cid=12345', 'GBP')).toEqual({
      url: 'https://maps.google.com/?cid=12345',
    });
    expect(validateOptionalUrl('javascript:alert(1)', 'GBP')).toHaveProperty('error');
    expect(validateOptionalUrl('not-a-url', 'Website')).toHaveProperty('error');
  });

  test('builds plain-ASCII customer referral text with and without links and stays brand-safe', () => {
    const partner = {
      businessName: 'Suncoast Mowing Test',
      contactName: 'Alex',
      trade: 'Lawn Mowing',
      phone: '(941) 555-0142',
      googleProfileUrl: 'https://maps.google.com/?cid=99999',
    };
    const withLink = buildCustomerReferralText(partner, { includeLink: true });
    expect(withLink).toContain('Alex at Suncoast Mowing Test, (941) 555-0142 (https://maps.google.com/?cid=99999)');
    expect(withLink).toContain('Waves');
    expect(withLink).not.toMatch(/Waves Pest Control/i);
    expect(withLink).not.toMatch(/[^\x20-\x7E]/); // pure GSM-7 ASCII

    const phoneOnly = buildCustomerReferralText({ ...partner, googleProfileUrl: null }, { includeLink: true });
    expect(phoneOnly).toBe(
      'For lawn mowing, try Alex at Suncoast Mowing Test, (941) 555-0142. Independent pro, not guaranteed by Waves; we trade referrals for no fee.',
    );
    expect(phoneOnly.length).toBeLessThanOrEqual(160);
  });

  test('builds strictly zero-customer-PII partner heads-up text in 1 GSM-7 segment', () => {
    const text = buildPartnerHeadsUpText({
      businessName: 'Suncoast Mowing Test',
      trade: 'Lawn Mowing',
      // Extra fields that must NEVER leak into partner heads-up SMS:
      customerName: 'Secret Customer',
      customerPhone: '(941) 555-0199',
      customerAddress: '123 Hidden Ln',
      town: 'Lakewood Ranch',
    });
    expect(text).toBe(
      'Waves just shared your lawn mowing contact info with a homeowner who asked. They may reach out directly. Reply STOP to stop.',
    );
    expect(text).not.toContain('Secret');
    expect(text).not.toContain('555-0199');
    expect(text).not.toContain('Hidden');
    expect(text).not.toContain('Lakewood');
    expect(text).not.toMatch(/[^\x20-\x7E]/);
    expect(text.length).toBeLessThanOrEqual(160);

    // Long or smart-quoted trade names still stay <=160 plain-ASCII chars (1 GSM-7 segment).
    const longTradeText = buildPartnerHeadsUpText({
      trade: 'Commercial & Residential Irrigation — Custom Well & Pump Repair',
    });
    expect(longTradeText).toBe(
      'Waves just shared your service contact info with a homeowner who asked. They may reach out directly. Reply STOP to stop.',
    );
    expect(longTradeText.length).toBeLessThanOrEqual(160);
    expect(longTradeText).not.toMatch(/[^\x20-\x7E]/);
  });

  test('maps active partners to Quick Links rows with searchable keywords', () => {
    const row = toQuickLinkRow({
      id: 7,
      business_name: 'Suncoast Mowing Test',
      contact_name: 'Alex',
      trade: 'Lawn Mowing',
      phone: '(941) 555-0142',
      phone_e164: '+19415550142',
      google_profile_url: null,
      website_url: 'https://example.com',
      service_area: 'Bradenton',
      active: true,
      notify_sms_enabled: true,
    });
    expect(row.category).toBe('partners');
    expect(row.key).toBe('partner:7');
    expect(row.url).toBe('https://example.com');
    expect(row.keywords).toContain('Lawn Mowing');
    expect(row.keywords).toContain('Bradenton');
    expect(row.notifySmsEnabled).toBe(true);
  });

  test('createPartner / updatePartner enforce unique phone_e164 and validate partial patches', async () => {
    const conn = makeDbMock();
    const first = await createPartner(
      { businessName: 'Suncoast Mowing Test', trade: 'Lawn Mowing', phone: '941-555-0142' },
      conn,
    );
    expect(first.partner.phoneE164).toBe('+19415550142');

    const dup = await createPartner(
      { businessName: 'Duplicate Mowing', trade: 'Lawn Mowing', phone: '(941) 555-0142' },
      conn,
    );
    expect(dup.status).toBe(409);

    // Enabling notifySmsEnabled requires matching expectedPhoneE164 (prevents stale phone race).
    const missingExpected = await updatePartner(first.partner.id, { active: false, notifySmsEnabled: true }, conn);
    expect(missingExpected.status).toBe(400);

    const staleExpected = await updatePartner(
      first.partner.id,
      { notifySmsEnabled: true, expectedPhoneE164: '+19415550999' },
      conn,
    );
    expect(staleExpected).toMatchObject({ status: 409, code: 'STALE_PHONE' });

    const patched = await updatePartner(
      first.partner.id,
      { active: false, notifySmsEnabled: true, expectedPhoneE164: '+19415550142' },
      conn,
    );
    expect(patched.partner.active).toBe(false);
    expect(patched.partner.notifySmsEnabled).toBe(true);

    // Changing phone number must NEVER carry over the old phone's SMS opt-in.
    const rejectSamePatch = await updatePartner(
      first.partner.id,
      { phone: '(941) 555-0199', notifySmsEnabled: true },
      conn,
    );
    expect(rejectSamePatch.status).toBe(400);

    const phoneChanged = await updatePartner(first.partner.id, { phone: '(941) 555-0199' }, conn);
    expect(phoneChanged.partner.phoneE164).toBe('+19415550199');
    expect(phoneChanged.partner.notifySmsEnabled).toBe(false);

    expect(validatePartnerInput({}, { partial: true })).toHaveProperty('error');
  });

  test('findPartnerByPhone matches US NANP inputs only and never matches international numbers', async () => {
    const conn = makeDbMock([
      { id: 3, business_name: 'Suncoast Mowing Test', trade: 'Lawn Mowing', phone_e164: '+19415550142', active: true },
    ]);
    const hit = await findPartnerByPhone('9415550142', conn);
    expect(hit).toMatchObject({ id: 3, business_name: 'Suncoast Mowing Test' });
    expect(await findPartnerByPhone('+19415550142', conn)).toMatchObject({ id: 3 });
    expect(await findPartnerByPhone('9415550100', conn)).toBeNull();
    // International sender whose trailing 10 digits collide with a US partner must NEVER match.
    expect(await findPartnerByPhone('+449415550142', conn)).toBeNull();
    expect(await findPartnerByPhone('+529415550142', conn)).toBeNull();
  });

  describe('sendPartnerHeadsUp safety guards (gate, active, opt-in, zero PII)', () => {
    const baseRow = {
      id: 11,
      business_name: 'Suncoast Mowing Test',
      contact_name: 'Alex',
      trade: 'Lawn Mowing',
      phone: '(941) 555-0142',
      phone_e164: '+19415550142',
      active: true,
      notify_sms_enabled: true,
    };

    const IDEMP_KEY = 'ref-msg-0001';

    test('fails closed with 403 GATE_DARK when GATE_PARTNER_REFERRAL_TEXTS is off', async () => {
      const sendCustomerMessage = jest.fn();
      const res = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: IDEMP_KEY, adminUserId: 'admin-1' },
        { db: makeDbMock([baseRow]), gateLive: () => false, sendCustomerMessage, lockSmsPhone: jest.fn() },
      );
      expect(res).toMatchObject({ ok: false, status: 403, code: 'GATE_DARK' });
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });

    test('refuses missing or short idempotencyKey with 400 INVALID_IDEMPOTENCY_KEY', async () => {
      const sendCustomerMessage = jest.fn();
      const res = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: 'short' },
        { db: makeDbMock([baseRow]), gateLive: () => true, sendCustomerMessage, lockSmsPhone: jest.fn() },
      );
      expect(res).toMatchObject({ ok: false, status: 400, code: 'INVALID_IDEMPOTENCY_KEY' });
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });

    test('refuses paused partner with 409 PARTNER_PAUSED', async () => {
      const sendCustomerMessage = jest.fn();
      const res = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: IDEMP_KEY },
        {
          db: makeDbMock([{ ...baseRow, active: false }]),
          gateLive: () => true,
          sendCustomerMessage,
          lockSmsPhone: jest.fn(),
        },
      );
      expect(res).toMatchObject({ ok: false, status: 409, code: 'PARTNER_PAUSED' });
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });

    test('refuses partner without notify_sms_enabled with 409 PARTNER_SMS_DISABLED', async () => {
      const sendCustomerMessage = jest.fn();
      const res = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: IDEMP_KEY },
        {
          db: makeDbMock([{ ...baseRow, notify_sms_enabled: false }]),
          gateLive: () => true,
          sendCustomerMessage,
          lockSmsPhone: jest.fn(),
        },
      );
      expect(res).toMatchObject({ ok: false, status: 409, code: 'PARTNER_SMS_DISABLED' });
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });

    test('routes through sendCustomerMessage with atomic claim, FOR UPDATE lock, and blocks duplicate sends for same idempotencyKey', async () => {
      const conn = makeDbMock([baseRow]);
      const lockSmsPhone = jest.fn().mockResolvedValue(undefined);
      const sendCustomerMessage = jest.fn().mockImplementation(async (input) => {
        await input.withSmsHandoff(async () => ({ ok: true }));
        return { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM00000000000000000000000000000001' };
      });
      const res = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: IDEMP_KEY, adminUserId: 'admin-1' },
        { db: conn, gateLive: () => true, sendCustomerMessage, lockSmsPhone },
      );
      expect(res).toMatchObject({ ok: true, sent: true, partnerId: 11 });
      expect(lockSmsPhone).toHaveBeenCalledWith(expect.anything(), '+19415550142');
      expect(conn._forUpdateCalls).toContainEqual({ table: 'referral_partners', id: 11 });
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);

      // Replaying the same idempotencyKey returns alreadySent without calling Twilio again.
      const replay = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: IDEMP_KEY, adminUserId: 'admin-1' },
        { db: conn, gateLive: () => true, sendCustomerMessage, lockSmsPhone },
      );
      expect(replay).toMatchObject({ ok: true, sent: true, alreadySent: true, partnerId: 11 });
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    });

    test('does not report suppressed dry-run send as sent and retains uncertain claims against retries', async () => {
      const conn = makeDbMock([baseRow]);
      const lockSmsPhone = jest.fn().mockResolvedValue(undefined);

      const suppressedSender = jest.fn().mockResolvedValue({
        sent: true,
        deliveryOutcome: 'not_sent',
        providerMessageId: 'suppressed-global-sms-off',
      });
      const suppressedRes = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: 'ref-suppressed-1' },
        { db: conn, gateLive: () => true, sendCustomerMessage: suppressedSender, lockSmsPhone },
      );
      expect(suppressedRes).toMatchObject({ ok: false, code: 'SEND_SUPPRESSED' });

      const uncertainSender = jest.fn().mockResolvedValue({
        sent: false,
        deliveryOutcome: 'uncertain',
      });
      const uncertainRes = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: 'ref-uncertain-1' },
        { db: conn, gateLive: () => true, sendCustomerMessage: uncertainSender, lockSmsPhone },
      );
      expect(uncertainRes).toMatchObject({ ok: false, status: 502, code: 'UNCERTAIN_DELIVERY' });

      // Retry after uncertain outcome is blocked (never blindly double-sends).
      const retryAfterUncertain = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: 'ref-uncertain-1' },
        { db: conn, gateLive: () => true, sendCustomerMessage: uncertainSender, lockSmsPhone },
      );
      expect(retryAfterUncertain).toMatchObject({ ok: false, status: 409, code: 'ALREADY_IN_FLIGHT_OR_UNCERTAIN' });
      expect(uncertainSender).toHaveBeenCalledTimes(1);
    });

    test('blocks mid-flight if partner SMS is turned off before FOR UPDATE lock completes', async () => {
      const conn = makeDbMock([{ ...baseRow }]);
      const dispatch = jest.fn(async () => ({ ok: true }));
      const lockSmsPhone = jest.fn(async () => {});
      const sendCustomerMessage = jest.fn().mockImplementation(async (input) => {
        conn._store[0].notify_sms_enabled = false;
        const verdict = await input.withSmsHandoff(dispatch);
        return { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: verdict.code, reason: verdict.reason };
      });
      const res = await sendPartnerHeadsUp(
        { partnerId: 11, idempotencyKey: 'ref-midflight-1' },
        { db: conn, gateLive: () => true, sendCustomerMessage, lockSmsPhone },
      );
      expect(res).toMatchObject({ ok: false, status: 409, code: 'PARTNER_STATE_CHANGED' });
      expect(dispatch).not.toHaveBeenCalled();
    });
  });
});
