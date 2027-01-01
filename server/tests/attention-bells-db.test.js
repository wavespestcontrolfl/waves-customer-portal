/**
 * attention-bells.js against live Postgres: each kind of bell opens for a real record and is marked done, with the
 * reason, by the thing that settles it. Fixtures only; every row made here is deleted afterwards.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

const { etDateString, addETDays, endOfETDay } = require('../utils/datetime-et');

const BACKLOG_KEY = 'attention_bells_backlog';
const HOUR = 60 * 60 * 1000;

maybeDescribe('self-clearing admin bells (live Postgres)', () => {
  let db;
  let runAttentionBells;
  let KINDS;
  let eventBells;
  let savedBacklog;
  let customer;
  const made = [];

  const insert = async (table, row) => {
    const [saved] = await db(table).insert(row).returning('*');
    made.unshift([table, saved.id]);
    return saved;
  };
  const change = (table, row, patch) => db(table).where({ id: row.id }).update(patch);
  // The real kind, over this suite's records only: a migrated database carries its own products and visits, and another
  // suite's bells may stand in it.
  const kindOf = (prefix) => {
    const kind = KINDS.find((entry) => entry.prefix === prefix);
    const isOurs = (id) => id.split(':').every((part) => made.some(([, madeId]) => String(madeId) === part));
    const settled = kind.settled || (async (_conn, ids) => new Map(ids.map((id) => [id, kind.done])));
    return {
      ...kind,
      ...(kind.load ? { load: async () => (await kind.load()).filter(({ id }) => isOurs(id)) } : {}),
      settled: async (conn, ids) => new Map([...await settled(conn, ids)].filter(([id]) => isOurs(id))),
    };
  };
  const run = (prefix) => runAttentionBells({ kinds: [kindOf(prefix)] });
  const bell = (key) => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [key]).orderBy('created_at', 'desc').first();
  const setBacklog = (value) => db('system_settings').insert({ key: BACKLOG_KEY, value: JSON.stringify(value) }).onConflict('key').merge(['value']);
  const estimate = (patch = {}) => insert('estimates', {
    customer_id: customer.id, customer_name: 'Pat Fixture', address: '1 Test Way', status: 'sent', sent_at: new Date(),
    monthly_total: 49, expires_at: addETDays(new Date(), 20), ...patch,
  });

  // A bell already standing, raised when its record still qualified.
  const eventBellFor = (prefix, id) => require('../services/attention-bells').raiseBell('billing', `${prefix}${id}`, {
    area: 'Billing', severity: 'needs-you', who: 'person', action: "Pat Fixture's card is expiring", why: 'Auto Pay stops.', link: '/admin/customers',
    subject: { type: 'customer', id: String(customer.id) }, doneWhen: 'card_updated',
  });

  // Opens on the first run, stands quietly on the second, and is done with `reason` once `settle` ran.
  const opensThenClears = async (prefix, id, settle, reason) => {
    await run(prefix);
    const opened = await bell(`${prefix}${id}`);
    expect(opened).toMatchObject({ done_at: null, read_at: null });
    await run(prefix);
    expect(await bell(`${prefix}${id}`)).toMatchObject({ id: opened.id, done_at: null });
    await settle();
    await run(prefix);
    const closed = await bell(`${prefix}${id}`);
    expect(closed).toMatchObject({ id: opened.id, resolution: reason });
    expect(closed.done_at).not.toBeNull();
    return opened;
  };

  beforeAll(async () => {
    db = require('../models/db');
    ({ runAttentionBells } = require('../services/attention-bells'));
    ({ KINDS } = require('../services/attention-bell-kinds'));
    eventBells = require('../services/estimate-event-bells');
    savedBacklog = await db('system_settings').where({ key: BACKLOG_KEY }).first();
    customer = await insert('customers', { first_name: 'Pat', last_name: 'Fixture', phone: '+15555557301', active: true, pipeline_stage: 'active_customer' });
  });
  // Every kind already had its first run, with nothing waiting.
  beforeEach(() => setBacklog(Object.fromEntries(KINDS.map((kind) => [kind.prefix, []]))));
  afterAll(async () => {
    const ids = made.map(([, id]) => String(id));
    await db('notifications').whereRaw("split_part(metadata->>'dedupeKey', ':', 2) = ANY(?::text[])", [ids]).del();
    await db('notifications').whereRaw("starts_with(metadata->>'dedupeKey', 'attention-group:')").del();
    for (const [table, id] of made) await db(table).where({ id }).del();
    await db('system_settings').where({ key: BACKLOG_KEY }).del();
    if (savedBacklog) await db('system_settings').insert(savedBacklog);
    await db.destroy();
  });

  test.each([
    ['accepted', { status: 'accepted', accepted_at: new Date() }, 'Estimate was accepted'],
    ['declined', { status: 'declined' }, 'Estimate was declined'],
    ['past its expiry date', { expires_at: new Date(Date.now() - HOUR) }, 'Estimate expired'],
    ['archived', { archived_at: new Date() }, 'Estimate was archived'],
    ['about to expire', { expires_at: endOfETDay(new Date()) }, 'Now listed as expiring'],
  ])('a viewed estimate: the bell stands until it is %s', async (_name, patch, reason) => {
    const row = await estimate();
    await eventBells.ringEstimateViewed(row);
    const opened = await bell(`estimate-viewed:${row.id}`);
    expect(opened).toMatchObject({ title: 'Estimates — Pat Fixture viewed their estimate', body: '1 Test Way', done_at: null });
    expect(opened.metadata).toMatchObject({ customerId: customer.id, estimateId: row.id, buttons: { kind: 'call_back' } });
    await run('estimate-viewed:');
    expect((await bell(`estimate-viewed:${row.id}`)).done_at).toBeNull();
    await change('estimates', row, patch);
    await run('estimate-viewed:');
    expect(await bell(`estimate-viewed:${row.id}`)).toMatchObject({ resolution: reason });
  });

  test('a quote the customer made themselves rings on a view only once staff have sent it', async () => {
    const row = await estimate({ source: 'plan_start' });
    await eventBells.ringEstimateViewed(row);
    expect(await bell(`estimate-viewed:${row.id}`)).toBeUndefined();
    await eventBells.ringEstimateViewed({ ...row, estimate_data: { deliveryState: { firstDeliveredAt: new Date().toISOString() } } });
    expect(await bell(`estimate-viewed:${row.id}`)).toMatchObject({ done_at: null });
  });

  test('a declined estimate: done once it is sent again; a second decline rings again', async () => {
    const row = await estimate({ status: 'declined' });
    await eventBells.ringEstimateDeclined(row, 'Price');
    expect(await bell(`estimate-declined:${row.id}`)).toMatchObject({ body: 'Price', done_at: null });
    await run('estimate-declined:');
    expect((await bell(`estimate-declined:${row.id}`)).done_at).toBeNull();
    await change('estimates', row, { status: 'sent' });
    await run('estimate-declined:');
    expect(await bell(`estimate-declined:${row.id}`)).toMatchObject({ resolution: 'Estimate was sent again' });
    await change('estimates', row, { status: 'declined' });
    await eventBells.ringEstimateDeclined(row, 'Price');
    expect(await bell(`estimate-declined:${row.id}`)).toMatchObject({ done_at: null, read_at: null });
  });

  test.each([
    ['accepted', { status: 'accepted', accepted_at: new Date() }, 'Estimate was accepted'],
    ['expired', { status: 'expired' }, 'Estimate expired'],
    ['given more time', { expires_at: addETDays(new Date(), 20) }, 'Estimate has more time'],
  ])('an expiring estimate: opens the day before and clears once %s', async (_name, patch, reason) => {
    const row = await estimate({ expires_at: endOfETDay(addETDays(new Date(), 1)) });
    await opensThenClears('estimate-expiring:', row.id, () => change('estimates', row, patch), reason);
  });

  test('an expiring estimate: clears once the customer left, and does not ring again', async () => {
    const leaver = await insert('customers', { first_name: 'Lee', last_name: 'Fixture', phone: '+15555557309', active: true, pipeline_stage: 'active_customer' });
    const row = await estimate({ customer_id: leaver.id, customer_name: 'Lee Fixture', sent_at: new Date(Date.now() - 72 * HOUR), created_at: new Date(Date.now() - 72 * HOUR), expires_at: endOfETDay(addETDays(new Date(), 1)) });
    const left = { pipeline_stage: 'churned', active: false, churned_at: etDateString(), pipeline_stage_changed_at: new Date() };
    const opened = await opensThenClears('estimate-expiring:', row.id, () => change('customers', leaver, left), 'The customer left');
    await run('estimate-expiring:');
    expect(await bell(`estimate-expiring:${row.id}`)).toMatchObject({ id: opened.id });
  });

  test('an estimate with days left does not ring as expiring', async () => {
    const row = await estimate({ expires_at: addETDays(new Date(), 5) });
    await run('estimate-expiring:');
    expect(await bell(`estimate-expiring:${row.id}`)).toBeUndefined();
  });

  test('an unsent estimate: clears once sent; another open alert about it keeps this one quiet', async () => {
    const draft = { status: 'draft', sent_at: null, created_at: new Date(Date.now() - 30 * HOUR), customer_id: null };
    const row = await estimate({ ...draft, customer_phone: '+15555557302' });
    await opensThenClears('estimate-unsent:', row.id, () => change('estimates', row, { status: 'sent', sent_at: new Date() }), 'Estimate was sent');

    const other = await estimate({ ...draft, customer_name: 'Sam Fixture', address: '2 Test Way', customer_phone: '+15555557303' });
    await insert('notifications', { recipient_type: 'admin', category: 'lead', title: 'Draft ready', metadata: JSON.stringify({ estimateId: other.id }) });
    await run('estimate-unsent:');
    expect(await bell(`estimate-unsent:${other.id}`)).toBeUndefined();
  });

  test('an unsent estimate older than two weeks is still unsent', async () => {
    const est = await estimate({ status: 'draft', sent_at: null, customer_phone: '+15555557301', service_interest: 'Pest Control', created_at: addETDays(new Date(), -2) });
    await run('estimate-unsent:');
    await change('estimates', est, { created_at: addETDays(new Date(), -20) });
    await run('estimate-unsent:');
    expect(await bell(`estimate-unsent:${est.id}`)).toMatchObject({ done_at: null });
    await change('estimates', est, { archived_at: new Date() });
    await run('estimate-unsent:');
    expect(await bell(`estimate-unsent:${est.id}`)).toMatchObject({ resolution: 'Estimate was archived' });
  });

  test('a caller with no estimate: clears once one is sent', async () => {
    const lead = await insert('leads', { first_name: 'Lee', last_name: 'Fixture', phone: '+15555557304', status: 'new', created_at: addETDays(new Date(), -4) });
    const opened = await opensThenClears('needs-estimate:', lead.id,
      async () => { const sent = await estimate({ customer_id: null }); await change('leads', lead, { estimate_id: sent.id }); }, 'No longer waiting for an estimate');
    expect(opened.title).toBe('Leads — Lee Fixture needs an estimate');
    await change('leads', lead, { estimate_id: null });
  });

  test('a caller whose estimate names only their customer: one sent after they asked clears it, an earlier one does not', async () => {
    const prospect = await insert('customers', { first_name: 'Ray', last_name: 'Fixture', phone: '+15555557307', active: true, pipeline_stage: 'new_lead' });
    const lead = await insert('leads', { first_name: 'Ray', last_name: 'Fixture', phone: '+15555557307', customer_id: prospect.id, status: 'new', created_at: addETDays(new Date(), -4) });
    await estimate({ customer_id: prospect.id, sent_at: addETDays(new Date(), -30) });
    await estimate({ customer_id: prospect.id, status: 'draft', sent_at: null });
    await opensThenClears('needs-estimate:', lead.id,
      () => estimate({ customer_id: prospect.id, status: 'viewed', sent_at: addETDays(new Date(), -2) }), 'No longer waiting for an estimate');
  });

  test('a caller older than the two-week list still needs an estimate, named or counted', async () => {
    const caller = (name) => insert('leads', { first_name: name, last_name: 'Fixture', phone: '+15555557306', status: 'new', created_at: addETDays(new Date(), -4) });
    const age = (lead) => change('leads', lead, { created_at: addETDays(new Date(), -20) });
    const [named, counted] = [await caller('Named'), await caller('Counted')];
    await setBacklog({ 'needs-estimate:': [String(counted.id)] });
    await run('needs-estimate:');
    await Promise.all([age(named), age(counted)]);
    await run('needs-estimate:');
    expect(await bell(`needs-estimate:${named.id}`)).toMatchObject({ done_at: null });
    expect(await bell('attention-group:needs-estimate')).toMatchObject({ title: 'Leads — 1 older caller needs an estimate', done_at: null });
    const { textDraftFor } = require('../services/alert-text-draft');
    expect((await textDraftFor((await bell(`needs-estimate:${named.id}`)).id)).body).toMatch(/^Hi Named, /);

    await Promise.all([named, counted].map((lead) => change('leads', lead, { status: 'lost' })));
    await run('needs-estimate:');
    expect(await bell(`needs-estimate:${named.id}`)).toMatchObject({ resolution: 'No longer waiting for an estimate' });
    expect(await bell('attention-group:needs-estimate')).toMatchObject({ resolution: 'All of them are done' });
  });

  describe('a scheduled invoice nothing will send again', () => {
    const { STALE_SEND_PARK_ERROR } = require('../services/invoice-helpers');
    const parked = { scheduled_send_at: null, scheduled_send_error: STALE_SEND_PARK_ERROR, scheduled_send_attempts: 1 };
    const gaveUp = { scheduled_send_at: new Date(), scheduled_send_error: 'provider error', scheduled_send_attempts: 5 };
    const scheduled = (patch) => insert('invoices', {
      customer_id: customer.id, invoice_number: `FIX-${require('crypto').randomUUID().slice(0, 18)}`, token: require('crypto').randomUUID(), status: 'scheduled', total: 120, ...patch,
    });

    test.each([
      ['parked partway through a send, then sent', parked, { status: 'sent' }, '$120.00 may have reached them already, so check before you send it again.'],
      ['failed five times, then scheduled again', gaveUp, { scheduled_send_attempts: 0, scheduled_send_error: null }, '$120.00 failed to send 5 times.'],
      ['failed five times, then voided', gaveUp, { status: 'void' }, '$120.00 failed to send 5 times.'],
    ])('%s', async (_name, state, settle, why) => {
      const invoice = await scheduled(state);
      const opened = await opensThenClears('invoice-unsent:', invoice.id, () => change('invoices', invoice, settle), 'Invoice was sent, scheduled again or closed');
      expect(opened).toMatchObject({ category: 'billing', title: "Billing — Pat Fixture's invoice did not send", body: why, link: `/admin/invoices?invoice=${invoice.id}` });
    });

    test.each([
      ['still has tries left', { scheduled_send_at: new Date(), scheduled_send_error: 'provider error', scheduled_send_attempts: 4 }],
      ['waits on a chemical review', { ...gaveUp, scheduled_send_error: 'chemical_addon_review:1' }],
      ['is archived', { ...parked, archived_at: new Date() }],
    ])('one that %s does not ring', async (_name, state) => {
      const invoice = await scheduled(state);
      await run('invoice-unsent:');
      expect(await bell(`invoice-unsent:${invoice.id}`)).toBeUndefined();
    });

    test('one whose customer hold already has its own bell does not ring twice', async () => {
      const invoice = await scheduled(parked);
      await insert('notifications', { recipient_type: 'admin', category: 'billing', title: 'Hold', metadata: JSON.stringify({ dedupeKey: `hold-claim-stranded:${invoice.id}` }) });
      await run('invoice-unsent:');
      expect(await bell(`invoice-unsent:${invoice.id}`)).toBeUndefined();
    });
  });

  test('an invoice 31 days late: clears once paid; one 20 days late does not ring', async () => {
    const invoice = (number, days) => insert('invoices', {
      customer_id: customer.id, invoice_number: number, token: number, status: 'sent', total: 180, due_date: etDateString(addETDays(new Date(), -days)),
    });
    const late = await invoice(`FIXTURE-${Date.now()}-A`, 31);
    const recent = await invoice(`FIXTURE-${Date.now()}-B`, 20);
    const opened = await opensThenClears('invoice-overdue:', late.id, () => change('invoices', late, { status: 'paid', paid_at: new Date() }), 'Invoice was paid or closed');
    expect(opened).toMatchObject({ category: 'billing', title: "Billing — Pat Fixture's invoice is overdue" });
    expect(await bell(`invoice-overdue:${recent.id}`)).toBeUndefined();
  });

  test('an overdue visit: clears once it is completed', async () => {
    const visit = await insert('scheduled_services', {
      customer_id: customer.id, scheduled_date: etDateString(addETDays(new Date(), -2)), service_type: 'General Pest Control', status: 'confirmed',
    });
    const opened = await opensThenClears('visit-overdue:', visit.id, () => change('scheduled_services', visit, { status: 'completed' }), 'Visit was closed or moved, or its stop has another alert');
    // Schedule opens a visit from another day only when the link names that day.
    expect(opened.link).toBe(`/admin/schedule?date=${etDateString(addETDays(new Date(), -2))}&appointment=${visit.id}`);
  });

  test('a stop with three open services is one overdue alert; the same day at another address is another (owner 2026-12-27)', async () => {
    const day = etDateString(addETDays(new Date(), -9));
    const at = (extra = {}) => insert('scheduled_services', { customer_id: customer.id, scheduled_date: day, service_type: 'General Pest Control', status: 'confirmed', ...extra });
    const stop = [await at(), await at(), await at()];
    const elsewhere = await at({ service_address_line1: '2 Other Way' });
    const unit = await at({ service_address_line1: '2 Other Way', service_address_line2: 'Unit 4' });
    const items = await kindOf('visit-overdue:').load();
    expect(items).toHaveLength(3);
    expect(items.map(({ id }) => id)).toEqual(expect.arrayContaining([elsewhere.id, unit.id]));
    expect(items.find(({ id }) => ![elsewhere.id, unit.id].includes(id))).toMatchObject({ id: stop.map(({ id }) => id).sort()[0], spec: { why: 'More than one service was open at this stop.' } });
    // The first one done: still the same alert for the two left.
    await change('scheduled_services', { id: stop.map(({ id }) => id).sort()[0] }, { status: 'completed' });
    expect((await kindOf('visit-overdue:').load()).map(({ id }) => id).sort()).toEqual(items.map(({ id }) => id).sort());
  });

  test('six visits overdue at once ring one counted bell that clears itself', async () => {
    // Visits the tests above left open would join the count.
    await db('scheduled_services').where({ customer_id: customer.id }).update({ status: 'completed' });
    await run('visit-overdue:');
    const visits = [];
    for (let i = 0; i < 6; i += 1) {
      visits.push(await insert('scheduled_services', { customer_id: customer.id, scheduled_date: etDateString(addETDays(new Date(), -20 - i)), service_type: 'General Pest Control', status: 'confirmed' }));
    }
    const { raised } = await run('visit-overdue:');
    expect(raised).toBe(0);
    expect(await bell(`visit-overdue:${visits[0].id}`)).toBeUndefined();
    const group = await bell('attention-group:visit-overdue');
    expect(group).toMatchObject({ category: 'schedule', link: '/admin/dispatch?tab=schedule&view=follow-ups', done_at: null });
    expect(group.title).toMatch(/^Schedule — \d+ more visits are overdue$/);
    await db('scheduled_services').whereIn('id', visits.map(({ id }) => id)).update({ status: 'completed' });
    await run('visit-overdue:');
    expect(await bell('attention-group:visit-overdue')).toMatchObject({ resolution: 'All of them are done' });
  });

  test('stock: running low clears on a restock, a missing unit once it is set', async () => {
    const off = await insert('products_catalog', { name: 'Fixture Product Off', active: false, inventory_on_hand: 1, low_stock_threshold: 5, inventory_unit: 'gal' });
    const low = await insert('products_catalog', { name: 'Fixture Product Low', inventory_on_hand: 1, low_stock_threshold: 5, inventory_unit: 'gal' });
    const opened = await opensThenClears('stock-low:', low.id, () => change('products_catalog', low, { inventory_on_hand: 9 }), 'Back in stock');
    expect(opened).toMatchObject({ title: 'Inventory — Fixture Product Low is running low', body: '1 gal left' });
    expect(await bell(`stock-low:${off.id}`)).toBeUndefined();
    const unit = await insert('products_catalog', { name: 'Fixture Product Unit', inventory_on_hand: 3, inventory_unit: null });
    await opensThenClears('stock-unit:', unit.id, () => change('products_catalog', unit, { inventory_unit: 'gal' }), 'Unit was set');
  });

  test('a customer who may cancel: clears once their score recovers', async () => {
    const score = await insert('customer_health_scores', {
      customer_id: customer.id, churn_risk: 'at_risk', scored_at: new Date(), churn_signals: JSON.stringify([{ message: '3 failed payments' }]),
    });
    const opened = await opensThenClears('may-cancel:', customer.id, () => change('customer_health_scores', score, { churn_risk: 'low' }), 'No longer at risk');
    expect(opened.body).toBe('3 failed payments');
  });

  test('an expiring card: clears once the card has a later date', async () => {
    const [year, month] = etDateString(addETDays(new Date(), 0)).split('-').map(Number);
    const card = await insert('payment_methods', { customer_id: customer.id, autopay_enabled: true, exp_year: String(year), exp_month: String(month) });
    await change('customers', customer, { autopay_enabled: true });
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (lastDay - Number(etDateString().slice(8)) > 7) return; // Only due in the last week of a month.
    await opensThenClears('card-expiring:', card.id, () => change('payment_methods', card, { exp_year: String(year + 2) }), 'Card was updated or is no longer used');
  });

  test('a card that expired while still on Auto Pay is not called updated', async () => {
    const card = await insert('payment_methods', { customer_id: customer.id, autopay_enabled: true, exp_year: '2020', exp_month: '1' });
    await change('customers', customer, { autopay_enabled: true });
    await eventBellFor('card-expiring:', card.id);
    await run('card-expiring:');
    expect((await bell(`card-expiring:${card.id}`)).done_at).toBeNull();
    await change('payment_methods', card, { autopay_enabled: false });
    await run('card-expiring:');
    expect(await bell(`card-expiring:${card.id}`)).toMatchObject({ resolution: 'Card was updated or is no longer used' });
  });

  test('a withdrawn bank approval that stopped Auto Pay: rings by name until Auto Pay is on again, and again if it stops again', async () => {
    const payer = await insert('customers', { first_name: 'Bea', last_name: 'Fixture', phone: '+15555557311', active: true, pipeline_stage: 'active_customer', autopay_enabled: false });
    const key = `bank-approval-ended:${payer.id}`;
    const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60 * 1000);
    const revoked = { event_type: 'autopay_disabled', details: JSON.stringify({ source: 'ach_mandate_revoked' }) };
    const turnedOn = { event_type: 'autopay_enabled', details: JSON.stringify({}) };
    const record = (event, minutesAgo) => insert('autopay_log', { customer_id: payer.id, ...event, created_at: at(minutesAgo) });

    await record(revoked, 50);
    const opened = await opensThenClears('bank-approval-ended:', payer.id, async () => {
      await record(turnedOn, 40);
      await change('customers', payer, { autopay_enabled: true });
    }, 'Auto Pay was switched on or off since, or they are no longer a customer');
    expect(opened).toMatchObject({ category: 'billing', title: "Billing — Bea Fixture's Auto Pay stopped" });
    expect(opened.metadata).toMatchObject({ customerId: payer.id, severity: 'needs-you' });

    await record(revoked, 30);
    await change('customers', payer, { autopay_enabled: false });
    await run('bank-approval-ended:');
    expect(await bell(key)).toMatchObject({ done_at: null, read_at: null });
  });

  test.each([
    ['a person turned it off after that', [['ach_mandate_revoked', 50], [null, 10]], {}],
    ['a removed card turned it off', [['payment_method_removed', 10]], {}],
    ['the customer is no longer active', [['ach_mandate_revoked', 10]], { active: false }],
  ])('Auto Pay that is off because %s does not ring', async (_name, offs, patch) => {
    const payer = await insert('customers', { first_name: 'Bea', last_name: 'Fixture', phone: '+15555557312', active: true, pipeline_stage: 'active_customer', autopay_enabled: false, ...patch });
    for (const [source, minutesAgo] of offs) {
      await insert('autopay_log', { customer_id: payer.id, event_type: 'autopay_disabled', details: JSON.stringify(source ? { source } : {}), created_at: new Date(Date.now() - minutesAgo * 60 * 1000) });
    }
    await run('bank-approval-ended:');
    expect(await bell(`bank-approval-ended:${payer.id}`)).toBeUndefined();
  });

  test('stock the forecast is short of rings however many other products are short', async () => {
    const product = await insert('products_catalog', { name: 'Fixture Product Ninth', inventory_on_hand: 3, inventory_unit: 'gal' });
    const products = Array.from({ length: 9 }, (_, i) => ({
      productId: i === 8 ? product.id : `00000000-0000-4000-8000-00000000000${i}`, productName: `Fixture ${i}`, status: 'short', committedDemand: 7, inventoryUnit: 'gal',
    }));
    const today = etDateString();
    const saved = await db('admin_alerts').where({ dedupe_key: 'waveguard_inventory_forecast' }).first();
    await require('../services/waveguard-inventory-forecast').syncForecastAlert(db, {
      products, statusCounts: { short: 9 }, startDate: today, endDate: today, days: 1, generatedAt: new Date().toISOString(),
    });
    try {
      await opensThenClears('stock-low:', product.id, () => change('products_catalog', product, { inventory_on_hand: 8 }), 'Back in stock');
    } finally {
      await db('admin_alerts').where({ dedupe_key: 'waveguard_inventory_forecast' }).del();
      if (saved) await db('admin_alerts').insert(saved);
    }
  });

  test('the first run counts what was already waiting in one bell, and only a new one rings by name', async () => {
    await db('system_settings').where({ key: BACKLOG_KEY }).del();
    const product = (name) => insert('products_catalog', { name, inventory_on_hand: 0, low_stock_threshold: 5, inventory_unit: 'gal' });
    const old = await product('Fixture Old Product');
    await run('stock-low:');
    expect(await bell(`stock-low:${old.id}`)).toBeUndefined();
    const group = await bell('attention-group:stock-low');
    expect(group).toMatchObject({ done_at: null });
    expect(group.title).toMatch(/running low$/);

    const fresh = await product('Fixture New Product');
    await run('stock-low:');
    expect((await bell(`stock-low:${fresh.id}`)).done_at).toBeNull();
    expect(await bell(`stock-low:${old.id}`)).toBeUndefined();

    await db('products_catalog').whereIn('id', [old.id, fresh.id]).update({ inventory_on_hand: 9 });
    await run('stock-low:');
    expect(await bell('attention-group:stock-low')).toMatchObject({ resolution: 'All of them are done' });
  });

  test('more than five estimates expiring at once ring one counted bell', async () => {
    const rows = [];
    for (let i = 0; i < 6; i += 1) rows.push(await estimate({ expires_at: endOfETDay(new Date()) }));
    await run('estimate-expiring:');
    expect(await bell(`estimate-expiring:${rows[0].id}`)).toBeUndefined();
    expect((await bell('attention-group:estimate-expiring')).title).toMatch(/more estimates expire by tomorrow/);
  });

  test('more than five at once join the counted bell', async () => {
    const products = [];
    for (let i = 0; i < 6; i += 1) products.push(await insert('products_catalog', { name: `Fixture Burst ${i}`, inventory_on_hand: 0, low_stock_threshold: 5, inventory_unit: 'gal' }));
    const { raised } = await run('stock-low:');
    expect(raised).toBe(0);
    expect(await bell('attention-group:stock-low')).toMatchObject({ title: 'Inventory — 6 more products are running low', done_at: null });
    await db('products_catalog').whereIn('id', products.map(({ id }) => id)).update({ inventory_on_hand: 9 });
    await run('stock-low:');
  });

  test('a counted bell a person marked Done comes back only when more work joins it', async () => {
    const burst = async (name) => {
      const products = [];
      for (let i = 0; i < 6; i += 1) products.push(await insert('products_catalog', { name: `Fixture ${name} ${i}`, inventory_on_hand: 0, low_stock_threshold: 5, inventory_unit: 'gal' }));
      return products;
    };
    const restock = (products) => db('products_catalog').whereIn('id', products.map(({ id }) => id)).update({ inventory_on_hand: 9 });
    const group = () => bell('attention-group:stock-low');
    const first = await burst('First');
    await run('stock-low:');
    await db('notifications').where({ id: (await group()).id }).update({ done_at: new Date(), done_by: 'person', read_at: new Date() });
    await run('stock-low:');
    await restock(first.slice(0, 1));
    await run('stock-low:');
    expect((await group()).done_at).not.toBeNull();

    const second = await burst('Second');
    await run('stock-low:');
    expect(await group()).toMatchObject({ title: 'Inventory — 11 more products are running low', done_at: null, read_at: null });
    await restock([...first, ...second]);
    await run('stock-low:');
    expect(await group()).toMatchObject({ resolution: 'All of them are done' });
  });

  test('leads with no source are counted in one notification that clears itself, and a new one brings it back', async () => {
    const dashboardAlerts = require('../services/dashboard-alerts');
    // The shared answer is kept for 30 seconds; each step here reads it again.
    const spy = jest.spyOn(dashboardAlerts, 'computeDashboardAlerts').mockImplementation(() => dashboardAlerts.computeDashboardAlertsUncached());
    try {
      const { id: sourceId } = await insert('lead_sources', { name: 'Fixture source', source_type: 'other' });
      // Earlier tests here left leads with no source.
      const earlier = made.filter(([table]) => table === 'leads').map(([, id]) => id);
      await db('leads').whereIn('id', earlier).update({ lead_source_id: sourceId });
      const lead = (phone) => insert('leads', { first_name: 'Sourceless', last_name: 'Fixture', phone, status: 'new', first_contact_at: new Date(), first_contact_channel: 'call' });
      const group = () => bell('attention-group:lead-source');
      const first = await lead('+15555557321');
      await run('lead-source:');
      const opened = await group();
      expect(opened).toMatchObject({ title: 'Leads — 1 lead this week with no source', done_at: null });
      await db('notifications').where({ id: opened.id }).update({ done_at: new Date(), done_by: 'person', read_at: new Date() });
      await run('lead-source:');
      expect((await group()).done_at).not.toBeNull();

      await change('leads', first, { lead_source_id: sourceId });
      const second = await lead('+15555557322');
      await run('lead-source:');
      expect(await group()).toMatchObject({ done_at: null, read_at: null });
      await change('leads', second, { lead_source_id: sourceId });
      await run('lead-source:');
      expect(await group()).toMatchObject({ resolution: 'Source was added, or the week passed' });
    } finally { spy.mockRestore(); }
  });

  test("a person's Done stays done while the work stands; a later comeback rings again", async () => {
    const product = await insert('products_catalog', { name: 'Fixture Done Product', inventory_on_hand: 0, low_stock_threshold: 5, inventory_unit: 'gal' });
    const key = `stock-low:${product.id}`;
    await run('stock-low:');
    await db('notifications').where({ id: (await bell(key)).id }).update({ done_at: new Date(), done_by: 'person', read_at: new Date() });
    await run('stock-low:');
    expect((await bell(key)).done_by).toBe('person');
    await change('products_catalog', product, { inventory_on_hand: 9 });
    await run('stock-low:');
    await change('products_catalog', product, { inventory_on_hand: 0 });
    await run('stock-low:');
    expect(await bell(key)).toMatchObject({ done_at: null, read_at: null });
    await change('products_catalog', product, { inventory_on_hand: 9 });
    await run('stock-low:');
  });

  test('a failed read, and the kill switch, leave every bell as it stands', async () => {
    const product = await insert('products_catalog', { name: 'Fixture Fail Product', inventory_on_hand: 0, low_stock_threshold: 5, inventory_unit: 'gal' });
    await run('stock-low:');
    const broken = { ...kindOf('stock-low:'), load: async () => { throw new Error('read failed'); } };
    expect(await runAttentionBells({ kinds: [broken] })).toEqual({ raised: 0, closed: 0, failed: ['stock-low:'] });
    await change('products_catalog', product, { inventory_on_hand: 9 });
    process.env.ATTENTION_BELLS = 'off';
    try { await run('stock-low:'); } finally { delete process.env.ATTENTION_BELLS; }
    expect((await bell(`stock-low:${product.id}`)).done_at).toBeNull();
    await run('stock-low:');
    expect((await bell(`stock-low:${product.id}`)).done_at).not.toBeNull();
  });

  test('a person texting the customer back closes the viewed bell', async () => {
    const row = await estimate();
    await eventBells.ringEstimateViewed(row);
    await db('notifications').where({ id: (await bell(`estimate-viewed:${row.id}`)).id }).update({ created_at: new Date(Date.now() - HOUR) });
    await insert('sms_log', {
      customer_id: customer.id, direction: 'outbound', from_phone: '+15555559000', to_phone: customer.phone, message_body: 'Any questions?',
      message_type: 'manual', status: 'delivered', twilio_sid: `SMfixture${Date.now()}`, metadata: JSON.stringify({ human_authored: true }),
      created_at: new Date(Date.now() - HOUR / 2),
    });
    await require('../services/admin-alert-relevance').runAdminAlertRelevanceSweep();
    expect((await bell(`estimate-viewed:${row.id}`)).done_at).not.toBeNull();
  });

  test('texting a prospect with no customer on file closes the viewed bell', async () => {
    const phone = '+19415550142';
    const row = await estimate({ customer_id: null, customer_name: 'Robin Prospect', customer_phone: phone });
    await eventBells.ringEstimateViewed(row);
    const opened = await bell(`estimate-viewed:${row.id}`);
    await db('notifications').where({ id: opened.id }).update({ created_at: new Date(Date.now() - HOUR) });
    await insert('sms_log', {
      direction: 'outbound', from_phone: '+15555559000', to_phone: phone, message_body: 'Any questions?', message_type: 'manual', status: 'delivered',
      twilio_sid: `SMprospect${Date.now()}`, metadata: JSON.stringify({ human_authored: true }), created_at: new Date(Date.now() - HOUR / 2),
    });
    await require('../services/admin-alert-relevance').runAdminAlertRelevanceSweep();
    expect((await bell(`estimate-viewed:${row.id}`)).done_at).not.toBeNull();
  });
});
