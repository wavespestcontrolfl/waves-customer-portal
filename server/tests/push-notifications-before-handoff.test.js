// sendToAdminUsers' beforeHandoff: a staleness check at EVERY device's final
// provider boundary — right before each web-push/APNs leg, and inside FCM
// after its OAuth fetch (fcm.js shouldContinue). A false answer skips that
// device and every later one (codex #5421 r2/r3: a status change that commits
// mid-send must not be followed by a stale lock-screen alert).
jest.mock('web-push', () => { throw new Error('No web provider in this test'); });
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockApnsSend = jest.fn();
const mockFcmSend = jest.fn();
jest.mock('../services/apns', () => ({ STAFF_APP_BUNDLE_ID: 'test.staff', send: (...a) => mockApnsSend(...a), status: () => ({ configured: true }) }));
jest.mock('../services/fcm', () => ({ send: (...a) => mockFcmSend(...a), status: () => ({ configured: true }) }));
jest.mock('../config/feature-gates', () => ({ gateEnvValue: jest.fn(() => false), adminMfaLive: () => false, adminMfaEnforceLive: () => false }));

const db = require('../models/db');
const Push = require('../services/push-notifications');

function primeSubs(subs) {
  db.mockImplementation((table) => {
    if (table === 'push_subscriptions as ps') {
      const q = {};
      for (const m of ['join', 'whereIn', 'where', 'whereRaw']) q[m] = jest.fn(() => q);
      q.select = jest.fn(async () => subs);
      return q;
    }
    throw new Error(`unexpected table ${table}`);
  });
}

const IOS = (id) => ({ id, admin_user_id: 'tech-1', platform: 'ios', device_token: `t-${id}` });
const ANDROID = (id) => ({ id, admin_user_id: 'tech-1', platform: 'android', device_token: `t-${id}` });

beforeEach(() => {
  jest.clearAllMocks();
  mockApnsSend.mockResolvedValue({ ok: true });
  mockFcmSend.mockResolvedValue({ ok: true });
});

test('runs before every iOS/web leg; a stale answer skips that device and every later one', async () => {
  primeSubs([IOS('a'), IOS('b'), IOS('c')]);
  const answers = [true, false];
  const beforeHandoff = jest.fn(async () => answers.shift());
  const out = await Push.sendToAdminUser('tech-1', { title: 'x', body: '' }, { beforeHandoff });
  expect(mockApnsSend).toHaveBeenCalledTimes(1);
  // Once stale, later devices are skipped without asking again.
  expect(beforeHandoff).toHaveBeenCalledTimes(2);
  expect(out).toMatchObject({ sent: 1, skipped: 2, superseded: true });
});

test('Android gets it as FCM\'s post-OAuth shouldContinue, not a pre-OAuth check', async () => {
  primeSubs([ANDROID('a')]);
  const beforeHandoff = jest.fn(async () => false);
  mockFcmSend.mockImplementation(async (_token, _n, { shouldContinue }) => (
    (await shouldContinue()) ? { ok: true } : { ok: false, skipped: true, reason: 'pre_send_check_blocked' }));
  const out = await Push.sendToAdminUser('tech-1', { title: 'x', body: '' }, { beforeHandoff });
  expect(beforeHandoff).toHaveBeenCalledTimes(1);
  expect(out).toMatchObject({ sent: 0, skipped: 1, superseded: true });
});

test('a throw mid-fan-out stops the rest but keeps earlier devices\' results', async () => {
  primeSubs([IOS('a'), IOS('b')]);
  const beforeHandoff = jest.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('db down'));
  const out = await Push.sendToAdminUsers(['tech-1'], { title: 'x', body: '' }, { beforeHandoff, deliveredSubscriptionIds: [] });
  expect(out).toMatchObject({ sent: 1, skipped: 1, deliveredSubscriptionIds: ['a'] });
});

test('without it, behaviour is unchanged (every device, no shouldContinue)', async () => {
  primeSubs([IOS('a'), ANDROID('b')]);
  const out = await Push.sendToAdminUser('tech-1', { title: 'x', body: '' });
  expect(out).toMatchObject({ sent: 2 });
  expect(mockFcmSend.mock.calls[0][2]).toEqual({ shouldContinue: undefined });
});

test('onDelivered is told as each device accepts, never for a failed or skipped one, and its error never stops the fan-out', async () => {
  primeSubs([IOS('a'), IOS('b'), IOS('c')]);
  mockApnsSend.mockResolvedValueOnce({ ok: false, reason: 'BadDeviceToken' });
  const seen = [];
  const onDelivered = jest.fn((sub) => { seen.push(sub.id); if (sub.id === 'b') throw new Error('caller bug'); });
  const out = await Push.sendToAdminUser('tech-1', { title: 'x', body: '' }, { onDelivered });
  expect(seen).toEqual(['b', 'c']);
  expect(out).toMatchObject({ sent: 2 });
});

test('each device\'s payload is read after its own check: a change made there reaches that device and every later one', async () => {
  // tech-visit-notifications relies on this: a recheck error drops the
  // push's second line (the visit's details) before the device gets it.
  primeSubs([IOS('a'), IOS('b'), IOS('c')]);
  const push = { title: 'x', body: 'detail' };
  const bodies = [];
  mockApnsSend.mockImplementation(async (_token, n) => { bodies.push(n.body); return { ok: true }; });
  const steps = [() => true, () => { push.body = ''; return true; }, () => true];
  await Push.sendToAdminUser('tech-1', push, { beforeHandoff: jest.fn(async () => steps.shift()()) });
  expect(bodies).toEqual(['detail', '', '']);
});

