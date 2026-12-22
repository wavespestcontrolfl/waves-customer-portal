/**
 * The shared sms_send_claims prune (server/services/sms-send-claims.js)
 * deletes ordinary claims after a day and keeps push dedupe claims 30 days.
 */
const path = require('path');
const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;

describeOrSkip('pruneSmsSendClaims on PostgreSQL', () => {
  let knex;
  let pruneSmsSendClaims;
  beforeAll(() => {
    const config = require(path.join(__dirname, '..', 'knexfile.js'));
    knex = require('knex')(config.development || config);
    ({ pruneSmsSendClaims } = require('../services/sms-send-claims'));
  });
  afterAll(async () => { if (knex) await knex.destroy(); });

  test('daily claims go after a day; push dedupe claims stay until 30 days', async () => {
    const tag = `prune-test-${Date.now()}`;
    const rows = {
      dailyOld: { claim_key: `tech-line-text:${tag}:old`, age: '2 days' },
      dailyFresh: { claim_key: `outbound_voicemail:${tag}`, age: '1 hour' },
      pushDedupeRecent: { claim_key: `notif_push_dedupe:${tag}-a`, age: '14 days' },
      pushDedupeExpired: { claim_key: `notif_push_dedupe:${tag}-b`, age: '31 days' },
      // Underscores are LIKE wildcards; the prefix match must be exact.
      lookalikeOld: { claim_key: `notifXpushXdedupe:${tag}`, age: '2 days' },
    };
    // Everything runs in one transaction that is always rolled back.
    const ROLLBACK = new Error('rollback');
    await expect(knex.transaction(async (trx) => {
      for (const { claim_key: claimKey, age } of Object.values(rows)) {
        await trx.raw('INSERT INTO sms_send_claims (claim_key, created_at) VALUES (?, NOW() - (?)::interval)', [claimKey, age]);
      }
      await pruneSmsSendClaims(trx);
      const left = await trx('sms_send_claims').where('claim_key', 'like', `%${tag}%`).pluck('claim_key');
      expect(left.sort()).toEqual([rows.dailyFresh.claim_key, rows.pushDedupeRecent.claim_key].sort());
      throw ROLLBACK;
    })).rejects.toBe(ROLLBACK);
  });
});
