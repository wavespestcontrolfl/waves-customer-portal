/**
 * People at each home (live Postgres): a tie labels two customer records and nothing else. It answers the duplicate
 * question, gives it back when removed, survives a merge, and the agent never overrides a person. Made-up records.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const GATES = ['GATE_DUPLICATES_SAME_ADDRESS', 'GATE_DUPLICATES_SAME_NAME'];

maybeDescribe('people at a home (live Postgres)', () => {
  let db;
  let Home;
  let dedupe;
  let customerDuplicatePairs;
  let serial = 0;
  const made = [];
  const saved = {};

  beforeAll(() => {
    GATES.forEach((gate) => { saved[gate] = process.env[gate]; process.env[gate] = 'true'; });
    db = require('../models/db');
    Home = require('../services/home-people');
    dedupe = require('../services/customer-dedupe');
    ({ customerDuplicatePairs } = require('../services/duplicate-pairs'));
  });
  afterAll(async () => {
    GATES.forEach((gate) => { if (saved[gate] === undefined) delete process.env[gate]; else process.env[gate] = saved[gate]; });
    await db('customer_duplicate_dismissals').whereIn('customer_id_a', made).orWhereIn('customer_id_b', made).del();
    await db('customer_merge_journal').whereIn('winner_customer_id', made).del();
    await db('activity_log').whereIn('customer_id', made).del();
    await db('customers').whereIn('id', made).del();
    await db.destroy();
  });

  // Two people at one made-up home: same street and phone, different names.
  const home = (n) => ({ address_line1: `${n} Example Tie Way`, city: 'Bradenton', state: 'FL', zip: '34202' });
  async function customer(first, last, patch = {}) {
    serial += 1;
    const [{ id }] = await db('customers').insert({ first_name: first, last_name: last, phone: `+1555558${7000 + serial}`, active: true, pipeline_stage: 'new_lead', ...patch }).returning('id');
    made.push(id);
    return id;
  }
  async function family() {
    const at = home(5000 + serial);
    return { homeId: await customer('Grace', 'Tiefixture', at), personId: await customer('Marlon', 'Otherfixture', at) };
  }
  // The same person entered twice: the kept record's name, phone and street.
  async function copyOf(id) {
    const { first_name, last_name, phone, address_line1, city, state, zip } = await db('customers').where({ id }).first();
    return customer(first_name, last_name, { phone, address_line1, city, state, zip });
  }
  const tie = (ids, patch = {}) => Home.setHomePerson({ role: 'tenant', setBy: 'admin:Fixture', ...ids, ...patch });
  const listed = async (a, b) => (await customerDuplicatePairs(db)).some(({ id }) => id === [a, b].sort().join(':'));
  const answer = async (a, b) => { const [x, y] = [a, b].sort(); return db('customer_duplicate_dismissals').where({ customer_id_a: x, customer_id_b: y }).first(); };

  test('shows on both customers, in the right direction, with a name, a phone, a stage and a role only', async () => {
    const ids = await family();
    await db('customer_properties').insert({ customer_id: ids.homeId, active: true, is_primary: true, address_key: 'fixture-tie-key', ...home(1) });
    await db('customer_properties').insert({ customer_id: ids.personId, active: true, is_primary: true, address_key: 'fixture-tie-key', ...home(1) });
    const row = await tie(ids);
    expect(row).toMatchObject({ source: 'person', address_key: 'fixture-tie-key' });
    expect(await Home.listHomePeople(ids.homeId)).toEqual([expect.objectContaining({ customerId: ids.personId, name: 'Marlon Otherfixture', role: 'tenant', roleLabel: 'Tenant', isHome: true, setByAgent: false })]);
    const [seen] = await Home.listHomePeople(ids.personId);
    expect(seen).toMatchObject({ customerId: ids.homeId, isHome: false, address: '1 Example Tie Way' });
    expect(Object.keys(seen).sort()).toEqual(['address', 'addressKey', 'customerId', 'isHome', 'name', 'phone', 'role', 'roleLabel', 'setByAgent', 'stage']);
  });

  test('changes no customer, message setting, contact, login, payer, visit or bill', async () => {
    const ids = await family();
    await db('notification_prefs').insert([{ customer_id: ids.homeId, sms_enabled: false }, { customer_id: ids.personId }]).onConflict('customer_id').merge();
    const tables = ['customers', 'notification_prefs', 'customer_properties', 'invoices', 'scheduled_services', 'sms_log', 'customer_refresh_tokens', 'payment_methods', 'customer_access_codes'];
    const snapshot = () => Promise.all(tables.map((table) => db(table).whereIn(table === 'customers' ? 'id' : 'customer_id', Object.values(ids)).orderByRaw('1').select('*')));
    const before = await snapshot();
    await tie(ids);
    await tie(ids, { role: 'realtor' });
    await Home.removeHomePerson({ customerId: ids.homeId, otherId: ids.personId, removedBy: 'admin:Fixture' });
    expect(await snapshot()).toEqual(before);
  });

  test('a tied pair leaves the duplicate lists; removing the tie brings it back for a person but never for the nightly merge', async () => {
    const ids = await family();
    expect(await listed(ids.homeId, ids.personId)).toBe(true);
    await tie(ids);
    expect(await listed(ids.homeId, ids.personId)).toBe(false);
    // From the other person's side.
    await Home.removeHomePerson({ customerId: ids.personId, otherId: ids.homeId, removedBy: 'admin:Fixture' });
    expect(await Home.listHomePeople(ids.homeId)).toEqual([]);
    expect(await listed(ids.homeId, ids.personId)).toBe(true);
    expect((await answer(ids.homeId, ids.personId)).reason).toBe(dedupe.UNDO_MERGE_DISMISSAL_REASON);
  });

  test('a person\'s own "not a duplicate" outlives the tie', async () => {
    const ids = await family();
    const [a, b] = Object.values(ids).sort();
    await db('customer_duplicate_dismissals').insert({ customer_id_a: a, customer_id_b: b, reason: 'two neighbors', created_by: 'admin:Fixture' });
    await tie(ids);
    await Home.removeHomePerson({ customerId: ids.homeId, otherId: ids.personId, removedBy: 'admin:Fixture' });
    expect((await answer(a, b)).reason).toBe('two neighbors');
    expect(await listed(a, b)).toBe(false);
  });

  test('two homes in common leave the address blank: nobody said which', async () => {
    const ids = await family();
    for (const n of [1, 2]) for (const id of Object.values(ids)) await db('customer_properties').insert({ customer_id: id, active: true, address_key: `fixture-both-${serial}-${n}`, ...home(9900 + n) });
    await tie(ids);
    expect(await Home.listHomePeople(ids.homeId)).toEqual([expect.objectContaining({ address: null })]);
  });

  test('a new role keeps the address the tie was made at, after the person moved away', async () => {
    const at = home(9800 + serial);
    const ids = { homeId: await customer('Grace', 'Fixture', at), personId: await customer('Pat', 'Tenantfixture', at) };
    const address_key = `fixture-role-${serial}`;
    for (const id of Object.values(ids)) await db('customer_properties').insert({ customer_id: id, active: true, address_key, ...at });
    await tie(ids);
    await db('customer_properties').where({ customer_id: ids.personId }).update({ active: false });
    await tie(ids, { role: 'past_resident' });
    expect(await Home.listHomePeople(ids.homeId)).toEqual([expect.objectContaining({ role: 'past_resident', address: at.address_line1 })]);
  });

  test('a home that moved no longer shows an address for the person who stayed behind', async () => {
    const at = home(9750 + serial);
    const ids = { homeId: await customer('Grace', 'Fixture', at), personId: await customer('Pat', 'Tenantfixture', at) };
    for (const id of Object.values(ids)) await db('customer_properties').insert({ customer_id: id, active: true, address_key: `fixture-move-${serial}`, ...at, address_line2: 'Unit 4' });
    await tie(ids);
    expect((await Home.listHomePeople(ids.homeId))[0].address).toBe(`${at.address_line1}, Unit 4`);
    await db('customer_properties').where({ customer_id: ids.homeId }).update({ address_key: `fixture-moved-to-${serial}`, address_line1: '1 New Fixture Way' });
    expect((await Home.listHomePeople(ids.homeId))[0].address).toBeNull();
  });

  test('two ties for one pair at the same moment leave one', async () => {
    const ids = await family();
    await Promise.all([tie(ids), tie({ homeId: ids.personId, personId: ids.homeId }, { role: 'owner' }), tie(ids, { role: 'household' })]);
    expect(await db('home_people').whereIn('customer_id', Object.values(ids)).whereNull('removed_at')).toHaveLength(1);
  });

  describe('the agent', () => {
    const agent = (ids) => tie(ids, { source: 'agent', setBy: 'duplicates agent', role: 'household', quote: 'my wife Grace' });

    test('ties a new pair, and says it was the agent', async () => {
      const ids = await family();
      await agent(ids);
      expect(await Home.listHomePeople(ids.homeId)).toEqual([expect.objectContaining({ role: 'household', setByAgent: true })]);
    });

    test.each([
      ['set', (ids) => tie(ids)],
      ['removed', async (ids) => { await agent(ids); await Home.removeHomePerson({ customerId: ids.homeId, otherId: ids.personId, removedBy: 'admin:Fixture' }); }],
      ['answered', async ({ homeId, personId }) => {
        const [a, b] = [homeId, personId].sort();
        await db('customer_duplicate_dismissals').insert({ customer_id_a: a, customer_id_b: b, reason: null, created_by: 'admin:Fixture' });
      }],
    ])('never overrides what a person %s', async (_what, person) => {
      const ids = await family();
      await person(ids);
      const before = await Home.listHomePeople(ids.homeId);
      await expect(agent(ids)).rejects.toMatchObject({ code: 'person_decided' });
      expect(await Home.listHomePeople(ids.homeId)).toEqual(before);
    });
  });

  test.each([
    ['an unknown role', { role: 'boss' }, 'bad_role'],
    ['one record twice', { same: true }, 'same_record'],
    ['a record that was merged away', { gone: true }, 'gone'],
  ])('refuses %s', async (_name, { same, gone, ...patch }, code) => {
    const ids = await family();
    if (gone) await db('customers').where({ id: ids.personId }).update({ deleted_at: new Date() });
    await expect(tie(same ? { homeId: ids.homeId, personId: ids.homeId } : ids, patch)).rejects.toMatchObject({ code });
    expect(await db('home_people').whereIn('customer_id', Object.values(ids))).toEqual([]);
  });

  describe('a merge', () => {
    const merge = (winnerId, loserId) => dedupe.executeMerge({ winnerId, loserId, performedBy: 'fixture' });

    test('moves the retired record\'s ties to the kept customer, and the pair stays answered', async () => {
      const ids = await family();
      const copyId = await copyOf(ids.homeId);
      await tie({ homeId: copyId, personId: ids.personId });
      await merge(ids.homeId, copyId);
      expect(await Home.listHomePeople(ids.homeId)).toEqual([expect.objectContaining({ customerId: ids.personId, role: 'tenant' })]);
      expect(await listed(ids.homeId, ids.personId)).toBe(false);
    });

    test('ends a tie between the two, and keeps the kept customer\'s own tie to a person both had', async () => {
      const ids = await family();
      const copyId = await copyOf(ids.homeId);
      await tie({ homeId: ids.homeId, personId: copyId }, { role: 'household' });
      await tie(ids, { role: 'realtor' });
      await tie({ homeId: copyId, personId: ids.personId }, { role: 'other' });
      await merge(ids.homeId, copyId);
      expect(await Home.listHomePeople(ids.homeId)).toEqual([expect.objectContaining({ customerId: ids.personId, role: 'realtor' })]);
    });

    describe('where a person and the agent disagree across the two records', () => {
      const byAgent = (homeId, personId) => tie({ homeId, personId }, { source: 'agent', role: 'household' });
      const takenAway = async (homeId, personId) => { await tie({ homeId, personId }); await Home.removeHomePerson({ customerId: homeId, otherId: personId, removedBy: 'admin:Fixture' }); };

      test.each([
        ["the duplicate's staff tie beats the kept record's agent tie", byAgent, (h, p) => tie({ homeId: h, personId: p }, { role: 'realtor' }), ['realtor'], 'home_tie'],
        ["the agent's tie does not return where staff took one off the kept record", takenAway, byAgent, [], 'undo_merge'],
        ["the agent's tie ends where staff took one off the duplicate", byAgent, takenAway, [], 'undo_merge'],
      ])('%s, and an undo puts both back', async (_what, onKept, onCopy, roles, reason) => {
        const { homeId, personId } = await family();
        const copyId = await copyOf(homeId);
        await onKept(homeId, personId);
        await onCopy(copyId, personId);
        await db('notification_prefs').whereIn('customer_id', [homeId, copyId]).del();
        const state = async () => Promise.all([homeId, copyId].map(async (id) => [(await Home.listHomePeople(id)).map((p) => p.role), (await answer(id, personId)).reason]));
        const before = await state();
        const { journalId } = await merge(homeId, copyId);
        expect((await Home.listHomePeople(homeId)).map((p) => p.role)).toEqual(roles);
        expect((await answer(homeId, personId)).reason).toBe(reason);
        await dedupe.revertMerge({ journalId, performedBy: 'fixture' });
        expect(await state()).toEqual(before);
      });
    });

    test('undone, brings back a tie it ended and takes back the answers it carried, but not one a person gave since', async () => {
      for (const answered of [false, true]) {
        const ids = await family();
        const copyId = await copyOf(ids.homeId);
        const realtorId = await customer('Pat', 'Realtorfixture', home(9500 + serial));
        await tie(ids, { role: 'household' });
        await tie({ homeId: copyId, personId: ids.personId });
        await tie({ homeId: copyId, personId: realtorId }, { role: 'realtor' });
        await db('notification_prefs').whereIn('customer_id', [ids.homeId, copyId]).del();
        const { journalId } = await merge(ids.homeId, copyId);
        expect((await answer(ids.homeId, realtorId)).reason).toBe('home_tie');
        await new Promise((done) => { setTimeout(done, 5); });
        if (answered) await db('customer_duplicate_dismissals').where({ customer_id_a: [ids.homeId, realtorId].sort()[0], customer_id_b: [ids.homeId, realtorId].sort()[1] }).update({ reason: 'two people', created_by: 'admin:Fixture' });
        await dedupe.revertMerge({ journalId, performedBy: 'fixture' });
        const roles = async (id) => (await Home.listHomePeople(id)).map(({ customerId, role }) => `${customerId}:${role}`).sort();
        expect(await roles(ids.homeId)).toEqual([`${ids.personId}:household`]);
        expect(await roles(copyId)).toEqual([`${ids.personId}:tenant`, `${realtorId}:realtor`].sort());
        expect((await answer(ids.homeId, realtorId))?.reason).toBe(answered ? 'two people' : dedupe.UNDO_MERGE_DISMISSAL_REASON);
        expect((await answer(copyId, realtorId)).reason).toBe('home_tie');
      }
    });

    test('two merges undone, newest first, leave no tie on the kept customer, and the pair for a person', async () => {
      const ids = await family();
      const [tiedCopy, plainCopy] = [await copyOf(ids.homeId), await copyOf(ids.homeId)];
      await tie({ homeId: tiedCopy, personId: ids.personId });
      await db('notification_prefs').whereIn('customer_id', [ids.homeId, tiedCopy, plainCopy]).del();
      const first = await merge(ids.homeId, tiedCopy);
      const second = await merge(ids.homeId, plainCopy);
      await dedupe.revertMerge({ journalId: second.journalId, performedBy: 'fixture' });
      expect((await answer(ids.homeId, ids.personId)).reason).toBe('home_tie');
      await dedupe.revertMerge({ journalId: first.journalId, performedBy: 'fixture' });
      expect((await answer(ids.homeId, ids.personId)).reason).toBe(dedupe.UNDO_MERGE_DISMISSAL_REASON);
      expect(await Home.listHomePeople(ids.homeId)).toEqual([]);
      expect((await answer(tiedCopy, ids.personId)).reason).toBe('home_tie');
    });

    test('two merges on both sides of a tie undo, newest first, though the second had ended it', async () => {
      const a = await family();
      const c = await copyOf(a.homeId);
      const d = await copyOf(a.personId);
      await tie(a);
      await tie({ homeId: c, personId: d });
      await db('notification_prefs').whereIn('customer_id', [a.homeId, a.personId, c, d]).del();
      const first = await merge(a.homeId, c);
      const second = await merge(a.personId, d);
      await dedupe.revertMerge({ journalId: second.journalId, performedBy: 'fixture' });
      await dedupe.revertMerge({ journalId: first.journalId, performedBy: 'fixture' });
      expect((await Home.listHomePeople(a.homeId)).map((p) => p.customerId)).toEqual([a.personId]);
      expect((await Home.listHomePeople(c)).map((p) => p.customerId)).toEqual([d]);
    });

    test('two merges on both sides of two ties, the older one undone: the tie the newer one ended comes back', async () => {
      const a = await family();
      const [b, d] = [await copyOf(a.homeId), await copyOf(a.personId)];
      await tie(a, { role: 'realtor' });
      await tie({ homeId: b, personId: d });
      await db('notification_prefs').whereIn('customer_id', [a.homeId, a.personId, b, d]).del();
      const older = await merge(a.homeId, b);
      await merge(d, a.personId);
      await dedupe.revertMerge({ journalId: older.journalId, performedBy: 'fixture' });
      const roles = async (id) => (await Home.listHomePeople(id)).map((p) => `${p.customerId}:${p.role}`);
      expect(await roles(a.homeId)).toEqual([`${d}:realtor`]);
      expect(await roles(b)).toEqual([`${d}:tenant`]);
      expect((await answer(a.homeId, d)).reason).toBe('home_tie');
      expect(await listed(a.homeId, d)).toBe(false);
    });

    test('an undone merge\'s "never by itself" outlives two later merges and the undo of the older one', async () => {
      const a = await family();
      const [b, q] = [await copyOf(a.homeId), await copyOf(a.personId)];
      const [first, second] = [a.homeId, a.personId].sort();
      await db('customer_duplicate_dismissals').insert({ customer_id_a: first, customer_id_b: second, reason: dedupe.UNDO_MERGE_DISMISSAL_REASON, created_by: 'admin:Fixture' });
      await tie({ homeId: b, personId: q });
      await db('notification_prefs').whereIn('customer_id', [a.homeId, a.personId, b, q]).del();
      const older = await merge(a.homeId, b);
      await merge(a.personId, q);
      expect((await answer(a.homeId, a.personId)).reason).toBe('home_tie');
      await dedupe.revertMerge({ journalId: older.journalId, performedBy: 'fixture' });
      expect((await answer(a.homeId, a.personId)).reason).toBe(dedupe.UNDO_MERGE_DISMISSAL_REASON);
    });

    test('undone, a tie made since then no longer shows the restored customer\'s address', async () => {
      const elsewhere = home(9700 + serial);
      const keptId = await customer('Grace', 'Fixture', home(9600 + serial));
      const copyId = await copyOf(keptId);
      const tenantId = await customer('Pat', 'Tenantfixture', elsewhere);
      const address_key = `fixture-moved-${serial}`;
      for (const id of [copyId, tenantId]) await db('customer_properties').insert({ customer_id: id, active: true, address_key, ...elsewhere });
      await db('notification_prefs').whereIn('customer_id', [keptId, copyId]).del();
      const { journalId } = await merge(keptId, copyId);
      await tie({ homeId: keptId, personId: tenantId });
      expect((await Home.listHomePeople(keptId))[0].address).toBe(elsewhere.address_line1);
      await dedupe.revertMerge({ journalId, performedBy: 'fixture' });
      expect(await Home.listHomePeople(keptId)).toEqual([expect.objectContaining({ customerId: tenantId, address: null })]);
    });

    test('undone after the other person was merged too, a returned tie is still no duplicate', async () => {
      const ids = await family();
      const copyId = await copyOf(ids.homeId);
      const keptPersonId = await copyOf(ids.personId);
      await tie({ homeId: copyId, personId: ids.personId });
      await db('notification_prefs').whereIn('customer_id', [ids.homeId, copyId]).del();
      const { journalId } = await merge(ids.homeId, copyId);
      await merge(keptPersonId, ids.personId);
      const undoing = await dedupe.revertMerge({ journalId, performedBy: 'fixture' }).catch((err) => err);
      const [liveTie] = await db('home_people').whereNull('removed_at').where((q) => q.where({ person_customer_id: keptPersonId }).orWhere({ customer_id: keptPersonId }));
      expect([undoing instanceof Error, liveTie.customer_id]).toEqual([false, copyId]);
      expect((await answer(copyId, keptPersonId)).reason).toBe('home_tie');
    });

    test('undone after the other person was merged too, a tie a person took away still never merges by itself', async () => {
      const ids = await family();
      const copyId = await copyOf(ids.homeId);
      const keptPersonId = await copyOf(ids.personId);
      await tie({ homeId: copyId, personId: ids.personId });
      await Home.removeHomePerson({ customerId: copyId, otherId: ids.personId, removedBy: 'admin:Fixture' });
      await db('notification_prefs').whereIn('customer_id', [ids.homeId, copyId]).del();
      const { journalId } = await merge(ids.homeId, copyId);
      await merge(keptPersonId, ids.personId);
      await dedupe.revertMerge({ journalId, performedBy: 'fixture' });
      expect((await answer(copyId, keptPersonId)).reason).toBe(dedupe.UNDO_MERGE_DISMISSAL_REASON);
    });

    test('a role changed by someone who waited for the merge counts as a change after it', async () => {
      const ids = await family();
      await tie(ids);
      const [{ began }] = (await db.transaction(async (trx) => {
        const start = await trx.raw('SELECT now() AS began');
        await trx.raw('SELECT pg_sleep(0.05)');
        await Home.setHomePerson({ ...ids, role: 'other', setBy: 'admin:Fixture' }, trx);
        return start;
      })).rows;
      const row = await db('home_people').where({ customer_id: ids.homeId }).first();
      expect(row.updated_at.getTime()).toBeGreaterThan(began.getTime() + 40);
    });

    test('a tie a person took away still never merges by itself after its record is merged', async () => {
      const ids = await family();
      const copyId = await copyOf(ids.homeId);
      await tie({ homeId: copyId, personId: ids.personId });
      await Home.removeHomePerson({ customerId: copyId, otherId: ids.personId, removedBy: 'admin:Fixture' });
      await merge(ids.homeId, copyId);
      expect((await answer(ids.homeId, ids.personId)).reason).toBe(dedupe.UNDO_MERGE_DISMISSAL_REASON);
    });

    test('undone, gives the restored record its tie back; a role changed since then refuses the undo', async () => {
      for (const change of [false, true]) {
        const ids = await family();
        const copyId = await copyOf(ids.homeId);
        await db('notification_prefs').whereIn('customer_id', [ids.homeId, copyId]).del();
        await tie({ homeId: copyId, personId: ids.personId });
        const { journalId } = await merge(ids.homeId, copyId);
        // The undo compares whole milliseconds; a person's tap is never in the merge's own.
        await new Promise((done) => { setTimeout(done, 5); });
        if (change) await tie(ids, { role: 'owner' });
        const undo = dedupe.revertMerge({ journalId, performedBy: 'fixture' });
        if (change) await expect(undo).rejects.toThrow(/home_people/);
        else {
          await undo;
          expect(await Home.listHomePeople(copyId)).toEqual([expect.objectContaining({ customerId: ids.personId, role: 'tenant' })]);
          expect(await Home.listHomePeople(ids.homeId)).toEqual([]);
        }
      }
    });
  });

  test('the migration runs twice and rolls back', async () => {
    const migration = require('../models/migrations/20261224220000_home_people');
    const address = require('../models/migrations/20261225000000_home_people_address_key');
    await migration.up(db);
    await address.up(db);
    const trx = await db.transaction();
    try {
      await address.down(trx);
      expect(await trx.schema.hasColumn('home_people', 'property_id')).toBe(true);
      await migration.down(trx);
      expect(await trx.schema.hasTable('home_people')).toBe(false);
      await migration.up(trx);
      await address.up(trx);
      expect(await trx.schema.hasColumn('home_people', 'address_key')).toBe(true);
    } finally {
      await trx.rollback();
    }
  });
});
