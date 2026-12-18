// Controlled provider results; no messages leave this test.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({
  sendMessage: jest.fn(),
  getSendAsSignature: jest.fn(async () => '<div>Waves</div>'),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
  classifyDeliveryCertainty: jest.requireActual('../services/messaging/send-customer-message').classifyDeliveryCertainty,
}));
const db = require('../models/db');
const gmail = require('../services/email/gmail-client');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { executeEmailTool } = require('../services/intelligence-bar/email-tools');
const { executionOutcome } = require('../services/intelligence-bar/outcomes');

let dbChains;
beforeEach(() => {
  jest.clearAllMocks();
  dbChains = [];
  const email = { id: 'email-fixture', from_address: 'fixture@example.invalid', subject: 'Fixture', gmail_thread_id: 'thread-fixture', customer_id: 'customer-fixture' };
  const customer = { id: 'customer-fixture', first_name: 'Synthetic', last_name: 'Fixture', phone: '+15550101234' };
  db.mockImplementation(table => {
    const chain = {
      table,
      where: jest.fn((arg) => { if (typeof arg === 'function') arg(chain); return chain; }),
      whereNull: jest.fn(() => chain),
      whereILike: jest.fn(() => chain),
      orWhereILike: jest.fn(() => chain),
      first: jest.fn(async () => table === 'emails' ? email : customer),
      update: jest.fn(async () => 1),
    };
    dbChains.push(chain);
    return chain;
  });
  db.raw = jest.fn();
});

test('Gmail acceptance yields a provider receipt, never a delivered claim', async () => {
  gmail.sendMessage.mockResolvedValue({ id: 'gmail-fixture' });
  const result = await executeEmailTool('send_email_reply', { email_id: 'email-fixture', body: 'Synthetic reply' });
  expect(result).toMatchObject({ success: true, state: 'provider_accepted', providerMessageId: 'gmail-fixture' });
  expect(executionOutcome(result)).toBe('provider_accepted');
});

test('a missing Gmail message ID remains unknown', async () => {
  gmail.sendMessage.mockResolvedValue({});
  const result = await executeEmailTool('send_email_reply', { email_id: 'email-fixture', body: 'Synthetic reply' });
  expect(executionOutcome(result)).toBe('outcome_unknown');
});

test('an uncertain Gmail submission remains unknown in the action result', async () => {
  gmail.sendMessage.mockRejectedValue(Object.assign(new Error('Synthetic send timeout'), { providerOutcome: { outcomeUnknown: true } }));
  const result = await executeEmailTool('send_email_reply', { email_id: 'email-fixture', body: 'Synthetic reply' });
  expect(executionOutcome(result)).toBe('outcome_unknown');
  expect(result.warning).toContain('Check the sent thread');
});

test('a definitive Gmail rejection remains failed', async () => {
  gmail.sendMessage.mockRejectedValue(Object.assign(new Error('Synthetic forbidden'), { code: 403 }));
  expect(executionOutcome(await executeEmailTool('send_email_reply', { email_id: 'email-fixture', body: 'Synthetic reply' }))).toBe('failed');
});

test('an SMS reply keeps provider acceptance and its ID', async () => {
  sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'sms-fixture', auditLogId: 'audit-fixture' });
  const result = await executeEmailTool('reply_via_sms', { customer_id: 'customer-fixture', message: 'Synthetic reply' });
  expect(result).toMatchObject({ success: true, state: 'provider_accepted', providerMessageId: 'sms-fixture', auditLogId: 'audit-fixture' });
  expect(executionOutcome(result)).toBe('provider_accepted');
});

test('an accepted SMS with a failed audit remains accepted with a warning', async () => {
  const failure = new Error('Synthetic audit failure');
  failure.providerOutcome = { sent: true, providerMessageId: 'sms-fixture' };
  sendCustomerMessage.mockRejectedValue(failure);
  const result = await executeEmailTool('reply_via_sms', { customer_id: 'customer-fixture', message: 'Synthetic reply' });
  expect(result).toMatchObject({ success: true, state: 'provider_accepted', providerMessageId: 'sms-fixture', warning: expect.any(String) });
  expect(executionOutcome(result)).toBe('provider_accepted');
});

test('an inbox update failing after SMS acceptance cannot turn the send into a failed receipt', async () => {
  sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'sms-fixture' });
  const original = db.getMockImplementation();
  db.mockImplementation(table => {
    const chain = original(table);
    chain.update.mockRejectedValue(new Error('Synthetic inbox failure'));
    return chain;
  });
  const result = await executeEmailTool('reply_via_sms', { email_id: 'email-fixture', message: 'Synthetic reply' });
  expect(result).toMatchObject({ success: true, state: 'provider_accepted', partial: true, providerMessageId: 'sms-fixture', warning: expect.any(String) });
  expect(executionOutcome(result)).toBe('partially_completed');
});

