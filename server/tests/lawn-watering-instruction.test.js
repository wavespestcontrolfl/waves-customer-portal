// Watering instruction writer (lawn report rebuild P2). Pure module: per-product
// rules + completion time + the customer's runtime facts in, one instruction out.
// Synthetic data only.

const { buildWateringInstruction, composeBannerLines, _private } = require('../services/service-report/lawn-watering-instruction');
const { findBannedCustomerCopy } = require('../services/service-report/activity-indicators');
const { reentrySafetyClaimFinding } = require('../services/content/content-guardrails');

// 2026-09-30 14:40 ET (EDT, UTC-4).
const COMPLETED = '2026-09-30T18:40:00Z';

const HOLD = (hours = 24, source = 'label') => ({ mode: 'hold', hold_hours: hours, source });
const WATER_IN = (over = {}) => ({ mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'default', ...over });
const NONE = (source = 'label') => ({ mode: 'none', source });
// A water-in window long enough to sit after a 24 h hold without re-anchoring (rule C: the deadline is completion + the window while the hold ends before it).
const LATE = (over = {}) => WATER_IN({ water_in_by_hours: 72, ...over });

const build = (rules, extra = {}) => buildWateringInstruction({ rules, completedAt: COMPLETED, ...extra });

const WITH_PLAN = { hasWeekPlan: true, planRunInches: 0.5 };

function expectCleanCopy(instruction) {
  // The frozen lines, and the same lines as composed on a render that has a plan.
  for (const line of [...instruction.lines, ...composeBannerLines(instruction, WITH_PLAN)]) {
    expect(findBannedCustomerCopy(line)).toEqual([]);
    expect(reentrySafetyClaimFinding(line)).toBeFalsy();
    // No probabilities, no county language, no drying / keep-off phrasing.
    expect(line).not.toMatch(/%|percent|chance|ordinance|county|blackout|hose|\bdry\b|\bwait\b|keep\b.*\boff\b|stay off/i);
  }
  expect(instruction.lines.length).toBeLessThanOrEqual(3);
}

describe('mixed-visit matrix', () => {
  test('hold alone', () => {
    const r = build([HOLD(24)]);
    expect(r.state).toBe('hold');
    // Frozen lines are treatment-only; the plan sentence is composed per render.
    expect(r.lines).toEqual([
      'Skip your turf watering until Fri 4 AM.',
      'That gives today’s treatment time to work.',
    ]);
    expect(composeBannerLines(r, WITH_PLAN)).toEqual([...r.lines, 'Then follow this week’s plan below.']);
    expect(r.holdUntil).toBe('2026-10-02T08:00:00.000Z');
    expect(r.waterInBy).toBeNull();
    expect(r.ruleSource).toBe('label');
    expectCleanCopy(r);
  });

  test('hold without a weekly plan on THIS render has no plan sentence', () => {
    expect(composeBannerLines(build([HOLD(24)]), { hasWeekPlan: false })).toHaveLength(2);
    expect(composeBannerLines(build([HOLD(24)]))).toHaveLength(2);
  });

  test('water-in alone: deadline rounds DOWN, runs on a non-permitted day, no rain talk', () => {
    const r = build([WATER_IN()], { runtime: { headTypes: ['rotor'] } });
    expect(r.state).toBe('water_in');
    expect(r.waterInBy).toBe('2026-10-01T18:00:00.000Z'); // 2 PM, not 3 PM
    expect(r.lines).toEqual([
      'Water in today’s treatment by Thu 2 PM.',
      'Run each zone about 40 minutes.',
      'Run it even if it is not your usual day.',
    ]);
    expect(r.ruleSource).toBe('default');
    expectCleanCopy(r);
  });

  test('hold + water-in (rule C): a hold that ends before the deadline keeps the completion-anchored deadline', () => {
    const r = build([HOLD(6), WATER_IN()], { runtime: { headTypes: ['spray'] } });
    expect(r.state).toBe('hold_then_water_in');
    expect(r.holdUntil).toBe('2026-10-01T08:00:00.000Z'); // ends 9 PM ET, printed as Thu 4 AM
    expect(r.waterInBy).toBe('2026-10-01T18:00:00.000Z'); // completion + 24 h, floored: Thu 2 PM
    expect(r.lines).toEqual([
      'Skip your turf watering until Thu 4 AM.',
      'After that, water in today’s treatment by Thu 2 PM: run each zone about 15 minutes.',
      'Run it even if it is not your usual day.',
    ]);
    expect(r.expiresAt).toBe(r.waterInBy);
    // Weakest provenance among the rules that drive the instruction.
    expect(r.ruleSource).toBe('default');
    expectCleanCopy(r);
  });

  test('hold + water-in (rule C): a timed hold that reaches the deadline is followed by the water-in: hold end + the window (owner 2026-10-09)', () => {
    // 24 h hold ends Thu 3 PM (2:40 PM rounded up); the 24 h window then runs from there: Fri 3 PM.
    const r = build([HOLD(24), WATER_IN()], { runtime: { headTypes: ['rotor'] } });
    expect(r.state).toBe('hold_then_water_in');
    expect(r.holdUntil).toBe('2026-10-02T08:00:00.000Z');
    expect(r.waterInBy).toBe('2026-10-02T19:00:00.000Z');
    expect(r.lines).toEqual([
      'Skip your turf watering until Fri 4 AM.',
      'After that, water in today’s treatment by Fri 3 PM: run each zone about 40 minutes.',
      'Run it even if it is not your usual day.',
    ]);
    expect(r.expiresAt).toBe(r.waterInBy);
    expectCleanCopy(r);

    expect(build([HOLD(48), WATER_IN()])).toMatchObject({ state: 'hold_then_water_in', holdUntil: '2026-10-03T08:00:00.000Z', waterInBy: '2026-10-03T19:00:00.000Z', waterInByLabel: 'Sat 3 PM' });
    // A short window keeps its minute precision from the hold end.
    expect(build([HOLD(24), WATER_IN({ water_in_by_hours: 1 })])).toMatchObject({ waterInBy: '2026-10-01T20:00:00.000Z', waterInByLabel: 'Thu 4 PM' });
    // Six or more days out names the date.
    expect(build([HOLD(72), LATE()])).toMatchObject({ holdUntil: '2026-10-04T08:00:00.000Z', waterInBy: '2026-10-06T19:00:00.000Z', waterInByLabel: 'Tue, Oct 6 at 3 PM' });
    // Just inside the window: no re-anchoring, the completion-anchored deadline.
    expect(build([HOLD(22), WATER_IN()])).toMatchObject({ state: 'hold_then_water_in', waterInBy: '2026-10-01T18:00:00.000Z' });
  });

  test('rule C: a 24 h hold beside a same-day water-in (Dylox) is still no claim: the run cannot fit the completion day', () => {
    for (const rules of [[HOLD(24), WATER_IN({ water_in_same_day: true })], [HOLD(12), WATER_IN({ water_in_same_day: true })]]) {
      const r = build(rules);
      expect(r.state).toBeNull();
      expect(r.lines).toEqual([]);
      expect(r.waterInBy).toBeNull();
    }
  });

  test('a 24 h hold with a 72 h window keeps the completion-anchored deadline', () => {
    const r = build([HOLD(24), LATE()]);
    expect(r.state).toBe('hold_then_water_in');
    expect(r.holdUntil).toBe('2026-10-02T08:00:00.000Z');
    expect(r.waterInBy).toBe('2026-10-03T18:00:00.000Z'); // completion + 72 h, floored
  });

  test('hold + none is a plain hold; the none product contributes nothing', () => {
    const r = build([HOLD(24), NONE()]);
    expect(r.state).toBe('hold');
    expect(r.ruleSource).toBe('label');
  });

  test('two holds take the longer; two water-ins take the deeper depth and the earlier deadline', () => {
    expect(build([HOLD(24), HOLD(48)]).holdUntil).toBe('2026-10-03T08:00:00.000Z');
    const r = build([WATER_IN({ water_in_inches: 0.25, water_in_by_hours: 48 }), WATER_IN({ water_in_inches: 0.5, water_in_by_hours: 12 })], { runtime: { headTypes: ['spray'] } });
    expect(r.waterInBy).toBe('2026-10-01T06:00:00.000Z'); // 2:40 PM + 12 h = 2:40 AM, floored: Thu 2 AM ET
    expect(r.minutes.spray).toBe(30); // 0.5 in scales 15 -> 30
    expect(r.lines[0]).toBe('Water in today’s treatment by Thu 2 AM.');
  });

  test('rule A: any product with no rule -> no claim; no other product may force a direction', () => {
    for (const rules of [[null, HOLD(24)], [null, WATER_IN()], [HOLD(24), null], [{ name: 'Talak', rule: null }, { name: 'Fertilizer', rule: WATER_IN() }], [{ mode: 'sometimes' }, HOLD(24)], [null, HOLD(6), WATER_IN()]]) {
      const r = build(rules);
      expect(r.state).toBeNull();
      expect(r.lines).toEqual([]);
    }
    // The products are still reported, so the unresolved one is visible.
    expect(build([{ name: 'Talak', rule: null }, { name: 'Fertilizer', rule: WATER_IN() }]).products).toEqual([
      { name: 'Talak', mode: null, source: null }, { name: 'Fertilizer', mode: 'water_in', source: 'default' },
    ]);
  });

  test('no claim (state null) when nothing forces hold or water-in and any product is unresolved', () => {
    for (const rules of [[null], [null, NONE()], [], undefined]) {
      const r = build(rules);
      expect(r.state).toBeNull();
      expect(r.lines).toEqual([]);
    }
  });

  test('none is a positive claim: every product resolved AND at least one label/owner sourced', () => {
    const r = build([NONE('label'), NONE('default')]);
    expect(r.state).toBe('none');
    expect(r.lines).toEqual(['No watering change from today’s treatment.']);
    expect(composeBannerLines(r, WITH_PLAN)).toEqual(['No watering change from today’s treatment.', 'Follow this week’s plan below.']);
    expectCleanCopy(r);
    expect(build([NONE('owner')]).state).toBe('none');
    // Defaults alone never assert "no change".
    expect(build([NONE('default'), NONE('default')]).state).toBeNull();
    // An unresolved product blocks it.
    expect(build([NONE('label'), null]).state).toBeNull();
  });

  test('records the completion instant the lines are anchored to (the watering text checks freshness against it)', () => {
    expect(build([HOLD(24)]).completedAt).toBe(new Date(COMPLETED).toISOString());
  });

  test('completedAt missing or invalid -> no claim at all', () => {
    for (const completedAt of [null, undefined, '', 'not a date']) {
      const r = buildWateringInstruction({ rules: [HOLD(24)], completedAt });
      expect(r.state).toBeNull();
      expect(r.lines).toEqual([]);
      expect(r.holdUntil).toBeNull();
    }
  });

  test('accepts { name, rule } entries and reports each product', () => {
    const r = build([{ name: 'Celsius WG', rule: HOLD(24) }, { name: 'K-Flow', rule: null }]);
    expect(r.state).toBeNull(); // rule A: K-Flow has no rule
    const ok = build([{ name: 'Celsius WG', rule: HOLD(24) }, { name: 'K-Flow', rule: NONE() }]);
    expect(ok.state).toBe('hold');
    expect(ok.products).toEqual([
      { name: 'Celsius WG', mode: 'hold', source: 'label' },
      { name: 'K-Flow', mode: 'none', source: 'label' },
    ]);
    expect(r.products).toEqual([
      { name: 'Celsius WG', mode: 'hold', source: 'label' },
      { name: 'K-Flow', mode: null, source: null },
    ]);
  });

  test('ruleSource: label, owner, default (weakest driving rule wins)', () => {
    expect(build([HOLD(24, 'label')]).ruleSource).toBe('label');
    expect(build([HOLD(24, 'owner')]).ruleSource).toBe('owner');
    expect(build([HOLD(24, 'label'), HOLD(24, 'owner')]).ruleSource).toBe('owner');
    expect(build([HOLD(6, 'label'), WATER_IN({ source: 'default' })]).ruleSource).toBe('default');
    // A none product never lowers the provenance of the rules that drive the state.
    expect(build([HOLD(24, 'label'), NONE('default')]).ruleSource).toBe('label');
  });
});

