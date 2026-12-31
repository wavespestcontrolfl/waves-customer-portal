// Scan credit runs on every save and needs real SQL: walkup-scan-credit-postgres.test.js covers it.
jest.mock('../services/walkup-scan-credit', () => ({
  ...jest.requireActual('../services/walkup-scan-credit'), creditWalkupScan: jest.fn(async () => null),
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  SPOT_FLAG_NOTE_MAX,
  cleanSpotFlag,
  recordFieldSpotFlag,
  findSpotFlagForService,
  prepareSpotFlagDraftQuote,
  buildTechSpotFlagResponse,
  buildSpotFlagAlertPayload,
  notifyAndPrepareSpotFlag,
} = require('../services/field-spot-flag');
const pricingEngine = require('../services/pricing-engine');
const { breaksAlertRules } = require('../services/admin-alert-compose');

function createFakeKnex({ customer = null, existingLead = null, visitDupLead = null, insertError = null, properties = [], visits = [] } = {}) {
  const inserts = [];

  function tableChain(table) {
    const chain = {
      join: jest.fn(() => chain),
      where: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      whereIn: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      columnInfo: jest.fn(async () => ({
        service_address_line1: {}, service_address_line2: {}, service_address_city: {}, service_address_zip: {},
      })),
      distinct: jest.fn(async () => (table === 'scheduled_services' ? visits : [])),
      select: jest.fn(async () => (table === 'customer_properties' ? (properties || []) : [])),
      first: jest.fn(async () => {
        if (table === 'customers') return customer;
        if (table === 'leads') return existingLead;
        if (String(table).startsWith('lead_activities')) return visitDupLead;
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
  let prevPhase1Gate;
  beforeEach(() => {
    prevPhase1Gate = process.env.GATE_FAST_COMPLETE_PHASE1;
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
  });
  afterEach(() => {
    if (prevPhase1Gate === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
    else process.env.GATE_FAST_COMPLETE_PHASE1 = prevPhase1Gate;
  });

  const completed = { id: 'svc-1', customerId: 'cust-1', date: '2026-12-01' };

  test('recordFieldSpotFlag stays dark with zero DB queries/writes while GATE_FAST_COMPLETE_PHASE1 is off, while findSpotFlagForService still recovers prior committed leads on retry', async () => {
    delete process.env.GATE_FAST_COMPLETE_PHASE1;
    const trx = createFakeKnex({
      customer: { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera' },
    });
    const res = await recordFieldSpotFlag(trx, {
      completed,
      spotFlag: { serviceKey: 'pest_control', note: 'Ant mounds' },
      actor: { technicianId: 'tech-2' },
    });
    expect(res).toEqual({ status: 'gate_off' });
    expect(trx).not.toHaveBeenCalled();
    expect(trx.raw).not.toHaveBeenCalled();
    expect(trx.inserts).toHaveLength(0);

    const chain = {
      join: jest.fn(() => chain),
      where: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      first: jest.fn().mockResolvedValue({
        leadId: 'lead-pre-flip-1',
        customerId: 'cust-1',
        first_name: 'Alex',
        last_name: 'Rivera',
        phone: '+19415550199',
        city: 'Sarasota',
        zip: '34231',
        service: 'Lawn Care',
        metadata: JSON.stringify({ notes: 'Committed before flip' }),
      }),
    };
    const conn = jest.fn(() => chain);
    expect(await findSpotFlagForService(conn, 'svc-1')).toMatchObject({
      status: 'created',
      leadId: 'lead-pre-flip-1',
      note: 'Committed before flip',
    });
  });

  test('creates an internal tech_spot_flag lead and activity without throwing', async () => {
    const trx = createFakeKnex({
      customer: {
        id: 'cust-1',
        first_name: 'Alex',
        last_name: 'Rivera',
        phone: '+19415550199',
        email: 'alex@example.com',
        address_line1: '100 Pine St',
        city: 'Sarasota',
        zip: '34231',
        property_type: 'commercial',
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
      serviceKey: 'pest_control',
      service: 'Pest Control',
      note: 'Ant mounds along patio edge',
      serviceDate: '2026-12-01',
      technicianId: 'tech-2',
      spottedBy: 'Jordan Lee',
      premise: {
        customer_id: 'cust-1',
        address: '100 Pine St',
        unit: null,
        city: 'Sarasota',
        zip: '34231',
      },
    });
    expect(trx.inserts).toHaveLength(2);
    expect(trx.inserts[0]).toMatchObject({
      table: 'leads',
      row: {
        customer_id: 'cust-1',
        address: '100 Pine St',
        is_commercial: true,
        is_residential: false,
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
        description: 'Field spot & flag by Jordan Lee: Pest Control - Ant mounds along patio edge',
        performed_by: 'Jordan Lee',
      },
    });
    expect(JSON.parse(trx.inserts[1].row.metadata)).toEqual({
      source: 'field_spot_flag',
      serviceId: 'svc-1',
      serviceKey: 'pest_control',
      serviceDate: '2026-12-01',
      technicianId: 'tech-2',
      premise: {
        customer_id: 'cust-1',
        address: '100 Pine St',
        unit: null,
        city: 'Sarasota',
        zip: '34231',
      },
      notes: 'Ant mounds along patio edge',
    });
  });

  test('findSpotFlagForService recovers stored lead metadata and fails soft on errors', async () => {
    const chain = {
      join: jest.fn(() => chain),
      where: jest.fn(() => chain),
      whereNull: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      first: jest.fn().mockResolvedValue({
        leadId: 'lead-recovered-1',
        customerId: 'cust-1',
        first_name: 'Alex',
        last_name: 'Rivera',
        phone: '+19415550199',
        city: 'Sarasota',
        zip: '34231',
        service: 'Lawn Care',
        metadata: JSON.stringify({ notes: 'Patchy turf in back yard' }),
      }),
    };
    const conn = jest.fn(() => chain);

    expect(await findSpotFlagForService(conn, 'svc-1')).toEqual({
      status: 'created',
      leadId: 'lead-recovered-1',
      customerId: 'cust-1',
      customerName: 'Alex Rivera',
      phone: '+19415550199',
      area: 'Sarasota',
      zip: '34231',
      serviceKey: null,
      service: 'Lawn Care',
      note: 'Patchy turf in back yard',
    });

    const brokenConn = jest.fn(() => { throw new Error('db offline'); });
    expect(await findSpotFlagForService(brokenConn, 'svc-1')).toBeNull();
  });

  test('new_lead notification surfaces field spot-flag note without losing existing message behavior', () => {
    const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
    const built = TRIGGER_REGISTRY.new_lead.build({
      leadId: 'lead-1',
      customerId: 'cust-1',
      name: 'Alex Rivera',
      source: 'Tech Spot & Flag',
      area: 'Sarasota',
      service: 'Pest Control',
      note: 'Ant mounds along patio edge',
      title: 'Field spot & flag',
    });
    expect(built.title).toBe('Field spot & flag');
    expect(built.body).toContain('Ant mounds along patio edge');
    expect(built.link).toBe('/admin/leads?lead=lead-1');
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

function createDraftFakeKnex({
  lead = { id: 'lead-1', customer_id: 'cust-1', estimate_id: null },
  customer = {
    id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', phone: '+19415550199', email: 'alex@example.com',
    address_line1: '100 Pine St', city: 'Sarasota', state: 'FL', zip: '34231',
    property_type: 'single_family', lawn_type: 'st_augustine', property_sqft: 4500, lot_sqft: 9500, bed_sqft: 800,
  },
  properties = [],
  existingEstimates = [],
  acceptedEstimates = [],
  turfProfile = null,
  insertEstimateError = null,
  leadLinkUpdateCount = 1,
  linkedEstimateRow = null,
  estimatesById = {},
  technicians = [{ id: 'tech-2', employment_type: 'w2', active: true }],
} = {}) {
  const inserts = [];
  const updates = [];
  const locks = [];
  let txCount = 0;
  let txRolledBack = false;
  const k = jest.fn((table) => {
    let statusFilter = null;
    let statusIn = null;
    let rawLeadLookup = false;
    let whereCond = null;
    const chain = {
      where: jest.fn((cond) => { whereCond = cond; if (cond && cond.status) statusFilter = cond.status; return chain; }),
      whereNull: jest.fn(() => chain),
      whereIn: jest.fn((_col, vals) => { statusIn = vals; return chain; }),
      whereRaw: jest.fn((sql) => { if (String(sql).includes("lead_id")) rawLeadLookup = true; return chain; }),
      whereExists: jest.fn((cb) => {
        const sub = {
          clauses: {},
          select: jest.fn(() => sub),
          from: jest.fn((t) => { sub.fromTable = t; return sub; }),
          where: jest.fn((col, val) => { sub.clauses[col] = val; return sub; }),
        };
        if (typeof cb === 'function') cb.call(sub);
        chain._existsSub = sub;
        return chain;
      }),
      forUpdate: jest.fn(() => { locks.push({ table, whereCond }); return chain; }),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      first: jest.fn(async () => {
        if (table === 'leads') return lead;
        if (table === 'customers') return customer;
        if (table === 'customer_properties') return whereCond?.id ? properties.find((p) => p.id === whereCond.id) || null : properties[0] || null;
        if (table === 'customer_turf_profiles') return turfProfile;
        if (table === 'estimates' && whereCond?.id && estimatesById[whereCond.id]) return estimatesById[whereCond.id];
        if (table === 'estimates' && (rawLeadLookup || whereCond?.id)) return linkedEstimateRow;
        return null;
      }),
      select: jest.fn(async () => {
        if (table === 'customer_properties') return properties;
        if (table === 'estimates' && statusFilter === 'accepted') return acceptedEstimates;
        if (table === 'estimates' && statusIn) return existingEstimates;
        return [];
      }),
      insert: jest.fn((row) => {
        if (table === 'estimates' && insertEstimateError) throw insertEstimateError;
        inserts.push({ table, row });
        return {
          returning: jest.fn(async () => [{ id: 'est-draft-1' }]),
          then: (res, rej) => Promise.resolve([1]).then(res, rej),
          catch: (fn) => Promise.resolve([1]).catch(fn),
        };
      }),
      update: jest.fn((patch) => {
        let matched = true;
        if (table === 'estimates' && chain._existsSub?.fromTable === 'technicians') {
          const c = chain._existsSub.clauses;
          matched = technicians.some((t) => (
            String(t.id) === String(c['technicians.id'])
            && t.employment_type === c['technicians.employment_type']
            && t.active === c['technicians.active']
          ));
        }
        if (matched) updates.push({ table, patch });
        const result = table === 'leads' ? leadLinkUpdateCount : (matched ? 1 : 0);
        return {
          returning: jest.fn(async () => (matched ? [patch] : [])),
          then: (res, rej) => Promise.resolve(result).then(res, rej),
          catch: (fn) => Promise.resolve(result).catch(fn),
        };
      }),
    };
    return chain;
  });
  k.raw = jest.fn((sql) => sql);
  k.transaction = jest.fn(async (fn) => {
    txCount += 1;
    try {
      return await fn(k);
    } catch (err) {
      txRolledBack = true;
      throw err;
    }
  });
  k.inserts = inserts;
  k.updates = updates;
  k.locks = locks;
  k.getTxStats = () => ({ txCount, txRolledBack });
  return k;
}

describe('Phase 2 Flag-to-Quote (Office Review First) guard tests', () => {
  let prevGate;
  beforeEach(() => {
    prevGate = process.env.GATE_FAST_COMPLETE_PHASE1;
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
  });
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
    else process.env.GATE_FAST_COMPLETE_PHASE1 = prevGate;
  });

  const realEngineDeps = {
    pricingEngine: {
      needsSync: () => false,
      generateEstimate: pricingEngine.generateEstimate,
    },
    loadOwnedRecurringServiceKeys: async () => ['pest_control'],
    resolveCustomerQualifyingEvidence: async () => ({ tierKeys: ['pest_control'], setupWaiverKeys: ['pest_control'] }),
    computeMembershipContext: async (_trx, { estData }) => ({
      isExistingCustomer: true,
      tier: 'silver',
      tierLabel: 'Silver',
      tierDiscountPct: 5,
      existingServiceKeys: ['pest_control'],
      newServices: (estData?.lineItems || []).map((l) => ({ key: l.service })),
    }),
    customerHasOnlyPrimaryPremises: async () => true,
    getCachedLookup: async () => null,
  };

  test('GUARD 1: Flag-to-Quote always persists status=draft with office review required and triggers zero customer comms', async () => {
    const knex = createDraftFakeKnex();
    const res = await prepareSpotFlagDraftQuote(knex, {
      status: 'created',
      leadId: 'lead-1',
      customerId: 'cust-1',
      customerName: 'Alex Rivera',
      serviceKey: 'lawn_care',
      service: 'Lawn Care',
      note: 'Chinch bug damage along front curb',
    }, {
      completed: { id: 'svc-1', customerId: 'cust-1' },
      actor: { technicianId: 'tech-2', technician: { name: 'Jordan Lee' } },
      deps: realEngineDeps,
    });

    expect(res).toEqual({ draftQuoteStatus: 'draft_created', draftCreated: true, estimateId: 'est-draft-1' });
    const estInsert = knex.inserts.find((i) => i.table === 'estimates');
    expect(estInsert).toBeTruthy();
    expect(estInsert.row.status).toBe('draft');
    expect(estInsert.row.source).toBe('field_spot_flag');
    expect(estInsert.row.pricing_authority).toBe('SERVER');
    expect(estInsert.row.notes).toBeNull();
    expect(estInsert.row.sent_at).toBeUndefined();
    expect(estInsert.row.annual_total).toBeGreaterThan(0);

    const estData = JSON.parse(estInsert.row.estimate_data);
    expect(estData.lead_id).toBe('lead-1');
    expect(estData.fieldSpotFlag.officeReviewRequired).toBe(true);
    expect(estData.estimatorEngine.lane).toBe('yellow');
    expect(estData.estimatorEngine.origin).toBe('field_spot_flag');

    // Guard: completion retries prefer original spotFlag.technicianId over retrying actor and invoke gated autoFillSoldBy.
    const autoFillSpy = jest.fn(async (_trx, est) => est);
    const retryKnex = createDraftFakeKnex();
    await prepareSpotFlagDraftQuote(retryKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', customerName: 'Alex Rivera',
      serviceKey: 'lawn_care', service: 'Lawn Care', technicianId: 'tech-orig-7',
    }, {
      completed: { id: 'svc-1', customerId: 'cust-1' },
      actor: { technicianId: 'admin-retry-9', technician: { name: 'Admin Retry' } },
      deps: { ...realEngineDeps, autoFillSoldBy: autoFillSpy },
    });
    const retryInsert = retryKnex.inserts.find((i) => i.table === 'estimates');
    expect(retryInsert.row.created_by_technician_id).toBe('tech-orig-7');
    expect(autoFillSpy).toHaveBeenCalledTimes(1);
    expect(autoFillSpy.mock.calls[0][1]).toMatchObject({ id: 'est-draft-1', customer_id: 'cust-1', sold_by_source: null });
    expect(estData.priorQualifyingServices).toEqual(['pest_control']);
    expect(knex.updates).toContainEqual({ table: 'leads', patch: { estimate_id: 'est-draft-1' } });
    expect(knex.inserts.some((i) => /sms|email|message|outbox/i.test(i.table))).toBe(false);
  });

  test('GUARD 2: technician completion payload strictly omits all dollar amounts, prices, and estimate details', async () => {
    const triggerNotification = jest.fn(async () => ({ ok: true }));
    const techResp = await notifyAndPrepareSpotFlag(createDraftFakeKnex(), {
      status: 'created',
      leadId: 'lead-1',
      customerId: 'cust-1',
      customerName: 'Alex Rivera',
      area: 'Sarasota',
      zip: '34231',
      phone: '+19415550199',
      serviceKey: 'lawn_care',
      service: 'Lawn Care',
      note: 'Brown patch in back turf',
    }, {
      svc: { id: 'svc-1', customer_id: 'cust-1' },
      actor: { technicianId: 'tech-2', technician: { name: 'Jordan Lee' } },
      deps: { ...realEngineDeps, triggerNotification },
    });

    expect(techResp).toEqual({ status: 'created', leadId: 'lead-1', draftCreated: true });
    expect(Object.keys(techResp).sort()).toEqual(['draftCreated', 'leadId', 'status']);
    const serialized = JSON.stringify(techResp);
    expect(serialized).not.toMatch(/price|total|monthly|annual|onetime|perApp|amount|estimateData|estimateId|\$/i);

    expect(buildTechSpotFlagResponse({ status: 'created', leadId: 'lead-2', monthlyTotal: 89 }, { draftCreated: true, estimateId: 'est-9', annualTotal: 1068 }))
      .toEqual({ status: 'created', leadId: 'lead-2', draftCreated: true });

    expect(triggerNotification).toHaveBeenCalledTimes(1);
    const alertPayload = triggerNotification.mock.calls[0][1];
    const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
    const built = TRIGGER_REGISTRY.new_lead.build(alertPayload);
    expect(built.title).toBe('Field spot & flag — draft ready');
    expect(built.body).toContain('Draft quote ready for office review');
    expect(built.link).toBe('/admin/estimates?estimateId=est-draft-1');
    expect(breaksAlertRules(built.title)).toBe(false);
    expect(breaksAlertRules(built.body)).toBe(false);
  });

  test('GUARD 3: draft creation errors fail soft and never break visit completion or suppress the office alert', async () => {
    const triggerNotification = jest.fn(async () => ({ ok: true }));
    const knex = createDraftFakeKnex({ insertEstimateError: Object.assign(new Error('estimates write failed'), { code: '57P01' }) });
    const techResp = await notifyAndPrepareSpotFlag(knex, {
      status: 'created',
      leadId: 'lead-1',
      customerId: 'cust-1',
      customerName: 'Alex Rivera',
      area: 'Sarasota',
      serviceKey: 'lawn_care',
      service: 'Lawn Care',
      note: 'Turf stress',
    }, {
      svc: { id: 'svc-1', customer_id: 'cust-1' },
      deps: { ...realEngineDeps, triggerNotification },
    });

    expect(techResp).toEqual({ status: 'created', leadId: 'lead-1', draftCreated: false });
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(triggerNotification.mock.calls[0][1].title).toBe('Field spot & flag');
    expect(triggerNotification.mock.calls[0][1].link).toBeUndefined();
  });

  test('dedupes existing same-line open/accepted estimate within 14d, active recurring service, and already-linked leads', async () => {
    const dupEstKnex = createDraftFakeKnex({
      existingEstimates: [{ id: 'est-old-1', address: '100 Pine St, Sarasota, FL 34231', service_interest: 'Lawn Care', estimate_data: {} }],
    });
    expect(await prepareSpotFlagDraftQuote(dupEstKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'skipped_existing', draftCreated: false, existingEstimateId: 'est-old-1' });
    expect(dupEstKnex.inserts).toHaveLength(0);

    const activeKnex = createDraftFakeKnex();
    expect(await prepareSpotFlagDraftQuote(activeKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'skipped_existing', draftCreated: false, reason: 'active_recurring_service' });

    const linkedKnex = createDraftFakeKnex({
      lead: { id: 'lead-1', customer_id: 'cust-1', estimate_id: 'est-existing-7' },
      linkedEstimateRow: { id: 'est-existing-7', status: 'draft', source: 'field_spot_flag' },
    });
    expect(await prepareSpotFlagDraftQuote(linkedKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'already_linked', draftCreated: false, estimateId: 'est-existing-7', linkedBySpotFlag: true });
  });

  test('returns needs_office_scoping without fabricating sqft when dimensions are missing or service is other', async () => {
    const bareCustomer = { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', address_line1: '100 Pine St', city: 'Sarasota', zip: '34231' };
    const noDimsKnex = createDraftFakeKnex({ customer: bareCustomer });

    expect(await prepareSpotFlagDraftQuote(noDimsKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'other', service: 'Field Yard Observation',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false });

    expect(await prepareSpotFlagDraftQuote(noDimsKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control',
    }, { deps: { ...realEngineDeps, loadOwnedRecurringServiceKeys: async () => [], resolveCustomerQualifyingEvidence: async () => ({ tierKeys: [], setupWaiverKeys: [] }) } }))
      .toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

    expect(await prepareSpotFlagDraftQuote(noDimsKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: realEngineDeps }))
      .toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

    expect(noDimsKnex.inserts).toHaveLength(0);

    // Pest control succeeds cleanly when real homeSqFt exists on a prior accepted estimate
    const withHomeKnex = createDraftFakeKnex({
      customer: bareCustomer,
      acceptedEstimates: [{ address: '100 Pine St, Sarasota, FL 34231', estimate_data: { engineInputs: { homeSqFt: 2200, lotSqFt: 8500, stories: 1 } } }],
    });
    const pestRes = await prepareSpotFlagDraftQuote(withHomeKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control', note: 'Ants on lanai',
    }, { deps: { ...realEngineDeps, loadOwnedRecurringServiceKeys: async () => [], resolveCustomerQualifyingEvidence: async () => ({ tierKeys: [], setupWaiverKeys: [] }) } });
    expect(pestRes).toEqual({ draftQuoteStatus: 'draft_created', draftCreated: true, estimateId: 'est-draft-1' });
    const sanitizedAlert = buildSpotFlagAlertPayload({ leadId: 'lead-1', customerId: 'cust-1', customerName: 'Alex', service: 'Pest Control', note: 'Ants! [urgent]' }, pestRes);
    expect(sanitizedAlert.note).toBe('Draft quote ready for office review — Ants urgent');
    expect(breaksAlertRules(sanitizedAlert.note)).toBe(false);

    // Tree & Shrub succeeds cleanly when real bed_sqft exists
    const tsKnex = createDraftFakeKnex();
    expect(await prepareSpotFlagDraftQuote(tsKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'tree_shrub', service: 'Tree & Shrub Care', note: 'Scale on palms',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'draft_created', draftCreated: true, estimateId: 'est-draft-1' });
    // A new shrub quote holds 4 and 6 visits, and the customer picks (owner 2026-12-29).
    const shrubs = JSON.parse(tsKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data);
    expect(shrubs.result.results.ts.map((row) => row.tier)).toEqual(['standard', 'four_x']);
  });

  test('P0-1: secondary properties never inherit primary turf/customer dimensions and visited property sqft beats account turf profile', async () => {
    const secondaryBare = { id: 'prop-2', address_line1: '200 Oak Ave', city: 'Sarasota', state: 'FL', zip: '34231', property_sqft: null, lot_sqft: null };
    const secBareKnex = createDraftFakeKnex({
      properties: [secondaryBare],
      turfProfile: { lawn_sqft: 9000, grass_type: 'st_augustine' },
    });
    expect(await prepareSpotFlagDraftQuote(secBareKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { completed: { id: 'svc-2', propertyId: 'prop-2' }, deps: realEngineDeps }))
      .toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });
    expect(secBareKnex.inserts).toHaveLength(0);

    // Visited property's own measured area beats account-wide customer_turf_profiles
    const primaryMeasured = { id: 'prop-1', address_line1: '100 Pine St', city: 'Sarasota', state: 'FL', zip: '34231', property_sqft: 3100 };
    const measuredKnex = createDraftFakeKnex({
      properties: [primaryMeasured],
      turfProfile: { lawn_sqft: 9800, grass_type: 'st_augustine' },
    });
    const res = await prepareSpotFlagDraftQuote(measuredKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { completed: { id: 'svc-3', propertyId: 'prop-1' }, deps: realEngineDeps });
    expect(res.draftCreated).toBe(true);
    const data = JSON.parse(measuredKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data);
    expect(data.engineInputs.measuredTurfSf).toBe(3100);
  });

  test('P0-2: commercial pest never treats homeSqFt as measured footprint and requires verified footprintSqFt', async () => {
    const commCustomer = { id: 'cust-1', first_name: 'Bay', last_name: 'Plaza', address_line1: '500 Main St', city: 'Sarasota', state: 'FL', zip: '34236', property_type: 'commercial' };
    const noFpKnex = createDraftFakeKnex({
      customer: commCustomer,
      acceptedEstimates: [{ address: '500 Main St, Sarasota, FL 34236', estimate_data: { engineInputs: { homeSqFt: 6000, stories: 2 } } }],
    });
    const openDeps = { ...realEngineDeps, loadOwnedRecurringServiceKeys: async () => [], resolveCustomerQualifyingEvidence: async () => ({ tierKeys: [], setupWaiverKeys: [] }) };
    expect(await prepareSpotFlagDraftQuote(noFpKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control',
    }, { deps: openDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });
    expect(noFpKnex.inserts).toHaveLength(0);

    const verifiedFpKnex = createDraftFakeKnex({
      customer: commCustomer,
      acceptedEstimates: [{ address: '500 Main St, Sarasota, FL 34236', estimate_data: { engineInputs: { footprintSqFt: 3000, buildingSizeMeasured: true, stories: 2 } } }],
    });
    const okRes = await prepareSpotFlagDraftQuote(verifiedFpKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control',
    }, { deps: openDeps });
    expect(okRes.draftCreated).toBe(true);
    const data = JSON.parse(verifiedFpKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data);
    expect(data.engineInputs.footprintSqFt).toBe(3000);
    expect(data.engineInputs.buildingSizeMeasured).toBe(true);
  });

  test('P1-1 & P1-2: locks lead inside transaction, rolls back on link conflict, checks ownership separately from WaveGuard, and defers on lookup failure', async () => {
    const lockKnex = createDraftFakeKnex({ leadLinkUpdateCount: 0 });
    const conflictRes = await prepareSpotFlagDraftQuote(lockKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: realEngineDeps });
    expect(conflictRes).toEqual({ draftQuoteStatus: 'error', draftCreated: false });
    expect(lockKnex.locks.map((l) => l.table)).toEqual(['customers', 'leads']);
    expect(lockKnex.locks[0]).toEqual({ table: 'customers', whereCond: { id: 'cust-1' } });
    expect(lockKnex.locks[1]).toEqual({ table: 'leads', whereCond: { id: 'lead-1', customer_id: 'cust-1' } });
    expect(lockKnex.getTxStats()).toEqual({ txCount: 1, txRolledBack: true });

    // Commercial recurring ownership blocks draft even when WaveGuard tierKeys is empty
    const commOwnedKnex = createDraftFakeKnex();
    expect(await prepareSpotFlagDraftQuote(commOwnedKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: { ...realEngineDeps, loadOwnedRecurringServiceKeys: async () => ['lawn_care'], resolveCustomerQualifyingEvidence: async () => ({ tierKeys: [], setupWaiverKeys: [] }) } }))
      .toEqual({ draftQuoteStatus: 'skipped_existing', draftCreated: false, reason: 'active_recurring_service' });

    // Lookup failure defers cleanly to office scoping instead of silently assuming no existing services
    const errLookupKnex = createDraftFakeKnex();
    expect(await prepareSpotFlagDraftQuote(errLookupKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: { ...realEngineDeps, loadOwnedRecurringServiceKeys: async () => { throw new Error('db timeout'); } } }))
      .toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'existing_services_unavailable' });
  });

  test('R2 fixes: address/property mismatch guard, WaveGuard tierKeys only, enriched_snapshot cache hit, and retry draft alert recovery', async () => {
    // Visit stamped for B must NOT attach sole active property A's dims or property_id
    const solePropA = { id: 'prop-a', address_line1: '100 Pine St', city: 'Sarasota', state: 'FL', zip: '34231', property_sqft: 5000 };
    const stampedBKnex = createDraftFakeKnex({ properties: [solePropA] });
    expect(await prepareSpotFlagDraftQuote(stampedBKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, {
      completed: { id: 'svc-b', serviceAddress: { line1: '200 Oak Ave', city: 'Sarasota', zip: '34231' } },
      deps: realEngineDeps,
    })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

    // Conflicting propertyId vs stamped visit address defers to office review
    const conflictPropKnex = createDraftFakeKnex({ properties: [solePropA] });
    expect(await prepareSpotFlagDraftQuote(conflictPropKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, {
      completed: { id: 'svc-c', propertyId: 'prop-a', serviceAddress: { line1: '200 Oak Ave', city: 'Sarasota', zip: '34231' } },
      deps: realEngineDeps,
    })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'ambiguous_property' });

    // Unenrolled customer (setupWaiverKeys non-empty, tierKeys empty) gets NO WaveGuard tier discount
    const unenrolledKnex = createDraftFakeKnex();
    const unenrolledRes = await prepareSpotFlagDraftQuote(unenrolledKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: { ...realEngineDeps, resolveCustomerQualifyingEvidence: async () => ({ tierKeys: [], setupWaiverKeys: ['pest_control'] }), computeMembershipContext: async () => null } });
    expect(unenrolledRes.draftCreated).toBe(true);
    const unenrolledEst = unenrolledKnex.inserts.find((i) => i.table === 'estimates').row;
    expect(unenrolledEst.waveguard_tier).toBe('Bronze');
    expect(JSON.parse(unenrolledEst.estimate_data).engineInputs.priorQualifyingServices).toBeUndefined();
    expect(JSON.parse(unenrolledEst.estimate_data).priorQualifyingServices).toBeUndefined();

    // Stored property_lookups DB row (`enriched_snapshot`) supplies homeSqFt for pest_control
    const bareCustomer = { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', address_line1: '100 Pine St', city: 'Sarasota', zip: '34231' };
    const cacheKnex = createDraftFakeKnex({ customer: bareCustomer });
    const cacheRes = await prepareSpotFlagDraftQuote(cacheKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control',
    }, {
      deps: {
        ...realEngineDeps,
        loadOwnedRecurringServiceKeys: async () => [],
        resolveCustomerQualifyingEvidence: async () => ({ tierKeys: [], setupWaiverKeys: [] }),
        getCachedLookup: async () => ({ enriched_snapshot: JSON.stringify({ homeSqFt: 2400, lotSqFt: 9000, stories: 1 }) }),
      },
    });
    expect(cacheRes.draftCreated).toBe(true);
    expect(JSON.parse(cacheKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data).engineInputs.homeSqFt).toBe(2400);

    // Retry after draft commit recovers draft alert link + title cleanly
    const triggerNotification = jest.fn(async () => ({ ok: true }));
    const retryKnex = createDraftFakeKnex({
      lead: { id: 'lead-1', customer_id: 'cust-1', estimate_id: 'est-draft-9' },
      linkedEstimateRow: { id: 'est-draft-9', status: 'draft', source: 'field_spot_flag' },
    });
    const retryTechResp = await notifyAndPrepareSpotFlag(retryKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', customerName: 'Alex Rivera', serviceKey: 'lawn_care', service: 'Lawn Care', note: 'Dry patches',
    }, { svc: { id: 'svc-1', customer_id: 'cust-1' }, deps: { ...realEngineDeps, triggerNotification } });
    expect(retryTechResp).toEqual({ status: 'created', leadId: 'lead-1', draftCreated: true });
    expect(triggerNotification.mock.calls[0][1].title).toBe('Field spot & flag — draft ready');
    expect(triggerNotification.mock.calls[0][1].link).toBe('/admin/estimates?estimateId=est-draft-9');

    // R3 fixes: estimate-backed secondary property (source_estimate_id only) never prices primary dims; unresolvable defers
    const estSecKnex = createDraftFakeKnex({
      properties: [solePropA],
      estimatesById: { 'est-sec-1': { id: 'est-sec-1', address: '200 Oak Ave, Sarasota, FL 34231' } },
    });
    expect(await prepareSpotFlagDraftQuote(estSecKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { completed: { id: 'svc-sec', sourceEstimateId: 'est-sec-1' }, deps: realEngineDeps }))
      .toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

    const badSrcEstKnex = createDraftFakeKnex({ properties: [solePropA] });
    expect(await prepareSpotFlagDraftQuote(badSrcEstKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { completed: { id: 'svc-bad', sourceEstimateId: 'est-missing' }, deps: realEngineDeps }))
      .toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'ambiguous_property' });

    // Primary customer with explicit zero lawn area (property_sqft: 0) and positive lot_sqft never produces a lawn quote
    const zeroCustLawnKnex = createDraftFakeKnex({
      customer: { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', address_line1: '100 Pine St', city: 'Sarasota', state: 'FL', zip: '34231', property_sqft: 0, lot_sqft: 10000 },
    });
    expect(await prepareSpotFlagDraftQuote(zeroCustLawnKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

    // R4 fixes: unlinked visit defers when single-premises proof fails; secondary address with unknown property_type defers instead of inheriting residential
    const unprovenKnex = createDraftFakeKnex();
    expect(await prepareSpotFlagDraftQuote(unprovenKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: { ...realEngineDeps, customerHasOnlyPrimaryPremises: async () => false } }))
      .toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'ambiguous_property' });

    const secNoType = { id: 'prop-sec', address_line1: '200 Oak Ave', city: 'Sarasota', state: 'FL', zip: '34231', property_sqft: 4000 };
    const secNoTypeKnex = createDraftFakeKnex({ properties: [secNoType] });
    expect(await prepareSpotFlagDraftQuote(secNoTypeKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { completed: { id: 'svc-sec2', propertyId: 'prop-sec' }, deps: realEngineDeps }))
      .toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

    // R5 P1 fixes: discard synthetic lotSizeMeasured=false AND preserve prior accepted measuredTurfSf=0
    const barePrimary = { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', address_line1: '100 Pine St', city: 'Sarasota', state: 'FL', zip: '34231', property_type: 'single_family' };
    const synthLotKnex = createDraftFakeKnex({
      customer: barePrimary,
      acceptedEstimates: [{ address: '100 Pine St, Sarasota, FL 34231', estimate_data: { engineInputs: { lotSqFt: 12000, lotSizeMeasured: false } } }],
    });
    expect(await prepareSpotFlagDraftQuote(synthLotKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

    const priorZeroTurfKnex = createDraftFakeKnex({
      customer: barePrimary,
      acceptedEstimates: [{ address: '100 Pine St, Sarasota, FL 34231', estimate_data: { engineInputs: { measuredTurfSf: 0, lotSqFt: 10000, lotSizeMeasured: true } } }],
    });
    expect(await prepareSpotFlagDraftQuote(priorZeroTurfKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

    // Pre-review P1 fixes: (1) getCachedLookup runs BEFORE runInTx locks, (2) merge prior dims across estimates, (3) current turf beats older accepted estimate
    let locksDuringCacheRead = -1;
    const poolSafeKnex = createDraftFakeKnex({ customer: barePrimary });
    const cacheSafeRes = await prepareSpotFlagDraftQuote(poolSafeKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control',
    }, {
      deps: {
        ...realEngineDeps,
        loadOwnedRecurringServiceKeys: async () => [],
        resolveCustomerQualifyingEvidence: async () => ({ tierKeys: [], setupWaiverKeys: [] }),
        getCachedLookup: async () => {
          locksDuringCacheRead = poolSafeKnex.locks.length;
          return { enriched_snapshot: JSON.stringify({ homeSqFt: 2300, lotSqFt: 8500, stories: 1 }) };
        },
      },
    });
    expect(cacheSafeRes.draftCreated).toBe(true);
    expect(locksDuringCacheRead).toBe(0);

    // Newer lawn estimate without homeSqFt does not hide older pest estimate's homeSqFt
    const mergedDimsKnex = createDraftFakeKnex({
      customer: barePrimary,
      acceptedEstimates: [
        { address: '100 Pine St, Sarasota, FL 34231', estimate_data: { engineInputs: { measuredTurfSf: 4800, lotSqFt: 9500, lotSizeMeasured: true } } },
        { address: '100 Pine St, Sarasota, FL 34231', estimate_data: { engineInputs: { homeSqFt: 2600, lotSqFt: 9000, stories: 2 } } },
      ],
    });
    const mergedRes = await prepareSpotFlagDraftQuote(mergedDimsKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control',
    }, { deps: { ...realEngineDeps, loadOwnedRecurringServiceKeys: async () => [], resolveCustomerQualifyingEvidence: async () => ({ tierKeys: [], setupWaiverKeys: [] }) } });
    expect(mergedRes.draftCreated).toBe(true);
    const mergedData = JSON.parse(mergedDimsKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data);
    expect(mergedData.engineInputs.homeSqFt).toBe(2600);
    expect(mergedData.engineInputs.lotSqFt).toBe(9500);

    // Current turf profile / customer property_sqft=0 overrides older accepted estimate's positive lawnSqFt
    const currZeroKnex = createDraftFakeKnex({
      customer: { ...barePrimary, lot_sqft: 9500 },
      turfProfile: { lawn_sqft: 0, grass_type: 'st_augustine' },
      acceptedEstimates: [{ address: '100 Pine St, Sarasota, FL 34231', estimate_data: { engineInputs: { measuredTurfSf: 5200, lotSqFt: 9500 } } }],
    });
    expect(await prepareSpotFlagDraftQuote(currZeroKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });
  });

  test('GUARD 4 (Codex P1): persists membershipSnapshot so existing lawn-plan members keep the WaveGuard setup-fee waiver, and fails closed when unavailable', async () => {
    const { shouldIncludeWaveGuardSetupFeeForRecurring, recurringServicesFromEstimateData } = require('../services/estimate-converter');
    const lawnMember = { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', address_line1: '100 Pine St', city: 'Sarasota', state: 'FL', zip: '34231', property_type: 'single_family' };
    const membershipCalls = [];
    const pestKnex = createDraftFakeKnex({
      customer: lawnMember,
      acceptedEstimates: [{ address: '100 Pine St, Sarasota, FL 34231', estimate_data: { engineInputs: { homeSqFt: 2400, lotSqFt: 9500, stories: 1 } } }],
    });
    const res = await prepareSpotFlagDraftQuote(pestKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control', note: 'Ant trails by garage',
    }, {
      completed: { id: 'svc-1', customerId: 'cust-1' },
      deps: {
        ...realEngineDeps,
        loadOwnedRecurringServiceKeys: async () => ['lawn_care'],
        resolveCustomerQualifyingEvidence: async () => ({
          tierKeys: ['lawn_care'],
          setupWaiverKeys: ['lawn_care'],
          groupedEstimate: true,
          perPropertyStreetScope: { estimateStreet: '100 pine st|sarasota|34231', customerPrimaryStreet: '100 pine st|sarasota|34231' },
        }),
        computeMembershipContext: async (_trx, args) => {
          membershipCalls.push(args);
          return { isExistingCustomer: true, tier: 'silver', tierLabel: 'Silver', tierDiscountPct: 5, existingServiceKeys: ['lawn_care'] };
        },
      },
    });
    expect(res.draftCreated).toBe(true);
    expect(membershipCalls).toHaveLength(1);
    expect(membershipCalls[0].freezeExtensionPlan).toBe(false);
    expect(membershipCalls[0].streetScope).toEqual({ estimateStreet: '100 pine st|sarasota|34231', customerPrimaryStreet: '100 pine st|sarasota|34231' });
    const row = pestKnex.inserts.find((i) => i.table === 'estimates').row;
    const estData = JSON.parse(row.estimate_data);
    expect(estData.membershipSnapshot).toMatchObject({ isExistingCustomer: true, tierLabel: 'Silver', existingServiceKeys: ['lawn_care'] });
    expect(row.waveguard_tier).toBe('Silver');
    // Real converter check: solo pest control normally charges WaveGuard setup fee, EXCEPT when membershipSnapshot.isExistingCustomer is persisted!
    const recurringServices = recurringServicesFromEstimateData(estData);
    expect(recurringServices.length).toBeGreaterThan(0);
    expect(shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices, estimateData: estData })).toBe(false);
    expect(shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices, estimateData: { ...estData, membershipSnapshot: undefined } })).toBe(true);

    // Fail closed if computeMembershipContext fails transiently for an existing qualifying member -> zero draft written
    const failKnex = createDraftFakeKnex({
      customer: lawnMember,
      acceptedEstimates: [{ address: '100 Pine St, Sarasota, FL 34231', estimate_data: { engineInputs: { homeSqFt: 2400, lotSqFt: 9500, stories: 1 } } }],
    });
    const failRes = await prepareSpotFlagDraftQuote(failKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'pest_control', service: 'Pest Control',
    }, {
      deps: {
        ...realEngineDeps,
        loadOwnedRecurringServiceKeys: async () => ['lawn_care'],
        resolveCustomerQualifyingEvidence: async () => ({ tierKeys: ['lawn_care'], setupWaiverKeys: ['lawn_care'] }),
        computeMembershipContext: async () => null,
      },
    });
    expect(failRes).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'membership_context_unavailable' });
    expect(failKnex.inserts.filter((i) => i.table === 'estimates')).toHaveLength(0);

    // Pre-push P1: lawn track resolves via customer_turf_profiles.track_key / lawn-grass-context; missing grass defers to office scoping, Bahia drafts like any lawn
    const prevV13 = process.env.GATE_LAWN_V13;
    process.env.GATE_LAWN_V13 = 'true';
    try {
      const bahiaKnex = createDraftFakeKnex({
        customer: { ...lawnMember, property_sqft: 4500, lot_sqft: 9500 },
        turfProfile: { lawn_sqft: 4500, grass_type: null, track_key: 'bahia' },
      });
      expect((await prepareSpotFlagDraftQuote(bahiaKnex, {
        status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
      }, { deps: realEngineDeps })).draftCreated).toBe(true);
      expect(JSON.parse(bahiaKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data).engineInputs.services.lawn.track).toBe('bahia');

      // The old letter code, with older customer text naming another grass: the profile's own code wins.
      const legacyKnex = createDraftFakeKnex({
        customer: { ...lawnMember, property_sqft: 4500, lot_sqft: 9500, lawn_type: 'st_augustine' },
        turfProfile: { lawn_sqft: 4500, grass_type: null, track_key: 'D' },
      });
      expect((await prepareSpotFlagDraftQuote(legacyKnex, {
        status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
      }, { deps: realEngineDeps })).draftCreated).toBe(true);
      expect(JSON.parse(legacyKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data).engineInputs.services.lawn.track).toBe('bahia');

      // A grass somebody recorded outranks that old code.
      const recordedKnex = createDraftFakeKnex({ customer: { ...lawnMember, property_sqft: 4500, lot_sqft: 9500 }, turfProfile: { lawn_sqft: 4500, grass_type: 'mixed', track_key: 'D' } });
      expect((await prepareSpotFlagDraftQuote(recordedKnex, {
        status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
      }, { deps: realEngineDeps })).draftCreated).toBe(false);

      // Bahia named with another grass waits for the office.
      for (const lawn_type of ['Bahia / Paspalum', 'Bahia / Zoysia', 'St. Augustine with Bahia patches']) {
        const mixedKnex = createDraftFakeKnex({ customer: { ...lawnMember, property_sqft: 4500, lot_sqft: 9500, lawn_type } });
        expect(await prepareSpotFlagDraftQuote(mixedKnex, {
          status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
        }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });
      }

      const noGrassKnex = createDraftFakeKnex({
        customer: { ...lawnMember, property_sqft: 4500, lot_sqft: 9500, lawn_type: null },
      });
      expect(await prepareSpotFlagDraftQuote(noGrassKnex, {
        status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
      }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });

      const zoysiaKnex = createDraftFakeKnex({
        customer: { ...lawnMember, property_sqft: 4500, lot_sqft: 9500, lawn_type: null },
        turfProfile: { lawn_sqft: 4500, grass_type: null, track_key: 'zoysia' },
      });
      const zoysiaRes = await prepareSpotFlagDraftQuote(zoysiaKnex, {
        status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care',
      }, { deps: realEngineDeps });
      expect(zoysiaRes.draftCreated).toBe(true);
      expect(JSON.parse(zoysiaKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data).engineInputs.services.lawn.track).toBe('zoysia');
    } finally {
      if (prevV13 === undefined) delete process.env.GATE_LAWN_V13;
      else process.env.GATE_LAWN_V13 = prevV13;
    }
  });

  test('PR 1 Send an estimate: strict lawn measuredTurfSf rule, mosquito draft, rodent/termite lead-only, visit dedupe, photo verify, and admin-only estimateId', async () => {
    const PHOTO_ID = '11111111-2222-4333-8444-555555555555';

    // 1. cleanSpotFlag validates presets, grass note, and UUID photoId; termite only permits neutral inspection label
    expect(cleanSpotFlag({
      serviceKey: 'lawn_care',
      observationKey: 'thin_brown_turf',
      grassType: 'st_augustine',
      photoId: PHOTO_ID,
      note: 'Back right corner',
    })).toEqual({
      serviceKey: 'lawn_care',
      label: 'Lawn Care',
      observationKey: 'thin_brown_turf',
      observationLabel: 'Thin or brown lawn areas',
      grassType: 'st_augustine',
      photoId: PHOTO_ID,
      note: 'Back right corner',
    });
    expect(cleanSpotFlag({ serviceKey: 'termite', observationKey: 'active_termite_infestation', photoId: '../escape' })).toEqual({
      serviceKey: 'termite',
      label: 'Termite Control',
      note: null,
    });
    expect(cleanSpotFlag({ serviceKey: 'termite', observationKey: 'wood_moisture_check' })).toEqual({
      serviceKey: 'termite',
      label: 'Termite Control',
      observationKey: 'wood_moisture_check',
      observationLabel: 'Exterior area to inspect',
      note: null,
    });

    // 2. Visit-keyed dedupe prevents second lead for same visit + serviceKey even without 14d open lead match
    const dupVisitTrx = createFakeKnex({
      customer: { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera' },
      visitDupLead: { id: 'lead-visit-dup-1' },
    });
    expect(await recordFieldSpotFlag(dupVisitTrx, {
      completed: { id: 'svc-9', customerId: 'cust-1', date: '2026-12-18' },
      spotFlag: { serviceKey: 'mosquito', observationKey: 'standing_water', photoId: PHOTO_ID },
      actor: { techRole: 'admin', technicianId: 'tech-1', technician: { name: 'Adam' } },
    })).toEqual({ status: 'duplicate', leadId: 'lead-visit-dup-1' });
    expect(dupVisitTrx.inserts).toHaveLength(0);

    // 3. Server derives photoKey strictly from completed.id + photoId and stamps showPhotoToCustomer:false
    const photoTrx = createFakeKnex({
      customer: { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', city: 'Sarasota', zip: '34231' },
    });
    const rec = await recordFieldSpotFlag(photoTrx, {
      completed: { id: 'svc-9', customerId: 'cust-1', date: '2026-12-18' },
      spotFlag: { serviceKey: 'lawn_care', observationKey: 'spreading_weeds', grassType: 'zoysia', photoId: PHOTO_ID },
      actor: { techRole: 'admin', technicianId: 'tech-1', technician: { name: 'Adam' } },
    });
    expect(rec.photoKey).toBe(`service-photos/field-findings/svc-9/${PHOTO_ID}.jpg`);
    const meta = JSON.parse(photoTrx.inserts[1].row.metadata);
    expect(meta.photoKey).toBe(`service-photos/field-findings/svc-9/${PHOTO_ID}.jpg`);
    expect(meta.showPhotoToCustomer).toBe(false);
    expect(meta.grassType).toBe('zoysia');

    // 4. Lawn with lot_sqft ONLY (no measuredTurfSf) MUST defer to office scoping and NEVER write customer_turf_profiles
    const lotOnlyKnex = createDraftFakeKnex({
      customer: {
        id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', address_line1: '100 Pine St', city: 'Sarasota', state: 'FL', zip: '34231',
        property_type: 'single_family', lawn_type: 'st_augustine', property_sqft: null, lot_sqft: 12000,
      },
    });
    expect(await prepareSpotFlagDraftQuote(lotOnlyKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'lawn_care', service: 'Lawn Care', grassType: 'st_augustine',
    }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false, reason: 'missing_dimensions' });
    expect(lotOnlyKnex.inserts).toHaveLength(0);
    expect(lotOnlyKnex.updates).toHaveLength(0);

    // 5. Mosquito auto-drafts cleanly with verified lotSqFt; Rodent & Termite stay strictly lead-only
    const mosqKnex = createDraftFakeKnex();
    const mosqRes = await prepareSpotFlagDraftQuote(mosqKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'mosquito', service: 'Mosquito Control',
      observationKey: 'shaded_harborage', observationLabel: 'Shaded damp mosquito areas',
      photoId: PHOTO_ID, photoKey: `service-photos/field-findings/svc-9/${PHOTO_ID}.jpg`,
    }, { completed: { id: 'svc-9', customerId: 'cust-1', date: '2026-12-18' }, deps: realEngineDeps });
    expect(mosqRes).toEqual({ draftQuoteStatus: 'draft_created', draftCreated: true, estimateId: 'est-draft-1' });
    const mosqData = JSON.parse(mosqKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data);
    expect(mosqData.fieldSpotFlag.photoKey).toBe(`service-photos/field-findings/svc-9/${PHOTO_ID}.jpg`);
    expect(mosqData.fieldSpotFlag.showPhotoToCustomer).toBe(false);
    expect(mosqData.fieldSpotFlag.observationLabel).toBe('Shaded damp mosquito areas');

    for (const leadOnlyKey of ['rodent', 'termite']) {
      const k = createDraftFakeKnex();
      expect(await prepareSpotFlagDraftQuote(k, {
        status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: leadOnlyKey, service: leadOnlyKey,
      }, { deps: realEngineDeps })).toEqual({ draftQuoteStatus: 'needs_office_scoping', draftCreated: false });
      expect(k.inserts).toHaveLength(0);
    }

    // 6. Post-commit S3 photo check drops missing photo softly; admin receives estimateId while tech never does
    const triggerNotification = jest.fn(async () => ({ ok: true }));
    const missingPhotoKnex = createDraftFakeKnex();
    const adminResp = await notifyAndPrepareSpotFlag(missingPhotoKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', customerName: 'Alex Rivera',
      serviceKey: 'mosquito', service: 'Mosquito Control',
      photoId: PHOTO_ID, photoKey: `service-photos/field-findings/svc-9/${PHOTO_ID}.jpg`,
    }, {
      svc: { id: 'svc-9', customer_id: 'cust-1', scheduled_date: '2026-12-18' },
      actor: { techRole: 'admin', technicianId: 'tech-1', technician: { name: 'Adam' } },
      deps: { ...realEngineDeps, triggerNotification, verifyFieldFindingPhotoExists: async () => false },
    });
    expect(adminResp).toEqual({ status: 'created', leadId: 'lead-1', draftCreated: true, estimateId: 'est-draft-1' });
    const droppedData = JSON.parse(missingPhotoKnex.inserts.find((i) => i.table === 'estimates').row.estimate_data);
    expect(droppedData.fieldSpotFlag.photoKey).toBeUndefined();
    expect(buildTechSpotFlagResponse({ status: 'created', leadId: 'lead-1' }, { draftCreated: true, estimateId: 'est-draft-1' }, { techRole: 'technician' }))
      .toEqual({ status: 'created', leadId: 'lead-1', draftCreated: true });

    // 7. Visited secondary property + unit stored immutably in activity metadata.premise; admin retry keeps original tech spottedBy
    const secondaryTrx = createFakeKnex({
      customer: {
        id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', phone: '+19415550199', email: 'alex@example.com',
        address_line1: '100 Primary St', address_line2: null, city: 'Sarasota', zip: '34231', property_type: 'single_family',
      },
    });
    const secRec = await recordFieldSpotFlag(secondaryTrx, {
      completed: {
        id: 'svc-sec', customerId: 'cust-1', date: '2026-12-18', propertyId: 'prop-2',
        serviceAddress: { line1: '200 Rental Ave', line2: 'Unit B', city: 'Bradenton', zip: '34205' },
      },
      spotFlag: { serviceKey: 'mosquito', note: 'Standing water near patio' },
      actor: { technicianId: 'tech-orig', technician: { name: 'Matt' } },
    });
    expect(secRec.status).toBe('created');
    expect(secRec.spottedBy).toBe('Matt');
    expect(secRec.premise).toEqual({
      customer_id: 'cust-1', property_id: 'prop-2',
      address: '200 Rental Ave Unit B', unit: 'Unit B', city: 'Bradenton', zip: '34205',
    });
    const secLead = secondaryTrx.inserts.find((i) => i.table === 'leads').row;
    expect(secLead.address).toBe('200 Rental Ave Unit B');
    const secActMeta = JSON.parse(secondaryTrx.inserts.find((i) => i.table === 'lead_activities').row.metadata);
    expect(secActMeta.premise).toEqual(secRec.premise);

    const retryKnex = createDraftFakeKnex();
    const retryRes = await prepareSpotFlagDraftQuote(retryKnex, {
      status: 'created', leadId: 'lead-1', customerId: 'cust-1', serviceKey: 'mosquito', service: 'Mosquito Control',
      technicianId: 'tech-orig', spottedBy: 'Matt', note: 'Damp side yard',
    }, {
      completed: { id: 'svc-9', customerId: 'cust-1', date: '2026-12-18' },
      actor: { techRole: 'admin', technicianId: 'admin-1', technician: { name: 'Adam' } },
      deps: realEngineDeps,
    });
    expect(retryRes).toEqual({ draftQuoteStatus: 'draft_created', draftCreated: true, estimateId: 'est-draft-1' });
    const retryEst = retryKnex.inserts.find((i) => i.table === 'estimates').row;
    expect(retryEst.created_by_technician_id).toBe('tech-orig');
    const retryData = JSON.parse(retryEst.estimate_data);
    expect(retryData.fieldSpotFlag.spottedBy).toBe('Matt');
    expect(retryData.estimatorEngine.reviewNotes).toContain('Spotted on site by Matt');

    // 8. Multi-home account with an unstamped visit (even with 0 customer_properties rows) leaves premise unset
    const multiHomeTrx = createFakeKnex({
      customer: {
        id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', phone: '+19415550199', email: 'alex@example.com',
        address_line1: '100 Primary St', address_line2: null, city: 'Sarasota', zip: '34231', property_type: 'single_family',
      },
      visits: [{ service_address_line1: '900 Beach Condo Way', service_address_city: 'Sarasota', service_address_zip: '34242' }],
    });
    const multiRec = await recordFieldSpotFlag(multiHomeTrx, {
      completed: { id: 'svc-unstamped', customerId: 'cust-1', date: '2026-12-18' },
      spotFlag: { serviceKey: 'mosquito', note: 'Shaded deck' },
      actor: { technicianId: 'tech-orig', technician: { name: 'Matt' } },
    });
    expect(multiRec.status).toBe('created');
    expect(multiRec.premise).toBeUndefined();
    const multiMeta = JSON.parse(multiHomeTrx.inserts.find((i) => i.table === 'lead_activities').row.metadata);
    expect(multiMeta.premise).toBeUndefined();
  });
});
