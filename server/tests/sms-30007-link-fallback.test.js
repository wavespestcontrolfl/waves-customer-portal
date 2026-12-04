'use strict';

const {
  handleSms30007Fallback,
  stripEnRouteTrackingLink,
  MAX_AGE_MS,
} = require('../services/messaging/sms-30007-link-fallback');
const {
  sms30007LinkFallbackMode,
  sms30007LinkFallbackLive,
} = require('../config/feature-gates');

function makeFakeDb({
  priorFallback = null,
  smsRow = null,
  visit = null,
  arrivedText = null,
  customer = null,
  claims = new Map(),
} = {}) {
  const updates = [];
  const conn = (table) => {
    const state = { table, whereObj: {}, whereRawArgs: [] };
    const builder = {
      where(obj) {
        if (typeof obj === 'object' && obj !== null) Object.assign(state.whereObj, obj);
        return builder;
      },
      whereRaw(_sql, bindings) {
        state.whereRawArgs.push(bindings);
        return builder;
      },
      async first() {
        if (table === 'sms_30007_fallback_claims') {
          if (state.whereObj.fallback_twilio_sid) {
            if (priorFallback) return priorFallback;
            for (const c of claims.values()) {
              if (c.fallback_twilio_sid === state.whereObj.fallback_twilio_sid) return c;
            }
          }
          return null;
        }
        if (table === 'sms_log') {
          if (state.whereObj.twilio_sid) return smsRow;
          if (state.whereObj.message_type === 'tech_arrived') return arrivedText;
          return null;
        }
        if (table === 'scheduled_services') return visit;
        if (table === 'customers') return customer;
        return null;
      },
      insert(payload) {
        const insertBuilder = {
          onConflict() { return insertBuilder; },
          ignore() { return insertBuilder; },
          async returning() {
            if (claims.has(payload.original_twilio_sid)) return [];
            const id = `claim-${claims.size + 1}`;
            claims.set(payload.original_twilio_sid, { id, ...payload });
            return [{ id }];
          },
        };
        return insertBuilder;
      },
      async update(patch) {
        updates.push({ table, where: state.whereObj, patch });
        if (table === 'sms_30007_fallback_claims' && state.whereObj.id) {
          for (const [k, v] of claims.entries()) {
            if (v.id === state.whereObj.id) claims.set(k, { ...v, ...patch });
          }
        }
        return 1;
      },
    };
    return builder;
  };
  conn._claims = claims;
  conn._updates = updates;
  return conn;
}

const BASE_NOW = new Date('2026-12-04T12:07:25.000Z');

function baseFixture(overrides = {}) {
  return {
    smsRow: {
      id: 'sms-1',
      customer_id: 'cust-1',
      direction: 'outbound',
      from_phone: '+19413187612',
      to_phone: '+18625550199',
      message_type: 'tech_en_route',
      message_body: 'Hi Customer, Tech from Waves is on the way.\n\nETA: 8 minutes.\nTrack live: portal.wavespestcontrol.com/l/abc1234567',
      metadata: {
        template_key: 'tech_en_route',
        scheduled_service_id: 'svc-1',
        operator_initiated: true,
      },
      created_at: new Date('2026-12-04T12:07:22.000Z'),
    },
    visit: {
      id: 'svc-1',
      customer_id: 'cust-1',
      status: 'en_route',
      arrived_at: null,
      completed_at: null,
    },
    customer: {
      id: 'cust-1',
      phone: '+18625550199',
      secondary_phone: null,
    },
    ...overrides,
  };
}

describe('GATE_SMS_30007_LINK_FALLBACK reader', () => {
  test('defaults off and accepts only shadow or true', () => {
    expect(sms30007LinkFallbackMode({})).toBe('off');
    expect(sms30007LinkFallbackLive({})).toBe(false);
    expect(sms30007LinkFallbackMode({ GATE_SMS_30007_LINK_FALLBACK: 'shadow' })).toBe('shadow');
    expect(sms30007LinkFallbackLive({ GATE_SMS_30007_LINK_FALLBACK: 'shadow' })).toBe(false);
    expect(sms30007LinkFallbackMode({ GATE_SMS_30007_LINK_FALLBACK: 'true' })).toBe('true');
    expect(sms30007LinkFallbackLive({ GATE_SMS_30007_LINK_FALLBACK: 'true' })).toBe(true);
    expect(sms30007LinkFallbackMode({ GATE_SMS_30007_LINK_FALLBACK: 'live' })).toBe('off');
  });
});

