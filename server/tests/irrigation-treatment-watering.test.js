'use strict';

const { buildWeeklyEmailDecision, weeklyInputsForCustomer, replayWeekPlanForCustomer } = require('../services/irrigation-weekly-email');
const reportData = require('../services/service-report/report-data');
const { renderWeekPlanReport } = require('../services/irrigation-week-plan');
const { reportEmailWatering, treatmentStillDue, withRainAnswers } = require('../services/irrigation-treatment-watering');

const GATE = 'GATE_LAWN_WATERING_IN_EMAILS';
const JUNE = { now: new Date('2026-06-15T11:00:00Z'), weekEnding: '2026-06-14', planWeekEnd: '2026-06-21' };
const DEC = { now: new Date('2026-12-28T12:00:00Z'), weekEnding: '2026-12-27', planWeekEnd: '2027-01-03' };

const ET0 = new Map([[JUNE, 1.6], [DEC, 0.5]]); // inches of evaporation in a typical week

const at = (iso) => new Date(iso).toISOString();
const NO_MINUTES = { spray: null, rotor: null, unknown: false, measured: null };
const water = (inches, by, extra = {}) => ({ state: 'water_in', waterInInches: inches, waterInBy: at(by), minutes: NO_MINUTES, amountOnly: true, ...extra });
const visit = (completedAt, instruction, extra = {}) => ({
  completed_at: at(completedAt),
  same_home: true,
  notes: { lawnWateringSmsStatus: 'sent', lawnWateringFreeze: { wateringInstruction: { completedAt: at(completedAt), ...instruction } } },
  ...extra,
});
const HOME = { first_name: 'Sam', address_line1: '100 Fixture Lane', city: 'Sarasota', zip: '34236', latitude: 27.3, longitude: -82.5, turf_county: 'Sarasota', grass_type: 'st_augustine' };
const SCHEDULE = { irrigation_system: true, irrigation_run_minutes: 20, watering_days: ['Mon'], irrigation_system_type: ['spray'], irrigation_inches_per_week: 0.5 };

function decide(visits, { week = JUNE, rain = 0.1, forecast = 0, schedule = SCHEDULE, priorWeek = null, recent = false, customer = {}, treatment } = {}) {
  const row = { ...HOME, ...schedule, recent_water_in_visit: recent, lawn_watering_visits: visits, ...customer };
  const decision = buildWeeklyEmailDecision({
    ...weeklyInputsForCustomer(row, { ...week, weekWeather: { rainInches: rain, et0Inches: ET0.get(week) }, weekPlanEnabled: true, priorWeek, treatment }),
    forecastRainInches: forecast, forecastEt0Inches: ET0.get(week),
  });
  return { ...decision, row };
}

const setPolicy = (maxDaysPerWeek) => {
  process.env.IRRIGATION_RESTRICTION_POLICY = JSON.stringify({ maxDaysPerWeek, expiresOn: '2099-12-31', label: 'Test policy', hoursNote: 'on your assigned day', coverage: 'all' });
};

beforeEach(() => { process.env[GATE] = 'true'; setPolicy(2); });
afterAll(() => { delete process.env[GATE]; delete process.env.IRRIGATION_RESTRICTION_POLICY; });

