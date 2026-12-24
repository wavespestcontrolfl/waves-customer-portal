// Caller reads shared by the press-1 screen (services/call-screen-caller-reads.js):
// the remembered-caller proof the Smart Risk Shield uses, and the bounded reads.
// A slow customer read counts as known, so it never makes a real caller press a key.
jest.mock('../models/db', () => {
  const db = jest.fn();
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.client = { pool: {}, releaseConnection: jest.fn(async () => {}) };
  return db;
});

const db = require('../models/db');
const { rememberedRows, onBoundedConnection, knownCallerWithinLimit, withinLimit, callerKey } = require('../services/call-screen-caller-reads');

// The pool hands out a connection at once unless `acquire` is given.
function fakePool(acquire) {
  const abort = jest.fn();
  db.client.pool.acquire = jest.fn(() => (acquire ? acquire(abort) : { promise: Promise.resolve('conn-1'), abort }));
  return abort;
}

// Fake: the query builder records its SQL.
function fakeDb() {
  const seen = { tables: [], sql: [], bindings: [], where: [] };
  db.mockImplementation((table) => {
    seen.tables.push(table);
    const b = {};
    for (const m of ['select', 'whereNull', 'whereNotNull', 'orWhere', 'orWhereNull', 'orWhereNotNull']) {
      b[m] = jest.fn((arg) => { if (typeof arg === 'function') arg(b); return b; });
    }
    b.whereRaw = jest.fn((sql, bindings) => { seen.sql.push(sql); seen.bindings.push(...(bindings || [])); return b; });
    b.where = jest.fn((arg, ...rest) => { if (typeof arg === 'function') arg(b); else seen.where.push([arg, ...rest]); return b; });
    return b;
  });
  return seen;
}

afterEach(() => { db.mockReset(); jest.clearAllMocks(); jest.restoreAllMocks(); });

const CALLER = '+19415550101';

describe('the remembered-caller proof', () => {
  let seen;
  beforeEach(() => { seen = fakeDb(); rememberedRows(callerKey(CALLER)); });

  test('a call staff accepted never counts as a message', () => {
    expect(seen.sql.some((q) => q.startsWith("metadata->'forward_acceptance' IS NULL AND COALESCE("))).toBe(true);
  });

  test('a message counts only on a call sent to the Waves voicemail, with one recording and a finished transcript that holds words', () => {
    expect(seen.where).toContainEqual(['answered_by', 'voicemail']);
    expect(seen.sql).toContain("metadata->'additional_recordings' IS NULL AND metadata->'superseded_recordings' IS NULL");
    expect(seen.sql.some((q) => q.startsWith("regexp_replace(COALESCE(transcription, ''), ?"))).toBe(true);
    expect(seen.bindings.some((b) => typeof b === 'string' && b.includes('NO SPEECH'))).toBe(true);
  });

  test('any call Sandy handled or transferred proves nothing', () => {
    expect(seen.sql.some((q) => q.startsWith("COALESCE(call_outcome, '') NOT IN"))).toBe(true);
    expect(seen.bindings).toEqual(expect.arrayContaining(['ai_handled', 'ai_transferred']));
    expect(seen.sql.some((q) => q.includes('jsonb_object_keys') && q.includes("LIKE 'relay\\_%'"))).toBe(true);
  });

  test('staff talk needs no answered_by (empty when the caller hangs up first)', () => {
    expect(seen.where.filter(([col]) => col === 'answered_by')).toEqual([['answered_by', 'voicemail']]); // the message branch only
    expect(seen.sql.some((q) => q.includes("forward_acceptance'->>'accepted_at', metadata->'conference_path'->>'accepted_at') IS NULL OR"))).toBe(true);
  });

  test('a conference-path acceptance counts as the staff press 1 when the forward stamp is missing', () => {
    const talk = seen.sql.find((q) => q.includes('make_interval'));
    expect(talk).toContain("metadata->'conference_path'->>'accepted_at'");
  });

  test('staff talk time runs from the staff press 1 to the recorded end', () => {
    expect(seen.sql.some((q) => q.includes("forward_acceptance'->>'accepted_at'") && q.includes("(metadata->>'ended_at')::timestamptz"))).toBe(true);
  });

  test('a phone carrier greeting is no message from the caller', () => {
    expect(seen.sql).toContain("COALESCE(transcription, '') !~* ?");
    const pattern = new RegExp(seen.bindings.find((b) => typeof b === 'string' && b.includes('automated voice messaging')), 'i');
    expect(pattern.test("Your call has been forwarded to an automated voice messaging system. ########## is not available.")).toBe(true);
    expect(pattern.test("Your call has been forwarded to voicemail. The person you're trying to reach is not available. At the tone, please record your message.")).toBe(true);
    expect(pattern.test('Hi, this is a homeowner in Venice, I have ants in the kitchen, please call me back.')).toBe(false);
  });

  test('a Sandy sandbox or tech-voice row is never caller history', () => {
    expect(seen.sql.filter((q) => q === "COALESCE(??, '') <> ?")).toHaveLength(2);
    expect(seen.bindings).toEqual(expect.arrayContaining(['source']));
  });

  test('only inbound history counts (a callback caller is on a lead already)', () => {
    expect(seen.sql.some((q) => q.includes('to_phone'))).toBe(false);
  });

});

