// Technician scoreboard: weekly challenges and surprise perks (owner 2026-12-22: "I do like the perks idea ... let's include points").
// Points are for levels only: they never reach payroll. Perks are things, not money, and only the owner sends one.
//
// tech_weekly_challenges: the one challenge a technician picked for a Monday-to-Sunday week.
//   goal, stretch     the targets as they stood when picked, so a later change never rewrites an old week
//   points            NULL until the week is settled (at the technician's next pick), then frozen
// tech_perks: one perk the owner sent.
//   seen_at           when the technician closed the pop-up; NULL = still to show
//
// Both tables start empty. down() drops them: nothing else references them.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('tech_weekly_challenges'))) {
    await knex.schema.createTable('tech_weekly_challenges', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
      t.date('week_start').notNullable();
      t.string('challenge_key', 16).notNullable();
      t.integer('goal').notNullable();
      t.integer('stretch').notNullable();
      t.integer('points').nullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.unique(['technician_id', 'week_start']);
    });
    await knex.raw("ALTER TABLE tech_weekly_challenges ADD CONSTRAINT tech_weekly_challenges_key_chk CHECK (challenge_key IN ('arrival', 'closeout', 'reviews'))");
  }
  if (!(await knex.schema.hasTable('tech_perks'))) {
    await knex.schema.createTable('tech_perks', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE').index();
      t.string('title', 80).notNullable();
      t.uuid('sent_by').nullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('seen_at', { useTz: true }).nullable();
    });
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('tech_perks');
  await knex.schema.dropTableIfExists('tech_weekly_challenges');
};
