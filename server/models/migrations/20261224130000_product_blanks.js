/**
 * Fills blank maker, signal word, protective gear, re-entry and target fields on products no customer sees.
 *
 * Read 2026-12-23: maker and signal word from EPA's record of each registration; the rest from the label on file.
 * A target is listed only where the label names it as controlled.
 * Only a blank is filled. A product that a customer page may show, that is label-verified (the estimate assistant answers
 * customers from those), or that was ever applied is left alone: these fields print on reports, the portal and the public
 * list. down() is a no-op: the rows are admin-editable.
 */
const TAG = 'migration:20261224130000';
const DRY = 'Keep people and pets off treated areas until sprays have dried completely.';
const SHIRT = 'Long-sleeved shirt, long pants, shoes plus socks';
const GLOVES = 'Long-sleeved shirt, long pants, chemical-resistant gloves, shoes plus socks';
const GLYPHOSATE_WEEDS = ['Crabgrass', 'Goosegrass', 'Nutsedge', 'Spurge', 'Florida pusley'];
const TRICLOPYR_WEEDS = ['Clover', 'Dandelion', 'Plantain', 'Oxalis', 'Matchweed'];

// Diquat, Prograss and 2DQ ask for more gear by task (headgear, apron, face shield) than the job card's 120 characters hold: gear stays blank.
const FILLS = [
  { name: 'Alligare Diquat Herbicide', epa: '81927-35', manufacturer: 'Alligare', signal_word: 'Caution', reentry_text: DRY },
  { name: 'Alligare Triclopyr 4 Ester', epa: '81927-11', signal_word: 'Caution', reentry_text: DRY, ppe_text: `${SHIRT}.`, target_pests: TRICLOPYR_WEEDS },
  { name: 'AzProp Select Fungicide', epa: '89442-41', manufacturer: 'Albaugh', signal_word: 'Caution', reentry_text: DRY, ppe_text: `${GLOVES}, protective eyewear.`,
    target_pests: ['Large patch', 'Brown patch', 'Gray leaf spot', 'Dollar spot', 'Take-all patch'] },
  { name: 'Corteva Turflon Ester Ultra', epa: '62719-566', signal_word: 'Caution', reentry_text: DRY, ppe_text: `${GLOVES}.`, target_pests: TRICLOPYR_WEEDS },
  { name: 'DiPel PRO DF Biological Insecticide', epa: '73049-39', manufacturer: 'Sumitomo Biorational', signal_word: 'Caution', reentry_text: DRY,
    target_pests: ['Oleander caterpillar', 'Armyworms', 'Sod webworms'] },
  // Its bag label has no re-entry line and, unlike EPA's copy, no gear list: both stay blank.
  { name: 'In2Care In2Mix Refill Sachets', epa: '91720-1', manufacturer: 'In2Care', signal_word: 'Caution', target_pests: ['Aedes mosquitoes', 'Culex mosquitoes'] },
  { name: 'LESCO Prosecutor Pro', epa: '524-536-10404', signal_word: 'Caution', reentry_text: DRY, ppe_text: `${SHIRT}.`, target_pests: GLYPHOSATE_WEEDS },
  // This label has no gear list.
  { name: 'LESCO Prosecutor ProLong Total', epa: '432-1528-10404', signal_word: 'Caution', reentry_text: DRY, target_pests: ['Crabgrass', 'Goosegrass', 'Spurge', 'Florida pusley'] },
  { name: 'LESCO Triclopyr 4 Ester', epa: '10404-119', signal_word: 'Caution', reentry_text: DRY, ppe_text: `${SHIRT}.`, target_pests: TRICLOPYR_WEEDS },
  { name: 'Octane 2% SC', epa: '71711-25-67690', signal_word: 'Caution', reentry_text: DRY, ppe_text: `${GLOVES}.`, target_pests: ['Dollarweed', 'White clover'] },
  { name: 'Prograss EC 180', epa: '432-941', signal_word: 'Danger', reentry_text: DRY,
    target_pests: ['Annual bluegrass (Poa annua)', 'Crabgrass (pre-emergent)'] },
  { name: 'Quali-Pro 2-D', epa: '53883-377', signal_word: 'Danger', reentry_text: DRY, ppe_text: `${SHIRT}, protective eyewear.`, target_pests: ['Clover', 'Common chickweed', 'Dandelion', 'Plantain'] },
  { name: 'Quali-Pro 2DQ', epa: '53883-334', signal_word: 'Danger', reentry_text: DRY,
    target_pests: ['Pennywort', 'Virginia buttonweed', 'Spurge', 'Clover', 'Dandelion'] },
  { name: 'Ranger Pro Herbicide', epa: '524-517', manufacturer: 'Ruveon', signal_word: 'Caution', reentry_text: DRY, ppe_text: `${SHIRT}.`, target_pests: GLYPHOSATE_WEEDS },
  // The label on file is its first page: no re-entry line and no weed list.
  { name: 'Roundup ProMax', epa: '524-579', signal_word: 'Caution', ppe_text: `${SHIRT}.` },
  ...['Roundup QuikPRO Dry', 'Roundup QuikPRO Dry Dose Pak (15 x 1.5 oz)'].map((name) => ({
    name, epa: '524-535', signal_word: 'Caution', reentry_text: DRY, ppe_text: 'Long-sleeved shirt, long pants, protective footwear plus socks, protective eyewear.', target_pests: GLYPHOSATE_WEEDS })),
  { name: 'TriStar 8.5 SL Insecticide', epa: '8033-106-1001', manufacturer: 'Cleary Chemicals', signal_word: 'Caution', reentry_text: DRY, target_pests: ['Aphids', 'Whiteflies', 'Mealybugs', 'Soft scale'] },
];
const JSON_COLUMNS = ['target_pests'];
const blank = (value) => value == null || value === '' || (Array.isArray(value) && value.length === 0);

