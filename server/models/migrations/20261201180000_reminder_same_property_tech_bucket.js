/**
 * Guard reminder same-slot deduplication & sibling promotion by property and
 * technician (owner ruling 2026-12-01).
 *
 * Previously, appointment_reminders deduplication matched on (customer_id,
 * appointment_time) alone:
 *   - Multi-property landlords booked at the same hour merged two different
 *     properties into one reminder and suppressed the second property.
 *   - Two different technicians arriving at the same home in the same hour
 *     (e.g., Pest tech + Lawn tech) merged into one reminder.
 *
 * This migration introduces reminder_same_service_bucket() — matching on
 * identical technician_id (IS NOT DISTINCT FROM) AND identical property_id
 * (falling back to normalized service_address_line1/line2/zip when both rows
 * have NULL property_id) — and wires it into:
 *   1. promote_suppressed_reminder_sibling() (retaining 9-arg caller compat
 *      for outbound-review-confirm.js via defaulted bucket parameters, plus
 *      preserving windows_preclosed from 20260720000000 and
 *      reservation_arrival_start from 20260906000020).
 *   2. sync_appointment_reminder_on_service_change() + trigger columns
 *      (including technician_id, property_id, and stamped address columns so
 *      reassigning a paired visit to another tech or property un-suppresses
 *      or promotes siblings cleanly without re-sending solo owner reminders).
 *   3. mark_legacy_suppressed_reminder_insert().
 *   4. One-time promotion of any future active suppressed row whose
 *      (customer_id, appointment_time, bucket) currently has no owner.
 */

const MOVABLE_SERVICE = `('pending','confirmed','rescheduled','en_route','on_site')`;
const SENDABLE_SERVICE = `('pending','confirmed','en_route','on_site')`;
const TERMINAL_SERVICE = `('cancelled','skipped','no_show','completed')`;

const BUCKET_FN_SQL = `
CREATE OR REPLACE FUNCTION reminder_same_service_bucket(
  p_prop_a uuid, p_addr1_a text, p_addr2_a text, p_zip_a text, p_tech_a uuid,
  p_prop_b uuid, p_addr1_b text, p_addr2_b text, p_zip_b text, p_tech_b uuid
) RETURNS boolean AS $$
  SELECT (p_tech_a IS NOT DISTINCT FROM p_tech_b)
     AND (
       CASE
         WHEN p_prop_a IS NOT NULL OR p_prop_b IS NOT NULL
           THEN p_prop_a IS NOT DISTINCT FROM p_prop_b
         ELSE
           LOWER(TRIM(COALESCE(p_addr1_a, ''))) = LOWER(TRIM(COALESCE(p_addr1_b, '')))
           AND LOWER(TRIM(COALESCE(p_addr2_a, ''))) = LOWER(TRIM(COALESCE(p_addr2_b, '')))
           AND LEFT(TRIM(COALESCE(p_zip_a, '')), 5) = LEFT(TRIM(COALESCE(p_zip_b, '')), 5)
       END
     );
$$ LANGUAGE sql IMMUTABLE;
`;

