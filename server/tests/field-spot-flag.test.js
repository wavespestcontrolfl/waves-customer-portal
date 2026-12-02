jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  SPOT_FLAG_NOTE_MAX,
  cleanSpotFlag,
  recordFieldSpotFlag,
} = require('../services/field-spot-flag');

function createFakeKnex({ customer = null, existingLead = null, insertError = null } = {}) {
  const inserts = [];

  function tableChain(table) {
    const chain = {
      where: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      whereIn: jest.fn(() => chain),
      first: jest.fn(async () => {
        if (table === 'customers') return customer;
        if (table === 'leads') return existingLead;
        return null;
      }),
      insert: jest.fn((row) => {
        if (insertError) throw insertError;
        inserts.push({ table, row });
        return {
          returning: jest.fn(async () => [{ id: 'lead-created-1' }]),
          then: (resolve, reject) => Promise.resolve([1]).then(resolve, reject),
        };
      }),
    };
    return chain;
  }

  const k = jest.fn((table) => tableChain(table));
  k.isTransaction = true;
  k.raw = jest.fn(async () => undefined);
  k.inserts = inserts;
  return k;
}

describe('cleanSpotFlag', () => {
  test('accepts allowlisted service keys and collapses/caps note whitespace', () => {
    const longNote = `  Saw   grubs \n ${'x'.repeat(SPOT_FLAG_NOTE_MAX + 50)}`;
    const cleaned = cleanSpotFlag({ serviceKey: 'lawn_care', note: longNote });
    expect(cleaned).toEqual({
      serviceKey: 'lawn_care',
      label: 'Lawn Care',
      note: expect.any(String),
    });
    expect(cleaned.note.length).toBe(SPOT_FLAG_NOTE_MAX);
    expect(cleaned.note.startsWith('Saw grubs ')).toBe(true);
  });

  test('rejects missing or unknown service keys', () => {
    expect(cleanSpotFlag(null)).toBeNull();
    expect(cleanSpotFlag({ serviceKey: 'unknown_thing' })).toBeNull();
    expect(cleanSpotFlag({ serviceKey: '' })).toBeNull();
  });
});

describe('recordFieldSpotFlag', () => {
  const completed = { id: 'svc-1', customerId: 'cust-1', date: '2026-12-01' };

  test('creates an internal tech_spot_flag lead and activity without throwing', async () => {
    const trx = createFakeKnex({
      customer: {
        id: 'cust-1',
        first_name: 'Alex',
        last_name: 'Rivera',
        phone: '+19415550199',
        email: 'alex@example.com',
        address: '100 Pine St',
        city: 'Sarasota',
        zip: '34231',
        is_commercial: false,
      },
    });

    const result = await recordFieldSpotFlag(trx, {
      completed,
      spotFlag: { serviceKey: 'pest_control', note: 'Ant mounds along patio edge' },
      actor: { technicianId: 'tech-2', technician: { name: 'Jordan Lee' } },
    });

    expect(trx.raw).toHaveBeenCalledWith(expect.stringMatching(/^SAVEPOINT /));
    expect(trx.raw).toHaveBeenCalledWith(expect.stringMatching(/^RELEASE SAVEPOINT /));
    expect(result).toEqual({
      status: 'created',
      leadId: 'lead-created-1',
      customerId: 'cust-1',
      customerName: 'Alex Rivera',
      phone: '+19415550199',
      area: 'Sarasota',
      zip: '34231',
      service: 'Pest Control',
      note: 'Ant mounds along patio edge',
    });
    expect(trx.inserts).toHaveLength(2);
    expect(trx.inserts[0]).toMatchObject({
      table: 'leads',
      row: {
        customer_id: 'cust-1',
        lead_type: 'tech_spot_flag',
        service_interest: 'Pest Control',
        first_contact_channel: 'field_spot_flag',
        status: 'new',
      },
    });
    expect(trx.inserts[1]).toMatchObject({
      table: 'lead_activities',
      row: {
        lead_id: 'lead-created-1',
        activity_type: 'created',
        performed_by: 'Jordan Lee',
      },
    });
  });

  test('deduplicates open tech_spot_flag leads within 14 days', async () => {
    const trx = createFakeKnex({
      customer: { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera' },
      existingLead: { id: 'existing-lead-9' },
    });

    const result = await recordFieldSpotFlag(trx, {
      completed,
      spotFlag: { serviceKey: 'lawn_care', note: 'Brown patch' },
      actor: { technicianId: 'tech-2' },
    });

    expect(result).toEqual({ status: 'duplicate', leadId: 'existing-lead-9' });
    expect(trx.inserts).toHaveLength(0);
  });

  test('skips cleanly when customer is missing or flag is invalid', async () => {
    const trx = createFakeKnex({ customer: null });
    expect(await recordFieldSpotFlag(trx, { completed, spotFlag: null })).toEqual({ status: 'skipped' });
    expect(await recordFieldSpotFlag(trx, { completed, spotFlag: { serviceKey: 'other' } })).toEqual({ status: 'no_customer' });
  });

  test('never throws when lead insert fails inside savepoint', async () => {
    const trx = createFakeKnex({
      customer: { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera' },
      insertError: Object.assign(new Error('db write glitch'), { code: '23505' }),
    });

    const result = await recordFieldSpotFlag(trx, {
      completed,
      spotFlag: { serviceKey: 'tree_shrub', note: 'Scale on palms' },
    });

    expect(result).toEqual({ status: 'error' });
    expect(trx.raw).toHaveBeenCalledWith(expect.stringMatching(/^ROLLBACK TO SAVEPOINT /));
  });
});
