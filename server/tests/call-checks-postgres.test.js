// The Check filter in Calls, on the real schema: which calls still have a check for the office.
const { randomUUID } = require('crypto');
const db = require('../models/db');
const { whereCallChecks, withChecks } = require('../services/call-checks');

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('calls with an open check', () => {
  let trx;
  beforeEach(async () => { trx = await db.transaction(); });
  afterEach(() => trx.rollback());
  afterAll(() => db.destroy());

  async function call(cards, promise = null) {
    const id = randomUUID();
    await trx('call_log').insert({ id, direction: 'inbound', twilio_call_sid: `CA${id.replace(/-/g, '')}`, from_phone: '+19415550101' });
    for (const card of cards) {
      await trx('triage_items').insert({ call_log_id: id, severity: 'advisory', category: 'other', status: 'open', payload: '{}', ...card });
    }
    if (promise) await trx('call_commitments').insert({ call_log_id: id, party: 'waves', kind: 'send_estimate', status: 'open', commitment_key: id, description: 'Send the quote', ...promise });
    return id;
  }
  const listed = async (ids, query = { checks: '1' }) => (await trx('call_log as cl').whereIn('cl.id', ids).modify(whereCallChecks, query).select('cl.id')).map((r) => r.id);

  test('lists a call with an open or claimed check, and not one that is settled', async () => {
    const open = await call([{ reason_code: 'name_review' }]);
    const claimed = await call([{ reason_code: 'address_review', status: 'in_progress' }]);
    const settled = await call([{ reason_code: 'name_review', status: 'resolved' }]);
    expect((await listed([open, claimed, settled])).sort()).toEqual([open, claimed].sort());
    expect(await listed([open, settled], {})).toHaveLength(2);
    const rows = await withChecks([{ id: open }, { id: claimed }], { checks: '1' }, trx);
    expect(rows.map((row) => row.checks)).toEqual([['name_review'], ['address_review']]);
  });

  test('leaves out what the owner decides in Waiting, unless the call has another check', async () => {
    const his = await call([{ reason_code: 'prior_complaint_unresolved' }]);
    const both = await call([{ reason_code: 'cancellation_request' }, { reason_code: 'email_unverified' }]);
    expect(await listed([his, both])).toEqual([both]);
  });

  test('a promised quote is listed only when Promises does not hold it', async () => {
    const held = await call([{ reason_code: 'quote_promised' }], {});
    const kept = await call([{ reason_code: 'quote_promised' }], { status: 'fulfilled' });
    const alone = await call([{ reason_code: 'quote_promised' }]);
    const other = await call([{ reason_code: 'quote_promised' }], { kind: 'callback' });
    expect((await listed([held, kept, alone, other])).sort()).toEqual([kept, alone, other].sort());
  });

  test('a promise a later pass no longer found is not in Promises, so its card is listed', async () => {
    const dropped = await call([{ reason_code: 'quote_promised' }], { source: 'ai', last_seen_generation: 1 });
    expect(await listed([dropped])).toEqual([]);
    await trx('call_commitments').insert({ call_log_id: dropped, party: 'waves', kind: 'callback', status: 'open', commitment_key: randomUUID(), description: 'Call back', source: 'ai', last_seen_generation: 2 });
    expect(await listed([dropped])).toEqual([dropped]);
  });
});
