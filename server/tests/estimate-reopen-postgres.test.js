'use strict';

// "Reopen my estimate" works every time (owner 2026-12-24), on real PostgreSQL through the real route and the real
// extension service: POST /api/estimates/:token/extension-request reopens an expired estimate for 7 days on every tap,
// two taps at once are one extension and one set of messages, and every real block still answers the generic 404.
// Only the senders (text, email, office bell) are stubs. All records are synthetic, in a throwaway schema.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockScoped = null;
jest.mock('../models/db', () => new Proxy(function appConnection() {}, {
  apply: (_target, _this, args) => mockScoped(...args),
  get: (_target, key) => {
    if (typeof key === 'symbol' || key === 'then' || key === '__esModule') return undefined;
    const member = mockScoped?.[key];
    return typeof member === 'function' ? member.bind(mockScoped) : member;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/short-url', () => ({
  ...jest.requireActual('../services/short-url'), shortenOrPassthrough: async (url) => url,
}));
jest.mock('../routes/admin-sms-templates', () => ({
  ...jest.requireActual('../routes/admin-sms-templates'), getTemplate: jest.fn(async () => 'Synthetic text'),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'),
  sendCustomerMessage: jest.fn(async () => ({ sent: true, providerMessageId: 'synthetic' })),
}));
jest.mock('../services/email-template-library', () => ({
  ...jest.requireActual('../services/email-template-library'), sendTemplate: jest.fn(async () => ({ sent: true })),
}));
jest.mock('../services/estimate-email-pdf', () => ({
  ...jest.requireActual('../services/estimate-email-pdf'),
  openEstimateEmailPdf: jest.fn(async () => ({ payload: {}, attachments: [] })),
}));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 'bell' })) }));

const crypto = require('crypto');
const express = require('express');
const knex = require('knex');
const { endOfETDayAfterDays } = require('../utils/datetime-et');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { sendTemplate } = require('../services/email-template-library');
const { notifyAdmin } = require('../services/notification-service');

const DAY_MS = 86400000;
const ago = (ms) => new Date(Date.now() - ms);
const BARE = { error: 'Estimate not found' };

