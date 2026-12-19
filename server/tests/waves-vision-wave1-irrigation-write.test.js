'use strict';

const mockState = {
  customers: [],
  customer_properties: [],
  property_preferences: [],
  property_preference_overrides: [],
  writes: [],
};

function makeQuery(table, isTrx = false) {
  const filters = [];
  const nullCols = [];
  const apply = () => (mockState[table] || []).filter((row) => {
    for (const f of filters) {
      for (const [k, v] of Object.entries(f)) {
        if (row[k] !== v) return false;
      }
    }
    for (const c of nullCols) {
      if (row[c] != null) return false;
    }
    return true;
  });
  const q = {
    where(arg) {
      if (arg && typeof arg === 'object') filters.push(arg);
      return q;
    },
    whereNull(col) {
      nullCols.push(col);
      return q;
    },
    forShare() { return q; },
    forUpdate() { return q; },
    select() { return Promise.resolve(apply()); },
    first() { return Promise.resolve(apply()[0] || null); },
    update(patch) {
      const rows = apply();
      for (const r of rows) Object.assign(r, patch);
      mockState.writes.push({ op: 'update', table, patch, trx: isTrx, count: rows.length });
      return Promise.resolve(rows.length);
    },
    insert(row) {
      const copy = { id: `${table}-${(mockState[table] || []).length + 1}`, ...row };
      mockState[table].push(copy);
      mockState.writes.push({ op: 'insert', table, row: copy, trx: isTrx });
      return Promise.resolve([copy.id]);
    },
  };
  return q;
}

const makeKnex = (isTrx = false) => {
  const fn = (table) => makeQuery(table, isTrx);
  fn.raw = (sql, bindings = []) => ({ __raw: sql, bindings });
  fn.fn = { now: () => '2026-12-19T05:30:00.000Z' };
  fn.transaction = async (cb) => cb(makeKnex(true));
  return fn;
};

jest.mock('../models/db', () => makeKnex(false));

const {
  executeLawnIrrigationWriteTool,
  cardLines,
  _test,
} = require('../services/intelligence-bar/lawn-irrigation-write-tools');
const AuthorizationContract = require('../services/intelligence-bar/authorization-contract');

const CUST_ID = '11111111-1111-4111-8111-111111111111';
const PROP_PRIMARY = '22222222-2222-4222-8222-222222222221';
const PROP_SECONDARY = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  mockState.customers = [{
    id: CUST_ID,
    first_name: 'Pat',
    last_name: 'Rivera',
    address_line1: '100 Palm Dr',
    address_line2: 'Unit 4B',
    city: 'Bradenton',
    zip: '34202',
    deleted_at: null,
  }];
  mockState.customer_properties = [];
  mockState.property_preferences = [];
  mockState.property_preference_overrides = [];
  mockState.writes = [];
});

