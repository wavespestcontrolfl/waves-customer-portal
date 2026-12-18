'use strict';

// Contact full access (GATE_CONTACT_FULL_ACCESS, dark): extends the existing
// slot-phone prune trigger (20261105060000_prune_login_attested_phone_keys_trigger.js)
// so that whenever ANY writer modifies service_contact*_phone on customers,
// BOTH service_preferences.login_attested_phone_keys AND
// service_preferences.contact_access_grants are pruned down to the phones that
// still occupy a contact slot. Removing a phone drops its full-access grant at
// the database boundary so a later re-add (call pipeline, admin edit, merge)
// can never inherit a stale full-access grant.
const FN = 'customers_prune_login_attested_phone_keys';
const TRG = 'trg_customers_prune_login_attested_phone_keys';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('customers'))) return;
  for (const col of ['service_preferences', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone']) {
    if (!(await knex.schema.hasColumn('customers', col))) return;
  }
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger AS $fn$
    DECLARE
      kept_keys jsonb;
      kept_admin_keys jsonb;
      kept_grants jsonb;
    BEGIN
      IF NEW.service_preferences IS NULL
         OR jsonb_typeof(NEW.service_preferences) <> 'object' THEN
        RETURN NEW;
      END IF;

      IF jsonb_typeof(NEW.service_preferences -> 'login_attested_phone_keys') = 'array' THEN
        SELECT COALESCE(jsonb_agg(k.key), '[]'::jsonb) INTO kept_keys
          FROM jsonb_array_elements_text(NEW.service_preferences -> 'login_attested_phone_keys') AS k(key)
         WHERE k.key <> ''
           AND k.key IN (
             right(regexp_replace(COALESCE(NEW.service_contact_phone, ''), '\\D', '', 'g'), 10),
             right(regexp_replace(COALESCE(NEW.service_contact2_phone, ''), '\\D', '', 'g'), 10),
             right(regexp_replace(COALESCE(NEW.service_contact3_phone, ''), '\\D', '', 'g'), 10)
           );
        IF kept_keys IS DISTINCT FROM (NEW.service_preferences -> 'login_attested_phone_keys') THEN
          NEW.service_preferences := jsonb_set(NEW.service_preferences, '{login_attested_phone_keys}', kept_keys);
        END IF;
      END IF;

      IF jsonb_typeof(NEW.service_preferences -> 'admin_verified_login_phone_keys') = 'array' THEN
        SELECT COALESCE(jsonb_agg(k.key), '[]'::jsonb) INTO kept_admin_keys
          FROM jsonb_array_elements_text(NEW.service_preferences -> 'admin_verified_login_phone_keys') AS k(key)
         WHERE k.key <> ''
           AND k.key IN (
             right(regexp_replace(COALESCE(NEW.service_contact_phone, ''), '\\D', '', 'g'), 10),
             right(regexp_replace(COALESCE(NEW.service_contact2_phone, ''), '\\D', '', 'g'), 10),
             right(regexp_replace(COALESCE(NEW.service_contact3_phone, ''), '\\D', '', 'g'), 10)
           );
        IF kept_admin_keys IS DISTINCT FROM (NEW.service_preferences -> 'admin_verified_login_phone_keys') THEN
          NEW.service_preferences := jsonb_set(NEW.service_preferences, '{admin_verified_login_phone_keys}', kept_admin_keys);
        END IF;
      END IF;

      IF jsonb_typeof(NEW.service_preferences -> 'contact_access_grants') = 'object' THEN
        SELECT COALESCE(jsonb_object_agg(g.key, g.value), '{}'::jsonb) INTO kept_grants
          FROM jsonb_each(NEW.service_preferences -> 'contact_access_grants') AS g(key, value)
         WHERE g.key <> ''
           AND g.key IN (
             right(regexp_replace(COALESCE(NEW.service_contact_phone, ''), '\\D', '', 'g'), 10),
             right(regexp_replace(COALESCE(NEW.service_contact2_phone, ''), '\\D', '', 'g'), 10),
             right(regexp_replace(COALESCE(NEW.service_contact3_phone, ''), '\\D', '', 'g'), 10)
           );
        IF kept_grants IS DISTINCT FROM (NEW.service_preferences -> 'contact_access_grants') THEN
          NEW.service_preferences := jsonb_set(NEW.service_preferences, '{contact_access_grants}', kept_grants);
        END IF;
      END IF;

      RETURN NEW;
    END
    $fn$ LANGUAGE plpgsql
  `);
  await knex.raw(`DROP TRIGGER IF EXISTS ${TRG} ON customers`);
  await knex.raw(`
    CREATE TRIGGER ${TRG}
    BEFORE UPDATE OF service_contact_phone, service_contact2_phone, service_contact3_phone ON customers
    FOR EACH ROW
    WHEN (
      OLD.service_contact_phone IS DISTINCT FROM NEW.service_contact_phone
      OR OLD.service_contact2_phone IS DISTINCT FROM NEW.service_contact2_phone
      OR OLD.service_contact3_phone IS DISTINCT FROM NEW.service_contact3_phone
    )
    EXECUTE FUNCTION ${FN}()
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('customers'))) return;
  for (const col of ['service_preferences', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone']) {
    if (!(await knex.schema.hasColumn('customers', col))) return;
  }
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger AS $fn$
    DECLARE
      kept jsonb;
    BEGIN
      IF NEW.service_preferences IS NULL
         OR jsonb_typeof(NEW.service_preferences) <> 'object'
         OR jsonb_typeof(NEW.service_preferences -> 'login_attested_phone_keys') IS DISTINCT FROM 'array' THEN
        RETURN NEW;
      END IF;
      SELECT COALESCE(jsonb_agg(k.key), '[]'::jsonb) INTO kept
        FROM jsonb_array_elements_text(NEW.service_preferences -> 'login_attested_phone_keys') AS k(key)
       WHERE k.key <> ''
         AND k.key IN (
           right(regexp_replace(COALESCE(NEW.service_contact_phone, ''), '\\D', '', 'g'), 10),
           right(regexp_replace(COALESCE(NEW.service_contact2_phone, ''), '\\D', '', 'g'), 10),
           right(regexp_replace(COALESCE(NEW.service_contact3_phone, ''), '\\D', '', 'g'), 10)
         );
      IF kept IS DISTINCT FROM (NEW.service_preferences -> 'login_attested_phone_keys') THEN
        NEW.service_preferences := jsonb_set(NEW.service_preferences, '{login_attested_phone_keys}', kept);
      END IF;
      RETURN NEW;
    END
    $fn$ LANGUAGE plpgsql
  `);
};
