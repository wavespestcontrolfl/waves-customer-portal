/**
 * Forward-only quote follow-up guards (GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE) and
 * automated-draft requested-service prefill (owner 2026-12-04 "ok go").
 *
 * Uses the REAL feature-gates module (mutating process.env inside try/finally)
 * so this suite tests live call-time gate parsing without adding a gate mock.
 */

jest.mock('../models/db', () => {
  const calls = [];
  const mockDb = jest.fn((table) => {
    const rec = { table, wheres: [], raws: [], joins: [], whereNotIns: [], groupWheres: [], groupRaws: [] };
    calls.push(rec);
    const q = {};
    const record = (name, store) => jest.fn((...args) => { rec[store].push([name, ...args]); return q; });
    q.leftJoin = record('leftJoin', 'joins');
    q.join = record('join', 'joins');
    q.whereNotIn = record('whereNotIn', 'whereNotIns');
    q.whereRaw = record('whereRaw', 'raws');
    q.whereNot = record('whereNot', 'wheres');
    q.whereNotNull = record('whereNotNull', 'wheres');
    q.orderBy = jest.fn(() => q);
    q.limit = jest.fn(() => q);
    q.select = jest.fn(() => q);
    q.where = jest.fn((...args) => {
      if (typeof args[0] === 'function') {
        const sub = {
          whereNull: (...a) => { rec.groupWheres.push(['whereNull', ...a]); return sub; },
          orWhere: (...a) => { rec.groupWheres.push(['orWhere', ...a]); return sub; },
          orWhereNotIn: (...a) => { rec.groupWheres.push(['orWhereNotIn', ...a]); return sub; },
          where: (...a) => { rec.groupWheres.push(['where', ...a]); return sub; },
        };
        args[0].call(sub, sub);
        return q;
      }
      rec.wheres.push(args);
      return q;
    });
    q.andWhere = jest.fn((fn) => {
      const g = {
        where: (...a) => { rec.groupWheres.push(['where', ...a]); return g; },
        orWhere: (...a) => { rec.groupWheres.push(['orWhere', ...a]); return g; },
        orWhereRaw: (...a) => { rec.groupRaws.push(['orWhereRaw', ...a]); return g; },
      };
      if (typeof fn === 'function') fn.call(g);
      return q;
    });
    q.first = jest.fn(() => q);
    q.then = (resolve, reject) => {
      try {
        const val = typeof mockDb._rows === 'function' ? mockDb._rows(table, rec) : null;
        if (val instanceof Error) return Promise.reject(val).then(resolve, reject);
        return Promise.resolve(val ?? null).then(resolve, reject);
      } catch (e) {
        return Promise.reject(e).then(resolve, reject);
      }
    };
    return q;
  });
  mockDb._calls = calls;
  mockDb._rows = null;
  mockDb.raw = jest.fn((x) => x);
  return mockDb;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(async () => ({ sent: true })),
  redactEmailAddresses: jest.fn((s) => s),
}));
jest.mock('../services/email/gmail-client', () => ({}));
jest.mock('../config/twilio-numbers', () => ({ getOutboundNumber: jest.fn(() => '+19415550100') }));

const db = require('../models/db');
const { estimateFollowupGuardsSinceDate } = require('../config/feature-gates');
const {
  estimateFollowupGuardsActiveFor,
  immutableFirstDeliveryMs,
} = require('../services/estimate-followup-guards-cutoff');
const { customerConvertedSince } = require('../services/estimate-conversion-guard');
const { leadConvertedSince, phoneConvertedSince } = require('../services/estimate-conversion-since');
const { _private: followupPrivate } = require('../services/estimate-follow-up');
const { draftRequestedServicesFromEstimate } = require('../services/estimate-draft-requested-services');

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  db._calls.length = 0;
  db._rows = null;
});

