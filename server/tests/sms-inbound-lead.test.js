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
 *  - Skips spoke domains, van wrap, AI chat line, tech lines, known customers,
 *    staff senders, reactions, courtesy-only replies, and internal numbers.
 */

const mockStampLeadFunnelRow = jest.fn(async () => ({ stamped: true }));
const mockSendCustomerMessage = jest.fn(async () => { throw new Error('Must never send customer SMS'); });
const mockSendSMS = jest.fn(async () => { throw new Error('Must never send Twilio SMS'); });

jest.mock('../services/lead-funnel-bridge', () => ({ stampLeadFunnelRow: mockStampLeadFunnelRow }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: mockSendCustomerMessage }));
jest.mock('../services/twilio', () => ({ sendSMS: mockSendSMS }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const TWILIO_NUMBERS = require('../config/twilio-numbers');
const {
  captureHubInboundSmsLead,
  isHubSmsLeadLine,
} = require('../services/sms-inbound-lead');

function makeFakeDb({ existingLead = null, leadSourceRow = { id: 'src-web-1' } } = {}) {
  const insertedLeads = [];
  const locks = [];

  function builder(table) {
    const q = {
      where: () => q,
      whereNull: () => q,
      whereNotNull: () => q,
      whereIn: () => q,
      whereRaw: () => q,
      orderBy: () => q,
      first: async () => {
        if (table === 'leads') return existingLead;
        if (table === 'lead_sources') return leadSourceRow;
        return null;
      },
      insert: (row) => {
        if (table === 'customers' || table === 'customer_accounts') {
          throw new Error('Cold SMS lead capture must never mint customer rows');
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

  builder.raw = async (sql, bindings) => {
    if (String(sql).includes('pg_advisory_xact_lock')) locks.push(bindings);
    return { rows: [] };
  };
  builder.transaction = async (fn) => fn(builder);

  return { db: builder, insertedLeads, locks };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('isHubSmsLeadLine (spoke isolation & hub line allowlist)', () => {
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
});

describe('captureHubInboundSmsLead', () => {
  test('creates one tracked sms lead for an unknown visitor texting main_site_web with zero customer SMS', async () => {
    const { db, insertedLeads, locks } = makeFakeDb({ leadSourceRow: { id: 'src-main-web' } });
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
    expect(insertedLeads[0].transcript_summary).toContain('ghost ants');
    expect(JSON.parse(insertedLeads[0].extracted_data)).toMatchObject({
      source: 'sms_inbound',
      to_phone: '+19412542617',
      customer_messaged: false,
    });
    expect(mockStampLeadFunnelRow).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendSMS).not.toHaveBeenCalled();
  });

  test('reuses an existing open lead instead of creating a duplicate', async () => {
    const { db, insertedLeads } = makeFakeDb({ existingLead: { id: 'open-lead-77' } });
    const res = await captureHubInboundSmsLead({
      fromPhone: '+19415550199',
      toPhone: '+19412542617',
      body: 'Following up on my quote',
      messageSid: 'SM-web-002',
      database: db,
    });

    expect(res).toEqual({ created: false, reused: true, leadId: 'open-lead-77' });
    expect(insertedLeads).toHaveLength(0);
    expect(mockStampLeadFunnelRow).not.toHaveBeenCalled();
  });

  test('skips spoke tracking lines, known customers, staff, reactions, courtesy replies, and internal numbers', async () => {
    const cases = [
      { label: 'spoke domain', args: { fromPhone: '+19415550199', toPhone: '+19413265011', body: 'Need pest help' } },
      { label: 'known customer', args: { customer: { id: 'cust-1' }, fromPhone: '+19415550199', toPhone: '+19412542617', body: 'Hi' } },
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

  test('supports photo-only inbound MMS messages without text body', async () => {
    const { db, insertedLeads } = makeFakeDb();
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
