jest.mock('../models/db', () => jest.fn());
jest.mock('../services/audit-log', () => ({
  auditServiceCatalogChange: jest.fn(async () => ({})),
  auditServicePackageChange: jest.fn(async () => ({})),
  ipFromReq: () => null,
  uaFromReq: () => null,
}));

const db = require('../models/db');
const { auditServiceCatalogChange } = require('../services/audit-log');
const serviceLibrary = require('../services/service-library');
const { validatePackagePayload, assertPackagePriceRange } = serviceLibrary.__private;
const archiveRoute = require('../routes/admin-services').stack
  .find((layer) => layer.route?.path === '/:id' && layer.route.methods.delete).route.stack.at(-1).handle;
const pricingBridge = require('../services/pricing-engine/db-bridge');

function serviceRow(overrides = {}) {
  return {
    id: 'service-1',
    service_key: 'general_pest',
    name: 'General Pest Control',
    category: 'pest_control',
    billing_type: 'recurring',
    pricing_type: 'fixed',
    is_active: true,
    is_archived: false,
    ...overrides,
  };
}

function countQuery(count) {
  const query = {
    join: jest.fn(() => query),
    where: jest.fn(() => query),
    whereNull: jest.fn(() => query),
    orWhere: jest.fn(() => query),
    orWhereNot: jest.fn(() => query),
    whereNotIn: jest.fn(() => query),
    whereRaw: jest.fn(() => query),
    count: jest.fn(() => query),
    first: jest.fn(async () => ({ count })),
  };
  return query;
}

function servicesQuery(before, after) {
  const query = {
    where: jest.fn(() => query),
    whereRaw: jest.fn(() => query),
    forUpdate: jest.fn(() => query),
    first: jest.fn(async () => before),
    update: jest.fn(() => ({
      returning: jest.fn(async () => [after]),
    })),
  };
  return query;
}

function mockServiceDb({ before = serviceRow(), after = serviceRow(), counts = {} } = {}) {
  const calls = {};
  db.mockImplementation((table) => {
    if (table === 'services') return servicesQuery(before, after);
    calls[table] = calls[table] || 0;
    const call = calls[table]++;
    const configured = counts[table];
    if (Array.isArray(configured)) return countQuery(configured[call] || 0);
    return countQuery(call === 0 ? (configured || 0) : 0);
  });
}

