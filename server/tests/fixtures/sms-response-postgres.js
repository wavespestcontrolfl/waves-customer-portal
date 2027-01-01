// Minimal synthetic SMS schema shared by private PostgreSQL regression suites.
// Call inside the suite transaction; all objects are rolled back at teardown.
async function createSmsResponseTables(trx) {
  await trx.raw(`
      CREATE TABLE customers (
        id uuid PRIMARY KEY, phone varchar(32), first_name text, last_name text,
        pipeline_stage varchar(50), deleted_at timestamptz
      );
      CREATE TABLE leads (
        id uuid PRIMARY KEY, customer_id uuid, status varchar(40),
        converted_at timestamptz, deleted_at timestamptz
      );
      CREATE TABLE conversations (id uuid PRIMARY KEY, customer_id uuid, channel varchar(20), contact_phone varchar(32), our_endpoint_id varchar(100));
      CREATE TABLE messages (
        id uuid PRIMARY KEY, conversation_id uuid NOT NULL, channel varchar(20), direction varchar(12),
        body text, media jsonb DEFAULT '[]', metadata jsonb DEFAULT '{}', message_type varchar(64),
        delivery_status varchar(20), twilio_sid varchar(64), is_read boolean, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE sms_log (
        id uuid PRIMARY KEY, customer_id uuid, direction varchar(12), from_phone varchar(32), to_phone varchar(32),
        message_body text, metadata jsonb, message_type varchar(64), status varchar(20), twilio_sid varchar(64), created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE call_log (
        id uuid PRIMARY KEY, customer_id uuid, direction varchar(12), from_phone varchar(32), to_phone varchar(32),
        status varchar(20), answered_by varchar(20), duration_seconds integer, source varchar(40),
        v2_extraction_status varchar(20), ai_extraction_enriched jsonb, metadata jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE scheduled_services (
        id uuid PRIMARY KEY, customer_id uuid, created_at timestamptz NOT NULL DEFAULT now(),
        recurring_parent_id uuid, source_action varchar(60), source varchar(60),
        service_type text, status varchar(30)
      );
      CREATE TABLE invoices (id uuid PRIMARY KEY, customer_id uuid, payment_recorded_at timestamptz, payment_recorded_by text);
      CREATE TABLE reschedule_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid, scheduled_service_id uuid, original_date date, new_date date, initiated_by text, reason_code text, created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE blocked_numbers (id uuid PRIMARY KEY, number varchar(32), block_type varchar(20) NOT NULL DEFAULT 'hard_block');
      CREATE TABLE message_drafts (id uuid PRIMARY KEY, sms_log_id uuid, customer_id uuid, flags jsonb, intent text, sent_at timestamptz);
      CREATE TABLE messaging_audit_log (
        id uuid PRIMARY KEY, provider_message_id varchar(64), channel varchar(16), metadata jsonb, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE inbound_sms_optout_receipts (
        message_sid text PRIMARY KEY, phone text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX messaging_audit_provider_message_id_idx ON messaging_audit_log (provider_message_id)
        WHERE provider_message_id IS NOT NULL;
  `);
}

module.exports = { createSmsResponseTables };
