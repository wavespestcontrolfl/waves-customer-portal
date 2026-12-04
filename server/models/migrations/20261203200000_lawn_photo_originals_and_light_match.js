/**
 * Add untouched original archiving, crisp 2400px display derivation, EXIF shutter
 * metadata, and Method A concrete-anchor light-match columns to lawn_assessment_photos.
 * Owner ruling 2026-12-03 (dark behind GATE_LAWN_PHOTO_LIGHT_MATCH for customer display).
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('lawn_assessment_photos'))) return;

  const cols = [
    ['original_s3_key', (t) => t.text('original_s3_key')],
    ['display_s3_key', (t) => t.text('display_s3_key')],
    ['light_matched_s3_key', (t) => t.text('light_matched_s3_key')],
    ['capture_exif', (t) => t.jsonb('capture_exif')],
    ['light_match_meta', (t) => t.jsonb('light_match_meta')],
  ];

  const missing = [];
  for (const [name, add] of cols) {
    if (!(await knex.schema.hasColumn('lawn_assessment_photos', name))) {
      missing.push(add);
    }
  }
  if (!missing.length) return;

  await knex.schema.alterTable('lawn_assessment_photos', (table) => {
    for (const add of missing) add(table);
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('lawn_assessment_photos'))) return;

  const names = [
    'light_match_meta',
    'capture_exif',
    'light_matched_s3_key',
    'display_s3_key',
    'original_s3_key',
  ];
  const present = [];
  for (const name of names) {
    if (await knex.schema.hasColumn('lawn_assessment_photos', name)) {
      present.push(name);
    }
  }
  if (!present.length) return;

  await knex.schema.alterTable('lawn_assessment_photos', (table) => {
    for (const name of present) table.dropColumn(name);
  });
};
