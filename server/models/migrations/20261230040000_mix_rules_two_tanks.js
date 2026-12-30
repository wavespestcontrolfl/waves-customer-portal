// Mix rules the pest program already follows (owner 2026-12-30: keep them in two tanks). Editable on Services, Mixing, Safety.
//
// 1. Taurus SC, and its generic Navigator SC, never with LESCO Crosscheck Plus. The label lets Taurus go 1 ft up and 1 ft out; the
//    program sprays Crosscheck 6 ft out. One tank would put Taurus where its label does not.
// 2. Onslaught FastCap, Demand CS and Crosscheck: never two in one tank.
//
// A product missing from the catalog skips its rule. A pair that already has a rule keeps it. One critical audit_log event per rule
// added. down() removes a rule only while it is as written here.
const MIGRATION = '20261230040000_mix_rules_two_tanks';
const LOG = '[20261230040000]';

const TAURUS = ['Taurus SC'];
const NAVIGATOR = ['Navigator SC'];
const CROSSCHECK = ['LESCO Crosscheck Plus'];
const DEMAND = ['Demand CS'];
const ONSLAUGHT = ['Onslaught FastCap', 'Onslaught Fastcap'];
const PROGRAM = 'server/config/protocols.json pest';
const BAND = {
  reason: 'Taurus goes 1 ft up and 1 ft out. Crosscheck goes 6 ft out. Use two tanks, or rinse between.',
  source: `${PROGRAM}: "apply Taurus SC 1 ft up x 1 ft out foundation band ... then LESCO Crosscheck Plus 6 ft band with FlowZone (two tanks or rinse between"; Taurus SC label (EPA 53883-279): "to an area one foot up and one foot out from where the ground meets the foundation"`,
};
const NAVIGATOR_BAND = { ...BAND, reason: BAND.reason.replace('Taurus', 'Navigator') };
const ONE_ONLY = { reason: 'Same kind of product. Use one.', source: `${PROGRAM}: "Use Onslaught FastCap, Demand CS or Crosscheck, never two in one tank."` };
const RULES = [
  { a: TAURUS, b: CROSSCHECK, ...BAND },
  { a: NAVIGATOR, b: CROSSCHECK, ...NAVIGATOR_BAND },
  { a: DEMAND, b: CROSSCHECK, ...ONE_ONLY },
  { a: ONSLAUGHT, b: CROSSCHECK, ...ONE_ONLY },
  { a: ONSLAUGHT, b: DEMAND, ...ONE_ONLY },
];

// An exact active name, else exactly one active name that starts with the first entry.
async function findProduct(knex, names) {
  for (const name of names) {
    const rows = await knex('products_catalog').where({ name, active: true }).select('id', 'name');
    if (rows.length === 1) return rows[0];
  }
  const rows = await knex('products_catalog').where('name', 'ilike', `${names[0]}%`).andWhere({ active: true }).select('id', 'name');
  return rows.length === 1 ? rows[0] : null;
}

async function ready(knex) {
  for (const table of ['products_catalog', 'product_mix_rules', 'audit_log']) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

async function record(knex, step, id, metadata) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:${step}`, resource_type: 'product_mix_rules', resource_id: String(id),
    metadata: { migration: MIGRATION, ...metadata }, critical: true, trx: knex,
  });
}

async function eachPair(knex, work) {
  for (const { a, b, reason, source } of RULES) {
    const [first, second] = [await findProduct(knex, a), await findProduct(knex, b)];
    if (!first || !second) {
      console.log(`${LOG} skipped: ${a[0]} + ${b[0]} is not in the catalog`);
      continue;
    }
    const [low, high] = [String(first.id), String(second.id)].sort();
    await work({ product_a_id: low, product_b_id: high, verdict: 'never', reason, source }, [first.name, second.name]);
  }
}

exports.up = async function up(knex) {
  if (!(await ready(knex))) return;
  await eachPair(knex, async (rule, products) => {
    const { rows } = await knex.raw(
      `INSERT INTO product_mix_rules (product_a_id, product_b_id, verdict, reason, source, jar_test_required, active)
       VALUES (?, ?, ?, ?, ?, false, true)
       ON CONFLICT (product_a_id, product_b_id) WHERE product_b_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [rule.product_a_id, rule.product_b_id, rule.verdict, rule.reason, rule.source],
    );
    if (rows.length) await record(knex, 'up', rows[0].id, { products, verdict: rule.verdict });
    console.log(`${LOG} up: ${products.join(' + ')} ${rows.length ? 'added' : 'already has a rule, kept'}`);
  });
};

exports.down = async function down(knex) {
  if (!(await ready(knex))) return;
  await eachPair(knex, async (rule, products) => {
    const removed = await knex('product_mix_rules').where({ ...rule, active: true, version: 1 }).del().returning('id');
    if (removed.length) await record(knex, 'down', removed[0].id || removed[0], { products });
  });
};

exports._RULES = RULES;
