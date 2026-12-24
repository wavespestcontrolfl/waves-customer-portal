// "Look it up" for a new product (owner 2026-12-23), over the real routes and a real database; EPA is a synthetic record.
// Synthetic rows, removed afterwards; self-skips without DATABASE_URL.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/epa-product-label', () => ({ ...jest.requireActual('../services/epa-product-label'), epaFacts: jest.fn(), findEpaRegistrationByName: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: { id: null }, technicianId: null, techRole: global.lookupRole }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const crypto = require('crypto');
const express = require('express');
const epa = require('../services/epa-product-label');
const { technicianMayReach } = require('../middleware/technician-scope');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

test('a technician cannot reach a lookup', () => {
  expect(technicianMayReach('POST', '/api/admin/inventory/item-lookups')).toBe(false);
});

describeDb('a lookup for a new product', () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const name = `Fixture SC ${tag}`;
  const NUMBER = '999999-1';
  const facts = (registration) => ({
    registration, productName: 'FIXTURE SC', company: 'Synthetic Maker', labelUrl: `https://www3.epa.gov/${registration}.pdf`,
    acceptedDate: 'June 17, 2020', ingredients: [{ name: 'Fipronil', percent: 9.1 }],
  });
  let db;
  let server;
  const post = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/inventory${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    return { status: res.status, body: await res.json() };
  };
  const lookUp = async (extra) => (await post('/item-lookups', { name, ...extra })).body;
  const products = () => db('products_catalog').where('name', 'like', `%${tag}%`);

  beforeAll(() => {
    db = require('../models/db');
    const app = express();
    app.use(express.json());
    app.use('/inventory', require('../routes/admin-inventory'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = app.listen(0);
  });
  beforeEach(async () => {
    global.lookupRole = 'admin';
    epa.findEpaRegistrationByName.mockReset().mockResolvedValue({ status: 'found', registration: NUMBER });
    epa.epaFacts.mockReset().mockImplementation(async (registration) => facts(registration));
    await products().del();
  });
  afterAll(async () => {
    await products().del();
    await db('item_lookups').where('name', 'like', `%${tag}%`).del();
    await new Promise((resolve) => server.close(resolve));
    await db.destroy();
  });

  test('a lookup adds nothing; the save writes EPA\'s number and label, and no price', async () => {
    const cost = () => db('products_catalog').whereNotNull('best_price').orderBy('id').select('id', 'best_price', 'cost_per_unit');
    const before = [await cost(), await db('vendor_pricing').count('* as n').first()];
    const found = await lookUp();
    expect(found.candidates).toMatchObject([{ ...facts(NUMBER), onFile: [] }]);
    expect(await products()).toEqual([]);
    const { status, body } = await post('/', { name, lookupId: found.id, epaRegNumber: NUMBER, labelUrl: 'https://evil.test/x.pdf', activeIngredient: 'Fipronil 9.1%' });
    expect(status).toBe(201);
    expect(body).toMatchObject({ epa_reg_number: NUMBER, label_url: facts(NUMBER).labelUrl, active_ingredient: 'Fipronil 9.1%', best_price: null });
    expect([await cost(), await db('vendor_pricing').count('* as n').first()]).toEqual(before);
    expect((await lookUp()).candidates[0].onFile).toEqual([name]);
  });

  test('a number the lookup did not find, or another name, is refused', async () => {
    const { id } = await lookUp();
    expect((await post('/', { name, lookupId: id, epaRegNumber: '999999-2' })).status).toBe(409);
    expect((await post('/', { name: `${name} other`, lookupId: id, epaRegNumber: NUMBER })).status).toBe(409);
    expect((await post('/', { name, lookupId: 'x', epaRegNumber: NUMBER })).status).toBe(409);
    expect(await products()).toEqual([]);
  });

  test('nothing picked leaves the EPA number empty, never "none"', async () => {
    epa.findEpaRegistrationByName.mockResolvedValue({ status: 'ambiguous', registrations: [NUMBER, '999999-2'] });
    const { id, candidates } = await lookUp();
    expect(candidates).toHaveLength(2);
    expect((await post('/', { name, lookupId: id })).body.epa_reg_number).toBeNull();
    expect((await post('/', { name: `${name} failed`, epaUnknown: true })).body.epa_reg_number).toBeNull();
    expect((await post('/', { name: `${name} plain` })).body.epa_reg_number).toBe('N/A'); // no lookup: as before
  });

  test('a store\'s own number shows no record; an EPA answer that cannot be read says so and keeps nothing', async () => {
    epa.findEpaRegistrationByName.mockResolvedValueOnce({ status: 'ambiguous', reason: 'distributor_product', registrations: [NUMBER] });
    expect(await lookUp()).toMatchObject({ reason: 'distributor_product', candidates: [] });
    const kept = () => db('item_lookups').where({ name }).count('* as n').first();
    const before = await kept();
    epa.findEpaRegistrationByName.mockResolvedValueOnce({ status: 'unavailable' });
    expect((await post('/item-lookups', { name })).status).toBe(502);
    epa.epaFacts.mockRejectedValueOnce(epa.labelError('EPA source is unavailable. Try again later.', 502));
    expect((await post('/item-lookups', { name, registration: NUMBER })).status).toBe(502);
    epa.findEpaRegistrationByName.mockResolvedValueOnce({ status: 'ambiguous', registrations: [NUMBER, '999999-2'] });
    epa.epaFacts.mockRejectedValueOnce(epa.labelError('EPA document exceeds the supported size.'));
    expect(await post('/item-lookups', { name })).toEqual({ status: 422, body: { error: `EPA has no active record with a readable label for ${NUMBER}. Check the number.` } });
    epa.findEpaRegistrationByName.mockResolvedValueOnce({ status: 'not_found', reason: 'record_unusable' });
    expect((await post('/item-lookups', { name })).status).toBe(422);
    epa.epaFacts.mockRejectedValueOnce(Object.assign(epa.labelError('Cancelled.'), { inactive: true }));
    expect((await post('/item-lookups', { name, registration: NUMBER })).status).toBe(422);
    expect(await kept()).toEqual(before);
  });

  test('names what is on file with the same actives at the same strength, in any order, and nothing else', async () => {
    const actives = [{ name: `Synthetic ${tag}`, percent: 5 }, { name: 'Other one', percent: 0.5 }];
    epa.epaFacts.mockImplementation(async (registration) => ({ ...facts(registration), ingredients: actives }));
    const add = (suffix, activeIngredient) => post('/', { name: `${name} ${suffix}`, activeIngredient });
    await add('same', `Other one 0.5% + Synthetic ${tag} 5.0%`);
    await add('same by commas', `Synthetic ${tag} 5%, Other one 0.5%`);
    await add('weaker', `Synthetic ${tag} 4% + Other one 0.5%`);
    await add('half', `Synthetic ${tag} 5%`);
    await add('no strength', `Synthetic ${tag} + Other one`);
    expect((await lookUp()).candidates[0].sameActive).toEqual([`${name} same`, `${name} same by commas`]);
    epa.epaFacts.mockImplementation(async (registration) => ({ ...facts(registration), ingredients: actives, partial: true }));
    expect((await lookUp()).candidates[0].sameActive).toEqual([]);
  });

  test('an ingredient too long for a visit record is refused, on a new product and on an edit', async () => {
    expect((await post('/', { name, activeIngredient: 'x'.repeat(101) })).status).toBe(400);
    expect(await products()).toEqual([]);
    const { status, body } = await post('/', { name, activeIngredient: 'x'.repeat(100) });
    expect(status).toBe(201);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/inventory/${body.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ activeIngredient: 'x'.repeat(101) }) });
    expect(res.status).toBe(400);
  });

  test('a technician is refused', async () => {
    global.lookupRole = 'technician';
    expect((await post('/item-lookups', { name })).status).toBe(403);
    expect(epa.findEpaRegistrationByName).not.toHaveBeenCalled();
  });
});
