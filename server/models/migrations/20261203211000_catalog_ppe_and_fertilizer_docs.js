// Backfill verified EPA-label applicator PPE, SDS Section 8 fertilizer/micronutrient PPE,
// and HTTP-200-verified label_url / sds_url links on active protocol products in products_catalog.
//
// Rules enforced:
//   - EPA-registered pesticides ONLY receive verbatim condensed EPA-label PPE (NEVER SDS Section 8).
//   - Non-EPA fertilizers/micronutrients receive SDS Section 8 handling PPE explicitly suffixed "(per SDS)".
//   - Every ppe_text fits <= 118 chars so job-card.js clean(product.ppe_text, 120) never truncates mid-word.
//   - Products without a verified PPE source (Delta Dust, Termidor Foam, LESCO Nutra-TECH T&O, LESCO 9-0-24) stay NULL (fail closed).
//   - Every update guards WHERE <col> IS NULL so owner-entered values are never overwritten.
//   - Local /labels/*.pdf links point to verified PDFs shipped in client/public/labels/; remote URLs verified HTTP 200 application/pdf.

const crypto = require('crypto');

const MIGRATION = '20261203211000_cat_ppe_docs';
const ACTION_PREFIX = `migration:${MIGRATION}`;

// Verified label_url / sds_url backfill for protocol fertilizers & micronutrients missing docs.
const DOC_BACKFILL = [
  {
    name: 'LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer',
    label_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/550990415296_label/550990415296-label.pdf',
    sds_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/safetyDataSheet/rb-ue-msds-2209_724470_msds_1015sds-575481/rb-ue-msds-2209-724470-msds-1015sds-575481.pdf',
  },
  {
    name: 'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer',
    label_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/554363519033_label/554363519033-label.pdf',
    sds_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/safetyDataSheet/rb-ue-msds-2209_740618_msds_1015sds-122698/rb-ue-msds-2209-740618-msds-1015sds-122698.pdf',
  },
  {
    name: 'LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)',
    label_url: '/labels/lesco-0-0-16-510513-label.pdf',
    sds_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/safetyDataSheet/rb-ue-msds-2209_437827_msds_1015sds-621703/rb-ue-msds-2209-437827-msds-1015sds-621703.pdf',
  },
  {
    name: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)',
    label_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/550294952765_label/550294952765-label.pdf',
    sds_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/safetyDataSheet/511542-sds/511542-sds.pdf',
  },
  {
    name: 'LESCO 13-0-13 60% PolyPlus Landscape',
    label_url: '/labels/lesco-13-0-13-510245WB-label.pdf',
    sds_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/safetyDataSheet/rb-ue-msds-2209_356246_msds_1015sds-435516/rb-ue-msds-2209-356246-msds-1015sds-435516.pdf',
  },
  {
    name: 'LESCO Black Out 0-0-24 AM Spar-TECH',
    label_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/559068572926_label/559068572926-label.pdf',
    sds_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/safetyDataSheet/511512-sds/511512-sds.pdf',
  },
  {
    name: 'LESCO Nutra-TECH T&O Micronutrient Package',
    label_url: 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/511665-2.5_label/511665-2.5-label.pdf',
    sds_url: null,
  },
  {
    name: 'Sequestar 6% Fe EDDHA Soluble Micronutrient',
    label_url: '/labels/brandt-sequestar-6fe-eddha-label.pdf',
    sds_url: 'https://assets.greenbook.net/21-34-05-04-10-2017-Ms_762.pdf',
  },
  {
    name: 'Southern Ag Manganese Sulfate',
    label_url: 'https://www.domyown.com/msds/SOUTHERNAGMANGANESESULFATELABEL.pdf',
    sds_url: 'https://southernag.com/wp-content/uploads/2020/06/Manganese-Sulfate-1.pdf',
  },
  {
    name: 'Arborjet NUTRIROOT 1 gal',
    label_url: 'https://arborjet.com/wp-content/uploads/2024/09/NutriRoot_websitelabel_8.5x11_2025.pdf',
    sds_url: 'https://arborjet.com/wp-content/uploads/2024/05/NutriRoot_SDS.pdf',
  },
  {
    name: 'Arborjet NUTRIROOT 1 qt',
    label_url: 'https://arborjet.com/wp-content/uploads/2024/09/NutriRoot_websitelabel_8.5x11_2025.pdf',
    sds_url: 'https://arborjet.com/wp-content/uploads/2024/05/NutriRoot_SDS.pdf',
  },
  {
    name: 'Arborjet NUTRIROOT 2.5 gal',
    label_url: 'https://arborjet.com/wp-content/uploads/2024/09/NutriRoot_websitelabel_8.5x11_2025.pdf',
    sds_url: 'https://arborjet.com/wp-content/uploads/2024/05/NutriRoot_SDS.pdf',
  },
  {
    name: 'ArborJet Mn-Jet Fe Micros',
    label_url: 'https://arborjet.com/wp-content/uploads/2024/05/Mn-jet-Fe_Insert_Label.pdf',
    sds_url: 'https://arborjet.com/wp-content/uploads/2024/05/Mn-jet-Fe_SDS.pdf',
  },
  {
    name: 'Arborjet Palm-Jet Palm Nutrition',
    label_url: 'https://arborjet.com/wp-content/uploads/2024/05/PALM-jet-Mg_Website_Label.pdf',
    sds_url: 'https://arborjet.com/wp-content/uploads/2024/05/PALM-jet-Mg_SDS.pdf',
  },
];

