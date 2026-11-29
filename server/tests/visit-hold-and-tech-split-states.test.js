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
//      CATALOG_KEY_LINES, line-technician SOURCES) or their documented Adam vs.
//      Tech #2 split change without updating the doc.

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
const territory = require('../services/territory');

const ROOT = path.resolve(__dirname, '..', '..');
const DOC_REL = 'docs/visit-hold-and-tech-split-states.md';
const readDoc = () => fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');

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

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

const HOLD_PROP_RX = /(?:^|[^a-zA-Z0-9_$.])(?:held_at|hold_released_at)(?=\s*(?::|,|\}))/m;

function balancedSlice(code, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return code.slice(openIdx, i + 1);
    }
  }
  return code.slice(openIdx);
}

function collectHoldPatchIdentifiers(code) {
  const vars = new Set();
  for (const m of code.matchAll(/\b(?:const|let|var)?\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*\{/g)) {
    const body = balancedSlice(code, m.index + m[0].length - 1, '{', '}');
    if (HOLD_PROP_RX.test(body)) vars.add(m[1]);
  }
  for (const m of code.matchAll(/\bfunction\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\([^)]*\)\s*\{/g)) {
    const body = balancedSlice(code, m.index + m[0].length - 1, '{', '}');
    if (HOLD_PROP_RX.test(body)) vars.add(m[1]);
  }
  for (const m of code.matchAll(/\b([a-zA-Z_$][a-zA-Z0-9_$]*)(?:\.(?:held_at|hold_released_at)|\[\s*['"`](?:held_at|hold_released_at)['"`]\s*\])\s*=/g)) {
    vars.add(m[1]);
  }
  for (const m of code.matchAll(/\bObject\.assign\s*\(\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*,/g)) {
    const callBody = balancedSlice(code, m.index + m[0].indexOf('('), '(', ')');
    if (HOLD_PROP_RX.test(callBody)) vars.add(m[1]);
  }
  for (const m of code.matchAll(/\b(?:const|let|var)?\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*(?:[a-zA-Z_$][a-zA-Z0-9_$.]*\.)?releasePatchFor\s*\(/g)) {
    vars.add(m[1]);
  }
  return vars;
}

// Detect mutations to scheduled_services.held_at or hold_released_at while
// allowing pure read predicates (`.where({ held_at: null })`, `.where({ hold_released_at: null })`).
function hasScheduledServiceHoldWrite(source) {
  const code = stripComments(source);
  if (!code.includes('held_at') && !code.includes('hold_released_at') && !code.includes('releasePatchFor')) return false;
  if (/\bSET\b[^;]*(?:^|[^a-zA-Z0-9_])(?:held_at|hold_released_at)\s*=/i.test(code)) return true;

  const patchVars = collectHoldPatchIdentifiers(code);
  for (const m of code.matchAll(/\.(?:update|insert)\s*\(/g)) {
    const args = balancedSlice(code, m.index + m[0].length - 1, '(', ')');
    if (/^\(\s*['"`](?:held_at|hold_released_at)['"`]/.test(args)) return true;
    if (/(?:^|\.\.\.|[^a-zA-Z0-9_$.])(?:[a-zA-Z_$][a-zA-Z0-9_$.]*\.)?releasePatchFor\s*\(/.test(args)) return true;
    if (HOLD_PROP_RX.test(args)) return true;
    for (const name of patchVars) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|\\.\\.\\.|[^a-zA-Z0-9_$.])${escaped}\\b`).test(args)) return true;
    }
  }
  return false;
}

function extractBacktickKeysFromLine(doc, prefix) {
  const line = doc.split('\n').find((l) => l.trim().startsWith(prefix));
  if (!line) return [];
  const afterColon = line.slice(line.indexOf(':**') + 3);
  return [...afterColon.matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]).sort();
}

function parseBaseServiceLineTable(doc) {
  const lines = doc.split('\n');
  const start = lines.findIndex((l) => l.trim().startsWith('### Base Service Lines'));
  if (start === -1) return { rows: [], catalogMap: {} };
  const rows = [];
  const catalogMap = {};
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('### ')) break;
    if (!line.startsWith('| `')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    const lineMatch = cells[0] && cells[0].match(/^`([a-z0-9_]+)`$/);
    if (!lineMatch) continue;
    const lineKey = lineMatch[1];
    rows.push(lineKey);
    const catalogCell = cells[3] || '';
    for (const m of catalogCell.matchAll(/`([a-z0-9_]+)`/g)) {
      catalogMap[m[1]] = lineKey;
    }
  }
  return { rows, catalogMap };
}

function extractSectionBackticks(doc, headingPrefix) {
  const lines = doc.split('\n');
  const start = lines.findIndex((l) => l.trim().startsWith(headingPrefix));
  if (start === -1) return [];
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim().startsWith('### ')) break;
    body.push(lines[i]);
  }
  return [...body.join('\n').matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]);
}

describe('Visit hold & Tech #2 split state-machine lockstep guard', () => {
  test('hold-write detector distinguishes legitimate readers from unauthorized writers', () => {
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ held_at: null }).select('id');")).toBe(false);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ hold_released_at: null }).select('id');")).toBe(false);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').andWhere({ id, held_at: null });")).toBe(false);
    expect(hasScheduledServiceHoldWrite("const filter = { held_at: null }; db('scheduled_services').where(filter).select('id');")).toBe(false);
    expect(hasScheduledServiceHoldWrite("db.raw('SELECT id FROM scheduled_services ss WHERE ss.held_at = $1', [t]);")).toBe(false);
    expect(hasScheduledServiceHoldWrite("const p = visitHoldLive() ? { held_at: null } : {};")).toBe(false);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update('held_at', now);")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update({ held_at: now });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update({ held_at });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update({ hold_released_at });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const patch = { held_at: now }; db('scheduled_services').where({ id }).update(patch);")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const patch = { status: 'pending' }; patch.held_at = now; db('scheduled_services').where({ id }).update(patch);")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const extra = { held_at: null }; db('scheduled_services').where({ id }).update({ ...extra, updated_at: now });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update(visitHold.releasePatchFor(row));")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const p = releasePatchFor(row); db('scheduled_services').where({ id }).update({ ...p, status: 'confirmed' });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db.raw('UPDATE scheduled_services SET held_at = now() WHERE id = $1', [id]);")).toBe(true);
  });

  test('every production server file writing scheduled_services hold columns is documented', () => {
    const doc = readDoc();
    const files = walkProdServerJs(path.join(ROOT, 'server'));
    const foundWriters = [];

    for (const { full, rel } of files) {
      if (OTHER_TABLE_HOLD_FILES.has(rel)) continue;
      const src = fs.readFileSync(full, 'utf8');
      if (hasScheduledServiceHoldWrite(src)) {
        foundWriters.push(rel);
      }
    }

    const undocumented = foundWriters.filter((rel) => !ALLOWED_SCHEDULED_SERVICE_HOLD_WRITERS.has(rel));
    expect(undocumented).toEqual([]);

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

  test('Tech #2 capability categories, catalog line map, rodent key split, territory lines, and sources stay pinned to doc', () => {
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

    const { rows: docTableLines, catalogMap: docCatalogMap } = parseBaseServiceLineTable(doc);
    expect([...docTableLines].sort()).toEqual([...serviceCategory.CAPABILITY_CATEGORIES].sort());
    expect(docCatalogMap).toEqual(serviceCategory.CATALOG_CATEGORY_LINES);

    const territoryLine = doc.split('\n').find((l) => l.includes('`TERRITORY_LINES`'));
    expect(territoryLine).toBeTruthy();
    const afterTerritory = territoryLine.slice(territoryLine.indexOf('`TERRITORY_LINES`') + '`TERRITORY_LINES`'.length);
    const territoryParen = afterTerritory.match(/\(([^)]+)\)/);
    expect(territoryParen).toBeTruthy();
    const docTerritoryLines = [...territoryParen[1].matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]);
    expect(docTerritoryLines).toEqual(territory.TERRITORY_LINES);

    const docAdamExclusionKeys = extractBacktickKeysFromLine(doc, '- **Adam (`exclusion`):**');
    const docTech2RodentKeys = extractBacktickKeysFromLine(doc, '- **Tech #2 (`rodent`):**');
    const codeExclusionKeys = Object.entries(serviceCategory.CATALOG_KEY_LINES)
      .filter(([, line]) => line === 'exclusion')
      .map(([key]) => key)
      .sort();
    const codeRodentKeys = Object.entries(serviceCategory.CATALOG_KEY_LINES)
      .filter(([, line]) => line === 'rodent')
      .map(([key]) => key)
      .sort();

    expect(docAdamExclusionKeys).toEqual(codeExclusionKeys);
    expect(docTech2RodentKeys).toEqual(codeRodentKeys);
    expect(Object.keys(serviceCategory.CATALOG_KEY_LINES).sort()).toEqual(
      [...codeExclusionKeys, ...codeRodentKeys].sort(),
    );

    const docSources = extractSectionBackticks(doc, '### Shadow & Live Booking Sources');
    expect([...docSources].sort()).toEqual([...lineTech.SOURCES].sort());
  });
});
