/** Real Postgres: a sale accepted overnight gets its own banner at 8 AM, once. Synthetic rows; pushes are mocked. */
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
    await db('sms_send_claims').whereIn('claim_key', ids.map((id) => `overnight_banner:${id}`)).del();
    await db.destroy();
  });

  test('one banner for each unread night sale, and none on a second run', async () => {
    const night = new Date('2031-01-15T07:00:00Z');
    const late = await write(new Date('2031-01-15T02:30:00Z'));
    const small = await write(night);
    await write(night, { read_at: night });
    await write(night, { metadata: JSON.stringify({ triggerKey: 'dispute_opened' }) });
    await write(new Date('2031-01-15T12:30:00Z')); // 7:30 AM: its own banner already went
    await sendOvernightBanners();
    await sendOvernightBanners();
    expect(triggerNotification.mock.calls.map(([kind, { alertRowId }]) => [kind, alertRowId])).toEqual([['estimate_accepted', late], ['estimate_accepted', small]]);
  });
});
