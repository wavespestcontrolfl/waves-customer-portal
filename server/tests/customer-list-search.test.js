const knex = require('knex');
const {
  applyCustomerNameOrder,
  applyCustomerSearchFilter,
  applyStableCustomerOrder,
  compactNameSearch,
  customerSearchTerms,
  escapeLikePattern,
  matchedHomeAddressSql,
  normalizedNameSearch,
  resolveMatchedContact,
} = require('../services/customer-list-search');

const pg = knex({ client: 'pg' });

afterAll(async () => {
  await pg.destroy();
});

describe('customer list search', () => {
  test('tokenizes Unicode names and normalizes name punctuation without stripping accents', () => {
    expect(customerSearchTerms("  Jos\u00e9   D'Angelo-Smith  ")).toEqual([
      'Jos\u00e9',
      'D',
      'Angelo',
      'Smith',
    ]);
    expect(normalizedNameSearch("  Jos\u00e9   D'Angelo-Smith  ")).toBe('jos\u00e9 d angelo smith');
    expect(compactNameSearch("  Jos\u00e9   D'Angelo-Smith  ")).toBe('jos\u00e9dangelosmith');
  });

  test('escapes every LIKE metacharacter', () => {
    expect(escapeLikePattern('50%_off\\today')).toBe('50\\%\\_off\\\\today');
  });

  test('keeps broad customer fields and binds escaped search inputs', () => {
    const input = "O'Neill_100%";
    const compiled = applyCustomerSearchFilter(pg('customers'), input).toSQL();
    const sql = compiled.sql.toLowerCase();

    expect(sql).toContain("customers.company_name::text");
    expect(sql).toContain("customers.address_line1::text");
    expect(sql).toContain("customers.email::text");
    expect(sql).toContain("customers.account_id::text");
    expect(sql).toContain("escape '\\'");
    expect(compiled.sql).not.toContain(input);
    expect(compiled.bindings).toContain("%O'Neill\\_100\\%%");
    expect(compiled.bindings).toContain('%oneill100%');
  });

  test('requires every phrase token in the combined customer row', () => {
    const compiled = applyCustomerSearchFilter(
      pg('customers'),
      '14208 Sundial Pl, Lakewood Ranch FL',
    ).toSQL();

    for (const token of ['%14208%', '%Sundial%', '%Pl%', '%Lakewood%', '%Ranch%', '%FL%']) {
      expect(compiled.bindings).toContain(token);
    }
  });

  test('keeps punctuation-insensitive phone matching', () => {
    const compiled = applyCustomerSearchFilter(pg('customers'), '(941) 555-0100').toSQL();

    expect(compiled.sql).toContain("regexp_replace(COALESCE(customers.phone, ''), '[^0-9]', '', 'g')");
    expect(compiled.bindings).toContain('%9415550100%');
  });

  test('ranks exact full and reversed names before surname, first name, prefixes, and broad matches', () => {
    const compiled = applyCustomerNameOrder(pg('customers'), "O'Neill Jos\u00e9").toSQL();
    const sql = compiled.sql.toLowerCase();
    const caseStart = sql.indexOf('case');
    const exactFull = sql.indexOf('then 0', caseStart);
    const exactSurname = sql.indexOf('then 1', exactFull);
    const exactFirst = sql.indexOf('then 2', exactSurname);
    const prefixFull = sql.indexOf('then 3', exactFirst);
    const broadName = sql.indexOf('then 6', prefixFull);

    expect(exactFull).toBeGreaterThan(caseStart);
    expect(exactSurname).toBeGreaterThan(exactFull);
    expect(exactFirst).toBeGreaterThan(exactSurname);
    expect(prefixFull).toBeGreaterThan(exactFirst);
    expect(broadName).toBeGreaterThan(prefixFull);
    expect(compiled.bindings.slice(0, 4)).toEqual(Array(4).fill('oneilljos\u00e9'));
    expect(compiled.bindings.slice(4, 8)).toEqual(Array(4).fill('oneilljos\u00e9%'));
    expect(compiled.bindings.slice(8, 10)).toEqual(Array(2).fill('%oneilljos\u00e9%'));
    expect(sql).toContain('"customers"."id" asc');
  });

  test('keeps descending name direction while using id as a deterministic tie', () => {
    const compiled = applyCustomerNameOrder(pg('customers'), '', 'desc').toSQL();
    const sql = compiled.sql.toLowerCase();

    expect(sql).not.toContain('case');
    expect(sql).toContain("lower(nullif(btrim(customers.first_name), '')) desc nulls last");
    expect(sql).toContain("lower(nullif(btrim(customers.last_name), '')) desc nulls last");
    expect(sql).toContain('"customers"."id" asc');
  });

  test('adds stable name and id ties after an explicit non-name sort', () => {
    const query = pg('customers').orderBy('lead_score', 'desc');
    const compiled = applyStableCustomerOrder(query).toSQL();
    const sql = compiled.sql.toLowerCase();

    expect(sql).toContain('order by "lead_score" desc');
    expect(sql).toContain("lower(nullif(btrim(customers.first_name), '')) asc nulls last");
    expect(sql).toContain('"customers"."id" asc');
  });

  test('gates secondary and service-contact columns to admin-only secondaryContacts option', () => {
    const techSql = applyCustomerSearchFilter(pg('customers'), '941-555-0199', {
      homes: false,
      secondaryContacts: false,
    }).toSQL().sql.toLowerCase();
    expect(techSql).not.toContain('secondary_phone');
    expect(techSql).not.toContain('secondary_contact_name');
    expect(techSql).not.toContain('service_contact_phone');
    expect(techSql).not.toContain('service_contact2_phone');
    expect(techSql).not.toContain('service_contact3_phone');

    const adminSql = applyCustomerSearchFilter(pg('customers'), '941-555-0199', {
      homes: true,
      secondaryContacts: true,
    }).toSQL().sql.toLowerCase();
    expect(adminSql).toContain('secondary_phone');
    expect(adminSql).toContain('secondary_contact_name');
    expect(adminSql).toContain('service_contact_phone');
    expect(adminSql).toContain('service_contact2_phone');
    expect(adminSql).toContain('service_contact3_phone');
  });

  test('supports mixed name+phone search, 2-word partial ranking, phone ranking, and prefix homeMatch', () => {
    const mixed = applyCustomerSearchFilter(pg('customers'), 'smith (941) 555-0199', {
      secondaryContacts: true,
    }).toSQL();
    expect(mixed.bindings).toContain('%smith%');
    expect(mixed.bindings).toContain('%9415550199%');

    const twoWordOrder = applyCustomerNameOrder(pg('customers'), 'ja sm').toSQL();
    expect(twoWordOrder.sql.toLowerCase()).toContain('then 7');
    expect(twoWordOrder.bindings).toContain('ja%');
    expect(twoWordOrder.bindings).toContain('sm%');

    const phoneOrder = applyCustomerNameOrder(pg('customers'), '+1 (941) 555-0199', 'asc', {
      secondaryContacts: true,
    }).toSQL();
    expect(phoneOrder.sql.toLowerCase()).toContain('right(regexp_replace');
    expect(phoneOrder.sql.toLowerCase()).toContain('secondary_phone');
    expect(phoneOrder.bindings).toContain('9415550199');

    const home = matchedHomeAddressSql(pg, '100 Sun Apt 5', { homes: true }).toSQL();
    expect(home.bindings).toEqual(['\\m100\\M', '\\mSun', '\\mApt', '\\m5\\M']);
  });

  test('resolveMatchedContact labels secondary and service contact phone/name hits', () => {
    const row = {
      first_name: 'Robert',
      last_name: 'Example',
      phone: '+19415550100',
      secondary_phone: '+19415550199',
      secondary_contact_name: 'Linda',
      service_contact_name: 'Maria',
      service_contact_phone: '+19415550222',
    };
    expect(resolveMatchedContact(row, '941-555-0100')).toMatchObject({ kind: 'primary', phone: '+19415550100' });
    expect(resolveMatchedContact(row, '(941) 555-0199')).toEqual({
      kind: 'secondary',
      label: 'Secondary phone (Linda)',
      phone: '+19415550199',
      name: 'Linda',
    });
    expect(resolveMatchedContact(row, '555-0222')).toEqual({
      kind: 'service_contact',
      label: 'Service contact (Maria)',
      phone: '+19415550222',
      name: 'Maria',
    });
    expect(resolveMatchedContact(row, 'Maria')).toEqual({
      kind: 'service_contact',
      label: 'Service contact (Maria)',
      phone: '+19415550222',
      name: 'Maria',
    });
    expect(resolveMatchedContact(row, 'Robert')).toBeNull();
    // Street numbers in an address query never falsely label a phone contact as matched
    const rowWith123 = {
      ...row,
      address_line1: '123 Main St',
      secondary_phone: '+19415551234',
    };
    expect(resolveMatchedContact(rowWith123, '123 Main')).toBeNull();
    expect(resolveMatchedContact(rowWith123, 'Robert 941-555-1234')).toMatchObject({
      kind: 'secondary',
      phone: '+19415551234',
    });
  });

  test('scopes 1-2 letter tokens in digit-free multi-word searches to distinct name words only', () => {
    const techSql = applyCustomerSearchFilter(pg('customers'), 'Joren c', {
      secondaryContacts: false,
    }).toSQL();
    expect(techSql.bindings).toContain('%Joren%');
    expect(techSql.bindings).toContain('\\mJoren[[:alnum:]]*[^[:alnum:]]+.*\\mc');
    expect(techSql.bindings).toContain('\\mc[[:alnum:]]*[^[:alnum:]]+.*\\mJoren');
    expect(techSql.bindings).not.toContain('%c%');
    expect(techSql.sql.toLowerCase()).not.toContain('secondary_contact_name');

    const adminSql = applyCustomerSearchFilter(pg('customers'), 'Joren cr', {
      secondaryContacts: true,
    }).toSQL();
    expect(adminSql.bindings).toContain('%Joren%');
    expect(adminSql.bindings).toContain('\\mJoren[[:alnum:]]*[^[:alnum:]]+.*\\mcr');
    expect(adminSql.bindings).not.toContain('%cr%');
    expect(adminSql.sql.toLowerCase()).toContain('secondary_contact_name');
  });
});
