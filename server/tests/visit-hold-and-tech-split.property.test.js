'use strict';

// Property-based tests (fast-check) for Pack A scheduling rules:
//   1. Which category a service is: pest, lawn, rodent trapping or rodent exclusion
//      (services/auto-dispatch/service-category.js)
//   2. Technician assignability & Mon-Thu work-day off-day rules
//      (services/technician-eligibility.js)
//   3. Visit-hold pure predicates, release patches, sibling guards, ET hold-day
//      counting across DST boundaries, and note sanitization (services/visit-hold.js)

jest.mock('../models/db', () => {
  const db = jest.fn(() => { throw new Error('db access in a property test'); });
  db.raw = jest.fn();
  db.transaction = jest.fn();
  db.fn = { now: jest.fn() };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fc = require('fast-check');
const { fastCheckParams } = require('./helpers/fast-check-params');
const {
  CAPABILITY_CATEGORIES,
  CATALOG_KEY_LINES,
  CATALOG_CATEGORY_LINES,
  lineForCatalogRow,
  classifyServiceCategory,
  defaultTimeWindow,
  TIME_WINDOWS,
} = require('../services/auto-dispatch/service-category');
const {
  EMPLOYMENT_STATUSES,
  isAssignable,
  normalizeWorkDays,
  dayOfWeekOfDate,
  isOffDay,
  offDayWarning,
} = require('../services/technician-eligibility');
const visitHold = require('../services/visit-hold');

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

describe('Service category properties', () => {
  test('classifyServiceCategory always returns a valid CAPABILITY_CATEGORIES entry', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (raw) => {
        expect(CAPABILITY_CATEGORIES).toContain(classifyServiceCategory(raw));
      }),
      fastCheckParams(),
    );
  });

  test('exclusion / sealing / first-rodent work always classifies as exclusion even in compound names', () => {
    const arbExclusionPhrase = fc.constantFrom(
      'Rodent Exclusion',
      'Rodent Control',
      'Rodent Inspection',
      'Rodent Wire Mesh Sealing',
      'Roof-Entry Cover Service',
      'Attic Sanitation',
      'Rodent Exclusion & Trapping',
      'Bird Box Screening',
      'Wire Mesh Entry Sealing',
    );
    const arbOtherService = fc.constantFrom(
      'Quarterly Pest Control',
      'Mosquito Control',
      'Termite Bait Station Service',
      'WDO Inspection',
      'General Pest',
      'Rodent Trapping Service',
    );
    fc.assert(
      fc.property(arbExclusionPhrase, arbOtherService, fc.boolean(), (excl, other, exclFirst) => {
        const combined = exclFirst ? `${excl} + ${other}` : `${other} + ${excl}`;
        expect(classifyServiceCategory(excl)).toBe('exclusion');
        expect(classifyServiceCategory(combined)).toBe('exclusion');
      }),
      fastCheckParams(),
    );
  });

  test('explicit trapping/bait rodent names without exclusion terms classify as rodent', () => {
    const arbTrappingPhrase = fc.constantFrom(
      'Rodent Trapping Service',
      'Rodent Bait Station Monitoring',
      'Trap-Only Retainer Monthly',
      'Mouse Trapping Follow-Up',
      'Rat Bait Refill',
    );
    const arbPrefix = fc.constantFrom('', 'Monthly ', 'Quarterly ', 'Follow-Up ', 'Scheduled ');
    fc.assert(
      fc.property(arbPrefix, arbTrappingPhrase, (prefix, phrase) => {
        expect(classifyServiceCategory(`${prefix}${phrase}`)).toBe('rodent');
      }),
      fastCheckParams(),
    );
  });

  test('lawn, tree & shrub, and palm injection always classify as lawn with late_morning window', () => {
    const arbLawnPhrase = fc.constantFrom(
      'Every 6 Weeks Lawn Care',
      'Turf Fertilization',
      'Tree & Shrub Care',
      'T&S Ornamental Treatment',
      'Palm Injection Service',
      'Core Aeration',
      'Weed Control Application',
    );
    fc.assert(
      fc.property(arbLawnPhrase, (name) => {
        expect(classifyServiceCategory(name)).toBe('lawn');
        expect(defaultTimeWindow(name)).toEqual(TIME_WINDOWS.late_morning);
      }),
      fastCheckParams(),
    );
  });

  test('pest-family services always default to early_morning window', () => {
    const arbPestPhrase = fc.constantFrom(
      'Quarterly Pest Control',
      'German Roach Cleanout',
      'Monthly Mosquito Control',
      'Termite Bait Stations',
      'WDO Inspection',
      'Rodent Trapping Follow-Up',
      'Rodent Exclusion',
    );
    fc.assert(
      fc.property(arbPestPhrase, (name) => {
        expect(defaultTimeWindow(name)).toEqual(TIME_WINDOWS.early_morning);
      }),
      fastCheckParams(),
    );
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

  test('CATALOG_KEY_LINES takes strict precedence over arbitrary renamed display names', () => {
    const keys = Object.keys(CATALOG_KEY_LINES);
    const categories = Object.keys(CATALOG_CATEGORY_LINES);
    fc.assert(
      fc.property(
        fc.constantFrom(...keys),
        fc.constantFrom(...categories, 'inspection', 'specialty', ''),
        fc.string({ maxLength: 60 }),
        (serviceKey, category, arbitraryName) => {
          const line = lineForCatalogRow({ service_key: serviceKey, category, name: arbitraryName });
          expect(line).toBe(CATALOG_KEY_LINES[serviceKey]);
          expect(classifyServiceCategory(serviceKey)).toBe(CATALOG_KEY_LINES[serviceKey]);
        },
      ),
      fastCheckParams(),
    );
  });
});

describe('Technician eligibility & Mon-Thu schedule properties', () => {
  afterEach(() => { delete process.env.GATE_TECH_WORK_DAYS; });

  test('isAssignable holds if and only if employment_status is active and field_dispatchable is true', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...EMPLOYMENT_STATUSES, 'terminated', '', null, undefined),
        fc.oneof(fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constant(1), fc.constant('true')),
        (status, dispatchable) => {
          const expected = status === 'active' && dispatchable === true;
          expect(isAssignable({ employment_status: status, field_dispatchable: dispatchable })).toBe(expected);
        },
      ),
      fastCheckParams(),
    );
  });

  test('normalizeWorkDays is sorted, deduplicated, idempotent, and matches Postgres text encoding', () => {
    const arbDaySubset = fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 12 });
    fc.assert(
      fc.property(arbDaySubset, (rawDays) => {
        const fromArray = normalizeWorkDays(rawDays);
        const fromPgText = normalizeWorkDays(`{${rawDays.join(',')}}`);
        expect(fromPgText).toEqual(fromArray);
        const unique = [...new Set(rawDays)].sort((a, b) => a - b);
        if (unique.length === 7) {
          expect(fromArray).toBeNull();
        } else {
          expect(fromArray).toEqual(unique);
          expect(normalizeWorkDays(fromArray)).toEqual(fromArray);
        }
      }),
      fastCheckParams(),
    );
  });

  test('Tech #2 Mon-Thu [1,2,3,4] is never off Mon-Thu and always off Fri-Sun when gate is on', () => {
    const tech2 = { name: 'Tech Two', work_days: [1, 2, 3, 4] };
    // Independent Gregorian weekday oracle (2025-01-01 is Wednesday = 3).
    const arbDayOffset = fc.integer({ min: 0, max: 1460 });
    fc.assert(
      fc.property(arbDayOffset, fc.boolean(), (dayOffset, gateOn) => {
        if (gateOn) process.env.GATE_TECH_WORK_DAYS = 'true';
        else delete process.env.GATE_TECH_WORK_DAYS;
        const utc = new Date(Date.UTC(2025, 0, 1 + dayOffset));
        const dateKey = `${utc.getUTCFullYear()}-${String(utc.getUTCMonth() + 1).padStart(2, '0')}-${String(utc.getUTCDate()).padStart(2, '0')}`;
        const expectedDow = (3 + dayOffset) % 7;
        expect(dayOfWeekOfDate(dateKey)).toBe(expectedDow);
        const off = isOffDay(tech2, dateKey);
        const warn = offDayWarning(tech2, dateKey);
        if (!gateOn) {
          expect(off).toBe(false);
          expect(warn).toBeNull();
        } else {
          const expectedOff = expectedDow === 0 || expectedDow === 5 || expectedDow === 6;
          expect(off).toBe(expectedOff);
          expect(warn !== null).toBe(expectedOff);
        }
      }),
      fastCheckParams(),
    );
  });
});

