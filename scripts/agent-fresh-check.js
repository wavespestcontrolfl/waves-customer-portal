#!/usr/bin/env node
/**
 * Keeps an agent on current rules and code while main moves. `.claude/settings.json` runs it as hooks:
 *
 *   start  at session start: fetch main, point to what is true now, say what changed since this branch left main
 *   tick   while working: fetch at most every 20 minutes, speak only when a change matters
 *   push   before `git push`: stop the push once when a change matters and the agent was not told yet
 *
 * A change matters when main changed a rule file, or a file this branch also changes and does not have yet, or got a decision note
 * on this branch's work. Up to 100 notes land in a day, so a note counts only when it names a file the branch changes, or its title
 * shares two words with the branch name and those files.
 * Each change is told once per worktree, so the push goes through the second time.
 * `start` also says when a cloud machine was set up by an older scripts/cloud-setup.sh: Claude reuses a machine for about two days.
 * `tick` also reminds a chat with unmerged work that has saved no note for a while (save_note). It only tells; it stops nothing.
 * It never fails a session. When main cannot be reached it says so once, because the rules here may then be old.
 *
 * Codex and people run it by hand before a push: `node scripts/agent-fresh-check.js push`
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAIN = 'refs/remotes/origin/main';
const TICK_MS = 20 * 60 * 1000;
const FETCH_MS = 5000;
const NOTE_MS = 45 * 60 * 1000;
const SHOWN = 12;
const NOTES = 'docs/design/decisions';
const UNREACHED = 'Main could not be reached, so the rules and rulings here may be old. Say so before you rely on them.';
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
const ARG = '(?:"[^"]*"|\'[^\']*\'|[^\\s;&|()"\'])+';
const PUSH_RX = new RegExp(`(?:^|[\\n;&|(])\\s*(?:\\w+=(?:${ARG})?\\s+)*git((?:\\s+-[cC]\\s+${ARG}|\\s+--${ARG})*)\\s+push(?=\\s|$|[;&|)])`);
const C_FLAG_RX = new RegExp(`\\s-C\\s+(${ARG})`, 'g');
const CD_RX = new RegExp(`(?:^|[\\n;&|(])\\s*cd\\s+(${ARG})`, 'g');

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

const NOTHING_TOLD = { files: {}, checkedAt: 0 };

function readState(file) {
  try {
    return { ...NOTHING_TOLD, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return NOTHING_TOLD;
  }
}

const versions = (cwd, main, files) => Object.fromEntries(files.map((name) => [name, git(cwd, ['rev-parse', '--verify', '--quiet', `${main}:${name}`]) || 'deleted']));

/** The version on main of each file that both main and this branch changed, when the branch does not have main's change yet. */
function sharedFiles(cwd, main) {
  const base = git(cwd, ['merge-base', 'HEAD', main]);
  if (!base) return {};
  const mine = new Set([...names(cwd, base, 'HEAD'), ...names(cwd, 'HEAD')]);
  const both = names(cwd, base, main).filter((name) => mine.has(name) && !RULES_RX.test(name) && !SHARED_LISTS.has(name));
  return versions(cwd, main, both);
}

/** The telling words of a name: "client/src/BuyLists.jsx" gives "client" and "list". Short words say nothing. */
function wordsOf(name) {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/)
    .map((word) => word.replace(/ies$/, 'y').replace(/s$/, '')).filter((word) => word.length > 3);
}