describe('Monday plan: steps still due', () => {
  const due = visit('2026-06-13T18:00:00Z', water(0.25, '2026-06-16T20:00:00Z'));

  test('a one-off run comes first and takes its inches and one run out of the week', () => {
    const before = decide([]);
    const after = decide([due], { recent: true });
    expect(before.weekPlan).toMatchObject({ action: 'run', events: 2 });
    expect(after.weekPlan).toMatchObject({ action: 'run', events: 1, legalMaxEvents: 2 });
    expect(after.weekPlan.depthInches).toBeCloseTo(Math.min(0.75, before.weekPlan.needInches - 0.25), 2);
    expect(after.payload.week_plan).toMatch(/^From your lawn visit on Sat, Jun 13: put down about ¼ inch of water by Tue, Jun 16 at 4 PM, even on an off day\. This week: run/);
    expect(after.payload.week_plan).toMatch(/That is on top of the treatment watering\.$/);
    expect(after.payload.plan_note).not.toContain('Your area is limited');
  });

  test('with one permitted day the treatment is the week\'s watering', () => {
    setPolicy(1);
    const { weekPlan, payload } = decide([due], { recent: true });
    expect(weekPlan).toMatchObject({ action: 'hold', events: 0 });
    expect(payload.week_plan).toContain('That counts as your one watering this week. If the grass shows ');
    expect(payload.week_plan).not.toMatch(/skip your turf watering|no other watering is needed/);
    expect(payload.plan_heading).toBe('Your treatment watering is this week\'s run, Sam');
    expect(decide([due], { recent: true, schedule: { irrigation_system: null } }).payload.visit_watering).toMatch(/That counts as your one watering this week\.$/);
    const card = renderWeekPlanReport(weekPlan, {});
    expect(card.title).toBe('This week: your treatment watering is your run');
    expect(card.detail).toContain('put down about ¼ inch');
    expect(card.detail).not.toContain('has what it needs');
  });

  test('less than one real run left over is no run at all', () => {
    const { weekPlan } = decide([visit('2026-06-13T18:00:00Z', water(1, '2026-06-16T20:00:00Z'))], { recent: true });
    expect(weekPlan.needInches - 1).toBeLessThan(0.5);
    expect(weekPlan).toMatchObject({ action: 'hold', events: 0 });
    expect(renderWeekPlanReport(weekPlan, {}).title).toBe('This week: your treatment watering covers it');
  });

  test('a soak counts rain and regular watering, so the plan keeps its runs', () => {
    const before = decide([]);
    const after = decide([visit('2026-06-13T18:00:00Z', water(0.5, '2026-06-20T18:00:00Z', { longWindow: true }))], { recent: true });
    expect(after.weekPlan).toMatchObject({ action: 'run', events: before.weekPlan.events, depthInches: before.weekPlan.depthInches });
    expect(after.payload.week_plan).toContain('get about ½ inch of water by Sat, Jun 20 at 2 PM. Rain and regular watering count. This week: run');
    expect(after.payload.week_plan).toMatch(/That run counts toward the treatment watering\.$/);
  });

  test('a skip week never says skip beside water that is still due', () => {
    const { weekPlan, payload } = decide([visit('2026-12-26T21:00:00Z', water(0.5, '2027-01-02T21:00:00Z', { longWindow: true }))], { week: DEC, recent: true });
    expect(decide([], { week: DEC }).payload.week_plan).toContain('skip your turf watering');
    expect(weekPlan.action).toBe('hold');
    expect(payload.week_plan).not.toContain('skip your turf watering');
    expect(payload.week_plan).toContain('That covers this week');
  });

  test('an open hold is named by its clock time; one that has passed is left out', () => {
    const hold = { state: 'hold', holdUntil: at('2026-06-15T21:00:00Z'), holdUntilLabel: 'Mon 5 PM', holdUntilPlanLabel: 'Mon 5 PM', minutes: NO_MINUTES };
    expect(decide([visit('2026-06-14T21:00:00Z', hold)], { recent: true }).payload.week_plan)
      .toMatch(/^From your lawn visit on Sun, Jun 14: hold off until Mon, Jun 15 at 5 PM\. This week: run/);
    const both = { ...water(0.5, '2026-06-20T18:00:00Z', { longWindow: true }), ...hold, state: 'hold_then_water_in', holdUntil: at('2026-06-14T21:00:00Z') };
    expect(decide([visit('2026-06-13T21:00:00Z', both)], { recent: true }).payload.week_plan).not.toContain('hold off');
  });

  test('"until dry" outlives the clock half of the hold', () => {
    const timedAndDry = { state: 'hold', holdUntil: at('2026-06-14T21:00:00Z'), holdUntilLabel: 'Sun 5 PM', holdUntilPlanLabel: 'Sun 5 PM and the spray has dried', minutes: NO_MINUTES };
    const dryOnly = { state: 'hold', holdUntil: null, holdUntilLabel: 'today’s treatment has dried', holdUntilPlanLabel: 'the spray has dried', minutes: NO_MINUTES };
    for (const hold of [timedAndDry, dryOnly]) {
      expect(decide([visit('2026-06-13T18:00:00Z', hold)], { recent: true }).payload.week_plan).toMatch(/^From your lawn visit on Sat, Jun 13: let the treatment dry before you water\. This week: run/);
      expect(decide([visit('2026-06-10T18:00:00Z', hold)]).payload.week_plan).toMatch(/^This week: run/);
    }
  });

  test('a push stops once the first of the steps has passed', () => {
    const later = { waterInInches: 0.5, waterInBy: at('2026-06-20T18:00:00Z') };
    const { weekPlan } = decide([visit('2026-06-14T18:00:00Z', water(0.25, '2026-06-16T18:00:00Z', { later }))], { recent: true });
    expect(weekPlan.treatment.steps).toMatch(/by Tue, Jun 16 at 2 PM.*by Sat, Jun 20 at 2 PM/);
    expect(treatmentStillDue(weekPlan, new Date('2026-06-16T12:00:00Z'))).toBe(true);
    expect(treatmentStillDue(weekPlan, new Date('2026-06-17T12:00:00Z'))).toBe(false);
  });

  test('the same visit\'s report does not take a second run out of the plan', () => {
    const { weekPlan, decisionInputs, restriction } = decide([visit('2026-06-15T10:00:00Z', water(0.25, '2026-06-16T10:00:00Z'))], { recent: true });
    const snapshot = { plan: weekPlan, decisionInputs, restriction, weekEnding: JUNE.weekEnding };
    expect(weekPlan.events).toBe(1);
    expect(reportData.buildReportWeekPlan(snapshot, '2026-06-15').afterTreatment).toMatchObject({ title: 'This week: 30 minutes per turf zone', detail: expect.stringContaining('That is on top of the treatment watering.') });
    expect(reportData.buildReportWeekPlan(snapshot, '2026-06-17').afterTreatment.detail).toContain('No further turf runs this week.');
  });

  test('a zero-day watering ban shows the steps on the rain report, with no line against them', () => {
    setPolicy(0);
    const { templateKey, payload } = decide([due], { recent: true });
    expect(templateKey).toBe('irrigation.weekly_rain_report');
    expect(payload.visit_watering).toContain('put down about ¼ inch');
    expect(payload.verdict_callout).toBe('');
  });
});

