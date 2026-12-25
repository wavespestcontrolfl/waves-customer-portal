/**
 * scheduled_services.same_day_fee: how much of the visit's price is the $75 same-day fee on a dead rodent job
 * (owner 2026-12-24). estimated_price stays the full total; the invoice prints this part as its own line.
 * Null = no fee. A column and not an add-on row, because an add-on row is read as a second service.
 *
 * The fee is for one day, so a visit that moves to another day loses it, whoever moves it: the trigger takes it out of the
 * price and leaves the office a note (internal_notes, never shown to the customer). A new price saved with the move stands.
 */
const TABLE = 'scheduled_services';
const COLUMN = 'same_day_fee';
const TRIGGER = 'scheduled_services_same_day_fee_off_on_move';
const FUNCTION = 'take_same_day_fee_off_on_move';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) await knex.schema.alterTable(TABLE, (t) => { t.decimal(COLUMN, 10, 2); });
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${FUNCTION}() RETURNS trigger AS $fn$
    BEGIN
      IF NEW.estimated_price = OLD.estimated_price AND OLD.estimated_price > OLD.same_day_fee THEN
        NEW.estimated_price := OLD.estimated_price - OLD.same_day_fee;
      END IF;
      IF NEW.primary_line_price = OLD.primary_line_price AND OLD.primary_line_price > OLD.same_day_fee THEN
        NEW.primary_line_price := OLD.primary_line_price - OLD.same_day_fee;
      END IF;
      NEW.same_day_fee := NULL;
      NEW.internal_notes := concat_ws(' ', NULLIF(BTRIM(NEW.internal_notes), ''), 'The same-day fee ($' || OLD.same_day_fee
        || ') came off because this visit moved from ' || to_char(OLD.scheduled_date, 'FMMM/FMDD')
        || '. Check the price, and any invoice already sent.');
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql
  `);
  await knex.raw(`DROP TRIGGER IF EXISTS ${TRIGGER} ON ${TABLE}`);
  await knex.raw(`
    CREATE TRIGGER ${TRIGGER}
      BEFORE UPDATE OF scheduled_date ON ${TABLE}
      FOR EACH ROW
      WHEN (OLD.same_day_fee IS NOT NULL AND OLD.scheduled_date IS DISTINCT FROM NEW.scheduled_date)
      EXECUTE FUNCTION ${FUNCTION}()
  `);
};

exports.down = async function down(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS ${TRIGGER} ON ${TABLE}`);
  await knex.raw(`DROP FUNCTION IF EXISTS ${FUNCTION}()`);
  if (await knex.schema.hasColumn(TABLE, COLUMN)) await knex.schema.alterTable(TABLE, (t) => { t.dropColumn(COLUMN); });
};
