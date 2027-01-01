const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { look, stems } = require('../../scripts/ask-first');

// Git hooks export GIT_DIR and friends; a test repo must not inherit them.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const FAR = 'The van is washed on Fridays and the shed is swept. '.repeat(10);
const FILES = {
  'docs/whats-true-now.md': '| True now | Since | Source |\n| --- | --- | --- |\n| Estimate deposits are retired. | 2026-08-10 | `server/services/estimate-deposits.js` |\n',
  'docs/design/DECISIONS.md': '# Old\n\n## 2026-05-01 — Trenching price\n\nOwner: one price per foot.\n',
  'docs/design/decisions/README.md': 'Trenching template',
  'docs/design/decisions/2026-12-27-trenching-off.md': '# 2026-12-27 — Trenching is off the list\n\nIt is no longer sold.\n',
  'docs/design/decisions/2026-12-28-trenching-back.md': '# 2026-12-28 — Trenching is sold again\n\nThis replaces the note of the day before.\n',
  'docs/trucks.md': `# Trucks\n\nOwner 2026-12-20: a ladder rack stays on. ${FAR} The hitch is red.\n\nOwner 2099-01-01: a ladder is not a hitch.\n`,
  'docs/advice.md': '# Advice\n\n## Advisors (owner 2026-12-21)\n\nNever send a kumquat outside.\n\n### Which\n\n- One papaya each.\n\n## Rest\n\n- **Fruit (owner 2026-12-22).** Ask.\n  - Peel the mango.\n- Loose lychee.\n',
  'docs/long.md': `# Long\n\n## Zucchini (owner 2026-12-20)\n\n${[1, 2, 3, 4, 5].map((n) => `- zucchini ${n}`).join('\n')}\n`,
  'server/config/feature-gates.js': 'const a = process.env.GATE_TRENCHING_CARD;\n',
  'server/services/estimate-deposits.js': '/**\n * New deposits are permanently\n * retired (owner ruling 2026-08-10).\n */\nmodule.exports = {};\n',
  'server/routes/pay.js': "const d = require('../services/estimate-deposits');\n",
  ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`server/services/walnut-${'x'.repeat(n)}.js`, `module.exports = ${n};\n`])),
  'server/services/lonely-report.js': 'module.exports = 1;\n',
  'ios/OdometerWidget.swift': '// The widget.\n',
  'server/services/live-clock.js': '/** When the truck gets there: the ETA from its GPS. */\nmodule.exports = 1;\n',
  'docs/one-home-per-fact.md': '# One home\n\n| Fact | Home | Look-up |\n| --- | --- | --- |\n| ETA of a truck | `live-clock.js` | get_truck_status |\n| Stock | `stock.js` | query_stock |\n',
  'docs/lime.md': `# Lime\n\n${[1, 2, 3, 4].map((n) => `- Owner 2026-12-0${n}: the orange crate ${n} is blue.`).join('\n')}\n\nOwner 2026-12-09: a quince is fine.\n`,
};

