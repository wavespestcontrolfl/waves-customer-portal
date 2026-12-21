jest.mock('../models/db', () => jest.fn());
const mockNotify = jest.fn(async () => ({}));
jest.mock('../services/notification-service', () => ({ notifyAdmin: (...a) => mockNotify(...a) }));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
// Advisory-lock pass-through: the payout money boundary and manual
// attribution run under gbp-review-sync:<loc>; lock-busy behavior is
// asserted separately by overriding this mock per-test.
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (name, fn) => fn()),
  isLocked: jest.fn(async () => false),
  recordJobStart: jest.fn(async () => {}),
  recordJobEnd: jest.fn(async () => {}),
  // Real predicate, not a stub: the lock-busy tests below assert on it.
  wasLockSkipped: (result) => !!(result && result.skipped === true
    && ['lease_held', 'no_connection'].includes(result.reason)),
}));
// The match queue's evidence reader runs raw SQL the query-builder mock below does not model.
jest.mock('../services/review-link-candidates', () => ({ loadEvidenceCandidates: jest.fn(async () => []) }));
const ReviewIncentives = require('../services/review-incentives');
const { loadEvidenceCandidates } = require('../services/review-link-candidates');

function createDbMock(initialRows = {}) {
  const state = {
    rows: {
      review_incentive_payouts: [],
      scheduled_services: [],
      review_requests: [],
      google_reviews: [],
      customers: [],
      technicians: [],
      activity_log: [],
      ...initialRows,
      // Mirror Postgres column default (`service_records.status DEFAULT 'completed'`)
      // while preserving explicit statuses (including null/cancelled/in_progress).
      service_records: (initialRows.service_records || []).map((row) => (
        Object.prototype.hasOwnProperty.call(row, 'status') ? row : { status: 'completed', ...row }
      )),
    },
  };

  function tableName(input) {
    return String(input).split(/\s+as\s+/i)[0];
  }

  function valueFor(row, column) {
    const key = String(column).split('.').pop();
    return row[key];
  }

  function compareOrders(a, b, orders) {
    for (const spec of orders) {
      const key = typeof spec === 'string' ? spec : spec.column;
      const dir = typeof spec === 'string' ? 'asc' : (spec.order || 'asc');
      const nulls = typeof spec === 'object' ? spec.nulls : null;
      const av = valueFor(a, key);
      const bv = valueFor(b, key);
      if (av === bv) continue;
      if (av == null || bv == null) {
        if (nulls === 'last') return av == null ? 1 : -1;
        if (nulls === 'first') return av == null ? -1 : 1;
        return av == null ? 1 : -1;
      }
      const result = av > bv ? 1 : -1;
      return dir === 'desc' ? -result : result;
    }
    return 0;
  }

  function filteredRows(query) {
    let rows = [...(state.rows[query.table] || [])];
    if (query.joins && query.joins.includes('google_reviews') && query.table === 'review_incentive_payouts') {
      rows = rows.map((row) => {
        const gr = row.google_review_id
          ? (state.rows.google_reviews || []).find((g) => g.id === row.google_review_id)
          : null;
        return {
          ...row,
          __joined_gr: gr || null,
          review_star_rating: gr?.star_rating ?? row.review_star_rating ?? null,
          review_text: gr?.review_text ?? row.review_text ?? null,
          review_missing_since: gr?.missing_since ?? row.review_missing_since ?? null,
          review_link_source: gr?.link_source ?? row.review_link_source ?? null,
        };
      });
    }
    rows = rows.filter((row) => query.equals.every(([key, value]) => valueFor(row, key) === value));
    rows = rows.filter((row) => query.notEquals.every(([key, value]) => valueFor(row, key) !== value));
    rows = rows.filter((row) => query.notNull.every((key) => valueFor(row, key) != null));
    rows = rows.filter((row) => query.nulls.every((key) => valueFor(row, key) == null));
    rows = rows.filter((row) => query.ins.every(([key, values]) => values.includes(valueFor(row, key))));
    rows = rows.filter((row) => (query.rawFilters || []).every((fn) => fn(row)));
    rows = rows.filter((row) => query.ops.every(([key, op, value]) => {
      const left = valueFor(row, key);
      if (left == null) return false;
      if (op === '>=') return left >= value;
      if (op === '<=') return left <= value;
      if (op === '>') return left > value;
      if (op === '<') return left < value;
      return left === value;
    }));
    if (query.rawOrder) {
      rows.sort((a, b) => query.rawOrder(a) - query.rawOrder(b) || String(a.last_name || '').localeCompare(String(b.last_name || '')));
    }
    if (query.orders && query.orders.length) {
      rows.sort((a, b) => compareOrders(a, b, query.orders));
    }
    return query.limitValue ? rows.slice(0, query.limitValue) : rows;
  }

  function makeQuery(inputTable) {
    const query = {
      table: tableName(inputTable),
      equals: [],
      notEquals: [],
      notNull: [],
      nulls: [],
      ops: [],
      ins: [],
      joins: [],
      rawFilters: [],
      // Raw OR clauses are pass-throughs (the mock does not model the
      // customer search's LIKE group); their SQL + bindings are captured so
      // a test can assert what the search binds.
      rawWheres: [],
      orders: [],
      limitValue: null,
      where(arg, op, value) {
        if (typeof arg === 'function') {
          // knex binds the builder as `this` AND passes it — callbacks use either.
          arg.call(this, this);
          return this;
        }
        if (arg && typeof arg === 'object') {
          Object.entries(arg).forEach(([key, val]) => this.equals.push([key, val]));
          return this;
        }
        if (arguments.length === 3) {
          if (op === '!=') this.notEquals.push([arg, value]);
          else this.ops.push([arg, op, value]);
          return this;
        }
        this.equals.push([arg, op]);
        return this;
      },
      orWhere() { return this; },
      whereILike() { return this; },
      orWhereILike() { return this; },
      orWhereRaw(sql, bindings) { this.rawWheres.push([String(sql), bindings || []]); return this; },
      whereNot(column, value) { this.notEquals.push([column, value]); return this; },
      whereIn(column, values) { this.ins.push([column, values]); return this; },
      whereNotNull(column) { this.notNull.push(column); return this; },
      whereNull(column) { this.nulls.push(column); return this; },
      whereRaw(sql, bindings = []) {
        const text = String(sql);
        // Recognized raw clauses become row predicates; anything else is a
        // pass-through (matches the google-business-sync mock convention).
        if (text.includes("link_source NOT IN ('manual_no_visit', 'click_auto')")) {
          this.rawFilters.push((row) => row.link_source == null || !['manual_no_visit', 'click_auto'].includes(row.link_source));
        }
        if (text.includes("template_key NOT IN")) {
          const { isAskTemplate } = require('../services/review-outreach-templates');
          this.rawFilters.push((row) => isAskTemplate(row.template_key));
        }
        if (text.includes('sms_sent_at IS NOT NULL OR sent_at IS NOT NULL')) {
          this.rawFilters.push((row) => row.sms_sent_at != null || row.sent_at != null);
        }
        if (text.includes('LEAST(sms_sent_at, sent_at) <=')) {
          const bound = new Date(bindings[0]).getTime();
          this.rawFilters.push((row) => {
            const times = [row.sms_sent_at, row.sent_at].filter(Boolean).map((v) => new Date(v).getTime());
            return times.length > 0 && Math.min(...times) <= bound;
          });
        }
        if (text.includes('(sms_sent_at >= ? AND sms_sent_at <= ?) OR (sent_at >= ? AND sent_at <= ?)')) {
          const minSms = new Date(bindings[0]).getTime();
          const maxSms = new Date(bindings[1]).getTime();
          const minEmail = new Date(bindings[2]).getTime();
          const maxEmail = new Date(bindings[3]).getTime();
          this.rawFilters.push((row) => {
            const smsAt = row.sms_sent_at ? new Date(row.sms_sent_at).getTime() : null;
            const emailAt = row.sent_at ? new Date(row.sent_at).getTime() : null;
            return (smsAt !== null && smsAt >= minSms && smsAt <= maxSms)
              || (emailAt !== null && emailAt >= minEmail && emailAt <= maxEmail);
          });
        }
        if (text.includes('gr.missing_since IS NULL AND COALESCE(gr.star_rating, 0) >=')) {
          const minRating = Number(bindings[0]) || 1;
          this.rawFilters.push((row) => {
            if (row.status === 'paid' || !row.google_review_id) return true;
            const gr = row.__joined_gr;
            return Boolean(gr && gr.missing_since == null && Number(gr.star_rating || 0) >= minRating);
          });
        }
        return this;
      },
      forUpdate() { return this; },
      leftJoin(table) { this.joins.push(tableName(table)); return this; },
      select() { return this; },
      orderBy(column, direction = 'asc') {
        if (Array.isArray(column)) this.orders.push(...column);
        else this.orders.push({ column, order: direction });
        return this;
      },
      orderByRaw(sql) {
        // The attribution search's service-proximity ORDER BY becomes a row
        // sort: customers with a service_records / completed scheduled_services
        // row first, then last name (bindings ignored — window is not modelled).
        if (String(sql).includes('EXISTS (SELECT 1 FROM service_records')) {
          this.rawOrder = (row) => {
            const served = (state.rows.service_records || []).some((r) => r.customer_id === row.id && r.technician_id != null)
              || (state.rows.scheduled_services || []).some((r) => r.customer_id === row.id && r.status === 'completed' && r.technician_id != null);
            return served ? 0 : 1;
          };
        }
        return this;
      },
      limit(value) { this.limitValue = value; return this; },
      // A CLONE, not a live reference (codex P2 test coverage): real
      // Postgres reads never alias a later UPDATE. A "prior state" read
      // before a same-row UPDATE — review-incentives.js's own
      // pre-write `prior` snapshot — needs this to behave like a real
      // pre-write read; a shared reference would silently show the
      // POST-write values by the time the caller compares them.
      async first() { const row = filteredRows(this)[0]; return row ? { ...row } : null; },
      count() {
        return {
          first: async () => ({ count: String(filteredRows(this).length) }),
        };
      },
      insert(row) {
        if (!state.rows[this.table]) state.rows[this.table] = [];
        const inserted = { id: row.id || `${this.table}-${state.rows[this.table].length + 1}`, ...row };
        state.rows[this.table].push(inserted);
        return {
          returning: async () => [inserted],
          onConflict: () => ({ merge: async () => [inserted], ignore: async () => [inserted] }),
        };
      },
      async update(patch) {
        const rows = filteredRows(this);
        rows.forEach((row) => {
          const target = (state.rows[this.table] || []).find((r) => r.id === row.id) || row;
          Object.assign(target, patch);
        });
        return rows.length;
      },
      async del() {
        const matched = new Set(filteredRows(this).map((r) => r.id));
        const before = (state.rows[this.table] || []).length;
        state.rows[this.table] = (state.rows[this.table] || []).filter((r) => !matched.has(r.id));
        return before - state.rows[this.table].length;
      },
      then(resolve, reject) {
        return Promise.resolve(filteredRows(this)).then(resolve, reject);
      },
    };
    return query;
  }

  const conn = jest.fn(makeQuery);
  conn.raw = jest.fn((sql) => sql);
  conn.fn = { now: jest.fn(() => new Date('2026-06-01T12:00:00.000Z')) };
  // The payout money boundary runs its liveness check + insert in one
  // transaction (row-locked in prod); the mock passes the same conn through.
  conn.transaction = async (fn) => fn(conn);
  conn.__state = state;
  return conn;
}

