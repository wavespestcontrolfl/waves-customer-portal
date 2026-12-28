// /api/tech/rewards-scoreboard and /api/admin/tech-rewards-scoreboard (Scoreboard v2 PR 8), with services stubbed.
// Own numbers only, gate behavior, admin preview + waiting-on-you + prize choice + truck-photo resolve + technician allow-list.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate(req, res, next) {
    const role = req.headers.authorization?.replace('Bearer ', '');
    if (!role) return res.status(401).end();
    req.techRole = role;
    req.technicianId = '00000000-0000-4000-8000-000000000001';
    req.technician = { role, email: req.headers['x-test-email'] ?? 'contact@wavespestcontrol.com' };
    return next();
  },
  requireTechOrAdmin(req, res, next) { return ['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).end(); },
  requireAdmin(req, res, next) { return req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' }); },
}));
jest.mock('../services/tech-rewards-scoreboard', () => ({
  ...jest.requireActual('../services/tech-rewards-scoreboard'),
  listTechnicians: jest.fn(),
}));
jest.mock('../services/tech-scorecard-v2-scoreboard', () => ({
  getScoreboardV2: jest.fn(),
  getWaitingOnYou: jest.fn(),
}));
jest.mock('../services/tech-scoreboard-game', () => ({ pickChallenge: jest.fn(), markPerkSeen: jest.fn(), sendPerk: jest.fn() }));
jest.mock('../services/tech-rewards-pay-lines', () => ({
  ...jest.requireActual('../services/tech-rewards-pay-lines'),
  setSeasonPrizeChoice: jest.fn(),
}));
jest.mock('../services/tech-truck-photo-check', () => ({
  resolveTruckPhotoReview: jest.fn(),
}));
jest.mock('../services/tech-rewards-year-statement', () => ({ getYearStatement: jest.fn() }));

jest.mock('../services/sales-ladder-start', () => ({ getLadderStart: jest.fn(), saveLadderStart: jest.fn() }));
jest.mock('../services/commission-sales-check', () => ({ listSales: jest.fn(), checkSale: jest.fn() }));

const express = require('express');
const logger = require('../services/logger');
const scoreboard = require('../services/tech-rewards-scoreboard');
const scoreboardV2 = require('../services/tech-scorecard-v2-scoreboard');
const { setSeasonPrizeChoice } = require('../services/tech-rewards-pay-lines');
const { PayrollError } = require('../services/payroll-w4');
const truckPhotoCheck = require('../services/tech-truck-photo-check');
const { getYearStatement } = require('../services/tech-rewards-year-statement');
const game = require('../services/tech-scoreboard-game');
const salesCheck = require('../services/commission-sales-check');
const ladderStart = require('../services/sales-ladder-start');
const techRouter = require('../routes/tech-rewards-scoreboard');
const adminRouter = require('../routes/admin-tech-rewards-scoreboard');

const OWN = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
let server;
let techBase;
let adminBase;
const req = (base, path = '', { method = 'GET', role = 'technician', body, email } = {}) => fetch(`${base}${path}`, {
  method,
  headers: {
    ...(role ? { Authorization: `Bearer ${role}` } : {}),
    ...(email ? { 'x-test-email': email } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});
const get = (base, path = '', role = 'technician') => req(base, path, { role });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/tech/rewards-scoreboard', techRouter);
  app.use('/api/admin/tech-rewards-scoreboard', adminRouter);
  server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  techBase = `http://127.0.0.1:${server.address().port}/api/tech/rewards-scoreboard`;
  adminBase = `http://127.0.0.1:${server.address().port}/api/admin/tech-rewards-scoreboard`;
});
afterAll(async () => { delete process.env.GATE_TECH_REWARDS_SCOREBOARD; await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_TECH_REWARDS_SCOREBOARD = 'true';
  scoreboardV2.getScoreboardV2.mockResolvedValue({ version: 2, technician: { id: OWN, name: 'Sample Alpha' } });
  scoreboardV2.getWaitingOnYou.mockResolvedValue({ totalCount: 0, truckPhotoChecks: [], topPrizeChoices: [], missingHireDates: [] });
  scoreboard.listTechnicians.mockResolvedValue([{ id: OWN, name: 'Sample Alpha' }]);
  setSeasonPrizeChoice.mockResolvedValue({ technicianId: OTHER, seasonYear: 2027, choice: 'paid_days_off' });
  truckPhotoCheck.resolveTruckPhotoReview.mockResolvedValue({ id: 'check-1', effectiveResult: 'pass' });
  getYearStatement.mockResolvedValue({ technician: { id: OWN, name: 'Sample Alpha' }, year: 2027 });
});