const PROMOTE_NEW_SQL = `
CREATE OR REPLACE FUNCTION promote_suppressed_reminder_sibling(
  p_customer_id uuid, p_departing_service_id uuid, p_slot_time timestamptz,
  p_slot_date date, p_slot_window time,
  p_owner_72h_sent boolean DEFAULT false, p_owner_72h_sent_at timestamptz DEFAULT NULL,
  p_owner_24h_sent boolean DEFAULT false, p_owner_24h_sent_at timestamptz DEFAULT NULL,
  p_prop_id uuid DEFAULT NULL, p_addr1 text DEFAULT NULL, p_addr2 text DEFAULT NULL,
  p_zip text DEFAULT NULL, p_tech_id uuid DEFAULT NULL, p_explicit_bucket boolean DEFAULT false
) RETURNS void AS $$
DECLARE
  v_prop uuid;
  v_addr1 text;
  v_addr2 text;
  v_zip text;
  v_tech uuid;
  v_has_bucket boolean := false;
BEGIN
  IF p_explicit_bucket THEN
    v_prop := p_prop_id;
    v_addr1 := p_addr1;
    v_addr2 := p_addr2;
    v_zip := p_zip;
    v_tech := p_tech_id;
    v_has_bucket := true;
  ELSE
    SELECT ss.property_id, ss.service_address_line1, ss.service_address_line2,
           ss.service_address_zip, ss.technician_id
      INTO v_prop, v_addr1, v_addr2, v_zip, v_tech
      FROM scheduled_services ss
     WHERE ss.id = p_departing_service_id;
    v_has_bucket := FOUND;
  END IF;

  UPDATE appointment_reminders arp
     SET suppressed_by_sibling = false,
         reminder_72h_sent = p_owner_72h_sent
                             OR (arp.appointment_time <= NOW() + INTERVAL '24 hours 15 minutes'),
         reminder_72h_sent_at = CASE
           WHEN p_owner_72h_sent THEN COALESCE(p_owner_72h_sent_at, NOW())
           WHEN arp.appointment_time <= NOW() + INTERVAL '24 hours 15 minutes' THEN NOW()
           ELSE NULL END,
         reminder_24h_sent = p_owner_24h_sent OR (arp.appointment_time <= NOW()),
         reminder_24h_sent_at = CASE
           WHEN p_owner_24h_sent THEN COALESCE(p_owner_24h_sent_at, NOW())
           WHEN arp.appointment_time <= NOW() THEN NOW()
           ELSE NULL END,
         updated_at = NOW()
   WHERE arp.id = (
           SELECT ar2.id
             FROM appointment_reminders ar2
             JOIN scheduled_services ss2 ON ss2.id = ar2.scheduled_service_id
            WHERE ar2.customer_id = p_customer_id
              AND ar2.appointment_time = p_slot_time
              AND ar2.cancelled = false
              AND ar2.suppressed_by_sibling = true
              AND ar2.windows_preclosed = false
              AND ar2.scheduled_service_id <> p_departing_service_id
              AND ss2.status IN ${SENDABLE_SERVICE}
              AND ss2.scheduled_date = p_slot_date
              AND COALESCE(reservation_arrival_start(ss2.id), TIME '08:00') = COALESCE(p_slot_window, TIME '08:00')
              AND (NOT v_has_bucket OR reminder_same_service_bucket(
                    v_prop, v_addr1, v_addr2, v_zip, v_tech,
                    ss2.property_id, ss2.service_address_line1, ss2.service_address_line2,
                    ss2.service_address_zip, ss2.technician_id))
            ORDER BY ar2.created_at ASC, ar2.id ASC
            LIMIT 1)
     AND NOT EXISTS (
           SELECT 1
             FROM appointment_reminders ar3
             LEFT JOIN scheduled_services ss3 ON ss3.id = ar3.scheduled_service_id
            WHERE ar3.customer_id = p_customer_id
              AND ar3.appointment_time = p_slot_time
              AND ar3.cancelled = false
              AND ar3.suppressed_by_sibling = false
              AND (ar3.scheduled_service_id IS NULL
                   OR (ar3.scheduled_service_id <> p_departing_service_id
                       AND ss3.status IN ${SENDABLE_SERVICE}
                       AND (NOT v_has_bucket OR reminder_same_service_bucket(
                             v_prop, v_addr1, v_addr2, v_zip, v_tech,
                             ss3.property_id, ss3.service_address_line1, ss3.service_address_line2,
                             ss3.service_address_zip, ss3.technician_id)))));
END;
$$ LANGUAGE plpgsql;
`;

