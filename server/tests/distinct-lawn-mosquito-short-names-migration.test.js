/**
 * 20261215235500 distinct Lawn Care & Mosquito short_names migration tests.
 */
const migration = require('../models/migrations/20261215235500_distinct_lawn_and_mosquito_short_names');
const profiles = require('../services/service-completion-profiles');

const { STATE_KEY, TARGETS } = migration;

function fakeKnex(db) {
  const knex = (table) => {
    const filters = [];
    const rowsNow = () => db[table] || [];
    const rowMatch = (r) => filters.every((f) => {
      if (f.isNull) return r[f.isNull] == null;
      if (f.inCol) return f.vals.includes(r[f.inCol]);
      if (f.rawNorm) return String(r[f.rawNorm.col] || '').trim().toLowerCase() === String(f.rawNorm.val || '').trim().toLowerCase();
      if (f.rawExact) return String(r[f.rawExact.col] || '').toLowerCase() === String(f.rawExact.val || '').toLowerCase();
      return Object.entries(f).every(([k, v]) => r[k] === v);
    });
    const q = {
      where(cond) { filters.push(cond); return q; },
      whereNull(col) { filters.push({ isNull: col }); return q; },
      whereIn(col, vals) { filters.push({ inCol: col, vals }); return q; },
      whereRaw(sql, bindings = []) {
        const mNorm = /lower\(btrim\(coalesce\((\w+),\s*''\),\s*\?\)\)\s*=\s*lower\(\?\)/i.exec(sql);
        if (mNorm) {
          filters.push({ rawNorm: { col: mNorm[1], val: bindings[1] } });
          return q;
        }
        const mExact = /lower\((\w+)\)\s*=\s*lower\(\?\)/i.exec(sql);
        if (mExact) {
          filters.push({ rawExact: { col: mExact[1], val: bindings[0] } });
          return q;
        }
        throw new Error(`fake whereRaw: unsupported sql ${sql}`);
      },
      forUpdate() { return q; },
      first: async () => {
        const hit = rowsNow().find(rowMatch);
        return hit ? { ...hit } : undefined;
      },
      select: async () => rowsNow().filter(rowMatch).map((r) => ({ ...r })),
      pluck: async (col) => rowsNow().filter(rowMatch).map((r) => r[col]),
      update: async (patch, returning) => {
        const hits = rowsNow().filter(rowMatch);
        hits.forEach((r) => Object.assign(r, patch));
        if (Array.isArray(returning)) {
          return hits.map((r) => Object.fromEntries(returning.map((col) => [col, r[col]])));
        }
        return hits.length;
      },
      del: async () => {
        const hits = rowsNow().filter(rowMatch);
        db[table] = rowsNow().filter((r) => !hits.includes(r));
        return hits.length;
      },
      insert: async (row) => { (db[table] = rowsNow()).push({ ...row }); return [1]; },
    };
    return q;
  };
  knex.rawCalls = [];
  knex.raw = async (sql) => { knex.rawCalls.push(sql); return { rows: [] }; };
  knex.transaction = async (fn) => {
    const snap = JSON.stringify(db);
    try {
      return await fn(knex);
    } catch (err) {
      const restored = JSON.parse(snap);
      Object.keys(db).forEach((k) => delete db[k]);
      Object.assign(db, restored);
      throw err;
    }
  };
  knex.schema = {
    hasTable: async (t) => t in db,
  };
  return knex;
}

const seededDb = () => ({
  services: [
    { id: 's-l6', service_key: 'lawn_care_6week', name: 'Every 6 Weeks Lawn Care Service', short_name: 'Lawn Care', billing_type: 'recurring', category: 'lawn_care' },
    { id: 's-lm', service_key: 'lawn_care_monthly', name: 'Monthly Lawn Care Service', short_name: 'Lawn Care', billing_type: 'recurring', category: 'lawn_care' },
    { id: 's-lo', service_key: 'lawn_care_one_time', name: 'One-Time Lawn Care Service', short_name: 'Lawn Care', billing_type: 'one_time', category: 'lawn_care' },
    { id: 's-lq', service_key: 'lawn_care_quarterly', name: 'Quarterly Lawn Care Service', short_name: 'Lawn Care', billing_type: 'recurring', category: 'lawn_care' },
    { id: 's-lr', service_key: 'lawn_care_recurring', name: 'Bi-Monthly Lawn Care Service', short_name: 'Lawn Care', billing_type: 'recurring', category: 'lawn_care' },
    { id: 's-mm', service_key: 'mosquito_monthly', name: 'Monthly Mosquito Control Service', short_name: 'Mosquito', billing_type: 'recurring', category: 'mosquito' },
    { id: 's-mo', service_key: 'mosquito_one_time', name: 'One-Time Mosquito Control Service', short_name: 'Mosquito', billing_type: 'one_time', category: 'mosquito' },
  ],
  system_settings: [],
  scheduled_services: [],
  scheduled_service_addons: [],
});

