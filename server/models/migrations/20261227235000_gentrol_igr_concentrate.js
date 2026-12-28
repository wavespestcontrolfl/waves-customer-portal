/**
 * Gentrol IGR Concentrate is its own product again, beside Gentrol Complete EC3 (owner 2026-12-27: "we do use both").
 *
 * On October 25 the one Gentrol row became Complete EC3. The two are different products: the Concentrate is 9% (S)-hydroprene,
 * EPA 2724-351, 1 fl oz a gallon; Complete EC3 also carries a pyrethroid and mixes stronger. The row takes back the name
 * "Gentrol IGR", which the rate card, report wording and picture still know as the Concentrate, with the wording it had until then.
 *
 * - Label facts are from the maker's label (October 2017), read again 2026-12-27.
 * - Its stock is his bottle, judged from his video: a little under 60% of 16 fl oz, about 9.5 fl oz. Complete EC3's stock is not touched.
 * - The name "Gentrol IGR" stops pointing at Complete EC3 and points here. Past visits keep the product they were recorded with.
 *
 * Skipped when a row already has this name or EPA number. down() is a no-op: the row can hold stock, visits or edits by then.
 */
const MIGRATION = '20261227235000_gentrol_igr_concentrate';
const NAME = 'Gentrol IGR';
const EPA = '2724-351';
const ZOECON = 'https://www.zoecon.com/-/media/project/oneweb/zoecon/files/product-labels';
const ON_HAND = 9.5;

const ROW = {
  name: NAME, manufacturer: 'Zoecon', category: 'IGR', product_type: 'pesticide', active_ingredient: '(S)-Hydroprene 9.0%', moa_group: 'Group 7A',
  formulation: 'emulsifiable concentrate', epa_reg_number: EPA, signal_word: 'Caution', restricted_use: false, mixing_order_category: 'ec_ew',
  default_rate: '1', default_unit: 'fl_oz/gal', container_size: '16 fl oz', inventory_unit: 'fl_oz', inventory_on_hand: ON_HAND,
  label_url: `${ZOECON}/specimen/gentrol-igr-concentrate-specimen-label.pdf`, sds_url: `${ZOECON}/sds/gentrol-igr-concentrate-sds.pdf`,
  label_verified_at: '2026-12-27T23:30:00.000Z', label_verified_by: 'label-check-2026-12-27',
  label_source_note: 'Gentrol IGR Concentrate, maker\'s label of October 2017: 1 fl oz to 1 gallon, 1 gallon per 1,500 sq ft, use the mix within 48 hours.',
  reentry_text: 'Keep people and pets off treated areas until sprays have dried completely.',
  service_report_summary: 'An insect growth regulator: rather than a quick knockdown, it prevents immature insects from developing into breeding adults, breaking the life cycle over the following weeks.',
  customer_precaution_summary: 'Per the product label: keep people and pets off treated areas until sprays have dried.',
  reentry_summary: 'Do not allow people or pets to enter the treated area until sprays have dried.',
  approved_for_service_report: true, approved_for_public_page: false, approved_for_estimate_packet: false, customer_visibility: 'internal_only',
  active: true, tech_selectable: true, needs_pricing: true, auto_reorder_enabled: false,
};

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_aliases', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const listed = await knex('products_catalog').whereRaw('LOWER(name) LIKE ?', ['gentrol igr%']).orWhere({ epa_reg_number: EPA }).first('name');
  if (listed) {
    console.warn(`[${MIGRATION}] already listed as "${listed.name}", nothing added`);
    return;
  }
  const [{ id }] = await knex('products_catalog').insert({
    ...ROW, target_pests: JSON.stringify(['German cockroaches', 'American cockroaches']), service_lines: JSON.stringify(['pest']),
  }).returning('id');
  await knex('product_inventory_movements').insert({
    product_id: id, movement_type: 'correction', quantity: ON_HAND, unit: 'fl_oz', stock_before: null, stock_after: ON_HAND,
    metadata: { source: 'owner_count_via_claude', reason: 'Judged from the owner\'s video: a little under 60% of a 16 fl oz bottle', setTotal: ON_HAND, delta: ON_HAND },
  });
  const moved = await knex('product_aliases').whereRaw('LOWER(alias_name) = LOWER(?)', [NAME]).update({ product_id: id, updated_at: knex.fn.now() });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'products_catalog', resource_id: String(id),
    metadata: { migration: MIGRATION, product: NAME, epa: EPA, on_hand: ON_HAND, aliases_moved: moved }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
