'use strict';

/**
 * The cancellation email says what happened (owner 2026-12-30, "Yes." to the pictured wording). The live version told
 * every customer "someone from our team will follow up", because 20260830000030 never matched the live copy and so
 * {{outcome_line}} was never in it. The news comes first and each fact is said once; the Request and Submitted rows go.
 *
 * Only while the live version is still the wording this repo published. down() puts that version back unless someone has
 * published over this one.
 */
const { isDeepStrictEqual } = require('node:util');

const MARKER = 'migration:20261230090000';
const KEY = 'account.cancellation_received';
const NEW_VARIABLE = 'payable_line';
const p = (content) => ({ type: 'paragraph', content });
const SIGN = { type: 'signature', content: 'Thank you,\nThe Waves Team' };

const PRIOR_BLOCKS = [
  p('Hi {{first_name}},'),
  p('We received your cancellation request. Someone from our team will follow up to confirm the details with you.'),
  { type: 'details', rows: [{ label: 'Request', value: '{{request_subject}}' }, { label: 'Submitted', value: '{{submitted_at}}' }] },
  p('If you have questions — or did not make this request — reply to this email or call us at {{company_phone}}.'),
  SIGN,
];
const BLOCKS = [
  p('Hi {{first_name}},'),
  p('{{outcome_line}}'),
  p('{{payable_line}}'),
  p('Questions, or did not make this request? Reply to this email or call us at {{company_phone}}.'),
  SIGN,
];

const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
const list = (value) => parse(value) || [];

async function liveVersion(knex) {
  if (!(await knex.schema.hasTable('email_templates'))) return {};
  // The admin publish takes this same lock first.
  const template = await knex('email_templates').where({ template_key: KEY }).forUpdate().first();
  const version = template?.active_version_id && await knex('email_template_versions').where({ id: template.active_version_id }).first();
  return { template, version };
}

exports.up = async function up(knex) {
  const { template, version } = await liveVersion(knex);
  if (!version) return;
  if (version.text_body || !isDeepStrictEqual(parse(version.blocks), PRIOR_BLOCKS)) {
    console.warn(`[${MARKER}] ${KEY}: the live wording was edited; template left as-is`);
    return;
  }
  const { version_number: latest } = await knex('email_template_versions').where({ template_id: template.id }).orderBy('version_number', 'desc').first();
  const now = new Date();
  await knex('email_template_versions').where({ id: version.id }).update({ status: 'archived', updated_at: now });
  const [created] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: latest + 1,
    status: 'active',
    subject: version.subject,
    preview_text: '{{outcome_line}}',
    blocks: JSON.stringify(BLOCKS),
    text_body: null,
    validation_snapshot: JSON.stringify({ ok: true, source: MARKER, prior_version_id: version.id }),
    published_at: now,
  }).returning('id');
  const withNew = (value) => JSON.stringify([...new Set([...list(value), 'outcome_line', NEW_VARIABLE])]);
  await knex('email_templates').where({ id: template.id }).update({
    active_version_id: created.id,
    allowed_variables: withNew(template.allowed_variables),
    optional_variables: withNew(template.optional_variables),
    last_published_at: now,
    updated_at: now,
  });
};

exports.down = async function down(knex) {
  const { template, version } = await liveVersion(knex);
  const snapshot = version && parse(version.validation_snapshot);
  if (snapshot?.source !== MARKER) return;
  const without = (value) => JSON.stringify(list(value).filter((name) => name !== NEW_VARIABLE));
  await knex('email_template_versions').where({ id: version.id }).update({ status: 'archived', updated_at: new Date() });
  await knex('email_template_versions').where({ id: snapshot.prior_version_id }).update({ status: 'active', updated_at: new Date() });
  await knex('email_templates').where({ id: template.id }).update({
    active_version_id: snapshot.prior_version_id,
    allowed_variables: without(template.allowed_variables),
    optional_variables: without(template.optional_variables),
    updated_at: new Date(),
  });
};
