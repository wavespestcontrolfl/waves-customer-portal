/** ARRIVAL TIME (GATE_SMS_ARRIVAL_TIME): copied word for word, worked out again at the send, and only a person sends it. */
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));
jest.mock('../services/stops-ahead', () => ({ peekStopsAhead: jest.fn() }));
jest.mock('../services/scheduling/live-arrivals', () => ({ arrivalMinuteOf: jest.fn() }));

const { peekStopsAhead } = require('../services/stops-ahead');
const { arrivalMinuteOf } = require('../services/scheduling/live-arrivals');
const { arrivalSentence, givesArrivalTime } = require('../services/sms-arrival-time');
const { routeStatusFactFor } = require('../services/sms-route-status');
const { etaClaimBlockReason } = require('../services/sms-eta-freshness');
const drafter = require('../services/sms-shadow-drafter');

const at = (hour, minute) => hour * 60 + minute;
const STOP = { technicianId: 't1', customerId: 'c1', date: '2027-01-02', windowStart: '13:00:00' };
const route = (stopsAhead) => ({ stopsAhead, atStop: false, headingToStop: false, stop: STOP, memberIds: ['svc-1'], openStopsToday: 1 });
const SAID = 'We should be there around 2:15 PM.';
const NEXT = "Your visit is your technician's next stop today.";

beforeEach(() => {
  process.env.GATE_SMS_REAL_ANSWERS = 'true';
  process.env.GATE_SMS_ARRIVAL_TIME = 'true';
  peekStopsAhead.mockReset().mockResolvedValue(route(0));
  arrivalMinuteOf.mockReset().mockResolvedValue(at(14, 12));
});
afterEach(() => { delete process.env.GATE_SMS_REAL_ANSWERS; delete process.env.GATE_SMS_ARRIVAL_TIME; });

test('rounds up: to 5 minutes near, to 15 with more stops between, never past midnight', () => {
  expect(arrivalSentence(at(14, 12), 0)).toBe(SAID);
  expect(arrivalSentence(at(14, 16), 1)).toBe('We should be there around 2:20 PM.');
  expect(arrivalSentence(at(14, 16), 2)).toBe('We should be there around 2:30 PM.');
  expect(arrivalSentence(at(23, 58), 0)).toBeNull();
});

test('the stop count carries it, and stands alone when it is off, unknown or unreadable', async () => {
  expect((await routeStatusFactFor('db', 'svc-1')).arrival).toEqual({ sentence: SAID, minute: at(14, 12) });
  expect(arrivalMinuteOf).toHaveBeenCalledWith({ conn: 'db', technicianId: 't1', visitIds: ['svc-1'] });
  arrivalMinuteOf.mockResolvedValueOnce(null);
  const unknown = await routeStatusFactFor('db', 'svc-1');
  arrivalMinuteOf.mockRejectedValueOnce(new Error('down'));
  const unread = await routeStatusFactFor('db', 'svc-1');
  process.env.GATE_SMS_ARRIVAL_TIME = 'false';
  arrivalMinuteOf.mockClear();
  const off = await routeStatusFactFor('db', 'svc-1');
  for (const fact of [unknown, unread, off]) { expect(fact.sentence).toBe(NEXT); expect(fact.arrival).toBeUndefined(); }
  expect(arrivalMinuteOf).not.toHaveBeenCalled();
});

test('the facts and the prompt hold it only while it is on', () => {
  const visit = { type: 'Quarterly Pest', date: '2027-01-02', window: '1-3pm', tech: 'Sam', isToday: true, status: 'confirmed', trackState: 'scheduled', routeStatus: NEXT, arrivalTime: SAID };
  expect(drafter.buildFactsBlock({ summary: 'x', upcomingServices: [visit] })).toContain(`ARRIVAL TIME (copy word for word): "${SAID}"`);
  expect(drafter.buildSystemPrompt()).toContain('carries ARRIVAL TIME');
  delete process.env.GATE_SMS_ARRIVAL_TIME;
  expect(drafter.buildSystemPrompt()).not.toContain('ARRIVAL TIME');
});

test('a draft copies the sentence or gives no time', () => {
  const factsBlock = `- Pest TODAY, ARRIVAL TIME (copy word for word): "${SAID}"`;
  const ok = (reply) => drafter.validateLiveEtaMinutes({ reply, factsBlock }).ok;
  expect(ok(`Hi Sam! ${SAID}`)).toBe(true);
  expect(ok('Thanks for letting us know about the gate.')).toBe(true);
  expect(ok('We should be there around 2 PM.')).toBe(false);
  expect(ok('We will get there by 2:15.')).toBe(false);
  expect(ok('We should be there in 45 minutes.')).toBe(false);
  for (const own of ['Our ETA is 2:15 PM.', 'Expect us at 2:15 PM.', 'ETA 2:15', 'Expect us around two.', 'Your tech reaches you at half past two.', "He'll come by 3 o'clock.", 'We arrive at noon.', `${SAID} Or 2:30 PM.`]) expect([own, ok(own)]).toEqual([own, false]);
  for (const fine of ['Your window today is 1:00 PM to 3:00 PM.', `${SAID} Your window is 1-3pm.`, 'It takes about 2 hours to dry.']) expect([fine, ok(fine)]).toEqual([fine, true]);
});

describe('at the send', () => {
  const liveEtaSnapshot = { entries: [], routeStatus: [{ scheduledServiceId: 'svc-1', scheduledServiceIds: ['svc-1'], sentence: NEXT, stop: STOP, arrival: { sentence: SAID, minute: at(14, 12) } }] };
  const reason = (outgoingBody) => etaClaimBlockReason({ liveEtaSnapshot, factsGeneratedAt: new Date().toISOString(), outgoingBody, dbh: 'db' });

  test('goes while the time still holds, and is refused once it moved over 15 minutes or is not known', async () => {
    for (const minute of [at(13, 57), at(14, 27)]) { arrivalMinuteOf.mockResolvedValueOnce(minute); expect(await reason(SAID)).toBeNull(); }
    for (const minute of [at(13, 56), at(14, 28), null]) { arrivalMinuteOf.mockResolvedValueOnce(minute); expect(await reason(SAID)).toBe('arrival_time_changed'); }
  });
  test('a stop finished since does not refuse it, unless the count was copied too', async () => {
    peekStopsAhead.mockResolvedValue(route(1));
    expect(await reason(SAID)).toBeNull();
    expect(await reason(`${SAID} ${NEXT}`)).toBe('route_status_changed');
  });
  test('a visit given to another technician is refused, and a day that cannot be read is tried again', async () => {
    peekStopsAhead.mockResolvedValueOnce({ ...route(0), stop: { ...STOP, technicianId: 't2' } });
    expect(await reason(SAID)).toBe('route_status_changed');
    arrivalMinuteOf.mockRejectedValueOnce(new Error('down'));
    expect(await reason(SAID)).toBe('route_status_recheck_failed');
  });
  test('a person may write their own time', async () => {
    expect(await reason('We should be there around 3 PM.')).toBeNull();
    expect(arrivalMinuteOf).not.toHaveBeenCalled();
  });
  test('auto-send leaves it for a person', () => {
    expect(givesArrivalTime(liveEtaSnapshot, `Hi! ${SAID}`)).toBe(true);
    expect(givesArrivalTime(liveEtaSnapshot, 'Our ETA is 2:15 PM.')).toBe(true);
    expect(givesArrivalTime(liveEtaSnapshot, 'Thanks!')).toBe(false);
    expect(givesArrivalTime(null, SAID)).toBe(false);
  });
});
