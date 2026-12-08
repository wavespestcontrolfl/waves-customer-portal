'use strict';

const {
  PLAN_TEMPLATE_KEY,
  sanitizeContactError,
  normalizeIrrigationEmailContacts,
  contactEmailToken,
  contactTriggerEventId,
  contactIdempotencyKey,
  optedInIrrigationContactRecipients,
  contactPayloadForWeeklyEmail,
  validateOptedInContactsForSave,
  deliverOptedInContactEmails,
  reconcileMissingContactCopies,
} = require('../services/irrigation-email-contacts');
const { IRRIGATION_WEEKLY_CONTACT_CATEGORY, staleStoredCopyReason } = require('../constants/email-replay-exclusions');
const { currentRestrictionPolicy } = require('../config/irrigation-restrictions');

function makeLogger() {
  return { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
}

function makeSuppressionConn(hit = null) {
  const chain = {
    where: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(hit),
  };
  return jest.fn(() => chain);
}

function makeQueueDb({ liveCustomer, homeChangedAt = null, emailMessage = null, weekPlan = null } = {}) {
  const trx = jest.fn((table) => ({
    where: jest.fn().mockReturnThis(),
    forShare: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(
      table === 'customers' ? liveCustomer : { irrigation_home_changed_at: homeChangedAt },
    ),
  }));
  trx.raw = jest.fn().mockResolvedValue({});
  const db = jest.fn((table) => ({
    where: jest.fn().mockReturnThis(),
    whereNotNull: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(
      table === 'email_messages' ? emailMessage : (table === 'irrigation_week_plans' ? weekPlan : null),
    ),
  }));
  db.transaction = jest.fn((fn) => fn(trx));
  return db;
}

function makeHandoffSender() {
  return jest.fn(async (args) => {
    let dispatched = false;
    const verdict = await args.withProviderHandoff(async () => { dispatched = true; });
    if (verdict?.ok === true && dispatched) return { sent: true, providerAttempted: true };
    return { aborted: true, providerAttempted: false };
  });
}

describe('irrigation-email-contacts', () => {
  const baseCustomer = {
    id: 'cust-1',
    first_name: 'Pat',
    email: 'pat.primary@example.com',
    address_line1: '100 Main St',
    city: 'Parrish',
    zip: '34219',
    active: true,
    deleted_at: null,
    service_contact_name: 'Sam Spouse',
    service_contact_email: 'sam.spouse@example.com',
    service_contact2_name: 'Sam Spouse',
    service_contact2_email: 'bounced.spouse@example.com',
    service_contact3_name: null,
    service_contact3_email: null,
    irrigation_email_contacts: [],
    irrigation_home_changed_at: null,
  };

  test('irrigation_weekly_contact is excluded from stored-copy replay and bounce recovery', () => {
    expect(staleStoredCopyReason(['irrigation', IRRIGATION_WEEKLY_CONTACT_CATEGORY])).toBeTruthy();
  });

  test('opt-in guard: non-opted-in service contacts never receive a Monday email', () => {
    expect(optedInIrrigationContactRecipients(baseCustomer)).toEqual([]);
  });

  test('opted-in contact matching an active slot is resolved with neutral greeting and hashed token', () => {
    const cust = { ...baseCustomer, irrigation_email_contacts: ['Sam.Spouse@example.com'] };
    const recipients = optedInIrrigationContactRecipients(cust);
    expect(recipients).toHaveLength(1);
    expect(recipients[0]).toEqual({
      email: 'sam.spouse@example.com',
      name: 'Sam Spouse',
      firstName: 'Sam',
      role: 'service_contact',
      token: contactEmailToken('sam.spouse@example.com'),
    });
    expect(recipients[0].token).toMatch(/^[a-f0-9]{16}$/);
    expect(recipients[0].token).not.toContain('sam');
  });

  test('fail-closed: opted-in address removed from slots is never emailed', () => {
    const cust = { ...baseCustomer, service_contact_email: 'newperson@example.com', irrigation_email_contacts: ['sam.spouse@example.com'] };
    expect(optedInIrrigationContactRecipients(cust)).toEqual([]);
  });

  test('dedupes against primary email and duplicate contact slots, and never falls back to holder first name', () => {
    const cust = {
      ...baseCustomer,
      service_contact_name: '',
      service_contact_email: 'pat.primary@example.com',
      service_contact2_name: '',
      service_contact2_email: 'spouse@example.com',
      service_contact3_name: 'Spouse Duplicate',
      service_contact3_email: 'SPOUSE@EXAMPLE.COM',
      irrigation_email_contacts: ['pat.primary@example.com', 'spouse@example.com'],
    };
    const recipients = optedInIrrigationContactRecipients(cust);
    expect(recipients).toHaveLength(1);
    expect(recipients[0].email).toBe('spouse@example.com');
    expect(recipients[0].firstName).toBe('there');
  });

  test('contactPayloadForWeeklyEmail updates first_name, plan_subject, plan_heading, and strips mowing ask', () => {
    const payload = contactPayloadForWeeklyEmail(
      {
        first_name: 'Pat',
        plan_subject: 'Skip your turf watering this week, Pat',
        plan_heading: 'Your lawn is set for the week, Pat',
        rain_last_week: '0.25',
        mowing_ask: 'When does your lawn get mowed?',
        mowing_ask_url: 'https://example.com',
      },
      { firstName: 'Sam' },
    );
    expect(payload.first_name).toBe('Sam');
    expect(payload.plan_subject).toBe('Skip your turf watering this week, Sam');
    expect(payload.plan_heading).toBe('Your lawn is set for the week, Sam');
    expect(payload.mowing_ask).toBe('');
    expect(payload.mowing_ask_url).toBe('');
  });

  test('normalizeIrrigationEmailContacts handles JSON strings, arrays, whitespace, and invalid values', () => {
    expect(normalizeIrrigationEmailContacts('[" A@B.COM ", "not-an-email", "a@b.com"]')).toEqual(['a@b.com']);
    expect(normalizeIrrigationEmailContacts(null)).toEqual([]);
  });

  test('validateOptedInContactsForSave uses suppressionCoversEmail and rejects bounced or non-slot emails', async () => {
    expect(await validateOptedInContactsForSave(makeSuppressionConn(null), baseCustomer, ['Sam.Spouse@example.com'])).toEqual({
      ok: true,
      emails: ['sam.spouse@example.com'],
    });

    const nonSlot = await validateOptedInContactsForSave(makeSuppressionConn(null), baseCustomer, ['stranger@example.com']);
    expect(nonSlot.ok).toBe(false);

    const bounced = await validateOptedInContactsForSave(makeSuppressionConn({ suppression_type: 'bounce' }), baseCustomer, ['bounced.spouse@example.com']);
    expect(bounced.ok).toBe(false);
    expect(bounced.error).toMatch(/suppressed/i);
  });

  test('deliverOptedInContactEmails honors attemptBudget, isolated keys, and no plan hash category', async () => {
    const customer = { ...baseCustomer, irrigation_email_contacts: ['sam.spouse@example.com'] };
    let attempted = 0;
    const attemptBudget = { canTake: () => attempted < 1, take: () => { attempted += 1; }, refund: () => { attempted -= 1; } };
    const sendTemplate = makeHandoffSender();
    const counts = await deliverOptedInContactEmails({
      customer,
      decision: { templateKey: 'irrigation.weekly_rain_report', reason: 'rain_report', payload: { first_name: 'Pat', mowing_ask: 'Ask', mowing_ask_url: 'https://example.com' } },
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T12:00:00Z'),
      attemptBudget,
      sendTemplate,
      contactEmailDeclines: jest.fn().mockResolvedValue(false),
      db: makeQueueDb({ liveCustomer: customer }),
      logger: makeLogger(),
    });
    expect(counts).toEqual({ sent: 1, deduped: 0, blocked: 0, declined: 0, aborted: 0, capped: 0, failed: 0 });
    expect(attempted).toBe(1);
    const call = sendTemplate.mock.calls[0][0];
    const token = contactEmailToken('sam.spouse@example.com');
    expect(call.triggerEventId).toBe(contactTriggerEventId('cust-1', '2026-12-13', token));
    expect(call.idempotencyKey).toBe(contactIdempotencyKey('cust-1', '2026-12-13', token));
    expect(call.categories).toEqual(['irrigation', 'irrigation_weekly', IRRIGATION_WEEKLY_CONTACT_CATEGORY, 'rain_report']);
    expect(call.categories.some((c) => c.startsWith('plan:'))).toBe(false);
  });

  test('withProviderHandoff aborts when opt-in revoked and refunds attemptBudget', async () => {
    const customer = { ...baseCustomer, irrigation_email_contacts: ['sam.spouse@example.com'] };
    let attempted = 0;
    const attemptBudget = { canTake: () => attempted < 5, take: () => { attempted += 1; }, refund: () => { attempted -= 1; } };
    const counts = await deliverOptedInContactEmails({
      customer,
      decision: { templateKey: 'irrigation.weekly_rain_report', reason: 'rain_report', payload: { first_name: 'Pat' } },
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T12:00:00Z'),
      attemptBudget,
      sendTemplate: makeHandoffSender(),
      contactEmailDeclines: jest.fn().mockResolvedValue(false),
      db: makeQueueDb({ liveCustomer: { ...baseCustomer, irrigation_email_contacts: [] } }),
      logger: makeLogger(),
    });
    expect(counts.aborted).toBe(1);
    expect(attempted).toBe(0);
  });

  test('withProviderHandoff aborts immediate non-plan copy when home moved before dispatch', async () => {
    const customer = { ...baseCustomer, irrigation_email_contacts: ['sam.spouse@example.com'] };
    const counts = await deliverOptedInContactEmails({
      customer,
      decision: { templateKey: 'irrigation.weekly_rain_report', reason: 'rain_report', payload: { first_name: 'Pat' } },
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T12:00:00Z'),
      sendTemplate: makeHandoffSender(),
      contactEmailDeclines: jest.fn().mockResolvedValue(false),
      db: makeQueueDb({ liveCustomer: customer, homeChangedAt: '2026-12-14T11:59:00Z' }),
      logger: makeLogger(),
    });
    expect(counts.aborted).toBe(1);
    expect(counts.sent).toBe(0);
  });

  test('deliverOptedInContactEmails honors contactEmailDeclines inside handoff, isolates throws, and redacts emails', async () => {
    const logger = makeLogger();
    const customer = {
      ...baseCustomer,
      service_contact2_email: 'second@example.com',
      irrigation_email_contacts: ['sam.spouse@example.com', 'second@example.com'],
    };
    const contactEmailDeclines = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const sendTemplate = jest.fn(async (args) => {
      const verdict = await args.withProviderHandoff(async () => { throw new Error('SendGrid refused second@example.com'); });
      return verdict?.ok ? { sent: true } : { aborted: true };
    });

    const counts = await deliverOptedInContactEmails({
      customer,
      decision: { templateKey: 'irrigation.weekly_rain_report', reason: 'rain_report', payload: { first_name: 'Pat' } },
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T12:00:00Z'),
      sendTemplate,
      contactEmailDeclines,
      db: makeQueueDb({ liveCustomer: customer }),
      logger,
    });
    expect(counts).toEqual({ sent: 0, deduped: 0, blocked: 0, declined: 1, aborted: 0, capped: 0, failed: 1 });
    expect(logger.warn.mock.calls[0][0]).not.toContain('second@example.com');
    expect(logger.warn.mock.calls[0][0]).toContain('[redacted-email]');
    expect(sanitizeContactError(new Error('bad user@example.com'))).toBe('bad [redacted-email]');
  });

  test('reconcileMissingContactCopies validates plan via replayWeekPlanForCustomer and blocks non-plan copy after move', async () => {
    const customer = { ...baseCustomer, irrigation_email_contacts: ['sam.spouse@example.com'] };
    const sendTemplate = makeHandoffSender();

    const livePolicy = currentRestrictionPolicy(new Date('2026-12-14T12:05:00Z'), { county: 'Manatee', horizonEnd: '2026-12-20' });
    const planRow = { week_ending: '2026-12-13', plan_as_of: '2026-12-14T12:00:00Z', weather_inputs: { county: 'Manatee', planWeekEnd: '2026-12-20', home: { addressLine1: '100 Main St' } }, restriction_policy: livePolicy, week_plan: { action: 'run' }, sent_at: '2026-12-14T12:00:05Z' };
    const stalePolicyRow = { ...planRow, restriction_policy: { ...livePolicy, hoursNote: 'old hours' } };
    const stalePolicy = await reconcileMissingContactCopies({
      customer,
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T12:05:00Z'),
      replayWeekPlanForCustomer: () => ({ shouldSend: true }),
      sendTemplate,
      contactEmailDeclines: jest.fn().mockResolvedValue(false),
      db: makeQueueDb({ liveCustomer: customer, emailMessage: { template_key: PLAN_TEMPLATE_KEY, payload_snapshot: { first_name: 'Pat' }, sent_at: '2026-12-14T12:00:05Z' }, weekPlan: stalePolicyRow }),
      logger: makeLogger(),
    });
    expect(stalePolicy.sent).toBe(0);
    const stalePlan = await reconcileMissingContactCopies({
      customer,
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T12:05:00Z'),
      replayWeekPlanForCustomer: () => null,
      sendTemplate,
      contactEmailDeclines: jest.fn().mockResolvedValue(false),
      db: makeQueueDb({ liveCustomer: customer, emailMessage: { template_key: PLAN_TEMPLATE_KEY, payload_snapshot: { first_name: 'Pat' }, sent_at: '2026-12-14T12:00:05Z' }, weekPlan: planRow }),
      logger: makeLogger(),
    });
    expect(stalePlan.sent).toBe(0);

    const movedNonPlan = await reconcileMissingContactCopies({
      customer,
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T13:00:00Z'),
      replayWeekPlanForCustomer: () => ({ shouldSend: true }),
      sendTemplate,
      contactEmailDeclines: jest.fn().mockResolvedValue(false),
      db: makeQueueDb({ liveCustomer: customer, homeChangedAt: '2026-12-14T12:30:00Z', emailMessage: { template_key: 'irrigation.weekly_rain_report', payload_snapshot: { first_name: 'Pat' }, sent_at: '2026-12-14T12:00:05Z' } }),
      logger: makeLogger(),
    });
    expect(movedNonPlan.aborted).toBe(1);
    expect(movedNonPlan.sent).toBe(0);

    const gateOffPlan = await reconcileMissingContactCopies({
      customer,
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T12:05:00Z'),
      replayWeekPlanForCustomer: () => ({ shouldSend: true }),
      weekPlanGateEnabled: false,
      sendTemplate,
      contactEmailDeclines: jest.fn().mockResolvedValue(false),
      db: makeQueueDb({ liveCustomer: customer, emailMessage: { template_key: PLAN_TEMPLATE_KEY, payload_snapshot: { first_name: 'Pat' }, sent_at: '2026-12-14T12:00:05Z' }, weekPlan: planRow }),
      logger: makeLogger(),
    });
    expect(gateOffPlan.sent).toBe(0);

    const validPlan = await reconcileMissingContactCopies({
      customer,
      weekEnding: '2026-12-13',
      planWindowOpen: () => true,
      tick: () => new Date('2026-12-14T12:05:00Z'),
      replayWeekPlanForCustomer: () => ({ shouldSend: true }),
      sendTemplate,
      contactEmailDeclines: jest.fn().mockResolvedValue(false),
      db: makeQueueDb({ liveCustomer: customer, emailMessage: { template_key: PLAN_TEMPLATE_KEY, payload_snapshot: { first_name: 'Pat', plan_subject: 'Skip your turf watering this week, Pat', plan_heading: 'Your lawn is set for the week, Pat' }, sent_at: '2026-12-14T12:00:05Z' }, weekPlan: planRow }),
      logger: makeLogger(),
    });
    expect(validPlan.sent).toBe(1);
    expect(sendTemplate.mock.calls[1][0].payload.plan_subject).toBe('Skip your turf watering this week, Sam');
  });
});
