/**
 * The review matcher links a review by itself when its name is the same or slightly different from one
 * clear customer (owner 2026-12-30), as an unconfirmed link: no bonus, no thank-you, and a re-match
 * undoes it. Real migrated PostgreSQL, real scoring and real manual match. Synthetic rows only.
 */
jest.setTimeout(60000);
const mockThankYou = jest.fn(async () => ({ enrolled: false }));
jest.mock('../services/automation-enroll', () => ({ enrollReviewThankYou: (...args) => mockThankYou(...args) }));

const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

describeOrSkip('review matcher auto-link', () => {
  let db; let runReviewNameMatch; let incentives;
  // Surnames of letters only: a name with digits only ever matches itself.
  const letters = randomUUID().replace(/[^0-9a-f]/g, '').slice(0, 8).replace(/[0-9]/g, (d) => 'ghijklmnop'[d]);
  const surname = (n) => `Q${letters}${n}rwt`;
  const swapped = (name) => `${name.slice(0, -2)}${name.slice(-1)}${name.slice(-2, -1)}`;
  const tag = `zq-${letters}`;
  const ids = [];

  const customer = async (first, last, extra = {}) => {
    const [row] = await db('customers').insert({
      first_name: first, last_name: last, phone: `+1941555${String(1000 + ids.length)}`, active: true, member_since: '2025-01-15', ...extra,
    }).returning('*');
    ids.push(row.id);
    return row;
  };
  const review = async (key, name, extra = {}) => {
    const [row] = await db('google_reviews').insert({
      google_review_id: `${tag}-${key}`, location_id: 'sarasota', reviewer_name: name, star_rating: 5,
      review_text: 'Synthetic', review_created_at: '2026-03-04T12:00:00.000Z', ...extra,
    }).returning('*');
    return row;
  };
  const readReview = (id) => db('google_reviews').where({ id }).first();
  const readCustomer = (id) => db('customers').where({ id }).first('has_left_google_review', 'review_marked_at');

  beforeAll(() => {
    db = require('../models/db');
    ({ runReviewNameMatch } = require('../services/review-name-match'));
    incentives = require('../services/review-incentives');
  });
  beforeEach(() => mockThankYou.mockClear());
  afterAll(async () => {
    if (!db) return;
    await db('review_incentive_payouts').whereIn('customer_id', ids).del();
    await db('google_reviews').where('google_review_id', 'like', `${tag}-%`).del();
    await db('activity_log').whereIn('customer_id', ids).del();
    await db('customers').whereIn('id', ids).del();
    await db.destroy();
  });

  test('a slightly different name links and stops review asks, with no bonus and no thank-you', async () => {
    const owner = await customer('Dana', surname('a'));
    const row = await review('near', `dana ${swapped(surname('a'))}`);
    await runReviewNameMatch();
    expect(await readReview(row.id)).toMatchObject({ customer_id: owner.id, link_source: 'click_auto', auto_linked_at: expect.any(Date) });
    expect(await readCustomer(owner.id)).toMatchObject({ has_left_google_review: true, review_marked_at: expect.any(Date) });
    await runReviewNameMatch();
    expect(await readReview(row.id)).toMatchObject({ customer_id: owner.id, link_source: 'click_auto' });
    const queue = await incentives.getAttributionQueue({});
    expect(queue.items.filter((i) => i.id === row.id).map((i) => i.reason)).toEqual(['click_auto_confirm']);
    expect(await db('review_incentive_payouts').where({ google_review_id: row.id })).toEqual([]);
    expect(mockThankYou).not.toHaveBeenCalled();
  });

  test('re-matching a wrong link clears the mark it made, and never a mark that was already there', async () => {
    const wrong = await customer('Marlow', surname('b'));
    const markedAt = new Date('2026-05-01T12:00:00.000Z');
    const wrongMarked = await customer('Marlow', surname('c'), { has_left_google_review: true, review_marked_at: markedAt });
    const right = await customer('Trent', surname('d'));
    const first = await review('wrong', `Marlow ${swapped(surname('b'))}`);
    const second = await review('wrong-marked', `Marlow ${swapped(surname('c'))}`);
    await runReviewNameMatch();
    expect(await readReview(second.id)).toMatchObject({ customer_id: wrongMarked.id, auto_linked_at: null });
    for (const row of [first, second]) {
      await incentives.manualAttributeGoogleReview({ reviewId: row.id, customerId: right.id, noVisit: true });
    }
    expect(await readCustomer(wrong.id)).toEqual({ has_left_google_review: false, review_marked_at: null });
    expect(await readCustomer(wrongMarked.id)).toEqual({ has_left_google_review: true, review_marked_at: markedAt });
  });

  test('two possible customers, a family member, an initial, a ruled-out customer and a removed review are not linked', async () => {
    await customer('Gwen', surname('e'));
    await customer('Gwen', surname('e'));
    await customer('Conor', surname('f'));
    await customer('Frank', surname('g'));
    const ruledOut = await customer('Nadia', surname('h'));
    await customer('Corey', surname('i'));
    const rows = await Promise.all([
      review('tie', `Gwen ${swapped(surname('e'))}`),
      review('household', `Lauren ${surname('f')}`),
      review('initial', 'Frank Q'),
      review('dismissed', `Nadia ${swapped(surname('h'))}`, { name_match_dismissed_customer_ids: [ruledOut.id] }),
      review('removed', `Corey ${swapped(surname('i'))}`, { missing_since: '2026-08-08T12:00:00.000Z' }),
    ]);
    await runReviewNameMatch();
    for (const row of rows) expect(await readReview(row.id)).toMatchObject({ customer_id: null, link_source: null });
  });

  test('two reviews on one profile that name the same customer link once', async () => {
    const owner = await customer('Omar', surname('j'));
    const a = await review('twice-a', `Omar ${swapped(surname('j'))}`);
    const b = await review('twice-b', `Omar ${swapped(surname('j'))}`);
    await runReviewNameMatch();
    const linked = [await readReview(a.id), await readReview(b.id)].filter((r) => r.customer_id === owner.id);
    expect(linked).toHaveLength(1);
  });

  test('links on two profiles: the automatic mark clears only when the last one is undone', async () => {
    const wrong = await customer('Marlow', surname('k'));
    const right = await customer('Trent', surname('l'));
    const first = await review('two-a', `Marlow ${swapped(surname('k'))}`);
    await runReviewNameMatch();
    const second = await review('two-b', `Marlow ${swapped(surname('k'))}`, { location_id: 'parrish' });
    await runReviewNameMatch();
    expect(await readReview(second.id)).toMatchObject({ customer_id: wrong.id, auto_linked_at: expect.any(Date) });
    await incentives.manualAttributeGoogleReview({ reviewId: first.id, customerId: right.id, noVisit: true });
    expect(await readCustomer(wrong.id)).toMatchObject({ has_left_google_review: true });
    await incentives.manualAttributeGoogleReview({ reviewId: second.id, customerId: right.id, noVisit: true });
    expect(await readCustomer(wrong.id)).toEqual({ has_left_google_review: false, review_marked_at: null });
  });

  test('a reviewer renamed after the pass scored them is not linked on the old name', async () => {
    await customer('Tessa', surname('m'));
    const row = await review('renamed', `Tessa ${swapped(surname('m'))}`);
    // The rename lands as this review's decision is written, before its link.
    const conn = Object.assign((table) => db(table), {
      raw: db.raw.bind(db),
      transaction: async (work) => {
        await db('google_reviews').where({ id: row.id }).update({ reviewer_name: 'Someone Else' });
        return db.transaction(work);
      },
    });
    await runReviewNameMatch({ conn });
    expect(await readReview(row.id)).toMatchObject({ customer_id: null, link_source: null, name_match_result: 'pause' });
  });
});
