const defaultDb = require('../models/db');
const { savepointRead } = require('../utils/savepoint-read');
const { etDateString } = require('../utils/datetime-et');

function isPaused(customer, now = new Date()) {
  if (!customer?.autopay_paused_until) return false;
  const pausedUntil = String(
    customer.autopay_paused_until instanceof Date
      ? customer.autopay_paused_until.toISOString()
      : customer.autopay_paused_until
  ).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(pausedUntil) && pausedUntil >= etDateString(now);
}

function isExpiredCardMethod(method, now = new Date()) {
  if (!method || isBankMethodType(method.method_type)) return false;
  const expMonth = Number(method.exp_month);
  // Legacy rows store 2-digit expiry years — normalize exactly like the
  // charge path does (stripe.js normalizeLegacyExpiry), or a valid '12/32'
  // card reads as year 32 and eligibility refuses a method collection
  // would happily charge (dashboard says unchargeable, charge succeeds).
  const rawYear = Number(method.exp_year);
  const expYear = Number.isFinite(rawYear) && rawYear > 0 && rawYear < 100 ? rawYear + 2000 : rawYear;
  if (!Number.isInteger(expMonth) || expMonth < 1 || expMonth > 12 || !Number.isInteger(expYear)) {
    return true;
  }
  const [currentYear, currentMonth] = etDateString(now).split('-').map(Number);
  return expYear < currentYear || (expYear === currentYear && expMonth < currentMonth);
}

// Bank rows the charge path refuses regardless of customers.ach_status —
// the METHOD's own verification state (billing-v2 writes these on the
// microdeposit flow). Mirrored by methodEligibleForCharge in stripe.js and
// by the SQL predicate below; the three must agree or billing-health calls
// a method "chargeable" that collection refuses at charge time.
const BLOCKED_PM_ACH_STATUSES = ['pending_verification', 'verification_failed'];

// `ignoreCardExpiry` (default false) answers a different question than the
// charge path's: not "can this card be charged today" but "is this the
// method a forthcoming charge WOULD reach for". The card-expiry warning
// surfaces need the walk to land on the expiring card itself — charge()'s
// expiry fallback would otherwise route the walk past exactly the method
// the warning exists to replace, and read "no method" (or a different
// card) as proof the warning is unnecessary. Bank verification and the
// pointer/default order are unchanged; only the card-expiry test is lifted.
function isChargeableAutopayMethod(method, now = new Date(), { ignoreCardExpiry = false } = {}) {
  return !!method
    && method.processor === 'stripe'
    && method.is_default === true
    && method.autopay_enabled === true
    && !!method.stripe_payment_method_id
    && (ignoreCardExpiry || !isExpiredCardMethod(method, now))
    && !(isBankMethodType(method.method_type)
      && BLOCKED_PM_ACH_STATUSES.includes(method.ach_status));
}

async function getChargeableAutopayMethod(customer, knex, options = {}) {
  if (!customer?.id) return false;
  const methods = await listChargeableAutopayMethods(customer, knex, options);
  return methods.length ? methods[0] : null;
}

