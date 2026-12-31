/**
 * Envu Horizon, from its own rules and our account there (owner 2026-12-30: "do the" sign-up): we are in, it pays from 2,500
 * credits a year (it said "no minimum"), and its www address has an expired certificate. A decision the owner already made stays.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('rebate_programs'))) return;
  const row = () => knex('rebate_programs').where({ slug: 'envu-horizon' });
  await row().where({ benefit: 'Points, no minimum' }).update({ benefit: 'Points from 2,500 credits a year' });
  await row().where({ url: 'https://www.envuhorizon.com' }).update({ url: 'https://envuhorizon.com' });
  await row().where({ status: 'applied' }).update({ status: 'joined', step: null });
};

exports.down = async function down() {};
