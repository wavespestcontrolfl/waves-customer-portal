// home_note_photos: staff photos beside a customer's "About this home" note (owner 2026-12-22: "a way where you can add a
// photo or a picture as well"). Staff only, like home_notes: never in a customer payload, report, token page or model call.
// Keyed by customer, not by note, so a home can have a photo with no words and deleting the words keeps the photos.
//
//   customer_id       the customer the photo belongs to; ON DELETE CASCADE. A customer merge repoints it (the plain sweep)
//   s3_key            the private object; only a short-lived signed link ever leaves the server
//   added_by_type     'technician' | 'admin'
//   added_by_id       that staff login (technicians.id; no FK, as in home_notes)
//
// The table starts empty. down() drops it: nothing else references it.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('home_note_photos')) return;
  await knex.schema.createTable('home_note_photos', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE').index();
    t.text('s3_key').notNullable().unique();
    t.string('added_by_type', 16).notNullable();
    t.uuid('added_by_id').nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw("ALTER TABLE home_note_photos ADD CONSTRAINT home_note_photos_added_by_type_chk CHECK (added_by_type IN ('technician', 'admin'))");
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('home_note_photos');
};
