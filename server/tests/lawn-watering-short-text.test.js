const { buildWateringInstruction } = require('../services/service-report/lawn-watering-instruction');
const {
  shortWateringText,
  shortForecastSentence,
  morningWindowPhrase,
  humanWateringText,
  weedOnlyText, KEEP_OFF_LINES,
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
    ['until-dry hold', [DRY], 'Skip lawn watering until Sat 4 AM.'],
    ['timed hold', [H24], 'Skip lawn watering until Sun 4 AM.'],
    ['water in, no setup on file', [SHORT], 'Water about 1/4 inch by Sat 7 PM, even on an off day.'],
    ['long window only', [LONG], 'Get about 1/2 inch of water by Fri, Nov 6 at 6 PM. Rain and regular watering count.'],
    ['dry hold then water in', [DRY, SHORT], 'Skip lawn watering until Sat 4 AM. Then water about 1/4 inch by Sat 7 PM, even on an off day.'],
    ['timed hold then water in', [H24, SHORT], 'Skip lawn watering until Sun 4 AM. Then water about 1/4 inch by Sun 8 PM, even on an off day.'],
    ['dry hold then long', [DRY, LONG], 'Skip lawn watering until Sat 4 AM. Then get about 1/2 inch of water by Fri, Nov 6 at 6 PM. Rain and regular watering count.'],
    ['water in and long', [SHORT, LONG], 'Water about 1/4 inch by Sat 7 PM, even on an off day. Get about 1/2 inch total by Fri, Nov 6 at 6 PM. Rain and regular watering count.'],
    ['screenshot: dry hold, water in, long', [DRY, SHORT, LONG],
      'Skip lawn watering until Sat 4 AM. Then water about 1/4 inch by Sat 7 PM, even on an off day. Get about 1/2 inch total by Fri, Nov 6 at 6 PM. Rain and regular watering count.'],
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

  // Accuracy over one segment: the screenshot shape is 189 characters, two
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
    expect(`Lawn watering: ${text([DRY, SHORT, LONG])}`).toHaveLength(189);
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

  test('a hold that waits for drying names the morning only', () => {
    const dry2 = { mode: 'hold', hold_until: 'dry', hold_hours: 2, source: 'label' };
    expect(text([dry2])).toBe('Skip lawn watering until Sat 4 AM.');
    const dry24 = { mode: 'hold', hold_until: 'dry', hold_hours: 24, source: 'owner' };
    expect(text([dry24])).toBe('Skip lawn watering until Sun 4 AM.');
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

// GATE_LAWN_WATERING_TEXT_HOURS (owner 2026-12-20): only the "by <label>" phrase of the plain run clause
// becomes the 4-6 AM morning window; hold/drying, long-window and no-change sentences are unchanged. Default
// (no option / gate off) = legacy text, byte for byte. Never recommends evening (8 PM - midnight) watering.
describe('shortWateringText with the morning window', () => {
  const base = { state: 'water_in', waterInByLabel: 'Fri 12 PM', waterInInches: 0.25, amountOnly: true };
  const MORNING = { morningWindow: 'Fri morning starting at 4 AM' };

  test.each([
    ['amount only', base, 'Water about 1/4 inch by Fri 12 PM, even on an off day.',
      'Water about 1/4 inch Fri morning starting at 4 AM, even on an off day.'],
    ['measured minutes', { ...base, amountOnly: false, minutes: { measured: 20 } }, 'Water by Fri 12 PM, about 20 min per zone, even on an off day.',
      'Water Fri morning starting at 4 AM, about 20 min per zone, even on an off day.'],
    ['spray and rotor', { ...base, amountOnly: false, minutes: { spray: 12, rotor: 30 } }, 'Water by Fri 12 PM: spray zones about 12 min, rotor zones about 30 min, even on an off day.',
      'Water Fri morning starting at 4 AM: spray zones about 12 min, rotor zones about 30 min, even on an off day.'],
    ['one kind of head', { ...base, amountOnly: false, minutes: { rotor: 30 } }, 'Water by Fri 12 PM, about 30 min per zone, even on an off day.',
      'Water Fri morning starting at 4 AM, about 30 min per zone, even on an off day.'],
    ['unknown heads', { ...base, amountOnly: false, minutes: { unknown: true } }, 'Water by Fri 12 PM, one full cycle on each zone, even on an off day.',
      'Water Fri morning starting at 4 AM, one full cycle on each zone, even on an off day.'],
  ])('%s', (_name, instruction, legacy, morning) => {
    expect(shortWateringText(instruction)).toBe(legacy);
    expect(shortWateringText(instruction, {})).toBe(legacy);
    expect(shortWateringText(instruction, { morningWindow: null })).toBe(legacy);
    expect(shortWateringText(instruction, MORNING)).toBe(morning);
  });

  test('a hold frozen before 2026-12-30 with a dry flag preserves the drying condition and names the next morning window', () => {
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
    expect(shortWateringText(held, { morningWindow: 'Sat morning starting at 4 AM' }))
      .toBe('Skip lawn watering until Fri 3 PM and the treatment is dry. Then water about 1/4 inch Sat morning starting at 4 AM, even on an off day.');
  });

  test('the long window, the hold-only and the no-change texts ignore morningWindow', () => {
    const long = { ...base, longWindow: true, waterInByLabel: 'Fri, Nov 20 at 6 PM' };
    expect(shortWateringText(long, MORNING)).toBe(shortWateringText(long));
    const hold = { state: 'hold', holdUntil: '2026-11-13T09:00:00.000Z', holdUntilLabel: 'Fri 4 AM' };
    expect(shortWateringText(hold, MORNING)).toBe('Skip lawn watering until Fri 4 AM.');
    expect(shortWateringText({ state: 'none' }, MORNING)).toBe('No change. Keep your usual schedule.');
  });

  test('the later total sentence keeps its own deadline', () => {
    const withLater = { ...base, completedAt: '2026-11-12T23:00:00.000Z', later: { waterInInches: 0.5, waterInBy: '2026-11-19T23:00:00.000Z' } };
    const rendered = shortWateringText(withLater, MORNING);
    expect(rendered).toMatch(/^Water about 1\/4 inch Fri morning starting at 4 AM, even on an off day\. Get about 1\/2 inch total by /);
    expect(rendered.endsWith(shortWateringText(withLater).split('even on an off day. ')[1])).toBe(true);
  });

  test('every morning sentence is GSM-7 and fits the purpose within two segments with the lead-in', () => {
    const { maxSegments } = PURPOSE_POLICY.lawn_watering_instruction;
    const shapes = [
      base,
      { ...base, amountOnly: false, minutes: { spray: 12, rotor: 30 } },
      { ...base, state: 'hold_then_water_in', completedAt: '2026-11-12T18:00:00.000Z', holdUntil: '2026-11-13T18:00:00.000Z', holdUntilLabel: 'Fri 1 PM', holdUntilPlanLabel: 'Fri 1 PM and the spray has dried' },
    ];
    shapes.forEach((shape) => {
      const body = `Lawn watering: ${shortWateringText(shape, { morningWindow: 'Sat morning starting at 4 AM' })}`;
      expect(body).not.toMatch(/8 PM|midnight/i);
      const { encoding, segmentCount } = countSegments(body);
      expect(encoding).toBe('GSM_7');
      expect(segmentCount).toBeLessThanOrEqual(maxSegments);
    });
  });
});

describe('morningWindowPhrase (always 4-6 AM regardless of drought rules, owner 2026-12-20)', () => {
  const et = (s) => parseETDateTime(s).toISOString();
  const at = (completed, deadline, hold = null, extra = {}) => ({
    state: hold ? 'hold_then_water_in' : 'water_in', completedAt: et(completed), waterInBy: et(deadline), ...(hold ? { holdUntil: et(hold) } : {}), ...extra,
  });

  test('picks the next 4-6 AM morning window, never evening or 12:01-4 AM', () => {
    // Plain water-in: Thu 2 PM -> Fri 12 PM -> Fri morning 4-6 AM
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00'))).toBe('Fri morning starting at 4 AM');
    // 24h hold ending Fri 3 PM followed by Sat deadline -> Sat morning 4-6 AM (second morning, never Fri)
    expect(morningWindowPhrase(at('2026-12-03T14:04', '2026-12-05T15:00', '2026-12-04T15:00'))).toBe('Sat morning starting at 4 AM');
  });

  test('requires latest advertised start (6 AM) + runtime to finish by deadline, rejects cycles overrunning deadline', () => {
    // 4-hour multi-zone rotor cycle (240 min): starts 6 AM -> ends 10 AM <= Fri 12 PM deadline
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00', null, { minutes: { measured: 240 } }))).toBe('Fri morning starting at 4 AM');
    // 80-min cycle with Fri 7 AM deadline: starting at 6 AM finishes 7:20 AM > 7 AM -> drops to deadline wording
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T07:00', null, { minutes: { measured: 80 } }))).toBeNull();
    // 10-hour cycle (600 min): starts 6 AM -> ends 4 PM > Fri 12 PM deadline -> null
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T12:00', null, { minutes: { measured: 600 } }))).toBeNull();
    // Deadline before 6 AM (e.g. Fri 5:30 AM) cannot fit 4-6 AM window -> null
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-13T05:30'))).toBeNull();
  });

  test('every zone on file has to finish by the deadline from 4 AM', () => {
    const zones = (allZonesMinutes) => at('2026-11-12T14:00', '2026-11-13T10:00', null, { minutes: { rotor: 80 }, allZonesMinutes });
    expect(morningWindowPhrase(zones(320))).toBe('Fri morning starting at 4 AM');
    expect(morningWindowPhrase(zones(400))).toBeNull(); // ends 10:40 AM
  });

  test('nowMs floor prevents naming a 4-6 AM window that already started on a delayed send', () => {
    const inst = at('2026-11-12T14:00', '2026-11-13T12:00');
    // Delayed send at Fri 1:30 AM -> Fri 4 AM is still ahead -> picks Fri 4-6 AM
    expect(morningWindowPhrase(inst, { nowMs: parseETDateTime('2026-11-13T01:30').getTime() })).toBe('Fri morning starting at 4 AM');
    // Delayed send at Fri 4:15 AM -> Fri 4 AM already passed -> null
    expect(morningWindowPhrase(inst, { nowMs: parseETDateTime('2026-11-13T04:15').getTime() })).toBeNull();
  });

  test('same-day deadline (e.g. Dylox by 11 PM tonight) has no morning window -> returns null (never evening)', () => {
    expect(morningWindowPhrase(at('2026-11-12T10:00', '2026-11-12T23:00'))).toBeNull();
    expect(morningWindowPhrase(at('2026-11-12T10:00', '2026-11-12T23:59'))).toBeNull();
  });

  test('a hold ending past 4 AM moves to the next morning if it fits before deadline, else null', () => {
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-15T12:00', '2026-11-14T05:00'))).toBe('Sun morning starting at 4 AM');
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-14T22:00', '2026-11-14T05:00'))).toBeNull();
  });

  test('a window six or more days after completion keeps the deadline wording', () => {
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-19T12:00', '2026-11-17T15:00'))).toBeNull();
    expect(morningWindowPhrase(at('2026-11-12T14:00', '2026-11-18T12:00', '2026-11-16T15:00'))).toBe('Tue morning starting at 4 AM');
  });

  test('DST spring-forward (2027-03-14) and fall-back (2027-11-07) resolve exact 4-6 AM ET instants', () => {
    expect(morningWindowPhrase(at('2027-03-13T14:00', '2027-03-14T14:00'))).toBe('Sun morning starting at 4 AM');
    expect(morningWindowPhrase(at('2027-11-06T14:00', '2027-11-07T14:00'))).toBe('Sun morning starting at 4 AM');
  });

  test.each([
    ['no instruction', null],
    ['no deadline', { state: 'water_in', completedAt: '2026-11-12T19:00:00.000Z' }],
    ['no completion time', { state: 'water_in', waterInBy: '2026-11-13T19:00:00.000Z' }],
  ])('%s returns null', (_name, instruction) => {
    expect(morningWindowPhrase(instruction)).toBeNull();
  });

  test('minStartMs skips morning windows before a rain checkpoint and picks the next morning', () => {
    const instr = at('2026-11-12T14:00', '2026-11-14T15:00');
    // Rain checkpoint is Fri 6 PM -> Fri 4-6 AM already passed, so pick Sat morning
    expect(morningWindowPhrase(instr, { minStartMs: parseETDateTime('2026-11-13T18:00').getTime() }))
      .toBe('Sat morning starting at 4 AM');
    // Rain checkpoint is Fri 6 AM, deadline Fri 12 PM -> Fri 4 AM passed, Sat 4 AM > deadline -> null
    const shortInstr = at('2026-11-12T14:00', '2026-11-13T12:00');
    expect(morningWindowPhrase(shortInstr, { minStartMs: parseETDateTime('2026-11-13T06:00').getTime() }))
      .toBeNull();
  });
});

describe('humanWateringText (GATE_LAWN_WATERING_TEXT_VOICE)', () => {
  const base = { state: 'water_in', waterInByLabel: 'Fri 12 PM', waterInInches: 0.25, amountOnly: true };
  const MORNING = 'Fri morning starting at 4 AM';
  const KEEP_WATERED = "Keep people and pets off the lawn until it's watered in and dry.";
  const KEEP_DRY = "Keep people and pets off the lawn until it's dry.";
  const THREE_NAMED_DOGS = {
    pet_count: 3,
    pets_structured: [
      { name: 'Biscuit', type: 'Dog', indoor: 'Both' },
      { name: 'Mochi', type: 'Dog', indoor: 'Both' },
      { name: 'Clover', type: 'Dog', indoor: 'Both' },
    ],
  };

  test('renders natural tech-voice text with keep-off line FIRST and start at 4 AM within 2 GSM-7 segments', () => {
    const body = humanWateringText(base, {
      morningWindow: MORNING,
      techFirstName: 'Matt Schwab',
      reentryRule: 'watered_in_and_dry',
    });
    expect(body).toBe(`Hey, it's Matt with Waves. ${KEEP_WATERED} Run about 1/4 inch Fri morning (start 4 AM, ok on an off day).`);
    const seg = countSegments(body);
    expect(seg.encoding).toBe('GSM_7');
    expect(seg.segmentCount).toBeLessThanOrEqual(2);
  });

  test('personalizes keep-off line with named pets or count+species ("your 3 dogs") and stays <= 2 GSM-7 segments', () => {
    const named = humanWateringText(
      { ...base, amountOnly: false, minutes: { spray: 15, rotor: 40 } },
      { morningWindow: MORNING, techFirstName: 'Adam', reentryRule: 'watered_in_and_dry', petProfile: THREE_NAMED_DOGS },
    );
    expect(named).toBe(
      "Hey, it's Adam with Waves. Keep people, Biscuit, Mochi, and Clover off the lawn until it's watered in and dry. Run Fri morning (start 4 AM, ok on an off day): spray zones about 15 min, rotors about 40 min.",
    );
    expect(countSegments(named).encoding).toBe('GSM_7');
    expect(countSegments(named).segmentCount).toBeLessThanOrEqual(2);

    const unnamed = humanWateringText(
      base,
      {
        morningWindow: MORNING,
        techFirstName: 'Adam',
        reentryRule: 'dry',
        petProfile: { pet_count: 3, pets_structured: [{ name: '', type: 'Dog' }, { name: '', type: 'Dog' }, { name: '', type: 'Dog' }] },
      },
    );
    expect(unnamed).toBe(
      "Hey, it's Adam with Waves. Keep people and your 3 dogs off the lawn until it's dry. Run about 1/4 inch Fri morning (start 4 AM, ok on an off day).",
    );
    expect(countSegments(unnamed).segmentCount).toBe(1);

    // Zero extra SMS spend: a 1-segment dry-only generic text stays 1 segment with 3 named dogs (shortens lead instead of paying for segment 2).
    const genericDry = humanWateringText(base, { morningWindow: MORNING, techFirstName: 'Adam', reentryRule: 'dry' });
    const namedDry = humanWateringText(base, { morningWindow: MORNING, techFirstName: 'Adam', reentryRule: 'dry', petProfile: THREE_NAMED_DOGS });
    expect(countSegments(genericDry).segmentCount).toBe(1);
    expect(countSegments(namedDry).segmentCount).toBe(1);
    expect(namedDry).toContain('Keep people, Biscuit, Mochi, and Clover off');
  });

  test('renders portal measured minutes and mixed spray/rotor minutes naturally', () => {
    const measured = humanWateringText(
      { ...base, amountOnly: false, minutes: { measured: 20 } },
      { morningWindow: MORNING, techFirstName: 'Matt', reentryRule: 'watered_in_and_dry' },
    );
    expect(measured).toBe(`Hey, it's Matt with Waves. ${KEEP_WATERED} Run about 20 min per zone Fri morning (start 4 AM, ok on an off day).`);
    expect(countSegments(measured).encoding).toBe('GSM_7');
    expect(countSegments(measured).segmentCount).toBeLessThanOrEqual(2);

    const mixed = humanWateringText(
      { ...base, amountOnly: false, minutes: { spray: 15, rotor: 40 } },
      { morningWindow: MORNING, techFirstName: 'Adam', reentryRule: 'watered_in_and_dry' },
    );
    expect(mixed).toBe(`Hey, it's Adam with Waves. ${KEEP_WATERED} Run Fri morning (start 4 AM, ok on an off day): spray zones about 15 min, rotors about 40 min.`);
    expect(countSegments(mixed).segmentCount).toBeLessThanOrEqual(2);
  });

  test('24h hold, then the run that same morning, keep-off line first', () => {
    const held = {
      ...base,
      state: 'hold_then_water_in',
      holdUntil: '2026-12-05T09:00:00.000Z',
      holdUntilLabel: 'Sat 4 AM',
      holdUntilPlanLabel: 'Sat 4 AM',
      waterInByLabel: 'Sat 3 PM',
    };
    const body = humanWateringText(held, {
      morningWindow: 'Sat morning starting at 4 AM',
      techFirstName: 'Matt',
      reentryRule: 'watered_in_and_dry',
    });
    expect(body).toBe(`Hey, it's Matt with Waves. ${KEEP_WATERED} Hold off watering until Sat 4 AM, then run about 1/4 inch that morning (ok on an off day).`);
    expect(countSegments(body).segmentCount).toBe(2);
    // Three 80-minute rotor zones due at 8 AM fit only from 4 AM sharp.
    const tight = humanWateringText({ ...held, waterInBy: '2026-12-05T13:00:00.000Z', waterInByLabel: 'Sat 8 AM', allZonesMinutes: 240 }, { morningWindow: 'Sat morning starting at 4 AM', techFirstName: 'Matt', reentryRule: 'watered_in_and_dry' });
    expect(tight).toContain('Hold off watering until Sat 4 AM, then run about 1/4 inch right away (ok on an off day).');
  });

  test('spray-only hold and no-change render cleanly within 1 segment', () => {
    const hold = { state: 'hold', holdUntil: '2026-11-13T09:00:00.000Z', holdUntilLabel: 'Fri 4 AM' };
    expect(humanWateringText(hold, { techFirstName: 'Matt', reentryRule: 'dry' }))
      .toBe(`Hey, it's Matt with Waves. ${KEEP_DRY} Hold off watering until Fri 4 AM. Early morning is the best time to water.`);
    expect(humanWateringText({ state: 'none' }, { techFirstName: 'Matt', reentryRule: 'dry' }))
      .toBe(`Hey, it's Matt with Waves. ${KEEP_DRY} No watering change today - keep your normal schedule.`);
  });

  test('fails closed on unknown/default reentry rule (never invents a weaker condition)', () => {
    for (const rule of ['default', null, undefined, 'custom']) {
      const body = humanWateringText(base, { morningWindow: MORNING, techFirstName: 'Matt', reentryRule: rule });
      expect(body).not.toMatch(/Keep people and pets off/i);
      expect(body).toBe("Hey, it's Matt with Waves. Run about 1/4 inch Fri morning (start 4 AM, ok on an off day).");
    }
  });

  test('non-GSM-7 or missing tech names fall back to "Hey, it\'s Waves." so encoding stays GSM-7', () => {
    for (const bad of ['José', 'Matt🌿', '', null, undefined, 'A'.repeat(25)]) {
      const body = humanWateringText(base, { morningWindow: MORNING, techFirstName: bad, reentryRule: 'dry' });
      expect(body.startsWith("Hey, it's Waves. ")).toBe(true);
      expect(countSegments(body).encoding).toBe('GSM_7');
    }
  });

  test('never contains banned safety/evening/non-GSM-7 words and trims long shapes (including long pet names) to <= 2 segments without dropping hold or keep-off', () => {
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
      morningWindow: 'Sat morning starting at 4 AM',
      techFirstName: 'Matt',
      reentryRule: 'watered_in_and_dry',
      petProfile: THREE_NAMED_DOGS,
      forecastLine: 'About 1/2 inch of rain is forecast...',
    });
    expect(body).not.toBeNull();
    expect(body).toMatch(/Keep people.*off the lawn until it's watered in and dry\./);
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

  test('the early-morning sentence is dropped before the pets lose their names', () => {
    const hold = { state: 'hold', holdUntil: '2026-11-13T09:00:00.000Z', holdUntilLabel: 'Fri 4 AM' };
    const body = humanWateringText(hold, { techFirstName: 'Adam', reentryRule: 'dry', petProfile: THREE_NAMED_DOGS });
    expect(body).toBe("Hey, it's Adam with Waves. Keep people, Biscuit, Mochi, and Clover off the lawn until it's dry. Hold off watering until Fri 4 AM.");
  });

  test('the early-morning sentence never costs a second segment', () => {
    const hold = { state: 'hold', holdUntil: '2026-11-13T09:00:00.000Z', holdUntilLabel: 'Fri 4 AM' };
    const body = humanWateringText(hold, { techFirstName: 'Matt', reentryRule: 'watered_in_and_dry' });
    expect(body).toBe(`Hey, it's Matt with Waves. ${KEEP_WATERED} Hold off watering until Fri 4 AM.`);
    expect(countSegments(body).segmentCount).toBe(1);
  });

  test('owner 2026-12-30: every hold a visit can build, at every hour, says 4 AM and never "dry" about watering', () => {
    const DRY24 = { mode: 'hold', hold_until: 'dry', hold_hours: 24, source: 'owner' };
    const sets = [[DRY24], [DRY], [H24], [DRY24, SHORT], [DRY, SHORT], [DRY24, LONG], [DRY24, SHORT, LONG]];
    for (const rules of sets) {
      for (let hour = 12; hour < 24; hour += 1) { // 7 AM to 6 PM ET
        const completedAt = new Date(Date.UTC(2026, 11, 30, hour, 7)).toISOString();
        const instruction = buildWateringInstruction({ rules, completedAt, plainWhenNoSetup: true, labelFirst: true });
        const morningWindow = instruction.longWindow || instruction.state === 'hold' ? null : morningWindowPhrase(instruction, { nowMs: Date.parse(completedAt) });
        const body = humanWateringText(instruction, { techFirstName: 'Adam', reentryRule: 'dry', morningWindow });
        expect(body).toMatch(/Hold off watering until [A-Z][a-z]{2} 4 AM[.,]/);
        expect(body.replace(KEEP_DRY, '')).not.toMatch(/\bdry|dried\b/i);
        expect(customerCopyViolations(body)).toEqual([]);
        expect(stripFixedReentryTiming(body, REENTRY_SAFE_COPY).changed).toBe(false);
        expect(countSegments(body).segmentCount).toBeLessThanOrEqual(rules.length === 1 ? 1 : 2);
      }
    }
  });

  test('compliance guard matrix: every keep-off rule x state x window x pet shape passes copy/reentry/GSM-7 guards', () => {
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
      { instr: base, rule: 'watered_in_and_dry', morningWindow: MORNING },
      { instr: { ...base, amountOnly: false, minutes: { spray: 15, rotor: 40 } }, rule: 'watered_in_and_dry', morningWindow: MORNING, petProfile: THREE_NAMED_DOGS },
      { instr: base, rule: 'watered_in_and_dry', morningWindow: null },
      { instr: dryHoldWaterIn, rule: 'watered_in_and_dry', morningWindow: MORNING },
      { instr: heldMix, rule: 'watered_in_and_dry', morningWindow: 'Sun morning starting at 4 AM' },
      { instr: { ...base, amountOnly: false, minutes: { measured: 20 } }, rule: 'watered_in_and_dry', morningWindow: MORNING },
      { instr: { ...base, amountOnly: false, minutes: { spray: 15, rotor: 40 } }, rule: 'watered_in_and_dry', morningWindow: MORNING },
      { instr: longTrim, rule: 'watered_in_and_dry', morningWindow: 'Sun morning starting at 4 AM', forecastLine: 'Rain forecast' },
    ];

    for (const c of cases) {
      const body = humanWateringText(c.instr, {
        morningWindow: c.morningWindow,
        techFirstName: 'Matt',
        reentryRule: c.rule,
        petProfile: c.petProfile || null,
        forecastLine: c.forecastLine || null,
      });
      expect(body).not.toBeNull();
      if (!c.petProfile) {
        const expectedLine = KEEP_OFF_LINES[c.rule];
        expect(body).toContain(expectedLine);
        expect(body.split(expectedLine).length - 1).toBe(1);
      } else {
        expect(body).toContain("Keep people, Biscuit, Mochi, and Clover off the lawn until it's watered in and dry.");
      }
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
      }
    }

    // Confirm longTrim actually exercised a priority trim pass (shortened lead or dropped optional rain/off-day)
    const trimmed = humanWateringText(longTrim, {
      morningWindow: 'Sun morning starting at 4 AM',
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
        morningWindow: 'Sun morning starting at 4 AM',
        techFirstName: 'Matt',
        reentryRule: unknown,
      });
      expect(body).not.toContain(KEEP_DRY);
      expect(body).not.toContain(KEEP_WATERED);
      expect(body).not.toMatch(/Keep people and pets off|confirms? timing/i);
    }
  });
});

describe('weedOnlyText (GATE_LAWN_WEED_ONLY_TEXT)', () => {
  const CELSIUS = { name: 'Celsius WG', mode: 'hold', source: 'owner' };
  const SEDGE = { name: 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', mode: 'hold', source: 'owner' };
  const BLINDSIDE = { name: 'Blindside Herbicide', mode: 'hold', source: 'label' };
  const SURFACTANT = { name: 'Southern Ag Surfactant for Herbicides (Non-Ionic)', mode: 'none', source: 'owner' };
  const hold = (products, over = {}) => ({
    state: 'hold', holdUntil: '2026-12-27T16:00:00.000Z', holdUntilLabel: 'Sun 11 AM', holdUntilPlanLabel: 'Sun 11 AM and the spray has dried', products, ...over,
  });
  const MOW = { mowHold: { days: 2, untilLabel: 'Mon 11 AM' } };
  const HALF_INCH = { state: 'hold_then_water_in', longWindow: true, waterInInches: 0.5, waterInByLabel: 'Sat, Jan 2 at 10 AM' };
  const body = (instruction, opts = {}) => weedOnlyText(instruction, { techFirstName: 'Adam', ...opts })?.body ?? null;
  const LEAD = "Hey, it's Adam with Waves.";
  const PETS = "Keep people and pets off the lawn until it's dry.";

  test.each([
    ['Celsius', hold([CELSIUS]), `${LEAD} I treated weeds in your lawn today. ${PETS} No watering until Sun 11 AM.`, 1],
    ['SedgeHammer', hold([SEDGE], MOW), `${LEAD} I treated sedge today. ${PETS} No watering until Sun 11 AM, no mowing until Mon 11 AM.`, 1],
    ['Blindside', hold([BLINDSIDE, { ...BLINDSIDE, mode: 'water_in' }], HALF_INCH),
      `${LEAD} I treated weeds today. ${PETS} No watering until Sun 11 AM. Then get about 1/2 inch of water by Sat, Jan 2 at 10 AM. Rain and regular watering count.`, 2],
  ])('%s alone sends the wording the owner approved', (_name, instruction, expected, segments) => {
    expect(body(instruction)).toBe(expected);
    expect(countSegments(expected)).toMatchObject({ encoding: 'GSM_7', segmentCount: segments });
  });

  test('Celsius with SedgeHammer names both and keeps the mowing line; a surfactant changes nothing', () => {
    const both = body(hold([CELSIUS, SEDGE, SURFACTANT], MOW));
    expect(both).toContain('I treated weeds and sedge today.');
    expect(both).toContain(PETS);
    expect(both).toContain('no mowing until Mon 11 AM.');
    expect(body(hold([CELSIUS, SURFACTANT]))).toBe(body(hold([CELSIUS])));
  });

  test.each([
    ['another herbicide', hold([CELSIUS, { name: 'Certainty Turf Herbicide', mode: 'hold' }])],
    ['a fertilizer with no watering rule', hold([CELSIUS, { name: 'LESCO 24-0-11', mode: 'none' }])],
    ['a nameless product', hold([CELSIUS, { name: null, mode: 'hold' }])],
    ['only a surfactant', hold([SURFACTANT])],
    ['no products', hold([])],
    ['a short water-in', hold([CELSIUS], { ...HALF_INCH, longWindow: false })],
    ['no instruction', null],
  ])('not a weed-only visit: %s', (_name, instruction) => {
    expect(body(instruction)).toBeNull();
  });

  test('the keep-off line is there with no drying rule on file, and an adjusted return time points at the report', () => {
    for (const reentryRule of [null, undefined, 'dry']) expect(body(hold([CELSIUS]), { reentryRule })).toContain(PETS);
    const adjusted = body(hold([CELSIUS]), { reentryAdjusted: true });
    expect(adjusted).toContain('Check your report for when people and pets can go back on the lawn.');
    expect(adjusted).not.toContain("until it's dry");
  });

  test('pet names shorten before a second segment is paid for, and the keep-off line never goes', () => {
    expect(body(hold([CELSIUS]), { petProfile: { pets_structured: [{ name: 'Biscuit', type: 'Dog' }] } })).toContain("Keep people and Biscuit off the lawn until it's dry.");
    const pets = { pets_structured: ['Bartholomew', 'Clementine', 'Maximilian'].map((name) => ({ name, type: 'Dog' })) };
    const long = body(hold([SEDGE], MOW), { petProfile: pets });
    expect(long).toMatch(/Keep people .*off the lawn until it's dry\./);
    expect(countSegments(long).segmentCount).toBe(1);
  });

  test('without a usable technician name the text speaks as Waves', () => {
    expect(body(hold([CELSIUS]), { techFirstName: null })).toBe(`Hey, it's Waves. We treated weeds in your lawn today. ${PETS} No watering until Sun 11 AM.`);
  });
});
