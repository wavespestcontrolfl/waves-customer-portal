/**
 * IB hold_newsletter on the migrated PostgreSQL (owner ruling 2026-12-24): the real Cancel schedule, its calendar week and
 * its planned issue. Everything is in one transaction that is rolled back, and nothing is ever sent.
 */
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
const sender = require('../services/newsletter-sender');
const route = require('../routes/admin-newsletter');
const { PEST_INSIDER_TYPE } = require('../config/newsletter-types');
const { executeNewsletterHoldTool, cardLines } = require('../services/intelligence-bar/newsletter-hold-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');

jest.setTimeout(60000);
const owner = { fullAccess: true, isAdmin: true };
const ENV = { GATE_IB_PLATFORM: 'true', GATE_IB_NEWSLETTER_HOLD: 'true', GATE_NEWSLETTER_AUTO_SEND: '' };
// Two Thursdays far from any real issue; 12:00Z is 7:00 AM in Florida in winter.
const [WEEK, AT] = ['2039-01-06', new Date('2039-01-06T12:00:00Z')];

(process.env.DATABASE_URL ? describe : describe.skip)('holding a newsletter from the bar, on PostgreSQL', () => {
  let conn; let held;
  const put = async (extra = {}) => {
    const id = randomUUID();
    await mockTrx('newsletter_sends').insert({ id, subject: `Synthetic issue ${id.slice(0, 8)}`, status: 'scheduled', scheduled_for: AT, proof_token: id, proof_sent_at: new Date(), proof_approved_at: new Date(), proof_approval_email_id: randomUUID(), ...extra });
    return row(id);
  };
  const row = (id) => mockTrx('newsletter_sends').where({ id }).first();
  const linkWeek = (send) => mockTrx('newsletter_calendar').insert({ week_of: WEEK, target_send_at: AT, status: 'scheduled', send_id: send.id });
  const week = (send) => mockTrx('newsletter_calendar').where({ send_id: send.id }).first('status');
  const run = (input = {}, context = owner) => executeNewsletterHoldTool('hold_newsletter', input, context);
  const confirm = (card, input = {}) => run({ ...input, confirmed: true, _verified_newsletter_hold_version: card._version }, { ...owner, confirmed: true });
  const words = (card) => cardLines(card).map((line) => line.text).join('\n');

  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    held = Object.keys(ENV).map((key) => [key, process.env[key]]);
    Object.assign(process.env, ENV);
    mockTrx = await conn.transaction();
    await mockTrx('newsletter_sends').where({ status: 'scheduled' }).update({ status: 'draft' });
    jest.spyOn(sender, 'sendCampaign').mockRejectedValue(new Error('never'));
  });
  afterEach(async () => {
    expect(sender.sendCampaign).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    for (const [key, value] of held) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await mockTrx.rollback();
  });
  afterAll(() => conn?.destroy());

  test('the only scheduled issue is held: a draft with no time and no approval', async () => {
    const send = await put();
    const card = await run();
    expect(words(card)).toContain(`Hold the newsletter “${send.subject}”, scheduled for `);
    expect(words(card)).toMatch(/Jan(uary)? 6.* at 7:00\s?AM/);
    expect(words(card)).toContain('schedule it again on the Newsletter page');
    // No week and no planned issue: nothing is said about what the portal does next.
    expect(words(card)).not.toContain('The portal');
    expect(await row(send.id)).toEqual(send);
    expect(await confirm(card)).toMatchObject({ success: true });
    expect(await row(send.id)).toMatchObject({ status: 'draft', scheduled_for: null, proof_token: null, proof_sent_at: null, proof_approved_at: null, sent_at: null });
    expect(await confirm(card)).toMatchObject({ code: 'none_scheduled', preview_changed: true });
  });

  test.each([
    ['approved by email: the week waits for a fresh approval', {}, '', 'drafted', 'may email a fresh copy for approval'],
    ['queued by the switch: the week is skipped', { proof_approval_email_id: null }, '', 'skipped', 'not put this issue back'],
    ['the switch is on: the week is skipped', {}, 'true', 'skipped', 'not put this issue back'],
  ])('%s, as the card says', async (_name, extra, autoSend, status, said) => {
    process.env.GATE_NEWSLETTER_AUTO_SEND = autoSend;
    const send = await put(extra);
    await linkWeek(send);
    const card = await run();
    expect(words(card)).toContain(said);
    expect(await confirm(card)).toMatchObject({ success: true });
    expect(await week(send)).toEqual({ status });
  });

  test('a planned Waves Pest Insider issue is held with it', async () => {
    const send = await put({ newsletter_type: PEST_INSIDER_TYPE });
    await mockTrx('pest_insider_issues').insert({ issue_date: WEEK, status: 'scheduled', send_id: send.id });
    const card = await run();
    expect(words(card)).toContain('not put this issue back');
    expect(await confirm(card)).toMatchObject({ success: true });
    expect(await mockTrx('pest_insider_issues').where({ send_id: send.id }).first('status')).toEqual({ status: 'held' });
  });

  test('an issue is asked for, never picked', async () => {
    expect(await run()).toMatchObject({ code: 'none_scheduled' });
    const [one, two] = [await put(), await put()];
    expect(await run()).toMatchObject({ code: 'choose_newsletter', newsletters: expect.arrayContaining([expect.objectContaining({ subject: one.subject }), expect.objectContaining({ subject: two.subject })]) });
    expect(await run({ subject: 'no such words' })).toMatchObject({ code: 'choose_newsletter' });
    const input = { subject: two.subject.toUpperCase() };
    expect(await confirm(await run(input), input)).toMatchObject({ success: true });
    expect([(await row(one.id)).status, (await row(two.id)).status]).toEqual(['scheduled', 'draft']);
  });

  test('two issues with the same subject are told apart by the one chosen from the list', async () => {
    const subject = 'Synthetic twin issue';
    const later = new Date('2039-01-13T12:00:00Z');
    const [one, two] = [await put({ subject }), await put({ subject, scheduled_for: later })];
    const asked = await run({ subject });
    expect(asked.code).toBe('choose_newsletter');
    const chosen = asked.newsletters.find((row) => /Jan(uary)? 13/.test(row.scheduled));
    expect(chosen.newsletter_id).toBe(two.id);
    const input = { subject, newsletter_id: chosen.newsletter_id };
    const card = await run(input);
    expect(words(card)).toMatch(/Jan(uary)? 13/);
    expect(await confirm(card, input)).toMatchObject({ success: true });
    expect([(await row(one.id)).status, (await row(two.id)).status]).toEqual(['scheduled', 'draft']);
    // Once it is held, its id finds nothing, and the other is offered, not picked.
    expect(await run(input)).toMatchObject({ code: 'choose_newsletter', newsletters: [expect.objectContaining({ newsletter_id: one.id })] });
  });

  test('a changed issue needs a fresh card, and one that is going out is not called held', async () => {
    const send = await put();
    const card = await run();
    await mockTrx('newsletter_sends').where({ id: send.id }).update({ scheduled_for: new Date('2039-01-13T12:00:00Z') });
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
    expect((await row(send.id)).status).toBe('scheduled');
    const fresh = await run();
    const { cancelScheduledSend } = route;
    const step = jest.spyOn(route, 'cancelScheduledSend');
    step.mockImplementationOnce(async (id) => { await mockTrx('newsletter_sends').where({ id }).update({ status: 'sending' }); return cancelScheduledSend(id); });
    expect(await confirm(fresh)).toMatchObject({ failed: true });
    expect((await row(send.id)).status).toBe('sending');
    await mockTrx('newsletter_sends').where({ id: send.id }).update({ status: 'scheduled' });
    step.mockResolvedValueOnce({ status: 409, body: { error: 'claimed' } });
    expect(await confirm(fresh)).toMatchObject({ failed: true, code: 'already_sending', error: expect.stringContaining('Too late') });
    step.mockRejectedValueOnce(new Error('connection lost'));
    expect(await confirm(fresh)).toMatchObject({ outcome_unknown: true });
  });

  test('owner login only, off by default, never without a card, and nothing in the bar sends one', async () => {
    await put();
    const action = registry.actions.get('hold_newsletter');
    expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(true);
    expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: false })).toBe(false);
    expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
    expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('hold_newsletter')).toBe(true);
    expect([...registry.actions.keys()].filter((name) => /newsletter/.test(name) && gates.WRITE_TWO_STEP_TOOL_NAMES.has(name))).toEqual(['hold_newsletter']);
    expect(await run({}, { isAdmin: true })).toMatchObject({ code: 'permission_denied' });
    expect(await run({ confirmed: true })).toMatchObject({ code: 'approval_required' });
    delete process.env.GATE_IB_NEWSLETTER_HOLD;
    expect(await run()).toMatchObject({ code: 'gate_off' });
  });
});
