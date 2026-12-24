/**
 * Product document links that stopped opening (all links checked 2026-12-24). No rate, direction or label text changes.
 * - agrian.com no longer serves its files. The same files are on Agrian's own storage address, which three catalog rows
 *   already use. All 19 were opened there; the 10 with an archived original are identical to it.
 * - SuffOil-X: the CDMS file is gone (404). Greenbook holds the label for the same registration, 48813-1-68539.
 */
const TABLE = 'products_catalog';
const COLUMNS = ['label_url', 'sds_url'];
const MOVED = { from: 'https://www.agrian.com/pdfs/', to: 'https://s3-us-west-1.amazonaws.com/agrian-cg-fs1-production/pdfs/' };
// These three were already on the storage address before this migration, so undo leaves them there.
const ALREADY = ['PRODIAMINE_65WDG_MSDS.pdf', 'Dithiopyr_2EW_MSDS.pdf', 'STROBE_PRO_MSDS.pdf'];
const SUFFOIL = {
  epa: '48813-1-68539',
  from: 'https://www.cdms.net/ldat/ld97D008.pdf',
  to: 'https://assets.greenbook.net/13-37-36-31-07-2021-SuffOil-X_-_label.pdf',
};

async function move(knex, from, to, except = []) {
  for (const column of COLUMNS) {
    await knex(TABLE).where(column, 'like', `${from}%`).whereNotIn(column, except.map((file) => from + file))
      .update({ [column]: knex.raw('replace(??, ?, ?)', [column, from, to]), updated_at: knex.fn.now() });
  }
}

const suffoil = (knex, from, to) => knex(TABLE).where({ epa_reg_number: SUFFOIL.epa, label_url: from })
  .update({ label_url: to, updated_at: knex.fn.now() });

exports.up = async function up(knex) {
  await move(knex, MOVED.from, MOVED.to);
  await suffoil(knex, SUFFOIL.from, SUFFOIL.to);
};

exports.down = async function down(knex) {
  await move(knex, MOVED.to, MOVED.from, ALREADY);
  await suffoil(knex, SUFFOIL.to, SUFFOIL.from);
};
