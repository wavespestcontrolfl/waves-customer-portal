// AI close of open Waves promises on calls with NO customer record, on a real Postgres (CI's DB-gated step,
// DATABASE_URL). GATE_CALL_PROMISE_AI_NO_CUSTOMER (owner 2026-11-05, "A, AI"): which promises are candidates, what
// closes them (a later live call or a person's text on the SAME phone, quoted by the model), what never does (a
// voicemail, another phone, contact from before, an automated text), the shared-phone guard, the daily cap of 10
// model calls newest-first, and the re-judge that reopens a close when the call gains a customer or the gate goes off.
// The provider is mocked at dispatchWithFallback: no real model is ever called. Fixtures fictitious.
process.env.GATE_CALL_COMMITMENTS = 'true';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));

const { dispatchWithFallback } = require('../services/llm/call');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
const OUR_NUMBER = '+15555550100';
const DAY = 24 * 60 * 60 * 1000;
jest.setTimeout(60000);

maybeDescribe('AI close of promises on calls with no customer (live Postgres)', () => {
  let db;
  let cc;
  let close;
  let evidence;
  let seq = 0;
  const made = { callIds: [], customerIds: [], smsIds: [], commitmentIds: [] };
  const GATES = ['GATE_CALL_PROMISE_AI_NO_CUSTOMER', 'PROMISE_EVIDENCE_CLOSE'];
  const saved = Object.fromEntries(GATES.map((g) => [g, process.env[g]]));
  const scenario = new Map();
  const THREAD_PROMPT = 'Decide whether a LATER text in this customer';
  const asked = (w) => dispatchWithFallback.mock.calls.filter(([, payload]) => payload.text.includes(w.commitment.description)
    && !payload.text.includes(THREAD_PROMPT));
  const modelCalls = () => dispatchWithFallback.mock.calls.length;

  beforeAll(() => {
    db = require('../models/db');
    cc = require('../services/call-commitments');
    close = require('../services/call-promise-ai-close');
    evidence = require('../services/call-promise-phone-evidence');
  });
  afterAll(async () => {
    for (const g of GATES) { if (saved[g] === undefined) delete process.env[g]; else process.env[g] = saved[g]; }
    const del = async (table, ids, column = 'id') => { if (ids.length) await db(table).whereIn(column, ids).del(); };
    await db('audit_log').whereIn('resource_id', made.commitmentIds).del();
    await del('sms_log', made.smsIds);
    await del('call_log', made.callIds); // cascades the commitments
    await del('customers', made.customerIds);
    await db.destroy();
  });
  beforeEach(() => {
    process.env.GATE_CALL_PROMISE_AI_NO_CUSTOMER = 'true';
    delete process.env.PROMISE_EVIDENCE_CLOSE;
    scenario.clear();
    dispatchWithFallback.mockReset();
    dispatchWithFallback.mockImplementation(async (_policy, payload) => {
      for (const [description, answer] of scenario) if (payload.text.includes(description)) return typeof answer === 'function' ? answer(payload) : answer;
      return { ok: true, json: { verdict: payload.text.includes(THREAD_PROMPT) ? 'not_completed' : 'open', record_ref: null, quote: null } };
    });
  });
  afterEach(async () => {
    // The day's cap is shared across tests: start each from zero.
    await db('audit_log').where({ action: evidence.MODEL_CALL_ACTION }).del();
  });

  // One promise from a 55 second call, three days ago, from a number with no customer record: the Nov 4 shape.
  async function world({ kind = 'callback', callAgeDays = 3, description = null, phone: forcedPhone = null } = {}) {
    seq += 1;
    const n = `${Date.now().toString().slice(-5)}${String(seq).padStart(3, '0')}`.replace(/4111/g, '4101');
    const phone = forcedPhone || `+1555${n.padStart(7, '0').slice(-7)}`;
    const startedAt = new Date(Date.now() - callAgeDays * DAY);
    const [call] = await db('call_log').insert({
      twilio_call_sid: `CA${'7'.repeat(20)}${n}`.slice(0, 34), direction: 'inbound', from_phone: phone, to_phone: OUR_NUMBER, status: 'completed',
      duration_seconds: 55, customer_id: null, created_at: startedAt, disposition: 'vendor_logged',
    }).returning('*');
    made.callIds.push(call.id);
    const [commitment] = await db('call_commitments').insert({
      call_log_id: call.id, commitment_key: `waves:${kind}`, party: 'waves', kind, source: 'ai', last_seen_generation: 1, status: 'open',
      description: description || `Text the time frames in about ten minutes ${n}`,
      evidence: JSON.stringify([{ quote: 'I will text you the time frames in about ten minutes', speaker: 'agent' }]),
    }).returning('*');
    made.commitmentIds.push(commitment.id);
    return { n, phone, call, commitment, startedAt };
  }
  const after = (w, minutes) => new Date(w.startedAt.getTime() + (55 + minutes * 60) * 1000);
  let callSeq = 0;
  const addCall = async (w, extra = {}) => {
    callSeq += 1;
    const [r] = await db('call_log').insert({
      twilio_call_sid: `CB${w.n}${String(callSeq).padStart(4, '0')}${'8'.repeat(24)}`.slice(0, 34), direction: 'inbound', from_phone: w.phone, to_phone: OUR_NUMBER,
      status: 'completed', duration_seconds: 210, answered_by: 'human', customer_id: null, created_at: after(w, 150),
      transcription: 'Agent: Good to hear from you. Let us do the walkthrough at two PM tomorrow.\nCaller: That works for me.', ...extra }).returning('id');
    made.callIds.push(r.id);
    return r.id;
  };
  const person = JSON.stringify({ human_authored: true });
  const addSms = async (w, extra = {}) => {
    const [r] = await db('sms_log').insert({ direction: 'outbound', from_phone: OUR_NUMBER, to_phone: w.phone, customer_id: null,
      message_type: 'manual', status: 'delivered', message_body: 'Here are the time frames: Tuesday between two and four.', metadata: person,
      created_at: after(w, 30), ...extra }).returning('id');
    made.smsIds.push(r.id);
    return r.id;
  };
  const say = (w, answer) => scenario.set(w.commitment.description, answer);
  const fulfilledBy = (ref, quote) => ({ ok: true, json: { verdict: 'fulfilled', record_ref: ref, quote } });
  const row = (id) => db('call_commitments').where({ id }).first();
  const run = (w, over = {}) => close.runCallPromiseAiClose({ conn: db, now: new Date(), callIds: [].concat(w).map((x) => x.call.id), ...over });

  describe('which promises are candidates', () => {
    test('gate off: a call with no customer is never listed and never judged', async () => {
      process.env.GATE_CALL_PROMISE_AI_NO_CUSTOMER = 'false';
      const w = await world();
      await addCall(w);
      expect(await close.listNoCustomerCandidates(db, { callIds: [w.call.id] })).toEqual([]);
      const result = await run(w);
      expect(result).toMatchObject({ candidates: 0, closed: 0 });
      expect(result.no_customer_candidates).toBeUndefined();
      expect(modelCalls()).toBe(0);
    });

    test('gate on: it is listed in its own pass; the customer pass still never lists it', async () => {
      const w = await world();
      expect((await close.listNoCustomerCandidates(db, { callIds: [w.call.id] })).map((r) => r.id)).toEqual([w.commitment.id]);
      expect(await close.listCandidates(db, { callIds: [w.call.id] })).toEqual([]);
    });

    test('a promise to schedule a visit is never listed: only a visit on an account keeps it', async () => {
      const w = await world({ kind: 'schedule_visit' });
      await addCall(w);
      expect(await close.listNoCustomerCandidates(db, { callIds: [w.call.id] })).toEqual([]);
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect(modelCalls()).toBe(0);
    });

    test('PROMISE_EVIDENCE_CLOSE off: the whole pass is skipped, the no-customer part too', async () => {
      process.env.PROMISE_EVIDENCE_CLOSE = 'off';
      const w = await world();
      expect(await run(w)).toEqual({ skipped: true, reason: 'gated_off' });
      expect(modelCalls()).toBe(0);
    });
  });

  describe('what closes a promise', () => {
    test('the example: a later 3.5 minute live call on the same phone, quoted from Waves\' own words, closes it with the phone proof on the row', async () => {
      const w = await world();
      const later = await addCall(w);
      say(w, fulfilledBy(`call:${later}`, 'walkthrough at two PM tomorrow'));
      const result = await run(w);
      expect(result).toMatchObject({ no_customer_candidates: 1, no_customer_model_calls: 1, model_calls: 1, closed: 1, lost: 0 });
      expect(asked(w)).toHaveLength(1);
      const done = await row(w.commitment.id);
      expect(done.status).toBe('fulfilled');
      expect(done.fulfillment).toMatchObject({ kind: 'ai_check', basis: 'ai_check', identity: 'phone', closed_by: 'promise_evidence',
        record_type: 'call_log', record_id: later, judged_customer_id: null });
      expect(done.fulfillment.quote).toBeUndefined();
      // The Owed tab's closed-automatically list shows it.
      const listed = await cc.listAutoClosedCommitments(db, { days: 7 });
      expect(listed.commitments.find((c) => c.id === w.commitment.id)?.fulfillment).toMatchObject({ identity: 'phone', record_id: later });
    });

    test('a text a person sent to that phone, quoted by the model, closes it', async () => {
      const w = await world();
      const text = await addSms(w);
      say(w, fulfilledBy(`sms:${text}`, 'time frames: Tuesday between two and four'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      expect((await row(w.commitment.id)).fulfillment).toMatchObject({ identity: 'phone', record_type: 'sms_log', record_id: text });
    });

    test('the model is told what it read: the later call and texts both ways reach it; no phone number does', async () => {
      const w = await world();
      await addCall(w);
      await addSms(w);
      await addSms(w, { direction: 'inbound', from_phone: w.phone, to_phone: OUR_NUMBER, message_type: null, status: 'received', metadata: null, message_body: 'Tuesday works', created_at: after(w, 60) });
      await run(w);
      const prompt = asked(w)[0][1].text;
      expect(prompt).toContain('walkthrough at two PM');
      expect(prompt).toContain('Tuesday works');
      // (The promise text carries the fixture's serial; the number itself, in any form, must not.)
      expect(prompt).not.toContain(w.phone.slice(2));
      expect(prompt).not.toContain(w.phone);
    });
  });

  describe('what never closes a promise', () => {
    test('a later voicemail, a call on a different phone, and contact from before the promise give the model nothing to judge', async () => {
      const voicemail = await world();
      await addCall(voicemail, { answered_by: 'voicemail', duration_seconds: 40 });
      const elsewhere = await world();
      await addCall(elsewhere, { from_phone: '+15555559998' });
      const earlier = await world();
      await addCall(earlier, { created_at: new Date(earlier.startedAt.getTime() - 60 * 60 * 1000) });
      const result = await run([voicemail, elsewhere, earlier]);
      expect(result).toMatchObject({ no_customer_candidates: 3, model_calls: 0, closed: 0 });
      expect(modelCalls()).toBe(0);
      for (const w of [voicemail, elsewhere, earlier]) expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('an automated text is no witness; a person\'s text is', async () => {
      const automated = await world();
      await addSms(automated, { message_type: 'confirmation', metadata: null });
      const human = await world();
      await addSms(human);
      await run([automated, human]);
      expect(asked(automated)).toHaveLength(0);
      expect(asked(human)).toHaveLength(1);
    });

    test('a quote the record does not hold, or a record that is not an offered one, leaves it open', async () => {
      const w = await world();
      const later = await addCall(w);
      say(w, fulfilledBy(`call:${later}`, 'your estimate is attached'));
      expect(await run(w)).toMatchObject({ closed: 0 });
      expect((await row(w.commitment.id)).status).toBe('open');
    });
  });

  describe('the shared-phone guard', () => {
    test('a number more than one customer carries, a number that is ours, and a sentinel are skipped before any model call', async () => {
      const shared = await world();
      const [a, b] = await db('customers').insert([{ first_name: 'SharedA', phone: shared.phone }, { first_name: 'SharedB', phone: shared.phone }]).returning('id');
      made.customerIds.push(a.id, b.id);
      await addCall(shared);
      // A staff cell is one of "our" numbers (twilio-numbers.js isInternalNumber).
      const ours = await world();
      const priorForward = process.env.WAVES_FALLBACK_FORWARD_NUMBERS;
      process.env.WAVES_FALLBACK_FORWARD_NUMBERS = ours.phone;
      const sentinel = await world();
      await db('call_log').where({ id: sentinel.call.id }).update({ from_phone: 'anonymous' });
      let result;
      try {
        result = await run([shared, ours, sentinel]);
      } finally {
        if (priorForward === undefined) delete process.env.WAVES_FALLBACK_FORWARD_NUMBERS; else process.env.WAVES_FALLBACK_FORWARD_NUMBERS = priorForward;
      }
      expect(result).toMatchObject({ no_customer_candidates: 3, skipped: 3, model_calls: 0 });
      expect(modelCalls()).toBe(0);
      expect(require('../services/logger').info).toHaveBeenCalledWith(expect.stringContaining(`skipped no-customer promise ${shared.commitment.id}: multiple_customers`));
    });

    test('a number exactly one customer carries is still judged', async () => {
      const w = await world();
      const [c] = await db('customers').insert({ first_name: 'OnlyOne', phone: w.phone }).returning('id');
      made.customerIds.push(c.id);
      await addCall(w);
      expect(await run(w)).toMatchObject({ skipped: 0, model_calls: 1 });
    });
  });

  describe('the daily cap', () => {
    test('10 model calls per Eastern day, newest call first, shared by every pass; the rest wait', async () => {
      const worlds = [];
      for (let i = 0; i < 12; i += 1) {
        const w = await world({ callAgeDays: 2 + i / 100 });
        await addSms(w);
        worlds.push(w); // worlds[11] is the oldest call
      }
      // The model answers "open" to each: the cost is the call, not the close. A promise with a person's text costs two
      // calls (the record check and the thread check), so the cap of 10 judges the five newest.
      const first = await run(worlds);
      expect(first).toMatchObject({ no_customer_candidates: 12, no_customer_model_calls: 10 });
      expect(modelCalls()).toBe(10);
      expect(await evidence.noCustomerCallsToday(db, require('../utils/datetime-et').etDateString(new Date()))).toBe(10);
      // Newest first: the two oldest promises were not judged.
      expect(asked(worlds[0])).toHaveLength(1);
      expect(asked(worlds[4])).toHaveLength(1);
      expect(asked(worlds[5])).toHaveLength(0);
      expect(asked(worlds[11])).toHaveLength(0);
      expect(require('../services/logger').info).toHaveBeenCalledWith(expect.stringContaining('daily cap of 10 model calls is spent'));
      // A second pass the same day (the Owed read, a restart) spends nothing: the count lives in audit_log.
      dispatchWithFallback.mockClear();
      await run(worlds);
      expect(modelCalls()).toBe(0);
    });

    test('a verdict cached on unchanged evidence costs no call, so it does not draw on the cap', async () => {
      const w = await world();
      await addSms(w);
      await run(w);
      // The record check, and the later-text thread check over the person's text.
      expect(modelCalls()).toBeGreaterThanOrEqual(1);
      await db('audit_log').where({ action: evidence.MODEL_CALL_ACTION }).del();
      dispatchWithFallback.mockClear();
      const again = await run(w);
      expect(modelCalls()).toBe(0);
      expect(again.no_customer_model_calls).toBe(0);
    });
  });

  describe('the cap is reserved before each call', () => {
    const etDay = () => require('../utils/datetime-et').etDateString(new Date());
    const reserved = () => evidence.noCustomerCallsToday(db, etDay());
    const reserveRows = async (n, commitmentId) => {
      await db('audit_log').insert(Array.from({ length: n }, () => ({ actor_type: 'system', action: evidence.MODEL_CALL_ACTION,
        resource_type: 'call_commitment', resource_id: commitmentId, metadata: JSON.stringify({ etDay: etDay() }) })));
    };

    test('two overlapping reservers at 9 used: exactly one gets the call', async () => {
      const w = await world();
      await reserveRows(9, w.commitment.id);
      const answers = await Promise.all([evidence.reserveNoCustomerCall(db, w.commitment.id, etDay()), evidence.reserveNoCustomerCall(db, w.commitment.id, etDay())]);
      expect(answers.sort()).toEqual([false, true]);
      expect(await reserved()).toBe(10);
    });

    test('the 11th call on a day is refused, and a refusal writes nothing', async () => {
      const w = await world();
      for (let i = 0; i < 10; i += 1) expect(await evidence.reserveNoCustomerCall(db, w.commitment.id, etDay())).toBe(true);
      expect(await evidence.reserveNoCustomerCall(db, w.commitment.id, etDay())).toBe(false);
      expect(await reserved()).toBe(10);
    });

    test('a reservation that throws means no model call and no close (fails closed)', async () => {
      const w = await world();
      const later = await addCall(w);
      say(w, fulfilledBy(`call:${later}`, 'walkthrough at two PM tomorrow'));
      // The same connection, except that a transaction cannot be had (a reservation is one).
      const failing = Object.assign((...args) => db(...args), { raw: (...args) => db.raw(...args),
        transaction: async () => { throw Object.assign(new Error('insert failed'), { code: 'XX000' }); } });
      const result = await run(w, { conn: failing });
      expect(modelCalls()).toBe(0);
      expect(result.closed).toBe(0);
      expect(await reserved()).toBe(0);
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('two passes running at once never make more than the cap between them', async () => {
      const worlds = [];
      for (let i = 0; i < 12; i += 1) {
        const w = await world({ callAgeDays: 2 + i / 100 });
        await addCall(w);
        worlds.push(w);
      }
      await Promise.all([run(worlds), run(worlds)]);
      expect(modelCalls()).toBeLessThanOrEqual(10);
      expect(await reserved()).toBeLessThanOrEqual(10);
      // A call is made only for a reservation: every reservation row has its call, and the cap was reached.
      expect(await reserved()).toBe(modelCalls());
    });
  });

  describe('the walk pages past promises nothing has changed for', () => {
    test('60 promises: the newest 50 have no witness, an older one has a qualifying call, and it is judged', async () => {
      const worlds = [];
      for (let i = 0; i < 60; i += 1) worlds.push(await world({ callAgeDays: 2 + i / 1000 })); // worlds[0] is the newest
      const older = worlds[55];
      const later = await addCall(older);
      say(older, fulfilledBy(`call:${later}`, 'walkthrough at two PM tomorrow'));
      const result = await run(worlds);
      expect(result).toMatchObject({ no_customer_candidates: 60, closed: 1 });
      expect(asked(older)).toHaveLength(1);
      expect((await row(older.commitment.id)).status).toBe('fulfilled');
    });

    test('a run that stops early (the model budget) resumes after the last promise judged; a finished walk starts from the newest', async () => {
      close.resetNoCustomerResume();
      await db('call_commitments').whereIn('id', made.commitmentIds).update({ status: 'dismissed' });
      const [a, b, c] = [await world({ callAgeDays: 0.9 }), await world({ callAgeDays: 0.91 }), await world({ callAgeDays: 0.92 })];
      for (const w of [a, b, c]) await addCall(w, { created_at: after(w, 150) });
      const open = (w) => asked(w).length;
      // No callIds: the full walk. A budget of one model call judges the newest, then stops with its place kept.
      await close.runCallPromiseAiClose({ conn: db, now: new Date(), maxModelCalls: 1 });
      expect([open(a), open(b), open(c)]).toEqual([1, 0, 0]);
      await close.runCallPromiseAiClose({ conn: db, now: new Date(), maxModelCalls: 1 });
      expect([open(a), open(b), open(c)]).toEqual([1, 1, 0]);
      await close.runCallPromiseAiClose({ conn: db, now: new Date() });
      expect(open(c)).toBe(1);
      // The walk reached the end: the next run starts from the newest again (cached verdicts cost no call).
      dispatchWithFallback.mockClear();
      await close.runCallPromiseAiClose({ conn: db, now: new Date() });
      expect(modelCalls()).toBe(0);
      close.resetNoCustomerResume();
    });
  });

  describe('a number that shares its last ten digits is another caller', () => {
    // A NANP number and a +44 number can end in the same ten digits. Without a customer id to scope by, only the canonical
    // phone identity tells them apart: texts and calls of one are never evidence for, or a hold on, the other's promise.
    const twins = async () => {
      const w = await world();
      return { w, nanp: w.phone, intl: `+44${w.phone.slice(-10)}` };
    };
    const humanText = (over) => ({ direction: 'inbound', message_type: null, status: 'received', metadata: null, message_body: 'Got it, thanks', ...over });

    test('the record check: a person\'s text and a live call with the +44 twin are no evidence for the NANP promise', async () => {
      const { w, intl } = await twins();
      await addSms(w, { to_phone: intl });
      await addCall(w, { from_phone: intl });
      const result = await run(w);
      expect(result).toMatchObject({ model_calls: 0, closed: 0 });
      expect(modelCalls()).toBe(0);
      expect((await row(w.commitment.id)).status).toBe('open');
    });

    test('and the other way round: a promise made on the +44 number takes nothing from the NANP twin', async () => {
      const { w, nanp, intl } = await twins();
      await db('call_log').where({ id: w.call.id }).update({ from_phone: intl });
      await addSms(w, { to_phone: nanp });
      await addCall(w, { from_phone: nanp });
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0 });
      expect(modelCalls()).toBe(0);
    });

    test('the thread check: the twin\'s "got it, thanks" text is not the caller\'s confirmation', async () => {
      const { w, intl } = await twins();
      const reply = await addSms(w, humanText({ from_phone: intl, to_phone: OUR_NUMBER }));
      say(w, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${reply}`, quote: 'Got it' } }
        : { ok: true, json: { verdict: 'open', record_ref: null, quote: null } }));
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0 });
      expect(modelCalls()).toBe(0);
      // The same text from the caller's own number is read (the control).
      const own = await world();
      const ownReply = await addSms(own, humanText({ from_phone: own.phone, to_phone: OUR_NUMBER }));
      say(own, (payload) => (payload.text.includes(THREAD_PROMPT)
        ? { ok: true, json: { verdict: 'completed', record_ref: `sms:${ownReply}`, quote: 'Got it' } }
        : { ok: true, json: { verdict: 'open', record_ref: null, quote: null } }));
      expect(await run(own)).toMatchObject({ closed: 1 });
    });

    test('the hold: a later text from the twin does not hold a close the caller\'s own call earned, and revalidation reads the same way', async () => {
      const { w, intl } = await twins();
      const later = await addCall(w);
      await addSms(w, humanText({ from_phone: intl, to_phone: OUR_NUMBER, created_at: after(w, 200) }));
      say(w, fulfilledBy(`call:${later}`, 'walkthrough at two PM tomorrow'));
      expect(await run(w)).toMatchObject({ closed: 1 });
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      // Re-judged (refreshFulfillment reads the hold again): the twin's text still holds nothing.
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
    });
  });

  describe('the evidence boundary', () => {
    test('a staff text queued before the promise\'s call and delivered after it does not close it; a text written after the call does', async () => {
      const w = await world();
      const [queued] = await db('sms_log').insert({ direction: 'outbound', from_phone: OUR_NUMBER, to_phone: w.phone, customer_id: null, message_type: 'manual',
        status: 'scheduled', message_body: 'Scheduled earlier', metadata: person, created_at: new Date(w.startedAt.getTime() - 60 * 60 * 1000) }).returning('id');
      made.smsIds.push(queued.id);
      await addSms(w, { metadata: JSON.stringify({ human_authored: true, scheduled_sms_log_id: queued.id }) });
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0 });
      expect(modelCalls()).toBe(0);
      const fresh = await world();
      const written = await addSms(fresh);
      say(fresh, fulfilledBy(`sms:${written}`, 'time frames: Tuesday between two and four'));
      expect(await run(fresh)).toMatchObject({ closed: 1 });
    });

    test('a call row inserted after hangup is dated by when the call started: one that began before the promise ended is no evidence', async () => {
      const w = await world();
      // Inserted 1 minute after the promise's call ended, 200 seconds long: it started before the promise was made.
      await addCall(w, { metadata: JSON.stringify({ source: 'twilio_recording_status_recovered' }), created_at: after(w, 1), duration_seconds: 200 });
      expect(await run(w)).toMatchObject({ model_calls: 0, closed: 0 });
      expect(modelCalls()).toBe(0);
      // The same row inserted well after the promise, so that it started after it: evidence.
      const ok = await world();
      await addCall(ok, { metadata: JSON.stringify({ source: 'twilio_recording_status_recovered' }), created_at: after(ok, 150) });
      expect(await run(ok)).toMatchObject({ model_calls: 1 });
    });

    test('the promise\'s own call is never its witness, by row id or by Twilio sid', async () => {
      const w = await world();
      await db('call_log').where({ id: w.call.id }).update({ duration_seconds: 200, answered_by: 'human' });
      const message = (over) => ({ created_at: new Date(w.startedAt.getTime() - DAY), phone_identity: w.phone.slice(2), source_call_id: null, source_call_sid: null, ...over });
      const ids = async (over) => (await evidence.loadPhoneEvidence(db, {}, message(over), new Date())).records.filter((r) => r.type === 'call').map((r) => r.id);
      expect(await ids({})).toContain(w.call.id);
      expect(await ids({ source_call_id: w.call.id })).not.toContain(w.call.id);
      expect(await ids({ source_call_sid: w.call.twilio_call_sid })).not.toContain(w.call.id);
    });
  });

  describe('a close is re-judged', () => {
    test('it stands while the call has no customer and the gate is on; it reopens when the call gains a customer, or the gate goes off', async () => {
      // Not a callback: a call in keeps one of those by itself (callback-contact-proof.js).
      const w = await world({ kind: 'other' });
      const later = await addCall(w);
      say(w, fulfilledBy(`call:${later}`, 'walkthrough at two PM tomorrow'));
      await run(w);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');

      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');

      process.env.GATE_CALL_PROMISE_AI_NO_CUSTOMER = 'false';
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');

      process.env.GATE_CALL_PROMISE_AI_NO_CUSTOMER = 'true';
      await run(w);
      expect((await row(w.commitment.id)).status).toBe('fulfilled');
      const [c] = await db('customers').insert({ first_name: 'Linked', phone: w.phone }).returning('id');
      made.customerIds.push(c.id);
      await db('call_log').where({ id: w.call.id }).update({ customer_id: c.id });
      await cc.refreshFulfillment(db, w.call.id);
      expect((await row(w.commitment.id)).status).toBe('open');
    });
  });
});
