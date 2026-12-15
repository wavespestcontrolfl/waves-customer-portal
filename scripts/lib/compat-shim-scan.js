#!/usr/bin/env node
'use strict';
/**
 * Scanner for internal compatibility shims (Codex lessons Nov 30 Draft #4):
 *   (a) `typeof <x>.<y> === 'function'` where <x> is bound via relative require/import
 *   (b) `module.exports = { ...require('./...') }` and `export { ... } from './...'`
 *   (c) `typeof <param> === 'boolean'` in a function whose parameter list also
 *       contains an object destructure (`{ ... }`)
 *
 * Usage:
 *   node scripts/lib/compat-shim-scan.js --write-baseline
 */
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const BASELINE_PATH = path.join(REPO_ROOT, 'scripts', 'compat-shim-baseline.json');
const SOURCE_EXT = /\.(?:js|jsx|cjs|mjs)$/;
const ESTABLISHED_BARRELS = new Set([
  'client/src/components/ui/index.js',
  'client/src/components/brand/index.js',
]);

function isExcludedSource(rel) {
  return (
    !SOURCE_EXT.test(rel)
    || /\.(?:test|spec)\.(?:js|jsx|cjs|mjs)$/.test(rel)
    || rel.includes('/tests/')
    || rel.includes('/__tests__/')
    || rel.includes('/fixtures/')
  );
}

function walkSources(dir, repoRoot, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkSources(full, repoRoot, out);
    else {
      const rel = path.relative(repoRoot, full).split(path.sep).join('/');
      if (!isExcludedSource(rel)) out.push({ abs: full, rel });
    }
  }
  return out;
}