/** The version of each decision note main has and this branch does not, on the files or the subject the branch works on. */
function notesOnThisWork(cwd, main) {
  const base = git(cwd, ['merge-base', 'HEAD', main]);
  const notes = base ? names(cwd, base, main).filter((name) => name.startsWith(`${NOTES}/2`)) : [];
  if (!notes.length) return {};
  const mine = [...names(cwd, base, 'HEAD'), ...names(cwd, 'HEAD')].filter((name) => !/^docs\/|\.md$/.test(name)).map((name) => path.basename(name));
  const branch = (git(cwd, ['branch', '--show-current']) || '').replace(/^[^/]*\//, '');
  const work = new Set([branch, ...mine].flatMap(wordsOf));
  const naming = mine.filter((name) => !name.startsWith('index.')).flatMap((name) => ['-e', name]);
  const named = new Set(naming.length ? lines(git(cwd, ['grep', '-lF', ...naming, main, '--', NOTES])).map((hit) => hit.slice(main.length + 1)) : []);
  return versions(cwd, main, notes.filter((note) => named.has(note) || new Set(wordsOf(path.basename(note, '.md')).filter((word) => work.has(word))).size > 1));
}

function listed(found) {
  const more = found.length > SHOWN ? ` and ${found.length - SHOWN} more` : '';
  return found.slice(0, SHOWN).join(', ') + more;
}

function report({ rules, files, notes }) {
  const out = [];
  if (rules.length) out.push(`Rules changed on main. Read them again: ${listed(rules)}`);
  if (files.length) out.push(`Main also changed files this branch changes: ${listed(files)}`);
  if (notes.length) out.push(`New rulings on main that touch this work. Read them: ${listed(notes)}`);
  if (out.length) out.push('See what changed: git diff HEAD...origin/main -- <file>');
  return out;
}

function startText(cwd, main, found) {
  const behind = Number(git(cwd, ['rev-list', '--count', `HEAD..${main}`]) || 0);
  const out = ['Read docs/whats-true-now.md whole before you plan, build or ask Adam. Its last table names the current doc for each area. Then, before you ask Adam something or start building, run `node scripts/ask-first.js <topic or file>`: it finds the rulings, merges and open PRs on it.'];
  if (behind) out.push(`This checkout is ${behind} commits behind main (${main.slice(0, 10)}). Start new work from main, not from here.`);
  return out.concat(report(found));
}

/** Where the push runs: every `cd` before it, then every `git -C`, each one from where the last one ended. */
function pushDir(command, cwd) {
  const match = PUSH_RX.exec(command);
  if (!match) return null;
  const steps = [...command.slice(0, match.index + 1).matchAll(CD_RX), ...match[1].matchAll(C_FLAG_RX)];
  return steps.reduce((dir, [, step]) => {
    const next = path.resolve(dir, step.replace(/["']/g, '').replace(/^~(?=\/|$)/, os.homedir()));
    return fs.existsSync(next) ? next : dir;
  }, cwd);
}

function check(mode, cwd, now = Date.now()) {
  const file = stateFile(cwd);
  if (!file) return [];
  const state = readState(file);
  if (mode === 'tick' && now - state.checkedAt < TICK_MS) return [];
  const save = (next) => fs.writeFileSync(file, JSON.stringify({ ...next, checkedAt: now }));
  save(state); // first, so two tools ending together do not both fetch
  // A new session has read this checkout's rules, so it starts from where the checkout left main.
  const told = mode === 'start' ? NOTHING_TOLD : state;
  // Said once, until main is reached again. A push goes on: with no network it fails by itself.
  const lost = !fetchMain(cwd) && mode !== 'push';
  const warn = lost && !told.lost ? [UNREACHED] : [];
  const main = git(cwd, ['rev-parse', '--verify', '--quiet', MAIN]);
  if (!main) {
    save({ ...state, lost });
    return warn;
  }
  const seen = told.seen || git(cwd, ['merge-base', 'HEAD', main]) || main;
  // Files are compared by their version on main, not by when main moved: the branch may start on one later.
  const shared = sharedFiles(cwd, main);
  const notes = notesOnThisWork(cwd, main);
  const untold = (now) => Object.keys(now).filter((name) => now[name] !== told.files[name]);
  const found = {
    rules: names(cwd, seen, main).filter((name) => RULES_RX.test(name)),
    files: untold(shared),
    notes: untold(notes),
  };
  save({ seen: main, files: { ...told.files, ...shared, ...notes }, lost });
  return warn.concat(mode === 'start' ? startText(cwd, main, found) : report(found));
}

/** What to run when this machine was set up by older files than this checkout has. Only scripts/cloud-setup.sh leaves the list it reads. */
function oldSetup(home = os.homedir()) {
  const portal = path.resolve(__dirname, '..');
  const list = path.join(home, '.claude/cloud-setup-version');
  if (!fs.existsSync(list)) return [];
  const old = lines(fs.readFileSync(list, 'utf8')).map((line) => line.split(' ')).filter(([version, name]) => (
    // The copied hooks run only in a chat with several repositories (portal-hook.sh).
    (name !== '.claude/settings.json' || process.env.WAVES_PORTAL_HOOK) && git(portal, ['hash-object', name]) !== version));
  return old.length ? [`This cloud machine was set up by an older ${old.map(([, name]) => name).join(' and ')}. Before other work, run: cd "${path.dirname(portal)}" && bash "${path.basename(portal)}/scripts/cloud-setup.sh"`] : [];
}

/** A reminder when this chat has work that is not on main and saved no note in NOTE_MS. Its first tool starts the clock. */
function noteReminder({ session_id: session, tool_name: tool, tool_input: given }, cwd) {
  const file = path.join(os.tmpdir(), `agent-note-${String(session).replace(/[^\w-]/g, '')}`);
  const saving = /\bsave_note\b|__save_note$/.test(`${given?.command || ''} ${tool}`);
  const last = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  if (!saving && Date.now() - last < NOTE_MS) return [];
  fs.writeFileSync(file, '');
  if (saving || !last || !names(cwd, `${MAIN}...HEAD`).concat(names(cwd, 'HEAD')).length) return [];
  return ['This chat has work and has saved no note for a while. If the work is not finished, save where it stands with save_note (docs/claude-portal-access.md), so a chat on either account can carry it on. Then go on.'];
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
  const more = { start: () => oldSetup(), tick: () => noteReminder(input, cwd) }[mode];
  const text = check(mode, cwd).concat(more ? more() : []).join('\n');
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