const SYNC_NEW_SQL = `
CREATE OR REPLACE FUNCTION sync_appointment_reminder_on_service_change()
RETURNS trigger AS $$
DECLARE
  new_appt_time timestamptz;
  old_appt_time timestamptz;
  owner_exists boolean;
  became_terminal boolean;
  became_active boolean;
  became_sendable boolean;
  entered_rescheduled boolean;
  time_changed boolean;
  slot_bucket_changed boolean;
  l_new integer;
  l_old integer;
  dep_72h boolean;
  dep_72h_at timestamptz;
  dep_24h boolean;
  dep_24h_at timestamptz;
BEGIN
  became_terminal := NEW.status IN ${TERMINAL_SERVICE}
                     AND OLD.status NOT IN ${TERMINAL_SERVICE};
  became_active   := OLD.status IN ${TERMINAL_SERVICE}
                     AND NEW.status IN ${MOVABLE_SERVICE};
  became_sendable := OLD.status = 'rescheduled'
                     AND NEW.status IN ${SENDABLE_SERVICE};
  entered_rescheduled := OLD.status IN ${SENDABLE_SERVICE}
                         AND NEW.status = 'rescheduled';
  time_changed    := (NEW.scheduled_date IS DISTINCT FROM OLD.scheduled_date)
                     OR (NEW.window_start IS DISTINCT FROM OLD.window_start);
  slot_bucket_changed := NOT reminder_same_service_bucket(
                           OLD.property_id, OLD.service_address_line1, OLD.service_address_line2,
                           OLD.service_address_zip, OLD.technician_id,
                           NEW.property_id, NEW.service_address_line1, NEW.service_address_line2,
                           NEW.service_address_zip, NEW.technician_id);

  old_appt_time := COALESCE((SELECT appointment_time FROM appointment_reminders WHERE scheduled_service_id = OLD.id LIMIT 1),
                    ((OLD.scheduled_date + COALESCE(OLD.window_start, TIME '08:00'))::timestamp AT TIME ZONE 'America/New_York'));

  SELECT ar0.reminder_72h_sent, ar0.reminder_72h_sent_at,
         ar0.reminder_24h_sent, ar0.reminder_24h_sent_at
    INTO dep_72h, dep_72h_at, dep_24h, dep_24h_at
    FROM appointment_reminders ar0
   WHERE ar0.scheduled_service_id = NEW.id
     AND ar0.cancelled = false
     AND ar0.suppressed_by_sibling = false;
  dep_72h := COALESCE(dep_72h, false);
  dep_24h := COALESCE(dep_24h, false);

  IF became_terminal THEN
    PERFORM pg_advisory_xact_lock(reminder_slot_lock_key(NEW.customer_id, old_appt_time));
    UPDATE appointment_reminders
       SET cancelled = true, updated_at = NOW()
     WHERE scheduled_service_id = NEW.id AND cancelled = false;
    PERFORM promote_suppressed_reminder_sibling(
      NEW.customer_id, NEW.id, old_appt_time,
      (old_appt_time AT TIME ZONE 'America/New_York')::date,
      (old_appt_time AT TIME ZONE 'America/New_York')::time,
      dep_72h, dep_72h_at, dep_24h, dep_24h_at,
      OLD.property_id, OLD.service_address_line1, OLD.service_address_line2,
      OLD.service_address_zip, OLD.technician_id, true);
    RETURN NEW;
  END IF;

  IF NEW.status NOT IN ${MOVABLE_SERVICE} THEN
    RETURN NEW;
  END IF;

  IF time_changed OR slot_bucket_changed OR became_active OR became_sendable THEN
    new_appt_time := ((NEW.scheduled_date + COALESCE(reservation_arrival_start(NEW.id), TIME '08:00'))::timestamp
                      AT TIME ZONE 'America/New_York');

    l_new := reminder_slot_lock_key(NEW.customer_id, new_appt_time);
    IF time_changed THEN
      l_old := reminder_slot_lock_key(NEW.customer_id, old_appt_time);
      PERFORM pg_advisory_xact_lock(LEAST(l_new, l_old));
      IF l_new <> l_old THEN
        PERFORM pg_advisory_xact_lock(GREATEST(l_new, l_old));
      END IF;
    ELSE
      PERFORM pg_advisory_xact_lock(l_new);
    END IF;

    owner_exists := EXISTS (
      SELECT 1
        FROM appointment_reminders ar2
        LEFT JOIN scheduled_services ss2 ON ss2.id = ar2.scheduled_service_id
       WHERE ar2.customer_id = NEW.customer_id
         AND ar2.appointment_time = new_appt_time
         AND ar2.cancelled = false
         AND ar2.suppressed_by_sibling = false
         AND (ar2.scheduled_service_id IS NULL
              OR (ar2.scheduled_service_id <> NEW.id
                  AND ss2.status IN ${SENDABLE_SERVICE}
                  AND reminder_same_service_bucket(
                        NEW.property_id, NEW.service_address_line1, NEW.service_address_line2,
                        NEW.service_address_zip, NEW.technician_id,
                        ss2.property_id, ss2.service_address_line1, ss2.service_address_line2,
                        ss2.service_address_zip, ss2.technician_id))));

    UPDATE appointment_reminders
       SET appointment_time = new_appt_time,
           cancelled = false,
           suppressed_by_sibling = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN true
             ELSE owner_exists END,
           windows_preclosed = (windows_preclosed AND NEW.window_start IS NULL),
           confirmation_sent = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN confirmation_sent
             WHEN owner_exists THEN true
             ELSE confirmation_sent END,
           confirmation_sent_at = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN confirmation_sent_at
             WHEN owner_exists THEN COALESCE(confirmation_sent_at, NOW())
             ELSE confirmation_sent_at END,
           reminder_72h_sent = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN true
             WHEN owner_exists THEN true
             WHEN time_changed OR suppressed_by_sibling
               THEN new_appt_time <= NOW() + INTERVAL '72 hours 15 minutes'
             ELSE reminder_72h_sent END,
           reminder_72h_sent_at = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL
               THEN COALESCE(reminder_72h_sent_at, NOW())
             WHEN owner_exists THEN NOW()
             WHEN time_changed OR suppressed_by_sibling THEN
               CASE WHEN new_appt_time <= NOW() + INTERVAL '72 hours 15 minutes' THEN NOW() ELSE NULL END
             ELSE reminder_72h_sent_at END,
           reminder_24h_sent = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN true
             WHEN owner_exists THEN true
             WHEN time_changed OR suppressed_by_sibling THEN new_appt_time <= NOW()
             ELSE reminder_24h_sent END,
           reminder_24h_sent_at = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL
               THEN COALESCE(reminder_24h_sent_at, NOW())
             WHEN owner_exists THEN NOW()
             WHEN time_changed OR suppressed_by_sibling THEN
               CASE WHEN new_appt_time <= NOW() THEN NOW() ELSE NULL END
             ELSE reminder_24h_sent_at END,
           updated_at = NOW()
     WHERE scheduled_service_id = NEW.id;

    IF time_changed OR slot_bucket_changed THEN
      PERFORM promote_suppressed_reminder_sibling(
        NEW.customer_id, NEW.id, old_appt_time,
        (old_appt_time AT TIME ZONE 'America/New_York')::date,
        (old_appt_time AT TIME ZONE 'America/New_York')::time,
        dep_72h, dep_72h_at, dep_24h, dep_24h_at,
        OLD.property_id, OLD.service_address_line1, OLD.service_address_line2,
        OLD.service_address_zip, OLD.technician_id, true);
    END IF;
  END IF;

  IF entered_rescheduled AND NOT time_changed AND NOT slot_bucket_changed THEN
    PERFORM pg_advisory_xact_lock(reminder_slot_lock_key(NEW.customer_id, old_appt_time));
    PERFORM promote_suppressed_reminder_sibling(
      NEW.customer_id, NEW.id, old_appt_time,
      (old_appt_time AT TIME ZONE 'America/New_York')::date,
      (old_appt_time AT TIME ZONE 'America/New_York')::time,
      dep_72h, dep_72h_at, dep_24h, dep_24h_at,
      OLD.property_id, OLD.service_address_line1, OLD.service_address_line2,
      OLD.service_address_zip, OLD.technician_id, true);
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;

const LEGACY_MARKER_NEW_SQL = `
CREATE OR REPLACE FUNCTION mark_legacy_suppressed_reminder_insert()
RETURNS trigger AS $$
BEGIN
  IF NOT NEW.suppressed_by_sibling
     AND NEW.cancelled = false
     AND NEW.confirmation_sent AND NEW.reminder_72h_sent AND NEW.reminder_24h_sent
     AND NEW.reminder_72h_sent_at IS NOT NULL
     AND NEW.reminder_72h_sent_at = NEW.reminder_24h_sent_at
     AND NEW.reminder_72h_sent_at = NEW.confirmation_sent_at
     AND EXISTS (
           SELECT 1
             FROM appointment_reminders sib
             LEFT JOIN scheduled_services ss_sib ON ss_sib.id = sib.scheduled_service_id
             LEFT JOIN scheduled_services ss_new ON ss_new.id = NEW.scheduled_service_id
            WHERE sib.customer_id = NEW.customer_id
              AND sib.appointment_time = NEW.appointment_time
              AND sib.cancelled = false
              AND sib.id IS DISTINCT FROM NEW.id
              AND (ss_new.id IS NULL OR ss_sib.id IS NULL OR reminder_same_service_bucket(
                    ss_new.property_id, ss_new.service_address_line1, ss_new.service_address_line2,
                    ss_new.service_address_zip, ss_new.technician_id,
                    ss_sib.property_id, ss_sib.service_address_line1, ss_sib.service_address_line2,
                    ss_sib.service_address_zip, ss_sib.technician_id))) THEN
    NEW.suppressed_by_sibling := true;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;

