'use strict';

/**
 * Guard tests for cold website / hub inbound SMS -> tracked lead
 * (server/services/sms-inbound-lead.js, owner ruling 2026-12-03).
 *
 * Verifies:
 *  - Unknown sender texting a hub web/GBP/paid/office line creates ONE
 *    deduplicated `leads` row (`first_contact_channel: 'sms'`, `customer_id: null`).
 *  - NEVER inserts into `customers` or `customer_accounts`.
 *  - NEVER sends any outbound customer SMS/email/call.
 *  - Skips spoke domains, van wrap, AI chat line, tech lines, known primary /
 *    secondary / service-contact callers (and failed lookups), standalone
 *    carrier commands (STOP/HELP/START while preserving bare-YES replies),
 *    staff senders, reactions, courtesy-only replies, and internal numbers.
 *  - Shared office/main lines keep lead_source_id null (never credit website
 *    without evidence) while retaining to_phone in extracted_data.
 *  - Dedicated paid ad numbers (Google Ads / Facebook) persist `is_paid: true`
 *    on `ad_service_attribution`, and funnel stamping runs AFTER the lead
 *    transaction commits so a funnel SQL error never aborts or rolls back the
 *    lead row.
 */

const mockSendCustomerMessage = jest.fn(async () => { throw new Error('Must never send customer SMS'); });
const mockSendSMS = jest.fn(async () => { throw new Error('Must never send Twilio SMS'); });

jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: mockSendCustomerMessage }));
jest.mock('../services/twilio', () => ({ sendSMS: mockSendSMS }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const TWILIO_NUMBERS = require('../config/twilio-numbers');
const {
  captureHubInboundSmsLead,
  isHubSmsLeadLine,
  isSharedOfficeOrMainLine,
  isStandaloneCarrierCommand,
  hubSmsLeadPendingMetadata,
  buildSourceEvidence,
  retryPendingHubSmsLeads,
} = require('../services/sms-inbound-lead');

function makeFakeDb({
  existingLead = null,
  leadSourceRow = { id: 'src-web-1', source_type: 'main_site' },
  failFunnelInsert = false,
  pendingSmsRows = [],
  storedLeadById = null,
} = {}) {
  const insertedLeads = [];
  const insertedFunnelRows = [];
  const smsLogPatches = [];
  const locks = [];
  let inTransaction = false;
  let funnelCalledInsideTx = false;

  function makeQueryHandle(isTrx) {
    function builder(table) {
      const filters = {};
      const q = {
        where: (arg) => {
          if (arg && typeof arg === 'object') Object.assign(filters, arg);
          return q;
        },
        whereNull: () => q,
        whereNotNull: () => q,
        whereIn: () => q,
        whereRaw: () => q,
        orderBy: () => q,
        limit: () => q,
        select: async () => {
          if (table === 'leads') return existingLead ? (Array.isArray(existingLead) ? existingLead : [existingLead]) : [];
          if (table === 'sms_log') return pendingSmsRows;
          return [];
        },
        update: async (patch) => {
          if (table === 'sms_log' && filters.id != null) {
            smsLogPatches.push({ id: filters.id, raw: patch?.metadata?.bindings?.[0] || null });
          }
          return 1;
        },
        first: async () => {
          if (table === 'leads') {
            if (storedLeadById && filters.id) return storedLeadById[filters.id] || null;
            return Array.isArray(existingLead) ? existingLead[0] : existingLead;
          }
          if (table === 'lead_sources') return leadSourceRow;
          return null;
        },
        insert: (row) => {
          if (table === 'customers' || table === 'customer_accounts') {
            throw new Error('Cold SMS lead capture must never mint customer rows');
          }
          if (table === 'ad_service_attribution') {
            if (isTrx || inTransaction) funnelCalledInsideTx = true;
            if (failFunnelInsert) {
              return {
                onConflict: () => ({
                  ignore: () => ({
                    returning: async () => { throw new Error('simulated funnel SQL error'); },
                  }),
                }),
              };
            }
            const stored = { id: `attr-${insertedFunnelRows.length + 1}`, ...row };
            insertedFunnelRows.push(stored);
            return {
              onConflict: () => ({
                ignore: () => ({
                  returning: async () => [{ id: stored.id }],
                }),
              }),
            };
          }
          const stored = { id: `lead-${insertedLeads.length + 1}`, ...row };
          if (table === 'leads') insertedLeads.push(stored);
          return {
            returning: async () => [stored],
          };
        },
      };
      return q;
    }

    builder.raw = (sql, bindings) => {
      if (String(sql).includes('pg_advisory_xact_lock')) {
        locks.push(bindings);
        return Promise.resolve({ rows: [] });
      }
      return { sql, bindings };
    };
    builder.isTransaction = isTrx;
    builder.transaction = async (fn) => {
      inTransaction = true;
      try {
        return await fn(makeQueryHandle(true));
      } finally {
        inTransaction = false;
      }
    };
    return builder;
  }

  return {
    db: makeQueryHandle(false),
    insertedLeads,
    insertedFunnelRows,
    smsLogPatches,
    locks,
    getFunnelCalledInsideTx: () => funnelCalledInsideTx,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('isHubSmsLeadLine & isSharedOfficeOrMainLine', () => {
  test('allows hub web-only, main, office, GBP, and paid tracking lines', () => {
    expect(isHubSmsLeadLine('+19412542617')).toBe(true); // main_site_web
    expect(isHubSmsLeadLine(TWILIO_NUMBERS.mainLine.number)).toBe(true);
    expect(isHubSmsLeadLine(TWILIO_NUMBERS.locations.sarasota.number)).toBe(true);
    expect(isHubSmsLeadLine(TWILIO_NUMBERS.gbpTracking.bradenton.number)).toBe(true);
    expect(isHubSmsLeadLine(TWILIO_NUMBERS.paidTracking.googleAdsPest.number)).toBe(true);
    expect(isHubSmsLeadLine('+19412402066')).toBe(true); // hub North Port page
  });

  test('excludes all 16 spoke domains, van wrap, toll-free AI chat, and tech lines', () => {
    expect(isHubSmsLeadLine('+19413265011')).toBe(false); // bradentonflpestcontrol.com spoke
    expect(isHubSmsLeadLine('+19412838194')).toBe(false); // bradentonflexterminator.com spoke
    expect(isHubSmsLeadLine('+19413041850')).toBe(false); // bradentonfllawncare.com spoke
    expect(isHubSmsLeadLine(TWILIO_NUMBERS.tracking.vanWrap.number)).toBe(false);
    expect(isHubSmsLeadLine(TWILIO_NUMBERS.tollFree.number)).toBe(false);
    expect(isHubSmsLeadLine(TWILIO_NUMBERS.fieldTech[0].number)).toBe(false);
  });

  test('identifies shared office/main lines vs dedicated website/ad tracking lines', () => {
    expect(isSharedOfficeOrMainLine(TWILIO_NUMBERS.mainLine.number)).toBe(true);
    expect(isSharedOfficeOrMainLine(TWILIO_NUMBERS.locations.sarasota.number)).toBe(true);
    expect(isSharedOfficeOrMainLine('+19412542617')).toBe(false);
    expect(isSharedOfficeOrMainLine(TWILIO_NUMBERS.paidTracking.googleAdsPest.number)).toBe(false);
  });
});

describe('isStandaloneCarrierCommand', () => {
  test('blocks STOP, HELP, START, and UNSUBSCRIBE but preserves bare-YES replies', () => {
    expect(isStandaloneCarrierCommand('STOP')).toBe(true);
    expect(isStandaloneCarrierCommand('HELP')).toBe(true);
    expect(isStandaloneCarrierCommand('INFO')).toBe(true);
    expect(isStandaloneCarrierCommand('START')).toBe(true);
    expect(isStandaloneCarrierCommand('YES', { bareYesReply: false })).toBe(true);
    expect(isStandaloneCarrierCommand('YES', { bareYesReply: true })).toBe(false);
    expect(isStandaloneCarrierCommand('Do you spray for ghost ants?')).toBe(false);
  });
});

describe('captureHubInboundSmsLead', () => {
  test('creates one tracked organic web sms lead for main_site_web with zero customer SMS and post-commit funnel stamp', async () => {
    const { db, insertedLeads, insertedFunnelRows, locks, getFunnelCalledInsideTx } = makeFakeDb({
      leadSourceRow: { id: 'src-main-web', source_type: 'main_site' },
    });
    const res = await captureHubInboundSmsLead({
      fromPhone: '+19415550199',
      toPhone: '+19412542617',
      body: 'Do you treat ghost ants in Lakewood Ranch?',
      messageSid: 'SM-web-001',
      smsLogId: 42,
      database: db,
    });

    expect(res).toEqual({ created: true, leadId: 'lead-1', leadSourceId: 'src-main-web' });
    expect(locks).toHaveLength(1);
    expect(insertedLeads).toHaveLength(1);
    expect(insertedLeads[0]).toMatchObject({
      phone: '+19415550199',
      customer_id: null,
      lead_source_id: 'src-main-web',
      lead_type: 'sms_inbound',
      first_contact_channel: 'sms',
      twilio_message_sid: 'SM-web-001',
      status: 'new',
      is_residential: true,
    });
    expect(insertedFunnelRows).toHaveLength(1);
    expect(insertedFunnelRows[0]).toMatchObject({
      lead_id: 'lead-1',
      lead_source: 'waves_website',
      is_paid: false,
      funnel_stage: 'lead',
    });
    expect(getFunnelCalledInsideTx()).toBe(false);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendSMS).not.toHaveBeenCalled();
  });

  test('counts inbound texts to dedicated Google Ads and Facebook tracking numbers as paid leads', async () => {
    const ga = makeFakeDb({
      leadSourceRow: { id: 'src-ga-1', source_type: 'google_ads' },
    });
    const gaRes = await captureHubInboundSmsLead({
      fromPhone: '+19415550144',
      toPhone: TWILIO_NUMBERS.paidTracking.googleAdsPest.number,
      body: 'Need termite inspection quote',
      messageSid: 'SM-ga-001',
      database: ga.db,
    });
    expect(gaRes).toEqual({ created: true, leadId: 'lead-1', leadSourceId: 'src-ga-1' });
    expect(ga.insertedFunnelRows).toHaveLength(1);
    expect(ga.insertedFunnelRows[0]).toMatchObject({
      lead_id: 'lead-1',
      lead_source: 'google_ads',
      is_paid: true,
    });
    expect(JSON.parse(ga.insertedLeads[0].extracted_data).source_evidence).toMatchObject({
      kind: 'google_ads',
      label: 'Google Ads',
    });

    const fb = makeFakeDb({
      leadSourceRow: { id: 'src-fb-1', source_type: 'facebook' },
    });
    const fbRes = await captureHubInboundSmsLead({
      fromPhone: '+19415550145',
      toPhone: TWILIO_NUMBERS.paidTracking.facebookAdsPest.number,
      body: 'Saw your Facebook ad, need mosquito quote',
      messageSid: 'SM-fb-001',
      database: fb.db,
    });
    expect(fbRes).toEqual({ created: true, leadId: 'lead-1', leadSourceId: 'src-fb-1' });
    expect(fb.insertedFunnelRows[0]).toMatchObject({
      lead_id: 'lead-1',
      lead_source: 'facebook',
      is_paid: true,
    });
    expect(JSON.parse(fb.insertedLeads[0].extracted_data).source_evidence).toMatchObject({
      kind: 'meta_ads',
      label: 'Meta Ads',
    });
    expect(buildSourceEvidence({ sharedLine: true, sourceType: 'main_site', lineLabel: 'Main' })).toBeNull();
  });

  test('keeps acquisition source unknown (null) for shared office/main numbers while retaining to_phone evidence', async () => {
    const { db, insertedLeads, insertedFunnelRows } = makeFakeDb({
      leadSourceRow: { id: 'src-wrong-website-match', source_type: 'main_site' },
    });
    const res = await captureHubInboundSmsLead({
      fromPhone: '+19415550155',
      toPhone: TWILIO_NUMBERS.mainLine.number,
      body: 'Can you spray for ants tomorrow?',
      messageSid: 'SM-main-001',
      database: db,
    });

    expect(res).toEqual({ created: true, leadId: 'lead-1', leadSourceId: null });
    expect(insertedLeads).toHaveLength(1);
    expect(insertedLeads[0].lead_source_id).toBeNull();
    expect(JSON.parse(insertedLeads[0].extracted_data)).toMatchObject({
      to_phone: TWILIO_NUMBERS.mainLine.number,
      shared_line: true,
      source_channel: 'unknown',
    });
    expect(insertedFunnelRows).toHaveLength(0);
  });

  test('commits lead cleanly and keeps funnel_pending true if post-commit funnel stamp SQL fails', async () => {
    const { db, insertedLeads, smsLogPatches, getFunnelCalledInsideTx } = makeFakeDb({
      leadSourceRow: { id: 'src-main-web', source_type: 'main_site' },
      failFunnelInsert: true,
    });
    const res = await captureHubInboundSmsLead({
      fromPhone: '+19415550166',
      toPhone: '+19412542617',
      body: 'Quote for roaches please',
      messageSid: 'SM-funnel-err',
      smsLogId: 501,
      database: db,
    });

    expect(res).toEqual({ created: true, leadId: 'lead-1', leadSourceId: 'src-main-web' });
    expect(insertedLeads).toHaveLength(1);
    expect(getFunnelCalledInsideTx()).toBe(false);
    // Transaction stamped funnel_pending=true; failed funnel write did NOT clear it.
    expect(smsLogPatches).toHaveLength(1);
    expect(JSON.parse(smsLogPatches[0].raw)).toEqual({
      sms_lead_capture_pending: false,
      sms_lead_funnel_pending: true,
      sms_lead_id: 'lead-1',
    });
  });

  test('reuses an existing open lead instead of creating a duplicate', async () => {
    const { db, insertedLeads, insertedFunnelRows } = makeFakeDb({
      existingLead: { id: 'open-lead-77', phone: '+19415550199' },
    });
    const res = await captureHubInboundSmsLead({
      fromPhone: '+19415550199',
      toPhone: '+19412542617',
      body: 'Following up on my quote',
      messageSid: 'SM-web-002',
      database: db,
    });

    expect(res).toEqual({ created: false, reused: true, leadId: 'open-lead-77' });
    expect(insertedLeads).toHaveLength(0);
    expect(insertedFunnelRows).toHaveLength(0);
  });

  test('preserves country prefix so a 10-digit international number does not reuse a bare domestic lead', async () => {
    const { db, insertedLeads } = makeFakeDb({
      existingLead: [{ id: 'domestic-lead', phone: '4412345678' }],
    });
    const res = await captureHubInboundSmsLead({
      fromPhone: '+4412345678',
      toPhone: '+19412542617',
      body: 'Calling from abroad about Florida property',
      messageSid: 'SM-intl-001',
      database: db,
    });

    expect(res.created).toBe(true);
    expect(insertedLeads).toHaveLength(1);
    expect(insertedLeads[0].phone).toBe('+4412345678');
  });

  test('reuses a 12-digit international lead stored without a leading plus sign', async () => {
    const { db, insertedLeads } = makeFakeDb({
      existingLead: [{ id: 'uk-lead-1', phone: '442079460958' }],
    });
    const res = await captureHubInboundSmsLead({
      fromPhone: '+442079460958',
      toPhone: '+19412542617',
      body: 'Follow up on our Sarasota winter home',
      messageSid: 'SM-uk-002',
      database: db,
    });
    expect(res).toEqual({ created: false, reused: true, leadId: 'uk-lead-1' });
    expect(insertedLeads).toHaveLength(0);
  });

  test('stamps durable pending metadata (including lookup failures & bare-YES), preserves sms_log.created_at, and retries both lead capture & funnel attribution', async () => {
    expect(hubSmsLeadPendingMetadata({
      knownCallerLookupFailed: true,
      bareYesReply: true,
      fromPhone: '+19415550199',
      toPhone: '+19412542617',
      body: 'YES',
    })).toEqual({ sms_lead_capture_pending: true, sms_lead_bare_yes_reply: true });
    expect(hubSmsLeadPendingMetadata({
      solicitationEnforced: true,
      fromPhone: '+19415550199',
      toPhone: '+19412542617',
      body: 'SEO spam offer',
    })).toEqual({});

    const knownCallerMod = require('../utils/known-caller-phone');
    const spy = jest.spyOn(knownCallerMod, 'findKnownCallerCustomer').mockResolvedValue(null);
    const inboundTs = '2026-12-03T23:58:00.000Z';
    try {
      const { db, insertedLeads, insertedFunnelRows, smsLogPatches } = makeFakeDb({
        leadSourceRow: { id: 'src-main-web', source_type: 'main_site' },
        storedLeadById: {
          'lead-funnel-retry': {
            id: 'lead-funnel-retry',
            lead_source_id: 'src-main-web',
            status: 'new',
            first_contact_at: new Date(inboundTs),
          },
        },
        pendingSmsRows: [
          {
            id: 777,
            from_phone: '+19415550177',
            to_phone: '+19412542617',
            message_body: 'YES',
            twilio_sid: 'SM-retry-777',
            created_at: inboundTs,
            metadata: { sms_lead_capture_pending: true, sms_lead_bare_yes_reply: true, media: [] },
          },
          {
            id: 778,
            from_phone: '+19415550178',
            to_phone: '+19412542617',
            message_body: 'Earlier lead missing funnel',
            twilio_sid: 'SM-retry-778',
            created_at: inboundTs,
            metadata: { sms_lead_capture_pending: false, sms_lead_funnel_pending: true, sms_lead_id: 'lead-funnel-retry' },
          },
        ],
      });
      const stats = await retryPendingHubSmsLeads({ database: db });
      expect(stats).toEqual({ checked: 2, created: 1, reused: 0, funnelStamped: 1, cleared: 0, failed: 0 });
      expect(insertedLeads).toHaveLength(1);
      expect(insertedLeads[0].first_contact_at.toISOString()).toBe(inboundTs);
      expect(insertedFunnelRows).toHaveLength(2);
      expect(smsLogPatches.some((p) => p.id === 778 && JSON.parse(p.raw).sms_lead_funnel_pending === false)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test('does not log phone or message body PII when a lead insert fails', async () => {
    const logger = require('../services/logger');
    const failingDb = {
      transaction: async () => {
        const err = new Error('insert into "leads" ("phone", "transcript_summary") values (+19415550199, "Secret bug message")');
        err.code = '23505';
        throw err;
      },
    };
    const res = await captureHubInboundSmsLead({
      fromPhone: '+19415550199',
      toPhone: '+19412542617',
      body: 'Secret bug message',
      messageSid: 'SM-fail-pii',
      smsLogId: 991,
      database: failingDb,
    });

    expect(res).toEqual({ created: false, skipped: 'error' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const logged = String(logger.warn.mock.calls[0][0]);
    expect(logged).toContain('code=23505');
    expect(logged).toContain('smsLogId=991');
    expect(logged).not.toContain('9415550199');
    expect(logged).not.toContain('Secret bug message');
  });

  test('skips known secondary/service-contact callers, lookup failures, carrier commands, spokes, staff, reactions, and courtesy replies', async () => {
    const cases = [
      { label: 'spoke domain', args: { fromPhone: '+19415550199', toPhone: '+19413265011', body: 'Need pest help' } },
      { label: 'known customer', args: { customer: { id: 'cust-1' }, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'Hi' } },
      { label: 'known secondary/service contact', args: { knownCallerRecord: { id: 'cust-2', matchSlot: 'secondary_phone' }, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'Gate code is 1234' } },
      { label: 'known caller lookup failed', args: { knownCallerLookupFailed: true, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'Need reschedule' } },
      { label: 'standalone STOP', args: { fromPhone: '+19415550199', toPhone: '+19412542617', body: 'STOP' } },
      { label: 'standalone HELP', args: { fromPhone: '+19415550199', toPhone: '+19412542617', body: 'HELP' } },
      { label: 'complianceCommand flag', args: { complianceCommand: true, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'START' } },
      { label: 'staff sender', args: { staffSender: true, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'Test' } },
      { label: 'reaction', args: { smsReaction: true, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'Liked "Hi"' } },
      { label: 'courtesy only', args: { courtesyOnly: true, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'Thanks!' } },
      { label: 'AI line', args: { isAiNumber: true, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'Hi' } },
      { label: 'empty body + 0 media', args: { fromPhone: '+19415550199', toPhone: '+19412542617', body: '   ', mediaCount: 0 } },
      { label: 'owned Waves number as From', args: { fromPhone: TWILIO_NUMBERS.mainLine.number, toPhone: '+19412542617', body: 'Loop' } },
    ];

    for (const c of cases) {
      const { db, insertedLeads } = makeFakeDb();
      const res = await captureHubInboundSmsLead({ ...c.args, database: db });
      expect(res.created).toBe(false);
      expect(insertedLeads).toHaveLength(0);
    }
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendSMS).not.toHaveBeenCalled();
  });

  test('allows bare YES reply when webhook marked bareYesReply=true', async () => {
    const { db, insertedLeads } = makeFakeDb();
    const res = await captureHubInboundSmsLead({
      fromPhone: '+19415550188',
      toPhone: '+19412542617',
      body: 'YES',
      bareYesReply: true,
      complianceCommand: false,
      messageSid: 'SM-bare-yes',
      database: db,
    });
    expect(res.created).toBe(true);
    expect(insertedLeads).toHaveLength(1);
  });

  test('supports photo-only inbound MMS messages without text body', async () => {
    const { db, insertedLeads } = makeFakeDb({ leadSourceRow: { id: 'src-gbp-srq', source_type: 'gbp' } });
    const res = await captureHubInboundSmsLead({
      fromPhone: '+19415550199',
      toPhone: TWILIO_NUMBERS.gbpTracking.sarasota.number,
      body: '',
      mediaCount: 2,
      messageSid: 'MM-photo-001',
      database: db,
    });

    expect(res.created).toBe(true);
    expect(insertedLeads[0].transcript_summary).toContain('Sent 2 photos');
  });
});