describe('GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE parsing & forward-only cutoff', () => {
  test('returns null when unset, blank, missing offset, or invalid calendar date', () => {
    expect(estimateFollowupGuardsSinceDate({})).toBeNull();
    expect(estimateFollowupGuardsSinceDate({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: '' })).toBeNull();
    expect(estimateFollowupGuardsSinceDate({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: 'true' })).toBeNull();
    expect(estimateFollowupGuardsSinceDate({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: '2026-12-04T15:00:00' })).toBeNull();
    expect(estimateFollowupGuardsSinceDate({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: '2026-02-30T15:00:00Z' })).toBeNull();
  });

  test('activates only for estimates with immutable firstDeliveredAt >= cutoff (ignores mutable sent_at and viewed_at)', () => {
    const cutoff = '2026-12-04T20:00:00Z';
    expect(estimateFollowupGuardsSinceDate({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: cutoff }).toISOString()).toBe('2026-12-04T20:00:00.000Z');

    const preCutoffResent = {
      created_at: '2026-12-01T12:00:00Z',
      sent_at: '2026-12-05T12:00:00Z',
      viewed_at: '2026-12-05T12:30:00Z',
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T13:00:00.000Z' } },
    };
    expect(estimateFollowupGuardsActiveFor(preCutoffResent, { GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: cutoff })).toBe(false);

    const missingDeliveryStamp = {
      created_at: '2026-12-04T21:00:00Z',
      sent_at: '2026-12-04T21:05:00Z',
      viewed_at: '2026-12-04T21:10:00Z',
      estimate_data: {},
    };
    expect(immutableFirstDeliveryMs(missingDeliveryStamp)).toBeNull();
    expect(estimateFollowupGuardsActiveFor(missingDeliveryStamp, { GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: cutoff })).toBe(false);

    const postCutoff = {
      created_at: '2026-12-04T19:00:00Z',
      sent_at: '2026-12-06T14:00:00Z',
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-04T20:05:00.000Z' } },
    };
    expect(estimateFollowupGuardsActiveFor(postCutoff, { GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: cutoff })).toBe(true);

    // Website quote wizard texted before cutoff, then staff resent after cutoff:
    // earliest verified delivery (websiteLinkText.at) wins — never activates retroactively.
    const webBeforeCutoffStaffAfter = {
      created_at: '2026-12-01T12:00:00Z',
      sent_at: '2026-12-05T12:00:00Z',
      estimate_data: {
        websiteLinkText: { at: '2026-12-01T12:05:00.000Z' },
        deliveryState: { firstDeliveredAt: '2026-12-05T12:00:00.000Z' },
      },
    };
    expect(immutableFirstDeliveryMs(webBeforeCutoffStaffAfter)).toBe(Date.parse('2026-12-01T12:05:00.000Z'));
    expect(estimateFollowupGuardsActiveFor(webBeforeCutoffStaffAfter, { GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: cutoff })).toBe(false);

    // Legacy quote viewed before cutoff with a later post-cutoff resend writing firstDeliveredAt:
    // earlier delivery evidence vetoes activation so pre-resend replies are never discarded.
    const legacyViewedBeforeCutoff = {
      created_at: '2026-11-20T12:00:00Z',
      viewed_at: '2026-11-21T15:00:00Z',
      sent_at: '2026-12-05T12:00:00Z',
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-05T12:00:00.000Z' } },
    };
    expect(estimateFollowupGuardsActiveFor(legacyViewedBeforeCutoff, { GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: cutoff })).toBe(false);

    // Unviewed pre-tracking legacy quote (created before 2026-08-15) resent after cutoff:
    // stays outside the gate conservatively so resend never discards earlier replies.
    const unviewedPreTrackingResent = {
      created_at: '2026-08-10T12:00:00Z',
      viewed_at: null,
      sent_at: '2026-12-05T12:00:00Z',
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-05T12:00:00.000Z' } },
    };
    expect(estimateFollowupGuardsActiveFor(unviewedPreTrackingResent, { GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: cutoff })).toBe(false);
  });
});

