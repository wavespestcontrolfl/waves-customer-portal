#!/usr/bin/env node
'use strict';
/**
 * Pre-push SQL identifier check (Codex lessons Nov 30 Draft #6).
 *
 * Reads `information_schema.columns` from local waves_test (or explicit
 * SQL_IDENTIFIER_DATABASE_URL — never reads production DATABASE_URL) and checks
 * changed server/ JS files' literal Knex query chains (`db('t')`, `trx('t')`,
 * `knex('t')`, `conn('t')`) for unknown tables or unknown `alias.col` refs.
 *
 * Fail-open if Postgres is unreachable or behind migrations.
 * Bypass: SKIP_SQL_IDENTIFIER_CHECK=1 git push
 */
const path = require('path');
const { execFileSync } = require('child_process');
const acorn = require('acorn');
const { reportOutcome } = require('./lib/check-outcome');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PG_URL = 'postgresql://localhost/waves_test';
const MIGRATIONS_REL = 'server/models/migrations';
const TARGET_FILE_RE = /^server\/(?!tests\/|__tests__\/|models\/migrations\/|models\/seeds\/).*\.(?:js|cjs|mjs)$/;

const KNEX_ROOTS = new Set(['db', 'trx', 'knex', 'conn']);
const JOIN_METHODS = new Set(['join', 'leftJoin', 'rightJoin', 'innerJoin', 'fullOuterJoin', 'crossJoin', 'from']);
const ALL_ARG_COL_METHODS = new Set(['select', 'groupBy', 'first', 'pluck', 'returning', 'count', 'min', 'max']);
const FIRST_ARG_COL_METHODS = new Set([
  'where', 'andWhere', 'orWhere', 'whereNot',
  'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'orderBy',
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
    if (c.callee.type === 'Identifier' && KNEX_ROOTS.has(c.callee.name)) {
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

function validateChain(chain, schemaMap, file) {
  const ctes = new Set();
  const tables = [];
  const aliasTables = new Map();
  const hasDynamicTable = bindChainTables(chain.calls, tables, aliasTables, ctes);

  const findings = [];
  for (const t of tables) {
    if (!ctes.has(t.table) && !schemaMap.has(t.table)) {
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
  return findings;
}

function isOutermostCall(node, parentCallSet) {
  return !parentCallSet.has(node);
}

function checkSqlIdentifiersInSource(file, text, schemaMap) {
  let ast;
  try {
    ast = parseAst(text);
  } catch {
    return [];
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

  const findings = [];
  for (const call of allCalls) {
    if (!isOutermostCall(call, innerCalls)) continue;
    const chain = unwrapChain(call);
    if (!KNEX_ROOTS.has(chain.rootName)) continue;
    findings.push(...validateChain(chain, schemaMap, file));
  }
  return findings;
}

function isLocalPgUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.hostname === '' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch {
    return false;
  }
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
  return (requiredNames || []).filter((name) => !applied.has(name));
}

async function loadSchemaFromPostgres(connectionString, headRev) {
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
    if (!process.env.SQL_IDENTIFIER_CHECK_STRICT && missing.length > 0) {
      return { schema: null, reason: `local DB missing ${missing.length} migration(s) (e.g. ${missing[0]})` };
    }
    const cols = await client.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'",
    );
    const schema = new Map();
    for (const row of cols.rows) {
      if (!schema.has(row.table_name)) schema.set(row.table_name, new Set());
      schema.get(row.table_name).add(row.column_name);
    }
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
    return 0;
  }

  let changed;
  try {
    const mergeBase = execFileSync('git', ['merge-base', opts.base, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    changed = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, opts.head], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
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

  const findings = [];
  for (const file of changed) {
    let text;
    try {
      text = execFileSync('git', ['show', `${opts.head}:${file}`], {
        cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      continue;
    }
    findings.push(...checkSqlIdentifiersInSource(file, text, schema));
  }

  if (findings.length === 0) {
    console.error(`[sql-identifiers] OK: ${changed.length} changed server file(s) match Postgres schema.`);
    reportOutcome('ran', 'passed');
    return 0;
  }

  console.error(`[sql-identifiers] BLOCKED: ${findings.length} unknown table/column reference(s):`);
  for (const f of findings) console.error(`[sql-identifiers]   ${f.file}:${f.line}  ${f.message}`);
  console.error('[sql-identifiers] Fix the table/column name or bypass with SKIP_SQL_IDENTIFIER_CHECK=1.');
  reportOutcome('blocked', `${findings.length} unknown table or column name(s)`);
  return 1;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`[sql-identifiers] note: unexpected error (${e.message}) — carrying on.`);
    reportOutcome('crashed', e.message);
    process.exit(0);
  });
}

module.exports = {
  TARGET_FILE_RE,
  parseTableSpec,
  extractCteNames,
  findMissingMigrations,
  isLocalPgUrl,
  checkSqlIdentifiersInSource,
};
