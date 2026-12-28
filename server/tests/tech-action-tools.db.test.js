// Owner 2026-12-28: a technician can message the office from the Intelligence Bar, with a card to confirm. Real PostgreSQL,
// in a transaction that is rolled back. The card itself, from question to saved row, is in intelligence-bar-every-button-db.
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  for (const name of ['raw', 'transaction']) db[name] = (...args) => db.connection[name](...args);
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockPush = jest.fn(async () => undefined);
jest.mock('../services/push-notifications', () => ({ sendToAdminUsers: (...args) => mockPush(...args) }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { executeTechActionTool, techActionsFor } = require('../services/intelligence-bar/tech-action-tools');
const registry = require('../services/intelligence-bar/action-registry');

describe('who is offered a technician\'s action', () => {
  const held = process.env.GATE_OFFICE_CHAT;
  afterEach(() => { if (held === undefined) delete process.env.GATE_OFFICE_CHAT; else process.env.GATE_OFFICE_CHAT = held; });

  test('a technician, while Message office is on; never the office', () => {
    process.env.GATE_OFFICE_CHAT = 'true';
    expect(techActionsFor({ isAdmin: false }).map((tool) => tool.name)).toEqual(['message_office', 'add_customer']);
    expect(techActionsFor({ isAdmin: true })).toEqual([]);
    const action = registry.actions.get('message_office');
    expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(true);
    for (const context of ['tech', 'platform']) expect(registry.allowed(action, { role: 'admin', context, fullAccess: true })).toBe(false);
    delete process.env.GATE_OFFICE_CHAT;
    expect(techActionsFor({ isAdmin: false }).map((tool) => tool.name)).toEqual(['add_customer']);
  });

  test('no office tool opened with it: a technician reaches only their own reads and actions', () => {
    const reachable = [...registry.actions.values()].filter((action) => registry.allowed(action, { role: 'technician', context: 'tech' }));
    expect([...new Set(reachable.map((action) => action.module))].sort()).toEqual(['tech-action-tools.js', 'tech-tools.js']);
    expect(reachable.filter((action) => action.kind !== 'read').every((action) => action.approval === 'ui_confirm')).toBe(true);
  });
});

describe('add_customer', () => {
  const NIA = { first_name: 'Nia', last_name: 'Sample', phone: '9415550142', address: '12 Test Way', city: 'Bradenton', zip: '34205' };
  const add = (more, signIn = 'Bearer synthetic-token') => executeTechActionTool('add_customer', { ...NIA, ...more }, { techId: randomUUID(), techRole: 'technician' }, { staffAuthorization: signIn });
  const answers = (status, body) => { global.fetch = jest.fn(async () => ({ ok: status < 300, status, json: async () => body })); };
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  test('asking saves nothing; the tap is the app\'s own save, with their own sign-in', async () => {
    answers(201, { id: 'new-1' });
    expect(await add()).toMatchObject({ preview: true, customer: { firstName: 'Nia', addressLine1: '12 Test Way' } });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await add({ confirmed: true })).toEqual({ success: true, customer_id: 'new-1', name: 'Nia Sample' });
    const [[url, request]] = global.fetch.mock.calls;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/admin\/customers$/);
    expect(request).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer synthetic-token' } });
    expect(JSON.parse(request.body)).toEqual({ firstName: 'Nia', lastName: 'Sample', phone: '9415550142', addressLine1: '12 Test Way', city: 'Bradenton', zip: '34205' });
  });

  test('a missing detail or a wrong number is asked for before any card', async () => {
    expect(await add({ zip: ' ' })).toEqual({ error: 'Enter the ZIP code.', code: 'details_needed' });
    expect(await add({ phone: '0415550142' })).toMatchObject({ code: 'details_needed' });
  });

  test('a refusal says why; a save that may have landed is never called a refusal', async () => {
    answers(409, { error: "That phone number is already on a customer's record. Ask the office." });
    expect(await add({ confirmed: true })).toEqual({ error: "That phone number is already on a customer's record. Ask the office.", code: 'not_saved' });
    answers(502, null);
    expect(await add({ confirmed: true })).toMatchObject({ outcome_unknown: true });
    global.fetch = jest.fn(async () => { throw new Error('socket closed'); });
    expect(await add({ confirmed: true })).toMatchObject({ outcome_unknown: true });
    expect(await add({ confirmed: true }, '')).toMatchObject({ code: 'login_changed' });
  });
});