test('withinLimit answers the fallback once the read runs past 1.5 s', async () => {
  jest.useFakeTimers();
  try {
    const pending = withinLimit(new Promise(() => {}), 'fallback');
    await jest.advanceTimersByTimeAsync(1600);
    await expect(pending).resolves.toBe('fallback');
    await expect(withinLimit(Promise.resolve('fast'), 'fallback')).resolves.toBe('fast');
  } finally {
    jest.useRealTimers();
  }
});

test('callerKey matches phoneKeySql for stored US numbers', () => {
  expect(callerKey('+19415550101')).toBe('19415550101');
  expect(callerKey('(941) 555-0101')).toBe('19415550101');
  expect(callerKey('9415550101')).toBe('19415550101');
});

test('a connection that does not come within 1.5 s: the request is aborted and no statement runs', async () => {
  jest.useFakeTimers();
  try {
    let rejectAcquire;
    const read = jest.fn();
    const abort = fakePool((ab) => ({ promise: new Promise((_ok, bad) => { rejectAcquire = bad; }), abort: jest.fn(() => { ab(); rejectAcquire(new Error('aborted')); }) }));
    const pending = onBoundedConnection(read);
    await jest.advanceTimersByTimeAsync(1600);
    await expect(pending).resolves.toBe('timeout');
    expect(abort).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(db.client.releaseConnection).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test('the inbound history read uses the indexed last-10 expression', () => {
  const seen = fakeDb();
  rememberedRows(callerKey(CALLER));
  expect(seen.sql).toContain("right(regexp_replace(from_phone, '\\D', '', 'g'), 10) = ?");
  expect(seen.bindings).toContain('9415550101');
});

describe('knownCallerWithinLimit (bounded read)', () => {
  function builderAnswering(answer) {
    const b = {};
    for (const m of ['select', 'whereNull', 'whereRaw', 'where', 'connection', 'timeout']) b[m] = jest.fn(() => b);
    b.limit = jest.fn(() => Promise.resolve(answer));
    b.first = jest.fn(() => Promise.resolve(answer));
    return b;
  }

  test('the customer read runs on the bounded connection with the time left', async () => {
    fakePool();
    const b = builderAnswering([{ id: 'c1' }]);
    db.mockImplementation(() => b);
    await expect(knownCallerWithinLimit(CALLER)).resolves.toBe(true);
    expect(b.connection).toHaveBeenCalledWith('conn-1');
    expect(b.timeout).toHaveBeenCalledWith(expect.any(Number), { cancel: true });
    expect(db.client.releaseConnection).toHaveBeenCalledWith('conn-1');
  });

  test('a customer read past the limit counts as known (no challenge)', async () => {
    jest.useFakeTimers();
    try {
      fakePool();
      const b = builderAnswering([]);
      b.limit = jest.fn(() => new Promise(() => {}));
      db.mockImplementation(() => b);
      const pending = knownCallerWithinLimit(CALLER);
      await jest.advanceTimersByTimeAsync(1600);
      await expect(pending).resolves.toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