describe('Monday plan: steps due last week', () => {
  const done = visit('2026-06-08T18:00:00Z', water(0.25, '2026-06-09T18:00:00Z'));

  test('a run adds to the water the lawn got, in the plan and in the email\'s own numbers', () => {
    const before = decide([]);
    const { decisionInputs, payload } = decide([done]);
    expect(decisionInputs.appliedInches).toBeCloseTo(before.decisionInputs.appliedInches + 0.25, 2);
    expect(payload.total_inches).toBe(`${Number((parseFloat(before.payload.total_inches) + 0.25).toFixed(2))}" (with 0.25" for your treatment)`);
    expect(payload.summary_line).toContain('If you watered in your Mon, Jun 8 treatment, that added about ¼ inch, and this plan counts it.');
  });

  test('it stands in for one run of last week\'s plan, never both', () => {
    const { decisionInputs, payload } = decide([done], { priorWeek: { events: 1, prescribedInches: 0.5 } });
    expect(decisionInputs.treatmentCreditInches).toBe(0);
    expect(decisionInputs.appliedInches).toBeCloseTo(0.6, 2);
    expect(payload.summary_line).toContain('stood in for one of last week\'s runs');
  });

  test('a run the rain had already cancelled is not taken off again', () => {
    const half = visit('2026-06-08T18:00:00Z', water(0.5, '2026-06-09T18:00:00Z'));
    const applied = (priorWeek) => decide([half], { rain: 0.6, priorWeek }).decisionInputs.appliedInches;
    expect(applied({ events: 1, prescribedInches: 0.75 })).toBeCloseTo(1.1, 2);
    expect(applied({ events: 2, prescribedInches: 1.5 })).toBeCloseTo(1.35, 2); // one run left, and the treatment stood in for it
  });

  test('a run last week\'s plan had already taken out is counted beside that plan\'s runs', () => {
    const monday = visit('2026-06-08T10:00:00Z', water(0.25, '2026-06-09T10:00:00Z'));
    const prior = { events: 1, prescribedInches: 0.75 };
    expect(decide([monday], { priorWeek: prior }).decisionInputs.appliedInches).toBeCloseTo(0.85, 2);
    expect(decide([monday], { priorWeek: { ...prior, countedVisitDate: '2026-06-08' } }).decisionInputs.appliedInches).toBeCloseTo(1.1, 2);
  });

  test('a soak adds only what rain and regular watering left short', () => {
    const soak = visit('2026-06-05T18:00:00Z', water(0.75, '2026-06-12T18:00:00Z', { longWindow: true }));
    expect(decide([soak], { rain: 1 }).decisionInputs.treatmentCreditInches).toBe(0);
    expect(decide([soak], { rain: 0.1, priorWeek: { events: 0, prescribedInches: 0 } }).decisionInputs.treatmentCreditInches).toBeCloseTo(0.65, 2);
  });

  test('a rain-sensor or older-than-last-week visit is not credited as a surplus', () => {
    expect(decide([visit('2026-06-01T18:00:00Z', water(0.25, '2026-06-02T18:00:00Z'))]).decisionInputs.treatmentCreditInches).toBe(0);
    const sensor = decide([visit('2026-06-08T18:00:00Z', water(3, '2026-06-09T18:00:00Z'))], { customer: { rain_sensor: true } });
    expect(sensor.weekPlan.action).toBe('run');
  });
});

