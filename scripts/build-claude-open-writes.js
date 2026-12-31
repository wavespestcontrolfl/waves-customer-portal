#!/usr/bin/env node
'use strict';

/**
 * Builds server/services/intelligence-bar/claude-open-writes.json: every admin screen change the owner's full Claude key
 * may make once "Ask me first" is off (owner "Give it access to everything." 2026-12-28; claude-screen-changes.js).
 *
 * Every POST, PUT, PATCH and DELETE under /api/admin is on it but the ones ScreenChanges.closed() refuses (sign-in,
 * credentials, gates, Claude's own access) and the ones that take a file, unless FILE_OPTIONAL names them. The fields ownerOnly() keeps for the owner are left out. `fields` are the body names the handler
 * reads, `query` the ones it takes from the address: a hint for the caller, never a check. The screen checks the body itself.
 *
 * Run `npm run claude:open-writes` to add new screens. claude-screen-changes.test.js fails only when a listed change no
 * longer exists, never because a new route is missing here.
 */
const fs = require('fs');
const path = require('path');
const scan = require('./build-ib-admin-read-catalog');
const rules = require('../server/utils/admin-read-rules');
const { closed, ownerOnly } = require('../server/services/claude-screen-changes');

const OUT_FILE = path.join(__dirname, '../server/services/intelligence-bar/claude-open-writes.json');
const FIELD_LIST_RE = /field|allowed|editable|column|keys/i;
const NOT_A_FIELD = new Set(['hasOwnProperty', 'body', 'length', 'map', 'filter']);

// Names the scan cannot see: the handler hands the whole request, or its body, to a function that picks them.
const BLOCK_FIELDS = ['technician_id', 'date', 'start_time', 'end_time', 'title', 'notes', 'reminder_minutes_before']; // blockInput, admin-schedule-blocks.js
const CREDIT_FIELDS = ['account', 'company', 'expiresOn', 'left', 'plan', 'price', 'total']; // checked, ai-credits.js
const BY_HAND = {
  '/admin/agents/credits POST': CREDIT_FIELDS,
  '/admin/agents/credits/:id PUT': CREDIT_FIELDS,
  '/admin/agents/subscriptions/:id PUT': ['plan', 'account'], // label, ai-subscriptions.js
  '/admin/bid-desk/:id/draft POST': ['attachment_ids'], // startDraftSchema
  '/admin/bid-desk/:id/draft/answer PATCH': ['read_id', 'item_id', 'value'], // answerSchema, admin-bid-desk.js
  '/admin/bid-desk/:id/draft/approve POST': ['packet'],
  // The service reads these through its own list (ENTRY_COLUMNS, equipment-maintenance.js).
  '/admin/equipment-maintenance/:id/records/:recordId PUT': ['taskName', 'performedAt', 'vendorName', 'vendorCost', 'partsCost', 'laborCost', 'milesAtService', 'hoursAtService',
    'performedBy', 'description', 'maintenanceType', 'scheduleId', 'downtimeHours', 'followUpNeeded', 'followUpNotes', 'followUpDate', 'warrantyClaim'],
  '/admin/schedule/blocks POST': BLOCK_FIELDS,
  '/admin/schedule/blocks/:id PUT': BLOCK_FIELDS,
  '/admin/tax/mileage/:id PATCH': ['tripDate', 'startAddress', 'endAddress', 'distanceMiles', 'purpose', 'vehicleName', 'durationMinutes', 'notes'], // tripRow, tax-trips.js
};

// Takes a file, but does its whole job without one. A bid's Draft reads the files already on the bid (owner 2026-12-30).
const FILE_OPTIONAL = new Set(['/admin/bid-desk/:id/draft POST']);

const stripDefault = (node) => (node?.type === 'LogicalExpression' || node?.type === 'AssignmentPattern' ? node.left : node);
const listOf = (node) => (node?.type === 'ArrayExpression' ? node.elements.filter((el) => el?.type === 'StringLiteral').map((el) => el.value) : keysOf(node));
const keysOf = (node) => (['ObjectPattern', 'ObjectExpression'].includes(node?.type) ? node.properties.map((prop) => prop.key?.name) : []);