describe('tech route (gated, own numbers only)', () => {
  test('gate off answers 404 { enabled: false } after the login check and before any read', async () => {
    for (const off of [undefined, '1', 'TRUE', 'on', 'false']) {
      if (off === undefined) delete process.env.GATE_TECH_REWARDS_SCOREBOARD; else process.env.GATE_TECH_REWARDS_SCOREBOARD = off;
      const response = await get(techBase);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ enabled: false });
    }
    expect(scoreboardV2.getScoreboardV2).not.toHaveBeenCalled();
  });

  test('no route here is public, gate on or off', async () => {
    expect((await get(techBase, '', null)).status).toBe(401);
    expect((await get(techBase, '', 'customer')).status).toBe(403);
    delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    expect((await get(techBase, '', null)).status).toBe(401);
    expect(scoreboardV2.getScoreboardV2).not.toHaveBeenCalled();
  });

  test('reads the authenticated technician (with optional month) and sets no-store', async () => {
    const response = await get(techBase, '?month=2027-03');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ scoreboard: { version: 2, technician: { id: OWN, name: 'Sample Alpha' } } });
    expect(scoreboardV2.getScoreboardV2).toHaveBeenCalledWith(OWN, { month: '2027-03' });
  });

  test('another technician id is 403 before any read; the caller own id is fine', async () => {
    const other = await get(techBase, `?technicianId=${OTHER}`);
    expect(other.status).toBe(403);
    expect(scoreboardV2.getScoreboardV2).not.toHaveBeenCalled();
    expect((await get(techBase, `?technicianId=${OWN.toUpperCase()}`)).status).toBe(200);
    expect(scoreboardV2.getScoreboardV2).toHaveBeenCalledWith(OWN, { month: undefined });
  });

  test('an admin login also reads only its own board here, even when it asks for another id', async () => {
    expect((await get(techBase, '', 'admin')).status).toBe(200);
    expect(scoreboardV2.getScoreboardV2).toHaveBeenCalledWith(OWN, { month: undefined });
    expect((await get(techBase, `?technicianId=${OTHER}`, 'admin')).status).toBe(403);
  });

  test('a failure answers 500 and logs a code, never the error text', async () => {
    const err = Object.assign(new Error('select * from customers where name = Pat'), { code: '42P01' });
    scoreboardV2.getScoreboardV2.mockRejectedValue(err);
    const response = await get(techBase);
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toMatch(/customers/);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('42P01'));
    expect(logger.error.mock.calls[0][0]).not.toMatch(/customers/);
  });
});