describe('update_customer_irrigation (Waves Vision Wave 1)', () => {
  test('preview writes nothing, formats canonical Mon-Sun + spray/drip/rotor, and surfaces full unit/ZIP address on cardLines', async () => {
    const res = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [
        { zone: 1, minutes: 15, label: 'Front' },
        { zone: 2, minutes: 10 },
      ],
      watering_days: ['monday', 'Thu'],
      system_type: ['spray', 'rotor'],
      controller_location: 'Garage west wall',
      rain_sensor: true,
    }, { isAdmin: true });

    expect(res.preview).toBe(true);
    expect(res.property_display).toBe('100 Palm Dr, Unit 4B, Bradenton, 34202');
    expect(res.before.property_address).toBe('100 Palm Dr, Unit 4B, Bradenton, 34202');
    expect(res.would_update.irrigation_zones).toBe(2);
    expect(res.would_update.irrigation_run_minutes).toBeNull();
    expect(res.would_update.irrigation_schedule_notes).toBe('Zone 1 (Front): 15 min, Zone 2: 10 min');
    expect(JSON.parse(res.would_update.watering_days)).toEqual(['Mon', 'Thu']);
    expect(JSON.parse(res.would_update.irrigation_system_type)).toEqual(['spray', 'rotor']);
    expect(mockState.writes).toEqual([]);

    const lines = cardLines('update_customer_irrigation', res);
    expect(lines.map((l) => l.text)).toEqual(expect.arrayContaining([
      'Update irrigation on Pat Rivera',
      'Property: 100 Palm Dr, Unit 4B, Bradenton, 34202',
      'Sends nothing to the customer.',
    ]));
  });

  test('rejects non-canonical head types, invalid weekdays, and zone runtimes stuffed inside schedule_notes', async () => {
    const badHead = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      system_type: ['mp_rotator'],
    }, { isAdmin: true });
    expect(badHead.code).toBe('invalid_irrigation_input');
    expect(badHead.error).toMatch(/spray, drip, or rotor/i);

    const badDay = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      watering_days: ['funday'],
    }, { isAdmin: true });
    expect(badDay.code).toBe('invalid_irrigation_input');

    const zoneInNotes = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 15,
      schedule_notes: 'Zone 3: 30 min',
    }, { isAdmin: true });
    expect(zoneInNotes.code).toBe('invalid_irrigation_input');
    expect(zoneInNotes.error).toMatch(/zone_minutes instead of schedule_notes/i);
  });

  test('materializes untouched zones from uniform run_minutes on partial edit so Zones 2-4 keep 15 min', async () => {
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 4,
      irrigation_run_minutes: 15,
      irrigation_schedule_notes: 'Shady backyard',
    });

    const preview = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 20 }],
    }, { isAdmin: true });

    expect(preview.preview).toBe(true);
    expect(preview.would_update.irrigation_zones).toBe(4);
    expect(preview.would_update.irrigation_run_minutes).toBeNull();
    expect(preview.would_update.irrigation_schedule_notes).toBe('Zone 1: 20 min, Zone 2: 15 min, Zone 3: 15 min, Zone 4: 15 min. Shady backyard');
  });

  test('refuses to corrupt ambiguous free-text zone schedules (e.g. Mon/Thu minutes) unless replace_zones is true, and preserves non-zone remainder on replace_zones', async () => {
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 2,
      irrigation_schedule_notes: 'Mon Zone 1: 15 minutes, Thu Zone 1: 10 minutes',
    });

    const refused = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 2, minutes: 12 }],
    }, { isAdmin: true });
    expect(refused.code).toBe('invalid_irrigation_input');
    expect(refused.error).toMatch(/replace_zones: true/i);

    const replacedAmbiguous = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 15 }, { zone: 2, minutes: 12 }],
      replace_zones: true,
    }, { isAdmin: true });
    expect(replacedAmbiguous.preview).toBe(true);
    expect(replacedAmbiguous.would_update.irrigation_schedule_notes).toBe('Zone 1: 15 min, Zone 2: 12 min');

    // Canonical zones + unrelated instruction: replace_zones without schedule_notes must KEEP the unrelated instruction.
    mockState.property_preferences[0].irrigation_schedule_notes = 'Zone 1: 15 min, Zone 2: 10 min. Skip when windy';
    const keptInstruction = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 18 }],
      replace_zones: true,
    }, { isAdmin: true });
    expect(keptInstruction.preview).toBe(true);
    expect(keptInstruction.would_update.irrigation_schedule_notes).toBe('Zone 1: 18 min. Skip when windy');
  });

  test('refuses uniform run_minutes that conflicts with saved per-zone entries unless replace_zones is true', async () => {
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 2,
      irrigation_run_minutes: null,
      irrigation_schedule_notes: 'Zone 1: 15 min, Zone 2: 10 min. Back yard shaded',
    });

    const refused = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 20,
    }, { isAdmin: true });
    expect(refused.code).toBe('invalid_irrigation_input');
    expect(refused.error).toMatch(/replace_zones: true/i);

    const replaced = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 20,
      replace_zones: true,
    }, { isAdmin: true });
    expect(replaced.preview).toBe(true);
    expect(replaced.would_update.irrigation_run_minutes).toBe(20);
    expect(replaced.would_update.irrigation_schedule_notes).toBe('Back yard shaded');
  });

  test('schedule_notes-only update preserves saved zone entries and rejects combined notes over 500 chars', async () => {
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 2,
      irrigation_schedule_notes: 'Zone 1: 15 min, Zone 2: 10 min',
    });

    const kept = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      schedule_notes: 'Skip on rainy mornings',
    }, { isAdmin: true });
    expect(kept.preview).toBe(true);
    expect(kept.would_update.irrigation_schedule_notes).toBe('Zone 1: 15 min, Zone 2: 10 min. Skip on rainy mornings');

    const tooLong = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      schedule_notes: 'x'.repeat(490),
    }, { isAdmin: true });
    expect(tooLong.code).toBe('invalid_irrigation_input');
    expect(tooLong.error).toMatch(/500 characters/i);
  });

  test('home_move_stamp changes AuthorizationContract.previewFingerprint AND blocks stale commit on move', async () => {
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 4,
      irrigation_run_minutes: 15,
      irrigation_home_changed_at: '2026-11-01T12:00:00.000Z',
    });

    const preview = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 18,
    }, { isAdmin: true });
    expect(preview.preview).toBe(true);
    expect(preview.before.home_move_stamp).toBe('2026-11-01T12:00:00.000Z');
    const fpBefore = AuthorizationContract.previewFingerprint(preview);

    // Simulate a home move landing between preview and confirm -> BOTH AuthorizationContract fingerprint AND commit check must catch it.
    mockState.property_preferences[0].irrigation_home_changed_at = '2026-12-18T12:00:00.000Z';
    const previewAfterMove = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 18,
    }, { isAdmin: true });
    expect(AuthorizationContract.previewFingerprint(previewAfterMove)).not.toBe(fpBefore);

    const drifted = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 18,
      confirmed: true,
      _verified_irrigation_version: preview._version,
    }, { isAdmin: true });
    expect(drifted.failed).toBe(true);
    expect(drifted.code).toBe('preview_changed');
    expect(mockState.writes).toEqual([]);

    const committed = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 18,
      confirmed: true,
      _verified_irrigation_version: previewAfterMove._version,
    }, { isAdmin: true });
    expect(committed.success).toBe(true);
    expect(mockState.property_preferences[0].irrigation_run_minutes).toBe(18);
    expect(mockState.property_preferences[0].irrigation_confirmed_fields.bindings).toEqual([['irrigation_run_minutes']]);
  });

  test('multi-home choices include unit/ZIP and secondary commit writes sparse override without copying primary zones', async () => {
    mockState.customer_properties = [
      { id: PROP_PRIMARY, customer_id: CUST_ID, label: 'Condo A', address_line1: '100 Palm Dr', address_line2: 'Unit 1A', city: 'Bradenton', zip: '34202', is_primary: true, active: true },
      { id: PROP_SECONDARY, customer_id: CUST_ID, label: 'Condo B', address_line1: '100 Palm Dr', address_line2: 'Unit 2B', city: 'Bradenton', zip: '34202', is_primary: false, active: true },
    ];
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 6,
      irrigation_run_minutes: 25,
      irrigation_schedule_notes: 'Zone 1: 25 min, Zone 2: 25 min, Zone 3: 25 min',
    });

    const missingProp = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 15 }],
    }, { isAdmin: true });
    expect(missingProp.code).toBe('property_choice_required');
    expect(missingProp.properties.map((p) => p.address)).toEqual([
      '100 Palm Dr, Unit 1A, Bradenton, 34202',
      '100 Palm Dr, Unit 2B, Bradenton, 34202',
    ]);

    const preview = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      property_id: PROP_SECONDARY,
      zone_minutes: [{ zone: 1, minutes: 15 }],
    }, { isAdmin: true });
    expect(preview.preview).toBe(true);
    expect(preview.property_display).toBe('Condo B (100 Palm Dr, Unit 2B, Bradenton, 34202)');
    expect(preview.would_update.irrigation_zones).toBe(1);
    expect(preview.would_update.irrigation_run_minutes).toBe(15);
    expect(preview.would_update.irrigation_schedule_notes).toBe('Zone 1: 15 min');

    const committed = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      property_id: PROP_SECONDARY,
      zone_minutes: [{ zone: 1, minutes: 15 }],
      confirmed: true,
      _verified_irrigation_version: preview._version,
    }, { isAdmin: true });
    expect(committed.success).toBe(true);
    expect(mockState.property_preferences[0].irrigation_zones).toBe(6);
    const savedOverride = JSON.parse(mockState.property_preference_overrides[0].overrides);
    expect(savedOverride.irrigation_zones).toBe(1);
    expect(savedOverride.irrigation_schedule_notes).toBe('Zone 1: 15 min');
  });

  test('secondary uniform run_minutes clears inherited primary per-zone notes without error', async () => {
    mockState.customer_properties = [
      { id: PROP_PRIMARY, customer_id: CUST_ID, label: 'Main', address_line1: '100 Palm Dr', city: 'Bradenton', zip: '34202', is_primary: true, active: true },
      { id: PROP_SECONDARY, customer_id: CUST_ID, label: 'Rental', address_line1: '200 Bay Rd', city: 'Sarasota', zip: '34231', is_primary: false, active: true },
    ];
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 2,
      irrigation_schedule_notes: 'Zone 1: 20 min, Zone 2: 10 min',
    });

    const preview = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      property_id: PROP_SECONDARY,
      run_minutes: 15,
    }, { isAdmin: true });
    expect(preview.preview).toBe(true);
    expect(preview.would_update.irrigation_run_minutes).toBe(15);
    expect(preview.would_update.irrigation_schedule_notes).toBeNull();
  });

  test('refuses non-admin callers and archived customers', async () => {
    const nonAdmin = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 15,
    }, { isAdmin: false });
    expect(nonAdmin.code).toBe('admin_only');

    mockState.customers[0].deleted_at = '2026-12-01T00:00:00.000Z';
    const archived = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 15,
    }, { isAdmin: true });
    expect(archived.code).toBe('customer_not_found');
    expect(_test.parseExistingZoneNotes('Zone 1: 15 min').map.size).toBe(1);
    expect(_test.parseExistingZoneNotes('Mon Zone 1: 15 minutes').ambiguous).toBe(true);
  });

  test('preserves existing zone label when omitted on partial edit, rejects moved-home partial merge, rejects stale notes vs uniform conflict, rejects zone-count reduction conflict, and requires pinned version on commit', async () => {
    // 1. Preserve existing zone label on partial edit
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 2,
      irrigation_schedule_notes: 'Zone 1 (Front): 15 min, Zone 2 (Back): 10 min',
    });
    const keepLabel = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 20 }],
    }, { isAdmin: true });
    expect(keepLabel.preview).toBe(true);
    expect(keepLabel.would_update.irrigation_schedule_notes).toBe('Zone 1 (Front): 20 min, Zone 2 (Back): 10 min');

    // 2. Reject reducing zones below retained saved zones without replace_zones
    const badReduce = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zones: 1,
    }, { isAdmin: true });
    expect(badReduce.code).toBe('invalid_irrigation_input');
    expect(badReduce.error).toMatch(/replace_zones: true/i);

    // 3. Reject partial edit when saved notes (15/10) conflict with saved uniform run_minutes (30)
    mockState.property_preferences[0].irrigation_run_minutes = 30;
    const conflictSaved = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 22 }],
    }, { isAdmin: true });
    expect(conflictSaved.code).toBe('invalid_irrigation_input');
    expect(conflictSaved.error).toMatch(/conflict/i);

    // 4. Reject partial zone merge on a moved home until replace_zones: true
    mockState.property_preferences[0] = {
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 4,
      irrigation_run_minutes: 15,
      irrigation_home_changed_at: '2026-12-01T12:00:00.000Z',
    };
    const movedMerge = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 20 }],
    }, { isAdmin: true });
    expect(movedMerge.code).toBe('invalid_irrigation_input');
    expect(movedMerge.error).toMatch(/Home address changed/i);

    // 5. Commit without _verified_irrigation_version pin must refuse
    const noPin = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      run_minutes: 15,
      confirmed: true,
    }, { isAdmin: true });
    expect(noPin.failed).toBe(true);
    expect(noPin.code).toBe('preview_required');
  });

  test('round-trips comma and period labels cleanly on partial edits, rejects paren labels, and reconciles saved zone entries on replace_zones zone-count updates', async () => {
    // Reject parentheses in zone labels so serialization grammar stays unambiguous.
    const badParen = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 15, label: 'Front (oak)' }],
    }, { isAdmin: true });
    expect(badParen.code).toBe('invalid_irrigation_input');
    expect(badParen.error).toMatch(/parentheses/i);

    // Save labels containing commas and ". ", then perform a partial Zone 2 edit -> Zone 1 label must survive!
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 2,
      irrigation_schedule_notes: 'Zone 1 (Front, side. West): 15 min, Zone 2 (Back, pool): 10 min. Skip when windy',
    });
    const partial = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 2, minutes: 12 }],
    }, { isAdmin: true });
    expect(partial.preview).toBe(true);
    expect(partial.would_update.irrigation_schedule_notes).toBe(
      'Zone 1 (Front, side. West): 15 min, Zone 2 (Back, pool): 12 min. Skip when windy',
    );

    // Reducing zones with replace_zones: true and NO replacement schedule must refuse instead of leaving orphan Zone 2.
    const orphan = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zones: 1,
      replace_zones: true,
    }, { isAdmin: true });
    expect(orphan.code).toBe('invalid_irrigation_input');
    expect(orphan.error).toMatch(/reconciled/i);

    // Passing zones: 1 + run_minutes: 15 + replace_zones: true even when all saved zones were 15 min clears old per-zone notes while keeping remainder.
    mockState.property_preferences[0].irrigation_schedule_notes = 'Zone 1: 15 min, Zone 2: 15 min. Skip when windy';
    const uniformReplace = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zones: 1,
      run_minutes: 15,
      replace_zones: true,
    }, { isAdmin: true });
    expect(uniformReplace.preview).toBe(true);
    expect(uniformReplace.would_update.irrigation_zones).toBe(1);
    expect(uniformReplace.would_update.irrigation_run_minutes).toBe(15);
    expect(uniformReplace.would_update.irrigation_schedule_notes).toBe('Skip when windy');

    // Empty schedule_notes with replace_zones: true clears saved per-zone notes to null instead of skipping.
    const emptyClear = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zones: 1,
      replace_zones: true,
      schedule_notes: '',
    }, { isAdmin: true });
    expect(emptyClear.preview).toBe(true);
    expect(emptyClear.would_update.irrigation_zones).toBe(1);
    expect(emptyClear.would_update.irrigation_schedule_notes).toBeNull();
  });

  test('allows subsequent partial zone edits after establishing a moved home schedule via replace_zones: true', async () => {
    mockState.property_preferences.push({
      customer_id: CUST_ID,
      irrigation_system: true,
      irrigation_zones: 4,
      irrigation_run_minutes: 15,
      irrigation_home_changed_at: '2026-12-01T12:00:00.000Z',
      irrigation_confirmed_fields: JSON.stringify([]),
    });

    const fullPreview = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 18 }, { zone: 2, minutes: 12 }],
      replace_zones: true,
    }, { isAdmin: true });
    expect(fullPreview.preview).toBe(true);

    const committed = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 18 }, { zone: 2, minutes: 12 }],
      replace_zones: true,
      confirmed: true,
      _verified_irrigation_version: fullPreview._version,
    }, { isAdmin: true });
    expect(committed.success).toBe(true);
    // Commit marks irrigation_schedule_established without forging customer sizing confirmation.
    expect(mockState.property_preferences[0].irrigation_confirmed_fields.bindings[0]).toBe('["irrigation_schedule_established"]');

    // Simulate Postgres storing the resulting JSONB array, then run a partial Zone 1 edit without replace_zones.
    mockState.property_preferences[0].irrigation_confirmed_fields = JSON.stringify(['irrigation_schedule_established']);
    const followUp = await executeLawnIrrigationWriteTool('update_customer_irrigation', {
      customer_id: CUST_ID,
      zone_minutes: [{ zone: 1, minutes: 22 }],
    }, { isAdmin: true });
    expect(followUp.preview).toBe(true);
    expect(followUp.would_update.irrigation_schedule_notes).toBe('Zone 1: 22 min, Zone 2: 12 min');
  });
});
