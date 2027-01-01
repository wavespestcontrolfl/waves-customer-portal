// The Mercury client for payroll: the one door to the network, what it asks for, how it reads answers, and what it
// can never do (a direct send, a token or body in an error). A fake fetch stands in for Mercury. Synthetic ids only.
const fs = require('fs');
const path = require('path');
const { createClient, createSendClient, readConfig, MercuryError } = require('../services/mercury-client');

const TOKEN = 'secret-token-for-tests-0001';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const RECIPIENT = '22222222-2222-4222-8222-222222222222';
const env = { MERCURY_API_TOKEN: TOKEN, MERCURY_ACCOUNT_ID: ACCOUNT };

const answer = (status, body) => ({ status, json: async () => { if (body === undefined) throw new Error('no body'); return body; } });
const fakeFetch = (...answers) => {
  const calls = [];
  const fn = jest.fn(async (url, options) => {
    calls.push({ url: String(url), options });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return next;
  });
  fn.calls = calls;
  return fn;
};

describe('config', () => {
  test('needs the token and the account; no default can send', () => {
    expect(readConfig({})).toBeNull();
    expect(readConfig({ MERCURY_API_TOKEN: TOKEN })).toBeNull();
    expect(readConfig({ MERCURY_ACCOUNT_ID: ACCOUNT })).toBeNull();
    expect(readConfig(env)).toMatchObject({ base: 'https://api.mercury.com/api/v1', accountId: ACCOUNT });
  });

  test('the sandbox base works; any other host or plain http is refused so the token goes only to Mercury', () => {
    expect(readConfig({ ...env, MERCURY_API_BASE: 'https://api-sandbox.mercury.com/api/v1/' }).base).toBe('https://api-sandbox.mercury.com/api/v1');
    expect(readConfig({ ...env, MERCURY_API_BASE: 'https://evil.example.com/api/v1' })).toBeNull();
    expect(readConfig({ ...env, MERCURY_API_BASE: 'https://mercury.com.evil.example/api/v1' })).toBeNull();
    expect(readConfig({ ...env, MERCURY_API_BASE: 'http://api.mercury.com/api/v1' })).toBeNull();
  });

  test('an unconfigured client makes no call', async () => {
    const fetchImpl = fakeFetch(answer(200, {}));
    const client = createClient({ fetchImpl, env: {} });
    expect(client.configured).toBe(false);
    await expect(client.getBalance()).rejects.toMatchObject({ kind: 'not_configured' });
    await expect(client.requestSendMoney({ recipientId: RECIPIENT, amountCents: 100, idempotencyKey: 'k', note: 'n', externalMemo: 'm' })).rejects.toMatchObject({ kind: 'not_configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('requestSendMoney', () => {
  const body = { requestId: 'req-1', status: 'pendingApproval', amount: 812.4, recipientId: RECIPIENT, accountId: ACCOUNT, createdAt: '2026-11-02T14:00:00Z' };

  test('posts an ACH approval request with the key, note and memo, and returns the request id and status', async () => {
    const fetchImpl = fakeFetch(answer(200, body));
    const client = createClient({ fetchImpl, env });
    const out = await client.requestSendMoney({ recipientId: RECIPIENT, amountCents: 81240, idempotencyKey: 'idem-1', note: 'waves-pay:abc', externalMemo: 'Waves pay' });
    expect(out).toMatchObject({ requestId: 'req-1', status: 'pendingApproval', amountCents: 81240 });
    const [call] = fetchImpl.calls;
    expect(call.url).toBe(`https://api.mercury.com/api/v1/account/${ACCOUNT}/request-send-money`);
    expect(call.options.method).toBe('POST');
    expect(call.options.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(call.options.body)).toEqual({
      recipientId: RECIPIENT, amount: 812.4, paymentMethod: 'ach', idempotencyKey: 'idem-1', note: 'waves-pay:abc', externalMemo: 'Waves pay',
    });
  });

  test('a 2xx without a request id is unknown: it may have been taken', async () => {
    const client = createClient({ fetchImpl: fakeFetch(answer(200, { status: 'pendingApproval' })), env });
    await expect(client.requestSendMoney({ recipientId: RECIPIENT, amountCents: 100, idempotencyKey: 'k', note: 'n', externalMemo: 'm' })).rejects.toMatchObject({ kind: 'unknown' });
  });

  test.each([
    [400, { errors: { errorCode: 'InvalidRecipient', message: 'bad 123456789' } }, 'rejected', 'InvalidRecipient'],
    [422, {}, 'rejected', null],
    [429, {}, 'rejected', null],
    [401, { errors: { message: 'nope' } }, 'auth', null],
    [403, {}, 'auth', null],
    [404, {}, 'not_found', null],
    [408, {}, 'unknown', null],
    [500, { anything: 'x' }, 'unknown', null],
    [503, undefined, 'unknown', null],
  ])('HTTP %i is %s', async (status, body, kind, code) => {
    const client = createClient({ fetchImpl: fakeFetch(answer(status, body)), env });
    const error = await client.requestSendMoney({ recipientId: RECIPIENT, amountCents: 100, idempotencyKey: 'k', note: 'n', externalMemo: 'm' }).catch((e) => e);
    expect(error).toBeInstanceOf(MercuryError);
    expect(error).toMatchObject({ kind, code });
    // Nothing from the answer, the token or the account is in the error.
    expect(error.message + JSON.stringify(error)).not.toMatch(/123456789|nope|secret-token|11111111/);
  });

  test('a network error or a timeout is unknown', async () => {
    const client = createClient({ fetchImpl: fakeFetch(new Error('socket hang up')), env });
    await expect(client.requestSendMoney({ recipientId: RECIPIENT, amountCents: 100, idempotencyKey: 'k', note: 'n', externalMemo: 'm' })).rejects.toMatchObject({ kind: 'unknown' });
    const slow = createClient({ fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); }), env, timeoutMs: 5 });
    await expect(slow.requestSendMoney({ recipientId: RECIPIENT, amountCents: 100, idempotencyKey: 'k', note: 'n', externalMemo: 'm' })).rejects.toMatchObject({ kind: 'unknown' });
  });

  test('a body that never arrives times out as unknown: the timer runs until the body is read', async () => {
    const stalled = { status: 200, json: (/* never settles */) => new Promise(() => {}) };
    const fetchImpl = jest.fn(async (_url, { signal }) => ({
      status: 200,
      json: () => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); }),
    }));
    expect(stalled.status).toBe(200);
    const client = createClient({ fetchImpl, env, timeoutMs: 10 });
    await expect(client.requestSendMoney({ recipientId: RECIPIENT, amountCents: 100, idempotencyKey: 'k', note: 'n', externalMemo: 'm' })).rejects.toMatchObject({ kind: 'unknown' });
    await expect(client.getBalance()).rejects.toMatchObject({ kind: 'unknown' });
  });

  test('an error code with odd characters is dropped', async () => {
    const client = createClient({ fetchImpl: fakeFetch(answer(400, { errors: { errorCode: 'has spaces and 1234567890 account' } })), env });
    const error = await client.requestSendMoney({ recipientId: RECIPIENT, amountCents: 100, idempotencyKey: 'k', note: 'n', externalMemo: 'm' }).catch((e) => e);
    expect(error.code).toBeNull();
  });
});