describe('tech yearly pay statement (same gate, own numbers only)', () => {
  test('gate off answers 404 before any read, and no login is refused first', async () => {
    delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    const response = await get(techBase, '/year-statement?year=2027');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ enabled: false });
    expect((await get(techBase, '/year-statement', null)).status).toBe(401);
    process.env.GATE_TECH_REWARDS_SCOREBOARD = 'true';
    expect((await get(techBase, '/year-statement', null)).status).toBe(401);
    expect((await get(techBase, '/year-statement', 'customer')).status).toBe(403);
    expect(getYearStatement).not.toHaveBeenCalled();
  });

  test('reads the authenticated technician for the year asked, and sets no-store', async () => {
    const response = await get(techBase, '/year-statement?year=2027');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ statement: { technician: { id: OWN, name: 'Sample Alpha' }, year: 2027 } });
    expect(getYearStatement).toHaveBeenCalledWith(OWN, '2027');
    await get(techBase, '/year-statement');
    expect(getYearStatement).toHaveBeenLastCalledWith(OWN, undefined);
    expect(scoreboardV2.getScoreboardV2).not.toHaveBeenCalled();
  });

  test('another technician id or malformed array/object param is 403 before any read', async () => {
    for (const query of [`technicianId=${OTHER}`, `technicianId[]=${OWN}`, `technicianId=${OWN}&technicianId=${OTHER}`, 'technicianId[toString]=x']) {
      expect((await get(techBase, `?${query}`)).status).toBe(403);
      expect((await get(techBase, `/year-statement?${query}`)).status).toBe(403);
    }
    expect(scoreboardV2.getScoreboardV2).not.toHaveBeenCalled();
    expect(getYearStatement).not.toHaveBeenCalled();
  });

  test('maps statement errors cleanly', async () => {
    getYearStatement.mockRejectedValueOnce(new scoreboard.ScoreboardError(400, 'INVALID_YEAR', 'Year must be a four-digit year, 2020 or later.'));
    const bad = await get(techBase, '/year-statement?year=27');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'Year must be a four-digit year, 2020 or later.' });
  });
});

describe('technician allow-list', () => {
  const { technicianMayReach } = jest.requireActual('../middleware/technician-scope');

  test('a technician reaches the three scoreboard reads, and nothing else under the route', () => {
    for (const path of ['', '/availability', '/year-statement']) {
      expect(technicianMayReach('GET', `/api/tech/rewards-scoreboard${path}`)).toBe(true);
      expect(technicianMayReach('POST', `/api/tech/rewards-scoreboard${path}`)).toBe(false);
    }
    for (const path of ['/year-statement/2027', `/${OTHER}`, `/${OTHER}/year-statement`]) {
      expect(technicianMayReach('GET', `/api/tech/rewards-scoreboard${path}`)).toBe(false);
    }
  });

  test('all admin scoreboard routes stay closed to a technician', () => {
    for (const [method, path] of [
      ['GET', ''],
      ['GET', '/waiting-on-you'],
      ['GET', `/${OTHER}`],
      ['GET', `/${OTHER}/year-statement`],
      ['PUT', `/${OTHER}/season-prize-choice`],
      ['PUT', `/${OTHER}/safety-cap`],
      ['PUT', `/${OTHER}/truck-care`],
      ['POST', `/${OTHER}/truck-care/excuse`],
      ['POST', '/truck-photo-checks/check-1/resolve'],
    ]) {
      expect(technicianMayReach(method, `/api/admin/tech-rewards-scoreboard${path}`)).toBe(false);
    }
  });
});

describe('tech availability check', () => {
  test('answers only whether the tab shows, never reads a board, and needs staff login', async () => {
    let response = await get(techBase, '/availability');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ available: true });
    delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    response = await get(techBase, '/availability');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ available: false });
    expect((await get(techBase, '/availability', null)).status).toBe(401);
    expect(scoreboardV2.getScoreboardV2).not.toHaveBeenCalled();
  });
});

