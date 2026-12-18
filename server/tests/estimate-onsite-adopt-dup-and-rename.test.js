/**
 * Guard tests for on-site / existing-visit estimate adoption:
 *  1. No duplicate same-day visit when a recurring estimate with
 *     separateFirstVisitServices=true adopts an existing same-program
 *     one-time (or stale-cadence) visit (PR #9282 regression fix).
 *  2. Narrowed Aug 15 no-relabel rule (owner ruling 2026-12-14): standard
 *     system one-time labels rename to the accepted recurring catalog row's
 *     name on upgrade, while custom office-typed labels stay untouched.
 *  3. Companion program promotion (Pest+Lawn), cross-program relink guard
 *     (mosquito_one_time never relinked to pest), self-match immunity
 *     (exact 4 visits for quarterly), child-note hygiene, and Waves Assessment
 *     exclusion.
 *
 * All fixtures use synthetic names and amounts.
 */

jest.mock('../services/new-recurring-welcome-sms', () => ({
  sendNewRecurringWelcome: jest.fn(async () => {}),
  isNewRecurringSignupCandidate: jest.fn(async () => false),
}));
jest.mock('../models/db', () => {
  const pool = (...args) => pool.impl(...args);
  pool.transaction = (...args) => pool.impl.transaction(...args);
  pool.raw = (...args) => pool.impl.raw(...args);
  Object.defineProperty(pool, 'schema', { get: () => pool.impl.schema });
  return pool;
});
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => {}) }));
jest.mock('../services/account-membership-email', () => ({
  ...jest.requireActual('../services/account-membership-email'),
  sendMembershipStarted: jest.fn(async () => ({ sent: true })),
}));
jest.mock('../services/tech-visit-notifications', () => ({ notifyTechVisitChange: jest.fn(async () => {}) }));
jest.mock('../services/appointment-reminders', () => ({ registerAppointment: jest.fn(async () => {}) }));
jest.mock('../services/inspection-credit', () => ({ markBookingForInspectionCredit: jest.fn(async () => {}) }));
jest.mock('../services/scheduling/blackout-dates', () => ({
  isBlackoutDate: jest.fn(async () => false),
  getBlackoutDates: jest.fn(async () => new Set()),
  getBlackoutLayers: jest.fn(async () => ({ dates: new Set() })),
}));
jest.mock('../services/scheduling/plan-taken-hour', () => ({
  handOffTakenHours: jest.fn(async (_conn, rows) => rows),
}));
jest.mock('../services/scheduling/staff-save-route-check', () => ({
  placeAcceptedVisit: jest.fn(async () => {}),
}));
jest.mock('../services/customer-properties', () => ({
  ...jest.requireActual('../services/customer-properties'),
  anchorSoleProperty: jest.fn(async () => {}),
}));
jest.mock('../services/invoice', () => ({
  create: jest.fn(async () => ({ id: 'inv-synthetic-1', total: 420 })),
  sendViaSMSAndEmail: jest.fn(async () => ({ ok: true })),
  voidInvoice: jest.fn(async () => {}),
}));
jest.mock('../services/annual-prepay-renewals', () => ({
  ...jest.requireActual('../services/annual-prepay-renewals'),
  createTermForAnnualPrepay: jest.fn(async (opts) => {
    if (opts?.deferVisitPriceRecord) opts.deferVisitPriceRecord.termCreated = true;
    return { id: 'term-synthetic-1' };
  }),
  recordMintVisitPrices: jest.fn(async (termId, conn) => {
    const visits = await conn('scheduled_services').where({ is_recurring: true }).select('*');
    return { termId, visitIds: visits.map((v) => v.id) };
  }),
}));
jest.mock('../services/stripe', () => ({}));

const EstimateConverter = require('../services/estimate-converter');
const {
  upgradeableProgramFamilyForCatalogKey,
  sameUpgradeableProgram,
  promotedUnitDuplicatesReservedOnDate,
  shouldRenameStandardOneTimeVisit,
  isCrossProgramOneTimeRelinkMismatch,
} = EstimateConverter;
const { appointmentMatchesEstimateFamily } = require('../routes/estimate-public');

const CATALOG_SERVICES = [
  { id: 'svc-ot-pest', service_key: 'one_time_pest_control', name: 'One-Time Pest Control Service', default_duration_minutes: 60 },
  { id: 'svc-q-pest', service_key: 'pest_general_quarterly', name: 'Quarterly Pest Control Service', default_duration_minutes: 60 },
  { id: 'svc-m-pest', service_key: 'pest_general_monthly', name: 'Monthly Pest Control Service', default_duration_minutes: 60 },
  { id: 'svc-ot-lawn', service_key: 'lawn_care_one_time', name: 'One-Time Lawn Care Service', default_duration_minutes: 60 },
  { id: 'svc-6w-lawn', service_key: 'lawn_care_6week', name: 'Every 6 Weeks Lawn Care Service', default_duration_minutes: 60 },
  { id: 'svc-bm-lawn', service_key: 'lawn_care_recurring', name: 'Bi-Monthly Lawn Care Service', default_duration_minutes: 60 },
  { id: 'svc-ot-mosq', service_key: 'mosquito_one_time', name: 'One-Time Mosquito Control Service', default_duration_minutes: 60 },
  { id: 'svc-m-mosq', service_key: 'mosquito_monthly', name: 'Monthly Mosquito Control Service', default_duration_minutes: 60 },
  { id: 'svc-ot-rodent', service_key: 'rodent_general_one_time', name: 'Rodent Pest Control Service', default_duration_minutes: 60 },
  { id: 'svc-q-rodent', service_key: 'rodent_bait_quarterly', name: 'Quarterly Rodent Bait Station Service', default_duration_minutes: 60 },
  { id: 'svc-termite-bait', service_key: 'termite_bait', name: 'Termite Bait Station Service', default_duration_minutes: 60 },
  { id: 'svc-ptbq', service_key: 'pest_termite_bait_quarterly', name: 'Quarterly Pest + Termite Bait Station Service', default_duration_minutes: 75 },
  { id: 'svc-q-ts', service_key: 'tree_shrub_quarterly', name: 'Quarterly Tree & Shrub Care Service', default_duration_minutes: 60 },
  { id: 'svc-bm-ts', service_key: 'tree_shrub_program', name: 'Bi-Monthly Tree & Shrub Care Service', default_duration_minutes: 60 },
];

const SCHEDULED_COLS = {
  id: {},
  customer_id: {},
  property_id: {},
  technician_id: {},
  scheduled_date: {},
  window_start: {},
  window_end: {},
  service_type: {},
  service_id: {},
  service_key_snapshot: {},
  status: {},
  notes: {},
  time_window: {},
  zone: {},
  estimated_duration_minutes: {},
  estimated_price: {},
  payment_method_preference: {},
  source_estimate_id: {},
  source: {},
  is_recurring: {},
  recurring_pattern: {},
  recurring_parent_id: {},
  recurring_ongoing: {},
  customer_confirmed: {},
  confirmed_at: {},
  skip_weekends: {},
  weekend_shift: {},
  recurring_nth: {},
  recurring_weekday: {},
  recurring_interval_days: {},
  appointment_type: {},
  is_callback: {},
  reservation_expires_at: {},
  updated_at: {},
  created_at: {},
};

/**
 * Minimal stateful fake knex supporting convertEstimate's reservation path:
 * scheduled_services (with filtering, joins, updates, inserts), services
 * catalog, estimates, customers, technicians, appointment_reminders,
 * activity_log, and savepoints.
 */
