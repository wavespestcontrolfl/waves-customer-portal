const mockS3Send = jest.fn();

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send })),
  PutObjectCommand: jest.fn((input) => ({ _cmd: 'PutObject', input })),
  DeleteObjectCommand: jest.fn((input) => ({ _cmd: 'DeleteObject', input })),
  GetObjectCommand: jest.fn((input) => ({ _cmd: 'GetObject', input })),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(async () => 'https://signed.example/outline.png'),
}));

const featureGates = require('../config/feature-gates');
const config = require('../config');
const { deleteS3KeyIfUnreferenced } = require('../services/treatment-zone-maps');
const {
  classifyOutlineFamily,
  canonicalAddressMatches,
  isHandSavedOutlineRow,
  isManualSourceOutlineRow,
  isReusedTreatmentZoneRow,
  hasConfirmedExteriorEvidence,
  findReusablePropertyOutline,
  findReusablePropertyOutlineSummary,
  freezeReusableOutlineForVisit,
  applyCompletionOutlineReuse,
} = require('../services/outline-reuse');

const VALID_POINTS = [
  { px: { x: 10, y: 10 }, latLng: { lat: 27.3, lng: -82.5 } },
  { px: { x: 90, y: 10 }, latLng: { lat: 27.3, lng: -82.51 } },
  { px: { x: 90, y: 90 }, latLng: { lat: 27.31, lng: -82.51 } },
];

function applyFilters(rows, state) {
  return rows.filter((row) => {
    for (const [col, op, val] of state.filters) {
      const bare = col.includes('.') ? col.split('.')[1] : col;
      const actual = row[col] !== undefined ? row[col] : row[bare];
      if (op === '=' && actual !== val) {
        if (state.orNull?.includes(col) && actual == null) continue;
        return false;
      }
      if (op === '<>' && actual === val) return false;
      if (op === '<' && String(actual || '') >= String(val || '')) return false;
    }
    for (const col of state.notNull || []) {
      const bare = col.includes('.') ? col.split('.')[1] : col;
      const actual = row[col] !== undefined ? row[col] : row[bare];
      if (actual == null) return false;
    }
    if (state.manualOnly) {
      const key = String(row.snapshot_s3_key || '');
      if (!row.scheduled_service_id || !key.includes(`/${row.scheduled_service_id}/`)) return false;
    }
    for (const col of state.isNull) {
      const bare = col.includes('.') ? col.split('.')[1] : col;
      const actual = row[col] !== undefined ? row[col] : row[bare];
      if (actual != null) return false;
    }
    if (state.whereIn) {
      const [col, vals] = state.whereIn;
      const bare = col.includes('.') ? col.split('.')[1] : col;
      const actual = row[col] !== undefined ? row[col] : row[bare];
      if (!vals.includes(actual)) return false;
    }
    return true;
  });
}

function makeFakeKnex(tables = {}, { onForShare = null } = {}) {
  const inserts = [];
  let forShareLocks = 0;
  const fn = (tableName) => {
    const bare = tableName.split(' ')[0];
    const rows = tables[bare] || [];
    const state = { filters: [], isNull: [], notNull: [], orNull: [], whereIn: null, locked: false, manualOnly: false, limitVal: null };
    const q = {
      join() { return q; },
      where(col, op, val) {
        if (typeof col === 'function') { col(q); return q; }
        if (typeof col === 'object') Object.entries(col).forEach(([k, v]) => state.filters.push([k, '=', v]));
        else if (val === undefined) state.filters.push([col, '=', op]);
        else state.filters.push([col, op, val]);
        return q;
      },
      orWhere() { return q; },
      orWhereNull(col) { state.orNull.push(col); return q; },
      whereNull(col) { state.isNull.push(col); return q; },
      whereNotNull(col) { state.notNull.push(col); return q; },
      whereRaw(sql) { if (String(sql).includes('snapshot_s3_key')) state.manualOnly = true; return q; },
      whereIn(col, vals) { state.whereIn = [col, vals]; return q; },
      orderBy() { return q; },
      orderByRaw() { return q; },
      limit(n) { state.limitVal = n; return q; },
      forShare() {
        forShareLocks += 1;
        state.locked = true;
        return q;
      },
      select() {
        const filtered = applyFilters(rows, state);
        return Promise.resolve(state.limitVal ? filtered.slice(0, state.limitVal) : filtered);
      },
      first() {
        const hit = applyFilters(rows, state)[0] || null;
        if (state.locked && onForShare) return Promise.resolve(onForShare(hit));
        return Promise.resolve(hit);
      },
      insert(rec) {
        inserts.push({ table: bare, rec });
        return {
          onConflict() {
            return {
              ignore() {
                return {
                  returning() {
                    return Promise.resolve([{ id: 'frozen-1', ...rec, updated_at: '2026-12-15T12:00:00Z' }]);
                  },
                };
              },
            };
          },
        };
      },
    };
    return q;
  };
  fn.fn = { now: () => '2026-12-15T12:00:00Z' };
  fn.transaction = async (cb) => cb(fn);
  fn._inserts = inserts;
  fn._forShareLocks = () => forShareLocks;
  return fn;
}

