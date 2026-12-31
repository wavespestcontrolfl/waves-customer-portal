/**
 * The staff screen part of scripts/check-static-ratchets.js: what counts as a break of the phone-first contract
 * (docs/design/admin-ui-consistency-contract.md), and that a change may only lower a file's counts.
 */
const { RULES, isAdminUiFile, scanAdminUi, addedAdminUi } = require('../../scripts/lib/admin-ui-scan');

const found = (source) => scanAdminUi(source).map((hit) => hit.rule);

test.each([
  ['em-dash', '<p>Saved — reload</p>'],
  ['em-dash', '<p>Saved &mdash; reload</p>'],
  ['em-dash', '<p>{name} — {city}</p>'],
  ['em-dash', "const a = 'Saved \\u2014 reload'"],
  ['em-dash', 'const a = `${name} — ${city}`'],
  ['em-dash', "const a = name + ' — ' + city"],
  ['em-dash', "const a = parts.join(' — ')"],
  ['em-dash', "throw new Error('Not saved — reload')"],
  ['em-dash', '<Row title="Saved — reload" />'],
  ['emoji', '<p>⚠️ Overlaps</p>'],
  ['emoji', '<span>⚠</span>'],
  ['emoji', "const a = { label: '👍 Great' }"],
  ['small-text', '<p style={{ fontSize: 12 }}>a</p>'],
  ['small-text', "<p style={{ fontSize: '13px' }}>a</p>"],
  ['small-text', '<p style={{ ...base, fontSize: phone ? 14 : 12 }}>a</p>'],
  ['small-text', 'const cell = { fontSize: 11 }'],
  ['yellow-box', '<div className="rounded bg-amber-50 p-2" />'],
  ['yellow-box', "const tone = late ? 'bg-warn-bg' : ''"],
  ['yellow-box', '<div className={`p-2 ${wide} hover:bg-yellow-100`} />'],
  ['yellow-box', '<div className="waves-tint-warn" />'],
  ['yellow-box', "<div style={{ background: 'var(--waves-tint-warn-bg)' }} />"],
  ['old-button', '<Button variant="secondary">a</Button>'],
  ['old-button', "<Button variant={busy ? 'primary' : 'danger'}>a</Button>"],
  ['old-button', "const a = buttonStyles({ variant: 'secondary' })"],
  ['browser-popup', "window.confirm('a')"],
  ['browser-popup', "window?.alert?.('a')"],
  ['browser-popup', "alert('a')"],
  ['browser-popup', "if (!confirm('a')) stop()"],
  ['browser-popup', "function A() { const [confirm] = useConfirmDialog(); confirm('a') } function B() { confirm('b') }"],
  ['help-text', '<Field help="Each riser carries one nozzle." />'],
  ['help-text', '<Field help={open ? "Count a clump as one palm." : ""} />'],
  ['help-text', '<Row caption={"Goes to the payer " + "once it is sent"} />'],
  ['help-text', '<Field help={<>Each riser <b>carries</b> one nozzle.</>} />'],
  ['help-text', '<Field help="This sets the schedule." />'],
  ['help-text', '<SwitchRow detail="Goes to the payer once it is sent" />'],
  ['help-text', "const copy = { help: 'Each riser carries one nozzle.' }"],
])('sees %s in %s', (rule, source) => { expect(found(source)).toEqual([rule]); });

test.each([
  '<TD>—</TD>',
  "const a = value ?? '—'",
  "console.warn('a — b')",
  "if (text === 'a — b') stop()",
  "text.replace(' — ', ', ')",
  '// a — b',
  '<p>✓ Done ×</p>',
  '<XAxis tick={{ fontSize: 11 }} />',
  '<text style={{ fontSize: 10 }}>a</text>',
  '<p style={{ fontSize: 14 }}>a</p>',
  '<p className="text-12 uppercase font-mono">a</p>',
  '<span className="rounded-full bg-amber-500" />',
  '<Button variant={tone === "danger" ? "primary" : "ghost"}>a</Button>',
  "const [confirm] = useConfirmDialog(); confirm('a')",
  "import { alert } from './a'; const run = () => alert('a')",
  "function Row({ ask: confirm = no, ...rest }) { return () => { confirm('a') } }",
  "function Row({ confirm }) { confirm('a') }",
  '<Field help="Up to 15 ft" />',
  '<Field help={<>{open ? "Count each palm" : "Not needed"}</>} />',
  '<Field help="Never spray within ten feet of water." /> // admin-ui-keep: safety',
  '<Row note="Photo and call the office first" />',
  '// admin-ui-keep: safety\n<Field help="Never spray within ten feet of water." />',
])('leaves %s alone', (source) => { expect(found(source)).toEqual([]); });

test('counts every one, also inside one piece of text', () => {
  expect(found('<p>Saved — reload — try again</p>')).toEqual(['em-dash', 'em-dash']);
  expect(found('<p>⚠️ Overlaps ⚠️</p>')).toEqual(['emoji', 'emoji']);
  expect(addedAdminUi([{ file: 'A.jsx', before: '<p>Saved — reload</p>', after: '<p>Saved — reload — again</p>' }])).toHaveLength(1);
});

