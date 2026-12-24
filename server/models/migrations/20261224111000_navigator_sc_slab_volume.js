/**
 * Navigator SC's termite line gave only the trench volume. A slab takes gallons by area on the same label, so the note now
 * names both. A note the office has changed is left alone. down() is a no-op: the row is admin-editable.
 */
const FROM = '4 gal/10 linear ft per ft depth.';
const TO = 'trench or rod 4 gal/10 linear ft per ft depth; slab 1-1.5 gal/10 sq ft.';

exports.up = async function up(knex) {
  const row = await knex('products_catalog').where({ name: 'Navigator SC', epa_reg_number: '93182-23' }).first('id', 'use_site_rates');
  if (!Array.isArray(row?.use_site_rates)) return;
  const sites = row.use_site_rates.map((site) => (
    site.site === 'termite_trench_006' && site.note?.includes(FROM) && !site.note.includes(TO) ? { ...site, note: site.note.replace(FROM, TO) } : site));
  await knex('products_catalog').where({ id: row.id }).update({ use_site_rates: JSON.stringify(sites) });
};

exports.down = async function down() {};
