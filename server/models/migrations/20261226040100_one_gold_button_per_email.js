'use strict';

/**
 * Owner 2026-12-26: one gold button in an email, and a plain link for the other step (this replaces "every button is
 * a gold bar", 2026-07-06, for these seven). Only the two buttons change, so office edits to the rest of the text stay.
 * An email whose buttons no longer match is left alone and logged. The sprinkler timer guide keeps its five: they are
 * a list of brands to pick from, not two competing steps.
 * down() puts back each version this replaced, unless someone has published over it since.
 */

const MARKER = 'migration:20261226040100';

// gold: the main step. link: the other one, with its label when the old one no longer reads on its own.
const RESCHEDULE = { gold: 'customer_portal_url', link: 'reschedule_url', label: 'Need another time? Reschedule' };
const BUTTONS = {
  'appointment.confirmation': RESCHEDULE,
  'appointment.reminder_24h': RESCHEDULE,
  'appointment.reminder_72h': RESCHEDULE,
  'appointment.no_show': { gold: 'rebook_url', link: 'customer_portal_url' },
  app_intro: { gold: 'track_url', link: 'customer_portal_url' },
  // The report is attached to this email; paying is the step left.
  'project.report_with_invoice': { gold: 'pay_url', link: 'report_url' },
  'termite.bond_renewal': { gold: 'renewal_url', link: 'customer_portal_url' },
};

const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
const isButton = (block) => block.type === 'cta' && block.variant !== 'link';

/** The blocks with the gold button first and the other as a link right after it, or null when they don't match. */
function oneGoldButton(templateKey, blocks) {
  const plan = BUTTONS[templateKey];
  const buttons = blocks.filter(isButton);
  const gold = buttons.find((b) => b.url_variable === plan.gold);
  const other = buttons.find((b) => b.url_variable === plan.link);
  if (buttons.length !== 2 || !gold || !other) return null;
  const link = { ...other, variant: 'link', label: plan.label || other.label };
  return blocks.flatMap((block) => {
    if (block === buttons[0]) return [gold, link];
    return block === buttons[1] ? [] : [block];
  });
}

async function eachTemplate(knex, visit) {
  if (!(await knex.schema.hasTable('email_templates')) || !(await knex.schema.hasTable('email_template_versions'))) return;
  const templates = await knex('email_templates').whereIn('template_key', Object.keys(BUTTONS)).whereNotNull('active_version_id')
    .orderBy('template_key').forUpdate().select('*');
  for (const template of templates) {
    const version = await knex('email_template_versions').where({ id: template.active_version_id }).first();
    if (version) await visit(template, version);
  }
}

async function publish(knex, template, prior, blocks) {
  const now = new Date();
  const { max } = await knex('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const [version] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: Number(max) + 1,
    status: 'active',
    subject: prior.subject,
    preview_text: prior.preview_text,
    blocks: JSON.stringify(blocks),
    text_body: prior.text_body ?? null,
    validation_snapshot: JSON.stringify({ ...parse(prior.validation_snapshot), source: MARKER, prior_version_id: prior.id, supersedes_version: prior.version_number }),
    published_at: now,
  }).returning('*');
  await activate(knex, template, version.id, prior.id);
}

async function activate(knex, template, onId, offId) {
  const now = new Date();
  await knex('email_template_versions').where({ id: offId }).update({ status: 'archived', updated_at: now });
  await knex('email_template_versions').where({ id: onId }).update({ status: 'active', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: onId, last_published_at: now, updated_at: now });
}

exports.up = async function up(knex) {
  await eachTemplate(knex, async (template, prior) => {
    const blocks = oneGoldButton(template.template_key, parse(prior.blocks));
    if (blocks) await publish(knex, template, prior, blocks);
    else console.warn(`[${MARKER}] ${template.template_key}: its buttons were edited; left alone`);
  });
};

exports.down = async function down(knex) {
  await eachTemplate(knex, async (template, current) => {
    const snapshot = parse(current.validation_snapshot);
    if (snapshot?.source === MARKER) await activate(knex, template, snapshot.prior_version_id, current.id);
  });
};

exports._copy = { MARKER, BUTTONS, oneGoldButton };
