/**
 * 20261215235000 distinct Lawn Care & Mosquito short_names migration tests.
 */
const migration = require('../models/migrations/20261215235000_distinct_lawn_and_mosquito_short_names');
const profiles = require('../services/service-completion-profiles');

const { STATE_KEY, TARGETS } = migration;

function fakeKnex(db) {
  const knex = (table) => {
    const filters = [];
    const rowsNow = () => db[table] || [];
    const rowMatch = (r) => filters.every((f) => {
      if (f.isNull) return r[f.isNull] == null;
      if (f.inCol) return f.vals.includes(r[f.inCol]);
      if (f.emptySnapshot) return String(r.service_key_snapshot || '').trim() === '';
      if (f.monthlyPattern) {
        const p = String(r.recurring_pattern || '').trim().toLowerCase();
        return p === '' || p === 'monthly';
      }
      if (f.rawTrim) return String(r[f.rawTrim.col] || '').trim().toLowerCase() === String(f.rawTrim.val || '').trim().toLowerCase();
      if (f.rawExact) return String(r[f.rawExact.col] || '').toLowerCase() === String(f.rawExact.val || '').toLowerCase();
      return Object.entries(f).every(([k, v]) => r[k] === v);
    });
    const q = {
      where(cond) { filters.push(cond); return q; },
      whereNull(col) { filters.push({ isNull: col }); return q; },
      whereIn(col, vals) { filters.push({ inCol: col, vals }); return q; },
      whereRaw(sql, bindings = []) {
        if (/coalesce\(btrim\(service_key_snapshot\),\s*''\)\s*=\s*''/i.test(sql)) {
          filters.push({ emptySnapshot: true });
          return q;
        }
        if (/coalesce\(lower\(btrim\(recurring_pattern\)\),\s*''\)\s+in\s*\('',\s*'monthly'\)/i.test(sql)) {
          filters.push({ monthlyPattern: true });
          return q;
        }
        const mTrim = /lower\(btrim\((\w+)\)\)\s*=\s*lower\((?:btrim\()?\?\)?\)?/i.exec(sql);
        if (mTrim) {
          filters.push({ rawTrim: { col: mTrim[1], val: bindings[0] } });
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
    hasColumn: async (t, c) => t === 'scheduled_services' && ['service_key_snapshot', 'recurring_pattern'].includes(c),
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

describe('20261215235000 distinct Lawn Care & Mosquito short_names', () => {
  test('up() updates all seven legacy duplicate short_names and records state', async () => {
    const db = seededDb();
    await migration.up(fakeKnex(db));

    for (const t of TARGETS) {
      expect(shortName(db, t.service_key)).toBe(t.to);
    }
    const unique = new Set(db.services.map((r) => r.short_name.toLowerCase()));
    expect(unique.size).toBe(7);

    const state = JSON.parse(db.system_settings.find((r) => r.key === STATE_KEY).value);
    expect(state.changed).toHaveLength(7);
  });

  test('up() is idempotent and preserves prior state on rerun', async () => {
    const db = seededDb();
    const knex = fakeKnex(db);
    await migration.up(knex);
    await migration.up(knex);

    const state = JSON.parse(db.system_settings.find((r) => r.key === STATE_KEY).value);
    expect(state.changed).toHaveLength(7);
  });

  test('up() skips an entire legacy group atomically on collision so recurring visits never resolve to one_time', async () => {
    const db = seededDb();
    db.services.push({
      id: 's-other',
      service_key: 'custom_mosquito',
      name: 'Custom Mosquito',
      short_name: ' Mosquito One-Time ',
      billing_type: 'one_time',
      category: 'mosquito',
    });
    const knex = fakeKnex(db);

    await migration.up(knex);

    // Mosquito group skipped atomically; Lawn group migrated cleanly.
    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito');
    expect(shortName(db, 'lawn_care_one_time')).toBe('Lawn One-Time');

    // Resolver stays safe: recurring resolves monthly, non-recurring fails closed.
    const recurring = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true },
      knex,
    );
    const nonRecurring = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: false },
      knex,
    );
    expect(recurring.serviceKey).toBe('mosquito_monthly');
    expect(nonRecurring.serviceKey).toBeNull();
  });

  test('up() preserves recurring Mosquito visit identity via snapshot backfill and legacy fallback, while keeping one_time fail-closed', async () => {
    const db = seededDb();
    db.scheduled_services.push(
      { id: 'v-rec', service_id: null, service_type: ' Mosquito ', is_recurring: true, service_key_snapshot: null },
      { id: 'v-nonrec', service_id: null, service_type: 'Mosquito', is_recurring: false, service_key_snapshot: null },
    );
    const knex = fakeKnex(db);

    await migration.up(knex);

    // Existing recurring Mosquito visit gets backfilled snapshot; non-recurring stays null.
    expect(db.scheduled_services.find((v) => v.id === 'v-rec').service_key_snapshot).toBe('mosquito_monthly');
    expect(db.scheduled_services.find((v) => v.id === 'v-nonrec').service_key_snapshot).toBeNull();

    // Even a recurring Mosquito lookup with no snapshot resolves to mosquito_monthly after migration.
    const recurringNoSnap = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true },
      knex,
    );
    const nonRecurring = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: false },
      knex,
    );
    expect(recurringNoSnap.serviceKey).toBe('mosquito_monthly');
    expect(recurringNoSnap.billingType).toBe('recurring');
    expect(nonRecurring.serviceKey).toBeNull();
  });

  test('down() reverts migrated short_names and backfilled snapshots cleanly when unreferenced', async () => {
    const db = seededDb();
    db.scheduled_services.push({
      id: 'v-rec',
      service_id: null,
      service_type: 'Mosquito',
      is_recurring: true,
      service_key_snapshot: null,
    });
    const knex = fakeKnex(db);

    await migration.up(knex);
    expect(db.scheduled_services[0].service_key_snapshot).toBe('mosquito_monthly');

    await migration.down(knex);
    for (const t of TARGETS) {
      expect(shortName(db, t.service_key)).toBe(t.from);
    }
    expect(db.scheduled_services[0].service_key_snapshot).toBeNull();
    expect(db.system_settings).toHaveLength(0);
  });

  test('down() retains an entire legacy group when any alias has whitespace-padded visit or add-on references', async () => {
    const db = seededDb();
    const knex = fakeKnex(db);
    await migration.up(knex);

    db.scheduled_services.push({ id: 'v1', service_id: null, service_type: ' Lawn One-Time ' });
    db.scheduled_service_addons.push({ id: 'a1', service_id: null, service_name: ' Mosquito Monthly ' });

    await migration.down(knex);

    // Both entire groups stay migrated so neither leaves a solo one_time row on a legacy alias.
    for (const t of TARGETS) {
      expect(shortName(db, t.service_key)).toBe(t.to);
    }
    const recurring = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true },
      knex,
    );
    const nonRecurring = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: false },
      knex,
    );
    expect(recurring.serviceKey).toBe('mosquito_monthly');
    expect(nonRecurring.serviceKey).toBeNull();
  });

  test('down() refuses partial group rollback when one row was manually renamed so non-recurring visits never resolve to recurring or one_time', async () => {
    const db = seededDb();
    const knex = fakeKnex(db);
    await migration.up(knex);

    // Admin manually renames mosquito_one_time; rolling back only mosquito_monthly
    // would leave it as the sole "Mosquito" row and misclassify non-recurring visits.
    db.services.find((r) => r.service_key === 'mosquito_one_time').short_name = 'Mosquito Custom';

    await migration.down(knex);

    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito Monthly');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito Custom');
    expect(shortName(db, 'lawn_care_6week')).toBe('Lawn Care');
    const nonRecurring = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: false },
      knex,
    );
    expect(nonRecurring.serviceKey).toBeNull();
  });

  test('up() skips a legacy group when an existing name-only visit already uses a target alias, and resolver refuses one_time short_name for recurring visits', async () => {
    const db = seededDb();
    db.scheduled_services.push({
      id: 'v-rec-ot-label',
      service_id: null,
      service_type: ' Lawn One-Time ',
      is_recurring: true,
      service_key_snapshot: null,
    });
    const knex = fakeKnex(db);

    await migration.up(knex);

    // Lawn group skipped because an unlinked visit already carries "Lawn One-Time".
    expect(shortName(db, 'lawn_care_one_time')).toBe('Lawn Care');
    expect(shortName(db, 'lawn_care_6week')).toBe('Lawn Care');
    // Mosquito group still migrated cleanly.
    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito Monthly');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito One-Time');

    // Resolver-level defense: even if a recurring visit carries a unique one_time
    // short_name ("Mosquito One-Time"), it must NEVER resolve to one_time billing.
    const recurringOnOneTimeLabel = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito One-Time', is_recurring: true },
      knex,
    );
    expect(recurringOnOneTimeLabel.serviceKey).toBeNull();
    expect(recurringOnOneTimeLabel.billingType).not.toBe('one_time');
  });

  test('up() skips the Mosquito group and does not backfill snapshots when an unexpected third Mosquito owner exists', async () => {
    const db = seededDb();
    db.services.push({
      id: 's-m3',
      service_key: 'mosquito_biweekly',
      name: 'Bi-Weekly Mosquito Control',
      short_name: 'Mosquito',
      billing_type: 'recurring',
      category: 'mosquito',
    });
    db.scheduled_services.push({
      id: 'v-rec-m',
      service_id: null,
      service_type: 'Mosquito',
      is_recurring: true,
      service_key_snapshot: null,
    });
    const knex = fakeKnex(db);

    await migration.up(knex);

    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito');
    expect(db.scheduled_services[0].service_key_snapshot).toBeNull();
    expect(shortName(db, 'lawn_care_6week')).toBe('Lawn 6-Wk');
  });

  test('down() does not clear service_key_snapshot on visits edited after backfill', async () => {
    const db = seededDb();
    db.scheduled_services.push(
      { id: 'v-unchanged', service_id: null, service_type: 'Mosquito', is_recurring: true, service_key_snapshot: null },
      { id: 'v-linked-later', service_id: null, service_type: 'Mosquito', is_recurring: true, service_key_snapshot: null },
      { id: 'v-retyped-later', service_id: null, service_type: 'Mosquito', is_recurring: true, service_key_snapshot: null },
    );
    const knex = fakeKnex(db);

    await migration.up(knex);
    expect(db.scheduled_services.every((v) => v.service_key_snapshot === 'mosquito_monthly')).toBe(true);

    // Simulate concurrent post-migration edits before rollback.
    db.scheduled_services.find((v) => v.id === 'v-linked-later').service_id = 's-mm';
    db.scheduled_services.find((v) => v.id === 'v-retyped-later').service_type = 'Pest Quarterly';

    await migration.down(knex);

    expect(db.scheduled_services.find((v) => v.id === 'v-unchanged').service_key_snapshot).toBeNull();
    expect(db.scheduled_services.find((v) => v.id === 'v-linked-later').service_key_snapshot).toBe('mosquito_monthly');
    expect(db.scheduled_services.find((v) => v.id === 'v-retyped-later').service_key_snapshot).toBe('mosquito_monthly');
  });

  test('seasonal_feb_oct Mosquito visits are neither backfilled nor resolved to mosquito_monthly', async () => {
    const db = seededDb();
    db.scheduled_services.push(
      { id: 'v-monthly', service_id: null, service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'monthly', service_key_snapshot: null },
      { id: 'v-seasonal', service_id: null, service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'seasonal_feb_oct', service_key_snapshot: null },
    );
    const knex = fakeKnex(db);

    await migration.up(knex);

    expect(db.scheduled_services.find((v) => v.id === 'v-monthly').service_key_snapshot).toBe('mosquito_monthly');
    expect(db.scheduled_services.find((v) => v.id === 'v-seasonal').service_key_snapshot).toBeNull();

    // Direct pattern passed on row: seasonal must stay unresolved.
    const seasonalDirect = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'seasonal_feb_oct' },
      knex,
    );
    expect(seasonalDirect.serviceKey).toBeNull();

    // Caller omitted recurring_pattern from projection: reload reads it from DB and keeps seasonal unresolved.
    const seasonalReloaded = await profiles.resolveCompletionProfileForScheduledService(
      { id: 'v-seasonal', service_id: null, service_type: 'Mosquito', is_recurring: true, service_key_snapshot: null },
      knex,
    );
    expect(seasonalReloaded.serviceKey).toBeNull();

    const monthlyResolved = await profiles.resolveCompletionProfileForScheduledService(
      { service_type: 'Mosquito', is_recurring: true, recurring_pattern: 'monthly' },
      knex,
    );
    expect(monthlyResolved.serviceKey).toBe('mosquito_monthly');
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
            // Concurrent admin edit changes mosquito_one_time before our UPDATE lands.
            db.services.find((r) => r.service_key === 'mosquito_one_time').short_name = 'Admin Renamed Mosquito';
          }
          return origUpdate(patch, returning);
        };
      }
      return q;
    };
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

    // Mosquito group rolled back cleanly; Lawn group still succeeded.
    expect(shortName(db, 'mosquito_monthly')).toBe('Mosquito');
    expect(shortName(db, 'mosquito_one_time')).toBe('Mosquito');
    expect(shortName(db, 'lawn_care_6week')).toBe('Lawn 6-Wk');
    const state = JSON.parse(db.system_settings.find((r) => r.key === STATE_KEY).value);
    expect(state.changed.map((c) => c.key)).not.toContain('mosquito_monthly');
    expect(state.changed).toHaveLength(5);
  });
});