const shortName = (db, key) => db.services.find((r) => r.service_key === key).short_name;

describe('20261215235500 distinct Lawn Care & Mosquito short_names', () => {
  test('up() updates all seven legacy duplicate short_names and is idempotent on rerun', async () => {
    const db = seededDb();
    const knex = fakeKnex(db);
    await migration.up(knex);

    for (const t of TARGETS) {
      expect(shortName(db, t.service_key)).toBe(t.to);
    }
    expect(new Set(db.services.map((r) => r.short_name.toLowerCase())).size).toBe(7);
    expect(JSON.parse(db.system_settings.find((r) => r.key === STATE_KEY).value).changed).toHaveLength(7);

    await migration.up(knex);
    expect(JSON.parse(db.system_settings.find((r) => r.key === STATE_KEY).value).changed).toHaveLength(7);
  });

  test('up() skips an entire legacy group atomically on catalog collision so recurring visits never resolve to one_time', async () => {
    const db = seededDb();
    db.services.push({
      id: 's-other',
      service_key: 'custom_mosquito',
      name: 'Custom Mosquito',
      short_name: '\tMosquito One-Time\n',
      billing_type: 'one_time',
      category: 'mosquito',
    });
    const knex = fakeKnex(db);

    await migration.up(knex);

    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito');
    expect(shortName(db, 'lawn_care_one_time')).toBe('Lawn One-Time');

    const recurring = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'monthly' },
      knex,
    );
    const nonRecurring = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: false },
      knex,
    );
    expect(recurring.serviceKey).toBe('mosquito_monthly');
    expect(nonRecurring.serviceKey).toBeNull();
  });

  test('monthly and monthly_nth_weekday Mosquito visits resolve dynamically without persisting inferred snapshots, so a cadence edit to seasonal_feb_oct takes effect immediately', async () => {
    const db = seededDb();
    db.scheduled_services.push(
      { id: 'v-monthly', service_id: null, service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'monthly', service_key_snapshot: null },
      { id: 'v-nth', service_id: null, service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'monthly_nth_weekday', service_key_snapshot: null },
      { id: 'v-seasonal', service_id: null, service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'seasonal_feb_oct', service_key_snapshot: null },
    );
    const knex = fakeKnex(db);

    await migration.up(knex);

    // No inferred snapshot persisted onto visits.
    expect(db.scheduled_services.every((v) => v.service_key_snapshot === null)).toBe(true);

    // Monthly & monthly_nth_weekday resolve to mosquito_monthly; seasonal and non-recurring fail closed.
    const mRes = await profiles.resolveCompletionProfileForScheduledService(
      { id: 'v-monthly', service_id: null, service_type: 'Mosquito', is_recurring: true, service_key_snapshot: null },
      knex,
    );
    const nthRes = await profiles.resolveCompletionProfileForScheduledService(
      { id: 'v-nth', service_id: null, service_type: 'Mosquito', is_recurring: true, service_key_snapshot: null },
      knex,
    );
    const sRes = await profiles.resolveCompletionProfileForScheduledService(
      { id: 'v-seasonal', service_id: null, service_type: 'Mosquito', is_recurring: true, service_key_snapshot: null },
      knex,
    );
    const nonRec = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: false },
      knex,
    );
    expect(mRes.serviceKey).toBe('mosquito_monthly');
    expect(nthRes.serviceKey).toBe('mosquito_monthly');
    expect(sRes.serviceKey).toBeNull();
    expect(nonRec.serviceKey).toBeNull();

    // New "Mosquito Monthly" alias also honors the seasonal_feb_oct cadence guard at completion.
    const seasonalOnNewAlias = await profiles.resolveCompletionProfileForScheduledService(
      { service_id: null, service_type: 'Mosquito Monthly', is_recurring: true, recurring_pattern: 'seasonal_feb_oct' },
      knex,
    );
    const monthlyOnNewAlias = await profiles.resolveCompletionProfileForScheduledService(
      { service_id: null, service_type: 'Mosquito Monthly', is_recurring: true, recurring_pattern: 'monthly' },
      knex,
    );
    expect(seasonalOnNewAlias.serviceKey).toBeNull();
    expect(monthlyOnNewAlias.serviceKey).toBe('mosquito_monthly');

    // New recurring lawn aliases also honor stored cadence at completion (e.g. annual rejects Lawn Monthly).
    const annualOnLawnMonthly = await profiles.resolveCompletionProfileForScheduledService(
      { service_id: null, service_type: 'Lawn Monthly', is_recurring: true, recurring_pattern: 'annual' },
      knex,
    );
    const monthlyOnLawnMonthly = await profiles.resolveCompletionProfileForScheduledService(
      { service_id: null, service_type: 'Lawn Monthly', is_recurring: true, recurring_pattern: 'monthly' },
      knex,
    );
    expect(annualOnLawnMonthly.serviceKey).toBeNull();
    expect(monthlyOnLawnMonthly.serviceKey).toBe('lawn_care_monthly');

    // Editing v-monthly cadence to seasonal_feb_oct after migration immediately drops mosquito_monthly identity.
    db.scheduled_services.find((v) => v.id === 'v-monthly').recurring_pattern = 'seasonal_feb_oct';
    const afterCadenceEdit = await profiles.resolveCompletionProfileForScheduledService(
      { id: 'v-monthly', service_id: null, service_type: 'Mosquito', is_recurring: true, service_key_snapshot: null },
      knex,
    );
    expect(afterCadenceEdit.serviceKey).toBeNull();
  });

  test('down() reverts migrated short_names cleanly when unreferenced, and retains groups when referenced or partially renamed', async () => {
    const db = seededDb();
    const knex = fakeKnex(db);
    await migration.up(knex);
    await migration.down(knex);

    for (const t of TARGETS) {
      expect(shortName(db, t.service_key)).toBe(t.from);
    }
    expect(db.system_settings).toHaveLength(0);

    // Re-migrate, add whitespace-padded references + manual rename, confirm rollback refuses both groups.
    await migration.up(knex);
    db.scheduled_services.push({ id: 'v1', service_id: null, service_type: '\tLawn One-Time\n' });
    db.services.find((r) => r.service_key === 'mosquito_one_time').short_name = 'Mosquito Custom';

    await migration.down(knex);

    expect(shortName(db, 'lawn_care_one_time')).toBe('Lawn One-Time');
    expect(shortName(db, 'lawn_care_6week')).toBe('Lawn 6-Wk');
    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito Monthly');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito Custom');
  });

  test('up() skips groups on existing name-only target references, and resolver refuses one_time on both disambiguated and reassigned legacy aliases while preserving WDO Inspect', async () => {
    const db = seededDb();
    db.services.push({
      id: 's-wdo',
      service_key: 'wdo_inspection',
      name: 'WDO Inspection Service',
      short_name: 'WDO Inspect',
      billing_type: 'one_time',
      category: 'termite',
    });
    db.scheduled_services.push({
      id: 'v-rec-ot-label',
      service_id: null,
      service_type: '\tLawn One-Time\n',
      is_recurring: true,
      service_key_snapshot: null,
    });
    const knex = fakeKnex(db);

    await migration.up(knex);

    expect(shortName(db, 'lawn_care_one_time')).toBe('Lawn Care');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito One-Time');

    // Recurring visit carrying disambiguated one_time short_name is refused.
    const recurringOnOneTime = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito One-Time', is_recurring: true },
      knex,
    );
    expect(recurringOnOneTime.serviceKey).toBeNull();

    // Unrelated one_time compliance alias (WDO Inspect) still resolves even on is_recurring: true.
    const wdoProfile = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'WDO Inspect', is_recurring: true },
      knex,
    );
    expect(wdoProfile.serviceKey).toBe('wdo_inspection');
    expect(wdoProfile.billingType).toBe('one_time');

    // Catalog reassignment after migration: admin assigns legacy "Lawn Care" or "Mosquito"
    // to a solo one_time row. Must refuse one_time regardless of is_recurring (true/false/null).
    db.services.filter((r) => r.service_key.startsWith('lawn_care_')).forEach((r) => {
      r.short_name = r.service_key === 'lawn_care_one_time' ? 'Lawn Care' : `${r.service_key}_renamed`;
    });
    db.services.find((r) => r.service_key === 'mosquito_one_time').short_name = 'Mosquito';
    for (const label of ['Lawn Care', 'Mosquito']) {
      for (const flag of [true, false, null]) {
        const res = await profiles.resolveCompletionProfileForScheduledService(
          { service_type: label, is_recurring: flag },
          knex,
        );
        expect(res.serviceKey).toBeNull();
        expect(res.billingType).not.toBe('one_time');
      }
    }
  });

  test('non-strict short-name query failure fails closed and never triggers mosquito_monthly fallback', async () => {
    const db = seededDb();
    const base = fakeKnex(db);
    await migration.up(base);
    const flakyKnex = (table) => {
      const q = base(table);
      if (table === 'services') {
        q.select = async () => {
          throw new Error('transient short_name read error');
        };
      }
      return q;
    };
    const res = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'monthly' },
      flakyKnex,
    );
    expect(res.serviceKey).toBeNull();
  });

  test('failed scheduled_services identity reload fails closed on Lawn One-Time and Mosquito One-Time when caller omits is_recurring', async () => {
    const db = seededDb();
    const base = fakeKnex(db);
    await migration.up(base);
    const reloadFailsKnex = (table) => {
      const q = base(table);
      if (table === 'scheduled_services') {
        q.first = async () => {
          throw new Error('scheduled_services read timeout');
        };
      }
      return q;
    };
    for (const label of ['Lawn One-Time', 'Mosquito One-Time']) {
      const res = await profiles.resolveCompletionProfileForScheduledService(
        { id: 'v-missing-recurrence', service_id: null, service_type: label },
        reloadFailsKnex,
      );
      expect(res.serviceKey).toBeNull();
      expect(res.billingType).not.toBe('one_time');
    }
  });

  test('skipped Mosquito migration still refuses seasonal_feb_oct while preserving monthly_nth_weekday and unexpected third owner skips group', async () => {
    const db = seededDb();
    db.services.push({
      id: 's-m3',
      service_key: 'mosquito_biweekly',
      name: 'Bi-Weekly Mosquito Control',
      short_name: 'Mosquito',
      billing_type: 'recurring',
      category: 'mosquito',
    });
    const knex = fakeKnex(db);

    await migration.up(knex);

    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito');
    expect(shortName(db, 'lawn_care_6week')).toBe('Lawn 6-Wk');

    // Drop the 3rd owner and re-verify skipped-migration narrowing refuses seasonal_feb_oct.
    db.services = db.services.filter((r) => r.id !== 's-m3');
    const seasonalSkipped = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'seasonal_feb_oct' },
      knex,
    );
    const nthSkipped = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'monthly_nth_weekday' },
      knex,
    );
    expect(seasonalSkipped.serviceKey).toBeNull();
    expect(nthSkipped.serviceKey).toBe('mosquito_monthly');

    expect(knex.rawCalls.slice(0, 3)).toEqual([
      'LOCK TABLE services IN SHARE ROW EXCLUSIVE MODE',
      'LOCK TABLE scheduled_services IN SHARE MODE',
      'LOCK TABLE scheduled_service_addons IN SHARE MODE',
    ]);
  });

  test('concurrent catalog edit during up() aborts and rolls back the group atomically without recording ownership', async () => {
    const db = seededDb();
    const baseKnex = fakeKnex(db);
    let intercepted = false;
    const racingKnex = (table) => {
      const q = baseKnex(table);
      if (table === 'services') {
        const origUpdate = q.update;
        q.update = async (patch, returning) => {
          if (!intercepted && patch.short_name === 'Mosquito One-Time') {
            intercepted = true;
            db.services.find((r) => r.service_key === 'mosquito_one_time').short_name = 'Admin Renamed Mosquito';
          }
          return origUpdate(patch, returning);
        };
      }
      return q;
    };
    racingKnex.raw = baseKnex.raw;
    racingKnex.transaction = async (fn) => {
      const snap = JSON.stringify(db);
      try {
        return await fn(racingKnex);
      } catch (err) {
        const restored = JSON.parse(snap);
        Object.keys(db).forEach((k) => delete db[k]);
        Object.assign(db, restored);
        throw err;
      }
    };
    racingKnex.schema = baseKnex.schema;

    await migration.up(racingKnex);

    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito');
    expect(shortName(db, 'lawn_care_6week')).toBe('Lawn 6-Wk');
    const state = JSON.parse(db.system_settings.find((r) => r.key === STATE_KEY).value);
    expect(state.changed.map((c) => c.key)).not.toContain('mosquito_monthly');
    expect(state.changed).toHaveLength(5);
  });
});