// Pre-migration bodies (20260720000000 + 20260906000020 patches) restored by down().
const PROMOTE_PREV_SQL = `
CREATE OR REPLACE FUNCTION promote_suppressed_reminder_sibling(
  p_customer_id uuid, p_departing_service_id uuid, p_slot_time timestamptz,
  p_slot_date date, p_slot_window time,
  p_owner_72h_sent boolean DEFAULT false, p_owner_72h_sent_at timestamptz DEFAULT NULL,
  p_owner_24h_sent boolean DEFAULT false, p_owner_24h_sent_at timestamptz DEFAULT NULL
) RETURNS void AS $$
BEGIN
  UPDATE appointment_reminders arp
     SET suppressed_by_sibling = false,
         reminder_72h_sent = p_owner_72h_sent
                             OR (arp.appointment_time <= NOW() + INTERVAL '24 hours 15 minutes'),
         reminder_72h_sent_at = CASE
           WHEN p_owner_72h_sent THEN COALESCE(p_owner_72h_sent_at, NOW())
           WHEN arp.appointment_time <= NOW() + INTERVAL '24 hours 15 minutes' THEN NOW()
           ELSE NULL END,
         reminder_24h_sent = p_owner_24h_sent OR (arp.appointment_time <= NOW()),
         reminder_24h_sent_at = CASE
           WHEN p_owner_24h_sent THEN COALESCE(p_owner_24h_sent_at, NOW())
           WHEN arp.appointment_time <= NOW() THEN NOW()
           ELSE NULL END,
         updated_at = NOW()
   WHERE arp.id = (
           SELECT ar2.id
             FROM appointment_reminders ar2
             JOIN scheduled_services ss2 ON ss2.id = ar2.scheduled_service_id
            WHERE ar2.customer_id = p_customer_id
              AND ar2.appointment_time = p_slot_time
              AND ar2.cancelled = false
              AND ar2.suppressed_by_sibling = true
              AND ar2.windows_preclosed = false
              AND ar2.scheduled_service_id <> p_departing_service_id
              AND ss2.status IN ${SENDABLE_SERVICE}
              AND ss2.scheduled_date = p_slot_date
              AND COALESCE(reservation_arrival_start(ss2.id), TIME '08:00') = COALESCE(p_slot_window, TIME '08:00')
            ORDER BY ar2.created_at ASC, ar2.id ASC
            LIMIT 1)
     AND NOT EXISTS (
           SELECT 1
             FROM appointment_reminders ar3
             LEFT JOIN scheduled_services ss3 ON ss3.id = ar3.scheduled_service_id
            WHERE ar3.customer_id = p_customer_id
              AND ar3.appointment_time = p_slot_time
              AND ar3.cancelled = false
              AND ar3.suppressed_by_sibling = false
              AND (ar3.scheduled_service_id IS NULL
                   OR (ar3.scheduled_service_id <> p_departing_service_id
                       AND ss3.status IN ${SENDABLE_SERVICE})));
END;
$$ LANGUAGE plpgsql;
`;

