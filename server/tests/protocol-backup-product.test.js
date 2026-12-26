// German roach jobs (owner 2026-12-24): Gentrol first; with none on the shelf, Tekko Pro takes its place and the visit is good to go.
const protocols = require('../config/protocols.json');
const { resolveVisitProducts, plannedVisitUse, _test } = require('../services/job-card');
const { resolveCompletionProductDefaults } = require('../services/completion-product-defaults');

const catalog = (gentrol, tekko) => [
  { id: 'a', name: 'Atticus Antapex WSG', active: true, default_rate: '10', default_unit: 'g/gal', epa_reg_number: '91234-401', inventory_on_hand: 500, inventory_unit: 'g' },
  { id: 'g', name: 'Gentrol Complete EC3', active: true, default_rate: '1.3', default_unit: 'fl_oz/gal', epa_reg_number: '89459-119', inventory_on_hand: gentrol, inventory_unit: 'fl_oz' },
  { id: 't', name: 'Tekko Pro IGR', active: true, default_rate: '1', default_unit: 'fl_oz/gal', epa_reg_number: '53883-335', inventory_on_hand: tekko, inventory_unit: 'fl_oz' },
];
const facts = { serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', cardKey: 'pest_re_service_german_roach', scheduledDate: '2026-12-24' };

const cases = [
  ['Gentrol on the shelf', 32, 16, 'g', 1.3],
  ['no Gentrol, Tekko on the shelf', 0, 16, 't', 2],
  ['neither on the shelf', 0, 0, 'g', 1.3],
  ['Gentrol never counted', null, 16, 'g', 1.3],
];

describe.each(cases)('%s', (_name, gentrol, tekko, id, rate) => {
  const rows = catalog(gentrol, tekko);

  test('the job card plans one growth regulator, at its label rate', async () => {
    const { lines } = await resolveVisitProducts({ facts, protocols, catalog: rows });
    const regulators = lines.filter((line) => ['g', 't'].includes(line.product.id));
    expect(regulators.filter((line) => line.selected).map((line) => [line.product.id, line.declaredRate.lo])).toEqual([[id, rate]]);
    expect(regulators).toHaveLength(2);
  });

  test('the close-out opens on the same one', async () => {
    const tables = { scheduled_services: [{ id: 's', service_type: 'Pest Control Re-Service', service_key_snapshot: 'pest_re_service', scheduled_date: '2026-12-24', notes: 'German roaches in the kitchen' }], products_catalog: rows };
    const db = (name) => {
      const found = tables[String(name).split(' as ')[0]] || [];
      const q = { where: () => q, orWhereNull: () => q, whereIn: () => q, whereNotNull: () => q, leftJoin: () => q, andWhere: () => q, select: () => q, first: () => Promise.resolve(found[0]), catch: () => q, then: (ok, no) => Promise.resolve(found).then(ok, no) };
      return q;
    };
    db.raw = (sql) => sql;
    const { products } = await resolveCompletionProductDefaults({ db, serviceId: 's' });
    expect(products.map((product) => product.id)).toEqual(['a', id]);
    expect(products[1].completionApplicationMethod).toBe('spot_treatment');
  });
});

describe('the stock check', () => {
  const readiness = async (gentrol, tekko) => {
    const { lines } = await resolveVisitProducts({ facts, protocols, catalog: catalog(gentrol, tekko) });
    return _test.dispatchReadiness({ facts: { serviceId: 's' }, lines: lines.map((line) => ({ ...line, tankNeed: line.selected && line.product.id === 'g' ? { amount: 5.2, unit: 'fl_oz' } : null })), blocks: [], sprayCheck: { verdicts: [] }, tank: { calibrated: true }, isToday: false, now: new Date('2026-12-24T12:00:00Z') });
  };
  const held = (result) => result.issues.filter((issue) => issue.status === 'hold').map((issue) => issue.label);

  test('no Gentrol, or too little, never holds the visit while Tekko is on hand', async () => {
    expect(held(await readiness(0, 16))).toEqual([]);
    expect(held(await readiness(1, 16))).toEqual([]);
  });

  test('a Tekko count too small for the job does not hide a Gentrol shortage', async () => {
    // 5.2 fl oz of Gentrol at 1.3 a gallon, the low end, is a 4 gallon job: 8 fl oz of Tekko at 2 a gallon.
    expect(held(await readiness(4, 0.01))).toEqual([expect.stringContaining('Gentrol Complete EC3')]);
    expect(held(await readiness(4, 7.9))).toEqual([expect.stringContaining('Gentrol Complete EC3')]);
    expect(held(await readiness(4, 8))).toEqual([]);
  });

  test('with neither, or too little Gentrol and no Tekko, it does', async () => {
    expect(held(await readiness(0, 0))).toEqual([expect.stringContaining('Gentrol Complete EC3')]);
    expect(held(await readiness(1, 0))).toEqual([expect.stringContaining('Gentrol Complete EC3')]);
  });
});

test('the buy list, which reads no stock counts, plans Gentrol and never both', () => {
  const { items } = plannedVisitUse(facts, { catalog: catalog(null, null) });
  expect(items.map((item) => item.productId)).toEqual(['a', 'g']);
});

test('the German roach mix goes in the 1 gallon B&G only, and the buy list counts one', () => {
  const rows = protocols.cockroach.visits[0].mixRates.filter((row) => row.perGallon);
  expect(rows.map((row) => row.sprayers)).toEqual([['bg_1_gal'], ['bg_1_gal'], ['bg_1_gal']]);
  const { items } = plannedVisitUse(facts, { catalog: catalog(null, null) });
  expect(items.map((item) => item.need)).toEqual([10, 1.3]);
});