describe('GATE_OUTLINE_REUSE gate reader', () => {
  const prev = process.env.GATE_OUTLINE_REUSE;
  afterEach(() => {
    if (prev === undefined) delete process.env.GATE_OUTLINE_REUSE;
    else process.env.GATE_OUTLINE_REUSE = prev;
  });

  test('stays dark (false) by default and reads strictly === "true"', () => {
    delete process.env.GATE_OUTLINE_REUSE;
    expect(featureGates.outlineReuseLive()).toBe(false);
    expect(featureGates.outlineReuseLive({ GATE_OUTLINE_REUSE: '1' })).toBe(false);
    expect(featureGates.outlineReuseLive({ GATE_OUTLINE_REUSE: 'true' })).toBe(true);
  });
});

describe('outline-reuse fail-closed classification, provenance, and evidence rules', () => {
  test('maps only pest, lawn, and mosquito families and hard-excludes callbacks/interior/specialty lanes', () => {
    expect(classifyOutlineFamily({ serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly' })).toBe('pest');
    expect(classifyOutlineFamily({ serviceType: '6-Week Lawn Care', serviceKey: 'lawn_care_6_week' })).toBe('lawn');
    expect(classifyOutlineFamily({ serviceType: 'Monthly Mosquito Control', serviceKey: 'mosquito_monthly' })).toBe('mosquito');

    expect(classifyOutlineFamily({ serviceType: 'Pest Re-Service', serviceKey: 'pest_re_service' })).toBeNull();
    expect(classifyOutlineFamily({ serviceType: 'Callback Visit' })).toBeNull();
    expect(classifyOutlineFamily({ serviceType: 'Bed Bug Treatment', findingsType: 'bed_bug' })).toBeNull();
    expect(classifyOutlineFamily({ serviceType: 'Termite Bait Station Check', findingsType: 'termite_bait_station' })).toBeNull();
    expect(classifyOutlineFamily({ serviceType: 'Rodent Trapping', findingsType: 'rodent_trapping' })).toBeNull();
    expect(classifyOutlineFamily({ serviceType: 'Mosquito Misting System Refill', serviceKey: 'mosquito_misting_refill' })).toBeNull();
    expect(classifyOutlineFamily({ serviceType: 'Bee / Wasp Removal', serviceKey: 'bee_wasp_removal' })).toBeNull();
    expect(classifyOutlineFamily({ serviceType: 'Tree & Shrub Care' })).toBeNull();
  });

  test('requires affirmative exterior evidence using camelCase product fields and treatmentApplied protocol scopes', () => {
    // Missing/unrecognized product location on pest MUST fail closed
    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: [],
      products: [{ productId: 'p1' }],
      notes: 'Visited home.',
    }).ok).toBe(false);

    // Patio-only, garage-only, or cross-product interior broadcast + exterior bait MUST fail closed
    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Patio'],
      products: [{ productId: 'p1', applicationMethod: 'broadcast_spray', applicationArea: 'Patio' }],
      notes: 'Broadcast sprayed patio.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Interior Kitchen', 'Exterior'],
      products: [
        { productId: 'p1', applicationMethod: 'broadcast_spray', applicationArea: 'Interior Kitchen' },
        { productId: 'p2', applicationMethod: 'bait_placement', applicationArea: 'Exterior' },
      ],
      notes: 'Interior spray and exterior bait.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Garage'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Garage' }],
      notes: 'Treated garage.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Outside'],
      products: [{ productId: 'p1', applicationMethod: 'spot_treatment', applicationArea: 'Outside' }],
      notes: 'Spot treated ant mound.',
    }).ok).toBe(false);

    // Exterior area selection alone with zero products & treatmentApplied:false MUST fail closed
    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Exterior Perimeter'],
      protocolActionScopes: [{ label: 'Inspected perimeter', scope: 'exterior', treatmentApplied: false }],
      products: [],
      notes: 'Inspected outside.',
    }).ok).toBe(false);

    // Lawn / mosquito spot treatment MUST fail closed even with yard locations
    expect(hasConfirmedExteriorEvidence({
      family: 'lawn',
      completionAreas: ['Front yard', 'Back yard'],
      products: [{ productId: 'p1', applicationMethod: 'spot_treatment', areaPlaces: ['Front yard'] }],
      notes: 'Spot sprayed weeds.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'lawn',
      completionAreas: ['Front yard'],
      products: [{ productId: 'p1', applicationMethod: 'broadcast_spray', applicationArea: 'Front yard' }],
      notes: 'Treated front yard only.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'lawn',
      completionAreas: ['Front yard', 'Back yard'],
      propertyServiceArea: { kind: 'lawn', treatedSqft: 2500, explicitVisitArea: true },
      products: [{ productId: 'p1', applicationMethod: 'granular_broadcast', applicationArea: 'Front yard, Back yard' }],
      notes: 'Treated narrowed visit area.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'lawn',
      completionAreas: ['Front yard', 'Back yard', 'Side yards'],
      propertyServiceArea: { kind: 'lawn', treatedSqft: 5000 },
      products: [{ productId: 'p1', applicationMethod: 'broadcast_spray', areaValue: 1000, applicationArea: 'Front yard, Back yard, Side yards' }],
      notes: 'Treated 1000 sqft section.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'lawn',
      completionAreas: ['Front yard', 'Back yard', 'Side yards'],
      products: [{ productId: 'p1', applicationMethod: 'granular_broadcast', applicationArea: 'Front yard, Back yard, Side yards' }],
      notes: 'Applied granular fertilizer.',
    }).ok).toBe(true);

    expect(hasConfirmedExteriorEvidence({
      family: 'mosquito',
      completionAreas: ['Yard'],
      products: [{ productId: 'p1', applicationMethod: 'spot_treatment', applicationArea: 'Yard' }],
      notes: 'Spot treated.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'mosquito',
      completionAreas: ['Back yard'],
      products: [{ productId: 'p1', applicationMethod: 'fog_ulv', applicationArea: 'Back yard' }],
      notes: 'Treated back yard only.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'mosquito',
      completionAreas: ['Back yard'],
      products: [{ productId: 'p1', applicationMethod: 'fog_ulv', applicationArea: 'Back yard' }],
      notes: 'Fogged mosquitoes.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'mosquito',
      completionAreas: ['Fence line / yard edge'],
      products: [{ productId: 'p1', applicationMethod: 'fog_ulv', applicationArea: 'Fence line / yard edge' }],
      notes: 'Treated fence line.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Inside', 'Garage'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray' }],
      notes: 'Treated inside and garage.',
    })).toEqual({ ok: false, reason: 'interior_only_areas' });

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Baseboards', 'Wall voids'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray' }],
      notes: 'Treated baseboards.',
    })).toEqual({ ok: false, reason: 'interior_only_areas' });

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Patio'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray' }],
      notes: 'Treated patio.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Inside', 'Outside'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray' }],
      notes: 'Treated inside and outside.',
    }).ok).toBe(true);

    expect(hasConfirmedExteriorEvidence({
      family: 'mosquito',
      completionAreas: ['Yard'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Yard' }],
      notes: 'Perimeter spray.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'mosquito',
      completionAreas: ['Property perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'fog_ulv', applicationArea: 'Property perimeter' }],
      notes: 'Fogged perimeter.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'mosquito',
      completionAreas: ['Yard'],
      products: [{ productId: 'p1', applicationMethod: 'fog_ulv', applicationArea: 'Yard' }],
      notes: 'Fogged yard perimeter.',
    }).ok).toBe(true);

    // camelCase applicationArea confirms exterior with perimeter_spray
    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: [],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      notes: 'Treated foundation.',
    }).ok).toBe(true);

    // Object protocolActionScopes require scope='exterior' AND treatmentApplied=true
    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: [],
      protocolActionScopes: [{ label: 'Inspected perimeter', scope: 'exterior', treatmentApplied: false }],
      products: [],
      notes: 'Checked exterior.',
    }).ok).toBe(false);

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: [],
      protocolActionScopes: [{ label: 'Treated perimeter', scope: 'exterior', treatmentApplied: true }],
      products: [],
      notes: 'Applied barrier.',
    }).ok).toBe(true);

    // Locked-gate & interior-only still fail closed
    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationArea: 'Exterior' }],
      notes: 'Gate was locked, could not access backyard.',
    })).toEqual({ ok: false, reason: 'locked_or_interior_note' });

    expect(hasConfirmedExteriorEvidence({
      family: 'pest',
      completionAreas: ['Kitchen', 'Bathroom'],
      products: [{ productId: 'p1', applicationArea: 'Interior Kitchen' }],
      notes: 'Treated kitchen cracks.',
    })).toEqual({ ok: false, reason: 'interior_only_areas' });

    expect(hasConfirmedExteriorEvidence({
      family: 'lawn',
      completionAreas: [],
      products: [],
      notes: 'Walked property only.',
    }).ok).toBe(false);
  });

  test('rejects interior mode, missing snapshots, cross-family modes, and copied (non-manual) source rows', () => {
    const manualBase = {
      scheduled_service_id: 's1',
      snapshot_s3_key: 'service-photos/treatment-zones/s1/map.png',
      path_points: VALID_POINTS,
      closed_loop: true,
    };
    expect(isHandSavedOutlineRow({ ...manualBase, capture_mode: 'interior' }, 'pest')).toBe(false);
    expect(isHandSavedOutlineRow({ ...manualBase, capture_mode: 'lawn' }, 'pest')).toBe(false);
    expect(isHandSavedOutlineRow({ ...manualBase, capture_mode: 'perimeter' }, 'lawn')).toBe(false);
    expect(isHandSavedOutlineRow({ ...manualBase, capture_mode: 'perimeter' }, 'pest')).toBe(true);
    expect(isManualSourceOutlineRow({ ...manualBase, capture_mode: 'perimeter' }, 'pest')).toBe(true);
    // Automatic copy on s2 referencing s1's snapshot cannot become a source outline and flags as reused
    const copiedRow = { ...manualBase, scheduled_service_id: 's2', capture_mode: 'perimeter' };
    expect(isManualSourceOutlineRow(copiedRow, 'pest')).toBe(false);
    expect(isReusedTreatmentZoneRow({ ...manualBase, capture_mode: 'perimeter' })).toBe(false);
    expect(isReusedTreatmentZoneRow(copiedRow)).toBe(true);
  });
});

