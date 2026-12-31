// "Not listed? Ask for it" (owner 2026-12-23): who can ask, who can answer, and what each is told, over the real routes and
// a real database. Synthetic rows, removed afterwards; self-skips without DATABASE_URL.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/photos', () => ({
  putPhotoBuffer: jest.fn(async () => {}), deletePhoto: jest.fn(async () => {}), getViewUrl: jest.fn(async (key) => `https://photos.test/${key}`),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    const staff = global.itemAskLogin;
    Object.assign(req, { technician: staff, technicianId: staff.id, techRole: staff.role });
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const crypto = require('crypto');
const express = require('express');
const { withoutIds } = require('./helpers/without-ids');
const { technicianMayReach } = require('../middleware/technician-scope');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex');

test('a technician may ask, and may not answer', () => {
  expect(technicianMayReach('POST', '/api/admin/inventory/item-asks')).toBe(true);
  expect(technicianMayReach('GET', '/api/admin/inventory/item-asks')).toBe(false);
  expect(technicianMayReach('POST', `/api/admin/inventory/item-asks/${crypto.randomUUID()}/action`)).toBe(false);
});

describeDb('asks for something not listed', () => {
  const photos = require('../services/photos');
  const tag = crypto.randomUUID().slice(0, 8);
  const staff = {
    matt: { id: crypto.randomUUID(), name: 'Sam Fixture', role: 'technician' },
    other: { id: crypto.randomUUID(), name: 'Lee Fixture', role: 'technician' },
    office: { id: crypto.randomUUID(), name: 'Office Fixture', role: 'admin' },
  };
  const techIds = [staff.matt.id, staff.other.id, staff.office.id];
  let db;
  let server;

  const call = async (who, method, path, body) => {
    global.itemAskLogin = staff[who];
    const json = body && !(body instanceof FormData);
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, body: json ? JSON.stringify(body) : body, headers: json ? { 'Content-Type': 'application/json' } : {},
    });
    return { status: res.status, body: await res.json() };
  };
  const ask = (who, fields = {}, files = []) => {
    const form = new FormData();
    const all = { clientId: crypto.randomUUID(), name: `Fixture wand ${tag}`, kind: 'equipment', quantity: '2', reason: 'Old one leaks', ...fields };
    Object.entries(all).forEach(([key, value]) => form.append(key, value));
    files.forEach((file) => form.append('photos', new Blob([file]), 'photo.png'));
    return call(who, 'POST', '/inventory/item-asks', form);
  };
  const edit = (who, id, fields = {}) => call(who, 'PUT', `/inventory/item-asks/${id}`, { name: `Fixture wand ${tag}`, quantity: 2, ...fields });
  const list = async (who, status = 'active') => (await call(who, 'GET', `/inventory/restock-requests?status=${status}&includeUsual=1`)).body.itemAsks;
  const mine = async (who, id, status) => (await list(who, status)).find((row) => row.id === id);
  const answer = (who, id, action) => call(who, 'POST', `/inventory/item-asks/${id}/action`, { action });
  const bells = (id) => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`item-ask:${id}`]);
  const badge = async (who) => (await call(who, 'GET', '/inventory/stats')).body.restockRequests.open;

  beforeAll(async () => {
    db = require('../models/db');
    for (const login of Object.values(staff)) {
      const [row] = await db('technicians').insert({ id: login.id, name: login.name, role: login.role, active: true }).returning('auth_token_version');
      login.auth_token_version = row.auth_token_version;
    }
    const app = express();
    app.use(express.json());
    app.use('/inventory', require('../routes/admin-inventory'));
    app.use('/equipment', require('../routes/admin-equipment'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = app.listen(0);
  });
  beforeEach(() => jest.clearAllMocks());
  afterAll(async () => {
    const ids = await db('item_asks').whereIn('technician_id', techIds).pluck('id');
    await db('notifications').whereRaw("metadata->>'dedupeKey' = ANY(?::text[])", [ids.map((id) => `item-ask:${id}`)]).del();
    await db('item_asks').whereIn('technician_id', techIds).del();
    await db('technicians').whereIn('id', techIds).del();
    await db('products_catalog').where('name', 'like', `%${tag}%`).del();
    await db('equipment').where('name', 'like', `%${tag}%`).del();
    await new Promise((resolve) => server.close(resolve));
    await db.destroy();
  });

  test('an ask reaches the office once, with its photo, and shows to the asker alone', async () => {
    const clientId = crypto.randomUUID();
    const before = [await badge('matt'), await badge('office')];
    const { status, body } = await ask('matt', { clientId }, [PNG]);
    expect(status).toBe(200);
    expect(await ask('matt', { clientId }, [PNG])).toEqual({ status: 200, body: { id: body.id } });
    expect(photos.putPhotoBuffer).toHaveBeenCalledTimes(1);

    const rows = await bells(body.id);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).toContain('Sam asked for');
    expect(rows[0].link).toBe(`/admin/inventory?tab=restock&ask=${body.id}`);
    expect(await mine('matt', body.id)).toEqual({ picture: null,
      id: body.id, kind: 'equipment', name: `Fixture wand ${tag}`, quantity: 2, reason: 'Old one leaks', status: 'open',
      createdAt: expect.any(String), closedAt: null, photos: [{ url: expect.stringContaining('https://photos.test/') }],
    });
    expect(await mine('other', body.id)).toBeUndefined();
    expect(await mine('office', body.id)).toMatchObject({ askedBy: 'Sam Fixture', added: false, onFile: null });
    expect([await badge('matt'), await badge('office')]).toEqual([before[0] + 1, before[1] + 1]);
  });

  test('a photo that cannot be signed is left out, and the list still opens', async () => {
    const { body: { id } } = await ask('matt', {}, [PNG]);
    photos.getViewUrl.mockRejectedValue(new Error('S3 down'));
    const seen = await mine('office', id);
    photos.getViewUrl.mockImplementation(async (key) => `https://photos.test/${key}`);
    expect(seen).toMatchObject({ id, photos: [] });
  });

  test('the office keeps a price, a store and Deciding, and a technician is sent none of them', async () => {
    const { body: { id } } = await ask('matt', { price: '9', storeUrl: 'https://store.test/x', deciding: 'true' });
    expect(await mine('office', id)).toMatchObject({ priceCents: null, storeUrl: null, deciding: false }); // a technician cannot set them
    const before = [await badge('matt'), await badge('office')];
    expect((await edit('matt', id, { price: '9' })).status).toBe(403);
    expect((await edit('office', id, { quantity: 3, price: '$1,347.36', storeUrl: 'https://store.test/x', deciding: true })).status).toBe(200);
    expect(await mine('office', id)).toMatchObject({ quantity: 3, reason: 'Old one leaks', priceCents: 134736, storeUrl: 'https://store.test/x', deciding: true });
    expect([await badge('matt'), await badge('office')]).toEqual([before[0], before[1] - 1]);
    const seen = await call('matt', 'GET', '/inventory/restock-requests?status=all&includeUsual=1');
    expect(seen.body.itemAsks.map((row) => row.id)).toContain(id);
    expect(withoutIds(seen.body.itemAsks).replaceAll(tag, '')).not.toMatch(/price|store|deciding|1347/i);
    const own = await ask('office', { price: '45.99', storeUrl: '', deciding: 'true' });
    expect(await mine('office', own.body.id)).toMatchObject({ priceCents: 4599, storeUrl: null, deciding: true });
  });

  test('a line shows the stock picture for its name, or none', async () => {
    const { body: { id } } = await ask('office', { name: 'Rain jacket' });
    expect((await mine('office', id)).picture).toMatch(/^data:image\/webp;base64,.+#frogg-toggs-stormwatch-jacket$/);
    const { body: { id: plain } } = await ask('office');
    expect((await mine('office', plain)).picture).toBeNull();
  });

  test('moving a line changes nothing else, whatever another tab saved', async () => {
    const { body: { id } } = await ask('office', { deciding: 'true' });
    await edit('office', id, { quantity: 4, price: '347.36', storeUrl: 'https://store.test/x', reason: 'For the second truck', deciding: true });
    expect((await call('office', 'PUT', `/inventory/item-asks/${id}`, { deciding: false })).status).toBe(200);
    expect(await mine('office', id)).toMatchObject({ name: `Fixture wand ${tag}`, quantity: 4, reason: 'For the second truck', priceCents: 34736, storeUrl: 'https://store.test/x', deciding: false });
  });

  test.each([
    ['a price that is not a number', { price: 'about 5' }], ['a price below zero', { price: '-1' }], ['a link that is not a web address', { storeUrl: 'javascript:alert(1)' }],
    ['a link with no address', { storeUrl: 'the store' }], ['no name', { name: '' }], ['none', { quantity: 0 }],
  ])('refuses an edit with %s', async (_label, fields) => {
    const { body: { id } } = await ask('office');
    expect((await edit('office', id, fields)).status).toBe(400);
    expect(await mine('office', id)).toMatchObject({ quantity: 2, priceCents: null, storeUrl: null });
  });

  test('an answered line cannot be changed, and a bought tool can still be added', async () => {
    const { body: { id } } = await ask('office');
    expect((await answer('office', id, 'bought')).status).toBe(200);
    expect((await edit('office', id)).status).toBe(409);
    expect((await call('office', 'POST', '/equipment/equipment', { name: `Bought wand ${tag}`, category: 'tool', item_ask_id: id })).status).toBe(201);
    expect(await mine('office', id, 'all')).toMatchObject({ status: 'bought', added: true });
  });

  test("another technician's ask id is refused", async () => {
    const clientId = crypto.randomUUID();
    await ask('matt', { clientId });
    expect((await ask('other', { clientId })).status).toBe(409);
  });

  test('the office puts one on the list itself, and its own rings nobody', async () => {
    const { status, body } = await ask('office');
    expect(status).toBe(200);
    expect(await bells(body.id)).toEqual([]);
    expect(await mine('office', body.id)).toMatchObject({ kind: 'equipment', status: 'open', askedBy: 'Office Fixture' });
    expect(await mine('matt', body.id)).toBeUndefined();
  });

  test.each([
    ['no name', { name: '  ' }], ['another kind', { kind: 'vendor' }], ['a kind every object has', { kind: 'constructor' }], ['none', { quantity: '0' }], ['half of one', { quantity: '1.5' }],
    ['too many', { quantity: '101' }], ['no id', { clientId: 'x' }],
  ])('refuses %s', async (_label, fields) => {
    expect((await ask('matt', fields, [PNG])).status).toBe(400);
    expect(photos.putPhotoBuffer).not.toHaveBeenCalled();
  });

  test('refuses a file that is not a photo, and stores nothing', async () => {
    expect((await ask('matt', {}, [Buffer.from('%PDF-1.4 not a photo')])).status).toBe(415);
    expect(photos.putPhotoBuffer).not.toHaveBeenCalled();
  });

  test('a hidden product is named to the office and never to the technician', async () => {
    const name = `Secret Bait ${tag}`;
    await db('products_catalog').insert({ name, category: 'insecticide', active: true, tech_selectable: false });
    const created = await ask('matt', { name: `bait ${tag}`, kind: 'product' });
    const { body: { id } } = created;
    expect(await mine('office', id)).toMatchObject({ onFile: { name, hidden: true } });
    const seen = await call('matt', 'GET', '/inventory/restock-requests?status=all&includeUsual=1');
    expect(JSON.stringify([created.body, seen.body])).not.toContain('Secret');
    expect(withoutIds(seen.body.itemAsks)).not.toMatch(/onFile|hidden|added/);
  });

  test('the first answer stands, closes the alert, and the asker sees it', async () => {
    const { body: { id } } = await ask('matt');
    expect((await answer('matt', id, 'bought')).status).toBe(403);
    const { executeProcurementTool } = require('../services/intelligence-bar/procurement-tools');
    const queue = (isAdmin) => executeProcurementTool('get_restock_queue', {}, { isAdmin });
    expect((await queue(true)).asks_not_listed).toContainEqual(expect.objectContaining({ name: `Fixture wand ${tag}`, asked_by: 'Sam Fixture' }));
    expect((await queue(false)).asks_not_listed).toEqual([]);
    await ask('matt');
    const cut = await executeProcurementTool('get_restock_queue', { limit: 1 }, { isAdmin: true });
    expect(cut.asks_not_listed).toHaveLength(1);
    expect(cut.asks_not_listed_total).toBeGreaterThan(1);
    expect((await answer('office', id, 'toString')).status).toBe(400);
    expect((await answer('office', id, 'decline')).status).toBe(200);
    await db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`item-ask:${id}`]).update({ read_at: null, metadata: db.raw("metadata - 'autoCleared' - 'autoClearedReason'") }); // as if its close had failed
    expect((await answer('office', id.toUpperCase(), 'decline')).status).toBe(200);
    expect((await answer('office', id, 'bought')).status).toBe(409);
    expect([await mine('office', id, 'open'), await mine('office', id, 'ordered')]).toEqual([undefined, undefined]);
    expect(await mine('office', id, 'all')).toMatchObject({ status: 'declined' });
    expect((await bells(id))[0].metadata).toMatchObject({ autoCleared: true, autoClearedReason: 'item_ask_closed' });
    expect(await mine('matt', id)).toMatchObject({ status: 'declined', closedAt: expect.any(String) });
    expect(await mine('office', id)).toBeUndefined();
    const named = (who) => call(who, 'GET', `/inventory/restock-requests?status=active&includeUsual=1&ask=${id}`);
    expect((await named('office')).body.itemAsks[0]).toMatchObject({ id, status: 'declined' }); // its alert still opens it
    expect((await named('other')).body.itemAsks.map((row) => row.id)).not.toContain(id);
    expect(await mine('office', id, 'all')).toMatchObject({ status: 'declined' });
    await db('item_asks').where({ id }).update({ closed_at: db.raw("now() - interval '15 days'") });
    expect(await mine('matt', id)).toBeUndefined();
  });

  test('adding the item notes it on the ask and leaves the ask open', async () => {
    const { body: { id } } = await ask('matt', { name: `New gel ${tag}`, kind: 'product' });
    expect((await call('office', 'POST', '/equipment/equipment', { name: `Fixture gel ${tag}`, item_ask_id: id })).status).toBe(409);
    const product = await call('office', 'POST', '/inventory', { name: `New gel ${tag}`, itemAskId: id });
    expect(product.status).toBe(201);
    expect(await mine('office', id)).toMatchObject({ status: 'open', added: true, onFile: null });
    expect((await call('office', 'POST', '/inventory', { name: `New gel two ${tag}`, itemAskId: id })).status).toBe(409);
    const tool = await ask('matt');
    expect((await call('office', 'POST', '/equipment/equipment', { name: `Fixture wand ${tag}`, category: 'tool', item_ask_id: tool.body.id })).status).toBe(201);
    expect(await mine('office', tool.body.id)).toMatchObject({ status: 'open', added: true });
  });

  test('two tabs saving the same ask add one tool, and an answered ask adds nothing', async () => {
    const { body: { id } } = await ask('matt');
    const name = `Twice ${tag}`;
    const save = () => call('office', 'POST', '/equipment/equipment', { name, category: 'tool', item_ask_id: id });
    expect((await Promise.all([save(), save()])).map((res) => res.status).sort()).toEqual([201, 409]);
    expect(await db('equipment').where({ name })).toHaveLength(1);
    const { body: { id: declined } } = await ask('matt');
    await answer('office', declined, 'decline');
    expect((await call('office', 'POST', '/equipment/equipment', { name: `Late ${tag}`, item_ask_id: declined })).status).toBe(409);
    expect(await db('equipment').where({ name: `Late ${tag}` })).toHaveLength(0);
  });

  test('a staff row renamed into a new person during the upload does not get the ask', async () => {
    photos.putPhotoBuffer.mockImplementationOnce(async () => { await db('technicians').where({ id: staff.other.id }).update({ name: 'New Person' }); });
    const { status } = await ask('other', {}, [PNG]);
    await db('technicians').where({ id: staff.other.id }).update({ name: staff.other.name });
    expect(status).toBe(409);
    expect(await db('item_asks').where({ technician_id: staff.other.id })).toHaveLength(0);
    expect(photos.deletePhoto).toHaveBeenCalledTimes(1);
  });
});
