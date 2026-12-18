/**
 * admin estimates list — search filter column qualification.
 *
 * GET /api/admin/estimates?search=... 500'd in production for every query:
 * the list builder leftJoins `technicians`, and that table gained its own
 * `address` column in 20260428000007_technicians_payroll_profile, so the
 * unqualified `whereILike('address', ...)` compiled to a Postgres
 * "column reference \"address\" is ambiguous" error. Name and phone searches
 * failed too — the ambiguous OR-arm poisons the whole predicate.
 *
 * The db mock is a connection-less knex instance so the compiled SQL is
 * asserted for real rather than faking the builder.
 */

jest.mock('../models/db', () => require('knex')({ client: 'pg' }));

const knex = require('knex')({ client: 'pg' });
const { applyEstimateSearchFilter } = require('../routes/admin-estimates')._internals;

// Mirrors the list route's base query — the leftJoin is what makes an
// unqualified column ambiguous, so the test is worthless without it.
const listQuery = () => knex('estimates')
  .leftJoin('technicians', 'estimates.created_by_technician_id', 'technicians.id')
  .select('estimates.*', 'technicians.name as created_by_name');

describe('applyEstimateSearchFilter', () => {
  test('binds the exact estimate id on the joined query and rejects invalid IDs', () => {
    const id = '520fa446-a899-4f51-b8ec-34fd11c71970';
    const { sql, bindings } = applyEstimateSearchFilter(listQuery(), undefined, id).toSQL().toNative();
    expect(sql).toContain('"estimates"."id" = $1');
    expect(bindings).toEqual([id]);
    for (const bad of ['', 'wrong', [id], { id }]) {
      expect(() => applyEstimateSearchFilter(listQuery(), undefined, bad)).toThrow('Invalid quote ID');
    }
  });
  test('qualifies every searched column to the estimates table', () => {
    const { sql } = applyEstimateSearchFilter(listQuery(), 'Testerson').toSQL().toNative();
    expect(sql).toContain('estimates.customer_name');
    expect(sql).toContain('estimates.customer_phone');
    expect(sql).toContain('estimates.address');
    expect(sql).toContain('estimates.customer_email');
    expect(sql).not.toContain('estimates.estimate_slug');
  });

  test('matches estimate-number queries (estimate_slug) without poisoning ordinary address searches', () => {
    for (const term of ['EST-2026-1350', '#EST-2026-1350', 'EST 2026 1350']) {
      const { sql, bindings } = applyEstimateSearchFilter(listQuery(), term).toSQL().toNative();
      expect(sql).toContain('estimates.estimate_slug');
      expect(bindings).toContain('%EST-2026-1350%');
    }
    for (const ordinary of ['123 Main St', '2026 Pine', 'Esteban']) {
      const { sql } = applyEstimateSearchFilter(listQuery(), ordinary).toSQL().toNative();
      expect(sql).not.toContain('estimates.estimate_slug');
    }
  });

  test('leaves no bare column reference that technicians could also satisfy', () => {
    const { sql } = applyEstimateSearchFilter(listQuery(), 'Nowhere Ln').toSQL().toNative();
    // A bare `"address"` or unqualified `address` (not preceded by `estimates.`)
    // is the exact shape Postgres rejects once technicians.address exists.
    expect(sql).not.toMatch(/(?<!\.)"address"/);
    expect(sql).not.toMatch(/(?<!\.)"customer_name"/);
    expect(sql).not.toMatch(/(?<!\.)"customer_phone"/);
    expect(sql).not.toMatch(/(?<!estimates\.)\b(address|customer_name|customer_phone)\b/);
  });

  test('searches name, phone, address, email, and digit-normalized phone with the wrapped term', () => {
    const { sql, bindings } = applyEstimateSearchFilter(listQuery(), '5550100').toSQL().toNative();
    expect(sql).toContain('regexp_replace(COALESCE(estimates.customer_phone');
    expect(bindings.filter((b) => b === '%5550100%')).toHaveLength(5);
  });
});
