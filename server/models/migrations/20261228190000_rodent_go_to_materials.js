'use strict';

// The go-to trap and sealing materials in the two rodent guides and the truck checklist (owner 2026-12-28): Victor traps, not T-Rex;
// steel wool in dry indoor spots and wire mesh or sheet metal outside, no copper mesh; DAP Concrete sealant on walls and ASI 502 silicone on metal. Each edit replaces one
// exact phrase, so office edits stay; a phrase that is not there is logged. down() is a documented no-op: it would erase office edits made since.

const GUIDE_EDITS = {
  'protocols/rodent-guarantee-sop.md': [
    ['snap traps (T-Rex preferred)', 'Victor M326 snap traps'],
    ['Place snap traps (T-Rex in tamper-resistant stations)', 'Place Victor M326 snap traps (outside, in tamper-resistant stations)'],
    ['Use copper mesh or steel wool, then sealant, as the standard repair.', 'Standard repair: steel wool with sealant over it in dry indoor spots, 1/4 in wire mesh or sheet metal with sealant outside. Sealant: DAP Concrete sealant on stucco, block and concrete, ASI 502 silicone on metal.'],
  ],
  'protocols/rodent-service-phases.md': [
    ['T-Rex rat snap traps (preferred) or Victor M9 Professional snap traps in tamper-resistant Protecta LP stations for outdoor placement.', 'Victor M326 expanded-trigger rat snap traps. Outdoors, in tamper-resistant Protecta LP stations.'],
    ['| Copper mesh (Stuf-Fit) or steel wool + sealant | Stuff the mesh or steel wool into the gap first', '| Dry indoor spots: steel wool + sealant. Outside: 1/4 in wire mesh or sheet metal + sealant | Stuff steel wool into the gap first, or cut mesh to cover it'],
    ['| Copper mesh or steel wool + exterior sealant | Fill the gap with mesh or steel wool', '| Dry indoor spots: steel wool + sealant. Outside: 1/4 in wire mesh or sheet metal + exterior sealant | Fill the gap with steel wool, or cover it with mesh'],
    ['| Copper mesh or steel wool + sealant | Pack tightly', '| 1/4 in wire mesh or sheet metal + sealant outside, steel wool + sealant inside | Pack tightly'],
  ],
};
const CHECKLIST_ITEM = ['Copper mesh, steel wool & exterior sealant', 'Steel wool, DAP Concrete sealant & ASI 502 silicone'];

async function updateGuide(knex, path, edits) {
  const row = await knex('knowledge_base').where({ path }).forUpdate().first();
  if (!row) return;
  let content = String(row.content || '');
  for (const [from, to] of edits) {
    if (content.includes(from)) content = content.replace(from, () => to);
    else console.warn(`[rodent-go-to] ${path}: left alone, phrase not found: ${from.slice(0, 60)}`);
  }
  if (content === row.content) return;
  await knex('knowledge_base').where({ id: row.id }).update({
    content,
    word_count: content.split(/\s+/).filter(Boolean).length,
    version: (Number(row.version) || 1) + 1,
    updated_at: knex.fn.now(),
  });
}

async function updateChecklist(knex) {
  const [from, to] = CHECKLIST_ITEM;
  const rows = await knex('equipment_checklists').where({ service_line: 'rodent' }).forUpdate();
  for (const row of rows) {
    const groups = Array.isArray(row.checklist_items) ? row.checklist_items : [];
    if (!groups.some((group) => group.items?.some(({ item }) => item === from))) continue;
    const next = groups.map((group) => ({ ...group, items: (group.items || []).map((entry) => (entry.item === from ? { ...entry, item: to } : entry)) }));
    await knex('equipment_checklists').where({ id: row.id }).update({ checklist_items: JSON.stringify(next), updated_at: knex.fn.now() });
  }
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('knowledge_base')) {
    for (const [path, edits] of Object.entries(GUIDE_EDITS)) await updateGuide(knex, path, edits);
  }
  if (await knex.schema.hasTable('equipment_checklists')) await updateChecklist(knex);
};

exports.down = async function down() {};