describe('Visit hold pure contract properties', () => {
  afterEach(() => { delete process.env.GATE_VISIT_HOLD; });

  test('with GATE_VISIT_HOLD off, every hold predicate and patch is a strict no-op', () => {
    delete process.env.GATE_VISIT_HOLD;
    fc.assert(
      fc.property(
        fc.array(fc.record({ id: fc.uuid(), status: fc.constantFrom('pending', 'confirmed'), held_at: fc.option(fc.date({ min: new Date('2025-01-01'), max: new Date('2028-01-01') })) }), { maxLength: 6 }),
        (rows) => {
          expect(visitHold.heldSqlGuard('ss')).toBe('');
          expect(visitHold.unheldPredicate()).toEqual({});
          expect(visitHold.heldColumn('s.')).toEqual([]);
          for (const row of rows) {
            expect(visitHold.rowIsHeld(row)).toBe(false);
            expect(visitHold.releasePatchFor(row)).toEqual({});
          }
          expect(visitHold.markHeldSiblings(rows, rows[0]?.id)).toEqual(rows);
        },
      ),
      fastCheckParams(),
    );
  });

  test('with GATE_VISIT_HOLD on, releasePatchFor and markHeldSiblings obey anchor and hold invariants', () => {
    process.env.GATE_VISIT_HOLD = 'true';
    const arbRow = fc.record({
      id: fc.uuid(),
      status: fc.constantFrom(...visitHold.HOLDABLE_STATUSES),
      held_at: fc.option(fc.constant('2026-11-27T15:00:00Z'), { nil: null }),
    });
    fc.assert(
      fc.property(fc.array(arbRow, { minLength: 1, maxLength: 8 }), (rows) => {
        const anchorId = rows[0].id;
        const now = new Date('2026-11-28T17:00:00Z');
        const marked = visitHold.markHeldSiblings(rows, anchorId);
        expect(marked).toHaveLength(rows.length);
        for (let i = 0; i < rows.length; i += 1) {
          const orig = rows[i];
          const patch = visitHold.releasePatchFor(orig, now);
          if (orig.held_at) {
            expect(visitHold.rowIsHeld(orig)).toBe(true);
            expect(patch).toEqual({ held_at: null, hold_released_at: now });
          } else {
            expect(visitHold.rowIsHeld(orig)).toBe(false);
            expect(patch).toEqual({});
          }
          const expectMarked = Boolean(orig.held_at) && String(orig.id) !== String(anchorId);
          expect(marked[i].status).toBe(expectMarked ? visitHold.HELD_SIBLING_STATUS : orig.status);
        }
      }),
      fastCheckParams(),
    );
  });

  test('daysBetweenET matches exact Eastern calendar-day difference across arbitrary timestamps and DST', () => {
    const etFormatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const etDayNum = (ms) => {
      const [y, m, d] = etFormatter.format(new Date(ms)).split('-').map(Number);
      return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
    };
    const arbInstant = fc.integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2027, 11, 31) });
    const arbDeltaMs = fc.integer({ min: -86400000 * 3, max: 86400000 * 45 });
    fc.assert(
      fc.property(arbInstant, arbDeltaMs, (startMs, deltaMs) => {
        const endMs = startMs + deltaMs;
        const expected = Math.max(0, etDayNum(endMs) - etDayNum(startMs));
        expect(visitHold.daysBetweenET(new Date(startMs), new Date(endMs))).toBe(expected);
      }),
      fastCheckParams(),
    );
    // Explicit Eastern midnight crossings around 2026 DST spring-forward (Mar 8) and fall-back (Nov 1).
    expect(visitHold.daysBetweenET(new Date('2026-03-08T04:59:00Z'), new Date('2026-03-08T05:01:00Z'))).toBe(1);
    expect(visitHold.daysBetweenET(new Date('2026-03-08T05:01:00Z'), new Date('2026-03-09T03:59:00Z'))).toBe(0);
    expect(visitHold.daysBetweenET(new Date('2026-03-08T05:01:00Z'), new Date('2026-03-09T04:01:00Z'))).toBe(1);
    expect(visitHold.daysBetweenET(new Date('2026-11-01T03:59:00Z'), new Date('2026-11-01T04:01:00Z'))).toBe(1);
    expect(visitHold.daysBetweenET(new Date('2026-11-01T04:01:00Z'), new Date('2026-11-02T04:59:00Z'))).toBe(0);
    expect(visitHold.daysBetweenET(new Date('2026-11-01T04:01:00Z'), new Date('2026-11-02T05:01:00Z'))).toBe(1);
  });

  test('cleanNote collapses whitespace, returns null for blank notes, and caps at NOTE_MAX_CHARS', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (raw) => {
        const cleaned = visitHold._private.cleanNote(raw);
        if (raw.trim() === '') {
          expect(cleaned).toBeNull();
        } else {
          expect(typeof cleaned).toBe('string');
          expect(cleaned.length).toBeGreaterThan(0);
          expect(cleaned.length).toBeLessThanOrEqual(visitHold.NOTE_MAX_CHARS);
          expect(/\s{2,}/.test(cleaned)).toBe(false);
        }
      }),
      fastCheckParams(),
    );
  });
});
