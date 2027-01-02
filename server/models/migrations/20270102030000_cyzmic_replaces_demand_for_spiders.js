/**
 * Cyzmic CS takes Demand CS's place on the spider card (owner 2027-01-02,
 * docs/design/decisions/2027-01-02-cyzmic-replaces-demand-for-spiders.md). Same active and strength, 9.7% lambda-cyhalothrin.
 *
 * 1. Never in one tank with Onslaught FastCap or Crosscheck, as Demand is (20261230040000). A pair that has a rule keeps it.
 * 2. A price finding may say "buy Cyzmic CS": it is its own product, and the yearly count adds it to Demand.
 * 3. Its pack becomes the 32 fl oz bottle both prices on file are for. The row said 1 gal. The price for an ounce stays.
 *
 * Nothing is ordered and no stock is counted. Demand CS stays in the catalog and on old reports.
 * down() removes the two rules while they are as written here. The pack is a data correction and stays (audit_log has the old one).
 */
const MIGRATION = '20270102030000_cyzmic_replaces_demand_for_spiders';
const CYZMIC = { name: 'Cyzmic CS', active: true };
const PAIR = { product_name: 'Demand CS', generic_name: 'Cyzmic CS' };
const OLD_PACK = { container_size: '1 gal', unit_size_oz: 128 };
const NEW_PACK = { container_size: '32 fl oz', unit_size_oz: 32 };
const RULE = {
  verdict: 'never', reason: 'Same kind of product. Use one.',
  source: 'server/config/protocols.json pest: "Use Onslaught FastCap, Cyzmic CS or Crosscheck, never two in one tank."',
};

const audit = (knex, step, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${step}`, resource_type: type, resource_id: String(id), metadata: { migration: MIGRATION, ...metadata }, critical: true, trx: knex,
});

async function pairsWith(knex, cyzmic) {
  const others = await knex('products_catalog').where({ active: true }).whereRaw('LOWER(name) IN (?, ?)', ['onslaught fastcap', 'lesco crosscheck plus']).select('id', 'name');
  return others.map(({ id, name }) => {
    const [a, b] = [String(id), String(cyzmic.id)].sort();
    return { name, rule: { product_a_id: a, product_b_id: b, ...RULE } };
  });
}

exports.up = async function up(knex) {
  const cyzmic = await knex('products_catalog').where(CYZMIC).first('id', 'name');
  if (!cyzmic) return;
  for (const { name, rule } of await pairsWith(knex, cyzmic)) {
    const { rows } = await knex.raw(
      `INSERT INTO product_mix_rules (product_a_id, product_b_id, verdict, reason, source, jar_test_required, active)
       VALUES (?, ?, ?, ?, ?, false, true)
       ON CONFLICT (product_a_id, product_b_id) WHERE product_b_id IS NOT NULL DO NOTHING RETURNING id`,
      [rule.product_a_id, rule.product_b_id, rule.verdict, rule.reason, rule.source],
    );
    if (rows.length) await audit(knex, 'mix_rule', 'product_mix_rules', rows[0].id, { products: [cyzmic.name, name] });
  }
  await knex('approved_product_generics').where({ ...PAIR, active: true }).update({ buy_ok: true, updated_at: knex.fn.now() });
  const resized = await knex('products_catalog').where({ id: cyzmic.id, ...OLD_PACK }).update({ ...NEW_PACK, updated_at: knex.fn.now() });
  if (!resized) return;
  await require('../../routes/admin-inventory').recalcBestPrice(cyzmic.id, knex);
  await audit(knex, 'pack', 'products_catalog', cyzmic.id, { product: cyzmic.name, before: OLD_PACK, after: NEW_PACK });
};

exports.down = async function down(knex) {
  const cyzmic = await knex('products_catalog').where(CYZMIC).first('id', 'name');
  if (!cyzmic) return;
  for (const { rule } of await pairsWith(knex, cyzmic)) await knex('product_mix_rules').where({ ...rule, active: true, version: 1 }).del();
  await knex('approved_product_generics').where(PAIR).update({ buy_ok: false });
};
