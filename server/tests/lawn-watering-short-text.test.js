const { buildWateringInstruction } = require('../services/service-report/lawn-watering-instruction');
const {
  shortWateringText,
  shortForecastSentence,
  morningWindowPhrase,
  humanWateringText,
  KEEP_OFF_LINES,
} = require('../services/service-report/lawn-watering-short-text');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');
const { stripFixedReentryTiming, REENTRY_SAFE_COPY } = require('../services/social-media');
const { parseETDateTime } = require('../utils/datetime-et');
const { countSegments } = require('../services/messaging/segment-counter');
const { PURPOSE_POLICY } = require('../services/messaging/policy');

// Fri Oct 23 2026, 7:04 PM ET (the owner's screenshot visit).
const AT = '2026-10-23T23:04:00Z';
const DRY = { mode: 'hold', hold_until: 'dry', source: 'label' };
const H24 = { mode: 'hold', hold_hours: 24, source: 'owner' };
const SHORT = { mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'label' };
const LONG = { mode: 'water_in', water_in_inches: 0.5, water_in_by_hours: 336, source: 'label' };
const NONE = { mode: 'none', source: 'label' };

const build = (rules, runtime = null) => buildWateringInstruction({ rules, completedAt: AT, runtime, plainWhenNoSetup: true, labelFirst: true });
const text = (rules, runtime) => shortWateringText(build(rules, runtime));

describe('shortWateringText', () => {
  test.each([
    ['until-dry hold', [DRY], 'Let the treatment dry before you water.'],
    ['timed hold', [H24], 'Skip lawn watering until Sat 8 PM.'],
    ['water in, no setup on file', [SHORT], 'Water about 1/4 inch by Sat 7 PM, even on an off day.'],
    ['long window only', [LONG], 'Get about 1/2 inch of water by Fri, Nov 6 at 6 PM. Rain and regular watering count.'],
    ['dry hold then water in', [DRY, SHORT], 'Let the treatment dry first. Then water about 1/4 inch by Sat 7 PM, even on an off day.'],
    ['timed hold then water in', [H24, SHORT], 'Skip lawn watering until Sat 8 PM. Then water about 1/4 inch by Sun 8 PM, even on an off day.'],
    ['dry hold then long', [DRY, LONG], 'Let the treatment dry first. Then get about 1/2 inch of water by Fri, Nov 6 at 6 PM. Rain and regular watering count.'],
    ['water in and long', [SHORT, LONG], 'Water about 1/4 inch by Sat 7 PM, even on an off day. Get about 1/2 inch total by Fri, Nov 6 at 6 PM. Rain and regular watering count.'],
    ['screenshot: dry hold, water in, long', [DRY, SHORT, LONG],
      'Let the treatment dry first. Then water about 1/4 inch by Sat 7 PM, even on an off day. Get about 1/2 inch total by Fri, Nov 6 at 6 PM. Rain and regular watering count.'],
    ['none', [NONE], 'No change. Keep your usual schedule.'],
  ])('%s', (_name, rules, expected) => {
    expect(text(rules)).toBe(expected);
  });

  test('keeps the same times and amounts as the full lines', () => {
    const instruction = build([DRY, SHORT, LONG]);
    const full = instruction.lines.join(' ');
    expect(full).toContain('by Sat 7 PM');
    expect(full).toContain('by Fri, Nov 6 at 6 PM');
    expect(shortWateringText(instruction)).toContain('by Sat 7 PM');
    expect(shortWateringText(instruction)).toContain('by Fri, Nov 6 at 6 PM');
  });

  // Accuracy over one segment: the screenshot shape is 183 characters, two
  // segments. Every shape, with the longest minutes clause and the longer rain
  // sentence, stays GSM-7 and within the purpose's segment target.
  test('every shape fits the watering text segment target with the lead-in', () => {
    const { maxSegments } = PURPOSE_POLICY.lawn_watering_instruction;
    const mixed = { headTypes: ['spray', 'rotor'] };
    const dry2 = { mode: 'hold', hold_until: 'dry', hold_hours: 2, source: 'label' };
    const rain = 'Rain forecast: about 1/2 inch between Sat 8 PM and Sun 2 PM. If 1/4 inch falls, skip the run. If not, run it.';
    const shapes = [[DRY], [H24], [SHORT], [LONG], [DRY, SHORT], [H24, SHORT], [DRY, LONG], [SHORT, LONG], [DRY, SHORT, LONG], [H24, LONG], [H24, SHORT, LONG], [NONE]];
    const bodies = [
      ...shapes.map((rules) => `Lawn watering: ${text(rules)}`),
      ...shapes.filter((rules) => rules.includes(SHORT)).map((rules) => `Lawn watering: ${text(rules, mixed)}`),
      `Lawn watering: ${text([dry2, H24, SHORT], mixed)} ${rain}`,
    ];
    expect(`Lawn watering: ${text([DRY, SHORT, LONG])}`).toHaveLength(183);
    bodies.forEach((body) => {
      expect(body).not.toContain('null');
      const { encoding, segmentCount } = countSegments(body);
      expect(encoding).toBe('GSM_7');
      expect(segmentCount).toBeLessThanOrEqual(maxSegments);
    });
  });

  test('minutes from the setup on file', () => {
    expect(text([SHORT], { headTypes: ['spray'] })).toBe('Water by Sat 7 PM, about 15 min per zone, even on an off day.');
    expect(text([SHORT], { headTypes: ['spray', 'rotor'] })).toBe('Water by Sat 7 PM: spray zones about 15 min, rotor zones about 40 min, even on an off day.');
    expect(text([SHORT], { headTypes: ['drip'] })).toBe('Water by Sat 7 PM, one full cycle on each zone, even on an off day.');
  });

  test('a timed hold that also waits for drying keeps both conditions', () => {
    const dry2 = { mode: 'hold', hold_until: 'dry', hold_hours: 2, source: 'label' };
    expect(text([dry2])).toBe('Skip lawn watering until 10 PM tonight and the treatment is dry.');
    const dry24 = { mode: 'hold', hold_until: 'dry', hold_hours: 24, source: 'owner' };
    expect(text([dry24])).toBe('Skip lawn watering until Sat 8 PM and the treatment is dry.');
  });

  test('an unknown or broken shape returns null (the full lines go out)', () => {
    expect(shortWateringText(null)).toBeNull();
    expect(shortWateringText({ state: null, lines: [] })).toBeNull();
    expect(shortWateringText({ state: 'water_in', lines: ['x.'] })).toBeNull();
    expect(shortWateringText({ state: 'hold', holdUntilLabel: 'something else', lines: ['x.'] })).toBeNull();
    const instruction = build([SHORT, LONG]);
    expect(shortWateringText({ ...instruction, later: { ...instruction.later, waterInBy: 'bad' } })).toBeNull();
  });
});

