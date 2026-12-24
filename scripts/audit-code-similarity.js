#!/usr/bin/env node
'use strict';
// Read-only list of copied functions at HEAD. Usage: npm run audit:duplicates [-- --json] [-- --all (same-file copies too)]
const { makeGit, listTree, analyzeBlobs, groupByHash, fileCount, inside } = require('./lib/code-health-fences');
function findDuplicates(cwd, { all = false } = {}) {
  const git = makeGit(cwd);
  const tree = listTree(git, 'HEAD');
  const candidates = [...groupByHash(tree, analyzeBlobs(git, cwd, [...tree]))].filter(([key, members]) => {
    if (members.length < 2 || (!all && fileCount(members) < 2)) return false;
    return key[0] === 'E' || new Set(members.map((m) => m.fn.exactHash)).size > 1;
  }).map(([key, members]) => ({
    kind: key[0] === 'E' ? 'Identical' : 'Same shape', name: members[0].fn.name, lines: members[0].fn.lines, files: fileCount(members),
    repeatedLines: members.slice(1).reduce((sum, m) => sum + m.fn.lines, 0), members: members.map((m) => ({ file: m.file, startLine: m.fn.startLine, lines: m.fn.lines, name: m.fn.name })),
  }));
  // A copied function also copies the functions inside it: list only the outer one.
  const covered = { Identical: new Map(), 'Same shape': new Map() };
  return candidates.sort((a, b) => b.lines - a.lines).filter((g) => {
    const seen = covered[g.kind];
    if (g.members.every((m) => inside(m, seen.get(m.file) || []))) return false;
    g.members.forEach((m) => seen.set(m.file, [...(seen.get(m.file) || []), m]));
    return true;
  }).sort((a, b) => b.repeatedLines - a.repeatedLines);
}
function main(argv) {
  const groups = findDuplicates(process.cwd(), { all: argv.includes('--all') });
  if (argv.includes('--json')) { console.log(JSON.stringify(groups, null, 2)); return; }
  for (const kind of ['Identical', 'Same shape']) {
    const mine = groups.filter((g) => g.kind === kind);
    console.log(`${kind}: ${mine.length} groups, ${mine.reduce((sum, g) => sum + g.repeatedLines, 0)} repeated lines`);
  }
  console.log('\nTop 25 by repeated lines');
  groups.slice(0, 25).forEach((g) => console.log(`${String(g.repeatedLines).padStart(6)}  ${g.kind.padEnd(10)}  ${g.members.length}x  ${g.name}  ${g.members.slice(0, 3).map((m) => `${m.file}:${m.startLine}`).join(', ')}`));
}
if (require.main === module) main(process.argv.slice(2));
module.exports = { findDuplicates };