describe('admin preview, waiting-on-you, truck-photo resolve, and prize choice (not gated)', () => {
  test('works with the gate off: lists technicians, loads waiting-on-you, opens board with month', async () => {
    delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    const list = await get(adminBase, '', 'admin');
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ technicians: [{ id: OWN, name: 'Sample Alpha' }] });

    const waiting = await get(adminBase, '/waiting-on-you', 'admin');
    expect(waiting.status).toBe(200);
    expect(await waiting.json()).toEqual({ waitingOnYou: { totalCount: 0, truckPhotoChecks: [], topPrizeChoices: [], missingHireDates: [] } });

    const one = await get(adminBase, `/${OTHER}?month=2027-04`, 'admin');
    expect(one.status).toBe(200);
    expect(scoreboardV2.getScoreboardV2).toHaveBeenCalledWith(OTHER, { month: '2027-04', includeAdminNotes: true });
  });

  test('saves busy-season prize choice and resolves flagged truck photo check for owner only', async () => {
    const choice = await req(adminBase, `/${OTHER}/season-prize-choice`, {
      method: 'PUT', role: 'admin', body: { seasonYear: 2027, choice: 'paid_days_off' },
    });
    expect(choice.status).toBe(200);
    expect(setSeasonPrizeChoice).toHaveBeenCalledWith(OTHER, 2027, 'paid_days_off', { id: OWN });

    setSeasonPrizeChoice.mockRejectedValueOnce(new PayrollError(409, 'Already paid'));
    expect((await req(adminBase, `/${OTHER}/season-prize-choice`, {
      method: 'PUT', role: 'admin', body: { seasonYear: 2027, choice: 'paid_days_off' },
    })).status).toBe(409);

    const resolved = await req(adminBase, '/truck-photo-checks/check-1/resolve', {
      method: 'POST', role: 'admin', body: { decision: 'overridden_pass' },
    });
    expect(resolved.status).toBe(200);
    expect(truckPhotoCheck.resolveTruckPhotoReview).toHaveBeenCalledWith('check-1', { decision: 'overridden_pass' }, { actorId: OWN });

    // Technician is refused on all admin routes
    expect((await get(adminBase, '/waiting-on-you', 'technician')).status).toBe(403);
    expect((await req(adminBase, `/${OTHER}/season-prize-choice`, { method: 'PUT', role: 'technician', body: { seasonYear: 2027, choice: 'cash' } })).status).toBe(403);
    expect((await req(adminBase, `/${OTHER}/safety-cap`, { method: 'PUT', role: 'technician', body: { month: '2027-08', reason: 'at_fault_accident' } })).status).toBe(403);
    expect((await req(adminBase, `/${OTHER}/safety-cap`, { method: 'PUT', role: 'admin', body: { month: 'bad-month', reason: 'at_fault_accident' } })).status).toBe(400);
    expect((await req(adminBase, '/truck-photo-checks/check-1/resolve', { method: 'POST', role: 'technician', body: { decision: 'upheld' } })).status).toBe(403);
  });

  test('maps service errors cleanly: 404, 400, 500', async () => {
    scoreboardV2.getScoreboardV2.mockRejectedValueOnce(new scoreboard.ScoreboardError(404, 'NOT_FOUND', 'Technician not found.'));
    expect((await get(adminBase, `/${OTHER}`, 'admin')).status).toBe(404);
    scoreboardV2.getScoreboardV2.mockRejectedValueOnce(new scoreboard.ScoreboardError(400, 'INVALID_MONTH', 'Month must be YYYY-MM.'));
    expect((await get(adminBase, `/${OTHER}?month=bad`, 'admin')).status).toBe(400);
    scoreboardV2.getScoreboardV2.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'XX' }));
    expect((await get(adminBase, `/${OTHER}`, 'admin')).status).toBe(500);
  });
});

describe('challenge and perks', () => {
  const PERK = '00000000-0000-4000-8000-0000000000aa';
  const post = (base, path, options) => req(base, path, { method: 'POST', body: {}, ...options });

  test('a pick and a closed perk always use the caller, whatever the body names', async () => {
    expect((await post(techBase, '/challenge', { body: { key: 'reviews', technicianId: OTHER } })).status).toBe(200);
    expect(game.pickChallenge).toHaveBeenCalledWith(OWN, 'reviews');
    expect((await post(techBase, `/perks/${PERK}/seen`)).status).toBe(200);
    expect(game.markPerkSeen).toHaveBeenCalledWith(OWN, PERK);
  });
  test('gate off refuses both before any write', async () => {
    delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    expect((await post(techBase, '/challenge', { body: { key: 'reviews' } })).status).toBe(404);
    expect((await post(techBase, `/perks/${PERK}/seen`)).status).toBe(404);
    expect(game.pickChallenge).not.toHaveBeenCalled();
    expect(game.markPerkSeen).not.toHaveBeenCalled();
  });
  test('only a full-access admin sends a perk', async () => {
    game.sendPerk.mockResolvedValue({ id: PERK, title: 'Lunch' });
    const body = { title: 'Lunch' };
    expect((await post(adminBase, `/${OTHER}/perks`, { role: 'technician', body })).status).toBe(403);
    expect((await post(adminBase, `/${OTHER}/perks`, { role: 'admin', email: 'someone@example.com', body })).status).toBe(403);
    expect(game.sendPerk).not.toHaveBeenCalled();
    expect((await post(adminBase, `/${OTHER}/perks`, { role: 'admin', body })).status).toBe(200);
    expect(game.sendPerk).toHaveBeenCalledWith(OTHER, 'Lunch', { actorId: OWN });
  });
});