describe('hold end: printed as the first 4 AM ET at or after it (owner 2026-12-30)', () => {
  test('rounds up, never down', () => {
    const r = buildWateringInstruction({ rules: [HOLD(24)], completedAt: '2026-09-30T18:00:00Z' });
    expect(r.holdUntil).toBe('2026-10-02T08:00:00.000Z');
    expect(r.holdEndsAt).toBe('2026-10-01T18:00:00.000Z'); // its own end, already on the hour: kept
    expect(r.lines[0]).toBe('Skip your turf watering until Fri 4 AM.');
    const r2 = buildWateringInstruction({ rules: [HOLD(24)], completedAt: '2026-09-30T18:00:01Z' });
    expect(r2.holdEndsAt).toBe('2026-10-01T19:00:00.000Z');
    expect(r2.lines[0]).toBe('Skip your turf watering until Fri 4 AM.');
  });

  test('a hold that ends the same day still starts watering the next morning, never that evening', () => {
    const evening = buildWateringInstruction({ rules: [HOLD(4)], completedAt: '2026-09-30T20:10:00Z' }); // 4:10 PM ET + 4 h
    expect(evening.lines[0]).toBe('Skip your turf watering until Thu 4 AM.');
    const afternoon = buildWateringInstruction({ rules: [HOLD(2)], completedAt: '2026-09-30T14:10:00Z' }); // 10:10 AM ET + 2 h
    expect(afternoon.lines[0]).toBe('Skip your turf watering until Thu 4 AM.');
    const nextDay = buildWateringInstruction({ rules: [HOLD(48)], completedAt: COMPLETED });
    expect(nextDay.lines[0]).toBe('Skip your turf watering until Sat 4 AM.');
  });

  test('the ET date, not the UTC date, decides the morning (visit after 8 PM ET is already the next UTC day)', () => {
    // 9:30 PM ET Sep 30 = 01:30 UTC Oct 1; +1 h = 11 PM ET, same ET day.
    const r = buildWateringInstruction({ rules: [HOLD(1)], completedAt: '2026-10-01T01:30:00Z' });
    expect(r.lines[0]).toBe('Skip your turf watering until Thu 4 AM.');
  });

  test('a hold that ends after midnight and before 4 AM uses that same morning', () => {
    const r = buildWateringInstruction({ rules: [HOLD(3)], completedAt: '2026-10-01T01:30:00Z' }); // 9:30 PM ET + 3 h = 12:30 AM -> 1 AM Thu
    expect(r.lines[0]).toBe('Skip your turf watering until Thu 4 AM.');
  });

  test('DST: 4 AM is the ET wall clock on both sides of a change', () => {
    // Sat 2026-10-31 3 PM EDT + 24 h crosses the 2026-11-01 fall-back: 2 PM EST Sun.
    const r = buildWateringInstruction({ rules: [HOLD(24)], completedAt: '2026-10-31T19:00:00Z' });
    expect(r.holdEndsAt).toBe('2026-11-01T19:00:00.000Z');
    expect(r.holdUntil).toBe('2026-11-02T09:00:00.000Z');
    expect(r.lines[0]).toBe('Skip your turf watering until Mon 4 AM.');
    // Spring forward 2027-03-14: Sat 3 PM EST + 24 h = Sun 4 PM EDT.
    const s = buildWateringInstruction({ rules: [HOLD(24)], completedAt: '2027-03-13T20:00:00Z' });
    expect(s.holdUntil).toBe('2027-03-15T08:00:00.000Z');
    expect(s.lines[0]).toBe('Skip your turf watering until Mon 4 AM.');
  });

  test('helpers round on the absolute hour', () => {
    const d = new Date('2026-09-30T18:40:00Z');
    expect(_private.ceilToHour(d).toISOString()).toBe('2026-09-30T19:00:00.000Z');
    expect(_private.floorToHour(d).toISOString()).toBe('2026-09-30T18:00:00.000Z');
  });
});

describe('rule D: a pre-emergent window over 7 days follows the label (owner 2026-10-09)', () => {
  // Stonewall: "at least 0.5 inch of rainfall or irrigation within 14 days".
  const PRE_EM = () => WATER_IN({ water_in_inches: 0.5, water_in_by_hours: 336, source: 'label' });
  const ARENA = () => WATER_IN({ water_in_inches: 0.25, water_in_by_hours: 24, source: 'label' });
  const CELSIUS = () => ({ mode: 'hold', hold_hours: 24, hold_until: 'dry', source: 'owner' });
  const ROTOR = { runtime: { headTypes: ['rotor'] } };

  test('alone: no one-off run and no minutes, even on rotors; rain and the regular schedule count', () => {
    const r = build([PRE_EM()], ROTOR);
    expect(r).toMatchObject({ state: 'water_in', longWindow: true, waterInInches: 0.5, waterInBy: '2026-10-14T18:00:00.000Z', waterInByLabel: 'Wed, Oct 14 at 2 PM' });
    expect(r.minutes).toEqual({ spray: null, rotor: null, unknown: false, measured: null });
    expect(r.lines).toEqual([
      'Today’s treatment needs about ½ inch of water by Wed, Oct 14 at 2 PM.',
      'Rain and your regular watering both count.',
    ]);
    expect(r.lines.join(' ')).not.toMatch(/minutes|usual day/);
    // A plan on the render never swaps in the partial-credit line.
    expect(composeBannerLines(r, WITH_PLAN)).toEqual(r.lines);
    expectCleanCopy(r);
  });

  test('after the 24-hour post-emergent hold: the hold stays, then the label window', () => {
    const r = build([CELSIUS(), PRE_EM()], ROTOR);
    expect(r).toMatchObject({ state: 'hold_then_water_in', longWindow: true, holdUntil: '2026-10-02T08:00:00.000Z', waterInBy: '2026-10-14T18:00:00.000Z' });
    expect(r.lines).toEqual([
      'Skip your turf watering until Fri 4 AM.',
      'Today’s treatment then needs about ½ inch of water by Wed, Oct 14 at 2 PM.',
      'Rain and your regular watering both count.',
    ]);
    expectCleanCopy(r);
  });

  test('never merges with a short water-in: Arena keeps its quarter inch in 24 hours (no 80-minute run), the 14-day total follows', () => {
    const r = build([ARENA(), PRE_EM()], ROTOR);
    expect(r).toMatchObject({ state: 'water_in', waterInInches: 0.25, waterInBy: '2026-10-01T18:00:00.000Z' });
    expect(r).not.toHaveProperty('longWindow');
    expect(r.minutes.rotor).toBe(40);
    expect(r.lines).toEqual([
      'Water in today’s treatment by Thu 2 PM.',
      'Run each zone about 40 minutes.',
      'Run it even if it is not your usual day.',
      'In all, it needs about ½ inch of water by Wed, Oct 14 at 2 PM. Rain and your regular watering both count.',
    ]);
    // The live banner stays until the long deadline, not the short one.
    expect(r.expiresAt).toBe('2026-10-14T18:00:00.000Z');
    expect(build([HOLD(24), ARENA(), PRE_EM()]).expiresAt).toBe('2026-10-14T18:00:00.000Z');
  });

  test('the October visit: Celsius hold, Arena water-in after it, the Stonewall total last', () => {
    const r = build([CELSIUS(), ARENA(), PRE_EM()], ROTOR);
    expect(r).toMatchObject({ state: 'hold_then_water_in', waterInInches: 0.25, holdUntil: '2026-10-02T08:00:00.000Z', waterInBy: '2026-10-02T19:00:00.000Z' });
    expect(r.lines).toEqual([
      'Skip your turf watering until Fri 4 AM.',
      'After that, water in today’s treatment by Fri 3 PM: run each zone about 40 minutes.',
      'Run it even if it is not your usual day.',
      'In all, it needs about ½ inch of water by Wed, Oct 14 at 2 PM. Rain and your regular watering both count.',
    ]);
    // Amount only when no setup is on file.
    const plain = build([CELSIUS(), ARENA(), PRE_EM()], { plainWhenNoSetup: true });
    expect(plain.lines[1]).toBe('After that, water in today’s treatment with about ¼ inch by Fri 3 PM.');
  });

  test('a short water-in beside the 14-day one: from the short deadline the banner says only the long line (codex P1 #6259)', () => {
    const LONG_ONLY = [
      'Today’s treatment needs about ½ inch of water by Wed, Oct 14 at 2 PM.',
      'Rain and your regular watering both count.',
    ];
    // The long water-in's own amount and deadline (the rain check reads them).
    const LONG_FACTS = { waterInInches: 0.5, waterInBy: '2026-10-14T18:00:00.000Z' };
    // No hold, and a timed hold (over before the short deadline): the long line as on a long-only visit.
    expect(build([ARENA(), PRE_EM()], ROTOR).later).toEqual({ at: '2026-10-01T18:00:00.000Z', state: 'water_in', ...LONG_FACTS, lines: LONG_ONLY });
    const timed = build([HOLD(24), ARENA(), PRE_EM()], ROTOR);
    expect(timed.later).toEqual({ at: timed.waterInBy, state: 'water_in', ...LONG_FACTS, lines: LONG_ONLY });
    expect(Date.parse(timed.later.at)).toBeGreaterThanOrEqual(Date.parse(timed.holdUntil));
    // A hold that waits for drying is printed as a 4 AM too, so it is over by then as well.
    const dry = build([CELSIUS(), ARENA(), PRE_EM()], ROTOR);
    expect(dry.later).toEqual({
      at: '2026-10-02T19:00:00.000Z',
      state: 'water_in',
      ...LONG_FACTS,
      lines: LONG_ONLY,
    });
    expect(dry.later.lines.join(' ')).not.toMatch(/minutes|usual day|Fri 3 PM|Thu 3 PM/);
    // One water-in only (short or long): nothing changes part-way, so there is no later phase.
    expect(build([ARENA()], ROTOR)).not.toHaveProperty('later');
    expect(build([PRE_EM()], ROTOR)).not.toHaveProperty('later');
    expect(build([CELSIUS(), PRE_EM()], ROTOR)).not.toHaveProperty('later');
  });

  test('a window of 7 days or less is still a short water-in', () => {
    const r = build([WATER_IN({ water_in_inches: 0.5, water_in_by_hours: 168 })], ROTOR);
    expect(r).not.toHaveProperty('longWindow');
    expect(r.lines[1]).toBe('Run each zone about 80 minutes.');
  });

  test('a product with no rule still makes the whole visit no claim (rule A)', () => {
    expect(build([PRE_EM(), null]).state).toBeNull();
  });
});

