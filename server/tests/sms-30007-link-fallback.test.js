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

const VALID_FALLBACK_SID = 'SM' + 'a'.repeat(32);

function makeFakeDb({
  priorFallback = null,
  smsRow = null,
  visit = null,
  visitSequence = null,
  arrivedText = null,
  customer = null,
  claims = new Map(),
} = {}) {
  let visitReads = 0;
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
        if (table === 'scheduled_services') {
          if (Array.isArray(visitSequence)) {
            const idx = Math.min(visitReads, visitSequence.length - 1);
            visitReads += 1;
            return visitSequence[idx];
          }
          return visit;
        }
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
  return conn;
}

const BASE_NOW = new Date('2026-12-04T12:07:25.000Z');

function baseFixture(overrides = {}) {
  return {
    smsRow: {
      id: 'sms-1',
      customer_id: 'cust-1',
      direction: 'outbound',
      status: 'undelivered',
      from_phone: '+19413187612',
      to_phone: '+18625550199',
      message_type: 'tech_en_route',
      message_body: 'Hi Customer, Tech from Waves is on the way.\n\nETA: 8 minutes.\nTrack live: portal.wavespestcontrol.com/l/abc1234567',
      metadata: {
        template_key: 'tech_en_route',
        scheduled_service_id: 'svc-1',
      },
      created_at: new Date('2026-12-04T12:07:22.000Z'),
    },
    visit: {
      id: 'svc-1',
      customer_id: 'cust-1',
      status: 'en_route',
      track_state: 'en_route',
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

function makeSenderStub(defaultResult = { sent: true, providerMessageId: VALID_FALLBACK_SID }) {
  return jest.fn(async (input) => {
    if (typeof input.preProviderCheck === 'function') {
      const verdict = await input.preProviderCheck({ channel: input.channel });
      if (!verdict || verdict.ok === false) {
        return { sent: false, blocked: true, code: verdict?.code || 'PRE_PROVIDER_BLOCKED', reason: verdict?.reason };
      }
    }
    return defaultResult;
  });
}

function baseDeps(fakeDb, overrides = {}) {
  return {
    db: fakeDb,
    now: () => BASE_NOW,
    getMode: () => 'true',
    getVisitPrefs: async () => ({ tech_en_route: true, sms_enabled: true }),
    resolveEnRouteChannel: async () => 'sms',
    resolveIdentityTrust: async () => 'phone_matches_customer',
    sendCustomerMessage: makeSenderStub(),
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
  test('removes Track live bare portal link line AND relative ETA line', () => {
    const raw = 'Hi Jordan, Tech from Waves is on the way.\n\nETA: 8 minutes.\nTrack live: portal.wavespestcontrol.com/l/mk5e6psj8z';
    expect(stripEnRouteTrackingLink(raw)).toEqual({
      changed: true,
      body: 'Hi Jordan, Tech from Waves is on the way.',
    });
  });

  test('removes https portal link line as well', () => {
    const raw = 'Hi Jordan, Tech from Waves is on the way.\nTrack live: https://portal.wavespestcontrol.com/track/tok123\n';
    expect(stripEnRouteTrackingLink(raw)).toEqual({
      changed: true,
      body: 'Hi Jordan, Tech from Waves is on the way.',
    });
  });

  test('returns changed:false when no portal link is present or another bare/https URL remains', () => {
    expect(stripEnRouteTrackingLink('Hi Jordan, Tech from Waves is on the way.')).toEqual({
      changed: false,
      body: '',
    });
    expect(stripEnRouteTrackingLink('Hi Jordan, see https://example.com\nTrack live: portal.wavespestcontrol.com/l/abc')).toEqual({
      changed: false,
      body: '',
    });
    expect(stripEnRouteTrackingLink('Hi Jordan, see example.com/help\nTrack live: portal.wavespestcontrol.com/l/abc')).toEqual({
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
    const deps = baseDeps(fakeDb, { getMode: () => 'shadow' });
    const res = await handleSms30007Fallback({ sid: 'SMorig1', status: 'undelivered', errorCode: '30007' }, deps);
    expect(res).toEqual({ action: 'shadow_would_send' });
    expect(deps.sendCustomerMessage).not.toHaveBeenCalled();
    expect(fakeDb._claims.get('SMorig1').outcome).toBe('shadow_would_send');
  });

  test('live mode resends link-free & ETA-free via preProviderCheck without operatorInitiated, dedupes duplicates, and blocks loop on fallback SID', async () => {
    const fakeDb = makeFakeDb(baseFixture());
    const deps = baseDeps(fakeDb);

    const first = await handleSms30007Fallback({ sid: 'SMorig1', status: 'undelivered', errorCode: '30007' }, deps);
    expect(first).toEqual({ action: 'sent', fallbackSid: VALID_FALLBACK_SID });
    expect(deps.sendCustomerMessage).toHaveBeenCalledTimes(1);
    const sentPayload = deps.sendCustomerMessage.mock.calls[0][0];
    expect(sentPayload).toEqual(expect.objectContaining({
      to: '+18625550199',
      body: 'Hi Customer, Tech from Waves is on the way.',
      channel: 'sms',
      audience: 'customer',
      purpose: 'tech_en_route',
      customerId: 'cust-1',
      appointmentId: 'svc-1',
      identityTrustLevel: 'phone_matches_customer',
      metadata: expect.objectContaining({
        notificationEventKey: 'sms-30007-fallback:SMorig1',
        fromNumber: '+19413187612',
        sms_30007_fallback: true,
        fallback_for_twilio_sid: 'SMorig1',
      }),
    }));
    expect(sentPayload.operatorInitiated).toBeUndefined();
    expect(typeof sentPayload.preProviderCheck).toBe('function');

    // Duplicate callback for original SID -> deduped
    expect(await handleSms30007Fallback({ sid: 'SMorig1', status: 'undelivered', errorCode: '30007' }, deps))
      .toEqual({ action: 'skip_duplicate' });
    expect(deps.sendCustomerMessage).toHaveBeenCalledTimes(1);

    // Failed fallback SID -> infinite-loop guard stops it
    expect(await handleSms30007Fallback({ sid: VALID_FALLBACK_SID, status: 'undelivered', errorCode: '30007' }, deps))
      .toEqual({ action: 'skip_already_fallback' });
    expect(deps.sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('records owner-silence / deliveryOutcome=not_sent as suppressed with null fallback_twilio_sid', async () => {
    const fakeDb = makeFakeDb(baseFixture());
    const deps = baseDeps(fakeDb, {
      sendCustomerMessage: makeSenderStub({
        sent: true,
        deliveryOutcome: 'not_sent',
        providerMessageId: 'owner-silence',
      }),
    });
    const res = await handleSms30007Fallback({ sid: 'SMsilence', status: 'undelivered', errorCode: '30007' }, deps);
    expect(res).toEqual({ action: 'suppressed', reason: 'not_sent' });
    expect(fakeDb._claims.get('SMsilence').outcome).toBe('suppressed');
    expect(fakeDb._claims.get('SMsilence').fallback_twilio_sid).toBeNull();
  });

  test('skips when stored sms_log.status is already delivered, read, canceled, or partially_delivered', async () => {
    for (const terminal of ['delivered', 'read', 'canceled', 'partially_delivered']) {
      const fix = baseFixture();
      fix.smsRow.status = terminal;
      const deps = baseDeps(makeFakeDb(fix));
      expect(await handleSms30007Fallback({ sid: `SM-${terminal}`, status: 'undelivered', errorCode: '30007' }, deps))
        .toEqual({ action: 'skip_terminal_status' });
      expect(deps.sendCustomerMessage).not.toHaveBeenCalled();
    }
  });

  test('schedules bounded retry on pre-claim DB error', async () => {
    const scheduleRetry = jest.fn();
    const failingDb = () => ({
      where() { return this; },
      first() { return Promise.reject(new Error('ECONNRESET')); },
    });
    const res = await handleSms30007Fallback(
      { sid: 'SMdberr', status: 'undelivered', errorCode: '30007' },
      baseDeps(failingDb, { scheduleRetry }),
    );
    expect(res).toEqual({ action: 'error' });
    expect(scheduleRetry).toHaveBeenCalledTimes(1);
  });

  test('skips when en_route_channel was switched to email', async () => {
    const deps = baseDeps(makeFakeDb(baseFixture()), { resolveEnRouteChannel: async () => 'email' });
    expect(await handleSms30007Fallback({ sid: 'SMemail', status: 'undelivered', errorCode: '30007' }, deps))
      .toEqual({ action: 'skip_channel_not_sms' });
    expect(deps.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('skips when track_state reset to scheduled even if status says en_route', async () => {
    const fakeDb = makeFakeDb(baseFixture({
      visit: { id: 'svc-1', customer_id: 'cust-1', status: 'en_route', track_state: 'scheduled', arrived_at: null, completed_at: null },
    }));
    const deps = baseDeps(fakeDb);
    expect(await handleSms30007Fallback({ sid: 'SMreset', status: 'undelivered', errorCode: '30007' }, deps))
      .toEqual({ action: 'skip_visit', reason: 'visit_not_en_route:en_route:scheduled' });
    expect(deps.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('blocks inside preProviderCheck when visit arrives after sendCustomerMessage starts', async () => {
    const fakeDb = makeFakeDb(baseFixture({
      visitSequence: [
        { id: 'svc-1', customer_id: 'cust-1', status: 'en_route', track_state: 'en_route', arrived_at: null, completed_at: null },
        { id: 'svc-1', customer_id: 'cust-1', status: 'on_site', track_state: 'on_property', arrived_at: new Date(), completed_at: null },
      ],
    }));
    const deps = baseDeps(fakeDb);
    const res = await handleSms30007Fallback({ sid: 'SMraceArrive', status: 'undelivered', errorCode: '30007' }, deps);
    expect(res).toEqual({ action: 'suppressed', reason: 'FALLBACK_VISIT_CHANGED' });
    expect(fakeDb._claims.get('SMraceArrive').outcome).toBe('suppressed');
    expect(fakeDb._claims.get('SMraceArrive').fallback_twilio_sid).toBeNull();
  });

  test('skips stale callbacks (> 10 minutes old)', async () => {
    const fix = baseFixture();
    fix.smsRow.created_at = new Date(BASE_NOW.getTime() - MAX_AGE_MS - 1000);
    const deps = baseDeps(makeFakeDb(fix));
    expect(await handleSms30007Fallback({ sid: 'SMstale', status: 'undelivered', errorCode: '30007' }, deps))
      .toEqual({ action: 'skip_stale' });
    expect(deps.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('skips cancelled, arrived, completed, or tech_arrived-already-sent visits', async () => {
    const cancelledDeps = baseDeps(makeFakeDb(baseFixture({
      visit: { id: 'svc-1', customer_id: 'cust-1', status: 'cancelled', track_state: 'en_route', arrived_at: null, completed_at: null },
    })));
    expect(await handleSms30007Fallback({ sid: 'SMc', status: 'undelivered', errorCode: '30007' }, cancelledDeps))
      .toEqual({ action: 'skip_visit', reason: 'visit_not_en_route:cancelled:cancelled' });
    expect(cancelledDeps.sendCustomerMessage).not.toHaveBeenCalled();

    const arrivedDeps = baseDeps(makeFakeDb(baseFixture({ arrivedText: { id: 'sms-arrived' } })));
    expect(await handleSms30007Fallback({ sid: 'SMa', status: 'undelivered', errorCode: '30007' }, arrivedDeps))
      .toEqual({ action: 'skip_visit', reason: 'tech_arrived_already_sent' });
    expect(arrivedDeps.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('skips non-en-route messages, disabled prefs, and unmatched phone', async () => {
    const nonEnRoute = baseFixture();
    nonEnRoute.smsRow.message_type = 'service_complete_annual_prepay';
    nonEnRoute.smsRow.metadata = { template_key: 'service_complete_annual_prepay' };
    const d1 = baseDeps(makeFakeDb(nonEnRoute));
    expect(await handleSms30007Fallback({ sid: 'SMcomp', status: 'undelivered', errorCode: '30007' }, d1))
      .toEqual({ action: 'skip_not_en_route' });
    expect(d1.sendCustomerMessage).not.toHaveBeenCalled();

    const d2 = baseDeps(makeFakeDb(baseFixture()), { getVisitPrefs: async () => ({ tech_en_route: false, sms_enabled: true }) });
    expect(await handleSms30007Fallback({ sid: 'SMpref', status: 'undelivered', errorCode: '30007' }, d2))
      .toEqual({ action: 'skip_prefs_disabled' });
    expect(d2.sendCustomerMessage).not.toHaveBeenCalled();

    const d3 = baseDeps(makeFakeDb(baseFixture()), { resolveIdentityTrust: async () => null });
    expect(await handleSms30007Fallback({ sid: 'SMphone', status: 'undelivered', errorCode: '30007' }, d3))
      .toEqual({ action: 'skip_phone_unmatched' });
    expect(d3.sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('schedules retry when sms_log row has not been inserted yet', async () => {
    const scheduleRetry = jest.fn();
    const res = await handleSms30007Fallback(
      { sid: 'SMrace', status: 'undelivered', errorCode: '30007' },
      baseDeps(makeFakeDb({ smsRow: null }), { scheduleRetry }),
    );
    expect(res).toEqual({ action: 'retry_not_logged' });
    expect(scheduleRetry).toHaveBeenCalledTimes(1);
  });
});
