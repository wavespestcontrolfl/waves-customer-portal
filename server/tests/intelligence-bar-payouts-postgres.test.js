/**
 * IB send_payout through the real Banking page handler and payout code on a real Postgres; only the Stripe client is faked, and
 * it keeps Stripe's idempotency promise. One card makes one payout, even confirmed twice at once or after a lost answer.
 * Self-skips without DATABASE_URL. No real money or account.
 */
const postgres = process.env.DATABASE_URL ? describe : describe.skip;
jest.setTimeout(60000);

const mockStripe = { balance: { retrieve: jest.fn() }, payouts: { create: jest.fn(), list: jest.fn(), retrieve: jest.fn() } };
jest.mock('stripe', () => jest.fn(() => mockStripe));

postgres('send_payout on real Postgres', () => {
  const OWNER = { isAdmin: true, fullAccess: true, technicianId: null };
  const SEND = { speed: 'standard', amount: 123.45 };
  let db; let tool; const saved = {}; const made = new Map();
  beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const [key, value] of Object.entries({ GATE_IB_PLATFORM: 'true', GATE_IB_PAYOUTS: 'true', STRIPE_SECRET_KEY: 'sk_test_synthetic' })) { saved[key] = process.env[key]; process.env[key] = value; }
    db = require('../models/db');
    tool = require('../services/intelligence-bar/payout-tools').executePayoutTool;
  });
  const clean = async () => {
    await db('stripe_payout_idempotency_attempts').where('idempotency_key', 'like', 'ibp_%').del();
    await db('stripe_payouts').where('stripe_payout_id', 'like', 'po_ibtest_%').del();
  };
  beforeEach(async () => {
    await clean();
    made.clear();
    mockStripe.balance.retrieve.mockResolvedValue({ available: [{ currency: 'usd', amount: 50000 }], pending: [], instant_available: [] });
    mockStripe.payouts.list.mockResolvedValue({ data: [], has_more: false });
    mockStripe.payouts.retrieve.mockImplementation(async (id) => [...made.values()].find((payout) => payout.id === id));
    mockStripe.payouts.create.mockReset().mockImplementation(async (params, { idempotencyKey }) => {
      if (!made.has(idempotencyKey)) made.set(idempotencyKey, { id: `po_ibtest_${made.size}_${idempotencyKey.slice(4, 12)}`, amount: params.amount, currency: 'usd', status: 'pending', method: params.method, type: 'bank_account', arrival_date: 4070908800, created: 4070822400 });
      return made.get(idempotencyKey);
    });
  });
  afterAll(async () => {
    await clean();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.destroy();
  });
  const confirm = (card) => tool('send_payout', { ...SEND, confirmed: true, _verified_payout_version: card._version }, OWNER);

  test('the card asks Stripe for nothing; Confirm makes one payout for its amount and records it', async () => {
    const card = await tool('send_payout', SEND, OWNER);
    expect(mockStripe.payouts.create).not.toHaveBeenCalled();
    expect(await confirm(card)).toMatchObject({ success: true, amount: '$123.45' });
    expect(mockStripe.payouts.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 12345, method: 'standard' }), { idempotencyKey: card._version.key });
    expect(await db('stripe_payout_idempotency_attempts').where({ idempotency_key: card._version.key }).first()).toMatchObject({ status: 'succeeded', method: 'standard' });
    // The recorded payout ends the card, even though the faked balance never moved.
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
    expect(made.size).toBe(1);
  });

  test('the same card confirmed twice at once is one payout', async () => {
    const card = await tool('send_payout', SEND, OWNER);
    await Promise.all([confirm(card), confirm(card)]);
    expect(made.size).toBe(1);
  });

  test('a lost answer reads as unknown, and the same payout is not offered again', async () => {
    const card = await tool('send_payout', SEND, OWNER);
    mockStripe.payouts.create.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
    expect(await tool('send_payout', SEND, OWNER)).toMatchObject({ code: 'payout_unresolved' });
  });

  test('a payout Stripe refused reads as not sent, and the same payout can be asked for again', async () => {
    const card = await tool('send_payout', SEND, OWNER);
    mockStripe.payouts.create.mockRejectedValueOnce(Object.assign(new Error('No bank account'), { statusCode: 400 }));
    expect(await confirm(card)).toMatchObject({ failed: true, code: 'payout_refused', error: expect.stringMatching(/No money was sent: No bank account/) });
    const again = await tool('send_payout', SEND, OWNER);
    // A new key: Stripe replays its first answer to the old one.
    expect(again._version.key).not.toBe(card._version.key);
    expect(await confirm(again)).toMatchObject({ success: true });
    expect(made.size).toBe(1);
  });

  test('a rate limit proves nothing, so the same payout stays blocked', async () => {
    const card = await tool('send_payout', SEND, OWNER);
    mockStripe.payouts.create.mockRejectedValueOnce(Object.assign(new Error('Too many requests'), { statusCode: 429 }));
    expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
    expect(await tool('send_payout', SEND, OWNER)).toMatchObject({ code: 'payout_unresolved' });
  });

  test('a balance that dropped before the send is refused with nothing sent', async () => {
    const card = await tool('send_payout', SEND, OWNER);
    const full = await mockStripe.balance.retrieve();
    mockStripe.balance.retrieve.mockReset().mockResolvedValueOnce(full).mockResolvedValue({ available: [{ currency: 'usd', amount: 1 }] });
    expect(await confirm(card)).toMatchObject({ failed: true, code: 'payout_refused', error: expect.stringMatching(/exceeds available/) });
    expect(made.size).toBe(0);
  });
});