describe('review incentives', () => {
  const policy = {
    enabled: true,
    amountCents: 500,
    currency: 'USD',
    eligibleSources: ['google_review'],
    minRating: 1,
    requireCustomerMatchForGoogle: true,
  };

  test('does not create payouts from rate-page review requests', async () => {
    const conn = createDbMock({
      review_requests: [{
        id: 'request-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_record_id: 'service-1',
        rating: 10,
        rated_at: '2026-05-29T14:00:00.000Z',
        status: 'reviewed',
        service_type: 'General Pest',
        service_date: '2026-05-29',
      }],
    });

    const result = await ReviewIncentives.createPayoutForReviewRequest('request-1', { conn, policy });

    expect(result).toMatchObject({
      created: false,
      skipped: true,
      reason: 'confirmed_google_review_required',
    });
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
  });

  test('a click-auto-linked review never mints a payout until a human confirms the match', async () => {
    const conn = createDbMock({
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: '2026-05-27',
      }],
      google_reviews: [{
        id: 'google-click',
        customer_id: 'customer-1',
        link_source: 'click_auto',
        reviewer_name: 'SunshineGal88',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/click',
      }],
    });

    const result = await ReviewIncentives.createPayoutForGoogleReview('google-click', { conn, policy });

    expect(result).toMatchObject({ created: false, skipped: true, reason: 'not_eligible' });
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
  });

  test('re-attributing a review with a POSTED automatic reply parks it review_edited_after_post inside the relink and rings the bell after commit (codex r36)', async () => {
    mockNotify.mockClear();
    const conn = createDbMock({
      customers: [
        { id: 'customer-1', first_name: 'Customer', last_name: 'One', active: true },
        { id: 'customer-2', first_name: 'Customer', last_name: 'Two', active: true },
      ],
      technicians: [{ id: 'tech-1', name: 'Tech One', active: true }],
      service_records: [],
      google_reviews: [{
        id: 'google-posted',
        customer_id: 'customer-1',
        link_source: 'click_auto',
        auto_linked_at: '2026-05-29T16:05:00.000Z',
        reviewer_name: 'Dana W.',
        star_rating: 5,
        review_text: 'Great',
        review_reply: 'Hi Dana, glad to keep looking after your Venice home.',
        auto_reply_status: 'posted',
        auto_reply_reason: null,
        publish_claimed_until: null,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/posted',
      }],
    });
    await ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-posted', customerId: 'customer-2', technicianId: null, serviceRecordId: null, noVisit: true, adminId: 'admin-1',
    }, { conn });
    const row = conn.__state.rows.google_reviews[0];
    expect(row).toMatchObject({ customer_id: 'customer-2', auto_reply_status: 'parked', auto_reply_reason: 'review_edited_after_post', review_reply: 'Hi Dana, glad to keep looking after your Venice home.' });
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify.mock.calls[0][3].metadata).toMatchObject({ reason: 'review_edited_after_post', cause: 'attribution', needsAction: true });
  });

  test('confirming a click_auto link against the SAME customer requeues a stored pipeline draft (grounding identity changed) — codex r58', async () => {
    mockNotify.mockClear();
    const conn = createDbMock({
      customers: [{ id: 'customer-1', first_name: 'Customer', last_name: 'One', active: true }],
      technicians: [],
      service_records: [],
      google_reviews: [{
        id: 'google-same', customer_id: 'customer-1', link_source: 'click_auto', auto_linked_at: '2026-05-29T16:05:00.000Z',
        reviewer_name: 'Dana W.', star_rating: 5, review_text: 'Great', review_reply: '[DRAFT] Hi Dana, thanks.',
        auto_reply_status: 'drafted', auto_reply_reason: 'shadow', auto_reply_draft: 'Hi Dana, thanks.', publish_claimed_until: null,
        review_created_at: '2026-05-29T16:00:00.000Z', location_id: 'sarasota', google_review_id: 'accounts/1/locations/2/reviews/same',
      }],
    });
    await ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-same', customerId: 'customer-1', technicianId: null, serviceRecordId: null, noVisit: true, adminId: 'admin-1',
    }, { conn });
    expect(conn.__state.rows.google_reviews[0]).toMatchObject({ link_source: 'manual_no_visit', auto_reply_status: 'queued', auto_reply_reason: 'review_changed', auto_reply_draft: null, review_reply: null });
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('re-attribution refuses while an automatic publish holds the review (live publish claim) — hook P1', async () => {
    const conn = createDbMock({
      customers: [
        { id: 'customer-1', first_name: 'Customer', last_name: 'One', active: true },
        { id: 'customer-2', first_name: 'Customer', last_name: 'Two', active: true },
      ],
      technicians: [],
      service_records: [],
      google_reviews: [{
        id: 'google-inflight', customer_id: 'customer-1', link_source: 'click_auto', auto_linked_at: '2026-05-29T16:05:00.000Z',
        reviewer_name: 'Dana W.', star_rating: 5, review_text: 'Great', review_reply: null,
        auto_reply_status: 'queued', auto_reply_reason: null, publish_claimed_until: '2099-01-01T00:00:00.000Z',
        review_created_at: '2026-05-29T16:00:00.000Z', location_id: 'sarasota', google_review_id: 'accounts/1/locations/2/reviews/inflight',
      }],
    });
    await expect(ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-inflight', customerId: 'customer-2', technicianId: null, serviceRecordId: null, noVisit: true, adminId: 'admin-1',
    }, { conn })).rejects.toMatchObject({ code: 'reply_publish_in_flight', statusCode: 409 });
    expect(conn.__state.rows.google_reviews[0].customer_id).toBe('customer-1');
  });

  test('an explicit no-visit confirm never auto-resolves a technician or mints a payout', async () => {
    // The customer HAS a resolvable prior service — exactly the case where
    // the technician resolver would otherwise hijack a "Confirm match (no
    // visit on file)" click into a paid 'manual' link (pre-push P0).
    const conn = createDbMock({
      customers: [{
        id: 'customer-1',
        first_name: 'Customer',
        last_name: 'One',
        active: true,
      }],
      technicians: [{ id: 'tech-1', name: 'Tech One', active: true }],
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: '2026-05-27',
      }],
      google_reviews: [{
        id: 'google-click',
        customer_id: 'customer-1',
        link_source: 'click_auto',
        reviewer_name: 'SunshineGal88',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/click',
      }],
    });

    const result = await ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-click',
      customerId: 'customer-1',
      technicianId: null,
      serviceRecordId: null,
      noVisit: true,
      adminId: 'admin-1',
    }, { conn, policy });

    expect(result).toMatchObject({ created: false, skipped: true, reason: 'payout_policy_ineligible' });
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
    expect(conn.__state.rows.google_reviews[0]).toMatchObject({
      customer_id: 'customer-1',
      link_source: 'manual_no_visit',
    });
  });

  test('does not create duplicate payouts for the same Google review', async () => {
    const conn = createDbMock({
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: '2026-05-27',
      }],
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-1',
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
      }],
    });

    const first = await ReviewIncentives.createPayoutForGoogleReview('google-1', { conn, policy });
    const second = await ReviewIncentives.createPayoutForGoogleReview('google-1', { conn, policy });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.reason).toBe('duplicate');
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(1);
  });

  test('does not create payouts for reviews before the program start', async () => {
    const conn = createDbMock({
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: '2026-05-27',
      }],
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-1',
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
      }],
    });

    const result = await ReviewIncentives.createPayoutForGoogleReview('google-1', {
      conn,
      policy: { ...policy, programStartsAt: '2026-06-01T00:00:00.000Z' },
    });

    expect(result).toMatchObject({
      created: false,
      skipped: true,
      reason: 'before_program_start',
    });
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
  });

  test('lists the review matcher\'s open decisions with the customer they name, outside the period and the program window (owner 2026-10-31)', async () => {
    const conn = createDbMock({
      customers: [
        { id: 'customer-dana', first_name: 'Dana', last_name: 'Fenwick', active: true },
        { id: 'customer-gwen', first_name: 'Gwen', last_name: 'Harlowe', active: true },
      ],
      google_reviews: [
        {
          // A year-old unlinked review the matcher pauses: listed though it predates the program.
          id: 'review-pause', customer_id: null, reviewer_name: 'Dana Fenwikc', star_rating: 5,
          review_created_at: '2025-12-13T16:00:00.000Z', location_id: 'bradenton',
          name_match_result: 'pause', name_match_customer_id: 'customer-dana', name_match_reason: 'near',
        },
        {
          // A disputed link stays visible even after its bonus was paid.
          id: 'review-disputed', customer_id: 'customer-gwen', reviewer_name: 'Gwen Harlowe', star_rating: 5,
          review_created_at: '2025-01-01T16:00:00.000Z', location_id: 'parrish',
          name_match_result: 'disputed', name_match_customer_id: 'customer-gwen', name_match_reason: 'clash_early',
        },
        {
          // Matched by a person since the pass ran: the suggestion is closed.
          id: 'review-closed', customer_id: 'customer-gwen', reviewer_name: 'Gwen Harlowe', star_rating: 5,
          review_created_at: '2025-02-01T16:00:00.000Z', location_id: 'sarasota',
          name_match_result: 'pause', name_match_customer_id: 'customer-dana', name_match_reason: 'near',
        },
      ],
      review_incentive_payouts: [{ id: 'payout-1', google_review_id: 'review-disputed' }],
    });

    const queue = await ReviewIncentives.getAttributionQueue({
      conn,
      policy: { ...policy, programStartsAt: '2026-06-01T00:00:00.000Z' },
      days: 30,
    });

    expect(queue.items.map((item) => [item.id, item.reason, item.nameMatchResult, item.suggestedCustomerId, item.suggestedCustomerName, item.customerName])).toEqual([
      ['review-pause', 'name_match_pause', 'pause', 'customer-dana', 'Dana Fenwick', null],
      ['review-disputed', 'name_match_disputed', 'disputed', 'customer-gwen', 'Gwen Harlowe', 'Gwen Harlowe'],
    ]);
  });

  test('Match confirms a queued matcher suggestion on an old review without a payout; a plain old review is still refused', async () => {
    const oldReview = {
      id: 'review-old', customer_id: null, reviewer_name: 'Dana Fenwikc', star_rating: 5,
      review_created_at: '2025-12-13T16:00:00.000Z', location_id: 'bradenton', google_review_id: 'accounts/1/locations/2/reviews/old',
    };
    const make = (extra) => createDbMock({
      customers: [{ id: 'customer-dana', first_name: 'Dana', last_name: 'Fenwick', active: true }],
      technicians: [],
      service_records: [],
      google_reviews: [{ ...oldReview, ...extra }],
    });
    const attrs = { reviewId: 'review-old', customerId: 'customer-dana', technicianId: null, serviceRecordId: null, noVisit: true, adminId: 'admin-1' };
    const programPolicy = { ...policy, programStartsAt: '2026-06-01T00:00:00.000Z' };

    const queued = make({ name_match_result: 'pause', name_match_customer_id: 'customer-dana', name_match_reason: 'near' });
    await ReviewIncentives.manualAttributeGoogleReview(attrs, { conn: queued, policy: programPolicy });
    expect(queued.__state.rows.google_reviews[0]).toMatchObject({ customer_id: 'customer-dana', link_source: 'manual_no_visit' });
    expect(queued.__state.rows.review_incentive_payouts).toHaveLength(0);

    const plain = make({});
    await expect(ReviewIncentives.manualAttributeGoogleReview(attrs, { conn: plain, policy: programPolicy }))
      .rejects.toMatchObject({ code: 'review_before_program_start' });
    expect(plain.__state.rows.google_reviews[0].customer_id).toBeNull();

    // A disputed link never moves to another customer here, whatever the payout rules say: the first
    // customer's review flag would stay set with no review behind it.
    const disputed = make({ customer_id: 'customer-first', name_match_result: 'disputed', name_match_customer_id: 'customer-first', name_match_reason: 'clash_early' });
    await expect(ReviewIncentives.manualAttributeGoogleReview(attrs, { conn: disputed, policy }))
      .rejects.toMatchObject({ code: 'disputed_link_move', statusCode: 409 });
    expect(disputed.__state.rows.google_reviews[0].customer_id).toBe('customer-first');

    // A disputed click auto-link keeps its own correction path (its reversal owns the flag).
    const clickAuto = make({
      customer_id: 'customer-first', link_source: 'click_auto', auto_linked_at: '2025-12-13T16:05:00.000Z',
      name_match_result: 'disputed', name_match_customer_id: 'customer-first', name_match_reason: 'clash_early',
    });
    await ReviewIncentives.manualAttributeGoogleReview(attrs, { conn: clickAuto, policy });
    expect(clickAuto.__state.rows.google_reviews[0]).toMatchObject({ customer_id: 'customer-dana', link_source: 'manual_no_visit' });
  });

  test('candidate search puts the matcher\'s suggestion first even when the name search misses it', async () => {
    const conn = createDbMock({
      customers: [
        { id: 'customer-dana', first_name: 'Dana', last_name: 'Fenwick', active: true },
        // Sorts first by surname, so only the pin can put the suggestion ahead of it.
        { id: 'customer-other', first_name: 'Dana', last_name: 'Aaronson', active: true },
      ],
      google_reviews: [{
        id: 'review-pause', customer_id: null, reviewer_name: 'Dana Fenwikc', star_rating: 5,
        review_created_at: '2026-09-01T16:00:00.000Z', location_id: 'bradenton',
        google_review_id: 'accounts/1/locations/2/reviews/pause',
        name_match_result: 'pause', name_match_customer_id: 'customer-dana', name_match_reason: 'near',
      }],
    });
    const result = await ReviewIncentives.searchAttributionCandidates({ reviewId: 'review-pause', conn });
    expect(result.candidates[0].id).toBe('customer-dana');
  });

  test('excludes historical reviews from the attribution queue after program start', async () => {
    const conn = createDbMock({
      google_reviews: [
        {
          id: 'old-google',
          customer_id: null,
          reviewer_name: 'Old Customer',
          star_rating: 5,
          review_created_at: '2026-05-29T16:00:00.000Z',
          location_id: 'sarasota',
          google_review_id: 'accounts/1/locations/2/reviews/old',
        },
        {
          id: 'new-google',
          customer_id: null,
          reviewer_name: 'New Customer',
          star_rating: 5,
          review_created_at: '2026-06-01T16:00:00.000Z',
          location_id: 'sarasota',
          google_review_id: 'accounts/1/locations/2/reviews/new',
        },
      ],
    });

    const queue = await ReviewIncentives.getAttributionQueue({
      conn,
      policy: { ...policy, programStartsAt: '2026-06-01T00:00:00.000Z' },
      days: 365,
    });

    expect(queue.count).toBe(1);
    expect(queue.items[0]).toMatchObject({
      id: 'new-google',
      reason: 'missing_customer',
    });
  });

  test('dashboard visibility counts only post-program Google reviews', async () => {
    const conn = createDbMock({
      google_reviews: [
        {
          id: 'old-google',
          customer_id: null,
          reviewer_name: 'Old Customer',
          star_rating: 5,
          review_created_at: '2026-05-29T16:00:00.000Z',
          location_id: 'sarasota',
          google_review_id: 'accounts/1/locations/2/reviews/old',
        },
        {
          id: 'new-google',
          customer_id: null,
          reviewer_name: 'New Customer',
          star_rating: 5,
          review_created_at: '2026-06-01T16:00:00.000Z',
          location_id: 'sarasota',
          google_review_id: 'accounts/1/locations/2/reviews/new',
        },
        {
          id: 'stats-row',
          customer_id: null,
          reviewer_name: '_stats',
          star_rating: 5,
          review_created_at: '2026-06-01T18:00:00.000Z',
          location_id: 'sarasota',
          google_review_id: 'stats',
        },
      ],
    });

    const dashboard = await ReviewIncentives.getDashboard({
      conn,
      policy: { ...policy, programStartsAt: '2026-06-01T00:00:00.000Z' },
      periodStart: '2026-05-01T00:00:00.000Z',
      periodEnd: '2026-06-02T00:00:00.000Z',
    });

    expect(dashboard.period).toMatchObject({
      effectiveStart: '2026-06-01T00:00:00.000Z',
      programStartsAt: '2026-06-01T00:00:00.000Z',
    });
    expect(dashboard.summary.confirmedGoogleReviews).toBe(1);
    expect(dashboard.summary.unattributedGoogleReviews).toBe(1);
  });

  test('attributes a matched Google review to the most recent technician service', async () => {
    const conn = createDbMock({
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-2',
        service_date: '2026-05-27',
      }],
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-1',
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
      }],
    });

    const result = await ReviewIncentives.createPayoutForGoogleReview('google-1', { conn, policy });

    expect(result.created).toBe(true);
    expect(conn.__state.rows.review_incentive_payouts[0]).toMatchObject({
      technician_id: 'tech-2',
      customer_id: 'customer-1',
      service_record_id: 'service-1',
      google_review_id: 'google-1',
      source: 'google_review',
      amount_cents: 500,
    });
  });

  test('uses Eastern business dates when attributing late-night Google reviews', async () => {
    const conn = createDbMock({
      service_records: [
        {
          id: 'sunday-service',
          customer_id: 'customer-1',
          technician_id: 'tech-sunday',
          service_date: '2026-05-31',
        },
        {
          id: 'monday-service',
          customer_id: 'customer-1',
          technician_id: 'tech-monday',
          service_date: '2026-06-01',
        },
      ],
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-1',
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: '2026-06-01T02:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
      }],
    });

    const result = await ReviewIncentives.createPayoutForGoogleReview('google-1', { conn, policy });

    expect(result.created).toBe(true);
    expect(conn.__state.rows.review_incentive_payouts[0]).toMatchObject({
      technician_id: 'tech-sunday',
      service_record_id: 'sunday-service',
      pay_period_start: '2026-05-25',
      pay_period_end: '2026-05-31',
    });
  });

  test('manually attributes an unmatched Google review to a customer technician visit', async () => {
    const conn = createDbMock({
      customers: [{
        id: 'customer-1',
        first_name: 'Customer',
        last_name: 'One',
        phone: '9415550101',
        address_line1: '123 Main St',
        city: 'Sarasota',
        active: true,
      }],
      technicians: [{
        id: 'tech-1',
        name: 'Tech One',
        active: true,
      }],
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: '2026-05-27',
      }],
      google_reviews: [{
        id: 'google-1',
        customer_id: null,
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
      }],
    });

    const result = await ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-1',
      customerId: 'customer-1',
      serviceRecordId: 'service-1',
      adminId: 'admin-1',
    }, { conn, policy });

    expect(result.created).toBe(true);
    expect(conn.__state.rows.google_reviews[0].customer_id).toBe('customer-1');
    expect(conn.__state.rows.review_incentive_payouts[0]).toMatchObject({
      technician_id: 'tech-1',
      customer_id: 'customer-1',
      service_record_id: 'service-1',
      google_review_id: 'google-1',
      source: 'google_review',
      amount_cents: 500,
    });
    expect(conn.__state.rows.review_incentive_payouts[0].attribution_snapshot).toContain('manual_admin_match');
    // Find by action, not index — the manual match now ALSO writes the
    // review_manual_marked row (has_left_google_review parity with the sync
    // paths) before the attribution row.
    const activityActions = conn.__state.rows.activity_log.map((r) => r.action);
    expect(activityActions).toContain('review_manual_marked');
    const attributed = conn.__state.rows.activity_log.find((r) => r.action === 'review_incentive_attributed');
    expect(attributed).toMatchObject({
      admin_user_id: 'admin-1',
      customer_id: 'customer-1',
      action: 'review_incentive_attributed',
    });
    // And the customer is marked so future review asks stop.
    expect(conn.__state.rows.customers.find((c) => c.id === 'customer-1')).toMatchObject({
      has_left_google_review: true,
    });
  });

  describe('the "already reviewed" mark commits with the relink (RR-07)', () => {
    const rows = () => ({
      customers: [{ id: 'customer-1', first_name: 'Customer', last_name: 'One', active: true, has_left_google_review: false }],
      technicians: [{ id: 'tech-1', name: 'Tech One', active: true }],
      service_records: [{ id: 'service-1', customer_id: 'customer-1', technician_id: 'tech-1', service_date: '2026-05-27' }],
      google_reviews: [{
        id: 'google-1', customer_id: null, reviewer_name: 'Customer One', star_rating: 4,
        review_created_at: '2026-05-29T16:00:00.000Z', location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
      }],
    });
    // The relink transaction gets its own handle, so a write made through it
    // is told apart from one made on the bare connection after commit.
    function withTrxLog(conn, { failCustomerMark = false } = {}) {
      const viaTrx = [];
      conn.transaction = async (fn) => {
        const trx = jest.fn((table) => {
          const q = conn(table);
          const update = q.update.bind(q);
          q.update = async (patch) => {
            if (failCustomerMark && q.table === 'customers' && patch.has_left_google_review === true) throw new Error('db hiccup');
            viaTrx.push([q.table, patch]);
            return update(patch);
          };
          return q;
        });
        trx.fn = conn.fn;
        return fn(trx);
      };
      return viaTrx;
    }
    const attribute = (conn) => ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-1', customerId: 'customer-1', serviceRecordId: 'service-1', adminId: 'admin-1',
    }, { conn, policy });

    test('the mark is written inside the relink transaction', async () => {
      const conn = createDbMock(rows());
      const viaTrx = withTrxLog(conn);
      await attribute(conn);
      expect(viaTrx).toContainEqual(['customers', expect.objectContaining({ has_left_google_review: true })]);
      expect(conn.__state.rows.activity_log.map((r) => r.action)).toContain('review_manual_marked');
    });

    test('a failed mark fails the attribution instead of reporting success', async () => {
      const conn = createDbMock(rows());
      withTrxLog(conn, { failCustomerMark: true });
      await expect(attribute(conn)).rejects.toThrow('db hiccup');
      expect(conn.__state.rows.activity_log.map((r) => r.action)).not.toContain('review_manual_marked');
    });
  });

  test('manual attribution rejects reviews before the program start', async () => {
    const conn = createDbMock({
      customers: [{
        id: 'customer-1',
        first_name: 'Customer',
        last_name: 'One',
        active: true,
      }],
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: '2026-05-27',
      }],
      google_reviews: [{
        id: 'google-1',
        customer_id: null,
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
      }],
    });

    await expect(ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-1',
      customerId: 'customer-1',
      serviceRecordId: 'service-1',
      adminId: 'admin-1',
    }, {
      conn,
      policy: { ...policy, programStartsAt: '2026-06-01T00:00:00.000Z' },
    })).rejects.toMatchObject({ code: 'review_before_program_start' });

    expect(conn.__state.rows.google_reviews[0].customer_id).toBeNull();
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
  });

  test('never pays out a review Google has removed', async () => {
    // Rolling-window fixtures derive from the clock so the suite never rots
    // past a hardcoded date (r16 lesson).
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const conn = createDbMock({
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: daysAgo(12).slice(0, 10),
      }],
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-1',
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: daysAgo(10),
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
        missing_since: daysAgo(8),
      }],
    });

    const direct = await ReviewIncentives.createPayoutForGoogleReview('google-1', { conn, policy });
    expect(direct).toMatchObject({ created: false, skipped: true, reason: 'removed_from_google' });

    const sync = await ReviewIncentives.syncReviewIncentives({ conn, policy, sinceDays: 365 });
    expect(sync.scannedGoogleReviews).toBe(0);
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
  });

  test('a removal stamp landing after the snapshot read cannot earn money', async () => {
    // The hourly scan and direct callers pass previously loaded review
    // objects; the reconcile can stamp the row while attribution resolves.
    // insertPayout re-reads the CURRENT row immediately before money moves.
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const conn = createDbMock({
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: daysAgo(12).slice(0, 10),
      }],
      // The DB row is ALREADY stamped…
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-1',
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: daysAgo(10),
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
        missing_since: daysAgo(1),
      }],
    });
    // …but the caller holds a stale snapshot read before the stamp landed.
    const staleSnapshot = {
      id: 'google-1',
      customer_id: 'customer-1',
      reviewer_name: 'Customer One',
      star_rating: 5,
      review_created_at: daysAgo(10),
      location_id: 'sarasota',
      google_review_id: 'accounts/1/locations/2/reviews/abc',
      missing_since: null,
    };

    const result = await ReviewIncentives.createPayoutForGoogleReview(staleSnapshot, { conn, policy });

    expect(result).toMatchObject({ created: false, skipped: true, reason: 'removed_from_google' });
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
  });

  test('attribution queue and dashboard counts exclude removed reviews', async () => {
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const stamped = {
      id: 'removed-google',
      customer_id: null,
      reviewer_name: 'Removed Customer',
      star_rating: 5,
      review_created_at: daysAgo(9),
      location_id: 'sarasota',
      google_review_id: 'accounts/1/locations/2/reviews/removed',
      missing_since: daysAgo(8),
    };
    const live = {
      id: 'live-google',
      customer_id: null,
      reviewer_name: 'Live Customer',
      star_rating: 5,
      review_created_at: daysAgo(10),
      location_id: 'sarasota',
      google_review_id: 'accounts/1/locations/2/reviews/live',
    };
    const conn = createDbMock({ google_reviews: [stamped, live] });

    const queue = await ReviewIncentives.getAttributionQueue({ conn, policy, days: 365 });
    expect(queue.count).toBe(1);
    expect(queue.items[0].id).toBe('live-google');

    const dashboard = await ReviewIncentives.getDashboard({
      conn,
      policy,
      periodStart: daysAgo(30),
      periodEnd: new Date().toISOString(),
    });
    expect(dashboard.summary.confirmedGoogleReviews).toBe(1);
  });

  test('candidate search: a customer with a recent service leads a name-only match without one (owner ruling 2026-09-03)', async () => {
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const conn = createDbMock({
      customers: [
        { id: 'customer-blake', first_name: 'Blake', last_name: 'Northgate', active: true },
        { id: 'customer-sam', first_name: 'Sam', last_name: 'Northgate', active: true },
      ],
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-sam',
        technician_id: 'tech-1',
        service_date: daysAgo(17).slice(0, 10),
      }],
      technicians: [{ id: 'tech-1', name: 'Adam' }],
      google_reviews: [{
        id: 'google-1',
        customer_id: null,
        reviewer_name: 'slim northgate',
        star_rating: 5,
        review_created_at: daysAgo(10),
        location_id: 'bradenton',
        google_review_id: 'accounts/1/locations/2/reviews/northgate',
      }],
    });

    const result = await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    // Blake sorts first alphabetically by first name within the surname; the
    // recent service moves Sam ahead.
    expect(result.candidates.map((c) => [c.id, c.services.length > 0])).toEqual([
      ['customer-sam', true],
      ['customer-blake', false],
    ]);
    expect(result.likelyReviewers).toEqual([]);
    // The review's currently linked click_auto customer stays pinned first even
    // when the name search returns them mid-list and the service sort would
    // demote them (pre-push P1 r2).
    conn.__state.rows.google_reviews[0].customer_id = 'customer-blake';
    conn.__state.rows.google_reviews[0].link_source = 'click_auto';
    const pinned = await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    expect(pinned.candidates.map((c) => c.id)).toEqual(['customer-blake', 'customer-sam']);
    // The service ranking happens in SQL before the page is cut: with
    // limit 1 the serviced customer still wins over the alphabetical first.
    conn.__state.rows.google_reviews[0].customer_id = null;
    conn.__state.rows.google_reviews[0].link_source = null;
    const paged = await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn, limit: 1 });
    expect(paged.candidates.map((c) => c.id)).toEqual(['customer-sam']);
  });

  test('candidate search shows each candidate\'s evidence: name, first contact against the review, activity (owner 2026-10-31)', async () => {
    const conn = createDbMock({
      customers: [
        { id: 'customer-late', first_name: 'Gwen', last_name: 'Northgate', active: true },
        { id: 'customer-sam', first_name: 'Sam', last_name: 'Northgate', active: true },
      ],
      google_reviews: [
        {
          id: 'google-1',
          customer_id: null,
          reviewer_name: 'Sam Northgate',
          star_rating: 5,
          review_created_at: '2026-09-01T15:00:00.000Z',
          location_id: 'bradenton',
          google_review_id: 'accounts/1/locations/2/reviews/northgate',
        },
        // Sam already has a live linked review on this profile.
        { id: 'google-2', customer_id: 'customer-sam', reviewer_name: 'Sam N', review_created_at: '2026-06-01T15:00:00.000Z', location_id: 'bradenton' },
      ],
    });
    loadEvidenceCandidates.mockResolvedValueOnce([
      {
        customerId: 'customer-sam',
        holder: { first: 'Sam', last: 'Northgate' },
        contacts: [],
        timeline: { memberSince: '2025-02-01' },
        activity: { visitsOn: ['2026-08-25'] },
        linkedProfiles: [],
      },
      {
        customerId: 'customer-late',
        holder: { first: 'Gwen', last: 'Northgate' },
        contacts: [],
        timeline: { createdAt: '2026-10-05T14:00:00.000Z', leadSource: 'website' },
        activity: {},
        linkedProfiles: [],
      },
    ]);

    const result = await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    expect(loadEvidenceCandidates).toHaveBeenLastCalledWith(conn, { customerIds: expect.arrayContaining(['customer-sam', 'customer-late']) });
    const byId = Object.fromEntries(result.candidates.map((c) => [c.id, c.evidence]));
    expect(byId['customer-sam']).toEqual({
      nameKind: 'exact',
      role: 'holder',
      dates: 'fits',
      firstContactAt: '2025-02-01T05:00:00.000Z',
      contactAfterReview: false,
      tap: false,
      recent: true,
      saidReviewed: false,
      alreadyLinkedHere: true,
    });
    expect(byId['customer-late']).toMatchObject({ nameKind: 'household', dates: 'clash', firstContactAt: '2026-10-05T14:00:00.000Z', contactAfterReview: true });
  });

  test('candidate search still answers when the evidence read fails', async () => {
    const conn = createDbMock({
      customers: [{ id: 'customer-sam', first_name: 'Sam', last_name: 'Northgate', active: true }],
      google_reviews: [{
        id: 'google-1', customer_id: null, reviewer_name: 'Sam Northgate', star_rating: 5,
        review_created_at: '2026-09-01T15:00:00.000Z', location_id: 'bradenton', google_review_id: 'accounts/1/locations/2/reviews/x',
      }],
    });
    loadEvidenceCandidates.mockRejectedValueOnce(new Error('synthetic read failure'));
    const result = await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    expect(result.candidates.map((c) => [c.id, c.evidence])).toEqual([['customer-sam', undefined]]);
  });

  // The surname clause: the folded column (lowercase, apostrophe-free,
  // de-accented via translate()) IN the normalized whole-word suffixes.
  const FOLDED_IN = /^translate\(regexp_replace\(LOWER\(last_name\), '\[''’‘ʼ\]', '', 'g'\), '[^']+', '[^']+'\) IN \(\?, \?\)$/;
  // The translate() table folds every dash form to "-" and every accented
  // Latin letter to its base, position for position (GH codex r9 P2).
  const foldTable = (sql) => { const m = sql.match(/translate\(.*?, '([^']+)', '([^']+)'\)/); return { from: [...m[1]], to: [...m[2]] }; };

  test('candidate search binds the COMPLETE surname list against the folded column — either side may carry the accents (GH codex r1 P1/P2, r8 P2)', async () => {
    const conn = createDbMock({
      customers: [{ id: 'customer-pepe', first_name: 'Pepe', last_name: 'Muñoz-Pérez', active: true }],
      google_reviews: [{
        id: 'google-1',
        customer_id: null,
        reviewer_name: 'Pepe Muñoz-Pérez',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/pepe',
      }],
    });
    await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    const surnameClauses = () => conn.mock.results.map((r) => r.value).filter((q) => q.table === 'customers').flatMap((q) => q.rawWheres).filter(([sql]) => sql.includes(') IN ('));
    // Normalized whole-word suffixes, one equality list against the folded
    // column — never a bare final token only. No unaccent extension is
    // assumed: translate() folds the column.
    expect(surnameClauses()).toEqual([[expect.stringMatching(FOLDED_IN), ['pepe munoz-perez', 'munoz-perez']]]);
    // The reverse spelling direction — reviewer typed WITHOUT the accents the
    // record keeps — binds the identical operands (GH codex r8 P2).
    conn.mock.results.length = 0;
    conn.__state.rows.google_reviews[0].reviewer_name = 'Pepe Munoz-Perez';
    await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    expect(surnameClauses()).toEqual([[expect.stringMatching(FOLDED_IN), ['pepe munoz-perez', 'munoz-perez']]]);
    // Apostrophes in any form are dropped from the operands and from the
    // column (GH codex r4 P1, r5 P2): "Pat O’Muñoz" finds a record stored
    // "O'Muñoz", "OMunoz" or "O’Munoz".
    conn.mock.results.length = 0;
    conn.__state.rows.google_reviews[0].reviewer_name = 'Pat O’Muñoz';
    await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    expect(surnameClauses()).toEqual([[expect.stringMatching(FOLDED_IN), ['pat omunoz', 'omunoz']]]);
    // A one-token display name binds no surname clause at all.
    conn.mock.results.length = 0;
    conn.__state.rows.google_reviews[0].reviewer_name = 'SunshineGal88';
    await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    expect(surnameClauses()).toEqual([]);
  });

  test('candidate search and the linked-customer pin skip ARCHIVED customers (deleted_at set, active untouched) (GH codex r8 P2)', async () => {
    const conn = createDbMock({
      customers: [
        { id: 'customer-live', first_name: 'Sam', last_name: 'Northgate', active: true },
        { id: 'customer-archived', first_name: 'Blake', last_name: 'Northgate', active: true, deleted_at: '2026-06-01T00:00:00.000Z' },
      ],
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-archived',
        link_source: 'click_auto',
        reviewer_name: 'slim northgate',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/northgate',
      }],
    });
    const result = await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    // Neither the search nor the click_auto linked-customer fallback offers
    // the archived record.
    expect(result.candidates.map((c) => c.id)).toEqual(['customer-live']);
    const customerQueries = conn.mock.results.map((r) => r.value).filter((q) => q.table === 'customers');
    expect(customerQueries.length).toBeGreaterThanOrEqual(2);
    customerQueries.forEach((q) => expect(q.nulls).toContain('deleted_at'));
  });

  test('candidate search expands surnames ONLY on the reviewer-name fallback — an explicit q keeps plain field matching (GH codex r2 P2)', async () => {
    const conn = createDbMock({
      customers: [{ id: 'customer-pepe', first_name: 'Pepe', last_name: 'Street', active: true }],
      google_reviews: [{
        id: 'google-1',
        customer_id: null,
        reviewer_name: 'Pepe Muñoz-Pérez',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/pepe',
      }],
    });
    const surnameClauses = () => conn.mock.results.map((r) => r.value).filter((q) => q.table === 'customers').flatMap((q) => q.rawWheres)
      .filter(([sql]) => sql.includes(') IN ('));
    // "10 Main Street" is an address search: no customer surnamed "Street"
    // may be pulled in (and ranked ahead of the address hit) by a surname
    // clause derived from the search-box value.
    await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn, q: '10 Main Street' });
    expect(surnameClauses()).toEqual([]);
    // The reviewer-name fallback still binds the surname alternatives.
    conn.mock.results.length = 0;
    await ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn });
    expect(surnameClauses()).toEqual([[expect.stringMatching(FOLDED_IN), ['pepe munoz-perez', 'munoz-perez']]]);
    const table = foldTable(surnameClauses()[0][0]);
    expect(table.from.length).toBe(table.to.length);
    for (const dash of ['\u2010', '\u2011', '\u2013', '\u2014', '\u2212']) expect(table.to[table.from.indexOf(dash)]).toBe('-');
    expect(table.to[table.from.indexOf('ñ')]).toBe('n');
  });

  test('candidate search and manual attribution reject removed reviews', async () => {
    const conn = createDbMock({
      customers: [{
        id: 'customer-1',
        first_name: 'Customer',
        last_name: 'One',
        active: true,
      }],
      google_reviews: [{
        id: 'google-1',
        customer_id: null,
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: '2026-05-29T16:00:00.000Z',
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
        missing_since: '2026-05-31T09:00:00.000Z',
      }],
    });

    await expect(ReviewIncentives.searchAttributionCandidates({ reviewId: 'google-1', conn }))
      .rejects.toMatchObject({ code: 'review_removed_from_google' });

    await expect(ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-1',
      customerId: 'customer-1',
      adminId: 'admin-1',
    }, { conn, policy })).rejects.toMatchObject({ code: 'review_removed_from_google' });

    expect(conn.__state.rows.google_reviews[0].customer_id).toBeNull();
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
  });

  test('a removal stamp landing MID-attribution aborts before any side effect', async () => {
    // The entry guard reads a live row; the reconcile stamps it while the
    // customer/technician lookups run. The customer-link write is conditional
    // on liveness — zero rows updated must abort the whole flow: no customer
    // link, no has_left_google_review mark, no thank-you, no payout.
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const conn = createDbMock({
      customers: [{
        id: 'customer-1',
        first_name: 'Customer',
        last_name: 'One',
        active: true,
        has_left_google_review: false,
      }],
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: daysAgo(12).slice(0, 10),
      }],
      technicians: [{ id: 'tech-1', name: 'Tech One' }],
      google_reviews: [{
        id: 'google-1',
        customer_id: null,
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: daysAgo(10),
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
        missing_since: null,
      }],
    });
    // Simulate the reconcile landing mid-flow: the first customers lookup
    // happens AFTER the entry liveness guard — stamp the row right then.
    const baseImpl = conn.getMockImplementation();
    let stampLanded = false;
    conn.mockImplementation((table) => {
      if (String(table).startsWith('customers') && !stampLanded) {
        stampLanded = true;
        conn.__state.rows.google_reviews[0].missing_since = daysAgo(0);
      }
      return baseImpl(table);
    });

    await expect(ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-1',
      customerId: 'customer-1',
      serviceRecordId: 'service-1',
      adminId: 'admin-1',
    }, { conn, policy })).rejects.toMatchObject({ code: 'review_removed_from_google' });

    expect(stampLanded).toBe(true); // the race actually ran
    expect(conn.__state.rows.google_reviews[0].customer_id).toBeNull();
    expect(conn.__state.rows.customers[0].has_left_google_review).toBe(false);
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
    expect(conn.__state.rows.activity_log).toHaveLength(0);
  });

  test('a busy location sync defers the payout and 409s manual attribution', async () => {
    // A sync cycle mid-flight may hold an authoritative feed proving the
    // review absent before the stamp lands — money and attribution must wait.
    const { runExclusive } = require('../utils/cron-lock');
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const conn = createDbMock({
      customers: [{
        id: 'customer-1',
        first_name: 'Customer',
        last_name: 'One',
        active: true,
        has_left_google_review: false,
      }],
      service_records: [{
        id: 'service-1',
        customer_id: 'customer-1',
        technician_id: 'tech-1',
        service_date: daysAgo(12).slice(0, 10),
      }],
      technicians: [{ id: 'tech-1', name: 'Tech One' }],
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-1',
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: daysAgo(10),
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
        missing_since: null,
      }],
    });

    runExclusive.mockImplementationOnce(async () => ({ skipped: true, reason: 'lease_held' }));
    const payout = await ReviewIncentives.createPayoutForGoogleReview('google-1', { conn, policy });
    expect(payout).toMatchObject({ created: false, skipped: true, reason: 'sync_in_progress' });
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);

    runExclusive.mockImplementationOnce(async () => ({ skipped: true, reason: 'lease_held' }));
    await expect(ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'google-1',
      customerId: 'customer-1',
      serviceRecordId: 'service-1',
      adminId: 'admin-1',
    }, { conn, policy })).rejects.toMatchObject({ code: 'review_sync_in_progress' });
    expect(conn.__state.rows.customers[0].has_left_google_review).toBe(false);
    expect(conn.__state.rows.review_incentive_payouts).toHaveLength(0);
    expect(conn.__state.rows.activity_log).toHaveLength(0);
  });
});