// Verbatim condensed EPA-label PPE keyed by exact EPA registration number.
const EPA_LABEL_PPE = [
  { epa: '100-1483', name: 'Advion Insect Granule', ppe: 'Shoes plus socks; add long-sleeved shirt and long pants with hand-held equipment.' },
  { epa: '74578-7', ppe: 'Long-sleeved shirt, long pants, waterproof chemical-resistant gloves, shoes plus socks.' },
  { epa: '74578-6', ppe: 'Long-sleeved shirt, long pants, socks, shoes, gloves, protective eyewear.' },
  { epa: '74578-3', ppe: 'Long-sleeved shirt, long pants, waterproof gloves, shoes plus socks, protective eyewear.' },
  { epa: '74578-10', ppe: 'Long-sleeved shirt, long pants, chemical-resistant gloves (>=14 mil), shoes plus socks, protective eyewear.' },
  { epa: '91234-74', ppe: 'Long-sleeved shirt, long pants, waterproof chemical-resistant gloves, shoes plus socks.' },
  { epa: '91234-401', ppe: 'Long-sleeved shirt, long pants, waterproof chemical-resistant gloves, shoes plus socks, protective eyewear.' },
  { epa: '101563-327', ppe: 'Long-sleeved shirt, long pants, waterproof gloves, shoes plus socks.' },
  { epa: '64405-1', ppe: 'Long-sleeved shirt, long pants, socks, shoes, chemical-resistant gloves (>=14 mil), protective eyewear.' },
  { epa: '59639-226', ppe: 'Long-sleeved shirt, long pants, waterproof chemical-resistant gloves (>=14 mil), shoes plus socks.' },
  { epa: '62719-291', ppe: 'Long-sleeved shirt, long pants, shoes plus socks.' },
  { epa: '12455-79', ppe: 'Long pants, shoes, socks, waterproof gloves (including carcass/unused bait retrieval).' },
  { epa: '62719-542', ppe: 'Non-WPS: long-sleeved shirt, long pants, shoes plus socks, chemical-resistant gloves (>=14 mil).' },
  { epa: '73049-39', ppe: 'Long-sleeved shirt, long pants, waterproof gloves, shoes plus socks, NIOSH R/P particulate respirator.' },
  { epa: '59639-96', ppe: 'Long sleeves/pants; chem-resistant gloves/footwear+socks; chem-resistant apron (mix/load/clean) & overhead headgear.' },
  { epa: '5481-641-101563', ppe: 'Long-sleeved shirt, long pants, shoes plus socks.' },
  { epa: '91234-283', ppe: 'Non-WPS: long sleeves, long pants, shoes plus socks; backpack turf spray requires double-layer clothing & gloves.' },
  { epa: '100-1323', ppe: 'Long-sleeved shirt, long pants, waterproof chemical-resistant gloves, shoes plus socks.' },
  { epa: '10404-120', ppe: 'Long sleeves, long pants, socks, shoes, chemical-resistant gloves; eyewear & NIOSH respirator in enclosed spaces.' },
  { epa: '10404-114', ppe: 'Protective eyewear; avoid contact with eyes or clothing and wash thoroughly after handling.' },
  { epa: '228-631-10404', ppe: 'Long-sleeved shirt, long pants, waterproof chemical-resistant gloves, shoes plus socks.' },
  { epa: '100-1543', ppe: 'Long-sleeved shirt, long pants, shoes plus socks (diluted spray: shirt, pants, socks, shoes).' },
  { epa: '101563-60', ppe: 'Non-WPS: shirt, pants, gloves, shoes plus socks (WPS: long sleeves, long pants, waterproof gloves).' },
  { epa: '1021-2776', ppe: 'Long-sleeved shirt, long pants, shoes plus socks.' },
  { epa: '1021-2574', ppe: 'Enclosed-area handwand/handgun: long-sleeved shirt, long pants, shoes, socks, NIOSH R/P respirator.' },
  { epa: '7969-304', ppe: 'Long-sleeved shirt, long pants, waterproof gloves, shoes plus socks, protective eyewear.' },
  { epa: '83416-1', ppe: 'Long-sleeved shirt, long pants, waterproof gloves, shoes plus socks, protective eyewear.' },
  { epa: '62719-175', ppe: 'Long-sleeved shirt, long pants, shoes plus socks.' },
  { epa: '101563-388', ppe: 'Long-sleeved shirt, long pants, socks, shoes, gloves.' },
  { epa: '53883-279', ppe: 'Long sleeves/pants, shoes/socks, waterproof gloves; eyewear (rodding/sub-slab/unvented), NIOSH respirator (unvented).' },
  { epa: '7969-210', ppe: 'Long sleeves/pants, shoes/socks, waterproof gloves; eyewear (rodding/sub-slab/unvented), NIOSH respirator (unvented).' },
  { epa: '101563-196', ppe: 'Long-sleeved shirt, long pants, chemical-resistant gloves (>=14 mil), shoes plus socks.' },
  { epa: '12455-132', ppe: 'Long-sleeved shirt, long pants, shoes plus socks, gloves (waterproof gloves for carcass/unused bait retrieval).' },
  { epa: '8033-106-1001', ppe: 'Long-sleeved shirt, long pants, shoes plus socks, chemical-resistant gloves (>=14 mil).' },
  { epa: '100-1534', ppe: 'Long-sleeved shirt, long pants, shoes plus socks.' },
  // EPA labels that genuinely carry Hazards to Humans washing/avoidance only (no formal PPE block):
  { epa: '100-1498', ppe: 'No formal label PPE; avoid eye/skin/clothing contact and wash hands thoroughly after handling.' },
  { epa: '100-1484', ppe: 'No formal label PPE; avoid eye/skin/clothing contact and wash hands thoroughly after handling.' },
  { epa: '2724-375', ppe: 'No formal label PPE; avoid eye/skin/clothing contact and wash hands thoroughly after handling.' },
  { epa: '432-1532', ppe: 'No formal label PPE; avoid eye/skin/clothing contact and wash hands thoroughly after handling.' },
  { epa: '101563-143', ppe: 'No formal label PPE; avoid eye/skin/clothing contact and wash hands thoroughly after handling.' },
  { epa: '6218-87', ppe: 'No formal label PPE; avoid breathing dust, avoid eye/clothing contact, wash thoroughly after handling.' },
  { epa: '53883-335', ppe: 'No formal label PPE; wash hands thoroughly with soap and water after handling.' },
  { epa: '499-557', ppe: 'No formal label PPE; avoid eye/clothing contact and wash hands thoroughly after handling.' },
  { epa: '10404-89', ppe: 'No formal label PPE; avoid skin/eye/clothing contact and dust, wash thoroughly after handling.' },
];

