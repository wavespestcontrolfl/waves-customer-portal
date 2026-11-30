/**
 * 20261129231000 — blank-price specialty rows (wildlife_trapping, tick_control,
 * mud_dauber_removal) stop being self-bookable; general_appointment and every
 * other bookable row stay; admin re-enables survive reruns; down() is a no-op.
 * Owner ruling 2026-11-28 (pricing audit A4).
 */
const migration = require('../models/migrations/20261129231000_blank_price_specialty_no_self_booking');

function fakeKnex(db) {
  const knex = (table) => {
    const rows = () => (db[table] = db[table] || []);
    const filters = [];
    const matches = (r) => filters.every((f) => f(r));
    const q = {
      where(cond, val) {
        if (typeof cond === 'string') filters.push((r) => r[cond] === val);
        else filters.push((r) => Object.entries(cond).every(([k, v]) => r[k] === v));
        return q;
      },
      whereIn(col, vals) { filters.push((r) => vals.includes(r[col])); return q; },
      select() { return Promise.resolve(rows().filter(matches).map((r) => ({ ...r }))); },
      async first() { const r = rows().find(matches); return r ? { ...r } : null; },
      async update(patch) { let n = 0; for (const r of rows()) if (matches(r)) { Object.assign(r, patch); n++; } return n; },
      async del() { const keep = rows().filter((r) => !matches(r)); const n = rows().length - keep.length; db[table] = keep; return n; },
      async insert(row) { rows().push({ ...row }); return [row]; },
    };
    return q;
  };
  knex.schema = {
    hasTable: async (t) => t === 'services' || t === 'system_settings',
    hasColumn: async () => true,
  };
  knex.fn = { now: () => 'NOW' };
  return knex;
}

const svc = (key, id, bookable = true) => ({ id, service_key: key, booking_enabled: bookable });

// Bookable rows that must stay bookable beside the three hidden ones — the
// generic call fallback first.
const STAYS = [
  'general_appointment', 'waves_assessment', 'fire_ant', 'flea_tick', 'bee_wasp_removal',
  'one_time_pest_control', 'pest_general_quarterly', 'rodent_exclusion',
];

describe('20261129231000 blank-price specialty rows stop self-booking', () => {
  test('hides exactly the three ruled keys', () => {
    expect([...migration.HIDE_KEYS].sort()).toEqual(['mud_dauber_removal', 'tick_control', 'wildlife_trapping']);
  });

  test('flips only the ruled rows; general_appointment and other bookable rows stay bookable', async () => {
    let id = 0;
    const db = {
      services: [...migration.HIDE_KEYS, ...STAYS].map((k) => svc(k, ++id)),
      system_settings: [],
    };
    await migration.up(fakeKnex(db));
    const flag = (k) => db.services.find((r) => r.service_key === k).booking_enabled;
    for (const k of migration.HIDE_KEYS) expect({ k, bookable: flag(k) }).toEqual({ k, bookable: false });
    for (const k of STAYS) expect({ k, bookable: flag(k) }).toEqual({ k, bookable: true });
    expect(JSON.parse(db.system_settings[0].value).disabledIds).toHaveLength(migration.HIDE_KEYS.length);
  });

  test('a rerun never re-disables a row an admin re-enabled; down() is a no-op', async () => {
    const db = { services: [svc('tick_control', 1), svc('wildlife_trapping', 2)], system_settings: [] };
    const knex = fakeKnex(db);
    await migration.up(knex);
    db.services[0].booking_enabled = true; // admin re-enabled in the Service Library
    await migration.up(knex);
    expect(db.services[0].booking_enabled).toBe(true);
    expect(db.services[1].booking_enabled).toBe(false);
    await migration.down(knex);
    expect(db.services[1].booking_enabled).toBe(false);
    expect(db.system_settings).toHaveLength(1);
  });

  test('a row already off is left alone and not recorded', async () => {
    const db = { services: [svc('mud_dauber_removal', 1, false)], system_settings: [] };
    await migration.up(fakeKnex(db));
    expect(db.services[0].booking_enabled).toBe(false);
    expect(JSON.parse(db.system_settings[0].value).disabledIds).toEqual([]);
  });
});
