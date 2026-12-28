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
const { etDateString } = require('../utils/datetime-et');
const v2Calc = require('../services/tech-scorecard-v2-calc');
const v2Monthly = require('../services/tech-scorecard-v2-monthly');
const reviewIncentives = require('../services/review-incentives');
const { readSignedPlanEligibility, SIGNED_PLAN_SETTING_KEY } = require('../services/tech-rewards-plan');
const scoreboardV2 = require('../services/tech-scorecard-v2-scoreboard');
const adminRouter = require('../routes/admin-tech-rewards-scoreboard');
const techRouter = require('../routes/tech-rewards-scoreboard');
const { readTechPushState } = require('../services/tech-scoreboard-v3-notifications');
const { ACTIVE_WRITE_GENERATION } = require('../constants/staff-time');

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
    weights: v2Calc.MONTHLY_DEFAULT_WEIGHTS,
    details: {
      callbacks: { callbacks: 1, completedVisits: 60 },
      arrival: { workedDays: 20, firstStopOnTimeDays: 19, onTimeStops: 58, measuredStops: 60 },
      productUse: { status: 'owner_missing' },
      truck: { done: 5, due: 6, tasks: [] },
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

  async function signPlan(techId, changes = {}) {
    const templateId = randomUUID();
    const versionId = randomUUID();
    const statement = 'I acknowledge this rewards plan.';
    await trx('document_templates').insert({
      id: templateId, template_key: templateId, name: 'Test rewards', status: 'active', audience: 'staff',
      staff_kind: 'policy', staff_access: 'staff', requires_signature: true,
    });
    const version = {
      template_id: templateId, version_number: 1, title: 'Rewards', body: 'Test policy', approved_by: ADMIN_ID,
      content_snapshot: JSON.stringify({ acknowledgment_statement: statement }), content_hash: 'a'.repeat(64),
      published_at: '2026-12-01T13:00Z', effective_at: '2026-12-01T14:00Z',
    };
    await trx('document_template_versions').insert({ ...version, id: versionId });
    await trx('staff_document_acknowledgments').insert({
      technician_id: techId, version_id: versionId, content_hash: version.content_hash,
      signed_name: 'Test signature', statement, acknowledged_at: '2026-12-02T15:00Z', ...changes,
    });
    const value = JSON.stringify({ versionId });
    await trx('system_settings').insert({ key: SIGNED_PLAN_SETTING_KEY, value }).onConflict('key').merge({ value });
    return version;
  }

  it('withholds unpaid estimates and prize choices until this technician signs the designated, current issue', async () => {
    const techId = randomUUID();
    const now = new Date('2027-08-20T16:00:00Z');
    await trx('technicians').insert({
      id: techId, name: 'Test technician', role: 'technician', employment_type: 'w2', employment_status: 'active',
      active: true, field_dispatchable: true, hire_date: '2026-08-15',
    });
    const read = () => readSignedPlanEligibility(trx, techId, { now });
    await signPlan(ADMIN_ID);
    const board = await scoreboardV2.getScoreboardV2(techId, { now });
    expect(board.moneyThisMonth).toMatchObject({
      monthlyBonusEligible: false, planPending: true, monthlyBonusCents: 0, monthlyBonusPayDate: null,
    });
    expect(board.streak).toMatchObject({ currentGoldStreak: 8, streakBonusUnlocked: false });
    expect(board.busySeason).toMatchObject({ goldMonths: 6, eligible: false, qualified: false, planPending: true, prizeCents: 0, payDate: null });
    expect((await scoreboardV2.getWaitingOnYou({ now })).topPrizeChoices).toEqual([]);
    for (const bad of [{ signed_name: '  ' }, { content_hash: 'b'.repeat(64) },
      { acknowledged_at: '2027-08-20T16:01Z' }, { acknowledged_at: '2026-11-01T12:00Z' }]) {
      await signPlan(techId, bad);
      expect((await read()).coversMonth('2027-08')).toBe(false);
    }
    const version = await signPlan(techId, { acknowledged_at: '2027-07-02T15:00Z' });
    expect((await read()).coversMonth('2027-06')).toBe(false);
    expect((await read()).coversMonth('2027-07')).toBe(true);
    const late = await scoreboardV2.getScoreboardV2(techId, { now });
    expect(late.moneyThisMonth.monthlyBonusCents).toBe(20000);
    expect(late.streak.streakBonusUnlocked).toBe(false);
    expect(late.busySeason.qualified).toBe(false);
    expect(JSON.stringify(late)).not.toMatch(/Test signature|acknowledgment_statement|versionId/);
    await trx('document_template_versions').insert({ ...version, version_number: 2, effective_at: '2027-08-01T15:00Z' });
    expect((await read()).coversMonth('2027-08')).toBe(false);
    await trx('system_settings').where({ key: SIGNED_PLAN_SETTING_KEY }).update({ value: JSON.stringify({ versionId: 'wrong' }) });
    expect((await read()).coversMonth('2027-08')).toBe(false);
  });

  it('builds a full Scoreboard v2 snapshot (3rd Gold streak $300, $20 review step, 5/6 busy season, flat stay bonus, zero PII)', async () => {
    const techId = randomUUID();
    await trx('technicians').insert({
      id: techId, name: 'Sample FieldTech', role: 'technician', employment_type: 'w2', employment_status: 'active',
      active: true, field_dispatchable: true, hire_date: '2026-08-15',
    });

    await signPlan(techId);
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
    expect(board.streak).toMatchObject({ consecutiveGoldPrior: 6, currentGoldStreak: 7, streakBonusUnlocked: true });
    expect(board.streak.chips).toHaveLength(6);
    expect(board.reviews).toMatchObject({ count: 8, countedCount: 8, earnedCents: 16000, stepReached: true });
    expect(board.reviews.latestReview).toMatchObject({ earnedDate: '2027-07-09', amountCents: 2000 });
    expect(board.reviews.lines).toHaveLength(8);
    expect(board.reviews.lines.reduce((total, line) => total + line.amountCents, 0)).toBe(board.reviews.earnedCents);
    // $300 3rd+ straight Gold + $160 reviews = $460
    expect(board.moneyThisMonth).toMatchObject({
      monthlyBonusEligible: true, monthlyBonusCents: 30000, monthlyBonusPaid: false, reviewBonusCents: 16000, totalCents: 46000,
    });
    expect(board.busySeason).toMatchObject({
      year: 2027, goldMonths: 5, qualified: true, choice: 'cash', prizeCents: 50000, altPaidDaysOff: 0,
    });
    expect(board.stayBonus).toMatchObject({ reason: 'retired', settledYears: [] });
    // Zero customer PII leaks from review notes
    expect(JSON.stringify(board)).not.toMatch(/Jane Private|123 Secret/i);

    // Mark all 8 reviews as paid (4 paid at $15 + $5 catch-up paid, 4 paid at $20) -> monthly earnings total stays $160!
    const payoutIds = (await trx('review_incentive_payouts').where({ technician_id: techId }).orderBy('earned_at', 'asc').select('id')).map((r) => r.id);
    await trx('review_incentive_payouts').whereIn('id', payoutIds).update({ status: 'paid' });
    const [runRow] = await trx('payroll_runs').insert({ week_start: '2027-07-05', pay_date: '2027-07-16', status: 'finalized' }).returning('id');
    const [chkRow] = await trx('payroll_checks').insert({
      run_id: runRow.id || runRow, technician_id: techId, employee_name: 'Sample FieldTech', week_start: '2027-07-05', pay_date: '2027-07-16',
      hourly_rate: 22, regular_minutes: 2400, overtime_minutes: 0, gross_cents: 88000, regular_pay_cents: 88000, overtime_pay_cents: 0,
      overtime_premium_cents: 0, federal_income_tax_cents: 0, social_security_cents: 0, medicare_cents: 0, additional_medicare_cents: 0,
      net_cents: 0, employer_social_security_cents: 0, employer_medicare_cents: 0, futa_cents: 0, fl_reemployment_cents: 0,
      ytd_gross_before_cents: 0, calc_snapshot: '{}', pay_method: 'check', status: 'finalized',
    }).returning('id');
    const checkId = chkRow.id || chkRow;
    for (let i = 0; i < payoutIds.length; i += 1) {
      await trx('payroll_pay_lines').insert({
        technician_id: techId, kind: 'review_bonus', status: 'paid', check_id: checkId,
        amount_cents: i < 4 ? 1500 : 2000, earned_week_start: '2027-07-05',
        source_type: 'review_incentive_payout', source_id: payoutIds[i],
      });
      if (i < 4) {
        await trx('payroll_pay_lines').insert({
          technician_id: techId, kind: 'review_bonus', status: 'paid', check_id: checkId,
          amount_cents: 500, earned_week_start: '2027-07-05',
          source_type: 'review_incentive_step_catchup', source_id: `${payoutIds[i]}:1500:2000`,
        });
      }
    }
    const afterPaid = await scoreboardV2.getScoreboardV2(techId, {
      month: '2027-07', now: new Date('2027-07-20T16:00:00Z'),
    });
    expect(afterPaid.reviews).toMatchObject({ count: 8, paidCount: 8, earnedCents: 16000, stepReached: true });
    expect(afterPaid.moneyThisMonth).toMatchObject({ monthlyBonusCents: 30000, reviewBonusCents: 16000, totalCents: 46000 });

    // Historical payouts remain visible even when the current plan is no longer designated.
    const { SOURCE_TYPE, sourceIdOf } = require('../services/tech-rewards-pay-lines');
    await trx('system_settings').where({ key: SIGNED_PLAN_SETTING_KEY }).update({ value: '{}' });
    for (const [kind, period, amount] of [['monthly_score_bonus', '2027-07', 20000], ['season_top_prize', '2027', 50000]]) {
      await trx('payroll_pay_lines').insert({
        technician_id: techId, kind, status: 'paid', check_id: checkId, amount_cents: amount,
        earned_week_start: '2027-07-05', source_type: SOURCE_TYPE, source_id: sourceIdOf(kind, techId, period),
      });
    }
    const history = await scoreboardV2.getScoreboardV2(techId, { month: '2027-07', now: new Date('2027-10-01T14:00Z') });
    expect(history.moneyThisMonth).toMatchObject({ monthlyBonusPaid: true, planPending: false, monthlyBonusCents: 20000 });
    expect(history.busySeason).toMatchObject({ paidCents: 50000, planPending: false });

    // Pre-2027 month (before FIRST_MONTHLY_BONUS_MONTH = '2027-01' and FIRST_SEASON_YEAR = 2027)
    // never estimates a monthly bonus or 2026 busy-season top prize
    const pre2027 = await scoreboardV2.getScoreboardV2(techId, {
      month: '2026-11', now: new Date('2026-11-29T16:00:00Z'),
    });
    expect(pre2027.monthly).toMatchObject({ complete: true, score: 92, tier: 'gold' });
    expect(pre2027.moneyThisMonth).toMatchObject({
      monthlyBonusEligible: false, monthlyBonusCents: 0, monthlyBonusPaid: false, monthlyBonusPayDate: null,
    });
    expect(pre2027.busySeason).toMatchObject({
      year: 2026, eligible: false, qualified: false, prizeCents: 0, altPaidDaysOff: 0, payDate: null, choice: null,
    });

    // Unpaid review whose Google review disappeared (missing_since) or dropped below minRating is excluded (7 valid -> $105, NOT 8 -> $160)
    const tech2 = randomUUID();
    await trx('technicians').insert({
      id: tech2, name: 'Sample ReviewFilter', role: 'technician', employment_type: 'w2', employment_status: 'active',
      active: true, field_dispatchable: true, hire_date: '2026-01-10',
    });
    const [missingReview] = await trx('google_reviews').insert({
      location_id: 'loc-test', star_rating: 5, missing_since: new Date('2027-06-20T12:00:00Z'),
    }).returning('id');
    const [lowReview] = await trx('google_reviews').insert({
      location_id: 'loc-test', star_rating: 3,
    }).returning('id');
    for (let i = 1; i <= 7; i += 1) {
      await trx('review_incentive_payouts').insert({
        technician_id: tech2, source: 'google_review', status: 'earned', amount_cents: 1500,
        earned_at: `2027-06-0${i}T16:00:00Z`,
      });
    }
    await trx('review_incentive_payouts').insert([
      {
        technician_id: tech2, source: 'google_review', status: 'earned', amount_cents: 1500,
        earned_at: '2027-06-15T16:00:00Z', google_review_id: missingReview.id || missingReview,
      },
      {
        technician_id: tech2, source: 'google_review', status: 'earned', amount_cents: 1500,
        earned_at: '2027-06-16T16:00:00Z', google_review_id: lowReview.id || lowReview,
      },
    ]);
    const filtered = await scoreboardV2.getScoreboardV2(tech2, {
      month: '2027-06', now: new Date('2027-06-25T16:00:00Z'),
    });
    expect(filtered.reviews).toMatchObject({ count: 7, countedCount: 7, earnedCents: 10500, stepReached: false });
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
    await signPlan(techId);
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
    expect(waiting.topPrizeChoices).toEqual([]);
    expect(waiting.missingHireDates.some((item) => item.technicianId === noHireId && item.reason === 'missing')).toBe(true);

    // 2. Admin resolves flagged truck photo check via route -> disappears from waiting queue
    const resolved = await api('POST', `/api/admin/tech-rewards-scoreboard/truck-photo-checks/${checkId}/resolve`, {
      body: { decision: 'overridden_pass', note: 'Verified clean in person' },
    });
    expect([resolved.status, resolved.body.check?.effectiveResult]).toEqual([200, 'pass']);
    const afterResolve = await scoreboardV2.getWaitingOnYou({ now: new Date('2027-08-20T16:00:00Z') });
    expect(afterResolve.truckPhotoChecks).toHaveLength(0);

    // 3. Retired paid_days_off choice is rejected with 400; cash stays valid
    const rejected = await api('PUT', `/api/admin/tech-rewards-scoreboard/${techId}/season-prize-choice`, {
      body: { seasonYear: 2027, choice: 'paid_days_off' },
    });
    expect(rejected.status).toBe(400);
    const saved = await api('PUT', `/api/admin/tech-rewards-scoreboard/${techId}/season-prize-choice`, {
      body: { seasonYear: 2027, choice: 'cash' },
    });
    expect([saved.status, saved.body.choice]).toEqual([200, { technicianId: techId, seasonYear: 2027, choice: 'cash' }]);
    const board = await scoreboardV2.getScoreboardV2(techId, { month: '2027-08', now: new Date('2027-08-20T16:00:00Z') });
    expect(board.busySeason.choice).toBe('cash');

    // 4. Tech route serves own board and blocks another tech's id
    const ownResp = await api('GET', '/api/tech/rewards-scoreboard', { role: 'technician', actor: techId });
    expect(ownResp.status).toBe(200);
    expect(ownResp.body.scoreboard.technician.id).toBe(techId);
    const otherResp = await api('GET', `/api/tech/rewards-scoreboard?technicianId=${noHireId}`, { role: 'technician', actor: techId });
    expect(otherResp.status).toBe(403);

    // 5. Owner sets & clears monthly 79-point safety cap via real Postgres table and route; tech view omits owner note
    const capMonth = etDateString(new Date()).slice(0, 7);
    const setCap = await api('PUT', `/api/admin/tech-rewards-scoreboard/${techId}/safety-cap`, {
      body: { month: capMonth, reason: 'wrong_product_application', note: 'Private owner HR note' },
    });
    expect(setCap.status).toBe(200);
    expect(setCap.body).toMatchObject({ active: true, safetyCap: { reason: 'wrong_product_application', note: 'Private owner HR note' } });
    const activeCap = await v2Monthly.readActiveSafetyCap(techId, capMonth, trx);
    expect(activeCap).toMatchObject({ reason: 'wrong_product_application', note: 'Private owner HR note' });
    v2Monthly.readMonthlyScorecard.mockResolvedValueOnce({ ...monthlyPayload(capMonth, 95, { safetyCapped: true }), safetyCap: activeCap });
    const techCapped = await api('GET', `/api/tech/rewards-scoreboard?month=${capMonth}`, { role: 'technician', actor: techId });
    expect(techCapped.status).toBe(200);
    expect(techCapped.body.scoreboard.monthly.safetyCap).toMatchObject({ reason: 'wrong_product_application' });
    expect(techCapped.body.scoreboard.monthly.safetyCap).not.toHaveProperty('note');

    const clearCap = await api('PUT', `/api/admin/tech-rewards-scoreboard/${techId}/safety-cap`, {
      body: { month: capMonth, clear: true },
    });
    expect(clearCap.status).toBe(200);
    expect(clearCap.body).toEqual({ active: false, safetyCap: null });
    expect(await v2Monthly.readActiveSafetyCap(techId, capMonth, trx)).toBeNull();
  });

  it('populates leanV3 dailyRings (clock-out pause + cancel exemption), price-private weeklyPace, salesLadder, and PII-free fridayPay', async () => {
    const techId = randomUUID();
    const custId = randomUUID();
    const estId = randomUUID();
    await trx('technicians').insert({
      id: techId, name: 'Lean V3 Tech', role: 'technician', employment_type: 'w2', employment_status: 'active',
      active: true, field_dispatchable: true, hire_date: '2026-01-10',
    });
    await trx('customers').insert({
      id: custId, first_name: 'SecretCust', last_name: 'PrivateLast', email: 'secret@example.com', phone: '+19415550199',
      address_line1: '999 Private Blvd', city: 'Sarasota', state: 'FL', zip: '34231', active: true,
    });
    await trx('scheduled_services').insert([
      {
        customer_id: custId, technician_id: techId, service_type: 'General Pest Control', scheduled_date: '2027-07-16',
        status: 'completed', completed_at: new Date('2027-07-16T18:00:00Z'), updated_at: new Date('2027-07-16T18:00:00Z'),
      },
      {
        customer_id: custId, technician_id: techId, service_type: 'General Pest Control', scheduled_date: '2027-07-16',
        status: 'cancelled', updated_at: new Date('2027-07-16T15:00:00Z'),
      },
    ]);
    await trx('time_entries').insert({
      technician_id: techId, entry_type: 'shift', status: 'completed',
      clock_in: new Date('2027-07-16T12:00:00Z'), clock_out: new Date('2027-07-16T20:00:00Z'), duration_minutes: 480,
    });
    await trx('estimates').insert({
      id: estId, customer_id: custId, sold_by_technician_id: techId, sold_by_source: 'office', status: 'accepted',
      accepted_at: new Date('2027-07-01T15:00:00Z'),
    });
    const [saleRow] = await trx('commission_sales').insert({
      estimate_id: estId, technician_id: techId, customer_id: custId, accepted_on: '2027-07-01', window_end: '2028-06-30', rate_bps: 1000,
    }).returning('id');
    const saleId = saleRow.id || saleRow;
    await trx('commission_plan_events').insert({
      technician_id: techId, estimate_id: estId, sale_id: saleId, service_category: 'pest', is_recurring: true,
      is_annual_prepay: false, accepted_on: '2027-07-01', locked_rate_bps: 1300,
    });
    await trx('commission_entries').insert({
      sale_id: saleId, payment_id: randomUUID(), technician_id: techId, payment_on: '2027-07-14',
      counted_cents: 15000, commission_cents: 1500, refund_counted_cents: 0,
      invoice_id: randomUUID(), share_own_cents: 15000, share_all_cents: 15000, pre_tax_cents: 15000, tax_cents: 0,
    });

    const [entry] = await trx('commission_entries').where({ sale_id: saleId }).select('id');
    const otherId = randomUUID();
    await trx('technicians').insert({ id: otherId, name: 'Other Tech', role: 'technician', employment_type: 'w2', employment_status: 'active', active: true, field_dispatchable: true, hire_date: '2026-01-10' });
    const payLine = { technician_id: techId, kind: 'commission', status: 'open', earned_week_start: '2027-07-05' };
    await trx('payroll_pay_lines').insert([
      { ...payLine, amount_cents: 1500, earned_week_start: '2027-07-12', covers_from: '2027-06-28', covers_to: '2027-07-14', source_type: 'commission_payment', source_id: `${entry.id}:1` },
      // Added by hand, so there is no sale behind it.
      { ...payLine, amount_cents: 2500 },
      { ...payLine, amount_cents: 700, technician_id: otherId },
    ].map((row) => ({ covers_from: null, covers_to: null, source_type: null, source_id: null, ...row })));

    const board = await scoreboardV2.getScoreboardV2(techId, { month: '2027-07', now: new Date('2027-07-16T21:00:00Z') });
    expect(board.leanV3.dailyRings).toMatchObject({
      clockStatus: 'paused_clocked_out',
      pausedAtClockOut: true,
      route: { done: 1, target: 1, pct: 100, cancelledExemptCount: 1 },
    });
    expect(board.leanV3.salesLadder).toMatchObject({ activePlans90d: 1, effectivePlans90d: 1, tier: 'starter', effectiveRateBps: 500, qualityGateMet: true });
    // What the plan was sold for is the owner's; the technician gets the commission, with their customer's name.
    expect(board.leanV3.fridayPay).not.toHaveProperty('ownSoldPlanLines');
    // Uses actual payroll rate_bps (1000 = 10%), NOT shadow locked_rate_bps (1300)
    expect(board.commission).toMatchObject({ yearToDateCents: 4000, paidCents: 0, unpaidCents: 4000 });
    expect(board.commission.lines).toEqual([
      expect.objectContaining({ cents: 1500, customerName: 'SecretCust PrivateLast', planLabel: 'Pest plan', half: null, rateBps: 1000, date: '2027-07-14', status: 'open' }),
      expect.objectContaining({ cents: 2500, customerName: null, planLabel: null, rateBps: null, date: null, weekStart: '2027-07-05', status: 'open' }),
    ]);
    const other = await scoreboardV2.getScoreboardV2(otherId, { month: '2027-07', now: new Date('2027-07-16T21:00:00Z') });
    expect(other.commission.lines.map((line) => line.cents)).toEqual([700]);
    expect(JSON.stringify(other)).not.toMatch(/SecretCust|PrivateLast/);
    expect(board.leanV3.fieldPaused).toBe(false);
    expect(board.leanV3.dailyRings.perfectDay).toBe(false);
    expect(JSON.stringify(board)).not.toMatch(/countedCents|refundCountedCents|offsetSettledCents/);
    const admin = await scoreboardV2.getScoreboardV2(techId, { now: new Date('2027-07-16T21:00:00Z'), includeAdminNotes: true });
    expect(admin.leanV3.fridayPay.ownSoldPlanLines[0]).toMatchObject({ countedCents: 15000, commissionCents: 1500 });
    await trx('scheduled_services').insert({ technician_id: techId, customer_id: custId,
      service_type: 'Synthetic trip', scheduled_date: '2027-07-15', status: 'en_route', en_route_at: new Date('2027-07-16T20:30:00Z') });
    const past = await scoreboardV2.getScoreboardV2(techId, { month: '2027-06', now: new Date('2027-07-16T21:00:00Z') });
    expect(past.leanV3).toMatchObject({ fieldPaused: true, dailyRings: null });
    // Zero customer PII or route-revenue dollars leak into weeklyPace / board
    expect(JSON.stringify(board.leanV3.weeklyPace)).not.toMatch(/creditedCents|barCents|shareCents/i);
    // The name on their own commission line is the only customer detail anywhere on the board.
    expect(JSON.stringify({ ...board, commission: null })).not.toMatch(/SecretCust|PrivateLast/i);
    expect(JSON.stringify(board)).not.toMatch(/999 Private Blvd|secret@example/i);
  });

  it('pauses the board and recaps for a trip under way, never for one left open', async () => {
    const now = new Date('2027-07-16T21:00:00Z');
    const techId = randomUUID();
    const custId = randomUUID();
    await trx('technicians').insert({ id: techId, name: 'Open Stop Tech', role: 'technician', employment_type: 'w2',
      employment_status: 'active', active: true, field_dispatchable: true, hire_date: '2026-01-10' });
    await trx('customers').insert({ id: custId, first_name: 'Synthetic', last_name: 'Customer', phone: '+19415550188',
      address_line1: '1 Sample Way', city: 'Sarasota', state: 'FL', zip: '34231', active: true });
    const [{ id: stopId }] = await trx('scheduled_services').insert({ technician_id: techId, customer_id: custId,
      service_type: 'Synthetic trip', scheduled_date: '2027-07-16', status: 'en_route', track_state: 'en_route' }).returning('id');
    const state = async (patch) => {
      await trx('scheduled_services').where({ id: stopId }).update(patch);
      const { leanV3 } = await scoreboardV2.getScoreboardV2(techId, { now });
      return { paused: leanV3.fieldPaused, driving: (await readTechPushState(trx, techId, '2027-07-16', now)).driving };
    };
    const started = (en_route_at, updated_at = en_route_at) => ({ en_route_at, updated_at });
    expect(await state(started(new Date('2027-07-16T17:01:00Z')))).toEqual({ paused: true, driving: true });
    expect(await state(started(new Date('2027-07-16T17:00:00Z'), now))).toEqual({ paused: false, driving: false });
    // An office status change the tracker refused has no start time: its last change stands in.
    expect(await state(started(null, new Date('2027-07-16T20:59:00Z')))).toEqual({ paused: true, driving: true });
    expect(await state(started(null, new Date('2027-07-15T20:59:00Z')))).toEqual({ paused: false, driving: false });
  });

  it('names what paused the board, timers first, and gives no reason when idle', async () => {
    const now = new Date('2027-07-16T21:00:00Z');
    const techId = randomUUID();
    const custId = randomUUID();
    const imei = `test-${techId.slice(0, 8)}`;
    await trx('technicians').insert({ id: techId, name: 'Pause Reason Tech', role: 'technician', employment_type: 'w2',
      employment_status: 'active', active: true, field_dispatchable: true, hire_date: '2026-01-10', bouncie_imei: imei });
    await trx('customers').insert({ id: custId, first_name: 'Synthetic', last_name: 'Customer', phone: '+19415550187',
      address_line1: '2 Sample Way', city: 'Sarasota', state: 'FL', zip: '34231', active: true });
    const lean = async () => (await scoreboardV2.getScoreboardV2(techId, { now })).leanV3;
    expect(await lean()).toMatchObject({ fieldPaused: false, pauseReason: null });
    // Added weakest first: each new sign takes over the message.
    await trx('vehicle_locations').insert({ bouncie_imei: imei, lat: 27.3, lng: -82.5, speed_mph: 30, ignition: true, reported_at: now, updated_at: now });
    expect(await lean()).toMatchObject({ fieldPaused: true, pauseReason: { kind: 'truck' } });
    await trx('tech_status').insert({ tech_id: techId, status: 'driving', location_updated_at: now });
    expect((await lean()).pauseReason).toEqual({ kind: 'driving' });
    await trx('scheduled_services').insert({ technician_id: techId, customer_id: custId,
      service_type: 'Synthetic trip', scheduled_date: '2027-07-16', status: 'en_route', en_route_at: new Date('2027-07-16T20:30:00Z') });
    expect((await lean()).pauseReason).toEqual({ kind: 'stop' });
    const since = new Date('2027-07-14T13:12:00Z');
    await trx('time_entries').insert({ technician_id: techId, entry_type: 'job', status: 'active', staff_write_generation: ACTIVE_WRITE_GENERATION, clock_in: since });
    expect((await lean()).pauseReason).toEqual({ kind: 'job', since });
  });
});
