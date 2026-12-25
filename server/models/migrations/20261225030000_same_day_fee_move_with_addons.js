/**
 * The same-day fee's move rule (20261224240000, 20261225020000): a visit moved in the same save that adds or removes an
 * add-on. The total has changed, so it used to be read as a new price and kept the fee while the visit's own line lost it.
 * Now the visit's own line decides, and the fee comes off both or neither. Only that part of the function is replaced.
 */
const OLD_PRICE_RULE = /      IF NEW\.estimated_price = OLD\.estimated_price AND [\s\S]*?(?=      NEW\.same_day_fee := NULL;)/;
const PRICE_RULE = `      -- The visit's own line holds the fee, so it says whether the price is the old one: a line saved with a new price stands.
      -- The total can change in the same save because an add-on was added or removed; the fee still comes off it.
      old_line := COALESCE(OLD.primary_line_price, OLD.estimated_price - COALESCE((SELECT SUM(a.estimated_price)
        FROM scheduled_service_addons a WHERE a.scheduled_service_id = OLD.id), 0));
      IF NEW.primary_line_price = old_line OR (NEW.primary_line_price IS NULL AND NEW.estimated_price = OLD.estimated_price) THEN
        IF old_line <= OLD.same_day_fee OR NEW.estimated_price <= OLD.same_day_fee THEN
          RAISE EXCEPTION USING ERRCODE = 'WVFEE', MESSAGE = 'This visit cannot move to another day yet: the same-day fee is its whole price. The office has to set a new price with the move.';
        END IF;
        NEW.primary_line_price := NEW.primary_line_price - OLD.same_day_fee;
        NEW.estimated_price := NEW.estimated_price - OLD.same_day_fee;
      END IF;
`;

exports.up = async function up(knex) {
  const { rows: [{ definition }] } = await knex.raw("SELECT pg_get_functiondef('take_same_day_fee_off_on_move'::regproc) AS definition");
  if (definition.includes('old_line')) return;
  if (!OLD_PRICE_RULE.test(definition)) throw new Error('take_same_day_fee_off_on_move is not the version this migration changes');
  await knex.raw(definition.replace(OLD_PRICE_RULE, () => PRICE_RULE).replace(/\n\s*BEGIN\n/, '\n    DECLARE old_line numeric;\n    BEGIN\n'));
};

// The version before it puts its own function back.
exports.down = (knex) => require('./20261225020000_same_day_fee_move_combined_invoice').up(knex);
