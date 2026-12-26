#!/usr/bin/env node
'use strict';
/**
 * SQL identifier check (Codex lessons Nov 30 Draft #6; column names without an alias, and CI, 2026-12-21).
 *
 * Reads the table columns from local waves_test (or explicit SQL_IDENTIFIER_DATABASE_URL — never reads production
 * DATABASE_URL) and checks server/ JS files' literal Knex query chains (`db('t')`, `trx('t')`, ...) for:
 *   - unknown tables,
 *   - unknown `alias.col` refs,
 *   - unknown bare columns, and unknown keys of where / insert / update objects, when the chain reads exactly one table.
 *
 * Two modes:
 *   pre-push (default)  changed files only; skips with a note when Postgres is unreachable or behind migrations.
 *                       Bypass: SKIP_SQL_IDENTIFIER_CHECK=1 git push
 *   CI (--ci)           every server file of the working tree; a missing schema, a missing migration, a file that does
 *                       not parse or an empty file list FAILS. It never skips.
 *
 * NOT seen, by design (add a real-database test for these): chains built over several statements, columns inside a callback
 * (`.where((q) => q.where('x'))`), objects held in a variable, raw SQL text, and bare columns of a chain with a join.
 *
 * Read as correct: Postgres system columns, a table the same file asks `hasTable('t')` about, a column the same file asks
 * `hasColumn('t', 'c')` about, and a name the same file declares with `.with('name', ...)`. For anything else that is
 * right on purpose, put `// sql-identifiers-allow: <reason>` on the line or the line above, with a reason of ALLOW_REASONS.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const acorn = require('acorn');
const { reportOutcome } = require('./lib/check-outcome');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PG_URL = 'postgresql://localhost/waves_test';
const MIGRATIONS_REL = 'server/models/migrations';
// 20260415000019 deletes this one's knex_migrations row, so a fully migrated database never lists it. Counting it as missing made
// the check skip itself on every up-to-date database.
const UNRECORDED_MIGRATIONS = new Set(['20260415000018_pest_service_cost_truing.js']);
const TARGET_FILE_RE = /^server\/(?!tests\/|__tests__\/|models\/migrations\/|models\/seeds\/).*\.(?:js|cjs|mjs)$/;

const KNEX_ROOTS = new Set(['db', 'trx', 'knex', 'conn', 'client', 'executor', 'tx', 'dbh', 'database']);
const JOIN_METHODS = new Set(['join', 'leftJoin', 'rightJoin', 'innerJoin', 'fullOuterJoin', 'crossJoin', 'from']);
const ALL_ARG_COL_METHODS = new Set(['select', 'groupBy', 'first', 'pluck', 'returning', 'count', 'min', 'max', 'columns']);
const FIRST_ARG_COL_METHODS = new Set([
  'where', 'andWhere', 'orWhere', 'whereNot', 'orWhereNot',
  'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'orderBy',
  'whereBetween', 'whereNotBetween', 'whereILike', 'whereLike', 'orWhereNull', 'orWhereNotNull', 'orWhereIn', 'orWhereNotIn',
  'sum', 'avg', 'countDistinct', 'increment', 'decrement', 'onConflict',
]);
const QUERY_METHODS = new Set([...ALL_ARG_COL_METHODS, ...FIRST_ARG_COL_METHODS, ...JOIN_METHODS, 'insert', 'update', 'whereRaw']);
// Methods whose object argument (or array of objects) is keyed by column name.
const OBJECT_KEY_METHODS = new Set(['where', 'andWhere', 'orWhere', 'whereNot', 'orWhereNot', 'insert', 'update', 'merge']);
// A chain that calls one of these reads more than its first table, so a bare column cannot be pinned to it.
const MULTI_SOURCE_METHOD_RE = /join|^from$|^with|union|^as$|^using$|^modify$/i;
const PG_SYSTEM_COLUMNS = new Set(['ctid', 'xmin', 'xmax', 'cmin', 'cmax', 'tableoid']);
// Built by the migrations but absent from production (compared column by column 2026-12-21, read-only): a read of one passes on
// a migrated database and fails live, so the check treats them as missing.
const NOT_IN_PRODUCTION = { tables: ['customer_subscriptions', 'email_automation_sends'], columns: { customers: ['stage', 'last_payment_at', 'total_revenue'] } };
const ALLOW_RE = /sql-identifiers-allow:\s*(.*?)\s*$/;
const ALLOW_REASONS = new Set([
  // The code runs only where the column or table exists, by a check this script cannot read (a computed name, columnInfo()).
  'guarded-by-schema-check',
  // The table exists in no database; the read is caught and its caller treats it as empty.
  'absent-table-caught',
  // The name belongs to a subquery or CTE declared in another function or file.
  'declared-elsewhere',
]);
const JOIN_ON_METHODS = new Set(['join', 'leftJoin', 'rightJoin', 'innerJoin', 'fullOuterJoin']);
const CTE_METHODS = new Set(['with', 'withRecursive', 'withMaterialized', 'withNotMaterialized']);

function parseArgs(argv) {
  const opts = { base: 'origin/main', head: 'HEAD' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--head') opts.head = argv[++i];
    else if (a.startsWith('--head=')) opts.head = a.slice(7);
    else if (a === '--ci') opts.ci = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function parseTableSpec(rawSpec) {
  const cleaned = String(rawSpec || '').trim();
  const m = /^([a-z_][a-z0-9_]*)(?:\s+(?:as\s+)?([a-z_][a-z0-9_]*))?$/i.exec(cleaned);
  return m ? { table: m[1], alias: m[2] || m[1] } : null;
}

function extractCteNames(text) {
  const ctes = new Set();
  const sqlCteRe = /\b(?:WITH|,)\s+([a-z_][a-z0-9_]*)\s+AS\s*\(/gi;
  for (const m of String(text || '').matchAll(sqlCteRe)) ctes.add(m[1]);
  const knexCteRe = /\.(?:with|withRecursive|withMaterialized|withNotMaterialized)\s*\(\s*['"]([a-z_][a-z0-9_]*)['"]/gi;
  for (const m of String(text || '').matchAll(knexCteRe)) ctes.add(m[1]);
  return ctes;
}

function parseAst(text) {
  try {
    return acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  } catch {
    return acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  }
}

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === 'string') walkAst(item, visitor);
      }
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visitor);
    }
  }
}

function unwrapChain(callNode) {
  const calls = [];
  let cur = callNode;
  while (cur && cur.type === 'CallExpression') {
    calls.push(cur);
    if (cur.callee && cur.callee.type === 'MemberExpression') {
      cur = cur.callee.object;
    } else {
      break;
    }
  }
  calls.reverse();
  const first = calls[0];
  let rootName = null;
  if (first && first.callee) {
    if (first.callee.type === 'Identifier') rootName = first.callee.name;
    else if (first.callee.type === 'MemberExpression' && first.callee.object.type === 'Identifier') {
      rootName = first.callee.object.name;
    }
  }
  return { rootName, calls };
}

function stringLiteral(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

function collectStringLiterals(node, out = []) {
  if (!node) return out;
  if (node.type === 'Literal' && typeof node.value === 'string') out.push({ value: node.value, line: node.loc.start.line });
  else if (node.type === 'ArrayExpression') {
    for (const el of node.elements || []) collectStringLiterals(el, out);
  }
  return out;
}

function extractTableSpecs(arg0) {
  const s = stringLiteral(arg0);
  if (s !== null) {
    const spec = parseTableSpec(s);
    return spec ? [spec] : [];
  }
  if (!arg0 || arg0.type !== 'ObjectExpression') return null;
  const specs = [];
  for (const prop of arg0.properties || []) {
    if (prop.type !== 'Property' || prop.computed) return null;
    const alias = prop.key.type === 'Identifier' ? prop.key.name : stringLiteral(prop.key);
    const table = stringLiteral(prop.value);
    if (!alias || !table) return null;
    specs.push({ table, alias });
  }
  return specs;
}

function bindChainTables(calls, tables, aliasTables, ctes) {
  let hasDynamicTable = false;
  const bind = (spec, line) => {
    tables.push({ table: spec.table, alias: spec.alias, line });
    if (!aliasTables.has(spec.alias)) aliasTables.set(spec.alias, new Set());
    aliasTables.get(spec.alias).add(spec.table);
  };
  for (const c of calls) {
    const line = c.loc ? c.loc.start.line : 1;
    if (c.callee.type === 'Identifier') {
      const specs = extractTableSpecs(c.arguments[0]);
      if (specs === null) { hasDynamicTable = true; continue; }
      for (const spec of specs) bind(spec, line);
      continue;
    }
    if (c.callee.type !== 'MemberExpression') continue;
    if (c.callee.computed || c.callee.property.type !== 'Identifier') {
      hasDynamicTable = true;
      continue;
    }
    const method = c.callee.property.name;
    if (CTE_METHODS.has(method)) {
      const cte = stringLiteral(c.arguments[0]);
      if (cte) ctes.add(cte);
    } else if (method === 'modify' || method === 'joinRaw') {
      hasDynamicTable = true;
    } else if (JOIN_METHODS.has(method)) {
      const specs = extractTableSpecs(c.arguments[0]);
      if (specs === null) { hasDynamicTable = true; continue; }
      for (const spec of specs) bind(spec, line);
    }
  }
  return hasDynamicTable;
}

function columnArgNodes(method, args) {
  if (ALL_ARG_COL_METHODS.has(method)) return args;
  if (FIRST_ARG_COL_METHODS.has(method)) return args.slice(0, 1);
  if (JOIN_ON_METHODS.has(method)) {
    if (args.length >= 4) return [args[1], args[3]];
    if (args.length >= 3) return [args[1], args[2]];
  }
  return [];
}

function collectChainColumns(calls) {
  const refs = [];
  for (const c of calls) {
    if (c.callee.type !== 'MemberExpression' || c.callee.property.type !== 'Identifier') continue;
    const argNodes = columnArgNodes(c.callee.property.name, c.arguments || []);
    for (const arg of argNodes) {
      for (const lit of collectStringLiterals(arg)) {
        const m = /^([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_*]*)(?:\s+as\s+[a-z_][a-z0-9_]*)?$/i.exec(lit.value.trim());
        if (!m || m[2] === '*') continue;
        refs.push({ alias: m[1], col: m[2], line: lit.line });
      }
    }
  }
  return refs;
}

// The bare columns a chain names, with the line of each: string arguments and the keys of literal where/insert/update objects.
function collectBareColumns(calls) {
  const refs = [];
  const addName = (value, line) => {
    const m = /^([a-z_][a-z0-9_]*)(?:\s+(?:as\s+[a-z_][a-z0-9_]*|asc|desc))?$/i.exec(value.trim());
    if (m) refs.push({ col: m[1], line });
  };
  const addKeys = (node) => {
    if (node?.type === 'ArrayExpression') { node.elements.forEach(addKeys); return; }
    if (node?.type !== 'ObjectExpression') return;
    for (const prop of node.properties) {
      if (prop.type !== 'Property' || prop.computed) continue;
      addName(String(prop.key.name ?? prop.key.value), prop.loc.start.line);
    }
  };
  for (const c of calls) {
    const method = methodName(c);
    if (!method) continue;
    if (OBJECT_KEY_METHODS.has(method)) addKeys(c.arguments[0]);
    for (const arg of columnArgNodes(method, c.arguments)) {
      for (const lit of collectStringLiterals(arg)) addName(lit.value, lit.line);
    }
  }
  return refs;
}

function methodName(call) {
  const { callee } = call;
  return callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' ? callee.property.name : null;
}

// The one real table a chain reads, or null when bare columns cannot be pinned to a single one.
function singleTableOf(chain, tables, hasDynamicTable, ctes) {
  if (hasDynamicTable || tables.length !== 1 || ctes.has(tables[0].table)) return null;
  return chain.calls.some((c) => MULTI_SOURCE_METHOD_RE.test(methodName(c) || '')) ? null : tables[0].table;
}

function bareColumnFindings(chain, table, facts, schemaMap, file) {
  const cols = schemaMap.get(table);
  if (!cols) return [];
  // `orderBy('total')` may name a select alias, not a column.
  const source = facts.text.slice(chain.calls[0].start, chain.calls[chain.calls.length - 1].end);
  const aliases = new Set([...source.matchAll(/\bas\s+"?([a-z_][a-z0-9_]*)/gi)].map((m) => m[1]));
  return collectBareColumns(chain.calls)
    .filter(({ col }) => !cols.has(col) && !aliases.has(col) && !PG_SYSTEM_COLUMNS.has(col) && !facts.guardedColumns.has(`${table}.${col}`))
    .map(({ col, line }) => ({ file, line, kind: 'unknown-column', message: `unknown column '${table}.${col}'` }));
}

// What the file itself says about names: tables and columns it checks for before use, and `.with('name')` declarations.
function fileFacts(text, calls) {
  const facts = { text, guardedTables: new Set(), guardedColumns: new Set(), ctes: new Set() };
  for (const c of calls) {
    const method = methodName(c);
    const first = stringLiteral(c.arguments[0]);
    if (!method || !first) continue;
    if (method === 'hasTable') facts.guardedTables.add(first);
    else if (method === 'hasColumn') facts.guardedColumns.add(`${first}.${stringLiteral(c.arguments[1])}`);
    else if (CTE_METHODS.has(method)) facts.ctes.add(first);
  }
  return facts;
}

// Findings minus the allowed ones, plus a finding for an allow comment whose reason is not on the list.
function applyAllowComments(file, text, findings) {
  const reasons = new Map();
  const bad = [];
  text.split('\n').forEach((lineText, i) => {
    const m = ALLOW_RE.exec(lineText);
    if (!m) return;
    if (ALLOW_REASONS.has(m[1])) reasons.set(i + 1, m[1]);
    else bad.push({ file, line: i + 1, kind: 'bad-allow', message: `allow comment needs one of: ${[...ALLOW_REASONS].join(', ')}` });
  });
  return [...findings.filter((f) => !reasons.has(f.line) && !reasons.has(f.line - 1)), ...bad];
}

function validateChain(chain, schemaMap, file, facts) {
  const ctes = new Set(facts.ctes);
  const tables = [];
  const aliasTables = new Map();
  const hasDynamicTable = bindChainTables(chain.calls, tables, aliasTables, ctes);

  const findings = [];
  for (const t of tables) {
    if (!ctes.has(t.table) && !schemaMap.has(t.table) && !facts.guardedTables.has(t.table)) {
      findings.push({ file, line: t.line, kind: 'unknown-table', message: `unknown table '${t.table}'` });
    }
  }
  for (const r of collectChainColumns(chain.calls)) {
    const bound = aliasTables.get(r.alias);
    if (!bound || bound.size === 0) {
      if (!hasDynamicTable && tables.length > 0 && !ctes.has(r.alias)) {
        findings.push({
          file,
          line: r.line,
          kind: 'unknown-qualifier',
          message: `unknown qualifier '${r.alias}.${r.col}' (bound aliases: ${[...aliasTables.keys()].join(', ')})`,
        });
      }
      continue;
    }
    const known = [...bound].filter((tbl) => schemaMap.has(tbl));
    if (known.length > 0 && !known.some((tbl) => schemaMap.get(tbl).has(r.col))) {
      findings.push({
        file,
        line: r.line,
        kind: 'unknown-column',
        message: `unknown column '${r.alias}.${r.col}' (bound table(s): ${known.join(', ')})`,
      });
    }
  }
  const only = singleTableOf(chain, tables, hasDynamicTable, ctes);
  return only ? [...findings, ...bareColumnFindings(chain, only, facts, schemaMap, file)] : findings;
}

// A handle under any other name (`k('customers').where(...)`) counts when its first argument is a real table and a query method follows.
function readsKnownTable({ calls }, schemaMap) {
  const spec = calls[0].callee.type === 'Identifier' && parseTableSpec(stringLiteral(calls[0].arguments[0]));
  return Boolean(spec) && schemaMap.has(spec.table) && calls.length > 1 && QUERY_METHODS.has(methodName(calls[1]));
}

function isOutermostCall(node, parentCallSet) {
  return !parentCallSet.has(node);
}

function checkSqlIdentifiersInSource(file, text, schemaMap) {
  let ast;
  try {
    ast = parseAst(text);
  } catch (e) {
    return [{ file, line: e.loc ? e.loc.line : 1, kind: 'unparsed', message: `file does not parse: ${e.message}` }];
  }

  const innerCalls = new Set();
  const allCalls = [];
  walkAst(ast, (node) => {
    if (node.type === 'CallExpression') {
      allCalls.push(node);
      if (node.callee && node.callee.type === 'MemberExpression' && node.callee.object.type === 'CallExpression') {
        innerCalls.add(node.callee.object);
      }
    }
  });

  const facts = fileFacts(text, allCalls);
  const findings = [];
  for (const call of allCalls) {
    if (!isOutermostCall(call, innerCalls)) continue;
    const chain = unwrapChain(call);
    if (!KNEX_ROOTS.has(chain.rootName) && !readsKnownTable(chain, schemaMap)) continue;
    findings.push(...validateChain(chain, schemaMap, file, facts));
  }
  return applyAllowComments(file, text, findings);
}

function isLocalPgUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.hostname === '' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch {
    return false;
  }
}

function readFindings(files, readText, schema) {
  return files.flatMap((file) => checkSqlIdentifiersInSource(file, readText(file), schema));
}

function printFindings(findings, hint) {
  console.error(`[sql-identifiers] BLOCKED: ${findings.length} unknown table/column reference(s):`);
  for (const f of findings) console.error(`[sql-identifiers]   ${f.file}:${f.line}  ${f.message}`);
  console.error(`[sql-identifiers] ${hint}`);
}

// Every server file of the working tree against the migrated database. Anything that would keep the check from running is a failure.
async function runCi(opts) {
  const files = execFileSync('git', ['ls-files', 'server'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n').filter((f) => TARGET_FILE_RE.test(f) && fs.existsSync(path.join(REPO_ROOT, f)));
  const { schema, reason } = await loadSchemaFromPostgres(process.env.SQL_IDENTIFIER_DATABASE_URL || DEFAULT_PG_URL, opts.head, { strict: true });
  if (!files.length || !schema || !schema.size) {
    console.error(`[sql-identifiers] FAILED: the check could not run (${reason || (files.length ? 'empty schema' : 'no server files found')}).`);
    return 1;
  }
  const findings = readFindings(files, (f) => fs.readFileSync(path.join(REPO_ROOT, f), 'utf8'), schema);
  if (findings.length) {
    printFindings(findings, 'Fix the table or column name. If it is right on purpose, see the allow comment in scripts/check-sql-identifiers.js.');
    return 1;
  }
  console.error(`[sql-identifiers] OK: ${files.length} server file(s) match ${schema.size} tables.`);
  return 0;
}

function listMigrationsAtRev(rev) {
  try {
    const out = execFileSync('git', ['ls-tree', '--name-only', rev, `${MIGRATIONS_REL}/`], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split('\n').map((s) => path.posix.basename(s.trim())).filter((f) => f.endsWith('.js'));
  } catch {
    return [];
  }
}

function findMissingMigrations(requiredNames, appliedNames) {
  const applied = new Set((appliedNames || []).map((n) => path.posix.basename(String(n || '').trim())));
  return (requiredNames || []).filter((name) => !applied.has(name) && !UNRECORDED_MIGRATIONS.has(name));
}

function dropNotInProduction(schema) {
  for (const table of NOT_IN_PRODUCTION.tables) schema.delete(table);
  for (const [table, cols] of Object.entries(NOT_IN_PRODUCTION.columns)) {
    for (const col of cols) schema.get(table)?.delete(col);
  }
}

async function loadSchemaFromPostgres(connectionString, headRev, { strict = false } = {}) {
  if (!connectionString || (!process.env.SQL_IDENTIFIER_DATABASE_URL && !isLocalPgUrl(connectionString))) {
    return { schema: null, reason: 'non-local database URL refused without SQL_IDENTIFIER_DATABASE_URL' };
  }
  let Client;
  try {
    ({ Client } = require('pg'));
  } catch {
    try {
      ({ Client } = require(path.join(REPO_ROOT, 'server', 'node_modules', 'pg')));
    } catch {
      return { schema: null, reason: 'pg package unavailable' };
    }
  }
  const client = new Client({ connectionString, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const requiredMigs = listMigrationsAtRev(headRev);
    const migRes = await client.query('SELECT name FROM knex_migrations');
    const missing = findMissingMigrations(requiredMigs, migRes.rows.map((r) => r.name));
    if ((strict || !process.env.SQL_IDENTIFIER_CHECK_STRICT) && missing.length > 0) {
      return { schema: null, reason: `local DB missing ${missing.length} migration(s) (e.g. ${missing[0]})` };
    }
    // pg_attribute, not information_schema: the latter leaves out materialized views.
    const cols = await client.query(
      `SELECT c.relname AS table_name, a.attname AS column_name
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped`,
    );
    const schema = new Map();
    for (const row of cols.rows) {
      if (!schema.has(row.table_name)) schema.set(row.table_name, new Set());
      schema.get(row.table_name).add(row.column_name);
    }
    dropNotInProduction(schema);
    return { schema, reason: '' };
  } catch (e) {
    return { schema: null, reason: String(e.message || e).split('\n')[0] };
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[sql-identifiers] note: ${e.message} — skipping.`);
    reportOutcome('crashed', e.message);
    return process.argv.includes('--ci') ? 1 : 0;
  }
  if (opts.ci) return runCi(opts);

  let changed;
  try {
    const mergeBase = execFileSync('git', ['merge-base', opts.base, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    // The list of every file in the repo is past Node's 1 MiB default.
    changed = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    }).split('\n').map((s) => s.trim()).filter((f) => TARGET_FILE_RE.test(f));
  } catch (e) {
    console.error(`[sql-identifiers] note: git diff failed (${e.message}) — skipping.`);
    reportOutcome('skipped', 'git could not compare the commit with the base');
    return 0;
  }

  if (changed.length === 0) {
    console.error('[sql-identifiers] OK: no changed non-test server files.');
    reportOutcome('none');
    return 0;
  }

  const pgUrl = process.env.SQL_IDENTIFIER_DATABASE_URL || DEFAULT_PG_URL;
  const { schema, reason } = await loadSchemaFromPostgres(pgUrl, opts.head);
  if (!schema || schema.size === 0) {
    console.error(`[sql-identifiers] note: Postgres schema skipped (${reason || 'empty schema'}) — carrying on.`);
    reportOutcome('skipped', `test database: ${reason || 'empty schema'}`);
    return 0;
  }

  const findings = readFindings(changed, (file) => execFileSync('git', ['show', `${opts.head}:${file}`], {
    cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }), schema);

  if (findings.length === 0) {
    console.error(`[sql-identifiers] OK: ${changed.length} changed server file(s) match Postgres schema.`);
    reportOutcome('ran', 'passed');
    return 0;
  }

  printFindings(findings, 'Fix the table/column name or bypass with SKIP_SQL_IDENTIFIER_CHECK=1.');
  reportOutcome('blocked', `${findings.length} unknown table or column name(s)`);
  return 1;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => {
    const ci = process.argv.includes('--ci');
    console.error(`[sql-identifiers] ${ci ? 'FAILED' : 'note'}: unexpected error (${e.message})${ci ? '' : ' — carrying on'}.`);
    reportOutcome('crashed', e.message);
    process.exit(ci ? 1 : 0);
  });
}

module.exports = {
  TARGET_FILE_RE,
  parseTableSpec,
  extractCteNames,
  findMissingMigrations,
  isLocalPgUrl,
  ALLOW_REASONS,
  checkSqlIdentifiersInSource,
};
