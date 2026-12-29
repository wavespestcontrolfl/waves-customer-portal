'use strict';

/**
 * prep.powderpost_beetle_heat: the customer prep sheet for powderpost beetle HEAT, seeded as a DRAFT for the owner to
 * approve (owner 2026-12-28).
 *
 * Draft here is the state POST /api/admin/email-templates gives a new template: template status 'draft', version 1 'draft',
 * no active version. The send guard refuses a template that is not active, and the /prep page and the staff sender need an
 * active version. No automation is seeded and no sender names this key: publishing the text does not start sending it.
 *
 * Same block structure and the same copy rules as prep.bed_bug_heat (20261102190000): no "safe", no fixed re-entry window,
 * no fumigation, no "per visit", no guarantee, and the technician handles smoke detectors. Row settings (purpose, stream,
 * variables) are copied from the prep.bed_bug row so both render the same way.
 *
 * Insert-only: an existing row is left alone. down() removes the row only while it is exactly as seeded. Once the office has
 * edited, published or wired it, down() leaves it.
 */

const MIGRATION_ID = '20261228235700_prep_beetle_heat_draft';
const TEMPLATE_KEY = 'prep.powderpost_beetle_heat';
const SOURCE_KEY = 'prep.bed_bug';

const p = (content) => ({ type: 'paragraph', content });
const h = (content) => ({ type: 'heading', content });
const callout = (content) => ({ type: 'callout', content });
const list = (items) => ({ type: 'list', items });

const TEMPLATE = {
  name: 'Powderpost Beetle Heat Prep Guide',
  description: 'Prep sheet before a powderpost beetle heat treatment. Draft: waiting for the owner to approve the wording. Not for furniture sent to an outside chamber, or for Bora-Care.',
  subject: 'Your powderpost beetle heat treatment: how to get ready',
  preview: 'Heat treatment needs careful prep. Here is what to do, in order.',
  blocks: [
    p('Hi {{first_name}}, your powderpost beetle heat treatment is booked. We slowly heat the room until the inside of the infested wood reaches the target temperature. Please finish everything below at least 24 hours before we arrive.'),
    {
      type: 'details',
      rows: [
        { label: 'Service', value: '{{project_type}}' },
        { label: 'Service date', value: '{{service_date}}' },
        { label: 'Property', value: '{{property_address}}' },
      ],
    },
    h('Take these out of the room'),
    list([
      'Flammable items: alcohol, lighters and aerosol sprays.',
      'Candles, wax items and crayons.',
      'Medications and cosmetics.',
      'Food and drinks.',
      'Houseplants.',
      'Paintings, artwork, and wooden or stringed instruments.',
      'Vinyl records and cassette tapes.',
      'Batteries and battery-operated devices.',
      'Anything else that could melt, warp or crack.',
    ]),
    h('Get the room ready'),
    list([
      'Clear everything off and away from the infested trim, shelves, built-ins or floor. We need to reach the bare face of that wood.',
      'Empty built-in drawers and cabinets, and leave them open.',
      'Pick up rugs and floor mats.',
      'Move furniture about 18 inches away from the walls.',
      'Unplug electronics.',
      'Do not vacuum, paint, seal or fill the holes before we arrive. The powder and holes show us where to work.',
    ]),
    callout('Leave your smoke detectors alone. Your technician handles them.'),
    h('Tell us before the visit about'),
    list([
      'Fire sprinklers anywhere in or near the room.',
      'Glued-down, engineered, vinyl or recently refinished floors.',
      'Antique, veneered or painted wood.',
      'Anything in the room you cannot move.',
    ]),
    h('People and pets'),
    list([
      'Everyone, pets and fish tanks included, needs to be out for the whole treatment.',
      'Plan for a full day, about 10 hours. Some jobs need a second day, and we will tell you if yours does.',
      'Do not go back in until your technician says you can.',
    ]),
    h('After the treatment'),
    list([
      'The old holes stay, and a little old powder can keep falling out. Wipe it up so any new powder is easy to spot.',
      'Heat leaves nothing behind in the wood, so it does not prevent new beetles later.',
      'If you see fresh, light-colored powder, take a photo and reply to us.',
    ]),
    callout('Cannot finish something in time? Reply and tell us. We would rather adjust the plan than heat a room that is not ready.'),
    { type: 'cta', label: 'Open prep guide', url_variable: 'prep_url' },
    { type: 'signature', content: 'Thank you,\nThe Waves Team' },
  ],
};

