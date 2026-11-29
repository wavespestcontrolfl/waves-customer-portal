jest.mock('../config/locations', () => ({
  WAVES_LOCATIONS: [{
    id: 'bradenton',
    name: 'Lakewood Ranch',
    googleLocationResourceName: 'accounts/1/locations/2',
    googlePlaceId: 'place-1',
  }],
}));
jest.mock('../config/models', () => ({ FLAGSHIP: 'test-flagship' }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn() }));
// Advisory-lock helper needs a real pg pool — model it as pass-through; the
// degraded-alert dedupe under test is the 24h notification check inside it.
jest.mock('../utils/cron-lock', () => ({ runExclusive: async (name, fn) => fn() }));

function createDbMock(initialRows = {}) {
  const state = {
    rows: {
      google_reviews: [],
      customers: [],
      ...initialRows,
    },
    inserts: [],
    updates: [],
  };

  function matchesWhere(row, whereObj = {}) {
    return Object.entries(whereObj).every(([key, value]) => row[key] === value);
  }

  // Recognized raw clauses → row predicates. Anything unrecognized keeps the
  // historical pass-through (no filter), so unrelated raw SQL stays inert.
  function rawFilterFor(sql, bindings = []) {
    if (typeof sql !== 'string') return null;
    if (sql.includes('LOWER(reviewer_name) = LOWER(?)')) {
      const name = String(bindings[0] || '').toLowerCase();
      return row => String(row.reviewer_name || '').toLowerCase() === name;
    }
    if (sql.includes('LOWER(TRIM(first_name)) = LOWER(?) OR')) {
      const first = String(bindings[0] || '').trim().toLowerCase();
      const leading = String(bindings[1] || '').trim().toLowerCase();
      return row => {
        const fn = String(row.first_name || '').trim().toLowerCase();
        return fn === first || fn === leading;
      };
    }
    // Full-name clause BEFORE the last-name clause — the full-name SQL also
    // ends with the last-name substring, so specificity order matters.
    if (sql.includes("first_name || ' ' || COALESCE(last_name")) {
      const name = String(bindings[0] || '').trim().toLowerCase();
      return row => `${row.first_name || ''} ${row.last_name || ''}`.trim().toLowerCase() === name;
    }
    if (sql.includes("COALESCE(last_name, ''))) = LOWER(?)")) {
      const last = String(bindings[0] || '').trim().toLowerCase();
      return row => String(row.last_name || '').trim().toLowerCase() === last;
    }
    if (sql.includes("reviewer_name IS NULL OR reviewer_name != '_stats'")) {
      return row => row.reviewer_name == null || row.reviewer_name !== '_stats';
    }
    // _closeRemovalAlerts' selection of removal rows at a location whose
    // reviewIds are all inside the covering set.
    const meta = row => (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || {});
    if (sql.includes("metadata->>'reason' = 'reviews_missing'")) return row => meta(row).reason === 'reviews_missing';
    if (sql.includes("metadata->>'locationId' = ?")) return row => meta(row).locationId === bindings[0];
    if (sql.includes("jsonb_exists_any(metadata->'reviewIds', ?::text[])")) {
      const restored = bindings[0];
      return row => Array.isArray(meta(row).reviewIds) && meta(row).reviewIds.some(id => restored.includes(id));
    }
    // ...and none of the reviews it names is still missing right now (a review
    // with no row counts as not missing).
    if (sql.includes('NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(metadata->\'reviewIds\')')) {
      return row => !(meta(row).reviewIds || []).some(id => (state.rows.google_reviews.find(g => String(g.id) === String(id)) || {}).missing_since != null);
    }
    if (sql.includes("?::jsonb @> (metadata->'reviewIds')")) {
      const covering = JSON.parse(bindings[0]);
      return row => Array.isArray(meta(row).reviewIds) && meta(row).reviewIds.every(id => covering.includes(id));
    }
    if (sql.includes('publish_claimed_until IS NULL OR publish_claimed_until <')) {
      const cutoff = new Date(bindings[0]);
      return row => row.publish_claimed_until == null || new Date(row.publish_claimed_until) < cutoff;
    }
    if (sql.includes('review_created_at IS NULL OR review_created_at <')) {
      const cutoff = new Date(bindings[0]);
      return row => row.review_created_at == null || new Date(row.review_created_at) < cutoff;
    }
    return null;
  }

  function makeQuery(table) {
    const query = {
      _table: table,
      _where: {},
      _whereNull: null,
      _limit: null,
      _rawFilters: [],
      where(arg, value) {
        if (typeof arg === 'function') {
          // Grouped builder — the customer name match uses
          // .where(fn){ .where(fn){ AND raw filters } .orWhereRaw(...) }.
          // Model it as: group passes when ANY of its OR branches passes,
          // where each branch is the AND of its own raw filters.
          const group = { _branches: [], _current: [] };
          const branchApi = {
            where(fn2, val2) {
              if (typeof fn2 === 'function') fn2.call(branchApi);
              else if (typeof fn2 === 'string' && arguments.length >= 2) {
                group._current.push(row => row[fn2] === val2);
              }
              return branchApi;
            },
            whereRaw(sql, bindings) {
              const f = rawFilterFor(sql, bindings);
              if (f) group._current.push(f);
              return branchApi;
            },
            orWhereRaw(sql, bindings) {
              group._branches.push(group._current);
              group._current = [];
              const f = rawFilterFor(sql, bindings);
              if (f) group._current.push(f);
              return branchApi;
            },
            orWhereNull(column) {
              group._branches.push(group._current);
              group._current = [row => row[column] == null];
              return branchApi;
            },
          };
          arg.call(branchApi);
          group._branches.push(group._current);
          this._rawFilters.push(row => group._branches.some(branch => branch.every(f => f(row))));
        } else if (arg && typeof arg === 'object') {
          Object.assign(this._where, arg);
        } else if (typeof arg === 'string' && arguments.length === 3) {
          const op = value;
          const compareValue = arguments[2];
          if (op === '!=') this._whereNot = { ...(this._whereNot || {}), [arg]: compareValue };
          else if (op === '<') this._rawFilters.push(row => row[arg] != null && new Date(row[arg]) < new Date(compareValue));
          else if (op === '>') this._rawFilters.push(row => row[arg] != null && new Date(row[arg]) > new Date(compareValue));
          else if (op === '>=') this._rawFilters.push(row => row[arg] != null && new Date(row[arg]) >= new Date(compareValue));
          else if (op === '<=') this._rawFilters.push(row => row[arg] != null && new Date(row[arg]) <= new Date(compareValue));
          else this._where[arg] = compareValue;
        } else if (typeof arg === 'string' && arguments.length >= 2) {
          this._where[arg] = value;
        }
        return this;
      },
      whereRaw(sql, bindings = []) {
        const f = rawFilterFor(sql, bindings);
        if (f) this._rawFilters.push(f);
        return this;
      },
      // Every column, not only the last: a query can chain several.
      whereNull(column) { this._whereNull = column; this._rawFilters.push(row => row[column] == null); return this; },
      whereNotNull(column) { this._rawFilters.push(row => row[column] != null); return this; },
      whereIn(column, values) { this._rawFilters.push(row => values.includes(row[column])); return this; },
      whereNot(arg, value) {
        this._whereNot = { ...(this._whereNot || {}), ...(arg && typeof arg === 'object' ? arg : { [arg]: value }) };
        return this;
      },
      forUpdate() { return this; },
      select() { return this; },
      orderBy() { return this; },
      limit(n) { this._limit = n; return this; },
      async first() {
        const rows = state.rows[this._table] || [];
        const hit = rows
          .filter(row => matchesWhere(row, this._where))
          .filter(row => this._rawFilters.every(fn => fn(row)))
          .filter(row => !this._whereNull || row[this._whereNull] == null)
          .find(row => !this._whereNot || Object.entries(this._whereNot).every(([key, value]) => row[key] !== value));
        // A snapshot, as knex returns: a later UPDATE must not mutate the
        // row a caller read earlier (the edit reconcile compares the two).
        return hit ? { ...hit } : null;
      },
      insert(record) {
        // created_at mirrors the DB column default — the degraded-sync
        // dedupe reads it back.
        const row = { id: record.id || `${table}-${state.inserts.length + 1}`, created_at: new Date(), ...record };
        state.rows[table] = state.rows[table] || [];
        // Mirror the google_reviews.google_review_id unique constraint: a
        // plain insert of a duplicate id fails with Postgres 23505 (the
        // overlapping-runner race under test); onConflict().merge() keeps
        // its upsert semantics.
        const duplicate = table === 'google_reviews' && record.google_review_id
          && state.rows[table].some(r => r.google_review_id === record.google_review_id);
        if (!duplicate) {
          state.rows[table].push(row);
          state.inserts.push({ table, row });
        }
        return {
          returning: async (cols) => {
            if (duplicate) {
              const err = new Error('duplicate key value violates unique constraint "google_reviews_google_review_id_unique"');
              err.code = '23505';
              throw err;
            }
            if (Array.isArray(cols)) return [Object.fromEntries(cols.map(c => [c, row[c]]))];
            return [{ id: row.id }];
          },
          onConflict: () => ({
            merge: async (mergeRecord = {}) => {
              const existing = state.rows[table].find(r => r.google_review_id === row.google_review_id);
              if (existing && existing !== row) Object.assign(existing, mergeRecord);
              return [];
            },
          }),
        };
      },
      async update(record, returning) {
        const rows = (state.rows[this._table] || [])
          .filter(row => matchesWhere(row, this._where))
          .filter(row => this._rawFilters.every(fn => fn(row)))
          .filter(row => !this._whereNull || row[this._whereNull] == null)
          .filter(row => !this._whereNot || Object.entries(this._whereNot).every(([key, value]) => row[key] !== value));
        rows.forEach(row => {
          const rec = { ...record };
          // GREATEST(COALESCE(col, epoch), ?) — the monotonic liveness
          // write: apply the bound value only when it advances the column.
          for (const [key, val] of Object.entries(rec)) {
            if (val && typeof val === 'object' && typeof val.__raw === 'string' && val.__raw.includes('GREATEST')) {
              const bound = new Date(val.__bindings?.[0] || 0);
              const cur = row[key] ? new Date(row[key]) : new Date(0);
              rec[key] = bound > cur ? val.__bindings[0] : row[key];
            }
            // The resolution form: a quiet fall-off close takes the new closer's words, any other keeps its own.
            if (val && typeof val === 'object' && typeof val.__raw === 'string' && val.__raw.startsWith('CASE WHEN done_by = ')) {
              rec[key] = row.done_by === 'quiet-72h' ? val.__bindings[0] : (row[key] ?? val.__bindings[1]);
            }
            // doneColumns' keepExisting form: COALESCE(col, ?) keeps a value already there.
            if (val && typeof val === 'object' && typeof val.__raw === 'string' && val.__raw.startsWith(`COALESCE(${key},`)) {
              rec[key] = row[key] ?? val.__bindings[0];
            }
          }
          Object.assign(row, rec);
          state.updates.push({ table, id: row.id, record: rec });
        });
        if (returning) {
          return rows.map(row => Object.fromEntries(returning.map(col => [col, row[col]])));
        }
        return rows.length;
      },
      then(resolve, reject) {
        const rows = (state.rows[this._table] || [])
          .filter(row => matchesWhere(row, this._where))
          .filter(row => this._rawFilters.every(fn => fn(row)))
          .filter(row => !this._whereNot || Object.entries(this._whereNot).every(([key, value]) => row[key] !== value))
          .filter(row => !this._whereNull || row[this._whereNull] == null);
        return Promise.resolve(this._limit ? rows.slice(0, this._limit) : rows).then(resolve, reject);
      },
    };
    return query;
  }

  const db = jest.fn(makeQuery);
  // Real Date, not a sentinel string — the missing-review reconcile compares
  // synced_at against the sync start time.
  db.fn = { now: jest.fn(() => new Date()) };
  db.raw = (sql, bindings = []) => ({ __raw: sql, __bindings: bindings });
  // Snapshot-rollback transaction: a throw inside the callback restores all
  // table state, mirroring the claim+alert atomicity under test.
  db.transaction = async (fn) => {
    const snapshot = JSON.parse(JSON.stringify(state.rows));
    try {
      return await fn(db);
    } catch (err) {
      for (const key of Object.keys(state.rows)) delete state.rows[key];
      Object.assign(state.rows, snapshot);
      throw err;
    }
  };
  db.__state = state;
  return db;
}

