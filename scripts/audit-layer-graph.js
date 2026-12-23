#!/usr/bin/env node
'use strict';
// Read-only list of imports that point the wrong way, and load-time import cycles, at HEAD. Usage: npm run audit:layers [-- --json]
const { LAYER_RULES, makeGit, listTree, readAliases, analyzeBlobs, layerInversions, resolveSpec } = require('./lib/code-health-fences');
/** Tarjan's strongly connected components; returns groups of files that load each other. */
function findCycles(graph) {
  const index = new Map(); const low = new Map(); const stack = []; const onStack = new Set(); const cycles = [];
  const visit = (file) => {
    index.set(file, index.size); low.set(file, index.get(file)); stack.push(file); onStack.add(file);
    for (const next of graph.get(file) || []) {
      if (!index.has(next)) { visit(next); low.set(file, Math.min(low.get(file), low.get(next))); }
      else if (onStack.has(next)) low.set(file, Math.min(low.get(file), index.get(next)));
    }
    if (low.get(file) !== index.get(file)) return;
    const group = stack.splice(stack.indexOf(file));
    group.forEach((f) => onStack.delete(f));
    if (group.length > 1) cycles.push(group.sort());
  };
  for (const file of graph.keys()) if (!index.has(file)) visit(file);
  return cycles.sort((a, b) => b.length - a.length);
}
function auditLayers(cwd) {
  const git = makeGit(cwd);
  const tree = listTree(git, 'HEAD');
  const blobs = analyzeBlobs(git, cwd, [...tree]);
  const aliases = readAliases(git, 'HEAD');
  const inversions = [...tree].flatMap(([file, sha]) => layerInversions(file, blobs[sha].imports, aliases));
  const graph = new Map([...tree].map(([file, sha]) => [file, blobs[sha].imports.filter((i) => i.kind === 'load-time').flatMap((i) => {
    const target = resolveSpec(file, i.spec, aliases);
    const hit = target && ['', '.js', '.jsx', '.cjs', '.mjs', '.ts', '.tsx', '/index.js', '/index.jsx', '/index.ts'].map((s) => target + s).find((f) => tree.has(f));
    return hit ? [hit] : [];
  })]));
  const count = (rule, kind) => inversions.filter((v) => v.rule === rule && v.kind === kind).length;
  const rules = Object.fromEntries(LAYER_RULES.map(({ id }) => [id, { loadTime: count(id, 'load-time'), lazy: count(id, 'lazy') }]));
  return { files: tree.size, rules, inversions, cycles: findCycles(graph) };
}
function main(argv) {
  const report = auditLayers(process.cwd());
  if (argv.includes('--json')) { console.log(JSON.stringify(report, null, 2)); return; }
  console.log(`${report.files} files\n${'rule'.padEnd(26)}load-time  lazy`);
  Object.entries(report.rules).forEach(([rule, n]) => console.log(`${rule.padEnd(26)}${String(n.loadTime).padStart(9)}  ${String(n.lazy).padStart(4)}`));
  console.log(`\nLoad-time import cycles: ${report.cycles.length}`);
  report.cycles.slice(0, 25).forEach((c) => console.log(`  ${c.length} files: ${c.slice(0, 6).join(', ')}${c.length > 6 ? ', ...' : ''}`));
}
if (require.main === module) main(process.argv.slice(2));
module.exports = { auditLayers, findCycles };
