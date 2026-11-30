'use strict';

/**
 * Monthly Technician Scorecard v2 — Pay Lines (PR 6 of 8, owner rulings 2026-11-27 / 2026-11-28
 * Waterfall flat-cap lock). Additive, dark behind GATE_TECH_REWARDS_MONTHLY_BONUS & GATE_TECH_REWARDS_STAY_BONUS.
 *
 *   payroll_pay_lines.kind              extends the CHECK constraint with 'monthly_score_bonus'
 *                                       ($100 Silver / $200 Gold / $300 3rd+ consecutive Gold) and
 *                                       'season_top_prize' ($500 flat busy-season top prize).
 *                                       Retains retired 'season_bonus' and 'december_gift' in the
 *                                       CHECK constraint so historical paid rows remain valid.
 *   tech_rewards_season_prize_choices   stores a technician's payout choice ('cash' | 'paid_days_off')
 *                                       for the September busy-season top prize so payroll never pays
 *                                       $500 cash when the technician elects 2 paid days off.
 *
 * A pushed migration is frozen: any follow-up fix goes in a new migration file.
 */
const OLD_KINDS = [
  'review_bonus', 'commission', 'health_allowance', 'hsa_employer',
  'season_bonus', 'stay_bonus', 'december_gift',
];
const NEW_KINDS = ['monthly_score_bonus', 'season_top_prize'];
const list = (kinds) => kinds.map((kind) => `'${kind}'`).join(', ');

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('payroll_pay_lines')) {
    await knex.raw('ALTER TABLE payroll_pay_lines DROP CONSTRAINT IF EXISTS payroll_pay_lines_kind_check');
    await knex.raw(`ALTER TABLE payroll_pay_lines
      ADD CONSTRAINT payroll_pay_lines_kind_check CHECK (kind IN (${list([...OLD_KINDS, ...NEW_KINDS])}))`);
  }

  if (!(await knex.schema.hasTable('tech_rewards_season_prize_choices'))) {
    await knex.schema.createTable('tech_rewards_season_prize_choices', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('RESTRICT');
      t.integer('season_year').notNullable();
      t.text('choice').notNullable();
      t.uuid('updated_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.unique(['technician_id', 'season_year'], { indexName: 'tech_rewards_season_prize_choices_tech_year_uq' });
    });
    await knex.raw(`ALTER TABLE tech_rewards_season_prize_choices
      ADD CONSTRAINT tech_rewards_season_prize_choices_year_check CHECK (season_year >= 2027 AND season_year <= 2100),
      ADD CONSTRAINT tech_rewards_season_prize_choices_choice_check CHECK (choice IN ('cash', 'paid_days_off'))`);
  }
};

exports.down = async function down(knex) {
  const hasLines = await knex.schema.hasTable('payroll_pay_lines');
  const hasChoices = await knex.schema.hasTable('tech_rewards_season_prize_choices');
  if (hasLines && hasChoices) {
    await knex.raw('LOCK TABLE payroll_pay_lines, tech_rewards_season_prize_choices IN ACCESS EXCLUSIVE MODE');
  } else if (hasLines) {
    await knex.raw('LOCK TABLE payroll_pay_lines IN ACCESS EXCLUSIVE MODE');
  } else if (hasChoices) {
    await knex.raw('LOCK TABLE tech_rewards_season_prize_choices IN ACCESS EXCLUSIVE MODE');
  }

  if (hasLines && await knex('payroll_pay_lines').whereIn('kind', NEW_KINDS).first('id')) {
    throw new Error('payroll_pay_lines holds monthly score bonus or season top prize lines. Preserve the schema and roll forward; do not delete it.');
  }
  if (hasChoices && await knex('tech_rewards_season_prize_choices').first('id')) {
    throw new Error('tech_rewards_season_prize_choices holds payout choice records. Preserve the schema and roll forward; do not drop them.');
  }

  if (hasChoices) await knex.schema.dropTableIfExists('tech_rewards_season_prize_choices');
  if (hasLines) {
    await knex.raw('ALTER TABLE payroll_pay_lines DROP CONSTRAINT IF EXISTS payroll_pay_lines_kind_check');
    await knex.raw(`ALTER TABLE payroll_pay_lines
      ADD CONSTRAINT payroll_pay_lines_kind_check CHECK (kind IN (${list(OLD_KINDS)}))`);
  }
};