test('the keep comment saves only an allowed sentence, for a reason the contract names', () => {
  expect(found('// admin-ui-keep: useful\n<Field help="Each riser carries one nozzle." />')).toEqual(['help-text']);
  const sentence = '<Field help="Each riser carries one nozzle." />';
  expect(found(`${sentence}; // admin-ui-keep: safety\n${sentence}`)).toEqual(['help-text']);
  expect(found(`// admin-ui-keep: safety\n<>${sentence}${sentence}</>`)).toEqual(['help-text']);
  expect(found('// admin-ui-keep: safety\n<p>Saved — reload</p>')).toEqual(['em-dash']);
});

test('checks staff screens, not customer pages or tests', () => {
  expect(['client/src/pages/admin/TaxPage.jsx', 'client/src/components/schedule/a/B.jsx', 'client/src/components/AdminLayoutV2.jsx',
    'client/src/pages/AdminLoginPage.jsx', 'client/src/pages/tech/TechHomePage.jsx',
    'client/src/components/lawn/LawnAssessmentCompletionBlock.jsx', 'client/src/components/ProductWarnings.jsx'].filter(isAdminUiFile)).toHaveLength(7);
  expect(['client/src/pages/PortalPage.jsx', 'client/src/components/report/A.jsx', 'client/src/components/NotificationBell.jsx', 'client/src/components/admin/A.test.jsx',
    'client/src/pages/admin/__fixtures__/a.js', 'server/services/a.js'].filter(isAdminUiFile)).toEqual([]);
});

describe('a change may only lower the counts', () => {
  const dash = (times) => `<p>${'<b>a — b</b>'.repeat(times)}</p>`;

  test('blocks one more in a file main already has, and names the lines', () => {
    expect(addedAdminUi([{ file: 'A.jsx', before: dash(2), after: dash(3) }])).toEqual([{ file: 'A.jsx', rule: 'em-dash', was: 2, lines: [1, 1, 1] }]);
    expect(addedAdminUi([{ file: 'A.jsx', before: dash(2), after: dash(2) }, { file: 'B.jsx', before: dash(2), after: dash(0) }])).toEqual([]);
  });

  test('blocks any in a new file, unless the same change took them out of another', () => {
    expect(addedAdminUi([{ file: 'New.jsx', before: null, after: dash(1) }])).toHaveLength(1);
    expect(addedAdminUi([{ file: 'New.jsx', before: null, after: dash(2) }, { file: 'Big.jsx', before: dash(5), after: dash(3) }])).toEqual([]);
    expect(addedAdminUi([{ file: 'New.jsx', before: null, after: dash(3) }, { file: 'Big.jsx', before: dash(5), after: dash(3) }])).toHaveLength(1);
    expect(addedAdminUi([{ file: 'Old.jsx', before: dash(0), after: dash(2) }, { file: 'Big.jsx', before: dash(5), after: dash(3) }])).toHaveLength(1);
  });

  test('a new file gets no credit for different words taken out elsewhere', () => {
    expect(addedAdminUi([{ file: 'New.jsx', before: null, after: '<p>New — words</p>' }, { file: 'Big.jsx', before: dash(5), after: dash(1) }])).toHaveLength(1);
    const cell = (color) => `<td style={{ fontSize: 12, color: ${color} }} />`;
    expect(addedAdminUi([{ file: 'New.jsx', before: null, after: cell('red') }, { file: 'Big.jsx', before: cell('red'), after: '<td />' }])).toEqual([]);
    expect(addedAdminUi([{ file: 'New.jsx', before: null, after: cell('red') }, { file: 'Big.jsx', before: cell('blue'), after: '<td />' }])).toHaveLength(1);
  });

  test('rewording a break does not make room for a copy of the old one', () => {
    const button = (does) => `<Button variant="danger" onClick={${does}} />`;
    const big = { file: 'Big.jsx', before: button('a'), after: button('b') };
    expect(addedAdminUi([big, { file: 'New.jsx', before: null, after: button('a') }])).toEqual([expect.objectContaining({ file: 'New.jsx' })]);
  });

  test('two files can give to one new file, in either order', () => {
    const lines = (...names) => `<>${names.map((name) => `<p>${name} — reload</p>`).join('')}</>`;
    const a = { file: 'A.jsx', before: lines('x', 'y'), after: lines('z') };
    const b = { file: 'B.jsx', before: lines('x'), after: lines() };
    const both = { file: 'New.jsx', before: null, after: lines('x', 'y') };
    expect(addedAdminUi([a, b, both])).toEqual([]);
    expect(addedAdminUi([b, a, both])).toEqual([]);
    expect(addedAdminUi([a, both])).toHaveLength(1);
  });

  test('swapping one kind for another is still a gain', () => {
    expect(addedAdminUi([{ file: 'A.jsx', before: dash(1), after: '<p>⚠️</p>' }]).map((hit) => hit.rule)).toEqual(['emoji']);
    expect(Object.keys(RULES)).toContain('emoji');
  });
});