describe('reads', () => {
  test('getRequest, listRequests (page cursor), listTransactions (request id filter), getBalance', async () => {
    const fetchImpl = fakeFetch(
      answer(200, { requestId: 'r1', status: 'approved', amount: 10.5, recipientId: RECIPIENT, createdAt: 'c', memo: 'waves-pay:x' }),
      answer(200, { requests: [{ requestId: 'r1', status: 'approved', amount: 1 }], page: { nextPage: 'r1' } }),
      answer(200, { requests: [{ requestId: 'r2', status: 'rejected', amount: 2 }], page: {} }),
      answer(200, { total: 1, transactions: [{ id: 't1', status: 'sent', amount: -812.4, counterpartyId: RECIPIENT, requestId: 'r1', postedAt: '2026-11-04T10:00:00Z', relatedTransactions: [{ relationKind: 'OriginalTransactionToReturn' }] }] }),
      answer(200, { availableBalance: 5000.25, currentBalance: 6000 }),
    );
    const client = createClient({ fetchImpl, env });
    expect(await client.getRequest('r1')).toMatchObject({ requestId: 'r1', status: 'approved', amountCents: 1050, memo: 'waves-pay:x' });
    expect((await client.listRequests()).map((r) => r.requestId)).toEqual(['r1', 'r2']);
    const [tx] = await client.listTransactions({ requestId: 'r1' });
    expect(tx).toMatchObject({ id: 't1', status: 'sent', amountCents: 81240, requestId: 'r1', hasReturn: true });
    expect(await client.getBalance()).toEqual({ availableCents: 500025 });
    expect(fetchImpl.calls.every((c) => c.options.method === 'GET')).toBe(true);
    expect(fetchImpl.calls[2].url).toContain('start_after=r1');
    expect(fetchImpl.calls[3].url).toContain(`/account/${ACCOUNT}/transactions`);
    expect(fetchImpl.calls[3].url).toContain('requestId=r1');
  });

  test('a list that cannot be read in full is an error, never a short list', async () => {
    const page = (id) => answer(200, { requests: [{ requestId: id, status: 'approved', amount: 1 }], page: { nextPage: id } });
    const endless = createClient({ fetchImpl: fakeFetch(page('a'), page('b'), page('c'), page('d'), page('e')), env });
    await expect(endless.listRequests()).rejects.toMatchObject({ kind: 'unknown', code: 'incomplete' });
    await expect(createClient({ fetchImpl: fakeFetch(answer(200, { page: {} })), env }).listRequests()).rejects.toMatchObject({ kind: 'unknown' });
    await expect(createClient({ fetchImpl: fakeFetch(answer(200, { total: 1 })), env }).listTransactions()).rejects.toMatchObject({ kind: 'unknown' });
    // A second page of transactions is fetched by offset until the total is reached.
    const tx = (id) => ({ id, status: 'sent', amount: -1 });
    const fetchImpl = fakeFetch(answer(200, { total: 3, transactions: [tx('1'), tx('2')] }), answer(200, { total: 3, transactions: [tx('3')] }));
    expect((await createClient({ fetchImpl, env }).listTransactions({ start: '2026-09-01' })).map((t) => t.id)).toEqual(['1', '2', '3']);
    expect(fetchImpl.calls[1].url).toContain('offset=2');
    expect(fetchImpl.calls[0].url).toContain('start=2026-09-01');
    // An empty page before the advertised total is incomplete too.
    const short = fakeFetch(answer(200, { total: 2, transactions: [tx('1')] }), answer(200, { total: 2, transactions: [] }));
    await expect(createClient({ fetchImpl: short, env }).listTransactions()).rejects.toMatchObject({ code: 'incomplete' });
    // A total that is never reached is incomplete.
    const never = fakeFetch(answer(200, { total: 99999, transactions: [tx('1')] }));
    await expect(createClient({ fetchImpl: never, env }).listTransactions()).rejects.toMatchObject({ code: 'incomplete' });
  });

  test('getRecipient returns the name and status only, never numbers', async () => {
    const fetchImpl = fakeFetch(answer(200, {
      id: RECIPIENT, name: 'Sample Employee', status: 'active',
      electronicRoutingInfo: { accountNumber: '000123456789', routingNumber: '021000021' },
    }));
    const out = await createClient({ fetchImpl, env }).getRecipient(RECIPIENT);
    expect(out).toEqual({ name: 'Sample Employee', status: 'active' });
    expect(JSON.stringify(out)).not.toMatch(/0001234|021000021/);
  });
});