// Is this node the request body? `names` are what the function calls it.
const isBody = (node, names) => (node?.type === 'Identifier' && names.has(node.name))
  || (node?.type === 'MemberExpression' && !node.computed && node.property.name === 'body');

// The field names one node reads from the body: body.x, `const { x } = body`, or a list of what may be saved.
function namesRead(node, names) {
  if (node.type === 'MemberExpression') return !node.computed && isBody(node.object, names) ? [node.property.name] : [];
  if (node.type !== 'VariableDeclarator') return [];
  if (isBody(stripDefault(node.init), names)) return keysOf(node.id);
  return FIELD_LIST_RE.test(node.id.name) ? listOf(node.init) : [];
}

// Names read from the address: req.query.x, or `const { x } = req.query`.
const isQuery = (node) => node?.type === 'MemberExpression' && !node.computed && node.property.name === 'query' && node.object.name === 'req';
function queryRead(node) {
  if (node.type === 'MemberExpression') return !node.computed && isQuery(node.object) ? [node.property.name] : [];
  return node.type === 'VariableDeclarator' && isQuery(stripDefault(node.init)) ? keysOf(node.id) : [];
}

function namesTaken(route) {
  const found = new Set();
  const query = new Set();
  const seen = new Set();
  const follow = ({ fn, info }, names) => {
    if (seen.has(fn)) return;
    seen.add(fn);
    scan.walk(fn, (node) => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && isBody(stripDefault(node.init), names)) names.add(node.id.name);
      for (const name of namesRead(node, names)) found.add(name);
      for (const name of queryRead(node)) query.add(name);
      if (node.type !== 'CallExpression') return;
      const at = node.arguments.findIndex((arg) => isBody(stripDefault(arg), names));
      const local = node.callee.type === 'Identifier' && info.functions.has(node.callee.name);
      const called = at >= 0 || local ? scan.resolveArg(node.callee, info) : null;
      if (!called) return;
      const given = at >= 0 ? stripDefault(called.fn.params[at]) : null;
      for (const name of keysOf(given)) found.add(name);
      follow(called, new Set(['body', ...(given?.type === 'Identifier' ? [given.name] : [])]));
    });
  };
  for (const start of scan.routeFunctions(route).functions) follow(start, new Set(['body']));
  return { fields: [...found].filter((name) => name && !NOT_A_FIELD.has(name)), query: [...query].filter(Boolean) };
}

const takesFile = (route) => route.args.some((arg) => /upload|multer|receive\w*Files/i.test(arg.callee?.object?.name || arg.callee?.name || arg.name || ''));

function buildOpenWrites() {
  const listed = new Map();
  for (const { full, route } of scan.routeTable(['post', 'put', 'patch', 'delete']).table) {
    const endpoint = `/${scan.uniqueParamNames(rules.splitPath(full)).join('/')}`;
    const method = route.method.toUpperCase();
    const key = `${endpoint} ${method}`;
    if (closed(endpoint) || (takesFile(route) && !FILE_OPTIONAL.has(key))) continue;
    // One endpoint can have a checking route before its saving one.
    const taken = namesTaken(route);
    const both = (kind, more = []) => [...new Set([...(listed.get(key)?.[kind] || []), ...taken[kind], ...more])].sort();
    const query = both('query');
    const fields = both('fields', BY_HAND[key]);
    const kept = new Set(ownerOnly(endpoint, fields));
    listed.set(key, { method, endpoint, fields: fields.filter((name) => !kept.has(name)), ...(query.length ? { query } : {}) });
  }
  return [...listed.keys()].sort().map((key) => listed.get(key));
}

if (require.main === module) {
  const entries = buildOpenWrites();
  fs.writeFileSync(OUT_FILE, `[\n${entries.map((entry) => `  ${JSON.stringify(entry)}`).join(',\n')}\n]\n`);
  console.log(`Wrote ${entries.length} changes to ${path.relative(process.cwd(), OUT_FILE)}`);
}

module.exports = { buildOpenWrites };
