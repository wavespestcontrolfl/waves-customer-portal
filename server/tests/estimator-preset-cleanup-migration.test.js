const migration = require('../models/migrations/20261129210000_estimator_preset_cleanup_and_neighbor');

function createMockKnex({ discounts = [], audits = [], references = {} } = {}) {
  const tables = {
    discounts: discounts.map((r) => ({ ...r })),
    pricing_config_audit: audits.map((r, idx) => ({ id: idx + 1, ...r })),
  };
  let nextAuditId = tables.pricing_config_audit.length + 1;

  const knex = (table) => {
    const filters = [];
    let orderDesc = false;
    const builder = {
      where(arg1, arg2) {
        if (typeof arg1 === 'object') {
          for (const [k, v] of Object.entries(arg1)) filters.push((row) => row[k] === v);
        } else {
          filters.push((row) => row[arg1] === arg2);
        }
        return builder;
      },
      forUpdate() { return builder; },
      orderBy(_col, dir) { orderDesc = String(dir || '').toLowerCase() === 'desc'; return builder; },
      async first() {
        if (table in references) return references[table] ? { discount_id: 'ref' } : undefined;
        const list = (tables[table] || []).filter((r) => filters.every((fn) => fn(r)));
        if (orderDesc) list.sort((a, b) => (b.id || 0) - (a.id || 0));
        return list[0];
      },
      async update(patch) {
        const list = (tables[table] || []).filter((r) => filters.every((fn) => fn(r)));
        for (const row of list) Object.assign(row, patch);
        return list.length;
      },
      async del() {
        const before = (tables[table] || []).length;
        tables[table] = (tables[table] || []).filter((r) => !filters.every((fn) => fn(r)));
        return before - tables[table].length;
      },
      insert(payload) {
        let ignoreConflict = false;
        const exec = async (returningCols) => {
          const row = { ...payload };
          if (table === 'pricing_config_audit') row.id = nextAuditId++;
          if (table === 'discounts') {
            row.id = row.id || `disc-${tables.discounts.length + 1}`;
            if (ignoreConflict && tables.discounts.some((d) => d.discount_key === row.discount_key)) {
              return returningCols ? [] : [];
            }
          }
          tables[table] = tables[table] || [];
          tables[table].push(row);
          return returningCols ? [row] : [row.id];
        };
        const p = {
          onConflict() { return { ignore() { ignoreConflict = true; return { returning: (cols) => exec(cols), then: (res, rej) => exec().then(res, rej) }; } }; },
          returning: (cols) => exec(cols),
          then: (res, rej) => exec().then(res, rej),
        };
        return p;
      },
    };
    return builder;
  };

  knex.fn = { now: () => 'NOW' };
  knex.schema = {
    async hasTable(name) {
      return name === 'discounts' || name === 'pricing_config_audit' || (name in references);
    },
    async hasColumn() { return true; },
  };
  knex._tables = tables;
  return knex;
}

describe('20261129210000_estimator_preset_cleanup_and_neighbor migration', () => {
  test('up hides prepayment and referral from estimates, seeds neighbor_same_street, and is idempotent', async () => {
    const knex = createMockKnex({
      discounts: [
        { id: 'd-prepay', discount_key: 'prepayment', name: 'Prepayment Discount', show_in_estimates: true, show_in_invoices: true, is_active: true },
        { id: 'd-ref', discount_key: 'referral', name: 'Referral Credit', show_in_estimates: true, show_in_invoices: true, is_active: true },
        { id: 'd-mil', discount_key: 'military', name: 'Military Discount', show_in_estimates: true, show_in_invoices: true, is_active: true },
      ],
    });

    await migration.up(knex);
    expect(knex._tables.discounts.find((d) => d.discount_key === 'prepayment')).toMatchObject({
      show_in_estimates: false, show_in_invoices: true, is_active: true,
    });
    expect(knex._tables.discounts.find((d) => d.discount_key === 'referral')).toMatchObject({
      show_in_estimates: false, show_in_invoices: true, is_active: true,
    });
    expect(knex._tables.discounts.find((d) => d.discount_key === 'military').show_in_estimates).toBe(true);
    expect(knex._tables.discounts.find((d) => d.discount_key === 'neighbor_same_street')).toMatchObject({
      name: 'Neighbor / Same-Street Discount',
      discount_type: 'percentage',
      amount: 5,
      show_in_estimates: true,
      show_in_invoices: true,
      is_active: true,
    });
    const auditCountAfterFirst = knex._tables.pricing_config_audit.length;
    expect(auditCountAfterFirst).toBe(3);

    // Second run is a clean no-op.
    await migration.up(knex);
    expect(knex._tables.discounts.filter((d) => d.discount_key === 'neighbor_same_street')).toHaveLength(1);
    expect(knex._tables.pricing_config_audit).toHaveLength(auditCountAfterFirst);
  });

  test('down restores show_in_estimates and deletes unused neighbor_same_street', async () => {
    const knex = createMockKnex({
      discounts: [
        { id: 'd-prepay', discount_key: 'prepayment', name: 'Prepayment Discount', show_in_estimates: true, show_in_invoices: true, is_active: true },
        { id: 'd-ref', discount_key: 'referral', name: 'Referral Credit', show_in_estimates: true, show_in_invoices: true, is_active: true },
      ],
    });

    await migration.up(knex);
    await migration.down(knex);

    expect(knex._tables.discounts.find((d) => d.discount_key === 'prepayment').show_in_estimates).toBe(true);
    expect(knex._tables.discounts.find((d) => d.discount_key === 'referral').show_in_estimates).toBe(true);
    expect(knex._tables.discounts.find((d) => d.discount_key === 'neighbor_same_street')).toBeUndefined();
  });

  test('down keeps neighbor_same_street if it has been applied or referenced', async () => {
    const knex = createMockKnex({
      discounts: [
        { id: 'd-prepay', discount_key: 'prepayment', name: 'Prepayment Discount', show_in_estimates: true },
      ],
      references: { invoice_discounts: true },
    });

    await migration.up(knex);
    await migration.down(knex);

    expect(knex._tables.discounts.find((d) => d.discount_key === 'neighbor_same_street')).toBeTruthy();
  });
});

describe('operatorSetupFeeWaiverForEditSource', () => {
  const { operatorSetupFeeWaiverForEditSource } = require('../routes/admin-estimates')._internals;

  test('returns staff manual waiver for admins only, excluding move and returning-customer waivers', () => {
    const manual = { operatorPriceAdjustment: { waiveSetupFee: true, internalReason: 'Price match' } };
    expect(operatorSetupFeeWaiverForEditSource(manual, 'admin')).toEqual({
      waived: true,
      internalReason: 'Price match',
    });
    expect(operatorSetupFeeWaiverForEditSource(manual, 'technician')).toBeNull();

    const moveEst = { move: { moveId: 'm-1' }, operatorPriceAdjustment: { waiveSetupFee: true, internalReason: 'Move' } };
    expect(operatorSetupFeeWaiverForEditSource(moveEst, 'admin')).toBeNull();

    const returningEst = {
      operatorPriceAdjustment: {
        waiveSetupFee: true,
        returningCustomerGap: { rule: 'returning_customer_gap', family: 'pest_control', gapDays: 95, windowDays: 121 },
      },
    };
    expect(operatorSetupFeeWaiverForEditSource(returningEst, 'admin')).toBeNull();

    expect(operatorSetupFeeWaiverForEditSource({}, 'admin')).toBeNull();
  });
});