// GATE_REVIEW_BONUS_ASK_FIRST (census M8, second technician): the review ask that
// reached the customer names the technician, before the latest visit does.
describe('review bonus attribution: the ask that reached the customer (GATE_REVIEW_BONUS_ASK_FIRST)', () => {
  const policy = {
    enabled: true,
    amountCents: 500,
    currency: 'USD',
    eligibleSources: ['google_review'],
    minRating: 1,
    requireCustomerMatchForGoogle: true,
  };
  const REVIEW_AT = '2026-05-29T16:00:00.000Z';
  const at = (iso) => new Date(iso);

  // An ask row as review-request.js writes it: an email ask stamps sent_at, a
  // text ask (completion SMS, composer) stamps only sms_sent_at.
  function ask(id, technicianId, serviceRecordId, { createdAt, sentAt = null, smsSentAt = null, redirectedAt = null }) {
    return {
      id, customer_id: 'customer-1', technician_id: technicianId, service_record_id: serviceRecordId,
      created_at: at(createdAt), sent_at: sentAt && at(sentAt), sms_sent_at: smsSentAt && at(smsSentAt), redirected_at: redirectedAt && at(redirectedAt),
    };
  }

  // A pest + lawn customer: the hire's Monday pest visit sent the ask, the
  // owner's Wednesday lawn visit is the latest record before Friday's review.
  function week({ requests }) {
    return createDbMock({
      service_records: [
        { id: 'pest-monday', customer_id: 'customer-1', technician_id: 'tech-hire', service_date: '2026-05-25' },
        { id: 'lawn-wednesday', customer_id: 'customer-1', technician_id: 'tech-owner', service_date: '2026-05-27' },
      ],
      review_requests: requests,
      google_reviews: [{
        id: 'google-1',
        customer_id: 'customer-1',
        reviewer_name: 'Customer One',
        star_rating: 5,
        review_created_at: REVIEW_AT,
        location_id: 'sarasota',
        google_review_id: 'accounts/1/locations/2/reviews/abc',
      }],
    });
  }

  const payout = async (conn) => {
    const result = await ReviewIncentives.createPayoutForGoogleReview('google-1', { conn, policy });
    expect(result.created).toBe(true);
    return conn.__state.rows.review_incentive_payouts[0];
  };

  afterEach(() => { delete process.env.GATE_REVIEW_BONUS_ASK_FIRST; });

  test('gate off: today\'s order, the latest record before the review wins', async () => {
    const conn = week({ requests: [
      ask('ask-pest', 'tech-hire', 'pest-monday', { createdAt: '2026-05-25T18:00:00Z', smsSentAt: '2026-05-25T20:00:00Z', redirectedAt: '2026-05-29T15:50:00Z' }),
    ] });

    expect(await payout(conn)).toMatchObject({ technician_id: 'tech-owner', service_record_id: 'lawn-wednesday' });
  });

  test('gate on: the latest ask delivered before the review wins over a later visit that sent none', async () => {
    process.env.GATE_REVIEW_BONUS_ASK_FIRST = 'true';
    const conn = week({ requests: [
      ask('ask-pest', 'tech-hire', 'pest-monday', { createdAt: '2026-05-25T18:00:00Z', sentAt: '2026-05-25T20:00:00Z' }),
    ] });

    expect(await payout(conn)).toMatchObject({
      technician_id: 'tech-hire',
      service_record_id: 'pest-monday',
      review_request_id: 'ask-pest',
      google_review_id: 'google-1',
    });
  });

  test('gate on: a click on an ask link proves nothing (Codex security review): an undelivered ask never counts, and a click never outranks a later delivered ask', async () => {
    process.env.GATE_REVIEW_BONUS_ASK_FIRST = 'true';
    const undelivered = week({ requests: [
      ask('ask-held', 'tech-hire', 'pest-monday', { createdAt: '2026-05-25T18:00:00Z', redirectedAt: '2026-05-28T15:00:00Z' }),
    ] });
    expect(await payout(undelivered)).toMatchObject({ technician_id: 'tech-owner', service_record_id: 'lawn-wednesday' });

    const later = week({ requests: [
      ask('ask-pest', 'tech-hire', 'pest-monday', { createdAt: '2026-05-25T18:00:00Z', sentAt: '2026-05-25T20:00:00Z', redirectedAt: '2026-05-29T15:50:00Z' }),
      ask('ask-lawn', 'tech-owner', 'lawn-wednesday', { createdAt: '2026-05-27T18:00:00Z', smsSentAt: '2026-05-27T20:00:00Z' }),
    ] });
    expect(await payout(later)).toMatchObject({ technician_id: 'tech-owner', review_request_id: 'ask-lawn' });
  });

  test('gate on: a TEXT-only ask (sms_sent_at, no sent_at) delivered before the review wins', async () => {
    process.env.GATE_REVIEW_BONUS_ASK_FIRST = 'true';
    const conn = week({ requests: [
      ask('ask-email-older', 'tech-owner', null, { createdAt: '2026-05-10T18:00:00Z', sentAt: '2026-05-10T20:00:00Z' }),
      ask('ask-pest-text', 'tech-hire', 'pest-monday', { createdAt: '2026-05-25T18:00:00Z', smsSentAt: '2026-05-25T20:00:00Z' }),
    ] });

    expect(await payout(conn)).toMatchObject({ technician_id: 'tech-hire', review_request_id: 'ask-pest-text' });
  });

  test('gate on: an ask texted before the review counts even when its email leg went out after it', async () => {
    process.env.GATE_REVIEW_BONUS_ASK_FIRST = 'true';
    const conn = week({ requests: [
      ask('ask-pest', 'tech-hire', 'pest-monday', { createdAt: '2026-05-25T18:00:00Z', smsSentAt: '2026-05-25T20:00:00Z', sentAt: '2026-05-30T20:00:00Z' }),
    ] });

    expect(await payout(conn)).toMatchObject({ technician_id: 'tech-hire', review_request_id: 'ask-pest' });
  });

  test('gate on: a delivery AFTER the review, or an undelivered ask, does not count; today\'s order decides', async () => {
    process.env.GATE_REVIEW_BONUS_ASK_FIRST = 'true';
    const conn = week({ requests: [
      ask('ask-late', 'tech-hire', 'pest-monday', { createdAt: '2026-05-29T17:00:00Z', smsSentAt: '2026-05-29T18:00:00Z', redirectedAt: '2026-05-29T19:00:00Z' }),
      ask('ask-never-sent', 'tech-hire', 'pest-monday', { createdAt: '2026-05-25T18:00:00Z' }),
    ] });

    expect(await payout(conn)).toMatchObject({ technician_id: 'tech-owner', service_record_id: 'lawn-wednesday' });
  });

  test('gate on: an ask within 60 days counts and one older than 60 days does not', async () => {
    process.env.GATE_REVIEW_BONUS_ASK_FIRST = 'true';
    const inWindow = week({ requests: [
      ask('ask-58d', 'tech-hire', 'pest-monday', { createdAt: '2026-04-01T18:00:00Z', smsSentAt: '2026-04-01T20:00:00Z', redirectedAt: '2026-04-02T20:00:00Z' }),
    ] });
    expect(await payout(inWindow)).toMatchObject({ technician_id: 'tech-hire', review_request_id: 'ask-58d' });

    const tooOld = week({ requests: [
      ask('ask-61d', 'tech-hire', null, { createdAt: '2026-03-28T18:00:00Z', smsSentAt: '2026-03-28T20:00:00Z', redirectedAt: '2026-03-29T20:00:00Z' }),
    ] });
    expect(await payout(tooOld)).toMatchObject({ technician_id: 'tech-owner' });
  });
});