describe('minutes ladder (a sprinkler system is never assumed absent)', () => {
  const waterIn = (runtime, over = {}) => build([WATER_IN(over)], { runtime });

  test('measured: typed weekly inches + run minutes + days + one head type', () => {
    // 1.5 in/week over 30 min x 2 days = 1.5 in/hr; 0.25 in -> 10 minutes.
    const r = waterIn({ explicitInchesPerWeek: 1.5, runMinutes: 30, wateringDays: ['Mon', 'Thu'], headTypes: ['spray'] });
    expect(r.minutes).toEqual({ spray: null, rotor: null, unknown: false, measured: 10 });
    expect(r.lines[1]).toBe('Run each zone about 10 minutes.');
    expectCleanCopy(r);
  });

  test('measured wins over the head-type table', () => {
    // rate 0.9 in/hr (0.9 in over 30 min x 2 days x ... = 0.9/(0.5*2)=0.9): 0.25 -> 17 minutes, not 40 (rotor table).
    const r = waterIn({ explicitInchesPerWeek: 0.9, runMinutes: 30, wateringDays: ['Mon', 'Thu'], headTypes: ['rotor'] });
    expect(r.minutes.measured).toBe(17);
    expect(r.minutes.rotor).toBeNull();
  });

  test('typed inches without run minutes fall through to the head-type table', () => {
    const r = waterIn({ explicitInchesPerWeek: 1.5, headTypes: ['rotor'] });
    expect(r.minutes).toEqual({ spray: null, rotor: 40, unknown: false, measured: null });
  });

  test('spray heads on file: 15 minutes; run minutes alone do not change the table', () => {
    const r = waterIn({ runMinutes: 20, wateringDays: ['Mon'], headTypes: ['spray'] });
    expect(r.minutes).toEqual({ spray: 15, rotor: null, unknown: false, measured: null });
    expect(r.lines[1]).toBe('Run each zone about 15 minutes.');
  });

  test('rotor heads on file: 40 minutes', () => {
    const r = waterIn({ headTypes: ['rotor'] });
    expect(r.minutes).toEqual({ spray: null, rotor: 40, unknown: false, measured: null });
    expect(r.lines[1]).toBe('Run each zone about 40 minutes.');
  });

  test('drip alongside one turf head type still uses that head type', () => {
    expect(waterIn({ headTypes: ['spray', 'drip'] }).minutes.spray).toBe(15);
  });

  test('mixed spray and rotor: both figures, by zone type', () => {
    const r = waterIn({ headTypes: ['spray', 'rotor'] });
    expect(r.minutes).toEqual({ spray: 15, rotor: 40, unknown: false, measured: null });
    expect(r.lines[1]).toBe('Run spray zones about 15 minutes and rotor zones about 40 minutes.');
    expectCleanCopy(r);
  });

  test('nothing on file: both generic figures (never "no system")', () => {
    for (const runtime of [null, undefined, {}, { runMinutes: null, headTypes: [], systemOn: null }]) {
      const r = waterIn(runtime);
      expect(r.minutes).toEqual({ spray: 15, rotor: 40, unknown: false, measured: null });
      expect(r.lines[1]).toBe('Run spray heads about 15 minutes a zone and rotors about 40 minutes.');
      expect(r.lines.join(' ')).not.toMatch(/no sprinkler|don.t have a sprinkler|no system/i);
    }
  });

  test('a moved home (runtime unconfirmed) is treated as nothing on file, even with data', () => {
    const r = waterIn({ unconfirmed: true, explicitInchesPerWeek: 1.5, runMinutes: 30, wateringDays: ['Mon', 'Thu'], headTypes: ['rotor'] });
    expect(r.minutes).toEqual({ spray: 15, rotor: 40, unknown: false, measured: null });
  });

  test('a head type on file but unusable (drip only, unrecognized): one full cycle', () => {
    for (const runtime of [{ headTypes: ['drip'] }, { headTypes: ['mystery'] }, { headTypes: ['spray', 'mystery'] }]) {
      const r = waterIn(runtime);
      expect(r.minutes).toEqual({ spray: null, rotor: null, unknown: true, measured: null });
      expect(r.lines[1]).toBe('Run one full cycle on each turf zone.');
    }
  });

  test('no flag ever means "no system": irrigation_system false / true / null never change the copy', () => {
    // A pre-toggle row (the column used to default to false) with a head type on file: the head ladder.
    for (const systemOn of [false, true, null, undefined]) {
      const withRotor = waterIn({ systemOn, headTypes: ['rotor'] });
      expect(withRotor.lines[1]).toBe('Run each zone about 40 minutes.');
      expect(withRotor.minutes).toEqual({ spray: null, rotor: 40, unknown: false, measured: null });
      // No head type on file: the generic both-figures line, whatever the flag says.
      const bare = waterIn({ systemOn });
      expect(bare.lines[1]).toBe('Run spray heads about 15 minutes a zone and rotors about 40 minutes.');
      expect(bare.minutes).toEqual({ spray: 15, rotor: 40, unknown: false, measured: null });
    }
    // Run minutes with no head type are not a head type either.
    expect(waterIn({ runMinutes: 20 }).lines[1]).toBe('Run spray heads about 15 minutes a zone and rotors about 40 minutes.');
  });

  test('other depths scale linearly, rounded to 5', () => {
    expect(waterIn({ headTypes: ['spray'] }, { water_in_inches: 0.5 }).minutes.spray).toBe(30);
    expect(waterIn({ headTypes: ['rotor'] }, { water_in_inches: 0.5 }).minutes.rotor).toBe(80);
    expect(waterIn({ headTypes: ['spray'] }, { water_in_inches: 0.75 }).minutes.spray).toBe(45);
  });

  test('hold then water-in prints the same ladder', () => {
    const r = build([HOLD(6), WATER_IN()], { runtime: { headTypes: ['spray', 'rotor'] } });
    expect(r.lines[1]).toBe('After that, water in today’s treatment by Thu 2 PM: run spray zones about 15 minutes and rotor zones about 40 minutes.');
    expectCleanCopy(r);
    const flagOff = build([HOLD(6), WATER_IN()], { runtime: { systemOn: false, headTypes: ['rotor'] } });
    expect(flagOff.lines[1]).toBe('After that, water in today’s treatment by Thu 2 PM: run each zone about 40 minutes.');
    expectCleanCopy(flagOff);
  });
});

describe('every rendered line passes the customer-copy guards', () => {
  const rulesets = [
    [HOLD(24)], [HOLD(4)], [HOLD(72)], [WATER_IN()], [WATER_IN({ water_in_by_hours: 1 })],
    [HOLD(1), WATER_IN({ water_in_by_hours: 2.5 })], [HOLD(24), LATE()], [NONE('label')],
  ];
  const runtimes = [
    null, { headTypes: ['spray'] }, { headTypes: ['rotor'] }, { headTypes: ['spray', 'rotor'] },
    { headTypes: ['drip'] }, { systemOn: false }, { systemOn: false, headTypes: ['rotor'] },
    { explicitInchesPerWeek: 1.5, runMinutes: 30, wateringDays: ['Mon', 'Thu'], headTypes: ['spray'] },
  ];
  test.each(rulesets.map((r, i) => [i, r]))('ruleset %i x every runtime x plan/no plan', (_i, rules) => {
    for (const runtime of runtimes) {
      for (const hasWeekPlan of [true, false]) {
        const r = build(rules, { runtime, hasWeekPlan });
        expect(r.state).not.toBeNull();
        expectCleanCopy(r);
        for (const line of r.lines) {
          expect(line).toMatch(/[.]$/);
          expect(line).not.toMatch(/\{|\}|undefined|null|NaN/);
        }
      }
    }
  });
});

describe('water-in deadlines never round to or before completion', () => {
  const byHours = (hours, rules = [WATER_IN({ water_in_by_hours: hours })]) => build(rules, { runtime: { headTypes: ['rotor'] } });

  test.each([
    [0.25, '2026-09-30T18:55:00.000Z', 'Water in today’s treatment by 2:55 PM today.'],
    [1, '2026-09-30T19:40:00.000Z', 'Water in today’s treatment by 3:40 PM today.'],
    [1.5, '2026-09-30T20:10:00.000Z', 'Water in today’s treatment by 4:10 PM today.'],
    [2, '2026-09-30T20:00:00.000Z', 'Water in today’s treatment by 4 PM today.'],
    [24, '2026-10-01T18:00:00.000Z', 'Water in today’s treatment by Thu 2 PM.'],
  ])('%s h rule completed 2:40 PM ET', (hours, expectedBy, line) => {
    const r = byHours(hours);
    expect(r.waterInBy).toBe(expectedBy);
    expect(new Date(r.waterInBy).getTime()).toBeGreaterThan(new Date(COMPLETED).getTime());
    expect(r.lines[0]).toBe(line);
    expect(r.expiresAt).toBe(expectedBy);
    expectCleanCopy(r);
  });

  test('a rule so short that even the minute rounds to completion uses the exact instant', () => {
    const r = byHours(0.0001);
    expect(new Date(r.waterInBy).getTime()).toBeGreaterThan(new Date(COMPLETED).getTime());
  });

  test('hold then water-in: the completion-anchored deadline keeps the minute precision of a short window', () => {
    // Hold ends 4 PM (3:40 PM rounded up); the 1.5 h window ends 4:10 PM.
    const r = build([HOLD(1), WATER_IN({ water_in_by_hours: 1.5 })], { runtime: { headTypes: ['rotor'] } });
    expect(r.state).toBe('hold_then_water_in');
    expect(r.waterInBy).toBe('2026-09-30T20:10:00.000Z');
    expect(r.waterInByLabel).toBe('4:10 PM today');
    expect(r.lines[1]).toBe('After that, water in today’s treatment by 4:10 PM today: run each zone about 40 minutes.');
    expectCleanCopy(r);
    // A window that ends before the hold does follows the hold end, minute precision kept: 4 PM + 15 minutes.
    expect(build([HOLD(1), WATER_IN({ water_in_by_hours: 0.25 })])).toMatchObject({ state: 'hold_then_water_in', waterInBy: '2026-09-30T20:15:00.000Z', waterInByLabel: '4:15 PM today' });
  });

  test('deadlineAfter helper', () => {
    const base = new Date(COMPLETED);
    expect(_private.deadlineAfter(base, 24).toISOString()).toBe('2026-10-01T18:00:00.000Z');
    expect(_private.deadlineAfter(base, 0.25).toISOString()).toBe('2026-09-30T18:55:00.000Z');
  });
});