describe('stripEnRouteTrackingLink', () => {
  test('removes Track live bare portal link line and preserves greeting + ETA', () => {
    const raw = 'Hi Jordan, Tech from Waves is on the way.\n\nETA: 8 minutes.\nTrack live: portal.wavespestcontrol.com/l/mk5e6psj8z';
    expect(stripEnRouteTrackingLink(raw)).toEqual({
      changed: true,
      body: 'Hi Jordan, Tech from Waves is on the way.\n\nETA: 8 minutes.',
    });
  });

  test('removes https portal link line as well', () => {
    const raw = 'Hi Jordan, Tech from Waves is on the way.\nTrack live: https://portal.wavespestcontrol.com/track/tok123\n';
    expect(stripEnRouteTrackingLink(raw)).toEqual({
      changed: true,
      body: 'Hi Jordan, Tech from Waves is on the way.',
    });
  });

  test('returns changed:false when no portal link is present or another URL remains', () => {
    expect(stripEnRouteTrackingLink('Hi Jordan, Tech from Waves is on the way.')).toEqual({
      changed: false,
      body: '',
    });
    expect(stripEnRouteTrackingLink('Hi Jordan, see https://example.com\nTrack live: portal.wavespestcontrol.com/l/abc')).toEqual({
      changed: false,
      body: '',
    });
  });
});

