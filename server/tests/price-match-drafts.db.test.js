// One open price-match list, through PostgreSQL and the real columns. Skips without DATABASE_URL; CI runs it.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

const { randomUUID } = require('crypto');
const knexFactory = require('knex');
const { createDraft, sendDraft, listDrafts, getDraft } = require('../services/price-scan/price-match-draft');
const { loadPastAsks, planAsks, withYearlySaving } = require('../services/price-scan/asks');

const match = (product, price, spend = 1000) => withYearlySaving({
  product,
  baseline: { vendor: 'SiteOne', price: 100, quantity: '1 gal' },
  competitor: { vendor: 'DoMyOwn', price, quantity: '1 gal', source_url: `https://x/${product}`, shipping: { amount: 0, basis: 'free' } },
}, spend);
const DAY = 86400000;

describeDb('price-match drafts through PostgreSQL', () => {
  const schema = `price_match_${randomUUID().replace(/-/g, '')}`;
  let knex;
  const notify = process.env.PRICE_MATCH_NOTIFY_OWNER;
  beforeAll(async () => {
    delete process.env.PRICE_MATCH_NOTIFY_OWNER; // no real email from a test
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 4 } });
    await knex.raw('CREATE SCHEMA ??', [schema]);
    await knex.raw('CREATE TABLE ??.price_match_drafts (LIKE public.price_match_drafts INCLUDING ALL)', [schema]);
  }, 30000);
  afterAll(async () => {
    if (notify !== undefined) process.env.PRICE_MATCH_NOTIFY_OWNER = notify;
    if (!knex) return;
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.destroy();
  });

  test('sent items are not asked again next Monday; the waiting list is replaced, and Mark is not emailed twice', async () => {
    const sendgrid = { isConfigured: () => true, sendOne: jest.fn(async () => ({ messageId: 'm' })) };
    const first = await createDraft(knex, [match('Cyper TC', 80), match('Blindside', 90)]);
    expect(await sendDraft(knex, first.id, { actor: 'Owner' }, { sendgrid })).toMatchObject({ ok: true });
    const waiting = await createDraft(knex, [match('Delta Dust', 93)]);

    const past = await loadPastAsks(knex);
    expect(past.open.map((d) => d.id)).toEqual([waiting.id]);
    const found = [match('Cyper TC', 79), match('Blindside', 90), match('Bifen XTS', 92), match('Tiny', 90, 100)];
    const plan = planAsks(found, past, new Set());
    expect(plan.top.map((m) => m.product)).toEqual(['Bifen XTS', 'Delta Dust']);

    const next = await createDraft(knex, plan.top, { rest: plan.rest, replaces: past.open.map((d) => d.id) });
    expect(next.other_matches.map((m) => m.product)).toEqual(['Tiny']);
    expect((await knex('price_match_drafts').orderBy('id').select('status')).map((r) => r.status)).toEqual(['sent', 'superseded', 'pending']);
    expect(await sendDraft(knex, next.id, {}, { sendgrid })).toMatchObject({ ok: false, reason: 'too_soon' });
    expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);

    // A list planned from a draft that was sent since is not saved.
    await expect(createDraft(knex, [match('Cyper TC', 70)], { replaces: [next.id, first.id] })).rejects.toMatchObject({ code: 'drafts_changed' });
    expect((await knex('price_match_drafts').orderBy('id').select('status')).map((r) => r.status)).toEqual(['sent', 'superseded', 'pending']);

    await knex('price_match_drafts').where({ id: first.id }).update({ sent_at: new Date(Date.now() - 91 * DAY) });
    expect((await loadPastAsks(knex)).settled).toEqual([]);
  });

  test('the list read names real columns and leaves the email out; one draft read alone has it', async () => {
    const made = await createDraft(knex, [match('Listed Item', 80)]);
    const line = (await listDrafts(knex, { status: null })).find((draft) => draft.id === made.id);
    expect(Object.keys(line).sort()).toEqual(['created_at', 'dismissed_at', 'id', 'included_count', 'sent_at', 'status', 'subject']);
    expect(line).toMatchObject({ status: 'pending', included_count: 1, sent_at: null, dismissed_at: null });
    expect((await getDraft(knex, made.id)).html).toContain('Listed Item');
  });

  test('two drafts sent at the same moment: Mark gets one email', async () => {
    await knex('price_match_drafts').del();
    const sendgrid = { isConfigured: () => true, sendOne: jest.fn(async () => ({ messageId: 'm' })) };
    const [a, b] = [await createDraft(knex, [match('A', 93)]), await createDraft(knex, [match('B', 93)])];
    const results = await Promise.all([a, b].map((d) => sendDraft(knex, d.id, {}, { sendgrid })));
    expect(results.map((r) => r.reason || 'sent').sort()).toEqual(['sent', 'too_soon']);
    expect(sendgrid.sendOne).toHaveBeenCalledTimes(1);
  });

  test('a long list reads a page at a time, newest first: no draft twice and none left out, also when all were made in one moment', async () => {
    await knex('price_match_drafts').del();
    const made = [];
    for (const name of ['One', 'Two', 'Three', 'Four', 'Five']) made.push(await createDraft(knex, [match(name, 80)]));
    await knex('price_match_drafts').whereNot({ id: made[4].id })
      .update({ status: 'dismissed', dismissed_at: new Date(), created_at: new Date('2026-12-01T12:00:00Z') });
    const over = ['sent', 'dismissed', 'superseded'];
    const newestFirst = made.slice(0, 4).map((d) => d.id).reverse(); // the fifth still waits: it is not history

    const first = await listDrafts(knex, { status: over, limit: 3 });
    expect(first.map((d) => d.id)).toEqual(newestFirst.slice(0, 3));
    const next = await listDrafts(knex, { status: over, limit: 3, before: first[2].id });
    expect(next.map((d) => d.id)).toEqual(newestFirst.slice(3));
    expect(await listDrafts(knex, { status: over, limit: 3, before: next[0].id })).toEqual([]);
    expect((await listDrafts(knex, { status: ['pending', 'sending'] })).map((d) => d.id)).toEqual([made[4].id]);
  });
});
