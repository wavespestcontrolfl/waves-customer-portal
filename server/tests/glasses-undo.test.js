/** Which words are "undo" for the glasses (services/glasses-undo.js, GATE_IB_UNDO_VISIT). What it stops runs on Postgres in
 * intelligence-bar-complete-visit-postgres.test.js. */
jest.mock('../models/db', () => jest.fn());
const db = require('../models/db');
const Undo = require('../services/glasses-undo');

describe('what counts as undo', () => {
  beforeEach(() => { Object.assign(process.env, { GATE_IB_PLATFORM: 'true', GATE_IB_COMPLETE_VISIT: 'true', GATE_IB_UNDO_VISIT: 'true' }); });
  afterAll(() => { for (const key of ['GATE_IB_PLATFORM', 'GATE_IB_COMPLETE_VISIT', 'GATE_IB_UNDO_VISIT']) delete process.env[key]; });

  test.each(['Undo', 'undo that.', 'Undo it, please', 'Waves, undo the last visit', 'Take that back!', 'Don’t send it', 'do not send that'])('"%s" is', (words) => {
    expect(Undo.asked(words)).toBe(true);
  });
  test.each(['Undo the move for Ada', 'undo the invoice', "Don't send it to Ada", 'cancel that', 'Do not undo that', 'Take that back to the shop', ''])('"%s" goes to the bar', (words) => {
    expect(Undo.asked(words)).toBe(false);
  });
  test('switched off, nothing is', () => {
    process.env.GATE_IB_UNDO_VISIT = 'false';
    expect(Undo.asked('Undo')).toBe(false);
  });
  test('a failed check is said, never "stopped"', async () => {
    db.mockImplementation(() => { throw new Error('down'); });
    expect(await Undo.answer({ tech: { id: 't1' } })).toMatchObject({ outcome: 'failed', say: Undo.SAY.broken, ends: 'phone' });
  });
});
