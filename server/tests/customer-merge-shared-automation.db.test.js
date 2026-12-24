/**
 * Merging two records that are both in one email automation (live Postgres, real executeMerge). It used to roll the whole
 * merge back. Finished ones
 * fold into one with the sends of both; anything unfinished refuses the merge.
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
    ['the duplicate sent last', { sent: 40, started: 41 }, { sent: 3, started: 4 }, 'loser', 4],
    ['the kept customer sent last', { sent: 3, started: 4 }, { sent: 40, started: 41 }, 'winner', 4],
    ['the one that sent last started first', { sent: 3, started: 60 }, { sent: 5, started: 6 }, 'winner', 6],
  ])('both finished, %s: one enrollment stays with the sends of both and the later start', async (_name, w, l, keeps, started) => {
    const ids = await pair();
    const done = ({ sent, started: from }) => ({ ...stopped('completed', sent), enrolled_at: ago(from) });
    const enrolled = { winner: await enroll(ids.winnerId, done(w)), loser: await enroll(ids.loserId, done(l)) };
    const kept = enrolled[keeps];
    const other = enrolled[keeps === 'winner' ? 'loser' : 'winner'];
    const before = await row(kept);
    const preview = await dedupe.predictCollisionFolds(db, { id: ids.winnerId }, { id: ids.loserId });
    expect(JSON.stringify(preview)).toContain(`"kept_enrollment_id":"${kept}","detached_enrollment_id":"${other}"`);
    await merge(ids);

    const { updated_at: _a, customer_id: _b, enrolled_at: _c, ...unchanged } = before;
    const after = await row(kept);
    expect(after).toMatchObject({ ...unchanged, customer_id: ids.winnerId });
    expect(Math.round((Date.now() - after.enrolled_at) / DAY)).toBe(started);
    expect(await row(other)).toMatchObject({ customer_id: null, metadata: { merged_into_enrollment: kept } });
    expect(await db('automation_step_sends').where({ enrollment_id: kept })).toHaveLength(2);
  });

  test.each([
    ['it is still running for the kept customer', active(1, 2), stopped('completed', 40)],
    ['it is still running for the duplicate', stopped('completed', 40), active(0)],
    ['it is still running for both', active(1, 9), active(3, 2)],
    ['it failed before anything went out for one', stopped('completed', 40), stopped('failed')],
    ['it was cancelled for one', stopped('cancelled', 4), stopped('completed', 40)],
  ])('when %s the merge refuses and changes nothing', async (_name, winnerPatch, loserPatch) => {
    const ids = await pair();
    const enrolled = [await enroll(ids.winnerId, winnerPatch), await enroll(ids.loserId, loserPatch)];
    const before = await Promise.all(enrolled.map(row));
    await expect(merge(ids)).rejects.toMatchObject({ mergeConflictCode: 'automation_enrollment_conflict' });
    expect(await Promise.all(enrolled.map(row))).toEqual(before);
    expect(await db('customers').where({ id: ids.loserId }).first()).toMatchObject({ deleted_at: null });
  });

  test('an automation only the duplicate is in moves over and carries on', async () => {
    const ids = await pair();
    await enroll(ids.winnerId, stopped('completed', 9));
    await enroll(ids.loserId, stopped('completed', 4));
    const only = await enroll(ids.loserId, active(2, 1), `${KEY}_2`);
    await merge(ids);
    expect(await row(only)).toMatchObject({ customer_id: ids.winnerId, status: 'active', current_step: 2 });
  });
});