describe('Bug 1 guard: excludePastOrCompletedAssessments in customerConvertedSince & phoneConvertedSince', () => {
  const CUTOFF = '2026-12-04T12:00:00Z';
  const POST_EST = {
    id: 'est-post-1',
    customer_id: 'cust-1',
    created_at: '2026-12-04T13:00:00Z',
    estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-04T14:00:00.000Z' } },
  };
  const PRE_EST = {
    id: 'est-pre-1',
    customer_id: 'cust-1',
    created_at: '2026-12-01T13:00:00Z',
    estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T14:00:00.000Z' } },
  };

  test('cutoff unset or pre-cutoff estimate keeps legacy scheduled_services query without assessment exclusion', async () => {
    await withEnv({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: undefined }, async () => {
      db._rows = (table) => (table === 'scheduled_services' ? { id: 'visit-1' } : null);
      const res = await customerConvertedSince(POST_EST);
      expect(res).toEqual({ converted: true, reason: 'appointment-booked' });
      const schedCall = db._calls.find((c) => c.table === 'scheduled_services');
      expect(schedCall.joins).toHaveLength(0);
      expect(schedCall.raws).toHaveLength(0);
    });

    db._calls.length = 0;
    await withEnv({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF }, async () => {
      db._rows = (table) => (table === 'scheduled_services' ? { id: 'visit-1' } : null);
      const res = await customerConvertedSince(PRE_EST);
      expect(res).toEqual({ converted: true, reason: 'appointment-booked' });
      const schedCall = db._calls.find((c) => c.table === 'scheduled_services');
      expect(schedCall.joins).toHaveLength(0);
      expect(schedCall.raws).toHaveLength(0);
    });
  });

  test('post-cutoff estimate separates paid visits from upcoming free assessments (past/completed assessments never convert; upcoming returns temporary upcoming-assessment hold)', async () => {
    await withEnv({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF }, async () => {
      db._rows = () => null;
      const res = await customerConvertedSince(POST_EST);
      expect(res).toEqual({ converted: false });

      const schedCalls = db._calls.filter((c) => c.table === 'scheduled_services');
      expect(schedCalls).toHaveLength(2);
      // Query 1: paid/non-assessment bookings via excludeAssessmentBookings
      expect(schedCalls[0].joins).toEqual([['leftJoin', 'services', 'services.id', 'scheduled_services.service_id']]);
      expect(schedCalls[0].raws).toHaveLength(1);
      expect(schedCalls[0].raws[0][1]).toContain('NOT (CASE WHEN');
      expect(schedCalls[0].raws[0][2]).toContain('lawn_inspection');
      expect(schedCalls[0].raws[0][2].join('|').toLowerCase()).not.toContain('wdo');
      // Query 2: upcoming free assessment hold via scopeToUpcomingAssessments
      // Must NOT filter by created_at >= est.created_at (pre-draft flow books assessment first)
      // and must include NULL status alongside NOT IN terminal statuses.
      expect(schedCalls[1].joins).toEqual([['leftJoin', 'services', 'services.id', 'scheduled_services.service_id']]);
      expect(schedCalls[1].wheres.some((w) => w[0] === 'scheduled_services.created_at')).toBe(false);
      expect(schedCalls[1].groupWheres).toContainEqual(['whereNull', 'scheduled_services.status']);
      expect(schedCalls[1].raws).toHaveLength(1);
      expect(schedCalls[1].raws[0][1]).toContain("!= 'completed'");
      expect(schedCalls[1].raws[0][1]).toContain('NOT COALESCE(?? < ?, false)');
    });

    db._calls.length = 0;
    await withEnv({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF }, async () => {
      let schedIdx = 0;
      db._rows = (table) => {
        if (table !== 'scheduled_services') return null;
        schedIdx += 1;
        return schedIdx === 2 ? { id: 'upcoming-assess-1' } : null;
      };
      const res = await customerConvertedSince(POST_EST);
      expect(res).toEqual({ converted: true, reason: 'upcoming-assessment' });
    });
  });

  test('phoneConvertedSince separates paid bookings from upcoming free assessments when post-cutoff estimate is passed', async () => {
    await withEnv({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF }, async () => {
      let schedIdx = 0;
      db._rows = (table) => {
        if (table !== 'scheduled_services as ss') return null;
        schedIdx += 1;
        return schedIdx === 2 ? { id: 'upcoming-phone-assess' } : null;
      };
      const res = await phoneConvertedSince('+19415550199', POST_EST.created_at, POST_EST);
      expect(res).toEqual({ converted: true, reason: 'upcoming-assessment' });
      const schedCalls = db._calls.filter((c) => c.table === 'scheduled_services as ss');
      expect(schedCalls).toHaveLength(2);
      expect(schedCalls[0].joins).toContainEqual(['leftJoin', 'services as s', 's.id', 'ss.service_id']);
      expect(schedCalls[0].raws.some(([, sql]) => sql.includes('NOT (CASE WHEN'))).toBe(true);
      expect(schedCalls[1].raws.some(([, sql]) => sql.includes("!= 'completed'") && sql.includes('NOT COALESCE(?? < ?, false)'))).toBe(true);
    });
  });

  test('leadConvertedSince passes delivery stamp through to customerConvertedSince for post-cutoff lead-only estimates', async () => {
    await withEnv({ GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF }, async () => {
      db._rows = (table) => (table === 'leads' ? { id: 'lead-1', status: 'contacted', customer_id: 'cust-9', converted_at: null } : null);
      const res = await leadConvertedSince('lead-1', { ...POST_EST, customer_id: null });
      expect(res).toEqual({ converted: false });
      const schedCalls = db._calls.filter((c) => c.table === 'scheduled_services');
      expect(schedCalls).toHaveLength(2);
      expect(schedCalls[0].joins).toEqual([['leftJoin', 'services', 'services.id', 'scheduled_services.service_id']]);
    });
  });
});

