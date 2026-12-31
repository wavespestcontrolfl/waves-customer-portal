/** Which words call for help from the glasses, and what he hears when the alert did not surely go out
 * (services/glasses-sos.js). No database: the bell itself is tested in glasses-commands-db.test.js. */
const mockInsert = jest.fn(() => ({ onConflict: () => ({ ignore: () => Object.assign(Promise.resolve(1), { returning: async () => [{ seq: 1 }] }) }) }));
jest.mock('../models/db', () => jest.fn(() => ({ insert: mockInsert })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockRaise = jest.fn();
const mockStandDown = jest.fn();
jest.mock('../services/tech-sos-alert', () => ({ raiseTechSos: (...args) => mockRaise(...args), standDownGlassesSos: (...args) => mockStandDown(...args) }));
const { readSos, readPlace, answerSos, SAY } = require('../services/glasses-sos');

const holder = { tech: { id: 't1', name: 'Ada', role: 'admin' }, passId: 'p1' };
const said = { id: 'i1', words: 'SOS', visitId: 'v1' };

test.each(['SOS', 'S.O.S.', 's o s', 'Waves, SOS!', 'Send an SOS', 'SOS, I fell off the ladder', 'SOS SOS SOS', 'Emergency', 'Emergency! Emergency!', 'Emergency, help me', 'This is an emergency.', "It's an emergency",
  'I have an emergency', 'Call 911', '911', '9-1-1', 'Call nine one one now', 'Call an ambulance', 'Mayday, mayday'])('"%s" calls for help', (words) => {
  expect(readSos(words)).toBe('help');
});

test.each(['Cancel SOS', 'Cancel the SOS, please', 'Waves, cancel the emergency', 'SOS false alarm', 'False alarm', 'That was a false alarm', 'Stand down', 'SOS was a mistake', 'SOS never mind'])('"%s" stands it down', (words) => {
  expect(readSos(words)).toBe('stand_down');
});

test.each(['Emergency visit for Smith tomorrow at nine', 'Book an emergency wasp visit', 'Cancel the emergency visit for Smith', 'What is the emergency fee', 'Is this an emergency', 'It is not an emergency', 'What is at 911 Palm Street',
  '911 Palm Street', 'Call 911 Palm Street back', 'Call Smith', 'I need help with this lawn', 'Help', 'That was a mistake', 'Never mind', 'Cancel that', 'What does SOS mean', 'He called it a false alarm at the last visit', 'How many ants', ''])('"%s" is an ordinary command', (words) => {
  expect(readSos(words)).toBeNull();
});

describe('what he hears', () => {
  afterEach(() => jest.useRealTimers());
  test.each([
    ['the bell refused it', () => mockRaise.mockResolvedValueOnce({ ok: false })],
    ['no row was written', () => mockRaise.mockResolvedValueOnce({ ok: true, id: null })],
    ['the alert broke', () => mockRaise.mockRejectedValueOnce(new Error('down'))],
  ])('%s: the office was not alerted', async (_label, arrange) => {
    arrange();
    expect((await answerSos(holder, 'help', said)).answer).toEqual({ say: SAY.notSent, ends: null });
  });

  test('no word from the bell in four seconds: he is told that, not that it went out', async () => {
    jest.useFakeTimers();
    mockRaise.mockReturnValueOnce(new Promise(() => {}));
    const answer = answerSos(holder, 'help', said);
    await jest.advanceTimersByTimeAsync(4000);
    expect((await answer).answer.say).toBe(SAY.notSure);
  });

  test('a stand-down that failed is not called closed', async () => {
    mockStandDown.mockRejectedValueOnce(new Error('down'));
    expect((await answerSos(holder, 'stand_down', said)).answer.say).toBe(SAY.notStoodDown);
  });

  test('a log that fails takes nothing away from the answer', async () => {
    mockRaise.mockResolvedValueOnce({ ok: true, id: 'n1' });
    mockInsert.mockReturnValueOnce({ onConflict: () => ({ ignore: () => Promise.reject(new Error('down')) }) });
    expect((await answerSos(holder, 'help', said)).answer.say).toBe(SAY.sentWithVisit);
  });

  test.each([
    ['v1', null, SAY.sentWithVisit], [undefined, null, SAY.sent],
    ['v1', { lat: 1 }, SAY.sentWithVisitAndPlace], [undefined, { lat: 1 }, SAY.sentWithPlace],
  ])('visit %s, place %j: it says what the alert carries', async (visitId, place, line) => {
    mockRaise.mockResolvedValueOnce({ ok: true, id: 'n1' });
    expect((await answerSos(holder, 'help', { ...said, visitId, place })).answer.say).toBe(line);
    expect(mockRaise).toHaveBeenLastCalledWith(expect.objectContaining({ place }));
  });

  test('every answer to a call for help sends him to 911 himself', () => {
    for (const line of [SAY.sent, SAY.sentWithVisit, SAY.sentWithPlace, SAY.sentWithVisitAndPlace, SAY.notSent, SAY.notSure]) expect(line).toContain('If this is an emergency, call 911 yourself now.');
  });
});

describe('where the iPhone was', () => {
  const now = Date.parse('2026-12-28T15:00:00Z');
  const spot = { lat: 27.3364, lng: -82.5307, accuracy: 8, at: now - 60000 };
  test('a recent position counts, also at the edges', () => {
    expect(readPlace({ ...spot, extra: 'x' }, now)).toEqual({ lat: 27.3364, lng: -82.5307, accuracy: 8, at: '2026-12-28T14:59:00.000Z' });
    expect(readPlace({ ...spot, at: now - 15 * 60000, accuracy: 1000 }, now)).not.toBeNull();
  });
  test.each([['none', undefined], ['null', null], ['words', 'here'], ['too old', { ...spot, at: now - 15 * 60000 - 1 }], ['from the future', { ...spot, at: now + 61000 }],
    ['too rough', { ...spot, accuracy: 1001 }], ['no accuracy', { ...spot, accuracy: -1 }], ['off the globe', { ...spot, lat: 91 }], ['text for a number', { ...spot, lng: '-82.5' }],
    ['no time', { ...spot, at: undefined }]])('%s: none', (_label, place) => {
    expect(readPlace(place, now)).toBeNull();
  });
});
