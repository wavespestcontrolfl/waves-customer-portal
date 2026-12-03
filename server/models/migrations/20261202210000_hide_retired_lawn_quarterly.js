// Follows 20260924000020_bimonthly_lawn_service_not_offered (owner directive
// 2026-07-09 / audit follow-up: stop advertising 4x/Quarterly Lawn Care for new sales).
//
// lawn_care_quarterly stayed customer_visible=true and booking_enabled=true in the
// services table, allowing public/call-agent catalog lookups to surface it. Flip
// both off while keeping is_active=true for historic visits and invoices. Same
// seed-once / state-tracked / no-op-down contract: reruns never re-flip an admin
// override in the Service Library, and down() is a documented no-op.

const SERVICE_KEY = 'lawn_care_quarterly';
const STATE_KEY = 'migration.20261202210000.state';
const FLAGS = ['customer_visible', 'booking_enabled'];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const hasState = await knex.schema.hasTable('system_settings');
  let prior = {};
  if (hasState) {
    const row = await knex('system_settings').where({ key: STATE_KEY }).first();
    try { prior = row ? (JSON.parse(row.value).flipped || {}) : {}; } catch { prior = {}; }
  }
  const flipped = { ...prior };
  for (const flag of FLAGS) {
    if (!(await knex.schema.hasColumn('services', flag))) continue;
    const done = new Set(prior[flag] || []);
    const rows = await knex('services').where({ service_key: SERVICE_KEY, [flag]: true }).select('id');
    const ids = rows.map((r) => r.id).filter((id) => !done.has(id));
    if (ids.length) {
      await knex('services').whereIn('id', ids).where({ [flag]: true })
        .update({ [flag]: false, updated_at: knex.fn.now() });
    }
    flipped[flag] = [...new Set([...(prior[flag] || []), ...ids])];
  }
  if (hasState) {
    await knex('system_settings').where({ key: STATE_KEY }).del();
    await knex('system_settings').insert({ key: STATE_KEY, value: JSON.stringify({ flipped }) });
  }
};

exports.down = async function down() {
  // Documented no-op — historic rows remain intact; re-enable via Service Library if needed.
};

exports.SERVICE_KEY = SERVICE_KEY;
exports.FLAGS = FLAGS;
