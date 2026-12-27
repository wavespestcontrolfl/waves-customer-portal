/**
 * Ten products the Diagnose answers can name that were not on the product list (owner 2026-12-27: "build it"). Each is added hidden
 * from technicians. Names, actives and EPA numbers are from EPA's own label copies, read 2026-12-27. Florida's public registration
 * list was read by hand the same day; what it said is on each row. A product that is not on that list must stay hidden.
 *
 * No amount, price or safety sheet is on these rows: the Diagnose answers carry the checked amounts. A product the office already
 * added is left alone. down() is a no-op: the rows are admin-editable.
 */
const TAG = 'migration:20261227190000';
const READ_AT = '2026-12-27T12:00:00.000Z';
const READ_BY = 'label-check-2026-12-27';
const LABELS = 'https://www3.epa.gov/pesticides/chem_search/ppls/';
const LISTED = 'On Florida\'s registration list, read 2026-12-27.';
const NOT_LISTED = 'NOT on Florida\'s registration list, read 2026-12-27. Keep hidden from technicians.';
const listedAs = (old) => `On Florida's registration list under its older number ${old}, read 2026-12-27. The new number is not listed yet.`;

const PRODUCTS = [
  { name: 'Kieserite', category: 'fertilizer', product_type: 'fertilizer', active_ingredient: 'Magnesium sulfate monohydrate', label_source_note: 'Fertilizer: no EPA number and no pesticide registration.' },
  { name: 'Extinguish Plus', category: 'insecticide', active_ingredient: 'Hydramethylnon 0.365% + S-methoprene 0.250%', epa_reg_number: '2724-496', file: '002724-00496-20240313.pdf', signal_word: 'Caution', label_source_note: LISTED },
  { name: 'PT Wasp-Freeze II', category: 'insecticide', active_ingredient: 'Prallethrin 0.1%', epa_reg_number: '499-550', file: '000499-00550-20260226.pdf', signal_word: 'Caution', label_source_note: LISTED },
  { name: 'PT Alpine Fly Bait', category: 'insecticide', active_ingredient: 'Dinotefuran 1.0%', epa_reg_number: '499-568', file: '000499-00568-20140218.pdf', label_source_note: LISTED },
  { name: 'CimeXa Insecticide Dust', category: 'insecticide', active_ingredient: 'Silicon dioxide (amorphous silica) 92.1%', epa_reg_number: '73079-12', file: '073079-00012-20160601.pdf', signal_word: 'Caution', label_source_note: LISTED },
  { name: 'Maxforce Complete Granular Insect Bait', category: 'insecticide', active_ingredient: 'Hydramethylnon 1.0%', epa_reg_number: '101563-45', file: '101563-00045-20261022.pdf', signal_word: 'Caution', label_source_note: listedAs('432-1255') },
  { name: 'Xonerate 2SC Herbicide', category: 'herbicide', active_ingredient: 'Amicarbazone 23.25%', epa_reg_number: '101563-365', file: '000279-03621-20220106.pdf', signal_word: 'Caution', label_source_note: listedAs('279-3621') },
  { name: 'Ferroxx Slug & Snail Bait', category: 'insecticide', active_ingredient: 'Sodium ferric EDTA 5.0%', epa_reg_number: '67702-33', file: '067702-00033-20230712.pdf', signal_word: 'Caution', label_source_note: NOT_LISTED },
  { name: 'Summit Mosquito Bits', category: 'insecticide', active_ingredient: 'Bacillus thuringiensis israelensis 2.86%', epa_reg_number: '6218-73', file: '006218-00073-20110114.pdf', signal_word: 'Caution', label_source_note: NOT_LISTED },
  { name: 'Avenue South Broadleaf Herbicide', category: 'herbicide', active_ingredient: '2,4-D 7.28% + dicamba 2.06% + penoxsulam 0.70% + sulfentrazone 0.70%', epa_reg_number: '2217-996', file: '002217-00996-20231025.pdf', signal_word: 'Caution', label_source_note: `${NOT_LISTED} The same formula is listed as LESCO Momentum Southern, 2217-996-10404.` },
];
const HIDDEN = {
  active: true, tech_selectable: false, restricted_use: false, bid_list: false, needs_pricing: true, auto_reorder_enabled: false,
  customer_visibility: 'internal_only', content_status: 'draft', rate_public_visibility: 'hidden',
  approved_for_public_page: false, approved_for_estimate_packet: false, approved_for_service_report: false,
};
const labelOf = (file) => (file ? {
  label_url: `${LABELS}${file}`, label_source_url: `${LABELS}${file}`, label_version: `EPA PPLS ${file}`, label_verified_at: READ_AT, label_verified_by: READ_BY,
} : {});

// Already on the list by name, or by the first two parts of its EPA number (a distributor's copy carries a third).
async function onTheList(knex, { name, epa_reg_number: epa }) {
  const rows = knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]);
  return epa ? rows.orWhereRaw("(string_to_array(epa_reg_number, '-'))[1:2] = string_to_array(?, '-')", [epa]).first('id') : rows.first('id');
}

exports.up = async function up(knex) {
  for (const { file, ...product } of PRODUCTS) {
    if (await onTheList(knex, product)) continue;
    const [row] = await knex('products_catalog').insert({ product_type: 'pesticide', ...product, ...labelOf(file), ...HIDDEN }).returning('id');
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `${TAG}:product_added`, resource_type: 'products_catalog', resource_id: String(row.id),
      metadata: { product: product.name, epa: product.epa_reg_number || null, florida: product.label_source_note }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};

exports.PRODUCTS = PRODUCTS;