describe('sales ladder start', () => {
  const put = (options) => req(adminBase, '/ladder-start', { method: 'PUT', role: 'admin', body: { startsOn: '2027-01-11' }, ...options });

  it('reads for any admin and saves only for the owner account, as the signed-in admin', async () => {
    ladderStart.getLadderStart.mockResolvedValue({ startsOn: null });
    ladderStart.saveLadderStart.mockResolvedValue({ startsOn: '2027-01-11' });
    expect((await get(adminBase, '/ladder-start')).status).toBe(403);
    expect(await (await get(adminBase, '/ladder-start', 'admin')).json()).toEqual({ startsOn: null });
    expect((await put({ role: 'technician' })).status).toBe(403);
    expect((await put({ email: 'office@example.com' })).status).toBe(403);
    expect(ladderStart.saveLadderStart).not.toHaveBeenCalled();
    expect(await (await put()).json()).toEqual({ startsOn: '2027-01-11' });
    expect(ladderStart.saveLadderStart).toHaveBeenCalledWith({ startsOn: '2027-01-11' }, { actorId: OWN });
  });
});

describe('sales check', () => {
  const path = `/sales-check/${OTHER}`;
  const post = (options) => req(adminBase, path, { method: 'POST', role: 'admin', body: { kind: 'check' }, ...options });

  it('lists for any admin, never a technician', async () => {
    salesCheck.listSales.mockResolvedValue({ asOf: '2027-01-20', dueCount: 0, items: [] });
    expect((await get(adminBase, '/sales-check')).status).toBe(403);
    const res = await get(adminBase, '/sales-check', 'admin');
    expect([res.status, res.headers.get('cache-control'), await res.json()]).toEqual([200, 'no-store', { asOf: '2027-01-20', dueCount: 0, items: [] }]);
  });

  it('checks only for the owner account, as the signed-in admin, and saves only when asked', async () => {
    salesCheck.checkSale.mockReset().mockResolvedValue({ rateBps: 500 });
    expect((await post({ role: 'technician' })).status).toBe(403);
    expect((await post({ email: 'office@example.com' })).status).toBe(403);
    expect(salesCheck.checkSale).not.toHaveBeenCalled();
    expect((await post({ body: { apply: 'true', actorId: OTHER } })).status).toBe(200);
    expect(salesCheck.checkSale).toHaveBeenLastCalledWith(OTHER, expect.anything(), { actorId: OWN, apply: false });
    await post({ body: { apply: true } });
    expect(salesCheck.checkSale).toHaveBeenLastCalledWith(OTHER, { apply: true }, { actorId: OWN, apply: true });
  });

  it('passes a refusal on and hides anything else', async () => {
    salesCheck.checkSale.mockRejectedValueOnce(Object.assign(new Error('The rate changed. Review it again.'), { statusCode: 409 }));
    const refused = await post();
    expect([refused.status, await refused.json()]).toEqual([409, { error: 'The rate changed. Review it again.' }]);
    salesCheck.checkSale.mockRejectedValueOnce(Object.assign(new Error('secret column detail'), { code: '23514' }));
    const broken = await post();
    expect([broken.status, await broken.json()]).toEqual([500, { error: 'Could not save the sale check.' }]);
  });
});