describe('handleSms30007Fallback', () => {
  test('ignores non-30007 errors, delivered statuses, and gate off', async () => {
    const sendCustomerMessage = jest.fn();
    expect(await handleSms30007Fallback({ sid: 'SM1', status: 'undelivered', errorCode: '30005' }, { getMode: () => 'true', sendCustomerMessage }))
      .toEqual({ action: 'ignore' });
    expect(await handleSms30007Fallback({ sid: 'SM1', status: 'delivered', errorCode: '30007' }, { getMode: () => 'true', sendCustomerMessage }))
      .toEqual({ action: 'ignore' });
    expect(await handleSms30007Fallback({ sid: 'SM1', status: 'undelivered', errorCode: '30007' }, { getMode: () => 'off', sendCustomerMessage }))
      .toEqual({ action: 'gate_off' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('shadow mode claims once and logs without sending SMS', async () => {
    const fakeDb = makeFakeDb(baseFixture());
    const sendCustomerMessage = jest.fn();
    const res = await handleSms30007Fallback(
      { sid: 'SMorig1', status: 'undelivered', errorCode: '30007' },
      {
        db: fakeDb,
        now: () => BASE_NOW,
        getMode: () => 'shadow',
        getVisitPrefs: async () => ({ tech_en_route: true, sms_enabled: true }),
        sendCustomerMessage,
      },
    );
    expect(res).toEqual({ action: 'shadow_would_send' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(fakeDb._claims.get('SMorig1').outcome).toBe('shadow_would_send');
  });

  test('live mode resends link-free via sendCustomerMessage, dedupes duplicate callbacks, and blocks loop on fallback SID', async () => {
    const fakeDb = makeFakeDb(baseFixture());
    const sendCustomerMessage = jest.fn().mockResolvedValue({ sent: true, providerMessageId: 'SMfallback1' });
    const deps = {
      db: fakeDb,
      now: () => BASE_NOW,
      getMode: () => 'true',
      getVisitPrefs: async () => ({ tech_en_route: true, sms_enabled: true }),
      sendCustomerMessage,
    };

    const first = await handleSms30007Fallback({ sid: 'SMorig1', status: 'undelivered', errorCode: '30007' }, deps);
    expect(first).toEqual({ action: 'sent', fallbackSid: 'SMfallback1' });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: '+18625550199',
      body: 'Hi Customer, Tech from Waves is on the way.\n\nETA: 8 minutes.',
      channel: 'sms',
      audience: 'customer',
      purpose: 'tech_en_route',
      customerId: 'cust-1',
      appointmentId: 'svc-1',
      identityTrustLevel: 'phone_matches_customer',
      operatorInitiated: true,
      metadata: expect.objectContaining({
        notificationEventKey: 'sms-30007-fallback:SMorig1',
        fromNumber: '+19413187612',
        sms_30007_fallback: true,
        fallback_for_twilio_sid: 'SMorig1',
      }),
    }));

    // Duplicate callback for original SID -> deduped
    const dup = await handleSms30007Fallback({ sid: 'SMorig1', status: 'undelivered', errorCode: '30007' }, deps);
    expect(dup).toEqual({ action: 'skip_duplicate' });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);

    // If the fallback SID itself ever fails with 30007 -> infinite-loop guard stops it
    const loop = await handleSms30007Fallback({ sid: 'SMfallback1', status: 'undelivered', errorCode: '30007' }, deps);
    expect(loop).toEqual({ action: 'skip_already_fallback' });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('does not pass operatorInitiated when original send lacked operator_initiated provenance', async () => {
    const fix = baseFixture();
    fix.smsRow.metadata = { template_key: 'tech_en_route', scheduled_service_id: 'svc-1' };
    const fakeDb = makeFakeDb(fix);
    const sendCustomerMessage = jest.fn().mockResolvedValue({ sent: true, providerMessageId: 'SMfb2' });
    await handleSms30007Fallback(
      { sid: 'SMorig2', status: 'undelivered', errorCode: '30007' },
      {
        db: fakeDb,
        now: () => BASE_NOW,
        getMode: () => 'true',
        getVisitPrefs: async () => ({ tech_en_route: true, sms_enabled: true }),
        sendCustomerMessage,
      },
    );
    expect(sendCustomerMessage.mock.calls[0][0].operatorInitiated).toBeUndefined();
  });

  test('skips stale callbacks (> 10 minutes old)', async () => {
    const fix = baseFixture();
    fix.smsRow.created_at = new Date(BASE_NOW.getTime() - MAX_AGE_MS - 1000);
    const fakeDb = makeFakeDb(fix);
    const sendCustomerMessage = jest.fn();
    const res = await handleSms30007Fallback(
      { sid: 'SMstale', status: 'undelivered', errorCode: '30007' },
      { db: fakeDb, now: () => BASE_NOW, getMode: () => 'true', sendCustomerMessage },
    );
    expect(res).toEqual({ action: 'skip_stale' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('skips cancelled, arrived, completed, or tech_arrived-already-sent visits', async () => {
    const sendCustomerMessage = jest.fn();
    const cancelledDb = makeFakeDb(baseFixture({ visit: { id: 'svc-1', customer_id: 'cust-1', status: 'cancelled', arrived_at: null, completed_at: null } }));
    expect(await handleSms30007Fallback(
      { sid: 'SMc', status: 'undelivered', errorCode: '30007' },
      { db: cancelledDb, now: () => BASE_NOW, getMode: () => 'true', sendCustomerMessage },
    )).toEqual({ action: 'skip_visit', reason: 'visit_not_en_route:cancelled' });

    const arrivedDb = makeFakeDb(baseFixture({ arrivedText: { id: 'sms-arrived' } }));
    expect(await handleSms30007Fallback(
      { sid: 'SMa', status: 'undelivered', errorCode: '30007' },
      { db: arrivedDb, now: () => BASE_NOW, getMode: () => 'true', sendCustomerMessage },
    )).toEqual({ action: 'skip_visit', reason: 'tech_arrived_already_sent' });

    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('skips non-en-route messages, disabled prefs, and unmatched phone', async () => {
    const sendCustomerMessage = jest.fn();

    const nonEnRoute = baseFixture();
    nonEnRoute.smsRow.message_type = 'service_complete_annual_prepay';
    nonEnRoute.smsRow.metadata = { template_key: 'service_complete_annual_prepay' };
    expect(await handleSms30007Fallback(
      { sid: 'SMcomp', status: 'undelivered', errorCode: '30007' },
      { db: makeFakeDb(nonEnRoute), now: () => BASE_NOW, getMode: () => 'true', sendCustomerMessage },
    )).toEqual({ action: 'skip_not_en_route' });

    expect(await handleSms30007Fallback(
      { sid: 'SMpref', status: 'undelivered', errorCode: '30007' },
      {
        db: makeFakeDb(baseFixture()),
        now: () => BASE_NOW,
        getMode: () => 'true',
        getVisitPrefs: async () => ({ tech_en_route: false, sms_enabled: true }),
        sendCustomerMessage,
      },
    )).toEqual({ action: 'skip_prefs_disabled' });

    expect(await handleSms30007Fallback(
      { sid: 'SMphone', status: 'undelivered', errorCode: '30007' },
      {
        db: makeFakeDb(baseFixture()),
        now: () => BASE_NOW,
        getMode: () => 'true',
        getVisitPrefs: async () => ({ tech_en_route: true, sms_enabled: true }),
        resolveIdentityTrust: async () => null,
        sendCustomerMessage,
      },
    )).toEqual({ action: 'skip_phone_unmatched' });

    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('schedules retry when sms_log row has not been inserted yet', async () => {
    const scheduleRetry = jest.fn();
    const res = await handleSms30007Fallback(
      { sid: 'SMrace', status: 'undelivered', errorCode: '30007' },
      { db: makeFakeDb({ smsRow: null }), now: () => BASE_NOW, getMode: () => 'true', scheduleRetry },
    );
    expect(res).toEqual({ action: 'retry_not_logged' });
    expect(scheduleRetry).toHaveBeenCalledTimes(1);
  });
});