const FIXTURE_PAYLOAD = {
  first_name: 'Stan',
  project_type: 'Powderpost Beetle Treatment Service',
  service_date: 'May 20, 2026',
  property_address: '123 Palm Ave, Bradenton, FL 34211',
  prep_url: 'https://portal.wavespestcontrol.com/prep/0123456789abcdef0123456789abcdef',
  customer_portal_url: 'https://portal.wavespestcontrol.com/login',
};

// Settings copied from the chemical bed bug guide's row. Not its status: this one starts as a draft.
const COPIED_COLUMNS = [
  'mode', 'purpose', 'legal_classification', 'audience', 'message_priority', 'content_sensitivity', 'send_stream',
  'suppression_group_key', 'layout_wrapper_id', 'from_name', 'from_email', 'reply_to', 'default_cta_label',
  'default_cta_url_variable', 'allowed_variables', 'required_variables', 'optional_variables',
];

const json = (value) => JSON.stringify(value);
const jsonColumn = (value) => (value !== null && typeof value === 'object' ? json(value) : value);

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('email_templates'))) return;
  if (await knex('email_templates').where({ template_key: TEMPLATE_KEY }).first('id')) return;
  const source = await knex('email_templates').where({ template_key: SOURCE_KEY }).first(COPIED_COLUMNS);
  if (!source) return;
  const now = new Date();
  const stamps = { created_at: now, updated_at: now };
  const [template] = await knex('email_templates').insert({
    ...Object.fromEntries(COPIED_COLUMNS.map((column) => [column, jsonColumn(source[column])])),
    template_key: TEMPLATE_KEY,
    name: TEMPLATE.name,
    description: TEMPLATE.description,
    status: 'draft',
    ...stamps,
  }).returning('*');
  await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: 1,
    status: 'draft',
    subject: TEMPLATE.subject,
    preview_text: TEMPLATE.preview,
    blocks: json(TEMPLATE.blocks),
    ...stamps,
  });
  await knex('email_template_fixtures').insert({
    template_id: template.id, name: 'Happy path', payload: json(FIXTURE_PAYLOAD), is_default: true, ...stamps,
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system',
    action: 'email_template.seeded',
    resource_type: 'email_template',
    resource_id: template.id,
    critical: true,
    trx: knex,
    metadata: { migration: MIGRATION_ID, template_key: TEMPLATE_KEY, status: 'draft', reason: 'Beetle heat prep sheet, waiting for the owner to approve the wording' },
  });
};

// The rows of `table` for this template, and whether each one is still the single row seeded above.
async function untouched(knex, table, templateId) {
  const rows = await knex(table).where({ template_id: templateId }).select(knex.raw('updated_at = created_at as same'));
  return rows.length === 1 && rows[0].same;
}

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('email_templates'))) return;
  const template = await knex('email_templates')
    .where({ template_key: TEMPLATE_KEY, status: 'draft' }).whereNull('active_version_id').whereRaw('updated_at = created_at')
    .forUpdate().first('id');
  if (!template) return;
  if (!(await untouched(knex, 'email_template_versions', template.id))) return;
  if (!(await untouched(knex, 'email_template_fixtures', template.id))) return;
  if (await knex('email_template_automations').where({ template_key: TEMPLATE_KEY }).first('id')) return;
  await knex('email_templates').where({ id: template.id }).del(); // its version and fixture go with it (ON DELETE CASCADE)
};

exports.__private = { TEMPLATE, TEMPLATE_KEY };
