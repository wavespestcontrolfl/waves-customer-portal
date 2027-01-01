// Standard job costing (owner ruling 2026-10-31): standard on-site minutes per lawn and pest
// visit, the Average Drive Time per stop, and revenue from the visit's own sources.
// Synthetic ids and numbers only.
jest.mock('../services/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../services/ad-attribution-sync', () => ({
  syncCustomerAdAttribution: jest.fn().mockResolvedValue({}),
}));
jest.mock('../services/tech-cost-rates', () => ({ loadVisitRates: jest.fn() }));
// The pricing bridge: another worker's admin edit of the drive time is loaded when its interval is due.
jest.mock('../services/pricing-engine', () => ({
  needsSync: jest.fn(() => false),
  syncConstantsFromDB: jest.fn(async () => true),
}));
// Stand-in for the canonical paid-coverage query: a term is paid-covered when its test row says covered: true.
jest.mock('../services/annual-prepay-renewals', () => ({
  ANNUAL_PREPAY_PREPAID_METHOD: 'annual_prepay_invoice',
  coveredTermsAsOf: jest.fn((conn) => {
    const terms = conn('annual_prepay_terms');
    const query = {
      where: (col, id) => { terms.where({ id, covered: true }); return query; },
      first: () => terms.first(),
    };
    return query;
  }),
}));

const logger = require('../services/logger');
const { coveredTermsAsOf } = require('../services/annual-prepay-renewals');
const { loadVisitRates } = require('../services/tech-cost-rates');
const pricingEngine = require('../services/pricing-engine');
const { GLOBAL } = require('../services/pricing-engine/constants');
const jobCosting = require('../services/job-costing');

const {
  calculateJobCost, deriveRevenueFromOwnSources, standardLaborMinutesFor,
} = jobCosting;
const STAMPED = 'GATE_STAMPED_ZERO_FREE';
const CARDS = 'GATE_TECH_COST_RATES';

const SVC = {
  id: 'svc-1',
  customer_id: 'cust-1',
  technician_id: 'tech-1',
  service_type: 'Lawn Care Service',
  scheduled_date: '2026-10-20',
  status: 'completed',
  estimated_price: 89,
  estimated_duration_minutes: 45,
  actual_start_time: '2026-10-20T14:00:00Z',
  actual_end_time: '2026-10-20T15:00:00Z', // one measured hour
  service_time_minutes: null,
  annual_prepay_term_id: null,
};
const RECORD = {
  id: 'rec-1', scheduled_service_id: 'svc-1', status: 'completed', revenue: null, structured_notes: { visitOutcome: 'completed' },
};
const SR_COLS = {
  scheduled_service_id: {}, status: {}, revenue: {}, material_cost: {}, labor_hours: {}, labor_cost: {}, drive_cost: {},
  total_job_cost: {}, gross_profit: {}, gross_margin_pct: {}, revenue_per_man_hour: {}, vehicle_fixed_cost: {},
};

// A small in-memory knex stand-in: tables are arrays, where/whereNotIn filter, first/count/select read.
function fakeDb(tables = {}) {
  const stores = {
    scheduled_services: [SVC],
    service_records: [RECORD],
    customers: [{ id: 'cust-1', monthly_rate: 99 }],
    company_financials: [{ loaded_labor_rate: 35, drive_cost_per_stop: 6, effective_date: '2026-01-01' }],
    annual_prepay_terms: [],
    invoices: [],
    time_entries: [],
    visit_billing_dispositions: [],
    expenses: [],
    ...tables,
  };
  const writes = { jobCosts: [], serviceRecordUpdates: [], queried: new Set() };
  const db = (table) => {
    writes.queried.add(table);
    const preds = [];
    let counting = false;
    const rows = () => (stores[table] || []).filter((r) => preds.every((p) => p(r)));
    const chain = {
      where: (a, op, val) => {
        if (a && typeof a === 'object') preds.push((r) => Object.entries(a).every(([k, v]) => r[k] === v));
        else if (op === '<=') preds.push((r) => r[a] <= val);
        else if (op === undefined) { /* allow bare col */ }
        else if (val === undefined) preds.push((r) => r[a] === op);
        return chain;
      },
      whereIn: (col, list) => { preds.push((r) => Array.isArray(list) && list.includes(r[col])); return chain; },
      whereNot: () => chain,
      whereNotIn: (col, list) => { preds.push((r) => !list.includes(r[col])); return chain; },
      whereNotNull: () => chain,
      whereRaw: () => chain,
      orderByRaw: () => chain,
      leftJoin: () => chain,
      whereNull: (col) => { preds.push((r) => r[col] == null); return chain; },
      whereBetween: () => chain,
      orderBy: () => chain,
      forUpdate: () => chain,
      limit: () => Promise.resolve(rows()),
      columnInfo: () => Promise.resolve(table === 'service_records' ? SR_COLS : {}),
      select: () => Promise.resolve(rows()),
      pluck: (col) => Promise.resolve(rows().map((r) => r[col])),
      count: () => { counting = true; return chain; },
      first: () => {
        if (counting) return Promise.resolve({ c: rows().length });
        return Promise.resolve(rows()[0] || null);
      },
      insert: (row) => { if (table === 'job_costs') writes.jobCosts.push(row); return Promise.resolve([1]); },
      update: (upd) => { if (table === 'service_records') writes.serviceRecordUpdates.push(upd); return Promise.resolve(1); },
    };
    return chain;
  };
  db.schema = { hasTable: async () => false };
  db.transaction = async (fn) => fn(db);
  db.writes = writes;
  return db;
}

