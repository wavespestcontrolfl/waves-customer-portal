const {
  CARD_PAUSE_BLOCK_HEADER,
  CARD_PAUSE_TRIAGE_FLAG,
  stripCardPauseSupplement,
  stripSupplementIfQuarantined,
  appendPauseWindow,
  extendPauseWindow,
  closePauseWindow,
  dropUnlandedFirstPauseWindow,
  hasCardPauseFired,
  extractPauseWindows,
  scrubPausedSupplementText,
  scrubRowsAcrossBoundaries,
  hasCardDetailSpeech,
  recoverCardPauseTranscriptGap,
  applyCardPauseRecovery,
} = require('../services/card-pause-transcript-recovery');
const { buildTriageItem } = require('../services/call-routing-gates');
const { groundingTools: { parseTurns } } = require('../services/call-reschedule-agreement');

function makeDb(utterances = [], { freshCallRow = null, updateCount = 1 } = {}) {
  const insertedTriage = [];
  const callUpdates = [];
  const callWhereRaws = [];
  const lockCalls = [];
  let usedForUpdate = false;
  const makeBuilder = (table) => {
    if (table === 'call_live_utterances') {
      const chain = {
        where: jest.fn(() => chain),
        orderBy: jest.fn(() => chain),
        select: jest.fn(async () => utterances),
      };
      return chain;
    }
    if (table === 'triage_items') {
      return {
        insert: jest.fn((row) => {
          insertedTriage.push(row);
          return { onConflict: jest.fn(() => ({ ignore: jest.fn(async () => []) })) };
        }),
      };
    }
    if (table === 'call_log') {
      const chain = {
        where: jest.fn(() => chain),
        whereRaw: jest.fn((sql) => { callWhereRaws.push(sql); return chain; }),
        forUpdate: jest.fn(() => { usedForUpdate = true; return chain; }),
        first: jest.fn(async () => freshCallRow),
        update: jest.fn(async (payload) => {
          callUpdates.push(payload);
          return updateCount;
        }),
      };
      return chain;
    }
    throw new Error(`Unexpected table: ${table}`);
  };
  const db = jest.fn(makeBuilder);
  db.raw = jest.fn((sql, bindings) => {
    if (String(sql).includes('pg_advisory_xact_lock')) lockCalls.push(bindings);
    return { sql, bindings };
  });
  db.transaction = jest.fn(async (fn) => fn(db));
  db._insertedTriage = insertedTriage;
  db._callUpdates = callUpdates;
  db._callWhereRaws = callWhereRaws;
  db._lockCalls = lockCalls;
  db._usedForUpdate = () => usedForUpdate;
  return db;
}