const SYNC_PREV_SQL = `
CREATE OR REPLACE FUNCTION sync_appointment_reminder_on_service_change()
RETURNS trigger AS $$
DECLARE
  new_appt_time timestamptz;
  old_appt_time timestamptz;
  owner_exists boolean;
  became_terminal boolean;
  became_active boolean;
  became_sendable boolean;
  entered_rescheduled boolean;
  time_changed boolean;
  l_new integer;
  l_old integer;
  dep_72h boolean;
  dep_72h_at timestamptz;
  dep_24h boolean;
  dep_24h_at timestamptz;
BEGIN
  became_terminal := NEW.status IN ${TERMINAL_SERVICE}
                     AND OLD.status NOT IN ${TERMINAL_SERVICE};
  became_active   := OLD.status IN ${TERMINAL_SERVICE}
                     AND NEW.status IN ${MOVABLE_SERVICE};
  became_sendable := OLD.status = 'rescheduled'
                     AND NEW.status IN ${SENDABLE_SERVICE};
  entered_rescheduled := OLD.status IN ${SENDABLE_SERVICE}
                         AND NEW.status = 'rescheduled';
  time_changed    := (NEW.scheduled_date IS DISTINCT FROM OLD.scheduled_date)
                     OR (NEW.window_start IS DISTINCT FROM OLD.window_start);

  old_appt_time := COALESCE((SELECT appointment_time FROM appointment_reminders WHERE scheduled_service_id = OLD.id LIMIT 1),
                    ((OLD.scheduled_date + COALESCE(OLD.window_start, TIME '08:00'))::timestamp AT TIME ZONE 'America/New_York'));

  SELECT ar0.reminder_72h_sent, ar0.reminder_72h_sent_at,
         ar0.reminder_24h_sent, ar0.reminder_24h_sent_at
    INTO dep_72h, dep_72h_at, dep_24h, dep_24h_at
    FROM appointment_reminders ar0
   WHERE ar0.scheduled_service_id = NEW.id
     AND ar0.cancelled = false
     AND ar0.suppressed_by_sibling = false;
  dep_72h := COALESCE(dep_72h, false);
  dep_24h := COALESCE(dep_24h, false);

  IF became_terminal THEN
    PERFORM pg_advisory_xact_lock(reminder_slot_lock_key(NEW.customer_id, old_appt_time));
    UPDATE appointment_reminders
       SET cancelled = true, updated_at = NOW()
     WHERE scheduled_service_id = NEW.id AND cancelled = false;
    PERFORM promote_suppressed_reminder_sibling(NEW.customer_id, NEW.id, old_appt_time,
                                                (old_appt_time AT TIME ZONE 'America/New_York')::date, (old_appt_time AT TIME ZONE 'America/New_York')::time,
                                                dep_72h, dep_72h_at, dep_24h, dep_24h_at);
    RETURN NEW;
  END IF;

  IF NEW.status NOT IN ${MOVABLE_SERVICE} THEN
    RETURN NEW;
  END IF;

  IF time_changed OR became_active OR became_sendable THEN
    new_appt_time := ((NEW.scheduled_date + COALESCE(reservation_arrival_start(NEW.id), TIME '08:00'))::timestamp
                      AT TIME ZONE 'America/New_York');

    l_new := reminder_slot_lock_key(NEW.customer_id, new_appt_time);
    IF time_changed THEN
      l_old := reminder_slot_lock_key(NEW.customer_id, old_appt_time);
      PERFORM pg_advisory_xact_lock(LEAST(l_new, l_old));
      IF l_new <> l_old THEN
        PERFORM pg_advisory_xact_lock(GREATEST(l_new, l_old));
      END IF;
    ELSE
      PERFORM pg_advisory_xact_lock(l_new);
    END IF;

    owner_exists := EXISTS (
      SELECT 1
        FROM appointment_reminders ar2
        LEFT JOIN scheduled_services ss2 ON ss2.id = ar2.scheduled_service_id
       WHERE ar2.customer_id = NEW.customer_id
         AND ar2.appointment_time = new_appt_time
         AND ar2.cancelled = false
         AND ar2.suppressed_by_sibling = false
         AND (ar2.scheduled_service_id IS NULL
              OR (ar2.scheduled_service_id <> NEW.id
                  AND ss2.status IN ${SENDABLE_SERVICE})));

    UPDATE appointment_reminders
       SET appointment_time = new_appt_time,
           cancelled = false,
           suppressed_by_sibling = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN true
             ELSE owner_exists END,
           windows_preclosed = (windows_preclosed AND NEW.window_start IS NULL),
           confirmation_sent = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN confirmation_sent
             WHEN owner_exists THEN true
             ELSE confirmation_sent END,
           confirmation_sent_at = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN confirmation_sent_at
             WHEN owner_exists THEN COALESCE(confirmation_sent_at, NOW())
             ELSE confirmation_sent_at END,
           reminder_72h_sent = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN true
             WHEN owner_exists THEN true
             WHEN time_changed OR suppressed_by_sibling
               THEN new_appt_time <= NOW() + INTERVAL '72 hours 15 minutes'
             ELSE reminder_72h_sent END,
           reminder_72h_sent_at = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL
               THEN COALESCE(reminder_72h_sent_at, NOW())
             WHEN owner_exists THEN NOW()
             WHEN time_changed OR suppressed_by_sibling THEN
               CASE WHEN new_appt_time <= NOW() + INTERVAL '72 hours 15 minutes' THEN NOW() ELSE NULL END
             ELSE reminder_72h_sent_at END,
           reminder_24h_sent = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL THEN true
             WHEN owner_exists THEN true
             WHEN time_changed OR suppressed_by_sibling THEN new_appt_time <= NOW()
             ELSE reminder_24h_sent END,
           reminder_24h_sent_at = CASE
             WHEN windows_preclosed AND NEW.window_start IS NULL
               THEN COALESCE(reminder_24h_sent_at, NOW())
             WHEN owner_exists THEN NOW()
             WHEN time_changed OR suppressed_by_sibling THEN
               CASE WHEN new_appt_time <= NOW() THEN NOW() ELSE NULL END
             ELSE reminder_24h_sent_at END,
           updated_at = NOW()
     WHERE scheduled_service_id = NEW.id;

    IF time_changed THEN
      PERFORM promote_suppressed_reminder_sibling(NEW.customer_id, NEW.id, old_appt_time,
                                                  (old_appt_time AT TIME ZONE 'America/New_York')::date, (old_appt_time AT TIME ZONE 'America/New_York')::time,
                                                  dep_72h, dep_72h_at, dep_24h, dep_24h_at);
    END IF;
  END IF;

  IF entered_rescheduled AND NOT time_changed THEN
    PERFORM pg_advisory_xact_lock(reminder_slot_lock_key(NEW.customer_id, old_appt_time));
    PERFORM promote_suppressed_reminder_sibling(NEW.customer_id, NEW.id, old_appt_time,
                                                (old_appt_time AT TIME ZONE 'America/New_York')::date, (old_appt_time AT TIME ZONE 'America/New_York')::time,
                                                dep_72h, dep_72h_at, dep_24h, dep_24h_at);
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;

const LEGACY_MARKER_PREV_SQL = `
CREATE OR REPLACE FUNCTION mark_legacy_suppressed_reminder_insert()
RETURNS trigger AS $$
BEGIN
  IF NOT NEW.suppressed_by_sibling
     AND NEW.cancelled = false
     AND NEW.confirmation_sent AND NEW.reminder_72h_sent AND NEW.reminder_24h_sent
     AND NEW.reminder_72h_sent_at IS NOT NULL
     AND NEW.reminder_72h_sent_at = NEW.reminder_24h_sent_at
     AND NEW.reminder_72h_sent_at = NEW.confirmation_sent_at
     AND EXISTS (
           SELECT 1 FROM appointment_reminders sib
            WHERE sib.customer_id = NEW.customer_id
              AND sib.appointment_time = NEW.appointment_time
              AND sib.cancelled = false
              AND sib.id IS DISTINCT FROM NEW.id) THEN
    NEW.suppressed_by_sibling := true;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;

