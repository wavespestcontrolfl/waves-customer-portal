/**
 * ai_payments.amount is what was kept of a payment: the amount less what was refunded of it, as the Dashboard, Banking and
 * ai_customers.lifetime_revenue count it. A partial refund leaves the payment 'paid', so a Waves AI chart of collected money
 * read higher than the Dashboard. What was given back is its own new last column, refund_amount.
 * The other columns, the test-customer filter and the grant are as 20260626000011 built them. Down restores that view.
 */
const { INTERNAL_TEST_CUSTOMERS } = require('../../services/internal-test-customers');

const VIEW = 'ai_payments';
const ROLE = 'aichart_readonly';

async function rebuild(knex, { drop = [], select }) {
  const found = await knex.raw('SELECT to_regclass(?) AS oid', [`public.${VIEW}`]);
  if (!found.rows[0]?.oid) return;
  const { rows } = await knex.raw(`SELECT attname AS name, format_type(atttypid, atttypmod) AS type FROM pg_attribute
    WHERE attrelid = ?::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`, [`public.${VIEW}`]);
  const columns = select(rows.filter(({ name }) => name !== 'refund_amount'));
  const names = INTERNAL_TEST_CUSTOMERS.map((name) => `'${name.replace(/'/g, "''")}'`).join(', ');
  // A view cannot lose a column in place, so going back drops it and gives the grant again.
  for (const statement of drop) await knex.raw(statement);
  await knex.raw(`CREATE OR REPLACE VIEW ${VIEW} AS SELECT ${columns.join(', ')} FROM payments t
    WHERE (t.customer_id IS NULL OR t.customer_id NOT IN (SELECT c.id FROM customers c
      WHERE lower(coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'')) = ANY(ARRAY[${names}]::text[])))`);
  await knex.raw(`GRANT SELECT ON ${VIEW} TO ${ROLE}`);
}

exports.up = (knex) => rebuild(knex, {
  select: (columns) => [
    ...columns.map(({ name, type }) => (name === 'amount' ? `(t.amount - COALESCE(t.refund_amount, 0))::${type} AS amount` : `t."${name}"`)),
    'COALESCE(t.refund_amount, 0) AS refund_amount',
  ],
});

exports.down = (knex) => rebuild(knex, {
  drop: [`DROP VIEW ${VIEW}`],
  select: (columns) => columns.map(({ name }) => `t."${name}"`),
});