describe('hold until the treatment has dried (no invented duration)', () => {
  const DRY = { mode: 'hold', hold_hours: null, hold_until: 'dry', source: 'label' };
  const noDryFigure = (r) => {
    // No hours / minutes / days figure in the same sentence as dry / dried. (A
    // clock time such as "Thu 3 PM" beside "and not before ... dried" is the
    // specified rule-B copy: it states when, not how long a treatment takes to dry.)
    const DURATION = '\\d+(?:\\.\\d+)?\\s*(?:-\\s*)?(?:hours?|hrs?|h|minutes?|mins?|days?)\\b';
    for (const line of r.lines) {
      for (const sentence of line.split(/(?<=[.!?])\s+/)) {
        if (!/\b(dry|dried|drying)\b/i.test(sentence)) continue;
        expect(sentence).not.toMatch(new RegExp(DURATION, 'i'));
        expect(sentence).not.toMatch(/\b(one|two|three|four|five|six|twelve|twenty[- ]four)\s+(?:hours?|minutes?)/i);
      }
    }
  };

  test('alone: the next morning at 4 AM, never "until dry" (owner 2026-12-30)', () => {
    const r = build([DRY]);
    expect(r.state).toBe('hold');
    expect(r.holdUntil).toBe('2026-10-01T08:00:00.000Z');
    expect(r.holdUntilLabel).toBe('Thu 4 AM');
    expect(r.holdUntilPlanLabel).toBe('Thu 4 AM');
    expect(r).not.toHaveProperty('holdEndsAt'); // the drying allowance is never written down
    expect(r.lines).toEqual([
      'Skip your turf watering until Thu 4 AM.',
      'That gives today’s treatment time to work.',
    ]);
    expect(composeBannerLines(r, WITH_PLAN)[2]).toBe('Then follow this week’s plan below.');
    expect(r.expiresAt).toBe(r.holdUntil);
    expect(r.waterInBy).toBeNull();
    expect(r.ruleSource).toBe('label');
    expectCleanCopy(r);
    noDryFigure(r);
  });

  test('an until-dry rule with a recorded minimum prints one time and no drying condition', () => {
    const r = build([{ ...DRY, hold_hours: 24 }]);
    expect(r.state).toBe('hold');
    expect(r.holdUntil).toBe('2026-10-02T08:00:00.000Z');
    expect(r.lines[0]).toBe('Skip your turf watering until Fri 4 AM.');
    expect(r.holdUntilPlanLabel).toBe('Fri 4 AM');
    expect(r.expiresAt).toBe(r.holdUntil);
    expectCleanCopy(r);
    noDryFigure(r);
  });

  test('a late-evening until-dry visit is not told to water four hours later', () => {
    const r = buildWateringInstruction({ rules: [DRY], completedAt: '2026-10-01T03:50:00Z' }); // 11:50 PM ET
    expect(r.holdUntilLabel).toBe('Fri 4 AM');
  });

  test('a timed hold on the same visit outranks it: the concrete clock time is printed', () => {
    const r = build([DRY, HOLD(24)]);
    expect(r.state).toBe('hold');
    expect(r.holdUntil).toBe('2026-10-02T08:00:00.000Z');
    expect(r.holdUntilLabel).toBe('Fri 4 AM');
    expect(r.lines[0]).toBe('Skip your turf watering until Fri 4 AM.');
    expect(r.expiresAt).toBe(r.holdUntil);
  });

  test('until-dry + water-in (no floor): the deadline is completion + 24 h; the 6 h default floor is only used to find the morning, never printed', () => {
    const r = build([DRY, WATER_IN()], { runtime: { headTypes: ['rotor'] } });
    expect(r.state).toBe('hold_then_water_in');
    expect(r.holdUntil).toBe('2026-10-01T08:00:00.000Z');
    expect(r.lines).toEqual([
      'Skip your turf watering until Thu 4 AM.',
      'After that, water in today’s treatment by Thu 2 PM: run each zone about 40 minutes.',
      'Run it even if it is not your usual day.',
    ]);
    expect(r.waterInBy).toBe('2026-10-01T18:00:00.000Z');
    expect(r.expiresAt).toBe(r.waterInBy);

    expect(r.lines.join(' ')).not.toMatch(/\b6\b|six/i);
    expectCleanCopy(r);
    noDryFigure(r);
  });

  test('rule B: until-dry + timed hold is ONE hold with one time', () => {
    const r = build([DRY, HOLD(24)]);
    expect(r.state).toBe('hold');
    expect(r.holdUntil).toBe('2026-10-02T08:00:00.000Z');
    expect(r.holdUntilLabel).toBe('Fri 4 AM');
    expect(r.holdUntilPlanLabel).toBe('Fri 4 AM');
    expect(build([HOLD(24)]).holdUntilPlanLabel).toBe('Fri 4 AM');
    expect(r.lines[0]).toBe('Skip your turf watering until Fri 4 AM.');
    expect(r.expiresAt).toBe(r.holdUntil);
    expectCleanCopy(r);
    noDryFigure(r);
    expect(build([HOLD(24), DRY]).lines[0]).toBe(r.lines[0]);
  });

  test('rule B + C: until-dry + timed hold + a later water-in: one time, deadline from completion', () => {
    const r = build([DRY, HOLD(24), LATE()], { runtime: { headTypes: ['rotor'] } });
    expect(r.state).toBe('hold_then_water_in');
    expect(r.holdUntil).toBe('2026-10-02T08:00:00.000Z');
    expect(r.lines[0]).toBe('Skip your turf watering until Fri 4 AM.');
    expect(r.waterInBy).toBe('2026-10-03T18:00:00.000Z');
    // 24 h hold vs 24 h window: the water-in deadline still runs from the hold's own end.
    const both = build([DRY, HOLD(24), WATER_IN()]);
    expect(both.state).toBe('hold_then_water_in');
    expect(both.lines[0]).toBe('Skip your turf watering until Fri 4 AM.');
    expect(both.waterInBy).toBe('2026-10-02T19:00:00.000Z');
    expect(both.expiresAt).toBe(both.waterInBy);
    expectCleanCopy(both);
  });

  test('rule C with a dry hold: its configured hours are a printed hold end the water-in can follow; the 6 h floor is hidden and never anchors a deadline', () => {
    const dry = (hours) => ({ mode: 'hold', hold_hours: hours, hold_until: 'dry', source: 'label' });
    expect(build([dry(24), WATER_IN()])).toMatchObject({ state: 'hold_then_water_in', waterInBy: '2026-10-02T19:00:00.000Z' }); // 24 h >= the 24 h deadline: hold end + 24 h
    expect(build([dry(12), WATER_IN()]).waterInBy).toBe('2026-10-01T18:00:00.000Z');
    expect(build([dry(12), dry(30), WATER_IN()])).toMatchObject({ holdUntil: '2026-10-02T08:00:00.000Z', holdEndsAt: '2026-10-02T01:00:00.000Z', waterInBy: '2026-10-03T01:00:00.000Z' }); // the largest configured hours count
    const r = build([dry(30), LATE()]);
    expect(r.waterInBy).toBe('2026-10-03T18:00:00.000Z'); // still completion + 72 h
    expect(build([{ mode: 'hold', hold_hours: null, hold_until: 'dry', source: 'label' }, WATER_IN()]).waterInBy).toBe('2026-10-01T18:00:00.000Z');
    // A water-in window shorter than the 6 h floor cannot follow an until-dry hold with no hours: the floor is
    // never printed, so it never anchors a deadline either.
    expect(build([DRY, WATER_IN({ water_in_by_hours: 5 })]).state).toBeNull();
  });

  test('every ruleset x runtime x plan stays clean and never prints a figure beside dry/dried', () => {
    for (const rules of [[DRY], [DRY, WATER_IN()], [DRY, LATE()], [DRY, HOLD(24)], [DRY, HOLD(24), LATE()]]) {
      for (const runtime of [null, { headTypes: ['spray', 'rotor'] }, { systemOn: false }]) {
        for (const hasWeekPlan of [true, false]) {
          const r = build(rules, { runtime, hasWeekPlan });
          expectCleanCopy(r);
          noDryFigure(r);
        }
      }
    }
  });
});

