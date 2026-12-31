// Real PostgreSQL transactions (rolled back): the retired Tech Rewards pay lines.
//   - a pay run never writes one, and drops every open one the old sync left, so none is paid
//   - paid ones stay readable, and guard the void of a run they were worked out from
//   - migration down() rollback guard on non-empty v2 rows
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
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = req.headers['x-test-admin'] || null;
    req.techRole = req.headers['x-test-role'] || 'admin';
    req.technician = { role: req.techRole, email: req.headers['x-test-email'] ?? 'contact@wavespestcontrol.com' };
    next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(), PutObjectCommand: jest.fn(), GetObjectCommand: jest.fn(), DeleteObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const router = require('../routes/admin-payroll');
const {
  monthlyBonusPaidCents,
  seasonTopPrizePaidCents,
  seasonBonusPaidCents,
  stayBonusStatus,
  getSeasonPrizeChoice,
  setSeasonPrizeChoice,
} = require('../services/tech-rewards-pay-lines');
const { techRewardsOwnKey, techRewardsOwnedSql } = require('../services/payroll-pay-lines');
const migration = require('../models/migrations/20261130020000_tech_scorecard_v2_pay_lines');

jest.setTimeout(60000);

const GATES = [
  'GATE_PAYROLL',
  'GATE_PAYROLL_PAY_LINES',
  'GATE_PAYROLL_FORM_FIGURES',
  'GATE_PAYROLL_TIME_OFF',
  'GATE_SHIFT_CLOSE_REVIEW',
  'GATE_PAYROLL_COMMISSION_LEDGER',
  'GATE_PAYROLL_REVIEW_BONUS_IMPORT',
];

