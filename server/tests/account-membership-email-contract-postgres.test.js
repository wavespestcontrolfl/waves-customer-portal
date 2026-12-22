/**
 * The real account/membership senders against the real migrated template
 * contracts. account-membership-email.test.js mocks the template library, so
 * a sender that blanks a value its template still REQUIRES passed there and
 * was refused in production (membership.renewal_reminder, 2026-12-21).
 *
 * Each case runs the real sender on a synthetic customer, takes the exact
 * arguments it hands to sendTemplate, and gives them to
 * preflightTemplateSend: the same template load, required-variable check,
 * render and suppression check as a live send, with no provider call.
 * Every row is written in a transaction that is rolled back.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { randomUUID } = require('node:crypto');

postgres('account and membership senders against the migrated email contracts', () => {
  const EmailTemplates = require('../services/email-template-library');
  const Sender = require('../services/account-membership-email');
  const migration = require('../models/migrations/20261222030000_membership_renewal_rate_optional');
  const RENEWAL = 'membership.renewal_reminder';
  let database;
  let trx;
  let customerId;
  let sendTemplate;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    // The one replaced call: it would reach SendGrid.
    sendTemplate = jest.spyOn(EmailTemplates, 'sendTemplate')
      .mockResolvedValue({ sent: true, message: { provider_message_id: 'synthetic', sent_at: null } });
  });

  afterEach(async () => {
    sendTemplate.mockRestore();
    await trx.rollback();
  });
  afterAll(async () => { await database?.destroy(); });

  async function customer(overrides = {}) {
    customerId = randomUUID();
    await trx('customers').insert({
      id: customerId,
      first_name: 'Synthetic',
      last_name: 'Fixture',
      email: 'synthetic-contract@example.invalid',
      phone: `fixture-${customerId.slice(0, 8)}`,
      address_line1: '100 Test Lane',
      city: 'Test City',
      state: 'FL',
      zip: '00000',
      active: true,
      pipeline_stage: 'active_customer',
      waveguard_tier: 'Gold',
      monthly_rate: 159,
      billing_mode: 'monthly_membership',
      ...overrides,
    });
  }

  // What a live send would do with what the sender just handed over.
  async function preflight(send) {
    const outcome = await send();
    expect(outcome).toMatchObject({ ok: true });
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    const { templateKey, to, payload, suppressionGroupKey } = sendTemplate.mock.calls[0][0];
    const verdict = await EmailTemplates.preflightTemplateSend({ templateKey, to, payload, suppressionGroupKey });
    return { verdict, payload };
  }

  const renewal = (args = {}) => Sender.sendMembershipRenewalReminder({
    customerId, renewalDate: '2027-02-01', daysOut: 30, termId: 'synthetic-term', lastServiceDate: '2027-01-10', ...args,
  });

  const contract = () => trx('email_templates').where({ template_key: RENEWAL })
    .first('required_variables', 'optional_variables', 'allowed_variables');

  test.each([30, 15, 7])('prepaid year-end notice, %i days out: sends, says "12 months prepaid", shows no rate', async (daysOut) => {
    await customer({ billing_mode: 'annual_prepay' });
    const { verdict } = await preflight(() => renewal({ daysOut }));

    expect(verdict).toMatchObject({ ok: true });
    expect(verdict.rendered.text).toContain('12 months prepaid');
    expect(verdict.rendered.text).toContain('February 1, 2027');
    for (const part of [verdict.rendered.text, verdict.rendered.html]) {
      expect(part).not.toMatch(/Current rate|159|\{\{|\}\}/);
    }
  });

  test.each([15, 7])('termite plan notice, %i days out: sends and keeps its rate', async (daysOut) => {
    await customer();
    const { verdict } = await preflight(() => renewal({ daysOut, termitePlan: true }));

    expect(verdict).toMatchObject({ ok: true });
    expect(verdict.rendered.text).toContain('$159.00');
    expect(verdict.rendered.text).not.toContain('12 months prepaid');
  });

  // Every other sender in the file that blanks a value on purpose.
  test.each([
    ['membership.started, prepaid', { billing_mode: 'annual_prepay' }, () => Sender.sendMembershipStarted({ customerId })],
    ['membership.started, per application with no single fee', { billing_mode: 'per_application' }, () => Sender.sendMembershipStarted({ customerId, billingLane: 'per_application', perApplicationAmount: null })],
    ['membership.started, billed after each service', { billing_mode: 'per_visit' }, () => Sender.sendMembershipStarted({ customerId })],
    ['membership.updated, rate rows blank off the monthly lane', { billing_mode: 'per_application' }, () => Sender.sendMembershipUpdated({ customerId, before: { monthly_rate: 100 }, after: { monthly_rate: 120 } })],
    ['membership.tier_upgraded, no palm credit and no rate change', {}, () => Sender.sendMembershipTierUpgraded({ customerId, before: { waveguard_tier: 'Bronze', monthly_rate: 159 }, after: { waveguard_tier: 'Silver', monthly_rate: 159 } })],
    ['membership.termite_renewal_reminder, no inspection date', {}, () => Sender.sendTermiteRenewalReminder({ customerId, termId: 'synthetic-term', daysOut: 45, renewalDate: '2027-02-01', renewalFee: 200, newStart: '2027-02-02', newEnd: '2028-02-02', cancelLink: 'https://portal.wavespestcontrol.com/cancel' })],
    ['app_intro, with a tracking link instead of the portal link', {}, () => Sender.sendAppIntro({ customerId, trackToken: 'a'.repeat(64), trackTokenExpiresAt: new Date(Date.now() + 86400000) })],
    ['app_intro, with no tracking link', {}, () => Sender.sendAppIntro({ customerId })],
  ])('%s: nothing required is blank', async (_label, overrides, send) => {
    await customer(overrides);
    const { verdict } = await preflight(send);
    expect(verdict).toMatchObject({ ok: true });
  });

  test('down() brings the refusal back, up() clears it, and an operator\'s other contract edits survive both', async () => {
    await customer({ billing_mode: 'annual_prepay' });
    const before = await contract();
    await trx('email_templates').where({ template_key: RENEWAL }).update({
      optional_variables: JSON.stringify([...before.optional_variables, 'operator_added']),
    });

    await migration.down(trx);
    const down = await contract();
    expect(down.required_variables).toContain('monthly_rate');
    expect(down.optional_variables).not.toContain('monthly_rate');
    const { verdict: refused, payload } = await preflight(() => renewal());
    expect(refused).toEqual({ ok: false, reason: 'Missing required variables: monthly_rate' });

    await migration.up(trx);
    await migration.up(trx);
    const up = await contract();
    expect(up.required_variables).toEqual(before.required_variables);
    expect([...up.optional_variables].sort()).toEqual([...before.optional_variables, 'operator_added'].sort());
    expect(up.allowed_variables).toEqual(before.allowed_variables);
    const args = sendTemplate.mock.calls[0][0];
    expect(await EmailTemplates.preflightTemplateSend({ templateKey: args.templateKey, to: args.to, payload, suppressionGroupKey: args.suppressionGroupKey }))
      .toMatchObject({ ok: true });
  });
});
