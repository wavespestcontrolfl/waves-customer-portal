/**
 * Owner 2026-12-22: "No SpeedZone on any St. Augustine, and take it out of that plan."
 *
 * No St. Augustine product row names SpeedZone. What still allowed it was wording: the rule on both St. Augustine protocol
 * versions banned only Floratam, Bitterblue and unknown varieties (every lawn visit brief prints it), and two windows of
 * version 2026.05 listed SpeedZone as a visit task. Bermuda, zoysia and bahia rows are not read or written.
 *
 * Only a row that still holds the seeded text is changed; a row staff edited is left alone and logged. Each change writes a
 * lawn_protocol_audit_log row, and down() restores from those rows, only where the row still holds what up() wrote.
 */
const { isDeepStrictEqual } = require('node:util');

const PROTOCOL_KEY = 'swfl_st_augustine_10_10';
const GATE_KEY = 'speedzone_cultivar_gate';
const ACTION = 'no_speedzone_st_augustine';
const ACTOR = 'migration 20261222070000';

const OLD_GATE = {
  title: 'SpeedZone cultivar gate',
  rule_text: 'Do not apply SpeedZone to Floratam, Bitterblue, or unknown/high-risk St. Augustine.',
  logic: { product: 'SpeedZone', blockedCultivars: ['floratam', 'bitterblue', 'unknown'] },
};
const NEW_GATE = {
  title: 'No SpeedZone on St. Augustine',
  rule_text: 'Do not apply SpeedZone to any St. Augustine lawn, whatever the variety.',
  logic: { product: 'SpeedZone', blockedCultivars: ['all'] },
};
// Version 2026.05 only: the tasks of these two windows that name SpeedZone.
const WINDOW_VERSION = '2026.05';
const WINDOW_TASKS = { apr_insect_preventive: 'speedzone_cultivar_gate', sep_blackout_closeout: 'speedzone_not_automatic' };

const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
const JSON_FIELDS = ['logic', 'required_tasks', 'assessment_bridge', 'wiki_refs'];
const pick = (row, fields) => Object.fromEntries(fields.map((field) => [field, JSON_FIELDS.includes(field) ? parse(row[field]) : row[field]]));
const store = (snapshot) => Object.fromEntries(Object.entries(snapshot)
  .map(([field, value]) => [field, JSON_FIELDS.includes(field) ? JSON.stringify(value) : value]));

const TABLE_BY_ENTITY = { gate: 'lawn_protocol_gates', window: 'lawn_protocol_windows' };

async function ready(knex) {
  for (const table of ['lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_gates', 'lawn_protocol_audit_log']) {
    if (!(await knex.schema.hasTable(table))) return false;
  }
  return true;
}

async function writeChange(knex, entity, row, protocolId, before, after) {
  await knex(TABLE_BY_ENTITY[entity]).where({ id: row.id }).update({ ...store(after), updated_at: knex.fn.now() });
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: protocolId, actor_name: ACTOR, entity_type: entity, entity_id: row.id, action: ACTION,
    changed_fields: JSON.stringify(Object.keys(after)), before_snapshot: JSON.stringify(before), after_snapshot: JSON.stringify(after),
  });
}

async function banGate(knex, protocol) {
  const row = await knex('lawn_protocol_gates').where({ lawn_protocol_id: protocol.id, gate_key: GATE_KEY }).forUpdate().first();
  if (!row) return;
  const before = pick(row, Object.keys(NEW_GATE));
  if (isDeepStrictEqual(before, NEW_GATE)) return;
  if (!isDeepStrictEqual(before, OLD_GATE)) {
    console.warn(`[no-speedzone] ${protocol.version} ${GATE_KEY} was edited by staff: left as it is`);
    return;
  }
  await writeChange(knex, 'gate', row, protocol.id, before, NEW_GATE);
}

async function dropWindowTask(knex, protocol, windowKey, task) {
  const row = await knex('lawn_protocol_windows').where({ lawn_protocol_id: protocol.id, window_key: windowKey }).forUpdate().first();
  if (!row) return;
  const before = pick(row, ['required_tasks', 'assessment_bridge', 'wiki_refs']);
  const without = (list) => (Array.isArray(list) ? list.filter((item) => item !== task && item !== `protocols/lawn/${task}`) : list);
  const after = {
    required_tasks: without(before.required_tasks),
    assessment_bridge: before.assessment_bridge?.requiredTasks
      ? { ...before.assessment_bridge, requiredTasks: without(before.assessment_bridge.requiredTasks) }
      : before.assessment_bridge,
    wiki_refs: without(before.wiki_refs),
  };
  if (!isDeepStrictEqual(before, after)) await writeChange(knex, 'window', row, protocol.id, before, after);
}

exports.up = async function up(knex) {
  if (!(await ready(knex))) return;
  const protocols = await knex('lawn_protocols').where({ protocol_key: PROTOCOL_KEY }).orderBy('version').select('id', 'version');
  for (const protocol of protocols) {
    await banGate(knex, protocol);
    if (protocol.version !== WINDOW_VERSION) continue;
    for (const [windowKey, task] of Object.entries(WINDOW_TASKS)) await dropWindowTask(knex, protocol, windowKey, task);
  }
};

exports.down = async function down(knex) {
  if (!(await ready(knex))) return;
  const changes = await knex('lawn_protocol_audit_log').where({ action: ACTION, actor_name: ACTOR }).orderBy('created_at', 'desc');
  for (const change of changes) {
    const table = TABLE_BY_ENTITY[change.entity_type];
    const before = parse(change.before_snapshot);
    const after = parse(change.after_snapshot);
    const row = await knex(table).where({ id: change.entity_id }).forUpdate().first();
    if (row && isDeepStrictEqual(pick(row, Object.keys(after)), after)) {
      await knex(table).where({ id: row.id }).update({ ...store(before), updated_at: knex.fn.now() });
    } else if (row) {
      console.warn(`[no-speedzone] ${change.entity_type} ${row.id} changed since: left as it is`);
    }
    await knex('lawn_protocol_audit_log').where({ id: change.id }).del();
  }
};