describe('a hold starts watering again at 4 AM (owner 2026-12-30: "it shouldn\'t say until dry ... starting at 4 a.m.")', () => {
  const DRY24 = { mode: 'hold', hold_until: 'dry', hold_hours: 24, source: 'owner' };
  const at = (completedAt, rules, extra = {}) => buildWateringInstruction({ rules, completedAt, plainWhenNoSetup: true, labelFirst: true, ...extra });

  test('the reported visit: Celsius at 6:07 PM Wed says Fri 4 AM, not "Thu 7 PM and dry"', () => {
    const r = at('2026-12-30T23:07:18.302Z', [DRY24]);
    expect(r).toMatchObject({ holdUntil: '2027-01-01T09:00:00.000Z', holdUntilLabel: 'Fri 4 AM', holdUntilPlanLabel: 'Fri 4 AM', holdEndsAt: '2027-01-01T00:00:00.000Z' });
    expect(JSON.stringify(r)).not.toMatch(/\bdr(y|ied)\b/i);
  });

  test('never earlier than the hold itself, at any hour of the day, and always 4 AM', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const completedAt = new Date(Date.UTC(2026, 11, 30, hour, 20)).toISOString();
      const r = at(completedAt, [DRY24]);
      expect(Date.parse(r.holdUntil) - Date.parse(completedAt)).toBeGreaterThanOrEqual(24 * 3600000);
      expect(Date.parse(r.holdUntil) - Date.parse(completedAt)).toBeLessThan(49 * 3600000);
      expect(r.holdUntilLabel).toMatch(/ 4 AM$/);
    }
  });

  test('a water-in whose run would not fit after 4 AM keeps the hold\'s own end, without the drying condition', () => {
    // 6 AM + 40 minutes is past a 6 AM deadline.
    const rules = [{ ...DRY24, hold_hours: 12 }, { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'owner' }];
    const r = at('2026-09-30T10:10:00Z', rules, { runtime: { headTypes: ['rotor'] } });
    expect(r.waterInByLabel).toBe('Thu 6 AM');
    expect(r.lines[0]).toBe('Skip your turf watering until 7 PM tonight.');
  });

  test('every zone on file has to finish by the deadline from a 4 AM start', () => {
    const rules = [DRY24, { mode: 'water_in', water_in_inches: 0.5, water_in_by_hours: 24, source: 'owner' }];
    const label = (zones) => at('2026-10-09T13:33:00Z', rules, { runtime: { headTypes: ['rotor'], zones } }).holdUntilLabel;
    expect(at('2026-10-09T13:33:00Z', rules, { runtime: { headTypes: ['rotor'], zones: 4 } }).allZonesMinutes).toBe(320);
    expect(at('2026-10-09T13:33:00Z', rules, { runtime: { headTypes: ['rotor'] } })).not.toHaveProperty('allZonesMinutes');
    expect(label(null)).toBe('Sun 4 AM');
    expect(label(4)).toBe('Sun 4 AM'); // 4 x 80 minutes ends at 9:20, before 10 AM
    expect(label(5)).toBe('Sat 10 AM'); // 10:40 is too late: the hold keeps its own end
  });

  test('rain never counts from a recorded end the drying allowance outlasts', () => {
    const r = at('2026-09-30T13:10:00Z', [{ mode: 'hold', hold_hours: 2, source: 'label' }, { mode: 'hold', hold_until: 'dry', source: 'label' }]);
    expect(r.holdUntilLabel).toBe('Thu 4 AM');
    expect(r).not.toHaveProperty('holdEndsAt');
  });

  test('a same-day water-in beside a hold of hours keeps the drying condition (Endurant + Dylox)', () => {
    const endurant = { mode: 'hold', hold_until: 'dry', hold_hours: 8, source: 'owner' };
    const dylox = { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, water_in_same_day: true, source: 'label' };
    const r = at('2026-09-30T12:10:00Z', [endurant, dylox]);
    expect(r.lines[0]).toBe('Skip your turf watering until 5 PM tonight, and not before today’s treatment has dried.');
  });

  test('a visit closed at 1 AM with a same-day water-in keeps the drying condition', () => {
    const r = at('2026-09-30T05:00:00Z', [{ mode: 'hold', hold_until: 'dry', hold_hours: 2, source: 'label' }, { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, water_in_same_day: true, source: 'label' }]);
    expect(r.state).toBe('hold_then_water_in');
    expect(r.lines[0]).toMatch(/not before today’s treatment has dried\.$/);
  });

  test('a same-day water-in cannot wait for the morning: it still follows drying', () => {
    const r = at('2026-09-30T14:10:00Z', [{ mode: 'hold', hold_until: 'dry', source: 'label' }, { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, water_in_same_day: true, source: 'label' }]);
    expect(r.lines[0]).toBe('Skip your turf watering until today’s treatment has dried.');
    expect(r.waterInByLabel).toBe('11 PM tonight');
  });
});

describe('a hold far enough out names its date', () => {
  test('144 h or more prints weekday, month and day; nearer targets keep the short form', () => {
    expect(build([HOLD(168)]).lines[0]).toBe('Skip your turf watering until Thu, Oct 8 at 4 AM.');
    expect(build([HOLD(144)]).lines[0]).toBe('Skip your turf watering until Wed, Oct 7 at 4 AM.');
    expect(build([HOLD(120)]).lines[0]).toBe('Skip your turf watering until Tue, Oct 6 at 4 AM.');
    expect(build([HOLD(48)]).lines[0]).toBe('Skip your turf watering until Sat 4 AM.');
    const mixed = build([HOLD(168), WATER_IN({ water_in_by_hours: 300 })]);
    expect(mixed.lines[0]).toBe('Skip your turf watering until Thu, Oct 8 at 4 AM.');
    expectCleanCopy(mixed);
    expectCleanCopy(build([HOLD(168)]));
  });

  test('the date follows the ET calendar across month and year ends', () => {
    const r = buildWateringInstruction({ rules: [HOLD(168)], completedAt: '2026-12-29T18:40:00Z' });
    expect(r.lines[0]).toBe('Skip your turf watering until Wed, Jan 6 at 4 AM.');
  });
});

describe('plan-dependent copy is composed per render, never frozen', () => {
  const water = () => build([WATER_IN()], { runtime: { headTypes: ['rotor'] } });
  const PLAN_SENTENCE = /this week’s plan|this week’s watering/;
  test('the frozen lines carry no plan sentence for any state', () => {
    for (const rules of [[HOLD(24)], [NONE('label')], [WATER_IN()], [HOLD(24), LATE()], [{ mode: 'hold', hold_until: 'dry', source: 'label' }]]) {
      expect(build(rules).lines.join(' ')).not.toMatch(PLAN_SENTENCE);
    }
  });
  test('none: a plan at completion but none at render -> no plan sentence; none at completion, a plan at render -> the sentence', () => {
    const frozen = build([NONE('label')]); // built with no knowledge of any plan
    expect(composeBannerLines(frozen, { hasWeekPlan: false })).toEqual(['No watering change from today’s treatment.']);
    expect(composeBannerLines(frozen, { hasWeekPlan: true })).toEqual(['No watering change from today’s treatment.', 'Follow this week’s plan below.']);
    // ...and composing never mutates the frozen instruction.
    expect(frozen.lines).toEqual(['No watering change from today’s treatment.']);
  });
  test('hold: the same, for line 3', () => {
    const frozen = build([HOLD(24)]);
    expect(composeBannerLines(frozen, { hasWeekPlan: false })).toHaveLength(2);
    expect(composeBannerLines(frozen, { hasWeekPlan: true })[2]).toBe('Then follow this week’s plan below.');
  });
  test('water-in shallower than the plan run: the any-day sentence gains "counts toward"', () => {
    const r = water();
    expect(r.waterInInches).toBe(0.25);
    expect(r.lines[2]).toBe('Run it even if it is not your usual day.');
    const lines = composeBannerLines(r, { hasWeekPlan: true, planRunInches: 0.5 });
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('Run it even if it is not your usual day. That counts toward this week’s watering.');
    expectCleanCopy(r);
  });
  test('as deep, no plan, or a plan with no run depth: the plain any-day line', () => {
    for (const plan of [{ hasWeekPlan: true, planRunInches: 0.25 }, { hasWeekPlan: true, planRunInches: 0.1 }, { hasWeekPlan: true, planRunInches: null }, { hasWeekPlan: false, planRunInches: 0.5 }]) {
      expect(composeBannerLines(water(), plan)[2]).toBe('Run it even if it is not your usual day.');
    }
  });
  test('the depth rides the instruction for every water-in state, and a deeper rule wins', () => {
    expect(build([WATER_IN({ water_in_inches: 0.5 })]).waterInInches).toBe(0.5);
    expect(build([HOLD(24), LATE()]).waterInInches).toBe(0.25);
    expect(build([HOLD(24)]).waterInInches).toBeNull();
  });
});