const LESCO_GRANULAR_SDS_PPE = 'Protective eyewear, protective gloves, protective clothing; dust respirator if dusty (per SDS).';
const ARBORJET_GOGGLES_SHIELD_SDS_PPE = 'Splash goggles/face shield, chem-resistant gloves; fitted approved particulate respirator per risk check (per SDS).';
const MN_JET_FE_SDS_PPE = 'Chemical splash goggles, chem-resistant gloves; fitted approved particulate respirator per risk check (per SDS).';
const NON_EPA_REG_VALUES = ['', 'N/A', 'n/a', 'None', 'NONE', 'Exempt', 'EXEMPT', 'FIFRA 25(b)'];

// Non-EPA adjuvants & fertilizers keyed by exact catalog name.
const NON_EPA_PPE = [
  {
    name: 'LESCO 90/10 Nonionic Surfactant',
    ppe: 'Long-sleeved shirt, long pants, chemical-resistant gloves, shoes plus socks.',
  },
  {
    name: 'LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer',
    ppe: LESCO_GRANULAR_SDS_PPE,
  },
  {
    name: 'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer',
    ppe: LESCO_GRANULAR_SDS_PPE,
  },
  {
    name: 'LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)',
    ppe: LESCO_GRANULAR_SDS_PPE,
  },
  {
    name: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)',
    ppe: LESCO_GRANULAR_SDS_PPE,
  },
  {
    name: 'LESCO 13-0-13 60% PolyPlus Landscape',
    ppe: LESCO_GRANULAR_SDS_PPE,
  },
  {
    name: 'LESCO Black Out 0-0-24 AM Spar-TECH',
    ppe: LESCO_GRANULAR_SDS_PPE,
  },
  {
    name: 'LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag',
    ppe: LESCO_GRANULAR_SDS_PPE,
  },
  {
    name: 'Sequestar 6% Fe EDDHA Soluble Micronutrient',
    ppe: 'Protective eyewear with side shields (or goggles), chemical-resistant gloves, protective clothing (per SDS).',
  },
  {
    name: 'Southern Ag Manganese Sulfate',
    ppe: 'Protective eyewear (or chemical goggles), protective gloves, dust mask/respirator (per SDS).',
  },
  { name: 'Arborjet NUTRIROOT 1 gal', ppe: ARBORJET_GOGGLES_SHIELD_SDS_PPE },
  { name: 'Arborjet NUTRIROOT 1 qt', ppe: ARBORJET_GOGGLES_SHIELD_SDS_PPE },
  { name: 'Arborjet NUTRIROOT 2.5 gal', ppe: ARBORJET_GOGGLES_SHIELD_SDS_PPE },
  { name: 'ArborJet Mn-Jet Fe Micros', ppe: MN_JET_FE_SDS_PPE },
  { name: 'Arborjet Palm-Jet Palm Nutrition', ppe: ARBORJET_GOGGLES_SHIELD_SDS_PPE },
];