describe('Monday email: when the visit cannot be used', () => {
  const NOTE = 'follow the watering note from your recent Waves lawn visit';
  const steps = water(0.25, '2026-06-16T20:00:00Z');

  test.each([
    ['the text was not sent', [visit('2026-06-13T18:00:00Z', steps, { notes: { lawnWateringFreeze: { wateringInstruction: steps } } })], {}],
    ['the visit was at another home', [visit('2026-06-13T18:00:00Z', steps, { same_home: false })], {}],
    ['the customer has moved since', [visit('2026-06-13T18:00:00Z', steps)], { irrigation_home_changed_at: '2026-06-14T18:00:00Z' }],
    ['the steps are unknown', [visit('2026-06-13T18:00:00Z', { state: null })], {}],
    ['a run was due since the week ended', [visit('2026-06-14T10:00:00Z', water(0.25, '2026-06-15T10:00:00Z'))], {}],
    ['two visits both have steps due', [visit('2026-06-13T18:00:00Z', steps), visit('2026-06-12T18:00:00Z', steps)], {}],
  ])('keeps today\'s note when %s', (_name, visits, customer) => {
    const { templateKey, payload } = decide(visits, { recent: true, customer });
    expect(templateKey).toBe('irrigation.weekly_rain_report');
    expect(payload.verdict_callout).toContain(NOTE);
    expect(payload.visit_watering).toBe('');
  });

  test('gate off: the same decision as before the steps were read', () => {
    delete process.env[GATE];
    const strip = ({ row, ...decision }) => { delete decision.payload.visit_watering; return decision; };
    const due = [visit('2026-06-13T18:00:00Z', steps)];
    expect(strip(decide(due))).toEqual(strip(decide([])));
    expect(decide(due, { recent: true }).payload.verdict_callout).toContain(NOTE);
  });

  test('a visit that asked for no change gets the normal plan', () => {
    const { templateKey, payload } = decide([visit('2026-06-13T18:00:00Z', { state: 'none' })], { recent: true });
    expect(templateKey).toBe('irrigation.weekly_plan');
    expect(payload.week_plan).toMatch(/^This week: run/);
  });
});

describe('Monday email: rain since the visit', () => {
  const read = async (visits, stamp) => {
    const spy = jest.spyOn(reportData, 'lawnWaterInRainStamp').mockResolvedValue(stamp);
    const { lawn_watering_visits: answered } = await withRainAnswers({ lawn_watering_visits: visits });
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    return { answered, calls };
  };
  const due = visit('2026-06-13T18:00:00Z', water(0.25, '2026-06-16T20:00:00Z'));
  const done = visit('2026-06-08T18:00:00Z', water(0.25, '2026-06-09T18:00:00Z'));

  test('rain that watered it in leaves no step to do and no water to add', async () => {
    const { answered } = await read([due, done], ':wir=c');
    const { weekPlan, decisionInputs } = decide(answered, { recent: true });
    expect(weekPlan.treatment).toBeUndefined();
    expect(weekPlan.events).toBe(2);
    expect(decisionInputs.treatmentCreditInches).toBe(0);
  });

  test('not enough rain, or none read, keeps the steps', async () => {
    const { answered } = await read([due], ':wir=err1234');
    expect(decide(answered, { recent: true }).weekPlan.treatment.inches).toBe(0.25);
  });

  test('asks only about a texted visit that wants water, and never with the gate off', async () => {
    expect((await read([visit('2026-06-13T18:00:00Z', { state: 'none' }), { ...due, same_home: false }], '')).calls).toBe(0);
    delete process.env[GATE];
    expect((await read([due], ':wir=c')).calls).toBe(0);
  });
});

