/**
 * Taurus SC and Navigator SC, termite soil work in the mix calculator: the first choice stays 0.8 fl oz per gallon (0.06%),
 * untouched, and the label's two stronger mixes join it as their own choices: 1.2 (0.09%) and 1.6 (0.125%), which both labels
 * give for severe infestations, problem soils and difficult construction. Three fixed choices, not a range, so an amount in
 * between still warns. Owner, 2026-12-24, on going up to 1.6: "Do whatever you recommend." Navigator's warning also gains its
 * label's rule for soil 5 to 10 ft from a well or cistern (page 13). down() is a no-op: the rows are admin-editable.
 */
const TAG = 'migration:20261224140000';
// bulk: Navigator's label also prints big-tank amounts, about 1% under its own per-gallon figure (page 7). The
// calculator uses the per-gallon figure, as it does for the 0.8 line; the notes carry the other.
const PRODUCTS = [
  { name: 'Taurus SC', epa: '53883-279', bulk: {} },
  { name: 'Navigator SC', epa: '93182-23', bulk: { termite_trench_009: ' For a big tank the label prints 117 fl oz for 99 gal, about 1% under 1.2 per gallon.', termite_trench_0125: ' For a big tank the label prints 156 fl oz for 98 gal, about 1% under 1.6 per gallon.' } },
];
const FIRST = 'termite_trench_006';
const stronger = (site, percent, rate) => ({
  site, siteLabel: `Termite trench / rod / pre-slab (${percent}, hard jobs)`, unit: 'fl oz', basis: 'per_gallon', rateMin: rate, rateMax: rate, defaultRate: rate, serviceLines: ['termite'],
  note: 'Soil work only, for severe infestations, problem soils or difficult construction. Otherwise 0.06%.',
});
const STRONGER = [stronger('termite_trench_009', '0.09%', 1.2), stronger('termite_trench_0125', '0.125%', 1.6)];
const WELLS = '5 ft from wells.';
const NEW_WELLS = '5 ft from wells and cisterns, and 5 to 10 ft from either by the backfill method only.';
// The office's own wording stays; the rule joins it once.
function withWellRule(warning) {
  const text = String(warning || '').trim();
  if (/cistern/i.test(text) && /backfill/i.test(text)) return warning;
  return text.includes(WELLS) ? text.replace(WELLS, NEW_WELLS) : `${text} Stay ${NEW_WELLS}`.trim();
}

// Added right after the 0.8 line, so a termite visit still opens on it. A product without that line is left alone.
function withStronger(sites, bulk) {
  if (!Array.isArray(sites)) return sites;
  const at = sites.findIndex((site) => site.site === FIRST && Number(site.defaultRate) === 0.8 && site.basis === 'per_gallon' && site.serviceLines?.includes('termite'));
  const missing = STRONGER.filter((mix) => !sites.some((site) => site.site === mix.site)).map((mix) => ({ ...mix, note: `${mix.note}${bulk[mix.site] || ''}` }));
  return at < 0 ? sites : [...sites.slice(0, at + 1), ...missing, ...sites.slice(at + 1)];
}

exports.up = async function up(knex) {
  const { recordAuditEvent } = require('../../services/audit-log');
  for (const { name, epa, bulk } of PRODUCTS) {
    const row = await knex('products_catalog').where({ name, epa_reg_number: epa }).forUpdate().first('id', 'use_site_rates', 'burn_or_site_warning');
    if (!row) continue;
    const before = { use_site_rates: row.use_site_rates, burn_or_site_warning: row.burn_or_site_warning };
    const after = {
      use_site_rates: withStronger(row.use_site_rates, bulk),
      burn_or_site_warning: name === 'Navigator SC' ? withWellRule(row.burn_or_site_warning) : row.burn_or_site_warning,
    };
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    await knex('products_catalog').where({ id: row.id }).update({
      burn_or_site_warning: after.burn_or_site_warning, updated_at: knex.fn.now(),
      // A product with no rates keeps SQL NULL: the column takes NULL or a list, never JSON null.
      ...(Array.isArray(after.use_site_rates) ? { use_site_rates: JSON.stringify(after.use_site_rates) } : {}),
    });
    await recordAuditEvent({
      actor_type: 'system', action: `${TAG}:stronger_mixes`, resource_type: 'products_catalog', resource_id: String(row.id), metadata: { product: name, epa, before, after }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
