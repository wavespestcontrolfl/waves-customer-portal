// Superseding safety & placement guard migration for 20261202040000_products_public_rolodex_sync:
// 1. Replaces Tomcat Bait Chunx crack-and-crevice wording with locked, anchored EVO bait station copy
//    (matching Waves rodent protocol) and clarifies Advion Evolution cockroach gel crack-and-crevice copy.
// 2. Pins reviewed label URLs for all 16 active Batch-1 EPA pesticides so any unreviewed label edit
//    blocks public promotion.
// 3. Extends fixed-duration detection (hyphenated like "30-minute" and spelled-out like "eight hours")
//    across every customer-facing safety field, demoting any non-compliant row to portal_only/draft.
//
// down() is a documented no-op because products_catalog rows are admin-editable.

const { recordAuditEvent } = require('../../services/audit-log');
const syncMigration = require('./20261202040000_products_public_rolodex_sync');

const MIGRATION = '20261202041000_products_public_rolodex_safety_guards';
const AUDIT_ACTION = `migration:${MIGRATION}:safety_guard`;
const LOG = '[20261202041000]';

const COPY_CORRECTIONS = {
  'Tomcat Bait Chunx with Bromethalin': {
    priorReentry: 'Secured inside locked tamper-resistant stations or targeted cracks and crevices inaccessible to children and pets.',
    priorPet: 'Do not open, move, or disturb bait stations or crack-and-crevice placements; contact a veterinarian promptly if tamper-resistant stations are ever breached.',
    reentry_text: 'Always secured inside locked, anchored, tamper-resistant EVO bait stations wherever children, pets, or wildlife could reach it.',
    pet_kid_guidance_text: 'Always sealed inside a locked, anchored, tamper-resistant EVO bait station, never loose; do not open, move, or disturb stations, and contact a veterinarian at once if bait is ever breached.',
  },
  'Advion Evolution Cockroach Gel Bait': {
    priorReentry: 'Secured inside locked tamper-resistant stations or targeted cracks and crevices inaccessible to children and pets.',
    priorPet: 'Do not open, move, or disturb bait stations or crack-and-crevice placements; contact a veterinarian promptly if tamper-resistant stations are ever breached.',
    reentry_text: 'Placed into concealed cracks, crevices, and voids away from accessible contact surfaces.',
    pet_kid_guidance_text: 'Applied inside targeted cracks and crevices out of reach of children, pets, and food-prep surfaces; follow any site notes on your service report.',
  },
};

const BATCH1_REVIEWED_LABELS = {
  'Armada 50 WDG': 'https://www3.epa.gov/pesticides/chem_search/ppls/101563-00142-20250724.pdf',
  'Cyzmic CS': 'https://www3.epa.gov/pesticides/chem_search/ppls/053883-00389-20260731.pdf',
  'Demand CS': 'https://www3.epa.gov/pesticides/chem_search/ppls/000100-01066-20260128.pdf',
  'Drive XLR8 Post Emergent Liquid Herbicide': 'https://www3.epa.gov/pesticides/chem_search/ppls/007969-00272-20191101.pdf',
  'Heritage G': 'https://assets.greencastonline.com/pdf/labels/SCP%201323A-L6A%201125.pdf',
  'LESCO Crosscheck Plus': 'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/d00001542-label/d00001542-label.pdf',
  'LESCO Stonewall 0-0-7': 'https://www3.epa.gov/pesticides/chem_search/ppls/010404-00089-20200729.pdf',
  'Medallion SC': 'https://www3.epa.gov/pesticides/chem_search/ppls/000100-01448-20220202.pdf',
  'Pillar G Intrinsic': 'https://www3.epa.gov/pesticides/chem_search/ppls/007969-00304-20240424.pdf',
  'Scion Insecticide': 'https://bynder.envu.com/asset/26d0a78e-4acd-469c-a189-cc799ef09929/Digital_PPM_Scion_UVX_Technology_Label_NA_US_EN.pdf',
  'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide': 'https://www3.epa.gov/pesticides/chem_search/ppls/081880-00024-20200828.pdf',
  'Summit Mosquito Dunk Tablets': 'https://summitchemical.com/wp-content/uploads/2026/10/Dunks-6218-87-SPECIMEN_LABEL-10-2026.pdf',
  'Termidor Foam': 'https://www3.epa.gov/pesticides/chem_search/ppls/000499-00563-20160411.pdf',
  'Topchoice Granular Insecticide': 'https://www3.epa.gov/pesticides/chem_search/ppls/000432-01217-20180320.pdf',
  'Trelona ATBS Bait Station': 'https://www.domyown.com/msds/Trelona_Compressed_Termite_Bait_Label_2020.pdf',
  'Vendetta Plus': 'https://mgk.com/product_docs/14976/ldDP2003.pdf',
};

const SAFE_CLAIM_RE = /\b(?:safe|safely|pet[-\s]?safe|child[-\s]?safe|kid[-\s]?safe|family[-\s]?safe|harmless|risk[-\s]?free|non[-\s]?toxic|epa[-\s]?approved)\b/i;
const EXTENDED_TIME_RE = /\b(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|twenty(?:[-\s]?four)?|thirty|forty(?:[-\s]?eight)?|sixty|half(?:\s+an?)?|an?)[-\s]+(?:minutes?|mins?|hours?|hrs?|seconds?|secs?|days?)\b/i;
const CANDIDATE_COLS = [
  'epa_reg_number', 'signal_word', 'label_url', 'sds_url',
  'public_summary', 'customer_safety_summary', 'reentry_text', 'pet_kid_guidance_text',
  'customer_visibility', 'content_status', 'approved_for_public_page',
];

