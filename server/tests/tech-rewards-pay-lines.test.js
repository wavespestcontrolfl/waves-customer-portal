// Which Tech Rewards pay lines the old sync owned. The PostgreSQL tests (a pay run drops the open ones) live in
// tech-rewards-pay-lines-postgres.test.js.
jest.mock('../models/db', () => jest.fn());

const { SOURCE_TYPE, sourceIdOf } = require('../services/tech-rewards-pay-lines');
const { techRewardsOwnKey, techRewardsOwnedSql } = require('../services/payroll-pay-lines');

describe('ownership: source keys and SQL matcher for the retired tech_rewards kinds', () => {
  const TECH = '3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const OTHER = '9a8b7c6d-5e4f-4d3c-2b1a-0f9e8d7c6b5a';
  const row = (kind, key, patch = {}) => ({
    technician_id: TECH,
    kind,
    source_type: SOURCE_TYPE,
    source_id: sourceIdOf(kind, TECH, key),
    ...patch,
  });

  test('recognizes monthly_score_bonus (YYYY-MM >= 2027-01), season_top_prize (>= 2027), stay_bonus (1/3/5), and retired kinds', () => {
    expect(techRewardsOwnKey(row('monthly_score_bonus', '2027-01'))).toEqual({ kind: 'monthly_score_bonus', key: '2027-01' });
    expect(techRewardsOwnKey(row('monthly_score_bonus', '2035-12'))).toEqual({ kind: 'monthly_score_bonus', key: '2035-12' });
    expect(techRewardsOwnKey(row('season_top_prize', '2027'))).toEqual({ kind: 'season_top_prize', key: '2027' });
    expect(techRewardsOwnKey(row('season_top_prize', '2031'))).toEqual({ kind: 'season_top_prize', key: '2031' });
    for (const k of ['1', '3', '5']) {
      expect(techRewardsOwnKey(row('stay_bonus', k))).toEqual({ kind: 'stay_bonus', key: k });
    }
    // Every kind stays recognized so a pay run can drop leftover open rows
    expect(techRewardsOwnKey(row('december_gift', '2026'))).toEqual({ kind: 'december_gift', key: '2026' });
    expect(techRewardsOwnKey(row('season_bonus', '2027'))).toEqual({ kind: 'season_bonus', key: '2027' });
  });

  test.each([
    ['monthly before 2027', row('monthly_score_bonus', '2026-12')],
    ['monthly invalid month 00', row('monthly_score_bonus', '2027-00')],
    ['monthly invalid month 13', row('monthly_score_bonus', '2027-13')],
    ['monthly wrong technician', row('monthly_score_bonus', '2027-01', { source_id: `monthly_score_bonus:${OTHER}:2027-01` })],
    ['monthly uppercase UUID', row('monthly_score_bonus', '2027-01', { source_id: `monthly_score_bonus:${TECH.toUpperCase()}:2027-01` })],
    ['top prize before 2027', row('season_top_prize', '2026')],
    ['top prize 2 digits', row('season_top_prize', '27')],
    ['stay invalid milestone 2', row('stay_bonus', '2')],
    ['stay invalid milestone 4', row('stay_bonus', '4')],
    ['retired season before 2027', row('season_bonus', '2026')],
    ['null source_type', row('monthly_score_bonus', '2027-01', { source_type: null, source_id: null })],
    ['wrong source_type', row('monthly_score_bonus', '2027-01', { source_type: 'commission_payment' })],
    ['mismatched kind in source_id', row('monthly_score_bonus', '2027-01', { source_id: `season_top_prize:${TECH}:2027-01` })],
    ['non-rewards kind', row('commission', '2027-01')],
  ])('rejects non-owned row: %s', (_, line) => {
    expect(techRewardsOwnKey(line)).toBeNull();
  });

  test('techRewardsOwnedSql covers all five keys with exact length & regex bounds and zero parameters', () => {
    const sql = techRewardsOwnedSql();
    expect(sql).toContain("kind = 'monthly_score_bonus' AND right(source_id, 7) ~ '^(202[7-9]|20[3-9][0-9]|2[1-9][0-9]{2}|[3-9][0-9]{3})-(0[1-9]|1[0-2])$'");
    expect(sql).toContain("kind = 'season_top_prize' AND right(source_id, 4) ~ '^(202[7-9]|20[3-9][0-9]|2[1-9][0-9]{2}|[3-9][0-9]{3})$'");
    expect(sql).toContain("kind = 'stay_bonus' AND right(source_id, 1) ~ '^[135]$'");
    expect(sql).toContain("kind = 'december_gift' AND right(source_id, 4) ~ '^[0-9]{4}$'");
    expect(sql).toContain("kind = 'season_bonus' AND right(source_id, 4) ~ '^(202[7-9]|20[3-9][0-9]|2[1-9][0-9]{2}|[3-9][0-9]{3})$'");
    expect(techRewardsOwnedSql('l')).toContain("l.source_id = l.kind || ':' || l.technician_id::text || ':' || right(l.source_id, 7)");
    expect(sql).not.toContain('?');
  });
});
