/**
 * Second-contact requests from a visit (owner 2026-12-21, the "Customer info" card).
 *
 * A technician may ask for a second contact to be added; nothing reaches the customers.service_contact* slots until an
 * admin approves (services/customer-contact-requests.js). One row per request:
 *
 *   status        open        waiting for an admin (a partial unique index allows one per customer)
 *                 approved    an admin approved it; the slot was written in the same transaction
 *                 rejected    an admin said no
 *                 withdrawn   the technician who asked took it back
 *                 superseded  closed by the system: the customer was merged away or archived
 *   phone, email  kept only while open or once approved; any other close clears them
 *   relationship  one of the call pipeline's own roles, checked by the service (the list grows there)
 *
 * The status list is checked by the database. down() drops the table; it holds only requests.
 */
const TABLE = 'customer_contact_requests';
const STATUSES = ['open', 'approved', 'rejected', 'withdrawn', 'superseded'];

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
    t.uuid('scheduled_service_id').nullable().references('id').inTable('scheduled_services').onDelete('SET NULL');
    t.string('name', 100).notNullable();
    t.string('phone', 30).nullable();
    t.string('email', 200).nullable();
    t.string('relationship', 40).notNullable();
    t.string('status', 12).notNullable().defaultTo('open');
    t.uuid('requested_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
    t.uuid('decided_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
    t.timestamp('decided_at', { useTz: true }).nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT customer_contact_requests_status_check
    CHECK (status IN (${STATUSES.map((value) => `'${value}'`).join(', ')}))`);
  await knex.raw(`CREATE UNIQUE INDEX customer_contact_requests_one_open ON ${TABLE} (customer_id) WHERE status = 'open'`);
  await knex.raw(`CREATE INDEX customer_contact_requests_customer ON ${TABLE} (customer_id, created_at)`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
