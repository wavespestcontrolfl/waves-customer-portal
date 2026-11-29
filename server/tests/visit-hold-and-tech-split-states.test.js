'use strict';

// Code-pinned guard test for docs/visit-hold-and-tech-split-states.md
// (same pattern as server/tests/annual-prepay-term-states.test.js).
//
// Fails when any of the following drift out of lockstep without updating both
// code and docs/visit-hold-and-tech-split-states.md in the same PR:
//   1. A new production file under server/ writes scheduled_services.held_at or
//      hold_released_at outside the 3 documented writers.
//   2. visit-hold.js constants (HOLDABLE_STATUSES, BELL_DAY, HELD_SIBLING_STATUS)
//      change without updating the state doc.
//   3. Tech #2 service-line maps (CAPABILITY_CATEGORIES, CATALOG_CATEGORY_LINES,
//      CATALOG_KEY_LINES, line-technician SOURCES) change without updating the doc.

const fs = require('fs');
const path = require('path');

jest.mock('../models/db', () => {
  const db = jest.fn(() => { throw new Error('db access in a state guard test'); });
  db.raw = jest.fn();
  db.transaction = jest.fn();
  db.fn = { now: jest.fn() };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const visitHold = require('../services/visit-hold');
const serviceCategory = require('../services/auto-dispatch/service-category');
const lineTech = require('../services/scheduling/line-technician');

const ROOT = path.resolve(__dirname, '..', '..');
const DOC_REL = 'docs/visit-hold-and-tech-split-states.md';
const readDoc = () => fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');

// Only these production files under server/ may write held_at / hold_released_at
// on scheduled_services (other tables like disclaimed_number_holds and
// estimate_card_holds are explicitly scoped out below).
const ALLOWED_SCHEDULED_SERVICE_HOLD_WRITERS = new Set([
  'server/services/visit-hold.js',
  'server/services/rebooker.js',
  'server/services/intelligence-bar/schedule-tools.js',
]);

// Files that write held_at on a DIFFERENT table (not scheduled_services).
const OTHER_TABLE_HOLD_FILES = new Set([
  'server/services/disclaimed-number-holds.js',
  'server/services/estimate-card-holds.js',
]);

function walkProdServerJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (rel === 'server/tests' || rel === 'server/models/migrations' || entry.name === 'node_modules' || entry.name === '__tests__') {
        continue;
      }
      walkProdServerJs(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') && !entry.name.endsWith('.spec.js')) {
      out.push({ full, rel });
    }
  }
  return out;
}

// Match writes of held_at or hold_released_at (excluding prefix columns like
// report_hold_released_at or offer_recheck_held_at, and excluding WHERE fences
// of the exact form `visitHoldLive() ? { held_at: null } : {}`).
function hasScheduledServiceHoldWrite(source) {
  const lines = source.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
    if (!/(^|[^a-zA-Z0-9_])(held_at|hold_released_at)\s*[:=]/.test(line)) continue;
    // Ignore WHERE-clause predicate spreads (`visitHoldLive() ? { held_at: null } : {}`).
    if (/visitHoldLive\(\)\s*\?\s*\{\s*held_at:\s*null\s*\}\s*:\s*\{\s*\}/.test(line)) continue;
    return true;
  }
  return false;
}

const EXPECTED_EXCLUSION_KEYS = [
  'rodent_exclusion', 'rodent_exclusion_only', 'rodent_trapping_exclusion',
  'rodent_trapping_exclusion_sanitation', 'rodent_trapping_sanitation',
  'rodent_wire_mesh', 'rodent_bird_box', 'rodent_sanitation_light',
  'rodent_sanitation_standard', 'rodent_sanitation_heavy',
  'rodent_inspection', 'rodent_general_one_time', 'rodent_dead_animal_removal',
];

