/**
 * membership.renewal_reminder: monthly_rate becomes OPTIONAL.
 *
 * An annual prepay year-end notice says "12 months prepaid" and shows no
 * monthly rate (owner 2026-10-29, #6991), so sendMembershipRenewalReminder
 * sends monthly_rate blank. The details renderer drops a blank row, but
 * requiredPayloadMissing refuses the whole email while the variable is
 * REQUIRED: the first notice due after #6991 (2026-12-21) was refused.
 * Same change as 20260807220000 made for membership.started.
 *
 * billing_cadence stays required: every lane sends a non-empty label.
 *
 * Read-modify-write on the live arrays (admin contract edits to OTHER
 * variables are preserved); down() moves the variable back.
 */

const TEMPLATE_KEY = 'membership.renewal_reminder';
const VARIABLE = 'monthly_rate';

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function moveVariable(knex, { toOptional }) {
  if (!await knex.schema.hasTable('email_templates')) return;
  // forUpdate: an admin contract edit landing mid-migration waits for this
  // transaction instead of being overwritten with stale arrays.
  const template = await knex('email_templates').where({ template_key: TEMPLATE_KEY }).forUpdate().first();
  if (!template) return;
  const required = asArray(template.required_variables).filter((key) => key !== VARIABLE);
  const optional = asArray(template.optional_variables).filter((key) => key !== VARIABLE);
  (toOptional ? optional : required).push(VARIABLE);
  await knex('email_templates').where({ id: template.id }).update({
    required_variables: JSON.stringify(required),
    optional_variables: JSON.stringify(optional),
    updated_at: new Date(),
  });
}

exports.up = async function up(knex) {
  await moveVariable(knex, { toOptional: true });
};

exports.down = async function down(knex) {
  await moveVariable(knex, { toOptional: false });
};
