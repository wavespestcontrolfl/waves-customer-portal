'use strict';

/**
 * One answer per code and physical stop, not per service row: `stop` is the customer, home, technician and day the code was
 * tried (services/gate-code-results.js), saved with the answer so a visit moved later is still one try. Supersedes the key
 * of 20261224230000 before any answer was saved; a row without a stop keeps its own visit as its stop.
 */
const TABLE = 'gate_code_results';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || await knex.schema.hasColumn(TABLE, 'stop')) return;
  await knex.schema.alterTable(TABLE, (t) => t.string('stop', 160).nullable());
  await knex(TABLE).whereNull('stop').update({ stop: knex.raw('scheduled_service_id::text') });
  await knex.schema.alterTable(TABLE, (t) => {
    t.string('stop', 160).notNullable().alter();
    t.dropUnique(['neighborhood_access_id', 'scheduled_service_id', 'code'], 'gate_code_results_one_per_visit');
    t.unique(['neighborhood_access_id', 'stop', 'code'], { indexName: 'gate_code_results_one_per_stop' });
  });
};

// Two stops of one moved visit can hold one answer each; the older key allows the newest only.
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await knex.schema.hasColumn(TABLE, 'stop'))) return;
  await knex.raw(`DELETE FROM ${TABLE} a USING ${TABLE} b WHERE a.neighborhood_access_id = b.neighborhood_access_id
    AND a.scheduled_service_id = b.scheduled_service_id AND a.code = b.code AND (a.tried_at, a.id) < (b.tried_at, b.id)`);
  await knex.schema.alterTable(TABLE, (t) => {
    t.dropUnique(['neighborhood_access_id', 'stop', 'code'], 'gate_code_results_one_per_stop');
    t.dropColumn('stop');
    t.unique(['neighborhood_access_id', 'scheduled_service_id', 'code'], { indexName: 'gate_code_results_one_per_visit' });
  });
};
