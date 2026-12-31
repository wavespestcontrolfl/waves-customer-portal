#!/usr/bin/env node
/**
 * Is it live? Look before you say so.
 *
 *   node scripts/live-check.js 11906               a pull request: merged, released, running, and its switches
 *   node scripts/live-check.js GATE_SOMETHING      a switch: on or off in production
 *   node scripts/live-check.js screen inventory    how to render a screen from current code with made-up data
 *
 * Every answer ends with SAY: the words that are true right now. It never names a release time, because releases run
 * late and skip hours. It only reads. What it could not read is said, never guessed: a switch's real state is only in
 * production, so without the portal key (docs/claude-portal-access.md) the answer is "not known".
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { DEPLOYED_FILE } = require('../server/services/morning-ops-audit-gap-checks');

const REPO = 'wavespestcontrolfl/waves-customer-portal';
const PRODUCTION = 'waves-pest-control / production';
const PORTAL = 'https://portal.wavespestcontrol.com/api/mcp-admin';
// Cloud sessions have this browser, not the version Playwright looks for.
const CLOUD_BROWSER = '/opt/pw-browsers/chromium';
const SWITCH = /\bGATE_[A-Z0-9_]+\b/g;
const SWITCHES_SHOWN = 6;

function run(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 1 << 27, timeout: 60000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

const github = async (route) => JSON.parse(await run('gh', ['api', route.startsWith('search/') ? route : `repos/${REPO}/${route}`]));

/** One portal look-up. curl, because it follows the session's proxy, which adds the key. */
async function portal(name, args) {
  const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const out = JSON.parse(await run('curl', ['-sS', '--fail', '--max-time', '30', PORTAL, '-H', 'content-type: application/json', '-d', call]));
  if (!out.result || out.result.isError) throw new Error('the portal refused');
  return JSON.parse(out.result.content[0].text).data;
}

/** What production runs now, from Railway's own notes on GitHub, and what became of any newer release. */
async function production(gh) {
  const releases = await gh(`deployments?environment=${encodeURIComponent(PRODUCTION)}&per_page=10`);
  let newer = null;
  for (const release of releases) {
    const [latest] = await gh(`deployments/${release.id}/statuses?per_page=1`);
    if (latest?.state === 'success') return { sha: release.sha, newer };
    newer = newer || { sha: release.sha, state: latest?.state || 'pending' };
  }
  throw new Error('no finished release found');
}

/** Is `sha` part of what `head` holds? */
async function holds(gh, head, sha) {
  return ['behind', 'identical'].includes((await gh(`compare/${head}...${sha}`)).status);
}

async function changedFiles(gh, number) {
  const files = [];
  for (let page = 1; ; page += 1) {
    const part = await gh(`pulls/${number}/files?per_page=100&page=${page}`);
    files.push(...part);
    if (part.length < 100) return files;
  }
}

