// The Rebates list on a real database, in a transaction that is rolled back. Every program, page and email is made up.
const SKIP = !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

jest.mock('../services/admin-alert-episodes', () => ({ raiseAdminAlertWithReopen: jest.fn(async () => ({})), closeAdminAlertKeys: jest.fn(async () => 1) }));

d('the Rebates list', () => {
  const NOW = new Date('2026-12-30T22:00:00Z');
  const ROLLBACK = new Error('rollback');
  let db; let rebates; let sources;

  beforeAll(() => {
    db = require('../models/db');
    rebates = require('../services/price-scan/rebates');
    sources = require('../services/price-scan/rebate-sources');
  });
  afterAll(() => db.destroy());

  const seeded = (row, fn) => expect(db.transaction(async (trx) => {
    await trx('rebate_money').del();
    await trx('rebate_programs').del();
    const [program] = await trx('rebate_programs').insert({ slug: 'zorvex', name: 'Zorvex Rewards', benefit: '5% back', store: 'Zorvex Supply', opens_on: '2026-10-01', closes_on: '2027-01-15', ...row }).returning('*');
    const list = (now = NOW) => rebates.loadRebates({ conn: trx, now });
    const one = async (now) => (await list(now)).programs[0];
    const decide = (body, now = NOW) => rebates.decide(program.id, body, { conn: trx, by: 'Owner', now });
    await fn({ trx, program, list, one, decide });
    throw ROLLBACK;
  })).rejects.toBe(ROLLBACK);

  test('a deadline within 30 days is something to do now; a yearly one comes back a year later as a guess', () => seeded({}, async ({ one }) => {
    expect(await one()).toMatchObject({ group: 'now', closesOn: '2027-01-15', expected: false });
    expect(await one(new Date('2026-11-01T17:00:00Z'))).toMatchObject({ group: 'open' });
    expect(await one(new Date('2027-01-16T17:00:00Z'))).toMatchObject({ group: 'later', opensOn: '2027-10-01', closesOn: '2028-01-15', expected: true });
    expect(await one(new Date('2027-09-20T17:00:00Z'))).toMatchObject({ group: 'now' });
  }));

  test('a program for something we do not carry is listed, and asks for nothing', () => seeded({ store: null }, async ({ one }) => {
    expect(await one()).toMatchObject({ group: 'open' });
    expect(await one(new Date('2027-09-20T17:00:00Z'))).toMatchObject({ group: 'later' });
  }));

  test('a one-time program goes away when it ends', () => seeded({ yearly: false }, async ({ list }) => {
    expect((await list(new Date('2027-01-16T17:00:00Z'))).programs).toEqual([]);
  }));

  test('joining or skipping holds for this window only', () => seeded({}, async ({ one, decide }) => {
    await decide({ action: 'skipped' });
    expect(await one()).toMatchObject({ group: 'skipped' });
    await decide({ action: 'joined' });
    expect(await one()).toMatchObject({ group: 'joined', status: 'joined' });
    expect(await one(new Date('2027-10-05T17:00:00Z'))).toMatchObject({ status: 'new', group: 'open' });
  }));

  test('money owed is not money paid; a second tap on Paid adds nothing; undo takes it back', () => seeded({}, async ({ list, one, decide, trx }) => {
    await decide({ action: 'owed', amount: '40.10', on: '2027-02-15' });
    await decide({ action: 'owed', amount: '64.5', on: '2027-02-15' }); // corrected, not added
    expect(await one()).toMatchObject({ group: 'owed', owed: 64.5, claimBy: '2027-02-15' });
    expect((await list()).paid).toEqual([]);
    await decide({ action: 'claimed' });
    await decide({ action: 'owed', amount: '64.5', on: '2027-02-15' });
    expect(await one()).toMatchObject({ claimed: true }); // a correction is still claimed
    await decide({ action: 'paid', amount: 64.5, on: '2026-12-30' });
    await expect(decide({ action: 'paid', amount: 64.5, on: '2026-12-30' })).rejects.toMatchObject({ status: 400 });
    const { paid } = await list();
    expect(paid).toEqual([expect.objectContaining({ name: 'Zorvex Rewards', amount: 64.5, paidOn: '2026-12-30' })]);
    expect(await rebates.removePaid(paid[0].id, { conn: trx })).toBe(true);
    expect((await list()).paid).toEqual([]);
    expect(await one()).toMatchObject({ group: 'owed', owed: 64.5, claimed: true, claimBy: '2027-02-15' }); // owed again, as it was
    await decide({ action: 'paid', amount: 60, on: '2026-12-30' });
    await decide({ action: 'owed', amount: 12 });
    const [{ id }] = (await list()).paid;
    await expect(rebates.removePaid(id, { conn: trx })).rejects.toMatchObject({ status: 400 });
    expect(await one()).toMatchObject({ owed: 12 });
  }));

  test('one redemption saved twice is one payment, and a second redemption is another', () => seeded({ kind: 'points', status: 'joined', yearly: false, opens_on: null, closes_on: null }, async ({ trx, list, decide }) => {
    const save = { action: 'paid', amount: 25, on: '2026-12-30', requestId: '11111111-1111-4111-8111-111111111111' };
    await decide(save);
    await decide(save);
    expect((await list()).paid).toHaveLength(1);
    await decide({ ...save, requestId: '22222222-2222-4222-8222-222222222222' });
    expect((await list()).paid).toHaveLength(2);
    expect(await rebates.removePaid(save.requestId, { conn: trx })).toBe(true);
    expect((await list()).paid).toHaveLength(1);
    await expect(decide({ ...save, requestId: undefined })).rejects.toMatchObject({ status: 400 });
  }));

  test('refuses an amount or a date that cannot be right', () => seeded({}, async ({ decide }) => {
    for (const body of [{ action: 'owed', amount: 0 }, { action: 'owed', amount: 'x' }, { action: 'paid', amount: 5 }, { action: 'paid', amount: 5, on: '2027-01-02' }, { action: 'constructor' }, { action: 'claimed' }]) {
      await expect(decide(body)).rejects.toMatchObject({ status: 400 });
    }
  }));

  test('only a percent rebate that is joined and open changes what a price comes to', () => {
    const program = { status: 'joined', open: true, group: 'owed', name: 'Zorvex Early', store: 'Zorvex Store', percentBack: 3 };
    expect(rebates.afterRebate({ store: 'zorvex store', price: 100 }, [program])).toEqual({ name: 'Zorvex Early', off: 3 });
    for (const other of [{ ...program, status: 'new' }, { ...program, open: false }, { ...program, store: 'Else' }, { ...program, percentBack: null }]) {
      expect(rebates.afterRebate({ store: 'Zorvex Store', price: 100 }, [other])).toBeNull();
    }
  });

  const html = (body, status = 200) => async () => new Response(body, { status, headers: { 'content-type': 'text/html' } });
  const refresh = (trx, fetchImpl, now = NOW) => { const raise = require('../services/admin-alert-episodes').raiseAdminAlertWithReopen; raise.mockClear(); return sources.refreshRebates({ conn: trx, now, fetchImpl }).then((result) => ({ result, raise })); };

  test('a page with new dates near the expected ones replaces the guess, once a month', () => seeded({ url: 'https://zorvex.example', expected: true, opens_on: '2027-02-01', closes_on: '2027-04-30' }, async ({ trx, one }) => {
    const { result } = await refresh(trx, html('<p>Order by</p><p>February 9, 2027 - May 7, 2027</p><p>June 1, 2027 - June 30, 2027</p>'));
    expect(result.pages).toEqual({ pages: 1, failed: 0 });
    expect(await one()).toMatchObject({ opensOn: '2027-02-09', closesOn: '2027-05-07', expected: false, confirmed: true });
    expect((await refresh(trx, html('')))).toMatchObject({ result: { pages: { pages: 0 } } });
  }));

  test('new dates keep a choice made for this window and drop one made for a window that is over', () => seeded({ url: 'https://zorvex.example', opens_on: '2026-02-01', closes_on: '2026-04-30', status: 'skipped', status_until: '2026-04-30' }, async ({ trx, one }) => {
    await refresh(trx, html('<p>February 9, 2027 - May 7, 2027</p>'));
    expect(await one()).toMatchObject({ closesOn: '2027-05-07', status: 'new' });
    await trx('rebate_programs').update({ status: 'joined', status_until: '2027-05-07' });
    await refresh(trx, html('<p>February 9, 2027 - May 14, 2027</p>'), new Date('2027-02-15T13:00:00Z'));
    expect(await one(new Date('2027-05-10T17:00:00Z'))).toMatchObject({ closesOn: '2027-05-14', status: 'joined' });
  }));

  test('a deadline moved later is found after the old one has passed, and the choice stays', () => seeded({ url: 'https://zorvex.example', words: JSON.stringify(['zorvex rewards']), yearly: true, status: 'joined', status_until: '2027-01-15' }, async ({ trx, one }) => {
    const [late, later] = [new Date('2027-01-16T17:00:00Z'), new Date('2027-02-01T17:00:00Z')];
    await refresh(trx, html('<p>October 1, 2026 - January 31, 2027</p>'), late);
    expect(await one(late)).toMatchObject({ opensOn: '2026-10-01', closesOn: '2027-01-31', status: 'joined' });
    await email(trx, { subject: 'Zorvex Rewards rebate', body_text: 'Extended through February 10, 2027.', received_at: later });
    await refresh(trx, html(''), new Date('2027-02-02T17:00:00Z'));
    expect(await one(later)).toMatchObject({ opensOn: '2026-10-01', closesOn: '2027-02-10', status: 'joined' });
  }));

  test('a rebate that runs all year keeps its own deadline; a date that is not its end is no deadline', () => seeded({}, async ({ trx, list }) => {
    await trx('products_catalog').insert({ name: 'Zorvexone SC', category: 'Insecticide', active: true });
    const at = new Date('2027-01-04T15:00:00Z');
    await email(trx, { subject: 'All year rebate', body_text: 'Zorvexone SC: ends December 31.', received_at: at });
    await email(trx, { subject: 'Undated rebate', body_text: 'Zorvexone SC. Published January 2. See you October 20, 2027. The last one ended through January 3.', received_at: at });
    await refresh(trx, html(''), new Date('2027-01-04T18:00:00Z'));
    const closes = Object.fromEntries((await list(at)).programs.map(({ name, closesOn, expected }) => [name, [closesOn, expected]]));
    expect(closes).toMatchObject({ 'All year rebate': ['2027-12-31', false], 'Undated rebate': ['2027-02-03', true] });
  }));

  test('a choice made while its page is being read still ends with the window', () => seeded({ url: 'https://zorvex.example', yearly: true }, async ({ trx, one, decide }) => {
    const page = html('<p>October 1, 2026 - January 31, 2027</p>');
    await refresh(trx, async (...args) => { await decide({ action: 'skipped' }); return page(...args); });
    expect(await one()).toMatchObject({ status: 'skipped', closesOn: '2027-01-31' });
    expect(await one(new Date('2027-02-01T17:00:00Z'))).toMatchObject({ status: 'new', group: 'later' });
  }));

  test('only products we carry are named, each with the one catalog product its picture comes from', () => seeded({ products: JSON.stringify(['Zorvexone', 'Zorvexone SC', 'Not ours']) }, async ({ trx, one }) => {
    const [short] = await trx('products_catalog').insert({ name: 'Zorvexone SC', category: 'Insecticide', active: true }).returning('id');
    await trx('products_catalog').insert([{ name: 'Zorvexone SC 1 gal', category: 'Insecticide', active: true }, { name: 'Not ours', category: 'Insecticide', active: false }]);
    expect((await one()).products).toEqual([{ id: short.id, name: 'Zorvexone' }, { id: short.id, name: 'Zorvexone SC' }]);
  }));

  test('two windows that both fit, or a page that is refused, change no date; the refused page is named', () => seeded({ url: 'https://zorvex.example', expected: true, opens_on: '2027-02-01', closes_on: '2027-04-30' }, async ({ trx, one, list }) => {
    await refresh(trx, html('<p>February 9, 2027 - May 7, 2027</p><p>February 1, 2027 - April 20, 2027</p>'));
    expect(await one()).toMatchObject({ opensOn: '2027-02-01', expected: true });
    await refresh(trx, html('no', 403), new Date('2027-01-04T13:00:00Z'));
    expect(await one()).toMatchObject({ opensOn: '2027-02-01', expected: true });
    expect(await trx('rebate_programs').first('page_read')).toEqual({ page_read: false });
  }));

  const email = (trx, extra) => trx('emails').insert({
    gmail_id: `zorvex-${Math.random()}`, gmail_thread_id: 'zorvex', from_address: 'news@pctonline.com', from_name: 'PCT', subject: 'Zorvex fall rebate', body_text: 'Zorvexone SC: $10 back. Offer ends January 20, 2027.',
    received_at: new Date('2026-12-29T15:00:00Z'), authentication_results: 'mx.google.com; dkim=pass header.i=@pctonline.com header.d=pctonline.com; spf=pass smtp.mailfrom=pctonline.com; dmarc=pass header.from=pctonline.com', ...extra,
  });

  test('a rebate email that names something we carry becomes a line, once; other mail does not', () => seeded({}, async ({ trx, list }) => {
    await trx('products_catalog').insert({ name: 'Zorvexone SC', category: 'Insecticide', active: true });
    await email(trx, {});
    await email(trx, { subject: 'Zorvex news' });
    await email(trx, { subject: 'Other rebate', body_text: 'Something we never buy' });
    await email(trx, { subject: 'Forged rebate', authentication_results: 'mx.google.com; dkim=fail; spf=fail' });
    await refresh(trx, html(''));
    await refresh(trx, html(''));
    const found = (await list()).programs.filter(({ name }) => name !== 'Zorvex Rewards');
    expect(found).toEqual([expect.objectContaining({ name: 'Zorvex fall rebate', closesOn: '2027-01-20', products: [{ id: expect.any(String), name: 'Zorvexone SC' }], benefit: null, group: 'now' })]);
  }));

  test('an older email never replaces the dates a newer page gave', () => seeded({ url: 'https://zorvex.example', words: JSON.stringify(['zorvex rewards']) }, async ({ trx, one }) => {
    await email(trx, { subject: 'Zorvex Rewards rebate', body_text: 'Offer ends January 20, 2027.' });
    await refresh(trx, html('<p>October 1, 2026 - January 31, 2027</p>'));
    expect(await one()).toMatchObject({ closesOn: '2027-01-31' });
    await email(trx, { subject: 'Zorvex Rewards rebate', body_text: 'Offer ends February 5, 2027.', received_at: new Date('2026-12-31T15:00:00Z') });
    await refresh(trx, html(''), new Date('2026-12-31T22:00:00Z'));
    expect(await one()).toMatchObject({ closesOn: '2027-02-05' });
  }));

  test('a later email with the same subject moves the deadline and keeps the choice', () => seeded({}, async ({ trx, list }) => {
    await trx('products_catalog').insert({ name: 'Zorvexone SC', category: 'Insecticide', active: true });
    await email(trx, {});
    await refresh(trx, html(''));
    await trx('rebate_programs').where({ source: 'email' }).update({ status: 'joined', status_until: '2027-01-20' });
    await email(trx, { received_at: new Date('2026-12-29T19:00:00Z'), body_text: 'Zorvexone SC: extended. Offer ends February 10, 2027.' }); // the same afternoon
    await refresh(trx, html(''));
    await email(trx, { received_at: new Date('2026-12-31T16:00:00Z'), body_text: 'Zorvexone SC: do not miss it.' });
    await refresh(trx, html(''), new Date('2026-12-31T22:00:00Z'));
    expect((await list()).programs.find(({ name }) => name === 'Zorvex fall rebate')).toMatchObject({ closesOn: '2027-02-10', status: 'joined', expected: false });
  }));

  test('one bell for what is due, and none when nothing is', () => seeded({ step: 'Register' }, async ({ trx, decide }) => {
    const { raise } = await refresh(trx, html(''));
    expect(raise).toHaveBeenCalledTimes(1);
    const [, headline, why, opts] = [...raise.mock.calls[0]];
    expect([headline, why]).toEqual([expect.stringContaining('look at 1 rebate'), 'Zorvex Rewards: register, ends 1/15.']);
    expect(opts).toMatchObject({ dedupeKey: 'rebates-due', refreshOnDedupe: true });
    expect(opts.ringOnRefresh({}, { itemKeys: [...opts.metadata.itemKeys, 'one that left'] })).toBe(false);
    expect(opts.ringOnRefresh({}, { itemKeys: ['another'] })).toBe(true);
    await decide({ action: 'joined' });
    expect((await refresh(trx, html(''))).raise).not.toHaveBeenCalled();
    expect(require('../services/admin-alert-episodes').closeAdminAlertKeys).toHaveBeenCalledWith(trx, ['rebates-due'], 'count_zero', expect.anything());
  }));
});
