/**
 * Execute smoke test — invokes tool.execute with a schema-valid minimal
 * input and confirms the result is an awaited object, not null/undefined
 * or a Knex builder.
 *
 * Most tools catch their own errors and return { error }, so a query on a
 * column that does not exist never throws here: get_lost_analysis failed on
 * every call from 2026-04-14 to 2026-12-30 and passed. An { error } answer
 * after a query Postgres refused as wrong (class 42: no such table or column,
 * bad syntax or types) is a broken tool. A tool that tolerates a missing
 * optional column still answers without an error, so it still passes.
 *
 * Skips:
 *   - tools with no local executor (managed agents without a local fn)
 *   - tools flagged sideEffects
 *   - tools flagged sonnetBacked
 */

const { buildMinimalInput } = require('../minimal-input');
const db = require('../../models/db');

function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
    Promise.resolve(p).then(v => { clearTimeout(to); resolve(v); }, e => { clearTimeout(to); reject(e); });
  });
}

async function run(tool) {
  if (!tool.execute) {
    return { validator: 'execute-smoke', tool: tool.name, surface: tool.surface, pass: true, severity: 'info', errors: [], notes: ['no local executor — skipped'] };
  }
  if (tool.sideEffects) {
    return { validator: 'execute-smoke', tool: tool.name, surface: tool.surface, pass: true, severity: 'info', errors: [], notes: ['sideEffects flagged — skipped'] };
  }
  if (tool.sonnetBacked) {
    return { validator: 'execute-smoke', tool: tool.name, surface: tool.surface, pass: true, severity: 'info', errors: [], notes: ['sonnet-backed — skipped'] };
  }

  const input = buildMinimalInput(tool.schema);
  const errors = [];
  const wrongSql = [];
  const onQueryError = (e) => { if (/^42/.test(e?.code || '')) wrongSql.push(e.message); };
  let result;
  db.on('query-error', onQueryError);
  try {
    result = await withTimeout(tool.execute(input), 10000);
  } catch (e) {
    errors.push(`execute threw: ${e.message}`);
    // critical since 2026-07-16: minimal inputs are schema-valid and typed
    // (nil UUID etc.), so a throw is a broken tool, not a bad probe.
    return { validator: 'execute-smoke', tool: tool.name, surface: tool.surface, pass: false, severity: 'critical', errors };
  } finally {
    db.removeListener('query-error', onQueryError);
  }

  if (result === undefined || result === null) errors.push('result is null/undefined');
  else if (typeof result !== 'object') errors.push(`result is ${typeof result}, expected object`);
  else if (typeof result.then === 'function') errors.push('result is a pending Promise (likely forgot to await a Knex query)');
  else if (result.error && wrongSql.length) errors.push(`returned an error after a query Postgres refused: ${wrongSql[0]}`);

  return {
    validator: 'execute-smoke',
    tool: tool.name,
    surface: tool.surface,
    pass: errors.length === 0,
    severity: errors.length ? 'critical' : 'info',
    errors,
  };
}

module.exports = { run };
