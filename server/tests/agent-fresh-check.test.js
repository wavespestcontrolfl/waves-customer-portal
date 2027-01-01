const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.resolve(__dirname, '../../scripts/agent-fresh-check.js');
const { check, pushDir, TICK_MS } = require(SCRIPT);

let root;
let remote;
let work;
// Git hooks export GIT_DIR and friends; a test repo must not inherit them.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, env, encoding: 'utf8' });

function commit(cwd, file, text) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-q', '--no-verify', '-m', file);
}

const hook = (mode, input) => spawnSync('node', [SCRIPT, mode], { cwd: work, env, encoding: 'utf8', input: JSON.stringify({ cwd: work, ...input }) });
const push = (command = 'git push -u origin topic') => hook('push', { hook_event_name: 'PreToolUse', tool_input: { command } });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-check-'));
  remote = path.join(root, 'remote');
  work = path.join(root, 'work');
  fs.mkdirSync(remote);
  git(remote, 'init', '-q', '-b', 'main');
  commit(remote, 'CLAUDE.md', 'one');
  commit(remote, 'server/a.js', 'one');
  git(root, 'clone', '-q', remote, work);
  git(work, 'checkout', '-q', '-b', 'topic');
  commit(work, 'server/a.js', 'mine');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('a new session is pointed to the page and told how far behind it is', () => {
  commit(remote, 'CLAUDE.md', 'two');
  const out = JSON.parse(hook('start', { hook_event_name: 'SessionStart' }).stdout).hookSpecificOutput;
  expect(out.hookEventName).toBe('SessionStart');
  expect(out.additionalContext).toContain('docs/whats-true-now.md');
  expect(out.additionalContext).toContain('1 commits behind main');
  expect(out.additionalContext).toContain('Read them again: CLAUDE.md');
});

test('a push stops once for a rule change and once for a shared file, then goes through', () => {
  expect(push().status).toBe(0);
  commit(remote, 'CLAUDE.md', 'two');
  commit(remote, 'server/a.js', 'theirs');
  const stopped = push();
  expect(stopped.status).toBe(2);
  expect(stopped.stderr).toContain('CLAUDE.md');
  expect(stopped.stderr).toContain('server/a.js');
  expect(push().status).toBe(0);
});

test('changes to other files, and other commands, never stop a push', () => {
  commit(remote, 'server/other.js', 'x');
  expect(push().status).toBe(0);
  commit(remote, 'CLAUDE.md', 'two');
  expect(push('git stash push').status).toBe(0);
  expect(push('npm test').status).toBe(0);
});

test('a file change the branch already merged is not reported', () => {
  check('push', work);
  commit(remote, 'server/a.js', 'theirs');
  git(work, 'fetch', '-q', 'origin');
  git(work, 'merge', '-q', '-X', 'ours', '--no-edit', 'origin/main');
  expect(push().status).toBe(0);
});

test('a file the branch starts on after main changed it still stops the push', () => {
  commit(remote, 'server/later.js', 'theirs');
  expect(push().status).toBe(0);
  commit(work, 'server/later.js', 'mine');
  const stopped = push();
  expect(stopped.status).toBe(2);
  expect(stopped.stderr).toContain('server/later.js');
  expect(push().status).toBe(0);
});

test('the check while working waits 20 minutes between looks', () => {
  const now = Date.now();
  check('start', work, now);
  commit(remote, 'CLAUDE.md', 'two');
  expect(check('tick', work, now + TICK_MS - 1)).toEqual([]);
  expect(check('tick', work, now + TICK_MS).join()).toContain('CLAUDE.md');
  expect(check('tick', work, now + 2 * TICK_MS)).toEqual([]);
});

test('a new ruling is told once, and only when it touches the work', () => {
  const note = (name, text = 'x') => commit(remote, `docs/design/decisions/2026-12-28-${name}.md`, text);
  git(work, 'checkout', '-q', '-b', 'claude/truck-start-parked');
  note('time-on-site-starts-when-parked'); // two words of the branch name
  note('glue-boards-parked-in-the-office'); // one word is chance
  note('no-red-icons', 'It lives in `a.js` now.'); // names a file the branch changes
  const now = Date.now();
  const said = check('tick', work, now).join('\n');
  expect(said).toContain('time-on-site-starts-when-parked');
  expect(said).toContain('no-red-icons');
  expect(said).not.toContain('glue-boards');
  expect(check('tick', work, now + TICK_MS)).toEqual([]);
  expect(push().status).toBe(0);
  note('no-red-icons', 'Changed: `a.js` keeps them.'); // a new version is a new ruling
  expect(check('tick', work, now + 2 * TICK_MS).join()).toContain('no-red-icons');
  commit(work, 'shared/mix-rules.cjs', 'mine');
  note('one-tank', 'See `shared/mix-rules.cjs`.');
  expect(push().stderr).toContain('one-tank');
});

