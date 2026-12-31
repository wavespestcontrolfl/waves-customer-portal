/**
 * IB add_visit_service through the Schedule screen's real preview and save, on a real Postgres. Self-skips without
 * DATABASE_URL. Synthetic customers only; nothing is sent.
 */
const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

postgres('add_visit_service on real Postgres', () => {
  const OFFICE = { isAdmin: true, fullAccess: false, technicianId: null };
  const GATES = ['GATE_IB_PLATFORM', 'GATE_IB_ADD_VISIT_SERVICE'];
  let db; let Tool; let schedule; const saved = {}; const people = []; const payers = []; let nest; let fixed; let pest;

  const service = async (over) => {
    const id = randomUUID();
    const [row] = await db('services').insert({ id, service_key: `ibtest_${id.slice(0, 8)}`, name: `Test Service ${id.slice(0, 8)}`, category: 'pest_control', billing_type: 'one_time', pricing_type: 'variable', base_price: null, is_active: true, ...over }).returning('*');
    return row;
  };
  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const key of GATES) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    db = require('../models/db');
    Tool = require('../services/intelligence-bar/add-visit-service-tools');
    schedule = require('../routes/admin-schedule');
    [nest, fixed, pest] = [await service({}), await service({ pricing_type: 'fixed', base_price: 60 }), await service({ billing_type: 'recurring', frequency: 'quarterly' })];
  }, 120000);
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await db('invoices').whereIn('customer_id', people).del();
    await db('scheduled_services').whereIn('customer_id', people).del();
    await db('customers').whereIn('id', people).del().catch(() => {});
    await db('payers').whereIn('id', payers).del().catch(() => {});
    await db('services').whereIn('id', [nest.id, fixed.id, pest.id]).del().catch(() => {});
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.destroy();
  });

  async function booked(over = {}, customer = {}) {
    const customerId = randomUUID(); const id = randomUUID();
    people.push(customerId);
    await db('customers').insert({ id: customerId, first_name: 'Test', last_name: 'Example', phone: testPhone(), address_line1: '4120 Example Heron Dr', city: 'Sampleton', zip: '34205', billing_mode: 'per_visit', active: true, ...customer });
    await db('scheduled_services').insert({ id, customer_id: customerId, scheduled_date: '2099-03-02', window_start: '09:00', window_end: '10:00', service_id: pest.id, service_type: pest.name, status: 'confirmed', estimated_price: 120, primary_line_price: 120, create_invoice_on_complete: true, ...over });
    return { id, customerId };
  }
  const run = (v, over = {}, card = null) => Tool.executeAddVisitServiceTool('add_visit_service', { appointment_id: v.id, service_id: nest.id, price: 95, ...over, ...(card ? { confirmed: true, _verified_add_visit_service_version: card._version } : {}) }, OFFICE);
  const words = (card) => Tool.cardLines(card).map((l) => l.text).join('\n');
  const stored = async (v) => ({
    total: Number((await db('scheduled_services').where({ id: v.id }).first('estimated_price')).estimated_price),
    lines: (await db('scheduled_service_addons').where({ scheduled_service_id: v.id }).orderBy('service_name')).map((a) => [a.service_name, Number(a.estimated_price), a.recurring_pattern]),
  });
  const PLAIN = { total: 120, lines: [] };

  test('the card shows the old and new total and writes nothing; Confirm adds the one line, once', async () => {
    const v = await booked();
    const card = await run(v);
    expect(card).toMatchObject({ preview: true, old_total: '$120.00', new_total: '$215.00', added_price: '$95.00', price_source: 'request' });
    expect(words(card)).toMatch(/Visit total: \$120\.00 → \$215\.00, before any tax/);
    expect(words(card)).toMatch(/for \$95\.00 \(check this price: the catalog has no set price for it\)/);
    expect(words(card)).toMatch(/Nothing is sent, charged or billed now/);
    expect(await stored(v)).toEqual(PLAIN);
    expect(await run(v, {}, card)).toMatchObject({ success: true, old_total: '$120.00', new_total: '$215.00' });
    expect(await stored(v)).toEqual({ total: 215, lines: [[nest.name, 95, 'one_time']] });
    // The edit screen takes a line's minutes off the visit's own, so the new line has none.
    expect(await db('scheduled_service_addons').where({ scheduled_service_id: v.id }).pluck('estimated_duration_minutes')).toEqual([null]);
    expect(await db('invoices').where({ customer_id: v.customerId })).toEqual([]);
    expect(await run(v, {}, card)).toMatchObject({ code: 'service_already_on_visit' });
    expect((await stored(v)).total).toBe(215);
  });

  test('no price is invented: a fixed catalog price is used and named, any other service is asked for', async () => {
    const v = await booked();
    expect(await run(v, { price: undefined })).toMatchObject({ code: 'price_needed' });
    const card = await run(v, { service_id: undefined, service_name: ` ${fixed.name.toUpperCase()} `, price: undefined });
    expect(card).toMatchObject({ added_service: fixed.name, new_total: '$180.00', price_source: 'catalog' });
    expect(words(await run(v, { service_id: fixed.id, price: 50 }))).toMatch(/check this price: the catalog price is \$60\.00/);
    for (const price of [0, -5, 10.005, 20000, '95', null]) expect(await run(v, { price })).toMatchObject({ code: 'invalid_input' });
    expect(await run(v, { service_id: undefined, service_name: nest.name.slice(0, -2) })).toMatchObject({ code: 'service_not_found', error: expect.stringContaining(nest.name) });
    expect(await stored(v)).toEqual(PLAIN);
  });

  test('lines and discounts already on the visit are kept, and the visit’s own percent discount reaches the new line', async () => {
    const v = await booked({ estimated_price: 144, discount_type: 'percentage', discount_amount: 10, discount_dollars: 16 });
    await db('scheduled_service_addons').insert({ scheduled_service_id: v.id, service_id: fixed.id, service_name: fixed.name, base_price: 50, estimated_price: 40, discount_type: 'fixed_amount', discount_amount: 10, discount_dollars: 10, recurring_pattern: 'quarterly' });
    const card = await run(v, { price: 100 });
    expect(card).toMatchObject({ old_total: '$144.00', new_total: '$234.00', total_goes_up_by: '$90.00' });
    expect(words(card)).toMatch(/own discount applies to it too, so the total goes up by \$90\.00/);
    expect(await run(v, { price: 100 }, card)).toMatchObject({ success: true });
    const after = await stored(v);
    expect(after.total).toBe(234);
    expect(after.lines).toEqual(expect.arrayContaining([[fixed.name, 40, 'quarterly'], [nest.name, 100, 'one_time']]));
  });

  test('a visit whose stored prices do not add up, or whose old discount would be lost, is refused', async () => {
    const line = (v, over) => db('scheduled_service_addons').insert({ scheduled_service_id: v.id, service_id: fixed.id, service_name: fixed.name, base_price: 50, estimated_price: 50, ...over });
    // $120 stored over a $100 line and no discount: adding $95 would save $195, not $215.
    expect(await run(await booked({ primary_line_price: 100 }))).toMatchObject({ code: 'other_prices_move' });
    // A discounted line from before full prices were stored: posting it back would drop its discount.
    const old = await booked({ estimated_price: 160 });
    await line(old, { base_price: null, estimated_price: 40, discount_type: 'fixed_amount', discount_amount: 10, discount_dollars: 10 });
    expect(await run(old)).toMatchObject({ code: 'other_prices_move' });
    // An old line without a catalog id is looked up again by its key or name, which can change whether it repeats.
    for (const known of [{ service_key_snapshot: fixed.service_key }, {}]) {
      const idless = await booked({ estimated_price: 170 });
      await line(idless, { service_id: null, ...known });
      expect(await run(idless)).toMatchObject({ code: 'other_prices_move' });
    }
    // A stored discount that no longer matches its rule would be worked out anew on the old work too.
    const stale = await booked({ estimated_price: 115, discount_type: 'percentage', discount_amount: 10, discount_dollars: 5 });
    for (const stacking of ['true', 'false']) {
      const was = process.env.GATE_DISCOUNT_STACKING;
      process.env.GATE_DISCOUNT_STACKING = stacking;
      try { expect(await run(stale)).toMatchObject({ code: 'other_prices_move' }); } finally { if (was === undefined) delete process.env.GATE_DISCOUNT_STACKING; else process.env.GATE_DISCOUNT_STACKING = was; }
    }
    // The save drops an old line with no name.
    const nameless = await booked();
    await line(nameless, { service_name: ' ', base_price: null, estimated_price: null });
    expect(await run(nameless)).toMatchObject({ code: 'other_prices_move' });
    const sound = await booked({ estimated_price: 170 });
    await line(sound);
    expect(await run(sound)).toMatchObject({ preview: true, new_total: '$265.00' });
  });

  test('a finished, cancelled, free or unpriced visit is refused', async () => {
    const cases = [[{ status: 'completed' }, 'visit_finished'], [{ status: 'cancelled' }, 'visit_not_open'], [{ status: 'no_show' }, 'visit_not_open'], [{ held_at: new Date() }, 'visit_not_open'], [{ customer_pick_by: new Date(Date.now() + 864e5), window_start: null, window_end: null }, 'visit_not_open'], [{ is_callback: true }, 'visit_free'], [{ service_type: 'Pest Follow-Up' }, 'visit_free'], [{ service_type: 'Estimate' }, 'visit_free'], [{ estimated_price: null, primary_line_price: null }, 'visit_unpriced'], [{ estimated_price: 0, primary_line_price: 0 }, 'visit_unpriced'], [{ prepaid_amount: 120, prepaid_at: new Date() }, 'visit_money_committed']];
    for (const [over, code] of cases) expect(await run(await booked(over))).toMatchObject({ code });
  });

  test('a visit that is billed, on the card or after it, is refused and left alone', async () => {
    const v = await booked();
    const card = await run(v);
    await db('invoices').insert({ token: randomUUID(), invoice_number: `AVS-${v.id.slice(0, 8)}`, customer_id: v.customerId, scheduled_service_id: v.id, title: 'Test', status: 'draft', total: 120, subtotal: 120, line_items: '[]' });
    expect(await run(v)).toMatchObject({ code: 'visit_money_committed' });
    expect(await run(v, {}, card)).toMatchObject({ code: 'visit_money_committed', preview_changed: true });
    expect(await stored(v)).toEqual(PLAIN);
  });

  test('monthly membership and a payer on NET terms are refused; a pay-on-receipt payer is named and pinned', async () => {
    expect(await run(await booked({}, { billing_mode: 'annual_prepay' }))).toMatchObject({ code: 'annual_prepay_customer' });
    expect(await run(await booked({}, { billing_mode: 'monthly_membership', monthly_rate: 60 }))).toMatchObject({ code: 'membership_lane' });
    const [payer] = await db('payers').insert({ display_name: 'Example Property Group', payment_terms: 'net30' }).returning('*');
    payers.push(payer.id);
    const v = await booked({}, { payer_id: payer.id });
    expect(await run(v)).toMatchObject({ code: 'payer_on_statement', error: expect.stringContaining('NET 30') });
    await db('payers').where({ id: payer.id }).update({ payment_terms: 'due_on_receipt' });
    const card = await run(v);
    expect(words(card)).toMatch(/This visit bills Example Property Group, not the customer/);
    await db('customers').where({ id: v.customerId }).update({ payer_id: null });
    expect(await run(v, {}, card)).toMatchObject({ code: 'preview_changed' });
    expect(await stored(v)).toEqual(PLAIN);
  });

  test('any change since the card refuses: the price, the catalog price, a line, a new bill', async () => {
    const changes = [
      (v) => db('scheduled_services').where({ id: v.id }).update({ estimated_price: 130, primary_line_price: 130 }),
      (v) => db('scheduled_service_addons').insert({ scheduled_service_id: v.id, service_id: fixed.id, service_name: 'Other line', estimated_price: null }),
      (v) => db('invoices').insert({ token: randomUUID(), invoice_number: `AVB-${v.id.slice(0, 8)}`, customer_id: v.customerId, title: 'By hand', status: 'sent', total: 95, subtotal: 95, line_items: '[]' }),
    ];
    for (const change of changes) {
      const v = await booked();
      const card = await run(v);
      await change(v);
      const before = await stored(v);
      expect(await run(v, {}, card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
      expect(await stored(v)).toEqual(before);
    }
    const v = await booked();
    const card = await run(v, { service_id: fixed.id, price: undefined });
    await db('services').where({ id: fixed.id }).update({ base_price: 75 });
    expect(await run(v, { service_id: fixed.id, price: undefined }, card)).toMatchObject({ code: 'preview_changed' });
    await db('services').where({ id: fixed.id }).update({ base_price: 60 });
    expect(await run(v, {}, null)).toMatchObject({ preview: true });
    expect(await Tool.executeAddVisitServiceTool('add_visit_service', { appointment_id: v.id, service_id: nest.id, price: 95, confirmed: true }, OFFICE)).toMatchObject({ code: 'approval_required' });
  });

  test('a change between the last check and the save is refused under the save’s own locks', async () => {
    const real = schedule.updateVisitDetails;
    const [payer] = await db('payers').insert({ display_name: 'Example Realty', payment_terms: 'due_on_receipt' }).returning('*');
    payers.push(payer.id);
    const races = [
      (v) => db('customers').where({ id: v.customerId }).update({ payer_id: payer.id }),
      (v) => db('scheduled_services').where({ id: v.id }).update({ estimated_price: 130, primary_line_price: 130 }),
      (v) => db('scheduled_service_addons').insert({ scheduled_service_id: v.id, service_id: fixed.id, service_name: 'Other line', estimated_price: null }),
      (v) => db('customers').where({ id: v.customerId }).update({ billing_mode: 'monthly_membership', monthly_rate: 60 }),
      (v) => db('invoices').insert({ token: randomUUID(), invoice_number: `AVD-${v.id.slice(0, 8)}`, customer_id: v.customerId, title: 'By hand', status: 'sent', total: 95, subtotal: 95, line_items: '[]' }),
      () => db('services').where({ id: nest.id }).update({ is_active: false }),
      (v) => db('customers').where({ id: v.customerId }).update({ city: 'Example Moved City' }),
      (v) => db('scheduled_services').where({ id: v.id }).update({ pending_setup_fee: 50 }),
      (v) => db('scheduled_services').insert({ id: randomUUID(), customer_id: v.customerId, scheduled_date: '2099-04-02', service_id: nest.id, service_type: nest.name, status: 'pending', estimated_price: 95 }),
      // Edited in place: the visit's own row and the number of lines stay the same.
      (v) => db('scheduled_service_addons').where({ scheduled_service_id: v.id }).update({ service_name: 'Edited line', estimated_duration_minutes: 45 }),
    ];
    for (const race of races) {
      const v = await booked({ estimated_price: 140 });
      await db('scheduled_service_addons').insert({ scheduled_service_id: v.id, service_id: fixed.id, service_name: 'First line', base_price: 20, estimated_price: 20 });
      const card = await run(v);
      expect(card).toMatchObject({ preview: true, new_total: '$235.00' });
      jest.spyOn(schedule, 'updateVisitDetails').mockImplementationOnce(async (args) => { await race(v); return real(args); });
      expect(await run(v, {}, card)).toMatchObject({ code: 'preview_changed' });
      expect((await stored(v)).lines.map(([name]) => name)).not.toContain(nest.name);
      await db('services').where({ id: nest.id }).update({ is_active: true });
    }
  });

  test('a setup fee or a plan service is refused, and a price set by the home is asked for, not quoted', async () => {
    const setup = await service({ service_key: `ibtest_${randomUUID().slice(0, 8)}_setup` });
    const plan = await service({ billing_type: 'recurring', pricing_type: 'fixed', base_price: 59 });
    const v = await booked();
    expect(await run(v, { service_id: setup.id })).toMatchObject({ code: 'service_priced_elsewhere' });
    for (const price of [undefined, 95]) expect(await run(v, { service_id: plan.id, price })).toMatchObject({ code: 'plan_service' });
    await db('services').whereIn('id', [setup.id, plan.id]).del();
    // Booking prices these by the home (WDO, one-time mosquito); a catalog price on one is a placeholder.
    jest.spyOn(schedule, 'bookingLineIsServerPriced').mockReturnValue(true);
    expect(await run(v, { service_id: fixed.id, price: undefined })).toMatchObject({ code: 'price_needed' });
    const membership = await db('services').where({ service_key: 'waveguard_membership' }).first();
    expect(await run(v, { service_id: membership.id })).toMatchObject({ code: 'plan_service' });
  });

  test('a service that is always free is refused at any price', async () => {
    const free = await service({ name: 'Test Rodent Trapping Follow-Up Visit' });
    expect(await run(await booked(), { service_id: free.id })).toMatchObject({ code: 'service_free' });
    await db('services').where({ id: free.id }).del();
  });

  test('a visit that would not make one plain bill is refused: no bill of its own, a setup fee waiting, or an invoice it would reuse', async () => {
    expect(await run(await booked({ create_invoice_on_complete: false, is_recurring: true }, { billing_mode: null }))).toMatchObject({ code: 'bill_uncertain' });
    expect(await run(await booked({ is_recurring: true, pending_setup_fee: 50 }))).toMatchObject({ code: 'setup_fee_waiting' });
    const v = await booked();
    const closeout = require('../services/closeout-bill-preview');
    jest.spyOn(closeout, 'previewCloseoutBill').mockResolvedValueOnce({ found: true, will_invoice: false, existing_invoice: { id: 'x' } });
    expect(await run(v)).toMatchObject({ code: 'visit_money_committed' });
    expect(JSON.stringify(await run(v))).not.toMatch(/_save|row_version|rowVersion/);
  });

  test('a service retired for new sales is not offered or added', async () => {
    const { retiredSaleServiceKeys } = require('../services/pricing-engine/retired-sale-catalog');
    const retired = await db('services').whereIn('service_key', [...retiredSaleServiceKeys()]).where({ is_active: true }).first();
    const v = await booked();
    expect(await run(v, { service_id: retired.id })).toMatchObject({ code: 'service_not_found' });
    const byName = await run(v, { service_id: undefined, service_name: retired.name });
    expect(byName).toMatchObject({ code: 'service_not_found' });
    expect(byName.error).not.toMatch(/Close names/);
  });

  test('services sold together on one estimate: a one-time visit is refused, a plan visit names them on the card', async () => {
    const mix = (names, over) => booked({ notes: `Gate is open\nAccepted service mix: ${names}.\nCall first`, ...over });
    expect(await run(await mix('Paper Wasps + Flea Treatment'))).toMatchObject({ code: 'visit_sold_as_bundle' });
    // The notes can be edited: a one-time visit from an estimate has to say it sold one service.
    const [sold] = await db('estimates').insert({ customer_name: 'Test Example', status: 'accepted', token: randomUUID() }).returning('id');
    expect(await run(await booked({ source_estimate_id: sold.id, notes: 'Gate is open' }))).toMatchObject({ code: 'visit_sold_as_bundle' });
    expect(await run(await mix('Paper Wasps', { source_estimate_id: sold.id }))).toMatchObject({ preview: true });
    await db('scheduled_services').where({ source_estimate_id: sold.id }).update({ source_estimate_id: null });
    await db('estimates').where({ id: sold.id }).del();
    expect(words(await run(await mix('4x Pest Control + 9x Lawn Care', { is_recurring: true })))).toMatch(/Its accepted estimate sold: 4x Pest Control \+ 9x Lawn Care\. Check .* is not one of these/);
    expect(words(await run(await mix('4x Pest Control')))).not.toMatch(/accepted estimate/);
  });

  test('a visit billed from its own report, such as a WDO inspection, is refused, also when only its catalog id says so', async () => {
    const wdo = await db('services').where({ service_key: 'wdo_inspection' }).first();
    expect(await run(await booked({ service_id: wdo.id, service_type: 'Inspection' }))).toMatchObject({ code: 'visit_billed_by_report' });
    expect(await run(await booked({ service_id: null, service_type: wdo.name }))).toMatchObject({ code: 'visit_billed_by_report' });
  });

  test('a customer with the one-time service discount is not quoted the full catalog price', async () => {
    const member = await booked({}, { waveguard_tier: 'Gold' });
    expect(await run(member, { service_id: fixed.id, price: undefined })).toMatchObject({ code: 'price_needed', error: expect.stringMatching(/\$60\.00 in the catalog, and this customer gets a discount/) });
    const stated = await run(member, { service_id: fixed.id, price: 51 });
    expect(stated).toMatchObject({ preview: true, new_total: '$171.00' });
    expect(words(stated)).toMatch(/gets a discount on one-time services .* check the price allows for it/);
    // Joining a plan between the last check and the save counts too.
    const real = schedule.updateVisitDetails;
    for (const price of [undefined, 51]) {
      const joins = await booked(); const catalog = { service_id: fixed.id, price };
      const card = await run(joins, catalog);
      jest.spyOn(schedule, 'updateVisitDetails').mockImplementationOnce(async (args) => { await db('customers').where({ id: joins.customerId }).update({ waveguard_tier: 'Gold' }); return real(args); });
      expect(await run(joins, catalog, card)).toMatchObject({ code: 'preview_changed' });
      expect(await stored(joins)).toEqual(PLAIN);
    }
    // The visit's own discount already comes off the new line, so the card does not ask for it again.
    const off = await booked({ estimated_price: 108, discount_type: 'percentage', discount_amount: 10, discount_dollars: 12 }, { waveguard_tier: 'Gold' });
    const both = words(await run(off, { service_id: fixed.id, price: 60 }));
    expect(both).toMatch(/own discount applies to it too/);
    expect(both).not.toMatch(/gets a discount on one-time services/);
  });

  test('a two-treatment package, a billing-only guarantee and services with their own report are refused at any price', async () => {
    const v = await booked();
    for (const service_key of ['flea_tick', 'bed_bug_treatment', 'rodent_guarantee', 'wdo_inspection', 'termite_slab_pretreat', 'rodent_inspection', 'rodent_trapping', 'mosquito_misting_refill']) {
      const { id } = await db('services').where({ service_key }).first();
      expect(await run(v, { service_id: id })).toMatchObject({ code: 'service_booked_on_its_own' });
    }
  });

  test('a warning the Schedule save gives is passed on', async () => {
    const v = await booked();
    const card = await run(v);
    const real = schedule.updateVisitDetails;
    jest.spyOn(schedule, 'updateVisitDetails').mockImplementationOnce(async (args) => { const reply = await real(args); return { ...reply, json: { ...reply.json, warnings: ['Example Tech is not set up for this service.'] } }; });
    expect(await run(v, {}, card)).toMatchObject({ success: true, note: expect.stringContaining('Example Tech is not set up') });
  });

  test('the save refuses any total but the one on the card', async () => {
    const v = await booked();
    const card = await run(v);
    const real = schedule.updateVisitDetails;
    jest.spyOn(schedule, 'updateVisitDetails').mockImplementationOnce((args) => real({ ...args, body: { ...args.body, expectedTotal: 200 } }));
    expect(await run(v, {}, card)).toMatchObject({ error: expect.stringMatching(/Nothing was changed/) });
    expect(await stored(v)).toEqual(PLAIN);
  });

  test('a save that breaks is read back: saved, not saved, or unknown, never guessed', async () => {
    const real = schedule.updateVisitDetails;
    const lost = Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
    const broken = async (before) => {
      const v = await booked(); const card = await run(v);
      jest.spyOn(schedule, 'updateVisitDetails').mockImplementationOnce(async (args) => { await before(args, v); throw lost; });
      return [await run(v, {}, card), await stored(v)];
    };
    expect(await broken(real)).toEqual([expect.objectContaining({ success: true }), expect.objectContaining({ total: 215 })]);
    // The save may store its own name for the line (a misting refill does): the service, price and one-time mark decide.
    const [renamed] = await broken(async (args, v) => { await real(args); await db('scheduled_service_addons').where({ scheduled_service_id: v.id }).update({ service_name: 'Stored name' }); });
    expect(renamed).toMatchObject({ success: true });
    expect(await broken(() => {})).toEqual([expect.objectContaining({ code: 'save_failed' }), PLAIN]);
    const [half] = await broken((_args, v) => db('scheduled_service_addons').insert({ scheduled_service_id: v.id, service_id: nest.id, service_name: nest.name, estimated_price: 1 }));
    expect(half).toMatchObject({ outcome_unknown: true });
    // A visit that can't be read any more proves nothing about the save.
    const [gone] = await broken((_args, v) => db('customers').where({ id: v.customerId }).update({ deleted_at: new Date() }));
    expect(gone).toMatchObject({ outcome_unknown: true });
  });

  test('a card names a bill that may cover the job already, and the same service booked as its own visit', async () => {
    const v = await booked();
    await db('invoices').insert({ token: randomUUID(), invoice_number: `AVC-${v.id.slice(0, 8)}`, customer_id: v.customerId, title: 'By hand', status: 'sent', total: 95, subtotal: 95, line_items: '[]' });
    await db('scheduled_services').insert({ id: randomUUID(), customer_id: v.customerId, scheduled_date: '2099-04-02', service_id: nest.id, service_type: nest.name, status: 'pending', estimated_price: 95 });
    expect(words(await run(v))).toMatch(/not billed twice: AVC-/);
    expect(words(await run(v))).toMatch(/not booked twice: .* is also booked on 2099-04-02/);
    // So does a line on another visit.
    const other = await booked({ customer_id: v.customerId, scheduled_date: '2099-05-02' });
    await db('scheduled_service_addons').insert({ scheduled_service_id: other.id, service_id: nest.id, service_name: nest.name, estimated_price: 95 });
    expect(words(await run(v))).toMatch(/also booked on 2099-04-02, 2099-05-02/);
    const wasp = await db('services').where({ service_key: 'bee_wasp_removal' }).first();
    await db('scheduled_services').insert({ id: randomUUID(), customer_id: v.customerId, scheduled_date: '2099-06-02', service_type: wasp.name.replace(/ Service$/, ''), status: 'pending' });
    expect(words(await run(v, { service_id: wasp.id }))).toMatch(/also booked on 2099-06-02/);
    // An older visit that carries only the service's name counts too.
    await db('scheduled_services').where({ customer_id: v.customerId, service_id: nest.id }).update({ service_id: null });
    expect(words(await run(v))).toMatch(/not booked twice: .* is also booked on 2099-04-02/);
  });

  test('on a repeating plan only this visit changes: the visits the plan adds later keep their old price and lines', async () => {
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const plan = { is_recurring: true, recurring_ongoing: true, recurring_pattern: 'quarterly', scheduled_date: etDateString(addETDays(new Date(), 2)) };
    for (const legacy of [false, true]) {
      const v = await booked({ ...plan, ...(legacy ? { primary_line_price: null } : {}) });
      const card = await run(v);
      expect(words(card)).toMatch(/Only this one visit changes; later visits keep their services and price/);
      expect(await run(v, {}, card)).toMatchObject({ success: true });
      const parent = await db('scheduled_services').where({ id: v.id }).first();
      await schedule.runRecurringSeriesMaintenance(db, parent);
      const later = await db('scheduled_services').where({ recurring_parent_id: v.id });
      expect(later.length).toBeGreaterThan(0);
      for (const child of later) expect(await stored(child)).toEqual(PLAIN);
      expect((await stored(v)).total).toBe(215);
    }
  });

  test('a first visit whose frozen price sets the later visits is refused, on the card and after it', async () => {
    const plan = { is_recurring: true, recurring_ongoing: true, recurring_pattern: 'quarterly' };
    const frozen = JSON.stringify({ anchored_split_per_visit: 120 });
    expect(await run(await booked({ ...plan, recurring_template_overrides: frozen }))).toMatchObject({ code: 'visit_prices_the_plan' });
    const v = await booked(plan);
    const card = await run(v);
    await db('scheduled_services').where({ id: v.id }).update({ recurring_template_overrides: frozen });
    expect(await run(v, {}, card)).toMatchObject({ code: 'visit_prices_the_plan', preview_changed: true });
    expect(await stored(v)).toEqual(PLAIN);
  });

  test('a service already on the visit is refused by its catalog key too, as the main service or another line', async () => {
    expect(await run(await booked({ service_id: null, service_key_snapshot: nest.service_key, service_type: 'Old label' }))).toMatchObject({ code: 'service_already_on_visit' });
    // Saved under the service's older name, with neither its catalog id nor its key.
    const wasp = await db('services').where({ service_key: 'bee_wasp_removal' }).first();
    expect(await run(await booked({ service_id: null, service_type: wasp.name.replace(/ Service$/, '') }), { service_id: wasp.id })).toMatchObject({ code: 'service_already_on_visit' });
    const v = await booked({ estimated_price: 140 });
    await db('scheduled_service_addons').insert({ scheduled_service_id: v.id, service_key_snapshot: nest.service_key, service_name: 'Old label', base_price: 20, estimated_price: 20 });
    expect(await run(v)).toMatchObject({ code: 'service_already_on_visit' });
  });

  test('the card shows the saved home the visit is booked for, not the customer’s main address', async () => {
    const v = await booked();
    const [home] = await db('customer_properties').insert({ customer_id: v.customerId, address_line1: '88 Example Pelican Way', city: 'Sampleton', state: 'FL', zip: '34205' }).returning('*');
    await db('scheduled_services').where({ id: v.id }).update({ property_id: home.id, service_address_line1: null });
    expect(words(await run(v))).toMatch(/88 Example Pelican Way, Sampleton/);
  });

  test('off, or for a technician, it does nothing', async () => {
    const v = await booked();
    expect(await Tool.executeAddVisitServiceTool('add_visit_service', { appointment_id: v.id, service_id: nest.id, price: 95 }, { isAdmin: false })).toMatchObject({ code: 'permission_denied' });
    process.env.GATE_IB_ADD_VISIT_SERVICE = 'false';
    expect(await run(v)).toMatchObject({ code: 'gate_off' });
    process.env.GATE_IB_ADD_VISIT_SERVICE = 'true';
  });
});