function makeStatefulConversionDb({ estimate, customer, visits = [], reminders = [], addons = [] }) {
  let seq = 100;
  const state = {
    estimate: { ...estimate },
    customer: { ...customer },
    visits: visits.map((v) => ({ ...v })),
    reminders: reminders.map((r) => ({ ...r })),
    addons: addons.map((a) => ({ ...a })),
    activityLog: [],
    otherPlanQueryRowsObserved: [],
  };

  const colOf = (name) => String(name || '').replace(/^[a-z0-9_]+\./i, '');

  function matchWhere(row, preds) {
    return preds.every((pred) => {
      if (pred.kind === 'eq') {
        return Object.entries(pred.obj).every(([k, v]) => row[colOf(k)] === v);
      }
      if (pred.kind === 'cmp') {
        const val = row[colOf(pred.col)];
        if (pred.op === '=') return val === pred.val;
        if (pred.op === '!=') return val !== pred.val;
        if (pred.op === '>=') return val >= pred.val;
        if (pred.op === '<=') return val <= pred.val;
        return true;
      }
      if (pred.kind === 'in') return Array.isArray(pred.vals) ? pred.vals.includes(row[colOf(pred.col)]) : true;
      if (pred.kind === 'notIn') return Array.isArray(pred.vals) ? !pred.vals.includes(row[colOf(pred.col)]) : true;
      if (pred.kind === 'null') return row[colOf(pred.col)] == null;
      if (pred.kind === 'notNull') return row[colOf(pred.col)] != null;
      if (pred.kind === 'notEq') return row[colOf(pred.col)] !== pred.val;
      if (pred.kind === 'orGroup') {
        return pred.clauses.some((clause) => matchWhere(row, [clause]));
      }
      return true;
    });
  }

  function makeSubBuilder() {
    const clauses = [];
    const b = {
      where(a, op, c) {
        if (typeof a === 'object' && a !== null) clauses.push({ kind: 'eq', obj: a });
        else if (arguments.length === 2) clauses.push({ kind: 'cmp', col: a, op: '=', val: op });
        else clauses.push({ kind: 'cmp', col: a, op, val: c });
        return b;
      },
      orWhere(a, op, c) {
        return b.where(a, op, c);
      },
      whereNull(col) { clauses.push({ kind: 'null', col }); return b; },
      orWhereNull(col) { clauses.push({ kind: 'null', col }); return b; },
      whereNot(col, val) { clauses.push({ kind: 'notEq', col, val }); return b; },
      orWhereNot(col, val) { clauses.push({ kind: 'notEq', col, val }); return b; },
      whereNotIn(col, vals) { clauses.push({ kind: 'notIn', col, vals }); return b; },
      whereIn(col, vals) { clauses.push({ kind: 'in', col, vals }); return b; },
      orWhereIn(col, vals) { clauses.push({ kind: 'in', col, vals }); return b; },
      clauses,
    };
    return b;
  }

  function tableRows(table) {
    const clean = String(table || '').split(/\s+as\s+/i)[0].trim();
    if (clean === 'scheduled_services') return state.visits;
    if (clean === 'services') return CATALOG_SERVICES;
    if (clean === 'estimates') return [state.estimate];
    if (clean === 'customers') return [state.customer];
    if (clean === 'appointment_reminders') return state.reminders;
    if (clean === 'activity_log') return state.activityLog;
    if (clean === 'technicians') {
      return [{ id: 'tech-1', employment_status: 'active', field_dispatchable: true }];
    }
    return [];
  }

  function enrichRow(table, row, joinedServices) {
    if (!joinedServices || !String(table).startsWith('scheduled_services')) return row;
    const svc = CATALOG_SERVICES.find((s) => s.id === row.service_id) || null;
    return {
      ...row,
      catalog_service_key: svc ? svc.service_key : null,
      catalog_service_name: svc ? svc.name : null,
    };
  }

  function makeQuery(table) {
    const clean = String(table || '').split(/\s+as\s+/i)[0].trim();
    const preds = [];
    let isCount = false;
    let joinedServices = false;
    let isOtherPlanProbe = false;

    const evalRows = () => {
      const base = tableRows(clean).map((r) => enrichRow(clean, r, joinedServices));
      const filtered = base.filter((r) => matchWhere(r, preds));
      if (clean === 'scheduled_services' && isOtherPlanProbe
        && preds.some((p) => p.kind === 'cmp' && colOf(p.col) === 'is_recurring' && p.val === true)) {
        state.otherPlanQueryRowsObserved.push(filtered.map((r) => ({ id: r.id, is_recurring: r.is_recurring })));
      }
      return filtered;
    };

    const q = {
      leftJoin(t) {
        if (String(t).startsWith('services')) joinedServices = true;
        return q;
      },
      join() { return q; },
      select(...cols) {
        if (cols.some((c) => String(c).includes('catalog_service_key'))) isOtherPlanProbe = true;
        return q;
      },
      distinct() { return q; },
      orderBy() { return q; },
      forUpdate() { return q; },
      forNoKeyUpdate() { return q; },
      forShare() { return q; },
      limit() { return q; },
      modify(fn) { fn(q); return q; },
      where(a, op, c) {
        if (typeof a === 'function') {
          const sb = makeSubBuilder();
          a.call(sb, sb);
          if (sb.clauses.length) preds.push({ kind: 'orGroup', clauses: sb.clauses });
        } else if (typeof a === 'object' && a !== null) {
          preds.push({ kind: 'eq', obj: a });
        } else if (arguments.length === 2) {
          preds.push({ kind: 'cmp', col: a, op: '=', val: op });
        } else {
          preds.push({ kind: 'cmp', col: a, op, val: c });
        }
        return q;
      },
      andWhere(...args) { return q.where(...args); },
      whereIn(col, vals) { preds.push({ kind: 'in', col, vals }); return q; },
      whereNotIn(col, vals) { preds.push({ kind: 'notIn', col, vals }); return q; },
      whereBetween() { return q; },
      whereNull(col) { preds.push({ kind: 'null', col }); return q; },
      whereNotNull(col) { preds.push({ kind: 'notNull', col }); return q; },
      whereNot(col, val) {
        if (typeof col === 'function') return q;
        preds.push({ kind: 'notEq', col, val });
        return q;
      },
      whereRaw() { return q; },
      count() { isCount = true; return q; },
      async columnInfo() {
        if (clean === 'scheduled_services') return SCHEDULED_COLS;
        return {};
      },
      async first() {
        const rows = evalRows();
        if (isCount) return { count: String(rows.length) };
        return rows[0] || null;
      },
      async pluck(col) {
        return evalRows().map((r) => r[colOf(col)]);
      },
      update(patch, returning) {
        const rows = tableRows(clean);
        let updated = [];
        for (const r of rows) {
          if (matchWhere(r, preds)) {
            Object.assign(r, patch);
            updated.push(r);
          }
        }
        if (Array.isArray(returning)) return Promise.resolve(updated);
        const res = Promise.resolve(updated.length);
        res.returning = async () => updated;
        return res;
      },
      insert(payload) {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          seq += 1;
          const row = { id: item.id || `${clean}-${seq}`, ...item };
          if (clean === 'scheduled_services') state.visits.push(row);
          else if (clean === 'activity_log') state.activityLog.push(row);
          else if (clean === 'appointment_reminders') state.reminders.push(row);
          return row;
        });
        const res = Promise.resolve(inserted);
        res.returning = async () => inserted;
        res.onConflict = () => ({ ignore: async () => inserted, merge: async () => inserted });
        return res;
      },
      del() { return Promise.resolve(0); },
      then(resolve, reject) {
        return Promise.resolve(evalRows()).then(resolve, reject);
      },
      catch(onReject) {
        return Promise.resolve(evalRows()).catch(onReject);
      },
    };
    return q;
  }

  const db = (table) => makeQuery(table);
  db.isTransaction = true;
  db.raw = async () => ({ rows: [{ acquired: true }] });
  db.transaction = async (cb) => cb(db);
  db.schema = {
    hasColumn: async (table, col) => table === 'scheduled_services' && Boolean(SCHEDULED_COLS[col]),
    hasTable: async (table) => ['scheduled_services', 'services', 'estimates', 'customers', 'appointment_reminders', 'activity_log', 'technicians'].includes(table),
  };
  db.state = state;
  return db;
}

