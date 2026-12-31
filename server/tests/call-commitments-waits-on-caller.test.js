/**
 * A promise that waits on the caller is not one Waves owes (owner 2026-12-27: "the customer has to act first. We should
 * definitely stop counting it"). Real recordCallCommitments, stubbed model pass and database. Synthetic data only.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { recordCallCommitments, extractCommitmentsWithModel, buildCommitmentsPrompt } = require('../services/call-commitments');

const transcript = 'Agent: We will schedule the visit once you talk to your tenant.\nCaller: I will call you back after I check with my tenant.\nAgent: And I will send you the estimate today.';
const visit = { party: 'waves', kind: 'schedule_visit', description: 'Schedule the visit', channel: null, confidence: 0.9, evidence: [{ quote: 'We will schedule the visit once you talk to your tenant', speaker: 'agent' }] };
const theirs = { party: 'customer', kind: 'call_back', description: 'Call back after checking with the tenant', channel: 'call', confidence: 0.9, evidence: [{ quote: 'I will call you back after I check with my tenant', speaker: 'caller' }] };
const estimate = { party: 'waves', kind: 'send_estimate', description: 'Send the estimate', channel: null, confidence: 0.9, evidence: [{ quote: 'I will send you the estimate today', speaker: 'agent' }] };
const client = (commitments) => ({ messages: { create: jest.fn(async () => ({ content: [{ type: 'text', text: JSON.stringify({ commitments }) }] })) } });
const v2 = { service_request: { quote_promised: true }, evidence: [{ field_path: '/service_request/quote_promised', quote: 'I will send you the estimate today', speaker: 'agent' }] };

async function stored(commitments, extra = {}) {
  const raw = jest.fn(async () => ({ rows: [{ id: 'row', now: new Date() }], rowCount: 1 }));
  const chain = { where: () => chain, whereRaw: () => chain, whereNull: () => chain, orderBy: () => chain, forUpdate: () => chain, forShare: () => chain,
    select: async () => [], first: async () => ({ id: 'c', value: '2026-01-01T00:00:00Z' }) };
  const trx = Object.assign(() => chain, { raw });
  const conn = Object.assign(jest.fn(trx), { raw, transaction: async (fn) => fn(trx) });
  const call = { id: 'c', created_at: '2026-10-29T15:00:00Z', transcript_structured: null };
  const summary = await recordCallCommitments({ conn, call, transcript, procToken: 'tok', modelClient: client(commitments), ...extra });
  return { summary, kinds: raw.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO call_commitments')).map(([, b]) => `${b[2]}:${b[3]}`).sort() };
}

test('only the promise that waits on the caller is left out; what they said they would do, and our other promise, are kept', async () => {
  const { summary, kinds } = await stored([{ ...visit, waits_on_caller: true }, theirs, { ...estimate, waits_on_caller: false }]);
  expect(kinds).toEqual(['customer:call_back', 'waves:send_estimate']);
  expect(summary.waitingOnCaller).toEqual(['schedule_visit']);
});

test('not marked, null, or marked on the caller\'s own row: everything is kept', async () => {
  expect((await stored([visit, { ...theirs, waits_on_caller: true }, { ...estimate, waits_on_caller: null }])).kinds)
    .toEqual(['customer:call_back', 'waves:schedule_visit', 'waves:send_estimate']);
});

test('the same promise read from the extraction goes too, unless another of its kind still stands', async () => {
  expect((await stored([], { v2 })).kinds).toEqual(['waves:send_estimate']);
  expect((await stored([{ ...estimate, waits_on_caller: true }], { v2 })).kinds).toEqual([]);
  expect((await stored([{ ...estimate, waits_on_caller: true }, { ...estimate, waits_on_caller: false }], { v2 })).kinds).toEqual(['waves:send_estimate']);
});

test('an answer whose only promise waits on the caller is a good answer, not a failed one', async () => {
  const out = await extractCommitmentsWithModel(transcript, { client: client([{ ...visit, waits_on_caller: true }]) });
  expect(out.skipped).toBeUndefined();
  expect(out.items).toEqual([]);
  expect(out.waitingKinds).toEqual(['schedule_visit']);
});

test('the prompt keeps the promise when the agent acts either way or it is unclear', () => {
  const prompt = buildCommitmentsPrompt({ transcript, callStartedAt: '2026-10-29T15:00:00Z' });
  expect(prompt).toMatch(/cannot start until the CALLER does something first/);
  expect(prompt).toMatch(/It is false when the agent will act either way .* and whenever it is unclear\./);
});
