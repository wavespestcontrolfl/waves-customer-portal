/**
 * Van equipment the owner filmed and photographed as missing from the list (owner 2026-12-27: "some missing inventory or some equipment items here").
 *
 * Only what the pictures show: no price, purchase date or use is given, so none is written.
 * The green tip is stamped LESCO; dealers list LESCO's green tip as 3 gpm, part 007668. No source gives a gray tip's flow, so none is written.
 * Added only when no equipment row, in use or not, already looks like it; otherwise it is logged and left alone.
 * down() is a no-op: a row can hold history or edits by then.
 */
const MIGRATION = '20261227212000_van_video_equipment';

// The wording the yellow tip's row already uses (owner 2026-12-27: the tips "come with the gun itself").
const GUN_TIP = 'Screw-on tip for the LESCO Lawn Spray Gun (007433). Came with the gun.';

// `like`: every pattern must match a name for that row to count as the same item. `unless`: a name matching this is another item.
const ITEMS = [
  { name: 'NOCO battery box (truck)', make: 'NOCO', like: ['%battery%box%'] },
  { name: 'Battery disconnect switch, red (truck)', like: ['%battery%', '%switch%'] },
  { name: 'Wireless UP/DOWN remotes, blue (set of 2)', like: ['%remote%'], unless: '%(hold|mount)%' },
  { name: 'TotalMount remote holders, white (set of 2)', make: 'TotalMount', like: ['%total%mount%'] },
  { name: 'LESCO green 3 gpm lawn gun tip', make: 'LESCO', model: '007668', category: 'tool', notes: GUN_TIP, like: ['%green%', '%tip%'] },
  { name: 'LESCO gray lawn gun tip', make: 'LESCO', category: 'tool', notes: GUN_TIP, like: ['%gray%', '%tip%'] },
];

exports.up = async function up(knex) {
  for (const table of ['equipment', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  // Read once, before any insert, so one new row never hides the next (the holders' name says "remote").
  const listed = [];
  for (const { like, unless = '' } of ITEMS) {
    const others = knex('equipment').whereRaw('lower(name) NOT SIMILAR TO ?', [unless]);
    listed.push(await like.reduce((query, pattern) => query.whereILike('name', pattern), others).first('name'));
  }
  for (const [index, { like: _like, unless: _unless, ...item }] of ITEMS.entries()) {
    if (listed[index]) {
      console.log(`[${MIGRATION}] ${item.name}: already listed as "${listed[index].name}"`);
      continue;
    }
    // The seeds' defaults (0 hours, a tax method) would be facts nobody gave.
    const [added] = await knex('equipment').insert({
      category: 'other', notes: `Seen in the owner's van video and photos; ${MIGRATION}.`, ...item, status: 'active', current_hours: null, depreciation_method: null,
    }).returning('id');
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'equipment', resource_id: String(added.id),
      metadata: { migration: MIGRATION, name: item.name }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