describe('service library guardrails', () => {
  test.each([[30, true], [30, false], [40, true], [40, false]])('distinguishes echoed policy from duration edits: %i minutes (full form %s)', async (duration, fullForm) => {
    const previousGate = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    const policy = { version: 1, min_duration_minutes: 30, default_duration_minutes: 30, max_duration_minutes: 40 };
    const before = serviceRow({ min_duration_minutes: 60, default_duration_minutes: 60,
      max_duration_minutes: 120, scheduling_duration_policy: policy });
    const query = servicesQuery(before, before);
    db.mockImplementation(() => query);
    try {
      const saved = await serviceLibrary.updateService(before.id, { name: 'Renamed', default_duration_minutes: duration,
        ...(fullForm ? { min_duration_minutes: 30, max_duration_minutes: 40 } : {}) });
      const patch = query.update.mock.calls[0][0];
      if (duration === 30) {
        for (const key of ['default_duration_minutes', 'min_duration_minutes', 'max_duration_minutes', 'scheduling_duration_policy']) expect(patch).not.toHaveProperty(key);
        // The answer shows what the list shows, not the stored 60.
        expect(saved).toMatchObject({ min_duration_minutes: 30, default_duration_minutes: 30, max_duration_minutes: 40 });
      } else expect(patch).toMatchObject({ min_duration_minutes: 30, default_duration_minutes: 40,
        max_duration_minutes: 40, scheduling_duration_policy: null });
    } finally {
      if (previousGate === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = previousGate;
    }
  });
  beforeEach(() => {
    jest.clearAllMocks();
    // deactivateService takes the catalog writer table lock as its first
    // statement (codex #4369 r4 P1); the transaction fake must look like one.
    db.isTransaction = true;
    db.raw = db.raw || jest.fn().mockResolvedValue(undefined);
    db.transaction = jest.fn(async (callback) => callback(db));
  });

  test('refreshes the pricing bridge after the additional trap-check catalog row changes', async () => {
    const before = serviceRow({
      service_key: 'rodent_trap_check_additional',
      category: 'rodent',
      billing_type: 'one_time',
      base_price: '95.00',
    });
    const after = { ...before, base_price: '110.00' };
    mockServiceDb({ before, after });
    const invalidate = jest.spyOn(pricingBridge, 'invalidatePricingConfigCache').mockImplementation(() => {});
    const sync = jest.spyOn(pricingBridge, 'syncConstantsFromDB').mockResolvedValue(true);
    try {
      await expect(serviceLibrary.updateService(before.id, { base_price: 110 })).resolves.toEqual(after);

      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(sync).toHaveBeenCalledWith(db);
    } finally {
      invalidate.mockRestore();
      sync.mockRestore();
    }
  });

  test('refreshes the pricing bridge when the additional trap-check row is deactivated', async () => {
    const before = serviceRow({
      service_key: 'rodent_trap_check_additional',
      category: 'rodent',
      billing_type: 'one_time',
      base_price: '110.00',
    });
    const after = { ...before, is_active: false, is_archived: true };
    mockServiceDb({ before, after });
    const invalidate = jest.spyOn(pricingBridge, 'invalidatePricingConfigCache').mockImplementation(() => {});
    const sync = jest.spyOn(pricingBridge, 'syncConstantsFromDB').mockResolvedValue(true);
    try {
      await expect(serviceLibrary.deactivateService(before.id)).resolves.toEqual(after);

      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(sync).toHaveBeenCalledWith(db);
    } finally {
      invalidate.mockRestore();
      sync.mockRestore();
    }
  });

  test.each([['true', 45, false], ['false', 60, true], ['false', 90, true]])('validates edits against the effective bounds (gate %s, duration %i)', async (gate, duration, valid) => {
    const previousGate = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = gate;
    const before = serviceRow({ min_duration_minutes: 60, default_duration_minutes: 60, max_duration_minutes: 120,
      scheduling_duration_policy: { version: 1, min_duration_minutes: 30, default_duration_minutes: 30, max_duration_minutes: 40 } });
    const query = servicesQuery(before, before);
    db.mockImplementation(() => query);
    try {
      const save = serviceLibrary.updateService(before.id, { default_duration_minutes: duration });
      if (!valid) {
        await expect(save).rejects.toMatchObject({ status: 400 });
        expect(query.update).not.toHaveBeenCalled();
      } else {
        await save;
        const patch = query.update.mock.calls[0][0];
        expect(patch.default_duration_minutes).toBe(duration);
        if (duration === 60) expect(patch).not.toHaveProperty('scheduling_duration_policy');
        else expect(patch.scheduling_duration_policy).toBeNull();
      }
    } finally {
      if (previousGate === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = previousGate;
    }
  });

  test('rejects service key changes after creation', async () => {
    mockServiceDb();

    await expect(serviceLibrary.updateService('service-1', { service_key: 'termite_inspection' }))
      .rejects.toMatchObject({
        status: 400,
        message: 'Service key cannot be changed after creation',
      });

    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('writes an audit event when a service is updated', async () => {
    const before = serviceRow();
    const after = serviceRow({ name: 'General Pest Plus' });
    mockServiceDb({ before, after });

    await expect(serviceLibrary.updateService('service-1', { name: 'General Pest Plus' }, {
      audit: {
        actorId: 'tech-1',
        ipAddress: '127.0.0.1',
        userAgent: 'jest',
      },
    })).resolves.toEqual(after);

    expect(auditServiceCatalogChange).toHaveBeenCalledWith(expect.objectContaining({
      tech_user_id: 'tech-1',
      service_id: 'service-1',
      change_type: 'update',
      changed_fields: ['name'],
      ip_address: '127.0.0.1',
      user_agent: 'jest',
    }));
  });

  test('a save from an older copy is refused before its values are judged', async () => {
    const query = servicesQuery(serviceRow({ max_duration_minutes: 45, updated_at: new Date('2026-12-19T15:00:00.456Z') }));
    db.mockImplementation(() => query);

    // 60 minutes was allowed on the copy this form shows; the limit has since moved to 45.
    await expect(serviceLibrary.updateService('service-1', { default_duration_minutes: 60, expected_updated_at: '2026-12-19T14:00:00.000Z' }))
      .rejects.toMatchObject({ status: 409, code: 'record_changed' });
    for (const malformed of ['yesterday', '', null, 0, false]) {
      await expect(serviceLibrary.updateService('service-1', { base_price: 50, expected_updated_at: malformed }))
        .rejects.toMatchObject({ status: 400, message: 'expected_updated_at must be a date' });
    }
    expect(query.update).not.toHaveBeenCalled();
  });

  test.each([
    ['names the copy it was opened on', { expected_updated_at: '2026-12-19T15:00:00.456Z' }],
    ['names no copy, from a page that was open before this check', {}],
  ])('a save that loses a race is refused by the UPDATE, with no audit event: it %s', async (_case, opened) => {
    const read = new Date('2026-12-19T15:00:00.456Z');
    const query = servicesQuery(serviceRow({ updated_at: read }), undefined); // the UPDATE matches no row
    db.mockImplementation(() => query);

    await expect(serviceLibrary.updateService('service-1', { base_price: 50, ...opened }))
      .rejects.toMatchObject({ status: 409, code: 'record_changed' });
    expect(query.whereRaw).toHaveBeenCalledWith(expect.stringContaining('updated_at'), [read]);
    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('an archive from an older copy is refused, and the route says why', async () => {
    const query = servicesQuery(serviceRow({ updated_at: new Date('2026-12-19T15:00:00.456Z') }), serviceRow({ is_archived: true }));
    db.mockImplementation((table) => (table === 'services' ? query : countQuery(0)));
    const archive = async (opened) => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
      await archiveRoute({ params: { id: 'service-1' }, body: { expected_updated_at: opened }, headers: {} }, res, (err) => { throw err; });
      return res;
    };

    expect(await archive('2026-12-19T14:00:00.000Z')).toMatchObject({
      statusCode: 409, body: { error: expect.stringContaining('changed since you opened it'), code: 'record_changed' },
    });
    expect(query.update).not.toHaveBeenCalled();
    expect(await archive('2026-12-19T15:00:00.456Z')).toMatchObject({ statusCode: 200, body: { success: true } });
    expect(await archive('yesterday')).toMatchObject({ statusCode: 400, body: { error: 'expected_updated_at must be a date' } });
  });

  test('a write is always later than the copy before it, even within the same millisecond', async () => {
    const last = new Date(Date.now() + 60_000); // ahead of the clock, as after another write this instant
    const query = servicesQuery(serviceRow({ updated_at: last }), serviceRow());
    db.mockImplementation((table) => (table === 'services' ? query : countQuery(0)));

    await serviceLibrary.updateService('service-1', { base_price: 50 });
    await serviceLibrary.deactivateService('service-1');
    expect(query.update.mock.calls.map(([patch]) => patch.updated_at - last)).toEqual([1, 1]);
  });

  test('audits archived service restoration as a reactivation', async () => {
    const before = serviceRow({ is_active: false, is_archived: true });
    const after = serviceRow({ is_active: true, is_archived: false });
    mockServiceDb({ before, after });

    await expect(serviceLibrary.updateService('service-1', {
      is_active: true,
      is_archived: false,
    })).resolves.toEqual(after);

    expect(auditServiceCatalogChange).toHaveBeenCalledWith(expect.objectContaining({
      service_id: 'service-1',
      change_type: 'reactivate',
      changed_fields: expect.arrayContaining(['is_active', 'is_archived']),
    }));
  });

  // Phone booking offers an active, bookable service and never asks whether it is archived.
  test('an archived service is switched on only by Restore', async () => {
    mockServiceDb({ before: serviceRow({ is_active: false, is_archived: true }) });

    for (const change of [{ is_active: true }, { is_active: 'true', is_archived: true }]) {
      await expect(serviceLibrary.updateService('service-1', change)).rejects.toMatchObject({
        status: 400,
        message: 'An archived service stays off. Restore it to switch it on',
      });
    }
    expect(auditServiceCatalogChange).not.toHaveBeenCalled();

    // Booking can still be set while it is archived, so Restore brings it back as staff left it.
    await expect(serviceLibrary.updateService('service-1', { booking_enabled: false })).resolves.toBeTruthy();
    expect(auditServiceCatalogChange).toHaveBeenCalledTimes(1);
  });

  test('a new service cannot start archived and on', async () => {
    const inserted = [];
    db.mockImplementation(() => ({
      insert: jest.fn((row) => {
        inserted.push(row);
        return { returning: jest.fn(async () => [{ id: 'service-2', ...row }]) };
      }),
    }));

    // is_active left out takes the column default, which is on.
    for (const archived of [{ is_archived: true }, { is_archived: true, is_active: true }]) {
      await expect(serviceLibrary.createService({ name: 'Flea Visit', ...archived }))
        .rejects.toMatchObject({ status: 400, message: 'An archived service stays off. Restore it to switch it on' });
    }
    expect(inserted).toEqual([]);

    await serviceLibrary.createService({ name: 'Flea Visit', is_archived: true, is_active: false });
    expect(inserted).toEqual([expect.objectContaining({ is_archived: true, is_active: false })]);
  });

  test('a new service keys itself from its name and reads its JSON boxes', async () => {
    const inserted = [];
    db.mockImplementation(() => ({
      insert: jest.fn((row) => {
        inserted.push(row);
        return { returning: jest.fn(async () => [{ id: 'service-2', ...row }]) };
      }),
    }));

    await serviceLibrary.createService({ name: ' Flea Visit ', default_products: '  ', default_equipment: '["sprayer"]' });
    expect(inserted[0]).toMatchObject({ service_key: 'flea_visit', default_products: null, default_equipment: '["sprayer"]' });

    await expect(serviceLibrary.createService({ name: 'Flea Visit', default_products: '[not json' }))
      .rejects.toMatchObject({ status: 400, message: 'default_products must be valid JSON' });
    expect(inserted).toHaveLength(1);
  });

  test('blocks direct update attempts that archive referenced services', async () => {
    mockServiceDb({ counts: { scheduled_services: 1 } });

    await expect(serviceLibrary.updateService('service-1', { is_archived: true }))
      .rejects.toMatchObject({
        status: 409,
        references: expect.objectContaining({
          scheduled_services: 1,
          blocking_total: 1,
        }),
      });

    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('normalizes string booleans before archive guard checks', async () => {
    mockServiceDb({ counts: { scheduled_services: 1 } });

    await expect(serviceLibrary.updateService('service-1', { is_archived: 'true' }))
      .rejects.toMatchObject({
        status: 409,
        references: expect.objectContaining({
          scheduled_services: 1,
          blocking_total: 1,
        }),
      });

    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('archives through update with the same audit semantics when no references exist', async () => {
    const before = serviceRow();
    const after = serviceRow({ is_active: false, is_archived: true });
    mockServiceDb({ before, after });

    await expect(serviceLibrary.updateService('service-1', { is_archived: true }))
      .resolves.toEqual(after);

    expect(auditServiceCatalogChange).toHaveBeenCalledWith(expect.objectContaining({
      service_id: 'service-1',
      change_type: 'archive',
      references: expect.objectContaining({ blocking_total: 0 }),
    }));
  });

  test('an archive through update counts what uses the service under the locks a delete takes', async () => {
    const service = servicesQuery(serviceRow(), serviceRow({ is_active: false, is_archived: true }));
    const uses = countQuery(0);
    db.mockImplementation((table) => (table === 'services' ? service : uses));

    await serviceLibrary.updateService('service-1', { is_archived: true });
    const [catalog, row, count, write] = [db.raw, service.forUpdate, uses.first, service.update]
      .map((step) => step.mock.invocationCallOrder[0]);
    expect(catalog).toBeLessThan(row);
    expect(row).toBeLessThan(count);
    expect(count).toBeLessThan(write);
  });

  test('blocks archiving when active references exist', async () => {
    mockServiceDb({ counts: { scheduled_services: 2 } });

    await expect(serviceLibrary.deactivateService('service-1'))
      .rejects.toMatchObject({
        status: 409,
        message: 'Service is still referenced and cannot be archived',
        references: expect.objectContaining({
          scheduled_services: 2,
          blocking_total: 2,
        }),
      });

    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('blocks archiving when live schedules reference the legacy service type text', async () => {
    mockServiceDb({ counts: { scheduled_services: [0, 1] } });

    await expect(serviceLibrary.deactivateService('service-1'))
      .rejects.toMatchObject({
        status: 409,
        references: expect.objectContaining({
          scheduled_services: 0,
          scheduled_services_by_type: 1,
          blocking_total: 1,
        }),
      });

    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('fails closed when archive reference checks error', async () => {
    db.mockImplementation((table) => {
      if (table === 'services') return servicesQuery(serviceRow(), serviceRow({ is_active: false, is_archived: true }));
      if (table === 'scheduled_services') throw new Error('schema drift');
      return countQuery(0);
    });

    await expect(serviceLibrary.deactivateService('service-1'))
      .rejects.toThrow('schema drift');

    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('rejects creating a fixed-price service without a positive base price', async () => {
    mockServiceDb();

    await expect(serviceLibrary.createService({
      name: 'Fixed No Price',
      pricing_type: 'fixed',
    })).rejects.toMatchObject({
      status: 400,
      message: 'Fixed pricing requires a base price greater than zero',
    });

    await expect(serviceLibrary.createService({
      name: 'Fixed Zero Price',
      pricing_type: 'fixed',
      base_price: 0,
    })).rejects.toMatchObject({ status: 400 });

    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('a fixed price under half a cent is refused: the column keeps whole cents, so it would save as $0.00', async () => {
    const inserted = [];
    db.mockImplementation(() => ({
      insert: jest.fn((row) => {
        inserted.push(row);
        return { returning: jest.fn(async () => [{ id: 'service-3', ...row }]) };
      }),
    }));

    for (const basePrice of [0.004, '0.0049']) {
      await expect(serviceLibrary.createService({ name: 'Fixed Sub Cent', pricing_type: 'fixed', base_price: basePrice }))
        .rejects.toMatchObject({ status: 400, message: 'Fixed pricing requires a base price greater than zero' });
    }
    expect(inserted).toEqual([]);

    // Half a cent and up keeps at least one cent.
    await serviceLibrary.createService({ name: 'Fixed Half Cent', pricing_type: 'fixed', base_price: 0.005 });
    expect(inserted).toHaveLength(1);
    expect(auditServiceCatalogChange).toHaveBeenCalledTimes(1);
  });

  test('rejects an inverted price range on create', async () => {
    mockServiceDb();

    await expect(serviceLibrary.createService({
      name: 'Inverted Range',
      pricing_type: 'variable',
      price_range_min: 200,
      price_range_max: 100,
    })).rejects.toMatchObject({
      status: 400,
      message: 'price_range_min cannot exceed price_range_max',
    });
  });

  test('rejects switching a priceless service to fixed pricing', async () => {
    mockServiceDb({ before: serviceRow({ pricing_type: 'variable', base_price: null }) });

    await expect(serviceLibrary.updateService('service-1', { pricing_type: 'fixed' }))
      .rejects.toMatchObject({
        status: 400,
        message: 'Fixed pricing requires a base price greater than zero',
      });

    expect(auditServiceCatalogChange).not.toHaveBeenCalled();
  });

  test('rejects clearing the base price of a fixed-price service', async () => {
    mockServiceDb({ before: serviceRow({ pricing_type: 'fixed', base_price: '150' }) });

    await expect(serviceLibrary.updateService('service-1', { base_price: '' }))
      .rejects.toMatchObject({ status: 400 });
  });

  test('rejects a partial update that inverts the stored price range', async () => {
    mockServiceDb({ before: serviceRow({ pricing_type: 'variable', price_range_max: '100' }) });

    await expect(serviceLibrary.updateService('service-1', { price_range_min: 200 }))
      .rejects.toMatchObject({
        status: 400,
        message: 'price_range_min cannot exceed price_range_max',
      });
  });

  test('accepts the seasonal_feb_oct frequency on a catalog edit (mosquito seasonal, 20260805000010)', async () => {
    // The admin ServiceForm submits the complete row, so after the
    // activation migration stamps frequency='seasonal_feb_oct', ANY edit to
    // the seasonal service replays that value — the validator rejecting it
    // would brick every catalog edit on the row (codex #3225 P2).
    const before = serviceRow({ service_key: 'mosquito_seasonal', frequency: 'seasonal_feb_oct' });
    const after = serviceRow({ service_key: 'mosquito_seasonal', frequency: 'seasonal_feb_oct', name: 'Renamed' });
    mockServiceDb({ before, after });

    await expect(serviceLibrary.updateService('service-1', { name: 'Renamed', frequency: 'seasonal_feb_oct' }))
      .resolves.toEqual(after);
  });

  test('rejects an unknown service frequency', async () => {
    mockServiceDb();

    await expect(serviceLibrary.updateService('service-1', { frequency: 'fortnightly' }))
      .rejects.toMatchObject({ status: 400, message: 'Invalid service frequency' });
  });

  test('allows non-pricing edits to a legacy row with inconsistent pricing', async () => {
    const before = serviceRow({ pricing_type: 'fixed', base_price: null });
    const after = serviceRow({ pricing_type: 'fixed', base_price: null, name: 'Renamed' });
    mockServiceDb({ before, after });

    await expect(serviceLibrary.updateService('service-1', { name: 'Renamed' }))
      .resolves.toEqual(after);
  });

  test('allows a full-form save that does not change pricing values on a legacy row', async () => {
    // The admin forms submit every field on save, including unchanged
    // pricing (empty inputs arrive as ''), so the guard must compare
    // values, not payload presence.
    const before = serviceRow({ pricing_type: 'fixed', base_price: null, price_range_min: null });
    const after = serviceRow({ pricing_type: 'fixed', base_price: null, name: 'Renamed' });
    mockServiceDb({ before, after });

    await expect(serviceLibrary.updateService('service-1', {
      name: 'Renamed',
      pricing_type: 'fixed',
      base_price: '',
      price_range_min: '',
      price_range_max: '',
    })).resolves.toEqual(after);
  });

  test('still rejects when a full-form save changes pricing on an inconsistent row', async () => {
    const before = serviceRow({ pricing_type: 'variable', base_price: null });
    mockServiceDb({ before });

    await expect(serviceLibrary.updateService('service-1', {
      name: 'Renamed',
      pricing_type: 'fixed',
      base_price: '',
    })).rejects.toMatchObject({
      status: 400,
      message: 'Fixed pricing requires a base price greater than zero',
    });
  });

  test('archives and audits services with no blocking references', async () => {
    const before = serviceRow();
    const after = serviceRow({ is_active: false, is_archived: true });
    mockServiceDb({ before, after });

    await expect(serviceLibrary.deactivateService('service-1', {
      audit: { actorId: 'tech-1' },
    })).resolves.toEqual(after);

    expect(auditServiceCatalogChange).toHaveBeenCalledWith(expect.objectContaining({
      tech_user_id: 'tech-1',
      service_id: 'service-1',
      change_type: 'archive',
      references: expect.objectContaining({ blocking_total: 0 }),
    }));
  });

  test('validates package replacement items before any write', () => {
    expect(() => validatePackagePayload({
      name: 'Gold',
      items: [{ service_id: 'not-a-uuid' }],
    })).toThrow(/valid service_id/);

    expect(() => validatePackagePayload({ discount_pct: 101 }))
      .toThrow(/cannot exceed 100/);
  });

  test('normalizes valid package metadata and items', () => {
    expect(validatePackagePayload({
      name: ' Gold ',
      discount_pct: '15',
      is_active: 'true',
      ignored: 'nope',
      items: [{
        service_id: '11111111-1111-1111-1111-111111111111',
        included_visits: '4',
        addon_discount_pct: '10',
      }],
    })).toEqual({
      packageData: { name: 'Gold', discount_pct: 15, is_active: true },
      items: [{
        service_id: '11111111-1111-1111-1111-111111111111',
        is_included: true,
        included_visits: 4,
        addon_discount_pct: 10,
        sort_order: 0,
      }],
    });
  });

  test('rejects a partial package price edit that inverts the stored range', () => {
    expect(() => assertPackagePriceRange({
      monthly_price_min: 250,
      monthly_price_max: 200,
    })).toThrow(/monthly_price_min cannot exceed monthly_price_max/);
  });

  test('rejects fractional operational integers and invalid duration bounds', () => {
    expect(() => serviceLibrary.__private.validateServicePayload({
      name: 'Bad Photos',
      required_photo_count: 1.5,
    })).toThrow(/required_photo_count must be a whole number/);
  });

  test('rejects malformed service-library JSON instead of erasing it', async () => {
    mockServiceDb({ before: serviceRow() });
    await expect(serviceLibrary.updateService('service-1', {
      default_products: '[not json',
    })).rejects.toMatchObject({ status: 400, message: 'default_products must be valid JSON' });
  });

  // Close-out rules (owner 2026-12-21): a guessed row is held to a fresh guess, not its stored
  // boxes, and the stored boxes can lag the guess. Live, a foam termite row showed a report only
  // while its visits were held to a product log, 2 photos and a customer notice.
  const laggingFoam = (source) => serviceRow({
    service_key: 'termite_foam', name: 'Termite Foam Service', category: 'termite',
    closeout_requirements_source: source, requires_service_report: true, requires_application_log: false,
    required_photo_count: 0, requires_customer_signature: false, requires_customer_notice: false,
  });
  const IN_FORCE_FOAM = { requires_service_report: true, requires_application_log: true, required_photo_count: 2,
    requires_customer_signature: false, requires_customer_notice: true };

  test('changing one close-out box on a guessed service keeps the other rules in force', async () => {
    const before = laggingFoam('inferred_v1');
    const query = servicesQuery(before, before);
    db.mockImplementation(() => query);
    await serviceLibrary.updateService(before.id, { requires_customer_signature: true });
    expect(query.update.mock.calls[0][0]).toMatchObject({
      ...IN_FORCE_FOAM, requires_customer_signature: true, closeout_requirements_source: 'manual',
    });
  });

  test('changing one close-out box on a hand-set service keeps its other boxes as set', async () => {
    const before = laggingFoam('manual');
    const query = servicesQuery(before, before);
    db.mockImplementation(() => query);
    await serviceLibrary.updateService(before.id, { requires_customer_signature: true });
    expect(query.update.mock.calls[0][0]).toMatchObject({ requires_service_report: true, requires_application_log: false,
      required_photo_count: 0, requires_customer_signature: true, requires_customer_notice: false, closeout_requirements_source: 'manual' });
  });

  test('the Service Library reads each service with the close-out rules in force', async () => {
    const list = require('../routes/admin-services').stack
      .find((layer) => layer.route?.path === '/' && layer.route.methods.get).route.stack.at(-1).handle;
    const spy = jest.spyOn(serviceLibrary, 'getServices')
      .mockResolvedValue({ services: [laggingFoam('inferred_v1'), laggingFoam('manual')], total: 2 });
    const res = { json: jest.fn() };
    try {
      await list({ query: {} }, res, (error) => { throw error; });
    } finally {
      spy.mockRestore();
    }
    const [guessed, handSet] = res.json.mock.calls[0][0].services;
    expect(guessed).toMatchObject({ requires_application_log: false, closeout_in_force: { ...IN_FORCE_FOAM, guessed: true } });
    expect(handSet.closeout_in_force).toEqual({ requires_service_report: true, requires_application_log: false,
      required_photo_count: 0, requires_customer_signature: false, requires_customer_notice: false, guessed: false });
  });
});
