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

  test('buildCallbackPhotoAnchor ignores routine before photos on non-callback stops and redacts codes/phones from summaries', async () => {
    const routineConn = makeFakeKnex({
      scheduled_services: [
        { id: 'visit-ok', customer_id: 'cust-2', status: 'completed', scheduled_date: '2026-12-01', service_record_id: 'rec-ok', notes: 'Quarterly exterior perimeter' },
      ],
      service_photos: [
        { id: 'p-before', service_record_id: 'rec-ok', photo_type: 'before', caption: 'Front yard gate check' },
      ],
      scheduled_service_photo_staging: [],
    });
    const routine = await buildCallbackPhotoAnchor(routineConn, { id: 'visit-next', customer_id: 'cust-2' });
    expect(routine.hasPriorCallback).toBe(false);

    const sensitiveConn = makeFakeKnex({
      scheduled_services: [
        {
          id: 'visit-cb', customer_id: 'cust-3', status: 'completed', scheduled_date: '2026-12-05',
          visit_is_callback: true, service_record_id: 'rec-cb',
          notes: 'Callback: gate code 4829# call 941-555-0199 ants near patio',
        },
        { id: 'visit-old', customer_id: 'cust-3', status: 'completed', scheduled_date: '2026-11-01', service_record_id: 'rec-old', notes: 'Routine visit' },
      ],
      service_photos: [
        { id: 'p-cb', service_record_id: 'rec-cb', photo_type: 'issue', caption: 'Lockbox 7741 by rear door 941-555-0199' },
        { id: 'p-unrelated', service_record_id: 'rec-old', photo_type: 'before', caption: 'Unrelated prior front lawn' },
      ],
      scheduled_service_photo_staging: [],
    });
    const sensitive = await buildCallbackPhotoAnchor(sensitiveConn, { id: 'visit-now', customer_id: 'cust-3' });
    expect(sensitive.hasPriorCallback).toBe(true);
    expect(sensitive.priorPhotos.map((p) => p.id)).toEqual(['p-cb']);
    const joined = `${sensitive.lines.join(' ')} ${sensitive.priorPhotos[0].caption}`;
    expect(joined).not.toContain('4829');
    expect(joined).not.toContain('7741');
    expect(joined).not.toContain('941-555-0199');
    expect(sensitive.lines.join(' ')).toContain('Photo anchor (issue):');
  });

  test('buildCallbackPhotoAnchor isolates multi-property visits and keeps issue evidence even after 4+ routine before photos', async () => {
    const multiHomeConn = makeFakeKnex({
      scheduled_services: [
        {
          id: 'visit-home-a', customer_id: 'cust-mp', status: 'completed', scheduled_date: '2026-12-05',
          visit_is_callback: true, service_record_id: 'rec-a', notes: 'Callback at Home A',
          service_address_line1: '100 Main St', service_address_city: 'Sarasota', service_address_zip: '34236',
        },
      ],
      service_photos: [{ id: 'p-a', service_record_id: 'rec-a', photo_type: 'issue', caption: 'Home A ants' }],
      scheduled_service_photo_staging: [],
    });
    const homeB = await buildCallbackPhotoAnchor(multiHomeConn, {
      id: 'visit-home-b', customer_id: 'cust-mp',
      service_address_line1: '200 Gulf Dr', service_address_city: 'Bradenton', service_address_zip: '34217',
    });
    expect(homeB.hasPriorCallback).toBe(false);

    const crowdedConn = makeFakeKnex({
      scheduled_services: [
        { id: 'v-new', customer_id: 'cust-c', status: 'completed', scheduled_date: '2026-12-10', service_record_id: 'rec-new', notes: 'Routine' },
        { id: 'v-old', customer_id: 'cust-c', status: 'completed', scheduled_date: '2026-11-10', service_record_id: 'rec-old', notes: 'Initial check' },
      ],
      service_photos: [
        ...['b1', 'b2', 'b3', 'b4', 'b5'].map((id) => ({ id, service_record_id: 'rec-new', photo_type: 'before', caption: `Routine ${id}` })),
        { id: 'iss-1', service_record_id: 'rec-old', photo_type: 'issue', caption: 'Carpenter ants at soffit' },
      ],
      scheduled_service_photo_staging: [],
    });
    const uncrowded = await buildCallbackPhotoAnchor(crowdedConn, { id: 'v-now', customer_id: 'cust-c' });
    expect(uncrowded.hasPriorCallback).toBe(true);
    expect(uncrowded.priorPhotos.map((p) => p.id)).toEqual(['iss-1']);
    expect(uncrowded.lines.join(' ')).toContain('Carpenter ants at soffit');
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
