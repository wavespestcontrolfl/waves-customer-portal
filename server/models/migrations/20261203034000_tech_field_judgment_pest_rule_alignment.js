/**
 * Align the seeded `pest-cockroach-field-judgment-rules` KB article with:
 *   1. Rate-dependent Taurus SC yearly limits (`taurus-yearly-count.js`).
 *   2. Recurring general pest scope for B&G / Atticus Antapex WSG (overhead
 *      yellowjacket soffit/eave voids follow the Bee & Wasp protocol).
 *   3. Honey bee FL R. 5E-14.151 / owner D14 triage (no live relocation claims;
 *      FDACS beekeeper referral vs qualifying Waves eradication + 48 h+ comb out).
 */
const MIGRATION = '20261203034000_tech_field_judgment_pest_rule_alignment';
const SLUG = 'pest-cockroach-field-judgment-rules';
const AUDIT_ACTION = 'knowledge_base.tech_field_pest_rule_alignment';
const OLD_SUMMARY = 'Stop order, FlowZone vs B&G equipment split, access calls (nobody home, locked gate, loose dog), Taurus SC 4x/year cap, cockroach 2-visit rules, and office escalations.';
const NEW_SUMMARY = 'Stop order, FlowZone vs B&G split, access calls, rate-dependent Taurus SC limits, cockroach 2-visit rules, and Bee & Wasp/office escalations.';

const REPLACEMENTS = [
  [
    '- **B&G 1-gal sprayer only:** Interior crack-and-crevice treatments and exterior mud daubers.',
    '- **B&G 1-gal sprayer (general pest stops):** Interior crack-and-crevice treatments and exterior mud daubers (overhead yellowjacket voids follow the Bee & Wasp Control Protocol).',
  ],
  [
    '- **Atticus Antapex WSG (formerly Alpine WSG):** Interior crack-and-crevice and exterior mud daubers only. Do not use Antapex WSG as a general exterior perimeter spray.',
    '- **Atticus Antapex WSG (formerly Alpine WSG):** On general pest stops, use for interior crack-and-crevice and exterior mud daubers only (never as an exterior perimeter spray; overhead yellowjacket voids follow the Bee & Wasp Control Protocol).',
  ],
  [
    '- **Taurus SC 4x/year cap:** Mix at 0.03% (0.4 fl oz per gal; 1.6 fl oz per 4-gal FlowZone), capped at 4 applications per home per calendar year. Watch the yearly counter warning on the job card. Once a home reaches 4 for the year, skip Taurus SC on the foundation band and apply the Crosscheck perimeter band only.',
    '- **Taurus SC rate-dependent yearly limit:** Mix at 0.03% (0.4 fl oz per gal; 1.6 fl oz per 4-gal FlowZone), capped at 4 applications per calendar year with no prior 0.06% treatments, 2 at 0.03% after one 0.06% treatment, and 0 after two 0.06% treatments. Follow the job-card counter eligibility decision — when ineligible, skip Taurus SC on the foundation band and apply the Crosscheck perimeter band only.',
  ],
  [
    '- **Honey bee wall colonies:** Do not treat or quote an inspection. Notify the office to refer the customer to a bee removal and relocation specialist.',
    '- **Honey bee swarms or wall colonies (FL R. 5E-14.151):** Do not treat on a recurring pest stop and never claim Waves does live relocation. Hand off to Adam or the office for Bee & Wasp D14 triage: give the FDACS-registered beekeeper list (fdacs.gov) vs Waves eradication only when all 4 rules hold (at/below single-story eave, Waves can open/close cavity, no power line within reach, and mandatory 48 h+ comb removal).',
  ],
];

function countWords(text) {
  const trimmed = String(text || '').trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

async function runUp(trx) {
  if (!(await trx.schema.hasTable('knowledge_base'))) return;
  const article = await trx('knowledge_base').where({ slug: SLUG }).forUpdate().first();
  if (!article || typeof article.content !== 'string') return;

  let nextContent = article.content;
  let changed = false;
  for (const [oldLine, newLine] of REPLACEMENTS) {
    if (nextContent.includes(oldLine)) {
      nextContent = nextContent.replace(oldLine, () => newLine);
      changed = true;
    }
  }
  if (!changed) return;

  const update = {
    content: nextContent,
    word_count: countWords(nextContent),
    updated_at: new Date(),
  };
  if (article.summary === OLD_SUMMARY) update.summary = NEW_SUMMARY;
  await trx('knowledge_base').where({ id: article.id }).update(update);
  if (await trx.schema.hasTable('knowledge_embeddings')) {
    await trx('knowledge_embeddings').where({ source: 'kb', source_id: SLUG }).del();
  }
  if (await trx.schema.hasTable('audit_log')) {
    const { recordAuditEvent } = require('../../services/audit-log');
    await recordAuditEvent({
      actor_type: 'system', action: AUDIT_ACTION, resource_type: 'knowledge_base',
      resource_id: String(article.id), metadata: { migration: MIGRATION, slug: SLUG },
      critical: true, trx,
    });
  }
}

exports.up = (knex) => (knex.isTransaction ? runUp(knex) : knex.transaction(runUp));
exports.down = async function down() {};
exports._MIGRATION = MIGRATION;
exports._SLUG = SLUG;
exports._AUDIT_ACTION = AUDIT_ACTION;
exports._REPLACEMENTS = REPLACEMENTS;