describe('book_visit', () => {
  const STOP = randomUUID();
  const ASK = { service_id: STOP, service: 'flea', date: '2099-02-03', start: '10:00' };
  const SERVICES = [{ id: 'svc-flea', name: 'Flea Treatment', duration: 90 }, { id: 'svc-a', name: 'Lawn Care Visit' }, { id: 'svc-b', name: 'Lawn Care Plus' }, { id: 'svc-m', name: 'Quarterly Mosquito Service' }, { id: 'svc-old', name: 'Flea Retired', retiredForSale: true }];
  const realFetch = global.fetch;
  let app; let sent;
  beforeEach(() => {
    process.env.GATE_TECH_BOOK_VISIT = 'true';
    app = { quote: [200, { price: 120, place: {} }], slot: [200, { ok: true, results: [{ conflicts: [] }] }], book: [201, { id: 'visit-1' }] };
    sent = [];
    global.fetch = jest.fn(async (url, { method, headers, body }) => {
      sent.push({ method, path: url.replace(/^.*\/api/, ''), headers, body: body && JSON.parse(body) });
      const [status, answer] = /services-dropdown/.test(url) ? [200, { groups: [{ items: SERVICES }] }] : /slot-check/.test(url) ? app.slot : method === 'POST' ? app.book : app.quote;
      return { ok: status < 300, status, json: async () => answer };
    });
    db.connection = () => ({ join() { return this; }, where() { return this; }, whereIn() { return this; }, select: async () => SERVICES.filter((row) => !row.retiredForSale), first: async () => ({ id: 'c1', first_name: 'Zed', last_name: 'Quibble', address_line1: '12 Test Way', city: 'Bradenton', zip: '34205' }) });
  });
  afterEach(() => { delete process.env.GATE_TECH_BOOK_VISIT; global.fetch = realFetch; });
  const run = (more) => executeTechActionTool('book_visit', { ...ASK, ...more }, { techId: 'tech-1', techRole: 'technician' }, { staffAuthorization: 'Bearer synthetic-token' });
  const booked = () => sent.filter(({ method, path }) => method === 'POST' && /next-visit/.test(path));

  test('the card shows the app\'s price and what the customer gets, and books nothing', async () => {
    app.quote = [200, { price: 120, place: { propertyId: 'home-2' } }];
    app.slot = [200, { ok: true, results: [{ conflicts: [{ id: 'x' }], shiftWarning: 'Your shift ends at 10 AM.' }] }];
    const card = await run();
    expect(card).toMatchObject({ preview: true, name: 'Zed Quibble', service: 'Flea Treatment', price: 120, notifies_customer: true, warnings: ['Another visit is at this time', 'Your shift ends at 10 AM.'], _version: { path: `/api/admin/schedule/${STOP}/next-visit`, serviceId: 'svc-flea', price: 120, propertyId: 'home-2' } });
    expect(card.address).toBe('12 Test Way, Bradenton, 34205');
    expect(sent.find(({ path }) => /slot-check/.test(path)).body.targets[0]).toMatchObject({ window: { start: '10:00', end: '11:30' }, technicianId: 'tech-1', customerId: 'c1' });
    const { cardLines } = require('../services/intelligence-bar/tech-action-tools');
    expect(cardLines(card).map(({ text }) => text).join('\n')).toMatch(/usual visit reminders\. A first roach, bed bug or flea visit also sends them the prep text and emails now/);
    expect(booked()).toEqual([]);
    app.slot = [500, null];
    expect((await run()).warnings).toEqual(['Your other stops at that time could not be checked']);
  });

  test('the tap books what the card showed: its service, its price, as a technician', async () => {
    expect(await run({ confirmed: true })).toMatchObject({ code: 'preview_changed' });
    expect(booked()).toEqual([]);
    expect(await run({ confirmed: true, note: 'Dog inside', _verified_booking: { path: `/api/admin/schedule/${STOP}/next-visit`, serviceId: 'svc-flea', price: 120, propertyId: 'home-2' } })).toMatchObject({ success: true, booked_visit_id: 'visit-1' });
    expect(booked()).toEqual([{ method: 'POST', path: `/admin/schedule/${STOP}/next-visit`, headers: expect.objectContaining({ Authorization: 'Bearer synthetic-token', 'x-waves-field-view': 'technician' }),
      body: { serviceId: 'svc-flea', date: '2099-02-03', start: '10:00', price: 120, propertyId: 'home-2', note: 'Dog inside' } }]);
  });

  test('two services, an unknown service, no stop and a stop that is not theirs are asked about, never guessed', async () => {
    expect(await run({ service: 'lawn care' })).toMatchObject({ code: 'which_service', choices: ['Lawn Care Visit', 'Lawn Care Plus'] });
    expect(await run({ service: 'flea retired' })).toMatchObject({ code: 'no_such_service' });
    // Said without "quarterly", a plan's service is asked about.
    expect(await run({ service: 'mosquito' })).toMatchObject({ code: 'no_such_service' });
    expect(await run({ service_id: undefined })).toMatchObject({ code: 'which_customer' });
    app.quote = [404, { error: 'Service not found' }];
    expect(await run()).toEqual({ error: 'Service not found', code: 'not_saved' });
  });

  test('a price of their own needs the app to allow it', async () => {
    expect(await run({ own_price: 90 })).toMatchObject({ code: 'not_allowed' });
    app.quote = [200, { price: 120, plans: true, place: {} }];
    expect(await run({ own_price: 90, repeat: 'quarterly' })).toMatchObject({ price: 90, usual_price: 120, repeat: 'every 3 months' });
  });
});