async function hasAuditTable(knex) {
  return knex.schema.hasTable('audit_log');
}

async function logChange(knex, runId, step, productId, metadata) {
  if (!(await hasAuditTable(knex))) return;
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action: `${ACTION_PREFIX}:${step}`,
    resource_type: 'products_catalog',
    resource_id: String(productId),
    metadata: { migration: MIGRATION, run_id: runId, ...metadata },
    critical: true,
    trx: knex,
  });
}

async function backfillNullField(knex, runId, whereClause, col, value, step, { hasActive = false, nonEpaOnly = false, hasEpa = false } = {}) {
  if (!value) return;
  const query = knex('products_catalog').where(whereClause).whereNull(col);
  if (hasActive) query.where({ active: true });
  if (nonEpaOnly && hasEpa) {
    query.where(function nonEpaFilter() {
      this.whereNull('epa_reg_number').orWhereIn('epa_reg_number', NON_EPA_REG_VALUES);
    });
  }
  const rows = await query.update({ [col]: value, updated_at: knex.fn.now() }).returning('id');
  for (const row of rows) {
    await logChange(knex, runId, step, row?.id ?? row, { col, value });
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  if (!(await hasAuditTable(knex))) {
    throw new Error(`[${MIGRATION}] audit_log table is required before backfilling products_catalog`);
  }
  const hasPpe = await knex.schema.hasColumn('products_catalog', 'ppe_text');
  const hasLabel = await knex.schema.hasColumn('products_catalog', 'label_url');
  const hasSds = await knex.schema.hasColumn('products_catalog', 'sds_url');
  const hasActive = await knex.schema.hasColumn('products_catalog', 'active');
  const hasEpa = await knex.schema.hasColumn('products_catalog', 'epa_reg_number');
  const runId = crypto.randomUUID();

  if (hasLabel || hasSds) {
    for (const entry of DOC_BACKFILL) {
      if (hasLabel && entry.label_url) {
        await backfillNullField(knex, runId, { name: entry.name }, 'label_url', entry.label_url, 'doc', { hasActive, nonEpaOnly: true, hasEpa });
      }
      if (hasSds && entry.sds_url) {
        await backfillNullField(knex, runId, { name: entry.name }, 'sds_url', entry.sds_url, 'doc', { hasActive, nonEpaOnly: true, hasEpa });
      }
    }
  }

  if (hasPpe) {
    for (const { epa, name, ppe } of EPA_LABEL_PPE) {
      const whereClause = name ? { epa_reg_number: epa, name } : { epa_reg_number: epa };
      await backfillNullField(knex, runId, whereClause, 'ppe_text', ppe, 'ppe_epa', { hasActive });
    }
    for (const { name, ppe } of NON_EPA_PPE) {
      await backfillNullField(knex, runId, { name }, 'ppe_text', ppe, 'ppe_non_epa', { hasActive, nonEpaOnly: true, hasEpa });
    }
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await hasAuditTable(knex))) return;
  const allLogs = await knex('audit_log')
    .where('action', 'like', `${ACTION_PREFIX}:%`)
    .orderBy('created_at', 'desc');
  if (!allLogs.length) return;
  const parse = (m) => (typeof m === 'string' ? JSON.parse(m) : m) || {};
  const reverted = new Set(allLogs.filter((r) => r.action === `${ACTION_PREFIX}:down`).map((r) => parse(r.metadata).run_id));
  const activeLogs = allLogs.filter((r) => r.action !== `${ACTION_PREFIX}:down` && !reverted.has(parse(r.metadata).run_id));
  if (!activeLogs.length) return;
  const latestRunId = parse(activeLogs[0].metadata).run_id;
  const runLogs = activeLogs.filter((row) => parse(row.metadata).run_id === latestRunId);
  const ALLOWED_COLS = new Set(['ppe_text', 'label_url', 'sds_url']);
  for (const row of runLogs) {
    const meta = parse(row.metadata);
    if (!ALLOWED_COLS.has(meta.col)) continue;
    await knex('products_catalog')
      .where({ id: row.resource_id, [meta.col]: meta.value })
      .update({ [meta.col]: null, updated_at: knex.fn.now() });
  }
  await logChange(knex, latestRunId, 'down', latestRunId || MIGRATION, { reverted_count: runLogs.length });
};

exports._CONSTANTS = {
  MIGRATION,
  ACTION_PREFIX,
  DOC_BACKFILL,
  EPA_LABEL_PPE,
  NON_EPA_PPE,
};
