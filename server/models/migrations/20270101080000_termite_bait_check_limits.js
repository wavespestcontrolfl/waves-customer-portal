/**
 * Termite Bait Station Service: 15 minutes to 1.5 hours (owner 2027-01-01, 5 minutes a station).
 * The 2 to 5 hours were an installation's, above the service's own 60-minute default, so the
 * service library refused every save of the row. A row staff already changed is left alone.
 */
const OLD = { min_duration_minutes: 120, max_duration_minutes: 300 };
const NEW = { min_duration_minutes: 15, max_duration_minutes: 90 };
const swap = (knex, from, to) => knex('services').where({ service_key: 'termite_bait', ...from }).update({ ...to, updated_at: knex.fn.now() });

exports.up = (knex) => swap(knex, OLD, NEW);
exports.down = (knex) => swap(knex, NEW, OLD);