describe('pure helpers: same-program upgradeable matching & standard one-time rename', () => {
  test('sameUpgradeableProgram matches same-program one-time and stale cadence keys while keeping distinct programs strictly separate', () => {
    // Same-program one-time -> recurring cadence
    expect(sameUpgradeableProgram('one_time_pest_control', 'pest_general_quarterly')).toBe(true);
    expect(sameUpgradeableProgram('one_time_pest_control', 'pest_general_bimonthly')).toBe(true);
    expect(sameUpgradeableProgram('one_time_pest_control', 'pest_general_monthly')).toBe(true);
    expect(sameUpgradeableProgram('lawn_care_one_time', 'lawn_care_6week')).toBe(true);
    expect(sameUpgradeableProgram('lawn_care_one_time', 'lawn_care_recurring')).toBe(true);
    expect(sameUpgradeableProgram('mosquito_one_time', 'mosquito_monthly')).toBe(true);
    expect(sameUpgradeableProgram('mosquito_one_time', 'mosquito_seasonal')).toBe(true);
    expect(sameUpgradeableProgram('rodent_general_one_time', 'rodent_bait_quarterly')).toBe(true);
    // Stale cadence same program
    expect(sameUpgradeableProgram('pest_general_monthly', 'pest_general_quarterly')).toBe(true);
    expect(sameUpgradeableProgram('lawn_care_monthly', 'lawn_care_6week')).toBe(true);

    // Distinct programs MUST NEVER match
    expect(sameUpgradeableProgram('one_time_pest_control', 'lawn_care_6week')).toBe(false);
    expect(sameUpgradeableProgram('one_time_pest_control', 'termite_bait')).toBe(false);
    expect(sameUpgradeableProgram('one_time_pest_control', 'mosquito_monthly')).toBe(false);
    expect(sameUpgradeableProgram('one_time_pest_control', 'rodent_bait_quarterly')).toBe(false);
    expect(sameUpgradeableProgram('one_time_pest_control', 'tree_shrub_program')).toBe(false);
    expect(sameUpgradeableProgram('one_time_pest_control', 'palm_injection_semiannual')).toBe(false);
    expect(sameUpgradeableProgram('termite_bait', 'pest_general_quarterly')).toBe(false);
    expect(sameUpgradeableProgram('mosquito_one_time', 'pest_general_quarterly')).toBe(false);
    expect(sameUpgradeableProgram('rodent_general_one_time', 'pest_general_quarterly')).toBe(false);
    expect(sameUpgradeableProgram('rodent_exclusion', 'rodent_bait_quarterly')).toBe(false);
    expect(sameUpgradeableProgram('rodent_trapping', 'rodent_bait_quarterly')).toBe(false);
    expect(upgradeableProgramFamilyForCatalogKey('palm_injection')).toBeNull();
    expect(upgradeableProgramFamilyForCatalogKey('termite_bait')).toBeNull();
  });

  test('promotedUnitDuplicatesReservedOnDate blocks same-day same-program duplicates but allows distinct companions and one-time+recurring palm disambiguation', () => {
    const idMap = new Map([
      ['svc-ot-pest', 'one_time_pest_control'],
      ['svc-termite-bait', 'termite_bait'],
      ['svc-palm-ot', 'palm_injection'],
    ]);
    const pestReserved = [{ id: 'v1', scheduled_date: '2026-12-21', service_id: 'svc-ot-pest', service_type: 'One-Time Pest Control Service' }];
    // Same-day same-program pest duplicate -> BLOCKED
    expect(promotedUnitDuplicatesReservedOnDate({
      unit: { service: { name: 'Pest Control' }, catalogServiceKey: 'pest_general_quarterly' },
      unitDate: '2026-12-21',
      reservedRows: pestReserved,
      reservedServiceKeyById: idMap,
      separateReservedPrograms: true,
    })).toBe(true);
    // Same-day companion lawn program -> ALLOWED
    expect(promotedUnitDuplicatesReservedOnDate({
      unit: { service: { name: 'Lawn Care' }, catalogServiceKey: 'lawn_care_6week' },
      unitDate: '2026-12-21',
      reservedRows: pestReserved,
      reservedServiceKeyById: idMap,
      separateReservedPrograms: true,
    })).toBe(false);
    // Termite bait reserved with stale pest label -> pest promotion STILL ALLOWED
    const staleBaitReserved = [{ id: 'v2', scheduled_date: '2026-12-21', service_id: 'svc-termite-bait', service_type: 'Pest Control' }];
    expect(promotedUnitDuplicatesReservedOnDate({
      unit: { service: { name: 'Pest Control' }, catalogServiceKey: 'pest_general_quarterly' },
      unitDate: '2026-12-21',
      reservedRows: staleBaitReserved,
      reservedServiceKeyById: idMap,
      separateReservedPrograms: true,
    })).toBe(false);
    // Explicitly-sold one-time palm + recurring palm disambiguation preserved
    const oneTimePalmReserved = [{ id: 'v3', scheduled_date: '2026-12-21', service_id: 'svc-palm-ot', service_type: 'Palm Injection' }];
    expect(promotedUnitDuplicatesReservedOnDate({
      unit: { service: { name: 'Palm Injection' }, catalogServiceKey: 'palm_injection_semiannual' },
      unitDate: '2026-12-21',
      reservedRows: oneTimePalmReserved,
      reservedServiceKeyById: idMap,
      separateReservedPrograms: true,
      estimateHasOneTimePalmItem: true,
    })).toBe(false);
  });

  test('shouldRenameStandardOneTimeVisit renames standard system one-time labels only and preserves custom office labels', () => {
    // Standard system one-time labels -> rename
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'One-Time Pest Control Service' },
      { priorCatalogKey: 'one_time_pest_control', targetFamily: 'pest_control' },
    )).toBe(true);
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'One-Time Pest Control Service' },
      { priorCatalogKey: null, targetFamily: 'pest_control' },
    )).toBe(true);
    // Unlinked row already catalog-stamped by adoptedAppointmentCatalogStamp before convertEstimate
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'One-Time Pest Control Service' },
      { priorCatalogKey: 'pest_general_quarterly', targetFamily: 'pest_control' },
    )).toBe(true);
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'One-Time Lawn Care Service' },
      { priorCatalogKey: 'lawn_care_one_time', targetFamily: 'lawn_care' },
    )).toBe(true);
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'One-Time Mosquito Control Service' },
      { priorCatalogKey: 'mosquito_one_time', targetFamily: 'mosquito' },
    )).toBe(true);
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'Rodent Pest Control Service' },
      { priorCatalogKey: 'rodent_general_one_time', targetFamily: 'rodent_bait' },
    )).toBe(true);

    // Custom office-typed labels -> PRESERVED (even on one_time_pest_control!)
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'VIP Exterior Ant Barrier' },
      { priorCatalogKey: 'one_time_pest_control', targetFamily: 'pest_control' },
    )).toBe(false);
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'Special Ant Kitchen Spray' },
      { priorCatalogKey: 'one_time_pest_control', targetFamily: 'pest_control' },
    )).toBe(false);
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'Custom Roach Job' },
      { priorCatalogKey: null, targetFamily: 'pest_control' },
    )).toBe(false);

    // Cross-program & specialty protection
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'One-Time Mosquito Control Service' },
      { priorCatalogKey: 'mosquito_one_time', targetFamily: 'pest_control' },
    )).toBe(false);
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'One-Time Pest Control Service' },
      { priorCatalogKey: 'cockroach_control', targetFamily: 'pest_control' },
    )).toBe(false);

    // Waves Assessment -> untouched
    expect(shouldRenameStandardOneTimeVisit(
      { service_type: 'Waves Assessment' },
      { priorCatalogKey: 'lawn_inspection', targetFamily: 'lawn_care' },
    )).toBe(false);
    expect(appointmentMatchesEstimateFamily(
      { service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection' },
      new Set(['lawn_care', 'pest_control']),
    )).toBe(false);
  });

  test('isCrossProgramOneTimeRelinkMismatch blocks cross-program one-time relinks without breaking generic palm relinks', () => {
    expect(isCrossProgramOneTimeRelinkMismatch(
      { service_type: 'One-Time Mosquito Control Service' },
      { priorCatalogKey: 'mosquito_one_time', targetFamily: 'pest_control' },
    )).toBe(true);
    expect(isCrossProgramOneTimeRelinkMismatch(
      { service_type: 'One-Time Mosquito Control Service' },
      { priorCatalogKey: null, targetFamily: 'pest_control' },
    )).toBe(true);
    expect(isCrossProgramOneTimeRelinkMismatch(
      { service_type: 'One-Time Lawn Care Service' },
      { priorCatalogKey: 'lawn_care_one_time', targetFamily: 'pest_control' },
    )).toBe(true);
    expect(isCrossProgramOneTimeRelinkMismatch(
      { service_type: 'One-Time Pest Control Service' },
      { priorCatalogKey: 'one_time_pest_control', targetFamily: 'pest_control' },
    )).toBe(false);
    // Generic label on unlinked slot with palm line accepted still relinks (codex r18)
    expect(isCrossProgramOneTimeRelinkMismatch(
      { service_type: 'Pest Control' },
      { priorCatalogKey: null, targetFamily: 'palm_injection' },
    )).toBe(false);
  });
});

