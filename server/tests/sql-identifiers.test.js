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

  // One table, columns named without an alias: the shape most past mistakes had.
  test('catches bare columns and object keys on a one-table chain', () => {
    const src = [
      "await db('customers').where({ id: 1, active: true }).first('id', 'name');",
      "await trx('invoices').insert({ customer_id: 1, amount: 2 }).returning('id');",
      "await trx('invoices').insert([{ customer_id: 1 }, { memo: 'x' }]);",
      "await db('customers').where('zip', 1).orderBy('created_on', 'desc').select(['email as e', 'fax']);",
      "await db('customers').where({ id: 1 }).update({ phone: '1', note: 'x' });",
    ].join('\n');
    expect(checkSqlIdentifiersInSource('server/services/bare.js', src, schema).map((f) => `${f.line} ${f.message}`)).toEqual([
      "1 unknown column 'customers.active'", "1 unknown column 'customers.name'",
      "2 unknown column 'invoices.amount'", "3 unknown column 'invoices.memo'",
      "4 unknown column 'customers.zip'", "4 unknown column 'customers.created_on'", "4 unknown column 'customers.fax'",
      "5 unknown column 'customers.note'",
    ]);
  });

  test.each([
    ['a Postgres system column', "db('customers').where({ id: 1 }).first('id', 'xmax');"],
    ['a select alias in orderBy and groupBy', "db('invoices').select(db.raw('SUM(total_cents) AS total')).groupBy('total').orderBy('total', 'desc');"],
    ['a column the file asks hasColumn about', "async function f() { if (await db.schema.hasColumn('customers', 'nickname')) return db('customers').select('nickname'); return null; }"],
    ['a table the file asks hasTable about', "async function f() { if (await db.schema.hasTable('future_tbl')) return db('future_tbl').where({ a: 1 }); return null; }"],
    ['a CTE declared in another statement of the file', "const q = (c) => c('parked as p').select('p.id'); db.with('parked', q);"],
    ['a chain with a join (a bare column may be the other table\'s)', "db('customers').join('invoices', 'invoices.customer_id', 'customers.id').where('total_cents', 1).select('phone');"],
    ['a chain with modify', "db('customers').modify(addJoin).select('total_cents');"],
    ['a spread, computed or variable object', "db('customers').insert({ ...row, [key]: 1 }); db('customers').update(patch);"],
    ['star, positions and functions', "db('customers').select('*').groupBy(1); db('customers').count('* as n').first();"],
  ])('no alarm: %s', (_label, src) => {
    expect(checkSqlIdentifiersInSource('server/services/ok.js', src, schema)).toEqual([]);
  });

  test('an allow comment works on the line or the line above, and only with a listed reason', () => {
    const lines = (reason) => [
      `await db('gone_tbl').select('id'); // sql-identifiers-allow: ${reason}`,
      `// sql-identifiers-allow: ${reason}`,
      "await db('gone_tbl').select('id');",
    ].join('\n');
    expect(checkSqlIdentifiersInSource('server/a.js', lines('absent-table-caught'), schema)).toEqual([]);
    const kinds = checkSqlIdentifiersInSource('server/a.js', lines('trust me'), schema).map((f) => f.kind);
    expect(kinds.filter((k) => k === 'bad-allow')).toHaveLength(2);
    expect(kinds.filter((k) => k === 'unknown-table')).toHaveLength(2);
  });

  test('a file that does not parse is a finding, not a pass', () => {
    expect(checkSqlIdentifiersInSource('server/a.js', 'const = ;', schema)).toEqual([expect.objectContaining({ kind: 'unparsed' })]);
  });

  // 20260415000019 deletes the row of 20260415000018, so an up-to-date database never lists it. The check used to skip itself there.
  test('an up-to-date database is not read as behind on migrations', () => {
    expect(findMissingMigrations(['20260415000018_pest_service_cost_truing.js', 'a.js'], ['a.js'])).toEqual([]);
  });

  test('--ci fails when the schema cannot be read; the pre-push form only notes it', () => {
    const { spawnSync } = require('child_process');
    const run = (...args) => spawnSync(process.execPath, [require.resolve('../../scripts/check-sql-identifiers'), ...args], {
      encoding: 'utf8', env: { ...process.env, SQL_IDENTIFIER_DATABASE_URL: 'postgresql://127.0.0.1:1/none' },
    });
    const ci = run('--ci');
    expect(ci.status).toBe(1);
    expect(ci.stderr).toMatch(/FAILED: the check could not run/);
    expect(run('--base', 'HEAD', '--head', 'HEAD').status).toBe(0);
  });
});

// The 11 wrong-column mistakes reviewers found Nov 27 to Dec 19, cut down to the query that carried each one, against the columns the
// tables really have. The two misses are named: the check cannot see those shapes, so a real-database test has to.
describe('the 11 past mistakes', () => {
  const real = new Map([
    ['irrigation_week_plans', new Set(['id', 'customer_id', 'week_start'])],
    ['scheduled_services', new Set(['id', 'customer_id', 'scheduled_date', 'window_start', 'service_type', 'status', 'service_address_line1', 'service_address_city', 'service_address_zip'])],
    ['technicians', new Set(['id', 'name', 'active'])],
    ['estimates', new Set(['id', 'customer_id', 'address', 'status'])],
    ['customers', new Set(['id', 'first_name', 'last_name', 'address_line1', 'city', 'zip'])],
    ['lead_activities', new Set(['id', 'lead_id', 'activity_type', 'metadata'])],
    ['leads', new Set(['id', 'customer_id', 'first_name', 'deleted_at'])],
  ]);
  test.each([
    ['#9337', true, "db('irrigation_week_plans').where({ customer_id: 1 }).first('plan', 'restriction');"],
    ['#9354', true, "db('scheduled_services').where({ id: 1 }).first('service_city', 'service_zip');"],
    ['#8717', true, "db('technicians').where({ is_active: true }).select('id');"],
    ['#9368', true, "db('estimates').where({ id: 1 }).first('service_address');"],
    ['#9350', true, "db('scheduled_services').where({ id: 1 }).first('service_address', 'city');"],
    ['#9476', true, "db('customers').where({ id: 1 }).first('name', 'address');"],
    ['#9297', true, "db('scheduled_services').where({ id: 1 }).first('scheduled_time');"],
    ['#9695', true, "db('scheduled_services as ss').leftJoin('customers as c', 'c.id', 'ss.customer_id').select('scheduled_services.is_reservice', 'ss.is_reservice');"],
    ['#8900 raw SQL text', false, "conn.raw('SELECT rating_total FROM scheduled_services WHERE id = ?', [1]);"],
    ['#8848 table handed to a wrapper function', false, "ownedBy(knex('estimates'), 1).whereNull('paid_on').select('id');"],
    ['#9052', true, "k('customers').where({ id: 1 }).whereNull('deleted_at').first('id', 'address', 'is_commercial');"],
  ])('%s caught: %s', (_pr, caught, src) => {
    expect(checkSqlIdentifiersInSource('server/services/case.js', src, real).length > 0).toBe(caught);
  });
});
