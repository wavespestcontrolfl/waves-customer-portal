/**
 * The "entered twice" bells (duplicate-bell-kinds.js) against live Postgres: a new pair rings once by name, each answer a
 * person can give closes it for good, and a read that fails changes nothing. Made-up records; every row is deleted after.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

const { etDateString, addETDays } = require('../utils/datetime-et');
const { withoutIds } = require('./helpers/without-ids');

jest.setTimeout(60000);

const BACKLOG_KEY = 'attention_bells_backlog';
const GATES = ['GATE_DUPLICATES_SAME_ADDRESS', 'GATE_DUPLICATES_SAME_NAME'];

maybeDescribe('bells for something entered twice (live Postgres)', () => {
  let db;
  let runAttentionBells;
  let DUPLICATE_KINDS;
  let savedBacklog;
  let serial = 0;
  const savedGates = {};
  const made = [];
  let mine = [];

  const insert = async (table, row) => {
    const [saved] = await db(table).insert(row).returning('*');
    made.unshift([table, saved.id]);
    mine.push(saved.id);
    return saved;
  };
  const change = (table, row, patch) => db(table).where({ id: row.id }).update(patch);
  const kindOf = (prefix) => DUPLICATE_KINDS.find((entry) => entry.prefix === prefix);
  // The real kind over the records this test made (`mine` starts empty before each one).
  const ours = (kind) => ({
    ...kind,
    load: async () => (await kind.load()).filter(({ id }) => id.split(':').every((part) => mine.includes(part))),
  });
  const run = (...prefixes) => runAttentionBells({ kinds: prefixes.map((prefix) => ours(kindOf(prefix))) });
  const keyFor = (prefix, a, b) => `${prefix}${a.id}:${b.id}`;
  const pairKey = (a, b) => `customer-duplicate:${[a.id, b.id].sort().join(':')}`;
  const bell = (key) => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [key]).orderBy('created_at', 'desc').first();
  const customer = (first, last, patch = {}) => {
    serial += 1;
    return insert('customers', { first_name: first, last_name: last, phone: `+1555555${7400 + serial}`, active: true, pipeline_stage: 'active_customer', ...patch });
  };
  const home = (number) => ({ address_line1: `${number} Example Fixture Way`, city: 'Bradenton', state: 'FL', zip: '34202' });
  const setBacklog = (value) => db('system_settings').insert({ key: BACKLOG_KEY, value: JSON.stringify(value) }).onConflict('key').merge(['value']);
  const notDuplicates = (a, b, reason = null) => {
    const [first, second] = [a.id, b.id].sort();
    return insert('customer_duplicate_dismissals', { customer_id_a: first, customer_id_b: second, reason, created_by: 'fixture' });
  };

  beforeAll(async () => {
    GATES.forEach((gate) => { savedGates[gate] = process.env[gate]; process.env[gate] = 'true'; });
    db = require('../models/db');
    ({ runAttentionBells } = require('../services/attention-bells'));
    ({ DUPLICATE_KINDS } = require('../services/duplicate-bell-kinds'));
    savedBacklog = await db('system_settings').where({ key: BACKLOG_KEY }).first();
  });
  const clearBells = async () => {
    const ids = made.map(([, id]) => String(id));
    await db('notifications').whereRaw("split_part(metadata->>'dedupeKey', ':', 2) = ANY(?::text[])", [ids]).del();
    await db('notifications').whereRaw("starts_with(metadata->>'dedupeKey', 'attention-group:')").del();
  };
  // Every kind already had its first run, with nothing waiting.
  beforeEach(async () => { mine = []; await clearBells(); await setBacklog(Object.fromEntries(DUPLICATE_KINDS.map(({ prefix }) => [prefix, []]))); });
  afterAll(async () => {
    await clearBells();
    await db('customer_merge_journal').whereIn('winner_customer_id', made.map(([, id]) => id)).del();
    for (const [table, id] of made) await db(table).where({ id }).del();
    await db('system_settings').where({ key: BACKLOG_KEY }).del();
    if (savedBacklog) await db('system_settings').insert(savedBacklog);
    GATES.forEach((gate) => { if (savedGates[gate] === undefined) delete process.env[gate]; else process.env[gate] = savedGates[gate]; });
    await db.destroy();
  });

  describe('customers', () => {
    test('two names at one address ring once, by name; "not a duplicate" closes it and it never comes back', async () => {
      const lee = await customer('Lee', 'Sample', home(9101));
      const kim = await customer('Kim', 'Demo', home(9101));
      await run('customer-duplicate:');
      const opened = await bell(pairKey(lee, kim));
      expect(opened).toMatchObject({ category: 'customer', body: 'Same address, different phone numbers.', link: '/admin/customers/duplicates', done_at: null });
      expect(opened.title).toMatch(/^Customers — (Lee Sample and Kim Demo|Kim Demo and Lee Sample) may be one customer$/);
      expect((await run('customer-duplicate:')).raised).toBe(0);

      await notDuplicates(kim, lee);
      await run('customer-duplicate:');
      expect(await bell(pairKey(lee, kim))).toMatchObject({ id: opened.id, resolution: 'Merged, tied to one home, or marked as not a duplicate' });
      expect((await run('customer-duplicate:')).raised).toBe(0);
      expect((await bell(pairKey(lee, kim))).done_at).not.toBeNull();
    });

    test('one name at two addresses rings, and a merge closes it', async () => {
      const kept = await customer('Robin', 'Twicefixture', home(9111));
      const copy = await customer('Robin', 'Twicefixture', home(9222));
      await run('customer-duplicate:');
      expect(await bell(pairKey(kept, copy))).toMatchObject({
        title: 'Customers — Robin Twicefixture may be in twice', body: 'Same name, but the phone and address are different.', done_at: null,
      });
      await change('customers', copy, { active: false, deleted_at: new Date() });
      await run('customer-duplicate:');
      expect(await bell(pairKey(kept, copy))).toMatchObject({ resolution: 'Merged, tied to one home, or marked as not a duplicate' });
    });

    test('two records with a Stripe profile each: the alert says they cannot be merged yet', async () => {
      const [a, b] = [await customer('Paid', 'Twicefixture', { ...home(9121), stripe_customer_id: 'cus_fixture_a' }), await customer('Paid', 'Twicefixture', { ...home(9121), stripe_customer_id: 'cus_fixture_b' })];
      await run('customer-duplicate:');
      expect((await bell(pairKey(a, b))).body).toBe('Both have a Stripe profile: two different ones cannot be merged until one is removed.');
    });

    test('a merge a person undid stays on the page and does not ring', async () => {
      const kept = await customer('Undone', 'Fixture', home(9131));
      const copy = await customer('Undone', 'Fixture', home(9131));
      await notDuplicates(kept, copy, require('../services/customer-dedupe').UNDO_MERGE_DISMISSAL_REASON);
      expect((await run('customer-duplicate:')).raised).toBe(0);
      const listed = (await require('../services/duplicate-pairs').customerDuplicatePairs(db)).map(({ id }) => id);
      expect(listed).toContain([kept.id, copy.id].sort().join(':'));
    });

    test('the pairs already waiting on the first run are one counted bell', async () => {
      await db('system_settings').where({ key: BACKLOG_KEY }).del();
      const [a, b] = [await customer('Old', 'Pilefixture', home(9141)), await customer('Old', 'Pilefixture', home(9141))];
      await run('customer-duplicate:');
      expect(await bell(pairKey(a, b))).toBeUndefined();
      expect((await bell('attention-group:customer-duplicate')).title).toMatch(/^Customers — \d+ possible duplicates? to review$/);
    });

    test.each([
      ['the "not a duplicate" answers', 'customer_duplicate_dismissals', 9151],
      ['the saved addresses', 'customer_properties', 9153],
    ])('a failed read of %s closes nothing and rings nothing', async (_name, table, number) => {
      const [a, b] = [await customer('Failed', `Read${number}`, home(number)), await customer('Failed', `Read${number}`, home(number))];
      await run('customer-duplicate:');
      await change('customers', b, { active: false });
      await db.raw('ALTER TABLE ?? RENAME TO ??', [table, `${table}_away`]);
      try {
        expect((await run('customer-duplicate:')).failed).toEqual(['customer-duplicate:']);
      } finally {
        await db.raw('ALTER TABLE ?? RENAME TO ??', [`${table}_away`, table]);
      }
      expect((await bell(pairKey(a, b))).done_at).toBeNull();
      await run('customer-duplicate:');
      expect((await bell(pairKey(a, b))).done_at).not.toBeNull();
    });

    test('a list whose switch is off names no pair', async () => {
      const [a, b] = [await customer('Gate', 'Offfixture', home(9161)), await customer('Gate', 'Offfixture', home(9161))];
      process.env.GATE_DUPLICATES_SAME_ADDRESS = 'false';
      try { await run('customer-duplicate:'); } finally { process.env.GATE_DUPLICATES_SAME_ADDRESS = 'true'; }
      expect(await bell(pairKey(a, b))).toBeUndefined();
    });
  });

  describe('the buttons on a customer alert', () => {
    const buttonsOf = (row) => row.metadata.buttons.items.map(({ id }) => id);
    const tap = async (a, b, id) => {
      const { items } = (await bell(pairKey(a, b))).metadata.buttons;
      const item = items.find((button) => button.id === id);
      return require('../services/duplicate-alert-buttons').buttonHandler.run({ item, technicianId: '00000000-0000-4000-8000-000000000001' });
    };
    const alive = async (row) => !(await db('customers').where({ id: row.id }).first('deleted_at')).deleted_at;

    test('Merge asks by name, says it cannot be undone with one tap, merges, and the alert closes', async () => {
      const kept = await customer('Lee', 'Sample', home(9301));
      const copy = await customer('Leeann', 'Sample', { ...home(9301), pipeline_stage: 'new_lead' });
      await run('customer-duplicate:');
      const { items } = (await bell(pairKey(kept, copy))).metadata.buttons;
      expect(items.map(({ id }) => id)).toEqual(['merge', 'tie_home', 'not_duplicate']);
      expect([items[0].args.winner, items[0].args.loser].sort()).toEqual([kept.id, copy.id].sort());
      expect(items[0].prompt).toMatch(/^Merge Lee(ann)? Sample into Lee(ann)? Sample, which cannot be undone with one tap\?$/);
      expect(await tap(kept, copy, 'merge')).toMatchObject({ ok: true, resolution: 'Merged' });
      expect([await alive(kept), await alive(copy)].filter(Boolean)).toHaveLength(1);
      await run('customer-duplicate:');
      expect((await bell(pairKey(kept, copy))).done_at).not.toBeNull();
    });

    test('Merge refuses, and changes nothing, when it would clear a permission to text', async () => {
      const kept = await customer('Lee', 'Sample', {
        ...home(9302), service_contact_name: 'Kim Demo', service_contact_phone: '+15555557399', service_contacts_consent_at: new Date(),
      });
      const copy = await customer('Leeann', 'Sample', { ...home(9302), pipeline_stage: 'new_lead', service_contact2_name: 'Pat Fixture', service_contact2_phone: '+15555557398' });
      await run('customer-duplicate:');
      const result = await tap(kept, copy, 'merge');
      expect(result).toMatchObject({ ok: false, code: 'refused' });
      expect(result.message).toContain('clear a permission to text');
      expect([await alive(kept), await alive(copy)]).toEqual([true, true]);
    });

    test('Merge stops when a customer is edited between the permission check and the merge', async () => {
      const kept = await customer('Lee', 'Sample', home(9309));
      const copy = await customer('Leeann', 'Sample', { ...home(9309), pipeline_stage: 'new_lead' });
      await run('customer-duplicate:');
      const dedupe = require('../services/customer-dedupe');
      const merge = dedupe.executeMerge;
      const spy = jest.spyOn(dedupe, 'executeMerge').mockImplementation(async (args) => {
        await change('customers', kept, { updated_at: new Date(Date.now() + 1000) });
        return merge(args);
      });
      try { expect(await tap(kept, copy, 'merge')).toMatchObject({ ok: false, code: 'refused' }); } finally { spy.mockRestore(); }
      expect([await alive(kept), await alive(copy)]).toEqual([true, true]);
    });

    test('a name with an initial still rings, and asks without the names', async () => {
      const [a, b] = [await customer('J.', 'Sample', home(9310)), await customer('J.', 'Sample', home(9310))];
      await run('customer-duplicate:');
      expect((await bell(pairKey(a, b))).metadata.buttons.items[0]).toMatchObject({ id: 'merge', prompt: 'Merge these two records, which cannot be undone with one tap?' });
    });

    test('a late Tie to home keeps the role a person already picked', async () => {
      const [lee, kim] = [await customer('Lee', 'Sample', home(9311)), await customer('Kim', 'Demo', home(9311))];
      await run('customer-duplicate:');
      await require('../services/home-people').setHomePerson({ homeId: kim.id, personId: lee.id, role: 'tenant', setBy: 'admin:Fixture' });
      expect(await tap(lee, kim, 'tie_home')).toMatchObject({ ok: true, message: 'Already tied to one home.' });
      expect(await db('home_people').whereIn('customer_id', [lee.id, kim.id])).toEqual([expect.objectContaining({ customer_id: kim.id, role: 'tenant' })]);
    });

    test.each([['tie_home', 9303, 1], ['not_duplicate', 9304, 0]])('%s merges nothing, and the alert closes', async (id, number, ties) => {
      const lee = await customer('Lee', 'Sample', home(number));
      const kim = await customer('Kim', 'Demo', home(number));
      await run('customer-duplicate:');
      expect(await tap(lee, kim, id)).toMatchObject({ ok: true });
      expect([await alive(lee), await alive(kim)]).toEqual([true, true]);
      expect(await db('home_people').whereIn('customer_id', [lee.id, kim.id])).toHaveLength(ties);
      await run('customer-duplicate:');
      expect((await bell(pairKey(lee, kim))).done_at).not.toBeNull();
    });

    test('Merge is not offered for two Stripe profiles or two addresses, and a late tap on an answered pair merges nothing', async () => {
      const lee = await customer('Lee', 'Sample', { ...home(9305), stripe_customer_id: `cus_a${Date.now()}` });
      const kim = await customer('Kim', 'Demo', { ...home(9305), stripe_customer_id: `cus_b${Date.now()}` });
      const one = await customer('Pat', 'Fixture', home(9306));
      const two = await customer('Pat', 'Fixture', home(9307));
      const [ann, bob] = [await customer('Ann', 'Sample', home(9308)), await customer('Bob', 'Demo', home(9308))];
      await run('customer-duplicate:');
      expect(buttonsOf(await bell(pairKey(lee, kim)))).toEqual(['tie_home', 'not_duplicate']);
      expect(buttonsOf(await bell(pairKey(one, two)))).toEqual(['tie_home', 'not_duplicate']);
      await notDuplicates(ann, bob);
      expect(await tap(ann, bob, 'merge')).toMatchObject({ ok: false, code: 'refused' });
      expect([await alive(ann), await alive(bob)]).toEqual([true, true]);
    });
  });

  test('two spellings of one neighborhood ring once and close on "not the same"', async () => {
    const place = (name) => insert('neighborhoods', { name, county: 'manatee', active: true, match_key: `manatee|${name.toLowerCase()}`, source: 'staff' });
    const [one, two] = [await place('Quokka Fixture Phase 1'), await place('Quokka Fixture Phase 2')];
    const key = `neighborhood-duplicate:${[one.id, two.id].sort().join(':')}`;
    await run('neighborhood-duplicate:');
    expect(await bell(key)).toMatchObject({ title: expect.stringMatching(/^Customers — Quokka Fixture Phase \d/), link: '/admin/dispatch?tab=gate-codes&view=review', done_at: null });
    await require('../services/neighborhood-merge').dismissSuggestion(db, { sourceId: two.id, targetId: one.id });
    await run('neighborhood-duplicate:');
    expect(await bell(key)).toMatchObject({ resolution: 'Merged, or marked as different places' });
    await db('neighborhood_merge_dismissals').where({ source_id: two.id }).del();
  });

  describe('visits, bills, homes and codes', () => {
    let person;
    const far = () => etDateString(addETDays(new Date(), 30));
    const visit = (patch = {}) => insert('scheduled_services', { customer_id: person.id, scheduled_date: far(), service_type: 'Fixture Pest Control', status: 'confirmed', ...patch });
    const bill = (visitRow, patch = {}) => {
      serial += 1;
      const number = `FIXTURE-DUP-${Date.now()}-${serial}`;
      return insert('invoices', { customer_id: person.id, scheduled_service_id: visitRow.id, invoice_number: number, token: number, status: 'sent', total: 120, ...patch });
    };
    const code = (patch = {}) => insert('customer_access_codes', {
      customer_id: person.id, kind: 'door', code: '4 5 6 7', life: 'standing', status: 'active', source_type: 'staff', value_hash: `fixture-${serial += 1}`, ...patch,
    });
    beforeAll(async () => { person = await customer('Pat', 'Repeatfixture'); });

    test('a visit with two live bills rings; a draft or a void one does not; voiding the extra closes it', async () => {
      const row = await visit();
      const first = await bill(row, { created_at: addETDays(new Date(), -1) });
      await bill(row, { status: 'void' });
      await bill(row, { status: 'draft' });
      expect((await run('visit-billed-twice:')).raised).toBe(0);
      const extra = await bill(row, { total: 95.5 });
      await run('visit-billed-twice:');
      const key = keyFor('visit-billed-twice:', first, extra);
      expect(await bell(key)).toMatchObject({ category: 'billing', body: 'One visit has two bills, $120.00 and $95.50.', link: `/admin/invoices?invoice=${extra.id}`, done_at: null });
      await change('invoices', extra, { status: 'void' });
      await run('visit-billed-twice:');
      expect(await bell(key)).toMatchObject({ resolution: 'Only one bill is left for the visit' });
    });

    test('the same service booked twice in one day rings; another service, or a day the morning email covers, does not', async () => {
      const first = await visit({ created_at: addETDays(new Date(), -1), service_type: 'Fixture Lawn' });
      await visit({ service_type: 'Fixture Termite' });
      const soon = etDateString(addETDays(new Date(), 3));
      await visit({ scheduled_date: soon, service_type: 'Fixture Soon' });
      await visit({ scheduled_date: soon, service_type: 'Fixture Soon' });
      expect((await run('visit-booked-twice:')).raised).toBe(0);
      const again = await visit({ service_type: 'fixture lawn' });
      await run('visit-booked-twice:');
      const key = keyFor('visit-booked-twice:', first, again);
      const opened = await bell(key);
      expect(opened).toMatchObject({ category: 'schedule', link: `/admin/schedule?date=${far()}&appointment=${again.id}`, done_at: null });
      expect(opened.title).toMatch(/^Schedule — Pat Repeatfixture may be booked twice/);
      await change('scheduled_services', again, { status: 'cancelled' });
      await run('visit-booked-twice:');
      expect((await bell(key)).done_at).not.toBeNull();
    });

    test('one code saved twice rings without showing it; two different codes never do', async () => {
      const first = await code({ created_at: addETDays(new Date(), -1) });
      await code({ code: '9999' });
      expect((await run('code-saved-twice:')).raised).toBe(0);
      const again = await code({ code: '4567' });
      await run('code-saved-twice:');
      const key = keyFor('code-saved-twice:', first, again);
      const opened = await bell(key);
      expect(opened).toMatchObject({ title: "Customers — Pat Repeatfixture's access code is saved twice", done_at: null });
      expect(withoutIds([opened.title, opened.body, opened.link])).not.toMatch(/4 5 6 7|4567/);
      await change('customer_access_codes', again, { status: 'retired' });
      await run('code-saved-twice:');
      expect(await bell(key)).toMatchObject({ resolution: 'The code is saved once' });
    });

    test('no more than ten of these ring in one day, over all kinds; the rest ring the next day', async () => {
      const count = async () => Number((await db('notifications').whereRaw("metadata->>'dedupeKey' ~ '^(code-saved-twice|visit-booked-twice):'").count('* as n').first()).n);
      const five = (make) => Promise.all(Array.from({ length: 5 }, (_, i) => make(i)));
      const codes = (from) => five(async (i) => { await code({ code: `cap-${from}-${i}` }); await code({ code: `cap-${from}-${i}` }); });
      await codes('a');
      await run('code-saved-twice:', 'visit-booked-twice:');
      await five(async (i) => { await visit({ service_type: `Fixture Cap ${i}` }); await visit({ service_type: `Fixture Cap ${i}` }); });
      await run('code-saved-twice:', 'visit-booked-twice:');
      const { rings } = kindOf('code-saved-twice:').dailyLimit;
      expect(rings).toBe(10);
      expect(await count()).toBe(10);
      await codes('b');
      expect((await run('code-saved-twice:', 'visit-booked-twice:')).raised).toBe(0);
      expect(await count()).toBe(10);
      // The next day.
      const { value } = await db('system_settings').where({ key: BACKLOG_KEY }).first('value');
      const kept = JSON.parse(value);
      expect(kept.rings_today).toEqual({ day: etDateString(), count: 10 });
      await setBacklog({ ...kept, rings_today: { ...kept.rings_today, day: etDateString(addETDays(new Date(), -1)) } });
      expect((await run('code-saved-twice:', 'visit-booked-twice:')).raised).toBe(5);
    });

    test('a counted bell that rings again uses up one more of the ten', async () => {
      const six = (from) => Promise.all(Array.from({ length: 6 }, async (_, i) => { await code({ code: `burst-${from}-${i}` }); await code({ code: `burst-${from}-${i}` }); }));
      const tally = async () => JSON.parse((await db('system_settings').where({ key: BACKLOG_KEY }).first('value')).value).rings_today.count;
      await six('a');
      await run('code-saved-twice:');
      expect(await tally()).toBe(1);
      await run('code-saved-twice:');
      expect(await tally()).toBe(1);
      await six('b');
      await run('code-saved-twice:');
      expect(await tally()).toBe(2);
    });

    test('a one-visit code used for two visits is not a duplicate', async () => {
      await code({ life: 'visit' });
      await code({ life: 'visit' });
      expect((await run('code-saved-twice:')).raised).toBe(0);
    });
  });
});
