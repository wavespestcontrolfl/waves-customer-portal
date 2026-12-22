// Real Google SDK with an in-memory transporter. No OAuth or message request
// reaches the network; transport failures still traverse the real SDK paths.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const db = require('../models/db');
const { google } = require('googleapis');
const gmail = require('../services/email/gmail-client');
const OAuth2 = google.auth.OAuth2;
let requests, providerFailure, expired, acceptedData;

beforeEach(() => {
  requests = []; expired = false; acceptedData = undefined;
  db.mockImplementation(() => ({ first: async () => ({ refresh_token: 'synthetic-refresh', access_token: 'synthetic-access',
    token_expires_at: new Date(Date.now() + (expired ? -3600000 : 3600000)) }) }));
  jest.spyOn(google.auth, 'OAuth2').mockImplementation((...args) => {
    const client = new OAuth2(...args);
    client.transporter = { request: async config => {
      requests.push(config);
      if (acceptedData !== undefined) return { data: acceptedData, status: 200, config };
      const error = Object.assign(new Error('Synthetic provider rejection'), providerFailure, { config });
      if (providerFailure.status) error.response = { status: providerFailure.status, config };
      throw error;
    } };
    return client;
  });
});
afterEach(() => jest.restoreAllMocks());

test('a valid accepted response retains its provider identifier', async () => {
  acceptedData = { id: 'synthetic-message', threadId: 'synthetic-thread' };
  await expect(gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture')).resolves.toEqual(acceptedData);
  expect(requests).toHaveLength(1);
});

test('Cc and Bcc go out as headers, and only when given', async () => {
  acceptedData = { id: 'synthetic-message' };
  const headers = () => {
    const { data } = requests.at(-1), raw = (typeof data === 'string' ? JSON.parse(data) : data).raw;
    return Buffer.from(raw, 'base64url').toString().split('\r\n\r\n')[0].split('\r\n');
  };
  await gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture', null, null, { cc: 'a@example.test, b@example.test\r\nX-Evil: 1', bcc: 'c@example.test' });
  expect(headers()).toEqual(expect.arrayContaining(['To: fixture@example.test', 'Cc: a@example.test, b@example.test X-Evil: 1', 'Bcc: c@example.test']));
  await gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture');
  expect(headers().filter((line) => /^b?cc:|^x-evil/i.test(line))).toEqual([]);
});

test('a forward uploads the original with its files, and Bcc still reaches Gmail', async () => {
  acceptedData = { id: 'synthetic-message' };
  const forward = { html: '<div>Original</div>', attachments: [{ filename: 'pl\u00e1n.pdf', contentType: 'application/pdf', content: Buffer.from('pdf bytes') },
    { contentType: 'application/pdf', content: Buffer.from('unnamed bytes') },
    { filename: 'logo.png', contentType: 'image/png', cid: 'logo@fixture', contentDisposition: 'inline', content: Buffer.from('png bytes') }] };
  await gmail.sendMessage('fixture@example.test', 'Fwd: Synthetic', '<p>See below</p>', null, null, { cc: 'a@example.test', bcc: 'c@example.test', forward });
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toContain('/upload/gmail/v1/users/me/messages/send');
  const chunks = [];
  for await (const chunk of requests[0].data) chunks.push(Buffer.from(chunk));
  const sent = Buffer.concat(chunks).toString();
  for (const piece of ['To: fixture@example.test', 'Cc: a@example.test', 'Bcc: c@example.test', '<p>See below</p><div>Original</div>',
    Buffer.from('pdf bytes').toString('base64'), 'filename=attachment-2.pdf', Buffer.from('unnamed bytes').toString('base64'), '<logo@fixture>', Buffer.from('png bytes').toString('base64')]) expect(sent).toContain(piece);
});

test('a reply with files stays in its conversation', async () => {
  acceptedData = { id: 'synthetic-message' };
  await gmail.sendMessage('fixture@example.test', 'Re: Synthetic', '<p>Here it is</p>', 'thread-1', '<source@fixture>', { attachments: [{ filename: 'plan.pdf', contentType: 'application/pdf', content: Buffer.from('pdf bytes') }] });
  const chunks = [];
  for await (const chunk of requests[0].data) chunks.push(Buffer.from(chunk));
  const sent = Buffer.concat(chunks).toString();
  for (const piece of ['{"threadId":"thread-1"}', 'In-Reply-To: <source@fixture>', 'References: <source@fixture>', '<p>Here it is</p>', 'filename=plan.pdf', Buffer.from('pdf bytes').toString('base64')]) expect(sent).toContain(piece);
});

test('an unanswered forward stays uncertain, like any other send', async () => {
  providerFailure = { code: 'ETIMEDOUT' };
  await expect(gmail.sendMessage('fixture@example.test', 'Fwd', 'Fixture', null, null, { forward: { html: '', attachments: [] } }))
    .rejects.toMatchObject({ providerOutcome: { outcomeUnknown: true } });
});

test('a message lists attachments and inline pictures, and keeps an attached email whole', async () => {
  const inline = { mimeType: 'image/png', filename: '', headers: [{ name: 'Content-ID', value: '<logo@fixture>' }, { name: 'Content-Disposition', value: 'inline' }], body: { data: Buffer.from('png').toString('base64url'), size: 3 } };
  const eml = { mimeType: 'message/rfc822', filename: 'old.eml', body: { attachmentId: 'a1', size: 9 }, parts: [{ mimeType: 'application/pdf', filename: 'inner.pdf', body: { attachmentId: 'a2', size: 5 } }] };
  const unnamed = { mimeType: 'application/pdf', filename: '', headers: [{ name: 'Content-Disposition', value: 'attachment' }], body: { attachmentId: 'a3', size: 7 } };
  const invite = { mimeType: 'text/plain', filename: '', headers: [{ name: 'Content-Disposition', value: 'attachment' }], body: { attachmentId: 'a4', size: 4 } };
  // Gmail keeps a very long body apart, and the synced row then has no text.
  const longText = { mimeType: 'text/html', filename: '', headers: [], body: { attachmentId: 'a5', size: 6 } };
  acceptedData = { id: 'm', payload: { mimeType: 'multipart/mixed', parts: [{ mimeType: 'multipart/related', parts: [{ mimeType: 'text/html', filename: '', body: { data: 'eA', size: 1 } }, inline] }, eml, unnamed, invite, longText] } };
  const files = await gmail.listMessageFiles('m');
  expect(files.map(({ load, ...file }) => file)).toEqual([
    { contentType: 'image/png', size: 3, cid: 'logo@fixture', contentDisposition: 'inline' },
    { filename: 'old.eml', contentType: 'message/rfc822', size: 9 },
    { contentType: 'application/pdf', size: 7 }, { contentType: 'text/plain', size: 4 }, { contentType: 'text/html', size: 6 }]);
  expect((await files[0].load()).toString()).toBe('png');
});

test.each([{}, null])('an accepted response without an id stays uncertain for every caller: %j', async data => {
  acceptedData = data;
  await expect(gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture'))
    .rejects.toMatchObject({ providerOutcome: { outcomeUnknown: true } });
  expect(requests).toHaveLength(1);
});

test.each([
  ['response timeout', { code: 'ETIMEDOUT' }],
  ['connection reset', { code: 'ECONNRESET' }],
  ['HTTP 408', { status: 408 }],
  ['HTTP 503', { status: 503 }],
  ['unreadable accepted response', { status: 200 }],
])('%s after message submission remains uncertain without transport retry', async (_label, failure) => {
  providerFailure = failure;
  await expect(gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture'))
    .rejects.toMatchObject({ providerOutcome: { outcomeUnknown: true } });
  expect(requests).toHaveLength(1);
  expect(String(requests[0].url)).toContain('/messages/send');
  expect(requests[0].retry).toBe(false);
});

test.each([400, 401, 403, 429])('definitive HTTP %i is a failed send', async status => {
  providerFailure = { status };
  const error = await gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture').catch(err => err);
  expect(error).toBeInstanceOf(Error);
  expect(error.providerOutcome).toBeUndefined();
});

test.each(['ENOTFOUND', 'ECONNREFUSED', 'CERT_HAS_EXPIRED'])('%s establishes no submission', async code => {
  providerFailure = { code };
  const error = await gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture').catch(err => err);
  expect(error).toBeInstanceOf(Error);
  expect(error.providerOutcome).toBeUndefined();
});

test.each([{ code: 'ETIMEDOUT' }, { status: 503 }])('OAuth failure before submission stays failed: %j', async failure => {
  expired = true; providerFailure = failure;
  const error = await gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture').catch(err => err);
  expect(error).toBeInstanceOf(Error);
  expect(error.providerOutcome).toBeUndefined();
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every(request => String(request.url).includes('/token'))).toBe(true);
});

test('an aborted request (timeoutMs) after submission stays uncertain and carries the deadline', async () => {
  providerFailure = { name: 'TimeoutError' };
  await expect(gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture', null, null, { timeoutMs: 60000 }))
    .rejects.toMatchObject({ providerOutcome: { outcomeUnknown: true } });
  expect(requests).toHaveLength(1);
  expect(requests[0].timeout).toBe(60000);
});

test('a beforeSend hook that refuses stops the send before any message request', async () => {
  acceptedData = { id: 'never' };
  const hook = jest.fn(async () => { throw Object.assign(new Error('claim no longer held'), { code: 'claim_lost' }); });
  const err = await gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture', null, null, { beforeSend: hook }).catch((e) => e);
  expect(err).toMatchObject({ code: 'claim_lost' });
  expect(err.providerOutcome).toBeUndefined();
  expect(hook).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(0);
});

test('beforeSend runs after the token refresh and before the message request', async () => {
  expired = true;
  acceptedData = { id: 'fixture-sent', access_token: 'synthetic-new', expires_in: 3600 };
  let seenAtHook;
  await gmail.sendMessage('fixture@example.test', 'Synthetic', 'Fixture', null, null, { beforeSend: async () => { seenAtHook = requests.map((r) => String(r.url)); } });
  expect(seenAtHook).toHaveLength(1);
  expect(seenAtHook[0]).toMatch(/token/);
  expect(String(requests.at(-1).url)).toMatch(/messages\/send/);
});
