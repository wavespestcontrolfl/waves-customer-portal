/**
 * Van equipment the owner filmed and photographed as missing from the list (owner 2026-12-27: "some missing inventory or some equipment items here").
 *
 * Only what the pictures show: no price, purchase date, hose length or use is given, so none is written.
 * Added only when no equipment row, in use or not, already looks like it; otherwise it is logged and left alone.
 * down() is a no-op: a row can hold history or edits by then.
 */
const MIGRATION = '20261227212000_van_video_equipment';

// `like`: every pattern must match a name for that row to count as the same item.
const ITEMS = [
  { name: 'NOCO battery box (truck)', make: 'NOCO', like: ['%battery%box%'] },
  { name: 'Battery disconnect switch, red (truck)', like: ['%battery%', '%switch%'] },
  { name: 'Wireless UP/DOWN remotes, blue (set of 2)', like: ['%remote%'] },
  { name: 'TotalMount remote holders, white (set of 2)', make: 'TotalMount', like: ['%total%mount%'] },
  { name: 'Kings Sprayers 1/2 in spray hose, 800 PSI (loose coil)', make: 'Kings Sprayers', like: ['%kings%', '%hose%'] },
];

exports.up = async function up(knex) {
  for (const table of ['equipment', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  // Read once, before any insert, so one new row never hides the next (the holders' name says "remote").
  const listed = [];
  for (const { like } of ITEMS) {
    listed.push(await like.reduce((query, pattern) => query.whereILike('name', pattern), knex('equipment')).first('name'));
  }
  for (const [index, { like: _like, ...item }] of ITEMS.entries()) {
    if (listed[index]) {
      console.log(`[${MIGRATION}] ${item.name}: already listed as "${listed[index].name}"`);
      continue;
    }
    // The seeds' defaults (0 hours, a tax method) would be facts nobody gave.
    const [added] = await knex('equipment').insert({
      ...item, category: 'other', status: 'active', current_hours: null, depreciation_method: null, notes: `Seen in the owner's van video and photos; ${MIGRATION}.`,
    }).returning('id');
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'equipment', resource_id: String(added.id),
      metadata: { migration: MIGRATION, name: item.name }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
