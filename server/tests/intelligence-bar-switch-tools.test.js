/** "Why is this off?" (ask bar step 1, item 3): on, off or its mode, the owner's dated decision, and never a list or a guess. */
let mockRows = [];
let mockFails = false;
jest.mock('../models/db', () => jest.fn(() => ({ orderBy: () => ({ select: async () => { if (mockFails) throw new Error('no table'); return mockRows; } }) })));
const gate = (name, over) => ({ name, readByCode: true, set: true, value: 'false', readsOn: false, inverted: false, description: null, summary: null, ...over });
const mockGates = [
  gate('GATE_RAIN_MOVER', { summary: 'Moves stops after rain.', description: 'owner 2026-12-01: moves stops after rain; needs GATE_RAIN_CHECK' }),
  gate('GATE_RAIN_CHECK', { value: 'true', readsOn: true, summary: 'Reads the radar.', description: 'Reads the radar.' }),
  gate('GATE_PARTNER_LIST', { value: null, readsOn: false, summary: 'Partner logins.', description: 'Partner logins.' }),
  gate('GATE_SOLVER', { value: 'shadow', readsOn: false, summary: 'Plans several days.', description: 'Plans several days.' }),
  gate('GATE_SALES_LADDER', { summary: 'Commission is 9 percent.', description: 'owner 2026-12-01: commission is 9 percent' }),
  gate('GATE_QUOTES_SINCE', { value: 'true', readsOn: true, takesMode: true }),
  gate('GATE_BELL_POLICY', { label: 'Quieter office notifications', summary: 'Rings only for work a person must do.' }),
  gate('GATE_TIER_STEPS', { label: 'Seller commission steps', summary: 'Pays more after ten plans.' }),
  gate('GATE_BONUS_PLAN', { value: 'shadow', summary: 'Counts plans.' }),
  gate('GATE_MYSTERY_BADGE', { set: false, value: null }),
];
jest.mock('../services/gate-list', () => ({ prepareGateList: async () => {}, listGates: () => mockGates, mentionedGates: (name, text) => (String(text || '').match(/GATE_[A-Z_]+/g) || []).filter((n) => n !== name) }));
const { executeSwitchTool } = require('../services/intelligence-bar/switch-tools');
const ask = (about) => executeSwitchTool('explain_switch', { about });

beforeEach(() => {
  mockFails = false;
  mockRows = [
    { decided_on: '2026-12-02', summary: 'Keep rain moves off until the second technician starts.', switches: ['GATE_RAIN_MOVER'] },
    { decided_on: '2026-11-21', summary: 'Enter every local contest.', switches: [] },
  ];
});

test('says it is off, the switch its note names, and the dated decision', async () => {
  const { switches: [found] } = await ask('why is the rain mover off?');
  expect(found).toMatchObject({ switch: 'GATE_RAIN_MOVER', is_on: false, related_switches: [{ switch: 'GATE_RAIN_CHECK', is_on: true }] });
  expect(found.owner_decisions).toEqual([{ date: '2026-12-02', summary: 'Keep rain moves off until the second technician starts.' }]);
});

test('a switch with nothing on file says the reason is not known', async () => {
  const { switches: [found] } = await ask('GATE_MYSTERY_BADGE');
  expect(found).toMatchObject({ is_on: false, not_set_now: true });
  expect(found.why).toMatch(/do not know why/);
});

test('a list is neither on nor off, and its value never leaves', async () => {
  const { switches: [found] } = await ask('partner list');
  expect(found).toMatchObject({ is_on: null, is_on_note: expect.stringMatching(/not shown/) });
  expect(found).not.toHaveProperty('value');
  expect(found).not.toHaveProperty('set_to');
});

test('a mode such as shadow is named, and not called on or off', async () => {
  const { switches: [found] } = await ask('GATE_SOLVER');
  expect(found).toMatchObject({ is_on: null, set_to: 'shadow' });
});

test('the mode of a switch about staff pay stays private', async () => {
  const { switches: [found] } = await ask('GATE_BONUS_PLAN');
  expect(found.is_on).toBeNull();
  expect(JSON.stringify(found)).not.toMatch(/shadow/);
});

test('a switch that is plainly on carries no mode', async () => {
  expect((await ask('GATE_RAIN_CHECK')).switches[0]).not.toHaveProperty('set_to');
});

test('a decision with no switch is found by its words', async () => {
  expect((await ask('what did I decide about local contests?')).other_owner_decisions.map((d) => d.date)).toEqual(['2026-11-21']);
});

test('no match is said plainly, not reported as off', async () => {
  const none = await ask('zebra parade');
  expect(none.switches).toEqual([]);
  expect(none.note).toMatch(/found none, not that the feature is off/);
});

test('switches still answer when the decisions cannot be read', async () => {
  mockFails = true;
  const answer = await ask('rain mover');
  expect(answer.switches[0].is_on).toBe(false);
  expect(answer.decisions_unavailable).toBeTruthy();
});

test('a note about staff pay stays out of the answer', async () => {
  const answer = await ask('GATE_SALES_LADDER');
  expect(JSON.stringify(answer)).not.toMatch(/9 percent/);
  expect(answer.switches[0]).toMatchObject({ is_on: false, note_withheld: expect.any(String) });
});

test('an exact name that no longer exists returns no look-alike', async () => {
  const answer = await ask('GATE_RAIN_MOVER_OLD');
  expect(answer.switches).toEqual([]);
  expect(answer.note).toMatch(/no switch named GATE_RAIN_MOVER_OLD/);
});

test('decisions that cannot be read are not called missing', async () => {
  mockFails = true;
  const answer = await ask('GATE_MYSTERY_BADGE');
  expect(answer.switches[0].why).toBeUndefined();
  expect(answer.decisions_unavailable).toMatch(/a reason may exist/);
});

test('a switch that takes a date is not called on for the word true', async () => {
  expect((await ask('GATE_QUOTES_SINCE')).switches[0].is_on).toBeNull();
});

test('the name and sentence shown in Settings find the switch', async () => {
  expect((await ask('quieter office notifications')).switches.map((s) => s.switch)).toEqual(['GATE_BELL_POLICY']);
  expect((await ask('rings for work a person must do')).switches.map((s) => s.switch)).toEqual(['GATE_BELL_POLICY']);
});

test('a plain name about staff pay is private too', async () => {
  const { switches: [found] } = await ask('GATE_TIER_STEPS');
  expect(found).toMatchObject({ what_it_does: null, note_withheld: expect.any(String) });
});
