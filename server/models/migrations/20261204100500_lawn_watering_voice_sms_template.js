/**
 * SMS template for the natural tech-voice lawn watering text
 * (services/service-report/lawn-watering-sms.js, GATE_LAWN_WATERING_TEXT_VOICE).
 *
 * Owner 2026-12-04: warm deterministic tech-voice opening + condition-only
 * "people and pets" keep-off line first. Body is `{watering_lines}` so the
 * rendered voice text is not prefixed with "Lawn watering:", while remaining
 * admin-editable with `is_active` as the template kill switch. A missing or
 * inactive row falls back to lawn_watering_instruction_short -> full.
 * Idempotent insert-if-missing; down() is a documented no-op so rolling back
 * never deletes an admin-edited or pre-existing template row.
 */

const TEMPLATE = {
  template_key: 'lawn_watering_instruction_voice',
  name: 'Lawn Visit - Watering Instruction (tech voice)',
  category: 'service',
  body: '{watering_lines}',
  variables: ['watering_lines'],
  sort_order: 34,
};

exports.TEMPLATE = TEMPLATE;

exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;

  const existing = await knex('sms_templates')
    .where({ template_key: TEMPLATE.template_key })
    .first();
  if (existing) return;

  await knex('sms_templates').insert({
    template_key: TEMPLATE.template_key,
    name: TEMPLATE.name,
    category: TEMPLATE.category,
    body: TEMPLATE.body,
    variables: JSON.stringify(TEMPLATE.variables),
    sort_order: TEMPLATE.sort_order,
    is_active: true,
  });
};

exports.down = async function () {
  // Intentional no-op: up() preserves any existing/admin-edited template row, so
  // rollback must not destructively delete operator-owned template settings.
};
