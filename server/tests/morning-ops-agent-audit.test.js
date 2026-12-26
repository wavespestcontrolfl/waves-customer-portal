jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { DAILY_AGENTS, MAX_LINES, runAgentAuditChecks, agentAuditLines } = require('../services/morning-ops-agent-audit');
const { _private: { runCheck } } = require('../services/morning-ops-audit-checks');
const { composeMorningOpsAuditEmail } = require('../services/morning-ops-audit-email');
const { PLAN, realAdLine } = require('../services/ads/lsa-simulation');

const EMAIL = new Date('2026-12-27T10:30:00Z'); // Sun 5:30 AM ET
const GOOD = '2026-12-27T10:15:00Z';
const SWITCHES = ['GATE_DRAFT_INVOICE_AUTO_SEND', 'GATE_CALL_PROMISE_AUTO_FULFILL', 'GATE_CALL_ESTIMATE_AUTO_SEND', 'GATE_MOVING_AUTO_SEND'];

// job_health, the night worker's row and the duplicates agent's row. `last` overrides one job's last good run.
function connWith({ last = {}, nightDay = '2026-12-27', duplicatesAt = '2026-12-26T11:51:00Z' } = {}) {
  const answers = {
    job_health: (names) => names.map((name) => ({ job_name: name, last_success_at: name in last ? last[name] : GOOD })),
    system_settings: () => ({ value: JSON.stringify({ day: nightDay }) }),
    notifications: () => (duplicatesAt ? { created_at: duplicatesAt } : undefined),
  };
  return Object.assign((table) => {
    let names = [];
    const q = { where: () => q, whereRaw: () => q, orderBy: () => q, whereIn: (_c, list) => { names = list; return q; }, select: async () => answers[table](names), first: async () => answers[table]() };
    return q;
  }, { raw: async () => ({ rows: [] }) });
}
const missedLines = async (conn, now = EMAIL) => (await runAgentAuditChecks(conn, now, runCheck)).find((c) => c.key === 'agents_missed').meta.lines;

describe('agents that did not run', () => {
  const saved = Object.fromEntries(SWITCHES.map((k) => [k, process.env[k]]));
  beforeEach(() => SWITCHES.forEach((k) => { process.env[k] = 'true'; }));
  afterAll(() => SWITCHES.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }));

  test('nothing to say when each ran since it was last due', async () => {
    expect(await missedLines(connWith())).toEqual([]);
  });

  test('one missed night is a line, with when it was due and when it last ran', async () => {
    expect(await missedLines(connWith({ last: { 'auto-dispatch-recurring': '2026-12-26T09:11:00Z' } })))
      .toEqual(['DID NOT RUN: Auto-dispatch, due Sun, Dec 27 4:10 AM. Last good run: Sat, Dec 26 4:11 AM. Ask Claude to look.']);
  });

  test('a run due later today is judged by yesterday', async () => {
    expect(await missedLines(connWith({ last: { draft_invoice_auto_send: '2026-12-26T15:16:00Z' } }))).toEqual([]);
    expect(await missedLines(connWith({ last: { draft_invoice_auto_send: '2026-12-25T15:16:00Z' } }))).toEqual([expect.stringContaining('Draft bill sender, due Sat, Dec 26 10:15 AM')]);
    expect(await missedLines(connWith({ duplicatesAt: '2026-12-25T11:51:00Z' }))).toEqual([expect.stringContaining('Duplicates agent (Mac), due Sat, Dec 26 6:50 AM')]);
  });

  test('an all-day agent is late after its own cycle and one hour', async () => {
    expect(await missedLines(connWith({ last: { call_estimate_auto_send: '2026-12-27T09:20:00Z' } }))).toEqual([]);
    expect(await missedLines(connWith({ last: { call_estimate_auto_send: '2026-12-27T09:00:00Z' } }))).toEqual([expect.stringContaining('Call quote sender, it runs all day')]);
  });

  test('an agent that is switched off on purpose is never late', async () => {
    process.env.GATE_DRAFT_INVOICE_AUTO_SEND = 'false';
    expect(await missedLines(connWith({ last: { draft_invoice_auto_send: null } }))).toEqual([]);
  });

  test('the night worker is watched through its last night and never after', async () => {
    const stopped = connWith({ nightDay: '2026-12-26' });
    expect(await missedLines(stopped)).toEqual([expect.stringContaining('Night worker (Mac), due Sun, Dec 27 2:30 AM')]);
    const all = Object.fromEntries(DAILY_AGENTS.map((a) => [a.job, '2026-12-29T10:15:00Z']));
    expect(await missedLines(connWith({ last: all, nightDay: '2026-12-26', duplicatesAt: '2026-12-28T11:51:00Z' }), new Date('2026-12-29T10:30:00Z'))).toEqual([]);
  });

  test('when everything stopped, three lines carry the detail and one names the rest', async () => {
    const none = Object.fromEntries(DAILY_AGENTS.map((a) => [a.job, null]));
    const lines = await missedLines(connWith({ last: none, nightDay: '2026-12-20', duplicatesAt: null }));
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain('It has no good run on record');
    expect(lines[3]).toMatch(/^Also did not run: .*Inbox cleaner/);
  });
});