function jsonResponse(body) {
  return {
    ok: true,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

describe('Google Business review sync', () => {
  let db;
  let service;

  beforeEach(() => {
    jest.resetModules();
    process.env.GOOGLE_MAPS_API_KEY = 'maps-key';
    db = createDbMock();
    jest.doMock('../models/db', () => db);
    service = require('../services/google-business');
    // The mock db cannot run openToCloser's person-done OR-group (its SQL is
    // asserted with ringOverdueBell's in admin-alert-names-text.test.js); an
    // open-rows-only stand-in keeps what these tests read: which removal rows close.
    jest.spyOn(require('../services/notification-service')._private, 'openToCloser').mockImplementation(q => q.whereNull('done_at'));
    service._clients = {};
    service._getClient = jest.fn(async () => ({}));
    service._getHeaders = jest.fn(async () => ({ Authorization: 'Bearer test' }));
    service._reviewRetryDelaysMs = [0, 0]; // keep the reviews.list backoff instant
  });

  afterEach(() => {
    delete global.fetch;
    delete process.env.GOOGLE_MAPS_API_KEY;
  });

  test('replyToReview flags ambiguous mutation outcomes: transport rejection and 2xx-unparseable body carry e.transport; HTTP rejection does not (codex r64/r65)', async () => {
    global.fetch = jest.fn(async () => { throw new Error('fetch failed: ECONNRESET'); });
    await expect(service.replyToReview('accounts/1/locations/2/reviews/rev-1', 'Thanks.', 'sarasota')).rejects.toMatchObject({ transport: true });
    global.fetch = jest.fn(async () => { const e = new TypeError('fetch failed'); e.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); throw e; });
    await expect(service.replyToReview('accounts/1/locations/2/reviews/rev-1', 'Thanks.', 'sarasota')).rejects.toMatchObject({ transport: true });
    // codex r72: pre-send failures (DNS, refused, TLS) never reached Google → plain retryable failures.
    for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
      global.fetch = jest.fn(async () => { const e = new TypeError('fetch failed'); e.cause = Object.assign(new Error(`${code} mybusiness.googleapis.com`), { code }); throw e; });
      const pre = await service.replyToReview('accounts/1/locations/2/reviews/rev-1', 'Thanks.', 'sarasota').catch((err) => err);
      expect(pre.transport).toBeUndefined();
    }
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<html>ok</html>' }));
    await expect(service.replyToReview('accounts/1/locations/2/reviews/rev-1', 'Thanks.', 'sarasota')).rejects.toMatchObject({ transport: true });
    global.fetch = jest.fn(async () => ({ ok: false, status: 429, headers: { get: () => 'application/json' }, text: async () => '{"error":"quota"}' }));
    const err = await service.replyToReview('accounts/1/locations/2/reviews/rev-1', 'Thanks.', 'sarasota').catch((e) => e);
    expect(err.message).toMatch(/429/);
    expect(err.transport).toBeUndefined();
  });

  test('a refused reply delete (Retract) names the status and Google\'s status word, never the response text', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 404, headers: { get: () => 'application/json' }, text: async () => '{"error":{"code":404,"message":"No reply \'Thanks Dana W.\' on this review","status":"NOT_FOUND"}}' }));
    const err = await service.deleteReply('accounts/1/locations/2/reviews/rev-1', 'sarasota').catch((e) => e);
    expect(err).toMatchObject({ message: 'GBP deleteReply 404 NOT_FOUND', googleStatus: 404 });
    global.fetch = jest.fn(async () => ({ ok: false, status: 500, headers: { get: () => 'text/html' }, text: async () => { throw new Error('socket hang up'); } }));
    await expect(service.deleteReply('accounts/1/locations/2/reviews/rev-1', 'sarasota')).rejects.toMatchObject({ message: 'GBP deleteReply 500', googleStatus: 500 });
  });

  test('the GBP name step never replaces a name the publisher saved after the step read the rows', async () => {
    const created = '2026-11-18T15:00:00.000Z';
    db.__state.rows.google_reviews.push(
      { id: 'r-raced', reviewer_name: 'Dana W.', star_rating: 5, review_text: 'Great service', review_created_at: created, location_id: 'bradenton', gbp_review_name: null },
      { id: 'r-free', reviewer_name: 'Lee K.', star_rating: 5, review_text: 'Very thorough', review_created_at: created, location_id: 'bradenton', gbp_review_name: null },
    );
    const [raced, free] = db.__state.rows.google_reviews;
    service.getAllLocationReviews = jest.fn(async () => {
      // The publisher saves its match while this step waits on Google's list.
      raced.gbp_review_name = 'accounts/1/locations/2/reviews/publisher-match';
      return [
        { name: 'accounts/1/locations/2/reviews/sync-match', reviewer: { displayName: 'Dana W.' }, starRating: 'FIVE', comment: 'Great service', createTime: created },
        { name: 'accounts/1/locations/2/reviews/lee', reviewer: { displayName: 'Lee K.' }, starRating: 'FIVE', comment: 'Very thorough', createTime: created },
      ];
    });
    await service._resolveGbpResourceNames();
    expect(raced.gbp_review_name).toBe('accounts/1/locations/2/reviews/publisher-match');
    expect(free.gbp_review_name).toBe('accounts/1/locations/2/reviews/lee');
    expect(service.getAllLocationReviews).toHaveBeenCalledWith('accounts/1/locations/2', 'bradenton', 50);
    const lines = require('../services/logger').info.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('Resolved GBP resource name'));
    expect(lines).toEqual(['[gbp] Resolved GBP resource name for review r-free: accounts/1/locations/2/reviews/lee']);
  });

  test('_resolveGbpResourceNames enforces pageSize 50, skips removed/claimed/mismatched/ambiguous rows, and tie-breaks textless reviews by exact second', async () => {
    const t1 = '2026-11-18T10:00:00.000Z';
    const t2 = '2026-11-18T14:00:00.000Z';
    db.__state.rows.google_reviews.push(
      // Live review with extra whitespace — matches normalized comment
      { id: 'r-norm', reviewer_name: 'Pat Norm', star_rating: 5, review_text: 'Great   work ', review_created_at: t1, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
      // Removed review — must be skipped
      { id: 'r-removed', reviewer_name: 'Gone G.', star_rating: 5, review_text: 'Nice', review_created_at: t1, location_id: 'bradenton', gbp_review_name: null, missing_since: '2026-11-19T00:00:00.000Z' },
      // Mismatched rating — must not match
      { id: 'r-badstar', reviewer_name: 'Star M.', star_rating: 5, review_text: 'Solid', review_created_at: t1, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
      // Mismatched text — must not match
      { id: 'r-badtext', reviewer_name: 'Text M.', star_rating: 5, review_text: 'Loved it', review_created_at: t1, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
      // Two textless reviews by same reviewer on same day at different timestamps — exact-second tie-break resolves both
      { id: 'r-tl-1', reviewer_name: 'Sam Textless', star_rating: 5, review_text: null, review_created_at: t1, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
      { id: 'r-tl-2', reviewer_name: 'Sam Textless', star_rating: 5, review_text: '', review_created_at: t2, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
      // Ambiguous multi-match: two identical local rows matching one GBP review
      { id: 'r-amb-1', reviewer_name: 'Dup Local', star_rating: 5, review_text: 'Awesome', review_created_at: t1, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
      { id: 'r-amb-2', reviewer_name: 'Dup Local', star_rating: 5, review_text: 'Awesome', review_created_at: t2, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
      // Ambiguous multi-match: one local row matching two identical GBP reviews
      { id: 'r-amb-gbp', reviewer_name: 'Dup Gbp', star_rating: 5, review_text: 'Awesome', review_created_at: t1, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
      // Already claimed GBP name on another row — must not double-claim
      { id: 'r-owner', reviewer_name: 'Claimed C.', star_rating: 5, review_text: 'Owned', review_created_at: t1, location_id: 'bradenton', gbp_review_name: 'accounts/1/locations/2/reviews/already-owned', missing_since: null },
      { id: 'r-steal', reviewer_name: 'Claimed C.', star_rating: 5, review_text: 'Owned', review_created_at: t1, location_id: 'bradenton', gbp_review_name: null, missing_since: null },
    );

    service.getAllLocationReviews = jest.fn(async () => [
      { name: 'accounts/1/locations/2/reviews/norm', reviewer: { displayName: 'pat norm' }, starRating: 'FIVE', comment: 'Great work', createTime: '2026-11-18T10:05:00.000Z' },
      { name: 'accounts/1/locations/2/reviews/removed', reviewer: { displayName: 'Gone G.' }, starRating: 'FIVE', comment: 'Nice', createTime: t1 },
      { name: 'accounts/1/locations/2/reviews/badstar', reviewer: { displayName: 'Star M.' }, starRating: 'FOUR', comment: 'Solid', createTime: t1 },
      { name: 'accounts/1/locations/2/reviews/badtext', reviewer: { displayName: 'Text M.' }, starRating: 'FIVE', comment: 'Different comment', createTime: t1 },
      { name: 'accounts/1/locations/2/reviews/tl-1', reviewer: { displayName: 'Sam Textless' }, starRating: 'FIVE', comment: '', createTime: '2026-11-18T10:00:00.456Z' },
      { name: 'accounts/1/locations/2/reviews/tl-2', reviewer: { displayName: 'Sam Textless' }, starRating: 'FIVE', comment: null, createTime: '2026-11-18T14:00:00.789Z' },
      { name: 'accounts/1/locations/2/reviews/amb-local', reviewer: { displayName: 'Dup Local' }, starRating: 'FIVE', comment: 'Awesome', createTime: t1 },
      { name: 'accounts/1/locations/2/reviews/amb-gbp-1', reviewer: { displayName: 'Dup Gbp' }, starRating: 'FIVE', comment: 'Awesome', createTime: t1 },
      { name: 'accounts/1/locations/2/reviews/amb-gbp-2', reviewer: { displayName: 'Dup Gbp' }, starRating: 'FIVE', comment: 'Awesome', createTime: t2 },
      { name: 'accounts/1/locations/2/reviews/already-owned', reviewer: { displayName: 'Claimed C.' }, starRating: 'FIVE', comment: 'Owned', createTime: t1 },
    ]);

    await service._resolveGbpResourceNames();

    expect(service.getAllLocationReviews).toHaveBeenCalledWith('accounts/1/locations/2', 'bradenton', 50);
    const byId = Object.fromEntries(db.__state.rows.google_reviews.map((r) => [r.id, r.gbp_review_name]));
    expect(byId['r-norm']).toBe('accounts/1/locations/2/reviews/norm');
    expect(byId['r-removed']).toBeNull();
    expect(byId['r-badstar']).toBeNull();
    expect(byId['r-badtext']).toBeNull();
    expect(byId['r-tl-1']).toBe('accounts/1/locations/2/reviews/tl-1');
    expect(byId['r-tl-2']).toBe('accounts/1/locations/2/reviews/tl-2');
    expect(byId['r-amb-1']).toBeNull();
    expect(byId['r-amb-2']).toBeNull();
    expect(byId['r-amb-gbp']).toBeNull();
    expect(byId['r-steal']).toBeNull();
    expect(byId['r-owner']).toBe('accounts/1/locations/2/reviews/already-owned');
  });

  describe('getReviews transient retry', () => {
    const failRes = (status) => ({ ok: false, status, headers: { get: () => 'application/json' }, text: async () => `{"error":{"status":"E${status}"}}` });
    const loc = 'accounts/1/locations/2';

    test('503 then 200 returns the data after two fetches without throwing', async () => {
      global.fetch = jest.fn()
        .mockResolvedValueOnce(failRes(503))
        .mockResolvedValueOnce(jsonResponse({ reviews: [{ name: 'r1' }] }));
      await expect(service.getReviews(loc, 'bradenton')).resolves.toEqual({ reviews: [{ name: 'r1' }] });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    test('503 on every attempt throws the unchanged message after three fetches', async () => {
      global.fetch = jest.fn(async () => failRes(503));
      await expect(service.getReviews(loc, 'bradenton')).rejects.toThrow(/^GBP getReviews 503$/);
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    test('403 throws immediately after one fetch', async () => {
      global.fetch = jest.fn(async () => failRes(403));
      await expect(service.getReviews(loc, 'bradenton')).rejects.toMatchObject({ message: 'GBP getReviews 403', googleStatus: 403 });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('an error body that cannot be read keeps Google\'s status on the error', async () => {
      global.fetch = jest.fn(async () => ({ ...failRes(403), text: async () => { throw new Error('socket hang up'); } }));
      await expect(service.getReviews(loc, 'bradenton')).rejects.toMatchObject({ message: 'GBP getReviews 403', googleStatus: 403 });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('the error message keeps Google\'s status word and never the response text (it can quote a reviewer)', async () => {
      const body = '{"error":{"code":404,"message":"No review by Dana W. saying great service","status":"NOT_FOUND"}}';
      global.fetch = jest.fn(async () => ({ ...failRes(404), text: async () => body }));
      const err = await service.getReviews(loc, 'bradenton').catch((e) => e);
      expect(err).toMatchObject({ message: 'GBP getReviews 404 NOT_FOUND', googleStatus: 404 });
      global.fetch = jest.fn(async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{"reviews":[{"reviewer":{"displayName":"Dana W."}' }));
      const bad = await service.getReviews(loc, 'bradenton').catch((e) => e);
      expect(bad.message).toBe('GBP getReviews returned malformed JSON (status 200)');
      global.fetch = jest.fn(async () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<p>Dana W. said great service</p>' }));
      const html = await service.getReviews(loc, 'bradenton').catch((e) => e);
      expect(html.message).toBe('GBP getReviews returned non-JSON response (status 200, content-type text/html)');
    });

    test('a signal that aborts during the backoff throws and starts no further fetch', async () => {
      service._reviewRetryDelaysMs = [60000, 60000];
      const ac = new AbortController();
      global.fetch = jest.fn(async () => failRes(503));
      const p = service.getReviews(loc, 'bradenton', 50, null, { signal: ac.signal });
      await new Promise(r => setImmediate(r));
      ac.abort();
      await expect(p).rejects.toThrow(/aborted/);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('a signal already aborted when the retry wait starts does not fetch again', async () => {
      const ac = new AbortController();
      global.fetch = jest.fn(async () => { ac.abort(); return failRes(503); });
      await expect(service.getReviews(loc, 'bradenton', 50, null, { signal: ac.signal })).rejects.toThrow(/aborted/);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  test('paginates GBP reviews and upserts each page by GBP resource name', async () => {
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      if (String(url).includes('pageToken=next-page')) {
        return jsonResponse({ reviews: [{
          name: 'accounts/1/locations/2/reviews/rev-2',
          reviewer: { displayName: 'Jane Roe' },
          starRating: 'FOUR',
          comment: 'Good visit',
          createTime: '2026-05-24T12:00:00Z',
        }] });
      }
      return jsonResponse({
        reviews: [{
          name: 'accounts/1/locations/2/reviews/rev-1',
          reviewer: { displayName: 'John Doe' },
          starRating: 'FIVE',
          comment: 'Great work',
          createTime: '2026-05-25T12:00:00Z',
        }],
        nextPageToken: 'next-page',
      });
    });

    const result = await service.syncAllReviews();

    expect(result.sources).toEqual({ 'bradenton': 'gbp' });
    expect(result.synced).toBe(2);
    expect(db.__state.rows.google_reviews).toEqual(expect.arrayContaining([
      expect.objectContaining({ gbp_review_name: 'accounts/1/locations/2/reviews/rev-1', reviewer_name: 'John Doe', star_rating: 5 }),
      expect.objectContaining({ gbp_review_name: 'accounts/1/locations/2/reviews/rev-2', reviewer_name: 'Jane Roe', star_rating: 4 }),
    ]));
  });

  test('one review row failing to store does not abort the location: the rest sync, reconcile is skipped, the alert names the row error', async () => {
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [
        { name: 'accounts/1/locations/2/reviews/rev-bad', reviewer: { displayName: 'Reviewer Alpha' }, starRating: 'FIVE', comment: 'Superb', createTime: '2026-05-26T19:52:51Z' },
        { name: 'accounts/1/locations/2/reviews/rev-ok', reviewer: { displayName: 'Reviewer Beta' }, starRating: 'FIVE', comment: 'Great', createTime: '2026-05-14T01:22:29Z' },
      ] });
    });
    const realUpsert = service._upsertGbpReview.bind(service);
    const upsert = jest.spyOn(service, '_upsertGbpReview').mockImplementation(async (normalized, ...rest) => {
      if (normalized.gbp_review_name.endsWith('rev-bad')) {
        throw new Error('update "google_reviews" set "google_review_id" = $1 - duplicate key value violates unique constraint "google_reviews_google_review_id_unique"');
      }
      return realUpsert(normalized, ...rest);
    });
    const reconcile = jest.spyOn(service, '_reconcileMissingReviews').mockResolvedValue({ ok: true });
    const degraded = jest.spyOn(service, '_notifyDegradedSync').mockResolvedValue();
    const places = jest.spyOn(service, '_syncPlacesReviewSampleForLocation');

    const result = await service.syncAllReviews();

    expect(result.sources).toEqual({ bradenton: 'gbp' });
    expect(result.synced).toBe(1);
    expect(db.__state.rows.google_reviews).toEqual(expect.arrayContaining([
      expect.objectContaining({ gbp_review_name: 'accounts/1/locations/2/reviews/rev-ok', reviewer_name: 'Reviewer Beta' }),
    ]));
    // No Places fallback: the pull itself succeeded.
    expect(places).not.toHaveBeenCalled();
    // The failed row never advanced synced_at — reconcile runs for the rest of the location with that row excluded.
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ id: 'bradenton' }), expect.any(Date), { excludeReviewNames: ['accounts/1/locations/2/reviews/rev-bad'] });
    // The cause names the row, not only the error text (codex r10 P2).
    expect(result.errors).toEqual([expect.objectContaining({ source: 'gbp_row', error: expect.stringMatching(/1 of 2 review row\(s\) failed to store \(1 stored\) — first: accounts\/1\/locations\/2\/reviews\/rev-bad: /) })]);
    expect(degraded).toHaveBeenCalledWith(expect.objectContaining({ id: 'bradenton' }), expect.stringMatching(/^review upsert failed: 1 of 2 .*duplicate key value/), { reconcileFailed: false });
    // Alerted AFTER the reconcile, so the body can state its outcome truthfully.
    expect(reconcile.mock.invocationCallOrder[0]).toBeLessThan(degraded.mock.invocationCallOrder[0]);
    upsert.mockRestore(); reconcile.mockRestore(); degraded.mockRestore(); places.mockRestore();
  });

  test('a post-write side-effect failure is NOT a row storage failure: no gbp_row error, reconcile still runs', async () => {
    db.__state.rows.customers.push({ id: 'cust-1', first_name: 'Reviewer', last_name: 'Gamma', active: true, has_left_google_review: false });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [
        { name: 'accounts/1/locations/2/reviews/rev-3', reviewer: { displayName: 'Reviewer Gamma' }, starRating: 'FIVE', comment: 'Great', createTime: '2026-05-14T01:22:29Z' },
      ] });
    });
    const mark = jest.spyOn(service, '_markCustomerLeftReview').mockRejectedValue(new Error('suppression write failed'));
    const enrollReviewThankYou = jest.spyOn(require('../services/automation-enroll'), 'enrollReviewThankYou').mockResolvedValue({ enrolled: false, reason: 'error' });
    const reconcile = jest.spyOn(service, '_reconcileMissingReviews').mockResolvedValue({ ok: true });
    const degraded = jest.spyOn(service, '_notifyDegradedSync').mockResolvedValue();

    const result = await service.syncAllReviews();

    expect(mark).toHaveBeenCalled();
    // Independent side effects: the failed suppression mark must not skip the attribution-moment thank-you.
    expect(enrollReviewThankYou).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cust-1', source: 'google_review', reviewCreatedAt: '2026-05-14T01:22:29Z' }));
    expect(result.synced).toBe(1);
    // Surfaced, but not as a storage failure.
    // The first failure is the one reported; a RESOLVED failure marker from the enrollment helper counts too.
    expect(result.errors).toEqual([expect.objectContaining({ source: 'gbp_side_effect', error: expect.stringContaining('suppression write failed') })]);
    expect(enrollReviewThankYou).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(degraded).not.toHaveBeenCalled();
    expect(db.__state.rows.google_reviews).toEqual(expect.arrayContaining([
      expect.objectContaining({ gbp_review_name: 'accounts/1/locations/2/reviews/rev-3', customer_id: 'cust-1' }),
    ]));
    mark.mockRestore(); reconcile.mockRestore(); degraded.mockRestore(); enrollReviewThankYou.mockRestore();
  });

  test('row-specific failures never trip the breaker: every row is still visited and reconcile excludes the failed ones', async () => {
    const reviews = Array.from({ length: 5 }, (_, i) => ({
      name: `accounts/1/locations/2/reviews/rev-${i}`, reviewer: { displayName: `Reviewer ${i}` }, starRating: 'FIVE', comment: 'ok', createTime: '2026-05-14T01:22:29Z',
    }));
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews });
    });
    const dup = Object.assign(new Error('duplicate key value violates unique constraint "google_reviews_google_review_id_unique"'), { code: '23505' });
    const upsert = jest.spyOn(service, '_upsertGbpReview').mockRejectedValue(dup);
    const reconcile = jest.spyOn(service, '_reconcileMissingReviews').mockResolvedValue({ ok: true });
    const degraded = jest.spyOn(service, '_notifyDegradedSync').mockResolvedValue();
    const places = jest.spyOn(service, '_syncPlacesReviewSampleForLocation');

    const result = await service.syncAllReviews();

    expect(upsert).toHaveBeenCalledTimes(5);
    expect(result.sources).toEqual({ bradenton: 'gbp' });
    expect(places).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledWith(expect.anything(), expect.any(Date), { excludeReviewNames: reviews.map((r) => r.name) });
    expect(result.errors).toEqual([expect.objectContaining({ source: 'gbp_row', error: expect.stringContaining('5 of 5 review row(s) failed to store (0 stored)') })]);
    upsert.mockRestore(); reconcile.mockRestore(); degraded.mockRestore(); places.mockRestore();
  });

  test('three CONNECTION-class failures in a run trip the breaker (adjacent or not): the location aborts to the Places fallback with the error', async () => {
    const reviews = Array.from({ length: 6 }, (_, i) => ({
      name: `accounts/1/locations/2/reviews/rev-${i}`, reviewer: { displayName: `Reviewer ${i}` }, starRating: 'FIVE', comment: 'ok', createTime: '2026-05-14T01:22:29Z',
    }));
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews });
    });
    // A socket-level code (not a SQLSTATE) is connection-class too (pre-push audit r6);
    // intermittent: fail, store, fail, store, fail → three systemic failures
    // in the run trip the breaker even though none were adjacent (codex r4 P1).
    let calls = 0;
    const upsert = jest.spyOn(service, '_upsertGbpReview').mockImplementation(async () => {
      calls++;
      if (calls === 2 || calls === 4) return { id: `stored-${calls}`, inserted: calls === 2 };
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    });
    const reconcile = jest.spyOn(service, '_reconcileMissingReviews').mockResolvedValue({ ok: true });
    const degraded = jest.spyOn(service, '_notifyDegradedSync').mockResolvedValue();
    const places = jest.spyOn(service, '_syncPlacesReviewSampleForLocation').mockResolvedValue({ synced: 0, new: 0 });

    const result = await service.syncAllReviews();

    expect(upsert).toHaveBeenCalledTimes(5);
    expect(reconcile).not.toHaveBeenCalled();
    // The two rows stored before the trip are counted (codex r3 P2).
    expect(result.synced).toBe(2);
    expect(result.new).toBe(1);
    // A trip is a database-WRITE failure: it carries the row-failure source and
    // prefix so the alert and the health line never call it a pull failure (codex r5 P2).
    expect(result.errors).toEqual([expect.objectContaining({ source: 'gbp_row', error: expect.stringMatching(/^review upsert failed: 3 review rows failed on connection-class errors this run.*\(2 stored; last: read ECONNRESET\)/) })]);
    expect(degraded).toHaveBeenCalledWith(expect.objectContaining({ id: 'bradenton' }), expect.stringMatching(/^review upsert failed: 3 review rows failed on connection-class errors/));
    expect(places).toHaveBeenCalledTimes(1);
    // Two GBP rows stored and the sample landed nothing: the run is partial,
    // not "none" (codex r10 P2).
    expect(result.sources.bradenton).toBe('gbp_partial');
    upsert.mockRestore(); reconcile.mockRestore(); degraded.mockRestore(); places.mockRestore();
  });

  test('the "rows did not save" alert: stable title (24h dedupe key), plain body, raw error only in detail', async () => {
    const NotificationService = require('../services/notification-service');
    const notify = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValue(null);
    const loc = { id: 'bradenton', name: 'Parrish' };
    const cause = n => `review upsert failed: ${n} of 39 review row(s) failed to store (${39 - n} stored) — first: x: boom`;
    await service._notifyDegradedSync(loc, cause(1));
    db.__state.rows.notifications = [];
    await service._notifyDegradedSync(loc, cause(3));
    expect(notify.mock.calls[0][1]).toBe('Google reviews: some rows did not save at Parrish');
    expect(notify.mock.calls[1][1]).toBe(notify.mock.calls[0][1]);
    expect(notify.mock.calls[0][2]).toBe('The reviews on Google are fine. 1 stored copy did not save; Claude can check.');
    expect(notify.mock.calls[1][2]).toBe('The reviews on Google are fine. 3 stored copies did not save; Claude can check.');
    expect(notify.mock.calls[0][3].detail).toMatch(/boom/);
    expect(notify.mock.calls[0][2]).not.toMatch(/boom/);
    notify.mockRestore();
  });

  test('a breaker-trip alert says no Places fallback runs when GOOGLE_MAPS_API_KEY is unset (codex r10 P2)', async () => {
    const NotificationService = require('../services/notification-service');
    const notify = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValue(null);
    const trip = 'review upsert failed: 3 review rows failed on connection-class errors this run — aborting the location (2 stored; last: read ECONNRESET)';
    const loc = { id: 'bradenton', name: 'Bradenton' };
    const saved = process.env.GOOGLE_MAPS_API_KEY;
    delete process.env.GOOGLE_MAPS_API_KEY;
    await service._notifyDegradedSync(loc, trip);
    expect(notify.mock.calls[0][3].detail).toMatch(/no Places fallback is available \(GOOGLE_MAPS_API_KEY is not set\)/);
    expect(notify.mock.calls[0][3].detail).not.toMatch(/will attempt/);
    process.env.GOOGLE_MAPS_API_KEY = 'test-key';
    db.__state.rows.notifications = [];
    await service._notifyDegradedSync({ ...loc, id: 'sarasota', name: 'Sarasota' }, trip);
    expect(notify.mock.calls[1][3].detail).toMatch(/will attempt the Places sample fallback/);
    // A breaker trip before any row stored uses the `(0 stored; last: …)`
    // format — the body must not claim the stored reviews are current (codex r11 P2).
    db.__state.rows.notifications = [];
    await service._notifyDegradedSync({ ...loc, id: 'venice', name: 'Venice' }, trip.replace('(2 stored;', '(0 stored;'));
    expect(notify.mock.calls[2][3].detail).toMatch(/NO review from this pull was stored/);
    expect(notify.mock.calls[1][3].detail).toMatch(/The stored reviews are current/);
    if (saved === undefined) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = saved;
    notify.mockRestore();
  });

  test('a connection-class failure inside a post-write step counts toward the breaker (codex r5 P1)', async () => {
    const reviews = Array.from({ length: 6 }, (_, i) => ({
      name: `accounts/1/locations/2/reviews/rev-${i}`, reviewer: { displayName: `Reviewer ${i}` }, starRating: 'FIVE', comment: 'ok', createTime: '2026-05-14T01:22:29Z',
    }));
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews });
    });
    // Rows store, but the pool times out inside every post-write step: the
    // rows are durable (no rowFailures), yet the database is just as dead.
    let calls = 0;
    const upsert = jest.spyOn(service, '_upsertGbpReview').mockImplementation(async () => {
      calls++;
      const timeout = Object.assign(new Error('Knex: Timeout acquiring a connection. The pool is probably full.'), { name: 'KnexTimeoutError' });
      return { id: `stored-${calls}`, inserted: true, sideEffectError: timeout.message, systemicError: timeout };
    });
    const reconcile = jest.spyOn(service, '_reconcileMissingReviews').mockResolvedValue({ ok: true });
    const degraded = jest.spyOn(service, '_notifyDegradedSync').mockResolvedValue();
    const places = jest.spyOn(service, '_syncPlacesReviewSampleForLocation').mockResolvedValue({ synced: 0, new: 0 });

    const result = await service.syncAllReviews();

    expect(upsert).toHaveBeenCalledTimes(3);
    expect(reconcile).not.toHaveBeenCalled();
    expect(result.synced).toBe(3);
    expect(result.new).toBe(3);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'gbp_side_effect' }),
      expect.objectContaining({ source: 'gbp_row', error: expect.stringMatching(/^review upsert failed: 3 review rows failed on connection-class errors this run.*\(3 stored; last: Knex: Timeout/) }),
    ]));
    expect(places).toHaveBeenCalledTimes(1);
    upsert.mockRestore(); reconcile.mockRestore(); degraded.mockRestore(); places.mockRestore();
  });

  test('a breaker-trip partial store and its Places fallback count each review once (codex r6 P2)', async () => {
    const reviews = Array.from({ length: 6 }, (_, i) => ({
      name: `accounts/1/locations/2/reviews/rev-${i}`, reviewer: { displayName: `Reviewer ${i}` }, starRating: 'FIVE', comment: 'ok', createTime: '2026-05-14T01:22:29Z',
    }));
    // The two rows the GBP store lands before the trip (calls 2 and 4 →
    // rev-1 and rev-3), as the sample will find them: GBP-linked, same content.
    for (const i of [1, 3]) {
      db.__state.rows.google_reviews.push({
        id: `stored-${i + 1}`,
        google_review_id: `accounts/1/locations/2/reviews/rev-${i}`,
        gbp_review_name: `accounts/1/locations/2/reviews/rev-${i}`,
        location_id: 'bradenton',
        reviewer_name: `Reviewer ${i}`,
        star_rating: 5,
        review_text: 'ok',
        review_created_at: '2026-05-14T01:22:29Z',
      });
    }
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        // The sample carries both stored reviews plus one the GBP loop never reached.
        return { ok: true, json: async () => ({ reviews: [
          { authorAttribution: { displayName: 'Reviewer 1' }, rating: 5, text: { text: 'ok' }, publishTime: new Date((1778721749) * 1000).toISOString() },
          { authorAttribution: { displayName: 'Reviewer 3' }, rating: 5, text: { text: 'ok' }, publishTime: new Date((1778721749) * 1000).toISOString() },
          { authorAttribution: { displayName: 'Reviewer Fresh' }, rating: 5, text: { text: 'new' }, publishTime: new Date((1778800000) * 1000).toISOString() },
        ] }) };
      }
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews });
    });
    let calls = 0;
    const upsert = jest.spyOn(service, '_upsertGbpReview').mockImplementation(async () => {
      calls++;
      if (calls === 2 || calls === 4) return { id: `stored-${calls}`, inserted: calls === 2 };
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    });
    const reconcile = jest.spyOn(service, '_reconcileMissingReviews').mockResolvedValue({ ok: true });
    const degraded = jest.spyOn(service, '_notifyDegradedSync').mockResolvedValue();
    const unlinked = jest.spyOn(service, '_notifyUnlinkedReview').mockResolvedValue();
    const places = jest.spyOn(service, '_syncPlacesReviewSampleForLocation');

    const result = await service.syncAllReviews();

    expect(upsert).toHaveBeenCalledTimes(5);
    expect(reconcile).not.toHaveBeenCalled();
    // The fallback received the partial store's row ids and still updated those rows.
    expect(places).toHaveBeenCalledWith(expect.objectContaining({ id: 'bradenton' }), 'maps-key', expect.any(Array), expect.any(Array), new Set(['stored-2', 'stored-4']));
    await expect(places.mock.results[0].value).resolves.toEqual({ synced: 3, new: 1, alreadyCounted: 2 });
    expect(db.__state.updates.filter((u) => u.table === 'google_reviews' && ['stored-2', 'stored-4'].includes(u.id)).length).toBeGreaterThanOrEqual(2);
    // 2 stored by GBP + 1 the sample alone carried = 3, never 2 + 3.
    expect(result.synced).toBe(3);
    expect(result.new).toBe(2);
    expect(result.sources).toEqual({ bradenton: 'places_fallback' });
    expect(db.__state.rows.google_reviews.filter((r) => r.reviewer_name !== '_stats')).toHaveLength(3);
    upsert.mockRestore(); reconcile.mockRestore(); degraded.mockRestore(); unlinked.mockRestore(); places.mockRestore();
  });

  test('a real post-write connection failure is tagged systemic on the result; a row-specific one is only a side-effect error', async () => {
    const run = async (err) => {
      const result = { id: 'r1', inserted: false };
      // The reinstatement clear is the first post-write step: fail its UPDATE.
      const real = db.getMockImplementation();
      db.mockImplementationOnce((table) => { const q = real(table); q.update = async () => { throw err; }; return q; });
      await service._applyPostWriteSideEffects({ result, row: {}, normalized: { gbp_review_name: 'n' }, existing: { customer_id: null }, syncStart: new Date(), pendingRestoredNotifications: [], pendingUnlinkedNotifications: [] });
      return result;
    };
    const timeout = Object.assign(new Error('Knex: Timeout acquiring a connection'), { name: 'KnexTimeoutError' });
    const tagged = await run(timeout);
    expect(tagged.sideEffectError).toBe(timeout.message);
    expect(tagged.systemicError).toBe(timeout);
    const rowErr = Object.assign(new Error('invalid input syntax'), { code: '22P02' });
    const untagged = await run(rowErr);
    expect(untagged.sideEffectError).toBe(rowErr.message);
    expect(untagged.systemicError).toBeUndefined();
    // DNS / route failures are connection-wide too (codex r7 P1): a host that
    // does not resolve or route fails every row the same way.
    for (const dead of [
      Object.assign(new Error('getaddrinfo ENOTFOUND postgres.railway.internal'), { code: 'ENOTFOUND' }),
      Object.assign(new Error('connect ENETUNREACH 10.0.0.5:5432'), { code: 'ENETUNREACH' }),
      new Error('getaddrinfo EAI_AGAIN postgres.railway.internal'),
      Object.assign(new Error('resolver failure'), { code: 'EAI_NODATA' }),
      Object.assign(new Error('resolver failure'), { code: 'EAI_ADDRFAMILY' }),
    ]) {
      const tagged = await run(dead);
      expect(tagged.systemicError).toBe(dead);
    }

    // Self-catching helpers resolve a marker: the ORIGINAL error is what gets
    // classified (pre-push audit on codex r5 P1) — for both the suppression
    // mark and the thank-you enrollment.
    const canceled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const mark = jest.spyOn(service, '_markCustomerLeftReview').mockResolvedValue({ failed: true, error: canceled });
    const marked = { id: 'r2', inserted: true };
    await service._applyPostWriteSideEffects({ result: marked, row: { customer_id: 'cust-1' }, normalized: { gbp_review_name: 'n' }, existing: null, syncStart: new Date(), pendingRestoredNotifications: [], pendingUnlinkedNotifications: [] });
    expect(marked.sideEffectError).toMatch(/suppression mark resolved a failure \(canceling statement/);
    expect(marked.systemicError).toBe(canceled);
    mark.mockRestore();

    const poolTimeout = Object.assign(new Error('Knex: Timeout acquiring a connection'), { name: 'KnexTimeoutError' });
    const markOk = jest.spyOn(service, '_markCustomerLeftReview').mockResolvedValue(true);
    const enroll = jest.spyOn(require('../services/automation-enroll'), 'enrollReviewThankYou').mockResolvedValue({ enrolled: false, reason: 'error', error: poolTimeout });
    const enrolled = { id: 'r3', inserted: true };
    await service._applyPostWriteSideEffects({ result: enrolled, row: { customer_id: 'cust-1', location_id: 'bradenton', star_rating: 5 }, normalized: { gbp_review_name: 'n' }, existing: null, syncStart: new Date(), pendingRestoredNotifications: [], pendingUnlinkedNotifications: [] });
    expect(enrolled.systemicError).toBe(poolTimeout);
    markOk.mockRestore(); enroll.mockRestore();
  });

  test('GBP path: a connection-class failure in the edited-after-post bell is tagged systemic (codex r9 P1); the park itself is durable', async () => {
    db.__state.rows.google_reviews.push({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'Paula Placeholder',
      star_rating: 5,
      review_text: 'Original text',
      review_created_at: '2026-04-09T20:54:35Z',
      review_reply: 'Hello Paula! Thanks!',
      reply_updated_at: '2026-04-10T00:00:00Z',
      auto_reply_status: 'posted',
      auto_reply_reason: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-1',
        reviewer: { displayName: 'Paula Placeholder' },
        starRating: 'ONE',
        comment: 'Completely different text',
        reviewReply: { comment: 'Hello Paula! Thanks!' },
        createTime: '2026-04-09T20:54:35Z',
      }] });
    });
    const timeout = Object.assign(new Error('Knex: Timeout acquiring a connection. The pool is probably full.'), { name: 'KnexTimeoutError' });
    const bell = jest.spyOn(service, '_bellEditedAfterPost').mockRejectedValue(timeout);
    const upsert = jest.spyOn(service, '_upsertGbpReview');

    await service.syncAllReviews();

    expect(bell).toHaveBeenCalledTimes(1);
    const outcome = await upsert.mock.results[0].value;
    expect(outcome).toMatchObject({ id: 'gbp-row-1', inserted: false, sideEffectError: timeout.message, systemicError: timeout });
    const row = db.__state.rows.google_reviews.find(r => r.id === 'gbp-row-1');
    expect(row).toMatchObject({ auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post' });

    // A row-specific bell failure stays a side-effect error only.
    db.__state.rows.google_reviews.find(r => r.id === 'gbp-row-1').auto_reply_status = 'posted';
    db.__state.rows.google_reviews.find(r => r.id === 'gbp-row-1').auto_reply_reason = null;
    db.__state.rows.google_reviews.find(r => r.id === 'gbp-row-1').review_text = 'Original text';
    const rowErr = Object.assign(new Error('invalid input syntax'), { code: '22P02' });
    bell.mockRejectedValue(rowErr);
    upsert.mockClear();
    await service.syncAllReviews();
    const second = await upsert.mock.results[0].value;
    expect(second.sideEffectError).toBe(rowErr.message);
    expect(second.systemicError).toBeUndefined();
    bell.mockRestore(); upsert.mockRestore();
  });

  test('a null client after a FAILED stored-token lookup is reported as that failure, never as missing credentials', async () => {
    // _getStoredTokens records the failure and resolves {} → _getClient resolves null.
    service._getClient = jest.fn(async () => null);
    service._tokenLookupErrors.bradenton = 'Knex: Timeout acquiring a connection';
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) }));
    const degraded = jest.spyOn(service, '_notifyDegradedSync').mockResolvedValue();
    const places = jest.spyOn(service, '_syncPlacesReviewSampleForLocation').mockResolvedValue({ synced: 0, new: 0 });
    const health = jest.spyOn(service, '_assessReviewSyncHealth').mockResolvedValue({});

    await service.syncAllReviews();

    expect(degraded).toHaveBeenCalledWith(expect.objectContaining({ id: 'bradenton' }), expect.stringMatching(/^stored-token lookup failed: Knex: Timeout/));
    expect(health).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ bradenton: expect.stringMatching(/^stored-token lookup failed/) }), expect.any(String), expect.anything());
    expect(service._classifyLocationSyncHealth({ hasResource: true, source: 'places_fallback', gbpFailure: 'stored-token lookup failed: Knex: Timeout' }).detail).not.toMatch(/credentials/);
    delete service._tokenLookupErrors.bradenton;
    degraded.mockRestore(); places.mockRestore(); health.mockRestore();
  });

  test('syncAllReviews carries the cycle observation from before provider fetches into health assessment', async () => {
    const cycleStart = new Date().toISOString();
    jest.useFakeTimers().setSystemTime(Date.parse(cycleStart));
    jest.doMock('../services/review-incentives', () => ({ syncReviewIncentives: async () => {} }));
    try {
      service._getClient = jest.fn(async () => null);
      jest.spyOn(service, '_syncPlacesStatsForLocation').mockImplementation(async () => {
        jest.setSystemTime(Date.parse(cycleStart) + 60000);
      });
      jest.spyOn(service, '_syncPlacesReviewSampleForLocation').mockResolvedValue({ synced: 0, new: 0 });
      jest.spyOn(service, '_describeCredentialGap').mockResolvedValue('Synthetic credentials missing');
      jest.spyOn(service, '_notifyDegradedSync').mockResolvedValue();
      jest.spyOn(service, '_retryUnlinkedReviewAutoLink').mockResolvedValue();
      jest.spyOn(service, '_resolveGbpResourceNames').mockResolvedValue();
      const health = jest.spyOn(service, '_assessReviewSyncHealth').mockResolvedValue({});
      await service.syncAllReviews();
      expect(health.mock.calls[0][3]).toBe(cycleStart);
      expect(new Date().toISOString()).not.toBe(cycleStart);
    } finally {
      jest.useRealTimers();
      jest.dontMock('../services/review-incentives');
    }
  });

  test('a Places answer of no reviews reaches the health check as a confirmed zero and stores no stats row; a failed Places call confirms nothing', async () => {
    const health = jest.spyOn(service, '_assessReviewSyncHealth').mockResolvedValue({});
    const placesAnswers = (places, ok = true) => {
      global.fetch = jest.fn(async (url) => (String(url).includes('places.googleapis.com')
        ? { ok, status: ok ? 200 : 403, json: async () => places }
        : jsonResponse({ reviews: [] })));
    };

    // The Venice shape: Google answers OK with no rating and no total.
    placesAnswers({ displayName: { text: 'Waves Pest Control Venice' } }, true);
    await service.syncAllReviews();
    expect(health.mock.calls[0][4]).toEqual({ bradenton: 0 });
    expect(db.__state.rows.google_reviews.filter((r) => r.reviewer_name === '_stats')).toHaveLength(0);

    placesAnswers({ error: { status: 'PERMISSION_DENIED' } }, false);
    await service.syncAllReviews();
    expect(health.mock.calls[1][4]).toEqual({});
  });

  test('upgrades a legacy Places row to the GBP review resource identity', async () => {
    db.__state.rows.google_reviews.push({
      id: 'legacy-1',
      google_review_id: 'places_place-1_1779710400',
      location_id: 'bradenton',
      reviewer_name: 'John Doe',
      star_rating: 5,
      review_text: 'Old sample',
      review_created_at: '2026-05-25T12:00:00Z',
      gbp_review_name: null,
      review_reply: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-1',
        reviewer: { displayName: 'John Doe' },
        starRating: 'FIVE',
        comment: 'Updated text',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews).toHaveLength(2); // stats row + upgraded legacy row
    expect(db.__state.rows.google_reviews.find(r => r.id === 'legacy-1')).toMatchObject({
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      review_text: 'Updated text',
    });
  });

  test('clears a stale local reply when Google no longer has a reply', async () => {
    db.__state.rows.google_reviews.push({
      id: 'review-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'John Doe',
      star_rating: 5,
      review_text: 'Great',
      review_created_at: '2026-05-25T12:00:00Z',
      review_reply: 'Old public reply',
      reply_updated_at: '2026-05-25T13:00:00Z',
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-1',
        reviewer: { displayName: 'John Doe' },
        starRating: 'FIVE',
        comment: 'Great',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'review-1')).toMatchObject({
      review_reply: null,
      reply_updated_at: null,
    });
  });

  test('preserves a local draft reply during GBP sync', async () => {
    db.__state.rows.google_reviews.push({
      id: 'review-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'John Doe',
      star_rating: 2,
      review_text: 'Bad',
      review_created_at: '2026-05-25T12:00:00Z',
      review_reply: '[DRAFT] We are sorry.',
      reply_updated_at: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-1',
        reviewer: { displayName: 'John Doe' },
        starRating: 'TWO',
        comment: 'Bad',
        reviewReply: { comment: 'Public Google reply', updateTime: '2026-05-25T13:00:00Z' },
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    // Rule (auto-reply lane, PR #3559): a local draft survives an EMPTY feed,
    // but an owner reply that exists on Google replaces it — the review is
    // answered, and keeping the draft would pin it in the needs-reply queue.
    expect(db.__state.rows.google_reviews.find(r => r.id === 'review-1').review_reply).toBe('Public Google reply');
  });

  test('preserves a local draft reply when the GBP feed carries no owner reply', async () => {
    db.__state.rows.google_reviews.push({
      id: 'review-2',
      google_review_id: 'accounts/1/locations/2/reviews/rev-2',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-2',
      location_id: 'bradenton',
      reviewer_name: 'Jane Doe',
      star_rating: 2,
      review_text: 'Meh',
      review_created_at: '2026-05-25T12:00:00Z',
      review_reply: '[DRAFT] We are sorry.',
      reply_updated_at: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-2',
        reviewer: { displayName: 'Jane Doe' },
        starRating: 'TWO',
        comment: 'Meh',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'review-2').review_reply).toBe('[DRAFT] We are sorry.');
  });

  test('GBP sync: a reviewer edit on a row with a pipeline draft clears the draft and requeues it (never a stale upbeat draft on a rewritten review)', async () => {
    const draft = 'Hi John,\n\nGlad the ants are gone.\n\nThe 🌊 Waves Pest Control Bradenton Team';
    db.__state.rows.google_reviews.push({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'John Doe',
      star_rating: 5,
      review_text: 'Great work',
      review_created_at: '2026-05-25T12:00:00Z',
      review_reply: `[DRAFT] ${draft}`,
      auto_reply_status: 'drafted',
      auto_reply_reason: 'shadow',
      auto_reply_draft: draft,
      auto_reply_drafted_at: '2026-05-26T12:00:00Z',
      auto_reply_attempts: 1,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-1',
        reviewer: { displayName: 'John Doe' },
        starRating: 'ONE',
        comment: 'They never came back and the ants are worse',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    const rows = db.__state.rows.google_reviews.filter(r => r.reviewer_name !== '_stats');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'gbp-row-1',
      star_rating: 1,
      review_text: 'They never came back and the ants are worse',
      review_reply: null,
      auto_reply_status: 'queued',
      auto_reply_reason: 'review_changed',
      auto_reply_draft: null,
      auto_reply_attempts: 0,
    });
  });

  test('Places fallback: a newly matched review hands the thank-you its Google post time (the 14-day age rule reads it)', async () => {
    db.__state.rows.customers.push({ id: 'cust-9', first_name: 'Reviewer', last_name: 'Delta', active: true, has_left_google_review: false });
    service._getClient = jest.fn(async () => null); // force Places fallback
    const postedSeconds = 1778721749;
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{ authorAttribution: { displayName: 'Reviewer Delta' }, rating: 5, text: { text: 'Great' }, publishTime: new Date((postedSeconds) * 1000).toISOString() }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });
    const enroll = jest.spyOn(require('../services/automation-enroll'), 'enrollReviewThankYou').mockResolvedValue({ enrolled: false, reason: 'review_too_old' });

    await service.syncAllReviews();

    expect(enroll).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-9',
      source: 'google_review_places',
      reviewCreatedAt: new Date(postedSeconds * 1000).toISOString(),
    }));
    enroll.mockRestore();
  });

  test('Places fallback dedupes an edited review against the GBP row once content converges (no duplicate)', async () => {
    // The synthetic places_* id embeds the Places `time` field, which moves
    // on edit — when the GBP-linked row already carries the edited content
    // (the GBP feed updated it), the sample must match it, not re-insert.
    db.__state.rows.google_reviews.push({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'Paula Placeholder',
      star_rating: 5,
      review_text: 'Edited text',
      review_created_at: '2026-04-09T20:54:35Z',
      review_reply: 'Hello Paula! Thanks!',
      reply_updated_at: '2026-04-10T00:00:00Z',
    });
    service._getClient = jest.fn(async () => null); // force Places fallback
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'Paula Placeholder' },
          rating: 5,
          text: { text: 'Edited text' },
          publishTime: new Date((1779307832) * 1000).toISOString(), // edit moved the timestamp → brand-new places_* id
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });

    await service.syncAllReviews();

    const reviewRows = db.__state.rows.google_reviews.filter(r => r.reviewer_name !== '_stats');
    expect(reviewRows).toHaveLength(1);
    expect(reviewRows[0]).toMatchObject({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      review_text: 'Edited text',
      review_reply: 'Hello Paula! Thanks!', // Places carries no reply data — never downgrade
    });
  });

  test('Places fallback: an owner reply edited directly on Google replaces our POSTED auto reply and closes the auto state', async () => {
    db.__state.rows.google_reviews.push({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'Paula Placeholder',
      star_rating: 5,
      review_text: 'Edited text',
      review_created_at: '2026-04-09T20:54:35Z',
      review_reply: 'Hi Paula,\n\nGlad the ants are gone.\n\nThe 🌊 Waves Pest Control Bradenton Team',
      reply_updated_at: '2026-04-10T00:00:00Z',
      auto_reply_status: 'posted',
      auto_reply_reason: null,
    });
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'Paula Placeholder' },
          rating: 5,
          text: { text: 'Edited text' },
          publishTime: new Date((1779307832) * 1000).toISOString(),
          owner_response: { text: 'Thanks Paula, the owner rewrote this on Google.' },
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });

    await service.syncAllReviews();

    const reviewRows = db.__state.rows.google_reviews.filter(r => r.reviewer_name !== '_stats');
    expect(reviewRows).toHaveLength(1);
    expect(reviewRows[0]).toMatchObject({
      id: 'gbp-row-1',
      review_reply: 'Thanks Paula, the owner rewrote this on Google.',
      auto_reply_status: 'skipped',
      auto_reply_reason: 'edited_on_google',
    });
  });

  test('Places fallback skips a same-name review with different content (no overwrite, no insert)', async () => {
    // Ambiguous: a different account sharing the display name, or an edit
    // the GBP feed has not caught up with — either way, defer to GBP.
    db.__state.rows.google_reviews.push({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'Paula Placeholder',
      star_rating: 5,
      review_text: 'Original text',
      review_created_at: '2026-04-09T20:54:35Z',
      review_reply: 'Hello Paula! Thanks!',
      reply_updated_at: '2026-04-10T00:00:00Z',
    });
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'Paula Placeholder' },
          rating: 1,
          text: { text: 'Completely different text' },
          publishTime: new Date((1779307832) * 1000).toISOString(),
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });

    await service.syncAllReviews();

    const reviewRows = db.__state.rows.google_reviews.filter(r => r.reviewer_name !== '_stats');
    expect(reviewRows).toHaveLength(1);
    expect(reviewRows[0]).toMatchObject({
      id: 'gbp-row-1',
      star_rating: 5,
      review_text: 'Original text', // untouched
      review_reply: 'Hello Paula! Thanks!',
    });
  });

  test('Places fallback still inserts a row for a genuinely new reviewer', async () => {
    db.__state.rows.google_reviews.push({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'Paula Placeholder',
      star_rating: 5,
      review_text: 'Original text',
      review_created_at: '2026-04-09T20:54:35Z',
      review_reply: 'Hello Paula! Thanks!',
      reply_updated_at: '2026-04-10T00:00:00Z',
    });
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'New Person' },
          rating: 4,
          text: { text: 'First visit' },
          publishTime: new Date((1779307900) * 1000).toISOString(),
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 31 }) };
    });

    await service.syncAllReviews();

    const reviewRows = db.__state.rows.google_reviews.filter(r => r.reviewer_name !== '_stats');
    expect(reviewRows).toHaveLength(2);
    expect(reviewRows.find(r => r.reviewer_name === 'New Person')).toMatchObject({
      google_review_id: 'places_place-1_1779307900',
      star_rating: 4,
    });
  });

  test('Places fallback: same-name different content on a POSTED auto-reply row parks it for a person (no merge, no overwrite)', async () => {
    // A reviewer edit during a GBP outage moves the Places id and changes
    // the content — the row is still deferred to GBP, but the upbeat reply
    // already posted on it may no longer fit: route it to a person now.
    db.__state.rows.google_reviews.push({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'Paula Placeholder',
      star_rating: 5,
      review_text: 'Original text',
      review_created_at: '2026-04-09T20:54:35Z',
      review_reply: 'Hello Paula! Thanks!',
      reply_updated_at: '2026-04-10T00:00:00Z',
      auto_reply_status: 'posted',
      auto_reply_reason: null,
    });
    const NotificationService = require('../services/notification-service');
    const spy = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValue(null);
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'Paula Placeholder' },
          rating: 1,
          text: { text: 'Completely different text' },
          publishTime: new Date((1775768075) * 1000).toISOString(), // == review_created_at second: identity corroborated (hook P1)
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });

    await service.syncAllReviews();

    const reviewRows = db.__state.rows.google_reviews.filter(r => r.reviewer_name !== '_stats');
    expect(reviewRows).toHaveLength(1);
    expect(reviewRows[0]).toMatchObject({
      id: 'gbp-row-1',
      // codex r59: a CORROBORATED edit is persisted with the reconciliation so
      // the bell's card shows what the reviewer now says.
      star_rating: 1,
      review_text: 'Completely different text',
      review_reply: 'Hello Paula! Thanks!',
      auto_reply_status: 'parked',
      auto_reply_reason: 'review_edited_after_post',
    });
    expect(spy).toHaveBeenCalledWith('review', 'Review edited after auto-reply', expect.any(String), expect.objectContaining({
      link: '/admin/reviews?responded=all&review=gbp-row-1',
      metadata: expect.objectContaining({ reason: 'review_edited_after_post', reviewId: 'gbp-row-1' }),
    }));
    spy.mockRestore();
  });

  test('Places fallback: an UNCORROBORATED same-name different-content sample never mutates the candidate (display names are not unique) — hook P1', async () => {
    db.__state.rows.google_reviews.push({
      id: 'gbp-row-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-1',
      location_id: 'bradenton',
      reviewer_name: 'Paula Placeholder',
      star_rating: 5,
      review_text: 'Original text',
      review_created_at: '2026-04-09T20:54:35Z',
      review_reply: 'Hello Paula! Thanks!',
      reply_updated_at: '2026-04-10T00:00:00Z',
      auto_reply_status: 'posted',
      auto_reply_reason: null,
    });
    const NotificationService = require('../services/notification-service');
    const spy = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValue(null);
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'Paula Placeholder' },
          rating: 1,
          text: { text: 'A different Paula entirely' },
          publishTime: new Date((1779307832) * 1000).toISOString(), // ≠ stored creation second: a different account with the same name
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });
    await service.syncAllReviews();
    const rows = db.__state.rows.google_reviews.filter(r => r.reviewer_name !== '_stats');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'gbp-row-1', star_rating: 5, review_text: 'Original text', review_reply: 'Hello Paula! Thanks!', auto_reply_status: 'posted', auto_reply_reason: null });
    expect(spy.mock.calls.filter(c => /edited/i.test(String(c[1])))).toHaveLength(0);
    spy.mockRestore();
  });

  test('Places fallback never name-merges into an un-linked Places row (same display name = new row)', async () => {
    // Display names are not unique across Google accounts. A row without a
    // GBP linkage has no authoritative feed to self-heal from, so a same-name
    // reviewer must insert a distinct row rather than overwrite it.
    db.__state.rows.google_reviews.push({
      id: 'places-row-1',
      google_review_id: 'places_place-1_1700000000',
      gbp_review_name: null,
      location_id: 'bradenton',
      reviewer_name: 'John Smith',
      star_rating: 5,
      review_text: 'First John Smith',
      review_created_at: '2026-01-01T00:00:00Z',
      review_reply: null,
    });
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'John Smith' },
          rating: 1,
          text: { text: 'A different John Smith' },
          publishTime: new Date((1779308000) * 1000).toISOString(),
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 4.8, userRatingCount: 32 }) };
    });

    await service.syncAllReviews();

    const reviewRows = db.__state.rows.google_reviews.filter(r => r.reviewer_name !== '_stats');
    expect(reviewRows).toHaveLength(2);
    expect(reviewRows.find(r => r.id === 'places-row-1').review_text).toBe('First John Smith');
    expect(reviewRows.find(r => r.google_review_id === 'places_place-1_1779308000')).toMatchObject({
      star_rating: 1,
      review_text: 'A different John Smith',
    });
  });

  test('auto-flips has_left_google_review when a synced review matches a customer', async () => {
    db.__state.rows.customers.push({
      id: 'cust-1',
      first_name: 'John',
      last_name: 'Doe',
      has_left_google_review: false,
      review_marked_at: null,
      deleted_at: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-1',
        reviewer: { displayName: 'John Doe' },
        starRating: 'FIVE',
        comment: 'Great work',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    const customer = db.__state.rows.customers.find(c => c.id === 'cust-1');
    expect(customer.has_left_google_review).toBe(true);
    expect(customer.review_marked_at).toBeTruthy();
    // No admin "unlinked" notification when the review matched a customer.
    expect((db.__state.rows.notifications || []).some(n => n.category === 'review')).toBe(false);
  });

  test('a middle initial in the Google display name still matches the customer (prod 2026-07-10 miss)', async () => {
    db.__state.rows.customers.push({
      id: 'cust-fossier',
      first_name: 'Michael',
      last_name: 'Fossier',
      has_left_google_review: false,
      review_marked_at: null,
      deleted_at: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-mi',
        reviewer: { displayName: 'Michael P. Fossier' },
        starRating: 'FIVE',
        comment: 'Great service!',
        createTime: '2026-07-10T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    const customer = db.__state.rows.customers.find(c => c.id === 'cust-fossier');
    expect(customer.has_left_google_review).toBe(true);
    expect((db.__state.rows.notifications || []).some(n => n.category === 'review')).toBe(false);
  });

  test('a compound SURNAME still matches via the full-string arm (Codex P2: Mary Van Dyke)', async () => {
    db.__state.rows.customers.push({
      id: 'cust-vandyke',
      first_name: 'Mary',
      last_name: 'Van Dyke',
      has_left_google_review: false,
      review_marked_at: null,
      deleted_at: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-vd',
        reviewer: { displayName: 'Mary Van Dyke' },
        starRating: 'FIVE',
        comment: 'Great!',
        createTime: '2026-07-10T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    const customer = db.__state.rows.customers.find(c => c.id === 'cust-vandyke');
    expect(customer.has_left_google_review).toBe(true);
  });

  test('an exact full-name row beats a looser token match instead of reading as ambiguous (Codex round-2)', async () => {
    db.__state.rows.customers.push(
      { id: 'cust-exact', first_name: 'Mary Ann', last_name: 'Smith', has_left_google_review: false, review_marked_at: null, deleted_at: null },
      // Token arm would ALSO match this row (first token "Mary", last "Smith")
      { id: 'cust-loose', first_name: 'Mary', last_name: 'Smith', has_left_google_review: false, review_marked_at: null, deleted_at: null },
    );
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-exact',
        reviewer: { displayName: 'Mary Ann Smith' },
        starRating: 'FIVE',
        comment: 'Lovely',
        createTime: '2026-07-10T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    expect(db.__state.rows.customers.find(c => c.id === 'cust-exact').has_left_google_review).toBe(true);
    expect(db.__state.rows.customers.find(c => c.id === 'cust-loose').has_left_google_review).toBe(false);
  });

  test('a two-word first name still matches its exact display-name shape', async () => {
    db.__state.rows.customers.push({
      id: 'cust-maryann',
      first_name: 'Mary Ann',
      last_name: 'Smith',
      has_left_google_review: false,
      review_marked_at: null,
      deleted_at: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-ma',
        reviewer: { displayName: 'Mary Ann Smith' },
        starRating: 'FIVE',
        comment: 'Wonderful',
        createTime: '2026-07-10T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    const customer = db.__state.rows.customers.find(c => c.id === 'cust-maryann');
    expect(customer.has_left_google_review).toBe(true);
  });

  test('notifies admin when a newly synced review cannot be matched to a customer', async () => {
    // No customers seeded → the reviewer name resolves to no customer.
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-9',
        reviewer: { displayName: 'Stranger Smith' },
        starRating: 'FIVE',
        comment: 'Loved it',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    const notifs = db.__state.rows.notifications || [];
    const alert = notifs.find(n => n.recipient_type === 'admin' && n.category === 'review');
    expect(alert).toBeTruthy();
    expect(alert.title).toContain('Stranger Smith');
    expect(alert.link).toBe('/admin/reviews');
  });

  test('does not re-notify for an already-synced unmatched review', async () => {
    db.__state.rows.google_reviews.push({
      id: 'review-existing',
      google_review_id: 'accounts/1/locations/2/reviews/rev-9',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-9',
      location_id: 'bradenton',
      reviewer_name: 'Stranger Smith',
      star_rating: 5,
      review_text: 'Loved it',
      review_created_at: '2026-05-25T12:00:00Z',
      customer_id: null,
      review_reply: null,
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-9',
        reviewer: { displayName: 'Stranger Smith' },
        starRating: 'FIVE',
        comment: 'Loved it',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    expect((db.__state.rows.notifications || []).filter(n => n.category === 'review')).toHaveLength(0);
  });

  test('alerts admin when a review name matches only a soft-deleted customer', async () => {
    db.__state.rows.customers.push({
      id: 'cust-deleted',
      first_name: 'John',
      last_name: 'Doe',
      has_left_google_review: false,
      review_marked_at: null,
      deleted_at: '2026-05-01T00:00:00Z', // soft-deleted → not a real link
    });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-1',
        reviewer: { displayName: 'John Doe' },
        starRating: 'FIVE',
        comment: 'Great work',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    // The deleted record is never auto-flagged...
    expect(db.__state.rows.customers.find(c => c.id === 'cust-deleted').has_left_google_review).toBe(false);
    // ...and the review still surfaces for manual matching.
    const alert = (db.__state.rows.notifications || []).find(n => n.category === 'review');
    expect(alert).toBeTruthy();
    expect(alert.title).toContain('John Doe');
  });

  test('does not auto-mark when a reviewer name matches multiple active customers', async () => {
    // Display names are not unique. Two active "John Doe" customers → we can't
    // tell which one left the review, so neither is auto-flagged (auto-marking
    // an arbitrary one would suppress outreach for someone who never reviewed)
    // and the review is routed to the manual-match alert instead.
    db.__state.rows.customers.push(
      { id: 'cust-a', first_name: 'John', last_name: 'Doe', has_left_google_review: false, review_marked_at: null, deleted_at: null },
      { id: 'cust-b', first_name: 'John', last_name: 'Doe', has_left_google_review: false, review_marked_at: null, deleted_at: null },
    );
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews: [{
        name: 'accounts/1/locations/2/reviews/rev-1',
        reviewer: { displayName: 'John Doe' },
        starRating: 'FIVE',
        comment: 'Great work',
        createTime: '2026-05-25T12:00:00Z',
      }] });
    });

    await service.syncAllReviews();

    // Neither ambiguous customer is flipped...
    expect(db.__state.rows.customers.every(c => c.has_left_google_review === false)).toBe(true);
    // ...the review is left unlinked...
    const review = db.__state.rows.google_reviews.find(r => r.gbp_review_name === 'accounts/1/locations/2/reviews/rev-1');
    expect(review.customer_id).toBeNull();
    // ...and the office is alerted to match it manually.
    const alert = (db.__state.rows.notifications || []).find(n => n.category === 'review');
    expect(alert).toBeTruthy();
    expect(alert.title).toContain('John Doe');
  });

  // ==========================================================================
  // Missing-review watchdog (Aug 2026: the Venice profile lost ALL its
  // reviews in a Google sweep and nothing noticed — these guard the alarm).
  // ==========================================================================

  function seedSyncedReview(overrides = {}) {
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const row = {
      google_review_id: 'accounts/1/locations/2/reviews/rev-keep',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-keep',
      location_id: 'bradenton',
      reviewer_name: 'John Doe',
      star_rating: 5,
      review_text: 'Great work',
      review_created_at: '2026-05-25T12:00:00Z',
      review_reply: null,
      customer_id: null,
      synced_at: past,
      missing_since: null,
      ...overrides,
    };
    db.__state.rows.google_reviews.push(row);
    return row;
  }

  function gbpFeed(reviews) {
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return jsonResponse({ reviews });
    });
  }

  test('stamps missing_since and alerts admin when a previously-synced review disappears from the GBP feed', async () => {
    seedSyncedReview({ id: 'keep-1' });
    seedSyncedReview({
      id: 'gone-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-gone',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-gone',
      reviewer_name: 'Vanished Vera',
      review_created_at: '2026-04-01T12:00:00Z',
    });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-05-25T12:00:00Z',
    }]);

    await service.syncAllReviews();

    const rows = db.__state.rows.google_reviews;
    expect(rows.find(r => r.id === 'gone-1').missing_since).toBeTruthy();
    expect(rows.find(r => r.id === 'keep-1').missing_since).toBeNull();
    const alert = (db.__state.rows.notifications || []).find(n => n.title.includes('removed at'));
    expect(alert).toBeTruthy();
    expect(alert.title).toContain('1 Google review removed at Lakewood Ranch');
    expect(alert.detail || alert.body).toContain('Vanished Vera');
    expect(alert.link).toBe('/admin/reviews');
  });

  test('releases the missing_since claim when the removal alert fails to persist (retries next sync)', async () => {
    seedSyncedReview({
      id: 'gone-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-gone',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-gone',
      reviewer_name: 'Vanished Vera',
    });
    gbpFeed([]);
    const NotificationService = require('../services/notification-service');
    const spy = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValueOnce(null);

    await service.syncAllReviews();

    // Claim released: the row is re-claimable, and no alert row exists.
    expect(db.__state.rows.google_reviews.find(r => r.id === 'gone-1').missing_since).toBeNull();
    expect((db.__state.rows.notifications || []).filter(n => n.title.includes('removed at'))).toHaveLength(0);

    // Next hourly run: notifyAdmin works again → stamp + alert.
    db.__state.rows.google_reviews.find(r => r.id === 'gone-1').synced_at =
      new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'gone-1').missing_since).toBeTruthy();
    expect((db.__state.rows.notifications || []).filter(n => n.title.includes('removed at'))).toHaveLength(1);
    spy.mockRestore();
  });

  describe('removal alerts never pile up as open duplicates (prod 2026-10-05, flapping review)', () => {
    const feedRow = {
      name: 'accounts/1/locations/2/reviews/rev-flap',
      reviewer: { displayName: 'Flappy Fran' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-04-01T12:00:00Z',
    };
    const flapRow = () => db.__state.rows.google_reviews.find(r => r.id === 'flap-1');
    const staleSync = () => { flapRow().synced_at = new Date(Date.now() - 60 * 60 * 1000).toISOString(); };
    const removals = () => (db.__state.rows.notifications || []).filter(n => n.title.includes('removed at'));
    const isOpen = n => n.done_at == null;

    beforeEach(() => {
      seedSyncedReview({
        id: 'flap-1',
        google_review_id: 'accounts/1/locations/2/reviews/rev-flap',
        gbp_review_name: 'accounts/1/locations/2/reviews/rev-flap',
        reviewer_name: 'Flappy Fran',
        review_created_at: '2026-04-01T12:00:00Z',
      });
    });

    test('removed, restored, removed again: the restore closes the first row and the genuine re-removal rings a new one', async () => {
      gbpFeed([]);
      await service.syncAllReviews();
      expect(removals()).toHaveLength(1);
      expect(isOpen(removals()[0])).toBe(true);

      // Google reinstates it: the restored bell rings and closes the removal row it answers.
      staleSync();
      gbpFeed([feedRow]);
      await service.syncAllReviews();
      expect(flapRow().missing_since).toBeNull();
      expect(removals()).toHaveLength(1);
      expect(removals()[0]).toMatchObject({ done_by: 'supersede' });
      expect(removals()[0].done_at).toBeTruthy();
      expect((db.__state.rows.notifications || []).filter(n => n.title.includes('restored at'))).toHaveLength(1);

      // Dropped again: a real new removal, so it rings, and exactly one removal row is open.
      staleSync();
      gbpFeed([]);
      await service.syncAllReviews();
      expect(flapRow().missing_since).toBeTruthy();
      expect(removals()).toHaveLength(2);
      expect(removals().filter(isOpen)).toHaveLength(1);
    });

    test('a repeat removal alert for the same reviews closes the older open row (no restore in between)', async () => {
      gbpFeed([]);
      await service.syncAllReviews();
      // The stamp clears without a restore bell (e.g. a manual reset), then the review is dropped again.
      flapRow().missing_since = null;
      staleSync();
      await service.syncAllReviews();

      expect(removals()).toHaveLength(2);
      const [older, newer] = removals();
      expect(isOpen(newer)).toBe(true);
      expect(older).toMatchObject({ done_by: 'supersede' });
      expect(older.resolution).toBe('Replaced by a newer removal alert for the same reviews');
    });

    test('an open removal row naming a review that is still missing is not closed by a smaller restore', async () => {
      seedSyncedReview({
        id: 'gone-2',
        google_review_id: 'accounts/1/locations/2/reviews/rev-gone-2',
        gbp_review_name: 'accounts/1/locations/2/reviews/rev-gone-2',
        reviewer_name: 'Other Olive',
        review_created_at: '2026-04-02T12:00:00Z',
      });
      gbpFeed([]);
      await service.syncAllReviews();
      expect(removals()).toHaveLength(1);

      // Only flap-1 comes back; gone-2 is still missing, so the {flap-1, gone-2} row stays open.
      staleSync();
      db.__state.rows.google_reviews.find(r => r.id === 'gone-2').synced_at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      gbpFeed([feedRow]);
      await service.syncAllReviews();
      expect(removals().every(isOpen)).toBe(true);
    });

    test('a removal row [A, B] stays open while A is back and B is not, then closes when B comes back in a later cycle', async () => {
      seedSyncedReview({
        id: 'gone-2',
        google_review_id: 'accounts/1/locations/2/reviews/rev-gone-2',
        gbp_review_name: 'accounts/1/locations/2/reviews/rev-gone-2',
        reviewer_name: 'Other Olive',
        review_created_at: '2026-04-02T12:00:00Z',
      });
      const feedRow2 = { ...feedRow, name: 'accounts/1/locations/2/reviews/rev-gone-2', reviewer: { displayName: 'Other Olive' } };
      const staleBoth = () => db.__state.rows.google_reviews.forEach((r) => { r.synced_at = new Date(Date.now() - 60 * 60 * 1000).toISOString(); });
      gbpFeed([]);
      await service.syncAllReviews();
      expect(removals()).toHaveLength(1);
      expect(JSON.parse(removals()[0].metadata).reviewIds.sort()).toEqual(['flap-1', 'gone-2']);

      // Cycle 1: only A returns. Its restored set is [A]; B is still missing, so the row stays open.
      staleBoth();
      gbpFeed([feedRow]);
      await service.syncAllReviews();
      expect(isOpen(removals()[0])).toBe(true);

      // Cycle 2: B returns. This cycle's restored set is [B] alone, yet nothing the row names
      // is missing any more, so it closes.
      staleBoth();
      gbpFeed([feedRow, feedRow2]);
      await service.syncAllReviews();
      expect(removals()).toHaveLength(1);
      expect(removals()[0]).toMatchObject({ done_by: 'supersede', resolution: 'The reviews are back on Google' });
    });

    test('a restored bell that did not persist leaves the removal row open', async () => {
      gbpFeed([]);
      await service.syncAllReviews();
      expect(removals()).toHaveLength(1);
      // notifyAdmin returns null on an insert failure; the stamp clears anyway,
      // so the removal row must stay as the office's only record.
      const NS = require('../services/notification-service');
      const realNotify = NS.notifyAdmin.bind(NS);
      const spy = jest.spyOn(NS, 'notifyAdmin').mockImplementation(async (category, title, ...rest) => (
        /restored at/.test(title) ? null : realNotify(category, title, ...rest)));
      staleSync();
      gbpFeed([feedRow]);
      await service.syncAllReviews();
      spy.mockRestore();
      expect(removals()).toHaveLength(1);
      expect(isOpen(removals()[0])).toBe(true);
    });

    test('a failed removal close rolls back the restored bell too', async () => {
      gbpFeed([]);
      await service.syncAllReviews();
      expect(removals()).toHaveLength(1);
      const real = service._closeRemovalAlerts.bind(service);
      const spy = jest.spyOn(service, '_closeRemovalAlerts').mockImplementation(async (conn, locationId, opts) => {
        if (opts && opts.restored) throw new Error('transient db error');
        return real(conn, locationId, opts);
      });
      staleSync();
      gbpFeed([feedRow]);
      await service.syncAllReviews();
      spy.mockRestore();
      const restoredRows = db.__state.rows.notifications.filter((n) => /restored at/.test(n.title));
      expect(restoredRows).toHaveLength(0);
      expect(isOpen(removals()[0])).toBe(true);
    });
  });

  test('Places fallback clears missing_since when the sample confirms the review is live again', async () => {
    // GBP credentials down, review reinstated: the Places sample is positive
    // proof of liveness — the stamp must not persist until GBP recovers.
    seedSyncedReview({
      id: 'back-via-places',
      reviewer_name: 'Paula Placeholder',
      review_text: 'Edited text',
      star_rating: 5,
      missing_since: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    });
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'Paula Placeholder' },
          rating: 5,
          text: { text: 'Edited text' },
          // Corroborates the seeded review_created_at (2026-05-25T12:00:00Z):
          // an unedited review's Places `time` is its creation time — the
          // identity requirement for clearing a removal stamp.
          publishTime: new Date((Math.floor(new Date('2026-05-25T12:00:00Z').getTime() / 1000)) * 1000).toISOString(),
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'back-via-places').missing_since).toBeNull();
    // The corroborated clear also rings the correction bell.
    const restored = (db.__state.rows.notifications || []).find(n => n.title.includes('restored at'));
    expect(restored).toBeTruthy();
    expect(restored.detail || restored.body).toContain('Paula Placeholder');
  });

  test('Places fallback does NOT revive a stamped review on an uncorroborated same-name match', async () => {
    // Same display name + same generic content from a DIFFERENT account: the
    // dedup merge may still match, but the Places `time` (a fresh creation
    // date) does not corroborate the stored review_created_at — the removal
    // stamp must survive until the authoritative GBP feed decides.
    const stamp = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    seedSyncedReview({
      id: 'stamped-ambig',
      reviewer_name: 'Paula Placeholder',
      review_text: 'Great service',
      star_rating: 5,
      review_created_at: '2025-11-01T12:00:00Z',
      missing_since: stamp,
    });
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'Paula Placeholder' },
          rating: 5,
          text: { text: 'Great service' },
          publishTime: new Date((Math.floor(new Date('2026-05-25T12:00:00Z').getTime() / 1000)) * 1000).toISOString(),
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'stamped-ambig').missing_since).toBe(stamp);
  });

  test('never stamps a Places-sampled row without an authoritative GBP identity', async () => {
    // An edited review moves the Places timestamp; the GBP feed may carry it
    // under its resource name while the orphaned sample row goes stale —
    // that is not a removal.
    seedSyncedReview({
      id: 'places-orphan',
      google_review_id: 'places_place-1_1700000000',
      gbp_review_name: null,
      reviewer_name: 'Sample Sally',
    });
    gbpFeed([]);

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'places-orphan').missing_since).toBeNull();
    expect((db.__state.rows.notifications || []).filter(n => n.title.includes('removed at'))).toHaveLength(0);
  });

  test('does not re-alert on later syncs for a review already stamped missing', async () => {
    seedSyncedReview({
      id: 'gone-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-gone',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-gone',
      reviewer_name: 'Vanished Vera',
      missing_since: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    });
    gbpFeed([]);

    await service.syncAllReviews();

    expect((db.__state.rows.notifications || []).filter(n => n.title.includes('removed at'))).toHaveLength(0);
  });

  test('clears missing_since when a removed review reappears in the feed (reinstated)', async () => {
    seedSyncedReview({
      id: 'back-1',
      missing_since: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-05-25T12:00:00Z',
    }]);

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'back-1').missing_since).toBeNull();
    // The correction bell: the admin who saw "removed" hears it came back.
    const restored = (db.__state.rows.notifications || []).find(n => n.title.includes('restored at'));
    expect(restored).toBeTruthy();
    expect(restored.title).toContain('1 Google review restored at Lakewood Ranch');
    expect(restored.detail || restored.body).toContain('John Doe');
    expect(restored.link).toBe('/admin/reviews');
  });

  test('no restored bell when the feed simply confirms an unstamped review', async () => {
    seedSyncedReview({ id: 'keep-1' });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-05-25T12:00:00Z',
    }]);

    await service.syncAllReviews();

    expect((db.__state.rows.notifications || []).filter(n => n.title.includes('restored at'))).toHaveLength(0);
  });

  test('a review inside the fresh-review grace window is not stamped by one absent pull', async () => {
    // Google returns brand-new reviews inconsistently while replication/spam
    // screening settles (2026-08-13: a 2.5h-old review vanished from one pull
    // and was back two hours later) — absence of a <48h-old review is not
    // removal evidence. An old review missing from the SAME pull still stamps.
    seedSyncedReview({
      id: 'fresh-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-fresh',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-fresh',
      reviewer_name: 'Newly Nadia',
      review_created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    seedSyncedReview({
      id: 'old-gone-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-old-gone',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-old-gone',
      reviewer_name: 'Vanished Vera',
      review_created_at: '2026-04-01T12:00:00Z',
    });
    gbpFeed([]);

    await service.syncAllReviews();

    const rows = db.__state.rows.google_reviews;
    expect(rows.find(r => r.id === 'fresh-1').missing_since).toBeNull();
    expect(rows.find(r => r.id === 'old-gone-1').missing_since).toBeTruthy();
    const alert = (db.__state.rows.notifications || []).find(n => n.title.includes('removed at'));
    expect(alert).toBeTruthy();
    expect(alert.detail || alert.body).toContain('Vanished Vera');
    expect(alert.detail || alert.body).not.toContain('Newly Nadia');
  });

  test('a review older than the grace window stamps normally when absent', async () => {
    seedSyncedReview({
      id: 'aged-out-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-aged',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-aged',
      reviewer_name: 'Aged Out',
      review_created_at: new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString(),
    });
    gbpFeed([]);

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'aged-out-1').missing_since).toBeTruthy();
  });

  test('a same-name review from a different account cannot hijack a stamped evidence row', async () => {
    // Stable GBP identity differs — only the display name and a nearby
    // timestamp match. The fuzzy fallback must not resolve to the stamped
    // row: that would overwrite the retained evidence and clear its stamp.
    seedSyncedReview({
      id: 'evidence-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-removed',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-removed',
      missing_since: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-copycat',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Totally different text',
      createTime: '2026-05-25T13:00:00Z',
    }]);

    await service.syncAllReviews();

    const evidence = db.__state.rows.google_reviews.find(r => r.id === 'evidence-1');
    expect(evidence.missing_since).toBeTruthy();
    expect(evidence.review_text).toBe('Great work');
    // The copycat landed as its own distinct row instead.
    const copycat = db.__state.rows.google_reviews.find(
      r => r.gbp_review_name === 'accounts/1/locations/2/reviews/rev-copycat',
    );
    expect(copycat).toBeTruthy();
  });

  test('a second same-name review within a day lands as its own row; the first keeps its row (no fold)', async () => {
    // Two "Anonymous" reviews on one day. The name+time fallback must not
    // re-point the first review's row to the second: each sync would then
    // swap the one row between the two reviews.
    seedSyncedReview({
      id: 'anon-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-anon-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-anon-1',
      reviewer_name: 'Anonymous',
      review_text: 'First review',
    });
    gbpFeed([
      { name: 'accounts/1/locations/2/reviews/rev-anon-2', reviewer: {}, starRating: 'FOUR', comment: 'Second review', createTime: '2026-05-25T15:00:00Z' },
      { name: 'accounts/1/locations/2/reviews/rev-anon-1', reviewer: {}, starRating: 'FIVE', comment: 'First review', createTime: '2026-05-25T12:00:00Z' },
    ]);

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'anon-1')).toMatchObject({
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-anon-1',
      review_text: 'First review',
    });
    const second = db.__state.rows.google_reviews.filter(r => r.gbp_review_name === 'accounts/1/locations/2/reviews/rev-anon-2');
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ review_text: 'Second review' });
    expect(second[0].id).not.toBe('anon-1');
  });

  test('an unexpired publish claim defers the removal stamp; an expired claim does not', async () => {
    seedSyncedReview({ id: 'keep-1' });
    // Mid-publication: claimed 10 minutes into the future.
    seedSyncedReview({
      id: 'claimed-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-claimed',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-claimed',
      reviewer_name: 'Publishing Pat',
      publish_claimed_until: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    // Crashed publisher: claim expired an hour ago — stampable again.
    seedSyncedReview({
      id: 'expired-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-expired',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-expired',
      reviewer_name: 'Expired Edna',
      publish_claimed_until: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-05-25T12:00:00Z',
    }]);

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'claimed-1').missing_since).toBeNull();
    expect(db.__state.rows.google_reviews.find(r => r.id === 'expired-1').missing_since).toBeTruthy();
  });

  test('a failed reconcile surfaces in errors and rings the degraded alert (no Places fallback)', async () => {
    seedSyncedReview({ id: 'keep-1' });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-05-25T12:00:00Z',
    }]);
    service._reconcileMissingReviews = jest.fn(async () => ({ ok: false, error: 'boom' }));
    // A pull-failure alert from earlier in the window must NOT suppress the
    // reconcile alert — distinct failure classes carry distinct titles.
    db.__state.rows.notifications = [{
      recipient_type: 'admin',
      title: 'Google review sync degraded for Lakewood Ranch',
      created_at: new Date(Date.now() - 60 * 60 * 1000),
    }];

    const result = await service.syncAllReviews();

    // The pull itself succeeded — no Places review-sample fallback runs.
    expect(result.sources).toEqual({ bradenton: 'gbp' });
    expect(result.errors.some(e => e.source === 'reconcile')).toBe(true);
    const degraded = (db.__state.rows.notifications || []).filter(n => n.title.includes('removal reconcile failing'));
    expect(degraded).toHaveLength(1);
    expect(degraded[0].detail || degraded[0].body).toContain('pulled the GBP feed');
    // The admin brevity guard keeps a long bell's whole text in `detail`.
    expect(degraded[0].detail || degraded[0].body).toContain('REMOVALS will not be detected');
    expect(global.fetch.mock.calls.filter(c => String(c[1]?.headers?.['X-Goog-FieldMask'] || '').includes('reviews'))).toHaveLength(0);
  });

  test('an ordinary GBP sync links an existing unmatched review to the matching customer', async () => {
    seedSyncedReview({ id: 'attr-1', customer_id: null });
    db.__state.rows.customers.push({
      id: 'cust-attr', first_name: 'John', last_name: 'Doe', has_left_google_review: false, review_marked_at: null, deleted_at: null,
    });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-05-25T12:00:00Z',
    }]);

    await service.syncAllReviews();

    const after = db.__state.rows.google_reviews.find(r => r.id === 'attr-1');
    expect(after.customer_id).toBe('cust-attr');
  });

  test('a four-star review is still linked to the matching customer', async () => {
    seedSyncedReview({ id: 'attr-4star', customer_id: null, star_rating: 4 });
    db.__state.rows.customers.push({
      id: 'cust-attr-4', first_name: 'Jane', last_name: 'Roe', has_left_google_review: false, review_marked_at: null, deleted_at: null,
    });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'Jane Roe' },
      starRating: 'FOUR',
      comment: 'Good work',
      createTime: '2026-05-25T12:00:00Z',
    }]);

    await service.syncAllReviews();

    const after = db.__state.rows.google_reviews.find(r => r.id === 'attr-4star');
    expect(after.customer_id).toBe('cust-attr-4');
  });

  test('Places fallback also links an existing unmatched row to the matching customer', async () => {
    const existing = {
      id: 'places-attr-1',
      google_review_id: 'places_place-1_1779307999',
      location_id: 'bradenton',
      reviewer_name: 'John Doe',
      star_rating: 5,
      review_text: 'Great work',
      review_created_at: new Date(1779307999 * 1000).toISOString(),
      review_reply: null,
      customer_id: null,
      synced_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      missing_since: null,
    };
    db.__state.rows.google_reviews.push(existing);
    db.__state.rows.customers.push({
      id: 'cust-places-attr', first_name: 'John', last_name: 'Doe', has_left_google_review: false, review_marked_at: null, deleted_at: null,
    });
    service._getClient = jest.fn(async () => null); // force Places fallback
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'John Doe' },
          rating: 5,
          text: { text: 'Great work' },
          publishTime: new Date((1779307999) * 1000).toISOString(),
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 5, userRatingCount: 30 }) };
    });

    await service.syncAllReviews();

    const after = db.__state.rows.google_reviews.find(r => r.id === 'places-attr-1');
    expect(after.customer_id).toBe('cust-places-attr');
  });

  test('an older overlapping runner YIELDS on an existing row: no content regression, no reviewer-edit park, no attribution side effects (codex r48)', async () => {
    const newerToken = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    seedSyncedReview({ id: 'overlap-y', synced_at: newerToken });
    const rowBefore = { ...db.__state.rows.google_reviews.find(r => r.id === 'overlap-y') };
    Object.assign(db.__state.rows.google_reviews.find(r => r.id === 'overlap-y'), { review_text: 'Newer text from runner B', star_rating: 5, review_reply: 'Our posted reply', auto_reply_status: 'posted', auto_reply_reason: null });
    const NotificationService = require('../services/notification-service');
    const spy = jest.spyOn(NotificationService, 'notifyAdmin').mockResolvedValue(null);
    const olderStart = new Date(Date.now() - 60 * 60 * 1000);
    const res = await service._upsertGbpReview({
      google_review_id: rowBefore.google_review_id,
      gbp_review_name: rowBefore.gbp_review_name,
      location_id: rowBefore.location_id,
      reviewer_name: rowBefore.reviewer_name,
      star_rating: 4,
      review_text: 'Older text from runner A',
      owner_reply: null,
      review_created_at: rowBefore.review_created_at,
    }, olderStart);
    expect(res).toMatchObject({ id: 'overlap-y', inserted: false, yielded: true });
    const after = db.__state.rows.google_reviews.find(r => r.id === 'overlap-y');
    expect(after).toMatchObject({ review_text: 'Newer text from runner B', star_rating: 5, review_reply: 'Our posted reply', auto_reply_status: 'posted', auto_reply_reason: null });
    expect(new Date(after.synced_at).toISOString()).toBe(newerToken);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('an older overlapping runner cannot regress a newer synced_at token', async () => {
    // Runner B (newer fetch start) refreshed the row; runner A (older start,
    // slower feed processing) upserts the same review afterwards. A's write
    // must not move synced_at backwards — B's reconcile would then see
    // `synced_at < B.syncStart` and stamp a review both feeds returned.
    const newerToken = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    seedSyncedReview({ id: 'overlap-1', synced_at: newerToken });
    const olderStart = new Date(Date.now() - 60 * 60 * 1000);

    await service._upsertGbpReview({
      google_review_id: 'accounts/1/locations/2/reviews/rev-keep',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-keep',
      location_id: 'bradenton',
      reviewer_name: 'John Doe',
      reviewer_photo_url: null,
      star_rating: 5,
      review_text: 'Great work',
      review_created_at: '2026-05-25T12:00:00Z',
      owner_reply: null,
      owner_reply_updated_at: null,
    }, olderStart);

    const row = db.__state.rows.google_reviews.find(r => r.id === 'overlap-1');
    expect(new Date(row.synced_at).toISOString()).toBe(newerToken);
  });

  test('Places fallback: uncorroborated same-name+content match cannot mutate a stamped evidence row', async () => {
    const stamp = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const oldSynced = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    seedSyncedReview({
      id: 'evidence-2',
      missing_since: stamp,
      synced_at: oldSynced,
      reviewer_photo_url: null,
    });
    service._getClient = jest.fn(async () => null); // GBP down → Places fallback
    // Same display name AND identical content, but the Places `time` is an
    // hour off the stored creation instant — a copycat account, not the
    // original review. Pre-fix this merged: photo/customer overwritten and
    // synced_at refreshed on retained evidence.
    const copycatTime = Math.floor(new Date('2026-05-25T13:00:00Z').getTime() / 1000);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{
          authorAttribution: { displayName: 'John Doe', photoUri: 'https://copycat.example/photo.jpg' },
          rating: 5,
          text: { text: 'Great work' },
          publishTime: new Date((copycatTime) * 1000).toISOString(),
        }] }) };
      }
      return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
    });

    await service.syncAllReviews();

    const evidence = db.__state.rows.google_reviews.find(r => r.id === 'evidence-2');
    expect(evidence.missing_since).toBe(stamp);
    expect(evidence.reviewer_photo_url).toBeNull();
    expect(evidence.synced_at).toBe(oldSynced);
    // Ambiguous identity defers entirely — no synthetic Places row either.
    expect(db.__state.rows.google_reviews.some(r => String(r.google_review_id).startsWith('places_place-1'))).toBe(false);
  });

  test('fails closed: no missing stamps on the Places fallback, and the degraded-sync alert fires once per 24h', async () => {
    seedSyncedReview({ id: 'stale-1' });
    service._getClient = jest.fn(async () => null); // token missing → Places fallback
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [] }) };
      }
      return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
    });

    await service.syncAllReviews();
    await service.syncAllReviews(); // second hourly run inside the dedupe window

    // The stale row is NOT stamped — a 5-review sample proves nothing.
    expect(db.__state.rows.google_reviews.find(r => r.id === 'stale-1').missing_since).toBeNull();
    expect((db.__state.rows.notifications || []).filter(n => n.title.includes('removed at'))).toHaveLength(0);
    // One degraded alert across both runs (24h title dedupe).
    const degraded = (db.__state.rows.notifications || []).filter(n => n.title.includes('sync degraded'));
    expect(degraded).toHaveLength(1);
    // The alert fires BEFORE the fallback runs, so it must describe the
    // sample as an attempt — not claim a partial feed is already active.
    expect(degraded[0].detail || degraded[0].body).toContain('will attempt the ~5-review Places sample');
  });

  test('fails closed when the GBP pull itself errors (no stamps, degraded alert instead)', async () => {
    seedSyncedReview({ id: 'stale-1' });
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
      }
      return { ok: false, status: 500, headers: { get: () => 'text/plain' }, text: async () => 'boom' };
    });

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'stale-1').missing_since).toBeNull();
    expect((db.__state.rows.notifications || []).filter(n => n.title.includes('removed at'))).toHaveLength(0);
    expect((db.__state.rows.notifications || []).some(n => n.title.includes('sync degraded'))).toBe(true);
  });

  test('runs the GBP watchdog when GOOGLE_MAPS_API_KEY is absent (key gates only Places)', async () => {
    // GBP auth is _getClient, not the Maps key — an env drift on the key
    // alone must not stop the authoritative pull or the removal watchdog.
    delete process.env.GOOGLE_MAPS_API_KEY;
    seedSyncedReview({
      id: 'gone-1',
      google_review_id: 'accounts/1/locations/2/reviews/rev-gone',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-gone',
      reviewer_name: 'Vanished Vera',
    });
    gbpFeed([]);

    const result = await service.syncAllReviews();

    expect(result.sources).toEqual({ bradenton: 'gbp' });
    expect(db.__state.rows.google_reviews.find(r => r.id === 'gone-1').missing_since).toBeTruthy();
    expect((db.__state.rows.notifications || []).some(n => n.title.includes('removed at'))).toBe(true);
    // No Places request went out without a key.
    const urls = global.fetch.mock.calls.map(c => String(c[0]));
    expect(urls.some(u => u.includes('places.googleapis.com'))).toBe(false);
  });

  test('still alerts degraded sync when the key is absent AND GBP is down (no Places attempt)', async () => {
    delete process.env.GOOGLE_MAPS_API_KEY;
    seedSyncedReview({ id: 'stale-1' });
    service._getClient = jest.fn(async () => null); // GBP credential gap
    global.fetch = jest.fn(async () => jsonResponse({}));

    const result = await service.syncAllReviews();

    expect(result.sources).toEqual({ bradenton: 'none' });
    expect(db.__state.rows.google_reviews.find(r => r.id === 'stale-1').missing_since).toBeNull();
    const degraded = (db.__state.rows.notifications || []).find(n => n.title.includes('sync degraded'));
    expect(degraded).toBeTruthy();
    // The alert must not claim a Places sample remains when the caller
    // skipped the fallback — this is a complete outage.
    expect(degraded.detail || degraded.body).toContain('no Places fallback is available');
    expect(degraded.detail || degraded.body).not.toContain('Places sample');
    const urls = global.fetch.mock.calls.map(c => String(c[0]));
    expect(urls.some(u => u.includes('places.googleapis.com'))).toBe(false);
  });

  test('an older sync snapshot cannot clear a stamp written by a newer reconciliation', async () => {
    // The stamp postdates this runner's fetch start (a newer overlapping
    // runner already decided the review is gone) — the stale snapshot's
    // upsert must keep the stamp rather than reviving the review.
    const futureStamp = new Date(Date.now() + 60 * 1000).toISOString();
    seedSyncedReview({ id: 'keep-1', missing_since: futureStamp });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-05-25T12:00:00Z',
    }]);

    await service.syncAllReviews();

    expect(db.__state.rows.google_reviews.find(r => r.id === 'keep-1').missing_since).toBe(futureStamp);
  });

  test('an insert race between overlapping runners does not ring the degraded alert', async () => {
    seedSyncedReview({ id: 'keep-1' });
    gbpFeed([{
      name: 'accounts/1/locations/2/reviews/rev-keep',
      reviewer: { displayName: 'John Doe' },
      starRating: 'FIVE',
      comment: 'Great work',
      createTime: '2026-05-25T12:00:00Z',
    }]);
    // The losing runner's existence check raced the winner's insert and saw
    // nothing — its upsert takes the insert path and hits the unique
    // constraint. That must recover as an update, not surface as a GBP
    // failure.
    const spy = jest.spyOn(service, '_findExistingReview').mockResolvedValueOnce(null);

    const result = await service.syncAllReviews();

    expect(result.sources).toEqual({ bradenton: 'gbp' });
    expect((db.__state.rows.notifications || []).some(n => n.title.includes('sync degraded'))).toBe(false);
    expect(db.__state.rows.google_reviews.filter(r => r.google_review_id === 'accounts/1/locations/2/reviews/rev-keep')).toHaveLength(1);
    spy.mockRestore();
  });

  test('unlinked-review notification defers to the batch collector when one is passed', async () => {
    const spy = jest.spyOn(service, '_notifyUnlinkedReview').mockResolvedValue();
    const normalized = {
      google_review_id: 'gid-defer-1',
      gbp_review_name: 'accounts/1/locations/2/reviews/gid-defer-1',
      location_id: 'bradenton',
      reviewer_name: 'SunshineGal88',
      reviewer_photo_url: null,
      star_rating: 5,
      review_text: 'Great service',
      review_created_at: '2026-05-25T12:00:00Z',
      owner_reply: null,
      owner_reply_updated_at: null,
    };

    // With a collector: pushed, NOT notified inline (batch defers to end of run).
    const pending = [];
    const result = await service._upsertGbpReview(normalized, null, pending);
    expect(result.inserted).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);
    expect(pending[0].google_review_id).toBe('gid-defer-1');

    // Without a collector (direct callers): inline notify still fires.
    await service._upsertGbpReview({
      ...normalized,
      google_review_id: 'gid-defer-2',
      gbp_review_name: 'accounts/1/locations/2/reviews/gid-defer-2',
      reviewer_name: 'OtherHandle77',
      review_created_at: '2026-05-26T12:00:00Z',
    });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  describe('click auto-link (GATE_REVIEW_CLICK_AUTOLINK)', () => {
    const CONFIDENT_MATCH = {
      customerId: 'cust-clicker',
      clickedAt: '2026-05-25T11:58:00.000Z',
      clickOffsetMs: 2 * 60000,
      clickOffsetLabel: '2m before',
      rung: 'sole_click',
      evidence: 'only click in the window, same location',
      locationTrusted: true,
    };

    function feedWithUnmatchedReview() {
      global.fetch = jest.fn(async (url) => {
        if (String(url).includes('places.googleapis.com')) {
          return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
        }
        return jsonResponse({ reviews: [{
          name: 'accounts/1/locations/2/reviews/rev-click',
          reviewer: { displayName: 'SunshineGal88' },
          starRating: 'FIVE',
          comment: 'Loved it',
          createTime: '2026-05-25T12:00:00Z',
        }] });
      });
    }

    afterEach(() => {
      delete process.env.GATE_REVIEW_CLICK_AUTOLINK;
    });

    test('gate ON + confident sole-click match → review links, flag flips, FYI bell replaces the match-this bell', async () => {
      process.env.GATE_REVIEW_CLICK_AUTOLINK = 'true';
      jest.doMock('../services/review-click-correlation', () => ({
        AUTO_LINK_MAX_BEFORE_MS: 12 * 3600 * 1000,
        findConfidentClickMatch: jest.fn(async () => CONFIDENT_MATCH),
        findLikelyReviewers: jest.fn(async () => []),
      }));
      db.__state.rows.customers.push({
        id: 'cust-clicker', first_name: 'Jane', last_name: 'Doe',
        has_left_google_review: false, review_marked_at: null,
      });
      feedWithUnmatchedReview();

      await service.syncAllReviews();

      const review = db.__state.rows.google_reviews.find(r => r.gbp_review_name === 'accounts/1/locations/2/reviews/rev-click');
      expect(review.customer_id).toBe('cust-clicker');
      expect(review.link_source).toBe('click_auto');
      expect(db.__state.rows.customers[0].has_left_google_review).toBe(true);
      const notifs = (db.__state.rows.notifications || []).filter(n => n.category === 'review');
      expect(notifs).toHaveLength(1);
      expect(notifs[0].title).toContain('Auto-linked');
      expect(notifs[0].detail || notifs[0].body).toContain('2m before');
      // The admin brevity guard keeps a long bell's whole text in `detail`.
      expect(notifs[0].detail || notifs[0].body).toContain('only click in the window');
    });

    test('correlates on the LIVE row, not the collector payload: a reviewer_name rewritten by a newer runner reaches the matcher and the bell (GH codex r4 P1)', async () => {
      process.env.GATE_REVIEW_CLICK_AUTOLINK = 'true';
      const createdAt = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
      const matcher = jest.fn(async () => ({
        ...CONFIDENT_MATCH,
        clickedAt: new Date(Date.parse(createdAt) - 10 * 60000).toISOString(),
        clickOffsetMs: 10 * 60000,
        clickOffsetLabel: '10m before',
        rung: 'click_name',
        locationTrusted: false,
        evidence: "the reviewer's last name matches this customer's; no other clicker at this location in the window",
      }));
      jest.doMock('../services/review-click-correlation', () => ({
        AUTO_LINK_MAX_BEFORE_MS: 12 * 3600 * 1000,
        findConfidentClickMatch: matcher,
        findLikelyReviewers: jest.fn(async () => []),
      }));
      db.__state.rows.customers.push({
        id: 'cust-clicker', first_name: 'Pat', last_name: 'OConnor',
        has_left_google_review: false, review_marked_at: null,
      });
      db.__state.rows.google_reviews.push({
        id: 'rev-stale',
        google_review_id: 'accounts/1/locations/2/reviews/rev-stale',
        gbp_review_name: 'accounts/1/locations/2/reviews/rev-stale',
        location_id: 'bradenton',
        reviewer_name: 'Pat O’Connor', // rewritten by a newer runner after the payload was queued
        star_rating: 4,
        review_text: 'Great',
        review_created_at: createdAt,
        customer_id: null,
        missing_since: null,
        review_reply: null,
      });
      // The deferred payload still carries the name the review had when it
      // was queued, under an earlier hold of the location lock.
      const linked = await service._attemptClickAutoLink({
        google_review_id: 'accounts/1/locations/2/reviews/rev-stale',
        location_id: 'bradenton',
        reviewer_name: 'SunshineGal88',
        review_created_at: createdAt,
        star_rating: 4,
      });
      expect(linked).toBe(true);
      expect(matcher).toHaveBeenCalledTimes(1);
      expect(matcher.mock.calls[0][0]).toMatchObject({ reviewer_name: 'Pat O’Connor', location_id: 'bradenton', review_created_at: createdAt });
      const review = db.__state.rows.google_reviews.find(r => r.id === 'rev-stale');
      expect(review.customer_id).toBe('cust-clicker');
      const notifs = (db.__state.rows.notifications || []).filter(n => n.category === 'review');
      expect(notifs).toHaveLength(1);
      expect(notifs[0].title).toBe('Auto-linked Google review from Pat O’Connor');
    });

    test('a click_name match links with link_source click_auto and carries the matcher\'s own evidence into the bell', async () => {
      process.env.GATE_REVIEW_CLICK_AUTOLINK = 'true';
      jest.doMock('../services/review-click-correlation', () => ({
        AUTO_LINK_MAX_BEFORE_MS: 12 * 3600 * 1000,
        findConfidentClickMatch: jest.fn(async () => ({
          ...CONFIDENT_MATCH,
          rung: 'click_name',
          locationTrusted: false,
          evidence: "the reviewer's last name matches this customer's; no other clicker at this location in the window",
        })),
        findLikelyReviewers: jest.fn(async () => []),
      }));
      db.__state.rows.customers.push({
        id: 'cust-clicker', first_name: 'Jane', last_name: 'Doe',
        has_left_google_review: false, review_marked_at: null,
      });
      feedWithUnmatchedReview();

      await service.syncAllReviews();

      const review = db.__state.rows.google_reviews.find(r => r.gbp_review_name === 'accounts/1/locations/2/reviews/rev-click');
      expect(review.customer_id).toBe('cust-clicker');
      expect(review.link_source).toBe('click_auto');
      const notifs = (db.__state.rows.notifications || []).filter(n => n.category === 'review');
      expect(notifs).toHaveLength(1);
      // The WHY is the matcher's evidence verbatim — no canned claim about
      // other clicks the rung never checked (GH codex r2 P2). The admin
      // brevity guard keeps a long bell's whole text in `detail`.
      const evidenceText = "(the reviewer's last name matches this customer's; no other clicker at this location in the window)";
      expect(notifs[0].detail || notifs[0].body).toContain(evidenceText);
      expect(notifs[0].detail || notifs[0].body).not.toContain('other clicks in the window were other names');
    });

    test('a location-less legacy click_name match refuses when a second unlinked review at ANOTHER location shares its forward window; alone it links; a trusted location keeps the guard scoped (GH codex r2 P1)', async () => {
      process.env.GATE_REVIEW_CLICK_AUTOLINK = 'true';
      const recent = Date.now() - 2 * 24 * 3600 * 1000;
      const clickedAt = new Date(recent - 10 * 60000).toISOString();
      // Held by closure so the location trust can flip between runs.
      const match = {
        customerId: 'cust-clicker',
        clickedAt,
        clickOffsetMs: 10 * 60000,
        clickOffsetLabel: '10m before',
        rung: 'click_name',
        evidence: "the reviewer's last name matches this customer's; no other clicker at this location in the window",
        locationTrusted: false,
      };
      jest.doMock('../services/review-click-correlation', () => ({
        AUTO_LINK_MAX_BEFORE_MS: 12 * 3600 * 1000,
        findConfidentClickMatch: jest.fn(async () => match),
        findLikelyReviewers: jest.fn(async () => []),
      }));
      db.__state.rows.customers.push({
        id: 'cust-clicker', first_name: 'Sam', last_name: 'Northgate',
        has_left_google_review: false, review_marked_at: null,
      });
      // Two same-surname unlinked reviews inside the click's forward window,
      // one per GBP location. The legacy click carries no location, so
      // neither review can claim it — whichever location synced first
      // would otherwise take the customer.
      const seedRival = (n, locationId) => db.__state.rows.google_reviews.push({
        id: `rival-${n}`,
        google_review_id: `accounts/1/locations/${n}/reviews/rival-${n}`,
        gbp_review_name: `accounts/1/locations/${n}/reviews/rival-${n}`,
        location_id: locationId,
        reviewer_name: 'slim northgate',
        star_rating: 5,
        review_text: 'Nice',
        review_created_at: new Date(recent + n * 60000).toISOString(),
        customer_id: null,
        missing_since: null,
        review_reply: null,
      });
      seedRival(1, 'bradenton');
      seedRival(2, 'sarasota');
      global.fetch = jest.fn(async (url) => {
        if (String(url).includes('places.googleapis.com')) {
          return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
        }
        return jsonResponse({ reviews: [] });
      });

      await service.syncAllReviews();

      const rivals = () => db.__state.rows.google_reviews.filter(r => String(r.id).startsWith('rival-'));
      expect(rivals().every(r => r.customer_id == null)).toBe(true);
      expect(db.__state.rows.customers[0].has_left_google_review).toBe(false);

      // Alone in its forward window across every location: links.
      db.__state.rows.google_reviews = db.__state.rows.google_reviews.filter(r => r.id !== 'rival-2');
      await service.syncAllReviews();
      expect(rivals().map(r => [r.id, r.customer_id])).toEqual([['rival-1', 'cust-clicker']]);
      expect(db.__state.rows.customers[0].has_left_google_review).toBe(true);

      // A trusted, location-matched click (sole_click / click_near / a
      // stamped click_name pair) keeps the guard scoped to its own GBP: the
      // other location's review does not block.
      db.__state.rows.google_reviews[db.__state.rows.google_reviews.findIndex(r => r.id === 'rival-1')].customer_id = null;
      db.__state.rows.customers[0].has_left_google_review = false;
      seedRival(2, 'sarasota');
      match.locationTrusted = true;
      await service.syncAllReviews();
      expect(rivals().find(r => r.id === 'rival-1').customer_id).toBe('cust-clicker');
    });

    test('gate OFF: even a confident match stays a manual-queue notification, no link', async () => {
      const findConfidentClickMatch = jest.fn(async () => CONFIDENT_MATCH);
      jest.doMock('../services/review-click-correlation', () => ({
        AUTO_LINK_MAX_BEFORE_MS: 12 * 3600 * 1000,
        findConfidentClickMatch,
        findLikelyReviewers: jest.fn(async () => []),
      }));
      feedWithUnmatchedReview();

      await service.syncAllReviews();

      const review = db.__state.rows.google_reviews.find(r => r.gbp_review_name === 'accounts/1/locations/2/reviews/rev-click');
      expect(review.customer_id).toBeNull();
      expect(review.link_source).toBeUndefined();
      expect(findConfidentClickMatch).not.toHaveBeenCalled();
      const notifs = (db.__state.rows.notifications || []).filter(n => n.category === 'review');
      expect(notifs).toHaveLength(1);
      expect(notifs[0].title).toContain('Unlinked');
    });

    test('gate ON but no confident match → normal unlinked notification', async () => {
      process.env.GATE_REVIEW_CLICK_AUTOLINK = 'true';
      jest.doMock('../services/review-click-correlation', () => ({
        AUTO_LINK_MAX_BEFORE_MS: 12 * 3600 * 1000,
        findConfidentClickMatch: jest.fn(async () => null),
        findLikelyReviewers: jest.fn(async () => []),
      }));
      feedWithUnmatchedReview();

      await service.syncAllReviews();

      const review = db.__state.rows.google_reviews.find(r => r.gbp_review_name === 'accounts/1/locations/2/reviews/rev-click');
      expect(review.customer_id).toBeNull();
      const notifs = (db.__state.rows.notifications || []).filter(n => n.category === 'review');
      expect(notifs).toHaveLength(1);
      expect(notifs[0].title).toContain('Unlinked');
    });

    test('retro sweep links a review parked unlinked on an EARLIER sync', async () => {
      process.env.GATE_REVIEW_CLICK_AUTOLINK = 'true';
      jest.doMock('../services/review-click-correlation', () => ({
        AUTO_LINK_MAX_BEFORE_MS: 12 * 3600 * 1000,
        findConfidentClickMatch: jest.fn(async () => CONFIDENT_MATCH),
        findLikelyReviewers: jest.fn(async () => []),
      }));
      db.__state.rows.customers.push({
        id: 'cust-clicker', first_name: 'Jane', last_name: 'Doe',
        has_left_google_review: false, review_marked_at: null,
      });
      // Parked on a previous run: already synced + unlinked, so this run's
      // upsert is NOT an insert and never reaches the collector — only the
      // end-of-run retro sweep can link it.
      db.__state.rows.google_reviews.push({
        id: 'parked-1',
        google_review_id: 'accounts/1/locations/2/reviews/gid-parked-1',
        gbp_review_name: 'accounts/1/locations/2/reviews/gid-parked-1',
        location_id: 'bradenton',
        reviewer_name: 'MysteryHandle',
        star_rating: 5,
        review_text: 'Nice',
        review_created_at: new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString(),
        customer_id: null,
        missing_since: null,
        review_reply: null,
      });
      global.fetch = jest.fn(async (url) => {
        if (String(url).includes('places.googleapis.com')) {
          return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
        }
        return jsonResponse({ reviews: [{
          name: 'accounts/1/locations/2/reviews/gid-parked-1',
          reviewer: { displayName: 'MysteryHandle' },
          starRating: 'FIVE',
          comment: 'Nice',
          createTime: db.__state.rows.google_reviews[0].review_created_at,
        }] });
      });

      await service.syncAllReviews();

      const review = db.__state.rows.google_reviews.find(r => r.google_review_id === 'accounts/1/locations/2/reviews/gid-parked-1');
      expect(review.customer_id).toBe('cust-clicker');
      expect(review.link_source).toBe('click_auto');
      expect(db.__state.rows.customers[0].has_left_google_review).toBe(true);
    });

    test('one click claimed by TWO unlinked reviews in its window links NEITHER (ambiguous)', async () => {
      process.env.GATE_REVIEW_CLICK_AUTOLINK = 'true';
      const recent = Date.now() - 2 * 24 * 3600 * 1000;
      const clickedAt = new Date(recent - 10 * 60000).toISOString();
      jest.doMock('../services/review-click-correlation', () => ({
        AUTO_LINK_MAX_BEFORE_MS: 12 * 3600 * 1000,
        findConfidentClickMatch: jest.fn(async () => ({
          customerId: 'cust-clicker',
          clickedAt,
          clickOffsetMs: 10 * 60000,
          clickOffsetLabel: '10m before',
        })),
        findLikelyReviewers: jest.fn(async () => []),
      }));
      db.__state.rows.customers.push({
        id: 'cust-clicker', first_name: 'Jane', last_name: 'Doe',
        has_left_google_review: false, review_marked_at: null,
      });
      // Two unlinked reviews at the same location, both inside the click's
      // forward window — the click cannot say which one the customer wrote.
      for (const n of [1, 2]) {
        db.__state.rows.google_reviews.push({
          id: `rival-${n}`,
          google_review_id: `accounts/1/locations/2/reviews/rival-${n}`,
          gbp_review_name: `accounts/1/locations/2/reviews/rival-${n}`,
          location_id: 'bradenton',
          reviewer_name: `Handle${n}`,
          star_rating: 5,
          review_text: 'Nice',
          review_created_at: new Date(recent + n * 60000).toISOString(),
          customer_id: null,
          missing_since: null,
          review_reply: null,
        });
      }
      global.fetch = jest.fn(async (url) => {
        if (String(url).includes('places.googleapis.com')) {
          return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 20 }) };
        }
        return jsonResponse({ reviews: [] });
      });

      await service.syncAllReviews();

      const rivals = db.__state.rows.google_reviews.filter(r => String(r.id).startsWith('rival-'));
      expect(rivals.every(r => r.customer_id == null)).toBe(true);
      expect(db.__state.rows.customers[0].has_left_google_review).toBe(false);
    });
  });
});

