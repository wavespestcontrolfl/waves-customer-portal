/**
 * The same-day fee's move rule (20261224240000) also looks at combined invoices. One invoice for several visits is linked to
 * the first visit only; the others point at it from visit_completion_packet_items and visit_billing_dispositions. A visit
 * whose unpaid combined invoice charges the fee is refused like any other. The rest of the function is unchanged.
 */
exports.up = async function up(knex) {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION take_same_day_fee_off_on_move() RETURNS trigger AS $fn$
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
      IF NEW.estimated_price = OLD.estimated_price AND OLD.estimated_price <= OLD.same_day_fee THEN
        RAISE EXCEPTION USING ERRCODE = 'WVFEE', MESSAGE = 'This visit cannot move to another day yet: the same-day fee is its whole price. The office has to set a new price with the move.';
      END IF;
      IF NEW.estimated_price = OLD.estimated_price THEN
        NEW.estimated_price := OLD.estimated_price - OLD.same_day_fee;
      END IF;
      IF NEW.primary_line_price = OLD.primary_line_price AND OLD.primary_line_price > OLD.same_day_fee THEN
        NEW.primary_line_price := OLD.primary_line_price - OLD.same_day_fee;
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

// The first version puts its own function back.
exports.down = (knex) => require('./20261224240000_visit_same_day_fee').up(knex);
