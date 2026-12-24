// Actual native send route with a controlled provider; no network or DB calls.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    req.techRole = req.headers.authorization;
    return req.techRole ? next() : res.status(401).json({ error: 'Authentication required' });
  },
  requireAdmin: (req, res, next) => req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin required' }),
}));
jest.mock('../services/email/gmail-client', () => ({
  sendMessage: jest.fn(),
  getSendAsSignature: jest.fn(async () => '<div>Waves</div>'),
}));
jest.mock('../services/email/email-sync', () => ({ syncEmails: jest.fn() }));
jest.mock('../services/email/email-classifier', () => ({ classifyEmail: jest.fn() }));
jest.mock('../services/email/email-actions', () => ({ executeAutoAction: jest.fn() }));
jest.mock('../services/email/spam-blocker', () => ({ unblockSender: jest.fn(), manualBlockSender: jest.fn() }));
jest.mock('../services/staff-oauth-state', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), error: jest.fn() }));
const express = require('express');
const gmail = require('../services/email/gmail-client');
const app = express();
app.use(express.json());
app.use('/api/admin/email', require('../routes/admin-email'));
const payload = { to: 'fixture@example.invalid', subject: 'Fixture', body: 'Test only', threadId: 'fixture-thread' };
let server;
beforeAll(done => { server = app.listen(0, '127.0.0.1', done); });
afterAll(done => { server.close(done); });
const send = async (role = 'admin', body = payload) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/email/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(role ? { Authorization: role } : {}) }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
beforeEach(() => jest.clearAllMocks());

test('reports the exact accepted message id', async () => {
  gmail.sendMessage.mockResolvedValue({ id: 'fixture-message' });
  const res = await send();
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ success: true, status: 'provider_accepted', messageId: 'fixture-message' });
  expect(gmail.sendMessage).toHaveBeenCalledWith(
    payload.to,
    payload.subject,
    `${payload.body}<div><br></div><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div>Waves</div></div>`,
    payload.threadId,
    undefined,
  );
});

test.each(['timeout', 'missing-id'])('%s stays unknown and never invites an unverified retry', async mode => {
  if (mode === 'timeout') gmail.sendMessage.mockRejectedValue(Object.assign(new Error('fixture@example.invalid private provider error'), { providerOutcome: { outcomeUnknown: true } }));
  else gmail.sendMessage.mockResolvedValue({});
  const res = await send();
  expect(res.status).toBe(202);
  expect(res.body).toMatchObject({ status: 'outcome_unknown' });
  expect(res.body.success).toBeUndefined();
  expect(JSON.stringify(res.body)).not.toContain(payload.to);
  expect(gmail.sendMessage).toHaveBeenCalledTimes(1);
});

test('preserves a definite failed result separately', async () => {
  gmail.sendMessage.mockRejectedValue(new Error('Pre-send failure'));
  const res = await send();
  expect(res.status).toBe(502);
  expect(res.body.status).toBe('failed');
});

test.each([[null, 401], ['technician', 403]])('role %s cannot submit a message', async (role, status) => {
  expect((await send(role)).status).toBe(status);
  expect(gmail.sendMessage).not.toHaveBeenCalled();
});

test('invalid input is definitely not submitted', async () => {
  const res = await send('admin', { to: payload.to });
  expect(res.status).toBe(400);
  expect(res.body.status).toBe('failed');
  expect(gmail.sendMessage).not.toHaveBeenCalled();
});

test('refuses to send unsigned when saved Gmail signature is empty or lookup fails', async () => {
  gmail.getSendAsSignature.mockResolvedValueOnce('');
  const emptyRes = await send();
  expect(emptyRes.status).toBe(502);
  expect(emptyRes.body).toMatchObject({ status: 'failed', error: expect.stringContaining('signature') });

  gmail.getSendAsSignature.mockRejectedValueOnce(new Error('signature unavailable'));
  const errRes = await send();
  expect(errRes.status).toBe(502);
  expect(errRes.body).toMatchObject({ status: 'failed', error: expect.stringContaining('signature') });
  expect(gmail.sendMessage).not.toHaveBeenCalled();
});

