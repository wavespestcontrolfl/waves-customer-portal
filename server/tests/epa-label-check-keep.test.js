/**
 * The last EPA label check that got an answer is kept for 7 days (owner 2026-10-30: "keep the last good label check for
 * 7 days"). A failed check uses it, for the same label file and checksum only; a database error never fails the check.
 * A reader uses an answer under 7 days old at once, and EPA is asked again behind it (owner 2026-12-30: "I think we
 * extend 24 hours to probably 7 days").
 */
jest.mock('../models/db', () => {
  const rows = new Map();
  const db = jest.fn(() => {
    const q = {};
    q.where = (match) => { q.match = match; return q; };
    q.first = async () => { if (db.failing) throw new Error('db down'); return rows.get(q.match.key); };
    // The upsert writes over a stored row only when its checkedAt is newer, as the SQL does (the Postgres suite runs it).
    q.insert = (row) => ({ onConflict: () => ({ merge: (patch) => ({ whereRaw: async (sql, [checkedAt]) => {
      if (db.failing) throw new Error('db down');
      const old = rows.get(row.key);
      if (!old) rows.set(row.key, row);
      else if (JSON.parse(old.value).checkedAt < checkedAt) rows.set(row.key, { ...old, ...patch });
    } }) }) });
    return q;
  });
  db.rows = rows;
  return db;
});
jest.mock('../services/epa-product-label', () => ({ checkEpaSource: jest.fn() }));

const db = require('../models/db');
const { checkEpaSource } = require('../services/epa-product-label');
const { keptEpaSourceStatus, freshEpaSourceStatus, _test } = require('../services/epa-label-check-keep');

