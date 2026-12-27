// Real PostgreSQL (rolled back): weekly challenge, points, level and perks (services/tech-scoreboard-game.js).
// All names are synthetic. CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const game = require('../services/tech-scoreboard-game');

jest.setTimeout(60000);

describe('points and levels', () => {
  test.each([[null, 0], [89, 0], [90, 100], [94, 100], [95, 250], [100, 250]])('arrival at %s%% gives %i points', (progress, points) => {
    expect(game.challengePoints(game.CHALLENGES.arrival, progress)).toBe(points);
  });
  test('a level is every 1,000 points, starting at 1', () => {
    expect(game.levelFor(0)).toMatchObject({ level: 1, intoLevel: 0 });
    expect(game.levelFor(999)).toMatchObject({ level: 1, intoLevel: 999 });
    expect(game.levelFor(2050)).toMatchObject({ level: 3, intoLevel: 50 });
  });
  test('suggests the lowest matching part, and nothing before a part is scored', () => {
    const part = (key, weight, score) => ({ key, weight, score });
    expect(game.suggestedKey([part('truck', 10, 10), part('arrival', 27, 80), part('reviews', 10, 50), part('closeout', 13, null)])).toBe('reviews');
    // Reviews are not in the score today, so they are never its lowest part.
    expect(game.suggestedKey([part('arrival', 27, 80), part('reviews', 0, 0), part('closeout', 13, 90)])).toBe('arrival');
    expect(game.suggestedKey([part('arrival', 27, null)])).toBeNull();
  });
});

postgres('scoreboard game (PostgreSQL)', () => {
  let database;
  let trx;
  let techId;
  let otherId;
  const MONDAY = '2027-03-01';
  const at = (day) => new Date(`${day}T16:00:00Z`);
  const read = (today, options = {}) => game.readGame(trx, techId, { today, ...options });

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use an isolated local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(() => database.destroy());
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    techId = randomUUID();
    otherId = randomUUID();
    await trx('technicians').insert([techId, otherId].map((id) => ({
      id, name: 'Sample Tech', role: 'technician', employment_type: 'w2', employment_status: 'active', active: true,
    })));
  });
  afterEach(() => trx.rollback());

  const addReview = (day, changes = {}) => trx('review_incentive_payouts').insert({
    technician_id: techId, source: 'google_review', status: 'earned', amount_cents: 1500, earned_at: at(day), ...changes,
  });

  test('a new technician starts at level 1 with three choices and no history', async () => {
    const board = await read(MONDAY);
    expect(board).toMatchObject({ level: 1, points: 0, challenge: null, lastWeek: null, perks: [], weekEnd: '2027-03-07' });
    expect(board.options.map((o) => o.key)).toEqual(['arrival', 'closeout', 'reviews']);
  });

  test('one pick a week, for the caller only', async () => {
    await game.pickChallenge(techId, 'arrival', { now: at(MONDAY) });
    await expect(game.pickChallenge(techId, 'reviews', { now: at('2027-03-07') })).rejects.toMatchObject({ status: 409 });
    await expect(game.pickChallenge(techId, 'constructor', { now: at(MONDAY) })).rejects.toMatchObject({ status: 400 });
    // The real arrival reader runs here: no measured stops means no result, not a miss.
    expect(await read(MONDAY)).toMatchObject({ options: [], challenge: { key: 'arrival', goal: 90, progress: null } });
    expect((await game.readGame(trx, otherId, { today: MONDAY })).challenge).toBeNull();
  });

  test('a review removed from Google after its bonus was paid gives its points back, and stays in the money report', async () => {
    const [review] = await trx('google_reviews').insert({ google_review_id: `sample-${randomUUID()}`, location_id: 'sample', reviewer_name: 'Sample Reviewer', star_rating: 5 }).returning('id');
    await addReview('2027-03-02', { status: 'paid', google_review_id: review.id });
    await game.pickChallenge(techId, 'reviews', { now: at(MONDAY) });
    expect(await read('2027-03-03')).toMatchObject({ points: 50, challenge: { progress: 1 } });
    await trx('google_reviews').where({ id: review.id }).update({ missing_since: at('2027-03-03') });
    expect(await read('2027-03-03')).toMatchObject({ points: 0, challenge: { progress: 0 } });
    expect(await game.readReviewPayouts(trx, techId, { from: '2027-03-01', to: '2027-03-31' }, {})).toHaveLength(1);
  });

  test('a review week pays its points when it ends, counts only that week, and is frozen by the next pick', async () => {
    await game.pickChallenge(techId, 'reviews', { now: at(MONDAY) });
    await addReview('2027-02-28');
    await addReview(MONDAY);
    await addReview('2027-03-07');
    await addReview('2027-03-03', { status: 'void' });
    const during = await read('2027-03-07');
    expect(during.challenge.progress).toBe(2);
    expect(during.points).toBe(150); // three reviews; the challenge is not in yet
    const after = await read('2027-03-08');
    expect(after).toMatchObject({ points: 250, lastWeek: { points: 100 } });

    await game.pickChallenge(techId, 'closeout', { now: at('2027-03-08') });
    const [first] = await trx('tech_weekly_challenges').where({ technician_id: techId }).orderBy('week_start').select('points');
    expect(first.points).toBe(100);
    await trx('review_incentive_payouts').where({ technician_id: techId }).del();
    expect((await read('2027-03-09')).points).toBe(100);
    // Nothing was measured in the closeout week, so it is not a miss. A review week with none is.
    expect((await read('2027-03-16')).lastWeek).toBeNull();
    await game.pickChallenge(techId, 'reviews', { now: at('2027-03-15') });
    expect((await read('2027-03-22')).lastWeek).toEqual({ label: 'Get Google reviews', points: 0 });
  });

  test('a perk shows once to its own technician, and stays in the owner list', async () => {
    const perk = await game.sendPerk(techId, '  Lunch is on Waves ');
    expect((await read(MONDAY)).perks).toEqual([{ id: perk.id, title: 'Lunch is on Waves' }]);
    expect((await game.readGame(trx, otherId, { today: MONDAY })).perks).toEqual([]);
    await expect(game.markPerkSeen(otherId, perk.id)).rejects.toMatchObject({ status: 404 });
    await game.markPerkSeen(techId, perk.id);
    expect((await read(MONDAY)).perks).toEqual([]);
    const [sent] = (await read(MONDAY, { forOwner: true })).perks;
    expect(sent).toMatchObject({ id: perk.id, seenAt: expect.any(Date) });
    for (const bad of ['', '   ', 'x'.repeat(81), undefined]) await expect(game.sendPerk(techId, bad)).rejects.toMatchObject({ status: 400 });
    await expect(game.sendPerk(randomUUID(), 'Lunch')).rejects.toMatchObject({ status: 404 });
  });
});