test('reply_via_sms preserves outcome_unknown and do-not-retry on an uncertain resolved carrier result', async () => {
  sendCustomerMessage.mockResolvedValue({ sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_OUTCOME_UNCERTAIN' });
  const result = await executeEmailTool('reply_via_sms', { customer_id: 'customer-fixture', message: 'Synthetic reply' });
  expect(result).toMatchObject({
    success: false,
    outcome_unknown: true,
    mayHaveSent: true,
    retry: false,
    retryable: false,
    code: 'PROVIDER_OUTCOME_UNCERTAIN',
  });
  expect(result.blocked).toBeUndefined();
  expect(executionOutcome(result)).toBe('outcome_unknown');
});

test('reply_via_sms preserves outcome_unknown and do-not-retry when the send throws an uncertain carrier timeout', async () => {
  const err = Object.assign(new Error('Synthetic carrier timeout'), {
    code: 'SMS_DELIVERY_UNCERTAIN',
    providerOutcome: { sent: false, deliveryOutcome: 'uncertain' },
  });
  sendCustomerMessage.mockRejectedValue(err);
  const result = await executeEmailTool('reply_via_sms', { customer_id: 'customer-fixture', message: 'Synthetic reply' });
  expect(result).toMatchObject({
    success: false,
    outcome_unknown: true,
    mayHaveSent: true,
    retry: false,
    retryable: false,
    code: 'SMS_DELIVERY_UNCERTAIN',
  });
  expect(result.blocked).toBeUndefined();
  expect(executionOutcome(result)).toBe('outcome_unknown');
});

test('reply_via_sms maps manual SMS interlock refusal to blocked with do-not-retry metadata', async () => {
  sendCustomerMessage.mockResolvedValue({
    sent: false,
    blocked: true,
    code: 'MANUAL_REPLY_OUTCOME_UNRESOLVED',
    manualSmsInterlock: { deliveryState: 'uncertain' },
  });
  const result = await executeEmailTool('reply_via_sms', { customer_id: 'customer-fixture', message: 'Synthetic reply' });
  expect(result).toMatchObject({
    success: false,
    blocked: true,
    mayHaveSent: true,
    retry: false,
    retryable: false,
    code: 'MANUAL_REPLY_OUTCOME_UNRESOLVED',
  });
  expect(result.outcome_unknown).toBeUndefined();
  expect(executionOutcome(result)).toBe('blocked');
});

test('reply_via_sms filters deleted_at on every customer lookup path (customer_id, email attributed, email address, customer_name)', async () => {
  sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'sms-fixture' });

  dbChains = [];
  await executeEmailTool('reply_via_sms', { customer_id: 'customer-fixture', message: 'Synthetic reply' });
  expect(dbChains.filter(c => c.table === 'customers').every(c => c.whereNull.mock.calls.some(([col]) => col === 'deleted_at'))).toBe(true);

  dbChains = [];
  const orig = db.getMockImplementation();
  db.mockImplementation(table => {
    const chain = orig(table);
    if (table === 'emails') {
      chain.first = jest.fn(async () => ({ id: 'email-fixture', from_address: 'fixture@example.invalid', customer_id: 'deleted-cust' }));
    } else if (table === 'customers') {
      // First lookup (by attributed customer_id) misses deleted row; falls through to email address lookup.
      const priorCustCount = dbChains.filter(c => c.table === 'customers').length;
      chain.first = jest.fn(async () => (priorCustCount === 1 ? null : { id: 'live-cust', first_name: 'Live', last_name: 'Fixture', phone: '+15550109999' }));
    }
    return chain;
  });
  await executeEmailTool('reply_via_sms', { email_id: 'email-fixture', message: 'Synthetic reply' });
  const emailCustomerChains = dbChains.filter(c => c.table === 'customers');
  expect(emailCustomerChains).toHaveLength(2);
  expect(emailCustomerChains.every(c => c.whereNull.mock.calls.some(([col]) => col === 'deleted_at'))).toBe(true);

  dbChains = [];
  db.mockImplementation(orig);
  await executeEmailTool('reply_via_sms', { customer_name: 'Synthetic', message: 'Synthetic reply' });
  const nameChains = dbChains.filter(c => c.table === 'customers');
  expect(nameChains).toHaveLength(1);
  expect(nameChains[0].whereNull).toHaveBeenCalledWith('deleted_at');
});

test('reply_via_sms does not misclassify a pre-send DB timeout as outcome_unknown', async () => {
  const orig = db.getMockImplementation();
  db.mockImplementation(table => {
    const chain = orig(table);
    if (table === 'customers') {
      chain.first = jest.fn().mockRejectedValue(Object.assign(new Error('DB lookup timed out'), { code: 'ETIMEDOUT' }));
    }
    return chain;
  });
  try {
    const result = await executeEmailTool('reply_via_sms', { customer_id: 'customer-fixture', message: 'Synthetic reply' });
    expect(result.error).toMatch(/DB lookup timed out/);
    expect(result.outcome_unknown).toBeUndefined();
    expect(result.mayHaveSent).toBeUndefined();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  } finally {
    db.mockImplementation(orig);
  }
});

test('reply_via_sms still reports provider_accepted when inbox mark throws ETIMEDOUT after SMS acceptance', async () => {
  const orig = db.getMockImplementation();
  sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'sms-accepted-fixture', auditLogId: 'audit-fixture' });
  db.mockImplementation(table => {
    const chain = orig(table);
    if (table === 'emails') {
      chain.update = jest.fn().mockRejectedValue(Object.assign(new Error('Inbox update timed out'), { code: 'ETIMEDOUT' }));
    }
    return chain;
  });
  try {
    const result = await executeEmailTool('reply_via_sms', { email_id: 'email-fixture', message: 'Synthetic reply' });
    expect(result).toMatchObject({
      success: true,
      state: 'provider_accepted',
      providerMessageId: 'sms-accepted-fixture',
      partial: true,
    });
    expect(result.outcome_unknown).toBeUndefined();
  } finally {
    db.mockImplementation(orig);
  }
});
