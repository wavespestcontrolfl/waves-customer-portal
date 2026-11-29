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
const ACH_SENTENCE = 'Card or debit unlocks your report in minutes; bank transfers take 3–5 business days to clear.';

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

function appendAchSentence(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.includes('bank transfers take 3')) return { value: trimmed, changed: false };
  const sep = /[.!?]$/.test(trimmed) ? ' ' : '. ';
  return { value: `${trimmed}${sep}${ACH_SENTENCE}`, changed: true };
}

function updateBlocks(blocks) {
  let changed = false;
  const next = blocks.map((block) => {
    if (block?.type === 'paragraph' && typeof block.content === 'string') {
      if (block.content.includes('bank transfers take 3')) return block;
      if (block.content.includes('emailed to you automatically')) {
        const res = appendAchSentence(block.content);
        if (res.changed) {
          changed = true;
          return { ...block, content: res.value };
        }
      }
    }
    return block;
  });
  return { next, changed };
}

function updateTextBody(textBody) {
  if (typeof textBody !== 'string' || !textBody.trim()) return textBody || null;
  if (textBody.includes('bank transfers take 3')) return textBody;
  const lines = textBody.split('\n');
  let patched = false;
  const updated = lines.map((line) => {
    if (!patched && line.includes('emailed to you automatically')) {
      patched = true;
      return appendAchSentence(line).value;
    }
    return line;
  });
  if (patched) return updated.join('\n');
  return `${textBody.trimEnd()}\n\n${ACH_SENTENCE}`;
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
    // Read ONLY an active published version — never fall back to an unpublished draft.
    const active = (template.active_version_id
      ? await trx('email_template_versions')
        .where({ id: template.active_version_id, status: 'active' })
        .first()
      : null)
      || await trx('email_template_versions')
        .where({ template_id: template.id, status: 'active' })
        .orderBy('version_number', 'desc')
        .first();
    if (!active) return;

    const blocks = parseBlocks(active.blocks);
    const { next, changed } = updateBlocks(blocks);
    if (!changed) return;

    const nextTextBody = updateTextBody(active.text_body);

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
