/**
 * When a technician was given the Waves number they hold (technicians.twilio_number).
 *
 * A number can move from one technician to another. The new holder sees missed calls and plays
 * voicemails only from this moment on (services/tech-line-calls.js), never the last holder's.
 * A trigger sets it, so no writer (Team tab, offboarding, a script) can move a number without it.
 * Numbers held today count from this migration: their earlier history is not known.
 */
const FN = 'stamp_technician_line_assigned_at';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('technicians', 'twilio_number_assigned_at'))) {
    await knex.schema.alterTable('technicians', (t) => {
      t.timestamp('twilio_number_assigned_at', { useTz: true }).nullable();
    });
  }
  await knex('technicians').whereNotNull('twilio_number').whereNull('twilio_number_assigned_at')
    .update({ twilio_number_assigned_at: knex.fn.now() });
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'INSERT' OR NEW.twilio_number IS DISTINCT FROM OLD.twilio_number THEN
        NEW.twilio_number_assigned_at := CASE WHEN NEW.twilio_number IS NULL THEN NULL ELSE clock_timestamp() END;
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql`);
  await knex.raw(`DROP TRIGGER IF EXISTS ${FN} ON technicians`);
  await knex.raw(`CREATE TRIGGER ${FN} BEFORE INSERT OR UPDATE ON technicians FOR EACH ROW EXECUTE FUNCTION ${FN}()`);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS ${FN} ON technicians`);
  await knex.raw(`DROP FUNCTION IF EXISTS ${FN}()`);
  if (await knex.schema.hasColumn('technicians', 'twilio_number_assigned_at')) {
    await knex.schema.alterTable('technicians', (t) => { t.dropColumn('twilio_number_assigned_at'); });
  }
};