/** Switches named on the lines this pull request added to running code. */
function switchesIn(files) {
  const code = files.filter((file) => /^(server|client|shared)\//.test(file.filename) && !/\btests?\b/.test(file.filename));
  const added = code.flatMap((file) => (file.patch || '').split('\n').filter((line) => line.startsWith('+')));
  return [...new Set(added.join('\n').match(SWITCH) || [])];
}

/** The portal answers true, false, or null for a switch set to a mode, a date or a list. */
const STATES = new Map([[true, ['on', 'ON in production']], [false, ['off', 'OFF in production']]]);
const PARTLY = ['partly', 'NOT PLAINLY ON OR OFF in production: it is set to a mode, a date or a list, so it may run in part'];

async function switchState(ask, name) {
  try {
    const found = (await ask('explain_switch', { about: name })).switches.find((entry) => entry.switch === name);
    if (!found) return { name, state: 'gone', text: `${name}: the running portal has no such switch` };
    const [state, words] = STATES.get(found.is_on) || PARTLY;
    return { name, state, setTo: found.set_to, caution: found.caution, text: [`${name}: ${found.set_to ? `SET TO "${found.set_to}" in production, not a plain on or off` : words}.`, found.what_it_does, found.caution].filter(Boolean).join(' ') };
  } catch (error) {
    return { name, state: 'unknown', text: `${name}: NOT KNOWN, the portal could not be read (${error.message.split('\n')[0]}). Do not guess from the code` };
  }
}

/** Where a merged change has got to: [what was found, the words to use]. */
async function whereIsIt(gh, sha) {
  const live = await production(gh);
  const running = `Production runs ${live.sha.slice(0, 9)}.`;
  if (await holds(gh, live.sha, sha)) return { live: true, found: `${running} This change is in it.`, say: 'the code is live' };
  if (live.newer && await holds(gh, live.newer.sha, sha)) {
    const failed = ['failure', 'error'].includes(live.newer.state);
    return failed
      ? { found: `${running} The release holding this change FAILED.`, say: 'merged, not live: its release failed' }
      : { found: `${running} The release holding this change is still being put up (${live.newer.state}).`, say: 'merged, not live yet: its release has started' };
  }
  return { found: `${running} This change is not in it. It waits for the full tests on main and a release.`, say: 'merged, not live yet' };
}

/** A switch that turns something off is only reported: off there means the thing runs. */
function sayLive(switches) {
  const named = (keep) => switches.filter((entry) => !entry.caution && keep(entry.state)).map((entry) => entry.name).join(', ');
  const off = named((state) => state === 'off');
  const unknown = named((state) => !['on', 'off'].includes(state));
  return [
    'the code is live',
    off && `it names a switch that is off (${off}), so say which part is not working yet`,
    unknown && `not known if fully on: ${unknown}`,
    ...switches.filter((entry) => entry.caution).map((entry) => `${entry.name} is ${entry.state}, and on means the thing is off`),
  ].filter(Boolean).join('; ').concat('. Name what you tried on it, or say you have not tried it');
}

/** What a later revert does to the answer: a line to show, and the words that replace or follow the others. */
async function undone(gh, number) {
  const query = encodeURIComponent(`repo:${REPO} is:pr is:merged revert ${number} in:title,body`);
  const found = await gh(`search/issues?q=${query}&per_page=5`).catch(() => null);
  if (!found) return { lines: ['COULD NOT CHECK whether a later pull request undid it.'], say: (words) => `${words}. I could not check whether a later change undid it` };
  const later = found.items.filter((item) => item.number !== number && /\brevert/i.test(item.title));
  if (!later.length) return { lines: [], say: (words) => words };
  return {
    lines: [`CHECK FIRST, a later pull request may have undone it: ${later.map((item) => `#${item.number} ${item.title}`).join('; ')}`],
    say: () => `merged, but a later change may have undone it (${later.map((item) => `#${item.number}`).join(', ')}). Read that before you say it is live`,
  };
}

async function pullRequest(number, { gh, ask }) {
  const pr = await gh(`pulls/${number}`);
  const lines = [`#${pr.number} ${pr.title}`];
  if (!pr.merged) return [...lines, `${pr.state === 'open' ? 'Open' : 'Closed'}, not merged.`, `SAY: ${pr.state === 'open' ? 'not merged yet' : 'closed without merging'}`];
  lines.push(`Merged ${pr.merged_at}.`);
  const later = await undone(gh, pr.number);
  lines.push(...later.lines);
  const files = await changedFiles(gh, number);
  if (!files.some((file) => DEPLOYED_FILE.test(file.filename))) {
    return [...lines, 'It changes no file the portal runs, so there is nothing to release.', `SAY: ${later.say('merged, and in use by new sessions that read main')}`];
  }
  const place = await whereIsIt(gh, pr.merge_commit_sha);
  lines.push(place.found);
  const names = switchesIn(files);
  const switches = await Promise.all(names.slice(0, SWITCHES_SHOWN).map((name) => switchState(ask, name)));
  lines.push(...switches.map((entry) => entry.text));
  if (names.length > SWITCHES_SHOWN) lines.push(`${names.length - SWITCHES_SHOWN} more switches not looked up: ${names.slice(SWITCHES_SHOWN).join(', ')}`);
  return [...lines, `SAY: ${later.say(place.live ? sayLive(switches) : place.say)}`];
}

async function oneSwitch(name, { ask }) {
  const found = await switchState(ask, name);
  const say = {
    partly: found.setTo ? `the switch is set to "${found.setTo}". Read its note before you call that on or off` : 'the switch is not plainly on or off, so it may run in part',
    on: 'the switch is on. That does not prove the feature works',
    off: 'the switch is off', gone: 'the running portal has no switch by that name', unknown: 'I could not see whether it is on',
  }[found.state];
  return [found.text, `SAY: ${say}${found.caution ? '. On means the thing is off' : ''}`];
}

/** Scripts and preview pages that already render this screen from the code in this checkout. */
function screens(root, words) {
  const named = (dir, pattern) => fs.readdirSync(path.join(root, dir)).filter((file) => pattern.test(file) && words.every((word) => file.toLowerCase().includes(word)));
  const browser = fs.existsSync(CLOUD_BROWSER) ? `PLAYWRIGHT_CHROME_PATH=${CLOUD_BROWSER} ` : '';
  const checks = named('scripts/qa', /\.c?js$/).map((file) => `${browser}node scripts/qa/${file} (saves pictures under .tmp/)`);
  const pages = named('client', /preview.*\.html$/).map((file) => `/${file} on the dev client (npm run dev:managed-client)`);
  const found = [...checks, ...pages];
  if (!found.length) return [`No ready-made picture for "${words.join(' ')}". Try one shorter word, or load the ui-verify skill.`];
  return ['Made-up data, no real customer. It draws the code in this checkout: update to origin/main first.', ...found.map((line) => `- ${line}`),
    'SAY: this is a picture from the current code. It does not show that the screen is live'];
}

async function check(args, { root, gh = github, ask = portal }) {
  const [first = '', ...rest] = args;
  if (/^#?\d+$/.test(first)) return pullRequest(Number(first.replace('#', '')), { gh, ask });
  if (/^GATE_[A-Z0-9_]+$/.test(first)) return oneSwitch(first, { ask });
  if (first === 'screen' && rest.length) return screens(root, rest.map((word) => word.toLowerCase()));
  throw new Error('Give a pull request number, a GATE_ name, or: screen <words>');
}

module.exports = { check };

if (require.main === module) {
  check(process.argv.slice(2), { root: path.resolve(__dirname, '..') }).then((lines) => console.log(lines.join('\n')), (error) => {
    console.error(`COULD NOT CHECK: ${error.message.split('\n')[0]}\nSAY: I could not check whether it is live`);
    process.exitCode = 1;
  });
}