describe('Bug 2 guard: replyPauseWindowStart anchors to immutable firstDeliveredAt after cutoff', () => {
  const NOW_MS = Date.parse('2026-12-06T12:00:00Z');
  const CUTOFF = '2026-12-04T12:00:00Z';
  const CREATED = '2026-12-04T13:00:00.000Z';
  const FIRST_DELIVERED = '2026-12-04T17:30:00.000Z';
  const RESENT = '2026-12-05T15:00:00.000Z';

  let nowSpy;
  beforeEach(() => {
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
  });
  afterEach(() => {
    nowSpy.mockRestore();
  });

  function makeEst(overrides = {}) {
    return {
      id: 'est-reply-1',
      customer_id: 'cust-1',
      customer_phone: '+19415550142',
      customer_email: 'prospect@example.invalid',
      created_at: CREATED,
      sent_at: RESENT,
      viewed_at: '2026-12-04T18:00:00.000Z',
      estimate_data: { deliveryState: { firstDeliveredAt: FIRST_DELIVERED } },
      ...overrides,
    };
  }

  test('when GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE is unset, clamps to created_at (legacy Nov 21 behavior)', async () => {
    await withEnv({
      GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE: 'true',
      GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: undefined,
    }, async () => {
      db._rows = () => null;
      await followupPrivate.hasRepliedRecently(makeEst(), 14, { sinceEstimate: true });
      const msgCall = db._calls.find((c) => c.table === 'messages');
      const createdFilter = msgCall.wheres.find((w) => w[0] === 'messages.created_at' && w[1] === '>=');
      expect(createdFilter[2].toISOString()).toBe(CREATED);
      const emailCall = db._calls.find((c) => c.table === 'emails');
      expect(emailCall.wheres.find((w) => w[0] === 'emails.received_at' && w[1] === '>=')[2].toISOString()).toBe(CREATED);
    });
  });

  test('when post-cutoff, anchors to immutable firstDeliveredAt (ignores pre-send inquiry text, ignores later resend sent_at)', async () => {
    await withEnv({
      GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE: 'true',
      GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF,
    }, async () => {
      db._rows = () => null;
      await followupPrivate.hasRepliedRecently(makeEst(), 14, { sinceEstimate: true });
      const msgCall = db._calls.find((c) => c.table === 'messages');
      const createdFilter = msgCall.wheres.find((w) => w[0] === 'messages.created_at' && w[1] === '>=');
      // Must equal FIRST_DELIVERED — neither CREATED (13:00) nor mutable RESENT (next day 15:00)
      expect(createdFilter[2].toISOString()).toBe(FIRST_DELIVERED);
      const emailCall = db._calls.find((c) => c.table === 'emails');
      expect(emailCall.wheres.find((w) => w[0] === 'emails.received_at' && w[1] === '>=')[2].toISOString()).toBe(FIRST_DELIVERED);
    });
  });

  test('anchors to earlier websiteLinkText.at when both website text and later staff firstDeliveredAt exist', async () => {
    const WEB_TEXT_AT = '2026-12-04T14:15:00.000Z';
    await withEnv({
      GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE: 'true',
      GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF,
    }, async () => {
      db._rows = () => null;
      await followupPrivate.hasRepliedRecently(
        makeEst({
          estimate_data: {
            websiteLinkText: { at: WEB_TEXT_AT },
            deliveryState: { firstDeliveredAt: FIRST_DELIVERED },
          },
        }),
        14,
        { sinceEstimate: true },
      );
      const msgCall = db._calls.find((c) => c.table === 'messages');
      const createdFilter = msgCall.wheres.find((w) => w[0] === 'messages.created_at' && w[1] === '>=');
      expect(createdFilter[2].toISOString()).toBe(WEB_TEXT_AT);
    });
  });

  test('when deliveryState.firstDeliveredAt is absent, fails closed to created_at (never uses viewed_at or sent_at)', async () => {
    await withEnv({
      GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE: 'true',
      GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF,
    }, async () => {
      db._rows = () => null;
      await followupPrivate.hasRepliedRecently(makeEst({ estimate_data: {} }), 14, { sinceEstimate: true });
      const msgCall = db._calls.find((c) => c.table === 'messages');
      const createdFilter = msgCall.wheres.find((w) => w[0] === 'messages.created_at' && w[1] === '>=');
      expect(createdFilter[2].toISOString()).toBe(CREATED);
    });
  });

  test('multi-estimate customer still keeps the full 14-day reply pause', async () => {
    await withEnv({
      GATE_ESTIMATE_REPLY_PAUSE_SINCE_ESTIMATE: 'true',
      GATE_ESTIMATE_FOLLOWUP_GUARDS_SINCE: CUTOFF,
    }, async () => {
      db._rows = (table) => (table === 'estimates' ? { id: 'other-sent-est' } : null);
      await followupPrivate.hasRepliedRecently(makeEst(), 14, { sinceEstimate: true });
      const msgCall = db._calls.find((c) => c.table === 'messages');
      const createdFilter = msgCall.wheres.find((w) => w[0] === 'messages.created_at' && w[1] === '>=');
      expect(createdFilter[2].getTime()).toBe(NOW_MS - 14 * 86400000);
    });
  });
});

