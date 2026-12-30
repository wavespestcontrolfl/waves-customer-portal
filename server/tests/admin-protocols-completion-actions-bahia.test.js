// GET /api/admin/protocols/completion-actions, /lawn/active and /lawn/window with GATE_LAWN_V13 on: a bahia lawn, in any spelling
// and any input, gets the one v13 program (owner 2026-12-30), and the staged bahia rows are never read. The Celsius and Blindside
// warnings for bahiagrass are pinned in lawn-bahia-warnings.test.js. Gate off, the old bahia track still answers.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireAdmin: jest.fn(), requireTechOrAdmin: jest.fn(),
}));

const db = require('../models/db');
const adminProtocolsRouter = require('../routes/admin-protocols');

const handler = adminProtocolsRouter.stack.find((layer) => layer.route?.path === '/completion-actions' && layer.route.methods.get).route.stack[0].handle;

function readQuery(rows) {
  const query = {};
  for (const method of ['where', 'orWhere', 'orWhereNull', 'whereIn', 'join', 'select', 'orderByRaw', 'orderBy']) query[method] = jest.fn(() => query);
  query.first = jest.fn(async () => rows[0] || null);
  query.catch = (onRejected) => Promise.resolve(rows).catch(onRejected);
  query.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return query;
}

async function completionActions(query) {
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler({ query: { serviceType: 'Lawn Care', month: '2', ...query } }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}

beforeEach(() => {
  db.mockImplementation((table) => {
    if (table === 'products_catalog') return readQuery([]);
    if (table === 'product_aliases') return readQuery([]);
    throw new Error(`Unexpected table: ${table}`);
  });
});
afterEach(() => { delete process.env.GATE_LAWN_V13; });

const bodyOf = async (query) => {
  const res = await completionActions(query);
  expect(res.status).not.toHaveBeenCalled();
  return JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
};

test('gate on: mixed, unknown and unnamed lawns keep the one v13 program', async () => {
  process.env.GATE_LAWN_V13 = 'true';
  for (const query of [{ grassType: 'mixed' }, { grassType: 'unknown' }, {}]) {
    const res = await completionActions(query);
    expect(res.status).not.toHaveBeenCalled();
    expect(JSON.stringify(res.json.mock.calls[0][0])).toContain('Waves Lawn Program v13');
  }
});

test('gate on: the three v13 tracks answer', async () => {
  process.env.GATE_LAWN_V13 = 'true';
  for (const grassType of ['St. Augustine', 'bermuda', 'zoysia']) {
    const res = await completionActions({ grassType });
    expect(res.status).not.toHaveBeenCalled();
  }
});

test('gate off: the old bahia track still answers', async () => {
  const res = await completionActions({ grassType: 'bahia' });
  expect(res.status).not.toHaveBeenCalled();
  expect(res.json.mock.calls[0][0]).toMatchObject({ track: 'bahia' });
});

// The structured readers never serve the staged bahia protocol (swfl_bahia_10_10) for planning: they read the shared track.
describe.each([['/lawn/active'], ['/lawn/window']])('GET %s with GATE_LAWN_V13 on', (path) => {
  const route = adminProtocolsRouter.stack.find((layer) => layer.route?.path === path && layer.route.methods.get).route.stack[0].handle;

  test.each([['grassTrack'], ['grass_track']])('?%s=bahia reads the shared track, never the bahia rows', async (param) => {
    process.env.GATE_LAWN_V13 = 'true';
    const reads = [];
    db.mockImplementation(() => { const query = readQuery([]); query.whereNot = jest.fn(() => query); reads.push(query); return query; });
    const res = { json: jest.fn(), status: jest.fn() };
    res.status.mockReturnValue(res);
    await route({ query: { [param]: 'bahia' } }, res, jest.fn());
    const asked = reads.flatMap((query) => query.where.mock.calls).map(([arg]) => arg?.grass_track).filter(Boolean);
    expect(asked).toEqual(['st_augustine']);
  });
});

describe('completion-actions: every bahia spelling', () => {
  const BAHIA = ['D', 'd', 'd_bahia', 'D_Bahia', 'bahia', 'BAHIA', 'bahiagrass', 'Argentine Bahia', 'Pensacola'];

  test.each(BAHIA)('gate on: %s gets the same chips as a St. Augustine lawn, in each input', async (value) => {
    process.env.GATE_LAWN_V13 = 'true';
    const plain = await bodyOf({ grassType: 'st_augustine' });
    expect(plain.actions.length).toBeGreaterThan(0);
    for (const key of ['lawnType', 'grassType', 'track']) expect({ ...(await bodyOf({ [key]: value })), key }).toEqual({ ...plain, key });
  });

  test.each(['D', 'd_bahia'])('gate off: %s is the old bahia track, not St. Augustine', async (value) => {
    expect(await bodyOf({ grassType: value })).toMatchObject({ track: 'bahia' });
  });
});