const EXPECTED_RODENT_TECH2_KEYS = [
  'rodent_trapping', 'rodent_trapping_followup', 'rodent_trap_check_additional',
  'rodent_bait_quarterly', 'rodent_bait_setup', 'rodent_monitoring',
  'trap_only_retainer_monthly', 'trap_only_retainer_plus', 'trap_only_retainer_standard',
];

describe('Visit hold & Tech #2 split state-machine lockstep guard', () => {
  test('every production server file writing scheduled_services hold columns is documented', () => {
    const doc = readDoc();
    const files = walkProdServerJs(path.join(ROOT, 'server'));
    const foundWriters = [];

    for (const { full, rel } of files) {
      if (OTHER_TABLE_HOLD_FILES.has(rel)) continue;
      const src = fs.readFileSync(full, 'utf8');
      if (!src.includes('held_at') && !src.includes('hold_released_at')) continue;
      if (hasScheduledServiceHoldWrite(src)) {
        foundWriters.push(rel);
      }
    }

    const undocumented = foundWriters.filter((rel) => !ALLOWED_SCHEDULED_SERVICE_HOLD_WRITERS.has(rel));
    expect(undocumented).toEqual([]);

    // Every allowlisted writer must actually exist, still write hold columns, and be named in the doc.
    for (const rel of ALLOWED_SCHEDULED_SERVICE_HOLD_WRITERS) {
      expect(foundWriters).toContain(rel);
      expect(doc).toContain(`\`${rel}\``);
    }
  });

  test('visit-hold constants match docs/visit-hold-and-tech-split-states.md', () => {
    const doc = readDoc();
    expect(visitHold.HOLDABLE_STATUSES).toEqual(['pending', 'confirmed']);
    expect(visitHold.BELL_DAY).toBe(14);
    expect(visitHold.HELD_SIBLING_STATUS).toBe('on_hold');
    for (const st of visitHold.HOLDABLE_STATUSES) {
      expect(doc).toContain(`\`${st}\``);
    }
    expect(doc).toContain(`\`${visitHold.BELL_DAY}\``);
    expect(doc).toContain(`\`${visitHold.HELD_SIBLING_STATUS}\``);
  });

  test('Tech #2 capability categories, catalog line map, and booking sources stay pinned to doc', () => {
    const doc = readDoc();
    expect(serviceCategory.CAPABILITY_CATEGORIES).toEqual([
      'general', 'mosquito', 'lawn', 'rodent', 'exclusion', 'termite',
    ]);
    expect(serviceCategory.CATALOG_CATEGORY_LINES).toEqual({
      pest_control: 'general',
      mosquito: 'mosquito',
      lawn_care: 'lawn',
      tree_shrub: 'lawn',
      rodent: 'rodent',
      termite: 'termite',
      wdo: 'termite',
    });
    const actualKeys = Object.keys(serviceCategory.CATALOG_KEY_LINES).sort();
    const expectedKeys = [...EXPECTED_EXCLUSION_KEYS, ...EXPECTED_RODENT_TECH2_KEYS].sort();
    expect(actualKeys).toEqual(expectedKeys);
    for (const k of EXPECTED_EXCLUSION_KEYS) {
      expect(serviceCategory.CATALOG_KEY_LINES[k]).toBe('exclusion');
      expect(doc).toContain(`\`${k}\``);
    }
    for (const k of EXPECTED_RODENT_TECH2_KEYS) {
      expect(serviceCategory.CATALOG_KEY_LINES[k]).toBe('rodent');
      expect(doc).toContain(`\`${k}\``);
    }
    for (const cat of serviceCategory.CAPABILITY_CATEGORIES) {
      expect(doc).toContain(`\`${cat}\``);
    }
    for (const catalogCat of Object.keys(serviceCategory.CATALOG_CATEGORY_LINES)) {
      expect(doc).toContain(`\`${catalogCat}\``);
    }
    for (const source of lineTech.SOURCES) {
      expect(doc).toContain(`\`${source}\``);
    }
  });
});
