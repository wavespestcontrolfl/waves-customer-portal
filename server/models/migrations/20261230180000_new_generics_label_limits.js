/**
 * The count and interval limits of the three generics migration 20261230100000 added, as rules the closeout check reads
 * (application-limits auditHardCountLimits). It tells the office and never stops a completion.
 *
 * Labels: Hexamite 089442-00059-20220210 "Do not make more than one application ... per calendar year"; Tide Paclo 2SC (EPA 20221215)
 * "do not treat plants more than 4 times per year" and "Wait at least 8 weeks between treatments"; AzProp G Select
 * 089442-00053-20200814, 14 days at the low rate, the same warning Headway G carries.
 *
 * A limit the office already set is left alone. down() is a no-op: limits are admin-editable, and audit_log holds what was written.
 */
const TAG = 'migration:20261230180000';
const LIMITS = [
  { name: 'Hexamite 1AQ Select', epa: '89442-59', type: 'annual_max_apps', value: 1, severity: 'hard_block', description: 'Hexamite 1AQ Select: at most 1 application a calendar year, of any hexythiazox product (EPA 89442-59 label).' },
  { name: 'Tide Paclo 2SC', epa: '80697-4', type: 'annual_max_apps', value: 4, severity: 'hard_block', description: 'Tide Paclo 2SC: at most 4 applications a year on shrubs (EPA 80697-4 label).' },
  { name: 'Tide Paclo 2SC', epa: '80697-4', type: 'min_interval_days', value: 56, severity: 'hard_block', description: 'Tide Paclo 2SC: at least 8 weeks between shrub sprays (EPA 80697-4 label).' },
  { name: 'AzProp G Select', epa: '89442-53', type: 'min_interval_days', value: 14, severity: 'warning', description: 'AzProp G Select: at least 14 days between applications (EPA 89442-53 label).' },
];

exports.up = async function up(knex) {
  for (const { name, epa, type, value, severity, description } of LIMITS) {
    const product = await knex('products_catalog').where({ epa_reg_number: epa }).first('id');
    if (!product) { console.warn(`[${TAG}] ${name}: not in the catalog, no ${type}`); continue; }
    const key = { product_id: product.id, match_type: 'product', limit_type: type };
    if (await knex('product_limits').where(key).first('id')) continue;
    await knex('product_limits').insert({ ...key, limit_value: value, limit_unit: type === 'annual_max_apps' ? 'applications' : 'days', severity, description });
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `${TAG}:limit_added`, resource_type: 'products_catalog', resource_id: String(product.id),
      metadata: { product: name, limit: type, value }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
