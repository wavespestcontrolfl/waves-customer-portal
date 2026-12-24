/**
 * Follow-up to 20261224160000 for rows added the same day (owner 2026-12-24: "make sure they are all correct").
 *
 * - Vendra II and Quali-Pro Abamectin came in with no unit, so the job form opened them in weight ounces. Both are liquids; now
 *   fl oz, like Fusilade II and Avid. Termidor Foam also had none: "oz" is right for it (its label doses by weight), so it is stored.
 * - Quali-Pro Prodiamine 4L allowed 1.1 fl oz per spray, which is the yearly limit. Its label (EPA 53883-379, Table 4, note 3)
 *   says for St. Augustine: "Use an initial rate of 16-32 fl oz/acre per application", 0.3674-0.7346 per 1,000 sq ft rounded
 *   inward. The row has one band for every lawn, so it holds St. Augustine's, the tighter one, as Barricade 4FL and Stonewall 4FL
 *   already do; the note keeps the label's 21-48 for other warm-season grass. The yearly 1.1 (max_annual_per_1000) stays.
 *
 * A row is written only while it is the one active row of that name and EPA number and still holds the old values. Each change is
 * in audit_log with its before and after. down() is a no-op: the old values were wrong.
 */
const MIGRATION = '20261224190000_product_opening_units_new_rows';

const NO_UNIT = { default_unit: null, rate_unit: null };
const FIXES = [
  { name: 'Vendra II Herbicide', epa: '91234-309', from: NO_UNIT, to: { default_unit: 'fl_oz' } },
  { name: 'Quali-Pro Abamectin 0.15 EC', epa: '53883-371', from: NO_UNIT, to: { default_unit: 'fl_oz' } },
  { name: 'Termidor Foam', epa: '499-563', from: NO_UNIT, to: { default_unit: 'oz' } },
  {
    name: 'Quali-Pro Prodiamine 4L', epa: '53883-379',
    from: { rate_unit: 'fl_oz', min_label_rate_per_1000: 0.5, max_label_rate_per_1000: 1.1 },
    to: { min_label_rate_per_1000: 0.3674, max_label_rate_per_1000: 0.7346 },
    // The same band in the tech's mix tab and field guide.
    site: {
      from: { site: 'turf_pre_emergent', rateMin: 0.5, rateMax: 1.1 },
      to: { rateMin: 0.37, rateMax: 0.73 },
      // An office's own note stays; the limits still move, so the mix tab and the catalog agree.
      noteFrom: 'EPA 53883-379: 21-48 fl oz/ac on warm-season grass; first spray on St. Augustine 16-32 fl oz/ac. Max 48 fl oz/ac/yr.',
      noteTo: 'EPA 53883-379: the range here is St. Augustine\'s initial 16-32 fl oz/ac per application. Other warm-season grass: 21-48. Max 48 fl oz/ac/yr.',
    },
    text: { from: '0.5 to 1.1 fl oz in at least 0.5 gallon of water per 1,000 sq ft.', to: 'St. Augustine, initial rate: 0.37 to 0.73 fl oz in at least 0.5 gallon of water per 1,000 sq ft.' },
  },
];

const same = (stored, expected) => (typeof expected === 'number' ? stored != null && Number(stored) === expected : (stored ?? null) === expected);
const holds = (row, expected) => Object.entries(expected).every(([key, value]) => same(row[key], value));

/** What a live row needs, or null when it no longer holds the old values. */
function patchFor(fix, row) {
  if (!holds(row, fix.from)) return null;
  const patch = { ...fix.to };
  const sites = Array.isArray(row.use_site_rates) ? row.use_site_rates : [];
  if (fix.site && sites.some((site) => holds(site, fix.site.from))) {
    patch.use_site_rates = sites.map((site) => (holds(site, fix.site.from)
      ? { ...site, ...fix.site.to, note: site.note === fix.site.noteFrom ? fix.site.noteTo : site.note } : site));
  }
  if (fix.text && row.mixing_instructions === fix.text.from) patch.mixing_instructions = fix.text.to;
  return patch;
}

async function applyFix(knex, fix) {
  const rows = await knex('products_catalog').where({ name: fix.name, epa_reg_number: fix.epa, active: true }).forUpdate();
  const patch = rows.length === 1 ? patchFor(fix, rows[0]) : null;
  if (!patch) {
    console.log(`[${MIGRATION}] ${fix.name}: kept (${rows.length} active row(s))`);
    return;
  }
  const columns = patch.use_site_rates ? { ...patch, use_site_rates: JSON.stringify(patch.use_site_rates) } : patch;
  await knex('products_catalog').where({ id: rows[0].id }).update({ ...columns, updated_at: knex.fn.now() });
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'products_catalog', resource_id: String(rows[0].id),
    metadata: { name: fix.name, before: Object.fromEntries(Object.keys(patch).map((key) => [key, rows[0][key] ?? null])), after: patch },
    critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log']) if (!(await knex.schema.hasTable(table))) return;
  for (const fix of FIXES) await applyFix(knex, fix);
};

exports.down = async function down() {};

exports.FIXES = FIXES;
exports.patchFor = patchFor;