test('a dead network is said once and lets work go on; a folder without git is quiet', () => {
  const now = Date.now();
  fs.renameSync(remote, `${remote}-gone`);
  expect(push().status).toBe(0);
  expect(check('start', work, now)[0]).toContain('could not be reached');
  expect(check('tick', work, now + TICK_MS)).toEqual([]);
  fs.renameSync(`${remote}-gone`, remote);
  expect(check('tick', work, now + 2 * TICK_MS)).toEqual([]);
  fs.renameSync(remote, `${remote}-gone`);
  expect(check('tick', work, now + 3 * TICK_MS)[0]).toContain('could not be reached');
  const outside = hook('start', { hook_event_name: 'SessionStart', cwd: root });
  expect([outside.status, outside.stdout]).toEqual([0, '']);
});

test('a push is checked in the folder it runs in', () => {
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  expect(pushDir(`cd ${other} && FOO=1 git push`, work)).toBe(other);
  expect(pushDir('git -C ../other push origin x', work)).toBe(other);
  const spaced = path.join(root, 'work tree');
  fs.mkdirSync(spaced);
  expect(pushDir(`git -C "${spaced}" push`, work)).toBe(spaced);
  expect(pushDir(`git -C '../work tree' -c user.name="A B" push`, work)).toBe(spaced);
  expect(pushDir(`cd "${spaced}" && NOTE="a b" git push`, work)).toBe(spaced);
  expect(pushDir(`cd "${other}" && git -C . push`, work)).toBe(other);
  expect(pushDir(`cd ${root} && cd other && git push`, work)).toBe(other);
  expect(pushDir(`git -C ${root} -C other push`, work)).toBe(other);
  expect(pushDir('cd ~ && git push', work)).toBe(os.homedir());
  expect(pushDir('git add a && git push', work)).toBe(work);
  expect(pushDir('git log --grep push', work)).toBeNull();
});

describe('a cloud machine set up by older files', () => {
  const PORTAL = path.resolve(__dirname, '../..');
  const now = (file) => git(PORTAL, 'hash-object', file).trim();
  const start = (setup, more = {}) => {
    fs.mkdirSync(path.join(root, '.claude'));
    if (setup) fs.writeFileSync(path.join(root, '.claude/cloud-setup-version'), setup);
    return spawnSync('node', [SCRIPT, 'start'], { cwd: work, env: { ...env, HOME: root, WAVES_PORTAL_HOOK: '', ...more }, encoding: 'utf8', input: JSON.stringify({ cwd: work, hook_event_name: 'SessionStart' }) }).stdout;
  };

  test('is told to run the new script', () => {
    expect(start('0000 scripts/cloud-setup.sh\n')).toContain('set up by an older scripts/cloud-setup.sh. Before other work, run: cd');
  });

  test('is told nothing when the files are the same, or when the script never ran', () => {
    expect(start(`${now('scripts/cloud-setup.sh')} scripts/cloud-setup.sh\n`)).not.toContain('set up by an older');
    fs.rmSync(path.join(root, '.claude'), { recursive: true });
    expect(start(null)).toContain('docs/whats-true-now.md');
  });

  test('hears about old copied hooks only where the copies run', () => {
    const setup = '0000 .claude/settings.json\n';
    expect(start(setup)).not.toContain('set up by an older');
    fs.rmSync(path.join(root, '.claude'), { recursive: true });
    expect(start(setup, { WAVES_PORTAL_HOOK: '1' })).toContain('set up by an older .claude/settings.json');
  });
});

describe('the reminder to save a note', () => {
  const tool = (more = {}) => spawnSync('node', [SCRIPT, 'tick'], { cwd: work, env: { ...env, TMPDIR: root }, encoding: 'utf8',
    input: JSON.stringify({ cwd: work, hook_event_name: 'PostToolUse', session_id: 'one', tool_name: 'Bash', tool_input: { command: 'ls' }, ...more }) });
  const hourLater = () => { const then = new Date(Date.now() - 3600 * 1000); fs.utimesSync(path.join(root, 'agent-note-one'), then, then); };

  test('comes once when a chat with work has saved none for a while, and stops nothing', () => {
    expect(tool().stdout).not.toContain('save_note');
    hourLater();
    const told = tool();
    expect(told.status).toBe(0);
    expect(JSON.parse(told.stdout).hookSpecificOutput.additionalContext).toContain('save_note');
    expect(JSON.parse(told.stdout).decision).toBeUndefined();
    expect(tool().stdout).toBe('');
  });

  test.each([
    ['a shell call', { tool_input: { command: "ask '{\"name\":\"save_note\"}'" } }],
    ['a portal tool', { tool_name: 'mcp__waves-admin__save_note', tool_input: {} }],
  ])('starts again when a note is saved by %s', (_, saving) => {
    tool();
    hourLater();
    expect(tool(saving).stdout).toBe('');
    expect(tool().stdout).toBe('');
  });

  test('never comes without work, or to a helper agent', () => {
    tool();
    hourLater();
    expect(tool({ agent_id: 'helper' }).stdout).toBe('');
    git(work, 'reset', '-q', '--hard', 'origin/main');
    expect(tool().stdout).toBe('');
  });
});
