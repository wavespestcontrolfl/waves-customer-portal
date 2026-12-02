// Daily AI-test list retired to Mac terminal (owner 2026-12-01):
// runDailyReviewItem raises no admin row and closes any remaining standing rows.
// describeCase and closeIfQueueEmpty remain exported for existing callers.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
const mockNotify = jest.fn();
const mockOpenKeys = jest.fn(async () => []);
const mockCloseKeys = jest.fn(async () => 1);
jest.mock('../services/admin-alert-episodes', () => ({ openAdminAlertKeys: (...a) => mockOpenKeys(...a), closeAdminAlertKeys: (...a) => mockCloseKeys(...a) }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: (...a) => mockNotify(...a) }));

const { runDailyReviewItem, closeIfQueueEmpty, describeCase, LINK } = require('../services/typed-decisions/daily-review-item');

const original = process.env.GATE_TYPED_DECISIONS;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_TYPED_DECISIONS = 'true';
  mockNotify.mockResolvedValue({ id: 'n1' });
});
afterAll(() => { if (original === undefined) delete process.env.GATE_TYPED_DECISIONS; else process.env.GATE_TYPED_DECISIONS = original; });

test('gate off: nothing read, nothing raised', async () => {
  delete process.env.GATE_TYPED_DECISIONS;
  const c = jest.fn();
  expect(await runDailyReviewItem({ conn: c })).toEqual({ raised: false, reason: 'gate_off' });
  expect(c).not.toHaveBeenCalled();
});

test('gate on: raises no daily portal row and closes any remaining standing review rows', async () => {
  mockOpenKeys.mockResolvedValueOnce(['typed-decisions-review:2026-11-30', 'typed-decisions-review:2026-12-01']);
  const c = jest.fn();
  const out = await runDailyReviewItem({ now: new Date('2026-12-01T13:05:00Z'), conn: c });
  expect(out).toEqual({ raised: false, reason: 'retired_to_terminal' });
  expect(LINK).toBe('/admin/agents?tab=activity');
  expect(mockNotify).not.toHaveBeenCalled();
  expect(mockCloseKeys).toHaveBeenCalledWith(
    c,
    ['typed-decisions-review:2026-11-30', 'typed-decisions-review:2026-12-01'],
    'reviews_moved_to_terminal',
    expect.objectContaining({ resolution: 'Typed AI-test review moved to terminal' }),
  );
});

test('closeIfQueueEmpty closes standing rows once no sampled unreviewed rows remain', async () => {
  mockOpenKeys.mockResolvedValueOnce(['typed-decisions-review:2026-11-30']);
  const chain = {
    where: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    first: jest.fn(async () => null),
  };
  const c = jest.fn(() => chain);
  const closed = await closeIfQueueEmpty({ now: new Date('2026-12-01T13:05:00Z'), conn: c });
  expect(closed).toBe(1);
  expect(mockCloseKeys).toHaveBeenCalledWith(
    c,
    ['typed-decisions-review:2026-11-30'],
    'reviews_labeled',
    expect.objectContaining({ resolution: 'Every case from the AI test is graded' }),
  );
});

test('describeCase: how sure each test AI is of the answer it gave, and the live answers by plain name', () => {
  const row = { capability: 'sms_courtesy', question_id: 'is_courtesy_only', jev_answer: JSON.stringify({ p: 0.2, yes: false, confident: false }), baseline_answers: JSON.stringify({ rules: true }) };
  expect(describeCase({ ...row, provider: 'cloudflare' })).toBe('Was the text only a thank-you or an OK? Clef no (80% sure). Live rules yes.');
  expect(describeCase({ ...row, provider: 'typesafe', baseline_answers: JSON.stringify({}) })).toBe('Was the text only a thank-you or an OK? Jev no (80% sure). No live answer.');
  expect(describeCase({ ...row, provider: 'typesafe', baseline_answers: JSON.stringify({ deep_judge: true, production: false }) })).toBe('Was the text only a thank-you or an OK? Jev no (80% sure). Live system no, Claude\'s check yes.');
  expect(describeCase({ ...row, provider: 'typesafe', capability: 'new_lane', question_id: 'is_new' })).toBe('new lane: is new? Jev no (80% sure). Live rules yes.');
});

test('a row is described by the provider that answered it: a Clef row never reads as Jev (Codex r1 on #5555)', () => {
  const row = { capability: 'sms_courtesy', question_id: 'is_courtesy_only', jev_answer: JSON.stringify({ p: 0.2, yes: false, confident: false }), baseline_answers: JSON.stringify({ rules: true }) };
  expect(describeCase({ ...row, provider: 'cloudflare' })).toContain('Clef no');
  expect(describeCase({ ...row, provider: 'typesafe' })).toContain('Jev no');
  expect(() => describeCase(row)).toThrow(/unknown decision provider/);
});