describe('canonical address matching, locking, and completion freeze (GATE_OUTLINE_REUSE)', () => {
  const prevGate = process.env.GATE_OUTLINE_REUSE;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_OUTLINE_REUSE;
    else process.env.GATE_OUTLINE_REUSE = prevGate;
  });

  test('verifies canonical street, suffix, unit, and locality on both property_id and legacy matches', async () => {
    const target = { address_line1: '123 Palm Avenue', address_line2: null, city: 'Sarasota', state: 'FL', zip: '34232' };
    expect(canonicalAddressMatches('123 Palm Ave, Sarasota, FL 34232', target)).toBe(true);
    // Customer 360 desktop outliner formats addresses with a comma between state and ZIP
    expect(canonicalAddressMatches('123 Palm Ave, Sarasota, FL, 34232', target)).toBe(true);
    expect(canonicalAddressMatches('123 Palm St, Sarasota, FL 34232', target)).toBe(false);
    expect(canonicalAddressMatches('123 Palm Ave, Apt 4, Sarasota, FL 34232', target)).toBe(false);
    expect(canonicalAddressMatches('123 Palm Ave', target)).toBe(false); // missing locality
    expect(canonicalAddressMatches('123 Palm Ave', { address_line1: '123 Palm Ave' })).toBe(false); // both missing locality
    expect(canonicalAddressMatches('123 Palm Ave, Sarasota', { address_line1: '123 Palm Ave', zip: '34232' })).toBe(false); // incomparable locality
    expect(canonicalAddressMatches('123 Palm Ave, Bradenton, FL 34205', target)).toBe(false);

    // Moved customer whose primary property_id was updated IN PLACE must NOT inherit the old house map
    const oldHomeRow = {
      id: 'tz-old-home',
      scheduled_service_id: 'svc-old',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      status: 'completed',
      service_type: 'Quarterly Pest Control',
      scheduled_date: '2026-09-01',
      address: '123 Palm Ave, Sarasota, FL 34232',
      capture_mode: 'perimeter',
      snapshot_s3_key: 'service-photos/treatment-zones/svc-old/map.png',
      path_points: VALID_POINTS,
      closed_loop: true,
      linear_ft: 210,
    };
    const movedInPlaceKnex = makeFakeKnex({
      treatment_zone_maps: [oldHomeRow],
      customer_properties: [
        { id: 'prop-1', customer_id: 'cust-1', active: true, address_line1: '777 Pine St', city: 'Sarasota', state: 'FL', zip: '34232' },
      ],
    });
    expect(await findReusablePropertyOutline({
      knex: movedInPlaceKnex,
      scheduledService: { id: 'svc-new', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15' },
      family: 'pest',
    })).toBeNull();

    // Multi-home customer cannot match legacy property_id IS NULL row
    const legacyRow = { ...oldHomeRow, property_id: null };
    const multiHomeKnex = makeFakeKnex({
      treatment_zone_maps: [legacyRow],
      customer_properties: [
        { id: 'prop-1', customer_id: 'cust-1', active: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232' },
        { id: 'prop-2', customer_id: 'cust-1', active: true, address_line1: '999 Oak Rd', city: 'Sarasota', state: 'FL', zip: '34232' },
      ],
    });
    expect(await findReusablePropertyOutline({
      knex: multiHomeKnex,
      scheduledService: { id: 'svc-new', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15' },
      family: 'pest',
    })).toBeNull();

    // Stamped appointment address conflicting with linked property address MUST fail closed
    const stampedConflictKnex = makeFakeKnex({
      treatment_zone_maps: [oldHomeRow],
      customer_properties: [{ id: 'prop-1', customer_id: 'cust-1', active: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232' }],
    });
    expect(await findReusablePropertyOutline({
      knex: stampedConflictKnex,
      scheduledService: {
        id: 'svc-new', customer_id: 'cust-1', property_id: 'prop-1',
        service_address_line1: '777 Pine St', service_address_city: 'Sarasota', service_address_state: 'FL', service_address_zip: '34232',
        service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15',
      },
      family: 'pest',
    })).toBeNull();

    // Callback source outline with regular pest label must NEVER be reused as a source
    const callbackSrcKnex = makeFakeKnex({
      treatment_zone_maps: [{ ...oldHomeRow, is_callback: true }],
      customer_properties: [{ id: 'prop-1', customer_id: 'cust-1', active: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232' }],
    });
    expect(await findReusablePropertyOutline({
      knex: callbackSrcKnex,
      scheduledService: { id: 'svc-new', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15' },
      family: 'pest',
    })).toBeNull();

    // 20 newer manual lawn outlines must NOT hide an older eligible pest outline behind LIMIT 15
    const twentyLawnMaps = Array.from({ length: 20 }, (_, i) => ({
      ...oldHomeRow,
      id: `tz-lawn-${i}`,
      scheduled_service_id: `svc-lawn-${i}`,
      service_type: 'Monthly Lawn Care Service',
      capture_mode: 'lawn_highlight',
      snapshot_s3_key: `service-photos/treatment-zones/svc-lawn-${i}/map.png`,
      scheduled_date: '2026-11-15',
    }));
    const mixedFamiliesKnex = makeFakeKnex({
      treatment_zone_maps: [...twentyLawnMaps, oldHomeRow],
      customer_properties: [{ id: 'prop-1', customer_id: 'cust-1', active: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232' }],
    });
    const foundPastOtherFamily = await findReusablePropertyOutline({
      knex: mixedFamiliesKnex,
      scheduledService: { id: 'svc-new', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15' },
      family: 'pest',
    });
    expect(foundPastOtherFamily?.sourceRow.scheduled_service_id).toBe('svc-old');

    // 20 newer copied rows must NOT hide the original manual trace behind LIMIT 15
    const twentyCopies = Array.from({ length: 20 }, (_, i) => ({
      ...oldHomeRow, id: `tz-copy-${i}`, scheduled_service_id: `svc-copy-${i}`, scheduled_date: '2026-11-01',
    }));
    const manyCopiesKnex = makeFakeKnex({
      treatment_zone_maps: [...twentyCopies, oldHomeRow],
      customer_properties: [{ id: 'prop-1', customer_id: 'cust-1', active: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232' }],
    });
    const foundPastCopies = await findReusablePropertyOutline({
      knex: manyCopiesKnex,
      scheduledService: { id: 'svc-new', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15' },
      family: 'pest',
    });
    expect(foundPastCopies?.sourceRow.scheduled_service_id).toBe('svc-old');

    // Single-home customer at same canonical address matches earlier manual trace
    const sameHomeKnex = makeFakeKnex({
      treatment_zone_maps: [legacyRow],
      customer_properties: [],
      customers: [{ id: 'cust-1', address_line1: '123 Palm Avenue', city: 'Sarasota', state: 'FL', zip: '34232' }],
    });
    const matched = await findReusablePropertyOutline({
      knex: sameHomeKnex,
      scheduledService: { id: 'svc-new', customer_id: 'cust-1', property_id: null, service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15' },
      family: 'pest',
    });
    expect(matched?.matchedBy).toBe('legacy_single_home_address');
  });

  test('blocks callbacks, inspection-only outcomes, concurrent source edits, and tech skip; locks source FOR SHARE on valid freeze', async () => {
    const priorRow = {
      id: 'tz-prior',
      scheduled_service_id: 'svc-prior',
      customer_id: 'cust-1',
      created_by_technician_id: 'tech-original',
      property_id: 'prop-1',
      status: 'completed',
      service_type: 'Quarterly Pest Control',
      scheduled_date: '2026-10-01',
      address: '123 Palm Ave, Sarasota, FL 34232',
      capture_mode: null,
      snapshot_s3_key: 'service-photos/treatment-zones/svc-prior/map.png',
      mask_s3_key: null,
      path_points: VALID_POINTS,
      closed_loop: true,
      linear_ft: 245,
    };
    const baseTables = {
      treatment_zone_maps: [priorRow],
      customer_properties: [{ id: 'prop-1', customer_id: 'cust-1', active: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232' }],
    };
    const baseSvc = { id: 'svc-today', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15' };

    // Gate OFF -> zero writes
    delete process.env.GATE_OUTLINE_REUSE;
    const offKnex = makeFakeKnex(baseTables);
    const offNotes = { traceJudged: { seen: null } };
    await applyCompletionOutlineReuse({
      trx: offKnex,
      svc: baseSvc,
      visitOutcome: 'completed',
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationArea: 'Exterior Perimeter' }],
      technicianNotes: 'Sprayed exterior perimeter.',
      structuredNotes: offNotes,
    });
    expect(offNotes.traceJudged.seen).toBeNull();
    expect(offKnex._inserts).toHaveLength(0);

    process.env.GATE_OUTLINE_REUSE = 'true';

    // Submission without allowOutlineReuse (e.g. legacy full form without Skip control) -> refused
    const legacyOutcome = await applyCompletionOutlineReuse({
      trx: makeFakeKnex(baseTables),
      svc: baseSvc,
      visitOutcome: 'completed',
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      technicianNotes: 'Sprayed exterior.',
      body: {},
      structuredNotes: { traceJudged: { seen: null } },
    });
    expect(legacyOutcome).toEqual({ reused: false, reason: 'not_reuse_capable_submit' });

    // Callback with regular service label -> refused
    const cbOutcome = await freezeReusableOutlineForVisit({
      trx: makeFakeKnex(baseTables),
      svc: { ...baseSvc, is_callback: true },
      visitOutcome: 'completed',
      allowOutlineReuse: true,
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      notes: 'Callback exterior spray.',
    });
    expect(cbOutcome).toEqual({ reused: false, reason: 'reservice_or_callback' });

    // inspection_only visitOutcome -> refused even if exterior areas checked
    const inspOutcome = await freezeReusableOutlineForVisit({
      trx: makeFakeKnex(baseTables),
      svc: baseSvc,
      visitOutcome: 'inspection_only',
      allowOutlineReuse: true,
      completionAreas: ['Exterior Perimeter'],
      products: [],
      notes: 'Inspected outside.',
    });
    expect(inspOutcome).toEqual({ reused: false, reason: 'outcome_not_completed' });

    // Concurrent source removal before FOR SHARE lock -> aborts cleanly
    const raceKnex = makeFakeKnex(baseTables, { onForShare: () => null });
    const raceOutcome = await freezeReusableOutlineForVisit({
      trx: raceKnex,
      svc: baseSvc,
      visitOutcome: 'completed',
      allowOutlineReuse: true,
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      notes: 'Sprayed exterior.',
    });
    expect(raceOutcome).toEqual({ reused: false, reason: 'source_changed' });
    expect(raceKnex._forShareLocks()).toBe(1);
    expect(raceKnex._inserts).toHaveLength(0);

    // Concurrent address change under FOR SHARE lock -> aborts cleanly
    const addrRaceKnex = makeFakeKnex(baseTables, { onForShare: (r) => ({ ...r, address: '999 Other Rd, Sarasota, FL 34232' }) });
    const addrRaceOutcome = await freezeReusableOutlineForVisit({
      trx: addrRaceKnex,
      svc: baseSvc,
      visitOutcome: 'completed',
      allowOutlineReuse: true,
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      notes: 'Sprayed exterior.',
    });
    expect(addrRaceOutcome).toEqual({ reused: false, reason: 'source_changed' });

    // Valid completion -> acquires FOR SHARE lock, preserves original tracer attribution, updates traceJudged.seen
    const onKnex = makeFakeKnex(baseTables);
    const onNotes = { traceJudged: { seen: null } };
    const onOutcome = await applyCompletionOutlineReuse({
      trx: onKnex,
      svc: { ...baseSvc, technician_id: 'tech-today' },
      visitOutcome: 'completed',
      body: { allowOutlineReuse: true },
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      technicianNotes: 'Sprayed exterior perimeter.',
      structuredNotes: onNotes,
    });
    expect(onOutcome.reused).toBe(true);
    expect(onKnex._forShareLocks()).toBe(1);
    expect(onNotes.traceJudged.seen).toBe('2026-12-15T12:00:00Z');
    expect(onKnex._inserts).toHaveLength(1);
    expect(onKnex._inserts[0].rec).toMatchObject({
      scheduled_service_id: 'svc-today',
      created_by_technician_id: 'tech-original',
      snapshot_s3_key: 'service-photos/treatment-zones/svc-prior/map.png',
      capture_mode: 'perimeter',
      linear_ft: 245,
    });
  });

  test('enforces offer binding (with pg Date round-trip), multi-source locked-gate notes, propertyAreaSqft, and perimeter linear feet', async () => {
    process.env.GATE_OUTLINE_REUSE = 'true';
    const updatedDate = new Date('2026-10-01T14:22:33.000Z');
    const priorPest = {
      id: 'tz-pest-1',
      scheduled_service_id: 'svc-prior',
      customer_id: 'cust-1',
      created_by_technician_id: 'tech-original',
      property_id: 'prop-1',
      status: 'completed',
      service_type: 'Quarterly Pest Control',
      scheduled_date: '2026-10-01',
      updated_at: updatedDate,
      address: '123 Palm Ave, Sarasota, FL 34232',
      capture_mode: 'perimeter',
      snapshot_s3_key: 'service-photos/treatment-zones/svc-prior/map.png',
      mask_s3_key: null,
      path_points: VALID_POINTS,
      closed_loop: true,
      linear_ft: 245,
    };
    const priorLawn = {
      ...priorPest,
      id: 'tz-lawn-1',
      scheduled_service_id: 'svc-lawn-prior',
      service_type: '6-Week Lawn Care',
      capture_mode: 'lawn',
      snapshot_s3_key: 'service-photos/treatment-zones/svc-lawn-prior/map.png',
    };
    const propRow = { id: 'prop-1', customer_id: 'cust-1', active: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232' };
    const pestSvc = { id: 'svc-today', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-15' };
    const lawnSvc = { id: 'svc-lawn-today', customer_id: 'cust-1', property_id: 'prop-1', service_type: '6-Week Lawn Care', scheduled_date: '2026-12-15' };

    // Summary exposes ISO sourceUpdatedAt and sourceId from pg Date
    const summary = await findReusablePropertyOutlineSummary({
      knex: makeFakeKnex({ treatment_zone_maps: [priorPest], customer_properties: [propRow] }),
      scheduledService: pestSvc,
    });
    expect(summary).toMatchObject({
      available: true,
      family: 'pest',
      sourceId: 'tz-pest-1',
      sourceUpdatedAt: '2026-10-01T14:22:33.000Z',
    });

    // Matching offer binding (ISO string vs pg Date) succeeds
    const matchedBind = await applyCompletionOutlineReuse({
      trx: makeFakeKnex({ treatment_zone_maps: [priorPest], customer_properties: [propRow] }),
      svc: pestSvc,
      visitOutcome: 'completed',
      body: { allowOutlineReuse: true, reusableOutlineSourceId: summary.sourceId, reusableOutlineUpdatedAt: summary.sourceUpdatedAt },
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', areaValue: 220, areaUnit: 'linear_ft', applicationArea: 'Exterior Perimeter' }],
      technicianNotes: 'Completed full exterior perimeter.',
      structuredNotes: { traceJudged: { seen: null } },
    });
    expect(matchedBind.reused).toBe(true);

    // Stale sourceUpdatedAt or mismatched sourceId fails closed with source_changed
    const staleBind = await applyCompletionOutlineReuse({
      trx: makeFakeKnex({ treatment_zone_maps: [priorPest], customer_properties: [propRow] }),
      svc: pestSvc,
      visitOutcome: 'completed',
      body: { allowOutlineReuse: true, reusableOutlineSourceId: 'tz-pest-1', reusableOutlineUpdatedAt: '2026-09-01T00:00:00.000Z' },
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      technicianNotes: 'Completed exterior perimeter.',
      structuredNotes: { traceJudged: { seen: null } },
    });
    expect(staleBind).toEqual({ reused: false, reason: 'source_changed' });

    const wrongIdBind = await applyCompletionOutlineReuse({
      trx: makeFakeKnex({ treatment_zone_maps: [priorPest], customer_properties: [propRow] }),
      svc: pestSvc,
      visitOutcome: 'completed',
      body: { allowOutlineReuse: true, reusableOutlineSourceId: 'tz-other', reusableOutlineUpdatedAt: summary.sourceUpdatedAt },
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      technicianNotes: 'Completed exterior perimeter.',
      structuredNotes: { traceJudged: { seen: null } },
    });
    expect(wrongIdBind).toEqual({ reused: false, reason: 'source_changed' });

    // Locked-gate note stored on scheduled visit row still blocks even when technicianNotes is clean
    const visitNoteBlocked = await applyCompletionOutlineReuse({
      trx: makeFakeKnex({ treatment_zone_maps: [priorPest], customer_properties: [propRow] }),
      svc: { ...pestSvc, notes: 'Gate was locked, skipped backyard.' },
      visitOutcome: 'completed',
      body: { allowOutlineReuse: true },
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', applicationArea: 'Exterior Perimeter' }],
      technicianNotes: 'Completed service.',
      structuredNotes: { traceJudged: { seen: null } },
    });
    expect(visitNoteBlocked).toEqual({ reused: false, reason: 'locked_or_interior_note' });

    // Explicit short perimeter linear feet (< 50% of 245 ft source) fails closed
    const shortFeetBlocked = await applyCompletionOutlineReuse({
      trx: makeFakeKnex({ treatment_zone_maps: [priorPest], customer_properties: [propRow] }),
      svc: pestSvc,
      visitOutcome: 'completed',
      body: { allowOutlineReuse: true },
      completionAreas: ['Exterior Perimeter'],
      products: [{ productId: 'p1', applicationMethod: 'perimeter_spray', areaValue: 20, areaUnit: 'linear_ft', applicationArea: 'Exterior Perimeter' }],
      technicianNotes: 'Sprayed garage entry.',
      structuredNotes: { traceJudged: { seen: null } },
    });
    expect(shortFeetBlocked).toEqual({ reused: false, reason: 'partial_perimeter_feet' });

    // Lawn partial treatment detected from structuredNotes.propertyServiceArea.propertyAreaSqft
    const partialLawnSnapshot = await applyCompletionOutlineReuse({
      trx: makeFakeKnex({ treatment_zone_maps: [priorLawn], customer_properties: [propRow] }),
      svc: lawnSvc,
      visitOutcome: 'completed',
      body: { allowOutlineReuse: true },
      completionAreas: ['Front yard', 'Back yard'],
      products: [{ productId: 'p1', applicationMethod: 'granular_broadcast', areaValue: 2500, areaUnit: 'sqft', applicationArea: 'Front yard, Back yard' }],
      technicianNotes: 'Treated section.',
      structuredNotes: { propertyServiceArea: { kind: 'lawn', treatedSqft: 2500, propertyAreaSqft: 5000 }, traceJudged: { seen: null } },
    });
    expect(partialLawnSnapshot).toEqual({ reused: false, reason: 'no_applied_work' });

    const fullLawnSnapshot = await applyCompletionOutlineReuse({
      trx: makeFakeKnex({ treatment_zone_maps: [priorLawn], customer_properties: [propRow] }),
      svc: lawnSvc,
      visitOutcome: 'completed',
      body: { allowOutlineReuse: true },
      completionAreas: ['Front yard', 'Back yard'],
      products: [{ productId: 'p1', applicationMethod: 'granular_broadcast', areaValue: 5000, areaUnit: 'sqft', applicationArea: 'Front yard, Back yard' }],
      technicianNotes: 'Treated full lawn.',
      structuredNotes: { propertyServiceArea: { kind: 'lawn', treatedSqft: 5000, propertyAreaSqft: 5000 }, traceJudged: { seen: null } },
    });
    expect(fullLawnSnapshot.reused).toBe(true);
  });
});

describe('deleteS3KeyIfUnreferenced shared snapshot guard', () => {
  const prevBucket = config.s3?.bucket;
  beforeEach(() => {
    mockS3Send.mockReset();
    config.s3 = { ...(config.s3 || {}), bucket: 'test-bucket' };
  });
  afterAll(() => {
    if (config.s3) config.s3.bucket = prevBucket;
  });

  test('does NOT delete S3 key while another treatment_zone_maps row references it, and deletes when unreferenced', async () => {
    const sharedKey = 'service-photos/treatment-zones/svc-1/map.png';
    const referencedKnex = makeFakeKnex({
      treatment_zone_maps: [{ id: 'row-2', snapshot_s3_key: sharedKey }],
    });
    const kept = await deleteS3KeyIfUnreferenced(referencedKnex, sharedKey, 'snapshot');
    expect(kept).toBe(false);
    expect(mockS3Send).not.toHaveBeenCalled();

    const emptyKnex = makeFakeKnex({ treatment_zone_maps: [] });
    const deleted = await deleteS3KeyIfUnreferenced(emptyKnex, sharedKey, 'snapshot');
    expect(deleted).toBe(true);
    expect(mockS3Send).toHaveBeenCalledTimes(1);
  });
});
