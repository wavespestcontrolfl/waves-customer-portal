// Pictures for the Pest ID list (owner 2026-12-21: lawn weeds, fungus, chinch bugs and look-alikes first). Extends protocol_photos:
// a picture belongs to one Pest ID entry, which holds the facts. The 10 April cards have no picture, so they are never shown.
exports.up = async (knex) => {
  await knex.schema.alterTable('protocol_photos', (t) => {
    t.string('subject', 80); // the Pest ID entry's slug
    t.string('photo_key', 200); // private storage
    t.timestamp('privacy_confirmed_at'); // no face, plate, house number, name or gate code in the picture
    t.uuid('approved_by').references('id').inTable('technicians').onDelete('SET NULL');
    t.timestamp('approved_at');
  });
  await knex.raw(`ALTER TABLE protocol_photos ADD CONSTRAINT protocol_photos_approved_check
    CHECK (approved_at IS NULL OR (subject IS NOT NULL AND photo_key IS NOT NULL AND privacy_confirmed_at IS NOT NULL))`);
};

exports.down = async (knex) => {
  await knex.raw('ALTER TABLE protocol_photos DROP CONSTRAINT IF EXISTS protocol_photos_approved_check');
  await knex.schema.alterTable('protocol_photos', (t) => {
    t.dropColumns('subject', 'photo_key', 'privacy_confirmed_at', 'approved_by', 'approved_at');
  });
};
