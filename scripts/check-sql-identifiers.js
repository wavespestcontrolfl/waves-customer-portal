#!/usr/bin/env node
'use strict';
/**
 * Pre-push SQL identifier check (Codex lessons Nov 30 Draft #6).
 *
 * Reads `information_schema.columns` from DATABASE_URL (or local waves_test when
 * fully migrated) and verifies changed server/ JS files' literal Knex table
 * names (`db('t')`, `trx('t')`, `knex('t')`, `.join('t', ...)`) and explicit
 * `alias.col` references inside select/where/whereIn/orderBy/join calls.
 *
 * Fail-open if Postgres is unreachable or behind migrations.
 * Bypass: SKIP_SQL_IDENTIFIER_CHECK=1 git push
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PG_URL = 'postgresql://localhost/waves_test';
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'server', 'models', 'migrations');
const TARGET_FILE_RE = /^server\/(?!tests\/|__tests__\/|models\/migrations\/|models\/seeds\/).*\.(?:js|cjs|mjs)$/;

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

function lineNumberAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function parseTableSpec(rawSpec) {
  const cleaned = String(rawSpec || '').trim();
  if (!cleaned || /[\s()*]/.test(cleaned.replace(/\s+as\s+/i, ' '))) {
    const asMatch = /^([a-z_][a-z0-9_]*)(?:\s+(?:as\s+)?([a-z_][a-z0-9_]*))?$/i.exec(cleaned);
    if (!asMatch) return null;
    return { table: asMatch[1], alias: asMatch[2] || asMatch[1] };
  }
  const simple = /^([a-z_][a-z0-9_]*)(?:\s+(?:as\s+)?([a-z_][a-z0-9_]*))?$/i.exec(cleaned);
  return simple ? { table: simple[1], alias: simple[2] || simple[1] } : null;
}

function extractCteNames(text) {
  const ctes = new Set();
  const sqlCteRe = /\b(?:WITH|,)\s+([a-z_][a-z0-9_]*)\s+AS\s*\(/gi;
  for (const m of String(text || '').matchAll(sqlCteRe)) ctes.add(m[1]);
  const knexCteRe = /\.(?:with|withRecursive|withMaterialized|withNotMaterialized)\s*\(\s*['"]([a-z_][a-z0-9_]*)['"]/gi;
  for (const m of String(text || '').matchAll(knexCteRe)) ctes.add(m[1]);
  return ctes;
}

function collectTableRefs(text) {
  const tables = [];
  const aliasTables = new Map();
  const bind = (table, alias) => {
    if (!aliasTables.has(alias)) aliasTables.set(alias, new Set());
    aliasTables.get(alias).add(table);
  };

  const fromRe = /\b(?:db|trx|knex|conn)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of text.matchAll(fromRe)) {
    const parsed = parseTableSpec(m[1]);
    if (!parsed) continue;
    tables.push({ table: parsed.table, alias: parsed.alias, line: lineNumberAt(text, m.index) });
    bind(parsed.table, parsed.alias);
  }

  const joinRe = /\.(?:join|leftJoin|rightJoin|innerJoin|fullOuterJoin|from)\s*\(\s*['"]([^'"]+)['"]/g;
  for (const m of text.matchAll(joinRe)) {
    const parsed = parseTableSpec(m[1]);
    if (!parsed) continue;
    tables.push({ table: parsed.table, alias: parsed.alias, line: lineNumberAt(text, m.index) });
    bind(parsed.table, parsed.alias);
  }

  return { tables, aliasTables };
}

function collectAliasColumnRefs(text) {
  const refs = [];
  const callRe = /\.(?:select|where|andWhere|orWhere|whereNot|whereIn|whereNotIn|whereNull|whereNotNull|orderBy|groupBy|join|leftJoin|innerJoin)\s*\(([^()]*)\)/g;
  for (const m of text.matchAll(callRe)) {
    const baseIdx = m.index;
    const argsText = m[1];
    const strRe = /['"]([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_*]*)(?:\s+as\s+[a-z_][a-z0-9_]*)?['"]/gi;
    for (const sm of argsText.matchAll(strRe)) {
      const [alias, col] = sm[1].split('.');
      if (!alias || !col || col === '*') continue;
      refs.push({ alias, col, line: lineNumberAt(text, baseIdx + sm.index) });
    }
  }
  return refs;
}

function checkSqlIdentifiersInSource(file, text, schemaMap) {
  const ctes = extractCteNames(text);
  const { tables, aliasTables } = collectTableRefs(text);
  const findings = [];

  for (const t of tables) {
    if (ctes.has(t.table)) continue;
    if (!schemaMap.has(t.table)) {
      findings.push({ file, line: t.line, kind: 'unknown-table', message: `unknown table '${t.table}'` });
    }
  }

  for (const r of collectAliasColumnRefs(text)) {
    const bound = aliasTables.get(r.alias);
    if (!bound || bound.size === 0) continue;
    const knownTables = [...bound].filter((tbl) => schemaMap.has(tbl));
    if (knownTables.length === 0) continue;
    const existsInAny = knownTables.some((tbl) => schemaMap.get(tbl).has(r.col));
    if (!existsInAny) {
      findings.push({
        file,
        line: r.line,
        kind: 'unknown-column',
        message: `unknown column '${r.alias}.${r.col}' (bound table(s): ${knownTables.join(', ')})`,
      });
    }
  }

  return findings;
}

async function loadSchemaFromPostgres(connectionString) {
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
    const migFiles = fs.existsSync(MIGRATIONS_DIR)
      ? fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.js')).length
      : 0;
    const migRes = await client.query('SELECT count(*)::int AS n FROM knex_migrations');
    const applied = (migRes.rows[0] && migRes.rows[0].n) || 0;
    if (!process.env.SQL_IDENTIFIER_CHECK_STRICT && migFiles > 0 && applied < migFiles) {
      return { schema: null, reason: `local DB has ${applied}/${migFiles} migrations applied` };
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
    return 0;
  }

  if (changed.length === 0) {
    console.error('[sql-identifiers] OK: no changed non-test server files.');
    return 0;
  }

  const pgUrl = process.env.DATABASE_URL || DEFAULT_PG_URL;
  const { schema, reason } = await loadSchemaFromPostgres(pgUrl);
  if (!schema || schema.size === 0) {
    console.error(`[sql-identifiers] note: Postgres schema skipped (${reason || 'empty schema'}) — carrying on.`);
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
    return 0;
  }

  console.error(`[sql-identifiers] BLOCKED: ${findings.length} unknown table/column reference(s):`);
  for (const f of findings) console.error(`[sql-identifiers]   ${f.file}:${f.line}  ${f.message}`);
  console.error('[sql-identifiers] Fix the table/column name or bypass with SKIP_SQL_IDENTIFIER_CHECK=1.');
  return 1;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`[sql-identifiers] note: unexpected error (${e.message}) — carrying on.`);
    process.exit(0);
  });
}

module.exports = {
  TARGET_FILE_RE,
  parseTableSpec,
  extractCteNames,
  collectTableRefs,
  collectAliasColumnRefs,
  checkSqlIdentifiersInSource,
};
