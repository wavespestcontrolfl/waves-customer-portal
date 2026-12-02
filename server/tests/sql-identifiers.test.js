const {
  TARGET_FILE_RE,
  parseTableSpec,
  findMissingMigrations,
  isLocalPgUrl,
  checkSqlIdentifiersInSource,
} = require('../../scripts/check-sql-identifiers');

describe('check-sql-identifiers', () => {
  const schema = new Map([
    ['customers', new Set(['id', 'first_name', 'phone', 'email'])],
    ['scheduled_services', new Set(['id', 'customer_id', 'scheduled_date', 'status'])],
    ['invoices', new Set(['id', 'customer_id', 'total_cents'])],
  ]);

  test('catches unknown tables and unknown aliased columns while passing valid ones', () => {
    const src = [
      "const rows = await db('scheduled_services as ss')",
      "  .join('customers as c', 'c.id', 'ss.customer_id')",
      "  .where('c.phone', '+15551234567')",
      "  .select('ss.id', 'ss.price', 'c.first_name as name');",
      "await trx('nonexistent_tbl').where('x.id', 1);",
    ].join('\n');

    const hits = checkSqlIdentifiersInSource('server/services/foo.js', src, schema);
    expect(hits).toEqual([
      {
        file: 'server/services/foo.js',
        line: 4,
        kind: 'unknown-column',
        message: "unknown column 'ss.price' (bound table(s): scheduled_services)",
      },
      {
        file: 'server/services/foo.js',
        line: 5,
        kind: 'unknown-table',
        message: "unknown table 'nonexistent_tbl'",
      },
      {
        file: 'server/services/foo.js',
        line: 5,
        kind: 'unknown-qualifier',
        message: "unknown qualifier 'x.id' (bound aliases: nonexistent_tbl)",
      },
    ]);
  });

  test('scopes CTEs strictly per query chain and ignores Buffer.from, Array.join, and predicate values', () => {
    const src = [
      "const buf = Buffer.from('hello');",
      "const joined = parts.join('_');",
      "const raw = db.raw('WITH recent_visits AS (SELECT id FROM scheduled_services)');",
      "await db('recent_visits as rv').select('rv.*');",
      "await db('customers as c').where('c.first_name', 'c.jones').select('c.id');",
      "await db.with('owed', owed).from('owed').select('owed.id');",
      "await db('customers as c').withMaterialized('ranked', fn).leftJoin('ranked as rk', 'rk.id', 'c.id');",
      "await db('customers as c2').select('c2.bogus_col');",
    ].join('\n');
    expect(checkSqlIdentifiersInSource('server/services/ok.js', src, schema)).toEqual([
      {
        file: 'server/services/ok.js',
        line: 4,
        kind: 'unknown-table',
        message: "unknown table 'recent_visits'",
      },
      {
        file: 'server/services/ok.js',
        line: 8,
        kind: 'unknown-column',
        message: "unknown column 'c2.bogus_col' (bound table(s): customers)",
      },
    ]);
    expect(parseTableSpec('customers as c')).toEqual({ table: 'customers', alias: 'c' });
    expect(findMissingMigrations(['001_init.js', '002_new.js'], ['001_init.js', '999_other_branch.js'])).toEqual(['002_new.js']);
    expect(TARGET_FILE_RE.test('server/services/billing.js')).toBe(true);
    expect(TARGET_FILE_RE.test('server/tests/billing.test.js')).toBe(false);
    expect(TARGET_FILE_RE.test('server/models/migrations/20261201_x.js')).toBe(false);
  });

  test('resolves aliases per query chain so reused alias catches wrong-table columns', () => {
    const valid = [
      "async function a() { return db('customers as c').select('c.email'); }",
      "async function b() { return db('invoices as c').select('c.total_cents'); }",
    ].join('\n');
    expect(checkSqlIdentifiersInSource('server/services/multi.js', valid, schema)).toEqual([]);

    const invalid = [
      "async function a() { return db('customers as c').select('c.email'); }",
      "async function b() { return db('invoices as c').select('c.email'); }",
      "async function c() { return db('customers as c').select('cc.email'); }",
      "async function d() { return db('scheduled_services as ss').first('ss.id', 'ss.bogus_col'); }",
    ].join('\n');
    expect(checkSqlIdentifiersInSource('server/services/multi.js', invalid, schema)).toEqual([
      {
        file: 'server/services/multi.js',
        line: 2,
        kind: 'unknown-column',
        message: "unknown column 'c.email' (bound table(s): invoices)",
      },
      {
        file: 'server/services/multi.js',
        line: 3,
        kind: 'unknown-qualifier',
        message: "unknown qualifier 'cc.email' (bound aliases: c)",
      },
      {
        file: 'server/services/multi.js',
        line: 4,
        kind: 'unknown-column',
        message: "unknown column 'ss.bogus_col' (bound table(s): scheduled_services)",
      },
    ]);
  });

  test('isLocalPgUrl permits localhost only and .modify() suppresses unknown qualifiers', () => {
    expect(isLocalPgUrl('postgresql://localhost/waves_test')).toBe(true);
    expect(isLocalPgUrl('postgresql://127.0.0.1:5432/waves_test')).toBe(true);
    expect(isLocalPgUrl('postgresql://prod.railway.app:5432/railway')).toBe(false);
    const modSrc = "await db('customers').modify((q) => q.join('invoices as i', 'i.customer_id', 'customers.id')).select('i.total_cents');";
    expect(checkSqlIdentifiersInSource('server/services/mod.js', modSrc, schema)).toEqual([]);
  });

  test('binds crossJoin table aliases cleanly and catches invalid crossJoin column refs', () => {
    const crossOk = "await conn('customers as t').crossJoin('invoices as r').whereNotNull('r.total_cents').select('t.id');";
    expect(checkSqlIdentifiersInSource('server/services/cross.js', crossOk, schema)).toEqual([]);

    const crossBad = "await conn('customers as t').crossJoin('invoices as r').whereNotNull('r.bogus_col').select('t.id');";
    expect(checkSqlIdentifiersInSource('server/services/cross.js', crossBad, schema)).toEqual([
      {
        file: 'server/services/cross.js',
        line: 1,
        kind: 'unknown-column',
        message: "unknown column 'r.bogus_col' (bound table(s): invoices)",
      },
    ]);

    const dynJoin = "await db('customers as c')[requireVehicle ? 'join' : 'leftJoin']('invoices as t', 't.customer_id', 'c.id').whereNotNull('t.total_cents').select('c.id');";
    expect(checkSqlIdentifiersInSource('server/services/dyn.js', dynJoin, schema)).toEqual([]);

    const objJoin = "await db('scheduled_services as ss').join({ c: 'customers' }, 'c.id', 'ss.customer_id').select('c.bogus_col');";
    expect(checkSqlIdentifiersInSource('server/services/obj.js', objJoin, schema)).toEqual([
      {
        file: 'server/services/obj.js',
        line: 1,
        kind: 'unknown-column',
        message: "unknown column 'c.bogus_col' (bound table(s): customers)",
      },
    ]);
  });
});