function collectRelativeModuleBindings(text) {
  const bindings = new Set();
  const reqRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]\.\.?\/[^'"]+['"]\s*\)/g;
  for (const m of text.matchAll(reqRe)) bindings.add(m[1]);
  const impDefRe = /\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+['"]\.\.?\/[^'"]+['"]/g;
  for (const m of text.matchAll(impDefRe)) bindings.add(m[1]);
  const impNsRe = /\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]\.\.?\/[^'"]+['"]/g;
  for (const m of text.matchAll(impNsRe)) bindings.add(m[1]);
  return bindings;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function scanRelativeFnGuards(text, bindings) {
  const hits = [];
  if (bindings.size === 0) return hits;
  const re = /\btypeof\s+([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*[!=]==?\s*['"]function['"]/g;
  for (const m of text.matchAll(re)) {
    if (!bindings.has(m[1])) continue;
    hits.push({ kind: 'rel-fn-guard', line: lineNumberAt(text, m.index), detail: m[0] });
  }
  return hits;
}

function scanBarrelReexports(text) {
  const hits = [];
  const cjsRe = /\bmodule\.exports\s*=\s*\{[^}]*\.\.\.\s*require\(\s*['"]\.\.?\/[^'"]+['"]\s*\)/g;
  for (const m of text.matchAll(cjsRe)) {
    hits.push({ kind: 'barrel-reexport', line: lineNumberAt(text, m.index), detail: m[0].replace(/\s+/g, ' ').slice(0, 80) });
  }
  const esmRe = /\bexport\s*(?:\*|\{[^}]+\})\s*from\s*['"]\.\.?\/[^'"]+['"]/g;
  for (const m of text.matchAll(esmRe)) {
    hits.push({ kind: 'barrel-reexport', line: lineNumberAt(text, m.index), detail: m[0].replace(/\s+/g, ' ').slice(0, 80) });
  }
  return hits;
}

function extractTopLevelParams(paramList) {
  const params = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < paramList.length; i += 1) {
    const ch = paramList[i];
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if ((ch === '}' || ch === ']' || ch === ')') && depth > 0) depth -= 1;
    if (ch === ',' && depth === 0) {
      params.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) params.push(cur.trim());
  return params;
}

function plainParamNames(paramList) {
  const parts = extractTopLevelParams(paramList);
  if (!parts.some((p) => p.startsWith('{'))) return [];
  const names = [];
  for (const p of parts) {
    if (p.startsWith('{') || p.startsWith('[')) continue;
    const cleaned = p.replace(/^\.\.\./, '').split('=')[0].trim();
    if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) names.push(cleaned);
  }
  return names;
}

function findMatchingBrace(text, openBraceIdx) {
  let depth = 0;
  for (let i = openBraceIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function scanBoolObjectShims(text) {
  const hits = [];
  const seenLines = new Set();
  const sigRe = /(?:function(?:\s+[A-Za-z_$][\w$]*)?\s*\(([^()]*\{[^)]*)\)\s*\{|\(([^()]*\{[^)]*)\)\s*=>\s*\{)/g;
  for (const m of text.matchAll(sigRe)) {
    const paramStr = m[1] !== undefined ? m[1] : m[2];
    const names = plainParamNames(paramStr);
    if (names.length === 0) continue;
    const bodyStart = m.index + m[0].length - 1;
    const bodyEnd = findMatchingBrace(text, bodyStart);
    if (bodyEnd < 0) continue;
    const body = text.slice(bodyStart, bodyEnd + 1);
    const nameSet = new Set(names);
    const boolRe = /\btypeof\s+([A-Za-z_$][\w$]*)\s*[!=]==?\s*['"]boolean['"]/g;
    for (const bm of body.matchAll(boolRe)) {
      if (!nameSet.has(bm[1])) continue;
      const line = lineNumberAt(text, bodyStart + bm.index);
      if (seenLines.has(line)) continue;
      seenLines.add(line);
      hits.push({ kind: 'bool-obj-shim', line, detail: bm[0] });
    }
  }
  return hits;
}

function scanSource(text, relPath = '') {
  const bindings = collectRelativeModuleBindings(text);
  const barrels = ESTABLISHED_BARRELS.has(relPath) ? [] : scanBarrelReexports(text);
  return [
    ...scanRelativeFnGuards(text, bindings),
    ...barrels,
    ...scanBoolObjectShims(text),
  ].sort((a, b) => a.line - b.line);
}

function scanRepo(repoRoot = REPO_ROOT) {
  const files = [
    ...walkSources(path.join(repoRoot, 'server'), repoRoot),
    ...walkSources(path.join(repoRoot, 'client', 'src'), repoRoot),
  ].sort((a, b) => a.rel.localeCompare(b.rel));
  const byFile = {};
  for (const f of files) {
    const hits = scanSource(fs.readFileSync(f.abs, 'utf8'), f.rel);
    if (hits.length > 0) byFile[f.rel] = hits;
  }
  return byFile;
}

function baselineFromScan(byFile) {
  const counts = {};
  for (const [file, hits] of Object.entries(byFile).sort((a, b) => a[0].localeCompare(b[0]))) {
    counts[file] = hits.length;
  }
  return { counts };
}

function compareAgainstBaseline(byFile, baseline) {
  const allowed = (baseline && baseline.counts) || {};
  const regressions = [];
  for (const [file, hits] of Object.entries(byFile)) {
    const cap = allowed[file] || 0;
    if (hits.length > cap) {
      regressions.push({ file, count: hits.length, cap, hits });
    }
  }
  return regressions;
}

if (require.main === module && process.argv.includes('--write-baseline')) {
  const byFile = scanRepo(REPO_ROOT);
  const baseline = baselineFromScan(byFile);
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  const total = Object.values(baseline.counts).reduce((a, b) => a + b, 0);
  console.log(`Wrote ${Object.keys(baseline.counts).length} file(s), ${total} shim(s) to ${path.relative(REPO_ROOT, BASELINE_PATH)}`);
}

module.exports = {
  BASELINE_PATH,
  isExcludedSource,
  scanSource,
  scanRepo,
  baselineFromScan,
  compareAgainstBaseline,
};
