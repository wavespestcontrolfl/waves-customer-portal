// server/tests/topchoice-yearly-count.test.js
// PR 3 (GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL): TopChoice EPA 432-1217
// trailing 12-month 1x/year compliance ledger check & dark gate context fields.
const {
  topchoiceYearlyCount,
  autofillContextFields,
} = require('../services/topchoice-yearly-count');

function fakeKnex(rowsOrFn) {
  return {
    raw: jest.fn(async (sql, bindings) => {
      if (typeof rowsOrFn === 'function') return rowsOrFn(sql, bindings);
      return { rows: rowsOrFn };
    }),
  };
}

describe('topchoiceYearlyCount (EPA 432-1217 1x/12-month cap)', () => {
  const prevGate = process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL;
    else process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL = prevGate;
  });

  test('returns eligible: true when zero TopChoice applications occurred in trailing 12 months', async () => {
    const knex = fakeKnex([]);
    const out = await topchoiceYearlyCount(
      { id: 'v1', customer_id: 'c1', property_id: 'p1', scheduled_date: '2026-12-08' },
      { knex, now: new Date('2026-12-08T15:00:00Z') },
    );
    expect(out).toEqual({ count: 0, eligible: true, lastAppliedDate: null });
    expect(knex.raw).toHaveBeenCalledTimes(1);
    expect(knex.raw.mock.calls[0][1]).toMatchObject({
      customerId: 'c1',
      propertyId: 'p1',
      visitId: 'v1',
      refDate: '2026-12-08',
    });
    // Counts applications across sibling customer_properties rows sharing the same address_key (e.g. prior homeowner).
    expect(knex.raw.mock.calls[0][0]).toContain('cp_sib.address_key = cp_cur.address_key');
  });

  test('returns eligible: false with lastAppliedDate when TopChoice was applied within trailing 12 months', async () => {
    const knex = fakeKnex([
      { id: 'r1', service_record_id: 'sr-1', application_date: '2026-06-15' },
      { id: 'r2', service_record_id: 'sr-1', application_date: '2026-06-15' },
    ]);
    const out = await topchoiceYearlyCount(
      { id: 'v2', customer_id: 'c1', property_id: 'p1', scheduled_date: '2026-12-08' },
      { knex, now: new Date('2026-12-08T15:00:00Z') },
    );
    expect(out).toEqual({ count: 1, eligible: false, lastAppliedDate: '2026-06-15' });
  });

  test('checks both scheduled_date and today conservatively so early closeout cannot bypass 12-month cap', async () => {
    const knex = fakeKnex((_sql, bindings) => {
      if (bindings.refDate === '2027-06-20') return { rows: [] };
      return { rows: [{ id: 'r1', service_record_id: 'sr-1', application_date: '2026-06-15' }] };
    });
    const out = await topchoiceYearlyCount(
      { id: 'v3', customer_id: 'c1', property_id: 'p1', scheduled_date: '2027-06-20' },
      { knex, now: new Date('2027-06-10T15:00:00Z') },
    );
    expect(out).toEqual({ count: 1, eligible: false, lastAppliedDate: '2026-06-15' });
    expect(knex.raw).toHaveBeenCalledTimes(2);
  });

  test('counts applications recorded under the old or the current EPA number, and no other', async () => {
    const knex = fakeKnex([]);
    await topchoiceYearlyCount({ id: 'v5', customer_id: 'c1' }, { knex });
    const pattern = new RegExp(knex.raw.mock.calls[0][1].epaPattern);
    expect(['432-1217', '101563-36', '432-1433', '101563-363'].map((epa) => pattern.test(epa))).toEqual([true, true, false, false]);
  });

  test('fails closed (returns null) when customer_id is missing or ledger query fails', async () => {
    expect(await topchoiceYearlyCount({ id: 'v4' }, { knex: fakeKnex([]) })).toBeNull();
    expect(await topchoiceYearlyCount(null, { knex: fakeKnex([]) })).toBeNull();
    const broken = { raw: jest.fn(async () => { throw new Error('db down'); }) };
    expect(await topchoiceYearlyCount({ id: 'v4', customer_id: 'c1' }, { knex: broken })).toBeNull();
  });

  test('autofillContextFields returns empty object with ZERO queries while gate is OFF, and attaches flag + count when ON', async () => {
    delete process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL;
    const knexOff = fakeKnex([]);
    const offRes = await autofillContextFields(
      { service: { id: 'v5', customerId: 'c1', propertyId: 'p1', scheduledDate: '2026-12-08' } },
      { knex: knexOff, now: new Date('2026-12-08T15:00:00Z') },
    );
    expect(offRes).toEqual({});
    expect(knexOff.raw).not.toHaveBeenCalled();

    process.env.GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL = 'true';
    const knexOn = fakeKnex([{ id: 'r1', service_record_id: 'sr-1', application_date: '2026-07-01' }]);
    const onRes = await autofillContextFields(
      { service: { id: 'v5', customerId: 'c1', propertyId: 'p1', scheduledDate: '2026-12-08' } },
      { knex: knexOn, now: new Date('2026-12-08T15:00:00Z') },
    );
    expect(onRes).toEqual({
      propertySizedAutofill: true,
      topchoiceYearly: { count: 1, eligible: false, lastAppliedDate: '2026-07-01' },
    });
  });
});
