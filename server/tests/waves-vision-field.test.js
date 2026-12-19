const {
  buildCallbackPhotoAnchor,
  listPovTrainingStandards,
  pickRandomAuditStops,
} = require('../services/waves-vision-field');

function makeFakeKnex(tables) {
  return function conn(tableName) {
    const state = { rows: [...(tables[tableName] || [])] };
    const api = {
      leftJoin() { return api; },
      where(colOrObj, opOrVal, maybeVal) {
        if (typeof colOrObj === 'object' && colOrObj !== null) {
          state.rows = state.rows.filter((r) => Object.entries(colOrObj).every(([k, v]) => r[k] === v));
        } else if (maybeVal !== undefined) {
          const key = colOrObj.split('.').pop();
          if (opOrVal === '>=') state.rows = state.rows.filter((r) => String(r[key] || '') >= String(maybeVal));
          else state.rows = state.rows.filter((r) => r[key] === maybeVal);
        } else {
          const key = colOrObj.split('.').pop();
          state.rows = state.rows.filter((r) => r[key] === opOrVal);
        }
        return api;
      },
      whereNot(col, val) {
        const key = col.split('.').pop();
        state.rows = state.rows.filter((r) => r[key] !== val);
        return api;
      },
      whereIn(col, vals) {
        const key = col.split('.').pop();
        state.rows = state.rows.filter((r) => vals.includes(r[key]));
        return api;
      },
      orderBy() { return api; },
      limit(n) { state.rows = state.rows.slice(0, n); return api; },
      select() { return Promise.resolve(state.rows); },
      count() { return { first: () => Promise.resolve({ count: state.rows.length }) }; },
    };
    return api;
  };
}

describe('waves-vision-field Phase 1 helpers', () => {
  test('buildCallbackPhotoAnchor surfaces prior callback photo via real is_callback column and warns until after-photo is staged', async () => {
    const conn = makeFakeKnex({
      scheduled_services: [
        {
          id: 'visit-prev', customer_id: 'cust-1', status: 'completed',
          scheduled_date: '2026-12-05', visit_is_callback: true, record_is_callback: true,
          notes: 'Callback: ghost ants under kitchen sink',
          service_record_id: 'rec-prev', technician_notes: 'Baited kitchen window',
        },
      ],
      service_photos: [
        { id: 'p-1', service_record_id: 'rec-prev', photo_type: 'issue', caption: 'Ant trail at rear patio door', captured_at: '2026-12-05T15:00:00Z' },
      ],
      scheduled_service_photo_staging: [],
    });

    const res = await buildCallbackPhotoAnchor(conn, { id: 'visit-now', customer_id: 'cust-1' });
    expect(res.hasPriorCallback).toBe(true);
    expect(res.historyUnavailable).toBe(false);
    expect(res.priorPhotos).toHaveLength(1);
    expect(res.requiresAfterPhotoWarning).toBe(true);
    expect(res.lines.join(' ')).toContain('Reminder: capture a matching after-proof photo');
  });

  test('buildCallbackPhotoAnchor detects completedServiceKey re-service and clears warning when after-proof photo is staged', async () => {
    const conn = makeFakeKnex({
      scheduled_services: [
        {
          id: 'visit-prev', customer_id: 'cust-1', status: 'completed',
          scheduled_date: '2026-12-05', service_record_id: 'rec-prev',
          service_data: { completedServiceKey: 'pest_re_service' },
        },
      ],
      service_photos: [],
      scheduled_service_photo_staging: [{ scheduled_service_id: 'visit-now', photo_type: 'after' }],
    });
    const res = await buildCallbackPhotoAnchor(conn, { id: 'visit-now', customer_id: 'cust-1' });
    expect(res.hasPriorCallback).toBe(true);
    expect(res.requiresAfterPhotoWarning).toBe(false);
  });

  test('buildCallbackPhotoAnchor reports historyUnavailable on query failure instead of claiming no prior callback', async () => {
    const failingConn = () => ({
      leftJoin() { return this; },
      where() { return this; },
      whereNot() { return this; },
      orderBy() { return this; },
      limit() { return this; },
      select() { return Promise.reject(new Error('db read error')); },
    });
    const res = await buildCallbackPhotoAnchor(failingConn, { id: 'visit-now', customer_id: 'cust-1' });
    expect(res.hasPriorCallback).toBe(false);
    expect(res.historyUnavailable).toBe(true);
    expect(res.lines.join(' ')).toMatch(/could not be read/i);
  });

  test('listPovTrainingStandards returns only admin-tagged POV training entries', async () => {
    const conn = makeFakeKnex({
      audit_log: [
        { id: 'a1', action: 'tech_field_tip_flagged', resource_id: 'f1', metadata: { kind: 'pov_training', serviceType: 'lawn', label: 'St. Augustine edge check', note: 'Check curb line for chinch bugs', photoMediaId: 'm1' } },
        { id: 'a2', action: 'tech_field_tip_flagged', resource_id: 'f2', metadata: { kind: 'ask_adam', note: 'Not a POV standard' } },
      ],
    });
    const lawn = await listPovTrainingStandards(conn, { serviceType: 'lawn' });
    expect(lawn).toHaveLength(1);
    expect(lawn[0].photoMediaId).toBe('m1');
  });

  test('pickRandomAuditStops deterministically selects 3 stops and flags Damage Shield photos', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const conn = makeFakeKnex({
      scheduled_services: ['v1', 'v2', 'v3', 'v4', 'v5'].map((id) => ({
        id, technician_id: 'tech-matt', status: 'completed', scheduled_date: today,
        service_type: 'pest', service_record_id: `rec-${id}`, technician_notes: `Completed ${id}`,
      })),
      service_photos: [
        { id: 'ph1', service_record_id: 'rec-v1', photo_type: 'before', caption: '[Arrival Damage Shield] Torn pool screen' },
        { id: 'ph2', service_record_id: 'rec-v2', photo_type: 'before', caption: '[Arrival Damage Shield] Broken sprinkler head' },
        { id: 'ph3', service_record_id: 'rec-v3', photo_type: 'before', caption: '[Arrival Damage Shield] Dead turf corner' },
        { id: 'ph4', service_record_id: 'rec-v4', photo_type: 'before', caption: '[Arrival Damage Shield] Cracked paver' },
        { id: 'ph5', service_record_id: 'rec-v5', photo_type: 'before', caption: '[Arrival Damage Shield] Open side gate' },
      ],
    });
    const pickedA = await pickRandomAuditStops(conn, { technicianId: 'tech-matt', count: 3, seed: '2027-01-15' });
    const pickedB = await pickRandomAuditStops(conn, { technicianId: 'tech-matt', count: 3, seed: '2027-01-15' });
    expect(pickedA).toHaveLength(3);
    expect(pickedA.map((s) => s.visitId)).toEqual(pickedB.map((s) => s.visitId));
    expect(pickedA.every((s) => s.hasDamageShield)).toBe(true);
  });
});