describe('monthly cap policy (owner 2026-11-20 D4)', () => {
  const { parsePolicy } = ReviewIncentives.__private;

  test('default policy has no monthly cap', () => {
    expect(ReviewIncentives.DEFAULT_POLICY.monthlyCapCount).toBeNull();
    expect(parsePolicy(null).monthlyCapCount).toBeNull();
    expect(parsePolicy({ amountCents: 1500 }).monthlyCapCount).toBeNull();
  });

  test.each([
    [null, null], [undefined, null], [0, null], [-1, null], [2.5, null], ['15', null], [1001, null], [5000, null],
    [NaN, null], [1, 1], [15, 15], [1000, 1000],
  ])('monthlyCapCount %p normalizes to %p', (input, expected) => {
    expect(parsePolicy({ monthlyCapCount: input }).monthlyCapCount).toBe(expected);
  });

  test('a stored JSON policy keeps its cap', () => {
    expect(parsePolicy(JSON.stringify({ amountCents: 1500, monthlyCapCount: 15 }))).toMatchObject({ amountCents: 1500, monthlyCapCount: 15 });
  });

  test('no cap: overCapPayoutIds returns an empty set without querying', async () => {
    const conn = jest.fn(() => { throw new Error('no query expected'); });
    expect((await ReviewIncentives.overCapPayoutIds(conn, { cap: null })).size).toBe(0);
    expect((await ReviewIncentives.overCapPayoutIds(conn, { cap: 0 })).size).toBe(0);
  });

  test('toCsv labels an over-cap payout in the Status column', () => {
    const csv = ReviewIncentives.toCsv([{
      technicianName: 'Sample Alpha', customerName: 'Sample Customer', source: 'google_review', amount: 15,
      status: 'earned', overMonthlyCap: true, earnedAt: '2027-01-10', payPeriodStart: null, payPeriodEnd: null,
    }]);
    expect(csv).toContain('"over monthly cap - not paid"');
  });

  const storedRow = (value) => () => ({ where: () => ({ first: async () => (value === undefined ? undefined : { value }) }) });

  test('getPolicyStrict: a missing row or a legacy object has no cap; a garbled row or a read error throws', async () => {
    expect((await ReviewIncentives.getPolicyStrict(storedRow(undefined))).monthlyCapCount).toBeNull();
    expect((await ReviewIncentives.getPolicyStrict(storedRow('{"amountCents":500}'))).monthlyCapCount).toBeNull();
    expect((await ReviewIncentives.getPolicyStrict(storedRow({ monthlyCapCount: 15 }))).monthlyCapCount).toBe(15);
    for (const bad of ['{nope', '[]', '"x"', '', 'null']) {
      await expect(ReviewIncentives.getPolicyStrict(storedRow(bad))).rejects.toMatchObject({ code: 'review_policy_malformed' });
    }
    const failing = () => ({ where: () => ({ first: async () => { throw new Error('connection lost'); } }) });
    await expect(ReviewIncentives.getPolicyStrict(failing)).rejects.toThrow('connection lost');
  });

  test('validatePolicyStrict refuses a bad value in any field and never coerces', () => {
    const { validatePolicyStrict } = ReviewIncentives;
    const bad = {
      enabled: ['true', 1, {}, []],
      amountCents: ['500', {}, [], NaN, Infinity, -1, 2.5, '12abc', 2147483648, Number.MAX_SAFE_INTEGER],
      currency: [5, {}, 'US', 'USDX'],
      eligibleSources: ['google_review', {}, [1]],
      minRating: ['3', {}, 0, 6, 2.5, NaN],
      requireCustomerMatchForGoogle: ['yes', 0, {}],
      programStartsAt: [{}, [], 5, 'not a date', '2026-13-45'],
      monthlyCapCount: ['15', '12abc', {}, [], NaN, 0, 2.5, 1001],
    };
    for (const [field, values] of Object.entries(bad)) {
      for (const value of values) {
        let thrown = null;
        try { validatePolicyStrict({ monthlyCapCount: 15, [field]: value }); } catch (err) { thrown = err; }
        expect([field, String(value), thrown?.code, thrown?.statusCode]).toEqual([field, String(value), 'review_policy_invalid', 422]);
      }
    }
    expect(validatePolicyStrict({ monthlyCapCount: 15, programStartsAt: '2026-01-01T00:00:00Z', note: 'kept' }))
      .toMatchObject({ monthlyCapCount: 15, amountCents: 500, programStartsAt: '2026-01-01T00:00:00.000Z', note: 'kept' });
    expect(validatePolicyStrict({ monthlyCapCount: null, programStartsAt: null }).monthlyCapCount).toBeNull();
    expect(validatePolicyStrict({ amountCents: 2147483647 }).amountCents).toBe(2147483647);
    expect(validatePolicyStrict({ amountCents: 0, minRating: 5, monthlyCapCount: 1000 })).toMatchObject({ amountCents: 0, minRating: 5, monthlyCapCount: 1000 });
    expect(() => validatePolicyStrict([])).toThrow(expect.objectContaining({ code: 'review_policy_invalid' }));
  });

  test('getPolicyStrict treats a stored row with a bad field as unreadable', async () => {
    await expect(ReviewIncentives.getPolicyStrict(storedRow('{"monthlyCapCount":"15"}')))
      .rejects.toMatchObject({ code: 'review_policy_malformed' });
    await expect(ReviewIncentives.getPolicyStrict(storedRow({ amountCents: {} })))
      .rejects.toMatchObject({ code: 'review_policy_malformed' });
  });

  test('the save-only cutoff parser stores an unambiguous instant and refuses the rest', () => {
    const { parseProgramCutoffForSave: parse } = ReviewIncentives.__private;
    expect(parse('2026-07-01')).toBe('2026-07-01T04:00:00.000Z');
    expect(parse('2026-03-01')).toBe('2026-03-01T05:00:00.000Z');
    expect(parse('2026-11-19T23:30:15.743Z')).toBe('2026-11-19T23:30:15.743Z');
    expect(parse('2026-03-01T10:00:00-05:00')).toBe('2026-03-01T15:00:00.000Z');
    for (const bad of ['2026-02-31', '2026-11-01T09:00:00', '2026-03-01T00:00', '2026-03-01T25:00:00Z', '2026-03-01T10:00:00+25:00', 'junk', 5, {}, null]) {
      expect([String(bad), parse(bad)]).toEqual([String(bad), null]);
    }
  });
});