const source = { registration: '91234-401', filename: '091234-00401-20251216.pdf', sha256: 'a'.repeat(64) };
const DAY = 24 * 3600000;
const HOUR = 3600000;
const MINUTE = 60000;
let now;
let clock;
// EPA answers in order, each given at the moment of the call; then no answer.
const answers = (...statuses) => checkEpaSource.mockImplementation(async () => ({ status: statuses.shift() || 'unavailable', checkedAt: Date.now() }));
// Everything EPA was asked behind a reader is answered and kept.
const settled = () => new Promise((resolve) => setImmediate(resolve));
// One read, and what it started behind it.
const read = async () => { const status = await keptEpaSourceStatus(source); await settled(); return status; };
const storeRow = (status, checkedAt, more = {}) => db.rows.set(_test.keyOf(source), { key: _test.keyOf(source), value: JSON.stringify({ ...source, status, checkedAt, ...more }) });
const storedRow = () => JSON.parse(db.rows.get(_test.keyOf(source)).value);
beforeEach(() => {
  db.rows.clear();
  db.failing = false;
  _test.seen.clear();
  jest.clearAllMocks();
  now = Date.parse('2026-10-30T12:00:00Z');
  clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(async () => { await settled(); clock.mockRestore(); });

test('a failed check uses the last answer for up to 7 days, then says unavailable', async () => {
  answers('current');
  expect(await keptEpaSourceStatus(source)).toBe('current');
  const [[key, row]] = [...db.rows];
  expect(key.length).toBeLessThanOrEqual(100); // system_settings.key is varchar(100)
  expect(row.category).toBe('epa_label_check');
  expect(JSON.parse(row.value)).toEqual({ ...source, status: 'current', checkedAt: '2026-10-30T12:00:00.000Z' });
  now += 7 * DAY - 60000;
  expect(await keptEpaSourceStatus(source)).toBe('current');
  // A deploy clears memory: the stored row answers.
  _test.seen.clear();
  expect(await keptEpaSourceStatus(source)).toBe('current');
  now += 60000;
  expect(await keptEpaSourceStatus(source)).toBe('unavailable');
});

test('a changed label stays changed; another label file or checksum never borrows the answer', async () => {
  answers('current', 'superseded');
  await read();
  // The read after the change starts the check; its answer is written at once, inside the hour, and every later read has it.
  now += MINUTE;
  await read();
  expect(storedRow().status).toBe('superseded');
  expect(await read()).toBe('superseded');
  expect(await read()).toBe('superseded');
  expect(await keptEpaSourceStatus({ ...source, sha256: 'b'.repeat(64) })).toBe('unavailable');
  expect(await keptEpaSourceStatus({ ...source, filename: '091234-00401-20260101.pdf' })).toBe('unavailable');
});

test('a cancelled registration is kept too: current, then cancelled, then an outage reads cancelled (pre-push audit P1)', async () => {
  answers('current', 'inactive');
  expect(await read()).toBe('current');
  now += MINUTE;
  await read();
  expect(await read()).toBe('inactive');
  now += DAY;
  expect(await read()).toBe('inactive');
});

test('a cached answer read again keeps the time EPA gave it, so another process\'s newer answer wins (pre-push audit P1)', async () => {
  const at1200 = now;
  checkEpaSource.mockResolvedValue({ status: 'current', checkedAt: at1200 });
  await read();
  // Another process stored 'inactive' 30 seconds later.
  storeRow('inactive', new Date(at1200 + 30000).toISOString());
  // This process reads its cached 'current' again at 12:00:50, then EPA stops answering.
  now = at1200 + 50000;
  expect(await read()).toBe('inactive');
  now = at1200 + 90000;
  checkEpaSource.mockResolvedValue({ status: 'unavailable', checkedAt: now });
  expect(await keptEpaSourceStatus(source)).toBe('inactive');
});

test('approval checks fresh and never takes the kept answer, but its answer is kept for later reads (pre-push audit P1)', async () => {
  answers('current', 'inactive');
  expect(await keptEpaSourceStatus(source)).toBe('current');
  now += 60000;
  expect(await freshEpaSourceStatus(source)).toBe('inactive');
  expect(checkEpaSource).toHaveBeenLastCalledWith(source, { refresh: true });
  // The 60-second cache has expired and EPA does not answer: the read says cancelled, not the older current.
  now += 120000;
  expect(await keptEpaSourceStatus(source)).toBe('inactive');
  expect(JSON.parse(db.rows.values().next().value.value).status).toBe('inactive');
  // An outage at approval is an outage, whatever is kept.
  expect(await freshEpaSourceStatus(source)).toBe('unavailable');
});

test('the same answer is written at most once an hour', async () => {
  checkEpaSource.mockImplementation(async () => ({ status: 'current', checkedAt: Date.now() }));
  await read();
  now += HOUR - MINUTE;
  await read();
  expect(storedRow().checkedAt).toBe('2026-10-30T12:00:00.000Z');
  now += MINUTE;
  await read();
  expect(storedRow().checkedAt).toBe('2026-10-30T13:00:00.000Z');
});

test('a newer answer that failed to save still beats the stored older one, and is saved on a later call (pre-push audit P1)', async () => {
  answers('current', 'inactive');
  await read();
  db.failing = true;
  now += MINUTE;
  // The stored row cannot be read, so the reader waits for EPA.
  expect(await read()).toBe('inactive');
  now += MINUTE;
  expect(await read()).toBe('inactive');
  db.failing = false;
  now += MINUTE;
  expect(storedRow().status).toBe('current');
  expect(await read()).toBe('inactive');
  expect(storedRow().status).toBe('inactive');
  _test.seen.clear();
  expect(await read()).toBe('inactive');
});

test('a newer "changed" or "cancelled" answer is written at once; a cached one read again is not written twice', async () => {
  checkEpaSource.mockImplementation(async () => ({ status: 'inactive', checkedAt: Date.now() }));
  await read();
  now += MINUTE;
  await read();
  expect(storedRow().checkedAt).toBe('2026-10-30T12:01:00.000Z');
  // The same cached answer (same EPA time) read again writes nothing: the only call is the read of the row.
  checkEpaSource.mockResolvedValue({ status: 'inactive', checkedAt: now });
  db.mockClear();
  await read();
  expect(db).toHaveBeenCalledTimes(1);
});

test('a database error never fails the check; a source with no checksum is never kept', async () => {
  db.failing = true;
  answers('current');
  expect(await keptEpaSourceStatus(source)).toBe('current');
  // This process still has the answer.
  expect(await keptEpaSourceStatus(source)).toBe('current');
  db.failing = false;
  db.mockClear();
  checkEpaSource.mockImplementation(async () => ({ status: 'current', checkedAt: Date.now() }));
  expect(await keptEpaSourceStatus({ registration: '91234-401' })).toBe('current');
  expect(db).not.toHaveBeenCalled();
});

// Approval still checks fresh (product-label-review.test.js: { refresh: true }).
test('the job card weather check and the rate check both use it', async () => {
  process.env.GATE_LABEL_PIPELINE = 'true';
  process.env.GATE_LABEL_RATE_REVIEW = 'true';
  try {
    const { labelProductSnapshot, checkReviewedWeatherSources } = require('../services/product-label-weather');
    const { rateProductSnapshot, checkReviewedRateSources } = require('../services/product-label-rates');
    const product = { id: 'x', name: 'Synthetic WSG', epa_reg_number: '91234-401', formulation: 'WSG' };
    product.label_weather_review = { active: { status: 'approved', productSnapshot: labelProductSnapshot(product), source } };
    product.label_rate_review = { active: { status: 'approved', productSnapshot: rateProductSnapshot(product), source } };
    answers('current');
    expect(await checkReviewedWeatherSources([product])).toEqual({ x: 'current' });
    expect(await checkReviewedRateSources([product])).toEqual({ x: 'current' });
    expect(checkEpaSource).toHaveBeenCalledWith(source);
  } finally {
    delete process.env.GATE_LABEL_PIPELINE;
    delete process.env.GATE_LABEL_RATE_REVIEW;
  }
});

describe('an answer under 7 days old is used at once, and EPA is asked behind the reader', () => {
  // EPA answers when the test says so; a call that is never answered is a hang.
  let asks = [];
  const heldAsks = () => {
    asks = [];
    checkEpaSource.mockImplementation((asked) => new Promise((resolve, reject) => asks.push({
      asked, answer: (status) => resolve({ status, checkedAt: Date.now() }), fail: reject,
    })));
    return asks;
  };
  // A hang ends (the fetch times out after 20 seconds): no test leaves one behind.
  afterEach(async () => {
    checkEpaSource.mockImplementation(async () => ({ status: 'unavailable', checkedAt: Date.now() }));
    asks.forEach((ask) => ask.answer('unavailable'));
    await settled();
  });
  const label = (i) => ({ ...source, registration: `91234-${i}` });
  const storeLabel = (each) => db.rows.set(_test.keyOf(each), { key: _test.keyOf(each), value: JSON.stringify({ ...each, status: 'current', checkedAt: new Date(now - HOUR).toISOString() }) });
  const ago = (ms) => new Date(now - ms).toISOString();

  test('the reader does not wait, and the next read has the new answer', async () => {
    storeRow('current', ago(HOUR));
    heldAsks();
    expect(await read()).toBe('current');
    expect(asks).toHaveLength(1);
    asks[0].answer('superseded');
    await settled();
    expect(await read()).toBe('superseded');
    expect(storedRow().status).toBe('superseded');
  });

  test('an answer just under 7 days old is used; one 7 days old waits for EPA, from memory too', async () => {
    expect(_test.KEEP_MS).toBe(7 * DAY);
    storeRow('current', ago(_test.KEEP_MS - 1));
    answers('superseded');
    expect(await read()).toBe('current');
    db.rows.clear();
    _test.seen.clear();
    storeRow('current', ago(_test.KEEP_MS));
    answers('superseded');
    expect(await read()).toBe('superseded');
    // This process's own answer, its row gone.
    db.rows.clear();
    now += 7 * DAY - 1;
    answers('current');
    heldAsks();
    expect(await read()).toBe('superseded');
    now += 1;
    asks[0].answer('unavailable');
    await settled();
    answers('current');
    expect(await read()).toBe('current');
  });

  test('a label read every few days never ages out: each answer behind a reader moves the stored date, in one process or a new one', async () => {
    answers('current');
    await read();
    for (let day = 5; day <= 40; day += 5) {
      now += 5 * DAY;
      if (day % 10 === 0) _test.seen.clear(); // a deploy
      heldAsks();
      expect(await read()).toBe('current'); // not waited for: EPA has not answered
      asks[0].answer('current');
      await settled();
      expect(storedRow().checkedAt).toBe(new Date(now).toISOString());
    }
  });

  test('during a long EPA outage the answer is used until it is 7 days old, then the check says unavailable', async () => {
    answers('current');
    await read();
    now += 7 * DAY - MINUTE;
    expect(await read()).toBe('current');
    expect(storedRow().checkedAt).toBe(ago(7 * DAY - MINUTE));
    now += MINUTE;
    expect(await read()).toBe('unavailable');
  });

  test.each([
    ['dated in the future', () => storeRow('current', ago(-MINUTE))],
    ['with no readable date', () => storeRow('current', 'yesterday')],
    ['with a status EPA never gives', () => storeRow('fine', ago(MINUTE))],
    ['that is not JSON', () => db.rows.set(_test.keyOf(source), { value: '{' })],
    ['for another checksum', () => storeRow('current', ago(MINUTE), { sha256: 'b'.repeat(64) })],
    ['for another label file', () => storeRow('current', ago(MINUTE), { filename: '091234-00401-20260101.pdf' })],
  ])('a stored answer %s is not used: the reader waits for EPA', async (_, store) => {
    store();
    answers('superseded');
    expect(await read()).toBe('superseded');
  });

  test('a newer "changed" from another process beats this process\'s "current", and an older one does not beat a newer', async () => {
    answers('current');
    await read();
    checkEpaSource.mockResolvedValue({ status: 'unavailable', checkedAt: now });
    now += 10 * MINUTE;
    storeRow('superseded', ago(MINUTE));
    expect(await read()).toBe('superseded');
    storeRow('superseded', ago(HOUR));
    expect(await read()).toBe('current');
    // Days later too: this process has not asked since, another found the change on day 3.
    now += 5 * DAY;
    storeRow('superseded', ago(2 * DAY));
    expect(await read()).toBe('superseded');
  });

  test('when the row cannot be read, this process\'s answer is not trusted alone: the reader waits', async () => {
    answers('current', 'superseded');
    await read();
    db.failing = true;
    now += MINUTE;
    expect(await read()).toBe('superseded');
  });

  test('a check answered before the newest one, finishing late, never brings "current" back', async () => {
    storeRow('current', ago(HOUR));
    checkEpaSource.mockResolvedValue({ status: 'current', checkedAt: now });
    now += MINUTE;
    storeRow('inactive', ago(MINUTE / 2));
    expect(await read()).toBe('inactive');
    expect(await read()).toBe('inactive');
    expect(storedRow().status).toBe('inactive');
  });

  test('a late "current" never replaces this process\'s newer "cancelled" that could not be saved', async () => {
    storeRow('current', ago(HOUR));
    db.failing = true;
    answers('inactive');
    expect(await freshEpaSourceStatus(source)).toBe('inactive');
    db.failing = false;
    checkEpaSource.mockResolvedValue({ status: 'current', checkedAt: now - MINUTE });
    expect(await read()).toBe('inactive');
    expect(await read()).toBe('inactive');
    expect(storedRow().status).toBe('inactive');
  });

  test('ten readers at once ask EPA once, and a hanging ask is not repeated or waited for', async () => {
    storeRow('current', ago(HOUR));
    heldAsks();
    expect(await Promise.all(Array.from({ length: 10 }, () => read()))).toEqual(Array(10).fill('current'));
    now += 5 * MINUTE;
    expect(await read()).toBe('current');
    expect(asks).toHaveLength(1);
  });

  test('a new process with many labels asks a few at a time, each label once, and none is forgotten', async () => {
    const labels = Array.from({ length: 30 }, (_, i) => label(i + 1));
    labels.forEach(storeLabel);
    heldAsks();
    const readAll = () => Promise.all(labels.map((each) => keptEpaSourceStatus(each)));
    expect(new Set(await readAll())).toEqual(new Set(['current']));
    await readAll();
    await settled();
    expect(asks).toHaveLength(4);
    for (let i = 0; i < labels.length; i += 1) {
      asks[i].answer('superseded');
      await settled();
      expect(asks.length).toBeLessThanOrEqual(i + 1 + 4);
    }
    expect(new Set(asks.map(({ asked }) => asked.registration)).size).toBe(30);
    expect(asks).toHaveLength(30);
    expect(new Set(await readAll())).toEqual(new Set(['superseded']));
  });

  test('a failed ask frees its place, is not repeated by itself, and leaves the last answer', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      storeRow('current', ago(HOUR));
      heldAsks();
      await read();
      asks[0].fail(new Error('unexpected'));
      await settled();
      await settled();
      expect(asks).toHaveLength(1);
      expect(await read()).toBe('current');
      expect(asks).toHaveLength(2);
      asks[1].answer('unavailable');
      await settled();
      expect(asks).toHaveLength(2);
      expect(storedRow().status).toBe('current');
      expect(await read()).toBe('current');
      asks[2].answer('inactive');
      await settled();
      expect(await read()).toBe('inactive');
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  test('approval waits for EPA even with an answer from a moment ago', async () => {
    storeRow('current', ago(MINUTE));
    answers('superseded');
    expect(await freshEpaSourceStatus(source)).toBe('superseded');
  });
});