describe('recipientFingerprint', () => {
  const recipient = (patch = {}) => ({
    id: RECIPIENT, name: 'Sample Employee', status: 'active',
    electronicRoutingInfo: { accountNumber: '000123456789', routingNumber: '021000021', electronicAccountType: 'personalChecking', ...patch },
  });
  const read = (body, stored) => createClient({ fetchImpl: fakeFetch(answer(200, body)), env }).recipientFingerprint(RECIPIENT, stored);

  test('the same bank details match the stored hash; any change does not; no number is in the answer', async () => {
    const first = await read(recipient());
    expect(JSON.stringify(first)).not.toMatch(/123456789|021000021/);
    expect((await read(recipient(), first.fingerprint)).fingerprint).toBe(first.fingerprint);
    expect((await read(recipient({ accountNumber: '000123456780' }), first.fingerprint)).fingerprint).not.toBe(first.fingerprint);
    expect((await read(recipient({ routingNumber: '011000015' }), first.fingerprint)).fingerprint).not.toBe(first.fingerprint);
    expect((await read({ ...recipient(), name: 'Another Person' }, first.fingerprint)).fingerprint).not.toBe(first.fingerprint);
    // A fresh salt each time: two people with the same bank do not share a hash.
    expect((await read(recipient())).fingerprint).not.toBe(first.fingerprint);
  });

  test('a recipient with no bank details is an error, never a match', async () => {
    await expect(read({ id: RECIPIENT, name: 'Sample Employee', status: 'active' })).rejects.toMatchObject({ code: 'no_bank_details' });
  });
});