describe('shortForecastSentence', () => {
  const water = build([SHORT]);
  test('plain water in', () => {
    const instruction = { ...water, forecast: { inches: 0.4, checkpointLabel: 'Sat 1 PM', line: 'full' } };
    expect(shortForecastSentence(instruction, 'full')).toBe('Rain forecast: about 0.4 inch by Sat 1 PM. If 1/4 inch falls by then, skip the run. If not, run it.');
  });
  test('after a timed hold names both ends', () => {
    const held = build([H24, SHORT]);
    const instruction = { ...held, forecast: { inches: 0.5, checkpointLabel: 'Sun 2 PM', afterHold: true, line: 'full' } };
    expect(shortForecastSentence(instruction, 'full')).toBe('Rain forecast: about 1/2 inch between Sat 8 PM and Sun 2 PM. If 1/4 inch falls, skip the run. If not, run it.');
  });
  test('no full sentence due: none', () => {
    expect(shortForecastSentence({ ...water, forecast: { inches: 0.4, checkpointLabel: 'Sat 1 PM' } }, null)).toBeNull();
  });
});

// GATE_LAWN_WATERING_TEXT_HOURS (owner 2026-12-03, Option 1A): only the "by <label>" phrase of the plain run clause
// becomes the morning window; hold/drying, long-window and no-change sentences are unchanged. Default (no option / gate
// off) = legacy text, byte for byte. Never recommends evening (8 PM - midnight) watering.
describe('shortWateringText with the morning window', () => {
  const base = { state: 'water_in', waterInByLabel: 'Fri 12 PM', waterInInches: 0.25, amountOnly: true };
  const EARLY = { morningWindow: 'Fri morning between 12:01 and 4 AM' };
  const SIX_AM = { morningWindow: 'Fri morning at 6 AM' };

  test.each([
    ['amount only', base, 'Water about 1/4 inch by Fri 12 PM, even on an off day.',
      'Water about 1/4 inch Fri morning between 12:01 and 4 AM, even on an off day.',
      'Water about 1/4 inch Fri morning at 6 AM, even on an off day.'],
    ['measured minutes', { ...base, amountOnly: false, minutes: { measured: 20 } }, 'Water by Fri 12 PM, about 20 min per zone, even on an off day.',
      'Water Fri morning between 12:01 and 4 AM, about 20 min per zone, even on an off day.',
      'Water Fri morning at 6 AM, about 20 min per zone, even on an off day.'],
    ['spray and rotor', { ...base, amountOnly: false, minutes: { spray: 12, rotor: 30 } }, 'Water by Fri 12 PM: spray zones about 12 min, rotor zones about 30 min, even on an off day.',
      'Water Fri morning between 12:01 and 4 AM: spray zones about 12 min, rotor zones about 30 min, even on an off day.',
      'Water Fri morning at 6 AM: spray zones about 12 min, rotor zones about 30 min, even on an off day.'],
    ['one kind of head', { ...base, amountOnly: false, minutes: { rotor: 30 } }, 'Water by Fri 12 PM, about 30 min per zone, even on an off day.',
      'Water Fri morning between 12:01 and 4 AM, about 30 min per zone, even on an off day.',
      'Water Fri morning at 6 AM, about 30 min per zone, even on an off day.'],
    ['unknown heads', { ...base, amountOnly: false, minutes: { unknown: true } }, 'Water by Fri 12 PM, one full cycle on each zone, even on an off day.',
      'Water Fri morning between 12:01 and 4 AM, one full cycle on each zone, even on an off day.',
      'Water Fri morning at 6 AM, one full cycle on each zone, even on an off day.'],
  ])('%s', (_name, instruction, legacy, early, sixAm) => {
    expect(shortWateringText(instruction)).toBe(legacy);
    expect(shortWateringText(instruction, {})).toBe(legacy);
    expect(shortWateringText(instruction, { morningWindow: null })).toBe(legacy);
    expect(shortWateringText(instruction, EARLY)).toBe(early);
    expect(shortWateringText(instruction, SIX_AM)).toBe(sixAm);
  });

  test('a 24h hold with dry flag preserves the drying condition and names the next morning window', () => {
    const held = {
      ...base,
      state: 'hold_then_water_in',
      completedAt: '2026-12-03T19:04:53.502Z',
      holdUntil: '2026-12-04T20:00:00.000Z',
      holdUntilLabel: 'Fri 3 PM',
      holdUntilPlanLabel: 'Fri 3 PM and the spray has dried',
      waterInBy: '2026-12-05T20:00:00.000Z',
      waterInByLabel: 'Sat 3 PM',
    };
    expect(shortWateringText(held)).toBe('Skip lawn watering until Fri 3 PM and the treatment is dry. Then water about 1/4 inch by Sat 3 PM, even on an off day.');
    expect(shortWateringText(held, { morningWindow: 'Sat morning between 12:01 and 4 AM' }))
      .toBe('Skip lawn watering until Fri 3 PM and the treatment is dry. Then water about 1/4 inch Sat morning between 12:01 and 4 AM, even on an off day.');
    expect(shortWateringText(held, { morningWindow: 'Sat morning at 6 AM' }))
      .toBe('Skip lawn watering until Fri 3 PM and the treatment is dry. Then water about 1/4 inch Sat morning at 6 AM, even on an off day.');
  });

  test('the long window, the hold-only and the no-change texts ignore morningWindow', () => {
    const long = { ...base, longWindow: true, waterInByLabel: 'Fri, Nov 20 at 6 PM' };
    expect(shortWateringText(long, EARLY)).toBe(shortWateringText(long));
    const hold = { state: 'hold', holdUntil: '2026-11-13T18:00:00.000Z', holdUntilLabel: 'Fri 1 PM' };
    expect(shortWateringText(hold, EARLY)).toBe('Skip lawn watering until Fri 1 PM.');
    expect(shortWateringText({ state: 'none' }, EARLY)).toBe('No change. Keep your usual schedule.');
  });

  test('the later total sentence keeps its own deadline', () => {
    const withLater = { ...base, completedAt: '2026-11-12T23:00:00.000Z', later: { waterInInches: 0.5, waterInBy: '2026-11-19T23:00:00.000Z' } };
    const rendered = shortWateringText(withLater, EARLY);
    expect(rendered).toMatch(/^Water about 1\/4 inch Fri morning between 12:01 and 4 AM, even on an off day\. Get about 1\/2 inch total by /);
    expect(rendered.endsWith(shortWateringText(withLater).split('even on an off day. ')[1])).toBe(true);
  });

  test('every morning sentence is GSM-7 and fits the purpose within two segments with the lead-in', () => {
    const { maxSegments } = PURPOSE_POLICY.lawn_watering_instruction;
    const shapes = [
      base,
      { ...base, amountOnly: false, minutes: { spray: 12, rotor: 30 } },
      { ...base, state: 'hold_then_water_in', completedAt: '2026-11-12T18:00:00.000Z', holdUntil: '2026-11-13T18:00:00.000Z', holdUntilLabel: 'Fri 1 PM', holdUntilPlanLabel: 'Fri 1 PM and the spray has dried' },
    ];
    for (const phrase of ['Sat morning between 12:01 and 4 AM', 'Sat morning at 6 AM']) {
      shapes.forEach((shape) => {
        const body = `Lawn watering: ${shortWateringText(shape, { morningWindow: phrase })}`;
        expect(body).not.toMatch(/8 PM|midnight/i);
        const { encoding, segmentCount } = countSegments(body);
        expect(encoding).toBe('GSM_7');
        expect(segmentCount).toBeLessThanOrEqual(maxSegments);
      });
    }
  });
});

