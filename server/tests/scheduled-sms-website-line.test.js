/**
 * A queued text from a website-only line goes out like any other: the dispatcher no longer asks whether the
 * recipient ever called or texted that line (owner 2026-12-26). Synthetic names and 555 numbers only.
 */
jest.mock('../models/db', () => { const db = jest.fn(() => { const q = { where: () => q, update: async () => 1 }; return q; }); db.raw = (sql) => sql; return db; });
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/deferred-replay-registry', () => ({ requiresDurableFinalize: () => false }));
jest.mock('../services/intelligence-bar/comms-tools', () => ({ customerLinkSendRefusal: jest.fn(async () => null) }));
jest.mock('../services/composer-customer-links', () => ({ nestedOwnedLinkRuns: jest.fn(() => []) }));

const { dispatchScheduledSms } = require('../services/scheduled-sms-delivery');

test('a queued staff text from a website-only line is handed to the send', async () => {
  const outcome = { sent: true, deliveryOutcome: 'accepted' };
  const send = jest.fn(async () => outcome);
  const row = { id: 'queued-1', customer_id: 'customer-1', from_phone: '+19412542617', to_phone: '+12025550141', message_body: 'Synthetic reply.' };
  expect(await dispatchScheduledSms(row, { human_authored: true, scheduled_sms_attempts: 1 }, send, 'conversational', 3)).toBe(outcome);
  expect(send).toHaveBeenCalledTimes(1);
  const tables = require('../models/db').mock.calls.map(([table]) => table);
  expect(tables).not.toContain('call_log');
});
