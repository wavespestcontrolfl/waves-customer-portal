const knex = require('knex');
const {
  applyCustomerNameOrder,
  applyCustomerSearchFilter,
  matchedHomeAddressSql,
  applyStableCustomerOrder,
} = require('../services/customer-list-search');

const connection = process.env.C360_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
let database;

const rows = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    first_name: 'Zoë-Exact',
    last_name: 'O’Test',
    email: 'exact@example.invalid',
    phone: '+1 202 555 0101',
    address_line1: '1 Synthetic Way',
    city: 'Fixture City',
    state: 'FL',
    zip: '00001',
    company_name: 'Exact Fixture',
    lead_score: 10,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    first_name: 'O-Test',
    last_name: 'Alpha',
    email: 'first@example.invalid',
    phone: '+1 202 555 0102',
    address_line1: '2 Synthetic Way',
    city: 'Fixture City',
    state: 'FL',
    zip: '00002',
    company_name: 'First Fixture',
    lead_score: 20,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    first_name: 'Prefix',
    last_name: "O'Testing",
    email: 'prefix@example.invalid',
    phone: '+1 202 555 0103',
    address_line1: '3 Synthetic Way',
    city: 'Fixture City',
    state: 'FL',
    zip: '00003',
    company_name: 'Prefix Fixture',
    lead_score: 10,
  },
  {
    id: '00000000-0000-4000-8000-000000000004',
    first_name: 'Incidental',
    last_name: 'Match',
    email: 'incidental@example.invalid',
    phone: '+1 202 555 0104',
    address_line1: '4 OTest Lane',
    city: 'Fixture City',
    state: 'FL',
    zip: '00004',
    company_name: 'Incidental Fixture',
    lead_score: 10,
  },
  {
    id: '00000000-0000-4000-8000-000000000005',
    first_name: 'Contact',
    last_name: 'Fallback',
    email: 'literal_%@example.invalid',
    phone: '+1 (941) 555-0100',
    address_line1: '5 Contact Lane',
    city: 'Fixture City',
    state: 'FL',
    zip: '00005',
    company_name: 'Contact Fixture',
    lead_score: 10,
  },
  {
    id: '00000000-0000-4000-8000-000000000006',
    first_name: 'Wildcard',
    last_name: 'Control',
    email: 'literal-ax@example.invalid',
    phone: '+1 202 555 0106',
    address_line1: '6 Synthetic Way',
    city: 'Fixture City',
    state: 'FL',
    zip: '00006',
    company_name: 'Wildcard Fixture',
    lead_score: 10,
  },
  {
    id: '00000000-0000-4000-8000-000000000010',
    first_name: 'Page',
    last_name: 'Boundary',
    email: 'page-10@example.invalid',
    phone: '+1 202 555 0110',
    address_line1: '10 Synthetic Way',
    city: 'Fixture City',
    state: 'FL',
    zip: '00010',
    company_name: 'Paging Fixture',
    lead_score: 30,
  },
  {
    id: '00000000-0000-4000-8000-000000000011',
    first_name: 'Page',
    last_name: 'Boundary',
    email: 'page-11@example.invalid',
    phone: '+1 202 555 0111',
    address_line1: '11 Synthetic Way',
    city: 'Fixture City',
    state: 'FL',
    zip: '00011',
    company_name: 'Paging Fixture',
    lead_score: 30,
  },
];

async function withCustomers(work) {
  return database.transaction(async (trx) => {
    await trx.raw(`
      CREATE TEMP TABLE customers (
        id uuid PRIMARY KEY,
        first_name text,
        last_name text,
        company_name text,
        phone text,
        email text,
        address_line1 text,
        address_line2 text,
        city text,
        state text,
        zip text,
        account_id text,
        profile_label text,
        lead_score integer
      ) ON COMMIT DROP
    `);
    await trx('customers').insert(rows);
    return work(trx);
  });
}

async function matchingIds(trx, search, { homes = true } = {}) {
  const query = applyCustomerSearchFilter(trx('customers').select('customers.id'), search, { homes });
  return (await applyCustomerNameOrder(query, search)).map((row) => row.id);
}

