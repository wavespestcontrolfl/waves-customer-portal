/**
 * IB send_payout and cancel_payout (owner ruling 2026-12-24): the Banking page's payout behind a card, owner login only, dark
 * behind GATE_IB_PAYOUTS. Stripe and the page handler are mocked here; intelligence-bar-payouts-postgres.test.js runs the
 * real handler and payout code. No real money or account.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockSend = jest.fn();
jest.mock('../routes/admin-banking', () => ({ requestPayoutFromBar: (...a) => mockSend(...a) }));
const mockBalance = jest.fn();
const mockPending = jest.fn();
const mockCancel = jest.fn();
jest.mock('../services/stripe-banking', () => ({
  getBalance: (...a) => mockBalance(...a), listPendingPayouts: (...a) => mockPending(...a), cancelPayout: (...a) => mockCancel(...a),
}));

const db = require('../models/db');
const { executePayoutTool } = require('../services/intelligence-bar/payout-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const OWNER = { isAdmin: true, fullAccess: true, technicianId: 'staff-1' };
const SCOPE = { role: 'admin', context: 'banking', fullAccess: true };
const SEND = { speed: 'standard', amount: 500 };
const PAYOUT = { id: 'po_1', amount: 250, arrival_date: '2099-01-05T00:00:00.000Z', method: 'standard', status: 'pending' };

let tries;
function fakeDb() {
  let rows = [...tries];
  const b = {
    where: (w) => { rows = rows.filter((row) => Object.entries(w).every(([k, v]) => String(row[k]) === String(v))); return b; },
    orderBy: () => { rows.sort((a, c) => new Date(c.created_at) - new Date(a.created_at)); return b; },
    first: () => Promise.resolve(rows[0]),
  };
  return b;
}
const run = (tool, input, context = OWNER) => executePayoutTool(tool, input, context);
const confirm = (tool, card, input, context = OWNER) => run(tool, { ...input, confirmed: true, _verified_payout_version: card._version }, context);
const cardText = (tool, card) => buildContract({ toolName: tool, params: {}, preview: card }).effects.map((e) => e.label).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_PAYOUTS = 'true';
  tries = [];
  db.mockImplementation(fakeDb);
  mockBalance.mockResolvedValue({ total_available: 1200.5, total_instant_available: 400, next_payout: null });
  mockPending.mockResolvedValue({ payouts: [PAYOUT] });
  mockCancel.mockResolvedValue({ status: 'canceled' });
  mockSend.mockResolvedValue({ status: 200, json: { payout_id: 'po_new', arrival_date: '2099-01-03T00:00:00.000Z' } });
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_PAYOUTS; });

test.each([['send_payout', SEND], ['cancel_payout', {}]])('%s: owner login only, only while its gate is on, never without a card', async (tool, input) => {
  const action = registry.actions.get(tool);
  expect(registry.allowed(action, SCOPE)).toBe(true);
  expect(registry.allowed(action, { ...SCOPE, fullAccess: false })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has(tool)).toBe(true);
  const card = await run(tool, input);
  expect(card.preview).toBe(true);
  expect(OwnerDirect.executesWithoutCard(tool, input, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
  expect(await run(tool, { ...input, confirmed: true })).toMatchObject({ code: 'approval_required' });
  expect(await confirm(tool, card, input, { isAdmin: true, fullAccess: false })).toMatchObject({ code: 'permission_denied' });
  process.env.GATE_IB_PAYOUTS = 'false';
  expect(registry.allowed(action, SCOPE)).toBe(false);
  expect(await confirm(tool, card, input)).toMatchObject({ code: 'gate_off' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(mockCancel).not.toHaveBeenCalled();
});

test('the older payout tools the bar cannot run are listed only while the gate is off', () => {
  const old = ['request_instant_payout', 'request_standard_payout', 'cancel_pending_payout'].map((name) => registry.actions.get(name));
  expect(old.map((action) => registry.allowed(action, SCOPE))).toEqual([false, false, false]);
  process.env.GATE_IB_PAYOUTS = 'false';
  expect(old.map((action) => registry.allowed(action, SCOPE))).toEqual([true, true, true]);
});

test('the standard card: amount, no fee, what stays, and a payout already on its way', async () => {
  mockBalance.mockResolvedValue({ total_available: 1200.5, total_instant_available: 400, next_payout: { id: 'po_0', amount: 75, arrival_date: '2099-01-02T00:00:00.000Z' } });
  const text = cardText('send_payout', await run('send_payout', SEND));
  expect(text).toMatch(/Send \$500\.00 from Stripe to the linked bank account/);
  expect(text).toMatch(/no instant fee/);
  expect(text).toMatch(/\$1200\.50 is available at this speed\. \$700\.50 stays/);
  expect(text).toMatch(/already on its way: \$75\.00, due 2099-01-02/);
});

test('the instant card: its fee and its own smaller balance', async () => {
  const text = cardText('send_payout', await run('send_payout', { speed: 'instant', full_balance: true }));
  expect(text).toMatch(/Send \$400\.00/);
  expect(text).toMatch(/fee is about \$6\.00 \(1\.5%\)/);
  expect(text).toMatch(/can’t be cancelled/);
  expect(text).not.toMatch(/already on its way/);
});

test.each([
  ['more than the balance', { speed: 'instant', amount: 400.01 }, 'over_balance'],
  ['no amount', { speed: 'standard' }, 'amount_required'],
  ['an amount and the full balance', { ...SEND, full_balance: true }, 'amount_required'],
  ['part of a cent', { speed: 'standard', amount: 10.005 }, 'invalid_amount'],
  ['no speed', { amount: 5 }, 'invalid_speed'],
])('refuses %s', async (_name, input, code) => {
  expect(await run('send_payout', input)).toMatchObject({ code });
});

test('refuses the full balance when nothing is available, and any card when Stripe does not answer', async () => {
  mockBalance.mockResolvedValue({ total_available: 0, total_instant_available: 0, next_payout: null });
  expect(await run('send_payout', { speed: 'standard', full_balance: true })).toMatchObject({ code: 'nothing_available' });
  mockBalance.mockRejectedValue(new Error('stripe'));
  expect((await run('send_payout', SEND)).preview).toBeUndefined();
});

test('an earlier try at the same payout that was never confirmed stops a second one; an old or different one does not', async () => {
  const open = { id: 't1', idempotency_key: 'k', method: 'standard', amount_cents: 50000, status: 'attempted', created_at: new Date() };
  tries = [open];
  expect(await run('send_payout', SEND)).toMatchObject({ code: 'payout_unresolved' });
  tries = [{ ...open, amount_cents: 1 }, { ...open, method: 'instant' }, { ...open, status: 'succeeded' }, { ...open, status: 'refused' }, { ...open, created_at: '2020-01-01T00:00:00Z' }];
  expect(await run('send_payout', SEND)).toMatchObject({ preview: true });
});

test('confirm runs the page’s payout once, for the card’s amount and key, as the owner', async () => {
  const card = await run('send_payout', SEND);
  expect(await confirm('send_payout', card, SEND)).toMatchObject({ success: true, payout_id: 'po_new', note: expect.stringMatching(/\$500\.00 .* due 2099-01-03/) });
  expect(mockSend.mock.calls).toEqual([[{ method: 'standard', amount: '500.00', idempotencyKey: card._version.key, actor: 'staff-1' }]]);
  expect(card._version.key).toMatch(/^[a-zA-Z0-9._:-]{8,120}$/);
});

test('the key is the same for the same payout and moves on once a try is recorded', async () => {
  const key = async (input) => (await run('send_payout', input))._version.key;
  const first = await key(SEND);
  expect(await key(SEND)).toBe(first);
  expect(await key({ ...SEND, amount: 501 })).not.toBe(first);
  tries = [{ id: 't1', method: 'standard', amount_cents: 50000, status: 'succeeded', created_at: new Date() }];
  expect(await key(SEND)).not.toBe(first);
});

test.each([
  ['the balance', () => mockBalance.mockResolvedValue({ total_available: 900, total_instant_available: 400, next_payout: null })],
  ['the payout on its way', () => mockBalance.mockResolvedValue({ total_available: 1200.5, total_instant_available: 400, next_payout: { id: 'po_9', amount: 1 } })],
  ['the recorded payouts', () => { tries = [{ id: 't9', method: 'standard', amount_cents: 1, status: 'succeeded', created_at: new Date() }]; }],
])('refuses when %s changed after the card', async (_name, change) => {
  const card = await run('send_payout', SEND);
  change();
  expect(await confirm('send_payout', card, SEND)).toMatchObject({ code: 'preview_changed', preview_changed: true });
  expect(mockSend).not.toHaveBeenCalled();
});

test.each([
  ['refused before Stripe was asked', { status: 400 }, null, { failed: true, code: 'payout_refused' }],
  ['refused by Stripe', { status: 402 }, 'refused', { failed: true, code: 'payout_refused' }],
  ['a server error after Stripe was asked', { status: 500 }, 'attempted', { outcome_unknown: true }],
  ['a rate limit after Stripe was asked', { status: 429 }, 'attempted', { outcome_unknown: true }],
  ['made, then an error saving it here', { status: 500 }, 'succeeded', { success: true, payout_id: 'po_made' }],
])('a payout %s is reported as what it is', async (_name, answer, recorded, outcome) => {
  const card = await run('send_payout', SEND);
  mockSend.mockImplementation(async () => {
    if (recorded) tries = [{ id: 't1', idempotency_key: card._version.key, status: recorded, stripe_payout_id: 'po_made', created_at: new Date() }];
    return { ...answer, json: { error: 'reason' } };
  });
  const result = await confirm('send_payout', card, SEND);
  expect(result).toMatchObject(outcome);
  expect([result.success, result.failed, result.outcome_unknown].filter(Boolean)).toHaveLength(1);
});

test('cancel: one pending payout is used, several are listed, none is refused', async () => {
  const card = await run('cancel_payout', {});
  expect(cardText('cancel_payout', card)).toMatch(/Cancel the \$250\.00 payout due 2099-01-05/);
  expect(await confirm('cancel_payout', card, {})).toMatchObject({ success: true, payout_id: 'po_1' });
  expect(mockCancel).toHaveBeenCalledWith('po_1', { idempotencyKey: 'ibc_po_1', requestedBy: 'staff-1' });
  mockPending.mockResolvedValue({ payouts: [PAYOUT, { ...PAYOUT, id: 'po_2' }] });
  expect(await confirm('cancel_payout', card, {})).toMatchObject({ code: 'payout_choice_required' });
  expect(await run('cancel_payout', { payout_id: 'po_2' })).toMatchObject({ preview: true, payout_id: 'po_2' });
  expect(await run('cancel_payout', { payout_id: 'po_gone' })).toMatchObject({ code: 'nothing_to_cancel' });
  expect(mockCancel).toHaveBeenCalledTimes(1);
});

test('cancel: a refusal reads as not cancelled, no answer as unknown', async () => {
  const card = await run('cancel_payout', {});
  mockCancel.mockRejectedValueOnce(Object.assign(new Error('already in transit'), { status: 409 }));
  expect(await confirm('cancel_payout', card, {})).toMatchObject({ failed: true, error: expect.stringMatching(/not cancelled: already in transit/) });
  mockCancel.mockRejectedValueOnce(new Error('socket'));
  expect(await confirm('cancel_payout', card, {})).toMatchObject({ outcome_unknown: true });
});
