/**
 * Supersedes 20261128220000_wdo_hold_email_ach_note.js for staff-customized
 * active versions of `project.invoice_before_report` whose wording no longer
 * contains the seeded phrase "emailed to you automatically".
 *
 * Preserves every existing block and appends one timing-disclosure paragraph
 * before the details/CTA block (and updates text_body independently) whenever
 * the active version still lacks the card-vs-bank notice. No-op when the
 * active version already carries the notice or when no active version exists.
 */

const TEMPLATE_KEY = 'project.invoice_before_report';
const ACH_SENTENCE = 'Card or debit unlocks your report in minutes; bank transfers take 3–5 business days to clear.';
const ACH_MARKER = 'bank transfers take 3';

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

function blocksCarryNotice(blocks) {
  return blocks.some((b) => typeof b?.content === 'string' && b.content.includes(ACH_MARKER));
}

function addNoticeBlock(blocks) {
  if (blocksCarryNotice(blocks)) return { next: blocks, changed: false };
  const noticeBlock = { type: 'paragraph', content: ACH_SENTENCE };
  const insertAt = blocks.findIndex((b) => b?.type === 'details' || b?.type === 'cta' || b?.type === 'small_note');
  const next = insertAt >= 0
    ? [...blocks.slice(0, insertAt), noticeBlock, ...blocks.slice(insertAt)]
    : [...blocks, noticeBlock];
  return { next, changed: true };
}

function addNoticeToTextBody(textBody) {
  if (typeof textBody !== 'string' || !textBody.trim()) return { value: textBody || null, changed: false };
  if (textBody.includes(ACH_MARKER)) return { value: textBody, changed: false };
  return { value: `${textBody.trimEnd()}\n\n${ACH_SENTENCE}`, changed: true };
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
    // Read ONLY an active published version — never publish an unpublished draft.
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
    const blockRes = addNoticeBlock(blocks);
    const textRes = addNoticeToTextBody(active.text_body);
    if (!blockRes.changed && !textRes.changed) return;

    const [version] = await trx('email_template_versions').insert({
      template_id: template.id,
      version_number: (latest?.version_number || active.version_number || 0) + 1,
      status: 'active',
      subject: active.subject,
      preview_text: active.preview_text || null,
      blocks: JSON.stringify(blockRes.next),
      text_body: textRes.value,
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
