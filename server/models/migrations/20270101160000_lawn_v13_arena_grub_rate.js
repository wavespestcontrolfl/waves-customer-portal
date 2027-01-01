/**
 * Arena 50 WDG on grubs: 8.3 g (0.2938 oz) per 1,000 sq ft, the label's upper rate (EPA 59639-152, 12.8 oz an acre; owner 2027-01-01). The
 * stored v13 rows held the chinch bug rate alone, 0.2203 oz, so a grub spray was figured at it. Each live Arena row gets grubRatePer1000
 * beside its rate; the card, the brief and the Complete sheet read it. A second run writes nothing.
 *
 * down() also guards 20270101150000 and 20270101090000, which are frozen: the older one does nothing when a visit uses the program or a
 * row was changed since, and the newer one would already have written by then. This runs before both, so it tries them in a savepoint and
 * throws when the older one would refuse: nothing is rolled back, and the way is forward.
 */
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');
const bugList = require('./20270101090000_lawn_v13_liquid_bug_list');
const mounds = require('./20270101150000_lawn_v13_mounds_counted');

const MIGRATION = '20270101160000_lawn_v13_arena_grub_rate';
const GRUB_RATE = 0.2938;
const TABLES = ['lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];

async function hasAll(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

const arenaRows = (knex) => knex('lawn_protocol_products')
  .whereIn('lawn_protocol_window_id', knex('lawn_protocol_windows as w').join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id').where({ 'l.version': V13_VERSION }).select('w.id'))
  .where({ product_name: bugList.ARENA }).whereRaw("gates->>'trigger' = ?", [bugList.ARENA_FIRST_TRIGGER]);

const takeOut = (knex) => arenaRows(knex).whereRaw("jsonb_exists(gates, 'grubRatePer1000')").update({ gates: knex.raw("gates - 'grubRatePer1000'"), updated_at: knex.fn.now() });

// Whether the older migrations can go back whole. Every write of the trial is undone.
async function olderGoBack(knex) {
  const trial = await knex.transaction();
  try {
    await takeOut(trial);
    await mounds.down(trial);
    await bugList.down(trial);
    return !(await trial('lawn_protocol_audit_log').where({ action: bugList.ACTION }).first('id'));
  } finally {
    await trial.rollback();
  }
}

exports.up = async function up(knex) {
  if (!(await hasAll(knex))) return;
  await arenaRows(knex).whereRaw("not jsonb_exists(gates, 'grubRatePer1000')")
    .update({ gates: knex.raw("gates || jsonb_build_object('grubRatePer1000', ?::numeric)", [GRUB_RATE]), updated_at: knex.fn.now() });
};

exports.down = async function down(knex) {
  if (!(await hasAll(knex))) return;
  if (!(await olderGoBack(knex))) throw new Error(`[${MIGRATION}] a visit uses ${V13_VERSION}, or one of its rows was changed since. Nothing was rolled back: roll forward.`);
  await takeOut(knex);
};

Object.assign(exports, { MIGRATION, GRUB_RATE });