postgres('POST /:token/extension-request (PostgreSQL)', () => {
  jest.setTimeout(120000);
  const schema = `est_reopen_${crypto.randomUUID().replace(/-/g, '')}`;
  let admin;
  let server;
  let caller = 0;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    admin = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    await admin.schema.createSchema(schema);
    for (const table of ['estimates', 'estimate_followup_jobs', 'estimate_followup_sends', 'call_log', 'leads']) {
      await admin.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    }
    mockScoped = knex({
      client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 8 },
    });
    const app = express();
    app.set('trust proxy', true);
    app.use('/estimates', require('../routes/estimate-public'));
    app.use((err, _req, res, _next) => { res.status(500).json({ error: err.message }); });
    server = app.listen(0);
  });

  afterAll(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    await mockScoped.destroy();
    await admin.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await admin.destroy();
  });

  beforeEach(() => { jest.clearAllMocks(); });

  async function seed(overrides = {}) {
    const [row] = await mockScoped('estimates').insert({
      status: 'expired', customer_name: 'Pat Tester', customer_phone: '(941) 555-0100',
      customer_email: 'pat@example.invalid', address: '100 Example Test Ln, Parrish, FL 34219',
      token: crypto.randomBytes(32).toString('hex'), monthly_total: 55, annual_total: 660, onetime_total: 0,
      sent_at: ago(30 * DAY_MS), viewed_at: ago(29 * DAY_MS), expires_at: ago(2 * DAY_MS), estimate_data: '{}',
      ...overrides,
    }).returning('*');
    return row;
  }
  const rowOf = (row) => mockScoped('estimates').where({ id: row.id }).first();
  // Each tap comes from its own address, so the 5-an-hour limit is not what a test measures.
  async function tap(row, ip = `198.51.100.${(caller += 1)}`) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/estimates/${row.token}/extension-request`, {
      method: 'POST', headers: { 'x-forwarded-for': ip },
    });
    return { status: res.status, body: await res.json() };
  }
  const inSevenDays = () => endOfETDayAfterDays(new Date(), 7).toISOString();
  function expectOneSetOfMessages() {
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
  }
  async function expectReopened(row, answer) {
    expect(answer).toEqual({
      status: 201, body: { success: true, autoExtended: true, expiresAt: inSevenDays(), smsSent: true, emailSent: true },
    });
    const after = await rowOf(row);
    expect(after.status).toBe('viewed');
    expect(after.expires_at.toISOString()).toBe(inSevenDays());
    expect(after.monthly_total).toBe(row.monthly_total);
    expectOneSetOfMessages();
  }

  test('every time it expires, a tap reopens it for 7 more days', async () => {
    const row = await seed();
    await expectReopened(row, await tap(row));
    for (let again = 0; again < 2; again += 1) {
      jest.clearAllMocks();
      await mockScoped('estimates').where({ id: row.id }).update({ status: 'expired', expires_at: ago(DAY_MS) });
      await expectReopened(row, await tap(row));
    }
  });

  test('a request made in the last 24 hours does not stop the reopen, before or after the nightly expiry pass', async () => {
    const stamps = { extension_auto_granted_at: ago(9 * DAY_MS), extension_requested_at: ago(60000) };
    const swept = await seed(stamps);
    await expectReopened(swept, await tap(swept));
    jest.clearAllMocks();
    const unswept = await seed({ ...stamps, status: 'viewed', expires_at: ago(3600000) });
    await expectReopened(unswept, await tap(unswept));
  });

  // Holds the rows so both taps read them as expired, then lets both go.
  async function tapTogether(held, taps) {
    const gate = await admin.transaction();
    try {
      await gate(`${schema}.estimates`).whereIn('id', held.map((r) => r.id)).forUpdate().select('id');
      const answers = Promise.all(taps.map((row) => tap(row)));
      const waiting = async () => Number((await admin.raw(
        'SELECT count(DISTINCT pid) AS n FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())',
      )).rows[0].n);
      const until = Date.now() + 20000;
      while ((await waiting()) < taps.length) {
        if (Date.now() > until) throw new Error('the taps never met at the row');
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      await gate.commit();
      return await answers;
    } finally {
      if (!gate.isCompleted()) await gate.rollback();
    }
  }
  function expectOneWinner(answers) {
    expect(answers.map((a) => a.status).sort()).toEqual([200, 201]);
    // The other tap is told the truth too: open until the same date, no message claimed.
    expect(answers.find((a) => a.status === 200).body)
      .toEqual({ success: true, autoExtended: true, expiresAt: inSevenDays(), smsSent: false, emailSent: false });
    expectOneSetOfMessages();
  }

  test('two taps at once are one extension and one set of messages', async () => {
    const row = await seed();
    expectOneWinner(await tapTogether([row], [row, row]));
    expect((await rowOf(row)).expires_at.toISOString()).toBe(inSevenDays());
  });

  test('a tap after another one already reopened it: the same date, no second extension or message', async () => {
    const row = await seed();
    await expectReopened(row, await tap(row));
    const reopened = await rowOf(row);
    expect(await tap(row)).toEqual({
      status: 200, body: { success: true, autoExtended: true, expiresAt: inSevenDays(), smsSent: false, emailSent: false },
    });
    expect(await rowOf(row)).toEqual(reopened);
    expectOneSetOfMessages();
  });

  test('two homes on one link, both tapped at once: one extension, one set of messages; each can be reopened later', async () => {
    const group = { estimate_group_id: crypto.randomUUID() };
    const [a, b] = [await seed(group), await seed(group)];
    expectOneWinner(await tapTogether([a, b], [a, b]));
    expect((await rowOf(b)).expires_at.toISOString()).toBe((await rowOf(a)).expires_at.toISOString());
    await mockScoped('estimates').where(group).update({ status: 'expired', expires_at: ago(DAY_MS) });
    jest.clearAllMocks();
    await expectReopened(b, await tap(b));
  });

  test("another home's reopen never brings back a plan restart quote at its old price", async () => {
    const group = { estimate_group_id: crypto.randomUUID() };
    const [home, restart] = [await seed(group), await seed({ ...group, source: 'plan_restart' })];
    await expectReopened(home, await tap(home));
    const { status, expires_at: expiresAt, extension_auto_granted_at: reopenedAt } = await rowOf(restart);
    expect({ status, expiresAt, reopenedAt }).toEqual({ status: 'expired', expiresAt: restart.expires_at, reopenedAt: null });
  });

  test.each([
    ['accepted', { status: 'accepted' }],
    ['declined', { status: 'declined' }],
    ['archived', { archived_at: ago(DAY_MS) }],
    ['never sent', { sent_at: null, viewed_at: null }],
    ['accepted after a reopen', { status: 'accepted', extension_auto_granted_at: ago(DAY_MS), expires_at: new Date(Date.now() + DAY_MS) }],
    ['reopened, then given a fixed date', { status: 'viewed', extension_auto_granted_at: ago(DAY_MS), expires_at: new Date(Date.now() + DAY_MS), estimate_data: JSON.stringify({ proposal: { enabled: true, validThrough: '2099-12-31' } }) }],
    ['still open and never reopened', { status: 'viewed', expires_at: new Date(Date.now() + DAY_MS) }],
    ['held for a new price', { estimate_data: JSON.stringify({ estimatorEngine: { reprice_pending_at: new Date().toISOString() } }) }],
    ['held on the county address check', { estimate_data: JSON.stringify({ addressUnverified: true }) }],
    ['a fixed-date bid', { estimate_data: JSON.stringify({ proposal: { enabled: true, validThrough: '2026-11-04' } }) }],
    ['a plan offer with its own end date', { estimate_data: JSON.stringify({ planStart: { offer: { jobId: crypto.randomUUID(), endsAt: '2026-11-05T04:59:59.000Z', firstVisitFrom: '2026-11-01' } } }) }],
    ['a plan restart quote', { source: 'plan_restart' }],
  ])('%s: the generic 404, nothing changed, nobody told', async (_label, overrides) => {
    const row = await seed(overrides);
    expect(await tap(row)).toEqual({ status: 404, body: BARE });
    expect(await rowOf(row)).toEqual(row);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  describe('with the pricing check on', () => {
    const { gates } = require('../config/feature-gates');
    const saved = gates.sendRequiresServerPricing;
    beforeAll(() => { gates.sendRequiresServerPricing = true; });
    afterAll(() => { gates.sendRequiresServerPricing = saved; });

    test.each([
      ['on an expired estimate', {}],
      ['on one another tap reopened', { status: 'viewed', extension_auto_granted_at: ago(DAY_MS), expires_at: new Date(Date.now() + DAY_MS) }],
    ])('a price it refuses, %s: the generic 404, nothing changed', async (_label, state) => {
      const row = await seed({ pricing_authority: 'CLIENT_FALLBACK', ...state });
      expect(await tap(row)).toEqual({ status: 404, body: BARE });
      expect(await rowOf(row)).toEqual(row);
    });

    // Every change lands after the route's own checks passed and before the extension locks the row.
    test.each([
      ['a price saved unverified', { pricing_authority: 'CLIENT_FALLBACK' }],
      ['a hold', { estimate_data: JSON.stringify({ estimatorEngine: { reprice_pending_at: new Date().toISOString() } }) }],
      ['a fixed date', { estimate_data: JSON.stringify({ proposal: { enabled: true, validThrough: '2026-11-04' } }) }],
      ['an accept', { status: 'accepted' }],
      ['an archive', { archived_at: new Date() }],
      ['a staff resend', { status: 'sending', updated_at: new Date() }],
      ['a resend scheduled for later', { status: 'scheduled', expires_at: new Date(Date.now() + 9 * DAY_MS) }],
    ])('%s that lands between the check and the write: the generic 404, no reopen, nobody told', async (_label, change) => {
      const extension = require('../services/estimate-extension');
      const row = await seed({ pricing_authority: 'SERVER' });
      const real = extension.extensionDeliverableUnderGate;
      let changed;
      const preflight = jest.spyOn(extension, 'extensionDeliverableUnderGate').mockImplementationOnce(async (...args) => {
        expect(await real(...args)).toBe(true);
        [changed] = await mockScoped('estimates').where({ id: row.id }).update(change).returning('*');
        return true;
      });
      expect(await tap(row)).toEqual({ status: 404, body: BARE });
      preflight.mockRestore();
      expect(await rowOf(row)).toEqual(changed);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(sendTemplate).not.toHaveBeenCalled();
      expect(notifyAdmin).not.toHaveBeenCalled();
    });
  });

  test('a send that crashed long ago still reopens; one in flight does not', async () => {
    const crashed = await seed({ status: 'sending', updated_at: ago(3600000) });
    await expectReopened(crashed, await tap(crashed));
    const inFlight = await seed({ status: 'sending', updated_at: new Date() });
    expect(await tap(inFlight)).toEqual({ status: 404, body: BARE });
    expect(await rowOf(inFlight)).toEqual(inFlight);
    jest.clearAllMocks();
    // Reopened before and still open: open is what the tap asks for, resend or not.
    const open = await seed({ status: 'sending', updated_at: new Date(), extension_auto_granted_at: ago(DAY_MS), expires_at: new Date(Date.now() + DAY_MS) });
    expect(await tap(open)).toEqual({
      status: 200, body: { success: true, autoExtended: true, expiresAt: open.expires_at.toISOString(), smsSent: false, emailSent: false },
    });
    expect(await rowOf(open)).toEqual(open);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  describe('a quote drafted from a call', () => {
    const { QUARANTINE_QUEUE_KEY } = require('../utils/estimate-claim-sql');
    const settled = { processing_status: 'processed', metadata: '{}' };
    // This verdict spares an expired row and blocks an open one.
    const priceAgreed = { metadata: JSON.stringify({ [QUARANTINE_QUEUE_KEY]: { price_agreed: { reason: 'price_agreed_on_call' } } }) };
    async function seedFromCall(call) {
      const [{ id }] = await mockScoped('call_log').insert({ ...settled, ...call }).returning('id');
      return { callId: id, row: await seed({ estimate_data: JSON.stringify({ estimatorEngine: { callLogId: id } }) }) };
    }
    // A bot user agent: the open is not recorded as a customer's.
    const card = async (row) => (await fetch(`http://127.0.0.1:${server.address().port}/estimates/${row.token}/data`, {
      headers: { 'user-agent': 'Googlebot/2.1', 'x-forwarded-for': '198.51.100.250' },
    })).json();

    test('a settled call: the card offers the button and the tap reopens it', async () => {
      const { row } = await seedFromCall({});
      expect(await card(row)).toMatchObject({ extensionRequestEligible: true, extensionSelfServe: true });
      await expectReopened(row, await tap(row));
    });

    test('a call that would block the reopened page: no button, and the tap is the generic 404', async () => {
      const { row } = await seedFromCall(priceAgreed);
      expect(await card(row)).toEqual(BARE);
      expect(await tap(row)).toEqual({ status: 404, body: BARE });
      expect(await rowOf(row)).toEqual(row);
    });

    test('a block that lands on the call between the check and the write: the generic 404, no reopen, nobody told', async () => {
      const extension = require('../services/estimate-extension');
      const { callId, row } = await seedFromCall({});
      const preflight = jest.spyOn(extension, 'extensionDeliverableUnderGate').mockImplementationOnce(async () => {
        await mockScoped('call_log').where({ id: callId }).update(priceAgreed);
        return true;
      });
      expect(await tap(row)).toEqual({ status: 404, body: BARE });
      preflight.mockRestore();
      expect(await rowOf(row)).toEqual(row);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(notifyAdmin).not.toHaveBeenCalled();
    });
  });

  test('five taps an hour from one address, then 429', async () => {
    const row = await seed({ status: 'accepted' });
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await tap(row, '203.0.113.77')).status);
    expect(statuses).toEqual([404, 404, 404, 404, 404, 429]);
  });
});