// No customer page may show it, and no visit ever recorded it.
async function internalOnly(knex, product) {
  if (product.label_verified_by || product.label_verified_at) return false;
  if (product.approved_for_service_report || product.approved_for_public_page || product.approved_for_estimate_packet || product.customer_visibility === 'public') return false;
  // By id, or by the name it was saved under: an old record may hold only the name.
  const recorded = (table, nameColumn) => knex(table).where({ product_id: product.id })
    .orWhereRaw(`LOWER(REGEXP_REPLACE(${nameColumn}, '^\\s+|\\s+$', '', 'g')) = LOWER(?)`, [product.name]).first('id');
  const applied = await recorded('service_products', 'product_name') || await recorded('property_application_history', 'product_name_snapshot');
  return !applied;
}

exports.up = async function up(knex) {
  const { recordAuditEvent } = require('../../services/audit-log');
  for (const { name, epa, ...values } of FILLS) {
    const product = await knex('products_catalog').where({ name, epa_reg_number: epa }).forUpdate().first();
    if (!product || !(await internalOnly(knex, product))) continue;
    // Screens show ppe_text in place of the older ppe_required list, and reentry_text in place of reentry_summary, so a product with either keeps it.
    const taken = { ...product, ppe_text: product.ppe_text || product.ppe_required, reentry_text: product.reentry_text || product.reentry_summary };
    const filled = Object.fromEntries(Object.entries(values).filter(([column]) => blank(taken[column])));
    if (!Object.keys(filled).length) continue;
    const row = Object.fromEntries(Object.entries(filled).map(([column, value]) => [column, JSON_COLUMNS.includes(column) ? JSON.stringify(value) : value]));
    await knex('products_catalog').where({ id: product.id }).update({ ...row, updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system', action: `${TAG}:blanks_filled`, resource_type: 'products_catalog', resource_id: String(product.id), metadata: { product: name, epa, filled }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};

exports.FILLS = FILLS;
