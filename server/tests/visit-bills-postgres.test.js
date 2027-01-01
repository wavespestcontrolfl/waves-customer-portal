// What a finished visit counts is what it was billed, on real PostgreSQL (one rolled-back transaction per test).
// All names and numbers are synthetic. No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { calculateJobCost, revenueAsBilled } = require('../services/job-costing');
const { recostNightly } = require('../services/job-cost-recost');

jest.setTimeout(60000);
const PEST = 'Quarterly Pest Control Service';
const LAWN = 'Every 6 Weeks Lawn Care Service';

postgres('a finished visit counts its own bill (live Postgres)', () => {
  let database;
  let trx;
  let customer_id;
  let technician_id;

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const local = ['localhost', '127.0.0.1'].includes(target.hostname);
    if (!local || !(target.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname))) throw new Error('Use the isolated test database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => {
    trx = await database.transaction();
    await trx('job_costs').del();
    [customer_id, technician_id] = [randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142', monthly_rate: 29 });
    await trx('technicians').insert({ id: technician_id, name: 'Sample Tech' });
  });
  afterEach(() => trx.rollback());

  const visit = async (service_type, estimated_price, fields = {}) => {
    const id = randomUUID();
    await trx('scheduled_services').insert({ id, customer_id, technician_id, scheduled_date: '2027-01-08', service_type, estimated_price, status: 'completed', is_recurring: true, recurring_pattern: 'quarterly', ...fields });
    return id;
  };
  const record = (scheduled_service_id, service_type, fields = {}) => trx('service_records').insert({ scheduled_service_id, customer_id, technician_id, service_date: '2027-01-08', service_type, status: 'completed', ...fields });
  const bill = async (scheduled_service_id, lines, fields = {}) => {
    const id = randomUUID();
    const subtotal = lines.reduce((sum, [, amount]) => sum + Math.max(0, amount), 0);
    await trx('invoices').insert({
      id, token: randomUUID(), invoice_number: `SAMPLE-${id.slice(0, 8)}`, customer_id, scheduled_service_id, status: 'paid', service_date: '2027-01-08', subtotal,
      discount_amount: lines.reduce((sum, [, amount]) => sum - Math.min(0, amount), 0), total: subtotal, line_items: JSON.stringify(lines.map(([description, amount]) => ({ description, quantity: 1, unit_price: amount, amount }))), ...fields,
    });
    return id;
  };
  const settle = (scheduled_service_id, disposition, invoice_id = null) => trx('visit_billing_dispositions').insert({ scheduled_service_id, disposition, invoice_id });
  const counted = async (id, opts) => (await calculateJobCost(id, trx, opts)).revenue;
  const stored = async (id) => { const row = await trx('job_costs').where({ scheduled_service_id: id }).orderBy('created_at').first('revenue'); return row ? Number(row.revenue) : null; };

  const FIRST_BILL = { title: 'First application', notes: 'Auto-generated from accepted estimate #1. Customer selected pay per application — first application only.' };
  const estimate = async () => {
    const id = randomUUID();
    await trx('estimates').insert({ id, customer_id, token: randomUUID(), status: 'accepted' });
    return id;
  };

  test('the bill, not the planned price or an amount recorded before it, and the price again when the bill is void', async () => {
    const id = await visit(LAWN, 80);
    await record(id, LAWN, { revenue: 80 });
    const invoice = await bill(id, [[LAWN, 80], ['Discount', -12]]);
    expect(await counted(id, { keepRecordedRevenue: true })).toBe(68);
    expect(await counted(id)).toBe(68);
    await trx('invoices').where({ id: invoice }).update({ status: 'void' });
    expect(await counted(id, { recomputeRevenue: true })).toBe(80);
  });

  test('a setup fee alone never makes a priced visit $0', async () => {
    const id = await visit(PEST, 90);
    await bill(id, [['One-time setup fee', 99]]);
    expect(await counted(id)).toBe(90);
  });

  test('a visit marked free counts $0 until it has a live bill of its own', async () => {
    const id = await visit(PEST, 117);
    await settle(id, 'intentionally_free');
    expect(await counted(id)).toBe(0);
    const invoice = await bill(id, [[PEST, 117]]);
    expect(await counted(id)).toBe(117);
    await trx('invoices').where({ id: invoice }).update({ status: 'void' });
    expect(await counted(id, { recomputeRevenue: true })).toBe(0);
  });

  test('a visit nobody performed counts what it was billed, else $0', async () => {
    const id = await visit('Cockroach Treatment Service', 350);
    await record(id, 'Cockroach Treatment Service', { structured_notes: JSON.stringify({ visitOutcome: 'inspection_only' }) });
    expect(await counted(id)).toBe(0);
    await bill(id, [['Inspection', 75]]);
    expect(await counted(id)).toBe(75);
  });

  test('one first bill for a plan: each service counts its own line, and together they count the bill once', async () => {
    const source_estimate_id = await estimate();
    const pest = await visit(PEST, 300, { source_estimate_id });
    const others = [await visit(LAWN, null, { source_estimate_id }), await visit('Quarterly Rodent Bait Station Service', null, { source_estimate_id }), await visit('Bi-Monthly Tree & Shrub Care Service', null, { source_estimate_id })];
    const invoice = await bill(pest, [['Rodent Bait Stations', 60], ['Lawn Care', 90], ['Pest Control (Quarterly)', 100], ['Tree & Shrub', 50]], FIRST_BILL);
    await trx('scheduled_services').whereIn('id', [pest, ...others]).update({ first_application_invoice_id: invoice });
    expect([await counted(pest), await counted(others[0]), await counted(others[1]), await counted(others[2])]).toEqual([100, 90, 60, 50]);
  });

  test('a first bill covers the visits stamped with it, never another one of its estimate and day', async () => {
    const source_estimate_id = await estimate();
    const [pest, lawn] = [await visit(PEST, 100, { source_estimate_id }), await visit(LAWN, 80, { source_estimate_id })];
    await bill(pest, [], { ...FIRST_BILL, subtotal: 100, total: 100, line_items: JSON.stringify([{ description: PEST, amount: 100, scheduled_service_id: pest }]) });
    expect([await counted(pest), await counted(lawn)]).toEqual([100, 80]);
    // Stamped, they are on it, also when it is cut again.
    const first = await bill(pest, [['Lawn Care', 90], ['Pest Control (Quarterly)', 100]], { ...FIRST_BILL, status: 'void' });
    await trx('invoices').where({ scheduled_service_id: pest }).update({ status: 'void' });
    await trx('scheduled_services').whereIn('id', [pest, lawn]).update({ first_application_invoice_id: first });
    await bill(pest, [['Lawn Care', 85], ['Pest Control (Quarterly)', 95]], FIRST_BILL);
    expect([await counted(pest), await counted(lawn)]).toEqual([95, 85]);
  });

  test('more first bills never mean more reads', async () => {
    const reads = async () => {
      let count = 0;
      const listen = () => { count += 1; };
      const id = await visit(PEST, 100);
      trx.on('query', listen);
      expect(await counted(id)).toBe(100);
      trx.removeListener('query', listen);
      return count;
    };
    const addFirstBill = async () => bill(await visit(PEST, 100, { source_estimate_id: await estimate(), scheduled_date: '2026-06-01' }), [[PEST, 100]], FIRST_BILL);
    await addFirstBill();
    const one = await reads();
    for (let n = 0; n < 5; n += 1) await addFirstBill();
    expect(await reads()).toBe(one);
  });

  test('one bill for three homes: each home counts its part by its own price', async () => {
    const homes = [await visit(PEST, 108), await visit(PEST, 100.8), await visit(PEST, 109.8)];
    const invoice = await bill(homes[0], [[PEST, 120], ['Multi-Home Discount', -12], [PEST, 112], ['Multi-Home Discount', -11.2], [PEST, 122], ['Multi-Home Discount', -12.2]]);
    await settle(homes[1], 'billed_elsewhere', invoice);
    await settle(homes[2], 'billed_elsewhere', invoice);
    expect([await counted(homes[0]), await counted(homes[1]), await counted(homes[2])]).toEqual([108, 100.8, 109.8]);
    // The same when the bill is linked to the first home's record as well.
    await record(homes[0], PEST);
    const { id: service_record_id } = await trx('service_records').where({ scheduled_service_id: homes[0] }).first('id');
    await trx('invoices').where({ id: invoice }).update({ service_record_id });
    expect(await counted(homes[0])).toBe(108);
  });

  test('a shared bill that does not say whose line is whose is never counted whole', async () => {
    const [named, other] = [await visit(PEST, 105), await visit(PEST, 95)];
    const invoice = await bill(null, [[PEST, 110], [PEST, 120], [PEST, 130]]);
    await settle(named, 'billed_elsewhere', invoice);
    await settle(other, 'billed_elsewhere', invoice);
    expect([await counted(named), await counted(other)]).toEqual([105, 95]);
  });

  test('a bill linked only to the first home\'s service record is one bill for every home', async () => {
    const homes = [await visit(PEST, 100), await visit(PEST, 100), await visit(PEST, 100)];
    await record(homes[0], PEST);
    const { id: service_record_id } = await trx('service_records').where({ scheduled_service_id: homes[0] }).first('id');
    const invoice = await bill(null, [[PEST, 80], [PEST, 80], [PEST, 80]], { service_record_id });
    await settle(homes[1], 'billed_elsewhere', invoice);
    await settle(homes[2], 'billed_elsewhere', invoice);
    expect([await counted(homes[0]), await counted(homes[1]), await counted(homes[2])]).toEqual([80, 80, 80]);
  });

  test('a bill that does not split evenly is counted to the cent, once', async () => {
    const homes = [await visit(PEST, 100), await visit(PEST, 100), await visit(PEST, 100)];
    const invoice = await bill(homes[0], [[PEST, 100], [PEST, 100], [PEST, 100], ['Discount', -100]]);
    await settle(homes[1], 'billed_elsewhere', invoice);
    await settle(homes[2], 'billed_elsewhere', invoice);
    const shares = [await counted(homes[0]), await counted(homes[1]), await counted(homes[2])];
    expect([...shares].sort()).toEqual([66.66, 66.67, 66.67]);
    expect([await counted(homes[0]), await counted(homes[1]), await counted(homes[2])]).toEqual(shares);
  });

  test('a bill with a tagged line for its own visit and an untagged one for a sibling is counted once', async () => {
    const [pest, lawn] = [await visit(PEST, 100), await visit(LAWN, 50)];
    const invoice = await bill(pest, []);
    await trx('invoices').where({ id: invoice }).update({ subtotal: 150, total: 150, line_items: JSON.stringify([{ description: PEST, amount: 100, scheduled_service_id: pest }, { description: LAWN, amount: 50 }]) });
    await trx('scheduled_services').whereIn('id', [pest, lawn]).update({ first_application_invoice_id: invoice });
    expect([await counted(pest), await counted(lawn)]).toEqual([100, 50]);
  });

  test('a visit named on a bill that charges only the other visit counts $0, not its price', async () => {
    const [pest, lawn] = [await visit(PEST, 100), await visit(LAWN, 50)];
    await settle(lawn, 'billed_elsewhere', await bill(pest, [[PEST, 100]]));
    // The only line is the pest visit's, so the lawn visit is on the bill and charged nothing.
    expect([await counted(pest), await counted(lawn)]).toEqual([100, 0]);
  });

  test('a second live bill counts too, a void one does not, and the same charge billed twice counts once', async () => {
    const id = await visit(PEST, 100);
    await record(id, PEST, { revenue: 100 });
    const { id: service_record_id } = await trx('service_records').where({ scheduled_service_id: id }).first('id');
    await bill(id, [[PEST, 100]], { service_record_id });
    const extra = await bill(id, [['Wasp nest', 25]], { service_record_id });
    expect(await counted(id)).toBe(125);
    await trx('invoices').where({ id: extra }).update({ status: 'void' });
    expect(await counted(id)).toBe(100);
    await bill(id, [['Pest Control (Quarterly)', 100]]);
    expect(await counted(id)).toBe(100);
    // The same total for other charges is another bill.
    await bill(id, [[PEST, 50], ['Wasp nest', 50]]);
    expect(await counted(id)).toBe(200);
  });

  test('the same service on a shared bill and again on its own bill counts once', async () => {
    const [pest, lawn] = [await visit(PEST, 100), await visit(LAWN, 50)];
    await settle(lawn, 'billed_elsewhere', await bill(pest, [[PEST, 100], [LAWN, 50]]));
    await bill(pest, [[PEST, 100]]);
    expect([await counted(pest), await counted(lawn)]).toEqual([100, 50]);
  });

  test('a home on a shared bill, billed again on its own, counts once', async () => {
    const homes = [await visit(PEST, 80), await visit(PEST, 80), await visit(PEST, 80)];
    const shared = await bill(homes[0], [[PEST, 80], [PEST, 80], [PEST, 80]]);
    await settle(homes[1], 'billed_elsewhere', shared);
    await settle(homes[2], 'billed_elsewhere', shared);
    const again = await bill(homes[0], [[PEST, 80]]);
    expect([await counted(homes[0]), await counted(homes[1]), await counted(homes[2])]).toEqual([80, 80, 80]);
    // The same charge, cut with its discount on a line of its own.
    await trx('invoices').where({ id: again }).update({ status: 'void' });
    await bill(homes[0], [[PEST, 90], ['Multi-Home Discount', -10]]);
    expect(await counted(homes[0])).toBe(80);
    // Another charge still counts beside it.
    await bill(homes[0], [['Wasp nest', 80]]);
    expect(await counted(homes[0])).toBe(160);
    // The same with an extra of its own on both bills.
    const more = [await visit(LAWN, 50), await visit(LAWN, 50)];
    await settle(more[1], 'billed_elsewhere', await bill(more[0], [[LAWN, 50], [LAWN, 50], ['Weed spot', 20]]));
    await bill(more[0], [[LAWN, 50], ['Weed spot', 20]]);
    expect([await counted(more[0]), await counted(more[1])]).toEqual([70, 50]);
  });

  test('a bill with no link gives a visit only the charges that are its own, by a tag or by its name and day', async () => {
    const byName = await visit(PEST, 90);
    await bill(null, [[PEST, 100], [LAWN, 50]]);
    expect(await counted(byName)).toBe(100);
    const byTag = await visit('Mosquito Service', 60, { scheduled_date: '2027-01-09' });
    await bill(null, [], { service_date: '2027-01-09', subtotal: 120, total: 120, line_items: JSON.stringify([{ description: 'Mosquito Service', amount: 70, scheduled_service_id: byTag }, { description: LAWN, amount: 50 }]) });
    expect(await counted(byTag)).toBe(70);
    // A discount on the whole bill comes off both.
    const discounted = await visit(PEST, 90, { scheduled_date: '2027-01-10' });
    await bill(null, [[PEST, 100], [LAWN, 50], ['Discount', -15]], { service_date: '2027-01-10' });
    expect(await counted(discounted)).toBe(90);
  });

  test('a refunded bill or year counts $0 the first time, on a Recalculate and for an amount recorded before', async () => {
    const day = (scheduled_date) => ({ scheduled_date });
    const billed = await visit(PEST, 100, day('2027-01-11'));
    await record(billed, PEST, { service_date: '2027-01-11', revenue: 100 });
    await bill(billed, [[PEST, 80]], { status: 'refunded', service_date: '2027-01-11' });
    const [term, invoice] = [randomUUID(), await bill(null, [['12 months prepaid', 348]], { status: 'refunded' })];
    await trx('annual_prepay_terms').insert({ id: term, customer_id, term_start: '2027-01-01', term_end: '2028-01-01', prepay_amount: 348, coverage_visit_count: 4, prepay_invoice_id: invoice, status: 'cancelled' });
    await trx('invoices').where({ id: invoice }).update({ annual_prepay_term_id: term });
    const covered = await visit(PEST, 100, { ...day('2027-01-12'), annual_prepay_term_id: term, prepaid_amount: 87, prepaid_method: 'annual_prepay_invoice' });
    for (const id of [billed, covered]) {
      expect(await counted(id)).toBe(0);
      for (const options of [{ recomputeRevenue: true }, { keepRecordedRevenue: true }]) {
        await calculateJobCost(id, trx, options);
        expect(await stored(id)).toBe(0);
      }
    }
  });

  test('one calculation reads nothing twice, for a priced, a free, a free but billed, an older and a record-billed visit', async () => {
    const priced = await visit(PEST, 100);
    await bill(priced, [[PEST, 100]]);
    const [free, billedFree] = [await visit(LAWN, 80), await visit(LAWN, 80)];
    await settle(free, 'intentionally_free');
    await settle(billedFree, 'intentionally_free', await bill(billedFree, [[LAWN, 80]]));
    const older = await visit(PEST, 90, { scheduled_date: '2026-12-20' });
    await calculateJobCost(older, trx);
    const recorded = await visit('Mosquito Service', 70);
    await record(recorded, 'Mosquito Service');
    const { id: service_record_id } = await trx('service_records').where({ scheduled_service_id: recorded }).first('id');
    await bill(null, [['Mosquito Service', 70]], { service_record_id });
    let reads = [];
    // What is read again on purpose: the rows checked under the visit's lock before the cost is saved.
    let locked = false;
    trx.on('query', ({ sql, bindings }) => {
      locked ||= / for update$/.test(sql);
      if (/^select/.test(sql) && !locked) reads.push(`${sql} ${bindings}`);
    });
    for (const [id, amount] of [[priced, 100], [free, 0], [billedFree, 80], [older, 90], [recorded, 70]]) {
      [reads, locked] = [[], false];
      expect(await counted(id)).toBe(amount);
      expect(reads.filter((read, index) => reads.indexOf(read) !== index)).toEqual([]);
      expect(reads.filter((read) => /"visit_billing_dispositions" where "scheduled_service_id"/.test(read))).toHaveLength(1);
      expect(reads.filter((read) => /"service_records" where "id"/.test(read) && read.includes(service_record_id) && id === recorded)).toEqual([]);
    }
  });

  test('the bills of a visit whose bill was voided are read once to compare it, and its plan rate only when it has no price', async () => {
    for (const [price, planReads] of [[100, 0], [null, 1]]) {
      const id = await visit(PEST, price);
      await record(id, PEST);
      await bill(id, [[PEST, 80]]);
      await counted(id);
      await trx('invoices').where({ scheduled_service_id: id }).update({ status: 'void' });
      const [svc, rec] = [await trx('scheduled_services').where({ id }).first(), await trx('service_records').where({ scheduled_service_id: id }).first()];
      const reads = [];
      const listen = ({ sql }) => reads.push(sql);
      trx.on('query', listen);
      expect(await revenueAsBilled(trx, svc, rec, { stored: 80, customer: { id: customer_id, monthly_rate: 29 } })).toMatchObject({ billed: price ?? 29, withdrawn: true });
      trx.removeListener('query', listen);
      for (const table of ['invoices', 'visit_billing_dispositions" where "scheduled_service_id']) expect(reads.filter((sql) => sql.startsWith('select') && sql.includes(`from "${table}"`))).toHaveLength(1);
      expect(reads.filter((sql) => sql.includes('"customer_plan_rates"'))).toHaveLength(planReads);
    }
  });

  test('the bills around a visit are read once', async () => {
    const id = await visit(PEST, 100);
    await bill(id, [[PEST, 100]]);
    const reads = [];
    trx.on('query', ({ sql }) => { if (/^select .*"line_items".* from "invoices"/.test(sql)) reads.push(sql); });
    expect(await counted(id)).toBe(100);
    expect(reads).toHaveLength(1);
  });

  test('whatever the mix of lines, links, discounts and siblings, the visits add up to the bills to the cent', async () => {
    let seed = 20270101;
    const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const SERVICES = [PEST, LAWN, 'Quarterly Rodent Bait Station Service', 'Bi-Monthly Tree & Shrub Care Service', PEST];
    const seen = new Set();
    for (let round = 0; round < 80; round += 1) {
      const visits = [];
      for (let n = 0; n <= random(4); n += 1) {
        const type = SERVICES[random(SERVICES.length)];
        const id = await visit(type, 40 + random(9000) / 100);
        await record(id, type);
        visits.push({ id, type });
      }
      const ids = visits.map(({ id }) => id);
      let billed = 0;
      for (let n = 0; n <= random(2); n += 1) {
        const lines = visits.map(({ id, type }, index) => {
          const tag = random(3);
          const amount = (3000 + random(20000)) / 100;
          return [{ description: type, client_id: `charge_${index}` }, { description: 'Service', scheduled_service_id: id }, { description: 'Service', client_id: `scheduled_${id}_primary` }].map((line) => ({ ...line, quantity: 1, unit_price: amount, amount }))[tag];
        });
        const discounts = [];
        if (random(2)) discounts.push({ description: 'Discount', amount: -(1 + random(1500)) / 100 });
        if (random(2)) discounts.push({ description: 'Promo', amount: -(1 + random(1500)) / 100, discount_for: lines[0].client_id });
        const addOn = random(3) ? [] : [{ description: 'Wasp nest', amount: (100 + random(5000)) / 100 }];
        const fee = random(3) ? [] : [{ description: 'One-time setup fee', amount: 99 }];
        const charged = [...lines, ...addOn].reduce((sum, line) => sum + Math.round(line.amount * 100), 0);
        const off = discounts.reduce((sum, line) => sum - Math.round(line.amount * 100), 0);
        const link = random(2); // to the visit, or only to its service record
        const { id: service_record_id } = await trx('service_records').where({ scheduled_service_id: ids[0] }).first('id');
        const invoice = await bill(link ? ids[0] : null, [], { ...(link ? {} : { service_record_id }), subtotal: (charged + (fee.length ? 9900 : 0)) / 100, discount_amount: off / 100, line_items: JSON.stringify([...fee, ...lines, ...addOn, ...discounts]) });
        if (n) await trx('scheduled_services').whereIn('id', ids).update({ first_application_invoice_id: invoice });
        else for (const id of ids.slice(1)) await settle(id, 'billed_elsewhere', invoice);
        billed += charged - off;
        seen.add(`${visits.length} visits, ${link ? 'visit' : 'record'}, bill ${n + 1}`);
      }
      const shares = [];
      for (const id of ids) shares.push(Math.round(await counted(id) * 100));
      expect({ round, counted: shares.reduce((sum, cents) => sum + cents, 0) }).toEqual({ round, counted: billed });
    }
    expect(seen.size).toBe(16); // every size, link and number of bills came up
  });

  describe('a visit before January 1, 2027 that already counts an amount', () => {
    const DAY = { scheduled_date: '2026-12-31' };
    const older = async (price, revenue) => {
      const id = await visit(PEST, price, DAY);
      await record(id, PEST, { service_date: '2026-12-31', revenue });
      await trx('job_costs').insert({ scheduled_service_id: id, customer_id, technician_id, service_date: '2026-12-31', service_type: PEST, revenue, products_cost: 0, labor_cost: 0, drive_cost: 0, total_cost: 0, products_used: '[]' });
      return id;
    };

    test.each([['an expense or Recalculate', {}], ['the nightly GPS run', { keepRecordedRevenue: true }], ['a backfill', { recomputeRevenue: true }]])('keeps it through %s', async (_by, opts) => {
      const [billed, free] = [await older(90, 90), await older(117, 0)];
      await bill(billed, [[PEST, 60]]);
      await settle(free, 'intentionally_free');
      await bill(free, [[PEST, 117]]);
      expect([await counted(billed, opts), await counted(free, opts)]).toEqual([90, 0]);
      expect([await stored(billed), await stored(free)]).toEqual([90, 0]);
    });

    test('keeps it with no service record, still takes a new cost, and goes to $0 when it is marked free', async () => {
      const id = await older(90, 90);
      await trx('service_records').where({ scheduled_service_id: id }).del();
      await bill(id, [[PEST, 60]]);
      expect(await counted(id)).toBe(90);
      const other = await older(90, 90);
      await settle(other, 'intentionally_free');
      expect(await counted(other, { recomputeRevenue: true })).toBe(0);
    });

    test('counts its bill when it is costed for the first time', async () => {
      const id = await visit(PEST, 90, DAY);
      await bill(id, [[PEST, 60]]);
      expect(await counted(id)).toBe(60);
    });
  });

  test('a visit whose costs name only its record keeps one row, and an older one keeps its amount', async () => {
    for (const [day, kept] of [['2027-01-08', 60], ['2026-12-31', 90]]) {
      const id = await visit(PEST, 90, { scheduled_date: day });
      await record(id, PEST, { service_date: day });
      await counted(id);
      await trx('job_costs').where({ scheduled_service_id: id }).update({ scheduled_service_id: null });
      await bill(id, [[PEST, 60]], { service_date: day });
      expect(await counted(id)).toBe(kept);
      expect(await trx('job_costs').where({ service_date: day }).select('scheduled_service_id', 'revenue')).toEqual([{ scheduled_service_id: id, revenue: kept.toFixed(2) }]);
    }
  });

  describe('the nightly run', () => {
    const NOW = new Date('2027-01-20T06:40:00Z');
    const gates = ['GATE_TECH_OPEN_TIME', 'GATE_TECH_COST_RATES'];
    const before = gates.map((name) => process.env[name]);
    beforeEach(() => gates.forEach((name) => { process.env[name] = 'true'; }));
    afterEach(() => gates.forEach((name, index) => { if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index]; }));

    const paidYear = async (id, stamp = {}) => {
      const [term, invoice] = [randomUUID(), await bill(null, [['12 months prepaid', 348]])];
      await trx('annual_prepay_terms').insert({ id: term, customer_id, term_start: '2027-01-01', term_end: '2028-01-01', prepay_amount: 348, coverage_visit_count: 4, prepay_invoice_id: invoice, status: 'active' });
      await trx('invoices').where({ id: invoice }).update({ annual_prepay_term_id: term });
      await trx('scheduled_services').where({ id }).update({ annual_prepay_term_id: term, ...stamp });
    };
    const STAMP = { prepaid_amount: 87, prepaid_method: 'annual_prepay_invoice' };
    const takeBack = async (id, status) => {
      const { annual_prepay_term_id: term } = await trx('scheduled_services').where({ id }).first();
      await trx('invoices').where({ annual_prepay_term_id: term }).update({ status });
      await trx('annual_prepay_terms').where({ id: term }).update({ status: 'cancelled' });
    };

    test('counts again a visit whose year was paid after it was done, and writes the costs of one closed by hand', async () => {
      const late = await visit(PEST, null, { scheduled_date: '2027-01-08' });
      await record(late, PEST, { service_date: '2027-01-08' });
      expect(await counted(late)).toBe(29);
      await paidYear(late);
      const byHand = await visit(LAWN, 75, { scheduled_date: '2027-01-09' });
      const cents = await visit(LAWN, 100, { scheduled_date: '2027-01-10' });
      await counted(cents);
      await bill(cents, [[LAWN, 99.5]]); // under the $1 the daily check allows
      await recostNightly({ now: NOW, conn: trx });
      expect([await stored(late), await stored(byHand), await stored(cents)]).toEqual([87, 75, 99.5]);
    });

    const made = async (type, price, { notes = null, status = 'completed', ...fields } = {}) => {
      const id = await visit(type, price, fields);
      await record(id, type, { status, structured_notes: notes && JSON.stringify(notes) });
      return id;
    };
    const FEE = [['One-time setup fee', 99]];
    // Every way a bill can reach a visit, by what became of the bill, by whose visit it is. Priced $100, billed $80 (a home), cut again at $70.
    // The visits were costed while the bill stood. [one visit, several homes, marked free, in a paid year]
    const CELLS = {
      visit: { live: [80, 80, 80, 87], draft: [80, 80, 80, 87], void: [100, 100, 0, 87], refunded: [0, 0, 0, 87], replaced: [70, 70, 70, 87] },
      record: { live: [80, 80, 80, 87], draft: [80, 80, 80, 87], void: [100, 100, 0, 87], refunded: [0, 0, 0, 87], replaced: [70, 70, 70, 87] },
      // An old service record that names no visit: alone it is its visit's bill, with other homes on it nobody can say.
      oldRecord: { live: [80, 100, 80, 87], draft: [80, 100, 80, 87], void: [100, 100, 0, 87], refunded: [0, 100, 0, 87], replaced: [70, 100, 70, 87] },
      line: { live: [80, 80, 80, 87], draft: [80, 80, 80, 87], void: [100, 100, 0, 87], refunded: [0, 0, 0, 87], replaced: [70, 70, 70, 87] },
      // By its day and its words: two homes of one service answer to the same line, so neither takes it.
      day: { live: [80, 100, 80, 87], draft: [80, 100, 80, 87], void: [100, 100, 0, 87], refunded: [0, 100, 0, 87], replaced: [70, 100, 70, 87] },
      none: { live: [100, 100, 0, 87], draft: [100, 100, 0, 87], void: [100, 100, 0, 87], refunded: [100, 100, 0, 87], replaced: [100, 100, 0, 87] },
    };
    const WHOSE = ['one', 'homes', 'free', 'year'];
    const cut = async (link, ids, amount, status) => {
      const { id: service_record_id } = await trx('service_records').where({ customer_id, scheduled_service_id: link === 'oldRecord' ? null : ids[0] }).first('id');
      const at = { visit: [ids[0], {}], record: [null, { service_record_id }], oldRecord: [null, { service_record_id }], line: [null, {}], day: [null, {}], none: [null, { service_date: '2027-01-02' }] }[link];
      const lines = ids.map((id) => ({ description: PEST, quantity: 1, unit_price: amount, amount, ...(link === 'line' ? { scheduled_service_id: id } : {}) }));
      const invoice = await bill(at[0], ids.map(() => [PEST, amount]), { ...at[1], status, line_items: JSON.stringify(lines) });
      if (['visit', 'record', 'oldRecord'].includes(link)) for (const id of ids.slice(1)) await trx('visit_billing_dispositions').insert({ scheduled_service_id: id, disposition: 'billed_elsewhere', invoice_id: invoice }).onConflict('scheduled_service_id').merge();
      return invoice;
    };
    const cell = async (link, state, whose) => {
      customer_id = randomUUID(); // bills are read by customer
      await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142', monthly_rate: 29 });
      const own = link === 'oldRecord' ? await visit(PEST, 100, { scheduled_date: '2027-01-09' }) : await made(PEST, 100); // alone on its day, so its record is found
      if (link === 'oldRecord') await record(null, PEST, { service_date: '2027-01-09' });
      const ids = [own, ...(whose === 'homes' ? [await made(PEST, 100), await made(PEST, 100)] : [])];
      if (whose === 'free') await settle(ids[0], 'intentionally_free');
      if (whose === 'year') await paidYear(ids[0]);
      const invoice = await cut(link, ids, 80, 'paid');
      for (const id of ids) await counted(id);
      if (state !== 'live') await trx('invoices').where({ id: invoice }).update({ status: state === 'replaced' ? 'void' : state });
      if (state === 'replaced') await cut(link, ids, 70, 'paid');
      return ids;
    };

    test('every link, state and kind of visit counts what stands, and a second run queues none', async () => {
      const ids = {};
      for (const [link, states] of Object.entries(CELLS)) for (const state of Object.keys(states)) for (const whose of WHOSE) ids[`${link} ${state} ${whose}`] = await cell(link, state, whose);
      await recostNightly({ now: NOW, conn: trx });
      const found = {};
      for (const [name, visits] of Object.entries(ids)) { found[name] = []; for (const id of visits) found[name].push(await stored(id)); }
      const wanted = Object.entries(CELLS).flatMap(([link, states]) => Object.entries(states).flatMap(([state, amounts]) => WHOSE.map((whose, index) => (
        [`${link} ${state} ${whose}`, ids[`${link} ${state} ${whose}`].map(() => amounts[index])]))));
      expect(found).toEqual(Object.fromEntries(wanted));
      expect(await recostNightly({ now: NOW, conn: trx })).toMatchObject({ recosted: 0, skipped: 0, failed: 0 });
    });

    // Each kind: the visits as they were costed, the money that came after, and what they count once the nightly run has been.
    const KINDS = {
      'a bill cut later': { visits: () => [made(LAWN, 100)], then: ([id]) => bill(id, [[LAWN, 70]]), counts: [70] },
      'only a setup fee': { visits: () => [made(PEST, 90)], then: ([id]) => bill(id, FEE), counts: [90] },
      'a callback': { visits: () => [made(PEST, null, { is_callback: true })], then: ([id]) => bill(id, [[PEST, 40]]), counts: [0] },
      'marked free': { visits: () => [made(LAWN, 80)], then: async ([id]) => { await settle(id, 'intentionally_free'); await bill(id, FEE); }, counts: [0] },
      'nobody performed it': { visits: () => [made(PEST, 350, { notes: { visitOutcome: 'inspection_only' } })], then: ([id]) => bill(id, FEE), counts: [0] },
      'a record meant to stay incomplete': { visits: () => [made(PEST, 90, { status: 'incomplete' })], then: () => {}, counts: [90] },
      'a record meant to stay incomplete, billed later': { visits: () => [made(PEST, 90, { status: 'incomplete' })], then: ([id]) => bill(id, [[PEST, 60]]), counts: [60] },
      'a year paid later': { visits: () => [made('Mosquito Service', null)], then: ([id]) => paidYear(id), counts: [87] },
      'one bill for three homes': {
        visits: () => [made(PEST, 100), made(PEST, 100), made(PEST, 100)],
        then: async ([first, ...others]) => { const shared = await bill(first, [[PEST, 80], [PEST, 80], [PEST, 80]]); for (const id of others) await settle(id, 'billed_elsewhere', shared); },
        counts: [80, 80, 80],
      },
      'a bill that does not say whose line is whose': {
        visits: () => [made(PEST, 105), made(PEST, 95)],
        then: async (ids) => { const shared = await bill(null, [[PEST, 110], [PEST, 120], [PEST, 130]]); for (const id of ids) await settle(id, 'billed_elsewhere', shared); },
        counts: [105, 95],
      },
      'a first bill': {
        visits: () => [made(PEST, 300), made(LAWN, null)],
        then: async (ids) => { const first = await bill(ids[0], [['Lawn Care', 90], ['Pest Control (Quarterly)', 100]], FIRST_BILL); await trx('scheduled_services').whereIn('id', ids).update({ first_application_invoice_id: first }); },
        counts: [100, 90],
      },
      'a bill voided, with a setup fee bill still standing': {
        visits: () => [made(PEST, 100)], costed: ([id]) => bill(id, [[PEST, 80]]),
        then: async ([id]) => { await trx('invoices').where({ scheduled_service_id: id }).update({ status: 'void' }); await bill(id, FEE); }, counts: [100],
      },
      'a bill changed and then voided': {
        visits: () => [made(PEST, 100)], costed: ([id]) => bill(id, [[PEST, 80]]),
        then: ([id]) => trx('invoices').where({ scheduled_service_id: id }).update({ status: 'void', subtotal: 65, line_items: JSON.stringify([{ description: PEST, amount: 65 }]) }), counts: [100],
      },
      'a bill that charged only the other visit, voided': {
        visits: () => [made(PEST, 100), made(LAWN, 50)], costed: async ([pest, lawn]) => settle(lawn, 'billed_elsewhere', await bill(pest, [[PEST, 80]])),
        then: ([pest]) => trx('invoices').where({ scheduled_service_id: pest }).update({ status: 'void' }), counts: [100, 50],
      },
      'a bill voided, on a record meant to stay incomplete': {
        visits: () => [made(PEST, 100, { status: 'incomplete' })], costed: ([id]) => bill(id, [[PEST, 80]]),
        then: ([id]) => trx('invoices').where({ scheduled_service_id: id }).update({ status: 'void' }), counts: [100],
      },
      'a bill voided, with no record': {
        visits: () => [visit(PEST, 100)], costed: ([id]) => bill(id, [[PEST, 80]]),
        then: ([id]) => trx('invoices').where({ scheduled_service_id: id }).update({ status: 'void' }), counts: [100],
      },
      'two bills voided, and no price': {
        visits: () => [made(PEST, null)], costed: async ([id]) => { await bill(id, [[PEST, 80]]); await bill(id, [['Wasp nest', 25]]); },
        then: ([id]) => trx('invoices').where({ scheduled_service_id: id }).update({ status: 'void' }), counts: [29],
      },
      'a bill voided on a callback': {
        visits: () => [made(PEST, null, { is_callback: true })], costed: ([id]) => bill(id, [[PEST, 80]]),
        then: ([id]) => trx('invoices').where({ scheduled_service_id: id }).update({ status: 'void' }), counts: [0],
      },
      'an amount no bill gave, and no price': {
        visits: () => [made(PEST, null)], costed: async ([id]) => { await trx('service_records').where({ scheduled_service_id: id }).update({ revenue: 44 }); await bill(id, [[PEST, 80]], { status: 'void' }); },
        then: () => {}, counts: [44],
      },
      'a paid year voided': { visits: () => [made(PEST, 100)], costed: ([id]) => paidYear(id, STAMP), then: ([id]) => takeBack(id, 'void'), counts: [100] },
      'a paid year refunded': { visits: () => [made(PEST, 100)], costed: ([id]) => paidYear(id, STAMP), then: ([id]) => takeBack(id, 'refunded'), counts: [0] },
      'a paid year refunded, and no stamp on the visit': { visits: () => [made(PEST, 100)], costed: ([id]) => paidYear(id), then: ([id]) => takeBack(id, 'refunded'), counts: [100] },
      'a paid year refunded, and the visit billed since': {
        visits: () => [made(PEST, 100)], costed: ([id]) => paidYear(id, STAMP), then: async ([id]) => { await takeBack(id, 'refunded'); await bill(id, [[PEST, 95]]); }, counts: [95],
      },
      'a bill refunded, and no price': {
        visits: () => [made(PEST, null)], costed: ([id]) => bill(id, [[PEST, 80]]),
        then: ([id]) => trx('invoices').where({ scheduled_service_id: id }).update({ status: 'refunded' }), counts: [0],
      },
      'a bill refunded, with a setup fee bill still standing': {
        visits: () => [made(PEST, 100)], costed: ([id]) => bill(id, [[PEST, 80]]),
        then: async ([id]) => { await trx('invoices').where({ scheduled_service_id: id }).update({ status: 'refunded' }); await bill(id, FEE); }, counts: [0],
      },
      'only the setup fee refunded': {
        visits: () => [made(PEST, 100)], costed: ([id]) => bill(id, FEE),
        then: ([id]) => trx('invoices').where({ scheduled_service_id: id }).update({ status: 'refunded' }), counts: [100],
      },
      'two cost rows': {
        visits: () => [made(PEST, 90)],
        then: async ([id]) => { const { id: _own, ...row } = await trx('job_costs').where({ scheduled_service_id: id }).first(); await trx('job_costs').insert({ ...row, created_at: new Date(), products_used: '[]' }); await bill(id, [[PEST, 60]]); },
        counts: [60],
      },
      'a cost row that names only the record': {
        visits: () => [made(PEST, 90)],
        then: async ([id]) => { await trx('job_costs').where({ scheduled_service_id: id }).update({ scheduled_service_id: null }); await bill(id, [[PEST, 60]]); },
        counts: [60],
      },
      'two cost rows, one that names only the record': {
        visits: () => [made(PEST, 90)],
        then: async ([id]) => { const { id: _own, ...row } = await trx('job_costs').where({ scheduled_service_id: id }).first(); await trx('job_costs').insert({ ...row, created_at: new Date(), scheduled_service_id: null, products_used: '[]' }); await bill(id, [[PEST, 60]]); },
        counts: [60],
      },
      'closed by hand, with no costs': { uncosted: true, visits: () => [made(LAWN, 75)], then: () => {}, counts: [75] },
      'closed by hand, with no costs and a record meant to stay incomplete': { uncosted: true, visits: () => [made(LAWN, 75, { status: 'incomplete' })], then: () => {}, counts: [75] },
    };

    test('a second run queues none, whatever the kind of visit', async () => {
      const all = {};
      for (const [kind, { visits, costed, then, uncosted }] of Object.entries(KINDS)) {
        all[kind] = await Promise.all(visits());
        if (costed) await costed(all[kind]);
        if (!uncosted) for (const id of all[kind]) await counted(id);
        await then(all[kind]);
      }
      const rows = async () => Number((await trx('job_costs').count('* as n').first()).n);
      const before = await rows();
      await recostNightly({ now: NOW, conn: trx });
      // A repair changes the row that is there. Only the visits with none get one.
      expect(await rows()).toBe(before + Object.values(KINDS).filter(({ uncosted }) => uncosted).length);
      const amounts = {};
      for (const [kind, ids] of Object.entries(all)) {
        amounts[kind] = [];
        for (const id of ids) amounts[kind].push(await stored(id));
      }
      expect(amounts).toEqual(Object.fromEntries(Object.entries(KINDS).map(([kind, { counts }]) => [kind, counts])));
      const writes = [];
      trx.on('query', ({ sql }) => { if (/^(insert|update|delete)/.test(sql)) writes.push(sql); });
      expect(await recostNightly({ now: NOW, conn: trx })).toMatchObject({ recosted: 0, skipped: 0, failed: 0 });
      expect(writes).toEqual([]);
    });

    test('leaves the visits before January 1, 2027 as they are, also those its GPS drives reach', async () => {
      const old = await visit(PEST, null, { scheduled_date: '2026-12-31' });
      await record(old, PEST, { service_date: '2026-12-31' });
      await counted(old);
      await paidYear(old);
      const byHand = await visit(LAWN, 75, { scheduled_date: '2026-12-31' });
      const equipment_id = randomUUID();
      await trx('equipment').insert({ id: equipment_id, name: 'Sample van', category: 'vehicle' });
      await trx('technician_cost_cards').insert({
        technician_id, effective_date: '2026-12-01', kind: 'imputed', imputed_hourly_rate: 10, paid_hours_per_week: 40, paid_hours_per_day: 8, paid_days_off_per_year: 0, vehicle_equipment_id: equipment_id,
      });
      await trx('vehicle_cost_cards').insert({ equipment_id, effective_date: '2026-12-01', loss_of_value_per_year: 0, insurance_per_year: 0, loan_interest_per_year: 0, other_fixed_per_year: 0, fuel_per_mile: 0.3, upkeep_per_mile: 0.2 });
      await trx('visit_gps_legs').insert({ scheduled_service_id: old, leg_group_key: old, technician_id, service_date: '2026-12-31', status: 'matched', algorithm_version: 1, drive_minutes: 30, drive_miles: 40 });
      // The first night of the year reaches December 31 and 30.
      expect(await recostNightly({ now: new Date('2027-01-01T06:40:00Z'), conn: trx })).toMatchObject({ recosted: 1, failed: 0 });
      expect(Number((await trx('job_costs').where({ scheduled_service_id: old }).first('drive_cost')).drive_cost)).toBe(20);
      await recostNightly({ now: NOW, conn: trx });
      expect([await stored(old), await stored(byHand)]).toEqual([29, null]);
    });
  });
});