describe('morningWindowPhrase', () => {
  const et = (s) => parseETDateTime(s).toISOString();
  const PHASE_III = Object.freeze({ maxDaysPerWeek: 1, allowedHours: [{ start: '00:01', end: '04:00' }, { start: '20:00', end: '23:59' }], noHourRestriction: false });
  const SIX_AM_POLICY = Object.freeze({ maxDaysPerWeek: 2, allowedHours: [{ start: '00:00', end: '10:00' }, { start: '16:00', end: '23:59' }], noHourRestriction: false });
  const NO_HOUR_RESTRICTION = Object.freeze({ maxDaysPerWeek: 2, allowedHours: null, noHourRestriction: true });
  const inPhaseIII = () => PHASE_III;
  const inSixAm = () => SIX_AM_POLICY;
  const inUnrestricted = () => NO_HOUR_RESTRICTION;
  const at = (completed, deadline, hold = null, extra = {}) => ({
    state: hold ? 'hold_then_water_in' : 'water_in', completedAt: et(completed), waterInBy: et(deadline), ...(hold ? { holdUntil: et(hold) } : {}), ...extra,
  });

  test('Phase III picks the next early-morning 12:01-4 AM window, never evening 8 PM-midnight', () => {
    // Plain water-in: Thu 2 PM -> Fri 12 PM -> Fri morning 12:01-4 AM
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00'), inPhaseIII)).toBe('Fri morning between 12:01 and 4 AM');
    // 24h hold ending Fri 3 PM followed by a Saturday water-in deadline -> Sat morning 12:01-4 AM
    expect(morningWindowPhrase(at('2026-12-03T14:04', '2026-12-05T15:00', '2026-12-04T15:00'), inPhaseIII)).toBe('Sat morning between 12:01 and 4 AM');
  });

  test('when 6 AM is allowed (06:00-10:00+ or noHourRestriction) and the run fits, picks "<Day> morning at 6 AM"', () => {
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00'), inSixAm)).toBe('Fri morning at 6 AM');
    expect(morningWindowPhrase(at('2026-12-03T14:04', '2026-12-05T15:00', '2026-12-04T15:00'), inUnrestricted)).toBe('Sat morning at 6 AM');
    // Policy covering 06:00-10:00 (SWFWMD Year-Round 10 AM cutoff) fits multi-zone rotor runs starting at 6 AM
    const toTen = () => ({ maxDaysPerWeek: 2, allowedHours: [{ start: '00:00', end: '10:00' }], noHourRestriction: false });
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T10:00', null, { minutes: { rotor: 80 } }), toTen)).toBe('Fri morning at 6 AM');
    // Narrow 06:00-08:00 policy cannot guarantee multi-zone rotor runs finish before 8 AM -> falls back to deadline wording
    const toEight = () => ({ maxDaysPerWeek: 2, allowedHours: [{ start: '06:00', end: '08:00' }], noHourRestriction: false });
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00', null, { minutes: { rotor: 80 } }), toEight)).toBeNull();
    // Deadline before 10:00 (less than the 4-hour 6 AM run floor) falls back to deadline wording
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T09:30'), inSixAm)).toBeNull();
    // Prescribed cycle longer than the 4-hour 06:00-10:00 window (e.g. 250 min) falls back unless wider window allows it
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00', null, { minutes: { measured: 250 } }), toTen)).toBeNull();
    const toEleven = () => ({ maxDaysPerWeek: 2, allowedHours: [{ start: '00:00', end: '11:00' }], noHourRestriction: false });
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00', null, { minutes: { measured: 250 } }), toEleven)).toBe('Fri morning at 6 AM');
    // On DST spring-forward (2027-03-14), 00:01-04:00 is only 179 elapsed minutes: a 180-min cycle does not fit
    expect(morningWindowPhrase(at('2027-03-13T14:00', '2027-03-14T14:00', null, { minutes: { measured: 180 } }), inPhaseIII)).toBeNull();
    expect(morningWindowPhrase(at('2027-03-13T14:00', '2027-03-14T14:00', null, { minutes: { measured: 179 } }), inPhaseIII)).toBe('Sun morning between 12:01 and 4 AM');
  });

  test('nowMs floor prevents naming a morning window that already started on a delayed send', () => {
    const inst = at('2026-11-12T14:00', '2026-11-13T12:00');
    // Delayed send at Fri 1:30 AM: Fri 00:01-04:00 already started -> null under Phase III, still fits Fri 6 AM when unrestricted
    const delayedNow = parseETDateTime('2026-11-13T01:30').getTime();
    expect(morningWindowPhrase(inst, inPhaseIII, { nowMs: delayedNow })).toBeNull();
    expect(morningWindowPhrase(inst, inUnrestricted, { nowMs: delayedNow })).toBe('Fri morning at 6 AM');
    // Delayed send at Fri 6:15 AM: Fri 6 AM already passed too -> null
    expect(morningWindowPhrase(inst, inUnrestricted, { nowMs: parseETDateTime('2026-11-13T06:15').getTime() })).toBeNull();
  });

  test('same-day deadline (e.g. Dylox by 11 PM tonight) has no morning window -> returns null (never evening)', () => {
    expect(morningWindowPhrase(at('2026-11-12T10:00', '2026-11-12T23:00'), inPhaseIII)).toBeNull();
    expect(morningWindowPhrase(at('2026-11-12T10:00', '2026-11-12T23:59'), inPhaseIII)).toBeNull();
    expect(morningWindowPhrase(at('2026-11-12T10:00', '2026-11-12T23:59'), inSixAm)).toBeNull();
  });

  test('a hold ending past 12:01 AM moves to the next morning if it fits before deadline, else null', () => {
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-15T12:00', '2026-11-14T01:00'), inPhaseIII)).toBe('Sun morning between 12:01 and 4 AM');
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-14T22:00', '2026-11-14T01:00'), inPhaseIII)).toBeNull();
  });

  test('a window six or more days after completion keeps the deadline wording', () => {
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-19T12:00', '2026-11-17T15:00'), inPhaseIII)).toBeNull();
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-18T12:00', '2026-11-16T15:00'), inPhaseIII)).toBe('Tue morning between 12:01 and 4 AM');
  });

  test.each([
    ['no policy', () => null],
    ['zero-day watering ban', () => ({ maxDaysPerWeek: 0, allowedHours: null, noHourRestriction: true })],
    ['malformed allowedHours even with noHourRestriction', () => ({ maxDaysPerWeek: 2, allowedHours: null, allowedHoursMalformed: true, noHourRestriction: true })],
    ['no hours on the policy', () => ({ maxDaysPerWeek: 1, allowedHours: null, noHourRestriction: false })],
    ['evening window only (never recommended)', () => ({ maxDaysPerWeek: 1, allowedHours: [{ start: '20:00', end: '23:59' }], noHourRestriction: false })],
    ['overnight window that ends early', () => ({ maxDaysPerWeek: 1, allowedHours: [{ start: '00:01', end: '03:30' }], noHourRestriction: false })],
    ['overnight window that starts late', () => ({ maxDaysPerWeek: 1, allowedHours: [{ start: '01:00', end: '04:00' }], noHourRestriction: false })],
    ['morning window that ends before 10 AM', () => ({ maxDaysPerWeek: 2, allowedHours: [{ start: '05:00', end: '09:59' }], noHourRestriction: false })],
  ])('%s returns null', (_name, policyAt) => {
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00'), policyAt)).toBeNull();
  });

  test('policy expiry (e.g. 2027-03-31 SWFWMD expiry) fails closed to null when window lands after expiry', () => {
    const expiresMar31 = (instant) => (instant.getTime() < parseETDateTime('2027-04-01T00:00').getTime() ? PHASE_III : null);
    // Mar 30 2 PM -> Mar 31 morning still covered
    expect(morningWindowPhrase(at('2027-03-30T14:00', '2027-03-31T14:00'), expiresMar31)).toBe('Wed morning between 12:01 and 4 AM');
    // Mar 31 2 PM -> Apr 1 morning after expiry -> null
    expect(morningWindowPhrase(at('2027-03-31T14:00', '2027-04-01T14:00'), expiresMar31)).toBeNull();
  });

  test('DST spring-forward (2027-03-14) and fall-back (2027-11-07) resolve exact ET instants', () => {
    const seen = [];
    const spyPhaseIII = (instant) => { seen.push(instant.toISOString()); return PHASE_III; };
    // Spring-forward Sun 2027-03-14: 00:01 EST is 05:01Z, 04:00 EDT is 08:00Z
    expect(morningWindowPhrase(at('2027-03-13T14:00', '2027-03-14T14:00'), spyPhaseIII)).toBe('Sun morning between 12:01 and 4 AM');
    // Fall-back Sun 2027-11-07: 00:01 EDT is 04:01Z, 04:00 EST is 09:00Z
    expect(morningWindowPhrase(at('2027-11-06T14:00', '2027-11-07T14:00'), spyPhaseIII)).toBe('Sun morning between 12:01 and 4 AM');
    expect(seen).toEqual(['2027-03-14T05:01:00.000Z', '2027-11-07T04:01:00.000Z']);

    const seen6 = [];
    const spySix = (instant) => { seen6.push(instant.toISOString()); return SIX_AM_POLICY; };
    // 06:00 EDT on spring-forward = 10:00Z; 06:00 EST on fall-back = 11:00Z
    expect(morningWindowPhrase(at('2027-03-13T14:00', '2027-03-14T14:00'), spySix)).toBe('Sun morning at 6 AM');
    expect(morningWindowPhrase(at('2027-11-06T14:00', '2027-11-07T14:00'), spySix)).toBe('Sun morning at 6 AM');
    expect(seen6.filter((s) => s.endsWith('00:00.000Z'))).toEqual(['2027-03-14T10:00:00.000Z', '2027-11-07T11:00:00.000Z']);
  });

  test.each([
    ['no instruction', null, inPhaseIII],
    ['no policy reader', at('2026-11-12T14:00', '2026-11-13T12:00'), undefined],
    ['no deadline', { state: 'water_in', completedAt: '2026-11-12T19:00:00.000Z' }, inPhaseIII],
    ['no completion time', { state: 'water_in', waterInBy: '2026-11-13T19:00:00.000Z' }, inPhaseIII],
  ])('%s returns null', (_name, instruction, policyAt) => {
    expect(morningWindowPhrase(instruction, policyAt)).toBeNull();
  });

  test('minStartMs skips morning windows before a rain checkpoint and picks the next lawful morning', () => {
    const instr = at('2026-11-12T14:00', '2026-11-14T15:00');
    // Rain checkpoint is Fri 6 PM -> Fri 12:01-4 AM already passed, so pick Sat morning
    expect(morningWindowPhrase(instr, inPhaseIII, { minStartMs: parseETDateTime('2026-11-13T18:00').getTime() }))
      .toBe('Sat morning between 12:01 and 4 AM');
    // Rain checkpoint is Fri 6 AM, deadline Fri 12 PM -> no lawful Phase III morning window fits after checkpoint
    const shortInstr = at('2026-11-12T14:00', '2026-11-13T12:00');
    expect(morningWindowPhrase(shortInstr, inPhaseIII, { minStartMs: parseETDateTime('2026-11-13T06:00').getTime() }))
      .toBeNull();
  });
});