describe('the technician\'s cart', () => {
  const TERMIDOR = { id: 'prod-1', name: 'Termidor SC', orderSize: { key: 'pack:78:fl_oz', label: '78 fl oz' }, onList: null };
  const TAURUS = { ...TERMIDOR, id: 'prod-2', name: 'Taurus SC' };
  const SITEONE = { id: 'st-1', name: 'SiteOne' };
  const line = (more) => ({ requestId: 'req-1', productId: 'prod-1', name: 'Termidor SC', store: SITEONE, amountText: '2 \u00d7 78 fl oz', state: null, why: null, order: { request: { id: 'req-1', quantity: 156, count: 2 } }, ...more });
  const PICKUP = { storeId: 'st-1', usual: 'b1', branches: [{ id: 'b1', name: 'Bradenton' }, { id: 'b2', name: 'Venice' }] };
  const realFetch = global.fetch;
  let app; let saved;
  beforeEach(() => {
    process.env.GATE_TECH_CART_ORDERS = 'true';
    app = { products: [TERMIDOR], cart: { buys: true, pickup: PICKUP, lines: [] }, save: { restockRequest: { id: 'req-1' } } };
    saved = [];
    global.fetch = jest.fn(async (url, { method, body }) => {
      if (method === 'POST') saved.push([url.replace(/^.*tech-cart/, ''), JSON.parse(body)]);
      return { ok: true, status: 200, json: async () => (method === 'POST' ? app.save : /order-catalog/.test(url) ? { products: app.products } : app.cart) };
    });
  });
  afterEach(() => { delete process.env.GATE_TECH_CART_ORDERS; global.fetch = realFetch; });
  const run = (tool, input) => executeTechActionTool(tool, input, { techId: 'tech-1', techRole: 'technician' }, { staffAuthorization: 'Bearer synthetic-token' });
  const confirm = async (tool, input, pin) => { const card = await run(tool, input); return { card, done: await run(tool, { ...input, confirmed: true, [pin]: card._version }) }; };
  const words = (card) => require('../services/intelligence-bar/tech-action-tools').cardLines(card).map(({ text }) => text).join('\n');

  test('a product goes in, and one already there is changed only from the amount the card showed', async () => {
    const ask = { product: 'termidor', count: 2 };
    expect(await run('change_my_cart', { ...ask, confirmed: true })).toMatchObject({ code: 'preview_changed' });
    expect(saved).toEqual([]);
    const { card, done } = await confirm('change_my_cart', ask, '_verified_cart_line');
    expect(words(card)).toBe('Puts 2 \u00d7 78 fl oz of Termidor SC in your cart\nNothing is ordered yet');
    expect(done).toMatchObject({ success: true });
    app.cart.lines = [line()];
    expect(await run('change_my_cart', ask)).toMatchObject({ code: 'no_change' });
    await confirm('change_my_cart', { ...ask, count: 0 }, '_verified_cart_line');
    expect(saved).toEqual([['/lines', { productId: 'prod-1', count: 2, sizeKey: 'pack:78:fl_oz' }], ['/req-1/count', { count: 0, sizeKey: 'pack:78:fl_oz', expectedQuantity: 156 }]]);
  });

  test('two products, none, and one already on the list are asked about or refused; a product that got on the list meanwhile is not called added', async () => {
    app.products = [TERMIDOR, TAURUS];
    expect(await run('change_my_cart', { product: 'SC', count: 1 })).toMatchObject({ code: 'which_one', choices: ['Termidor SC', 'Taurus SC'] });
    expect(await run('change_my_cart', { product: 'taurus sc', count: 1 })).toMatchObject({ product: 'Taurus SC' });
    app.products = [];
    expect(await run('change_my_cart', { product: 'x', count: 1 })).toMatchObject({ code: 'not_found' });
    app.products = [{ ...TERMIDOR, onList: 'On the list' }];
    expect(await run('change_my_cart', { product: 'termidor', count: 1 })).toMatchObject({ code: 'on_the_list' });
    app.products = [TERMIDOR];
    app.save = { existing: true, alreadyOnList: true, restockRequest: null };
    expect((await confirm('change_my_cart', { product: 'termidor', count: 1 }, '_verified_cart_line')).done).toMatchObject({ code: 'on_the_list' });
  });

  test('one the owner lets buy alone orders exactly what the card showed', async () => {
    app.cart.lines = [line(), line({ requestId: 'req-9', state: 'asked' })];
    app.save = { state: 'asked', why: null };
    const { card, done } = await confirm('order_my_cart', { branch: 'venice' }, '_verified_cart');
    expect(words(card)).toBe('Orders one product from SiteOne\nProduct: 2 \u00d7 78 fl oz of Termidor SC\nPick up at Venice\nIt is ordered without the office, inside the weekly limit');
    expect(saved).toEqual([['/order', { requestIds: ['req-1'], branchId: 'b2', buy: { storeId: 'st-1', quantities: { 'req-1': 156 } } }]]);
    expect(done).toMatchObject({ success: true, sent_to: 'store' });
  });

  test('anyone else, over the limit or an odd amount, only asks the office', async () => {
    const asks = async (cart) => { Object.assign(app.cart, cart); saved = []; const { card } = await confirm('order_my_cart', {}, '_verified_cart'); expect(card.buys).toBe(false); expect(saved[0][1]).toEqual({ requestIds: ['req-1'], branchId: 'b1' }); return words(card); };
    expect(await asks({ buys: false, lines: [line()] })).toMatch(/^Asks for one product from SiteOne[^]*The office is asked to buy it$/);
    expect(await asks({ buys: true, lines: [line({ why: 'over_limit' })] })).toMatch(/It is over the weekly limit$/);
    await asks({ lines: [line({ why: 'store_by_hand' })] });
    await asks({ lines: [line({ order: { request: null } })] });
  });

  test('an empty cart, two stores and an unknown branch are asked about, and nothing is sent', async () => {
    expect(await run('order_my_cart', {})).toMatchObject({ code: 'empty_cart' });
    app.cart.lines = [line(), line({ requestId: 'req-2', store: { id: 'st-2', name: 'Home Depot' } })];
    expect(await run('order_my_cart', {})).toMatchObject({ code: 'which_one', choices: ['SiteOne', 'Home Depot'] });
    expect(await run('order_my_cart', { store: 'home depot' })).toMatchObject({ store: 'Home Depot', branch: null });
    expect(await run('order_my_cart', { store: 'siteone', branch: 'Tampa' })).toMatchObject({ code: 'not_found' });
    expect(await run('order_my_cart', { confirmed: true })).toMatchObject({ code: 'preview_changed' });
    process.env.GATE_TECH_CART_ORDERS = 'false';
    expect(await run('order_my_cart', {})).toMatchObject({ code: 'switched_off' });
    expect(saved).toEqual([]);
  });
});