test('the per-device form gets each device row, so a caller can word a push for each platform', async () => {
  // tech-visit-notifications relies on this: a browser gets the first line only.
  primeSubs([IOS('a'), { id: 'w', admin_user_id: 'tech-1', platform: null, device_token: null, subscription_data: '{}' }]);
  const platforms = [];
  const forDevice = jest.fn((_id, sub) => {
    platforms.push(sub.platform);
    return { title: 'x', body: sub.platform === 'ios' ? 'detail' : '' };
  });
  await Push.sendToAdminUser('tech-1', forDevice);
  expect(platforms).toEqual(['ios', null]);
  expect(mockApnsSend).toHaveBeenCalledWith('t-a', { title: 'x', body: 'detail' });
});

const staff = (id) => ({ ...IOS(id), role: 'technician', customer_id: null, subscription_data: { topic: 'test.staff' } });

test('a customer, missing staff topic, or recycled registration cannot get a staff milestone', async () => {
  primeSubs([{ ...staff('a'), role: 'customer' }, { ...staff('b'), customer_id: 'unrelated' },
    { ...staff('c'), subscription_data: { topic: 'test.customer' } }, { ...staff('d'), subscription_data: {} }]);
  const beforeHandoff = jest.fn(async () => true);
  await Push.sendToAdminUser('tech-1', { title: 'New activity' }, { staffMilestone: true, beforeHandoff, permittedDevices: new Set(['a', 'b', 'c', 'd']) });
  expect(mockApnsSend).not.toHaveBeenCalled();
  expect(beforeHandoff).not.toHaveBeenCalled();
});

test('configured devices only skips unavailable providers before reserving a push', async () => {
  const apns = jest.spyOn(require('../services/apns'), 'status').mockReturnValue({ configured: false });
  try {
    primeSubs([staff('a'), { id: 'w', role: 'technician', platform: 'web', subscription_data: '{}' }]);
    const beforeHandoff = jest.fn(async () => true);
    await Push.sendToAdminUser('tech-1', { title: 'New activity' }, { staffMilestone: true, beforeHandoff, permittedDevices: new Set(['a', 'one', 'customer-app']) });
    expect(beforeHandoff).not.toHaveBeenCalled();
    expect(mockApnsSend).not.toHaveBeenCalled();
  } finally { apns.mockRestore(); }
});

test('the last guard receives the actual device for a configured staff push', async () => {
  primeSubs([staff('one')]);
  const beforeHandoff = jest.fn(async () => true);
  await Push.sendToAdminUser('tech-1', { title: 'New activity' }, { staffMilestone: true, beforeHandoff, permittedDevices: new Set(['a', 'one', 'customer-app']) });
  expect(beforeHandoff).toHaveBeenCalledWith(staff('one'));
});

test('an unverified device cannot suppress a push-only win on a later verified device', async () => {
  primeSubs([staff('other'), staff('verified')]);
  const beforeHandoff = jest.fn(async (sub) => sub?.id === 'verified');
  await Push.sendToAdminUser('tech-1', { title: 'Estimate accepted' }, {
    staffMilestone: true, permittedDevices: new Set(['verified']), beforeHandoff,
  });
  expect(beforeHandoff).toHaveBeenCalledTimes(1);
  expect(beforeHandoff).toHaveBeenCalledWith(staff('verified'));
  expect(mockApnsSend).toHaveBeenCalledTimes(1);
});

test('staff milestones never route through customer Android channels or spend their slot there', async () => {
  primeSubs([{ ...ANDROID('customer-app'), role: 'technician' }]);
  const beforeHandoff = jest.fn(async () => true);
  await Push.sendToAdminUser('tech-1', { title: 'New activity', silent: true }, { staffMilestone: true, beforeHandoff, permittedDevices: new Set(['a', 'one', 'customer-app']) });
  expect(mockFcmSend).not.toHaveBeenCalled();
  expect(beforeHandoff).not.toHaveBeenCalled();
});

test('only browser registrations with an endpoint and both push keys can claim a milestone', async () => {
  const endpoint = 'https://push.example.test/device';
  const keys = { auth: Buffer.alloc(16, 1).toString('base64url'),
    p256dh: require('node:crypto').createECDH('prime256v1').generateKeys().toString('base64url') };
  const records = ['{', JSON.stringify({ endpoint }), JSON.stringify({ keys }),
    JSON.stringify({ endpoint, keys: { auth: keys.auth } }),
    JSON.stringify({ endpoint, keys: { ...keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } }),
    JSON.stringify({ endpoint, keys })];
  primeSubs(records.map((subscription_data, i) => ({
    id: String(i), admin_user_id: 'tech-1', role: 'technician', platform: 'web', subscription_data,
  })));
  const beforeHandoff = jest.fn(async () => true);
  const mockWeb = { setVapidDetails: jest.fn(), sendNotification: jest.fn(async () => ({})) };
  const env = jest.replaceProperty(process, 'env', { ...process.env, VAPID_PUBLIC_KEY: 'sample', VAPID_PRIVATE_KEY: 'sample' });
  try {
    jest.doMock('web-push', () => mockWeb);
    await jest.isolateModulesAsync(async () => {
      const service = require('../services/push-notifications');
      await service.sendToAdminUser('tech-1', { title: 'New activity' }, { staffMilestone: true, beforeHandoff });
    });
    expect(beforeHandoff.mock.calls.map(([device]) => device.id)).toEqual(['5']);
    expect(mockWeb.sendNotification).toHaveBeenCalledTimes(1);
  } finally { env.restore(); }
});
