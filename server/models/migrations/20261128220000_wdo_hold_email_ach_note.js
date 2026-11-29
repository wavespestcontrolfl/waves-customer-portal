/**
 * Updates the live `project.invoice_before_report` email template (owner
 * 2026-11-28 "ok go") to add one clear sentence explaining that card/debit
 * releases the held WDO report in minutes while bank transfers (ACH) take
 * 3-5 business days to clear.
 *
 * Publishes a new template version cleanly; never modifies frozen migration
 * 20260715000011_project_invoice_before_report_email_template.js.
 */

const TEMPLATE_KEY = 'project.invoice_before_report';
const OLD_PARAGRAPH = 'As soon as your invoice is paid, your official report is emailed to you automatically — no extra steps needed.';
const NEW_PARAGRAPH = 'As soon as your invoice is paid, your official report is emailed to you automatically — no extra steps needed. Card or debit unlocks your report in minutes; bank transfers take 3–5 business days to clear.';

function parseBlocks(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function updateBlocks(blocks) {
  let changed = false;
  const next = blocks.map((block) => {
    if (block?.type === 'paragraph' && typeof block.content === 'string') {
      if (block.content.includes('bank transfers take 3')) return block;
      if (block.content === OLD_PARAGRAPH || block.content.includes('emailed to you automatically')) {
        changed = true;
        return { ...block, content: NEW_PARAGRAPH };
      }
    }
    return block;
  });
  return { next, changed };
}

exports.up = async function up(knex) {
  const hasTables = await knex.schema.hasTable('email_templates')
    && await knex.schema.hasTable('email_template_versions');
  if (!hasTables) return;

  await knex.transaction(async (trx) => {
    const template = await trx('email_templates').where({ template_key: TEMPLATE_KEY }).forUpdate().first();
    if (!template) return;

    const latest = await trx('email_template_versions')
      .where({ template_id: template.id })
      .orderBy('version_number', 'desc')
      .first();
    const active = (template.active_version_id
      ? await trx('email_template_versions').where({ id: template.active_version_id }).first()
      : null)
      || await trx('email_template_versions')
        .where({ template_id: template.id, status: 'active' })
        .orderBy('version_number', 'desc')
        .first()
      || latest;
    if (!active) return;

    const blocks = parseBlocks(active.blocks);
    const { next, changed } = updateBlocks(blocks);
    if (!changed) return;

    let nextTextBody = active.text_body || null;
    if (typeof nextTextBody === 'string' && !nextTextBody.includes('bank transfers take 3') && nextTextBody.includes('emailed to you automatically')) {
      nextTextBody = nextTextBody.replace(OLD_PARAGRAPH, NEW_PARAGRAPH);
    }

    const [version] = await trx('email_template_versions').insert({
      template_id: template.id,
      version_number: (latest?.version_number || active.version_number || 0) + 1,
      status: 'active',
      subject: active.subject,
      preview_text: active.preview_text || null,
      blocks: JSON.stringify(next),
      text_body: nextTextBody,
      published_at: new Date(),
    }).returning('*');

    await trx('email_template_versions')
      .where({ template_id: template.id })
      .whereNot({ id: version.id })
      .where({ status: 'active' })
      .update({ status: 'archived', updated_at: new Date() });

    await trx('email_templates').where({ id: template.id }).update({
      active_version_id: version.id,
      last_published_at: new Date(),
      updated_at: new Date(),
    });
  });
};

exports.down = async function down() {
  // Historical email template versions are intentionally retained.
};
