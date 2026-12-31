/**
 * CSI Partner Savings: its page says to register before October 31, for purchases of the whole year. The list held the end of
 * the purchase period (December 31) as the day to register by. A date read since then, or a choice made, is left alone.
 */
const CSI = { slug: 'csi-psi', status: 'new', confirmed: false };

exports.up = async function up(knex) {
  await knex('rebate_programs').where({ ...CSI, closes_on: '2026-12-31' }).update({ closes_on: '2026-10-31' });
};

exports.down = async function down(knex) {
  await knex('rebate_programs').where({ ...CSI, closes_on: '2026-10-31' }).update({ closes_on: '2026-12-31' });
};