describe('Bug 3: draftRequestedServicesFromEstimate (automated drafts with null inputs)', () => {
  test('maps structured lead_webhook lawn + pest bundle', () => {
    const out = draftRequestedServicesFromEstimate(
      { service_interest: 'Pest Control + Lawn Care' },
      {
        services: { lawn: { tier: 'enhanced', track: 'st_augustine' }, pest: { frequency: 'quarterly' } },
      },
    );
    expect(out).toEqual({ svcLawn: true, svcPest: true });
  });

  test('maps structured lawn-only lead_webhook draft without checking svcPest', () => {
    const out = draftRequestedServicesFromEstimate(
      { service_interest: 'Recurring Lawn Care' },
      {
        automation: { draftEstimateAutomation: { services: { lawn: { tier: 'enhanced' } } } },
        manualQuoteLines: [{ service: 'lawn_care', reason: 'low_confidence_turf_requires_field_verification' }],
      },
    );
    expect(out).toEqual({ svcLawn: true });
  });

  test('maps one-time lawn + one-time pest and quote_wizard termite monitoring', () => {
    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'One-Time Pest Control + One-Time Lawn Care' },
        { services: { oneTimePest: {}, oneTimeLawn: {} } },
      ),
    ).toEqual({ svcOnetimePest: true, svcOnetimeLawn: true });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Termite Monitoring' },
        { services: { termiteBait: {} } },
      ),
    ).toEqual({ svcTermiteBait: true, termitePlan: 'annual_monitoring' });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: '' },
        {
          automation: {
            draftEstimateAutomation: {
              engineInput: { services: { lawn: { tier: 'enhanced' }, pest: { enabled: false } } },
            },
          },
        },
      ),
    ).toEqual({ svcLawn: true });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: '' },
        { engineInputs: { services: { termiteBait: {} } } },
      ),
    ).toEqual({ svcTermiteBait: true, termitePlan: 'annual_monitoring' });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Pest Control + Termite Monitoring + Wasp Removal' },
        {
          services: {
            pest: { frequency: 'quarterly' },
            termite: { system: 'trelona', monitoringTier: 'basic' },
            stinging: { species: 'PAPER_WASP', tier: 2, removal: 'NONE' },
          },
        },
      ),
    ).toEqual({ svcPest: true, svcTermiteBait: true, termitePlan: 'annual_monitoring', svcWasp: true });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: '' },
        {
          engineResult: {
            lineItems: [
              { service: 'termite_bait' },
              { service: 'stinging_insect' },
              { service: 'palm_injection' },
            ],
          },
        },
      ),
    ).toEqual({ svcTermiteBait: true, termitePlan: 'annual_monitoring', svcWasp: true, svcInjection: true });
  });

  test('preserves otLawnType for lawnPestControl/oneTimeLawn, distinguishes mosquito misting, and separates fire ant area add-ons from standalone', () => {
    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Lawn Pest Control' },
        { services: { lawnPestControl: { track: 'st_augustine' } } },
      ),
    ).toEqual({ svcOnetimeLawn: true, otLawnType: 'PEST' });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'One-Time Weed Control' },
        { services: { oneTimeLawn: { treatmentType: 'weed' } } },
      ),
    ).toEqual({ svcOnetimeLawn: true, otLawnType: 'WEED' });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Mosquito Misting System' },
        { services: { mosquitoMisting: {} } },
      ),
    ).toEqual({ svcMisting: true });
    expect(
      draftRequestedServicesFromEstimate({ service_interest: 'Mosquito Misting System' }, {}),
    ).toEqual({ svcMisting: true });

    // Area add-on fire ant line carrying addOnKey restores areaAddOns, NOT standalone svcFireAnt
    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Lawn Care + Fire Ant Treatment' },
        {
          services: { lawn: { tier: 'enhanced' } },
          engineResult: {
            lineItems: [
              { service: 'lawn_care' },
              { service: 'area_addon_fire_ant_yard', addOnKey: 'fire_ant_yard', areaSqFt: 5000, visitContext: 'sameTripAddOn' },
            ],
          },
        },
      ),
    ).toEqual({
      svcLawn: true,
      areaAddOns: [{ key: 'fire_ant_yard', areaSqFt: 5000 }],
      areaAddOnVisit: 'sameTripAddOn',
    });

    // Standalone services.fireAnt keeps svcFireAnt without duplicating into areaAddOns
    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Fire Ant Treatment' },
        {
          services: { fireAnt: { areaSqFt: 5000 } },
          engineResult: {
            lineItems: [{ service: 'area_addon_fire_ant_yard', addOnKey: 'fire_ant_yard', areaSqFt: 5000 }],
          },
        },
      ),
    ).toEqual({ svcFireAnt: true });

    // German roach cleanout restores subtype + severity; attached pest_initial_roach restores plan modifier (not standalone svcRoach)
    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'German Roach Cleanout' },
        { services: { germanRoach: { severity: 'moderate' } } },
      ),
    ).toEqual({ svcRoach: true, roachType: 'GERMAN', germanRoachSeverity: 'moderate' });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Pest Control' },
        {
          services: { pest: { frequency: 'quarterly' } },
          engineResult: {
            lineItems: [
              { service: 'pest_control' },
              { service: 'pest_initial_roach', standalone: false, roachType: 'regular' },
            ],
          },
        },
      ),
    ).toEqual({ svcPest: true, roachModifier: 'REGULAR' });

    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Cockroach Treatment' },
        {
          engineResult: {
            lineItems: [{ service: 'pest_initial_roach', standalone: true, roachType: 'regular' }],
          },
        },
      ),
    ).toEqual({ svcRoach: true, roachType: 'REGULAR' });

    // Catalog request shape emits services.pestInitialRoach without standalone flag
    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Cockroach Treatment' },
        { services: { pestInitialRoach: { roachType: 'regular' } } },
      ),
    ).toEqual({ svcRoach: true, roachType: 'REGULAR' });

    // Compact pest_initial_roach line without roachType preserves request-derived GERMAN modifier
    expect(
      draftRequestedServicesFromEstimate(
        { service_interest: 'Pest Control' },
        {
          services: { pest: { frequency: 'quarterly', roachType: 'german' } },
          engineResult: { lineItems: [{ service: 'pest_control' }, { service: 'pest_initial_roach' }] },
        },
      ),
    ).toEqual({ svcPest: true, roachModifier: 'GERMAN' });
  });

  test('text fallback reuses negation- and manual-scope-aware intake mapper', () => {
    expect(
      draftRequestedServicesFromEstimate({ service_interest: 'Recurring Lawn Care + Tree & Shrub' }, {}),
    ).toEqual({ svcLawn: true, svcTs: true });
    expect(
      draftRequestedServicesFromEstimate({ service_interest: 'One-Time Lawn Weed Treatment' }, {}),
    ).toEqual({ svcOnetimeLawn: true, otLawnType: 'WEED' });
    // Negated or manual-scope requests stay null instead of selecting wrong checkboxes
    expect(draftRequestedServicesFromEstimate({ service_interest: 'no pest control' }, {})).toBeNull();
    expect(draftRequestedServicesFromEstimate({ service_interest: 'One-Time Termite Treatment' }, {})).toBeNull();
    expect(draftRequestedServicesFromEstimate({ service_interest: '' }, {})).toBeNull();
  });
});