postgres('customer list search PostgreSQL behavior', () => {
  beforeAll(() => {
    const databaseName = decodeURIComponent(new URL(connection).pathname.replace(/^\/+/, ''));
    if (!/^waves_qa_[a-f0-9]{32}$/.test(databaseName) || process.env.RAILWAY_ENVIRONMENT === 'production') {
      throw new Error('Customer search integration tests require a verified private waves_qa_<32hex> database');
    }
    database = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
  });

  afterAll(async () => {
    if (database) await database.destroy();
  });

  test('orders exact and reversed punctuation-normalized Unicode names ahead of lesser name and incidental matches', async () => {
    await withCustomers(async (trx) => {
      expect(await matchingIds(trx, "O'Test Zoë Exact")).toEqual([
        '00000000-0000-4000-8000-000000000001',
      ]);
      expect(await matchingIds(trx, "Zoë-Exact O'Test")).toEqual([
        '00000000-0000-4000-8000-000000000001',
      ]);
      expect(await matchingIds(trx, 'OTest')).toEqual([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
        '00000000-0000-4000-8000-000000000004',
      ]);
      expect(await matchingIds(trx, 'Zoë Exact')).toEqual([
        '00000000-0000-4000-8000-000000000001',
      ]);
    });
  });

  test('keeps address, phone, and email fallbacks while treating wildcard characters literally', async () => {
    await withCustomers(async (trx) => {
      expect(await matchingIds(trx, '4 OTest Lane')).toEqual([
        '00000000-0000-4000-8000-000000000004',
      ]);
      expect(await matchingIds(trx, '9415550100')).toEqual([
        '00000000-0000-4000-8000-000000000005',
      ]);
      expect(await matchingIds(trx, 'literal_%')).toEqual([
        '00000000-0000-4000-8000-000000000005',
      ]);
      expect(await matchingIds(trx, 'literal-ax@example.invalid')).toEqual([
        '00000000-0000-4000-8000-000000000006',
      ]);
    });
  });

  test('finds the owner from a second home pasted as written, unit and state included', async () => {
    await withCustomers(async (trx) => {
      await trx.raw(`CREATE TEMP TABLE customer_properties (
        id uuid DEFAULT gen_random_uuid(), is_primary boolean DEFAULT false,
        customer_id uuid, active boolean, address_line1 text, address_line2 text, city text, state text, zip text
      ) ON COMMIT DROP`);
      await trx('customer_properties').insert({
        customer_id: '00000000-0000-4000-8000-000000000010', active: true,
        address_line1: '100 Sample Main St', address_line2: 'Apt 5', city: 'Sarasota', state: 'FL', zip: '34202',
      });
      expect(await matchingIds(trx, '100 Sample Main St, Apt 5, Sarasota, FL 34202')).toEqual([
        '00000000-0000-4000-8000-000000000010',
      ]);
      // A technician's search (homes off) never finds a customer by another home.
      expect(await matchingIds(trx, '100 Sample Main St, Apt 5, Sarasota, FL 34202', { homes: false })).toEqual([]);
      // The result names the home that matched, not the customer row's address.
      const [row] = await trx('customers').select('customers.id', matchedHomeAddressSql(trx, '100 Sample Main St Apt 5', { homes: true }))
        .where('customers.id', '00000000-0000-4000-8000-000000000010');
      expect(row.matched_home_address).toBe('100 Sample Main St, Apt 5, Sarasota');
      expect(await matchingIds(trx, '100 Sample Main St, Apt 6, Sarasota')).toEqual([]);
      // The 5 of a ZIP or of unit 52 is not unit 5.
      await trx('customer_properties').update({ address_line2: 'Apt 4', zip: '34205' });
      expect(await matchingIds(trx, '100 Sample Main St Apt 5')).toEqual([]);
      await trx('customer_properties').update({ address_line2: 'Apt 52' });
      expect(await matchingIds(trx, '100 Sample Main St Apt 5')).toEqual([]);
      await trx('customer_properties').update({ address_line2: 'Apt 5', zip: '34202' });
      await trx('customer_properties').update({ active: false });
      expect(await matchingIds(trx, '100 Sample Main St, Apt 5')).toEqual([]);
    });
  });

  test('uses stable id page boundaries and preserves an explicit non-name primary sort', async () => {
    await withCustomers(async (trx) => {
      const firstPage = await applyCustomerNameOrder(
        applyCustomerSearchFilter(trx('customers').select('customers.id'), 'Boundary'),
        'Boundary',
      ).limit(1);
      const secondPage = await applyCustomerNameOrder(
        applyCustomerSearchFilter(trx('customers').select('customers.id'), 'Boundary'),
        'Boundary',
      ).limit(1).offset(1);
      expect(firstPage[0].id).toBe('00000000-0000-4000-8000-000000000010');
      expect(secondPage[0].id).toBe('00000000-0000-4000-8000-000000000011');

      const scoreOrder = await applyStableCustomerOrder(
        trx('customers')
          .whereIn('customers.id', [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000002',
            '00000000-0000-4000-8000-000000000010',
            '00000000-0000-4000-8000-000000000011',
          ])
          .select('customers.id', 'customers.lead_score')
          .orderBy('customers.lead_score', 'desc'),
      );
      expect(scoreOrder.map((row) => [row.lead_score, row.id])).toEqual([
        [30, '00000000-0000-4000-8000-000000000010'],
        [30, '00000000-0000-4000-8000-000000000011'],
        [20, '00000000-0000-4000-8000-000000000002'],
        [10, '00000000-0000-4000-8000-000000000001'],
      ]);
    });
  });

  test('does not false-match emails, street names, or the same first-name word on short surname prefix searches', async () => {
    await withCustomers(async (trx) => {
      await trx('customers').insert([
        {
          id: '00000000-0000-4000-8000-000000000020',
          first_name: 'Joren',
          last_name: 'Corwin',
          email: 'corwin@example.invalid',
          address_line1: '101 Synthetic Pine Way',
          city: 'Fixtureville',
        },
        {
          id: '00000000-0000-4000-8000-000000000021',
          first_name: 'Joren',
          last_name: 'Crandall',
          email: 'crandall@example.invalid',
          address_line1: '202 Synthetic Oak Rd',
          city: 'Fixtureville',
        },
        {
          id: '00000000-0000-4000-8000-000000000022',
          first_name: 'Joren',
          last_name: 'Halstead',
          email: 'halstead@example.com',
          address_line1: '303 Synthetic Creek Pl',
          city: 'Fixtureville',
        },
        {
          id: '00000000-0000-4000-8000-000000000023',
          first_name: 'Chris',
          last_name: 'Halstead',
          email: 'chris.halstead@example.com',
          address_line1: '404 Synthetic Maple Ct',
          city: 'Fixtureville',
        },
        {
          id: '00000000-0000-4000-8000-000000000024',
          first_name: 'Chris',
          last_name: 'Corwin',
          email: 'chris.corwin@example.invalid',
          address_line1: '505 Synthetic Elm Dr',
          city: 'Fixtureville',
        },
      ]);

      expect(await matchingIds(trx, 'Joren c')).toEqual([
        '00000000-0000-4000-8000-000000000020',
        '00000000-0000-4000-8000-000000000021',
      ]);
      expect(await matchingIds(trx, 'Joren cr')).toEqual([
        '00000000-0000-4000-8000-000000000021',
      ]);
      expect(await matchingIds(trx, 'Joren co')).toEqual([
        '00000000-0000-4000-8000-000000000020',
      ]);
      // Reversed initial + last name still matches
      expect(await matchingIds(trx, 'J Corwin')).toEqual([
        '00000000-0000-4000-8000-000000000020',
      ]);
      // "Chris C" and "C Chris" must NOT self-match "Chris Halstead"
      expect(await matchingIds(trx, 'Chris C')).toEqual([
        '00000000-0000-4000-8000-000000000024',
      ]);
      expect(await matchingIds(trx, 'C Chris')).toEqual([
        '00000000-0000-4000-8000-000000000024',
      ]);
      // "Ann A" must match "Ann Adams" and NOT "Anna Smith" (compact match must not bypass distinct words)
      await trx('customers').insert([
        {
          id: '00000000-0000-4000-8000-000000000025',
          first_name: 'Ann',
          last_name: 'Adams',
          email: 'ann.adams@example.invalid',
          address_line1: '606 Synthetic Birch Ln',
          city: 'Fixtureville',
        },
        {
          id: '00000000-0000-4000-8000-000000000026',
          first_name: 'Anna',
          last_name: 'Smith',
          email: 'anna.smith@example.invalid',
          address_line1: '707 Synthetic Cedar Ln',
          city: 'Fixtureville',
        },
      ]);
      expect(await matchingIds(trx, 'Ann A')).toEqual([
        '00000000-0000-4000-8000-000000000025',
      ]);
      // Spaced compound surnames ("De La Cruz", "Elena De La Cru", "O Neill") still find
      // unseparated/hyphenated surnames ("Delacruz-Smith", "ONeill"), and primary-address
      // token searches ("Oak Rd") still find "100 Oak Grove Rd" with homes: false
      await trx('customers').insert([
        {
          id: '00000000-0000-4000-8000-000000000027',
          first_name: 'Elena',
          last_name: 'Delacruz-Smith',
          email: 'elena@example.invalid',
          address_line1: '100 Oak Grove Rd',
          city: 'Fixtureville',
        },
        {
          id: '00000000-0000-4000-8000-000000000028',
          first_name: 'Pat',
          last_name: 'ONeill',
          email: 'pat@example.invalid',
          address_line1: '808 Synthetic Spruce Way',
          city: 'Fixtureville',
        },
      ]);
      expect(await matchingIds(trx, 'De La Cruz')).toEqual([
        '00000000-0000-4000-8000-000000000027',
      ]);
      expect(await matchingIds(trx, 'Elena De La Cru')).toEqual([
        '00000000-0000-4000-8000-000000000027',
      ]);
      expect(await matchingIds(trx, 'O Neill')).toEqual([
        '00000000-0000-4000-8000-000000000028',
      ]);
      expect(await matchingIds(trx, 'Oak Rd', { homes: false })).toEqual([
        '00000000-0000-4000-8000-000000000027',
        '00000000-0000-4000-8000-000000000021',
      ]);
      // Surname + 2-letter state abbreviation ("Corwin FL") still matches Florida customers
      await trx('customers').where('id', '00000000-0000-4000-8000-000000000020').update({ state: 'FL' });
      expect(await matchingIds(trx, 'Corwin FL')).toEqual([
        '00000000-0000-4000-8000-000000000020',
      ]);
    });
  });
});
