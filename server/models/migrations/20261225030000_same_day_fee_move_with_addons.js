/**
 * The same-day fee's move rule (20261224240000, 20261225020000): a visit moved in the same save that adds or removes an
 * add-on. The total has changed, so it used to be read as a new price and kept the fee while the visit's own line lost it.
 * Now the visit's own line decides, and the fee comes off both or neither. The rest of the function is unchanged.
 */
exports.up = async function up(knex) {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION take_same_day_fee_off_on_move() RETURNS trigger AS $fn$
    DECLARE old_line numeric;
    BEGIN
      IF EXISTS (SELECT 1 FROM invoices i
        WHERE i.customer_id = OLD.customer_id
          AND (i.scheduled_service_id = OLD.id OR (i.scheduled_service_id IS NULL
            AND i.notes LIKE 'Auto-generated from accepted estimate #' || OLD.source_estimate_id::text || '%')
            -- One invoice for several visits is linked to the first; the others point at it from these two tables.
            OR i.id IN (SELECT p.invoice_id FROM visit_completion_packet_items p WHERE p.scheduled_service_id = OLD.id
              UNION SELECT d.invoice_id FROM visit_billing_dispositions d WHERE d.scheduled_service_id = OLD.id))
          AND i.status NOT IN ('void', 'refunded', 'canceled', 'cancelled', 'paid', 'prepaid')
          AND i.line_items::text LIKE '%Same-Day Service Fee%') THEN
        RAISE EXCEPTION USING ERRCODE = 'WVFEE', MESSAGE = 'This visit cannot move to another day yet: its unpaid invoice includes the same-day fee. The office has to correct the invoice first.';
      END IF;
      -- The visit's own line holds the fee, so it says whether the price is the old one: a line saved with a new price stands.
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
      NEW.same_day_fee := NULL;
      NEW.internal_notes := concat_ws(' ', NULLIF(BTRIM(NEW.internal_notes), ''), 'The same-day fee ($' || OLD.same_day_fee
        || ') came off because this visit moved from ' || to_char(OLD.scheduled_date, 'FMMM/FMDD')
        || '. Check the price, and any invoice already paid.');
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql
  `);
};

// The version before it puts its own function back.
exports.down = (knex) => require('./20261225020000_same_day_fee_move_combined_invoice').up(knex);