describe('humanWateringText (GATE_LAWN_WATERING_TEXT_VOICE)', () => {
  const base = { state: 'water_in', waterInByLabel: 'Fri 12 PM', waterInInches: 0.25, amountOnly: true };
  const EARLY = 'Fri morning between 12:01 and 4 AM';
  const SIX_AM = 'Fri morning at 6 AM';
  const KEEP_WATERED = "Keep people and pets off the lawn until it's watered in and dry.";
  const KEEP_DRY = "Keep people and pets off the lawn until it's dry.";

  test('renders natural tech-voice text with keep-off line FIRST and GSM-7 <=2 segments for standard granular visit', () => {
    const body = humanWateringText(base, {
      morningWindow: EARLY,
      techFirstName: 'Matt Schwab',
      reentryRule: 'watered_in_and_dry',
    });
    expect(body).toBe(`Hey, it's Matt with Waves. ${KEEP_WATERED} Run about 1/4 inch Fri morning (12:01-4 AM, ok on an off day).`);
    const seg = countSegments(body);
    expect(seg.encoding).toBe('GSM_7');
    expect(seg.segmentCount).toBeLessThanOrEqual(2);
  });

  test('renders portal measured minutes and mixed spray/rotor minutes naturally', () => {
    const measured = humanWateringText(
      { ...base, amountOnly: false, minutes: { measured: 20 } },
      { morningWindow: EARLY, techFirstName: 'Matt', reentryRule: 'watered_in_and_dry' },
    );
    expect(measured).toBe(`Hey, it's Matt with Waves. ${KEEP_WATERED} Run about 20 min per zone Fri morning (12:01-4 AM, ok on an off day).`);
    expect(countSegments(measured).encoding).toBe('GSM_7');
    expect(countSegments(measured).segmentCount).toBeLessThanOrEqual(2);

    const mixed = humanWateringText(
      { ...base, amountOnly: false, minutes: { spray: 15, rotor: 40 } },
      { morningWindow: SIX_AM, techFirstName: 'Adam', reentryRule: 'watered_in_and_dry' },
    );
    expect(mixed).toBe(`Hey, it's Adam with Waves. ${KEEP_WATERED} Run Fri morning at 6 AM (ok on an off day): spray zones about 15 min, rotors about 40 min.`);
    expect(countSegments(mixed).segmentCount).toBeLessThanOrEqual(2);
  });

  test('24h hold with drying requirement keeps BOTH conditions ("and it\'s dry") and keep-off line first', () => {
    const held = {
      ...base,
      state: 'hold_then_water_in',
      holdUntil: '2026-12-04T20:00:00.000Z',
      holdUntilLabel: 'Fri 3 PM',
      holdUntilPlanLabel: 'Fri 3 PM and the spray has dried',
      waterInByLabel: 'Sat 3 PM',
    };
    const body = humanWateringText(held, {
      morningWindow: 'Sat morning between 12:01 and 4 AM',
      techFirstName: 'Matt',
      reentryRule: 'watered_in_and_dry',
    });
    expect(body).toBe(`Hey, it's Matt with Waves. ${KEEP_WATERED} Hold off watering until Fri 3 PM and it's dry, then run about 1/4 inch Sat morning (12:01-4 AM, ok on an off day).`);
    expect(countSegments(body).segmentCount).toBe(2);
  });

  test('spray-only hold and no-change render cleanly within 1 segment', () => {
    const hold = { state: 'hold', holdUntil: '2026-11-13T18:00:00.000Z', holdUntilLabel: 'Fri 1 PM' };
    expect(humanWateringText(hold, { techFirstName: 'Matt', reentryRule: 'dry' }))
      .toBe(`Hey, it's Matt with Waves. ${KEEP_DRY} Hold off watering until Fri 1 PM.`);
    expect(humanWateringText({ state: 'none' }, { techFirstName: 'Matt', reentryRule: 'dry' }))
      .toBe(`Hey, it's Matt with Waves. ${KEEP_DRY} No watering change today - keep your normal schedule.`);
  });

  test('fails closed on unknown/default reentry rule (never invents a weaker condition)', () => {
    for (const rule of ['default', null, undefined, 'custom']) {
      const body = humanWateringText(base, { morningWindow: EARLY, techFirstName: 'Matt', reentryRule: rule });
      expect(body).not.toMatch(/Keep people and pets off/i);
      expect(body).toBe("Hey, it's Matt with Waves. Run about 1/4 inch Fri morning (12:01-4 AM, ok on an off day).");
    }
  });

  test('non-GSM-7 or missing tech names fall back to "Hey, it\'s Waves." so encoding stays GSM-7', () => {
    for (const bad of ['José', 'Matt🌿', '', null, undefined, 'A'.repeat(25)]) {
      const body = humanWateringText(base, { morningWindow: EARLY, techFirstName: bad, reentryRule: 'dry' });
      expect(body.startsWith("Hey, it's Waves. ")).toBe(true);
      expect(countSegments(body).encoding).toBe('GSM_7');
    }
  });

  test('never contains banned safety/evening/non-GSM-7 words and trims long shapes to <= 2 segments without dropping hold or keep-off', () => {
    const complex = {
      state: 'hold_then_water_in',
      completedAt: '2026-11-12T23:00:00.000Z',
      holdUntil: '2026-11-13T20:00:00.000Z',
      holdUntilLabel: 'Fri 3 PM',
      holdUntilPlanLabel: 'Fri 3 PM and the spray has dried',
      waterInByLabel: 'Sat 3 PM',
      waterInInches: 0.25,
      amountOnly: false,
      minutes: { spray: 15, rotor: 40 },
      later: { waterInInches: 0.5, waterInBy: '2026-11-19T23:00:00.000Z' },
      forecast: { inches: 0.5, checkpointLabel: 'Sat 9 AM', afterHold: true },
    };
    const body = humanWateringText(complex, {
      morningWindow: 'Sat morning between 12:01 and 4 AM',
      techFirstName: 'Matt',
      reentryRule: 'watered_in_and_dry',
      forecastLine: 'About 1/2 inch of rain is forecast...',
    });
    expect(body).not.toBeNull();
    expect(body).toContain(KEEP_WATERED);
    expect(body).toContain("Hold off watering until Fri 3 PM and it's dry");
    expect(body).not.toMatch(/confirms? timing|\bsafe\b|pet-safe|\bkids\b|8 PM|midnight|\u2014|\u2019/i);
    const { encoding, segmentCount } = countSegments(body);
    expect(encoding).toBe('GSM_7');
    expect(segmentCount).toBeLessThanOrEqual(PURPOSE_POLICY.lawn_watering_instruction.maxSegments);
  });

  test('KEEP_OFF_LINES is frozen to the exact two owner-approved strings (no tech-confirms hedge)', () => {
    expect(Object.isFrozen(KEEP_OFF_LINES)).toBe(true);
    expect(Object.keys(KEEP_OFF_LINES).sort()).toEqual(['dry', 'watered_in_and_dry']);
    expect(KEEP_OFF_LINES).toEqual({
      dry: KEEP_DRY,
      watered_in_and_dry: KEEP_WATERED,
    });
  });

  test('compliance guard matrix: every keep-off rule x state x window x trim shape passes copy/reentry/GSM-7 guards', () => {
    const heldMix = {
      ...base,
      state: 'hold_then_water_in',
      holdUntil: '2026-12-05T17:00:00.000Z',
      holdUntilLabel: 'Sat 12 PM',
      holdUntilPlanLabel: 'Sat 12 PM and the spray has dried',
      waterInByLabel: 'Sun 12 PM',
    };
    const longTrim = {
      ...heldMix,
      completedAt: '2026-12-04T16:00:00.000Z',
      amountOnly: false,
      minutes: { spray: 15, rotor: 40 },
      later: { waterInInches: 0.5, waterInBy: '2026-12-18T17:00:00.000Z' },
      forecast: { inches: 0.5, checkpointLabel: 'Sat 6 PM', afterHold: true },
    };
    const dryHoldWaterIn = {
      ...base,
      state: 'hold_then_water_in',
      holdUntil: null,
      holdUntilLabel: 'today’s treatment has dried',
    };
    const cases = [
      { instr: { state: 'none' }, rule: 'dry', morningWindow: null },
      { instr: { state: 'hold', holdUntil: '2026-12-05T17:00:00.000Z', holdUntilLabel: 'Sat 12 PM' }, rule: 'dry', morningWindow: null },
      { instr: base, rule: 'watered_in_and_dry', morningWindow: EARLY },
      { instr: base, rule: 'watered_in_and_dry', morningWindow: SIX_AM },
      { instr: base, rule: 'watered_in_and_dry', morningWindow: null },
      { instr: dryHoldWaterIn, rule: 'watered_in_and_dry', morningWindow: EARLY },
      { instr: heldMix, rule: 'watered_in_and_dry', morningWindow: 'Sun morning between 12:01 and 4 AM' },
      { instr: { ...base, amountOnly: false, minutes: { measured: 20 } }, rule: 'watered_in_and_dry', morningWindow: EARLY },
      { instr: { ...base, amountOnly: false, minutes: { spray: 15, rotor: 40 } }, rule: 'watered_in_and_dry', morningWindow: EARLY },
      { instr: longTrim, rule: 'watered_in_and_dry', morningWindow: 'Sun morning between 12:01 and 4 AM', forecastLine: 'Rain forecast' },
    ];

    for (const c of cases) {
      const body = humanWateringText(c.instr, {
        morningWindow: c.morningWindow,
        techFirstName: 'Matt',
        reentryRule: c.rule,
        forecastLine: c.forecastLine || null,
      });
      expect(body).not.toBeNull();
      const expectedLine = KEEP_OFF_LINES[c.rule];
      expect(body).toContain(expectedLine);
      expect(body.split(expectedLine).length - 1).toBe(1);
      expect(body).not.toMatch(/confirms? timing/i);
      expect(customerCopyViolations(body)).toEqual([]);
      const stripped = stripFixedReentryTiming(body, REENTRY_SAFE_COPY);
      expect(stripped.changed).toBe(false);
      expect(stripped.text).toBe(body);
      const seg = countSegments(body);
      expect(seg.encoding).toBe('GSM_7');
      expect(seg.segmentCount).toBeLessThanOrEqual(2);
      expect(body.length).toBeLessThanOrEqual(306);
      if (c.instr.state === 'hold_then_water_in') {
        expect(body).toContain(c.instr.holdUntil ? "Hold off watering until Sat 12 PM and it's dry" : 'Let it dry first, then run');
        expect(body).toContain(KEEP_WATERED);
      }
    }

    // Confirm longTrim actually exercised a priority trim pass (shortened lead or dropped optional rain/off-day)
    const trimmed = humanWateringText(longTrim, {
      morningWindow: 'Sun morning between 12:01 and 4 AM',
      techFirstName: 'Matt',
      reentryRule: 'watered_in_and_dry',
      forecastLine: 'Rain forecast',
    });
    expect(trimmed.startsWith('Matt at Waves: ')).toBe(true);
    expect(trimmed).toContain(KEEP_WATERED);
    expect(trimmed).toContain("Hold off watering until Sat 12 PM and it's dry");

    // Unknown or fixed-hour reentry classes must fail closed (never invent KEEP_DRY)
    for (const unknown of ['default', 'hours_24', 'rei_4h', 'custom', null, undefined]) {
      const body = humanWateringText(heldMix, {
        morningWindow: 'Sun morning between 12:01 and 4 AM',
        techFirstName: 'Matt',
        reentryRule: unknown,
      });
      expect(body).not.toContain(KEEP_DRY);
      expect(body).not.toContain(KEEP_WATERED);
      expect(body).not.toMatch(/Keep people and pets off|confirms? timing/i);
    }
  });
});
