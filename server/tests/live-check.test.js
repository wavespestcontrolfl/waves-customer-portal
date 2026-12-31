const path = require('path');
const { check } = require('../../scripts/live-check');

const root = path.resolve(__dirname, '../..');
const merged = { number: 7, title: 'A change', state: 'closed', merged: true, merged_at: '2026-12-28T10:00:00Z', merge_commit_sha: 'mine' };

/** GitHub with production on `running`; `inside` lists the commits that hold this change. */
function github({ pr = merged, files = [{ filename: 'server/a.js', patch: '' }], releases = [{ id: 1, sha: 'running', state: 'success' }], inside = [], reverts = [] } = {}) {
  return async (route) => {
    if (route.startsWith('pulls/7/files')) return files;
    if (route === 'pulls/7') return pr;
    if (route.startsWith('deployments?')) return releases;
    if (route.startsWith('deployments/')) return [{ state: releases.find((r) => route.startsWith(`deployments/${r.id}/`)).state }];
    if (route.startsWith('compare/')) return { status: inside.includes(route.slice(8).split('...')[0]) ? 'behind' : 'ahead' };
    if (route.startsWith('search/')) return { items: reverts };
    throw new Error(`unexpected ${route}`);
  };
}
const portal = (isOn) => async (name, { about }) => ({ switches: [{ switch: about, is_on: isOn, what_it_does: 'Does a thing.' }] });
const ask = async (gh, asked = portal(true)) => (await check(['7'], { root, gh, ask: asked })).join('\n');

test('a merged change that production does not run yet is not called live, and no time is given', async () => {
  const said = await ask(github());
  expect(said).toMatch(/SAY: merged, not live yet$/);
  expect(said.split('SAY:')[1]).not.toMatch(/\d/);
});

test('a release that has started is not live until it finishes', async () => {
  const releases = [{ id: 2, sha: 'next', state: 'in_progress' }, { id: 1, sha: 'running', state: 'success' }];
  expect(await ask(github({ releases, inside: ['next'] }))).toMatch(/SAY: merged, not live yet: its release has started/);
});

test('a failed release is reported as failed', async () => {
  const releases = [{ id: 2, sha: 'next', state: 'failure' }, { id: 1, sha: 'running', state: 'success' }];
  expect(await ask(github({ releases, inside: ['next'] }))).toMatch(/SAY: merged, not live: its release failed/);
});

test('live code behind a switch that is off says so', async () => {
  const files = [{ filename: 'server/a.js', patch: "+if (on('GATE_NEW_THING')) go();\n-GATE_OLD_THING" }];
  const said = await ask(github({ files, inside: ['running'] }), portal(false));
  expect(said).toMatch(/SAY: the code is live; it names a switch that is off \(GATE_NEW_THING\)/);
  expect(said).not.toContain('GATE_OLD_THING');
});

test('a switch that could not be read is "not known", never off or on', async () => {
  const locked = async () => { throw new Error('401'); };
  const said = (await check(['GATE_NEW_THING'], { root, ask: locked })).join('\n');
  expect(said).toMatch(/NOT KNOWN/);
  expect(said).toMatch(/SAY: I could not see whether it is on/);
});

test('a switch set to a mode is never called off or on', async () => {
  const said = (await check(['GATE_NEW_THING'], { root, ask: portal(null) })).join('\n');
  expect(said).toMatch(/SAY: the switch is not plainly on or off/);
  const files = [{ filename: 'server/a.js', patch: '+GATE_NEW_THING' }];
  expect(await ask(github({ files, inside: ['running'] }), portal(null))).toMatch(/SAY: the code is live; not known if fully on: GATE_NEW_THING/);
});

test('a switch set to a mode the portal names is reported by that mode', async () => {
  const shadow = async (name, { about }) => ({ switches: [{ switch: about, is_on: null, set_to: 'shadow' }] });
  const said = (await check(['GATE_NEW_THING'], { root, ask: shadow })).join('\n');
  expect(said).toMatch(/SET TO "shadow" in production/);
  expect(said).toMatch(/SAY: the switch is set to "shadow"/);
});

test('a switch that turns something off says what on means', async () => {
  const inverted = (isOn) => async (name, { about }) => ({ switches: [{ switch: about, is_on: isOn, caution: 'on means the thing is off.' }] });
  expect((await check(['GATE_NEW_THING'], { root, ask: inverted(true) })).join('\n')).toMatch(/SAY: .*On means the thing is off/);
  const files = [{ filename: 'server/a.js', patch: '+GATE_NEW_THING' }];
  const said = await ask(github({ files, inside: ['running'] }), inverted(false));
  expect(said).toMatch(/SAY: the code is live; GATE_NEW_THING is off, and on means the thing is off/);
  expect(said).not.toContain('not working yet');
});

test('a change that a later one may have undone is not called live', async () => {
  const reverts = [{ number: 9, title: 'Revert "A change"' }];
  const said = (await ask(github({ inside: ['running'], reverts }))).split('SAY: ')[1];
  expect(said).toMatch(/^merged, but a later change may have undone it \(#9\)/);
  expect(said).not.toContain('the code is live');
});

test('when reverts cannot be searched, the words say so', async () => {
  const gh = github({ inside: ['running'] });
  const blind = (route) => (route.startsWith('search/') ? Promise.reject(new Error('403')) : gh(route));
  expect(await ask(blind)).toMatch(/SAY: the code is live.*could not check whether a later change undid it/);
});

test('an open pull request and a docs-only one are never called live', async () => {
  expect(await ask(github({ pr: { ...merged, merged: false, state: 'open' } }))).toMatch(/SAY: not merged yet/);
  expect(await ask(github({ files: [{ filename: 'docs/a.md' }] }))).toMatch(/nothing to release/);
});

test('a screen name finds the script that draws it, and a picture is not proof that it is live', async () => {
  const said = (await check(['screen', 'Inventory'], { root })).join('\n');
  expect(said).toContain('node scripts/qa/admin-inventory-foundation.cjs');
  expect(said).toMatch(/does not show that the screen is live/);
});