describe('convertEstimate end-to-end: on-site one-time visit adoption under separateFirstVisitServices', () => {
  const baseCustomer = () => ({
    id: 'cust-jordan',
    first_name: 'Jordan',
    last_name: 'Ellis',
    email: 'jordan.ellis@example.invalid',
    phone: '+19415550199',
    address_line1: '210 Pinecrest Way',
    city: 'Parrish',
    state: 'FL',
    zip: '34219',
    pipeline_stage: 'qualified',
    waveguard_tier: 'none',
    monthly_rate: 0,
    active: true,
  });

  const quarterlyPestEstimate = (id = 'est-q-pest-1') => ({
    id,
    customer_id: 'cust-jordan',
    status: 'accepted',
    category: 'RESIDENTIAL',
    service_interest: 'Quarterly Pest Control',
    address: '210 Pinecrest Way, Parrish, FL 34219',
    monthly_total: 35,
    annual_total: 420,
    estimate_data: {
      customerSelection: { frequency: 'quarterly', billingTerm: 'per_application' },
      result: {
        recurring: {
          services: [
            { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, mo: 35, perTreatment: 105 },
          ],
        },
      },
    },
  });

  test('adopting an on-site One-Time Pest Control Service under separateFirstVisitServices creates ZERO duplicate visit, renames Visit 1, seeds exact 4 visits, and keeps phone-booking notes off children', async () => {
    const db = makeStatefulConversionDb({
      estimate: quarterlyPestEstimate(),
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-adopted-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-q-pest-1',
          service_id: 'svc-ot-pest',
          service_key_snapshot: 'one_time_pest_control',
          service_type: 'One-Time Pest Control Service',
          scheduled_date: '2026-12-21',
          window_start: '10:00',
          window_end: '11:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 105,
          notes: 'Phone booking: ants near kitchen sink, customer asked for quarterly quote on site.',
        },
      ],
      reminders: [
        {
          id: 'rem-1',
          scheduled_service_id: 'visit-adopted-1',
          service_type: 'One-Time Pest Control Service',
        },
      ],
      addons: [
        { id: 'addon-1', scheduled_service_id: 'visit-adopted-1', service_key_snapshot: 'fire_ant', estimated_price: 75 },
      ],
    });

    await EstimateConverter.convertEstimate('est-q-pest-1', {
      database: db,
      billingTerm: 'per_application',
      separateFirstVisitServices: true,
      adoptedExistingAppointmentId: 'visit-adopted-1',
      skipSetupInvoice: true,
      autoSendInvoice: false,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
    });

    // Exact count = 4 visits (1 adopted Visit 1 + 3 quarterly children), ZERO duplicate on 2026-12-21
    expect(db.state.visits).toHaveLength(4);
    const sameDayVisits = db.state.visits.filter((v) => v.scheduled_date === '2026-12-21');
    expect(sameDayVisits).toHaveLength(1);

    const parent = db.state.visits.find((v) => v.id === 'visit-adopted-1');
    expect(parent).toMatchObject({
      service_id: 'svc-q-pest',
      service_key_snapshot: 'pest_general_quarterly',
      service_type: 'Quarterly Pest Control Service',
      is_recurring: true,
      recurring_pattern: 'quarterly',
      recurring_parent_id: null,
    });
    // Existing reminder for Visit 1 relabeled in step
    expect(db.state.reminders[0].service_type).toBe('Quarterly Pest Control Service');

    // Exact 3 children pointing to adopted Visit 1
    const children = db.state.visits.filter((v) => v.recurring_parent_id === 'visit-adopted-1');
    expect(children).toHaveLength(3);
    for (const child of children) {
      expect(child.service_id).toBe('svc-q-pest');
      expect(child.service_type).toBe('Quarterly Pest Control Service');
      expect(child.is_recurring).toBe(true);
      expect(child.recurring_pattern).toBe('quarterly');
      // Child seeding hygiene: phone-booking notes from Visit 1 must NOT leak onto future quarterly children
      expect(child.notes).not.toContain('Phone booking');
      expect(child.notes).toContain('Auto-scheduled follow-up from estimate #est-q-pest-1');
    }
    // Visit 1 keeps its own on-site notes; one-time add-on stays only on Visit 1
    expect(parent.notes).toContain('Phone booking');
    expect(db.state.addons).toHaveLength(1);
    expect(db.state.addons[0].scheduled_service_id).toBe('visit-adopted-1');
  });

  test('unlinked standard One-Time Pest Control Service already stamped with pest_general_quarterly by adoptedAppointmentCatalogStamp still renames Visit 1 cleanly', async () => {
    const db = makeStatefulConversionDb({
      estimate: quarterlyPestEstimate('est-q-pest-unlinked'),
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-unlinked-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-q-pest-unlinked',
          // Simulates adoptedAppointmentCatalogStamp already having stamped the recurring id/snapshot
          service_id: 'svc-q-pest',
          service_key_snapshot: 'pest_general_quarterly',
          service_type: 'One-Time Pest Control Service',
          scheduled_date: '2026-12-21',
          window_start: '09:00',
          window_end: '10:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 105,
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-q-pest-unlinked', {
      database: db,
      billingTerm: 'per_application',
      separateFirstVisitServices: true,
      adoptedExistingAppointmentId: 'visit-unlinked-1',
      skipSetupInvoice: true,
      autoSendInvoice: false,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
    });

    expect(db.state.visits).toHaveLength(4);
    const parent = db.state.visits.find((v) => v.id === 'visit-unlinked-1');
    expect(parent.service_type).toBe('Quarterly Pest Control Service');
    expect(parent.is_recurring).toBe(true);
    expect(db.state.visits.filter((v) => v.recurring_parent_id === 'visit-unlinked-1')).toHaveLength(3);
  });

  test('custom office label on an adopted one_time_pest_control visit is PRESERVED while catalog identity upgrades and 3 children seed', async () => {
    const db = makeStatefulConversionDb({
      estimate: quarterlyPestEstimate('est-q-pest-custom'),
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-custom-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-q-pest-custom',
          service_id: 'svc-ot-pest',
          service_key_snapshot: 'one_time_pest_control',
          service_type: 'VIP Exterior Ant Barrier',
          scheduled_date: '2026-12-21',
          window_start: '11:00',
          window_end: '12:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 105,
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-q-pest-custom', {
      database: db,
      billingTerm: 'per_application',
      separateFirstVisitServices: true,
      adoptedExistingAppointmentId: 'visit-custom-1',
      skipSetupInvoice: true,
      autoSendInvoice: false,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
    });

    expect(db.state.visits).toHaveLength(4);
    const parent = db.state.visits.find((v) => v.id === 'visit-custom-1');
    // Identity upgraded, recurring marked, custom office label preserved
    expect(parent.service_id).toBe('svc-q-pest');
    expect(parent.service_key_snapshot).toBe('pest_general_quarterly');
    expect(parent.service_type).toBe('VIP Exterior Ant Barrier');
    expect(parent.is_recurring).toBe(true);
    expect(db.state.visits.filter((v) => v.recurring_parent_id === 'visit-custom-1')).toHaveLength(3);
  });

  test('multi-service Pest + Lawn bundle adopting One-Time Pest Control converts Pest in place (no duplicate Pest) AND still promotes Lawn separately', async () => {
    const bundleEstimate = {
      id: 'est-bundle-pl',
      customer_id: 'cust-jordan',
      status: 'accepted',
      category: 'RESIDENTIAL',
      service_interest: 'Pest Control + Lawn Care',
      address: '210 Pinecrest Way, Parrish, FL 34219',
      monthly_total: 95,
      annual_total: 1140,
      estimate_data: {
        customerSelection: { frequency: 'quarterly', billingTerm: 'per_application' },
        result: {
          recurring: {
            services: [
              { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, mo: 35, perTreatment: 105 },
              { service: 'lawn_care', name: 'Lawn Care', frequency: 'bimonthly', visitsPerYear: 6, annual: 720, mo: 60, perTreatment: 120 },
            ],
          },
        },
      },
    };
    const db = makeStatefulConversionDb({
      estimate: bundleEstimate,
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-bundle-pest-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-bundle-pl',
          service_id: 'svc-ot-pest',
          service_key_snapshot: 'one_time_pest_control',
          service_type: 'One-Time Pest Control Service',
          scheduled_date: '2026-12-21',
          window_start: '10:00',
          window_end: '11:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 105,
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-bundle-pl', {
      database: db,
      billingTerm: 'per_application',
      separateFirstVisitServices: true,
      singleFirstVisitBilling: true,
      firstApplicationRowAmounts: [
        { service: 'pest_control', name: 'Quarterly Pest Control', amount: 105 },
        { service: 'lawn_care', name: 'Lawn Care', amount: 120 },
      ],
      adoptedExistingAppointmentId: 'visit-bundle-pest-1',
      skipSetupInvoice: true,
      autoSendInvoice: false,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
    });

    // Pest: 1 adopted parent (no duplicate!) + 3 children = 4 visits
    const pestVisits = db.state.visits.filter((v) => v.service_id === 'svc-q-pest');
    expect(pestVisits).toHaveLength(4);
    expect(pestVisits.filter((v) => v.scheduled_date === '2026-12-21')).toHaveLength(1);
    const pestParent = db.state.visits.find((v) => v.id === 'visit-bundle-pest-1');
    expect(pestParent.service_type).toBe('Quarterly Pest Control Service');

    // Lawn: promoted separately as 1 parent + 5 bi-monthly children = 6 visits
    const lawnVisits = db.state.visits.filter((v) => v.service_id === 'svc-bm-lawn');
    expect(lawnVisits).toHaveLength(6);
    const lawnParent = lawnVisits.find((v) => v.recurring_parent_id == null);
    expect(lawnParent).toBeTruthy();
    expect(lawnParent.window_start).toBeUndefined();
    expect(lawnParent.technician_id).toBeUndefined();
    expect(lawnParent.estimated_price).toBe(120);
  });

  test('cross-program guard: a one-time mosquito visit is NEVER relinked or renamed to pest on a pest-only estimate', async () => {
    const db = makeStatefulConversionDb({
      estimate: quarterlyPestEstimate('est-cross-guard'),
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-mosq-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-cross-guard',
          service_id: 'svc-ot-mosq',
          service_key_snapshot: 'mosquito_one_time',
          service_type: 'One-Time Mosquito Control Service',
          scheduled_date: '2026-12-21',
          window_start: '10:00',
          window_end: '11:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 199,
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-cross-guard', {
      database: db,
      billingTerm: 'per_application',
      separateFirstVisitServices: true,
      adoptedExistingAppointmentId: 'visit-mosq-1',
      skipSetupInvoice: true,
      autoSendInvoice: false,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
    });

    const mosqRow = db.state.visits.find((v) => v.id === 'visit-mosq-1');
    expect(mosqRow.service_id).toBe('svc-ot-mosq');
    expect(mosqRow.service_key_snapshot).toBe('mosquito_one_time');
    expect(mosqRow.service_type).toBe('One-Time Mosquito Control Service');
    expect(mosqRow.is_recurring).toBe(false);
    expect(db.state.visits.filter((v) => v.recurring_parent_id === 'visit-mosq-1')).toHaveLength(0);
  });

  test('existing active customer with a disjoint billed Lawn plan: adopting a one-time Pest visit does NOT self-match otherPlanRowsQuery', async () => {
    const existingCustomer = {
      ...baseCustomer(),
      pipeline_stage: 'active_customer',
      waveguard_tier: 'Bronze',
      monthly_rate: 60,
    };
    const db = makeStatefulConversionDb({
      estimate: quarterlyPestEstimate('est-addon-selfmatch'),
      customer: existingCustomer,
      visits: [
        {
          id: 'visit-existing-lawn',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-prior-lawn',
          service_id: 'svc-bm-lawn',
          service_key_snapshot: 'lawn_care_recurring',
          service_type: 'Bi-Monthly Lawn Care Service',
          scheduled_date: '2027-01-15',
          window_start: '09:00',
          window_end: '10:00',
          status: 'pending',
          is_recurring: true,
          recurring_parent_id: null,
          reservation_expires_at: null,
        },
        {
          id: 'visit-adopted-pest-addon',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-addon-selfmatch',
          service_id: 'svc-ot-pest',
          service_key_snapshot: 'one_time_pest_control',
          service_type: 'One-Time Pest Control Service',
          scheduled_date: '2026-12-21',
          window_start: '10:00',
          window_end: '11:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 105,
        },
      ],
    });

    const result = await EstimateConverter.convertEstimate('est-addon-selfmatch', {
      database: db,
      billingTerm: 'per_application',
      separateFirstVisitServices: true,
      adoptedExistingAppointmentId: 'visit-adopted-pest-addon',
      skipSetupInvoice: true,
      autoSendInvoice: false,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
    });

    // When otherPlanRowsQuery ran during classifyAddOnAcceptContext, the adopted one-time visit
    // was STILL is_recurring=false so it never self-matched as an existing pest plan.
    for (const snapshot of db.state.otherPlanQueryRowsObserved) {
      expect(snapshot.map((r) => r.id)).not.toContain('visit-adopted-pest-addon');
    }
    // Exact 4 pest visits (adopted Visit 1 + 3 children), plus the 1 pre-existing lawn visit = 5 total
    const pestVisits = db.state.visits.filter((v) => v.service_id === 'svc-q-pest');
    expect(pestVisits).toHaveLength(4);
    expect(pestVisits.filter((v) => v.recurring_parent_id === 'visit-adopted-pest-addon')).toHaveLength(3);
    // Disjoint add-on rate summed ($60 existing Lawn + $35 new Pest = $95/mo), proving no self-match
    expect(result.monthlyRate).toBe(95);
  });

  test('annual prepay adopting an on-site One-Time Pest Control Service links exact 4 visits (zero 5th duplicate) and runs recordMintVisitPrices over those 4 visits', async () => {
    const AnnualPrepayRenewals = require('../services/annual-prepay-renewals');
    AnnualPrepayRenewals.createTermForAnnualPrepay.mockClear();
    AnnualPrepayRenewals.recordMintVisitPrices.mockClear();

    const prepayEst = {
      ...quarterlyPestEstimate('est-prepay-adopt'),
      estimate_data: {
        customerSelection: { frequency: 'quarterly', billingTerm: 'prepay_annual' },
        result: {
          recurring: {
            services: [
              { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, mo: 35, perTreatment: 105 },
            ],
          },
        },
      },
    };
    const db = makeStatefulConversionDb({
      estimate: prepayEst,
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-prepay-adopted-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-prepay-adopt',
          service_id: 'svc-ot-pest',
          service_key_snapshot: 'one_time_pest_control',
          service_type: 'One-Time Pest Control Service',
          scheduled_date: '2026-12-21',
          window_start: '10:00',
          window_end: '11:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: null,
          payment_method_preference: 'prepay_annual',
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-prepay-adopt', {
      database: db,
      billingTerm: 'prepay_annual',
      separateFirstVisitServices: true,
      skipAutoSchedule: true,
      prepayInvoiceAmount: 420,
      firstApplicationAmount: 105,
      allowFirstApplicationFallback: false,
      autoSendInvoice: false,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
      adoptedExistingAppointmentId: 'visit-prepay-adopted-1',
    });

    // Exact 4 visits (no 5th duplicate!)
    expect(db.state.visits).toHaveLength(4);
    expect(db.state.visits.filter((v) => v.scheduled_date === '2026-12-21')).toHaveLength(1);
    const parent = db.state.visits.find((v) => v.id === 'visit-prepay-adopted-1');
    expect(parent).toMatchObject({
      service_id: 'svc-q-pest',
      service_key_snapshot: 'pest_general_quarterly',
      service_type: 'Quarterly Pest Control Service',
      is_recurring: true,
      recurring_pattern: 'quarterly',
    });
    expect(db.state.visits.filter((v) => v.recurring_parent_id === 'visit-prepay-adopted-1')).toHaveLength(3);
    expect(AnnualPrepayRenewals.createTermForAnnualPrepay).toHaveBeenCalledTimes(1);
    expect(AnnualPrepayRenewals.recordMintVisitPrices).toHaveBeenCalledTimes(1);
    const recorded = await AnnualPrepayRenewals.recordMintVisitPrices.mock.results[0].value;
    expect(recorded.visitIds).toHaveLength(4);
    expect(recorded.visitIds).toContain('visit-prepay-adopted-1');
  });

  test('Tree & Shrub stale-cadence adoption (tree_shrub_quarterly on 6-visit bi-monthly plan) relinks parent to tree_shrub_bimonthly with zero duplicate and bi-monthly follow-ups', async () => {
    const tsEstimate = {
      id: 'est-ts-bm-upgrade',
      customer_id: 'cust-jordan',
      property_id: 'prop-jordan',
      address: '410 Pinecrest Ln, Bradenton, FL 34211',
      status: 'accepted',
      accepted_service_mode: 'recurring',
      accepted_frequency_key: 'bimonthly',
      annual_total: 480,
      monthly_total: 40,
      estimate_data: {
        customerSelection: { frequency: 'bimonthly' },
        result: {
          recurring: {
            services: [
              {
                service: 'tree_shrub_program',
                name: 'Tree & Shrub Care',
                frequency: 'bimonthly',
                visitsPerYear: 6,
                annual: 480,
                mo: 40,
                perTreatment: 80,
              },
            ],
          },
        },
      },
    };
    const db = makeStatefulConversionDb({
      estimate: tsEstimate,
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-ts-adopted-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-ts-bm-upgrade',
          service_id: 'svc-q-ts',
          service_key_snapshot: 'tree_shrub_quarterly',
          service_type: 'Quarterly Tree & Shrub Care Service',
          scheduled_date: '2026-12-22',
          window_start: '11:00',
          window_end: '12:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 80,
          payment_method_preference: 'pay_at_visit',
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-ts-bm-upgrade', {
      database: db,
      billingTerm: 'standard',
      separateFirstVisitServices: true,
      skipAutoSchedule: true,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
      adoptedExistingAppointmentId: 'visit-ts-adopted-1',
    });

    // Exact 6 visits (1 adopted parent + 5 bi-monthly children), no same-day duplicate
    expect(db.state.visits).toHaveLength(6);
    expect(db.state.visits.filter((v) => v.scheduled_date === '2026-12-22')).toHaveLength(1);
    const parent = db.state.visits.find((v) => v.id === 'visit-ts-adopted-1');
    expect(parent).toMatchObject({
      service_id: 'svc-bm-ts',
      service_key_snapshot: 'tree_shrub_program',
      is_recurring: true,
      recurring_pattern: 'bimonthly',
    });
    const children = db.state.visits.filter((v) => v.recurring_parent_id === 'visit-ts-adopted-1');
    expect(children).toHaveLength(5);
    for (const child of children) {
      expect(child.service_id).toBe('svc-bm-ts');
      expect(child.recurring_pattern).toBe('bimonthly');
    }
  });

  test('multi-reserved Pest + Lawn accept upgrades and seeds BOTH reserved visits (4 Pest + 6 Lawn = 10 total, zero duplicates)', async () => {
    const bundleEst = {
      id: 'est-multi-reserved-pl',
      customer_id: 'cust-jordan',
      property_id: 'prop-jordan',
      address: '410 Pinecrest Ln, Bradenton, FL 34211',
      status: 'accepted',
      accepted_service_mode: 'recurring',
      accepted_frequency_key: 'quarterly',
      annual_total: 1140,
      monthly_total: 95,
      estimate_data: {
        customerSelection: { frequency: 'quarterly' },
        result: {
          recurring: {
            services: [
              { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, mo: 35, perTreatment: 105 },
              { service: 'lawn_care', name: 'Lawn Care', frequency: 'bimonthly', visitsPerYear: 6, annual: 720, mo: 60, perTreatment: 120 },
            ],
          },
        },
      },
    };
    const db = makeStatefulConversionDb({
      estimate: bundleEst,
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-multi-pest-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-multi-reserved-pl',
          service_id: 'svc-ot-pest',
          service_key_snapshot: 'one_time_pest_control',
          service_type: 'One-Time Pest Control Service',
          scheduled_date: '2026-12-21',
          window_start: '09:00',
          window_end: '10:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 105,
          payment_method_preference: 'pay_at_visit',
        },
        {
          id: 'visit-multi-lawn-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-multi-reserved-pl',
          service_id: 'svc-ot-lawn',
          service_key_snapshot: 'lawn_care_one_time',
          service_type: 'One-Time Lawn Care Service',
          scheduled_date: '2026-12-22',
          window_start: '13:00',
          window_end: '14:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 120,
          payment_method_preference: 'pay_at_visit',
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-multi-reserved-pl', {
      database: db,
      billingTerm: 'standard',
      separateFirstVisitServices: true,
      skipAutoSchedule: true,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
      adoptedExistingAppointmentId: 'visit-multi-pest-1',
    });

    expect(db.state.visits).toHaveLength(10);
    const pestParent = db.state.visits.find((v) => v.id === 'visit-multi-pest-1');
    const lawnParent = db.state.visits.find((v) => v.id === 'visit-multi-lawn-1');
    expect(pestParent).toMatchObject({
      service_id: 'svc-q-pest',
      service_key_snapshot: 'pest_general_quarterly',
      service_type: 'Quarterly Pest Control Service',
      is_recurring: true,
      recurring_pattern: 'quarterly',
    });
    expect(lawnParent).toMatchObject({
      service_id: 'svc-bm-lawn',
      service_key_snapshot: 'lawn_care_recurring',
      service_type: 'Bi-Monthly Lawn Care Service',
      is_recurring: true,
      recurring_pattern: 'bimonthly',
    });
    expect(db.state.visits.filter((v) => v.recurring_parent_id === 'visit-multi-pest-1')).toHaveLength(3);
    expect(db.state.visits.filter((v) => v.recurring_parent_id === 'visit-multi-lawn-1')).toHaveLength(5);
  });

  test('adopted mosquito_one_time visit with stale "Pest Control" label on Pest + Mosquito bundle does not collide with promoted Pest series and seeds all 11 mosquito follow-ups', async () => {
    const pmEst = {
      id: 'est-stale-label-mosq-pest',
      customer_id: 'cust-jordan',
      property_id: 'prop-jordan',
      address: '410 Pinecrest Ln, Bradenton, FL 34211',
      status: 'accepted',
      accepted_service_mode: 'recurring',
      accepted_frequency_key: 'quarterly',
      annual_total: 1020,
      monthly_total: 85,
      estimate_data: {
        customerSelection: { frequency: 'quarterly' },
        result: {
          recurring: {
            services: [
              { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, mo: 35, perTreatment: 105 },
              { service: 'mosquito', name: 'Mosquito Control', frequency: 'monthly', visitsPerYear: 12, annual: 600, mo: 50, perTreatment: 50 },
            ],
          },
        },
      },
    };
    const db = makeStatefulConversionDb({
      estimate: pmEst,
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-mosq-stale-label',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-stale-label-mosq-pest',
          service_id: 'svc-ot-mosq',
          service_key_snapshot: 'mosquito_one_time',
          service_type: 'Pest Control',
          scheduled_date: '2026-12-21',
          window_start: '10:00',
          window_end: '11:00',
          status: 'on_site',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 50,
          payment_method_preference: 'pay_at_visit',
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-stale-label-mosq-pest', {
      database: db,
      billingTerm: 'standard',
      separateFirstVisitServices: true,
      skipAutoSchedule: true,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
      adoptedExistingAppointmentId: 'visit-mosq-stale-label',
    });

    const mosqParent = db.state.visits.find((v) => v.id === 'visit-mosq-stale-label');
    expect(mosqParent).toMatchObject({
      service_id: 'svc-m-mosq',
      service_key_snapshot: 'mosquito_monthly',
      // Preserved custom/stale office label stays intact while catalog identity upgrades
      service_type: 'Pest Control',
      is_recurring: true,
      recurring_pattern: 'monthly',
    });
    const mosqChildren = db.state.visits.filter((v) => v.recurring_parent_id === 'visit-mosq-stale-label');
    expect(mosqChildren).toHaveLength(11);
    const pestVisits = db.state.visits.filter((v) => v.service_id === 'svc-q-pest');
    expect(pestVisits).toHaveLength(4);
    expect(db.state.visits).toHaveLength(16);
  });

  test('off-season secondary mosquito reservation (Dec) on a 9-visit seasonal mosquito plan throws SEASONAL_RESERVATION_OFF_SEASON without relinking or seeding', async () => {
    const seasonalEst = {
      id: 'est-offseason-secondary-mosq',
      customer_id: 'cust-jordan',
      property_id: 'prop-jordan',
      address: '410 Pinecrest Ln, Bradenton, FL 34211',
      status: 'accepted',
      accepted_service_mode: 'recurring',
      accepted_frequency_key: 'quarterly',
      annual_total: 870,
      monthly_total: 72.5,
      estimate_data: {
        customerSelection: { frequency: 'quarterly' },
        result: {
          recurring: {
            services: [
              { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, mo: 35, perTreatment: 105 },
              { service: 'mosquito', name: 'Seasonal Mosquito Control', frequency: 'seasonal', visitsPerYear: 9, annual: 450, mo: 37.5, perTreatment: 50 },
            ],
          },
        },
      },
    };
    const db = makeStatefulConversionDb({
      estimate: seasonalEst,
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-offseason-pest-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-offseason-secondary-mosq',
          service_id: 'svc-ot-pest',
          service_key_snapshot: 'one_time_pest_control',
          service_type: 'One-Time Pest Control Service',
          scheduled_date: '2026-12-21',
          window_start: '09:00',
          window_end: '10:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 105,
          payment_method_preference: 'pay_at_visit',
        },
        {
          id: 'visit-offseason-mosq-2',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-offseason-secondary-mosq',
          service_id: 'svc-ot-mosq',
          service_key_snapshot: 'mosquito_one_time',
          service_type: 'One-Time Mosquito Control Service',
          scheduled_date: '2026-12-22',
          window_start: '13:00',
          window_end: '14:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 50,
          payment_method_preference: 'pay_at_visit',
        },
      ],
    });

    await expect(EstimateConverter.convertEstimate('est-offseason-secondary-mosq', {
      database: db,
      billingTerm: 'standard',
      separateFirstVisitServices: true,
      skipAutoSchedule: true,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
      adoptedExistingAppointmentId: 'visit-offseason-pest-1',
    })).rejects.toMatchObject({
      code: 'SEASONAL_RESERVATION_OFF_SEASON',
      status: 409,
    });

    // Secondary winter mosquito row was neither relinked nor seeded
    const mosqRow = db.state.visits.find((v) => v.id === 'visit-offseason-mosq-2');
    expect(mosqRow.service_id).toBe('svc-ot-mosq');
    expect(mosqRow.is_recurring).toBe(false);
    expect(db.state.visits.filter((v) => v.recurring_parent_id === 'visit-offseason-mosq-2')).toHaveLength(0);
  });

  test('secondary retired combined pest_termite_bait_quarterly row preserves combined identity and companion coverage on parent and seeded follow-ups', async () => {
    const comboEst = {
      id: 'est-secondary-retired-combo',
      customer_id: 'cust-jordan',
      property_id: 'prop-jordan',
      address: '410 Pinecrest Ln, Bradenton, FL 34211',
      status: 'accepted',
      accepted_service_mode: 'recurring',
      accepted_frequency_key: 'quarterly',
      annual_total: 1320,
      monthly_total: 110,
      estimate_data: {
        customerSelection: { frequency: 'quarterly' },
        result: {
          recurring: {
            services: [
              { service: 'lawn_care', name: 'Lawn Care', frequency: 'bimonthly', visitsPerYear: 6, annual: 540, mo: 45, perTreatment: 90 },
              { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, mo: 35, perTreatment: 105 },
              { service: 'termite_bait', name: 'Termite Bait Station System', frequency: 'quarterly', visitsPerYear: 4, annual: 360, mo: 30, perTreatment: 90 },
            ],
          },
        },
      },
    };
    const db = makeStatefulConversionDb({
      estimate: comboEst,
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-combo-lawn-1',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-secondary-retired-combo',
          service_id: 'svc-bm-lawn',
          service_key_snapshot: 'lawn_care_recurring',
          service_type: 'Bi-Monthly Lawn Care Service',
          scheduled_date: '2026-12-21',
          window_start: '09:00',
          window_end: '10:00',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 90,
          payment_method_preference: 'pay_at_visit',
        },
        {
          id: 'visit-combo-ptbq-2',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-secondary-retired-combo',
          service_id: 'svc-ptbq',
          service_key_snapshot: 'pest_termite_bait_quarterly',
          service_type: 'Quarterly Pest + Termite Bait Station Service',
          scheduled_date: '2026-12-21',
          window_start: '13:00',
          window_end: '14:15',
          status: 'confirmed',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 195,
          payment_method_preference: 'pay_at_visit',
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-secondary-retired-combo', {
      database: db,
      billingTerm: 'standard',
      separateFirstVisitServices: true,
      skipAutoSchedule: true,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
      adoptedExistingAppointmentId: 'visit-combo-lawn-1',
    });

    const lawnParent = db.state.visits.find((v) => v.id === 'visit-combo-lawn-1');
    expect(lawnParent).toMatchObject({
      service_id: 'svc-bm-lawn',
      service_key_snapshot: 'lawn_care_recurring',
      is_recurring: true,
    });
    const ptbqParent = db.state.visits.find((v) => v.id === 'visit-combo-ptbq-2');
    expect(ptbqParent).toMatchObject({
      service_id: 'svc-ptbq',
      service_key_snapshot: 'pest_termite_bait_quarterly',
      service_type: 'Quarterly Pest + Termite Bait Station Service',
      is_recurring: true,
      recurring_pattern: 'quarterly',
    });
    const ptbqChildren = db.state.visits.filter((v) => v.recurring_parent_id === 'visit-combo-ptbq-2');
    expect(ptbqChildren).toHaveLength(3);
    for (const child of ptbqChildren) {
      expect(child.service_id).toBe('svc-ptbq');
      expect(child.service_key_snapshot).toBe('pest_termite_bait_quarterly');
    }
    // No standalone pest or termite series minted alongside the combined visit
    expect(db.state.visits.filter((v) => v.service_id === 'svc-q-pest')).toHaveLength(0);
    expect(db.state.visits.filter((v) => v.service_id === 'svc-termite-bait')).toHaveLength(0);
    expect(db.state.visits).toHaveLength(10);
  });

  test('combined-first-application billing splits adopted mosquito_one_time with stale "Pest Control" label using resolved mosquito identity ($50 mosquito / $105 pest)', async () => {
    const pmEst = {
      id: 'est-split-stale-mosq',
      customer_id: 'cust-jordan',
      property_id: 'prop-jordan',
      address: '410 Pinecrest Ln, Bradenton, FL 34211',
      status: 'accepted',
      accepted_service_mode: 'recurring',
      accepted_frequency_key: 'quarterly',
      annual_total: 1020,
      monthly_total: 85,
      estimate_data: {
        customerSelection: { frequency: 'quarterly' },
        result: {
          recurring: {
            services: [
              { service: 'pest_control', name: 'Quarterly Pest Control', frequency: 'quarterly', visitsPerYear: 4, annual: 420, mo: 35, perTreatment: 105 },
              { service: 'mosquito', name: 'Mosquito Control', frequency: 'monthly', visitsPerYear: 12, annual: 600, mo: 50, perTreatment: 50 },
            ],
          },
        },
      },
    };
    const db = makeStatefulConversionDb({
      estimate: pmEst,
      customer: baseCustomer(),
      visits: [
        {
          id: 'visit-split-stale-mosq',
          customer_id: 'cust-jordan',
          technician_id: 'tech-1',
          source_estimate_id: 'est-split-stale-mosq',
          service_id: 'svc-ot-mosq',
          service_key_snapshot: 'mosquito_one_time',
          service_type: 'Pest Control',
          scheduled_date: '2026-12-21',
          window_start: '10:00',
          window_end: '11:00',
          status: 'on_site',
          is_recurring: false,
          recurring_parent_id: null,
          reservation_expires_at: null,
          estimated_price: 155,
          payment_method_preference: 'pay_at_visit',
        },
      ],
    });

    await EstimateConverter.convertEstimate('est-split-stale-mosq', {
      database: db,
      billingTerm: 'standard',
      separateFirstVisitServices: true,
      firstApplicationRowAmounts: [
        { service: 'pest_control', name: 'Quarterly Pest Control', amount: 105 },
        { service: 'mosquito', name: 'Mosquito Control', amount: 50 },
      ],
      skipAutoSchedule: true,
      skipMembershipEmail: true,
      deferFollowUpReminderRegistration: true,
      deferCommercialScheduleNotification: true,
      adoptedExistingAppointmentId: 'visit-split-stale-mosq',
    });

    const mosqChildren = db.state.visits.filter((v) => v.recurring_parent_id === 'visit-split-stale-mosq');
    expect(mosqChildren).toHaveLength(11);
    for (const child of mosqChildren) {
      expect(Number(child.estimated_price)).toBe(50);
    }
    const pestParent = db.state.visits.find((v) => v.service_id === 'svc-q-pest' && !v.recurring_parent_id);
    expect(pestParent).toBeTruthy();
    const pestChildren = db.state.visits.filter((v) => v.recurring_parent_id === pestParent.id);
    expect(pestChildren).toHaveLength(3);
    for (const child of pestChildren) {
      expect(Number(child.estimated_price)).toBe(105);
    }
  });
});