const hasText = (val) => Boolean(val && String(val).trim());

function hasExtendedCompliantCopy(row) {
  const fields = [
    row.public_summary,
    row.customer_safety_summary,
    row.reentry_text,
    row.pet_kid_guidance_text,
  ];
  return fields.every((val) => !hasText(val) || (!SAFE_CLAIM_RE.test(val) && !EXTENDED_TIME_RE.test(val)));
}

function hasVerifiedPublicState(row, item) {
  if (!hasExtendedCompliantCopy(row)) return false;
  const pinnedLabel = BATCH1_REVIEWED_LABELS[item.name] || item.verifiedLabelUrl;
  if (pinnedLabel && row.label_url !== pinnedLabel) return false;
  if (item.expectedEpa && String(row.epa_reg_number || '').trim() !== item.expectedEpa) return false;
  return true;
}

function applyCopyPatch(row, availableCols, patch, before, after) {
  const fix = COPY_CORRECTIONS[row.name];
  if (!fix) return;
  if (availableCols.has('reentry_text') && (row.reentry_text == null || row.reentry_text === fix.priorReentry)) {
    patch.reentry_text = fix.reentry_text;
    before.reentry_text = row.reentry_text ?? null;
    after.reentry_text = fix.reentry_text;
  }
  if (availableCols.has('pet_kid_guidance_text') && (row.pet_kid_guidance_text == null || row.pet_kid_guidance_text === fix.priorPet)) {
    patch.pet_kid_guidance_text = fix.pet_kid_guidance_text;
    before.pet_kid_guidance_text = row.pet_kid_guidance_text ?? null;
    after.pet_kid_guidance_text = fix.pet_kid_guidance_text;
  }
}

function applyDemotionIfInvalid(effective, item, availableCols, patch, before, after) {
  const currentlyPublic = (
    effective.approved_for_public_page === true ||
    effective.customer_visibility === 'public' ||
    effective.content_status === 'approved_for_public' ||
    effective.content_status === 'approved_for_public_page'
  );
  if (!currentlyPublic || hasVerifiedPublicState(effective, item)) return;
  if (availableCols.has('customer_visibility') && effective.customer_visibility !== 'portal_only') {
    patch.customer_visibility = 'portal_only';
    before.customer_visibility = effective.customer_visibility ?? null;
    after.customer_visibility = 'portal_only';
  }
  if (availableCols.has('content_status') && effective.content_status !== 'draft') {
    patch.content_status = 'draft';
    before.content_status = effective.content_status ?? null;
    after.content_status = 'draft';
  }
  if (availableCols.has('approved_for_public_page') && effective.approved_for_public_page !== false) {
    patch.approved_for_public_page = false;
    before.approved_for_public_page = effective.approved_for_public_page ?? null;
    after.approved_for_public_page = false;
  }
}

async function hasTables(knex, tables) {
  for (const table of tables) {
    if (!(await knex.schema.hasTable(table))) return false;
  }
  return true;
}

exports.up = async function up(knex) {
  if (!(await hasTables(knex, ['products_catalog', 'audit_log']))) return;

  const availableCols = new Set();
  for (const col of CANDIDATE_COLS) {
    if (await knex.schema.hasColumn('products_catalog', col)) availableCols.add(col);
  }
  const selectCols = Array.from(new Set(['id', 'name', ...availableCols]));
  let updated = 0;

  for (const item of syncMigration.ITEMS.filter((it) => it.vis === 'public')) {
    const matchWhere = item.expectedEpa
      ? { name: item.name, active: true, epa_reg_number: item.expectedEpa }
      : { name: item.name, active: true };
    const rows = await knex('products_catalog').where(matchWhere).select(...selectCols).forUpdate();
    if (rows.length > 1) throw new Error(`${LOG} ambiguous active rows (${rows.length}) for "${item.name}"`);
    if (rows.length === 0) continue;

    const row = rows[0];
    const patch = {};
    const before = {};
    const after = {};
    applyCopyPatch(row, availableCols, patch, before, after);
    applyDemotionIfInvalid({ ...row, ...patch }, item, availableCols, patch, before, after);
    if (Object.keys(patch).length === 0) continue;

    patch.updated_at = knex.fn.now();
    await knex('products_catalog').where({ id: row.id }).update(patch);
    await recordAuditEvent({
      actor_type: 'system',
      action: AUDIT_ACTION,
      resource_type: 'products_catalog',
      resource_id: String(row.id),
      metadata: { migration: MIGRATION, name: item.name, before, after },
      critical: true,
      trx: knex,
    });
    updated += 1;
  }

  console.log(`${LOG} safety guards applied: updated=${updated}`);
};

// Documented no-op: products_catalog rows are admin-editable after deployment.
exports.down = async function down() {};

exports.MIGRATION = MIGRATION;
exports.AUDIT_ACTION = AUDIT_ACTION;
exports.COPY_CORRECTIONS = COPY_CORRECTIONS;
exports.BATCH1_REVIEWED_LABELS = BATCH1_REVIEWED_LABELS;
exports.hasExtendedCompliantCopy = hasExtendedCompliantCopy;
exports.hasVerifiedPublicState = hasVerifiedPublicState;
