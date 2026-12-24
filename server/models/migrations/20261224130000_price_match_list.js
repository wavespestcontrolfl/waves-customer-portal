/**
 * The owner's Price Match list: what he did with each finding (owner plan 2026-12-23).
 *   open:    he put it on his list
 *   asked:   he is asking the SiteOne rep
 *   bought:  he bought the cheaper one; the next invoice proves it
 *   skipped: not worth it; the finding stays away for 90 days unless the price goes up
 *   cleared: SiteOne shows the wanted price again
 * One row per item, the newest decision. It changes no price and sends nothing.
 */
const TABLE = 'price_match_list';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('item_key', 300).notNullable(); // the finding's key: a product id, or title:<name> for an item we do not track
    t.string('name', 300).notNullable();
    t.string('item_number', 60).nullable(); // SiteOne's
    t.string('status', 10).notNullable();
    t.decimal('seen_price', 12, 2).nullable(); // what we paid, or what SiteOne asked, when it went on the list
    t.decimal('wanted_price', 12, 2).nullable();
    t.string('wanted_from', 200).nullable();
    t.text('note').nullable();
    t.string('decided_by', 200).nullable();
    t.timestamp('decided_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamps(true, true);
  });
  await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT price_match_list_status_ck CHECK (status IN ('open','asked','bought','skipped','cleared'))`);
  await knex.raw(`CREATE UNIQUE INDEX price_match_list_item_uq ON ${TABLE} (item_key)`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