// EVERY method the charge walk could select, in walk order (the pointer
// first when eligible, then the eligible defaults newest-first). The first
// entry is exactly getChargeableAutopayMethod's answer; the rest are the
// deterministic fallbacks charge() moves to as earlier entries stop being
// eligible (a card expiring later in a projection window) — callers that
// must fail toward warning about every card a future charge could reach
// (the card-expiry exemption) retain all of them. Same error contract as
// the single-method walk: [] by default, throws under rethrow.
async function listChargeableAutopayMethods(customer, knex, { rethrow = false, now = new Date(), ignoreCardExpiry = false } = {}) {
  if (!customer?.id) return [];

  try {
    // Legacy data (or a pre-fix race) can hold SEVERAL default+enabled rows,
    // and the charge path (stripe.js) walks candidates in a deterministic
    // order until an eligible one is found. Mirror that walk: an unordered
    // .first() could surface a pending-verification bank row and declare the
    // customer unchargeable while a chargeable card sits beside it — making
    // this predicate disagree with the SQL aggregate and the charge path
    // (codex #3495 r1 P1).
    const candidates = await savepointRead(knex, (k) => k('payment_methods')
      .where({
        customer_id: customer.id,
        processor: 'stripe',
        is_default: true,
        autopay_enabled: true,
      })
      .orderBy([{ column: 'updated_at', order: 'desc' }, { column: 'id', order: 'asc' }])
      .select(
        'id', 'processor', 'method_type', 'stripe_payment_method_id',
        'is_default', 'autopay_enabled', 'exp_month', 'exp_year', 'ach_status'
      ));
    // The customer-level ACH rule and the ENROLLMENT POINTER both
    // participate, mirroring StripeService.charge() exactly (codex #3495
    // P0): customers.autopay_payment_method_id is "the method actually in
    // charge" — with legacy duplicate defaults, ignoring it could hand a
    // completion caller a different method than the enrolled one. Callers
    // commonly pass a bare { id } (completion/quote paths), so absent
    // fields are LOOKED UP, never assumed (a failed lookup treats ACH as
    // blocked and the pointer as unset — fail toward the walk) — or
    // rethrows for failClosed callers, same contract as the outer catch.
    let achStatus = customer.ach_status;
    let pointerId = customer.autopay_payment_method_id;
    if (achStatus === undefined || pointerId === undefined) {
      try {
        const custRow = await savepointRead(knex, (k) => k('customers').where({ id: customer.id })
          .first('ach_status', 'autopay_payment_method_id'));
        if (achStatus === undefined) achStatus = custRow?.ach_status ?? null;
        if (pointerId === undefined) pointerId = custRow?.autopay_payment_method_id ?? null;
      } catch (lookupErr) {
        if (rethrow) throw lookupErr;
        if (achStatus === undefined) achStatus = 'suspended';
        if (pointerId === undefined) pointerId = null;
      }
    }
    const achBlockedForCustomer = !!(achStatus && achStatus !== 'active');
    const eligible = (m) => isChargeableAutopayMethod(m, now, { ignoreCardExpiry })
      && !(achBlockedForCustomer && isBankMethodType(m.method_type));
    const ordered = [];
    // Pointer first — charge() honors it before the default fallback; an
    // ineligible pointer falls through to the walk, same as charge()'s
    // "falling back to default lookup" branch.
    if (pointerId) {
      const pointerRow = (candidates || []).find((m) => String(m.id) === String(pointerId))
        || await savepointRead(knex, (k) => k('payment_methods')
          .where({ id: pointerId, customer_id: customer.id, processor: 'stripe', autopay_enabled: true })
          .first(
            'id', 'processor', 'method_type', 'stripe_payment_method_id',
            'is_default', 'autopay_enabled', 'exp_month', 'exp_year', 'ach_status'
          ));
      if (pointerRow && eligible({ ...pointerRow, is_default: true })) {
        // charge() accepts the pointer regardless of is_default (the
        // pointer normally IS the default; enrollment repoints both) —
        // return the NORMALIZED row, because customerOnAutopay rechecks it
        // with isChargeableAutopayMethod, which requires is_default (hook
        // P1: a raw non-default pointer row would pass here and then fail
        // the recheck, reading as not-on-autopay).
        ordered.push({ ...pointerRow, is_default: true });
      }
    }
    for (const m of candidates || []) {
      if (eligible(m) && !ordered.some((o) => String(o.id) === String(m.id))) ordered.push(m);
    }
    return ordered;
  } catch (err) {
    // Swallowed by default (a broken read means "no chargeable method" for
    // display/scheduling call sites). Callers whose SAFE direction is
    // "still enrolled" — e.g. deciding whether to lift an autopay hold —
    // pass failClosed and handle the throw themselves: a swallowed read
    // error here reads as confirmed unenrollment and activates reminders
    // for an enrolled customer (Codex #3493 r16).
    if (rethrow) throw err;
    return [];
  }
}

function isEligibleForCustomerWalk(method, achBlockedForCustomer, now, ignoreCardExpiry) {
  return isChargeableAutopayMethod(method, now, { ignoreCardExpiry })
    && !(achBlockedForCustomer && isBankMethodType(method.method_type));
}

function findEligiblePointerMethod(list, pointerId, achBlocked, now, ignoreCardExpiry) {
  if (!pointerId) return null;
  const pointerRow = list.find(
    (m) => String(m.id) === String(pointerId) && m.processor === 'stripe' && m.autopay_enabled === true,
  );
  if (!pointerRow) return null;
  const normalized = { ...pointerRow, is_default: true };
  return isEligibleForCustomerWalk(normalized, achBlocked, now, ignoreCardExpiry) ? normalized : null;
}