const withSvc = (patch) => ({ scheduled_services: [{ ...SVC, ...patch }] });
const withRecord = (patch) => ({ service_records: [{ ...RECORD, ...patch }] });
const cost = (db, opts) => calculateJobCost('svc-1', db, opts);

describe('standard job costing', () => {
  const OLD = { [STAMPED]: process.env[STAMPED], [CARDS]: process.env[CARDS] };
  const oldDriveTime = GLOBAL.DRIVE_TIME;
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env[STAMPED];
    delete process.env[CARDS];
    GLOBAL.DRIVE_TIME = oldDriveTime;
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(OLD)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    GLOBAL.DRIVE_TIME = oldDriveTime;
  });

  describe('labor minutes', () => {

    test('a lawn care visit books 25 minutes, a quarterly pest control visit 30, whatever the clock says', async () => {
      const lawn = await cost(fakeDb());
      expect(lawn.laborHours).toBe(0.42);
      expect(lawn.labor_cost).toBe(14.58); // 25/60 x 35
      const pest = await cost(fakeDb(withSvc({ service_type: 'Quarterly Pest Control Service' })));
      expect(pest.laborHours).toBe(0.5);
      expect(pest.labor_cost).toBe(17.5); // 30/60 x 35
    });

    test('the standard replaces time entries, backfill minutes and a combined-closeout share', async () => {
      const db = fakeDb({
        ...withRecord({ structured_notes: { backfill: true, visitDurationAllocation: { version: 1, allocatedMinutes: 90 } } }),
        ...withSvc({ service_time_minutes: 70 }),
        time_entries: [{ job_id: 'svc-1', entry_type: 'job', duration_minutes: 200 }],
      });
      const res = await cost(db, { explicitLaborMinutes: 80 });
      expect(res.labor_cost).toBe(14.58);
    });

    test('specialty stops use their own standard on-site minutes', async () => {
      const specialtyCases = [
        ['Mosquito Treatment - Essential Barrier', 30],
        ['Mosquito Control Pest Control', 30],
        ['Mosquito Misting Service Plan', 25],
        ['Mosquito Misting Plan', 25],
        ['Mosquito Misting Refill', 20],
        ['Tree & Shrub Service', 28],
        ['Commercial Tree & Shrub', 28],
        ['Palm Injection', 25],
        ['Palm Injection Treatment', 25],
        ['WDO Inspection', 45],
        ['WDO Inspection (Real Estate)', 45],
        ['Wood-Destroying Organism Inspection', 45],
        ['Wasp Nest Removal', 30],
        ['Lawn Care Wasp Removal', 30],
        ['Bee Removal', 30],
        ['Hornet Nest Removal', 30],
        ['Cockroach Treatment Service', 45],
        ['Pest Control — Cockroach Treatment', 45],
        [{ service_type: 'Cockroach Treatment Service', notes: 'Treatment 2 of 2 included' }, 30],
        ['German Roach Cleanout', 45],
        ['German Cockroach Treatment', 45],
        [{ service_type: 'German Roach Cleanout', followup_included: true }, 30],
        ['Rodent Trapping', 45],
        ['Rodent Trapping Service', 45],
        ['Rodent Trapping Follow-Up Visit', 20],
        ['Rodent Trap Check', 20],
        ['Rodent Trap Check - Additional', 20],
        ['Rodent Bait Monitoring', 16],
        ['Commercial Rodent Bait Stations', 20],
        ['Termite Bait Monitoring', 60],
        ['Quarterly Termite Monitoring', 60],
        ['Commercial Termite Bait Monitoring', 60],
        ['Flea & Tick Treatment', 45],
        ['Flea Elimination Package', 45],
        ['Flea Pest Control', 45],
        [{ service_type: 'Flea Elimination Package', notes: 'Visit 2 follow-up' }, 30],
        ['Dead Animal Removal', 45],
        ['Dead Rodent Removal & Odor Treatment', 45],
        ['Dead Rodent Removal', 45],
        ['Waves Assessment', 20],
        ['Monthly Lawn Care Service', 25],
        ['Lawn Care Re-Service', 15],
        ['Monthly Pest Control Service', 25],
        ['One-Time Pest Control Service', 30],
        ['Semiannual Pest Control Service', 30],
        ['Pest Control Re-Service', 15],
        ['PEST CONTROL', 30],
      ];
      for (const [name, expectedMinutes] of specialtyCases) {
        expect(standardLaborMinutesFor(name)).toBe(expectedMinutes);
      }
      // Verify end-to-end costing picks up the specialty standard minutes (45m WDO -> 45/60 * 35 = 26.25).
      const wdo = await cost(fakeDb(withSvc({ service_type: 'WDO Inspection' })));
      expect(wdo.laborHours).toBe(0.75);
      expect(wdo.labor_cost).toBe(26.25);
    });

    test('unstandardized variable-duration jobs keep their measured time', async () => {
      for (const name of [
        'Rodent Control Service', 'Rodent Pest Control', 'Rodent Trapping & Sanitation Service',
        'Rodent Sanitation', 'Attic Sanitation', 'Rodent Trapping & Attic Cleanup',
        'Rodent Bait Station Setup Fee', 'Termite Bait Station Setup',
        'Termite Inspection', 'Termite Bait Station Inspection', 'Pest Control Inspection',
        'WDO Renewal', 'Bed Bug Treatment', 'Wildlife Exclusion', 'Rodent Exclusion',
        'Termite Bait System Installation', 'Mosquito Misting System Installation',
        'Termite Liquid Trenching', 'Bora-Care Treatment', 'Pre-Slab Termiticide',
      ]) {
        expect(standardLaborMinutesFor(name)).toBeNull();
        const res = await cost(fakeDb(withSvc({ service_type: name })));
        expect(res.labor_cost).toBe(35);
      }
    });

    test('a visit that is not completed books no standard labor', async () => {
      const res = await cost(fakeDb({ ...withSvc({ status: 'scheduled', actual_start_time: null, actual_end_time: null }) }));
      expect(res.labor_cost).toBe(0);
    });

    test('an admin time-on-site correction wins over the standard', async () => {
      const stamped = await cost(fakeDb(withSvc({ time_on_site_adjusted_minutes: 45 })));
      expect(stamped.labor_cost).toBe(26.25);
      const marker = await cost(fakeDb({
        ...withSvc({ service_time_minutes: 30 }),
        ...withRecord({ structured_notes: { timeOnSiteAdjusted: true } }),
      }));
      expect(marker.labor_cost).toBe(17.5);
      const option = await cost(fakeDb(), { overrideLaborMinutes: 600 });
      expect(option.laborHours).toBe(10); // an override is never second-guessed
    });

    test('a measured span over 480 minutes books the scheduled estimate, and logs only the visit id', async () => {
      const stale = {
        service_type: 'Wildlife Exclusion', actual_start_time: '2026-10-01T14:00:00Z', actual_end_time: '2026-10-20T15:00:00Z',
      };
      const res = await cost(fakeDb(withSvc(stale)));
      expect(res.labor_cost).toBe(26.25); // 45 minutes
      const warning = logger.warn.mock.calls.map((c) => c[0]).find((m) => /over 480 minutes/.test(m));
      expect(warning).toContain('svc-1');
      expect(warning).not.toMatch(/cust-1|tech-1/);
      const noEstimate = await cost(fakeDb(withSvc({ ...stale, estimated_duration_minutes: null })));
      expect(noEstimate.labor_cost).toBe(0);
      // 480 minutes exactly and below (within 2x estimate) stay measured.
      const edge = await cost(fakeDb(withSvc({
        service_type: 'Wildlife Exclusion',
        estimated_duration_minutes: 240,
        actual_start_time: '2026-10-20T10:00:00Z',
        actual_end_time: '2026-10-20T18:00:00Z',
      })));
      expect(edge.laborHours).toBe(8);
    });

    test('big-job clock-span sanity guard catches implausibly short (<10m) and inflated (>max(120, 2x)) spans', async () => {
      // Measured 4m on a 180m scheduled Exclusion -> falls back to 180m ($105 at $35/h).
      const tooShort = await cost(fakeDb(withSvc({
        service_type: 'Rodent Exclusion Service',
        estimated_duration_minutes: 180,
        actual_start_time: '2026-10-20T14:00:00Z',
        actual_end_time: '2026-10-20T14:04:00Z',
      })));
      expect(tooShort.laborHours).toBe(3);
      expect(tooShort.labor_cost).toBe(105);

      // Measured 300m on a 120m scheduled Exclusion (<= 480m stale ceiling, > 2x*120=240m) -> falls back to 120m ($70).
      const tooLong = await cost(fakeDb(withSvc({
        service_type: 'Rodent Exclusion Service',
        estimated_duration_minutes: 120,
        actual_start_time: '2026-10-20T10:00:00Z',
        actual_end_time: '2026-10-20T15:00:00Z',
      })));
      expect(tooLong.laborHours).toBe(2);
      expect(tooLong.labor_cost).toBe(70);

      // Measured 95m on a bare 60m default stays trusted (95 <= max(120, 60*2) = 120).
      const plausible = await cost(fakeDb(withSvc({
        service_type: 'Rodent Exclusion Service',
        estimated_duration_minutes: 60,
        actual_start_time: '2026-10-20T14:00:00Z',
        actual_end_time: '2026-10-20T15:35:00Z',
      })));
      expect(plausible.labor_cost).toBe(55.42); // 95/60 * 35

      // Authoritative operator correction still beats the guard even if small/large.
      const override = await cost(fakeDb(withSvc({
        service_type: 'Rodent Exclusion Service',
        estimated_duration_minutes: 180,
        actual_start_time: '2026-10-20T14:00:00Z',
        actual_end_time: '2026-10-20T14:04:00Z',
      })), { overrideLaborMinutes: 6 });
      expect(override.laborHours).toBe(0.1);

      // Combined-closeout packet allocation (<10m on a 60m exclusion) is never inflated to 60m.
      const allocated = await cost(fakeDb(withSvc({
        service_type: 'Rodent Exclusion Service',
        estimated_duration_minutes: 60,
        actual_start_time: '2026-10-20T14:00:00Z',
        actual_end_time: '2026-10-20T14:05:00Z',
      })), { allocatedLaborMinutes: 5 });
      expect(allocated.laborHours).toBe(0.08);
      expect(allocated.labor_cost).toBe(2.92);

      // Stale >480m ceiling still catches oversized allocations on completed big jobs.
      const staleAllocated = await cost(fakeDb(withSvc({
        service_type: 'Rodent Exclusion Service',
        estimated_duration_minutes: 120,
      })), { allocatedLaborMinutes: 600 });
      expect(staleAllocated.laborHours).toBe(2);
      expect(staleAllocated.labor_cost).toBe(70);

      // Recorded job time_entries (150m on a 60m exclusion) stay authoritative vs lifecycle clock spans.
      const timeEntryRecorded = await cost(fakeDb({
        ...withSvc({
          service_type: 'Rodent Exclusion Service',
          estimated_duration_minutes: 60,
          actual_start_time: '2026-10-20T14:00:00Z',
          actual_end_time: '2026-10-20T16:30:00Z',
        }),
        time_entries: [{ job_id: 'svc-1', entry_type: 'job', status: 'closed', duration_minutes: 150 }],
      }));
      expect(timeEntryRecorded.laborHours).toBe(2.5);
      expect(timeEntryRecorded.labor_cost).toBe(87.5);
    });

    test('bi-monthly pest (27m) and full lawn fertilization & weed control (25m) stay on their own standards', async () => {
      const biMonthly = await cost(fakeDb(withSvc({ service_type: 'Bi-Monthly Pest Control Service' })));
      expect(biMonthly.labor_cost).toBe(15.75); // 27/60 * 35

      const fertWeed = await cost(fakeDb(withSvc({ service_type: 'Lawn Fertilization & Weed Control' })));
      expect(fertWeed.labor_cost).toBe(14.58); // 25/60 * 35
    });
  });

  describe('drive', () => {
    const onSiteEvent = (jobId = 'svc-1', transitionedAt = '2026-10-20T14:00:00Z') => ({
      job_id: jobId, from_status: 'en_route', to_status: 'on_site', transitioned_at: transitionedAt,
    });

    test('the drive owner books the 12-minute fallback when GPS timestamps are missing, other members book 0', async () => {
      const owner = await cost(fakeDb());
      expect(owner.drive_cost).toBe(7); // 12/60 x 35
      const marker = (ownerServiceId) => withRecord({
        structured_notes: { visitDriveCostAllocation: { version: 1, packetId: 'p-1', ownerServiceId } },
      });
      expect((await cost(fakeDb(marker('svc-1')))).drive_cost).toBe(7);
      expect((await cost(fakeDb(marker('svc-2')))).drive_cost).toBe(0);
    });

    test('completed visits use real GPS drive minutes (en_route_at -> arrived_at) when corroborated by an on_site event within [1, 120] minutes', async () => {
      const db = fakeDb({
        ...withSvc({
          en_route_at: '2026-10-20T13:51:00Z',
          arrived_at: '2026-10-20T14:00:00Z', // 9 minutes
        }),
        job_status_history: [onSiteEvent('svc-1', '2026-10-20T14:00:00Z')],
      });
      expect((await cost(db)).drive_cost).toBe(5.25); // 9/60 x 35
    });

    test('an inferred arrival without a matching on_site status event falls back to 12 minutes ($7.00)', async () => {
      const db = fakeDb({
        ...withSvc({
          en_route_at: '2026-10-20T13:52:00Z',
          arrived_at: '2026-10-20T14:00:00Z', // 8 min inferred from closeout, no event
        }),
        job_status_history: [],
      });
      expect((await cost(db)).drive_cost).toBe(7);
    });

    test('a combined-stop drive owner resolves real GPS drive timestamps from a sibling packet member', async () => {
      const sibling = {
        ...SVC,
        id: 'svc-2',
        en_route_at: '2026-10-20T13:51:00Z',
        arrived_at: '2026-10-20T14:00:00Z',
      };
      const tables = {
        scheduled_services: [SVC, sibling],
        ...withRecord({
          structured_notes: { visitDriveCostAllocation: { version: 1, packetId: 'p-1', ownerServiceId: 'svc-1' } },
        }),
        visit_completion_packet_items: [
          { packet_id: 'p-1', scheduled_service_id: 'svc-1' },
          { packet_id: 'p-1', scheduled_service_id: 'svc-2' },
        ],
        job_status_history: [onSiteEvent('svc-2', '2026-10-20T14:00:00Z')],
      };
      expect((await cost(fakeDb(tables))).drive_cost).toBe(5.25);
      expect((await calculateJobCost('svc-2', fakeDb({
        ...tables,
        service_records: [{ ...RECORD, id: 'rec-2', scheduled_service_id: 'svc-2', structured_notes: { visitDriveCostAllocation: { version: 1, packetId: 'p-1', ownerServiceId: 'svc-1' } } }],
      }))).drive_cost).toBe(0);
    });

    test('a force-rescheduled job keeps GPS drive when a prior attempt also left an older on_site event', async () => {
      const db = fakeDb({
        ...withSvc({
          en_route_at: '2026-10-20T13:51:00Z',
          arrived_at: '2026-10-20T14:00:00Z', // 9 minutes on current attempt
        }),
        job_status_history: [
          onSiteEvent('svc-1', '2026-10-15T14:00:00Z'), // prior attempt before reschedule
          onSiteEvent('svc-1', '2026-10-20T14:00:00Z'), // current attempt
        ],
      });
      expect((await cost(db)).drive_cost).toBe(5.25);
    });

    test('historical visit_id members excluded from the current closeout packet do not override current stop drive', async () => {
      const current = {
        ...SVC,
        visit_id: 'visit-1',
        en_route_at: '2026-10-20T13:51:00Z',
        arrived_at: '2026-10-20T14:00:00Z', // 9 minutes
      };
      const historicalChild = {
        ...SVC,
        id: 'svc-old',
        visit_id: 'visit-1',
        scheduled_date: '2026-10-10',
        en_route_at: '2026-10-10T10:00:00Z',
        arrived_at: '2026-10-10T10:30:00Z', // 30 minutes from earlier stop
      };
      const db = fakeDb({
        scheduled_services: [current, historicalChild],
        ...withRecord({
          structured_notes: { visitDriveCostAllocation: { version: 1, packetId: 'p-1', ownerServiceId: 'svc-1' } },
        }),
        visit_completion_packet_items: [{ packet_id: 'p-1', scheduled_service_id: 'svc-1' }],
        service_visits: [{ id: 'visit-1', en_route_at: '2026-10-20T13:51:00Z', arrived_at: '2026-10-20T14:00:00Z' }],
        job_status_history: [
          onSiteEvent('svc-1', '2026-10-20T14:00:00Z'),
          onSiteEvent('svc-old', '2026-10-10T10:30:00Z'),
        ],
      });
      expect((await cost(db)).drive_cost).toBe(5.25); // 9 min, never 30 min from historical child
    });

    test('non-UUID packetId does not hit uuid columns on a Postgres client handle', async () => {
      const db = fakeDb(withRecord({
        structured_notes: { visitDriveCostAllocation: { version: 1, packetId: 'packet-1', ownerServiceId: 'svc-1' } },
      }));
      db.client = { dialect: 'postgresql' };
      expect((await cost(db)).drive_cost).toBe(7);
      expect(db.writes.queried.has('visit_completion_packet_items')).toBe(false);
    });

    test.each([
      ['under 1 minute', '2026-10-20T13:59:30Z', '2026-10-20T14:00:00Z', 'completed'],
      ['over 120 minutes', '2026-10-20T11:30:00Z', '2026-10-20T14:00:00Z', 'completed'],
      ['reversed timestamps', '2026-10-20T14:10:00Z', '2026-10-20T14:00:00Z', 'completed'],
      ['non-completed visit', '2026-10-20T13:51:00Z', '2026-10-20T14:00:00Z', 'scheduled'],
    ])('GPS drive %s falls back to 12 minutes ($7.00)', async (_label, enRouteAt, arrivedAt, status) => {
      const db = fakeDb({
        ...withSvc({ en_route_at: enRouteAt, arrived_at: arrivedAt, status }),
        job_status_history: [onSiteEvent('svc-1', arrivedAt)],
      });
      expect((await cost(db)).drive_cost).toBe(7);
    });

    test('mutating GLOBAL.DRIVE_TIME does not change job_costs.drive_cost', async () => {
      GLOBAL.DRIVE_TIME = 30;
      expect((await cost(fakeDb())).drive_cost).toBe(7);
      expect(pricingEngine.syncConstantsFromDB).not.toHaveBeenCalled();
    });

    test('a cost card keeps its own drive path but charges the same on-job minutes', async () => {
      process.env[CARDS] = 'true';
      loadVisitRates.mockResolvedValue({
        cardId: 'card-1', laborPerWorkedHourCents: 3000,
        vehicle: { cardId: 'veh-1', fixedPerWorkedHourCents: 0, perMileTenThousandths: 0 },
      });
      const res = await cost(fakeDb());
      expect(res.costRates).toMatchObject({ onJobMinutes: 25, driveSource: 'default' });
      // (25 on site + 12 default drive minutes) / 60 x $30
      expect(res.labor_cost).toBe(18.5);
      expect(res.laborHours).toBe(0.42);
    });
  });

  describe('revenue', () => {
    const KEEP = { keepRecordedRevenue: true };
    const unpriced = { estimated_price: null };

    test('a recorded revenue above $0 is kept', async () => {
      expect((await cost(fakeDb(withRecord({ revenue: 120 })), KEEP)).revenue).toBe(120);
    });

    test('a recorded $0 falls to the visit price', async () => {
      expect((await cost(fakeDb(withRecord({ revenue: 0 })), KEEP)).revenue).toBe(89);
    });

    test('a recorded $0 with no price falls to the visit\'s share of a paid annual-prepay term', async () => {
      const statuses = [...Array(11).fill('scheduled'), 'cancelled', 'skipped'];
      const others = statuses.map((status, i) => ({ id: `v-${i}`, annual_prepay_term_id: 'term-1', status }));
      const tables = (term) => ({
        ...withRecord({ revenue: 0 }),
        annual_prepay_terms: [term],
        scheduled_services: [{ ...SVC, ...unpriced, annual_prepay_term_id: 'term-1' }, ...others],
      });
      const live = { id: 'term-1', prepay_amount: '480.00', status: 'active', covered: true };
      // This visit and 11 scheduled ones are counted: 12. The cancelled and the skipped one are not.
      expect((await cost(fakeDb(tables(live)), KEEP)).revenue).toBe(40);
      // A covered visit stamped $0 gets the share BEFORE the stamped-zero rule.
      process.env[STAMPED] = 'true';
      const stamped = { ...tables(live), scheduled_services: tables(live).scheduled_services.map((s) => (s.id === 'svc-1' ? { ...s, estimated_price: 0 } : s)) };
      expect((await cost(fakeDb(stamped), KEEP)).revenue).toBe(40);
    });

    test('the share divides by the larger of the covered visit count and the linked visits', async () => {
      const tables = (coverage, linkedOthers) => ({
        ...withRecord({ revenue: 0 }),
        annual_prepay_terms: [{ id: 'term-1', prepay_amount: '480.00', status: 'active', coverage_visit_count: coverage, covered: true }],
        scheduled_services: [
          { ...SVC, ...unpriced, annual_prepay_term_id: 'term-1' },
          ...Array.from({ length: linkedOthers }, (_, i) => ({ id: `v-${i}`, annual_prepay_term_id: 'term-1', status: 'scheduled' })),
        ],
      });
      // 12 covered visits, only this one scheduled so far: 480 / 12, not 480 / 1.
      expect((await cost(fakeDb(tables(12, 0)), KEEP)).revenue).toBe(40);
      // 4 covered visits but 6 linked: 480 / 6, so the linked visits never book more than the prepayment.
      expect((await cost(fakeDb(tables(4, 5)), KEEP)).revenue).toBe(80);
    });

    test('a prepay invoice is never one visit\'s revenue', async () => {
      const prepayInvoice = {
        service_record_id: 'rec-1', status: 'paid', annual_prepay_term_id: 'term-9',
        line_items: [{ description: 'Quarterly Pest Control Service — 4 prepaid visits', amount: 432 }],
      };
      const tables = { ...withSvc(unpriced), ...withRecord({ revenue: 0 }), invoices: [prepayInvoice] };
      expect((await cost(fakeDb(tables), KEEP)).revenue).toBe(0);
      // Legacy shape: the invoice names no term, but a term of this customer names it as its prepay invoice.
      const legacy = { ...prepayInvoice, id: 'inv-legacy', annual_prepay_term_id: null };
      const legacyTables = {
        ...tables,
        invoices: [legacy],
        annual_prepay_terms: [{ id: 'term-9', customer_id: 'cust-1', prepay_invoice_id: 'inv-legacy' }],
      };
      expect((await cost(fakeDb(legacyTables), KEEP)).revenue).toBe(0);
      // The same invoice with no term naming it is an ordinary visit invoice.
      expect((await cost(fakeDb({ ...legacyTables, annual_prepay_terms: [] }), KEEP)).revenue).toBe(432);
    });

    test('a paid prepaid visit books its discounted allocation, before its full price', async () => {
      // Twelve $100 visits prepaid for $1,080: annual prepay keeps estimated_price 100 and stamps 90.
      const term = { id: 'term-1', customer_id: 'cust-1', prepay_amount: '1080.00', coverage_visit_count: 12, covered: true };
      const run = (svcPatch, termPatch = {}) => cost(fakeDb({
        ...withSvc({ estimated_price: 100, annual_prepay_term_id: 'term-1', ...svcPatch }),
        ...withRecord({ revenue: 0 }),
        annual_prepay_terms: [{ ...term, ...termPatch }],
      }), KEEP);
      expect((await run({ prepaid_method: 'annual_prepay_invoice', prepaid_amount: '90.00' })).revenue).toBe(90);
      // No stamp (a legacy term): 1,080 / 12, still before the full price.
      expect((await run({})).revenue).toBe(90);
      // A stamp from another prepaid method is not the annual prepay allocation.
      expect((await run({ prepaid_method: 'cash', prepaid_amount: '40.00' })).revenue).toBe(90);
      // A term no longer paid (refunded or void): the visit's own price, as before.
      expect((await run({ prepaid_method: 'annual_prepay_invoice', prepaid_amount: '90.00' }, { covered: false })).revenue).toBe(100);
    });

    test('a paid prepay share wins over a recorded amount; a callback never takes one', async () => {
      const term = { id: 'term-1', customer_id: 'cust-1', prepay_amount: '1080.00', coverage_visit_count: 12, covered: true };
      const run = (svcPatch, recordPatch) => cost(fakeDb({
        ...withSvc({ estimated_price: 100, annual_prepay_term_id: 'term-1', prepaid_method: 'annual_prepay_invoice', prepaid_amount: '90.00', ...svcPatch }),
        ...withRecord(recordPatch),
        annual_prepay_terms: [term],
      }), KEEP);
      // The old fallback wrote today's monthly rate ($43) on the covered visit: its stamped share replaces it.
      expect((await run({}, { revenue: '43.00' })).revenue).toBe(90);
      // The full estimated_price written earlier is replaced by the discounted share too.
      expect((await run({}, { revenue: '100.00' })).revenue).toBe(90);
      // A callback linked to the term keeps today's rules: its recorded amount.
      expect((await run({ is_callback: true }, { revenue: '43.00' })).revenue).toBe(43);
      // Not covered (refunded or void): the recorded amount stays.
      const uncovered = cost(fakeDb({
        ...withSvc({ annual_prepay_term_id: 'term-1', prepaid_method: 'annual_prepay_invoice', prepaid_amount: '90.00' }),
        ...withRecord({ revenue: '43.00' }),
        annual_prepay_terms: [{ ...term, covered: false }],
      }), KEEP);
      expect((await uncovered).revenue).toBe(43);
    });

    test('only a term the canonical paid-coverage query returns gives a share', async () => {
      const tables = (covered) => ({
        ...withSvc({ ...unpriced, annual_prepay_term_id: 'term-1' }),
        ...withRecord({ revenue: 0 }),
        annual_prepay_terms: [{ id: 'term-1', prepay_amount: '120.00', status: 'payment_pending', covered }],
      });
      // Unpaid, voided or fully refunded: coveredTermsAsOf leaves it out, so no share.
      expect((await cost(fakeDb(tables(false)), KEEP)).revenue).toBe(0);
      coveredTermsAsOf.mockClear();
      const db = fakeDb(tables(true));
      expect((await cost(db, KEEP)).revenue).toBe(120); // this visit is the only one counted
      expect(coveredTermsAsOf).toHaveBeenCalledWith(db, null);
    });

    test('a linked invoice gives its service lines, without setup, membership or onboarding fee lines or tax', async () => {
      const invoice = {
        service_record_id: 'rec-1', status: 'paid',
        line_items: [
          { description: 'Quarterly Pest Control Service', quantity: 1, unit_price: 129, amount: 129 },
          { description: 'WaveGuard Membership — one-time setup', amount: 99 },
          { description: 'One-time setup fee', quantity: 1, unit_price: 49 },
          { description: 'setup fee — waived (first application promo)', amount: 0 },
          { description: 'Onboarding fee', amount: 25 },
          { description: 'Sales tax', amount: 9.03 },
          { description: 'Wasp add-on', quantity: 2, unit_price: 10 },
        ],
      };
      const tables = { ...withSvc(unpriced), ...withRecord({ revenue: 0 }), invoices: [invoice] };
      expect((await cost(fakeDb(tables), KEEP)).revenue).toBe(149);
      // line_items can arrive as serialized text.
      const text = { ...tables, invoices: [{ ...invoice, line_items: JSON.stringify(invoice.line_items) }] };
      expect((await cost(fakeDb(text), KEEP)).revenue).toBe(149);
      // A void invoice bills nothing; a setup-fee-only invoice leaves $0.
      expect((await cost(fakeDb({ ...tables, invoices: [{ ...invoice, status: 'void' }] }), KEEP)).revenue).toBe(0);
      const feeOnly = { ...invoice, line_items: [{ description: 'One-time setup fee', amount: 99 }] };
      expect((await cost(fakeDb({ ...tables, invoices: [feeOnly] }), KEEP)).revenue).toBe(0);
    });

    test('invoice totals: deposit credits are payments, discounts come off once, a waived fee nets out', async () => {
      const run = (invoice) => cost(fakeDb({
        ...withSvc(unpriced), ...withRecord({ revenue: 0 }), invoices: [{ service_record_id: 'rec-1', status: 'paid', ...invoice }],
      }), KEEP);
      const service = { description: 'Quarterly Pest Control Service', amount: 100 };
      // A $40 estimate deposit credit is a prior payment, not a discount: $100.
      const deposit = { description: 'Deposit applied', category: 'deposit_credit', amount: -40 };
      expect((await run({ subtotal: '100.00', discount_amount: '0.00', line_items: [service, deposit] })).revenue).toBe(100);
      // A document-level discount with no line: $100 - $20.
      expect((await run({ subtotal: '100.00', discount_amount: '20.00', line_items: [service] })).revenue).toBe(80);
      // A line-backed discount is in discount_amount once, never twice.
      const lineDiscount = { description: 'Multi-Home Discount', amount: -20 };
      expect((await run({ subtotal: '100.00', discount_amount: '20.00', line_items: [service, lineDiscount] })).revenue).toBe(80);
      // A setup fee and its waiver line net to $0 of fee: the service stays $100.
      const fee = { description: 'WaveGuard Membership — one-time setup', amount: 99 };
      const waiver = { description: 'Setup fee waiver', amount: -99 };
      expect((await run({ subtotal: '199.00', discount_amount: '99.00', line_items: [service, fee, waiver] })).revenue).toBe(100);
      // An unwaived setup fee comes off the subtotal.
      expect((await run({ subtotal: '199.00', discount_amount: '0.00', line_items: [service, fee] })).revenue).toBe(100);
    });

    test('a linked invoice that bills $0 of service is the visit\'s revenue, even without keepRecordedRevenue', async () => {
      const tables = (invoices) => ({ ...withSvc(unpriced), ...withRecord({ revenue: 0 }), invoices });
      const service = { description: 'Quarterly Pest Control Service', amount: 100 };
      const fullyDiscounted = { service_record_id: 'rec-1', status: 'paid', subtotal: '100.00', discount_amount: '100.00', line_items: [service] };
      const feesOnly = { service_record_id: 'rec-1', status: 'paid', line_items: [{ description: 'One-time setup fee', amount: 99 }] };
      expect((await cost(fakeDb(tables([fullyDiscounted])))).revenue).toBe(0);
      expect((await cost(fakeDb(tables([feesOnly])))).revenue).toBe(0);
      // No linked invoice at all: the monthly_rate fallback.
      expect((await cost(fakeDb(tables([])))).revenue).toBe(99);
    });

    test('monthly_rate is never used under keepRecordedRevenue, and is the fallback without it', async () => {
      const tables = { ...withSvc(unpriced), ...withRecord({ revenue: 0 }) };
      expect((await cost(fakeDb(tables), KEEP)).revenue).toBe(0);
      expect((await cost(fakeDb(tables))).revenue).toBe(99);
    });

    test('free types, included follow-ups, consultations and callbacks stay $0', async () => {
      const invoice = { service_record_id: 'rec-1', status: 'paid', line_items: [{ description: 'Service', amount: 80 }] };
      const run = (patch) => cost(fakeDb({ ...withSvc(patch), ...withRecord({ revenue: 0 }), invoices: [invoice] }), KEEP);
      expect((await run({ service_type: 'Pest Control Re-Service', estimated_price: 50 })).revenue).toBe(0);
      expect((await run({ ...unpriced, followup_included: true })).revenue).toBe(0);
      expect((await run({ ...unpriced, service_type: 'Waves Assessment' })).revenue).toBe(0);
      expect((await run({ ...unpriced, is_callback: true })).revenue).toBe(0);
      expect((await run(unpriced)).revenue).toBe(80);
    });

    test('an intentionally free disposition is $0', async () => {
      const db = fakeDb({
        ...withRecord({ revenue: 0 }),
        visit_billing_dispositions: [{ scheduled_service_id: 'svc-1', disposition: 'intentionally_free' }],
      });
      expect((await cost(db, KEEP)).revenue).toBe(0);
    });

    test('the rolled-up row carries the standard figures through to job_costs and service_records', async () => {
      const db = fakeDb(withRecord({ revenue: 0 }));
      const res = await cost(db, KEEP);
      expect(res.total_cost).toBe(21.58); // 14.58 labor + 7.00 drive (12-min fallback)
      expect(res.gross_profit).toBe(67.42);
      expect(db.writes.jobCosts[0]).toMatchObject({ labor_cost: 14.58, drive_cost: 7, revenue: 89 });
      expect(db.writes.serviceRecordUpdates[0]).toMatchObject({ labor_cost: 14.58, drive_cost: 7, labor_hours: 0.42 });
    });
  });

  describe('revenue rules stay pure', () => {
    // GATE_STAMPED_ZERO_FREE (owner ruling 2026-09-28): a stamped 0 records $0 revenue, never the monthly_rate.
    describe('a stamped $0 visit', () => {
      afterEach(() => { delete process.env[STAMPED]; });
      const none = { prepayShare: 0, invoiceTotal: null };
      const stampedRevenue = (scheduledService) => deriveRevenueFromOwnSources({
        serviceRecord: {}, scheduledService, customer: { monthly_rate: 99 }, ownRevenue: none,
      });

      test('with the stamped-zero gate off, a bare stamped 0 still records monthly_rate', () => {
        expect(stampedRevenue({ estimated_price: 0, is_callback: false })).toBe(99);
      });

      test('with it on, a bare stamped 0 records $0, a blank row still records monthly_rate', () => {
        process.env[STAMPED] = 'true';
        expect(stampedRevenue({ estimated_price: 0, is_callback: false })).toBe(0);
        expect(stampedRevenue({ estimated_price: null, is_callback: false })).toBe(99);
      });

      test('a callback stamped $0 is $0 and a positive price always wins', () => {
        process.env[STAMPED] = 'true';
        expect(stampedRevenue({ estimated_price: 0, is_callback: true })).toBe(0);
        expect(stampedRevenue({ estimated_price: 60, is_callback: false })).toBe(60);
      });
    });

    test('the own-source rules: the prepay share outranks the invoice, which outranks nothing', () => {
      const base = { serviceRecord: { revenue: 0 }, scheduledService: { estimated_price: null }, keepRecordedRevenue: true };
      const own = (args) => deriveRevenueFromOwnSources(args);
      expect(own({ ...base, ownRevenue: { prepayShare: 40, invoiceTotal: 70 } })).toBe(40);
      expect(own({ ...base, ownRevenue: { prepayShare: 0, invoiceTotal: 70 } })).toBe(70);
      expect(own({ ...base, customer: { monthly_rate: 99 }, ownRevenue: { prepayShare: 0, invoiceTotal: 0 } })).toBe(0);
    });
  });
});
