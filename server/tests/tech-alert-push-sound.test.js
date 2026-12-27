// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

// A technician's push gets its sound from its kind (alert-sounds.js TECH_ALERT_SOUNDS), and the kind stays on the server.
const mockSend = jest.fn(async () => ({ sent: true }));
jest.mock('../services/apns', () => ({ send: mockSend, status: () => ({ configured: true }) }));
jest.mock('../services/staff-mfa', () => ({ adminMfaLive: () => false, adminMfaEnforceLive: () => false }));
jest.mock('../models/db', () => {
  const q = {};
  for (const m of ['join', 'whereIn', 'where', 'whereRaw']) q[m] = () => q;
  q.select = async () => [{ id: 'sub-1', platform: 'ios', device_token: 'tok', admin_user_id: 'tech-1' }];
  return Object.assign(() => q, { raw: (s) => s });
});
const PushService = require('../services/push-notifications');

const shown = async (notification) => {
  mockSend.mockClear();
  await PushService.sendToAdminUser('tech-1', notification);
  return mockSend.mock.calls[0][1];
};

test('a new visit plays the Route sound and its kind is not sent to the phone', async () => {
  const sent = await shown({ title: 'You have a new visit', techAlert: 'tech_visit_assigned' });
  expect(sent.sound).toBe('waves-route.caf');
  expect(sent).not.toHaveProperty('techAlert');
});

test('Sound off stays off', async () => {
  const sent = await shown({ title: 'Sale', techAlert: 'tech_wins', silent: true });
  expect(sent.silent).toBe(true);
  expect(sent).not.toHaveProperty('sound');
});

test('an office push keeps the sound it came with', async () => {
  expect((await shown({ title: 'Text', sound: 'waves-text.caf' })).sound).toBe('waves-text.caf');
});
