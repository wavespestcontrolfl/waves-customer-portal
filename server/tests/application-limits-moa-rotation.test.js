'use strict';

/**
 * Pack 4 — Chemical MOA rotation safety tests.
 *
 * Covers:
 * 1. Unfiltered "Rotate to: ..." catalog suggestions removed (no trunk-injection / wrong-site recommendations).
 * 2. Chronological property + category MOA history up to proposedDate so intervening rotations reset streaks.
 * 3. Multi-group MOA strings (e.g. "Group 28 + 4A") overlap single-group limits (e.g. "Group 4A").
 * 4. Approaching (`severity: 'info'`) warnings do NOT emit persistent `moa_violation` dispatch alerts.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const applicationLimits = require('../services/application-limits');
const { parseMoaGroups, moaGroupsOverlap, evaluateMoaRotation } = applicationLimits;

function chain({ rows = [], first: firstVal } = {}) {
  const calls = [];
  const q = { calls };
  for (const m of ['where', 'whereIn', 'whereRaw', 'whereNull', 'whereNotNull', 'orWhereNotNull', 'whereNot', 'orWhereNull', 'orWhereNotIn',
    'andWhere', 'orWhere', 'orWhereRaw', 'select', 'orderBy', 'limit', 'leftJoin', 'join', 'from', 'count', 'whereNotExists']) {
    q[m] = jest.fn((...args) => {
      calls.push([m, ...args]);
      if (typeof args[0] === 'function') args[0].call(q);
      return q;
    });
  }
  q.first = jest.fn(async () => firstVal);
  q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return q;
}

describe('Pack 4 — parseMoaGroups & moaGroupsOverlap', () => {
  test('splits multi-group MOA strings, normalizes IRAC 3 -> 3A, and rejects unrecognized prose like N/A', () => {
    expect(parseMoaGroups('Group 28 + 4A')).toEqual(['28', '4A']);
    expect(parseMoaGroups('Group 28 + Group 4A')).toEqual(['28', '4A']);
    expect(parseMoaGroups('IRAC Group 4A (Neonicotinoids)')).toEqual(['4A']);
    expect(parseMoaGroups('FRAC 11 / 3')).toEqual(['11', '3']);
    expect(parseMoaGroups('Group 3', { family: 'irac' })).toEqual(['3A']);
    expect(parseMoaGroups('N/A')).toEqual([]);
    expect(parseMoaGroups('Unknown')).toEqual([]);
    expect(moaGroupsOverlap('Group 28 + 4A', 'Group 4A')).toBe(true);
    expect(moaGroupsOverlap('Group 28 + 4A', 'Group 28')).toBe(true);
    expect(moaGroupsOverlap('Group 28 + 4A', 'Group 3A')).toBe(false);
  });
});

describe('Pack 4 — evaluateMoaRotation', () => {
  const limit = { match_type: 'moa_group', match_value: 'Group 4A', limit_type: 'moa_rotation_max' };
  const product = { name: 'Acelepryn Xtra', moa_group: 'Group 28 + 4A', category: 'insecticide' };

  test('intervening rotation (4A -> 3A -> 4A) breaks consecutive streak to 1', () => {
    const history = [
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-10-01' },
      { moa_group: 'Group 3A', category: 'insecticide', application_date: '2026-08-01' },
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-06-01' },
    ];
    const res = evaluateMoaRotation(limit, 2, history, product);
    expect(res.violated).toBeFalsy();
    expect(res.approaching).toBe(true);
    expect(res.current).toBe(1);
  });

  test('same-visit tank mix groups deterministically regardless of row order', () => {
    const historyA = [
      { id: 'u2', service_record_id: 'sr-1', moa_group: 'Group 3A', application_date: '2026-10-01' },
      { id: 'u1', service_record_id: 'sr-1', moa_group: 'Group 4A', application_date: '2026-10-01' },
      { id: 'u0', service_record_id: 'sr-0', moa_group: 'Group 4A', application_date: '2026-08-01' },
    ];
    const historyB = [historyA[1], historyA[0], historyA[2]];
    expect(evaluateMoaRotation(limit, 2, historyA, product).violated).toBe(true);
    expect(evaluateMoaRotation(limit, 2, historyB, product).violated).toBe(true);
  });

  test('two consecutive overlapping applications trigger violation without unfiltered Rotate to suggestions', () => {
    const history = [
      { moa_group: 'Group 28 + 4A', application_date: '2026-10-01' },
      { moa_group: 'Group 4A', application_date: '2026-08-01' },
    ];
    const res = evaluateMoaRotation(limit, 2, history, product);
    expect(res).toEqual({
      violated: true,
      message: 'MOA rotation due: 2 consecutive Group 4A.',
      moaGroup: 'Group 4A',
      current: 2,
      max: 2,
    });
    expect(res.message).not.toMatch(/Rotate to:/i);
  });

  test('mixed-group limit tracks each group token independently (alternating 11 then 3 is NOT 2 consecutive)', () => {
    const mixedLimit = { match_type: 'moa_group', match_value: 'Group 11 + 3', limit_type: 'moa_rotation_max' };
    const headway = { name: 'Headway G', frac_group: '11 + 3', category: 'fungicide' };
    const alternating = [
      { frac_group: '3', application_date: '2026-10-01', property_id: 'prop-A', visit_service_line: 'lawn' },
      { frac_group: '11', application_date: '2026-08-01', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const res = evaluateMoaRotation(mixedLimit, 2, alternating, headway, { propertyId: 'prop-A' });
    expect(res.violated).toBeFalsy();
    expect(res.approaching).toBe(true);
    expect(res.current).toBe(1);
    expect(res.message).toContain('Group 3');

    const repeated11 = [
      { frac_group: '11', application_date: '2026-10-01', property_id: 'prop-A', visit_service_line: 'lawn' },
      { frac_group: '11 + 3', application_date: '2026-08-01', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const vio = evaluateMoaRotation(mixedLimit, 2, repeated11, headway, { propertyId: 'prop-A' });
    expect(vio.violated).toBe(true);
    expect(vio.current).toBe(2);
    expect(vio.message).toContain('Group 11');
  });

  test('when propertyId is set, unplaced, non-lawn, or missing-service-line intervening rows do NOT reset a lawn property streak', () => {
    const history = [
      { moa_group: 'Group 4A', application_date: '2026-10-15', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 3A', application_date: '2026-10-05', property_id: 'prop-A', visit_service_line: null },
      { moa_group: 'Group 3A', application_date: '2026-10-01', property_id: null, visit_service_line: 'lawn' },
      { moa_group: 'Group 3A', application_date: '2026-09-15', property_id: 'prop-A', visit_service_line: 'tree_shrub' },
      { moa_group: 'Group 4A', application_date: '2026-08-01', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const res = evaluateMoaRotation(limit, 2, history, product, { propertyId: 'prop-A' });
    expect(res.violated).toBe(true);
    expect(res.current).toBe(2);
  });

  test('same-day legacy rows on different properties do NOT merge tokens across properties', () => {
    const history = [
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-10-10', property_id: 'prop-B', visit_service_line: 'lawn' },
      { moa_group: 'Group 3A', category: 'insecticide', application_date: '2026-10-10', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-09-01', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const res = evaluateMoaRotation(limit, 2, history, product);
    expect(res.violated).toBeFalsy();
    expect(res.current).toBe(1);
  });

  test('without explicit service context, each service line is evaluated independently so tree/shrub rotation does not hide a lawn streak', () => {
    const history = [
      { moa_group: 'Group 3A', category: 'insecticide', application_date: '2026-11-10', property_id: 'prop-A', visit_service_line: 'tree_shrub' },
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-11-01', property_id: 'prop-A', visit_service_line: 'tree_shrub' },
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-10-15', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-09-15', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const res = evaluateMoaRotation(limit, 2, history, product, { propertyId: 'prop-A' });
    expect(res.violated).toBe(true);
    expect(res.current).toBe(2);
  });

  test('an uncategorized intervening row without matching resistance-family column does NOT reset an insecticide streak', () => {
    const history = [
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-10-15', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 3', category: null, product_category: null, irac_group: null, hrac_group: '3', application_date: '2026-10-01', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-09-01', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const res = evaluateMoaRotation(limit, 2, history, product, { propertyId: 'prop-A' });
    expect(res.violated).toBe(true);
    expect(res.current).toBe(2);
  });

  test('compatible igr category counts toward IRAC 3A streak, legacy IRAC Group 3 normalizes to 3A, N/A never resets, and HRAC 3 never counts toward FRAC 3', () => {
    const limit3A = { match_type: 'moa_group', match_value: 'Group 3A', limit_type: 'moa_rotation_max' };
    const pyrethroid = { name: 'Talstar', moa_group: 'Group 3A', category: 'insecticide' };
    const igrAndLegacy = [
      { moa_group: 'Group 3A + 7A', category: 'igr', application_date: '2026-10-15', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'N/A', category: 'insecticide', application_date: '2026-10-01', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 3', category: 'insecticide', application_date: '2026-09-01', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const resIrac = evaluateMoaRotation(limit3A, 2, igrAndLegacy, pyrethroid, { propertyId: 'prop-A' });
    expect(resIrac.violated).toBe(true);
    expect(resIrac.current).toBe(2);

    const limitFrac3 = { match_type: 'moa_group', match_value: 'Group 3', limit_type: 'moa_rotation_max' };
    const fungicide = { name: 'Propiconazole', frac_group: '3', category: 'fungicide' };
    const hrac3Only = [
      { moa_group: 'Group 3', hrac_group: '3', category: null, application_date: '2026-10-15', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 3', hrac_group: '3', category: null, application_date: '2026-09-15', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const resFrac = evaluateMoaRotation(limitFrac3, 2, hrac3Only, fungicide, { propertyId: 'prop-A' });
    expect(resFrac.violated).toBeFalsy();
    expect(resFrac.current).toBe(0);

    // Narrowed mixed-group limit (Group 3A + 4A) reports only the applied/violated group (Group 4A).
    const mixedLimit = { match_type: 'moa_group', match_value: 'Group 3A + 4A', limit_type: 'moa_rotation_max' };
    const only4A = { name: 'Neonic Only', moa_group: 'Group 4A', category: 'insecticide' };
    const two4A = [
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-10-15', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-09-15', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const narrowed = evaluateMoaRotation(mixedLimit, 2, two4A, only4A, { propertyId: 'prop-A' });
    expect(narrowed.violated).toBe(true);
    expect(narrowed.moaGroup).toBe('Group 4A');
    expect(narrowed.message).toBe('MOA rotation due: 2 consecutive Group 4A.');
  });

  test('without propertyId, another property rotation does NOT hide a consecutive streak on property A', () => {
    const history = [
      { moa_group: 'Group 3A', application_date: '2026-10-20', property_id: 'prop-B', visit_service_line: 'lawn' },
      { moa_group: 'Group 4A', application_date: '2026-10-10', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 4A', application_date: '2026-09-01', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const res = evaluateMoaRotation(limit, 2, history, product);
    expect(res.violated).toBe(true);
    expect(res.current).toBe(2);
  });

  test('honors opts.service service_line/service_type context so tree/shrub rotations do not reset lawn streaks', () => {
    const history = [
      { moa_group: 'Group 3A', application_date: '2026-10-20', property_id: 'prop-A', visit_service_line: 'tree_shrub' },
      { moa_group: 'Group 4A', application_date: '2026-10-10', property_id: 'prop-A', visit_service_line: 'lawn' },
      { moa_group: 'Group 4A', application_date: '2026-09-01', property_id: 'prop-A', visit_service_line: 'lawn' },
    ];
    const res = evaluateMoaRotation(limit, 2, history, product, {
      propertyId: 'prop-A',
      service: { service_type: 'Lawn Fertilization & Weed Control' },
    });
    expect(res.violated).toBe(true);
    expect(res.current).toBe(2);
  });
});

describe('Pack 4 — checkLimits MOA query scoping', () => {
  beforeEach(() => { db.mockReset(); db.raw = jest.fn((sql) => ({ sql })); });

  test('queries chronological property+category MOA history up to proposedDate without pre-filtering by target moa_group', async () => {
    const product = { id: 'prod-xtra', name: 'Acelepryn Xtra', moa_group: 'Group 28 + 4A', category: 'insecticide', active_ingredient: 'Chlorantraniliprole + Thiamethoxam' };
    const moaLimit = { id: 'lim-4a', match_type: 'moa_group', match_value: 'Group 4A', limit_type: 'moa_rotation_max', limit_value: '2', severity: 'warn' };
    const moaQuery = chain({
      rows: [
        { id: 'h3', moa_group: 'Group 4A', application_date: '2026-10-01', product_category: 'insecticide', property_id: 'prop-A', visit_service_line: 'lawn' },
        { id: 'h2', moa_group: 'Group 3A', application_date: '2026-08-01', product_category: 'insecticide', property_id: 'prop-A', visit_service_line: 'lawn' },
        { id: 'h1', moa_group: 'Group 4A', application_date: '2026-06-01', product_category: 'insecticide', property_id: 'prop-A', visit_service_line: 'lawn' },
      ],
    });
    const prodHistoryQuery = chain({ rows: [] });
    const limitsCalls = [];

    db.mockImplementation((table) => {
      if (table === 'products_catalog') return chain({ first: product });
      if (table === 'customers') return chain({ first: { id: 'cust-1', city: 'Sarasota' } });
      if (table === 'property_application_history as pah') return moaQuery;
      if (table === 'property_application_history') return prodHistoryQuery;
      if (table === 'product_limits') {
        const q = chain({ rows: limitsCalls.length === 1 ? [moaLimit] : [] });
        limitsCalls.push(q);
        return q;
      }
      if (table === 'service_records') return chain({ rows: [] });
      throw new Error(`unexpected table ${table}`);
    });

    const result = await applicationLimits.checkLimits('cust-1', 'prod-xtra', '2026-11-01', db, { propertyId: 'prop-A', place: 'front' });
    // Must normalize category with pah.category fallback, filter date <= proposedDate, scope propertyId (not place), and NOT pre-filter by moa_group equality.
    expect(moaQuery.calls).toContainEqual(['leftJoin', 'products_catalog as pc', 'pah.product_id', 'pc.id']);
    expect(moaQuery.calls).toContainEqual(['leftJoin', 'service_records as sr_moa', 'pah.service_record_id', 'sr_moa.id']);
    expect(moaQuery.calls.some((c) => c[0] === 'select' && c.includes('sr_moa.service_line as visit_service_line'))).toBe(true);
    expect(moaQuery.calls.some((c) => c[0] === 'select' && c.includes('ss_moa.service_line as visit_service_line'))).toBe(false);
    expect(moaQuery.calls.some((c) => c[0] === 'whereRaw' && String(c[1]).includes('LOWER(COALESCE(pah.category, pc.category)) ~* ?') && Array.isArray(c[2]) && String(c[2][0]).includes('igr'))).toBe(true);
    expect(moaQuery.calls).toContainEqual(['where', 'pah.application_date', '<=', '2026-11-01']);
    expect(moaQuery.calls).toContainEqual(['whereNotNull', 'pah.moa_group']);
    expect(moaQuery.calls).toContainEqual(['orWhereNotNull', 'pc.irac_group']);
    expect(moaQuery.calls).toContainEqual(['orWhereNotNull', 'pc.frac_group']);
    expect(moaQuery.calls.some((c) => c[0] === 'where' && c[1] && typeof c[1] === 'object' && 'moa_group' in c[1])).toBe(false);
    expect(moaQuery.calls.some((c) => c[0] === 'whereNotExists')).toBe(true);
    // Lawn-wide MOA rotation must NOT filter by opts.place (front/back).
    expect(moaQuery.calls.some((c) => c[0] === 'whereRaw' && String(c[1]).includes('place'))).toBe(false);

    // Intervening Group 3A resets streak to 1 -> approaching info warning, NOT violation.
    expect(result.blocks).toEqual([]);
    expect(result.warnings).toEqual([
      expect.objectContaining({ type: 'moa_rotation_max', severity: 'info', current: 1, max: 2 }),
    ]);
  });

  test('resolves typed-only irac_group catalog rows when moa_group is null on both product and history', async () => {
    const product = { id: 'prod-irac', name: 'Typed IRAC Product', moa_group: null, irac_group: '28 + 4A', category: 'insecticide' };
    const moaLimit = { id: 'lim-4a', match_type: 'moa_group', match_value: 'Group 4A', limit_type: 'moa_rotation_max', limit_value: '2', severity: 'warn' };
    const moaQuery = chain({
      rows: [
        { id: 'h2', moa_group: null, irac_group: '4A', application_date: '2026-10-01', product_category: 'insecticide', property_id: 'prop-A' },
        { id: 'h1', moa_group: null, irac_group: '28 + 4A', application_date: '2026-08-01', product_category: 'insecticide', property_id: 'prop-A' },
      ],
    });
    const limitsCalls = [];
    db.mockImplementation((table) => {
      if (table === 'products_catalog') return chain({ first: product });
      if (table === 'customers') return chain({ first: { id: 'cust-1', city: 'Sarasota' } });
      if (table === 'property_application_history as pah') return moaQuery;
      if (table === 'property_application_history') return chain({ rows: [] });
      if (table === 'product_limits') {
        const q = chain({ rows: limitsCalls.length === 1 ? [moaLimit] : [] });
        limitsCalls.push(q);
        return q;
      }
      if (table === 'service_records') return chain({ rows: [] });
      throw new Error(`unexpected table ${table}`);
    });
    const result = await applicationLimits.checkLimits('cust-1', 'prod-irac', '2026-11-01', db, { propertyId: 'prop-A' });
    expect(result.warnings).toEqual([
      expect.objectContaining({ type: 'moa_rotation_max', severity: 'warn', current: 2, max: 2 }),
    ]);
  });

  test('selectMoaAlertViolations drops severity===info warnings, keeps blocks/warn violations, and keys multi-group hits by matchValue', () => {
    const { selectMoaAlertViolations } = require('../services/complete-scheduled-service');
    const out = selectMoaAlertViolations({
      blocks: [{ type: 'moa_rotation_max', matchType: 'moa_group', matchValue: 'Group 3A', message: 'Hard block' }],
      warnings: [
        { type: 'moa_rotation_max', severity: 'info', message: 'Group 4A: 1/2 consecutive. Rotate after next use.' },
        { type: 'moa_rotation_max', matchType: 'moa_group', matchValue: 'Group 4A', severity: 'warn', message: 'MOA rotation due: 2 consecutive Group 4A.' },
      ],
    }, 'Group 3A + 4A');
    expect(out).toEqual([
      { type: 'moa_rotation_max', matchType: 'moa_group', matchValue: 'Group 3A', message: 'Hard block', alertSeverity: 'critical', alertMoaGroup: 'Group 3A' },
      { type: 'moa_rotation_max', matchType: 'moa_group', matchValue: 'Group 4A', severity: 'warn', message: 'MOA rotation due: 2 consecutive Group 4A.', alertSeverity: 'warn', alertMoaGroup: 'Group 4A' },
    ]);
    // Product-specific consecutive_use_max with null catalog.moa_group still carries evaluator moaGroup into alertMoaGroup.
    const typedOut = selectMoaAlertViolations({
      blocks: [],
      warnings: [{ type: 'consecutive_use_max', matchType: 'product', matchValue: null, moaGroup: 'Group 11', severity: 'warn', message: 'MOA rotation due' }],
    }, null);
    expect(typedOut).toEqual([
      expect.objectContaining({ alertMoaGroup: 'Group 11', alertSeverity: 'warn' }),
    ]);
  });

  test('explicit MOA family prefix scopes history, recorded historical MOA beats mutated catalog, and FRAC Group 3 limit does not match HRAC Group 3', async () => {
    // 1. Uncategorized product with explicit "IRAC Group 4A" prefix must NOT have its streak reset by a fungicide.
    const iracPrefixed = { id: 'p-irac-pref', name: 'Uncat IRAC', moa_group: 'IRAC Group 4A', category: null };
    const streak = evaluateMoaRotation(
      { match_type: 'moa_group', match_value: 'IRAC Group 4A', limit_type: 'moa_rotation_max', limit_value: '2', severity: 'warn' },
      2,
      [
        { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-10-10', property_id: 'prop-A', visit_service_line: 'lawn' },
        { moa_group: 'Group 11', category: 'fungicide', application_date: '2026-10-05', property_id: 'prop-A', visit_service_line: 'lawn' },
        { moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-09-20', property_id: 'prop-A', visit_service_line: 'lawn' },
      ],
      iracPrefixed,
      { propertyId: 'prop-A' },
    );
    expect(streak.violated).toBe(true);
    expect(streak.current).toBe(2);

    // 2. Historical row with recorded moa_group='Group 3A' whose catalog was later edited to 'Group 4A' must count as 3A only (breaks 4A streak).
    const catMutated = evaluateMoaRotation(
      { match_type: 'moa_group', match_value: 'Group 4A', limit_type: 'moa_rotation_max', limit_value: '2', severity: 'warn' },
      2,
      [
        { moa_group: 'Group 4A', catalog_moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-10-10', property_id: 'prop-A', visit_service_line: 'lawn' },
        { moa_group: 'Group 3A', catalog_moa_group: 'Group 4A', irac_group: '4A', category: 'insecticide', application_date: '2026-10-01', property_id: 'prop-A', visit_service_line: 'lawn' },
        { moa_group: 'Group 4A', catalog_moa_group: 'Group 4A', category: 'insecticide', application_date: '2026-09-15', property_id: 'prop-A', visit_service_line: 'lawn' },
      ],
      { id: 'p-4a', name: '4A Product', moa_group: 'Group 4A', category: 'insecticide' },
      { propertyId: 'prop-A' },
    );
    expect(catMutated.violated).toBeFalsy();
    expect(catMutated.approaching).toBe(true);
    expect(catMutated.current).toBe(1);

    // 3. FRAC Group 3 limit must NOT apply to an HRAC Group 3 herbicide.
    const herbicide = { id: 'p-hrac3', name: 'Prodiamine', moa_group: 'Group 3', hrac_group: '3', category: 'herbicide' };
    const fracLimit = { id: 'lim-frac3', match_type: 'moa_group', match_value: 'FRAC Group 3', limit_type: 'moa_rotation_max', limit_value: '2', severity: 'warn' };
    const limitsCalls = [];
    db.mockImplementation((table) => {
      if (table === 'products_catalog') return chain({ first: herbicide });
      if (table === 'customers') return chain({ first: { id: 'cust-1', city: 'Sarasota' } });
      if (table === 'property_application_history as pah') return chain({ rows: [
        { id: 'h2', moa_group: 'Group 3', hrac_group: '3', application_date: '2026-10-01', product_category: 'herbicide', property_id: 'prop-A' },
        { id: 'h1', moa_group: 'Group 3', hrac_group: '3', application_date: '2026-08-01', product_category: 'herbicide', property_id: 'prop-A' },
      ] });
      if (table === 'property_application_history') return chain({ rows: [] });
      if (table === 'product_limits') {
        const q = chain({ rows: limitsCalls.length === 1 ? [fracLimit] : [] });
        limitsCalls.push(q);
        return q;
      }
      if (table === 'service_records') return chain({ rows: [] });
      throw new Error(`unexpected table ${table}`);
    });
    const res = await applicationLimits.checkLimits('cust-1', 'p-hrac3', '2026-11-01', db, { propertyId: 'prop-A' });
    expect(res.blocks).toEqual([]);
    expect(res.warnings).toEqual([]);
  });
});
