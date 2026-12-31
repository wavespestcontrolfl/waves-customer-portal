/**
 * The Calls search on real PostgreSQL: the words a call row shows, the day it came in, and any other word.
 * Synthetic rows only, inside a transaction that is rolled back.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('the Calls search', () => {
  let db; let trx; let applyCallSearch;
  const tag = `zq${process.pid}`;
  const calls = {
    missed: { created_at: '2026-08-10T15:00:00Z', answered_by: null, status: 'no-answer', duration_seconds: 0 },
    voicemail: { created_at: '2026-08-11T15:00:00Z', answered_by: 'voicemail', status: 'completed', duration_seconds: 20 },
    // 11:59 PM on August 11 in Florida.
    answered: { created_at: '2026-08-12T03:59:30Z', answered_by: 'human', status: 'completed', duration_seconds: 90, transcription: 'Ants in the kitchen' },
    spoke: { created_at: '2026-08-12T15:00:00Z', answered_by: null, status: 'completed', duration_seconds: 60, call_summary: 'Asked for a termite quote' },
    outgoing: { created_at: '2026-08-13T15:00:00Z', direction: 'outbound', answered_by: 'human', status: 'completed', duration_seconds: 30 },
  };

  beforeAll(async () => {
    db = require('../models/db');
    ({ applyCallSearch } = require('../services/call-search'));
    trx = await db.transaction();
    await trx('call_log').insert(Object.entries(calls).map(([name, call]) => ({
      twilio_call_sid: `${tag}-${name}`, direction: 'inbound', from_phone: '+19415550100', to_phone: '+19415550101', notes: tag, ...call,
    })));
  });
  afterAll(async () => { if (trx) await trx.rollback(); if (db) await db.destroy(); });

  const found = async (search) => (await applyCallSearch(
    trx('call_log as cl').leftJoin('customers as c', 'cl.customer_id', 'c.id').where('cl.notes', tag), search,
  ).orderBy('cl.created_at').select('cl.twilio_call_sid')).map((row) => row.twilio_call_sid.slice(tag.length + 1));

  test.each([
    ['missed', ['missed']],
    ['Missed calls', ['missed']],
    ['voicemails', ['voicemail']],
    ['answered', ['answered', 'spoke']],
    ['outgoing calls', ['outgoing']],
    ['incoming', ['missed', 'voicemail', 'answered', 'spoke']],
    ['8/11/2026', ['voicemail', 'answered']],
    ['answered aug 11 2026', ['answered']],
    ['since 8/12/2026', ['spoke', 'outgoing']],
    ['ants', ['answered']],
    ['termite', ['spoke']],
    ['941-555-0100', Object.keys(calls)],
    ['missed termite', []],
  ])('%s', async (search, names) => { expect(await found(search)).toEqual(names); });

  test('a call shown under a referral partner is found by the partner or the business', async () => {
    const [partner] = await trx('referral_partners').insert({ business_name: 'Example Plumbing', contact_name: 'Jordan', trade: 'plumbing', phone: '+12395550141', phone_e164: '+12395550141', active: true }).returning('id');
    await trx('call_log').insert([
      { twilio_call_sid: `${tag}-his`, direction: 'inbound', from_phone: '+12395550141', to_phone: '+19415550101', notes: tag, created_at: '2026-08-14T15:00:00Z' },
      { twilio_call_sid: `${tag}-form`, direction: 'outbound', from_phone: '+19415550101', to_phone: '+19415550102', notes: tag, created_at: '2026-08-15T15:00:00Z', metadata: JSON.stringify({ type: 'lead_auto_bridge', leadPhone: '+12395550141' }) },
    ]);
    expect(await found('jordan')).toEqual(['his', 'form']);
    expect(await found('example plumbing')).toEqual(['his', 'form']);
    await trx('referral_partners').where({ id: partner.id }).update({ active: false });
    expect(await found('jordan')).toEqual([]);
  });
});
