'use strict';

// Mosquito visits after Suspend PolyZone (owner 2026-12-31, "do the third plan"): Adjourn SC with Tekko Pro on the first visit, then
// LESCO Crosscheck Plus alone, and Adjourn where bifenthrin went down too lately (services/mosquito-rotation.js). Both are deltamethrin
// 4.75%; Adjourn's label (EPA 91234-243, accepted 2026-09-29, page 11) treats mosquitoes at the same rates, 21 days apart.
//
// This gives Adjourn its mosquito use, and moves the service lists, the cost lists and the technicians' field rules to the two sprays.
// Cost lists only: no customer price reads them. A row that no longer holds what a migration wrote is left alone. down() is a no-op:
// the office can edit all of these.
const { resolveProductUseSites } = require('../../services/product-use-rates');
const { recordAuditEvent } = require('../../services/audit-log');

const POLYZONE = 'Suspend Polyzone';
const ADJOURN = 'Adjourn SC';
const ADJOURN_EPA = '91234-243';
const CROSSCHECK = 'LESCO Crosscheck Plus';
const TEKKO = 'Tekko Pro IGR';
const KB_SLUG = 'mosquito-field-judgment-rules';

const MOSQUITO_SITE = {
  site: 'mosquito_barrier', siteLabel: 'Mosquito shaded foliage barrier (mist blower)', serviceLines: ['mosquito'], basis: 'per_gallon',
  rateMin: 0.75, rateMax: 1.1, defaultRate: 1.1, unit: 'fl oz', carrierGalPer1000: null,
  note: '1.1 fl oz/gal with Tekko Pro at 1 gal per 1,500 sq ft; 0.75 fl oz/gal alone at 1 gal per 1,000 sq ft; wind <=15 mph; 21+ d interval.',
};
// [product, site, the words on file, what changes]
const SITE_WORDS = [
  [CROSSCHECK, 'mosquito_backup', 'Backup when Suspend PolyZone is out; 25 ft from water, 7+ d interval.',
    { siteLabel: 'Mosquito shaded foliage barrier (mist blower)', defaultRate: 1, note: '1 fl oz/gal at 1 gal per 1,000 sq ft, every visit after the first; 28 days after any bifenthrin; 25 ft from water.' }],
  [TEKKO, 'mosquito_barrier', '1 fl oz/gal in mist blower barrier tank; no outdoor repeat within 14 d.', { siteLabel: 'Mosquito barrier (with Adjourn SC)' }],
];

// Per 1,000 sq ft of LOT with 20% of it sprayed: one Adjourn + Tekko Pro visit (1.1 and 1 fl oz a gallon, a gallon per 1,500 sprayed sq
// ft), the rest Crosscheck Plus (1 fl oz, a gallon per 1,000). Each row: [product now, per 1,000 now, visits now, product after, per
// 1,000 after, visits after, main]
const COST_LISTS = {
  'Mosquito Treatment - Monthly Plan': [
    [POLYZONE, 0.0747, '6 of 12', ADJOURN, 0.0122, '1 of 12', false],
    [CROSSCHECK, 0.1, '6 of 12', CROSSCHECK, 0.1833, '11 of 12', true],
  ],
  'Mosquito Treatment - Seasonal Plan': [
    [POLYZONE, 0.083, '5 of 9', ADJOURN, 0.0163, '1 of 9', false],
    [CROSSCHECK, 0.0889, '4 of 9', CROSSCHECK, 0.1778, '8 of 9', true],
  ],
};
// What 20261226110000 and 20261226120000 write for a rate: the amount is for the reference lot, and the note says so.
const written = (rate, visits) => ({ usage_per_1000sf: rate, usage_amount: Math.round(rate * 10000) / 1000, notes: `Average plan visit: ${visits} visits. ${LOT_NOTE}` });
const unedited = (row, { notes, ...amounts }) => row?.notes === notes && Object.entries(amounts).every(([key, value]) => Number(row[key]) === value);
const LOT_NOTE = 'The amount shown is for a 10,000 sq ft lot';

const FIELD_RULES = [
  ['**Standard barrier tank:** Suspend PolyZone (1.1 fl oz per gal', '**First visit tank:** Adjourn SC (1.1 fl oz per gal'],
  ['- **Backup & bans:** If out of Suspend PolyZone, use LESCO Crosscheck Plus (bifenthrin).',
    '- **Every visit after the first:** LESCO Crosscheck Plus alone (1 fl oz per gal, 1 gal per 1,000 sq ft). If any bifenthrin went down at the home in the last 28 days, Adjourn SC alone (0.75 fl oz per gal, 1 gal per 1,000 sq ft), 21 days after the last Adjourn or PolyZone. If neither fits, no spray.\n- **Backup & bans:** If out of Adjourn SC, use LESCO Crosscheck Plus (bifenthrin).'],
  ['(PolyZone label)', '(label)'],
  ['hold BOTH Suspend PolyZone and Tekko Pro until day 21 (do not re-apply PolyZone or Tekko Pro', 'hold BOTH Adjourn SC and Tekko Pro until day 21 (do not re-apply Adjourn, PolyZone or Tekko Pro'],
];

