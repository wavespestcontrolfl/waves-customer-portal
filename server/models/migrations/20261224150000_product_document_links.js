/**
 * Product document links that stopped opening (all links checked 2026-12-24). No rate, direction or label text changes.
 * - agrian.com no longer serves its files. The same files are on Agrian's own storage address, which three catalog rows
 *   already use. Every file was opened there; the 10 with an archived original are identical to it.
 * - SuffOil-X: the CDMS file is gone (404). Greenbook holds the label for the same registration, 48813-1-68539.
 */
const TABLE = 'products_catalog';
const COLUMNS = ['label_url', 'sds_url'];
const MOVED = { from: 'https://www.agrian.com/pdfs/', to: 'https://s3-us-west-1.amazonaws.com/agrian-cg-fs1-production/pdfs/' };
const SUFFOIL = {
  epa: '48813-1-68539',
  from: 'https://www.cdms.net/ldat/ld97D008.pdf',
  to: 'https://assets.greenbook.net/13-37-36-31-07-2021-SuffOil-X_-_label.pdf',
};

exports.up = async function up(knex) {
  for (const column of COLUMNS) {
    await knex(TABLE).where(column, 'like', `${MOVED.from}%`)
      .update({ [column]: knex.raw('replace(??, ?, ?)', [column, MOVED.from, MOVED.to]), updated_at: knex.fn.now() });
  }
  await knex(TABLE).where({ epa_reg_number: SUFFOIL.epa, label_url: SUFFOIL.from })
    .update({ label_url: SUFFOIL.to, updated_at: knex.fn.now() });
};

// Nothing to restore: the old addresses do not open, and the office can edit these links after this runs.
exports.down = async function down() {};
