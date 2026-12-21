/**
 * The voicemail callback reminder against live Postgres: it stays quiet for a
 * voicemail the Communications Voicemail tab counts as done (owner 2026-12-21):
 * Mark done on its call, a later call from the caller a person or the AI
 * answered. Every row is synthetic, tagged with this run's id, and removed
 * afterwards. It refuses any database but a private QA one or CI's.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'voicemail-reminder-postgres-only';

const { randomUUID } = require('crypto');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

afterAll(async () => { if (!SKIP) await require('../models/db').destroy(); });

maybeDescribe('voicemail callback reminder vs the Voicemail tab (live Postgres)', () => {
  const RUN = randomUUID().slice(0, 8);
  const ids = [];
  const anchor = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const at = (minutes) => new Date(anchor.getTime() + minutes * 60 * 1000);
  let db;
  let reminder;

  const phone = () => `+1941555${String(Math.floor(Math.random() * 9000) + 1000)}`;
  async function call(fields) {
    const [row] = await db('call_log').insert({ to_phone: '+19412975749', transcription: `synthetic ${RUN}`, ...fields }).returning('id');
    ids.push(row.id);
    return row.id;
  }
  // A voicemail and its bell item, as dueItems builds it.
  async function voicemail(from, fields = {}) {
    const id = await call({ direction: 'inbound', answered_by: 'voicemail', from_phone: from, created_at: anchor, ...fields });
    return { row: { id: randomUUID() }, askedAt: anchor, customerId: null, refs: { callLogId: id, customerId: null, phone: from } };
  }
  const callIn = (from, fields = {}) => call({ direction: 'inbound', status: 'completed', from_phone: from, created_at: at(30), ...fields });

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    db = require('../models/db');
    reminder = require('../services/voicemail-callback-reminder');
  });

  afterAll(async () => { if (ids.length) await db('call_log').whereIn('id', ids).del(); });

  test('reminds only for a voicemail nobody returned: Mark done, an AI- or person-answered later call each count, only after a Reopen, as in the Voicemail tab and its bell', async () => {
    const [waitP, doneP, aiP, humanP, missedP, earlyP, reopenP, failP] = [phone(), phone(), phone(), phone(), phone(), phone(), phone(), phone()];
    const waiting = await voicemail(waitP);
    const markedDone = await voicemail(doneP, { voicemail_done_at: at(5) });
    const aiAnswered = await voicemail(aiP);
    await callIn(aiP, { answered_by: 'ai_agent' });
    const personAnswered = await voicemail(humanP);
    await callIn(humanP, { answered_by: 'human', duration_seconds: 120 });
    const missed = await voicemail(missedP);
    await callIn(missedP, { status: 'no-answer', answered_by: 'missed' });
    const aiBefore = await voicemail(earlyP);
    await callIn(earlyP, { answered_by: 'ai_agent', created_at: at(-30) });
    // Reopened in the tab after the AI answered: as in the tab, only a return after the reopen counts.
    const reopened = await voicemail(reopenP, { voicemail_reopened_at: at(40) });
    await callIn(reopenP, { answered_by: 'ai_agent' });
    // A later AI call that filed its own callback (the AI's provider failure) answered nobody.
    const failedLater = await voicemail(failP);
    await callIn(failP, { answered_by: 'ai_agent', voicemail_callback_alerted_at: at(31) });

    // A hold voicemail bell names its call in metadata only (voiceRefsFromMeta holdCallLogId); its Mark done counts.
    const holdDone = await voicemail(phone(), { answered_by: 'human', call_outcome: 'voicemail', voicemail_done_at: at(5) });
    const hold = { ...holdDone, refs: { callLogId: null, holdCallLogId: holdDone.refs.callLogId, customerId: null, phone: holdDone.refs.phone } };
    const still = await reminder.__private.stillWaiting([waiting, markedDone, aiAnswered, personAnswered, missed, aiBefore, reopened, failedLater, hold]);
    expect(still.map((i) => i.refs.callLogId).sort())
      .toEqual([waiting, missed, aiBefore, reopened, failedLater].map((i) => i.refs.callLogId).sort());
  });
});
