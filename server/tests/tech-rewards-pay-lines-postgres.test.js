// Real PostgreSQL transactions (rolled back): Tech Scorecard v2 PR 6 pay lines:
//   - monthly_score_bonus ($100 Silver / $200 Gold / $300 3rd+ consecutive Gold) behind GATE_TECH_REWARDS_MONTHLY_BONUS
//   - season_top_prize ($500 flat or 2 paid days off for Gold in >=5/6 Mar-Aug months) behind GATE_TECH_REWARDS_MONTHLY_BONUS
//   - stay_bonus ($1,500 Yr 1 / $3,000 Yr 3 / $5,000 Yr 5 flat) behind GATE_TECH_REWARDS_STAY_BONUS
//   - retirement of skipped december_gift and superseded v1 % season_bonus (never written, open sync rows cleaned, paid kept)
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
jest.mock('../services/tech-scorecard-v2-monthly', () => ({
  ...jest.requireActual('../services/tech-scorecard-v2-monthly'),
  readMonthlyScorecard: jest.fn(),
  readSeasonScorecard: jest.fn(),
}));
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
const v2Calc = require('../services/tech-scorecard-v2-calc');
const v2Monthly = require('../services/tech-scorecard-v2-monthly');
const {
  syncTechRewardLines,
  monthlyBonusPaidCents,
  seasonTopPrizePaidCents,
  seasonBonusPaidCents,
  stayBonusStatus,
  getSeasonPrizeChoice,
  setSeasonPrizeChoice,
  unpaidHolidayShiftWeek,
} = require('../services/tech-rewards-pay-lines');
const { techRewardsOwnKey, techRewardsOwnedSql } = require('../services/payroll-pay-lines');
const { getYearStatement } = require('../services/tech-rewards-year-statement');
const migration = require('../models/migrations/20261130020000_tech_scorecard_v2_pay_lines');

jest.setTimeout(60000);

const GATES = [
  'GATE_PAYROLL',
  'GATE_PAYROLL_PAY_LINES',
  'GATE_TECH_REWARDS_MONTHLY_BONUS',
  'GATE_TECH_REWARDS_STAY_BONUS',
  'GATE_PAYROLL_FORM_FIGURES',
  'GATE_PAYROLL_TIME_OFF',
  'GATE_SHIFT_CLOSE_REVIEW',
  'GATE_PAYROLL_COMMISSION_LEDGER',
  'GATE_PAYROLL_REVIEW_BONUS_IMPORT',
];

const monthlyResult = (month, score, { complete = true, safetyCapped = false } = {}) => ({
  month,
  window: v2Calc.monthWindow(month),
  complete,
  score: complete ? score : null,
  tier: complete ? v2Calc.monthlyTier(score) : null,
  safetyCapped,
});

const seasonResult = (year, scoresByMonth) => {
  const months = v2Monthly.SEASON_MONTHS.map((mm) => {
    const ym = `${year}-${mm}`;
    const entry = scoresByMonth[ym];
    if (entry == null) return monthlyResult(ym, null, { complete: false });
    return monthlyResult(ym, entry);
  });
  return {
    year,
    months,
    topPrize: v2Calc.seasonTopPrize({ monthlyScores: months.map((m) => (m.complete ? m.score : null)) }),
  };
};

