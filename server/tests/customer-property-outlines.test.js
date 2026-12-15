jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: jest.fn() })),
  GetObjectCommand: jest.fn((input) => ({ input })),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(async () => 'https://signed.example/outline.png'),
}));

const {
  ACTIVE_VISIT_STATUSES,
  TARGET_VISIT_STATUSES,
  TARGET_VISIT_ORDER_SQL,
  finiteCoord,
  familyOfServiceType,
  validOutlineForFamily,
  loadCustomerPropertyOutlines,
} = require('../services/customer-property-outlines');

function makeQuery(rows = [], calls = null) {
  const q = {
    join() { return q; },
    where(arg) {
      if (typeof arg === 'function') arg(q);
      return q;
    },
    orWhereNull() { return q; },
    whereNull() { return q; },
    whereIn(col, vals) {
      if (calls) calls.whereIn.push({ col, vals });
      return q;
    },
    orderBy() { return q; },
    orderByRaw(sql) {
      if (calls) calls.orderByRaw.push(sql);
      return q;
    },
    limit() { return q; },
    select() { return Promise.resolve(rows); },
    first(...cols) {
      if (calls) calls.firstCols.push(cols);
      return Promise.resolve(rows[0] || null);
    },
  };
  return q;
}

describe('customer-property-outlines (Customer 360 desktop outliner)', () => {
  test('classifies Pest, Lawn, and Mosquito labels and rejects callbacks/interior/specialty lanes', () => {
    expect(familyOfServiceType('Quarterly Pest Control')).toBe('pest');
    expect(familyOfServiceType('6-Week Lawn Care')).toBe('lawn');
    expect(familyOfServiceType('Monthly Mosquito Control')).toBe('mosquito');
    expect(familyOfServiceType('Pest Re-Service')).toBeNull();
    expect(familyOfServiceType('Termite Bait Station Check')).toBeNull();
    expect(familyOfServiceType('Mosquito Misting Refill')).toBeNull();
    expect(familyOfServiceType('Tree & Shrub Care')).toBeNull();
  });

  test('never treats interior capture_mode or missing snapshots as reusable outlines', () => {
    expect(validOutlineForFamily({ snapshot_s3_key: 'k.png', capture_mode: 'interior' }, 'pest')).toBe(false);
    expect(validOutlineForFamily({ snapshot_s3_key: null, capture_mode: 'perimeter' }, 'pest')).toBe(false);
    expect(validOutlineForFamily({ snapshot_s3_key: 'k.png', capture_mode: 'perimeter' }, 'pest')).toBe(true);
    expect(validOutlineForFamily({ snapshot_s3_key: 'k.png', capture_mode: 'lawn', closed_loop: true }, 'lawn')).toBe(true);
    expect(validOutlineForFamily({ snapshot_s3_key: 'k.png', capture_mode: 'lawn', closed_loop: false }, 'lawn')).toBe(false);
  });

  test('loads saved outlines per family and prefers upcoming target visits over completed ones', async () => {
    const calls = { whereIn: [], firstCols: [], orderByRaw: [] };
    const tables = {
      customers: [{ id: 'c1', first_name: 'Jane', last_name: 'Doe', address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232', latitude: 27.3, longitude: -82.5 }],
      customer_properties: [{ id: 'p1', customer_id: 'c1', active: true, is_primary: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232', latitude: 27.3, longitude: -82.5 }],
      treatment_zone_maps: [{
        id: 'tz1', scheduled_service_id: 's-old', property_id: 'p1', service_type: 'Quarterly Pest Control',
        scheduled_date: '2026-10-01', updated_at: '2026-10-01T15:00:00Z',
        capture_mode: 'perimeter', linear_ft: 220, snapshot_s3_key: 'service-photos/treatment-zones/s-old/map.png',
        closed_loop: true,
      }],
      scheduled_services: [
        { id: 's-next', property_id: 'p1', service_type: 'Quarterly Pest Control', status: 'pending', scheduled_date: '2026-12-20' },
        { id: 's-lawn', property_id: 'p1', service_type: '6-Week Lawn Care', status: 'completed', scheduled_date: '2026-11-15' },
      ],
    };
    const knex = (t) => makeQuery(tables[t.split(' ')[0]] || [], calls);
    const res = await loadCustomerPropertyOutlines('c1', { knex, signS3Key: async () => 'https://signed.example/p.png' });
    expect(calls.firstCols[0]).toEqual(['id', 'first_name', 'last_name', 'address_line1', 'city', 'state', 'zip', 'latitude', 'longitude']);
    expect(calls.whereIn).toContainEqual({ col: 'status', vals: TARGET_VISIT_STATUSES });
    expect(calls.orderByRaw).toContain(TARGET_VISIT_ORDER_SQL);
    expect(ACTIVE_VISIT_STATUSES).toEqual(['pending', 'confirmed', 'en_route', 'on_site']);
    expect(res.customerName).toBe('Jane Doe');
    const pest = res.items.find((i) => i.family === 'pest');
    const lawn = res.items.find((i) => i.family === 'lawn');
    expect(pest.outline.linearFt).toBe(220);
    expect(pest.outline.snapshotUrl).toBe('https://signed.example/p.png');
    expect(pest.targetVisit.id).toBe('s-next');
    expect(pest.targetVisit.lawnMode).toBe(false);
    expect(lawn.outline).toBeNull();
    expect(lawn.targetVisit.id).toBe('s-lawn');
    expect(lawn.targetVisit.lawnMode).toBe(true);
    expect(lawn.targetVisit.yardMode).toBe(false);
  });

  test('scopes multi-property customers strictly to the displayed property and keeps missing coordinates null', async () => {
    expect(finiteCoord(null, null)).toBeNull();
    expect(finiteCoord(undefined, '')).toBeNull();
    expect(finiteCoord('27.3', null)).toBe(27.3);

    const tables = {
      customers: [{ id: 'c2', first_name: 'Bob', last_name: 'Ray', address_line1: '10 Main St', city: 'Sarasota', state: 'FL', zip: '34232', latitude: null, longitude: null }],
      customer_properties: [
        { id: 'p-primary', customer_id: 'c2', active: true, is_primary: true, address_line1: '10 Main St', city: 'Sarasota', state: 'FL', zip: '34232', latitude: null, longitude: null },
        { id: 'p-second', customer_id: 'c2', active: true, is_primary: false, address_line1: '99 Beach Rd', city: 'Siesta Key', state: 'FL', zip: '34242', latitude: 27.2, longitude: -82.6 },
      ],
      treatment_zone_maps: [{
        id: 'tz-other', scheduled_service_id: 's-other', property_id: 'p-second', service_type: 'Quarterly Pest Control',
        scheduled_date: '2026-10-01', updated_at: '2026-10-01T15:00:00Z',
        capture_mode: 'perimeter', linear_ft: 300, snapshot_s3_key: 'service-photos/treatment-zones/s-other/map.png',
        closed_loop: true,
      }],
      scheduled_services: [
        { id: 's-other-next', property_id: 'p-second', service_type: 'Quarterly Pest Control', status: 'pending', scheduled_date: '2026-12-20' },
        { id: 's-null-prop', property_id: null, service_type: '6-Week Lawn Care', status: 'confirmed', scheduled_date: '2026-12-18' },
      ],
    };
    const knex = (t) => makeQuery(tables[t.split(' ')[0]] || []);
    const res = await loadCustomerPropertyOutlines('c2', { knex, signS3Key: async () => 'https://signed.example/p.png' });
    expect(res.lat).toBeNull();
    expect(res.lng).toBeNull();
    expect(res.items.find((i) => i.family === 'pest').outline).toBeNull();
    expect(res.items.find((i) => i.family === 'pest').targetVisit).toBeNull();
    expect(res.items.find((i) => i.family === 'lawn').targetVisit).toBeNull();
  });
});