exports.up = async function up(knex) {
  const hasServices = await knex.schema.hasTable('scheduled_services');
  const hasReminders = await knex.schema.hasTable('appointment_reminders');
  if (!hasServices || !hasReminders) return;

  await knex.raw(BUCKET_FN_SQL);
  await knex.raw('DROP FUNCTION IF EXISTS promote_suppressed_reminder_sibling(uuid, uuid, timestamptz, date, time, boolean, timestamptz, boolean, timestamptz)');
  await knex.raw('DROP FUNCTION IF EXISTS promote_suppressed_reminder_sibling(uuid, uuid, timestamptz, date, time, boolean, timestamptz, boolean, timestamptz, uuid, text, text, text, uuid, boolean)');
  await knex.raw(PROMOTE_NEW_SQL);
  await knex.raw(SYNC_NEW_SQL);
  await knex.raw(LEGACY_MARKER_NEW_SQL);

  await knex.raw('DROP TRIGGER IF EXISTS scheduled_services_sync_reminder ON scheduled_services');
  await knex.raw(`
    CREATE TRIGGER scheduled_services_sync_reminder
    AFTER UPDATE OF scheduled_date, window_start, status, technician_id, property_id,
                    service_address_line1, service_address_line2, service_address_zip
    ON scheduled_services
    FOR EACH ROW EXECUTE FUNCTION sync_appointment_reminder_on_service_change()
  `);

  // One-time heal: promote any future suppressed row whose (customer, slot,
  // property/address, technician) bucket currently lacks a sendable owner
  // (e.g., multi-property landlord visits previously over-suppressed).
  await knex.raw(`
    UPDATE appointment_reminders p
       SET suppressed_by_sibling = false,
           reminder_72h_sent = (p.appointment_time <= NOW() + INTERVAL '24 hours 15 minutes'),
           reminder_72h_sent_at = CASE
             WHEN p.appointment_time <= NOW() + INTERVAL '24 hours 15 minutes' THEN NOW()
             ELSE NULL END,
           reminder_24h_sent = (p.appointment_time <= NOW()),
           reminder_24h_sent_at = CASE WHEN p.appointment_time <= NOW() THEN NOW() ELSE NULL END,
           updated_at = NOW()
      FROM scheduled_services ssp
     WHERE ssp.id = p.scheduled_service_id
       AND p.cancelled = false
       AND p.suppressed_by_sibling = true
       AND p.windows_preclosed = false
       AND ssp.status IN ${SENDABLE_SERVICE}
       AND ssp.scheduled_date >= (NOW() AT TIME ZONE 'America/New_York')::date
       AND p.appointment_time = ((ssp.scheduled_date + COALESCE(reservation_arrival_start(ssp.id), TIME '08:00'))::timestamp
                                 AT TIME ZONE 'America/New_York')
       AND NOT EXISTS (
             SELECT 1
               FROM appointment_reminders own
               LEFT JOIN scheduled_services sso ON sso.id = own.scheduled_service_id
              WHERE own.customer_id = p.customer_id
                AND own.appointment_time = p.appointment_time
                AND own.cancelled = false
                AND own.suppressed_by_sibling = false
                AND (own.scheduled_service_id IS NULL
                     OR (sso.status IN ${SENDABLE_SERVICE}
                         AND reminder_same_service_bucket(
                               ssp.property_id, ssp.service_address_line1, ssp.service_address_line2,
                               ssp.service_address_zip, ssp.technician_id,
                               sso.property_id, sso.service_address_line1, sso.service_address_line2,
                               sso.service_address_zip, sso.technician_id))))
       AND p.id = (
             SELECT p2.id
               FROM appointment_reminders p2
               JOIN scheduled_services ss2 ON ss2.id = p2.scheduled_service_id
              WHERE p2.customer_id = p.customer_id
                AND p2.appointment_time = p.appointment_time
                AND p2.cancelled = false
                AND p2.suppressed_by_sibling = true
                AND p2.windows_preclosed = false
                AND ss2.status IN ${SENDABLE_SERVICE}
                AND reminder_same_service_bucket(
                      ssp.property_id, ssp.service_address_line1, ssp.service_address_line2,
                      ssp.service_address_zip, ssp.technician_id,
                      ss2.property_id, ss2.service_address_line1, ss2.service_address_line2,
                      ss2.service_address_zip, ss2.technician_id)
              ORDER BY p2.created_at ASC, p2.id ASC
              LIMIT 1)
  `);
};

exports.down = async function down(knex) {
  const hasServices = await knex.schema.hasTable('scheduled_services');
  const hasReminders = await knex.schema.hasTable('appointment_reminders');
  if (!hasServices || !hasReminders) return;

  await knex.raw('DROP TRIGGER IF EXISTS scheduled_services_sync_reminder ON scheduled_services');
  await knex.raw('DROP FUNCTION IF EXISTS promote_suppressed_reminder_sibling(uuid, uuid, timestamptz, date, time, boolean, timestamptz, boolean, timestamptz, uuid, text, text, text, uuid, boolean)');
  await knex.raw(PROMOTE_PREV_SQL);
  await knex.raw(SYNC_PREV_SQL);
  await knex.raw(LEGACY_MARKER_PREV_SQL);
  await knex.raw(`
    CREATE TRIGGER scheduled_services_sync_reminder
    AFTER UPDATE OF scheduled_date, window_start, status ON scheduled_services
    FOR EACH ROW EXECUTE FUNCTION sync_appointment_reminder_on_service_change()
  `);
  await knex.raw('DROP FUNCTION IF EXISTS reminder_same_service_bucket(uuid, text, text, text, uuid, uuid, text, text, text, uuid)');
};
