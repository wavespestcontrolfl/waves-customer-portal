/**
 * Phone intake normalization (international & invalid NANP preservation),
 * SMS-skip guard on non-US/invalid phones, and Twilio failure lead + email fallback alerts.
 * All phone numbers, emails, and names below are strictly synthetic test fixtures.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/notification-triggers', () => {
  const actual = jest.requireActual('../services/notification-triggers');
  return {
    ...actual,
    triggerNotification: jest.fn(async () => ({ bellWritten: true, push: null })),
  };
});

const db = require('../models/db');
const { triggerNotification, TRIGGER_REGISTRY } = require('../services/notification-triggers');
const { alertTwilioFailure, _test: alertTest } = require('../services/twilio-failure-alerts');
const { _test: webhookTest } = require('../routes/lead-webhook');

const {
  normalizeLeadWebhookPhone,
  buildSmsUnavailableNote,
  attachOpenCallLeadByPhone,
  settleLeadResponseAgentRun,
} = webhookTest;

describe('normalizeLeadWebhookPhone', () => {
  test('formats standard US/Canada numbers as +1 and marks them SMS-eligible', () => {
    expect(normalizeLeadWebhookPhone('(941) 555-0142')).toEqual({
      phoneFormatted: '+19415550142',
      isSmsEligible: true,
      isInternational: false,
    });
    expect(normalizeLeadWebhookPhone('1-941-555-0142')).toEqual({
      phoneFormatted: '+19415550142',
      isSmsEligible: true,
      isInternational: false,
    });
    expect(normalizeLeadWebhookPhone('+1 (941) 555-0142')).toEqual({
      phoneFormatted: '+19415550142',
      isSmsEligible: true,
      isInternational: false,
    });
  });

  test('preserves UK and European numbers without mangling them into +1', () => {
    expect(normalizeLeadWebhookPhone('+44 7700 900123')).toEqual({
      phoneFormatted: '+447700900123',
      isSmsEligible: false,
      isInternational: true,
    });
    expect(normalizeLeadWebhookPhone('0044 7700 900123')).toEqual({
      phoneFormatted: '+447700900123',
      isSmsEligible: false,
      isInternational: true,
    });
    expect(normalizeLeadWebhookPhone('44 7700 900123')).toEqual({
      phoneFormatted: '+447700900123',
      isSmsEligible: false,
      isInternational: true,
    });
    // UK local trunk-0 mobile (11 digits): must stay intact, NOT become +17700900123.
    expect(normalizeLeadWebhookPhone('07700 900123')).toEqual({
      phoneFormatted: '07700900123',
      isSmsEligible: false,
      isInternational: true,
    });
    // AU local trunk-0 mobile (10 digits): must stay intact, NOT become +10412345678.
    expect(normalizeLeadWebhookPhone('0412 345 678')).toEqual({
      phoneFormatted: '0412345678',
      isSmsEligible: false,
      isInternational: true,
    });
  });

  test('accepts impossible NANP area codes for capture while marking SMS ineligible', () => {
    expect(normalizeLeadWebhookPhone('120-555-0199')).toEqual({
      phoneFormatted: '+11205550199',
      isSmsEligible: false,
      isInternational: false,
    });
    expect(normalizeLeadWebhookPhone('+1 120-555-0199')).toEqual({
      phoneFormatted: '+11205550199',
      isSmsEligible: false,
      isInternational: false,
    });
  });

  test('rejects short or overlong junk', () => {
    expect(normalizeLeadWebhookPhone('555-0199')).toBeNull();
    expect(normalizeLeadWebhookPhone('')).toBeNull();
    expect(normalizeLeadWebhookPhone('123456789012345678')).toBeNull();
    expect(normalizeLeadWebhookPhone('+44123')).toBeNull();
  });

  test('builds plain admin notes when SMS is skipped', () => {
    expect(buildSmsUnavailableNote({ isSmsEligible: true, isInternational: false, email: 'alex@example.com' })).toBeNull();
    expect(buildSmsUnavailableNote({ isSmsEligible: false, isInternational: true, email: 'alex@example.com' }))
      .toBe('Non-US phone (SMS skipped) — follow up by email on lead record');
    expect(buildSmsUnavailableNote({ isSmsEligible: false, isInternational: false, email: '' }))
      .toBe('Invalid US phone for SMS (SMS skipped) — check phone on lead record');
  });

  test('attachOpenCallLeadByPhone refuses non-US numbers to prevent 10-digit suffix collisions', async () => {
    db.mockReset();
    expect(await attachOpenCallLeadByPhone({
      phoneFormatted: '+447700900123',
      typedFirstName: 'Alex',
      resolvedCustomerFirstName: 'Alex',
      fields: {},
      webhookStage: { stage: 'web_form' },
    })).toBeNull();
    expect(await attachOpenCallLeadByPhone({
      phoneFormatted: '07700900123',
      typedFirstName: 'Alex',
      resolvedCustomerFirstName: 'Alex',
      fields: {},
      webhookStage: { stage: 'web_form' },
    })).toBeNull();
    expect(db).not.toHaveBeenCalled();
  });

  test('settleLeadResponseAgentRun skips agent, cancels deadline, and clears pendingLeadFallbacks when smsEligible is false', async () => {
    const { createLeadFallbackDeadline, pendingLeadFallbacks } = webhookTest;
    const processLead = jest.fn();
    const sendFallback = jest.fn();
    expect(createLeadFallbackDeadline(sendFallback, 60000, { smsEligible: false })).toBeNull();
    expect(pendingLeadFallbacks.has(sendFallback)).toBe(false);

    const registered = createLeadFallbackDeadline(sendFallback, 60000);
    expect(pendingLeadFallbacks.has(sendFallback)).toBe(true);
    await expect(settleLeadResponseAgentRun({
      agentConfigured: true,
      smsEligible: false,
      processLead,
      sendFallback,
      deadline: registered.takeOver(),
      onError: jest.fn(),
    })).resolves.toBeNull();
    expect(pendingLeadFallbacks.has(sendFallback)).toBe(false);
    expect(processLead).not.toHaveBeenCalled();
    expect(sendFallback).not.toHaveBeenCalled();
  });
});

describe('twilio_failure lead lookup and email fallback', () => {
  function mockQuery(rows) {
    const chain = {
      where: jest.fn().mockReturnThis(),
      whereIn: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      orWhereRaw: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue(rows),
      del: jest.fn().mockResolvedValue(1),
      update: jest.fn().mockResolvedValue(1),
    };
    return chain;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    db.fn = { now: jest.fn(() => 'NOW()') };
    db.raw = jest.fn((sql) => {
      if (/INSERT INTO twilio_alert_dedupe/i.test(String(sql))) {
        return Promise.resolve({
          rows: [{ dedupe_key: 'claimed', claimed_at: '2026-12-02 07:00:00.000000+00' }],
        });
      }
      return { __rawFragment: sql };
    });
  });

  test('lookupMatchDigits preserves international, bare country-code, 00-prefix, and trunk-zero phones without NANP suffix overlap', () => {
    expect(alertTest.lookupMatchDigits('+19415550142')).toEqual(['19415550142', '9415550142']);
    expect(alertTest.lookupMatchDigits('+447700900123')).toEqual(['447700900123']);
    expect(alertTest.lookupMatchDigits('44 7700 900123')).toEqual(['447700900123']);
    expect(alertTest.lookupMatchDigits('0044 7700 900123')).toEqual(['447700900123']);
    expect(alertTest.lookupMatchDigits('07700900123')).toEqual(['07700900123']);
  });

  test('customer email fallback is offered only when the failed SMS targeted the primary phone', async () => {
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return mockQuery([{
          id: 'cust-landlord',
          first_name: 'Owner',
          last_name: 'Account',
          phone: '+19415550101',
          service_contact_phone: '+19415550199',
          email: 'owner@example.com',
        }]);
      }
      return mockQuery([]);
    });

    const tenantHit = await alertTest.resolveRemoteParty('outbound', '+19415550100', '+19415550199');
    expect(tenantHit).toEqual({ name: 'Owner Account', customerId: 'cust-landlord', leadId: null, email: null });

    const primaryHit = await alertTest.resolveRemoteParty('outbound', '+19415550100', '+19415550101');
    expect(primaryHit).toEqual({ name: 'Owner Account', customerId: 'cust-landlord', leadId: null, email: 'owner@example.com' });
  });

  test('customer lookup error fails closed and does not fall through to leads', async () => {
    const leadsQuery = mockQuery([{ id: 'lead-1', first_name: 'Alex', last_name: 'Doe', email: 'alex@example.com' }]);
    db.mockImplementation((table) => {
      if (table === 'customers') {
        const errChain = mockQuery([]);
        errChain.limit = jest.fn().mockRejectedValue(new Error('db timeout'));
        return errChain;
      }
      if (table === 'leads') return leadsQuery;
      return mockQuery([]);
    });

    const party = await alertTest.resolveRemoteParty('outbound', '+19415550100', '+19415550155');
    expect(party).toEqual({ name: null, customerId: null, leadId: null, email: null });
    expect(leadsQuery.limit).not.toHaveBeenCalled();
  });

  test('falls back to unambiguous open lead, stays with the office, and includes email fallback', async () => {
    db.mockImplementation((table) => {
      if (table === 'customers') return mockQuery([]);
      if (table === 'leads') {
        return mockQuery([{
          id: 'lead-uk-01',
          first_name: 'Morgan',
          last_name: 'Reed',
          email: 'morgan.reed@example.com',
        }]);
      }
      return mockQuery([]);
    });

    await alertTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      phase: 'send_api',
      status: 'failed',
      errorCode: '21211',
      errorMessage: "Invalid 'To' Phone Number: +447700900123",
      from: '+19415550100',
      to: '+447700900123',
      link: '/admin/communications',
    });

    expect(triggerNotification).toHaveBeenCalledWith(
      'twilio_failure',
      expect.objectContaining({
        remoteName: 'Morgan Reed',
        customerId: null,
        leadId: 'lead-uk-01',
        fallbackEmail: 'morgan.reed@example.com',
        errorCode: '21211',
      })
    );
    // No technician ever gets this alert, so the lead's details stay with the office.
    expect(TRIGGER_REGISTRY.twilio_failure.techVisible).toBeFalsy();
  });

  test('does not fall through to leads when multiple live customers share the phone', async () => {
    const leadsQuery = mockQuery([{ id: 'lead-ambig-01', first_name: 'Wrong', last_name: 'Lead', email: 'wrong@example.com' }]);
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return mockQuery([
          { id: 'cust-1', first_name: 'Pat', last_name: 'One', email: 'one@example.com' },
          { id: 'cust-2', first_name: 'Sam', last_name: 'Two', email: 'two@example.com' },
        ]);
      }
      if (table === 'leads') return leadsQuery;
      return mockQuery([]);
    });

    const party = await alertTest.resolveRemoteParty('outbound', '+19415550100', '+19415550155');
    expect(party).toEqual({ name: null, customerId: null, leadId: null, email: null });
    expect(leadsQuery.limit).not.toHaveBeenCalled();
  });

  test('twilio_failure trigger deep-links open leads and appends Email fallback on unreachable SMS codes', () => {
    const built = TRIGGER_REGISTRY.twilio_failure.build({
      channel: 'sms',
      direction: 'outbound',
      phase: 'send_api',
      status: 'failed',
      errorCode: '21211',
      errorMessage: "Invalid 'To' Phone Number: [phone]",
      fromPhone: '+19415550100',
      toPhone: '+447700900123',
      remoteName: 'Morgan Reed',
      customerId: null,
      leadId: 'lead-uk-01',
      fallbackEmail: 'morgan.reed@example.com',
      sidMasked: 'none',
    });
    expect(built.title).toBe('Morgan Reed — SMS failed');
    expect(built.link).toBe('/admin/leads?lead=lead-uk-01');
    expect(built.body).toContain('Email fallback: morgan.reed@example.com (SMS cannot reach this number)');

    // Non-unreachable transient errors do not append Email fallback.
    const transient = TRIGGER_REGISTRY.twilio_failure.build({
      channel: 'sms',
      direction: 'outbound',
      phase: 'delivery',
      status: 'failed',
      errorCode: '30008',
      errorMessage: 'Unknown error',
      fromPhone: '+19415550100',
      toPhone: '+19415550142',
      remoteName: 'Casey Stone',
      customerId: 'cust-42',
      leadId: null,
      fallbackEmail: 'casey@example.com',
      sidMasked: 'SM...123456',
    });
    expect(transient.link).toBe('/admin/customers?customerId=cust-42');
    expect(transient.body).not.toContain('Email fallback:');
  });
});

describe('findAccountByContact country-aware phone matching', () => {
  test('international and trunk-zero phones use exact full-digit matching, never last-10 LIKE suffix', async () => {
    const { findAccountByContact } = require('../routes/admin-customers');
    const whereRaws = [];
    const trx = jest.fn(() => {
      const q = {
        whereRaw: jest.fn((sql, bindings) => { whereRaws.push([sql, bindings]); return q; }),
        whereNull: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue(null),
      };
      return q;
    });

    await findAccountByContact(trx, { phone: '+442079460958', exactUsPhone: true });
    expect(whereRaws[0]).toEqual([
      "regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ? AND TRIM(COALESCE(phone, '')) LIKE '+%' AND TRIM(COALESCE(phone, '')) NOT LIKE '+1%'",
      ['442079460958'],
    ]);

    await findAccountByContact(trx, { phone: '07700900123', exactUsPhone: true });
    expect(whereRaws[1]).toEqual([
      "regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ? AND TRIM(COALESCE(phone, '')) LIKE '0%'",
      ['07700900123'],
    ]);

    await findAccountByContact(trx, { phone: '+12079460958', exactUsPhone: true });
    expect(whereRaws[2][0]).toContain("IN (?, ?) AND (TRIM(COALESCE(phone, '')) NOT LIKE '+%' OR TRIM(COALESCE(phone, '')) LIKE '+1%')");
    expect(whereRaws[2][1]).toEqual(['2079460958', '12079460958']);
  });

  test('10-digit international failure phone enforces international SQL predicate and never matches domestic bare 10-digit', async () => {
    const custRaws = [];
    const leadRaws = [];
    db.mockImplementation((table) => {
      const q = {
        where: jest.fn((fn) => { if (typeof fn === 'function') fn.call(q); return q; }),
        whereIn: jest.fn().mockReturnThis(),
        whereNull: jest.fn().mockReturnThis(),
        orWhereRaw: jest.fn((sql, bindings) => { custRaws.push([sql, bindings]); return q; }),
        whereRaw: jest.fn((sql, bindings) => { leadRaws.push([sql, bindings]); return q; }),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockResolvedValue([]),
      };
      return q;
    });

    await alertTest.resolveRemoteParty('outbound', '+19415550100', '+4312345678');
    expect(custRaws[0][0]).toContain("LIKE '+%' AND TRIM(COALESCE(phone, '')) NOT LIKE '+1%'");
    expect(custRaws[0][1]).toEqual([['4312345678']]);
    expect(leadRaws[0][0]).toContain("LIKE '+%' AND TRIM(COALESCE(phone, '')) NOT LIKE '+1%'");
    expect(leadRaws[0][1]).toEqual([['4312345678']]);
  });
});