// Pure walk over pre-fetched Stripe payment_methods rows for one customer
// (already ordered updated_at DESC, id ASC). Shared with batched schedule reads
// so they can never drift from the single-row authority.
function selectChargeableAutopayMethodsFromRows(customer, rows, {
  now = new Date(),
  ignoreCardExpiry = false,
  achStatus = customer?.ach_status,
  pointerId = customer?.autopay_payment_method_id,
} = {}) {
  const achBlocked = Boolean(achStatus && achStatus !== 'active');
  const list = Array.isArray(rows) ? rows : [];
  const ordered = [];
  const seen = new Set();
  const pointerMethod = findEligiblePointerMethod(list, pointerId, achBlocked, now, ignoreCardExpiry);
  if (pointerMethod) {
    ordered.push(pointerMethod);
    seen.add(String(pointerMethod.id));
  }
  for (const m of list) {
    if (!seen.has(String(m.id)) && isEligibleForCustomerWalk(m, achBlocked, now, ignoreCardExpiry)) {
      ordered.push(m);
      seen.add(String(m.id));
    }
  }
  return ordered;
}

// Batched Stripe payment-method read for multi-stop schedule feeds (returns
// Map<String(customerId), rows[]> ordered updated_at DESC, id ASC). Deliberately
// does NOT swallow DB errors so callers apply their own fail-safe defaults
// (autopayActive -> false; wallet gap -> hasChargeableMethod = true).
async function loadBatchStripePaymentMethods(knex, customerIds) {
  const ids = [...new Set((customerIds || []).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const rows = await knex('payment_methods')
    .whereIn('customer_id', ids)
    .where({ processor: 'stripe' })
    .whereNotNull('stripe_payment_method_id')
    .orderBy([{ column: 'updated_at', order: 'desc' }, { column: 'id', order: 'asc' }])
    .select(
      'id', 'customer_id', 'processor', 'method_type', 'stripe_payment_method_id',
      'is_default', 'autopay_enabled', 'exp_month', 'exp_year', 'ach_status', 'card_brand', 'bank_name',
    );
  for (const row of rows || []) {
    const key = String(row.customer_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

function customerOnAutopayFromMethods(customer, methods, options = {}) {
  if (!customer?.id) return false;
  if (customer.autopay_enabled === false) return false;
  if (isPaused(customer, options.now)) return false;
  const eligible = selectChargeableAutopayMethodsFromRows(customer, methods, { now: options.now });
  const paymentMethod = eligible.length ? eligible[0] : null;
  if (!isChargeableAutopayMethod(paymentMethod, options.now)) return false;
  if (customer.ach_status && customer.ach_status !== 'active') {
    return !isBankMethodType(paymentMethod.method_type);
  }
  return true;
}

async function customerOnAutopay(customer, options = {}) {
  const knex = options.db || defaultDb;
  if (!customer) return false;
  if (customer.autopay_enabled === false) return false;
  if (isPaused(customer, options.now)) return false;

  const paymentMethod = await getChargeableAutopayMethod(customer, knex, {
    rethrow: options.failClosed === true,
    now: options.now,
  });
  if (!isChargeableAutopayMethod(paymentMethod, options.now)) return false;

  if (customer.ach_status && customer.ach_status !== 'active') {
    // NON-BANK classification, not the literal 'card' (codex #3495 r13):
    // legacy pointers keep method_type NULL (payment-expiry.js retains that
    // representation), the walk's eligible() already admitted this method
    // as non-bank, and charge() classifies NULL as non-bank and charges it
    // — a literal 'card' check here reports an actually-chargeable
    // customer as off autopay and completion skips a valid collection.
    return !isBankMethodType(paymentMethod.method_type);
  }

  return true;
}

// SQL form of customerOnAutopay() for aggregates that can't afford one query per
// customer (e.g. dashboard coverage counts). Mirrors the JS predicate exactly:
// not disabled, not paused (ET date), and a canonical default Stripe autopay
// payment_methods row exists — with the ACH-not-active → card-only fallback, where
// a NULL/'' ach_status is treated as "no ACH block" (matching the JS, where '' is
// falsy). Requires the customers table to be aliased `c` in the caller's query.
// The single `?` binds today's ET date once; pause and card-expiry checks both
// read that same value so a UTC month rollover cannot split their definition of
// "today". Returns { sql, binding } so callers can also NOT() it.
function autopayActivePredicate(now = new Date()) {
  const sql = `EXISTS (
    SELECT 1
    FROM (VALUES (?::date)) AS et(today)
    WHERE c.autopay_enabled IS NOT FALSE
      AND NOT (c.autopay_paused_until IS NOT NULL AND c.autopay_paused_until >= et.today)
      AND EXISTS (
        SELECT 1 FROM payment_methods pm
        WHERE pm.customer_id = c.id
        AND pm.processor = 'stripe'
        -- default row OR the enrollment pointer — the JS walk and charge()
        -- both accept a chargeable non-default pointer; the aggregate must
        -- agree or dashboards report an enrolled customer inactive.
        AND (pm.is_default = true OR pm.id = c.autopay_payment_method_id)
        AND pm.autopay_enabled = true
        AND pm.stripe_payment_method_id IS NOT NULL
        AND (
          (
            pm.method_type IN ('ach', 'us_bank_account', 'bank', 'bank_account')
            -- The METHOD's own verification state blocks a bank row exactly
            -- like the charge path (stripe.js methodEligibleForCharge) —
            -- without this a pending/failed-verification bank row counts as
            -- "chargeable" on billing-health while collection refuses it.
            AND (pm.ach_status IS NULL
              OR pm.ach_status NOT IN ('pending_verification', 'verification_failed'))
          )
          -- Card expiry accepts legacy 2-digit years (+2000), mirroring the
          -- charge path's normalizeLegacyExpiry — a '12/32' card is valid.
          -- The casts live inside CASE THEN, which Postgres evaluates only
          -- after the WHEN regexes pass (unlike AND, whose conjuncts may
          -- reorder), so a non-numeric value can never reach ::integer.
          -- Restricted to NON-bank rows (hook r4 P1): a blocked bank row
          -- with populated expiry fields must not slip through this branch.
          OR (
          (pm.method_type IS NULL
            OR pm.method_type NOT IN ('ach', 'us_bank_account', 'bank', 'bank_account'))
          AND CASE
            WHEN NULLIF(BTRIM(pm.exp_month), '') ~ '^[0-9]{1,2}$'
              AND NULLIF(BTRIM(pm.exp_year), '') ~ '^([0-9]{2}|[0-9]{4})$'
            THEN (
              NULLIF(BTRIM(pm.exp_month), '')::integer BETWEEN 1 AND 12
              AND (
                (CASE WHEN NULLIF(BTRIM(pm.exp_year), '')::integer < 100
                      THEN NULLIF(BTRIM(pm.exp_year), '')::integer + 2000
                      ELSE NULLIF(BTRIM(pm.exp_year), '')::integer END)
                  > EXTRACT(YEAR FROM et.today)
                OR (
                  (CASE WHEN NULLIF(BTRIM(pm.exp_year), '')::integer < 100
                        THEN NULLIF(BTRIM(pm.exp_year), '')::integer + 2000
                        ELSE NULLIF(BTRIM(pm.exp_year), '')::integer END)
                    = EXTRACT(YEAR FROM et.today)
                  AND NULLIF(BTRIM(pm.exp_month), '')::integer >= EXTRACT(MONTH FROM et.today)
                )
              )
            )
            ELSE FALSE
          END
          )
        )
        AND (
          c.ach_status IS NULL OR c.ach_status = '' OR c.ach_status = 'active'
          -- non-bank, mirroring the JS branch above: legacy rows keep
          -- method_type NULL and still charge as cards
          OR pm.method_type IS NULL
          OR pm.method_type NOT IN ('ach', 'us_bank_account', 'bank', 'bank_account')
        )
      )
  )`;
  return { sql, binding: etDateString(now) };
}

// Bank rows appear under BOTH aliases — savePaymentMethod writes 'ach',
// other paths have written Stripe's 'us_bank_account' (the same pair
// enrollConsentedMethod's BANK_ALIASES handles). Every bank guard must
// accept both or alias rows slip past it (Codex #2706 r5).
function isBankMethodType(methodType) {
  const t = String(methodType || '').toLowerCase();
  // FOUR aliases, matching the SQL predicates (codex #3495): 'ach' and
  // 'us_bank_account' are the live writers; 'bank'/'bank_account' are the
  // defensive aliases the aggregates already treated as bank — the JS
  // classifiers must agree or a stray alias row reads as a CARD here
  // (NULL expiry ⇒ unchargeable) while billing-health calls it active.
  return t === 'ach' || t === 'us_bank_account' || t === 'bank' || t === 'bank_account';
}

/**
 * Which saved-method rows Auto Pay is USING right now — the identity the
 * portal removal guard, the row hierarchy, and the detached-webhook cleanup
 * all agree on (owner ruling 2026-08-27: one canonical resolver for
 * display, removal, and charging).
 *
 * Deliberately BROADER than getChargeableAutopayMethod: an expired or
 * ACH-blocked in-charge method is still the selected one — the customer
 * must Replace or Turn off first, no special-case escape hatch — so the
 * set is: the charge resolver's pick (what charge() would bill), PLUS the
 * enrollment pointer, PLUS (no pointer) the default+enabled row. Empty when
 * Auto Pay is explicitly off (autopay_enabled === false; NULL reads as on,
 * matching customerOnAutopay). Paused counts as on — pausing is temporary and removing
 * the card underneath it would strand the resume.
 *
 * Read-only. Without rethrow a broken resolver read still reports the
 * pointer (refusing a removal is the recoverable direction); a broken
 * customers/fallback read returns []. The DELETE route passes rethrow and
 * 503s instead, so it never guesses.
 */
async function getAutopaySelectedMethodIds(customer, knex = defaultDb, { rethrow = false, now = new Date() } = {}) {
  if (!customer?.id) return [];
  try {
    let cust = customer;
    if (cust.autopay_enabled === undefined || cust.autopay_payment_method_id === undefined || cust.ach_status === undefined) {
      const row = await knex('customers').where({ id: cust.id })
        .first('autopay_enabled', 'autopay_payment_method_id', 'ach_status');
      cust = { ...(row || {}), ...cust };
      for (const key of ['autopay_enabled', 'autopay_payment_method_id', 'ach_status']) {
        if (cust[key] === undefined) cust[key] = row ? row[key] : null;
      }
    }
    // Nullable column: only explicit false is "off" — same rule as
    // customerOnAutopay and autopayActivePredicate (GH codex r2 P1), or a
    // NULL-flag customer collection still charges could detach the method.
    if (cust.autopay_enabled === false) return [];

    const ids = new Set();
    const chargeable = await getChargeableAutopayMethod(cust, knex, { rethrow, now });
    if (chargeable?.id) ids.add(String(chargeable.id));

    if (cust.autopay_payment_method_id) {
      ids.add(String(cust.autopay_payment_method_id));
    } else {
      // No pointer: charge() walks default+enabled rows — every such row is
      // "selected" for identity purposes (mirrors the webhook's wasInCharge).
      const fallbackRows = await knex('payment_methods')
        .where({ customer_id: cust.id, processor: 'stripe', is_default: true, autopay_enabled: true })
        .select('id');
      for (const r of fallbackRows || []) ids.add(String(r.id));
    }
    return [...ids];
  } catch (err) {
    if (rethrow) throw err;
    return [];
  }
}

// A saved method a charge could use today: it has a Stripe id, a card is not past its expiry month, and a bank account
// is neither unverified/failed nor held back by the customer's own ach_status. The same test as stripe.js
// methodEligibleForCharge (the charge path), shared by the "add a card" reminder (what counts as a card on file) and the
// save-only add form (which method keeps the default role).
function isUsableSavedMethod(method, customer = {}, now = new Date()) {
  if (!method?.stripe_payment_method_id) return false;
  if (isExpiredCardMethod(method, now)) return false;
  if (isBankMethodType(method.method_type)) {
    if (customer?.ach_status && customer.ach_status !== 'active') return false;
    if (BLOCKED_PM_ACH_STATUSES.includes(method.ach_status)) return false;
  }
  return true;
}

module.exports = {
  customerOnAutopay,
  customerOnAutopayFromMethods,
  loadBatchStripePaymentMethods,
  selectChargeableAutopayMethodsFromRows,
  isUsableSavedMethod,
  getChargeableAutopayMethod,
  getAutopaySelectedMethodIds,
  listChargeableAutopayMethods,
  isChargeableAutopayMethod,
  isBankMethodType,
  isExpiredCardMethod,
  isPaused,
  autopayActivePredicate,
};