// ── Label mow hold (P2b) ─────────────────────────────────────────────────
// A SEPARATE result beside the watering lines: it never enters `lines` (the
// watering text sends those verbatim) and never depends on the watering state.
describe('mow hold', () => {
  const entry = (rule, mowHoldDays) => ({ name: 'Product', rule, mowHoldDays });
  const mow = (rules, completedAt = COMPLETED) => buildWateringInstruction({ rules, completedAt }).mowHold;

  test('a label day is 24 elapsed hours from completion, rounded UP to the hour, with the exact line', () => {
    // 2026-09-30 14:40 ET (a Wednesday) + 48 h = Fri 2:40 PM -> 3 PM.
    expect(mow([entry(HOLD(24), 2)])).toEqual({
      days: 2,
      untilAt: '2026-10-02T19:00:00.000Z',
      untilDate: '2026-10-02',
      untilLabel: 'Fri 3 PM',
      line: 'Mowing: hold off until Fri 3 PM, 2 days after today\'s treatment.',
    });
  });

  test('one day reads "1 day", and a late-afternoon visit never reads as "any time tomorrow"', () => {
    expect(mow([entry(HOLD(24), 1)])).toMatchObject({ untilLabel: 'Thu 3 PM', line: 'Mowing: hold off until Thu 3 PM, 1 day after today\'s treatment.' });
    // Thu 4 PM ET visit, 24 h label: never before Fri 4 PM.
    expect(mow([entry(HOLD(24), 1)], '2026-10-01T20:00:00Z')).toMatchObject({ untilAt: '2026-10-02T20:00:00.000Z', untilLabel: 'Fri 4 PM' });
  });

  test('ET clock and date, not UTC (late evening ET is already the next UTC day)', () => {
    // 2026-09-30 21:30 ET = 2026-10-01T01:30Z; +24 h = Thu 9:30 PM -> 10 PM.
    expect(mow([entry(HOLD(24), 1)], '2026-10-01T01:30:00Z')).toMatchObject({ untilDate: '2026-10-01', untilLabel: 'Thu 10 PM' });
  });

  test('crosses the early-November fall-back on elapsed hours', () => {
    // Sat Oct 31 4:30 PM EDT + 24 h = Sun Nov 1 3:30 PM EST -> 4 PM.
    expect(mow([entry(HOLD(24), 1)], '2026-10-31T20:30:00Z')).toMatchObject({ untilAt: '2026-11-01T21:00:00.000Z', untilDate: '2026-11-01', untilLabel: 'Sun 4 PM' });
  });

  test('crosses the March spring-forward on elapsed hours', () => {
    // Fri Mar 6 2026 12:00 EST + 72 h = Mon Mar 9 1:00 PM EDT.
    expect(mow([entry(HOLD(24), 3)], '2026-03-06T17:00:00Z')).toMatchObject({ untilDate: '2026-03-09', untilLabel: 'Mon 1 PM' });
  });

  test('month, year and leap-day ends; six or more days out names the date', () => {
    expect(mow([entry(HOLD(24), 3)], '2026-12-30T17:00:00Z')).toMatchObject({ untilDate: '2027-01-02', untilLabel: 'Sat 12 PM' });
    expect(mow([entry(HOLD(24), 7)], '2026-12-30T17:00:00Z')).toMatchObject({
      untilDate: '2027-01-06',
      untilLabel: 'Wed, Jan 6 at 12 PM',
      line: 'Mowing: hold off until Wed, Jan 6 at 12 PM, 7 days after today\'s treatment.',
    });
    expect(mow([entry(HOLD(24), 3)], '2028-02-27T17:00:00Z')).toMatchObject({ untilDate: '2028-03-01', untilLabel: 'Wed 12 PM' });
    expect(mow([entry(HOLD(24), 14)], '2026-12-30T17:00:00Z')).toMatchObject({ untilDate: '2027-01-13' });
  });

  test('the longest label hold across the applied products wins', () => {
    expect(mow([entry(HOLD(24), 2), entry(NONE(), 5), entry(WATER_IN(), 3)])).toMatchObject({ days: 5, untilDate: '2026-10-05', untilLabel: 'Mon 3 PM' });
  });

  test('null, absent and invalid values are ignored; no valid value means no mow hold at all', () => {
    for (const bad of [null, undefined, 0, -1, 15, 1.5, '2', '', NaN, Infinity, true, [2], {}]) {
      expect(mow([entry(HOLD(24), bad)])).toBeNull();
    }
    // An invalid value beside a valid one never lengthens or breaks it.
    expect(mow([entry(HOLD(24), 15), entry(HOLD(24), 2), entry(HOLD(24), '9')])).toMatchObject({ days: 2 });
    // Bare rules (no wrapper) and entries without the key carry no claim.
    expect(mow([HOLD(24)])).toBeNull();
    expect(mow([{ name: 'x', rule: HOLD(24) }])).toBeNull();
  });

  test('independent of the watering state: unknown or no-claim watering still gets the line', () => {
    const unknown = buildWateringInstruction({ rules: [entry(null, 2), entry(HOLD(24), null)], completedAt: COMPLETED });
    expect(unknown.state).toBeNull();
    expect(unknown.lines).toEqual([]);
    expect(unknown.mowHold).toMatchObject({ days: 2, untilLabel: 'Fri 3 PM' });
    // A hold-vs-same-day-water-in conflict (no claim) too.
    const conflict = buildWateringInstruction({ rules: [entry(HOLD(48), 4), entry(WATER_IN({ water_in_by_hours: 24, water_in_same_day: true }), null)], completedAt: COMPLETED });
    expect(conflict.state).toBeNull();
    expect(conflict.mowHold).toMatchObject({ days: 4 });
  });

  test('never touches the watering lines or the rest of the instruction', () => {
    for (const rules of [[HOLD(24)], [WATER_IN()], [HOLD(24), LATE()], [NONE()]]) {
      const plain = buildWateringInstruction({ rules, completedAt: COMPLETED });
      const withMow = buildWateringInstruction({ rules: rules.map((rule) => entry(rule, 3)), completedAt: COMPLETED });
      const { mowHold: _a, products: _p1, ...plainRest } = plain;
      const { mowHold, products: _p2, ...withRest } = withMow;
      expect(withRest).toEqual(plainRest);
      expect(mowHold).toMatchObject({ days: 3 });
      expect(withMow.lines.join(' ')).not.toMatch(/mow/i);
      expect(composeBannerLines(withMow, WITH_PLAN).join(' ')).not.toMatch(/mow/i);
      expect(plain.mowHold).toBeNull();
    }
  });

  test('no products or no completion time: no mow hold', () => {
    expect(buildWateringInstruction({ rules: [], completedAt: COMPLETED }).mowHold).toBeNull();
    expect(buildWateringInstruction({ rules: [entry(HOLD(24), 2)], completedAt: null }).mowHold).toBeNull();
  });

  test('the copy is plain ASCII, with no drying or re-entry claim', () => {
    const { line } = mow([entry(HOLD(24), 2)]);
    expect(line).toMatch(/^[\x20-\x7e]+$/);
    expect(line).not.toMatch(/dry|dried|wait|safe/i);
    expect(findBannedCustomerCopy(line)).toEqual([]);
    expect(reentrySafetyClaimFinding(line)).toBeFalsy();
  });

  test('isValidMowHold accepts only a complete frozen shape', () => {
    const { isValidMowHold } = require('../services/service-report/lawn-watering-instruction');
    const good = mow([entry(HOLD(24), 2)]);
    expect(isValidMowHold(good)).toBe(true);
    // A record frozen before untilAt existed still replays as written.
    const { untilAt: _u, ...legacy } = good;
    expect(isValidMowHold({ ...legacy, untilLabel: 'Fri', line: 'Mowing: hold off until Fri, 2 days after today\'s treatment.' })).toBe(true);
    for (const bad of [null, undefined, 'x', [], {}, { ...good, days: 0 }, { ...good, days: 15 }, { ...good, days: '2' }, { ...good, untilDate: 'Friday' }, { ...good, untilAt: 'later' }, { ...good, untilLabel: '' }, { ...good, line: '' }]) {
      expect(isValidMowHold(bad)).toBe(false);
    }
  });
});

// The completion build passes plainWhenNoSetup (owner 2026-10-08, permanent
// since 2026-10-09); only the "generic" basis (no head type on file) changes.
describe('amount only when no sprinkler setup is on file (plainWhenNoSetup)', () => {
  const plain = (rules, runtime = null) => build(rules, { runtime, plainWhenNoSetup: true });
  const GENERIC_RUNTIMES = [null, undefined, {}, { runMinutes: 20 }, { runMinutes: null, headTypes: [], systemOn: null }, { unconfirmed: true, headTypes: ['rotor'], runMinutes: 30 }];

  test('off (the default): the instruction is exactly what it was', () => {
    for (const runtime of GENERIC_RUNTIMES) {
      expect(build([WATER_IN()], { runtime, plainWhenNoSetup: false })).toEqual(build([WATER_IN()], { runtime }));
    }
    const r = build([WATER_IN()]);
    expect(r.lines[1]).toBe('Run spray heads about 15 minutes a zone and rotors about 40 minutes.');
    expect(r).not.toHaveProperty('amountOnly');
  });

  test('water-in with nothing on file: the amount, no minutes, no figures at all', () => {
    for (const runtime of GENERIC_RUNTIMES) {
      const r = plain([WATER_IN({ water_in_inches: 0.5 })], runtime);
      expect(r.state).toBe('water_in');
      expect(r.lines).toEqual([
        'Water in today’s treatment with about ½ inch by Thu 2 PM.',
        'Run it even if it is not your usual day.',
      ]);
      expect(r.minutes).toEqual({ spray: null, rotor: null, unknown: false, measured: null });
      expect(r.amountOnly).toBe(true);
      expect(r.waterInInches).toBe(0.5);
      expect(r.lines.join(' ')).not.toMatch(/minute|spray|rotor/i);
      expectCleanCopy(r);
    }
  });

  test('the amount reads in the same style as the forecast sentence', () => {
    expect(plain([WATER_IN({ water_in_inches: 0.25 })]).lines[0]).toBe('Water in today’s treatment with about ¼ inch by Thu 2 PM.');
    expect(plain([WATER_IN({ water_in_inches: 0.27 })]).lines[0]).toBe('Water in today’s treatment with about 0.27 inch by Thu 2 PM.');
    expect(plain([WATER_IN({ water_in_inches: 1.5 })]).lines[0]).toBe('Water in today’s treatment with about 1.5 inches by Thu 2 PM.');
  });

  test('the plan-credit swap still lands on the last line', () => {
    const r = plain([WATER_IN({ water_in_inches: 0.25 })]);
    expect(composeBannerLines(r, WITH_PLAN)).toEqual([
      'Water in today’s treatment with about ¼ inch by Thu 2 PM.',
      'Run it even if it is not your usual day. That counts toward this week’s watering.',
    ]);
  });

  test('hold then water-in keeps its hold line and only the water-in clause changes', () => {
    const r = plain([HOLD(6), WATER_IN()]);
    expect(r.state).toBe('hold_then_water_in');
    expect(r.lines).toEqual([
      'Skip your turf watering until Thu 4 AM.',
      'After that, water in today’s treatment with about ¼ inch by Thu 2 PM.',
      'Run it even if it is not your usual day.',
    ]);
    expect(r.amountOnly).toBe(true);
    expect(r.holdUntil).toBe(build([HOLD(6), WATER_IN()]).holdUntil);
    expectCleanCopy(r);
  });

  test('a hold alone, and a none, are untouched', () => {
    expect(plain([HOLD(24)])).toEqual(build([HOLD(24)]));
    expect(plain([NONE()])).toEqual(build([NONE()]));
    expect(plain([HOLD(24)])).not.toHaveProperty('amountOnly');
  });

  test('every basis other than generic is unchanged by the flag', () => {
    const cases = [
      { headTypes: ['rotor'] },
      { headTypes: ['spray'] },
      { headTypes: ['spray', 'rotor'] },
      { headTypes: ['drip'] },
      { headTypes: ['mystery'] },
      { explicitInchesPerWeek: 0.9, runMinutes: 30, wateringDays: ['Mon', 'Thu'], headTypes: ['rotor'] },
    ];
    for (const runtime of cases) {
      const on = plain([WATER_IN()], runtime);
      expect(on).toEqual(build([WATER_IN()], { runtime }));
      expect(on).not.toHaveProperty('amountOnly');
      expect(plain([HOLD(6), WATER_IN()], runtime)).toEqual(build([HOLD(6), WATER_IN()], { runtime }));
    }
  });

  test('a water-in with no honest deadline is still no claim', () => {
    expect(plain([HOLD(30), WATER_IN({ water_in_same_day: true })]).state).toBeNull();
  });

  test('minutesFor reports the basis either way', () => {
    expect(_private.minutesFor(null, 0.25)).toMatchObject({ basis: 'generic', clause: expect.stringContaining('minutes') });
    expect(_private.minutesFor(null, 0.25, true)).toMatchObject({ basis: 'generic', clause: null, amountOnly: true, amount: '¼ inch' });
    expect(_private.minutesFor({ headTypes: ['rotor'] }, 0.25, true)).toMatchObject({ basis: 'head_type' });
  });

  test('the invitation sentence is clean customer copy', () => {
    const { SETUP_INVITE_LINE } = require('../services/service-report/lawn-watering-instruction');
    expect(SETUP_INVITE_LINE).toBe('Add your sprinkler setup and we’ll give you minutes for each zone.');
    expect(findBannedCustomerCopy(SETUP_INVITE_LINE)).toEqual([]);
    expect(reentrySafetyClaimFinding(SETUP_INVITE_LINE)).toBeFalsy();
  });
});

