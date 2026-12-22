const { loadNightWorkerLines } = require('../services/night-worker-lines');
const { composeMorningOpsAuditEmail } = require('../services/morning-ops-audit-email');

const NOW = new Date('2026-12-22T10:30:00Z'); // 5:30 AM ET
const connWith = (value) => () => ({ where: () => ({ first: async () => (value === undefined ? undefined : { value }) }) });
const compose = (nightLines) => composeMorningOpsAuditEmail({ checks: [], isFriday: false, priorState: null, autoDispatchNote: 'ok', nightLines, nowDate: NOW });

test('shows this morning\'s lines, five at most', async () => {
  const lines = ['a', 'b', 'c', 'd', 'e', 'f'];
  expect(await loadNightWorkerLines(connWith(JSON.stringify({ day: '2026-12-22', lines })), NOW)).toEqual(['a', 'b', 'c', 'd', 'e']);
});

test.each([[undefined], ['{not json'], [JSON.stringify({ day: '2026-12-21', lines: ['old'] })]])('shows nothing for a missing, broken or old row (%s)', async (value) => {
  expect(await loadNightWorkerLines(connWith(value), NOW)).toEqual([]);
});

test('the lines lead the email, are escaped in the page, and a morning without them is unchanged', () => {
  const withLines = compose(['Test T. <b>quote</b> never sent']);
  expect(withLines.isQuiet).toBe(false);
  expect(withLines.text).toContain('NIGHT WORKER: READY FOR YOU (nothing was sent):\n- Test T. <b>quote</b> never sent');
  expect(withLines.html).toContain('&lt;b&gt;quote&lt;/b&gt;');
  expect(compose([]).text).not.toContain('NIGHT WORKER');
});
