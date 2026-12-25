'use strict';

/**
 * People at each home (owner 2026-12-24, duplicates agent "ok go ahead"): two customer records that are different people
 * at one home. `customer_id` is the home's record, `person_customer_id` the other person, `role` what that person is
 * there. It is a label only: it moves no record, sends nothing, and gives no permission to text, no portal access and no
 * billing role. Read and written by services/home-people.js. A person with no record of their own stays a service contact
 * on the customer, as before.
 */
const TABLE = 'home_people';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
    t.uuid('person_customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
    // Which of the home's saved addresses (customer_properties.address_key). A home that moved no longer has it, so the
    // tie then shows no address rather than the new one.
    t.text('address_key').nullable();
    t.string('role', 24).notNullable();
    t.string('source', 8).notNullable();
    t.string('set_by', 255).notNullable();
    // The words in our own notes the agent went by, and which record facts matched.
    t.text('quote').nullable();
    t.jsonb('evidence').nullable();
    t.timestamp('removed_at', { useTz: true }).nullable();
    t.string('removed_by', 255).nullable();
    t.timestamps(true, true);
    t.index('customer_id');
    t.index('person_customer_id');
  });
  await knex.raw(`ALTER TABLE ${TABLE}
    ADD CONSTRAINT home_people_role_check CHECK (role IN ('owner', 'tenant', 'household', 'property_manager', 'realtor', 'lender', 'past_resident', 'other')),
    ADD CONSTRAINT home_people_source_check CHECK (source IN ('agent', 'person'))`);
  // One live tie per two records, whichever way round.
  await knex.raw(`CREATE UNIQUE INDEX home_people_live_pair ON ${TABLE}
    (LEAST(customer_id, person_customer_id), GREATEST(customer_id, person_customer_id)) WHERE removed_at IS NULL`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
