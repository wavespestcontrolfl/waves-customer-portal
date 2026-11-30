// Real PostgreSQL transactions (rolled back): Tech Scorecard v2 PR 8 scoreboard service + admin routes:
//   - GET /api/tech/rewards-scoreboard & GET /api/admin/tech-rewards-scoreboard/:technicianId
//   - GET /api/admin/tech-rewards-scoreboard/waiting-on-you (real truck photo queue using technicians.name!)
//   - POST /api/admin/tech-rewards-scoreboard/truck-photo-checks/:checkId/resolve
//   - PUT /api/admin/tech-rewards-scoreboard/:technicianId/season-prize-choice
// All names and amounts are synthetic. DATABASE_URL-gated like the other *-postgres suites.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/photos', () => ({ getViewUrl: jest.fn(async (key) => `https://signed.example/${key}`) }));
jest.mock('../services/admin-alert-compose', () => ({
  ...jest.requireActual('../services/admin-alert-compose'),
  raiseAdminAlert: jest.fn(async () => null),
}));
jest.mock('../services/admin-alert-episodes', () => ({
  closeAdminAlertKeys: jest.fn(async () => null),
}));
jest.mock('../services/tech-scorecard-v2-monthly', () => ({
  ...jest.requireActual('../services/tech-scorecard-v2-monthly'),
  readMonthlyScorecard: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const role = req.headers['x-test-role'];
    if (!role) return res.status(401).json({ error: 'Unauthorized' });
    req.technicianId = req.headers['x-test-actor'] || null;
    req.techRole = role;
    req.technician = { role, email: req.headers['x-test-email'] ?? 'contact@wavespestcontrol.com' };
    return next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (req, res, next) => (['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'Forbidden' })),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const v2Calc = require('../services/tech-scorecard-v2-calc');
const v2Monthly = require('../services/tech-scorecard-v2-monthly');
const reviewIncentives = require('../services/review-incentives');
const scoreboardV2 = require('../services/tech-scorecard-v2-scoreboard');
const adminRouter = require('../routes/admin-tech-rewards-scoreboard');
const techRouter = require('../routes/tech-rewards-scoreboard');

jest.setTimeout(60000);

function monthlyPayload(ym, score, { safetyCapped = false } = {}) {
  const effectiveParts = {
    callbacks: { status: 'scored', score },
    arrival: { status: 'scored', score },
    productUse: { status: 'owner_missing', score: 100 },
    truck: { status: 'scored', score },
    closeout: { status: 'scored', score },
    reviews: { status: 'scored', score },
  };
  return {
    month: ym,
    window: v2Calc.monthWindow(ym),
    complete: true,
    score: safetyCapped ? Math.min(79, score) : score,
    uncappedScore: score,
    tier: v2Calc.monthlyTier(safetyCapped ? Math.min(79, score) : score),
    safetyCapped,
    effectiveParts,
    details: {
      callbacks: { callbacks: 1, completedVisits: 60 },
      arrival: { workedDays: 20, firstStopOnTimeDays: 19, onTimeStops: 58, measuredStops: 60 },
      productUse: { status: 'owner_missing' },
      truck: { totalChecks: 4, passedChecks: 4, failedChecks: 0 },
      closeout: { onTime: 59, owed: 60 },
      reviews: { reviewCount: 4 },
    },
  };
}

postgres('Tech Scorecard v2 Scoreboard & Admin Waiting-on-you (PostgreSQL)', () => {
  let database;
  let trx;
  let server;
  let baseUrl;
  const ADMIN_ID = randomUUID();
  const OLD_GATE = process.env.GATE_TECH_REWARDS_SCOREBOARD;

  const api = async (method, path, { role = 'admin', actor = ADMIN_ID, body } = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(role ? { 'x-test-role': role } : {}),
        ...(actor ? { 'x-test-actor': actor } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    const app = express();
    app.use(express.json());
    app.use('/api/tech/rewards-scoreboard', techRouter);
    app.use('/api/admin/tech-rewards-scoreboard', adminRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.GATE_TECH_REWARDS_SCOREBOARD = 'true';
    trx = await database.transaction();
    mockConnection = trx;
    await trx('technicians').insert({
      id: ADMIN_ID, name: 'Sample Owner', role: 'admin', employment_type: '1099', employment_status: 'active', active: true,
    });
    v2Monthly.readMonthlyScorecard.mockImplementation(async (_id, ym) => monthlyPayload(ym, 92));
  });

  afterEach(async () => {
    await trx.rollback();
    if (OLD_GATE === undefined) delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    else process.env.GATE_TECH_REWARDS_SCOREBOARD = OLD_GATE;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  it('builds a full Scoreboard v2 snapshot (3rd Gold streak $300, $20 review step, 5/6 busy season, flat stay bonus, zero PII)', async () => {
    const techId = randomUUID();
    await trx('technicians').insert({
      id: techId, name: 'Sample FieldTech', role: 'technician', employment_type: 'w2', employment_status: 'active',
      active: true, field_dispatchable: true, hire_date: '2026-08-15',
    });

    // Configure $15 -> $20 step at 8+ reviews, cap 15/mo
    await reviewIncentives.savePolicy({
      enabled: true, amountCents: 1500, minRating: 5, monthlyCapCount: 15, stepThresholdCount: 8, stepAmountCents: 2000,
    }, trx);

    // 8 confirmed Google reviews in 2027-07 -> step reached -> 8 x $20 = $160
    for (let i = 1; i <= 8; i += 1) {
      await trx('review_incentive_payouts').insert({
        technician_id: techId,
        source: 'google_review',
        status: 'earned',
        amount_cents: 1500,
        earned_at: `2027-07-${String(i + 1).padStart(2, '0')}T16:00:00Z`,
        notes: 'Customer Jane Private 123 Secret Ln',
      });
    }

    // 2027-03..2027-07 all Gold (5 Gold months -> qualified for busy-season top prize!)
    const board = await scoreboardV2.getScoreboardV2(techId, {
      month: '2027-07',
      now: new Date('2027-07-20T16:00:00Z'),
    });

    expect(board.version).toBe(2);
    expect(board.month).toBe('2027-07');
    expect(board.monthly).toMatchObject({ complete: true, score: 92, tier: 'gold', safetyCapped: false });
    expect(board.monthly.parts).toHaveLength(6);
    expect(board.monthly.parts.map((p) => p.key)).not.toContain('ownerRating');
    expect(board.streak).toMatchObject({ consecutiveGoldPrior: 5, currentGoldStreak: 6, streakBonusUnlocked: true });
    expect(board.reviews).toMatchObject({ count: 8, countedCount: 8, earnedCents: 16000, stepReached: true });
    expect(board.reviews.latestReview).toMatchObject({ earnedDate: '2027-07-09', amountCents: 2000 });
    // $300 3rd+ straight Gold + $160 reviews = $460
    expect(board.moneyThisMonth).toMatchObject({
      monthlyBonusCents: 30000, monthlyBonusPaid: false, reviewBonusCents: 16000, totalCents: 46000,
    });
    expect(board.busySeason).toMatchObject({
      year: 2027, goldMonths: 5, qualified: true, choice: 'cash', prizeCents: 50000, altPaidDaysOff: 2,
    });
    expect(board.stayBonus).toMatchObject({ years: 1, amountCents: 150000, dueDate: '2027-08-15', status: 'upcoming' });
    // Zero customer PII leaks from review notes
    expect(JSON.stringify(board)).not.toMatch(/Jane Private|123 Secret/i);
  });

  it('loads real Waiting-on-you queue (truck photo check joined to technicians.name, prize choices, missing hire date) and resolves actions via admin routes', async () => {
    const techId = randomUUID();
    const noHireId = randomUUID();
    const vehicleId = randomUUID();
    await trx('technicians').insert([
      {
        id: techId, name: 'Jordan Field', role: 'technician', employment_type: 'w2', employment_status: 'active',
        active: true, field_dispatchable: true, hire_date: '2026-01-10',
      },
      {
        id: noHireId, name: 'Sam MissingHire', role: 'technician', employment_type: 'w2', employment_status: 'active',
        active: true, field_dispatchable: true, hire_date: null,
      },
    ]);
    await trx('equipment').insert({
      id: vehicleId, name: 'Truck 2', category: 'vehicle', asset_tag: 'WPC-02', status: 'active',
    });
    const [check] = await trx('tech_truck_photo_checks').insert({
      technician_id: techId,
      vehicle_id: vehicleId,
      payday_date: '2027-08-13',
      truck_result: 'fail',
      effective_result: 'fail',
      reused_detected: true,
      disagreed_slots: JSON.stringify(['cab']),
      disagree_note: 'Cleaned right before shift',
      disagreed_at: new Date('2027-08-13T18:00:00Z'),
      photos_json: JSON.stringify([
        { label: 'cab', result: 'fail', reason: 'Clutter', reused_from_previous: true, s3_key: 'truck/cab.jpg' },
      ]),
      model_name: 'gemini-4-carbon',
      prompt_version: 'v1',
    }).returning('id');
    const checkId = check.id || check;

    // 1. Waiting-on-you service works against real Postgres (proving technicians.name join works!)
    const waiting = await scoreboardV2.getWaitingOnYou({ now: new Date('2027-08-20T16:00:00Z') });
    expect(waiting.truckPhotoChecks).toHaveLength(1);
    expect(waiting.truckPhotoChecks[0]).toMatchObject({
      id: checkId,
      technicianId: techId,
      technicianName: 'Jordan Field',
      vehicleLabel: 'Truck 2 WPC-02',
      reusedDetected: true,
      disagreedSlots: ['cab'],
    });
    expect(waiting.topPrizeChoices.some((item) => item.technicianId === techId && item.choice === 'cash')).toBe(true);
    expect(waiting.missingHireDates.some((item) => item.technicianId === noHireId && item.reason === 'missing')).toBe(true);

    // 2. Admin resolves flagged truck photo check via route -> disappears from waiting queue
    const resolved = await api('POST', `/api/admin/tech-rewards-scoreboard/truck-photo-checks/${checkId}/resolve`, {
      body: { decision: 'overridden_pass', note: 'Verified clean in person' },
    });
    expect([resolved.status, resolved.body.check?.effectiveResult]).toEqual([200, 'pass']);
    const afterResolve = await scoreboardV2.getWaitingOnYou({ now: new Date('2027-08-20T16:00:00Z') });
    expect(afterResolve.truckPhotoChecks).toHaveLength(0);

    // 3. Admin updates busy-season top prize choice to paid_days_off via route -> persists and reflects in scoreboard
    const saved = await api('PUT', `/api/admin/tech-rewards-scoreboard/${techId}/season-prize-choice`, {
      body: { seasonYear: 2027, choice: 'paid_days_off' },
    });
    expect([saved.status, saved.body.choice]).toEqual([200, { technicianId: techId, seasonYear: 2027, choice: 'paid_days_off' }]);
    const board = await scoreboardV2.getScoreboardV2(techId, { month: '2027-08', now: new Date('2027-08-20T16:00:00Z') });
    expect(board.busySeason.choice).toBe('paid_days_off');

    // 4. Tech route serves own board and blocks another tech's id
    const ownResp = await api('GET', '/api/tech/rewards-scoreboard', { role: 'technician', actor: techId });
    expect(ownResp.status).toBe(200);
    expect(ownResp.body.scoreboard.technician.id).toBe(techId);
    const otherResp = await api('GET', `/api/tech/rewards-scoreboard?technicianId=${noHireId}`, { role: 'technician', actor: techId });
    expect(otherResp.status).toBe(403);
  });
});