(SKIP ? describe.skip : describe)('message_office (PostgreSQL)', () => {
  const TECH = randomUUID();
  const OTHER = randomUUID();
  const as = (more = {}) => ({ techId: TECH, techRole: 'technician', ...more });
  let knex; let trx; let mine; let theirs;
  beforeAll(() => { process.env.GATE_OFFICE_CHAT = 'true'; knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    trx = await knex.transaction();
    db.connection = trx;
    for (const id of [TECH, OTHER]) await trx('technicians').insert({ id, name: `Zz ${id.slice(0, 6)}`, email: `${id}@example.invalid`, role: 'technician', employment_status: 'active', active: true });
    const [customer] = await trx('customers').insert({ first_name: 'Zed', last_name: 'Quibble', phone: '+19415550191', address_line1: '1 First St', city: 'Bradenton', state: 'FL', zip: '34202' }).returning('*');
    const visit = async (technician_id) => (await trx('scheduled_services').insert({ customer_id: customer.id, technician_id, scheduled_date: etDateString(), service_type: 'Pest Control', status: 'confirmed' }).returning('*'))[0];
    mine = await visit(TECH); theirs = await visit(OTHER);
  });
  afterEach(async () => { await trx?.rollback(); });
  afterAll(async () => { delete process.env.GATE_OFFICE_CHAT; await knex?.destroy(); });

  const run = (input, context = as(), operationId = randomUUID()) => executeTechActionTool('message_office', input, context, { operationId });
  const saved = () => trx('staff_chat_messages').where({ technician_id: TECH }).select('body', 'sender', 'scheduled_service_id');

  test('asking sends nothing; the tap sends it once, about their own stop', async () => {
    const input = { message: 'The sprayer is leaking', service_id: mine.id };
    expect(await run(input)).toMatchObject({ preview: true, message: 'The sprayer is leaking', about: 'Zed Quibble' });
    expect(await saved()).toEqual([]);
    const card = randomUUID();
    expect(await run({ ...input, confirmed: true }, as(), card)).toMatchObject({ success: true });
    expect(await run({ ...input, confirmed: true }, as(), card)).toMatchObject({ success: true });
    expect(await saved()).toEqual([{ body: 'The sprayer is leaking', sender: 'technician', scheduled_service_id: mine.id }]);
  });

  test('another technician\'s visit, the office, a caller with no role and a switched-off button are all refused', async () => {
    const send = { message: 'hello', confirmed: true };
    expect(await run({ ...send, service_id: theirs.id })).toMatchObject({ code: 'not_your_visit' });
    expect(await run(send, as({ techRole: 'admin' }))).toMatchObject({ code: 'permission_denied' });
    expect(await run(send, as({ techRole: undefined }))).toMatchObject({ code: 'permission_denied' });
    process.env.GATE_OFFICE_CHAT = 'false';
    expect(await run(send)).toMatchObject({ code: 'switched_off' });
    process.env.GATE_OFFICE_CHAT = 'true';
    expect(await saved()).toEqual([]);
  });
});
