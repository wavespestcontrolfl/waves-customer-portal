/**
 * The lines 20261228150000 and 20261228170000 logged on production: the two rodent guides still sent staff back for a final check
 * and used pest block foam as the filler or the seal. Both rules are the owner's (2026-12-28): no trip is planned after sealing,
 * and foam goes only behind mesh or flashing. Exact lines are replaced, so office edits stay; one that is not found is logged.
 * Kept on purpose: the two guarantee guide lines that only say foam wears out or gets chewed.
 * down() is a no-op: the office may have edited since.
 */
const MIGRATION = '20261228210000_rodent_guides_last_final_check_lines';
const PHASES = 'protocols/rodent-service-phases.md';
const SOP = 'protocols/rodent-guarantee-sop.md';
const EDITS = {
  [PHASES]: [
    ['trap the ones left inside, then a final check about a week later.', 'trap the ones left inside. The customer chooses whether the traps stay in, and we pick them up only when asked.'],
    ['Sealing sold: remove and count every trap at the final check, about a week after sealing.', 'Sealing sold: remove and count every trap when the customer asks us to pick them up.'],
    ['PHASE 2: EXCLUSION, TRAP CHECKS AND THE FINAL CHECK', 'PHASE 2: EXCLUSION AND TRAP CHECKS'],
    ['Trap Checks (on customer report, at the exclusion visit, and the final check about a week after sealing):', 'Trap Checks (on customer report or pickup request, and at the exclusion visit):'],
    ['At the exclusion visit, rebait the traps and leave them in. Remove and count every trap at the final check.',
      'At the exclusion visit, ask the customer: leave the traps in (rebait them) or take them out. Count every trap you remove.'],
    ['after trapping and exclusion are complete and the final trap check shows no activity.', 'when trapping and exclusion are complete.'],
    ['pack tightly with copper mesh and pest-block foam.', 'pack tightly with copper mesh, then seal over it with exterior sealant.'],
    ['copper mesh for structure, pest-block foam for fill, exterior caulk for weather finish.', 'copper mesh for structure, exterior caulk for weather finish. Pest block foam only behind the mesh.'],
    ['then seal over with pest-block expanding foam. Foam alone is not a seal.', 'then seal over with exterior sealant.'],
  ],
  [SOP]: [
    ['Re-seal the failed point with copper mesh and pest-block foam (or', 'Re-seal the failed point with copper mesh and exterior sealant (or'],
  ],
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  const rows = await knex('knowledge_base').whereIn('path', Object.keys(EDITS)).orderBy('path').forUpdate();
  for (const row of rows) {
    let content = String(row.content || '');
    for (const [from, to] of EDITS[row.path]) {
      if (!content.includes(from)) console.warn(`[${MIGRATION}] ${row.path}: not found, left alone: ${from}`);
      content = content.replaceAll(from, to);
    }
    if (content !== row.content) {
      await knex('knowledge_base').where({ id: row.id }).update({
        content, word_count: content.split(/\s+/).filter(Boolean).length, version: (Number(row.version) || 1) + 1, updated_at: knex.fn.now(),
      });
    }
  }
};

exports.down = async function down() {};