postgres('tech rewards pay lines v2 (monthly score bonus, busy-season top prize, flat stay bonus, v1 retirement)', () => {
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

  const linesOf = (technicianId, kind = null) => {
    const q = trx('payroll_pay_lines').where({ technician_id: technicianId, source_type: 'tech_rewards' }).orderBy('source_id');
    return kind ? q.where({ kind }) : q;
  };
  const lineOf = async (technicianId, kind = null) => (await linesOf(technicianId, kind))[0];
  const dateOf = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
  const checkOf = (run, technicianId) => run.checks.find((c) => c.technicianId === technicianId);
  const notesOf = async (runId) => (await api('GET', `/runs/${runId}`)).body.run.techRewardsNotes || [];
  const waitsOf = async (runId) => (await trx('payroll_runs').where({ id: runId }).first('tech_rewards_waits'))?.tech_rewards_waits || [];
  const syncEvents = () => trx('audit_log').where({ action: 'payroll.tech_rewards_lines_synced' });
  const syncEventOf = async (runId, key) => (await syncEvents()).map((e) => e.metadata).filter((m) => m.run_id === runId && key in m);
  const skippedOf = async () => (await syncEvents()).flatMap((e) => e.metadata.skipped || []);
  const runRow = async (runId) => {
    const row = await trx('payroll_runs').where({ id: runId }).first();
    return { id: row.id, week_start: dateOf(row.week_start), pay_date: dateOf(row.pay_date) };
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
    app.use('/api/admin/payroll', router);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/payroll`;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.GATE_PAYROLL = 'true';
    process.env.GATE_PAYROLL_PAY_LINES = 'true';
    delete process.env.GATE_TECH_REWARDS_MONTHLY_BONUS;
    delete process.env.GATE_TECH_REWARDS_STAY_BONUS;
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
    // Default mocks: non-qualifying unless a describe/test configures scores
    v2Monthly.readMonthlyScorecard.mockImplementation(async (_id, ym) => monthlyResult(ym, 70));
    v2Monthly.readSeasonScorecard.mockImplementation(async (_id, yr) => seasonResult(yr, {}));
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

  describe('monthly score bonus ($100 Silver / $200 Gold / $300 3rd+ consecutive Gold)', () => {
    // Jan 2027 ends Sun Jan 31 (week of Mon Jan 25 -> default pay date Fri Feb 5, 2027 = first Friday after month end)
    const JAN_PAY_WEEK = '2027-01-25';
    const FEB_PAY_WEEK = '2027-02-22'; // default pay date Fri Mar 5, 2027
    const MAR_EARLY_WEEK = '2027-03-22'; // default pay date Fri Apr 2, 2027 (too early for Mar 29-31)
    const MAR_PAY_WEEK = '2027-03-29'; // default pay date Fri Apr 9, 2027

    beforeEach(() => {
      process.env.GATE_TECH_REWARDS_MONTHLY_BONUS = 'true';
    });

    it('pays $100 Silver, $200 Gold, $0 under 80 or safety-capped at 79, and enforces employed-on-payday', async () => {
      const silver = await readyTech('Sample Silver');
      const gold = await readyTech('Sample Gold');
      const building = await readyTech('Sample Building');
      const capped = await readyTech('Sample Capped');
      const hiredAfter = await readyTech('Sample Late', { hire_date: '2027-02-01' });
      const inactive = await readyTech('Sample Gone', { employment_status: 'inactive' });
      const office = await readyTech('Sample Office', { field_dispatchable: false });
      const admin = await readyTech('Sample Manager', { role: 'admin' });

      const scoreByTech = new Map([
        [silver, monthlyResult('2027-01', 85)],
        [gold, monthlyResult('2027-01', 93)],
        [building, monthlyResult('2027-01', 79.9)],
        [capped, monthlyResult('2027-01', 79, { safetyCapped: true })],
        [hiredAfter, monthlyResult('2027-01', 95)],
        [inactive, monthlyResult('2027-01', 95)],
        [office, monthlyResult('2027-01', 95)],
        [admin, monthlyResult('2027-01', 95)],
      ]);
      v2Monthly.readMonthlyScorecard.mockImplementation(async (id, ym) => (
        ym === '2027-01' ? (scoreByTech.get(id) || monthlyResult(ym, 70)) : monthlyResult(ym, 70)
      ));

      const run = await draft(JAN_PAY_WEEK);
      expect(run.payDate).toBe('2027-02-05');

      const sLine = await lineOf(silver, 'monthly_score_bonus');
      expect(sLine).toMatchObject({
        kind: 'monthly_score_bonus',
        status: 'open',
        amount_cents: 10000,
        source_id: `monthly_score_bonus:${silver}:2027-01`,
        note: 'Monthly score bonus (Jan 2027): Silver (score 85) — $100.00 flat',
      });
      expect([dateOf(sLine.earned_week_start), dateOf(sLine.covers_from), dateOf(sLine.covers_to)])
        .toEqual([JAN_PAY_WEEK, '2027-01-01', '2027-01-31']);

      const gLine = await lineOf(gold, 'monthly_score_bonus');
      expect(gLine).toMatchObject({
        kind: 'monthly_score_bonus',
        status: 'open',
        amount_cents: 20000,
        source_id: `monthly_score_bonus:${gold}:2027-01`,
        note: 'Monthly score bonus (Jan 2027): Gold (score 93) — $200.00 flat',
      });
      expect(checkOf(run, silver)).toMatchObject({ techRewardsCents: 10000, grossCents: 10000 });
      expect(checkOf(run, gold)).toMatchObject({ techRewardsCents: 20000, grossCents: 20000 });

      for (const id of [building, capped, hiredAfter, inactive, office, admin]) {
        expect(await linesOf(id)).toHaveLength(0);
      }
      expect(await skippedOf()).toEqual(expect.arrayContaining([
        { technician_id: building, kind: 'monthly_score_bonus', reason: 'score_below_bonus_line' },
        { technician_id: capped, kind: 'monthly_score_bonus', reason: 'score_below_bonus_line' },
        { technician_id: hiredAfter, kind: 'monthly_score_bonus', reason: 'hired_after_month' },
      ]));

      // Audit log contains line IDs only, never dollar amounts or scores
      const [event] = await syncEventOf(run.id, 'added_line_ids');
      expect(event.added_line_ids.sort()).toEqual([sLine.id, gLine.id].sort());
      expect(Object.keys(event).filter((k) => /cents|amount|score|note/i.test(k))).toEqual([]);

      // Finalize pays lines; monthlyBonusPaidCents and year statement reflect them
      expect(await monthlyBonusPaidCents(trx, gold, '2027-01')).toBeNull();
      await finalize(run.id);
      expect(await monthlyBonusPaidCents(trx, silver, '2027-01')).toBe(10000);
      expect(await monthlyBonusPaidCents(trx, gold, '2027-01')).toBe(20000);
      expect(await monthlyBonusPaidCents(trx, gold, '2027-02')).toBeNull();
      expect((await getYearStatement(gold, '2027')).pay).toMatchObject({
        monthlyScoreBonusCents: 20000, seasonTopPrizeCents: 0, stayBonusCents: 0, otherCents: 0,
      });
    });

    it('pays $300 on the 3rd consecutive Gold month and handles mid-month week boundaries (Mar 31 Wed -> Apr 9 run)', async () => {
      const alpha = await readyTech('Sample Streak');
      v2Monthly.readMonthlyScorecard.mockImplementation(async (_id, ym) => {
        if (['2027-01', '2027-02', '2027-03'].includes(ym)) return monthlyResult(ym, 94);
        return monthlyResult(ym, 70);
      });

      // Pay Jan ($200) and Feb ($200)
      await finalize((await draft(JAN_PAY_WEEK)).id);
      expect(await monthlyBonusPaidCents(trx, alpha, '2027-01')).toBe(20000);
      await finalize((await draft(FEB_PAY_WEEK)).id);
      expect(await monthlyBonusPaidCents(trx, alpha, '2027-02')).toBe(20000);

      // Run for week of Mar 22 (pay_date Fri Apr 2): Mar 31 is in week of Mar 29, so Mar bonus waits pay_week_too_early
      await approvedWeek(alpha, MAR_EARLY_WEEK);
      const earlyRun = await draft(MAR_EARLY_WEEK);
      expect(earlyRun.payDate).toBe('2027-04-02');
      expect(await linesOf(alpha, 'monthly_score_bonus')).toHaveLength(2); // only Jan & Feb paid
      expect(await waitsOf(earlyRun.id)).toContainEqual(expect.objectContaining({
        technician_id: alpha,
        kind: 'monthly_score_bonus',
        source_id: `monthly_score_bonus:${alpha}:2027-03`,
        reason: 'pay_week_too_early',
        week: '2027-03-29',
      }));
      await finalize(earlyRun.id);

      // Run for week of Mar 29 (pay_date Fri Apr 9): 3rd straight Gold month -> $300 flat!
      await approvedWeek(alpha, MAR_PAY_WEEK);
      const marRun = await draft(MAR_PAY_WEEK);
      expect(marRun.payDate).toBe('2027-04-09');
      const marLine = (await linesOf(alpha, 'monthly_score_bonus')).find((l) => l.source_id.endsWith(':2027-03'));
      expect(marLine).toMatchObject({
        status: 'open',
        amount_cents: 30000,
        note: 'Monthly score bonus (Mar 2027): Gold 3+ month streak (score 94) — $300.00 flat',
      });
      expect(checkOf(marRun, alpha)).toMatchObject({ techRewardsCents: 30000 });
      await finalize(marRun.id);
      expect(await monthlyBonusPaidCents(trx, alpha, '2027-03')).toBe(30000);
      // Wait note on Apr 2 run disappears once Mar 2027 is paid
      expect(await notesOf(earlyRun.id)).toEqual([]);
    });

    it('clips covers_from to hire_date and allocates 29 CFR 778.209 regular-rate overtime over covered weeks', async () => {
      // Hired Mon Jan 25, 2027 -> only 1 covered week (Jan 25-31), 50 h worked (10 h OT)
      const tech = await readyTech('Sample Midmonth', { hire_date: JAN_PAY_WEEK });
      await approvedWeek(tech, JAN_PAY_WEEK, '2400.00', '600.00');
      v2Monthly.readMonthlyScorecard.mockResolvedValue(monthlyResult('2027-01', 91));
      const run = await draft(JAN_PAY_WEEK);
      const line = await lineOf(tech, 'monthly_score_bonus');
      expect([dateOf(line.covers_from), dateOf(line.covers_to)]).toEqual(['2027-01-25', '2027-01-31']);
      // 1/2 * $200 / 50h * 10h = $20.00 (2000 cents)
      expect(checkOf(run, tech)).toMatchObject({ techRewardsCents: 20000, lineOvertimePremiumCents: 2000 });
    });

    it('uses one connection at a time for pre-tx REPEATABLE READ snapshot and blocks finalize if score changes under lock', async () => {
      const alpha = await readyTech('Sample Lock');
      await approvedWeek(alpha, JAN_PAY_WEEK);
      v2Monthly.readMonthlyScorecard.mockResolvedValue(monthlyResult('2027-01', 92));

      let open = 0;
      let most = 0;
      const started = [];
      const countedTransaction = async (work, config) => {
        open += 1;
        most = Math.max(most, open);
        started.push(config && config.isolationLevel === 'repeatable read' && config.readOnly ? 'scores' : 'other');
        try {
          return await trx.transaction(work, config);
        } finally {
          open -= 1;
        }
      };
      mockConnection = new Proxy(trx, {
        get(target, key) {
          if (key === 'transaction') return countedTransaction;
          const value = target[key];
          return typeof value === 'function' ? value.bind(target) : value;
        },
        apply: (target, _self, args) => target(...args),
      });
      let run;
      try {
        run = await draft(JAN_PAY_WEEK);
      } finally {
        mockConnection = trx;
      }
      expect(most).toBe(1);
      expect(started.slice(0, 2)).toEqual(['scores', 'other']);
      expect(await lineOf(alpha)).toMatchObject({ status: 'open', amount_cents: 20000 });

      // Score changes between pre-tx read (92 Gold) and under-lock re-verify (84 Silver) during finalize
      const shown = (await api('GET', `/runs/${run.id}`)).body.run;
      v2Monthly.readMonthlyScorecard
        .mockResolvedValueOnce(monthlyResult('2027-01', 92))
        .mockResolvedValue(monthlyResult('2027-01', 84));
      const stale = await api('POST', `/runs/${run.id}/finalize`, { body: { token: shown.token } });
      expect([stale.status, stale.body.error]).toEqual([409, 'Hours or settings changed. Review the new numbers.']);
      expect(await linesOf(alpha)).toHaveLength(0);
      expect((await waitsOf(run.id)).map((w) => w.reason)).toEqual(['score_changed']);

      // Recompute with stable 84 Silver writes $100 and finalizes cleanly
      const again = await recompute(run.id);
      expect(checkOf(again, alpha).techRewardsCents).toBe(10000);
      await finalize(run.id);
      expect(await monthlyBonusPaidCents(trx, alpha, '2027-01')).toBe(10000);
    });

    it('isolates per-technician SQL read errors with savepoints and handles incomplete / missing hire_date / hand-made conflicts', async () => {
      const logger = require('../services/logger');
      const errTech = await readyTech('Sample Error');
      const okTech = await readyTech('Sample Healthy');
      const noHire = await readyTech('Sample Nohire', { hire_date: null });
      const manualTech = await readyTech('Sample Manual');
      const incompleteTech = await readyTech('Sample Empty');
      for (const id of [errTech, okTech, noHire, manualTech, incompleteTech]) await approvedWeek(id, JAN_PAY_WEEK);
      await trx('payroll_pay_lines').insert({
        technician_id: manualTech, kind: 'monthly_score_bonus', amount_cents: 5000, earned_week_start: '2027-02-01',
      });

      v2Monthly.readMonthlyScorecard.mockImplementation(async (id, ym, _opts, conn) => {
        if (id === errTech) await conn.raw('SELECT 1 / 0');
        if (id === incompleteTech) return monthlyResult(ym, null, { complete: false });
        return monthlyResult(ym, 91);
      });

      const run = await draft(JAN_PAY_WEEK);
      expect([run.waiting, run.blocked]).toEqual([[], []]);
      expect(checkOf(run, okTech).techRewardsCents).toBe(20000);
      expect(checkOf(run, errTech)).toMatchObject({ grossCents: 88000 });
      const byTech = Object.fromEntries((await waitsOf(run.id)).map((w) => [w.technician_id, w.reason]));
      expect(byTech).toEqual({
        [errTech]: 'score_read_failed',
        [noHire]: 'hire_date_missing',
        [manualTech]: 'other_monthly_line',
      });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(`monthly 2027-01 score could not be read for technician ${errTech}`));

      // A month without measured work earns no bonus, so it is not left waiting on every pay run.
      expect(await trx('payroll_pay_lines').where({ technician_id: incompleteTech, kind: 'monthly_score_bonus' })).toEqual([]);

      // Missing score snapshot (e.g., gate toggled after pre-read) yields score_not_read
      const res = await syncTechRewardLines(await runRow(run.id), trx, { seasonScores: { figures: new Map(), failed: false } });
      expect(res.waits.filter((w) => w.technicianId === okTech).map((w) => w.reason)).toEqual(['score_not_read']);
    });

    it('drops open monthly lines when gate turns off or tech becomes inactive, while preserving paid lines', async () => {
      const alpha = await readyTech('Sample Alpha');
      const bravo = await readyTech('Sample Bravo');
      for (const id of [alpha, bravo]) await approvedWeek(id, JAN_PAY_WEEK);
      v2Monthly.readMonthlyScorecard.mockResolvedValue(monthlyResult('2027-01', 91));

      const run = await draft(JAN_PAY_WEEK);
      expect(await linesOf(alpha)).toHaveLength(1);
      expect(await linesOf(bravo)).toHaveLength(1);

      // Alpha becomes inactive before finalize -> line removed
      await trx('technicians').where({ id: alpha }).update({ employment_status: 'inactive' });
      await recompute(run.id);
      expect(await linesOf(alpha)).toHaveLength(0);
      expect(await linesOf(bravo)).toHaveLength(1);

      // Gate off drops Bravo's open line
      delete process.env.GATE_TECH_REWARDS_MONTHLY_BONUS;
      const off = await recompute(run.id);
      expect(await linesOf(bravo)).toHaveLength(0);
      expect(checkOf(off, bravo)).not.toHaveProperty('techRewardsCents');

      // Turn gate back on, finalize, then turn gate off -> paid line stays paid
      process.env.GATE_TECH_REWARDS_MONTHLY_BONUS = 'true';
      await recompute(run.id);
      await finalize(run.id);
      delete process.env.GATE_TECH_REWARDS_MONTHLY_BONUS;
      await approvedWeek(bravo, FEB_PAY_WEEK);
      await draft(FEB_PAY_WEEK);
      expect(await lineOf(bravo)).toMatchObject({ status: 'paid', amount_cents: 20000 });
    });
  });

  describe('busy-season top prize ($500 flat or 2 paid days off for Gold in >=5 of 6 Mar-Aug months)', () => {
    const SEPT_PAY_WEEK = '2027-09-13'; // default pay date Fri Sep 24, 2027 (last Friday of September)
    const NEXT_WEEK = '2027-09-20';
    const FIVE_GOLD = {
      '2027-03': 92, '2027-04': 91, '2027-05': 88, '2027-06': 95, '2027-07': 90, '2027-08': 93,
    };
    const FOUR_GOLD = {
      '2027-03': 92, '2027-04': 85, '2027-05': 88, '2027-06': 95, '2027-07': 90, '2027-08': 93,
    };

    beforeEach(() => {
      process.env.GATE_TECH_REWARDS_MONTHLY_BONUS = 'true';
    });

    it('pays $500 flat for >=5/6 Gold months, skips <5/6, and never counts months before hire_date', async () => {
      const winner = await readyTech('Sample Winner', { hire_date: '2026-06-01' });
      const shortTech = await readyTech('Sample FourGold', { hire_date: '2026-06-01' });
      // Hired May 10, 2027 -> Mar & Apr ended before hire_date, so at most 4 months remain even if mock returned 6 Gold
      const midSeason = await readyTech('Sample MidSeason', { hire_date: '2027-05-10' });

      v2Monthly.readSeasonScorecard.mockImplementation(async (id, yr) => {
        if (id === shortTech) return seasonResult(yr, FOUR_GOLD);
        return seasonResult(yr, { ...FIVE_GOLD, '2027-05': 94 });
      });

      const run = await draft(SEPT_PAY_WEEK);
      expect(run.payDate).toBe('2027-09-24');

      const wLine = await lineOf(winner, 'season_top_prize');
      expect(wLine).toMatchObject({
        kind: 'season_top_prize',
        status: 'open',
        amount_cents: 50000,
        source_id: `season_top_prize:${winner}:2027`,
        note: 'Busy-season top prize (2027): Gold in 6 of 6 months (Mar 1, 2027 to Aug 31, 2027) — $500.00 flat',
      });
      expect([dateOf(wLine.earned_week_start), dateOf(wLine.covers_from), dateOf(wLine.covers_to)])
        .toEqual([SEPT_PAY_WEEK, '2027-03-01', '2027-08-31']);
      expect(checkOf(run, winner)).toMatchObject({ techRewardsCents: 50000, grossCents: 50000 });

      expect(await linesOf(shortTech, 'season_top_prize')).toHaveLength(0);
      expect(await linesOf(midSeason, 'season_top_prize')).toHaveLength(0);

      await finalize(run.id);
      expect(await seasonTopPrizePaidCents(trx, winner, 2027)).toBe(50000);
      expect((await getYearStatement(winner, '2027')).pay).toMatchObject({
        seasonTopPrizeCents: 50000, monthlyScoreBonusCents: 0, otherCents: 0,
      });
    });

    it('rejects retired paid_days_off choice, always pays cash if enabled, and ignores legacy paid_days_off rows', async () => {
      const tech = await readyTech('Sample Choice');
      await approvedWeek(tech, SEPT_PAY_WEEK);
      v2Monthly.readSeasonScorecard.mockResolvedValue(seasonResult(2027, FIVE_GOLD));

      expect(await getSeasonPrizeChoice(trx, tech, 2027)).toBe('cash');
      // Retiring paid_days_off rejects selecting it via API/service with 400
      await expect(setSeasonPrizeChoice(tech, 2027, 'paid_days_off', { id: ADMIN_ID }, trx))
        .rejects.toMatchObject({ status: 400 });
      // Even if a legacy DB row has paid_days_off, getSeasonPrizeChoice returns cash and the $500 line is preserved
      await trx('tech_rewards_season_prize_choices').insert({ technician_id: tech, season_year: 2027, choice: 'paid_days_off' });
      expect(await getSeasonPrizeChoice(trx, tech, 2027)).toBe('cash');

      const run = await draft(SEPT_PAY_WEEK);
      expect(await lineOf(tech, 'season_top_prize')).toMatchObject({ status: 'open', amount_cents: 50000 });
      await finalize(run.id);
      expect(await seasonTopPrizePaidCents(trx, tech, 2027)).toBe(50000);

      // Validation errors
      await expect(setSeasonPrizeChoice('not-a-uuid', 2027, 'cash', null, trx)).rejects.toMatchObject({ status: 404 });
      await expect(setSeasonPrizeChoice(tech, 2026, 'cash', null, trx)).rejects.toMatchObject({ status: 400 });
      await expect(setSeasonPrizeChoice(tech, 2027, 'vacation', null, trx)).rejects.toMatchObject({ status: 400 });

      // Already-paid top prize is never written again on next week's run
      await approvedWeek(tech, NEXT_WEEK);
      const next = await draft(NEXT_WEEK);
      expect(checkOf(next, tech)).not.toHaveProperty('techRewardsCents');
    });

    it('waits on unpaid holiday-shift week during season', async () => {
      process.env.GATE_PAYROLL_TIME_OFF = 'true';
      const tech = await readyTech('Sample Holiday');
      // Monday Mar 1 holiday worked from Sun Feb 28 night shift crossing week boundary
      await trx('payroll_time_off').insert({ technician_id: tech, work_date: '2027-03-01', kind: 'holiday', minutes: '600.00' });
      await trx('time_entries').insert({
        technician_id: tech, entry_type: 'shift', status: 'completed', duration_minutes: '480.00',
        clock_in: new Date('2027-03-01T03:00:00Z'), // 10 PM EST Sun Feb 28 (week of Feb 22)
        clock_out: new Date('2027-03-01T11:00:00Z'), // 6 AM EST Mon Mar 1
      });
      await approvedWeek(tech, '2027-02-22'); // unpaid!
      await paidWeek(tech, '2027-03-01'); // Mar 1 week itself is paid so only the crossed Feb 22 shift week is unpaid
      await approvedWeek(tech, SEPT_PAY_WEEK);
      v2Monthly.readSeasonScorecard.mockResolvedValue(seasonResult(2027, FIVE_GOLD));

      expect(await unpaidHolidayShiftWeek(trx, tech, { coversFrom: '2027-03-01', coversTo: '2027-08-31' }, '2027-09-12')).toBe('2027-02-22');
      const run = await draft(SEPT_PAY_WEEK);
      expect(await linesOf(tech, 'season_top_prize')).toHaveLength(0);
      expect(await waitsOf(run.id)).toContainEqual(expect.objectContaining({
        technician_id: tech, kind: 'season_top_prize', reason: 'week_not_paid', week: '2027-02-22',
      }));
      expect(await notesOf(run.id)).toEqual([
        'Busy-season top prize (2027) for Sample Holiday waits: the week of Feb 22, 2027 is not paid yet. Only a pay run dated Nov 23, 2027 or earlier can add it',
      ]);
    });
  });

  describe('retired anniversary stay bonuses ($0)', () => {
    const STAY_GATE = 'GATE_TECH_REWARDS_STAY_BONUS';
    const DUE_WEEK = '2026-11-23';

    beforeEach(() => {
      process.env[STAY_GATE] = 'true';
    });

    it('never writes new stay_bonus lines even if gate is on, and drops leftover open sync-owned stay rows', async () => {
      const yr1 = await readyTech('Sample YearOne', { hire_date: '2025-11-24' });
      await trx('payroll_pay_lines').insert({
        technician_id: yr1, kind: 'stay_bonus', amount_cents: 150000, earned_week_start: DUE_WEEK,
        source_type: 'tech_rewards', source_id: `stay_bonus:${yr1}:1`,
      });
      await approvedWeek(yr1, DUE_WEEK);
      const run = await draft(DUE_WEEK);
      expect(await linesOf(yr1, 'stay_bonus')).toHaveLength(0);
      expect(checkOf(run, yr1)).not.toHaveProperty('techRewardsCents');
      expect(await stayBonusStatus(trx, yr1, '2025-11-24', '2026-12-04')).toEqual({ settledKeys: [], payableKeys: [] });
    });

    it('resets Gold streak in January so Nov-Dec Gold does not trigger $300 in January', async () => {
      process.env.GATE_TECH_REWARDS_MONTHLY_BONUS = 'true';
      const tech = await readyTech('Sample JanReset', { hire_date: '2026-01-10' });
      const jan2027Week = '2027-01-25'; // pay_date Fri Feb 5, 2027 -> covers 2027-01 (before NOW = 2028-01-15)
      await approvedWeek(tech, jan2027Week);
      v2Monthly.readMonthlyScorecard.mockImplementation(async (_id, ym) => monthlyResult(ym, 95));
      const run = await draft(jan2027Week);
      expect(run.payDate).toBe('2027-02-05');
      // Even though Nov/Dec 2026 would score Gold, Jan 2027 resets streak to 0 prior -> $200 Gold, NOT $300 streak!
      expect(await lineOf(tech, 'monthly_score_bonus')).toMatchObject({ amount_cents: 20000 });
    });
  });

  describe('retired v1 kinds (december_gift & season_bonus), paidBonusCounting guard, and migration rollback guard', () => {
    it('never writes december_gift or v1 season_bonus, drops leftover open sync rows, preserves hand-made & paid rows, and keeps void guard', async () => {
      process.env.GATE_TECH_REWARDS_MONTHLY_BONUS = 'true';
      process.env.GATE_TECH_REWARDS_STAY_BONUS = 'true';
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
