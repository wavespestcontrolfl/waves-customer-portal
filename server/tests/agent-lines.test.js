const { loadAgentLines } = require('../services/agent-lines');
const { composeMorningOpsAuditEmail, runMorningOpsAuditEmail } = require('../services/morning-ops-audit-email');

const NOW = new Date('2027-01-12T10:30:00Z'); // 5:30 AM ET
const STALE = 'Pay was NOT checked this morning.';
const connWith = (rows) => () => ({ whereRaw: () => ({ orderBy: () => ({ select: async () => { if (rows instanceof Error) throw rows; return rows; } }) }) });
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
  expect(await load(row({ title: 'Pay check', day: '2027-01-11', on: true, stale: STALE, lines: ['Pay is READY'] }))).toEqual([{ title: 'PAY CHECK', lines: [STALE] }]);
  expect(await load(row({ title: 'Pay check', day: '2027-01-11', on: true, lines: [] }))).toEqual([{ title: 'PAY CHECK', lines: ['Did not run this morning.'] }]);
  expect(await load(row({ title: 'Pay check', day: '2027-01-11', on: false, stale: STALE, lines: ['old'] }))).toEqual([]);
});

test('nothing to say shows nothing; a broken row or a failed read says so', async () => {
  expect(await load(row({ title: 'Pay check', day: '2027-01-12', on: true, lines: [] }))).toEqual([]);
  expect(await load(row('{not json'))).toEqual([{ title: 'PAY CHECKER', lines: ['Its last result could not be read.'] }]);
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

test('the morning run reads the lines and puts them in the email it sends', async () => {
  const sendOne = jest.fn(async () => ({}));
  await runMorningOpsAuditEmail({
    db: connWith([row({ title: 'Pay check', day: '2027-01-12', on: true, lines: ['Pay is READY'] })]), nowDate: NOW, sendgrid: { sendOne },
    alreadySentToday: async () => false, runChecks: async () => ({ checks: [], isFriday: false }), loadState: async () => null,
    loadCrossCheck: async () => 'ok', loadNightLines: async () => [], stampSentToday: async () => {}, saveState: async () => {},
  });
  expect(sendOne.mock.calls[0][0].text).toContain('PAY CHECK:\n- Pay is READY');
});
