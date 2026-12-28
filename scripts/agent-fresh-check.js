#!/usr/bin/env node
/**
 * Keeps an agent on current rules and code while main moves. `.claude/settings.json` runs it as hooks:
 *
 *   start  at session start: fetch main, point to what is true now, say what changed since this branch left main
 *   tick   while working: fetch at most every 20 minutes, speak only when a change matters
 *   push   before `git push`: stop the push once when a change matters and the agent was not told yet
 *
 * A change matters when main changed a rule file, or a file this branch also changes and does not have yet.
 * Each change is told once per worktree, so the push goes through the second time.
 * It never fails a session: with no network, no git or any error it says nothing and exits 0.
 *
 * Codex and people run it by hand before a push: `node scripts/agent-fresh-check.js push`
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAIN = 'refs/remotes/origin/main';
const TICK_MS = 20 * 60 * 1000;
const FETCH_MS = 5000;
const SHOWN = 12;
const RULES_RX = /^(CLAUDE\.md|AGENTS\.md|docs\/(whats-true-now|merge-lock|sweep-notes)\.md|\.claude\/(skills|commands)\/.+)$/;
// Long lists nearly every PR adds a line to. Git joins those edits by itself, so they are no reason to stop.
const SHARED_LISTS = new Set([
  'docs/gate-index.md',
  'docs/gates-and-env.md',
  'docs/intelligence-bar-capabilities.json',
  'docs/public-route-contracts.md',
  'docs/technician-reachable-routes.md',
  'server/config/feature-gates.js',
]);
const PUSH_RX = /(?:^|[\n;&|(])\s*(?:\w+=\S*\s+)*git((?:\s+-[cC]\s+\S+|\s+--\S+)*)\s+push(?=\s|$|[;&|)])/;

function git(cwd, args, timeout = 3000) {
  const run = spawnSync('git', args, {
    cwd, timeout, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return run.status === 0 ? run.stdout.trim() : null;
}

const lines = (text) => (text ? text.split('\n').filter(Boolean) : []);
const names = (cwd, ...range) => lines(git(cwd, ['diff', '--name-only', '--no-renames', ...range]));

function fetchMain(cwd) {
  return git(cwd, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/main:${MAIN}`], FETCH_MS) !== null;
}

function stateFile(cwd) {
  const dir = git(cwd, ['rev-parse', '--absolute-git-dir']);
  return dir && path.join(dir, 'agent-fresh-check.json');
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** What main changed after `seen` that this branch must know about. */
function changesSince(cwd, seen, main) {
  if (!seen || seen === main) return { rules: [], files: [] };
  const fresh = names(cwd, seen, main);
  const base = git(cwd, ['merge-base', 'HEAD', main]);
  const missing = new Set(base ? names(cwd, base, main) : []);
  const mine = new Set(base ? [...names(cwd, base, 'HEAD'), ...names(cwd, 'HEAD')] : []);
  const rules = fresh.filter((name) => RULES_RX.test(name));
  const files = fresh.filter((name) => mine.has(name) && missing.has(name) && !RULES_RX.test(name) && !SHARED_LISTS.has(name));
  return { rules, files };
}

function listed(found) {
  const more = found.length > SHOWN ? ` and ${found.length - SHOWN} more` : '';
  return found.slice(0, SHOWN).join(', ') + more;
}

function report({ rules, files }, seen, main) {
  const out = [];
  if (rules.length) out.push(`Rules changed on main. Read them again: ${listed(rules)}`);
  if (files.length) out.push(`Main also changed files this branch changes: ${listed(files)}`);
  if (out.length) out.push(`See what changed: git diff ${seen.slice(0, 10)} ${main.slice(0, 10)} -- <file>`);
  return out;
}

function startText(cwd, main, found, seen) {
  const behind = Number(git(cwd, ['rev-list', '--count', `HEAD..${main}`]) || 0);
  const out = ['Read docs/whats-true-now.md whole before you plan, build or ask Adam. Its last table names the current doc for each area.'];
  if (behind) out.push(`This checkout is ${behind} commits behind main (${main.slice(0, 10)}). Start new work from main, not from here.`);
  return out.concat(report(found, seen, main));
}

/** Where the push runs: `git -C dir push`, or the last `cd dir` before it. */
function pushDir(command, cwd) {
  const match = PUSH_RX.exec(command);
  if (!match) return null;
  const flag = /-C\s+(\S+)/.exec(match[1]);
  const moved = [...command.slice(0, match.index + 1).matchAll(/(?:^|[\n;&|(])\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g)].pop();
  const target = (flag || moved || [])[1];
  const dir = target ? path.resolve(cwd, target.replace(/^["']|["']$/g, '')) : cwd;
  return fs.existsSync(dir) ? dir : cwd;
}

function check(mode, cwd, now = Date.now()) {
  const file = stateFile(cwd);
  if (!file) return [];
  const state = readState(file);
  if (mode === 'tick' && now - (state.checkedAt || 0) < TICK_MS) return [];
  const save = (seen) => fs.writeFileSync(file, JSON.stringify({ seen, checkedAt: now }));
  save(state.seen); // first, so two tools ending together do not both fetch
  fetchMain(cwd);
  const main = git(cwd, ['rev-parse', '--verify', '--quiet', MAIN]);
  if (!main) return [];
  // A new session has read this checkout's rules, so it starts from where the checkout left main.
  const told = mode === 'start' ? null : state.seen;
  const seen = told || git(cwd, ['merge-base', 'HEAD', main]) || main;
  const found = changesSince(cwd, seen, main);
  save(main);
  return mode === 'start' ? startText(cwd, main, found, seen) : report(found, seen, main);
}

function hookInput() {
  if (process.stdin.isTTY) return {};
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
}

function say(event, text) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
}

function main(mode) {
  const input = hookInput();
  const byHand = !input.hook_event_name;
  let cwd = input.cwd || process.cwd();
  // A subagent's note would reach only the subagent, and the main agent would never hear it.
  if (mode === 'tick' && input.agent_id) return 0;
  if (mode === 'push' && !byHand) cwd = pushDir(String(input.tool_input?.command || ''), cwd);
  if (!cwd) return 0;
  const text = check(mode, cwd).join('\n');
  if (!text) return 0;
  if (mode === 'push') {
    process.stderr.write(`${text}\nPush stopped once. Read those changes, merge main if they touch your work, then push again.\n`);
    return byHand ? 1 : 2;
  }
  if (byHand) process.stdout.write(`${text}\n`);
  else say(input.hook_event_name, text);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv[2]);
  } catch {
    process.exitCode = 0;
  }
}

module.exports = { check, pushDir, TICK_MS };