// GATE_LAWN_WATERING_EVERY_VISIT (owner 2026-10-22): rule E, the label's second step and why a visit has no claim.
describe('label first (rule E), second steps and no-claim reasons', () => {
  const { buildWateringInstruction: build } = require('../services/service-report/lawn-watering-instruction');
  const AT_10AM = '2026-10-21T14:00:00Z'; // Wed 10 AM ET
  const DYLOX = { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, water_in_same_day: true, source: 'owner' };
  const CELSIUS = { mode: 'hold', hold_hours: 24, hold_until: 'dry', label_minimum: { hold_until: 'dry' }, source: 'owner' };
  const THREE_WAY = { mode: 'hold', hold_hours: 24, source: 'label' };
  const VELISTA = { mode: 'hold', hold_until: 'dry', source: 'label' };
  const rules = (...list) => list.map((rule, i) => ({ name: `P${i}`, rule }));

  test('a same-day water-in the label requires shortens our own 24-hour hold to the label minimum', () => {
    const ins = build({ rules: rules(DYLOX, CELSIUS), completedAt: AT_10AM, plainWhenNoSetup: true, labelFirst: true });
    expect(ins.state).toBe('hold_then_water_in');
    expect(ins.lines[0]).toBe('Skip your turf watering until today’s treatment has dried.');
    expect(ins.lines[1]).toMatch(/water in today’s treatment with about ¼ inch by 11 PM tonight\./);
  });

  test('without label first the same pair is no claim, and says why', () => {
    const ins = build({ rules: rules(DYLOX, CELSIUS), completedAt: AT_10AM, plainWhenNoSetup: true });
    expect(ins.state).toBeNull();
    expect(ins.noClaim).toEqual({ reason: 'water_in_conflict', products: ['P0', 'P1'], holdProducts: ['P1'], waterInProducts: ['P0'] });
    expect(JSON.parse(JSON.stringify(ins)).noClaim).toBeUndefined();
  });

  test('a hold that is the label’s own direction never shortens', () => {
    const ins = build({ rules: rules(DYLOX, THREE_WAY), completedAt: AT_10AM, plainWhenNoSetup: true, labelFirst: true });
    expect(ins.state).toBeNull();
    expect(ins.noClaim.reason).toBe('water_in_conflict');
  });

  test('a label drying hold beside a same-day water-in fits an afternoon visit with the drying allowance', () => {
    const at4pm = '2026-10-21T20:00:00Z';
    expect(build({ rules: rules(DYLOX, VELISTA), completedAt: at4pm, plainWhenNoSetup: true }).state).toBeNull();
    expect(build({ rules: rules(DYLOX, VELISTA), completedAt: at4pm, plainWhenNoSetup: true, labelFirst: true }).state).toBe('hold_then_water_in');
  });

  test('a same-day water-in too late for a run says so', () => {
    // 9:01 PM ET: less than the full three-hour run before midnight.
    const ins = build({ rules: rules(DYLOX), completedAt: '2026-10-22T01:01:00Z', plainWhenNoSetup: true, labelFirst: true });
    expect(ins.noClaim).toEqual({ reason: 'same_day_too_late', products: ['P0'], holdProducts: [], waterInProducts: ['P0'] });
  });

  test('a same-day water-in at 9 PM still fits: the day runs to 11:59 PM with the full run', () => {
    const ins = build({ rules: rules(DYLOX), completedAt: '2026-10-22T01:00:00Z', plainWhenNoSetup: true, labelFirst: true });
    expect(ins.lines[0]).toBe('Water in today’s treatment with about ¼ inch by 11:59 PM tonight.');
    // Gate off: the 11 PM end, as before.
    expect(build({ rules: rules(DYLOX), completedAt: '2026-10-22T01:00:00Z', plainWhenNoSetup: true }).noClaim.reason).toBe('same_day_too_late');
  });

  test('a rain-counting second step reads as a long window even at seven days', () => {
    const later = { mode: 'water_in', water_in_inches: 0.5, water_in_by_hours: 168, rain_counts: true, source: 'label' };
    const ins = build({ rules: rules({ mode: 'hold', hold_hours: 24, source: 'label' }, later), completedAt: AT_10AM, plainWhenNoSetup: true });
    expect(ins.lines).toEqual([
      'Skip your turf watering until Fri 4 AM.',
      'Today’s treatment then needs about ½ inch of water by Wed, Oct 28 at 10 AM.',
      'Rain and your regular watering both count.',
    ]);
  });

  test('a long water-in due inside the hold is a clash, never two lines that contradict', () => {
    const later = { mode: 'water_in', water_in_inches: 0.5, water_in_by_hours: 168, rain_counts: true, source: 'label' };
    const week = { mode: 'hold', hold_hours: 168, source: 'label' };
    const ins = build({ rules: rules(week, later), completedAt: '2026-10-21T14:30:00Z', plainWhenNoSetup: true, labelFirst: true });
    expect(ins.state).toBeNull();
    expect(ins.noClaim).toEqual({ reason: 'water_in_conflict', products: ['P0', 'P1'], holdProducts: ['P0'], waterInProducts: ['P1'] });
    // A hold that ends first still reads as before.
    expect(build({ rules: rules(THREE_WAY, later), completedAt: AT_10AM, plainWhenNoSetup: true, labelFirst: true }).state).toBe('hold_then_water_in');
  });

  // Owner 2026-10-22: every text accurate. A guessed rule (the catalog default
  // for a product nobody checked) never reaches the customer.
  test('label first: a guessed rule is no claim, naming only the guessed product', () => {
    const guess = { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'default' };
    const visit = [{ name: 'Checked', rule: VELISTA }, { name: 'New granule', rule: guess }];
    const ins = build({ rules: visit, completedAt: AT_10AM, plainWhenNoSetup: true, labelFirst: true });
    expect(ins.state).toBeNull();
    expect(ins.lines).toEqual([]);
    expect(ins.noClaim).toEqual({ reason: 'unchecked_rules', products: ['New granule'] });
    // Without label first the guess drives the instruction, as before.
    expect(build({ rules: visit, completedAt: AT_10AM, plainWhenNoSetup: true }).state).toBe('hold_then_water_in');
  });

  test('label first: a guessed none beside a checked none is no claim too', () => {
    const visit = [{ name: 'Checked', rule: { mode: 'none', source: 'label' } }, { name: 'Liquid feed', rule: { mode: 'none', source: 'default' } }];
    expect(build({ rules: visit, completedAt: AT_10AM, labelFirst: true }).noClaim).toEqual({ reason: 'unchecked_rules', products: ['Liquid feed'] });
    expect(build({ rules: visit, completedAt: AT_10AM }).state).toBe('none');
  });

  test('label first: a product with no rule is named before a guessed one', () => {
    const visit = [{ name: 'Unknown', rule: null }, { name: 'Guess', rule: { mode: 'hold', hold_hours: 24, source: 'default' } }];
    expect(build({ rules: visit, completedAt: AT_10AM, labelFirst: true }).noClaim).toEqual({ reason: 'unruled_product', products: ['Unknown'] });
  });

  test('a product with no rule is named; no products is its own reason', () => {
    expect(build({ rules: [{ name: 'Heritage Action Fungicide', rule: null }, { name: 'P1', rule: DYLOX }], completedAt: AT_10AM }).noClaim)
      .toEqual({ reason: 'unruled_product', products: ['Heritage Action Fungicide'] });
    expect(build({ rules: [], completedAt: AT_10AM }).noClaim).toEqual({ reason: 'no_products', products: [] });
  });
});