const audit = (knex, what, table, id, before, after) => recordAuditEvent({
  actor_type: 'system', action: `migration:20270101050000:${what}`, resource_type: table, resource_id: String(id),
  metadata: { before, after }, critical: true, trx: knex,
});

async function change(knex, what, table, row, patch) {
  await knex(table).where({ id: row.id }).update({ ...patch, updated_at: knex.fn.now() });
  const before = Object.fromEntries(Object.keys(patch).map((key) => [key, row[key]]));
  await audit(knex, what, table, row.id, before, patch);
}

const oneActive = async (knex, name) => {
  const rows = await knex('products_catalog').where({ name, active: true }).forUpdate();
  return rows.length === 1 ? rows[0] : null;
};

// Adjourn's label rate has no use of its own on file, so a second service would hide it: it is written down for the line it was for.
async function addMosquitoUse(knex, row) {
  const lines = row.service_lines || [];
  if (lines.includes('mosquito')) return;
  const sites = row.use_site_rates?.length ? row.use_site_rates : resolveProductUseSites(row).sites.map(({ matchesServiceLine, ...site }) => site);
  await change(knex, 'product', 'products_catalog', row, {
    service_lines: JSON.stringify([...lines, 'mosquito']),
    use_site_rates: JSON.stringify([...sites, MOSQUITO_SITE]),
    target_pests: JSON.stringify([...new Set([...(row.target_pests || []), 'Mosquitoes'])]),
  });
}

async function updateSiteWords(knex) {
  for (const [name, site, note, patch] of SITE_WORDS) {
    const row = await oneActive(knex, name);
    const held = (row?.use_site_rates || []).find((use) => use.site === site && use.note === note);
    if (held) await change(knex, 'product', 'products_catalog', row, { use_site_rates: JSON.stringify(row.use_site_rates.map((use) => (use === held ? { ...use, ...patch } : use))) });
  }
}

async function moveServiceLists(knex) {
  const services = await knex('services').whereIn('service_key', ['mosquito_monthly', 'mosquito_seasonal', 'mosquito_event', 'mosquito_one_time']).forUpdate();
  for (const row of services.filter(({ default_products: list }) => Array.isArray(list) && list.includes(POLYZONE))) {
    await change(knex, 'service_list', 'services', row, { default_products: JSON.stringify(row.default_products.map((name) => (name === POLYZONE ? ADJOURN : name))) });
  }
}

async function moveCostLists(knex, ids) {
  const rowOf = (type, name) => knex('service_product_usage').where({ service_type: type, product_id: ids[name] }).forUpdate().first();
  for (const [type, list] of Object.entries(COST_LISTS)) {
    const rows = [];
    for (const [name] of list) rows.push(await rowOf(type, name));
    // Both rows or neither: half a list would cost a plan nobody sprays.
    if (!list.every(([, rate, visits], index) => unedited(rows[index], written(rate, visits)))) continue;
    for (const [index, [, , , nextName, rate, visits, main]] of list.entries()) {
      await change(knex, 'usage', 'service_product_usage', rows[index], { product_id: ids[nextName], is_primary: main, ...written(rate, visits) });
    }
  }
  const barrier = await rowOf('Mosquito Treatment - Essential Barrier', POLYZONE);
  if (barrier) await change(knex, 'usage', 'service_product_usage', barrier, { product_id: ids[ADJOURN] });
  const igr = await knex('service_product_usage').where({ service_type: 'Mosquito Treatment - IGR', notes: 'Same 3-gal tank as the PolyZone: 1 fl oz per gallon' }).forUpdate().first();
  if (igr) await change(knex, 'usage', 'service_product_usage', igr, { notes: 'Same 3-gal tank as the Adjourn: 1 fl oz per gallon' });
}

async function updateFieldRules(knex) {
  const row = await knex('knowledge_base').where({ slug: KB_SLUG }).forUpdate().first();
  if (!row) return;
  const content = FIELD_RULES.reduce((text, [from, to]) => text.replace(from, () => to), row.content);
  if (content === row.content) return;
  await change(knex, 'field_rules', 'knowledge_base', row, { content, last_verified_at: new Date(), verified_by: 'owner-approved' });
  await knex('knowledge_embeddings').where({ source: 'kb', source_id: KB_SLUG }).del();
}

exports.up = async function up(knex) {
  const products = { [POLYZONE]: await oneActive(knex, POLYZONE), [ADJOURN]: await oneActive(knex, ADJOURN), [CROSSCHECK]: await oneActive(knex, CROSSCHECK) };
  if (Object.values(products).some((row) => !row) || products[ADJOURN].epa_reg_number !== ADJOURN_EPA) {
    console.log('[20270101050000] not exactly one active row for each mosquito spray, nothing written');
    return;
  }
  await addMosquitoUse(knex, products[ADJOURN]);
  await updateSiteWords(knex);
  await moveServiceLists(knex);
  await moveCostLists(knex, Object.fromEntries(Object.entries(products).map(([name, { id }]) => [name, id])));
  await updateFieldRules(knex);
};

exports.down = async function down() {};