describe('bad-review bell: one pass after every review sync', () => {
  let db;
  let service;
  let syncLowRatingReviewAlerts;
  let recordActivation;

  beforeEach(() => {
    jest.resetModules();
    process.env.GOOGLE_MAPS_API_KEY = 'maps-key';
    db = createDbMock();
    jest.doMock('../models/db', () => db);
    syncLowRatingReviewAlerts = jest.fn(async () => ({ raised: 1, failed: 0, closed: 0 }));
    recordActivation = jest.fn(async () => null);
    jest.doMock('../services/review-low-rating-alert', () => ({ syncLowRatingReviewAlerts, recordActivation }));
    service = require('../services/google-business');
    service._clients = {};
    service._getHeaders = jest.fn(async () => ({ Authorization: 'Bearer test' }));
  });
  afterEach(() => { delete global.fetch; delete process.env.GOOGLE_MAPS_API_KEY; });

  test('runs once, after the reviews are stored (Places fallback path)', async () => {
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return { ok: true, json: async () => ({ reviews: [{ authorAttribution: { displayName: 'New Person' }, rating: 1, text: { text: 'Never showed up' }, publishTime: new Date((1779307900) * 1000).toISOString() }] }) };
      }
      return { ok: true, json: async () => ({ rating: 4, userRatingCount: 31 }) };
    });
    let storedAtActivation = null;
    recordActivation.mockImplementation(async () => { storedAtActivation = db.__state.rows.google_reviews.some((r) => r.reviewer_name === 'New Person'); return null; });
    let storedWhenCalled = null;
    syncLowRatingReviewAlerts.mockImplementation(async () => { storedWhenCalled = db.__state.rows.google_reviews.some((r) => r.reviewer_name === 'New Person'); return {}; });
    await service.syncAllReviews();
    expect(syncLowRatingReviewAlerts).toHaveBeenCalledTimes(1);
    expect(storedWhenCalled).toBe(true);
    // the boundary is fixed BEFORE the pull stores anything
    expect(recordActivation).toHaveBeenCalledTimes(1);
    expect(storedAtActivation).toBe(false);
  });

  test('GBP recovery catch-up ingests a new 1-star review absent from the Places relevance sample', async () => {
    // Run 1: GBP down -> Places API (New) returns only relevance-ranked 5-star review
    service._getClient = jest.fn(async () => null);
    global.fetch = jest.fn(async (url, opts) => {
      if (String(opts?.headers?.['X-Goog-FieldMask'] || '').includes('reviews')) {
        return {
          ok: true,
          json: async () => ({
            reviews: [{
              authorAttribution: { displayName: 'Older Happy' },
              rating: 5,
              text: { text: 'Great service' },
              publishTime: '2026-04-01T12:00:00Z',
            }],
          }),
        };
      }
      return { ok: true, json: async () => ({ rating: 4.9, userRatingCount: 32 }) };
    });

    await service.syncAllReviews();
    expect(db.__state.rows.google_reviews.some((r) => r.reviewer_name === 'Missed One Star')).toBe(false);

    // Run 2: GBP recovers -> full paginated GBP feed ingests the 1-star review absent from Places
    service._getClient = jest.fn(async () => ({}));
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes('places.googleapis.com')) {
        return { ok: true, json: async () => ({ rating: 4.8, userRatingCount: 32 }) };
      }
      return jsonResponse({
        reviews: [
          {
            name: 'accounts/1/locations/2/reviews/rev-old-5',
            reviewer: { displayName: 'Older Happy' },
            starRating: 'FIVE',
            comment: 'Great service',
            createTime: '2026-04-01T12:00:00Z',
          },
          {
            name: 'accounts/1/locations/2/reviews/rev-new-1',
            reviewer: { displayName: 'Missed One Star' },
            starRating: 'ONE',
            comment: 'Tech missed the backyard',
            createTime: '2026-05-20T15:00:00Z',
          },
        ],
      });
    });

    await service.syncAllReviews();
    const caughtUp = db.__state.rows.google_reviews.find((r) => r.reviewer_name === 'Missed One Star');
    expect(caughtUp).toMatchObject({
      star_rating: 1,
      review_text: 'Tech missed the backyard',
      gbp_review_name: 'accounts/1/locations/2/reviews/rev-new-1',
    });
    expect(syncLowRatingReviewAlerts).toHaveBeenCalledTimes(2);
  });

  test('syncLocationRecentReviews fetches page 1 with signal, stores only the matched review when targeted, and handles misses/unknown locations', async () => {
    const unknown = await service.syncLocationRecentReviews('nonexistent-office');
    expect(unknown).toEqual({ synced: 0, new: 0, skipped: 'unknown_location' });

    const ac = new AbortController();
    const getReviewsSpy = jest.spyOn(service, 'getReviews').mockResolvedValueOnce({
      reviews: [
        {
          name: 'accounts/1/locations/2/reviews/rev-older',
          reviewId: 'rev-older',
          reviewer: { displayName: 'Older Reviewer' },
          starRating: 'FIVE',
          comment: 'Older review',
          createTime: '2026-04-01T12:00:00Z',
        },
        {
          name: 'accounts/1/locations/2/reviews/rev-fresh-404',
          reviewId: 'rev-fresh-404',
          reviewer: { displayName: 'Fresh Reviewer' },
          starRating: 'FIVE',
          comment: 'Fast pest service',
          createTime: '2026-05-25T15:00:00Z',
        },
      ],
    });

    const hit = await service.syncLocationRecentReviews('bradenton', {
      reviewResourceName: 'accounts/1/locations/2/reviews/rev-fresh-404',
      signal: ac.signal,
    });
    expect(hit).toEqual({ synced: 1, new: 1, errors: [] });
    expect(getReviewsSpy).toHaveBeenCalledWith('accounts/1/locations/2', 'bradenton', 50, null, { signal: ac.signal });
    expect(db.__state.rows.google_reviews.map((r) => r.gbp_review_name)).toEqual([
      'accounts/1/locations/2/reviews/rev-fresh-404',
    ]);
    expect(syncLowRatingReviewAlerts).toHaveBeenCalledTimes(1);

    // When target review is not present on page 1, returns synced: 0 so Pub/Sub retries instead of falsely ACKing
    getReviewsSpy.mockResolvedValueOnce({
      reviews: [
        {
          name: 'accounts/1/locations/2/reviews/rev-older',
          reviewId: 'rev-older',
          reviewer: { displayName: 'Older Reviewer' },
          starRating: 'FIVE',
          comment: 'Older review',
          createTime: '2026-04-01T12:00:00Z',
        },
      ],
    });
    const miss = await service.syncLocationRecentReviews('bradenton', {
      reviewResourceName: 'accounts/1/locations/2/reviews/rev-still-replicating',
    });
    expect(miss).toEqual({ synced: 0, new: 0, errors: [] });
    expect(syncLowRatingReviewAlerts).toHaveBeenCalledTimes(1);
  });
});
