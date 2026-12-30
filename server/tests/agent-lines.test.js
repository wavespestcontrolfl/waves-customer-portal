const { loadAgentLines } = require('../services/agent-lines');
const { composeMorningOpsAuditEmail, runMorningOpsAuditEmail } = require('../services/morning-ops-audit-email');

const NOW = new Date('2027-01-12T10:30:00Z'); // 5:30 AM ET
const STALE = 'Pay was NOT checked this morning.';
const noChecks = { whereNull() { return this; }, where() { return this; }, orderBy() { return this; }, limit() { return this; }, select: async () => [] };
const connWith = (rows) => (table) => (table === 'agent_checks' ? noChecks : { whereRaw: () => ({ orderBy: () => ({ select: async () => { if (rows instanceof Error) throw rows; return rows; } }) }) });
const row = (value, key = 'agent_lines.pay_checker') => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value) });
const load = (...rows) => loadAgentLines(connWith(rows), NOW);
const compose = (agentLines) => composeMorningOpsAuditEmail({ checks: [], isFriday: false, priorState: null, autoDispatchNote: 'ok', agentLines, nowDate: NOW });

test('shows each agent\'s lines of this morning, six at most, cut at 300 characters', async () => {
  const lines = ['a', 'b', '', 'c', 'd', 'e', 'f', 'g'];
  expect(await load(row({ title: 'Pay check', day: '2027-01-12', on: true, lines }), row({ title: 'Day closer', day: '2027-01-12', lines: ['x'.repeat(400)] }, 'agent_lines.day_closer'))).toEqual([
    { title: 'PAY CHECK', lines: ['a', 'b', 'c', 'd', 'e', 'f'] },
    { title: 'DAY CLOSER', lines: ['x'.repeat(300)] },
  ]);
});

test('a morning with no run is never silent while the agent is on', async () => {
  expect(await load(row({ title: 'Pay check', day: '2027-01-11', on: true, stale: STALE, lines: ['Pay is READY'] }))).toEqual([{ title: 'PAY CHECK', lines: [STALE], need: 'missed' }]);
  expect(await load(row({ title: 'Pay check', day: '2027-01-11', on: true, lines: [] }))).toEqual([{ title: 'PAY CHECK', lines: ['Did not run this morning.'], need: 'missed' }]);
  expect(await load(row({ title: 'Pay check', day: '2027-01-11', on: false, stale: STALE, lines: ['old'] }))).toEqual([]);
});

test('nothing to say shows nothing; a broken row or a failed read says so', async () => {
  expect(await load(row({ title: 'Pay check', day: '2027-01-12', on: true, lines: [] }))).toEqual([]);
  const unread = [{ title: 'PAY CHECKER', lines: ['Its last result could not be read.'], need: 'broken' }];
  for (const bad of ['{not json', 'null', '{}', { day: '2027-01-12', on: true, lines: 'one string' }, { day: '2027-01-12', on: true }, { day: '2027-01-12', fix: 'true', lines: ['Pay is NOT ready'] }, { day: 'Jan 12', on: true, lines: [] }, { day: '2027-02-30', fix: true, lines: ['x'] }, { day: '2027-01-12', lines: [{ text: 'x' }] }]) expect(await load(row(bad))).toEqual(unread);
  expect(await load(row({ title: 'Pay check', day: '2027-01-12', fix: true, lines: [' '] }))).toEqual([{ title: 'PAY CHECK', lines: ['Needs a look, but it did not say why.'], need: 'fix' }]);
  expect((await loadAgentLines(connWith(new Error('down')), NOW))[0].lines[0]).toMatch(/could not be read/i);
});

test('the lines lead both the quiet and the full email, escaped in the page', () => {
  const section = [{ title: 'PAY CHECK', lines: ['Pay is NOT ready <b>x</b>'] }];
  const quiet = compose(section);
  expect(quiet.isQuiet).toBe(true);
  const full = composeMorningOpsAuditEmail({ checks: [], isFriday: false, priorState: null, autoDispatchNote: 'ok', nightLines: ['n'], agentLines: section, nowDate: NOW });
  expect(full.isQuiet).toBe(false);
  for (const email of [quiet, full]) {
    expect(email.text.split('\n').slice(2, 4)).toEqual(['PAY CHECK:', '- Pay is NOT ready <b>x</b>']);
    expect(email.html).toContain('Pay is NOT ready &lt;b&gt;x&lt;/b&gt;');
  }
  expect(compose([]).text).not.toContain('PAY CHECK');
});

test('the subject never says OK over an agent that did not run, could not be read or needs a fix', async () => {
  const day = '2027-01-12';
  const ranAll = { key: 'agents_missed', ok: true, items: [], meta: { missed: 0, lines: [] } };
  const mail = async (value) => composeMorningOpsAuditEmail({ checks: [ranAll], isFriday: false, priorState: { seenKeys: [] }, autoDispatchNote: 'ok', agentLines: await load(row(value)), nowDate: NOW });
  const missed = await mail({ day: '2027-01-11', on: true, lines: [], stale: STALE });
  const broken = await mail('{not json');
  expect([missed.subject, broken.subject]).toEqual([expect.stringMatching(/^DID NOT RUN · 1 agent ·/), expect.stringMatching(/^CHECK BROKE · 1 failed/)]);
  for (const email of [missed, broken]) expect(email.text).not.toContain('Every daily agent ran.');
  expect((await mail({ day, on: true, fix: true, lines: ['Pay is NOT ready'] })).subject).toMatch(/^FIX 1 ·/);
  const good = await mail({ day, on: true, lines: ['Pay is READY'] });
  expect(good.subject).toMatch(/^OK · 0 new issues/);
  expect(good.text).toContain('Every daily agent ran.');
});

test('the morning run reads the lines and puts them in the email it sends', async () => {
  const sendOne = jest.fn(async () => ({}));
  await runMorningOpsAuditEmail({
    db: connWith([row({ title: 'Pay check', day: '2027-01-12', on: true, lines: ['Pay is READY'] })]), nowDate: NOW, sendgrid: { sendOne },
    alreadySentToday: async () => false, runChecks: async () => ({ checks: [], isFriday: false }), loadState: async () => null,
    loadCrossCheck: async () => 'ok', loadNightLines: async () => [], stampSentToday: async () => {}, saveState: async () => {},
  });
  expect(sendOne.mock.calls[0][0].text).toContain('PAY CHECK:\n- Pay is READY');
});
