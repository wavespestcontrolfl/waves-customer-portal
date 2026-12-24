/**
 * Merging two records that are both in one email automation (live Postgres, real executeMerge). It used to roll the whole
 * merge back. One enrollment stays, nothing restarts, no step is sent twice, and the send history is kept.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const DAY = 24 * 3600 * 1000;
const KEY = 'fixture_shared_automation';
const ago = (days) => new Date(Date.now() - days * DAY);
const active = (step, days) => ({ status: 'active', current_step: step, next_send_at: new Date(Date.now() + DAY), last_sent_at: days == null ? null : ago(days) });
const stopped = (status, days) => ({ status, current_step: 1, next_send_at: null, last_sent_at: days == null ? null : ago(days), completed_at: ago(days || 0) });

maybeDescribe('merging two records in the same email automation (live Postgres)', () => {
  let db;
  let dedupe;
  let serial = 0;
  const made = [];
  const rows = [];
  beforeAll(async () => {
    db = require('../models/db');
    dedupe = require('../services/customer-dedupe');
    await db('automation_templates').insert([{ key: KEY, name: 'Fixture' }, { key: `${KEY}_2`, name: 'Fixture two' }]).onConflict('key').ignore();
  });
  afterAll(async () => {
    await db('automation_enrollments').whereIn('id', rows).del();
    await db('automation_templates').whereIn('key', [KEY, `${KEY}_2`]).del();
    await db('customer_merge_journal').whereIn('winner_customer_id', made).del();
    await db('activity_log').whereIn('customer_id', made).del();
    await db('customers').whereIn('id', made).del();
    await db.destroy();
  });

  async function customer(phone) {
    const [{ id }] = await db('customers').insert({ first_name: 'Synthetic', last_name: 'Fixture', phone }).returning('id');
    made.push(id);
    return id;
  }
  async function enroll(customerId, patch, key = KEY) {
    const [{ id }] = await db('automation_enrollments').insert({ template_key: key, customer_id: customerId, email: 'fixture@example.invalid', ...patch }).returning('id');
    await db('automation_step_sends').insert({ enrollment_id: id, step_order: 0, email: 'fixture@example.invalid' });
    rows.push(id);
    return id;
  }
  async function pair() {
    const phone = `+1555557${7000 + (serial += 1)}`;
    return { winnerId: await customer(phone), loserId: await customer(phone) };
  }
  const merge = (ids) => dedupe.executeMerge({ ...ids, performedBy: 'fixture' });
  const row = (id) => db('automation_enrollments').where({ id }).first();

  test.each([
    ['both still running, the duplicate further along', active(1, 9), active(3, 2), 'loser'],
    ['both still running, the kept customer further along', active(3, 2), active(1, 9), 'winner'],
    ['both just started', active(0), active(0), 'winner'],
    ['the kept customer already got it all', stopped('completed', 40), active(1, 2), 'winner'],
    ['the duplicate already got it all', active(1, 2), stopped('completed', 40), 'loser'],
    ['the duplicate was cancelled before anything went out', active(1, 2), stopped('cancelled'), 'loser'],
    ['the duplicate failed before anything went out', active(1, 2), stopped('failed'), 'winner'],
    ['the kept customer failed before anything went out', stopped('failed'), active(1, 2), 'loser'],
    ['both finished, the duplicate last', stopped('completed', 40), stopped('completed', 3), 'loser'],
  ])('%s', async (_name, winnerPatch, loserPatch, keeps) => {
    const ids = await pair();
    const enrolled = { winner: await enroll(ids.winnerId, winnerPatch), loser: await enroll(ids.loserId, loserPatch) };
    const kept = enrolled[keeps];
    const other = enrolled[keeps === 'winner' ? 'loser' : 'winner'];
    const before = await row(kept);
    await merge(ids);

    const { updated_at: _a, customer_id: _b, ...unchanged } = before;
    expect(await row(kept)).toMatchObject({ ...unchanged, customer_id: ids.winnerId });
    const gone = await row(other);
    expect(gone).toMatchObject({ customer_id: null, next_send_at: null });
    expect(gone.status).not.toBe('active');
    expect(gone.metadata.merged_into_enrollment).toBe(kept);
    expect(await db('automation_step_sends').whereIn('enrollment_id', [kept, other])).toHaveLength(2);
  });

  test('an automation only the duplicate is in moves over and carries on', async () => {
    const ids = await pair();
    await enroll(ids.winnerId, active(1, 2));
    await enroll(ids.loserId, active(1, 2));
    const only = await enroll(ids.loserId, active(2, 1), `${KEY}_2`);
    await merge(ids);
    expect(await row(only)).toMatchObject({ customer_id: ids.winnerId, status: 'active', current_step: 2 });
  });
});