describe('GET /signature', () => {
  const read = async (role = 'admin', query = '') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/email/signature${query}`, { headers: role ? { Authorization: role } : {} });
    return { status: res.status, body: await res.json() };
  };

  test('returns the signature a send appends, and reads Gmail again on refresh', async () => {
    expect(await read()).toEqual({ status: 200, body: { signature: '<div>Waves</div>' } });
    expect(gmail.getSendAsSignature).toHaveBeenLastCalledWith({ fresh: false });
    await read('admin', '?fresh=1');
    expect(gmail.getSendAsSignature).toHaveBeenLastCalledWith({ fresh: true });
  });

  test('answers empty for a signature with nothing to see, as a send would refuse it', async () => {
    gmail.getSendAsSignature.mockResolvedValueOnce('<div><br></div>');
    expect(await read()).toEqual({ status: 200, body: { signature: '' } });
  });

  test('hides provider errors, and is for admins only', async () => {
    gmail.getSendAsSignature.mockRejectedValueOnce(new Error('private provider detail'));
    const failed = await read();
    expect(failed.status).toBe(502);
    expect(JSON.stringify(failed.body)).not.toContain('private');
    expect((await read('csr')).status).toBe(403);
    expect((await read(null)).status).toBe(401);
  });
});

test('Cc and Bcc reach Gmail as plain addresses, once each', async () => {
  gmail.sendMessage.mockResolvedValue({ id: 'fixture-message' });
  await send('admin', { ...payload, cc: '"Sample, Pat" <Pat@example.invalid>; pat@example.invalid, sam@example.invalid', bcc: 'office@example.invalid' });
  expect(gmail.sendMessage.mock.calls[0][5]).toEqual({ cc: 'pat@example.invalid, sam@example.invalid', bcc: 'office@example.invalid' });
});

test.each([
  ['cc', 'pat@example.invalid, sam', 'Check the Cc address "sam".'],
  ['bcc', 'no address here', 'Check the Bcc address "no address here".'],
  // Missing commas: the parser returns one entry for the whole run, or drops an address.
  ['cc', 'pat@example.invalid sam@example.invalid', 'Check the Cc line near "pat@example.invalid". Put a comma between addresses.'],
  ['bcc', 'pat@example.invalid\nsam@example.invalid', 'Check the Bcc line near "pat@example.invalid". Put a comma between addresses.'],
  ['cc', 'pat@example.invalid sam', 'Check the Cc line near "pat@example.invalid". Put a comma between addresses.'],
  ['cc', 'Pat <pat@example.invalid> sam@example.invalid', 'Check the Cc line near "pat@example.invalid". Put a comma between addresses.'],
  ['cc', 'Pat <pat@example.invalid> <sam@example.invalid>', 'Check the Cc line near "sam@example.invalid". Put a comma between addresses.'],
  ['cc', ['pat@example.invalid'], 'Cc must be text.'],
  ['cc', Array.from({ length: 51 }, (_, n) => `p${n}@example.invalid`).join(','), 'Cc can hold up to 50 addresses.'],
])('a bad %s sends nothing to anyone', async (field, line, error) => {
  expect(await send('admin', { ...payload, [field]: line })).toEqual({ status: 400, body: { status: 'failed', error } });
  expect(gmail.sendMessage).not.toHaveBeenCalled();
});

describe('a forward', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const original = { id, gmail_id: 'g1', from_name: 'Pat', from_address: 'pat@example.invalid', to_address: 'us@example.invalid', bcc_address: 'hidden@example.invalid',
    subject: 'Plan <draft>', received_at: '2026-12-22T15:00:00Z', body_html: '<!DOCTYPE html><html><head><title>T</title></head><body class="x"><p>Original</p></body></html>' };
  const file = (size = 3, load = async () => Buffer.from('pdf')) => ({ filename: 'plan.pdf', contentType: 'application/pdf', size, load });
  const forward = () => send('admin', { to: payload.to, subject: 'Fwd: Plan', body: 'See below', forwardEmailId: id });
  beforeEach(() => {
    require('../models/db').mockImplementation(() => ({ where: () => ({ first: async () => original }) }));
    gmail.listMessageFiles = jest.fn(async () => [file()]);
    gmail.sendMessage.mockResolvedValue({ id: 'fixture-message' });
  });

  test('carries the original and its files, never who was on its Bcc', async () => {
    expect((await forward()).status).toBe(200);
    const [, , , , , options] = gmail.sendMessage.mock.calls[0];
    expect(options.forward.attachments).toEqual([{ filename: 'plan.pdf', contentType: 'application/pdf', content: Buffer.from('pdf') }]);
    expect(options.forward.html).toContain('From: Pat &lt;pat@example.invalid&gt;<br>Date: Tuesday, December 22, 2026 at 10:00 AM<br>Subject: Plan &lt;draft&gt;<br>To: us@example.invalid<br><br><p>Original</p></div>');
    expect(options.forward.html).not.toContain('hidden@');
  });

  test('needs no message of its own', async () => {
    expect((await send('admin', { to: payload.to, subject: 'Fwd: Plan', body: '', forwardEmailId: id })).status).toBe(200);
    expect((await send('admin', { to: payload.to, subject: 'Plan', body: '' })).status).toBe(400);
  });

  test.each([
    ['is gone', () => require('../models/db').mockImplementation(() => ({ where: () => ({ first: async () => undefined }) })), 'no longer here'],
    ['cannot be opened in Gmail', () => gmail.listMessageFiles.mockRejectedValue(new Error('down')), 'could not open the email'],
    ['has a file Gmail will not hand over', () => gmail.listMessageFiles.mockResolvedValue([file(3, async () => { throw new Error('down'); })]), 'could not open an attachment'],
    ['is over the size limit', () => gmail.listMessageFiles.mockResolvedValue([file(10e6), file(10e6)]), 'too large'],
  ])('sends nothing, and says why, when the original %s', async (_, arrange, reason) => {
    arrange();
    const res = await forward();
    expect(res).toEqual({ status: 502, body: { status: 'failed', error: expect.stringContaining(reason) } });
    expect(gmail.sendMessage).not.toHaveBeenCalled();
  });
});