let root;
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, env, encoding: 'utf8' });

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-first-'));
  git('init', '-q', '-b', 'main');
  for (const [file, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  git('add', '.');
  git('commit', '-q', '--no-verify', '-m', 'all');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const PRS = [{ number: 7, title: 'Tidy payments', head: { ref: 'tidy' } }, { number: 8, title: 'Trenching card', head: { ref: 'x' } }];
async function gh([route]) {
  // Each list has a full first page of other things, and what matters on the second.
  const second = route.endsWith('&page=2');
  if (route.includes('/files')) {
    if (route.includes('/8/')) return [{ filename: 'server/services/walnut-xxxxxx.js' }];
    if (!route.includes('/7/')) return [];
    return second ? [{ filename: 'server/services/estimate-deposits.js' }] : Array(100).fill({ filename: 'other.js' });
  }
  if (route.includes('/pulls?')) return second ? PRS : Array.from({ length: 100 }, (_, at) => ({ number: 1000 + at, title: 'Other', head: { ref: 'other' } }));
  if (route.includes('/commits')) return [{ commit: { committer: { date: '2026-08-10T00:00:00Z' }, message: 'Retire deposits (#5)\n\nmore' } }];
  return { items: [{ number: 4, title: 'Trenching merge', closed_at: '2026-12-01T00:00:00Z' }] };
}
const PORTAL = {
  look_up: { look_ups: [{ tool: 'get_equipment', about: 'Trucks and tools.' }], screens: [{ endpoint: '/admin/vehicles' }] },
  explain_switch: { switches: [{ switch: 'GATE_TRENCHING_CARD', is_on: false, what_it_does: 'Shows the card.' }] },
  find_notes: { notes: [{ name: 'trench page', finished: false, next: 'Merge it', links: ['session_x'] }] },
};
const EMPTY = { gh: async () => ({ items: [], length: 0 }), portal: async () => ({}) };
const ask = (query, options) => look(root, query, { gh, portal: async (name) => PORTAL[name], repo: 'o/r', fetched: true, today: '2026-12-29', ...options });

test('words are matched by their stem, inside names too, and filler is dropped', () => {
  expect(stems('What about the estimateDeposits?')).toEqual(['estimat', 'deposit']);
});

test('a retired thing is reported from the page, the code comment and its file', async () => {
  const out = await ask('estimate deposits');
  expect(out).toContain('- Estimate deposits are retired. | 2026-08-10');
  expect(out).toMatch(/2026-08-10 {2}New deposits are permanently retired/);
  expect(out).toContain('Named by 1: server/routes/pay.js');
});

test('the newest ruling comes first, and several rulings ask for one combined reading', async () => {
  const out = await ask('trenching');
  const order = ['sold again', 'off the list', 'Trenching price'].map((title) => out.indexOf(title));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order[0]).toBeGreaterThan(0);
  expect(out).toContain('Say what they mean together');
  expect(out).not.toContain('README');
  expect(out).toContain('- GATE_TRENCHING_CARD: OFF. Shows the card.');
  expect(out).toContain('- trench page. Next: Merge it session_x');
  expect(out).toContain('#8 Trenching card');
  expect(out).not.toContain('#7');
  expect(out).toContain('2026-12-01 Trenching merge (#4)');
});

test('his words find ours, in what a file says about itself and on the page of fact homes', async () => {
  for (const asked of ['how far out is the van', 'vehicle arrival', 'minutes away truck']) {
    const out = await ask(asked);
    expect(out).toContain('- server/services/live-clock.js');
    expect(out).toContain('- ETA of a truck | `live-clock.js` | get_truck_status');
    expect(out).not.toContain('query_stock');
  }
});

test('when nothing holds every word, the rare word decides', async () => {
  const out = await ask('blue crate orange quince walrus');
  expect(out).toContain('No ruling holds all your words');
  expect((await ask('crate quince')).match(/a quince is fine/g)).toHaveLength(1);
});

test('a switch set to a mode is never called off, and Swift counts as code', async () => {
  const mode = (row) => ask('trenching card', { portal: async (name) => (name === 'explain_switch' ? { switches: [{ switch: 'GATE_TRENCHING_CARD', what_it_does: 'Card.', ...row }] } : {}) });
  expect(await mode({ is_on: null, set_to: 'live' })).toContain('GATE_TRENCHING_CARD: set to live. Card.');
  expect(await mode({ is_on: null })).toContain('GATE_TRENCHING_CARD: not shown as on or off. Card.');
  expect(await ask('odometer widget')).toContain('- ios/OdometerWidget.swift');
});

test('a search that finds nothing anywhere says that it failed', async () => {
  expect(await ask('zyzzyva', EMPTY)).toMatch(/NOTHING MATCHED ANYWHERE\. This is a failed search, not an answer[^\n]*$/);
  expect(await ask('zyzzyva')).not.toContain('NOTHING MATCHED');
});

test('a dated heading or list item covers what stands under it', async () => {
  expect(await ask('kumquat')).toContain('- 2026-12-21  Advisors (owner 2026-12-21): Never send a kumquat outside.');
  expect(await ask('papaya')).toContain('- 2026-12-21  Which: - One papaya each.');
  expect(await ask('mango')).toContain('- 2026-12-22');
  expect(await ask('lychee')).toContain('None found');
});

test('one long section takes two lines and says how much more it holds', async () => {
  const out = await ask('zucchini');
  expect(out.match(/zucchini \d/g)).toEqual(['zucchini 1', 'zucchini 2']);
  expect(out).toContain('docs/long.md (3 more lines there)');
});

test('words far apart in one long paragraph, or dated in the future, are not a ruling on the topic', async () => {
  const out = await ask('ladder hitch');
  expect(out).toContain('No ruling holds all your words');
  expect(out).not.toContain('2099');
});

test('a file shows the open PRs that change it, its merges and whether anything names it', async () => {
  const out = await ask('server/services/estimate-deposits.js');
  expect(out).toContain('#7 Tidy payments (changes server/services/estimate-deposits.js)');
  expect(out).toContain('2026-08-10 Retire deposits (#5)');
  expect(await ask('lonely-report.js')).toContain('it may not be in use');
  expect(await ask('server/services/gone.js')).toContain('server/services/gone.js is not on main');
});

test('an open PR on a matching file past the five shown still counts', async () => {
  const out = await ask('walnut');
  expect(out).toContain('FILES (5 of 6)');
  expect(out).toContain('#8 Trenching card (changes server/services/walnut-xxxxxx.js)');
});

test('a file may be written with ./ or its full path', async () => {
  const file = 'server/services/estimate-deposits.js';
  for (const asked of [`./${file}`, path.join(root, file)]) {
    const out = await ask(asked);
    expect(out).toContain('retired (owner ruling 2026-08-10)');
    expect(out).toContain(`#7 Tidy payments (changes ${file})`);
  }
});

test('a part that could not be read says so instead of reading as nothing found', async () => {
  const out = await ask('trenching', { fetched: false, gh: async () => { throw new Error('refused'); } });
  expect(out).toContain('COULD NOT FETCH main');
  expect(out.match(/COULD NOT READ GITHUB/g)).toHaveLength(2);
  expect(await ask('zebra')).toContain('Try other words');
});

test('the look-ups that hold the live record are named, and a portal it cannot read is said', async () => {
  expect(await ask('trenching')).toContain('- get_equipment: Trucks and tools.');
  expect(await ask('trenching')).toContain('- read_admin_data /admin/vehicles');
  const out = await ask('trenching', { portal: async () => { throw new Error('no key'); } });
  expect(out).toContain('COULD NOT READ THE PORTAL, so check this yourself: no key');
  expect(out).toContain('#8 Trenching card');
});