describe('rain report: no schedule on file', () => {
  const none = { irrigation_system: null };
  const soak = visit('2026-12-26T21:00:00Z', water(0.5, '2027-01-02T21:00:00Z', { longWindow: true }));

  test('the steps get their own box and cover a cool week', () => {
    const { payload } = decide([soak], { week: DEC, schedule: none, recent: true });
    expect(payload.visit_watering).toBe('From your lawn visit on Sat, Dec 26: get about ½ inch of water by Sat, Jan 2 at 4 PM. Rain and regular watering count. That covers this week, so no other watering is needed.');
    expect(payload.verdict_callout).toBe('');
  });

  test('no change needed: the usual line, no box', () => {
    const { payload } = decide([visit('2026-12-26T21:00:00Z', { state: 'none' })], { week: DEC, schedule: none, recent: true });
    expect(payload.visit_watering).toBe('');
    expect(payload.verdict_callout).toMatch(/^This week: (run one|skip)/);
  });

  test('water due last week can tip the week to a skip, and says so', () => {
    const done = visit('2026-06-08T18:00:00Z', water(0.75, '2026-06-09T18:00:00Z'));
    const target = Number(decide([], { schedule: none }).payload.target_inches);
    const { payload } = decide([done], { schedule: none, rain: target - 0.5 });
    expect(payload.verdict_callout).toContain('and your treatment watering (0.75", if you did it) already covered');
    expect(decide([], { schedule: none, rain: target - 0.5 }).payload.verdict_callout).toContain('run one normal watering cycle');
  });

  test('new sod keeps its own line', () => {
    const { payload } = decide([soak], { week: DEC, schedule: none, recent: true, customer: { sod_laid_on: '2026-12-10' } });
    expect(payload.verdict_callout).toContain('new-sod watering schedule');
    expect(payload.visit_watering).not.toContain('no other watering');
  });
});

describe('a published plan replays from its own steps', () => {
  const due = visit('2026-06-13T18:00:00Z', water(0.25, '2026-06-16T20:00:00Z'));
  const publish = () => {
    const decision = decide([due], { recent: true });
    const snapshot = JSON.parse(JSON.stringify({ plan: decision.weekPlan, decisionInputs: decision.decisionInputs, restriction: decision.restriction, planAsOf: JUNE.now, weekEnding: JUNE.weekEnding }));
    return { decision, snapshot, row: decision.row };
  };

  test('same words after the gate goes off and after the visit is edited', () => {
    const { decision, snapshot, row } = publish();
    delete process.env[GATE];
    const edited = { ...row, lawn_watering_visits: [visit('2026-06-13T18:00:00Z', water(0.5, '2026-06-17T20:00:00Z'))] };
    expect(replayWeekPlanForCustomer(snapshot, edited).payload.week_plan).toBe(decision.payload.week_plan);
  });

  test('a newer visit withholds it, as before', () => {
    const { snapshot, row } = publish();
    const newer = visit('2026-06-16T18:00:00Z', water(0.25, '2026-06-17T18:00:00Z'));
    expect(replayWeekPlanForCustomer(snapshot, { ...row, lawn_watering_visits: [newer, due] })).toBeNull();
  });
});

describe('service report email', () => {
  const instruction = {
    ...water(0.5, '2027-01-02T21:00:00Z', { longWindow: true }), state: 'hold_then_water_in', completedAt: at('2026-12-26T21:00:00Z'),
    holdUntil: at('2026-12-27T22:00:00Z'), holdUntilLabel: 'Sun 5 PM', holdUntilPlanLabel: 'Sun 5 PM',
  };
  const now = new Date('2026-12-26T21:10:00Z');

  test('the approved wording', async () => {
    expect(await reportEmailWatering('r1', instruction, now)).toBe('Watering: hold off until Sun, Dec 27 at 5 PM. Then get about ½ inch of water by Sat, Jan 2 at 4 PM. Rain and regular watering count.');
  });

  test('blank (no box) with the gate off, no instruction, no change needed, or every step past', async () => {
    expect(await reportEmailWatering('r1', null, now)).toBe('');
    expect(await reportEmailWatering('r1', { state: 'none' }, now)).toBe('');
    expect(await reportEmailWatering('r1', instruction, new Date('2027-01-05T12:00:00Z'))).toBe('');
    delete process.env[GATE];
    expect(await reportEmailWatering('r1', instruction, now)).toBe('');
  });

  test('a run carries the minutes of the text', async () => {
    const run = { ...water(0.25, '2026-12-27T21:00:00Z'), amountOnly: false, minutes: { ...NO_MINUTES, spray: 15 } };
    expect(await reportEmailWatering('r1', run, now)).toBe('Watering: put down about ¼ inch of water by Sun, Dec 27 at 4 PM (about 15 min per zone), even on an off day.');
  });

  test('rain that watered it in ends the water step, never the hold', async () => {
    const stamp = jest.spyOn(reportData, 'lawnWaterInRainStamp').mockResolvedValue(':wir=c');
    expect(await reportEmailWatering('r1', instruction, now)).toBe('Watering: hold off until Sun, Dec 27 at 5 PM.');
    expect(await reportEmailWatering('r1', { ...instruction, state: 'water_in' }, now)).toBe('');
    stamp.mockResolvedValue(':wir=a');
    expect(await reportEmailWatering('r1', instruction, now)).toContain('about ½ inch');
    stamp.mockRestore();
  });
});
