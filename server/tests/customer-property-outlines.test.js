jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: jest.fn() })),
  GetObjectCommand: jest.fn((input) => ({ input })),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(async () => 'https://signed.example/outline.png'),
}));

const {
  familyOfServiceType,
  validOutlineForFamily,
  loadCustomerPropertyOutlines,
} = require('../services/customer-property-outlines');

function makeQuery(rows = []) {
  const q = {
    join() { return q; },
    where() { return q; },
    whereIn() { return q; },
    orderBy() { return q; },
    orderByRaw() { return q; },
    limit() { return q; },
    select() { return Promise.resolve(rows); },
    first() { return Promise.resolve(rows[0] || null); },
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
    const tables = {
      customers: [{ id: 'c1', first_name: 'Jane', last_name: 'Doe', address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232', latitude: 27.3, longitude: -82.5 }],
      customer_properties: [{ id: 'p1', customer_id: 'c1', active: true, is_primary: true, address_line1: '123 Palm Ave', city: 'Sarasota', state: 'FL', zip: '34232', latitude: 27.3, longitude: -82.5 }],
      treatment_zone_maps: [{
        id: 'tz1', scheduled_service_id: 's-old', service_type: 'Quarterly Pest Control',
        scheduled_date: '2026-10-01', updated_at: '2026-10-01T15:00:00Z',
        capture_mode: 'perimeter', linear_ft: 220, snapshot_s3_key: 'service-photos/treatment-zones/s-old/map.png',
        closed_loop: true,
      }],
      scheduled_services: [
        { id: 's-next', property_id: 'p1', service_type: 'Quarterly Pest Control', status: 'scheduled', scheduled_date: '2026-12-20' },
        { id: 's-lawn', property_id: 'p1', service_type: '6-Week Lawn Care', status: 'completed', scheduled_date: '2026-11-15' },
      ],
    };
    const knex = (t) => makeQuery(tables[t.split(' ')[0]] || []);
    const res = await loadCustomerPropertyOutlines('c1', { knex, signS3Key: async () => 'https://signed.example/p.png' });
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
});