describe('card-pause-transcript-recovery (PCI-safe)', () => {
  describe('scrubPausedSupplementText + interrupted CVV & cross-utterance boundary scrubbing', () => {
    test('redacts CVV, expiry dates, spaced digits, and 3+ digit numbers while keeping short times', () => {
      const cvvOut = scrubPausedSupplementText('CVV is 411 and expiry 08/29');
      expect(cvvOut).not.toContain('411');
      expect(cvvOut).not.toContain('08/29');
      expect(scrubPausedSupplementText('digits 4 1 1 or 4242 or 12-27')).toBe('digits [redacted] or [redacted] or [redacted]');
      expect(scrubPausedSupplementText('12345 Synthetic Oak Ct Example FL 34000')).toBe('[redacted] Synthetic Oak Ct Example FL [redacted]');
      expect(scrubPausedSupplementText("Friday at 2:00 paying cash")).toBe("Friday at 2:00 paying cash");
      expect(scrubPausedSupplementText("Friday at 2 o'clock paying cash")).toBe("Friday at 2 o'clock paying cash");
    });

    test('P0 guard: redacts filler-interrupted numeric and spoken CVV / expiry codes', () => {
      const spokenInterrupted = scrubPausedSupplementText('CVV is four, uh, one one.');
      expect(spokenInterrupted).not.toMatch(/\bfour\b|\bone\b/i);
      const numericInterrupted = scrubPausedSupplementText('code is 4, um, 1 1');
      expect(numericInterrupted).not.toMatch(/[41]/);
      const dashEllipsis = scrubPausedSupplementText('four... wait... one — one');
      expect(dashEllipsis).not.toMatch(/\bfour\b|\bone\b/i);
      expect(scrubPausedSupplementText('Oh okay good enough, Friday at two')).toBe('Oh okay good enough, Friday at two');
    });

    test('P0 guard: fails closed when ambiguous card-detail speech appears in the pause window', async () => {
      const utterances = [
        { id: 'u1', speaker: 'caller', text: 'CVV is four, uh, one one.', pan_masked: false, spoken_at: '2026-12-16T21:11:30.000Z' },
      ];
      expect(hasCardDetailSpeech(utterances)).toBe(true);
      expect(hasCardDetailSpeech([
        { speaker: 'staff', text: 'What is the security code on the back of the card?' },
        { speaker: 'caller', text: 'Hold on, four' },
      ])).toBe(true);
      expect(hasCardDetailSpeech([
        { speaker: 'staff', text: 'What is the code on the back?' },
        { speaker: 'caller', text: 'Four, let me see, one one' },
      ])).toBe(true);
      expect(hasCardDetailSpeech([
        { speaker: 'caller', text: 'Four, let me see, one one' },
      ])).toBe(true);
      // Cross-utterance interrupted security code across adjacent caller utterances
      expect(hasCardDetailSpeech([
        { speaker: 'caller', text: 'The code is four' },
        { speaker: 'caller', text: 'Let me check, one one' },
      ])).toBe(true);
      expect(hasCardDetailSpeech([
        { speaker: 'staff', text: 'Do you want to put a credit card on file?' },
        { speaker: 'caller', text: 'No thanks, I will pay cash Friday at 2:00' },
      ])).toBe(false);

      const call = {
        id: 'call-cvv',
        status: 'completed',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 90,
        processing_token: 'tok-cvv',
        metadata: { ended_at: '2026-12-16T21:12:10.000Z', live_transcription: { stopped_at: '2026-12-16T21:12:12.000Z', card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } },
      };
      const db = makeDb(utterances, { freshCallRow: call });
      const res = await applyCardPauseRecovery({
        call, callSid: 'CA123', transcription: 'Agent: Hi', transcriptionProvenance: { metadata: {} }, procToken: 'tok-cvv', db, buildTriageItem, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(res.outcome.action).toBe('advisory_card');
      expect(res.outcome.reason).toBe('card_detail_speech_in_pause');
      expect(db._callUpdates).toHaveLength(0);
    });

    test('P0 guard: redacts split security codes across utterance boundaries including intervening staff turns', () => {
      const scrubbed = scrubRowsAcrossBoundaries([
        { speaker: 'caller', text: 'Four' },
        { speaker: 'staff', text: 'mm-hmm' },
        { speaker: 'caller', text: 'one one' },
      ]);
      expect(scrubbed[0]).toBe('[redacted]');
      expect(scrubbed[1]).toBe('mm-hmm');
      expect(scrubbed[2]).toBe('[redacted]');
      expect(scrubbed.join(' ')).not.toMatch(/\bfour\b|\bone\b/i);
    });
  });

  describe('PCI hard blocks, advisory + row lock, atomic merge, and terminal settlement gate', () => {
    test('blocks supplementation when ANY utterance has pan_masked=true, takes live-utterance + row lock, and files text-free advisory card', async () => {
      const utterances = [
        { id: 'u1', speaker: 'staff', text: 'I can take a credit card', pan_masked: false, spoken_at: '2026-12-16T21:11:18.000Z' },
        { id: 'u2', speaker: 'caller', text: 'Okay [card redacted] and cash', pan_masked: true, spoken_at: '2026-12-16T21:11:25.000Z' },
        { id: 'u3', speaker: 'caller', text: 'Friday at 2 o clock', pan_masked: false, spoken_at: '2026-12-16T21:11:45.000Z' },
      ];
      const call = {
        id: 'call-1',
        status: 'completed',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 90,
        processing_token: 'tok-1',
        metadata: {
          ended_at: '2026-12-16T21:12:10.000Z',
          live_transcription: {
            stopped_at: '2026-12-16T21:12:12.000Z',
            card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.929Z', resume_due_at: '2026-12-16T21:12:48.929Z', resumed_at: '2026-12-16T21:12:49.113Z', last_error_code: '21220' },
          },
        },
      };
      const db = makeDb(utterances, { freshCallRow: call });
      const res = await applyCardPauseRecovery({
        call, callSid: 'CA123', transcription: 'Agent: Hi, how can I help?', transcriptionProvenance: { metadata: {} }, procToken: 'tok-1', db, buildTriageItem, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(db._lockCalls).toEqual([['call_live_utterances:CA123']]);
      expect(db._usedForUpdate()).toBe(true);
      expect(res.outcome.action).toBe('advisory_card');
      expect(res.outcome.reason).toBe('pan_masked_in_live_utterances');
      expect(res.transcription).toBe('Agent: Hi, how can I help?');
      expect(db._callUpdates).toHaveLength(0);
      expect(db._insertedTriage).toHaveLength(1);
      const card = db._insertedTriage[0];
      expect(card.reason_code).toBe(CARD_PAUSE_TRIAGE_FLAG);
      expect(card.severity).toBe('advisory');
      expect(card.summary).not.toContain('Friday');
      expect(card.payload).not.toContain('Friday');
    });

    test('P0 guard: supplement write merges transcription_metadata atomically and fences pan_detected / quarantined_at in SQL', async () => {
      const utterances = [
        { id: 'u1', speaker: 'caller', text: 'Cash works Friday at 2:00', pan_masked: false, spoken_at: '2026-12-16T21:11:30.000Z' },
      ];
      const call = {
        id: 'call-merge',
        status: 'completed',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 90,
        processing_token: 'tok-m',
        metadata: { ended_at: '2026-12-16T21:12:10.000Z', live_transcription: { stopped_at: '2026-12-16T21:12:12.000Z', card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } },
      };
      const db = makeDb(utterances, { freshCallRow: call });
      const res = await applyCardPauseRecovery({
        call, callSid: 'CA123', transcription: 'Agent: Hi', transcriptionProvenance: { metadata: { provider: 'openai' } }, procToken: 'tok-m', db, buildTriageItem, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(res.outcome.action).toBe('supplemented');
      expect(db._usedForUpdate()).toBe(true);
      expect(db._callWhereRaws.join('\n')).toContain("pan_detected");
      expect(db._callWhereRaws.join('\n')).toContain("quarantined_at");
      expect(db._callUpdates[0].transcription_metadata.sql).toContain("COALESCE(transcription_metadata, '{}'::jsonb) || ?::jsonb");
    });

    test('P1 guard: honors live_transcription.pan_detected and preserves original transcription when pause cleared under lock', async () => {
      const staleCall = {
        id: 'call-live-pan',
        status: 'completed',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 90,
        metadata: { ended_at: '2026-12-16T21:12:10.000Z', live_transcription: { card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } },
      };
      const freshLivePan = {
        ...staleCall,
        processing_token: 'tok-lp',
        metadata: { ended_at: '2026-12-16T21:12:10.000Z', live_transcription: { pan_detected: true, card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } },
      };
      const dbPan = makeDb([{ id: 'u1', speaker: 'caller', text: 'Cash Friday', pan_masked: false, spoken_at: '2026-12-16T21:11:30.000Z' }], { freshCallRow: freshLivePan });
      const resPan = await applyCardPauseRecovery({
        call: staleCall, callSid: 'CA888', transcription: 'Agent: Hi', transcriptionProvenance: { metadata: {} }, procToken: 'tok-lp', db: dbPan, buildTriageItem, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(resPan.outcome.action).toBe('advisory_card');
      expect(resPan.outcome.reason).toBe('call_quarantined_or_pan_detected');
      expect(resPan.transcription).toBe('Agent: Hi');

      // Pause cleared between initial snapshot and locked re-read: action 'none' MUST preserve transcription!
      const freshCleared = {
        ...staleCall,
        processing_token: 'tok-clr',
        metadata: { ended_at: '2026-12-16T21:12:10.000Z', live_transcription: { card_pause: { pauses: 0, windows: [] } } },
      };
      const dbClr = makeDb([], { freshCallRow: freshCleared });
      const resClr = await applyCardPauseRecovery({
        call: staleCall, callSid: 'CA889', transcription: 'Agent: Valid recording text', transcriptionProvenance: { metadata: {} }, procToken: 'tok-clr', db: dbClr, buildTriageItem, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(resClr.outcome.action).toBe('none');
      expect(resClr.transcription).toBe('Agent: Valid recording text');
      expect(dbClr._insertedTriage).toHaveLength(0);
    });

    test('re-reads fresh quarantined_at under lock even if caller object was stale', async () => {
      const staleCall = {
        id: 'call-q',
        status: 'completed',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 90,
        metadata: { ended_at: '2026-12-16T21:12:10.000Z', live_transcription: { stopped_at: '2026-12-16T21:12:12.000Z', card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } },
      };
      const freshQuarantined = {
        ...staleCall,
        processing_token: 'tok-q',
        metadata: { ended_at: '2026-12-16T21:12:10.000Z', live_transcription: { stopped_at: '2026-12-16T21:12:12.000Z', quarantined_at: '2026-12-16T21:12:15.000Z', card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } },
      };
      const db = makeDb([{ id: 'u1', speaker: 'caller', text: 'Friday at 2', pan_masked: false, spoken_at: '2026-12-16T21:11:30.000Z' }], { freshCallRow: freshQuarantined });
      const res = await applyCardPauseRecovery({
        call: staleCall, callSid: 'CA999', transcription: 'Agent: Hi', transcriptionProvenance: { metadata: {} }, procToken: 'tok-q', db, buildTriageItem, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(res.outcome.action).toBe('advisory_card');
      expect(res.outcome.reason).toBe('call_quarantined_or_pan_detected');
      expect(db._callUpdates).toHaveLength(0);
    });

    test('P1 guard: refuses supplementation on in-progress call with zero duration even after 35s and early stopped_at', async () => {
      const utterances = [
        { id: 'u1', speaker: 'caller', text: 'Mid-call hold speech', pan_masked: false, spoken_at: '2026-12-16T21:11:05.000Z' },
      ];
      const db = makeDb(utterances);
      const inProgressCall = {
        id: 'call-in-progress',
        status: 'in-progress',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 0,
        metadata: { live_transcription: { stopped_at: '2026-12-16T21:11:00.000Z', card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:00.000Z', resume_due_at: '2026-12-16T21:12:30.000Z' } } },
      };
      const res = await recoverCardPauseTranscriptGap({
        call: inProgressCall, callSid: 'CA123', transcription: 'Agent: Hi', db, now: Date.parse('2026-12-16T21:11:15.000Z'),
      });
      expect(res.action).toBe('advisory_card');
      expect(res.reason).toBe('live_utterances_unsettled');
    });

    test('P1 guard: refuses supplementation before 15s settlement grace after terminal ended_at', async () => {
      const utterances = [{ id: 'u1', speaker: 'caller', text: 'Cash Friday', pan_masked: false, spoken_at: '2026-12-16T21:11:25.000Z' }];
      const db = makeDb(utterances);
      const justEnded = {
        id: 'call-grace',
        status: 'completed',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 60,
        metadata: { ended_at: '2026-12-16T21:11:40.000Z', live_transcription: { stopped_at: '2026-12-16T21:11:41.000Z', card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } },
      };
      const res = await recoverCardPauseTranscriptGap({
        call: justEnded, callSid: 'CA123', transcription: 'Agent: Hi', db, now: Date.parse('2026-12-16T21:11:50.000Z'),
      });
      expect(res.action).toBe('advisory_card');
      expect(res.reason).toBe('live_utterances_unsettled');
    });
  });

  describe('Edge cases, actual pause coverage, and unconditional groundingTools.parseTurns check', () => {
    test('P1 guard: post-resume slack speech does NOT falsely mark an empty pause window covered', async () => {
      const call = {
        id: 'call-post-resume',
        status: 'completed',
        created_at: '2026-12-16T21:10:00.000Z',
        duration_seconds: 240,
        metadata: {
          ended_at: '2026-12-16T21:14:00.000Z',
          live_transcription: {
            stopped_at: '2026-12-16T21:14:01.000Z',
            card_pause: {
              pauses: 1,
              windows: [{ paused_at: '2026-12-16T21:11:00.000Z', resume_due_at: '2026-12-16T21:12:30.000Z', resumed_at: '2026-12-16T21:12:30.000Z' }],
            },
          },
        },
      };
      // Utterance is at 21:12:33 — inside the +5s post-resume slack, NOT inside [21:11:00, 21:12:30]
      const db = makeDb([{ id: 'u1', speaker: 'caller', text: 'Sounds good', pan_masked: false, spoken_at: '2026-12-16T21:12:33.000Z' }]);
      const res = await recoverCardPauseTranscriptGap({
        call, callSid: 'CA123', transcription: 'Agent: Hi', db, now: Date.parse('2026-12-16T21:15:00.000Z'),
      });
      expect(res.action).toBe('supplemented');
      expect(res.partialCoverage).toBe(true);
      expect(res.metadataPatch.card_pause_uncovered_windows).toBe(1);
    });

    test('Edge case 1: second pause preserves first pause window and flags partial coverage if second window has no speech', async () => {
      let state = {};
      state = { ...state, ...appendPauseWindow(state, '2026-12-16T21:11:00.000Z', '2026-12-16T21:12:30.000Z') };
      state = { ...state, ...extendPauseWindow(state, '2026-12-16T21:12:40.000Z') };
      state = { ...state, ...closePauseWindow(state, '2026-12-16T21:12:40.000Z') };
      state = { ...state, ...appendPauseWindow(state, '2026-12-16T21:15:00.000Z', '2026-12-16T21:16:30.000Z'), pauses: 2, paused_at: '2026-12-16T21:15:00.000Z', resume_due_at: '2026-12-16T21:16:30.000Z', resumed_at: '2026-12-16T21:16:30.000Z' };
      state = { ...state, ...closePauseWindow(state, '2026-12-16T21:16:30.000Z') };

      const call = {
        id: 'call-e1',
        status: 'completed',
        created_at: '2026-12-16T21:10:00.000Z',
        duration_seconds: 500,
        processing_token: 'tok-e1',
        metadata: { ended_at: '2026-12-16T21:18:20.000Z', live_transcription: { stopped_at: '2026-12-16T21:18:20.000Z', card_pause: state } },
      };
      const dbPartial = makeDb([
        { id: 'u1', speaker: 'caller', text: 'First gap note', pan_masked: false, spoken_at: '2026-12-16T21:11:30.000Z' },
        { id: 'u2', speaker: 'caller', text: 'Middle audio already recorded', pan_masked: false, spoken_at: '2026-12-16T21:13:30.000Z' },
      ], { freshCallRow: call });
      const partialRes = await applyCardPauseRecovery({
        call, callSid: 'CA123', transcription: 'Agent: Intro', transcriptionProvenance: { metadata: {} }, procToken: 'tok-e1', db: dbPartial, buildTriageItem, now: Date.parse('2026-12-16T21:19:00.000Z'),
      });
      expect(partialRes.outcome.action).toBe('supplemented');
      expect(partialRes.outcome.partialCoverage).toBe(true);
      expect(dbPartial._insertedTriage).toHaveLength(1);
      expect(dbPartial._callUpdates[0].transcript_structured).toBeDefined();
    });

    test('Edge case 2 & 3 + P1 guard: recovers 21220 gap and groundingTools.parseTurns unconditionally ignores supplemental turns', async () => {
      const utterances = [
        { id: 'u1', speaker: 'staff', text: 'Are you paying with credit card?', pan_masked: false, spoken_at: '2026-12-16T21:11:16.000Z' },
        { id: 'u2', speaker: 'caller', text: 'No cash, Friday at 2:00, 12345 Synthetic Oak Ct 34000', pan_masked: false, spoken_at: '2026-12-16T21:11:55.000Z' },
      ];
      const db = makeDb(utterances);
      const call = {
        id: 'call-e2',
        status: 'completed',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 92,
        metadata: {
          ended_at: '2026-12-16T21:12:12.000Z',
          live_transcription: {
            stopped_at: '2026-12-16T21:12:12.000Z',
            card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.929Z', resume_due_at: '2026-12-16T21:12:48.929Z', resumed_at: '2026-12-16T21:12:49.113Z', last_error_code: '21220' },
          },
        },
      };
      const baseAudio = 'Agent: Hello\nCaller: Hi there';
      const res = await recoverCardPauseTranscriptGap({
        call, callSid: 'CA123', transcription: baseAudio, db, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(res.action).toBe('supplemented');
      expect(res.transcription).toContain('No cash, Friday at 2:00, [redacted] Synthetic Oak Ct [redacted]');
      expect(stripCardPauseSupplement(res.transcription)).toBe(baseAudio);
      // Unconditional assertion: supplemental turns must NEVER enter recording-only agreement grounding
      expect(typeof parseTurns).toBe('function');
      const parsed = parseTurns(res.transcription);
      expect(parsed).toHaveLength(2);
      expect(parsed.map((t) => t.text).join(' ')).not.toContain('Friday');
    });

    test('Edge case 5: utterances purged before processing files advisory review card', async () => {
      const db = makeDb([]);
      const call = {
        id: 'call-e5',
        status: 'completed',
        created_at: '2026-12-16T21:10:40.000Z',
        duration_seconds: 90,
        metadata: { ended_at: '2026-12-16T21:12:10.000Z', live_transcription: { stopped_at: '2026-12-16T21:12:12.000Z', card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } },
      };
      const res = await recoverCardPauseTranscriptGap({
        call, callSid: 'CA123', transcription: 'Agent: Hi', db, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(res.action).toBe('advisory_card');
      expect(res.reason).toBe('live_utterances_missing_or_purged');
    });

    test('definitely rejected first pause clears windows and pauses so hasCardPauseFired is false', () => {
      const s1 = { ...appendPauseWindow({}, '2026-12-16T21:11:18.000Z', '2026-12-16T21:12:48.000Z'), pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' };
      const cleared = { ...s1, ...dropUnlandedFirstPauseWindow(s1), paused_at: null };
      expect(cleared.windows).toEqual([]);
      expect(cleared.pauses).toBe(0);
      expect(hasCardPauseFired(cleared)).toBe(false);
    });

    test('P1 guards: Date timestamps preserve milliseconds, rejected re-pause 21220 does not reopen closed window, and pre-extraction quarantine check strips supplement', async () => {
      // Millisecond precision on JS Date objects returned by Postgres pg driver
      const msCall = {
        id: 'call-ms',
        status: 'completed',
        created_at: new Date('2026-12-16T21:10:40.000Z'),
        duration_seconds: 90,
        metadata: {
          ended_at: '2026-12-16T21:12:10.000Z',
          live_transcription: {
            card_pause: {
              pauses: 1,
              last_error_code: '21220',
              windows: [{ paused_at: '2026-12-16T21:11:18.100Z', resume_due_at: '2026-12-16T21:12:48.100Z', resumed_at: '2026-12-16T21:11:40.000Z' }],
            },
          },
        },
      };
      // Closed window without terminal_end must NOT be reopened to Infinity by a later rejected pause's last_error_code=21220
      const bounds = extractPauseWindows(msCall.metadata.live_transcription.card_pause, Date.parse('2026-12-16T21:12:10.000Z'));
      expect(bounds).toHaveLength(1);
      expect(Number.isFinite(bounds[0].actualEndMs)).toBe(true);

      // Utterance at 18.500ms as Date object must be inside pause starting at 18.100ms (not dropped to 18.000ms)
      const dbMs = makeDb([{ id: 'u1', speaker: 'caller', text: 'Cash works Friday', pan_masked: false, spoken_at: new Date('2026-12-16T21:11:18.500Z') }]);
      const msRes = await recoverCardPauseTranscriptGap({
        call: msCall, callSid: 'CAms', transcription: 'Agent: Hi', db: dbMs, now: Date.parse('2026-12-16T21:13:00.000Z'),
      });
      expect(msRes.action).toBe('supplemented');
      expect(msRes.partialCoverage).toBe(false);

      // Pre-extraction quarantine check strips supplement from in-memory transcript if late PAN landed
      const dbLatePan = makeDb([], { freshCallRow: { transcription_metadata: {}, metadata: { live_transcription: { pan_detected: true } } } });
      const cleaned = await stripSupplementIfQuarantined(dbLatePan, 'call-ms', msRes.transcription);
      expect(cleaned).toBe('Agent: Hi');
    });

    test('idempotent: skips calls that already contain the labelled pause supplement header', async () => {
      const db = makeDb([]);
      const call = { id: 'call-idem', metadata: { live_transcription: { card_pause: { pauses: 1, paused_at: '2026-12-16T21:11:18.000Z' } } } };
      const existing = `Agent: Hi\n\n${CARD_PAUSE_BLOCK_HEADER}\nCaller: Already appended`;
      const res = await recoverCardPauseTranscriptGap({ call, callSid: 'CA123', transcription: existing, db });
      expect(res.action).toBe('none');
      expect(db).not.toHaveBeenCalled();
    });
  });
});
