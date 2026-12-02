const {
  TARGET_FILE_RE,
  parseTableSpec,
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
        line: 5,
        kind: 'unknown-table',
        message: "unknown table 'nonexistent_tbl'",
      },
      {
        file: 'server/services/foo.js',
        line: 4,
        kind: 'unknown-column',
        message: "unknown column 'ss.price' (bound table(s): scheduled_services)",
      },
    ]);
  });

  test('skips CTEs (SQL WITH and Knex .with/.withMaterialized), wildcards, dynamic templates, and migrations/tests', () => {
    const cteSrc = [
      'WITH recent_visits AS (SELECT id FROM scheduled_services)',
      "await db('recent_visits as rv').select('rv.*', 'c.id');",
      "await db.with('owed', owed).from('owed').select('owed.id');",
      "await db.withMaterialized('ranked', fn).leftJoin('ranked as rk', 'rk.id', 'c.id');",
      "const col = 'scheduled_date';",
      'await db(`scheduled_services`).where(`${col}`, true);',
    ].join('\n');
    expect(checkSqlIdentifiersInSource('server/services/ok.js', cteSrc, schema)).toEqual([]);
    expect(parseTableSpec('customers as c')).toEqual({ table: 'customers', alias: 'c' });
    expect(TARGET_FILE_RE.test('server/services/billing.js')).toBe(true);
    expect(TARGET_FILE_RE.test('server/tests/billing.test.js')).toBe(false);
    expect(TARGET_FILE_RE.test('server/models/migrations/20261201_x.js')).toBe(false);
  });

  test('handles re-bound aliases across multiple functions without false positives', () => {
    const multiFn = [
      "async function a() { return db('customers as c').select('c.email'); }",
      "async function b() { return db('invoices as c').select('c.total_cents'); }",
    ].join('\n');
    expect(checkSqlIdentifiersInSource('server/services/multi.js', multiFn, schema)).toEqual([]);
  });
});
