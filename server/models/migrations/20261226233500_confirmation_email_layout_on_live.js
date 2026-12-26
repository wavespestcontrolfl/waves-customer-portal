'use strict';

/**
 * The approved wording of the appointment confirmation email, on the live copy (owner 2026-12-25, pictures approved).
 * 20261226030000 took that copy for edited and changed only its greeting and sign-off: the first sign-off had a line break
 * on live where the repo had a space. This publishes the layout that update holds for it, with the one gold button of
 * 20261226040100. An email changed since then is left alone and named in the log.
 * down() is a documented no-op: the replaced version stays in the template editor, which can publish it again.
 */
const { LAYOUTS, fingerprint } = require('./20261226030000_customer_email_plain_layouts')._copy;
const { oneGoldButton } = require('./20261226040100_one_gold_button_per_email')._copy;

const KEY = 'appointment.confirmation';
const MARKER = 'migration:20261226233500';
const ON_LIVE = '658ec538a707'; // the copy those two updates left on live
const BLOCKS = oneGoldButton(KEY, LAYOUTS[KEY].blocks);
const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

exports.up = async function up(knex) {
  const template = await knex('email_templates').where({ template_key: KEY }).whereNotNull('active_version_id').forUpdate().first('id', 'active_version_id');
  const prior = template && await knex('email_template_versions').where({ id: template.active_version_id }).first();
  if (!prior) return;
  const held = fingerprint(parse(prior.blocks));
  if (held === fingerprint(BLOCKS)) return;
  if (held !== ON_LIVE) {
    console.warn(`[${MARKER}] ${KEY} was edited; left alone`);
    return;
  }
  const now = new Date();
  const { max } = await knex('email_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const [next] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: Number(max) + 1,
    status: 'active',
    subject: prior.subject,
    preview_text: prior.preview_text,
    blocks: JSON.stringify(BLOCKS),
    text_body: prior.text_body ?? null,
    validation_snapshot: JSON.stringify({ ...parse(prior.validation_snapshot), source: MARKER, prior_version_id: prior.id, supersedes_version: prior.version_number }),
    published_at: now,
  }).returning('id');
  await knex('email_template_versions').where({ id: prior.id }).update({ status: 'archived', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({ active_version_id: next.id, last_published_at: now, updated_at: now });
};

// Documented no-op: see the header.
exports.down = async function down() {};

exports._copy = { KEY, BLOCKS };
