'use strict';

/**
 * Explicit third-party contract recipient metadata & signing-authority attestation
 * (PR 2 of Contracts mobile redesign — owner 2026-12-19 "do what you rec" -> email first,
 * Fable 5.2 + Astra 6.3 advised).
 *
 * Separates customer-addressed contracts from explicitly designated third-party
 * recipients (property manager, landlord, spouse, authorized agent) so contact
 * fan-outs, delivery fallbacks, automated reminders, closeout emails, and public
 * signing authority checks never mix the two audiences.
 */
exports.up = async function up(knex) {
  const hasRecipientType = await knex.schema.hasColumn('customer_contracts', 'recipient_type');
  const hasRecipientRole = await knex.schema.hasColumn('customer_contracts', 'recipient_role');
  const hasAttested = await knex.schema.hasColumn('customer_contracts', 'signing_authority_attested');
  const hasAttestedAt = await knex.schema.hasColumn('customer_contracts', 'signing_authority_attested_at');

  if (!hasRecipientType || !hasRecipientRole || !hasAttested || !hasAttestedAt) {
    await knex.schema.alterTable('customer_contracts', (t) => {
      if (!hasRecipientType) {
        t.string('recipient_type', 24).notNullable().defaultTo('customer');
      }
      if (!hasRecipientRole) {
        t.string('recipient_role', 40).nullable();
      }
      if (!hasAttested) {
        t.boolean('signing_authority_attested').notNullable().defaultTo(false);
      }
      if (!hasAttestedAt) {
        t.timestamp('signing_authority_attested_at', { useTz: true }).nullable();
      }
    });
  }

  await knex.raw(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_customer_contracts_recipient_type'
          AND conrelid = 'customer_contracts'::regclass
      ) THEN
        ALTER TABLE customer_contracts
          ADD CONSTRAINT chk_customer_contracts_recipient_type
          CHECK (recipient_type IN ('customer', 'third_party', 'legacy_unverified'));
      END IF;
    END $$;
  `);

  // Quarantine any still-open legacy document requests whose stored
  // recipient_email differs from the customer's email on file so they cannot
  // silently inherit customer SMS, automated reminders, or unattested signing.
  // Historical terminal rows (signed/cancelled/voided) stay untouched.
  await knex.raw(`
    UPDATE customer_contracts cc
    SET recipient_type = 'legacy_unverified'
    FROM customers c
    WHERE cc.customer_id = c.id
      AND cc.contract_type = 'document_template'
      AND cc.status IN ('draft', 'sent', 'viewed', 'expired')
      AND cc.recipient_type = 'customer'
      AND cc.recipient_email IS NOT NULL
      AND BTRIM(cc.recipient_email) <> ''
      AND LOWER(BTRIM(cc.recipient_email)) <> LOWER(BTRIM(COALESCE(c.email, '')))
  `);
};

exports.down = async function down(knex) {
  const hasRecipientType = await knex.schema.hasColumn('customer_contracts', 'recipient_type');
  if (hasRecipientType) {
    const nonCustomer = await knex('customer_contracts')
      .whereNot('recipient_type', 'customer')
      .first('id');
    if (nonCustomer) {
      throw new Error(
        'Refusing rollback of 20261219183000_contract_third_party_recipients: non-customer recipient_type rows exist and dropping these columns would destroy third-party classification and signing-authority evidence.',
      );
    }
  }

  await knex.raw(`
    ALTER TABLE customer_contracts
      DROP CONSTRAINT IF EXISTS chk_customer_contracts_recipient_type
  `);

  const hasRecipientRole = await knex.schema.hasColumn('customer_contracts', 'recipient_role');
  const hasAttested = await knex.schema.hasColumn('customer_contracts', 'signing_authority_attested');
  const hasAttestedAt = await knex.schema.hasColumn('customer_contracts', 'signing_authority_attested_at');

  if (hasAttestedAt || hasAttested || hasRecipientRole || hasRecipientType) {
    await knex.schema.alterTable('customer_contracts', (t) => {
      if (hasAttestedAt) t.dropColumn('signing_authority_attested_at');
      if (hasAttested) t.dropColumn('signing_authority_attested');
      if (hasRecipientRole) t.dropColumn('recipient_role');
      if (hasRecipientType) t.dropColumn('recipient_type');
    });
  }
};
