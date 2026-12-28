/** What the glasses may say aloud (services/glasses-commands.js), and the rule that they have every ability of the
 * Intelligence Bar (owner 2026-12-24). No database, no model. */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const fs = require('fs');
const path = require('path');
const policy = require('../services/intelligence-bar/action-policy.json');
const { spokenAnswer, SAY } = require('../services/glasses-commands');

const full = (response, tools = ['query_stock'], more = {}) => ({ response, toolActivity: tools.map((tool) => ({ tool, status: 'done' })), pendingActions: [], taskState: 'responded', ...more });
const card = (over = {}) => ({ id: 'c1', tool: 'reschedule_appointment', contract_hash: 'h1', contract: { action_label: 'Move a visit' }, ...over });

test("a card of the full bar is said in the card's own plain words", () => {
  const cancel = card({ tool: 'cancel_appointment', contract: { action_label: 'Cancel appointment', plain: { title: "Cancel Jane's quarterly pest control visit?" } } });
  expect(spokenAnswer(full('Here is the card.', [], { pendingActions: [cancel] })).say).toBe("Cancel Jane's quarterly pest control visit. It waits on your phone.");
  expect(spokenAnswer(full('Here is the card.', [], { pendingActions: [card()] })).say).toBe('Move a visit. It waits on your phone.');
});

describe('an answer of the full bar', () => {
  test('its first line is said when every tool behind it is marked', () => {
    expect(spokenAnswer(full('You have 3 gallons of Fixol.\n\n- shelf 2', ['discover_capabilities', 'query_stock']))).toEqual({ outcome: 'answered', say: 'You have 3 gallons of Fixol.', ends: null, asksAloud: false, action: 'discover_capabilities' });
  });
  test.each([
    ['an unmarked tool', full('Ada owes $120.', ['get_customer_detail'])],
    ['one unmarked tool among marked ones', full('Ada owes $120.', ['query_stock', 'get_customer_detail'])],
    ['a tool nobody knows', full('It is fine.', ['made_up'])],
    ['a claim with no tool behind it', full('I moved the visit.', [])],
    ['a claim after only looking for a tool', full('I moved the visit.', ['discover_capabilities'])],
    ['a claim with a question after it', full('I moved the visit. Anything else?', [])],
    ['a claim that ends as a question', full('I moved the visit, anything else?', [])],
    ['a claim after only offering choices', full('I moved the visit.', ['offer_choices'])],
    ['a claim after a lookup that failed', full('You have 3 gallons of Fixol.', [], { toolActivity: [{ tool: 'query_stock', status: 'error' }] })],
    ['no tool steps at all', { response: 'That is running already.' }],
  ])('%s is not said', (_label, payload) => {
    expect(spokenAnswer(payload)).toMatchObject({ outcome: 'on_phone', say: SAY.onPhone });
  });
  test('a question with no tool behind it is said, and the next command may answer it', () => {
    expect(spokenAnswer(full('Which product do you mean?', []))).toMatchObject({ say: 'Which product do you mean?', asksAloud: true });
    expect(spokenAnswer(full('Which product do you mean?', ['offer_choices']))).toMatchObject({ say: 'Which product do you mean?', asksAloud: true });
  });
  test.each([
    ['a list', '- Fixol: 3 gallons'], ['a numbered list', '1. Fixol has 3 gallons.'], ['a table', 'Fixol | 3 gallons.'], ['a line that only opens a list', 'Here is the stock:'],
    ['a cut line', 'You have 3 gallons of'], ['a very long line', `${'word '.repeat(80)}end.`], ['nothing', ''],
  ])('%s is not said, and never cut', (_label, response) => {
    expect(spokenAnswer(full(response)).say).toBe(SAY.onPhone);
  });
  test('a clock time is no list', () => {
    expect(spokenAnswer(full('Rain is likely after 4:30 PM.', ['get_weather_conditions'])).say).toBe('Rain is likely after 4:30 PM.');
  });
});

describe('a card, a question, a failure', () => {
  test('a short-path card is read back, and says where it waits instead of "until you confirm"', () => {
    expect(spokenAnswer({ voiceFast: true, response: 'Move Ada to Tuesday at 4 PM. Nothing changes until you confirm.', pendingActions: [card()] }))
      .toEqual({ outcome: 'card', say: 'Move Ada to Tuesday at 4 PM. It waits on your phone.', ends: 'phone', cardId: 'c1', cardHash: 'h1', action: 'reschedule_appointment' });
  });
  test("a full-bar card is named by the card's own label, never by the model's words", () => {
    const { say } = spokenAnswer(full('Ada owes $120, so I moved her.', ['get_customer_detail'], { pendingActions: [card()] }));
    expect(say).toBe('Move a visit. It waits on your phone.');
  });
  test('two cards are counted and end on the phone', () => {
    expect(spokenAnswer({ voiceFast: true, response: 'x', pendingActions: [card(), card({ id: 'c2' })] })).toMatchObject({ say: '2 changes wait on your phone.', ends: 'phone' });
  });
  test('a short question names up to three choices', () => {
    expect(spokenAnswer({ voiceFast: true, response: 'Which one?', choices: ['Ada One', 'Ada Two'] }).say).toBe('Which one? Ada One; or Ada Two?');
    expect(spokenAnswer({ voiceFast: true, response: 'Which one?', choices: ['a', 'b', 'c', 'd'] }).say).toBe('Which one?');
  });
  test.each([[{ response: 'x' }, 500, SAY.failed], [null, 200, SAY.failed], [{ modelFailure: true, response: 'x' }, 200, SAY.failed],
    [{ spokenLimit: true, response: 'x' }, 200, SAY.limit], [{ response: 'x', taskState: 'needs_information', candidates: [{}] }, 200, SAY.whichCustomer]])('%j (%i)', (payload, status, say) => {
    expect(spokenAnswer(payload, status).say).toBe(say);
  });
});

