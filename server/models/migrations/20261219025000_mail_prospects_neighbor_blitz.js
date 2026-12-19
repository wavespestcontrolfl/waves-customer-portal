/**
 * Extend mail_prospects CHECK constraint so `list_key = 'neighbor_blitz'`
 * (route-anchored neighbor door hangers priced Quarterly Pest only via free
 * county parcel GIS) can hold live eligible rows with a parcel_pin and no
 * new-construction permit_no, while keeping `list_key = 'new_home'` strictly
 * requiring BOTH parcel_pin and permit_no (owner 2026-12-18 "ok do tehse").
 */

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE mail_prospects DROP CONSTRAINT IF EXISTS mail_prospects_live_has_parcel_and_permit');
  await knex.raw(`
    ALTER TABLE mail_prospects ADD CONSTRAINT mail_prospects_live_has_parcel_and_permit CHECK (
      status NOT IN ('eligible', 'held_back')
      OR (
        COALESCE(btrim(parcel_pin), '') <> ''
        AND (list_key = 'neighbor_blitz' OR COALESCE(btrim(permit_no), '') <> '')
      )
    )`);
};

exports.down = async function down(knex) {
  const liveNeighbor = await knex('mail_prospects')
    .where({ list_key: 'neighbor_blitz' })
    .whereIn('status', ['eligible', 'held_back'])
    .whereRaw("COALESCE(btrim(permit_no), '') = ''")
    .first('id');
  if (liveNeighbor) {
    throw new Error('mail_prospects has live neighbor_blitz rows without permit_no; refusing to narrow constraint');
  }
  await knex.raw('ALTER TABLE mail_prospects DROP CONSTRAINT IF EXISTS mail_prospects_live_has_parcel_and_permit');
  await knex.raw(`
    ALTER TABLE mail_prospects ADD CONSTRAINT mail_prospects_live_has_parcel_and_permit CHECK (
      status NOT IN ('eligible', 'held_back')
      OR (COALESCE(btrim(parcel_pin), '') <> '' AND COALESCE(btrim(permit_no), '') <> '')
    )`);
};
