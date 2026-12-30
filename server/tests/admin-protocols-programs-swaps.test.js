// GET /api/admin/protocols/programs?track=...: the Protocol Reference reads the lawn track from here. The v13 December visit's `swaps`
// block (GATE_LAWN_DEC_LARGE_PATCH_K) is in the payload only while its gate is live; with the gate off the payload is the old one, and a
// technician's payload keeps the block (a recipe line, not a cost). Real handler; no database.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireAdmin: jest.fn(), requireTechOrAdmin: jest.fn(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const router = require('../routes/admin-protocols');
const v13 = require('../config/lawn-protocol-v13.json');

const handler = router.stack.find((layer) => layer.route?.path === '/programs' && layer.route.methods.get).route.stack[0].handle;
const GATES = ['GATE_LAWN_V13', 'GATE_LAWN_SPOT_RULES', 'GATE_LAWN_TREATMENT_GUIDE', 'GATE_LAWN_TROUBLE_AREAS', 'GATE_LAWN_SPOT_TARGET', 'GATE_LAWN_DEC_LARGE_PATCH_K'];
const saved = Object.fromEntries(GATES.map((name) => [name, process.env[name]]));
afterEach(() => { for (const name of GATES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });

async function track(key, techRole) {
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler({ query: { track: key }, techRole }, res, next);
  expect(next).not.toHaveBeenCalled();
  return JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
}
const december = (body) => body.track.visits.find((visit) => visit.month === 'Dec');

test.each(['st_augustine', 'bermuda', 'zoysia'])('%s: December carries no swaps block (owner 2026-12-07: Dec is 0.0 lb N micronutrients)', async (key) => {
  for (const name of GATES) process.env[name] = 'true';
  for (const role of ['admin', 'technician']) {
    const body = await track(key, role);
    expect(december(body).swaps).toBeUndefined();
    expect(body.track.visits.filter((visit) => visit.swaps)).toEqual([]);
    expect(JSON.stringify(body)).not.toContain('Black Out');
  }
});

test.each(['bahia', 'D_Bahia'])('%s: the shared program under its own name, with what stays off Bahia first in the notes', async (key) => {
  for (const name of GATES) process.env[name] = 'true';
  const [bahia, plain] = [(await track(key, 'admin')).track, (await track('st_augustine', 'admin')).track];
  expect(bahia.name).toBe('Waves Lawn Program v13 (Bahia)');
  expect(bahia.notes).toEqual(['Celsius WG and Blindside: Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.', ...plain.notes]);
  expect(bahia.visits).toEqual(plain.visits);
  expect(JSON.stringify(plain)).not.toContain('Not on Bahia');
});

test('asked for by an older lawn text, a St. Augustine lawn with Bahia patches is not named Bahia', async () => {
  for (const name of GATES) process.env[name] = 'true';
  const res = { json: jest.fn(), status: jest.fn(() => res) };
  const { handle } = router.stack.find((layer) => /visit\/:/.test(layer.route?.path || '') && layer.route.methods.get).route.stack[0];
  await handle({ params: { track: 'St. Augustine with Bahia patches', num: '3' }, query: {}, techRole: 'admin' }, res, (err) => { throw err; });
  expect(JSON.stringify(res.json.mock.calls)).not.toContain('Not on Bahia');
});

test('one visit of the program carries the same Bahia name and note; a St. Augustine one does not', async () => {
  for (const name of GATES) process.env[name] = 'true';
  const { handle } = router.stack.find((layer) => /visit\/:/.test(layer.route?.path || '') && layer.route.methods.get).route.stack[0];
  const one = async (key) => { const res = { json: jest.fn(), status: jest.fn(() => res) }; await handle({ params: { track: key, num: '3' }, query: {}, techRole: 'admin' }, res, (err) => { throw err; }); return res.json.mock.calls[0][0]; };
  const [bahia, plain] = [await one('bahia'), await one('st_augustine')];
  expect(bahia).toMatchObject({ trackName: 'Waves Lawn Program v13 (Bahia)', visit: { visit: 3 } });
  expect(bahia.notes[0]).toMatch(/^Celsius WG and Blindside: Not on Bahia/);
  expect(JSON.stringify(plain)).not.toContain('Not on Bahia');
});

test.each([['bahia', 'st_augustine', true], ['st_augustine', 'bahia', false]])('opened from a visit whose own lawn is %s, asked for as %s: named Bahia is %s', async (grass, asked, named) => {
  for (const name of GATES) process.env[name] = 'true';
  const db = require('../models/db');
  const id = '00000000-0000-4000-8000-000000000001';
  const query = new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : key === 'first' ? async () => ({ id }) : () => query) });
  db.mockImplementation(() => query);
  const read = jest.spyOn(require('../services/job-card-lawn-grass'), 'visitGrassType').mockResolvedValue(grass);
  try {
    const res = { json: jest.fn(), status: jest.fn() };
    await handler({ query: { track: asked, scheduledServiceId: id }, techRole: 'admin' }, res, (err) => { throw err; });
    expect(res.json.mock.calls[0][0].track.name.includes('Bahia')).toBe(named);
  } finally { read.mockRestore(); db.mockReset(); }
});

test.each(GATES.slice(1))('%s off: December still has no swaps key anywhere in the payload', async (off) => {
  for (const name of GATES) process.env[name] = 'true';
  delete process.env[off];
  const body = await track('st_augustine', 'admin');
  expect(JSON.stringify(body)).not.toContain('"swaps":');
  expect(JSON.stringify(body)).not.toContain('Black Out');
  expect(december(body)).toMatchObject({ primary: v13.st_augustine.visits[11].primary, secondary: v13.st_augustine.visits[11].secondary, notes: v13.st_augustine.visits[11].notes });
});

test('program=pest attaches active products_catalog labelUrl and sdsUrl onto mixRates while keeping technician response price-free', async () => {
  const db = require('../models/db');
  db.mockImplementation((table) => {
    if (table !== 'products_catalog') return {};
    return {
      where: () => ({
        select: async () => [
          {
            name: 'LESCO Crosscheck Plus',
            epa_reg_number: '10404-120',
            label_url: 'https://example.test/crosscheck-label.pdf',
            sds_url: 'https://example.test/crosscheck-sds.pdf',
          },
        ],
      }),
    };
  });
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler({ query: { program: 'pest' }, techRole: 'technician' }, res, next);
  expect(next).not.toHaveBeenCalled();
  const body = JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
  const crosscheck = body.program.visits[0].mixRates.find((r) => r.product === 'LESCO Crosscheck Plus');
  expect(crosscheck.labelUrl).toBe('https://example.test/crosscheck-label.pdf');
  expect(crosscheck.sdsUrl).toBe('https://example.test/crosscheck-sds.pdf');
  expect(body.viewerRole).toBe('technician');
  expect(JSON.stringify(body)).not.toMatch(/"material_cost"|"labor_cost"/);
});
