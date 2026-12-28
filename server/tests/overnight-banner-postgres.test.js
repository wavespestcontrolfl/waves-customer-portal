/** Real Postgres: an alert held back overnight gets its own banner at 8 AM, once. Synthetic rows; pushes are mocked. */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ push: { sent: 1 } })) }));

const db = require('../models/db');
const { triggerNotification } = require('../services/notification-triggers');
const { sendOvernightBanners } = require('../services/bell-banners');

describeDb('banners held back overnight', () => {
  const ids = [];
  const write = async (createdAt, over = {}) => {
    const [{ id }] = await db('notifications').insert({
      recipient_type: 'admin', category: 'estimate', title: 'QA sale', body: 'QA', created_at: createdAt, metadata: JSON.stringify({ triggerKey: 'estimate_accepted' }), ...over,
    }).returning('id');
    ids.push(id);
    return id;
  };
  // 8:00 AM Eastern on a day no real row carries. Only the clock is faked; the database driver keeps its own timers.
  beforeEach(() => jest.useFakeTimers({ now: new Date('2031-01-15T13:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] }));
  afterEach(() => jest.useRealTimers());
  afterAll(async () => {
    await db('notifications').whereIn('id', ids).del();
    await db('sms_send_claims').whereRaw("split_part(claim_key, ':', 1) = 'overnight_banner' AND split_part(claim_key, ':', 2) = ANY(?::text[])", [ids]).del();
    await db.destroy();
  });

  test('one banner for each unread night sale, and none on a second run', async () => {
    const night = new Date('2031-01-15T07:00:00Z');
    const late = await write(new Date('2031-01-15T02:30:00Z'));
    const small = await write(night);
    await write(night, { read_at: night });
    await write(new Date('2031-01-15T12:30:00Z')); // 7:30 AM: its own banner already went
    await sendOvernightBanners();
    await sendOvernightBanners();
    expect(triggerNotification.mock.calls.map(([kind, { alertRowId }]) => [kind, alertRowId])).toEqual([['estimate_accepted', late], ['estimate_accepted', small]]);
  });

  test('work held back overnight goes out by name; what rang again after 7 AM, or never rings, does not', async () => {
    triggerNotification.mockClear();
    const night = new Date('2031-01-15T07:00:00Z');
    const kind = (metadata) => ({ metadata: JSON.stringify(metadata) });
    // `bannerKind` writers leave choiceKey, the others triggerKey.
    const dispute = await write(night, kind({ choiceKey: 'dispute_opened' }));
    const promise = await write(new Date('2031-01-15T08:00:00Z'), kind({ triggerKey: 'call_commitment_overdue' }));
    // Written two days ago, rang again at 3 AM.
    const again = await write(new Date('2031-01-13T15:00:00Z'), kind({ triggerKey: 'sms_operational_followup', rungAt: '2031-01-15T08:00:00.000Z' }));
    await write(night, kind({ triggerKey: 'sms_operational_followup', rungAt: '2031-01-15T12:30:00.000Z' })); // rang at 7:30 AM
    await write(night, kind({ triggerKey: 'call_commitment_overdue', feed: 'activity' }));
    await write(night, kind({ choiceKey: 'live_call_next_step' }));
    await write(night, { ...kind({ choiceKey: 'dispute_opened' }), done_at: night });
    await sendOvernightBanners();
    await sendOvernightBanners();
    const sent = triggerNotification.mock.calls.map(([key, { alertRowId }]) => [key, alertRowId]);
    expect(sent).toHaveLength(3);
    expect(sent).toEqual(expect.arrayContaining([['dispute_opened', dispute], ['call_commitment_overdue', promise], ['sms_operational_followup', again]]));
  });

  test('the same alert ringing again on the next night gets its banner again, once', async () => {
    triggerNotification.mockClear();
    const id = await write(new Date('2031-01-15T07:00:00Z'), { metadata: JSON.stringify({ triggerKey: 'estimate_stuck' }) });
    const sent = () => triggerNotification.mock.calls.filter(([, { alertRowId }]) => alertRowId === id).length;
    await sendOvernightBanners();
    expect(sent()).toBe(1);
    await db('notifications').where({ id }).update({ metadata: JSON.stringify({ triggerKey: 'estimate_stuck', rungAt: '2031-01-16T07:00:00.000Z' }) });
    jest.setSystemTime(new Date('2031-01-16T13:00:00Z'));
    await sendOvernightBanners();
    await sendOvernightBanners();
    expect(sent()).toBe(2);
  });
});