describe('the section', () => {
  const check = (key, lines, extra = {}) => ({ key, label: key, ok: true, items: [], meta: { lines, ...extra } });
  const all = (over = {}) => [
    over.missed || check('agents_missed', [], { missed: 0 }), check('agents_undone', over.undone || []), check('real_ad', over.ad || []), over.acted || check('agents_acted', []),
  ];
  const email = (checks, nowDate = EMAIL) => composeMorningOpsAuditEmail({ checks, isFriday: false, priorState: { seenKeys: [] }, autoDispatchNote: 'x', nowDate });

  test('a quiet day still shows, first after the subject', () => {
    const out = email(all());
    expect(out.isQuiet).toBe(true);
    expect(out.text).toContain('AGENTS:\n- No agent sent a bill, quote, reply or promised email, merged customers or fixed records yesterday.\n- Every daily agent ran.');
    expect(out.html).toContain('AGENTS');
  });

  test('a missed agent is in the subject when nothing else is, so the subject never says OK', () => {
    const out = email(all({ missed: check('agents_missed', ['DID NOT RUN: X'], { missed: 1 }) }));
    expect(out.subject).toBe('DID NOT RUN · 1 agent · Sun Dec 27');
    expect(out.isQuiet).toBe(false);
    expect(out.text).toContain('AGENTS:\n- DID NOT RUN: X');
  });

  test('a read that failed is CHECK BROKE and claims nothing', () => {
    const broken = (key) => ({ key, label: `Label ${key}`, ok: false, error: '57014', items: [], meta: {} });
    const out = email(all({ missed: broken('agents_missed'), acted: broken('agents_acted') }));
    expect(out.subject).toContain('CHECK BROKE');
    expect(out.text).toContain('Label agents_missed (57014)');
    expect(out.text).not.toMatch(/agent ran|No agent sent/);
  });

  test('a full day keeps the lines at the limit, warnings first, and names what it left out', () => {
    const did = ['Emailed 1 bill: A.', 'Sent 1 quote: B.', 'Answered 1 text: C.', 'Answered 1 lead email: D.', 'Merged 1 customer: E.', 'Fixed 1 record: F.'];
    const lines = agentAuditLines(all({ missed: check('agents_missed', ['M1', 'M2'], { missed: 2 }), undone: ['U'], ad: ['Ad'], acted: check('agents_acted', did) }));
    expect(lines).toHaveLength(MAX_LINES);
    expect(lines.slice(0, 4)).toEqual(['M1', 'M2', 'U', 'Ad']);
    expect(lines.at(-1)).toBe('Also: answered 1 lead email; merged 1 customer; fixed 1 record.');
  });

  test('the ad block is a simulation until the real ad starts, and never after', () => {
    const lsa = [check('ads_and_leads', [], { lsaSimulation: ['line'] })];
    expect(email(lsa, new Date('2026-12-27T10:30:00Z')).text).toContain('LSA SIMULATION:');
    const real = email(lsa, new Date('2026-12-28T10:30:00Z')).text;
    expect(real).toContain('LOCAL SERVICES AD SO FAR (REAL):');
    expect(real).not.toContain('SIMULATION');
  });
});

describe('the real ad, yesterday', () => {
  const date = PLAN.start; // Mon Dec 28
  const call = (over) => ({ date, hour: 10, minute: 5, answered: true, won: false, ...over });
  const line = (spend, calls, status = 'active', day = date, callsIn = true) => realAdLine({ status, date: day, ad: { callsIn, days: [{ date: day, spend }], calls } });

  test('dollars, calls, missed calls and new customers', () => {
    expect(line(121.4, [call({ won: true }), call({ answered: false }), call({ date: '2026-12-27' })]))
      .toBe('Local Services ad, Mon Dec 28: $121 spent, 2 paid calls, 1 missed, 1 new customer.');
  });

  test('a cost that is not in is never $0, and a call without a match is never missed', () => {
    expect(line(null, [call({ answered: null })])).toBe('Local Services ad, Mon Dec 28: cost not in from Google yet, 1 paid call, 0 missed (1 not matched to our phone log yet), 0 new customers.');
  });

  test('calls that are not in are never zero calls', () => {
    expect(line(60, [], 'active', date, false)).toBe('Local Services ad, Mon Dec 28: $60 spent. Its calls are not all in from Google yet.');
    expect(line(null, [], 'paused', date, false)).toBe('Local Services ad, Mon Dec 28: cost not in from Google yet. Its calls are not all in from Google yet.');
  });

  test('an ad that did not start says so; paused after the test weeks it says nothing', () => {
    expect(line(0, [], 'paused')).toBe('Local Services ad, Mon Dec 28: the ad is paused at Google and spent nothing.');
    expect(line(0, [], 'active')).toBe('Local Services ad, Mon Dec 28: $0 spent, 0 paid calls, 0 missed, 0 new customers.');
    expect(line(null, [], 'paused')).toContain('cost not in from Google yet, 0 paid calls'); // unknown is not nothing
    expect(line(0, [], 'paused', '2027-02-10')).toBeNull();
    expect(line(60, [], 'paused', '2027-02-10')).toContain('$60 spent');
  });
});
