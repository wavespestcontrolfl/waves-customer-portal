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
//      CATALOG_KEY_LINES, TERRITORY_LINES, line-technician SOURCES) or their
//      documented Adam vs. Tech #2 split change without updating the doc.

const fs = require('fs');
const path = require('path');
const babelParser = require('@babel/parser');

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
const { MOVABLE_LINES } = require('../../ops/agents/second-tech-handover');

const ROOT = path.resolve(__dirname, '..', '..');
const DOC_REL = 'docs/visit-hold-and-tech-split-states.md';
const readDoc = () => fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');

const ALLOWED_SCHEDULED_SERVICE_HOLD_WRITERS = new Set([
  'server/services/visit-hold.js',
  'server/services/rebooker.js',
  'server/services/intelligence-bar/schedule-tools.js',
]);

const HOLD_COLS = new Set(['held_at', 'hold_released_at']);
const SCHEDULED_SERVICES_TABLE = 'scheduled_services';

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

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'tokens' || key === 'comments') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const child of val) {
        if (child && typeof child.type === 'string') walkAst(child, visit);
      }
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visit);
    }
  }
}

function propKeyName(prop, stringConsts = null) {
  if (!prop || !prop.key) return null;
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'StringLiteral') return prop.key.value;
  if (prop.computed && stringConsts && prop.key.type === 'Identifier' && stringConsts.has(prop.key.name)) {
    return stringConsts.get(prop.key.name);
  }
  return null;
}

function stringFromNode(node, stringConsts) {
  if (!node) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'Identifier' && stringConsts.has(node.name)) return stringConsts.get(node.name);
  if (node.type === 'TemplateLiteral') {
    let out = '';
    for (let i = 0; i < node.quasis.length; i += 1) {
      out += node.quasis[i].value.cooked || node.quasis[i].value.raw || '';
      if (i < node.expressions.length) {
        const exprVal = stringFromNode(node.expressions[i], stringConsts);
        out += exprVal !== null ? exprVal : ' __expr__ ';
      }
    }
    return out;
  }
  return null;
}

function isReleasePatchCall(node) {
  if (!node || node.type !== 'CallExpression') return false;
  if (node.callee.type === 'Identifier') return node.callee.name === 'releasePatchFor';
  if (node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.type === 'Identifier') {
    return node.callee.property.name === 'releasePatchFor';
  }
  return false;
}

const FILTER_METHODS = new Set(['where', 'andWhere', 'orWhere', 'whereNot', 'orWhereNot', 'having', 'orderBy', 'select', 'first']);

function isFilterCall(node) {
  return node && node.type === 'CallExpression'
    && node.callee.type === 'MemberExpression'
    && !node.callee.computed
    && node.callee.property.type === 'Identifier'
    && FILTER_METHODS.has(node.callee.property.name);
}

function subtreeHasHoldPatch(node, stringConsts = null) {
  let found = false;
  const walkPatch = (n) => {
    if (found || !n || typeof n !== 'object') return;
    if (isFilterCall(n)) {
      walkPatch(n.callee.object);
      return;
    }
    if (n.type === 'ObjectProperty' && HOLD_COLS.has(propKeyName(n, stringConsts))) {
      found = true;
      return;
    }
    if (isReleasePatchCall(n)) {
      found = true;
      return;
    }
    for (const key of Object.keys(n)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'tokens' || key === 'comments') continue;
      const val = n[key];
      if (Array.isArray(val)) {
        for (const child of val) if (child && typeof child.type === 'string') walkPatch(child);
      } else if (val && typeof val.type === 'string') {
        walkPatch(val);
      }
    }
  };
  walkPatch(node);
  return found;
}

function subtreeMentionsAny(node, identSet) {
  if (!identSet.size) return false;
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (n.type === 'Identifier' && identSet.has(n.name)) found = true;
  });
  return found;
}