describe('direct send (automatic paychecks)', () => {
  const SEND_TOKEN = 'send-token-for-tests-0002';
  const sendEnv = { ...env, MERCURY_SEND_TOKEN: SEND_TOKEN };
  const body = { recipientId: RECIPIENT, amountCents: 81240, idempotencyKey: 'idem-1', note: 'waves-pay:abc', externalMemo: 'Waves pay' };
  const sent = { id: 'tx-1', amount: -812.4, status: 'pending', estimatedDeliveryDate: '2026-09-25T00:00:00Z' };

  test('uses the send key only, never the read key, and posts one ACH payment', async () => {
    const fetchImpl = fakeFetch(answer(200, sent));
    await expect(createSendClient({ fetchImpl, env: sendEnv }).sendPayment(body)).resolves.toEqual({ transactionId: 'tx-1', arrivesOn: '2026-09-25' });
    const [call] = fetchImpl.calls;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(call.url).toBe(`https://api.mercury.com/api/v1/account/${ACCOUNT}/transactions`);
    expect(call.options.headers.Authorization).toBe(`Bearer ${SEND_TOKEN}`);
    expect(JSON.parse(call.options.body)).toEqual({
      recipientId: RECIPIENT, amount: 812.4, paymentMethod: 'ach', idempotencyKey: 'idem-1', note: 'waves-pay:abc', externalMemo: 'Waves pay',
    });
  });

  test('with no send key nothing is sent, even with the read key set; and the read client keeps its own key', async () => {
    const fetchImpl = fakeFetch(answer(200, { availableBalance: 5 }));
    const client = createSendClient({ fetchImpl, env });
    expect(client.configured).toBe(false);
    await expect(client.sendPayment(body)).rejects.toMatchObject({ kind: 'not_configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
    await createClient({ fetchImpl, env: sendEnv }).getBalance();
    expect(fetchImpl.calls[0].options.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  test('a used key (409), a lost answer, and an answer for another amount are unknown, never a refusal', async () => {
    for (const reply of [answer(409, sent), answer(502, {}), new Error('socket'), answer(200, { ...sent, amount: -1 }), answer(200, { amount: -812.4 })]) {
      await expect(createSendClient({ fetchImpl: fakeFetch(reply), env: sendEnv }).sendPayment(body)).rejects.toMatchObject({ kind: 'unknown' });
    }
    await expect(createSendClient({ fetchImpl: fakeFetch(answer(400, {})), env: sendEnv }).sendPayment(body)).rejects.toMatchObject({ kind: 'rejected' });
  });

  test('the error never holds the send key', async () => {
    const error = await createSendClient({ fetchImpl: fakeFetch(answer(401, { message: SEND_TOKEN })), env: sendEnv }).sendPayment(body).catch((err) => err);
    expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain(SEND_TOKEN);
  });
});

describe('where direct send may exist', () => {
  const dir = path.join(__dirname, '..');
  // Code only: header comments may name the call.
  const code = (file) => fs.readFileSync(path.join(dir, file), 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');

  test('the approval client has no way to send money without approval, and its door refuses the path', () => {
    const client = createClient({ fetchImpl: fakeFetch(answer(200, {})), env });
    expect(Object.keys(client).sort()).toEqual([
      'accountId', 'configured', 'getBalance', 'getRecipient', 'getRequest', 'listRequests', 'listTransactions', 'recipientFingerprint', 'requestSendMoney',
    ]);
    expect(code('services/mercury-client.js')).toMatch(/const send = doorFor\(config, SEND_PATH,/);
  });

  test('only the direct-pay file starts a direct payment, and only one line of the client posts one', () => {
    const files = fs.readdirSync(path.join(dir, 'services')).filter((name) => /^(payroll|mercury)/.test(name)).map((name) => `services/${name}`);
    const users = (pattern) => [...files, 'routes/admin-payroll.js', 'services/scheduler.js'].filter((file) => pattern.test(code(file)));
    expect(users(/MERCURY_SEND_TOKEN/)).toEqual(['services/mercury-client.js']);
    expect(users(/createSendClient\(/).sort()).toEqual(['services/mercury-client.js', 'services/payroll-auto-pay.js']);
    expect(users(/\.sendPayment\(/)).toEqual(['services/payroll-mercury.js']);
    expect(users(/sendDirectPayment\(/).sort()).toEqual(['services/payroll-auto-pay.js', 'services/payroll-direct-pay.js']);
    expect(code('services/mercury-client.js').match(/send\('POST'/g)).toHaveLength(2);
  });
});