describe('review incentive audit fixes (removed/downgraded payouts, strict policy, attribution, manual_no_visit)', () => {
  const highPolicy = {
    enabled: true,
    amountCents: 1500,
    currency: 'USD',
    eligibleSources: ['google_review'],
    minRating: 4,
    requireCustomerMatchForGoogle: true,
  };

  test('getDashboard excludes unpaid payouts for removed or rating-dropped reviews, keeps paid rows immutable, and keeps unattributedGoogleReviews accurate', async () => {
    const now = new Date('2026-06-15T15:00:00.000Z');
    const conn = createDbMock({
      technicians: [{ id: 'tech-1', name: 'Sample Tech' }],
      customers: [{ id: 'c1', first_name: 'Sam', last_name: 'One' }],
      google_reviews: [
        // Live eligible review with unpaid payout -> included
        { id: 'gr-live', customer_id: 'c1', reviewer_name: 'Sam One', star_rating: 5, review_created_at: '2026-06-10T15:00:00.000Z', missing_since: null },
        // Removed review with unpaid payout -> excluded
        { id: 'gr-removed-unpaid', customer_id: 'c1', reviewer_name: 'Gone Unpaid', star_rating: 5, review_created_at: '2026-06-11T15:00:00.000Z', missing_since: '2026-06-12T15:00:00.000Z' },
        // Rating-dropped review (2 stars < minRating 4) with unpaid payout -> excluded
        { id: 'gr-dropped-unpaid', customer_id: 'c1', reviewer_name: 'Drop Unpaid', star_rating: 2, review_created_at: '2026-06-11T16:00:00.000Z', missing_since: null },
        // Removed review whose payout was ALREADY PAID -> paid row stays visible & immutable
        { id: 'gr-removed-paid', customer_id: 'c1', reviewer_name: 'Gone Paid', star_rating: 5, review_created_at: '2026-06-09T15:00:00.000Z', missing_since: '2026-06-13T15:00:00.000Z' },
        // Live eligible unattributed review -> must still count as 1 unattributed despite gr-removed-paid being in payouts!
        { id: 'gr-unattr', customer_id: null, reviewer_name: 'New Reviewer', star_rating: 5, review_created_at: '2026-06-14T15:00:00.000Z', missing_since: null },
      ],
      review_incentive_payouts: [
        { id: 'p-live', technician_id: 'tech-1', customer_id: 'c1', google_review_id: 'gr-live', source: 'google_review', amount_cents: 1500, status: 'earned', earned_at: new Date('2026-06-10T15:00:00.000Z') },
        { id: 'p-removed-unpaid', technician_id: 'tech-1', customer_id: 'c1', google_review_id: 'gr-removed-unpaid', source: 'google_review', amount_cents: 1500, status: 'earned', earned_at: new Date('2026-06-11T15:00:00.000Z') },
        { id: 'p-dropped-unpaid', technician_id: 'tech-1', customer_id: 'c1', google_review_id: 'gr-dropped-unpaid', source: 'google_review', amount_cents: 1500, status: 'earned', earned_at: new Date('2026-06-11T16:00:00.000Z') },
        { id: 'p-removed-paid', technician_id: 'tech-1', customer_id: 'c1', google_review_id: 'gr-removed-paid', source: 'google_review', amount_cents: 1500, status: 'paid', earned_at: new Date('2026-06-09T15:00:00.000Z') },
      ],
    });

    const dash = await ReviewIncentives.getDashboard({
      conn,
      policy: highPolicy,
      periodStart: '2026-06-01T00:00:00.000Z',
      periodEnd: now.toISOString(),
    });

    expect(dash.payouts.map((p) => p.id).sort()).toEqual(['p-live', 'p-removed-paid']);
    expect(dash.summary.pendingCents).toBe(1500);
    expect(dash.summary.paidCents).toBe(1500);
    expect(dash.summary.confirmedGoogleReviews).toBe(2);
    expect(dash.summary.unattributedGoogleReviews).toBe(1);
  });

  test('markPaid skips unpaid payouts whose Google review was removed or dropped below minRating', async () => {
    const conn = createDbMock({
      system_settings: [{ key: ReviewIncentives.POLICY_KEY, value: JSON.stringify(highPolicy) }],
      google_reviews: [
        { id: 'gr-live', star_rating: 5, missing_since: null },
        { id: 'gr-removed', star_rating: 5, missing_since: '2026-06-12T00:00:00.000Z' },
        { id: 'gr-low', star_rating: 3, missing_since: null },
      ],
      review_incentive_payouts: [
        { id: 'p-live', technician_id: 'tech-1', google_review_id: 'gr-live', source: 'google_review', status: 'earned', amount_cents: 1500 },
        { id: 'p-removed', technician_id: 'tech-1', google_review_id: 'gr-removed', source: 'google_review', status: 'earned', amount_cents: 1500 },
        { id: 'p-low', technician_id: 'tech-1', google_review_id: 'gr-low', source: 'google_review', status: 'earned', amount_cents: 1500 },
      ],
    });

    const res = await ReviewIncentives.markPaid(['p-live', 'p-removed', 'p-low'], { conn, paidBy: 'admin-1' });
    expect(res).toEqual({ updated: 1, skippedOverCap: 0 });
    const statuses = Object.fromEntries(conn.__state.rows.review_incentive_payouts.map((p) => [p.id, p.status]));
    expect(statuses).toEqual({ 'p-live': 'paid', 'p-removed': 'earned', 'p-low': 'earned' });
  });

  test('createPayoutForGoogleReview, syncReviewIncentives, and manualAttributeGoogleReview fail closed when policy read errors', async () => {
    const failingConn = jest.fn(() => ({
      where: () => ({ first: async () => { throw new Error('db connection lost'); } }),
    }));
    await expect(ReviewIncentives.createPayoutForGoogleReview('gr-1', { conn: failingConn }))
      .rejects.toThrow('db connection lost');
    await expect(ReviewIncentives.syncReviewIncentives({ conn: failingConn }))
      .rejects.toThrow('db connection lost');
    await expect(ReviewIncentives.manualAttributeGoogleReview({ reviewId: 'gr-1', customerId: 'c1' }, { conn: failingConn }))
      .rejects.toThrow('db connection lost');
  });

  test('reviewAskTechnician ignores private no-link check-ins (resolution_check, satisfaction_confirm, winback_checkin)', async () => {
    process.env.GATE_REVIEW_BONUS_ASK_FIRST = 'true';
    try {
      const conn = createDbMock({
        service_records: [
          { id: 'sr-1', customer_id: 'customer-1', technician_id: 'tech-1', service_date: '2026-05-25', status: 'completed' },
        ],
        review_requests: [
          { id: 'ask-real', customer_id: 'customer-1', technician_id: 'tech-real', service_record_id: 'sr-real', template_key: 'day0_ask', created_at: new Date('2026-05-25T18:00:00Z'), sms_sent_at: new Date('2026-05-25T18:05:00Z') },
          { id: 'checkin-1', customer_id: 'customer-1', technician_id: 'tech-steal', service_record_id: 'sr-steal', template_key: 'resolution_check', created_at: new Date('2026-05-28T18:00:00Z'), sms_sent_at: new Date('2026-05-28T18:05:00Z') },
          { id: 'checkin-2', customer_id: 'customer-1', technician_id: 'tech-steal', service_record_id: 'sr-steal', template_key: 'satisfaction_confirm', created_at: new Date('2026-05-28T19:00:00Z'), sms_sent_at: new Date('2026-05-28T19:05:00Z') },
          { id: 'checkin-3', customer_id: 'customer-1', technician_id: 'tech-steal', service_record_id: 'sr-steal', template_key: 'winback_checkin', created_at: new Date('2026-05-28T20:00:00Z'), sms_sent_at: new Date('2026-05-28T20:05:00Z') },
        ],
        google_reviews: [{
          id: 'gr-1', customer_id: 'customer-1', reviewer_name: 'Pat', star_rating: 5,
          review_created_at: '2026-05-29T16:00:00.000Z', location_id: 'sarasota',
        }],
      });
      const attr = await ReviewIncentives.__private.resolveTechnicianForGoogleReview(conn.__state.rows.google_reviews[0], conn);
      expect(attr).toMatchObject({ technicianId: 'tech-real', reviewRequestId: 'ask-real', method: 'delivered_review_request' });
    } finally {
      delete process.env.GATE_REVIEW_BONUS_ASK_FIRST;
    }
  });

  test('resolveTechnicianForGoogleReview filters service_records to completed, breaks same-day ties deterministically, and hardens recent_review_request fallback', async () => {
    const review = { id: 'gr-1', customer_id: 'c1', review_created_at: '2026-05-29T16:00:00.000Z' };

    // 1. service_records: ignores cancelled/in_progress; picks latest ended_at on same day
    const srConn = createDbMock({
      service_records: [
        { id: 'sr-cancelled', customer_id: 'c1', technician_id: 'tech-bad', service_date: '2026-05-29', status: 'cancelled', ended_at: '2026-05-29T15:00:00Z' },
        { id: 'sr-early', customer_id: 'c1', technician_id: 'tech-early', service_date: '2026-05-28', status: 'completed', ended_at: '2026-05-28T10:00:00Z' },
        { id: 'sr-late', customer_id: 'c1', technician_id: 'tech-late', service_date: '2026-05-28', status: 'completed', ended_at: '2026-05-28T15:00:00Z' },
      ],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, srConn))
      .toMatchObject({ technicianId: 'tech-late', serviceRecordId: 'sr-late', method: 'nearest_prior_service_record' });

    // 2. scheduled_services: breaks same-day ties by completed_at DESC
    const ssConn = createDbMock({
      scheduled_services: [
        { id: 'ss-early', customer_id: 'c1', technician_id: 'tech-a', scheduled_date: '2026-05-28', status: 'completed', completed_at: '2026-05-28T09:00:00Z' },
        { id: 'ss-late', customer_id: 'c1', technician_id: 'tech-b', scheduled_date: '2026-05-28', status: 'completed', completed_at: '2026-05-28T14:30:00Z' },
      ],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, ssConn))
      .toMatchObject({ technicianId: 'tech-b', method: 'nearest_prior_scheduled_service' });

    // 3. fallback review_requests: ignores unsent, suppressed, check-ins, and post-review requests
    const rrConn = createDbMock({
      review_requests: [
        { id: 'rr-post', customer_id: 'c1', technician_id: 'tech-post', status: 'sent', created_at: new Date('2026-05-29T18:00:00Z'), sms_sent_at: new Date('2026-05-29T18:05:00Z') },
        { id: 'rr-unsent', customer_id: 'c1', technician_id: 'tech-unsent', status: 'pending', created_at: new Date('2026-05-28T12:00:00Z'), sms_sent_at: null, sent_at: null },
        { id: 'rr-suppressed', customer_id: 'c1', technician_id: 'tech-supp', status: 'suppressed', created_at: new Date('2026-05-28T13:00:00Z'), sms_sent_at: new Date('2026-05-28T13:01:00Z') },
        { id: 'rr-checkin', customer_id: 'c1', technician_id: 'tech-chk', status: 'sent', template_key: 'resolution_check', created_at: new Date('2026-05-28T14:00:00Z'), sms_sent_at: new Date('2026-05-28T14:01:00Z') },
        { id: 'rr-valid', customer_id: 'c1', technician_id: 'tech-ok', status: 'sent', template_key: 'friendly_ask', created_at: new Date('2026-05-27T12:00:00Z'), sms_sent_at: new Date('2026-05-27T12:05:00Z') },
      ],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, rrConn))
      .toMatchObject({ technicianId: 'tech-ok', reviewRequestId: 'rr-valid', method: 'recent_review_request' });
  });

  test('resolveTechnicianForGoogleReview enforces the 60-day attribution window across all resolution paths (owner 2026-12-21 E4)', async () => {
    // 2026-05-29 minus 60 calendar days = 2026-03-30; minus 61 days = 2026-03-29.
    const review = { id: 'gr-60d', customer_id: 'c1', review_created_at: '2026-05-29T16:00:00.000Z' };

    // 1. service_records: day 60 qualifies, day 61 does not
    const sr60 = createDbMock({
      service_records: [{ id: 'sr-60', customer_id: 'c1', technician_id: 'tech-a', service_date: '2026-03-30', status: 'completed' }],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, sr60))
      .toMatchObject({ technicianId: 'tech-a', serviceRecordId: 'sr-60', method: 'nearest_prior_service_record' });

    const sr61 = createDbMock({
      service_records: [{ id: 'sr-61', customer_id: 'c1', technician_id: 'tech-a', service_date: '2026-03-29', status: 'completed' }],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, sr61)).toBeNull();

    // 2. scheduled_services: day 60 qualifies, day 61 does not
    const ss60 = createDbMock({
      scheduled_services: [{ id: 'ss-60', customer_id: 'c1', technician_id: 'tech-b', scheduled_date: '2026-03-30', status: 'completed' }],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, ss60))
      .toMatchObject({ technicianId: 'tech-b', method: 'nearest_prior_scheduled_service' });

    const ss61 = createDbMock({
      scheduled_services: [{ id: 'ss-61', customer_id: 'c1', technician_id: 'tech-b', scheduled_date: '2026-03-29', status: 'completed' }],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, ss61)).toBeNull();

    // 3. recent_review_request fallback: day 60 qualifies (including delayed delivery created 61d ago but delivered 59d ago), day 61 does not
    const rr60 = createDbMock({
      review_requests: [{ id: 'rr-60', customer_id: 'c1', technician_id: 'tech-c', status: 'sent', template_key: 'friendly_ask', created_at: new Date('2026-03-30T16:00:00Z'), sms_sent_at: new Date('2026-03-30T16:05:00Z') }],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, rr60))
      .toMatchObject({ technicianId: 'tech-c', reviewRequestId: 'rr-60', method: 'recent_review_request' });

    const rrDelayed = createDbMock({
      review_requests: [{ id: 'rr-delayed', customer_id: 'c1', technician_id: 'tech-c', status: 'sent', template_key: 'friendly_ask', created_at: new Date('2026-03-29T12:00:00Z'), sms_sent_at: new Date('2026-03-31T16:00:00Z') }],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, rrDelayed))
      .toMatchObject({ technicianId: 'tech-c', reviewRequestId: 'rr-delayed', method: 'recent_review_request' });

    const rr61 = createDbMock({
      review_requests: [{ id: 'rr-61', customer_id: 'c1', technician_id: 'tech-c', status: 'sent', template_key: 'friendly_ask', created_at: new Date('2026-03-29T15:59:59Z'), sms_sent_at: new Date('2026-03-29T15:59:59Z') }],
    });
    expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, rr61)).toBeNull();

    // 4. GATE_REVIEW_BONUS_ASK_FIRST path: day 60 qualifies, day 61 does not
    process.env.GATE_REVIEW_BONUS_ASK_FIRST = 'true';
    try {
      const ask60 = createDbMock({
        review_requests: [{ id: 'ask-60', customer_id: 'c1', technician_id: 'tech-d', service_record_id: 'sr-old', status: 'sent', template_key: 'friendly_ask', created_at: new Date('2026-03-30T16:00:00Z'), sms_sent_at: new Date('2026-03-30T16:00:00Z') }],
      });
      expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, ask60))
        .toMatchObject({ technicianId: 'tech-d', reviewRequestId: 'ask-60', method: 'delivered_review_request' });

      const ask61 = createDbMock({
        review_requests: [{ id: 'ask-61', customer_id: 'c1', technician_id: 'tech-d', service_record_id: 'sr-old', status: 'sent', template_key: 'friendly_ask', created_at: new Date('2026-03-29T15:00:00Z'), sms_sent_at: new Date('2026-03-29T15:59:59Z') }],
      });
      expect(await ReviewIncentives.__private.resolveTechnicianForGoogleReview(review, ask61)).toBeNull();
    } finally {
      delete process.env.GATE_REVIEW_BONUS_ASK_FIRST;
    }
  });

  test('manualAttributeGoogleReview deletes an existing unpaid payout on manual_no_visit, preserves paid payouts, and accurately reports reattributed on tech change', async () => {
    // Part A: re-attributing an existing unpaid payout reports reattributed: true
    const connReattr = createDbMock({
      customers: [{ id: 'c1', first_name: 'Sam', last_name: 'One', active: true }],
      technicians: [
        { id: 'tech-old', name: 'Tech Old', active: true },
        { id: 'tech-new', name: 'Tech New', active: true },
      ],
      service_records: [
        { id: 'sr-new', customer_id: 'c1', technician_id: 'tech-new', service_date: '2026-05-27', status: 'completed' },
      ],
      google_reviews: [{
        id: 'gr-1', customer_id: 'c1', link_source: 'manual', reviewer_name: 'Sam One',
        star_rating: 5, review_created_at: '2026-05-29T16:00:00.000Z', location_id: 'sarasota',
      }],
      review_incentive_payouts: [{
        id: 'p-1', google_review_id: 'gr-1', customer_id: 'c1', technician_id: 'tech-old',
        service_record_id: 'sr-old', source: 'google_review', status: 'earned', amount_cents: 1500,
      }],
    });
    const reattr = await ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'gr-1', customerId: 'c1', technicianId: 'tech-new', serviceRecordId: 'sr-new', adminId: 'admin-1',
    }, { conn: connReattr, policy: highPolicy });
    expect(reattr).toMatchObject({ created: false, reattributed: true, reason: 'reattributed' });
    expect(connReattr.__state.rows.review_incentive_payouts[0]).toMatchObject({
      technician_id: 'tech-new', service_record_id: 'sr-new',
    });

    const payout = connReattr.__state.rows.review_incentive_payouts[0];
    const snapshot = JSON.parse(payout.attribution_snapshot);
    expect(snapshot.technicianAssignedAtMs).toEqual(expect.any(Number));
    // Simulate the JSONB round trip and make a second timestamp distinguishable.
    payout.attribution_snapshot = { ...snapshot, technicianAssignedAtMs: 1700000000000 };
    // Submitting identical attribution returns reattributed: false
    const noop = await ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'gr-1', customerId: 'c1', technicianId: 'tech-new', serviceRecordId: 'sr-new', adminId: 'admin-1',
    }, { conn: connReattr, policy: highPolicy });
    expect(noop).toMatchObject({ created: false, reattributed: false, reason: 'duplicate' });

    expect(JSON.parse(connReattr.__state.rows.review_incentive_payouts[0].attribution_snapshot)
      .technicianAssignedAtMs).toBe(1700000000000);

    // Part B: switching a click_auto/manual_no_visit review with an unpaid payout to noVisit deletes the unpaid payout
    const connNoVisit = createDbMock({
      customers: [{ id: 'c1', first_name: 'Sam', last_name: 'One', active: true }],
      google_reviews: [{
        id: 'gr-nv', customer_id: 'c1', link_source: 'click_auto', reviewer_name: 'Sam One',
        star_rating: 5, review_created_at: '2026-05-29T16:00:00.000Z', location_id: 'sarasota',
      }],
      review_incentive_payouts: [{
        id: 'p-nv', google_review_id: 'gr-nv', customer_id: 'c1', technician_id: 'tech-old',
        source: 'google_review', status: 'earned', amount_cents: 1500,
      }],
    });
    const nvRes = await ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'gr-nv', customerId: 'c1', noVisit: true, adminId: 'admin-1',
    }, { conn: connNoVisit, policy: highPolicy });
    expect(nvRes).toMatchObject({ created: false, skipped: true, reason: 'payout_policy_ineligible', payoutRemoved: true });
    expect(connNoVisit.__state.rows.review_incentive_payouts).toHaveLength(0);
    expect(connNoVisit.__state.rows.google_reviews[0].link_source).toBe('manual_no_visit');

    // Part C: paid payout is NEVER deleted or modified on noVisit
    const connPaid = createDbMock({
      customers: [{ id: 'c1', first_name: 'Sam', last_name: 'One', active: true }],
      google_reviews: [{
        id: 'gr-paid', customer_id: 'c1', link_source: 'click_auto', reviewer_name: 'Sam One',
        star_rating: 5, review_created_at: '2026-05-29T16:00:00.000Z', location_id: 'sarasota',
      }],
      review_incentive_payouts: [{
        id: 'p-paid', google_review_id: 'gr-paid', customer_id: 'c1', technician_id: 'tech-old',
        source: 'google_review', status: 'paid', amount_cents: 1500,
      }],
    });
    const paidRes = await ReviewIncentives.manualAttributeGoogleReview({
      reviewId: 'gr-paid', customerId: 'c1', noVisit: true, adminId: 'admin-1',
    }, { conn: connPaid, policy: highPolicy });
    expect(paidRes).toMatchObject({ alreadyPaid: true, reattributed: false });
    expect(connPaid.__state.rows.review_incentive_payouts).toHaveLength(1);
    expect(connPaid.__state.rows.review_incentive_payouts[0].status).toBe('paid');
  });
});