function sqlWritesScheduledServiceHold(sql) {
  if (!sql || !/held_at|hold_released_at/i.test(sql)) return false;
  // UPDATE scheduled_services ... SET <assignments up to WHERE/RETURNING/FROM/;>
  for (const m of sql.matchAll(/\bUPDATE\s+([a-zA-Z0-9_."]+)(?:\s+(?:AS\s+)?[a-zA-Z0-9_]+)?\s+SET\s+([\s\S]*?)(?=\b(?:WHERE|RETURNING|FROM)\b|;|$)/gi)) {
    const table = m[1].replace(/"/g, '').split('.').pop().toLowerCase();
    if (table === SCHEDULED_SERVICES_TABLE && /(?:^|[^a-zA-Z0-9_])"?(?:held_at|hold_released_at)"?\s*=/i.test(m[2])) {
      return true;
    }
  }
  // INSERT INTO scheduled_services (... held_at ...)
  for (const m of sql.matchAll(/\bINSERT\s+INTO\s+([a-zA-Z0-9_."]+)\s*\(([^)]+)\)/gi)) {
    const table = m[1].replace(/"/g, '').split('.').pop().toLowerCase();
    if (table === SCHEDULED_SERVICES_TABLE && /\b(?:held_at|hold_released_at)\b/i.test(m[2])) {
      return true;
    }
  }
  return false;
}

function tableNameFromKnexExpr(node, stringConsts) {
  if (!node) return null;
  if (node.type === 'CallExpression') {
    if (node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.type === 'Identifier') {
      const mName = node.callee.property.name;
      if (mName === 'from' || mName === 'table' || mName === 'into') {
        const tbl = stringFromNode(node.arguments[0], stringConsts);
        if (tbl) return tbl.trim().split(/\s+/)[0].replace(/"/g, '').toLowerCase();
      }
      return tableNameFromKnexExpr(node.callee.object, stringConsts);
    }
    // db('scheduled_services') / trx('estimate_card_holds') / conn(TABLE)
    if (node.callee.type === 'Identifier' && node.arguments.length >= 1) {
      const firstStr = stringFromNode(node.arguments[0], stringConsts);
      if (firstStr) return firstStr.trim().split(/\s+/)[0].replace(/"/g, '').toLowerCase();
      // Wrapper around a Knex query, e.g., applyTrackLifecycleCas(trx('scheduled_services')...)
      return tableNameFromKnexExpr(node.arguments[0], stringConsts);
    }
  }
  return null;
}

function collectContext(ast) {
  const stringConsts = new Map();
  const patchIdents = new Set();
  const tableVars = new Map();

  // First pass: collect string constants so computed keys / table vars resolve reliably.
  walkAst(ast.program, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init && node.init.type === 'StringLiteral') {
      if (!stringConsts.has(node.id.name)) stringConsts.set(node.id.name, node.init.value);
    }
  });

  walkAst(ast.program, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      if (subtreeHasHoldPatch(node.init, stringConsts)) patchIdents.add(node.id.name);
      const tbl = tableNameFromKnexExpr(node.init, stringConsts);
      if (tbl) {
        if (!tableVars.has(node.id.name)) tableVars.set(node.id.name, new Set());
        tableVars.get(node.id.name).add(tbl);
      }
    } else if (node.type === 'FunctionDeclaration' && node.id && subtreeHasHoldPatch(node.body, stringConsts)) {
      patchIdents.add(node.id.name);
    } else if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && node.left.object.type === 'Identifier') {
      const key = propKeyName({ key: node.left.property, computed: node.left.computed }, stringConsts);
      if (HOLD_COLS.has(key)) patchIdents.add(node.left.object.name);
    } else if (
      node.type === 'CallExpression'
      && node.callee.type === 'MemberExpression'
      && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Object'
      && node.callee.property.type === 'Identifier' && node.callee.property.name === 'assign'
      && node.arguments[0] && node.arguments[0].type === 'Identifier'
      && node.arguments.slice(1).some((arg) => subtreeHasHoldPatch(arg, stringConsts))
    ) {
      patchIdents.add(node.arguments[0].name);
    }
  });

  return { stringConsts, patchIdents, tableVars };
}

function isProvenNonScheduledTable(knexObj, stringConsts, tableVars) {
  const direct = tableNameFromKnexExpr(knexObj, stringConsts);
  if (direct) return direct !== SCHEDULED_SERVICES_TABLE;
  if (knexObj && knexObj.type === 'Identifier' && tableVars.has(knexObj.name)) {
    const tables = tableVars.get(knexObj.name);
    return tables.size > 0 && !tables.has(SCHEDULED_SERVICES_TABLE);
  }
  return false;
}

function isHoldMutationArgs(args, patchIdents, stringConsts) {
  if (!args.length) return false;
  const firstCol = stringFromNode(args[0], stringConsts);
  if (firstCol && HOLD_COLS.has(firstCol)) return true;
  return args.some((arg) => subtreeHasHoldPatch(arg, stringConsts) || subtreeMentionsAny(arg, patchIdents));
}

// Detect mutations to scheduled_services.held_at or hold_released_at while
// allowing pure read predicates (`.where({ held_at: null })`, `.where({ hold_released_at: null })`)
// and writes to OTHER tables (e.g., `estimate_card_holds`, `disclaimed_number_holds`).
function hasScheduledServiceHoldWrite(source) {
  if (!source.includes('held_at') && !source.includes('hold_released_at') && !source.includes('releasePatchFor')) {
    return false;
  }
  const ast = babelParser.parse(source, { sourceType: 'unambiguous', errorRecovery: true });
  const { stringConsts, patchIdents, tableVars } = collectContext(ast);

  let writesHold = false;
  walkAst(ast.program, (node) => {
    if (writesHold || node.type !== 'CallExpression') return;
    if (node.callee.type !== 'MemberExpression' || node.callee.computed || node.callee.property.type !== 'Identifier') return;

    const method = node.callee.property.name;
    if (method === 'raw') {
      const sql = stringFromNode(node.arguments[0], stringConsts);
      if (sqlWritesScheduledServiceHold(sql)) writesHold = true;
      return;
    }

    if (method !== 'update' && method !== 'insert' && method !== 'merge') return;
    if (isProvenNonScheduledTable(node.callee.object, stringConsts, tableVars)) return;
    if (method === 'merge' && !node.arguments.length) return;
    if (isHoldMutationArgs(node.arguments, patchIdents, stringConsts)) writesHold = true;
  });

  return writesHold;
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
  if (start === -1) return { rows: [], catalogMap: {}, homeTechByLine: {} };
  const rows = [];
  const catalogMap = {};
  const homeTechByLine = {};
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('### ')) break;
    if (!line.startsWith('| `')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    const lineMatch = cells[0] && cells[0].match(/^`([a-z0-9_]+)`$/);
    if (!lineMatch) continue;
    const lineKey = lineMatch[1];
    rows.push(lineKey);
    homeTechByLine[lineKey] = cells[1] || '';
    const catalogCell = cells[3] || '';
    for (const m of catalogCell.matchAll(/`([a-z0-9_]+)`/g)) {
      catalogMap[m[1]] = lineKey;
    }
  }
  return { rows, catalogMap, homeTechByLine };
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
  test('hold-write detector distinguishes readers and other-table writes from scheduled_services writers', () => {
    // Pure readers on scheduled_services -> false
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ held_at: null }).select('id');")).toBe(false);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ hold_released_at: null }).select('id');")).toBe(false);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').andWhere({ id, held_at: null });")).toBe(false);
    expect(hasScheduledServiceHoldWrite("const filter = { held_at: null }; db('scheduled_services').where(filter).select('id');")).toBe(false);
    expect(hasScheduledServiceHoldWrite("db.raw('SELECT id FROM scheduled_services ss WHERE ss.held_at = $1', [t]);")).toBe(false);
    expect(hasScheduledServiceHoldWrite("db.raw('UPDATE scheduled_services SET status = ? WHERE held_at IS NULL', ['confirmed']);")).toBe(false);
    expect(hasScheduledServiceHoldWrite("const p = visitHoldLive() ? { held_at: null } : {};")).toBe(false);
    expect(hasScheduledServiceHoldWrite("async function f() { const row = await db('scheduled_services').where({ held_at: null }).first(); await db('scheduled_services').where({ id: row.id }).update({ status: row.status }); }")).toBe(false);
    // Writes to OTHER tables (not scheduled_services) -> false
    expect(hasScheduledServiceHoldWrite("db('estimate_card_holds').where({ id }).update({ held_at: now });")).toBe(false);
    expect(hasScheduledServiceHoldWrite("const TABLE = 'disclaimed_number_holds'; db.raw(`INSERT INTO ${TABLE} (phone, held_at) VALUES ($1, now())`);")).toBe(false);

    // Direct, shorthand, conditional, helper, and SQL writes to scheduled_services -> true
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update('held_at', now);")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const col = 'held_at'; db('scheduled_services').where({ id }).update(col, now);")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const col = 'held_at'; db('scheduled_services').where({ id }).update({ [col]: null });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("function a() { const q = db('scheduled_services'); return q.update({ held_at: now }); } function b() { const q = db('customers'); return q.select('id'); }")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update({ held_at: now });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update({ held_at });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update({ hold_released_at });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const p = live ? { held_at: null } : {}; db('scheduled_services').where({ id }).update(p);")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const patch = { held_at: now }; db('scheduled_services').where({ id }).update(patch);")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const patch = { status: 'pending' }; patch.held_at = now; db('scheduled_services').where({ id }).update(patch);")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const extra = { held_at: null }; db('scheduled_services').where({ id }).update({ ...extra, updated_at: now });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').where({ id }).update(visitHold.releasePatchFor(row));")).toBe(true);
    expect(hasScheduledServiceHoldWrite("const p = releasePatchFor(row); db('scheduled_services').where({ id }).update({ ...p, status: 'confirmed' });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db('scheduled_services').insert({ id }).onConflict('id').merge({ held_at: now });")).toBe(true);
    expect(hasScheduledServiceHoldWrite("db.raw('UPDATE scheduled_services SET held_at = now() WHERE id = $1', [id]);")).toBe(true);
    expect(hasScheduledServiceHoldWrite('db.raw(\'UPDATE scheduled_services SET "held_at" = now() WHERE id = $1\', [id]);')).toBe(true);
  });

  test('every production server file writing scheduled_services hold columns is documented', () => {
    const doc = readDoc();
    const files = walkProdServerJs(path.join(ROOT, 'server'));
    const foundWriters = [];

    for (const { full, rel } of files) {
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

    const { rows: docTableLines, catalogMap: docCatalogMap, homeTechByLine } = parseBaseServiceLineTable(doc);
    expect([...docTableLines].sort()).toEqual([...serviceCategory.CAPABILITY_CATEGORIES].sort());
    expect(docCatalogMap).toEqual(serviceCategory.CATALOG_CATEGORY_LINES);
    const movableSet = new Set(MOVABLE_LINES);
    const expectedHomeTech = Object.fromEntries(
      serviceCategory.CAPABILITY_CATEGORIES.map((line) => [line, movableSet.has(line) ? 'Tech #2' : 'Adam']),
    );
    expect(homeTechByLine).toEqual(expectedHomeTech);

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
