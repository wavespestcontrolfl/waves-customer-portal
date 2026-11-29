'use strict';

// Property-based stress tests (fast-check) for the Jan 1, 2027 Tech #1 (owner)
// vs Tech #2 (pest) service-line split:
//   - Owner-exclusive families (lawn, tree & shrub, palm injection, exclusion,
//     rodent first-visit/sealing/sanitation/inspection, wildlife) ALWAYS route
//     to an owner line ('lawn' or 'exclusion'), even when mixed with pest.
//   - Tech #2 families (general pest, mosquito, termite/WDO, rodent trapping/bait)
//     route to Tech #2 first on Mon-Thu when fit, and fall back to owner on gap
//     days (Fri-Sun, absent, off-day, capability-off, not assignable).
//   - Blank or unrecognized assessment interest defaults to owner ('lawn'),
//     never to Tech #2.

jest.mock('../models/db', () => {
  const db = jest.fn(() => { throw new Error('unexpected global db access in property test'); });
  db.raw = jest.fn();
  db.transaction = jest.fn();
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fc = require('fast-check');
const { fastCheckParams } = require('./helpers/fast-check-params');
const {
  classifyServiceCategory,
  lineForCatalogRow,
} = require('../services/auto-dispatch/service-category');
const {
  resolveLineTechnician,
  _internals: { assessmentLineForInterest },
} = require('../services/scheduling/line-technician');

const OWNER_LINES = new Set(['lawn', 'exclusion']);
const TECH2_LINES = new Set(['general', 'mosquito', 'termite', 'rodent']);

const OWNER_INTEREST_TERMS = [
  'lawn care',
  'turf treatment',
  'tree & shrub',
  'palm injection',
  'rodent exclusion',
  'rodent sealing',
  'wildlife removal',
  'rodent control',
  'attic sanitation',
];

const TECH2_ONLY_INTEREST_TERMS = [
  'general pest control',
  'cockroach treatment',
  'ant control',
  'mosquito control',
  'termite inspection',
  'WDO inspection',
  'termite bait stations',
];

const EXCLUSION_CATALOG_ROWS = [
  { category: 'rodent', service_key: 'rodent_exclusion_only', name: 'Rodent Exclusion' },
  { category: 'rodent', service_key: 'rodent_sanitation_standard', name: 'Attic Sanitation' },
  { category: 'rodent', service_key: 'rodent_inspection', name: 'Rodent Inspection' },
  { category: 'rodent', service_key: 'rodent_general_one_time', name: 'Rodent Control' },
  { category: 'rodent', service_key: 'rodent_dead_animal_removal', name: 'Dead Rodent Removal' },
  { category: 'rodent', service_key: 'rodent_wire_mesh', name: 'Wire Mesh Sealing' },
];

const TRAPPING_CATALOG_ROWS = [
  { category: 'rodent', service_key: 'rodent_trapping', name: 'Rodent Trapping Service' },
  { category: 'rodent', service_key: 'rodent_bait_quarterly', name: 'Rodent Bait Stations' },
  { category: 'rodent', service_key: 'rodent_trap_check_additional', name: 'Rodent Trap Check' },
];

const LAWN_TS_CATALOG_ROWS = [
  { category: 'lawn_care', service_key: 'lawn_12x', name: '12-Visit Lawn Care' },
  { category: 'lawn_care', service_key: 'top_dress', name: 'Top Dress' },
  { category: 'tree_shrub', service_key: 'ts_6x', name: 'Tree & Shrub Care' },
  { category: 'tree_shrub', service_key: 'palm_nutrition', name: 'Palm Tree Nutritional Treatment' },
  { category: 'tree_shrub', service_key: 'arborjet_palm', name: 'Arborjet Palm Injection' },
];

function pad2(n) {
  return String(n).padStart(2, '0');
}

// Generate YYYY-MM-DD dates in 2027 tagged with their UTC weekday (0=Sun..6=Sat).
const date2027Arb = fc.integer({ min: 0, max: 364 }).map((offset) => {
  const dt = new Date(Date.UTC(2027, 0, 1 + offset));
  const key = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
  return { key, dow: dt.getUTCDay() };
});

function buildFakeKnex({ lineMap, techs, caps = [], absences = [] }) {
  const tables = {
    services: [],
    service_line_techs: lineMap,
    technicians: techs,
    technician_capabilities: caps,
    technician_absences: absences,
    leads: [],
    customers: [],
  };

  function makeQuery(tableName) {
    let rows = (tables[tableName] || []).slice();
    const q = {
      where(arg, op, val) {
        if (typeof arg === 'object' && arg !== null) {
          rows = rows.filter((r) => Object.entries(arg).every(([k, v]) => r[k] === v));
        } else if (typeof arg === 'string') {
          if (op === '>=' || op === '<=') {
            rows = rows.filter((r) => (op === '>=' ? String(r[arg]) >= String(val) : String(r[arg]) <= String(val)));
          } else {
            const target = val === undefined ? op : val;
            rows = rows.filter((r) => r[arg] === target);
          }
        }
        return q;
      },
      whereIn(col, list) {
        const allowed = new Set(list);
        rows = rows.filter((r) => allowed.has(r[col]));
        return q;
      },
      whereBetween(col, [lo, hi]) {
        rows = rows.filter((r) => String(r[col]) >= String(lo) && String(r[col]) <= String(hi));
        return q;
      },
      whereNull(col) {
        rows = rows.filter((r) => r[col] == null);
        return q;
      },
      select() {
        return q;
      },
      first() {
        return Promise.resolve(rows[0] || null);
      },
      then(resolve, reject) {
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return q;
  }

  return (tableName) => makeQuery(tableName);
}

describe('Jan 1 Tech #1 vs Tech #2 service-line split properties', () => {
  const savedEnv = {};

  beforeEach(() => {
    savedEnv.GATE_SERVICE_LINE_MAP = process.env.GATE_SERVICE_LINE_MAP;
    savedEnv.GATE_TECH_WORK_DAYS = process.env.GATE_TECH_WORK_DAYS;
    savedEnv.GATE_TERRITORY_ROUTING = process.env.GATE_TERRITORY_ROUTING;
    process.env.GATE_SERVICE_LINE_MAP = 'live';
    process.env.GATE_TECH_WORK_DAYS = 'true';
    process.env.GATE_TERRITORY_ROUTING = 'false';
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('owner-family assessment interests ALWAYS route to owner (lawn/exclusion), even when combined with pest', () => {
    const arb = fc.record({
      ownerParts: fc.array(fc.constantFrom(...OWNER_INTEREST_TERMS), { minLength: 1, maxLength: 3 }),
      techParts: fc.array(fc.constantFrom(...TECH2_ONLY_INTEREST_TERMS), { minLength: 0, maxLength: 3 }),
      ownerFirst: fc.boolean(),
      sep: fc.constantFrom(', ', ' + ', ' and ', ' & ', '; '),
    });

    fc.assert(fc.property(arb, ({ ownerParts, techParts, ownerFirst, sep }) => {
      const combined = ownerFirst ? [...ownerParts, ...techParts] : [...techParts, ...ownerParts];
      const line = assessmentLineForInterest(combined.join(sep));
      expect(OWNER_LINES.has(line)).toBe(true);
    }), fastCheckParams());
  });

  test('pest/mosquito/termite-only assessment interests route to a tech-2 line (never lawn/exclusion)', () => {
    const arb = fc.record({
      techParts: fc.array(fc.constantFrom(...TECH2_ONLY_INTEREST_TERMS), { minLength: 1, maxLength: 3 }),
      sep: fc.constantFrom(', ', ' + ', ' and '),
    });

    fc.assert(fc.property(arb, ({ techParts, sep }) => {
      const line = assessmentLineForInterest(techParts.join(sep));
      expect(TECH2_LINES.has(line)).toBe(true);
      expect(OWNER_LINES.has(line)).toBe(false);
    }), fastCheckParams());
  });

  test('blank or unrecognized assessment interest always defaults to owner (lawn)', () => {
    const blankOrNoise = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.constant(''),
      fc.constant('   \t\n  '),
      fc.constantFrom('general question', 'call me back', 'house checkup', 'need pricing'),
    );

    fc.assert(fc.property(blankOrNoise, (interest) => {
      expect(assessmentLineForInterest(interest)).toBe('lawn');
    }), fastCheckParams());
  });

  test('catalog rows separate exclusion/first-rodent and lawn/T&S from routine rodent trapping', () => {
    fc.assert(fc.property(fc.constantFrom(...EXCLUSION_CATALOG_ROWS), (row) => {
      expect(lineForCatalogRow(row)).toBe('exclusion');
    }), fastCheckParams({ numRuns: 30 }));

    fc.assert(fc.property(fc.constantFrom(...TRAPPING_CATALOG_ROWS), (row) => {
      expect(lineForCatalogRow(row)).toBe('rodent');
    }), fastCheckParams({ numRuns: 30 }));

    fc.assert(fc.property(fc.constantFrom(...LAWN_TS_CATALOG_ROWS), (row) => {
      expect(lineForCatalogRow(row)).toBe('lawn');
    }), fastCheckParams({ numRuns: 30 }));
  });

  test('combo service names containing rodent exclusion/sealing or unlabelled rodent control always classify as exclusion', () => {
    const exclusionPrefix = fc.constantFrom(
      'Rodent Exclusion',
      'Rodent Control',
      'Rodent Inspection',
      'Attic Sanitation',
      'Wire Mesh Entry Sealing',
    );
    const companion = fc.constantFrom(
      'Quarterly Pest Control',
      'Mosquito Control',
      'Termite Bait Station Service',
      'Rodent Trapping Service',
    );

    fc.assert(fc.property(exclusionPrefix, companion, fc.boolean(), (ex, other, exFirst) => {
      const name = exFirst ? `${ex} + ${other}` : `${other} + ${ex}`;
      expect(classifyServiceCategory(name)).toBe('exclusion');
    }), fastCheckParams());
  });

  test('resolveLineTechnician fills Tech #2 Mon-Thu for pest, falls back to Adam Fri-Sun/absent, and NEVER puts Tech #2 on lawn/exclusion', async () => {
    const ADAM = 'tech-adam';
    const TECH2 = 'tech-2';
    const lineMap = [
      { service_category: 'general', home_technician_id: TECH2, gap_technician_id: ADAM },
      { service_category: 'mosquito', home_technician_id: TECH2, gap_technician_id: ADAM },
      { service_category: 'termite', home_technician_id: TECH2, gap_technician_id: ADAM },
      { service_category: 'rodent', home_technician_id: TECH2, gap_technician_id: ADAM },
      { service_category: 'lawn', home_technician_id: ADAM, gap_technician_id: null },
      { service_category: 'exclusion', home_technician_id: ADAM, gap_technician_id: null },
    ];

    const scenarioArb = fc.record({
      date: date2027Arb,
      // Expected service line is defined independently of classifyServiceCategory so a classifier
      // regression (e.g. lawn or exclusion misrouted to general pest) cannot pass by tautology.
      service: fc.constantFrom(
        { name: 'Quarterly Pest Control Service', expectedLine: 'general' },
        { name: 'Mosquito Control Service', expectedLine: 'mosquito' },
        { name: 'Annual Termite Bait Station Service', expectedLine: 'termite' },
        { name: 'Rodent Trapping Follow-Up Visit', expectedLine: 'rodent' },
        { name: 'Every 6 Weeks Lawn Care Service', expectedLine: 'lawn' },
        { name: 'Bi-Monthly Tree & Shrub Care Service', expectedLine: 'lawn' },
        { name: 'Rodent Exclusion & Sealing', expectedLine: 'exclusion' },
        { name: 'Rodent Control', expectedLine: 'exclusion' },
      ),
      tech2Absent: fc.boolean(),
      tech2CapOff: fc.boolean(),
      adamAbsent: fc.boolean(),
      tech2Active: fc.boolean(),
    });

    await fc.assert(fc.asyncProperty(scenarioArb, async (sc) => {
      const techs = [
        { id: ADAM, name: 'Adam', employment_status: 'active', field_dispatchable: true, work_days: [0, 3, 4, 5, 6] },
        { id: TECH2, name: 'Tech Two', employment_status: sc.tech2Active ? 'active' : 'prospective', field_dispatchable: sc.tech2Active, work_days: [1, 2, 3, 4] },
      ];
      const expectedLine = sc.service.expectedLine;
      const caps = sc.tech2CapOff
        ? [{ technician_id: TECH2, service_category: expectedLine, capability_level: 'qualified', active: false }]
        : [];
      const absences = [];
      if (sc.tech2Absent) absences.push({ technician_id: TECH2, absence_date: sc.date.key, cleared_at: null });
      if (sc.adamAbsent) absences.push({ technician_id: ADAM, absence_date: sc.date.key, cleared_at: null });

      const conn = buildFakeKnex({ lineMap, techs, caps, absences });
      const res = await resolveLineTechnician(conn, { serviceType: sc.service.name, date: sc.date.key });
      expect(res.line).toBe(expectedLine);

      const tech2WorksDay = [1, 2, 3, 4].includes(sc.date.dow);
      const adamWorksDay = [0, 3, 4, 5, 6].includes(sc.date.dow);
      const tech2Fit = sc.tech2Active && tech2WorksDay && !sc.tech2Absent && !sc.tech2CapOff;
      const adamFit = adamWorksDay && !sc.adamAbsent;

      if (OWNER_LINES.has(expectedLine)) {
        // Hard Jan 1 invariant: Tech #2 is NEVER assigned lawn, T&S, or exclusion.
        expect(res.technicianId).not.toBe(TECH2);
        expect(res.technicianId).toBe(adamFit ? ADAM : null);
      } else {
        // Pest/mosquito/termite/trapping: fill Tech #2 first whenever fit; else Adam gap when fit.
        if (tech2Fit) {
          expect(res.technicianId).toBe(TECH2);
          expect(res.reason).toBe('home');
        } else if (adamFit) {
          expect(res.technicianId).toBe(ADAM);
          expect(res.reason.startsWith('gap_')).toBe(true);
        } else {
          expect(res.technicianId).toBeNull();
          expect(res.reason).toBe('none');
        }
      }
    }), fastCheckParams());
  });
});