// Owner 2026-10-24: "if products clash, we need to develop a strategy ... check labels", and
// no office alert for a clash. The label ladder: a label direction beats a "for best results"
// line, which beats our own rule; a hold shortens only to its own label minimum.
describe('label ladder for clashing products (rule E, Y, H)', () => {
  const at = (iso) => ({ completedAt: iso, plainWhenNoSetup: true, labelFirst: true });
  const TUE_9AM = '2026-10-27T13:00:00Z';
  const TUE_5PM = '2026-10-27T21:00:00Z';
  const TUE_6PM = '2026-10-27T22:00:00Z';
  const TUE_830PM = '2026-10-28T00:30:00Z';
  const named = (...list) => list.map(([name, rule]) => ({ name, rule }));
  const GRUBS = ['Grubs', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, label_window: 'directs', source: 'label' }];
  // As the catalog stores it: rain may do the watering in ("activate ... with irrigation or natural rainfall").
  const T_STORM = ['TStorm', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, rain_counts: true, label_window: 'best_results', source: 'label' }];
  const DYLOX = ['Dylox', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, water_in_same_day: true, source: 'owner' }];
  const FERTILIZER = ['Fertilizer', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'owner' }];
  const HUMECTANT = ['Humectant', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 2, beside_hold_by_hours: 24, source: 'owner' }];
  const TALAK = ['Talak', { mode: 'hold', hold_hours: 24, label_minimum: { hold_until: 'dry' }, label_best_results: true, source: 'label' }];
  // SedgeHammer's 4 hours is label advice ("avoid applications when rainfall is forecasted to occur within 4 hours");
  // SpeedZone's 3 hours is a direction ("Do not irrigate or water the turfgrass within 3 hours after application").
  const SEDGEHAMMER = ['Sedgehammer', { mode: 'hold', hold_hours: 24, label_minimum: { hold_hours: 4, advisory: true }, source: 'owner' }];
  const SPEEDZONE = ['SpeedZone', { mode: 'hold', hold_hours: 24, label_minimum: { hold_hours: 3 }, source: 'owner' }];
  const TUE_7PM = '2026-10-27T23:00:00Z';
  const ANUEW = ['Anuew', { mode: 'hold', hold_hours: 4, source: 'label' }];
  const MEDALLION = ['Medallion', { mode: 'hold', hold_until: 'dry', source: 'label' }];
  const BAIT = ['Bait', { mode: 'hold', hold_hours: 72, yields_to_label_water_in: true, source: 'owner' }];
  const linesOf = (rules, when, extra = {}) => build(rules, { ...at(when), ...extra }).lines;

  test('a label water-in window counts from the application: a best-results hold shortens to dry', () => {
    expect(linesOf(named(GRUBS, TALAK), TUE_9AM)).toEqual([
      'Skip your turf watering until Wed 4 AM.',
      'After that, water in today’s treatment with about ¼ inch by Wed 9 AM.',
      'Run it even if it is not your usual day.',
    ]);
    // Our own window still follows the hold (rule C), and gate off nothing changes.
    const own = ['Grubs', { ...GRUBS[1], label_window: undefined }];
    expect(linesOf(named(own, TALAK), TUE_9AM)[1]).toBe('After that, water in today’s treatment with about ¼ inch by Thu 9 AM.');
    expect(linesOf(named(GRUBS, TALAK), TUE_9AM, { labelFirst: false })[1]).toBe('After that, water in today’s treatment with about ¼ inch by Thu 9 AM.');
  });

  test('each water-in keeps its own deadline: our own window follows the hold while a label window counts from the application', () => {
    const twoDay = ['Label72', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 72, label_window: 'directs', source: 'label' }];
    const long = ['Long', { mode: 'hold', hold_hours: 48, source: 'label' }];
    // The fertilizer follows the 48-hour hold (Thu 9 AM + 24 h); the label window ends Fri 9 AM from the application.
    expect(linesOf(named(FERTILIZER, twoDay, long), TUE_9AM)).toEqual([
      'Skip your turf watering until Fri 4 AM.',
      'After that, water in today’s treatment with about ¼ inch by Fri 9 AM.',
      'Run it even if it is not your usual day.',
    ]);
    // Gate off: one deadline from the shortest window, as before (24 h after the 30-hour hold ends).
    const own36 = ['Own36', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 36, source: 'owner' }];
    const thirty = ['Thirty', { mode: 'hold', hold_hours: 30, source: 'label' }];
    expect(linesOf(named(FERTILIZER, own36, thirty), TUE_9AM, { labelFirst: false })[1]).toBe('After that, water in today’s treatment with about ¼ inch by Thu 3 PM.');
    expect(linesOf(named(FERTILIZER, own36, thirty), TUE_9AM)[1]).toBe('After that, water in today’s treatment with about ¼ inch by Wed 9 PM.');
  });

  test('only the window that clashes may shorten a hold, and only as many holds as it needs', () => {
    // The 72-hour label direction fits as it stands; only T-Storm's best-results window clashes, so Drive's own
    // best-results hold is not shortened: it goes first and T-Storm follows it.
    const threeDay = ['Label72', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 72, label_window: 'directs', source: 'label' }];
    const drive = ['Drive', TALAK[1]];
    expect(linesOf(named(threeDay, T_STORM, drive), TUE_9AM).slice(0, 2)).toEqual([
      'Skip your turf watering until Thu 4 AM.',
      'After that, water in today’s treatment with about ¼ inch by Thu 9 AM.',
    ]);
    // Talak's 24 hours shortens for the grub window; the colorant's own 8 hours already ends in time and stays.
    const colorant = ['Colorant', { mode: 'hold', hold_hours: 8, hold_until: 'dry', label_minimum: { hold_until: 'dry' }, source: 'owner' }];
    expect(linesOf(named(GRUBS, TALAK, colorant), TUE_9AM).slice(0, 2)).toEqual([
      'Skip your turf watering until Wed 4 AM.',
      'After that, water in today’s treatment with about ¼ inch by Wed 9 AM.',
    ]);
  });

  test('the clash is judged again after each hold shortens', () => {
    // The 72-hour hold shortens for the 48-hour label direction; then only T-Storm's best-results window still
    // clashes, and Talak's own best-results 24 hours is not shortened for it: T-Storm follows Talak.
    const twoDay = ['Label48', { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 48, label_window: 'directs', source: 'label' }];
    const threeDayHold = ['Long', { mode: 'hold', hold_hours: 72, label_minimum: { hold_until: 'dry' }, label_best_results: true, source: 'label' }];
    expect(linesOf(named(twoDay, T_STORM, threeDayHold, TALAK), TUE_9AM).slice(0, 2)).toEqual([
      'Skip your turf watering until Thu 4 AM.',
      'After that, water in today’s treatment with about ¼ inch by Thu 9 AM.',
    ]);
  });

  test('a label window a hold with no minimum reaches is no claim, naming the hold and the water-in', () => {
    const long = ['Long', { mode: 'hold', hold_hours: 48, source: 'label' }];
    const ins = build(named(GRUBS, long), at(TUE_9AM));
    expect(ins.state).toBeNull();
    expect(ins.noClaim).toEqual({ reason: 'water_in_conflict', products: ['Grubs', 'Long'], holdProducts: ['Long'], waterInProducts: ['Grubs'] });
  });

  test('a rain-counting label window is a run label first, and the long rain line gate off', () => {
    expect(linesOf(named(T_STORM), TUE_9AM)).toEqual([
      'Water in today’s treatment with about ¼ inch by Wed 9 AM.',
      'Run it even if it is not your usual day.',
    ]);
    expect(linesOf(named(T_STORM), TUE_9AM, { labelFirst: false })).toEqual([
      'Today’s treatment needs about ¼ inch of water by Wed 9 AM.',
      'Rain and your regular watering both count.',
    ]);
  });

  test('a best-results window shortens our own hold to its label minimum', () => {
    expect(linesOf(named(T_STORM, SEDGEHAMMER), TUE_9AM)).toEqual([
      'Skip your turf watering until Wed 4 AM.',
      'After that, water in today’s treatment with about ¼ inch by Wed 9 AM.',
      'Run it even if it is not your usual day.',
    ]);
  });

  test('a best-results window beside a label best-results hold: the hold goes first, then the window', () => {
    const drive = ['Drive', TALAK[1]];
    expect(linesOf(named(T_STORM, drive), TUE_9AM)).toEqual([
      'Skip your turf watering until Thu 4 AM.',
      'After that, water in today’s treatment with about ¼ inch by Thu 9 AM.',
      'Run it even if it is not your usual day.',
    ]);
    // Our own hold beside it does not move the hold that stays.
    expect(linesOf(named(T_STORM, drive, SEDGEHAMMER), TUE_9AM)[0]).toBe('Skip your turf watering until Thu 4 AM.');
    // Nor does a bait hold give way to it: only a label direction moves a bait.
    expect(linesOf(named(T_STORM, BAIT), TUE_9AM)[1]).toBe('After that, water in today’s treatment with about ¼ inch by Sat 9 AM.');
  });

  test('a bait hold gives way to a water-in the label directs, and the instruction names both', () => {
    const ins = build(named(DYLOX, BAIT), at(TUE_9AM));
    expect(ins.state).toBe('water_in');
    expect(ins.lines[0]).toBe('Water in today’s treatment with about ¼ inch by 11 PM tonight.');
    expect(JSON.parse(JSON.stringify(ins)).yielded).toEqual({ holds: ['Bait'], waterIns: ['Dylox'] });
    // Our own window follows the bait hold; gate off the pair stays a clash.
    const fertilizer = build(named(FERTILIZER, BAIT), at(TUE_9AM));
    expect(fertilizer.lines[0]).toBe('Skip your turf watering until Sat 4 AM.');
    expect(fertilizer.yielded).toBeUndefined();
    expect(build(named(DYLOX, BAIT), { ...at(TUE_9AM), labelFirst: false }).noClaim.reason).toBe('water_in_conflict');
  });

  test('a humectant beside a hold takes its one-day window; alone it keeps its own', () => {
    expect(linesOf(named(HUMECTANT, TALAK), TUE_9AM)[1]).toBe('After that, water in today’s treatment with about ¼ inch by Thu 9 AM.');
    expect(linesOf(named(HUMECTANT, MEDALLION), TUE_9AM)[1]).toBe('After that, water in today’s treatment with about ¼ inch by Wed 9 AM.');
    expect(linesOf(named(HUMECTANT), TUE_9AM)[0]).toBe('Water in today’s treatment with about ¼ inch by 11 AM today.');
    expect(linesOf(named(HUMECTANT, TALAK), TUE_9AM, { labelFirst: false })[1]).toBe('After that, water in today’s treatment with about ¼ inch by Wed 11 AM.');
  });

  test('late day: an hours minimum ends by 9 PM so a full run fits before midnight', () => {
    for (const hold of [SPEEDZONE, SEDGEHAMMER]) {
      expect(linesOf(named(DYLOX, hold), TUE_6PM)).toEqual([
        'Skip your turf watering until 9 PM tonight.',
        'After that, water in today’s treatment with about ¼ inch by 11:59 PM tonight.',
        'Run it even if it is not your usual day.',
      ]);
    }
    // Too late even for that: no claim.
    expect(build(named(DYLOX, SEDGEHAMMER), at(TUE_830PM)).noClaim.reason).toBe('water_in_conflict');
  });

  test('late day: a minimum that is a label direction is never cut', () => {
    // 7 PM: advice may end at 9 PM; SpeedZone's "do not irrigate within 3 hours" ends at 10 PM, too late for a full run.
    expect(linesOf(named(DYLOX, SEDGEHAMMER), TUE_7PM)[0]).toBe('Skip your turf watering until 9 PM tonight.');
    const direction = build(named(DYLOX, SPEEDZONE), at(TUE_7PM));
    expect(direction.state).toBeNull();
    expect(direction.noClaim).toMatchObject({ reason: 'water_in_conflict', holdProducts: ['SpeedZone'], waterInProducts: ['Dylox'] });
  });

  test('two label musts that leave no full run late in the day are no claim, for the technician', () => {
    expect(linesOf(named(DYLOX, ANUEW), TUE_5PM)[1]).toBe('After that, water in today’s treatment with about ¼ inch by 11:59 PM tonight.');
    // 6 PM: Anuew's "Do not irrigate treated area for 4 hours" ends at 10 PM, too late for a full run before midnight.
    const late = build(named(DYLOX, ANUEW), at(TUE_6PM));
    expect(late.state).toBeNull();
    expect(late.noClaim).toEqual({ reason: 'water_in_conflict', products: ['Dylox', 'Anuew'], holdProducts: ['Anuew'], waterInProducts: ['Dylox'] });
    expect(JSON.parse(JSON.stringify(late)).noClaim).toBeUndefined();
  });

  test('every ladder line passes the customer-copy guards', () => {
    const cases = [
      [named(GRUBS, TALAK), TUE_9AM], [named(T_STORM, SEDGEHAMMER), TUE_9AM], [named(DYLOX, BAIT), TUE_9AM],
      [named(HUMECTANT, MEDALLION), TUE_9AM], [named(DYLOX, SPEEDZONE), TUE_6PM],
    ];
    for (const [rules, when] of cases) {
      for (const line of build(rules, at(when)).lines) {
        expect(findBannedCustomerCopy(line)).toEqual([]);
        expect(reentrySafetyClaimFinding(line)).toBeFalsy();
      }
    }
  });
});