describe('a card that pressing twice may confirm', () => {
  const aloud = 'Finish quarterly pest control for Ada. No bill. Press twice to finish and send.';
  const finish = card({ tool: 'complete_visit', contract: { action_label: 'Complete a pest visit', plain: { title: "Complete Ada's visit?", aloud } } });
  const said = (cards) => spokenAnswer(full('Here is the card.', [], { pendingActions: cards }));
  beforeEach(() => Object.assign(process.env, { GATE_IB_PLATFORM: 'true', GATE_GLASSES_COMMANDS: 'true', GATE_GLASSES_PRESS_FINISH: 'true' }));
  afterEach(() => { for (const gate of ['GATE_IB_PLATFORM', 'GATE_GLASSES_COMMANDS', 'GATE_GLASSES_PRESS_FINISH']) delete process.env[gate]; });

  test('is said in full and waits for the press', () => {
    expect(said([finish])).toMatchObject({ outcome: 'card', say: aloud, ends: 'press', cardId: 'c1', cardHash: 'h1' });
  });
  test.each([
    ['a card without words for the ear', () => [card()]],
    ['a second card beside it', () => [finish, card({ id: 'c2' })]],
    ['the switch off', () => { delete process.env.GATE_GLASSES_PRESS_FINISH; return [finish]; }],
    ['commands from the glasses off', () => { delete process.env.GATE_GLASSES_COMMANDS; return [finish]; }],
  ])('%s ends on the phone', (_label, cards) => {
    expect(said(cards())).toMatchObject({ ends: 'phone', say: expect.stringMatching(/on your phone\.$/) });
  });
  test('"on my way" takes the press with the switch for finishing visits off, and only that one does', () => {
    delete process.env.GATE_GLASSES_PRESS_FINISH;
    const going = card({ tool: 'mark_en_route', contract: { action_label: 'x', plain: { title: 'x', aloud: 'On the way to Ada. Press twice to confirm.' } } });
    expect(said([going])).toMatchObject({ say: 'On the way to Ada. Press twice to confirm.', ends: 'press' });
    expect(said([going, finish]).ends).toBe('phone');
    expect(Object.keys(policy).filter((name) => 'press_with_own_gate' in policy[name])).toEqual(['mark_en_route']);
  });
  test('what is still missing is asked aloud, and nothing else about the visit is', () => {
    const missing = (response) => spokenAnswer(full(response, [], { toolActivity: [{ tool: 'complete_visit', status: 'error' }, { tool: 'query_stock', status: 'done' }] }));
    expect(missing('How much Suspend did you use?')).toMatchObject({ say: 'How much Suspend did you use?', asksAloud: true, ends: null });
    expect(missing('I finished the visit.').say).toBe(SAY.onPhone);
    delete process.env.GATE_GLASSES_PRESS_FINISH;
    expect(missing('How much Suspend did you use?').say).toBe(SAY.onPhone);
  });
});

describe('one bar, two ways in', () => {
  test('two changes may ask aloud, three cards have words for the ear: a new one is a decision, so it is added here too', () => {
    expect(Object.keys(policy).filter((name) => 'asks_aloud' in policy[name]).sort()).toEqual(['complete_visit', 'label_visit_photo']);
    expect(fs.readFileSync(path.join(__dirname, '../services/intelligence-bar/plain-card.js'), 'utf8').match(/\baloud: require\(/g)).toHaveLength(3);
  });
  test('say_aloud is on reads only: a new one is a decision, so it is added here too', () => {
    const marked = Object.entries(policy).filter(([, entry]) => 'say_aloud' in entry);
    expect(marked.every(([, entry]) => entry.say_aloud === true && entry.kind === 'read')).toBe(true);
    expect(marked.map(([name]) => name).sort()).toEqual(['get_weather_conditions', 'offer_choices', 'query_stock']);
  });
  test('nothing on the way in from the glasses names a tool of the bar, so nothing there can take one away', () => {
    for (const file of ['services/glasses-commands.js', 'services/glasses-pass.js', 'routes/glasses-commands.js']) {
      const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      expect(Object.keys(policy).filter((tool) => new RegExp(`['"\`]${tool}['"\`]`).test(source))).toEqual([]);
      expect(source).not.toMatch(/getToolsForContext|tool_choice|allowedTools|excludeTools/);
    }
  });
});