postgres('retired tech rewards pay lines', () => {
  let database;
  let trx;
  let server;
  let baseUrl;
  const OLD = Object.fromEntries(GATES.map((name) => [name, process.env[name]]));
  const ADMIN_ID = randomUUID();
  const NOW = Date.parse('2028-01-15T17:00:00Z');

  const addDays = (ymd, n) => {
    const d = new Date(`${ymd}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };

  const readyTech = async (name, patch = {}) => {
    const id = randomUUID();
    await trx('technicians').insert({
      id, name, employment_type: 'w2', employment_status: 'active', field_dispatchable: true, pay_rate: '22.00', hire_date: '2026-01-10', ...patch,
    });
    await trx('payroll_w4_elections').insert({
      technician_id: id, form_year: 2027, filing_status: 'single', signed_on: '2027-01-02', effective_on: '2027-01-02',
    });
    return id;
  };

  const approvedWeek = (technicianId, weekStart, regular = '2400.00', overtime = '0.00') => trx('time_weekly_summary').insert({
    technician_id: technicianId, week_start: weekStart, week_end: addDays(weekStart, 6), status: 'approved',
    regular_minutes: regular, overtime_minutes: overtime,
  });

  const paidWeek = async (technicianId, weekStart, stored = {}) => {
    let id = (await trx('payroll_runs').where({ week_start: weekStart, status: 'finalized' }).first('id'))?.id;
    if (!id) {
      [id] = (await trx('payroll_runs').insert({ week_start: weekStart, pay_date: addDays(weekStart, 11), status: 'finalized' }).returning('id')).map((r) => r.id);
    }
    await trx('payroll_checks').insert({
      run_id: id, technician_id: technicianId, employee_name: 'Sample History', week_start: weekStart, pay_date: addDays(weekStart, 11),
      hourly_rate: 22, regular_minutes: 2400, overtime_minutes: 0, gross_cents: 88000, regular_pay_cents: 88000, overtime_pay_cents: 0,
      overtime_premium_cents: 0, federal_income_tax_cents: 0, social_security_cents: 0, medicare_cents: 0, additional_medicare_cents: 0,
      net_cents: 0, employer_social_security_cents: 0, employer_medicare_cents: 0, futa_cents: 0, fl_reemployment_cents: 0,
      ytd_gross_before_cents: 0, calc_snapshot: '{}', pay_method: 'check', status: 'finalized', ...stored,
    });
    return id;
  };

  const api = async (method, path, { body } = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-admin': ADMIN_ID },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };

  const draft = async (weekStart, payDate) => {
    const created = await api('POST', '/runs', { body: { weekStart, ...(payDate ? { payDate } : {}) } });
    expect([created.status, created.body.error]).toEqual([201, undefined]);
    return created.body.run;
  };
  const recompute = async (runId) => {
    const done = await api('POST', `/runs/${runId}/recompute`);
    expect([done.status, done.body.error]).toEqual([200, undefined]);
    return done.body.run;
  };
  const finalize = async (runId) => {
    const shown = await api('GET', `/runs/${runId}`);
    const done = await api('POST', `/runs/${runId}/finalize`, { body: { token: shown.body.run.token } });
    expect([done.status, done.body.error]).toEqual([200, undefined]);
    return done.body.run;
  };
  const voidRun = async (runId) => {
    const done = await api('POST', `/runs/${runId}/void`, { body: { reason: 'Sample correction' } });
    expect([done.status, done.body.error]).toEqual([200, undefined]);
    return done.body.run;
  };

  const linesOf = (technicianId) => trx('payroll_pay_lines').where({ technician_id: technicianId, source_type: 'tech_rewards' }).orderBy('source_id');
  const checkOf = (run, technicianId) => run.checks.find((c) => c.technicianId === technicianId);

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
    app.use('/api/admin/payroll', router);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/payroll`;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.GATE_PAYROLL = 'true';
    process.env.GATE_PAYROLL_PAY_LINES = 'true';
    delete process.env.GATE_PAYROLL_FORM_FIGURES;
    delete process.env.GATE_PAYROLL_TIME_OFF;
    delete process.env.GATE_SHIFT_CLOSE_REVIEW;
    delete process.env.GATE_PAYROLL_COMMISSION_LEDGER;
    delete process.env.GATE_PAYROLL_REVIEW_BONUS_IMPORT;
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame',
        'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    trx = await database.transaction();
    mockConnection = trx;
    await trx('technicians').insert({ id: ADMIN_ID, name: 'Sample Admin', role: 'admin', employment_type: '1099', employment_status: 'active' });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await trx.rollback();
    for (const name of GATES) {
      if (OLD[name] === undefined) delete process.env[name]; else process.env[name] = OLD[name];
    }
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  const WEEK = '2027-01-25';
  const ownedLine = (technicianId, kind, key, patch = {}) => ({
    technician_id: technicianId, kind, amount_cents: 20000, earned_week_start: WEEK,
    source_type: 'tech_rewards', source_id: `${kind}:${technicianId}:${key}`, ...patch,
  });
  const OWNED = [['monthly_score_bonus', '2027-01'], ['season_top_prize', '2027'], ['stay_bonus', '1'], ['december_gift', '2026'], ['season_bonus', '2027']];

  it.each([
    ['drafts', async () => (await draft(WEEK)).id],
    ['recomputes', async (seed) => { const { id } = await draft(WEEK); await seed(); await recompute(id); return id; }],
    ['finalizes', async (seed) => { const { id } = await draft(WEEK); await seed(); await finalize(id); return id; }],
  ])('a run that %s drops every open line the old sync left and pays none; a line made by hand is still paid', async (step, act) => {
    const tech = await readyTech('Sample Leftover');
    await approvedWeek(tech, WEEK);
    await trx('payroll_pay_lines').insert({ technician_id: tech, kind: 'monthly_score_bonus', amount_cents: 7000, earned_week_start: WEEK });
    const seed = () => trx('payroll_pay_lines').insert(OWNED.map(([kind, key]) => ownedLine(tech, kind, key)));
    if (step === 'drafts') await seed();
    const runId = await act(seed);
    expect(await linesOf(tech)).toEqual([]);
    const run = (await api('GET', `/runs/${runId}`)).body.run;
    expect(checkOf(run, tech).techRewardsCents).toBe(7000);
    const [event] = await trx('audit_log').where({ action: 'payroll.tech_rewards_lines_synced' });
    expect(event.metadata).toMatchObject({ run_id: runId, removed_count: OWNED.length });
  });

  it('a pay run adds no bonus line of its own, and what was paid stays readable', async () => {
    const tech = await readyTech('Sample Paid', { hire_date: '2026-01-26' });
    await approvedWeek(tech, WEEK);
    const paidRun = await paidWeek(tech, '2027-01-18');
    const check = await trx('payroll_checks').where({ run_id: paidRun, technician_id: tech }).first('id');
    const paid = [['monthly_score_bonus', '2027-01'], ['season_top_prize', '2027'], ['stay_bonus', '1']];
    await trx('payroll_pay_lines').insert(paid.map(([kind, key]) => ownedLine(tech, kind, key, { status: 'paid', check_id: check.id })));
    const run = await draft(WEEK);
    expect(checkOf(run, tech)).not.toHaveProperty('techRewardsCents');
    expect((await linesOf(tech)).map((line) => line.status)).toEqual(['paid', 'paid', 'paid']);
    expect(await monthlyBonusPaidCents(trx, tech, '2027-01')).toBe(20000);
    expect(await seasonTopPrizePaidCents(trx, tech, 2027)).toBe(20000);
    expect(await stayBonusStatus(trx, tech)).toEqual({ settledKeys: ['1'] });
  });

  it('the season prize choice is cash only', async () => {
    const tech = await readyTech('Sample Choice');
    expect(await getSeasonPrizeChoice()).toBe('cash');
    for (const [id, year, choice, status] of [[tech, 2027, 'paid_days_off', 400], [tech, 2026, 'cash', 400], ['not-a-uuid', 2027, 'cash', 404]]) {
      await expect(setSeasonPrizeChoice(id, year, choice, null, trx)).rejects.toMatchObject({ status });
    }
  });

  describe('retired v1 kinds (december_gift & season_bonus), paidBonusCounting guard, and migration rollback guard', () => {
    it('never writes december_gift or v1 season_bonus, drops leftover open sync rows, preserves hand-made & paid rows, and keeps void guard', async () => {
      const tech = await readyTech('Sample Legacy', { hire_date: '2024-01-10' });
      await approvedWeek(tech, '2026-12-07'); // pay_date Fri Dec 18, 2026 (old Dec gift date)

      // Seed leftover open sync-owned retired rows + one hand-made retired row (pre-2027 season_bonus)
      await trx('payroll_pay_lines').insert([
        {
          technician_id: tech, kind: 'december_gift', amount_cents: 30000, earned_week_start: '2026-12-07',
          covers_from: '2026-01-01', covers_to: '2026-12-13',
          source_type: 'tech_rewards', source_id: `december_gift:${tech}:2026`,
        },
        {
          technician_id: tech, kind: 'season_bonus', amount_cents: 12000, earned_week_start: '2027-09-13',
          covers_from: '2027-03-01', covers_to: '2027-08-31',
          source_type: 'tech_rewards', source_id: `season_bonus:${tech}:2027`,
        },
        {
          technician_id: tech, kind: 'season_bonus', amount_cents: 5000, earned_week_start: '2027-09-20',
          source_type: 'tech_rewards', source_id: `season_bonus:${tech}:2026`, // pre-2027 -> NOT owned by sync
        },
      ]);

      // Seed a historical paid v1 season_bonus referencing a finalized check in a different tax year (2028 > 2026)
      await trx('payroll_runs').insert({ week_start: '2026-06-08', pay_date: '2028-01-04', status: 'finalized' });
      const countedRunId = await paidWeek(tech, '2026-06-08', { pay_date: '2028-01-04' });
      const countedCheck = await trx('payroll_checks').where({ run_id: countedRunId, technician_id: tech }).first('id');
      const bonusRunId = await paidWeek(tech, '2026-09-14', { pay_date: '2026-09-25' });
      const bonusCheck = await trx('payroll_checks').where({ run_id: bonusRunId, technician_id: tech }).first('id');
      await trx('payroll_pay_lines').insert({
        technician_id: tech, kind: 'season_bonus', status: 'paid', check_id: bonusCheck.id,
        amount_cents: 18480, earned_week_start: '2026-09-14',
        counted_check_ids: [countedCheck.id],
        source_type: 'tech_rewards', source_id: `season_bonus:${tech}:2028`,
      });

      const run = await draft('2026-12-07');
      expect(run.payDate).toBe('2026-12-18');
      // Both open sync-owned retired rows were dropped; no new december_gift created
      expect(await trx('payroll_pay_lines').where({ source_id: `december_gift:${tech}:2026` })).toHaveLength(0);
      expect(await trx('payroll_pay_lines').where({ source_id: `season_bonus:${tech}:2027` })).toHaveLength(0);
      // Hand-made pre-2027 row untouched
      const manual = await trx('payroll_pay_lines').where({ source_id: `season_bonus:${tech}:2026` }).first();
      expect(manual).toMatchObject({ status: 'open', amount_cents: 5000 });
      expect(techRewardsOwnKey(manual)).toBeNull();
      expect(await trx('payroll_pay_lines').where({ source_id: manual.source_id }).whereRaw(techRewardsOwnedSql())).toHaveLength(0);
      // Paid historical v1 row untouched, readable via seasonBonusPaidCents, and blocks voiding countedRunId
      expect(await seasonBonusPaidCents(trx, tech, 2028)).toBe(18480);
      const heldVoid = await api('POST', `/runs/${countedRunId}/void`, { body: { reason: 'Sample correction' } });
      expect([heldVoid.status, heldVoid.body.error]).toEqual([
        409, 'A season bonus on another paycheck was worked out from this pay run. Void the pay run that paid the bonus first.',
      ]);
      // Cleanup: void bonusRunId so countedRunId could be voided if desired
      await voidRun(run.id);
    });

    it('migration down() refuses rollback when monthly_score_bonus, season_top_prize, or prize choice rows exist', async () => {
      const tech = await readyTech('Sample Rollback');
      await trx('payroll_pay_lines').insert({
        technician_id: tech, kind: 'monthly_score_bonus', amount_cents: 10000, earned_week_start: '2027-01-25',
      });
      await expect(migration.down(trx)).rejects.toThrow(/holds monthly score bonus or season top prize lines/i);
      await trx('payroll_pay_lines').where({ technician_id: tech, kind: 'monthly_score_bonus' }).del();

      await trx('tech_rewards_season_prize_choices').insert({
        technician_id: tech, season_year: 2027, choice: 'paid_days_off',
      });
      await expect(migration.down(trx)).rejects.toThrow(/holds payout choice records/i);
    });
  });
});
