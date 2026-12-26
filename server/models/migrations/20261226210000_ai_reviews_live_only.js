/**
 * The ai_reviews view leaves out reviews Google has removed (google_reviews.missing_since), as the Dashboard and the Reviews
 * page do. Without this a Waves AI chart counted reviews no other screen shows. Same columns, so the grant stays.
 * The rest of the filter is as 20260626000011 built it. Down restores that filter.
 */
const { INTERNAL_TEST_CUSTOMERS } = require('../../services/internal-test-customers');

const VIEW = 'ai_reviews';

async function rebuild(knex, filters) {
  const found = await knex.raw('SELECT to_regclass(?) AS oid', [`public.${VIEW}`]);
  if (!found.rows[0]?.oid || !(await knex.schema.hasColumn('google_reviews', 'missing_since'))) return;
  const { rows } = await knex.raw('SELECT attname AS name FROM pg_attribute WHERE attrelid = ?::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum', [`public.${VIEW}`]);
  const names = INTERNAL_TEST_CUSTOMERS.map((name) => `'${name.replace(/'/g, "''")}'`).join(', ');
  const notTest = `(t.customer_id IS NULL OR t.customer_id NOT IN (SELECT c.id FROM customers c
    WHERE lower(coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'')) = ANY(ARRAY[${names}]::text[])))`;
  const where = ["coalesce(t.reviewer_name,'') <> '_stats'", notTest, ...filters].join(' AND ');
  await knex.raw(`CREATE OR REPLACE VIEW ${VIEW} AS SELECT ${rows.map(({ name }) => `t."${name}"`).join(', ')} FROM google_reviews t WHERE ${where}`);
}

exports.up = (knex) => rebuild(knex, ['t.missing_since IS NULL']);
exports.down = (knex) => rebuild(knex, []);
