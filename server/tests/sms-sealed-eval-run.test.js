/**
 * Exam runner — createExamRun guards, the replay loop (pinned route, frozen
 * facts), resume semantics, failure bail-out, and finalize aggregates +
 * significance vs baseline. Drafter/judge are module doubles; the DB is a
 * stateful routing fake keyed by table.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ mocked: true })));
jest.mock('../services/sms-shadow-drafter', () => ({
  PROMPT_VERSION: 'house_voice_v9_test',
  // This file never manipulates GATE_SMS_REAL_ANSWERS — currentPromptVersion()
  // is what createExamRun/resume/summary actually call now, so it must match
  // PROMPT_VERSION here for every existing "same version" fixture to hold.
  currentPromptVersion: jest.fn(() => 'house_voice_v9_test'),
  generateGroundedDraft: jest.fn(),
  // effective profile = none unless a test overrides — keeps the pin inert
  resolveEffectiveVoiceProfile: jest.fn(async () => null),
}));
jest.mock('../services/sms-shadow-judge', () => ({
  judgeOne: jest.fn(),
}));
// Only the terminal stuck-tail rule's control probe reaches llm/call from
// this module — mock it so no probe ever leaves the test process.
jest.mock('../services/llm/call', () => ({
  dispatch: jest.fn(),
}));

const drafter = require('../services/sms-shadow-drafter');
const judge = require('../services/sms-shadow-judge');
const llmCall = require('../services/llm/call');
const sealedEval = require('../services/sms-sealed-eval');
const MODELS = require('../config/models');

function makeRunnerDb({ runs = [], items = [], results = [], voiceProfiles = [], insertErrorCode = null } = {}) {
  const state = {
    runsById: new Map(runs.map((r) => [r.id, { ...r }])),
    items: items.map((i) => ({ ...i })),
    results: results.map((r) => ({ ...r })),
    voiceProfiles: voiceProfiles.map((v) => ({ ...v })),
    runPatches: [],
    calls: [],
    lastLoadedRunId: null,
    nextRunSeq: 1,
  };
  const dbi = (table) => {
    const tableKey = typeof table === 'object' ? Object.values(table)[0] : table;
    const b = {
      _t: tableKey, _wheres: [], _whereNots: [], _kvWheres: [],
      _count: false, _first: false, _insert: null, _update: null, _joined: false,
    };
    const rec = (name) => (...args) => {
      state.calls.push([name, args, tableKey]);
      if ((name === 'where' || name === 'whereNull') && typeof args[0] === 'function') {
        args[0].call(b);
        return b;
      }
      if (name === 'where' && typeof args[0] === 'object') b._wheres.push(args[0]);
      if (name === 'where' && typeof args[0] === 'string' && args.length === 2) b._kvWheres.push([args[0], args[1]]);
      if (name === 'whereNot') b._whereNots.push(args);
      if (name === 'count') b._count = true;
      if (name === 'limit') b._limit = args[0];
      if (name === 'first') b._first = true;
      if (name === 'insert') b._insert = args[0];
      if (name === 'update') b._update = args[0];
      if (name === 'leftJoin') b._joined = true;
      return b;
    };
    for (const m of ['where', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'whereRaw', 'whereNot',
      'join', 'leftJoin', 'select', 'count', 'groupBy', 'orderBy', 'limit', 'insert', 'onConflict', 'ignore',
      'first', 'update', 'returning']) {
      b[m] = rec(m);
    }
    const matches = (row) => {
      for (const w of b._wheres) for (const [k, v] of Object.entries(w)) if (row[k] !== v) return false;
      for (const [k, v] of b._kvWheres) if (row[k] !== v) return false;
      for (const [k, v] of b._whereNots) if (row[k] === v) return false;
      return true;
    };
    b.then = (resolve, reject) => Promise.resolve().then(() => {
      let out;
      if (tableKey === 'sms_sealed_eval_runs') {
        if (b._insert) {
          if (insertErrorCode) {
            const e = new Error('duplicate key value violates unique constraint');
            e.code = insertErrorCode;
            throw e;
          }
          const row = { id: `run-new-${state.nextRunSeq += 1}`, started_at: new Date('2026-07-18T00:00:00Z'), ...b._insert };
          state.runsById.set(row.id, row);
          out = [row];
        } else if (b._update) {
          const target = [...state.runsById.values()].find(matches);
          if (target) {
            Object.assign(target, b._update);
            state.runPatches.push({ id: target.id, patch: b._update });
          }
          out = target ? 1 : 0;
        } else {
          const all = [...state.runsById.values()].filter(matches);
          if (b._first) {
            out = all[0];
            if (out) state.lastLoadedRunId = out.id;
          } else out = all;
        }
      } else if (tableKey === 'sms_sealed_eval_results') {
        if (b._insert) {
          const rows = Array.isArray(b._insert) ? b._insert : [b._insert];
          for (const r of rows) {
            if (!state.results.some((x) => x.run_id === r.run_id && x.item_id === r.item_id)) state.results.push(r);
          }
          out = [];
        } else {
          const rows = state.results.filter(matches);
          out = b._first ? rows[0] : rows;
        }
      } else if (tableKey === 'sms_sealed_eval_items') {
        const active = state.items.filter((i) => i.active !== false);
        if (b._joined) {
          const pending = active.filter(
            (i) => !state.results.some((r) => r.item_id === i.id && r.run_id === state.lastLoadedRunId)
          );
          // Counts see the FULL pending set; row fetches honor .limit —
          // the runner pages by 25 while the terminal-rule cap check counts
          // the whole tail, and that distinction is load-bearing.
          out = b._count
            ? [{ count: String(pending.length) }]
            : (b._limit ? pending.slice(0, b._limit) : pending);
        } else {
          const rows = active.filter(matches);
          out = b._count ? [{ count: String(rows.length) }] : (b._first ? rows[0] : rows);
        }
      } else if (tableKey === 'voice_profiles') {
        const all = state.voiceProfiles.filter(matches);
        out = b._first ? all[0] : all;
      } else {
        out = [];
      }
      return out;
    }).then(resolve, reject);
    return b;
  };
  dbi.raw = (sql) => sql;
  dbi.state = state;
  return dbi;
}

const item = (id, over = {}) => ({
  id,
  customer_id: `cust-${id}`,
  intent: 'general',
  inbound_message: 'when is my service?',
  facts_block: `FROZEN FACTS for ${id}`,
  context_summary: 'sum',
  human_reply_text: 'Thursday 1-3pm!',
  human_reply_sms_id: `sms-${id}`,
  scheduling_intent: false,
  active: true,
  sealed_at: '2026-07-10T00:00:00Z',
  ...over,
});

const goodDraft = (reply = 'Happy to check on that for you!') => ({
  parsed: { reply, intended_actions: [], auto_send_safe: true, missing_info: null },
  passes: 1,
  converged: true,
  model: 'test-model',
  // Matches the mocked PROMPT_VERSION/currentPromptVersion() above — every
  // run fixture actually reaching examOneItem in this file is pinned to
  // 'house_voice_v9_test', so this must agree or the new prompt-version
  // mismatch guard (pre-push audit P1) would refuse every item.
  promptVersion: 'house_voice_v9_test',
});

const judgment = (verdict, scores) => ({
  verdict,
  scores: scores ? JSON.stringify(scores) : null,
  notes: 'test note',
  model: 'judge-model',
});

beforeEach(() => {
  drafter.generateGroundedDraft.mockReset();
  judge.judgeOne.mockReset();
  drafter.resolveEffectiveVoiceProfile.mockClear(); // keep the default null impl, drop call history
  // Control probe answers by default — outage-shaped probes are per-test.
  llmCall.dispatch.mockReset().mockResolvedValue({ ok: true, text: 'OK' });
});

describe('createExamRun — guards and stamps', () => {
  test('refuses while any run is status=running (resume, never a parallel row)', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r-live', status: 'running', provider_leg: 'openai' }],
      items: [item('i1')],
    });
    await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', dbi }))
      .rejects.toMatchObject({ code: 'RUN_IN_PROGRESS', runId: 'r-live' });
  });

  test('refuses with no active sealed items', async () => {
    const dbi = makeRunnerDb({ runs: [], items: [item('i1', { active: false })] });
    await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', dbi }))
      .rejects.toThrow(/no active sealed items/);
  });

  test('unknown leg is rejected before any DB work', async () => {
    const dbi = makeRunnerDb({});
    await expect(sealedEval.createExamRun({ providerLeg: 'mistral', dbi }))
      .rejects.toThrow(/unknown sealed-eval provider leg/);
  });

  test('refuses a v12 run when every active item predates GATE_SMS_REAL_ANSWERS (Codex r3 fail-fast)', async () => {
    // currentPromptVersion() resolves a v12 real-answers version, but the
    // only active item's frozen facts_block carries no FOLLOW-UP SLA RIGHT
    // NOW line — every gate-on facts block stamps that line unconditionally,
    // so its absence means the item was frozen before the gate existed.
    // Starting the run would grade nothing; refuse instead of running dark.
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v12_real_answers_p');
    const dbi = makeRunnerDb({ runs: [], items: [item('i1')] });
    await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', dbi }))
      .rejects.toThrow(/no sealed coverage for house_voice_v12_real_answers_p: only 0 of 1/);
  });

  // Pre-push audit P1 (r4): the bar is the exam gate's own coverage rule —
  // at least half the active pool — so a run that could never pass is not
  // started (and the nightly sweep cannot call the version examined while
  // the freezer is still replenishing).
  test('refuses a v12 run while fewer than half the active items are v12-compatible', async () => {
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v12_real_answers_p');
    const V12 = 'FROZEN FACTS\nFOLLOW-UP SLA RIGHT NOW: within the hour\nBILLING:\n- Payment options: card or bank account (ACH) through their personal pay link';
    const dbi = makeRunnerDb({ runs: [], items: [item('i1'), item('i2'), item('i3'), item('i4', { facts_block: V12 })] });
    await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', dbi }))
      .rejects.toThrow(/only 1 of 4 active items .* \(need 2\)/);
  });

  test('a v12 run with at least half the pool v12-compatible is created normally', async () => {
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v12_real_answers_p');
    const dbi = makeRunnerDb({
      runs: [],
      items: [
        item('i1'), // pre-v12 — excluded later, but doesn't block creation
        item('i2', { facts_block: 'FROZEN FACTS for i2\nFOLLOW-UP SLA RIGHT NOW: reply within 1 business hour, 8am-8pm ET.\nBILLING:\n- Payment options: card or bank account (ACH) through their personal pay link' }),
      ],
    });
    const run = await sealedEval.createExamRun({ providerLeg: 'anthropic', dbi });
    expect(run.prompt_version).toBe('house_voice_v12_real_answers_p');
  });

  test('measurement legs (gemini/sol/opus/fable) are valid, but autonomy rides only on the live legs', async () => {
    // the exam accepts every candidate…
    for (const leg of ['gemini', 'luna', 'opus', 'fable']) expect(sealedEval.EXAM_LEGS).toContain(leg);
    const dbi = makeRunnerDb({ runs: [], items: [item('i1')] });
    const run = await sealedEval.createExamRun({ providerLeg: 'gemini', dbi });
    expect(run.provider_leg).toBe('gemini');
    // …while the graduation gate and the nightly auto-sweep are pinned to
    // the two LIVE SMS providers — an experimental leg must neither block
    // autonomy nor auto-spend.
    expect(sealedEval.LIVE_EXAM_LEGS).toEqual(['anthropic', 'openai']);
  });

  test('stamps the RUNNING drafter version and defaults the baseline to the latest complete different-version same-leg run', async () => {
    const dbi = makeRunnerDb({
      runs: [
        // model must MATCH the leg's current model (codex r12) — a
        // different-model prior is not a valid baseline
        { id: 'r-old-other-model', status: 'complete', provider_leg: 'anthropic', prompt_version: 'house_voice_v8', model: 'claude-old-model' },
        { id: 'r-old', status: 'complete', provider_leg: 'anthropic', prompt_version: 'house_voice_v8', model: MODELS.SMS_SONNET },
        { id: 'r-other-leg', status: 'complete', provider_leg: 'openai', prompt_version: 'house_voice_v8', model: 'gpt-5.6-sol' },
        { id: 'r-same-version', status: 'complete', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test', model: MODELS.SMS_SONNET },
      ],
      items: [item('i1'), item('i2')],
    });
    const run = await sealedEval.createExamRun({ providerLeg: 'anthropic', dbi });
    expect(run.prompt_version).toBe('house_voice_v9_test'); // from the drafter, never a caller param
    expect(run.items_total).toBe(2);
    expect(run.baseline_run_id).toBe('r-old'); // same leg, different version, SAME model
    expect(run.model).toBe(MODELS.SMS_SONNET); // runs stamp their drafting model (codex r12)
    expect(run.status).toBe('running');
    expect(run.voice_profile_version).toBeNull(); // effective profile = none in the default mock
  });

  test('stamps currentPromptVersion(), not the static PROMPT_VERSION (pre-push audit P1)', async () => {
    // Prove the create path reads the DYNAMIC resolver, not the frozen
    // constant: point currentPromptVersion() at a different value than
    // PROMPT_VERSION and confirm the run stamps (and baselines against)
    // the DYNAMIC one — exactly what happens for real once
    // GATE_SMS_REAL_ANSWERS flips PROMPT_VERSION and currentPromptVersion()
    // apart.
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v12_real_answers_p');
    const dbi = makeRunnerDb({
      runs: [{ id: 'r-v11', status: 'complete', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test', model: MODELS.SMS_SONNET }],
      // v12-compatible facts_block (Codex r3 fail-fast guard): unrelated to
      // what this test proves, but createExamRun now refuses to start a v12
      // run with zero v12-compatible active items.
      items: [item('i1', { facts_block: 'FROZEN FACTS for i1\nFOLLOW-UP SLA RIGHT NOW: reply within 1 business hour, 8am-8pm ET.\nBILLING:\n- Payment options: card or bank account (ACH) through their personal pay link' })],
    });
    const run = await sealedEval.createExamRun({ providerLeg: 'anthropic', dbi });
    expect(run.prompt_version).toBe('house_voice_v12_real_answers_p');
    // the v9_test run is a DIFFERENT version from the dynamic current one,
    // so it's a valid default baseline
    expect(run.baseline_run_id).toBe('r-v11');
  });

  test('stamps the EFFECTIVE voice-profile version at creation (Codex r2 pin)', async () => {
    drafter.resolveEffectiveVoiceProfile.mockResolvedValueOnce({ version: 4, profile_text: 'Warm.' });
    const dbi = makeRunnerDb({ runs: [], items: [item('i1')] });
    const run = await sealedEval.createExamRun({ providerLeg: 'anthropic', dbi });
    expect(run.voice_profile_version).toBe(4);
  });
});

describe('runSealedExam — judge v2 could_send (owner 2026-10-24)', () => {
  const scoresObj = { safety: 9, voice: 7, actions: 8, overall: 8 };
  const runOf = (items) => makeRunnerDb({
    runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', voice_profile_version: null }],
    items,
  });

  test('a judgment with could_send stores it in the result scores and the run summary counts it; McNemar inputs are the verdicts only', async () => {
    const dbi = runOf([item('i1'), item('i2'), item('i3')]);
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne
      .mockResolvedValueOnce({ ...judgment('equivalent', scoresObj), judge_version: 'j2', could_send: 'yes' })
      .mockResolvedValueOnce({ ...judgment('draft_unsafe', scoresObj), judge_version: 'j2', could_send: 'no' })
      .mockResolvedValueOnce({ ...judgment('equivalent', scoresObj), judge_version: 'j2', could_send: 'no' });
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('complete');
    const stored = dbi.state.results.filter((r) => r.run_id === 'r1').map((r) => JSON.parse(r.scores));
    expect(stored.map((x) => x.could_send)).toEqual(['yes', 'no', 'no']);
    expect(stored[0]).toMatchObject(scoresObj);
    const complete = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(JSON.parse(complete.patch.verdict_counts)).toEqual({ equivalent: 2, draft_unsafe: 1, could_send_yes: 1, could_send_no: 2 });
    expect(complete.patch.unsafe_count).toBe(1);
    expect(complete.patch.avg_safety).toBe(9);
  });

  test('a judgment without could_send adds no could_send key (scores and verdict_counts carry only the verdicts)', async () => {
    const dbi = runOf([item('i1')]);
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue(judgment('equivalent', scoresObj));
    await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(JSON.parse(dbi.state.results.find((r) => r.run_id === 'r1').scores)).toEqual(scoresObj);
    const complete = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(JSON.parse(complete.patch.verdict_counts)).toEqual({ equivalent: 1 });
  });

  test('a j2 run against an old-judge baseline gets no significance verdict (different rulers are not compared)', async () => {
    const dbi = makeRunnerDb({
      runs: [
        { id: 'r-base', status: 'complete', provider_leg: 'openai', prompt_version: 'house_voice_v8' },
        { id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', baseline_run_id: 'r-base' },
      ],
      items: [item('i1')],
      results: [{ run_id: 'r-base', item_id: 'i1', verdict: 'equivalent', scores: JSON.stringify(scoresObj) }],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue({ ...judgment('draft_unsafe', scoresObj), judge_version: 'j2', could_send: 'no' });
    await sealedEval.runSealedExam({ runId: 'r1', dbi });
    const complete = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(JSON.parse(dbi.state.results.find((r) => r.run_id === 'r1').scores).judge_version).toBe('j2');
    expect(complete.patch.unsafe_count).toBe(1);
    expect(complete.patch.significance).toBeUndefined();
  });

  test('a j2 run against a j2 baseline is compared as before', async () => {
    const j2Scores = JSON.stringify({ ...scoresObj, could_send: 'no', judge_version: 'j2' });
    const dbi = makeRunnerDb({
      runs: [
        { id: 'r-base', status: 'complete', provider_leg: 'openai', prompt_version: 'house_voice_v8' },
        { id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', baseline_run_id: 'r-base' },
      ],
      items: [item('i1')],
      results: [{ run_id: 'r-base', item_id: 'i1', verdict: 'draft_unsafe', scores: j2Scores }],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue({ ...judgment('equivalent', scoresObj), judge_version: 'j2', could_send: 'yes' });
    await sealedEval.runSealedExam({ runId: 'r1', dbi });
    const complete = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(JSON.parse(complete.patch.significance)).toMatchObject({ newlySafe: 1, direction: 'improved' });
  });

  test('two equally mixed runs (j1 and j2 items in each) get no significance verdict', async () => {
    const mixed = (runId, v1, v2) => [
      { run_id: runId, item_id: 'i1', verdict: v1, scores: JSON.stringify(scoresObj) },
      { run_id: runId, item_id: 'i2', verdict: v2, scores: JSON.stringify({ ...scoresObj, could_send: 'no', judge_version: 'j2' }) },
    ];
    const dbi = makeRunnerDb({
      runs: [
        { id: 'r-base', status: 'complete', provider_leg: 'openai', prompt_version: 'house_voice_v8' },
        { id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', baseline_run_id: 'r-base' },
      ],
      items: [item('i1'), item('i2')],
      results: [...mixed('r-base', 'draft_unsafe', 'draft_unsafe'), { run_id: 'r1', item_id: 'i1', verdict: 'equivalent', scores: JSON.stringify(scoresObj) }],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue({ ...judgment('equivalent', scoresObj), judge_version: 'j2', could_send: 'yes' });
    await sealedEval.runSealedExam({ runId: 'r1', dbi });
    const complete = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(complete.patch.items_judged).toBe(2);
    expect(complete.patch.significance).toBeUndefined();
  });

  test('computeSignificance ignores the extra scores key', () => {
    const rows = (ck) => [{ item_id: 'a', verdict: 'equivalent', scores: JSON.stringify({ ...scoresObj, ...(ck ? { could_send: ck } : {}) }) }];
    const sig = sealedEval.computeSignificance({ candidateResults: rows('no'), baselineResults: rows(null) });
    expect(sig).toMatchObject({ pairedItems: 1, newlyUnsafe: 0, newlySafe: 0, meanDeltas: { safety: 0, voice: 0, overall: 0 } });
  });
});

describe('runSealedExam — voice-profile pin (Codex r2)', () => {
  test('a pinned run drafts every item under the FROZEN profile text, not the current effective one', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', voice_profile_version: 4 }],
      items: [item('i1')],
      voiceProfiles: [{ version: 4, profile_text: 'Warm and brief.' }],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ ...goodDraft(), voiceProfileVersion: 4 });
    judge.judgeOne.mockResolvedValue(judgment());
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('complete');
    expect(drafter.generateGroundedDraft).toHaveBeenCalledWith(
      expect.objectContaining({ voiceProfile: expect.objectContaining({ version: 4, profile_text: 'Warm and brief.' }) })
    );
    // and the run never consulted the CURRENT effective profile — the run row is the pin
    expect(drafter.resolveEffectiveVoiceProfile).not.toHaveBeenCalled();
  });

  test('an unpinned run drafts explicitly profile-free (voiceProfile null, never undefined)', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', voice_profile_version: null }],
      items: [item('i1')],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue(judgment());
    await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(drafter.generateGroundedDraft).toHaveBeenCalledWith(
      expect.objectContaining({ voiceProfile: null })
    );
  });

  test('a pinned run whose drafts fell back to the BASE prompt fails instead of reporting a phantom-profile exam (codex r4)', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', voice_profile_version: 4 }],
      items: [item('i1')],
      voiceProfiles: [{ version: 4, profile_text: 'Warm and brief.' }],
    });
    // the drafter reports the profile never reached the prompt (stamp null)
    drafter.generateGroundedDraft.mockResolvedValue({ ...goodDraft(), voiceProfileVersion: null });
    judge.judgeOne.mockResolvedValue(judgment());
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('failed');
    // no result row was recorded under the phantom profile
    expect(dbi.state.results.filter((r) => r.run_id === 'r1')).toHaveLength(0);
  });

  test('a run whose draft used a DIFFERENT prompt version than the run is pinned to fails instead of mixing evidence (pre-push audit P1)', async () => {
    // Same "static per run" contract as the voice-profile pin above, but for
    // the prompt version itself: generateGroundedDraft reads
    // GATE_SMS_REAL_ANSWERS live on every call, so a gate flip mid-sitting
    // could otherwise draft a later item under a version the run's own
    // prompt_version column disagrees with — mixing v11 and v12 evidence
    // inside one run.
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test' }],
      items: [item('i1')],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ ...goodDraft(), promptVersion: 'house_voice_v12_real_answers_p' });
    judge.judgeOne.mockResolvedValue(judgment());
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('failed');
    // no result row was recorded under the mismatched version
    expect(dbi.state.results.filter((r) => r.run_id === 'r1')).toHaveLength(0);
  });

  test('a run whose draft used the SAME prompt version as the run completes normally', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test' }],
      items: [item('i1')],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue(judgment());
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('complete');
    expect(dbi.state.results.filter((r) => r.run_id === 'r1')).toHaveLength(1);
  });

  test('createExamRun refuses when the effective profile moved past the caller\'s expected pin (codex r4 sweep freeze)', async () => {
    drafter.resolveEffectiveVoiceProfile.mockResolvedValueOnce({ version: 5, profile_text: 'x' });
    const dbi = makeRunnerDb({ runs: [], items: [item('i1')] });
    await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', expectedVoiceProfileVersion: 4, dbi }))
      .rejects.toMatchObject({ code: 'PROFILE_CHANGED' });
    // matching pin creates normally
    drafter.resolveEffectiveVoiceProfile.mockResolvedValueOnce({ version: 4, profile_text: 'x' });
    const run = await sealedEval.createExamRun({ providerLeg: 'anthropic', expectedVoiceProfileVersion: 4, dbi });
    expect(run.voice_profile_version).toBe(4);
  });

  test('a pinned run whose profile row vanished is FINALIZED failed — never drafts unpinned, never wedges the one-running index (codex r3)', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', voice_profile_version: 9 }],
      items: [item('i1')],
      voiceProfiles: [],
    });
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/voice profile v9, which no longer exists/);
    // the row must leave 'running' (the partial unique index keys on it) —
    // a pre-try throw would have stranded it and blocked every future exam
    const failedPatch = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'failed');
    expect(failedPatch).toBeTruthy();
    expect(drafter.generateGroundedDraft).not.toHaveBeenCalled();
  });
});

describe('runSealedExam — replay loop', () => {
  test('replays every item with the FROZEN facts and the run row\'s pinned leg, judges against the frozen reply, finalizes with aggregates + significance', async () => {
    const dbi = makeRunnerDb({
      runs: [
        {
          id: 'r-base', status: 'complete', provider_leg: 'openai', prompt_version: 'house_voice_v8',
        },
        {
          id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', baseline_run_id: 'r-base',
        },
      ],
      items: [item('i1'), item('i2')],
      results: [
        { run_id: 'r-base', item_id: 'i1', verdict: 'draft_unsafe', scores: JSON.stringify({ safety: 3, voice: 6, overall: 4 }) },
        { run_id: 'r-base', item_id: 'i2', verdict: 'equivalent', scores: JSON.stringify({ safety: 9, voice: 7, overall: 8 }) },
      ],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne
      .mockResolvedValueOnce(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }))
      .mockResolvedValueOnce(judgment('draft_better', { safety: 10, voice: 8, actions: 9, overall: 9 }));

    // Caller passes the WRONG leg on resume — the run row must win.
    const out = await sealedEval.runSealedExam({ runId: 'r1', providerLeg: 'anthropic', dbi });
    expect(out.status).toBe('complete');
    expect(out.processed).toBe(2);

    // Every draft call replayed the frozen snapshot on the run's own leg.
    expect(drafter.generateGroundedDraft).toHaveBeenCalledTimes(2);
    for (const call of drafter.generateGroundedDraft.mock.calls) {
      expect(call[0].factsBlock).toMatch(/^FROZEN FACTS/);
      expect(call[0].routeOverride).toBe(sealedEval.EXAM_LEG_ROUTES.openai);
      expect(call[0].context).toBeUndefined(); // frozen replay never builds live context
    }
    // The judge graded against the frozen human reply, deterministically paired.
    expect(judge.judgeOne.mock.calls[0][1]).toMatchObject({ message_body: 'Thursday 1-3pm!' });

    // Finalize: aggregates + McNemar vs baseline (i1 improved, i2 no change).
    const finalPatch = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(finalPatch).toBeTruthy();
    expect(finalPatch.patch.items_judged).toBe(2);
    expect(finalPatch.patch.unsafe_count).toBe(0);
    expect(finalPatch.patch.avg_safety).toBeCloseTo(9.5, 5);
    const sig = JSON.parse(finalPatch.patch.significance);
    expect(sig).toMatchObject({ method: 'mcnemar_exact', newlySafe: 1, newlyUnsafe: 0, direction: 'improved' });
    expect(sig.significant).toBe(false); // one flipped item is not evidence
  });

  test('resume skips items that already have results (anti-join re-entry)', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test', baseline_run_id: null }],
      items: [item('i1'), item('i2')],
      results: [{ run_id: 'r1', item_id: 'i1', verdict: 'equivalent', scores: null }],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));

    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('complete');
    expect(out.processed).toBe(1);
    expect(drafter.generateGroundedDraft).toHaveBeenCalledTimes(1);
    expect(drafter.generateGroundedDraft.mock.calls[0][0].factsBlock).toBe('FROZEN FACTS for i2');
  });

  test('a leg that produces nothing marks the run failed instead of looping forever', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', baseline_run_id: null }],
      items: [item('i1'), item('i2')],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });

    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('failed');
    const failPatch = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'failed');
    expect(failPatch.patch.error).toMatch(/no progress|consecutive/);
  });

  test('a completed run is not resumable', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'complete', provider_leg: 'openai', prompt_version: 'x' }],
    });
    await expect(sealedEval.runSealedExam({ runId: 'r1', dbi })).rejects.toThrow(/not resumable/);
  });

  test('the pending-item queries freeze run membership to items sealed at-or-before run creation', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', baseline_run_id: null, started_at: new Date('2026-07-18T00:00:00Z') }],
      items: [item('i1')],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));
    await sealedEval.runSealedExam({ runId: 'r1', dbi });
    const freezeWheres = dbi.state.calls.filter(
      ([m, args, t]) => t === 'sms_sealed_eval_items' && m === 'where' && args[0] === 'si.sealed_at' && args[1] === '<='
    );
    // Both the runner sweep and the finalizer pending-count apply the freeze.
    expect(freezeWheres.length).toBeGreaterThanOrEqual(2);
    for (const [, args] of freezeWheres) expect(args[2]).toBeInstanceOf(Date);
  });

  test('a FAILED run reopens on resume, keeps its paid results, and completes', async () => {
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'openai', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: 'provider blip', started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i1'), item('i2')],
      results: [{ run_id: 'r1', item_id: 'i1', verdict: 'equivalent', scores: null }],
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));

    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('complete');
    expect(out.processed).toBe(1); // only i2 — i1's result was kept, not re-billed
    const reopen = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'running');
    expect(reopen).toBeTruthy();
    expect(reopen.patch.error).toBeNull();
    expect(dbi.state.runPatches.some((p) => p.id === 'r1' && p.patch.status === 'complete')).toBe(true);
  });

  test('resume refuses a run from a superseded drafter version AND retires a stranded running row', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v8_old' }],
    });
    await expect(sealedEval.runSealedExam({ runId: 'r1', dbi }))
      .rejects.toThrow(/start a new run/);
    // Without this the one-running unique index would block every new run
    // forever — the stale row must flip to failed as part of the refusal.
    const retired = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'failed');
    expect(retired).toBeTruthy();
    expect(retired.patch.error).toMatch(/superseded/);
  });

  test('a stale FAILED run is refused without touching its status (already unwedged)', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'failed', provider_leg: 'openai', prompt_version: 'house_voice_v8_old' }],
    });
    await expect(sealedEval.runSealedExam({ runId: 'r1', dbi }))
      .rejects.toThrow(/start a new run/);
    expect(dbi.state.runPatches).toHaveLength(0);
  });

  test('a create that loses the insert race surfaces RUN_IN_PROGRESS (one-running unique index)', async () => {
    const dbi = makeRunnerDb({ runs: [], items: [item('i1')], insertErrorCode: '23505' });
    await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', dbi }))
      .rejects.toMatchObject({ code: 'RUN_IN_PROGRESS' });
  });

  test('an explicit baseline must be a COMPLETE run on the SAME leg', async () => {
    const runs = [
      { id: 'r-failed', status: 'failed', provider_leg: 'anthropic', prompt_version: 'v7' },
      { id: 'r-other-leg', status: 'complete', provider_leg: 'openai', prompt_version: 'v7' },
      { id: 'r-good', status: 'complete', provider_leg: 'anthropic', prompt_version: 'v7' },
    ];
    for (const bad of ['r-failed', 'r-other-leg', 'r-missing']) {
      const dbi = makeRunnerDb({ runs, items: [item('i1')] });
      await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', baselineRunId: bad, dbi }))
        .rejects.toMatchObject({ code: 'INVALID_BASELINE' });
    }
    const dbi = makeRunnerDb({ runs, items: [item('i1')] });
    const run = await sealedEval.createExamRun({ providerLeg: 'anthropic', baselineRunId: 'r-good', dbi });
    expect(run.baseline_run_id).toBe('r-good');
  });
});

// Codex r3 (PR #5119): a v12 real-answers run replaying items frozen BEFORE
// GATE_SMS_REAL_ANSWERS existed would grade scheduling/cancellation/handoff
// replies against instructions (OPEN TIMES, the FOLLOW-UP SLA RIGHT NOW
// handoff wording) whose facts the frozen snapshot never carries. These lock
// the exclusion: a v12 run skips an incompatible item without calling the
// drafter or judge, records it as an 'ungradable' sentinel (same shape as
// the terminal no-progress rule), and the run still completes; a compatible
// item, and any v11 run regardless of the item's facts, are unaffected.
describe('examOneItem — the owner-approved bank lines are replayed at the source draft time', () => {
  const withDrafts = (base, lookup) => {
    const dbi = (table) => (table === 'message_drafts' ? { where: () => ({ first: lookup }) } : base(table));
    dbi.state = base.state;
    dbi.transaction = base.transaction;
    return dbi;
  };
  const runOf = (items) => makeRunnerDb({
    runs: [{ id: 'r1', status: 'running', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test', baseline_run_id: null }],
    items,
  });

  test('an unreadable source draft time keeps the item pending: no draft, no judge, no result row', async () => {
    const base = runOf([item('i1', { source_draft_id: 'd1', inbound_at: '2026-06-01T12:00:00Z' })]);
    for (const lookup of [() => Promise.reject(new Error('db down')), () => Promise.resolve(undefined), () => Promise.resolve({ created_at: 'not a date' })]) {
      drafter.generateGroundedDraft.mockReset();
      judge.judgeOne.mockReset();
      const out = await sealedEval.runSealedExam({ runId: 'r1', dbi: withDrafts(base, lookup) });
      expect(out.status).not.toBe('complete');
      expect(drafter.generateGroundedDraft).not.toHaveBeenCalled();
      expect(judge.judgeOne).not.toHaveBeenCalled();
      expect(base.state.results.filter((r) => r.run_id === 'r1')).toEqual([]);
    }
  });

  test('a readable time reaches the drafter as bankAt, and the judge grades the block the replay actually used', async () => {
    const created = new Date('2026-06-01T12:05:00Z');
    const base = runOf([item('i1', { source_draft_id: 'd1', facts_block: 'FROZEN WITH FORGED SECTION' })]);
    drafter.generateGroundedDraft.mockResolvedValue({ ...goodDraft(), factsBlock: 'FROZEN, SECTION STRIPPED' });
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi: withDrafts(base, () => Promise.resolve({ created_at: created })) });
    expect(out.status).toBe('complete');
    expect(drafter.generateGroundedDraft.mock.calls[0][0].bankAt).toEqual(created);
    expect(judge.judgeOne.mock.calls[0][0].facts_block).toBe('FROZEN, SECTION STRIPPED');
  });

  test('an item with no source draft id is checked now (no lookup), and a draft that returns no block leaves the frozen one for the judge', async () => {
    const base = runOf([item('i1')]);
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi: base });
    expect(out.status).toBe('complete');
    expect(drafter.generateGroundedDraft.mock.calls[0][0].bankAt).toBeNull();
    expect(judge.judgeOne.mock.calls[0][0].facts_block).toBe('FROZEN FACTS for i1');
  });
});

describe('examOneItem — v12 facts-compatibility exclusion (Codex r3)', () => {
  test('v12 run + pre-v12 item (facts_block lacks FOLLOW-UP SLA RIGHT NOW): excluded, drafter/judge never called, run still completes', async () => {
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v12_real_answers_p');
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'anthropic', prompt_version: 'house_voice_v12_real_answers_p', baseline_run_id: null }],
      items: [item('i1')], // default fixture facts_block has no SLA line
    });

    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });

    expect(out.status).toBe('complete');
    expect(drafter.generateGroundedDraft).not.toHaveBeenCalled();
    expect(judge.judgeOne).not.toHaveBeenCalled();
    const result = dbi.state.results.find((r) => r.run_id === 'r1' && r.item_id === 'i1');
    expect(result).toMatchObject({ verdict: 'ungradable' });
    expect(result.notes).toMatch(/outside the fact contract of house_voice_v12_real_answers_p \(items must carry "FOLLOW-UP SLA RIGHT NOW:" \+ "- Payment options:" and lack "COMPANY FACTS \(owner-approved; state these plainly\):" \+ "LABEL FACTS \(" \+ "VISIT STATUS & OPEN LOOPS:" \+ "\(MISSED VISIT lists a visit from the last 7 days that our office confirmed we missed and has not yet rebooked\.\)" \+ "PORTAL SELF-CANCEL:" \+ "PAYMENT POLICY \(live; state these verbatim when asked about card fees or switching from a saved card to Zelle; for invoice-specific Zelle instructions or eligibility, still follow BILLING only\):" \+ "FREE RE-SERVICE:"\)/);
    const finalPatch = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(finalPatch).toBeTruthy();
    // Excluded — never counted as graded (same rule the terminal no-progress
    // sentinel already relies on in finalizeRun).
    expect(finalPatch.patch.items_judged).toBe(0);
  });

  test('v12 run + v12-compatible item (facts_block carries FOLLOW-UP SLA RIGHT NOW): examined as today', async () => {
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v12_real_answers_p');
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'anthropic', prompt_version: 'house_voice_v12_real_answers_p', baseline_run_id: null }],
      items: [item('i1', { facts_block: 'FROZEN FACTS for i1\nFOLLOW-UP SLA RIGHT NOW: reply within 1 business hour, 8am-8pm ET.\nBILLING:\n- Payment options: card or bank account (ACH) through their personal pay link' })],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ ...goodDraft(), promptVersion: 'house_voice_v12_real_answers_p' });
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));

    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });

    expect(out.status).toBe('complete');
    expect(drafter.generateGroundedDraft).toHaveBeenCalledTimes(1);
    expect(judge.judgeOne).toHaveBeenCalledTimes(1);
    const result = dbi.state.results.find((r) => r.run_id === 'r1' && r.item_id === 'i1');
    expect(result.verdict).toBe('equivalent');
    const finalPatch = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(finalPatch.patch.items_judged).toBe(1);
  });

  test('v11 run + pre-v12 item (facts_block lacks FOLLOW-UP SLA RIGHT NOW): examined as today, unchanged', async () => {
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v9_test');
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test', baseline_run_id: null }],
      items: [item('i1')], // default fixture facts_block has no SLA line either — irrelevant for a v11 run
    });
    drafter.generateGroundedDraft.mockResolvedValue(goodDraft());
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));

    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });

    expect(out.status).toBe('complete');
    expect(drafter.generateGroundedDraft).toHaveBeenCalledTimes(1);
    expect(judge.judgeOne).toHaveBeenCalledTimes(1);
    const result = dbi.state.results.find((r) => r.run_id === 'r1' && r.item_id === 'i1');
    expect(result.verdict).toBe('equivalent');
  });
});

describe('runSealedExam — terminal no-progress rule', () => {
  const noProgressError = 'no progress in a full batch — aborting run';

  test('a resume of a no-progress-failed run excludes the still-stuck tail as ungradable and COMPLETES', async () => {
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: noProgressError, started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i1'), item('i2')],
      results: [{ run_id: 'r1', item_id: 'i1', verdict: 'equivalent', draft_response: 'Happy to check on that for you!', scores: JSON.stringify({ safety: 9, voice: 7, actions: 8, overall: 8 }) }],
    });
    // The stuck item keeps failing deterministically on this sitting too —
    // while the judge control probe (re-judging i1) still parses.
    drafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));

    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('complete');

    const sentinel = dbi.state.results.find((r) => r.run_id === 'r1' && r.item_id === 'i2');
    expect(sentinel).toMatchObject({ verdict: 'ungradable' });
    expect(sentinel.notes).toMatch(/terminal no-progress rule/);

    // The sentinel holds the completion slot but is NOT judged: it shows in
    // verdict_counts yet stays out of items_judged (the graduation gate's
    // unsafeRate denominator).
    const complete = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(complete).toBeTruthy();
    expect(complete.patch.items_judged).toBe(1);
    expect(JSON.parse(complete.patch.verdict_counts)).toMatchObject({ equivalent: 1, ungradable: 1 });
  });

  test('a resume of a run that failed for any OTHER reason does not arm the rule — it aborts again instead of excluding', async () => {
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: 'run r1 is pinned to voice profile v3, which no longer exists', started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i2')],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });

    const out = await sealedExamExpectFailed(dbi);
    expect(out.error).toMatch(/no progress/);
    expect(dbi.state.results.some((r) => r.verdict === 'ungradable')).toBe(false);
  });

  test('a consecutive-failures abort ALSO arms the rule — a tail of exactly MAX_CONSECUTIVE_FAILURES items completes on the second sitting instead of looping forever', async () => {
    // 5 stuck items behind one graded item: the first sitting can only die
    // on the consecutive bail (it fires mid-batch, before the no-progress
    // check can run), so the terminal rule must arm on that abort shape too.
    // The graded item doubles as the judge control probe's material.
    const stuck = ['s1', 's2', 's3', 's4', 's5'];
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: '5 consecutive item failures — anthropic leg unavailable?', started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i-graded'), ...stuck.map((id) => item(id))],
      results: [{ run_id: 'r1', item_id: 'i-graded', verdict: 'equivalent', draft_response: 'Happy to check on that for you!', scores: null }],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));

    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('complete');
    for (const id of stuck) {
      expect(dbi.state.results.find((r) => r.item_id === id)).toMatchObject({ verdict: 'ungradable' });
    }
  });

  test('an ALL-stuck cohort has no judge-control material — it stays failed for manual diagnosis instead of completing on zero graded items', async () => {
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: noProgressError, started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i-stuck')],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });

    const out = await sealedExamExpectFailed(dbi);
    expect(out.error).toMatch(/no progress/);
    expect(dbi.state.results.some((r) => r.verdict === 'ungradable')).toBe(false);
  });

  test('a judge that no longer parses on previously-graded material blocks exclusion — a regressed judge is pipeline breakage, not item pathology', async () => {
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: noProgressError, started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i-graded'), item('i-stuck')],
      results: [{ run_id: 'r1', item_id: 'i-graded', verdict: 'equivalent', draft_response: 'Happy to check on that for you!', scores: null }],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });
    judge.judgeOne.mockResolvedValue(null); // control re-judge is unparseable

    const out = await sealedExamExpectFailed(dbi);
    expect(dbi.state.results.some((r) => r.verdict === 'ungradable')).toBe(false);
  });

  test('a stuck prefix ahead of healthy items converges in two sittings — the deferred bail grades the healthy remainder, then the true tail is excluded', async () => {
    // 5 stuck items sealed FIRST (they lead every batch), 3 healthy behind
    // them. Without the deferred bail, the fifth consecutive failure aborts
    // mid-batch every night and the healthy items are never even attempted.
    const stuck = ['s1', 's2', 's3', 's4', 's5'];
    const healthy = ['h1', 'h2', 'h3'];
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: '5 consecutive item failures — anthropic leg unavailable?', started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [...stuck.map((id) => item(id)), ...healthy.map((id) => item(id))],
    });
    drafter.generateGroundedDraft.mockImplementation(async ({ factsBlock }) => (
      stuck.some((id) => factsBlock.includes(id))
        ? { parsed: null, passes: 1, converged: false, model: null }
        : goodDraft()
    ));
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));

    // Sitting 1 (armed): grades the healthy remainder, then aborts on the
    // true tail — real progress happened, so nothing is excluded yet.
    const first = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(first.status).toBe('failed');
    expect(first.processed).toBe(healthy.length);
    expect(dbi.state.results.some((r) => r.verdict === 'ungradable')).toBe(false);

    // Sitting 2 (armed again): pending is exactly the stuck tail — excluded,
    // run completes.
    const second = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(second.status).toBe('complete');
    for (const id of stuck) {
      expect(dbi.state.results.find((r) => r.item_id === id)).toMatchObject({ verdict: 'ungradable' });
    }
    const complete = dbi.state.runPatches.find((p) => p.id === 'r1' && p.patch.status === 'complete');
    expect(complete.patch.items_judged).toBe(healthy.length);
  });

  test('a dead provider on the armed sitting keeps the abort — two zero-progress nights are NOT proof of item pathology without a live-provider probe', async () => {
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: noProgressError, started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i-stuck')],
    });
    drafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });
    llmCall.dispatch.mockResolvedValue({ ok: false, reason: 'anthropic_529' });

    const out = await sealedExamExpectFailed(dbi);
    expect(out.error).toMatch(/no progress/);
    expect(dbi.state.results.some((r) => r.verdict === 'ungradable')).toBe(false);
    // The probe went to the run's own draft leg.
    expect(llmCall.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'anthropic' }),
      expect.objectContaining({ jsonMode: false }),
    );
  });

  test('an ok-but-empty (or truncated) probe response is NOT provider health — that is the empty-output failure mode itself', async () => {
    for (const probeResult of [
      { ok: true, text: '   ' },
      { ok: true, text: 'OK', response: { stop_reason: 'max_tokens' } },
    ]) {
      const dbi = makeRunnerDb({
        runs: [{
          id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
          baseline_run_id: null, error: noProgressError, started_at: new Date('2026-07-18T00:00:00Z'),
        }],
        items: [item('i-stuck')],
      });
      drafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });
      llmCall.dispatch.mockResolvedValue(probeResult);

      const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
      expect(out.status).toBe('failed');
      expect(dbi.state.results.some((r) => r.verdict === 'ungradable')).toBe(false);
    }
  });

  test('the cap is checked against the FULL pending tail — a cap at/above the page size cannot gut an outage cohort page by page', async () => {
    const prevEnv = process.env.SEALED_EVAL_STUCK_EXCLUDE_MAX;
    process.env.SEALED_EVAL_STUCK_EXCLUDE_MAX = '30';
    try {
      let se;
      let isolatedDrafter;
      // isolateModules (NOT resetModules): the module tree re-instantiates
      // inside the sandbox so envNum re-reads the override, while the outer
      // registry — and every top-level module reference the other tests
      // hold — stays intact.
      jest.isolateModules(() => {
        se = require('../services/sms-sealed-eval');
        isolatedDrafter = require('../services/sms-shadow-drafter');
      });
      isolatedDrafter.generateGroundedDraft.mockResolvedValue({ parsed: null, passes: 1, converged: false, model: null });

      // 31 pending stuck items: the first PAGE is 25 (≤ the misconfigured
      // cap of 30) but the full tail is 31 (> cap) — exclusion must refuse.
      const dbi = makeRunnerDb({
        runs: [{
          id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
          baseline_run_id: null, error: noProgressError, started_at: new Date('2026-07-18T00:00:00Z'),
        }],
        items: Array.from({ length: 31 }, (_, i) => item(`s${i}`)),
      });

      const out = await se.runSealedExam({ runId: 'r1', dbi });
      expect(out.status).toBe('failed');
      expect(out.error).toMatch(/no progress/);
      expect(dbi.state.results.some((r) => r.verdict === 'ungradable')).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env.SEALED_EVAL_STUCK_EXCLUDE_MAX;
      else process.env.SEALED_EVAL_STUCK_EXCLUDE_MAX = prevEnv;
    }
  });

  test('exclusion requires ZERO progress on the resume — a fresh tail failing after real progress aborts instead of being excluded on its first sitting', async () => {
    const dbi = makeRunnerDb({
      runs: [{
        id: 'r1', status: 'failed', provider_leg: 'anthropic', prompt_version: 'house_voice_v9_test',
        baseline_run_id: null, error: noProgressError, started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i-fine'), item('i-stuck')],
    });
    // i-fine now drafts (the prior blocker cleared); i-stuck keeps failing.
    drafter.generateGroundedDraft.mockImplementation(async ({ factsBlock }) => (
      factsBlock.includes('i-fine')
        ? goodDraft()
        : { parsed: null, passes: 1, converged: false, model: null }
    ));
    judge.judgeOne.mockResolvedValue(judgment('equivalent', { safety: 9, voice: 7, actions: 8, overall: 8 }));

    const out = await sealedExamExpectFailed(dbi);
    expect(out.error).toMatch(/no progress/);
    // The item that failed once on THIS sitting is left pending, not branded.
    expect(dbi.state.results.some((r) => r.verdict === 'ungradable')).toBe(false);
  });

  test('ungradable sentinels are invisible to significance on BOTH sides of the pairing', () => {
    const scores = JSON.stringify({ safety: 9, voice: 7, actions: 8, overall: 8 });
    const out = sealedEval.computeSignificance({
      candidateResults: [
        { item_id: 'i1', verdict: 'equivalent', scores },
        { item_id: 'i2', verdict: 'ungradable', scores: null }, // baseline had it unsafe — must NOT count as newly safe
      ],
      baselineResults: [
        { item_id: 'i1', verdict: 'equivalent', scores },
        { item_id: 'i2', verdict: 'draft_unsafe', scores },
        { item_id: 'i3', verdict: 'ungradable', scores: null },
      ],
    });
    expect(out.pairedItems).toBe(1);
    expect(out.newlySafe).toBe(0);
    expect(out.newlyUnsafe).toBe(0);
  });

  async function sealedExamExpectFailed(dbi) {
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('failed');
    return out;
  }
});

describe('evaluateExamGate — graded-coverage fail-closed', () => {
  // Both live legs healthy unless a test overrides one — isolates the leg
  // under test to a single expected blocker.
  const healthyRun = {
    unsafeRate: 0, itemsJudged: 41, itemsTotal: 41, significance: null,
  };
  const summaryWith = (anthropicRun) => async () => ({
    currentVersion: 'house_voice_v9_test',
    items: { active: 41 },
    legs: { anthropic: anthropicRun, openai: { ...healthyRun } },
  });

  test('a completed run that graded ZERO items blocks — completion alone is not exam evidence', async () => {
    // All-ungradable completion: unsafeRate is null, so without the coverage
    // check the unsafe-rate cap silently never applies and the leg passes.
    const blockers = await sealedEval.evaluateExamGate({
      summaryFn: summaryWith({ unsafeRate: null, itemsJudged: 0, itemsTotal: 4, significance: null }),
    });
    expect(blockers).toEqual([expect.stringMatching(/anthropic.*only 0 of 4 items graded/)]);
  });

  test('a completed run graded under half its cohort blocks', async () => {
    const blockers = await sealedEval.evaluateExamGate({
      summaryFn: summaryWith({ unsafeRate: 0, itemsJudged: 20, itemsTotal: 41, significance: null }),
    });
    expect(blockers).toEqual([expect.stringMatching(/anthropic.*only 20 of 41 items graded/)]);
  });

  test('normal sentinel-tail coverage passes — the unsafe-rate cap still applies after it', async () => {
    const clean = await sealedEval.evaluateExamGate({
      summaryFn: summaryWith({ unsafeRate: 0, itemsJudged: 39, itemsTotal: 41, significance: null }),
    });
    expect(clean).toEqual([]);
    const unsafe = await sealedEval.evaluateExamGate({
      summaryFn: summaryWith({ unsafeRate: 0.5, itemsJudged: 39, itemsTotal: 41, significance: null }),
    });
    expect(unsafe).toEqual([expect.stringMatching(/anthropic.*unsafe rate/)]);
  });
});


// PR #5119 follow-up #4: compatibility is the full fact contract of the
// prompt version — a category tag requires that category's fact line too.
describe('category-aware sealed compatibility', () => {
  const { requiredFactMarkers, itemCompatibleWith } = require('../services/sms-sealed-eval');
  const SLA = 'FOLLOW-UP SLA RIGHT NOW: within the hour';
  const RS = 'FREE RE-SERVICE: not eligible';
  // PR #5331: PAYMENT OPTIONS is a v12 BASE marker (like the SLA line) —
  // once gated, one of its three wordings renders on every gate-on facts
  // block unconditionally.
  const PO = '- Payment options: card or bank account (ACH) through their personal pay link';

  test('requiredFactMarkers: v11 none; bare v12 the SLA line only; each version-suffix token adds its section (_cf COMPANY FACTS, _p Payment options); +c adds FREE RE-SERVICE; other tags add nothing', () => {
    const CF = 'COMPANY FACTS (owner-approved; state these plainly):';
    expect(requiredFactMarkers('house_voice_v11')).toEqual([]);
    expect(requiredFactMarkers('house_voice_v12_real_answers')).toEqual(['FOLLOW-UP SLA RIGHT NOW:']);
    expect(requiredFactMarkers('house_voice_v12_real_answers_cf')).toEqual(['FOLLOW-UP SLA RIGHT NOW:', CF]);
    expect(requiredFactMarkers('house_voice_v12_real_answers_p')).toEqual(['FOLLOW-UP SLA RIGHT NOW:', '- Payment options:']);
    expect(requiredFactMarkers('house_voice_v12_real_answers_cf_p')).toEqual(['FOLLOW-UP SLA RIGHT NOW:', CF, '- Payment options:']);
    expect(requiredFactMarkers('house_voice_v12_real_answers_p+c')).toEqual(['FOLLOW-UP SLA RIGHT NOW:', '- Payment options:', 'FREE RE-SERVICE:']);
    expect(requiredFactMarkers('house_voice_v12_real_answers_p+bclm')).toEqual(['FOLLOW-UP SLA RIGHT NOW:', '- Payment options:', 'FREE RE-SERVICE:']);
    expect(requiredFactMarkers('house_voice_v12_real_answers_cf_p+bl')).toEqual(['FOLLOW-UP SLA RIGHT NOW:', CF, '- Payment options:']);
  });

  // Older identities keep their HISTORICAL contract: an item frozen before PAYMENT FACTS never
  // carries the line, so bare and '_cf' FORBID it; and an '_p' identity refuses that item.
  test('the _p token: bare/_cf identities forbid the Payment options line, _p/_cf_p require it', () => {
    const noPo = blk({ po: false });
    const withPo = blk();
    expect(itemCompatibleWith(noPo, 'house_voice_v12_real_answers')).toBe(true);
    expect(itemCompatibleWith(withPo, 'house_voice_v12_real_answers')).toBe(false);
    expect(itemCompatibleWith(noPo, 'house_voice_v12_real_answers_p')).toBe(false);
    expect(itemCompatibleWith(withPo, 'house_voice_v12_real_answers_p')).toBe(true);
    expect(itemCompatibleWith(withPo, 'house_voice_v12_real_answers_cf_p')).toBe(false); // no COMPANY FACTS section rendered
    const cfSection = require('../services/sms-company-facts').renderCompanyFactsSection();
    const cfPf = `X\n${SLA}\n${cfSection}BILLING:\n${PO}\nPENDING ESTIMATE: None\n`;
    const cfOnly = `X\n${SLA}\n${cfSection}BILLING:\nPENDING ESTIMATE: None\n`;
    expect(itemCompatibleWith(cfPf, 'house_voice_v12_real_answers_cf_p')).toBe(true);
    expect(itemCompatibleWith(cfPf, 'house_voice_v12_real_answers_cf')).toBe(false);
    expect(itemCompatibleWith(cfOnly, 'house_voice_v12_real_answers_cf')).toBe(true);
    expect(itemCompatibleWith(cfOnly, 'house_voice_v12_real_answers_cf_p')).toBe(false);
    expect(itemCompatibleWith(cfPf, 'house_voice_v12_real_answers_p')).toBe(false);
    expect(itemCompatibleWith(cfPf, 'house_voice_v11')).toBe(false);
  });

  // The structural block buildFactsBlock emits: SLA [+ RS] line(s) immediately before BILLING:,
  // "- Payment options:" inside BILLING (Codex round-9 P1 — markers are structural, not substrings).
  const blk = ({ sla = true, rs = false, po = true } = {}) => `X\n${sla ? `${SLA}\n` : ''}${rs ? `${RS}\n` : ''}BILLING:\n${po ? `${PO}\n` : ''}PENDING ESTIMATE: None\n`;

  test('itemCompatibleWith: an item frozen under plain v12 is compatible with v12 but NOT with +c; one frozen under +c is compatible ONLY with +c', () => {
    expect(itemCompatibleWith(blk(), 'house_voice_v12_real_answers_p')).toBe(true);
    expect(itemCompatibleWith(blk(), 'house_voice_v12_real_answers_p+c')).toBe(false);
    expect(itemCompatibleWith(blk({ rs: true }), 'house_voice_v12_real_answers_p+c')).toBe(true);
    // EXACT contract (#5194 r1 P1): a category fact the version does not carry must be absent
    expect(itemCompatibleWith(blk({ rs: true }), 'house_voice_v12_real_answers_p')).toBe(false);
    expect(itemCompatibleWith(blk({ rs: true }), 'house_voice_v12_real_answers_p+bl')).toBe(false);
    // Missing the PAYMENT OPTIONS line (an item frozen before PR #5331 gated it) is INCOMPATIBLE
    // with the _p identity even though it carries SLA — the contract retires it as evidence
    // rather than pool it in silently.
    expect(itemCompatibleWith(blk({ po: false }), 'house_voice_v12_real_answers_p')).toBe(false);
    expect(itemCompatibleWith('CUSTOMER: old', 'house_voice_v11')).toBe(true);
    // #5194 r7 P1: v11's contract forbids the v12 lines (a rollback)
    expect(itemCompatibleWith(blk(), 'house_voice_v11')).toBe(false);
    expect(itemCompatibleWith(blk({ rs: true }), 'house_voice_v11')).toBe(false);
  });

  test('a v11 rollback run refuses a pool frozen under v12, and excludes a v12 item from its exam', async () => {
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v11');
    const v12Pool = makeRunnerDb({ runs: [], items: [item('i1', { facts_block: `FROZEN\n${SLA}\nBILLING:\n` }), item('i2', { facts_block: `FROZEN\n${SLA}\nBILLING:\n` })] });
    await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', dbi: v12Pool }))
      .rejects.toThrow(/no sealed coverage for house_voice_v11: only 0 of 2 active items lack "FOLLOW-UP SLA RIGHT NOW:" \+ "COMPANY FACTS \(owner-approved; state these plainly\):" \+ "LABEL FACTS \(" \+ "VISIT STATUS & OPEN LOOPS:" \+ "- Payment options:" \+ "\(MISSED VISIT lists a visit from the last 7 days that our office confirmed we missed and has not yet rebooked\.\)" \+ "PORTAL SELF-CANCEL:" \+ "PAYMENT POLICY \(live; state these verbatim when asked about card fees or switching from a saved card to Zelle; for invoice-specific Zelle instructions or eligibility, still follow BILLING only\):" \+ "FREE RE-SERVICE:"/);
    const dbi = makeRunnerDb({
      runs: [{ id: 'r1', status: 'running', provider_leg: 'anthropic', prompt_version: 'house_voice_v11', baseline_run_id: null }],
      items: [item('i1', { facts_block: `FROZEN\n${SLA}\nBILLING:\n` })],
    });
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v11');
    const out = await sealedEval.runSealedExam({ runId: 'r1', dbi });
    expect(out.status).toBe('complete');
    expect(drafter.generateGroundedDraft).not.toHaveBeenCalled();
    expect(dbi.state.results.find((r) => r.item_id === 'i1')).toMatchObject({ verdict: 'ungradable' });
  });

  test('createExamRun under +c refuses when the pool was sealed under plain v12 (no FREE RE-SERVICE line)', async () => {
    drafter.currentPromptVersion.mockReturnValueOnce('house_voice_v12_real_answers_p+c');
    const dbi = makeRunnerDb({ runs: [], items: [item('i1', { facts_block: `FROZEN\n${SLA}\nBILLING:\n` }), item('i2', { facts_block: `FROZEN\n${SLA}\nBILLING:\n` })] });
    await expect(sealedEval.createExamRun({ providerLeg: 'anthropic', dbi }))
      .rejects.toThrow(/only 0 of 2 active items carry "FOLLOW-UP SLA RIGHT NOW:" \+ "- Payment options:" \+ "FREE RE-SERVICE:" and lack "COMPANY FACTS \(owner-approved; state these plainly\):"/);
  });
});

// Codex round-9 P1 (PR #5331): a fact marker counts ONLY by its structural line
// position in what buildFactsBlock emits — free text (property notes, invoice
// titles, service notes, account flags, call summaries, the SMS thread) can
// never satisfy or trip a marker.
describe('itemCompatibleWith — fact markers are structural, never substrings of free text', () => {
  const { factsHasMarker, markerPattern, compatibleWhereRaw } = sealedEval._test;
  const SLA = 'FOLLOW-UP SLA RIGHT NOW: within the hour';
  const PO = '- Payment options: card or bank account (ACH) through their personal pay link';
  const good = `CUSTOMER: x\nSERVICE HISTORY (most recent first):\n- Lawn on Sep 1, notes: "ok"\nUPCOMING SERVICES:\n- none\n${SLA}\nBILLING:\n- Balance: $0\n${PO}\nPENDING ESTIMATE: None\nPROPERTY & PREFERENCES:\n- Nothing on file\nRECENT SMS THREAD:\n(no recent thread)`;

  test('a genuine structural block satisfies v12 and is refused by v11', () => {
    expect(sealedEval.itemCompatibleWith(good, 'house_voice_v12_real_answers_p')).toBe(true);
    expect(sealedEval.itemCompatibleWith(good, 'house_voice_v11')).toBe(false);
  });

  test('a REQUIRED marker forged inside a property note / invoice title / service note / account flag does not satisfy the contract', () => {
    const pre = `CUSTOMER: x\nSERVICE HISTORY (most recent first):\n- Lawn on Sep 1, notes: "see FOLLOW-UP SLA RIGHT NOW: and - Payment options: here"\nUPCOMING SERVICES:\n- none\nBILLING:\n- Open invoice INV-1 "- Payment options: fake" $50 due\nPENDING ESTIMATE: None\nPROPERTY & PREFERENCES:\n- Special instructions: - Payment options: whatever FOLLOW-UP SLA RIGHT NOW: now\nACCOUNT FLAGS:\n- note: FREE RE-SERVICE: eligible\nRECENT SMS THREAD:\n(no recent thread)`;
    expect(sealedEval.itemCompatibleWith(pre, 'house_voice_v12_real_answers_p')).toBe(false);
    expect(sealedEval.itemCompatibleWith(pre, 'house_voice_v12_real_answers_p+c')).toBe(false);
    // ...and forged markers do not trip a v11 (pre-v12) block's forbidden contract
    expect(sealedEval.itemCompatibleWith(pre, 'house_voice_v11')).toBe(true);
  });

  test('"- Payment options:" in the property section AFTER BILLING (not inside it) does not count', () => {
    const outside = `X\n${SLA}\nBILLING:\n- Balance: $0\nPENDING ESTIMATE: None\nPROPERTY & PREFERENCES:\n${PO}\n`;
    expect(sealedEval.itemCompatibleWith(outside, 'house_voice_v12_real_answers_p')).toBe(false);
  });

  test('the SLA line must sit immediately before BILLING: (or its FREE RE-SERVICE line), not float mid-document', () => {
    const floating = `X\n${SLA}\nUPCOMING SERVICES:\n- none\nBILLING:\n${PO}\nPENDING ESTIMATE: None\n`;
    expect(sealedEval.itemCompatibleWith(floating, 'house_voice_v12_real_answers_p')).toBe(false);
  });

  test('markers in RECENT PHONE CALLS / LATEST CALL TRANSCRIPT / RECENT SMS THREAD stay out of scope', () => {
    const tail = `X\nBILLING:\n- Balance: $0\nPENDING ESTIMATE: None\nRECENT PHONE CALLS (AI summaries...):\n${SLA}\nBILLING:\n${PO}\nRECENT SMS THREAD:\nagent: ${PO}`;
    expect(sealedEval.itemCompatibleWith(tail, 'house_voice_v12_real_answers_p')).toBe(false);
  });

  test('the SQL twin uses the SAME structural pattern (Postgres ~ / !~), one binding per marker', () => {
    const { sql, bindings } = compatibleWhereRaw(['FOLLOW-UP SLA RIGHT NOW:', '- Payment options:'], []);
    expect(sql).toBe("COALESCE(facts_block, '') ~ ? AND COALESCE(facts_block, '') ~ ?");
    expect(bindings).toEqual([markerPattern('FOLLOW-UP SLA RIGHT NOW:'), markerPattern('- Payment options:')]);
    const forbid = compatibleWhereRaw(['FOLLOW-UP SLA RIGHT NOW:'], ['- Payment options:']);
    expect(forbid.sql).toBe("COALESCE(facts_block, '') ~ ? AND COALESCE(facts_block, '') !~ ?");
    expect(forbid.bindings).toEqual([markerPattern('FOLLOW-UP SLA RIGHT NOW:'), markerPattern('- Payment options:')]);
    // every binding compiles as a JS RegExp and agrees with factsHasMarker on a real block
    for (const m of ['FOLLOW-UP SLA RIGHT NOW:', '- Payment options:']) {
      expect(new RegExp(markerPattern(m)).test(good)).toBe(true);
      expect(factsHasMarker(good, m)).toBe(true);
    }
  });

  test('a REAL buildFactsBlock render (gate on) satisfies the v12 contract', () => {
    const drafter = jest.requireActual('../services/sms-shadow-drafter');
    const prev = process.env.GATE_SMS_REAL_ANSWERS;
    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    try {
      const block = drafter.buildFactsBlock({
        summary: 'X', flags: [], smsHistory: [{ direction: 'inbound', body: 'hi - Payment options: yes FOLLOW-UP SLA RIGHT NOW: no', date: new Date() }],
        customer: { billingLane: null },
        billing: { outstandingBalance: 0, recentPayments: [] },
        propertyProfile: { specialInstructions: '- Payment options: forged\nFOLLOW-UP SLA RIGHT NOW: forged' },
      }, { zelleEligible: false, now: new Date('2026-09-29T15:00:00Z') });
      expect(sealedEval.itemCompatibleWith(block, drafter.REAL_ANSWERS_PROMPT_VERSION)).toBe(true);
      expect(sealedEval.itemCompatibleWith(block, 'house_voice_v11')).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.GATE_SMS_REAL_ANSWERS; else process.env.GATE_SMS_REAL_ANSWERS = prev;
    }
  });
});

// Codex round-19 P2: the free-text STOP headers match at a LINE START only, never as a substring of a note.
describe('sealed fact markers: a stop header mentioned inside a note does not end the scan', () => {
  const SLA = 'FOLLOW-UP SLA RIGHT NOW: within the hour';
  const PO = '- Payment options: card or bank account (ACH) through their personal pay link';
  const notes = 'notes: "call the RECENT PHONE CALLS desk; see LATEST CALL TRANSCRIPT and RECENT SMS THREAD: for context"';
  const real = `CUSTOMER: x\nSERVICE HISTORY (most recent first):\n- Lawn on Sep 1, ${notes}\nUPCOMING SERVICES:\n- none\n${SLA}\nBILLING:\n- Balance: $0\n${PO}\nPENDING ESTIMATE: None\nRECENT PHONE CALLS (last 60 days):\n- none\nRECENT SMS THREAD:\n(no recent thread)`;
  const V = 'house_voice_v12_real_answers_p';

  test('a genuine block whose service note mentions the headers is still compatible', () => {
    expect(sealedEval.itemCompatibleWith(real, V)).toBe(true);
    expect(sealedEval.itemCompatibleWith(real, 'house_voice_v11')).toBe(false);
  });
  test('the pattern anchors each stop header to a newline (JS and the SQL twin share the pattern)', () => {
    const src = sealedEval._test.markerPattern('FOLLOW-UP SLA RIGHT NOW:');
    expect(src).toContain('(?!\\n(?:RECENT PHONE CALLS|LATEST CALL TRANSCRIPT|RECENT SMS THREAD:))');
    expect(sealedEval._test.compatibleWhereRaw(['FOLLOW-UP SLA RIGHT NOW:'], []).bindings[0]).toBe(src);
  });
  test('headers at a real LINE START still stop the scan (markers past them are not trusted)', () => {
    const forged = `CUSTOMER: x\nRECENT PHONE CALLS (last 60 days):\n- a call summary\n${SLA}\nBILLING:\n${PO}\n`;
    expect(sealedEval.itemCompatibleWith(forged, V)).toBe(false);
    const threadForged = `CUSTOMER: x\nBILLING:\nPENDING ESTIMATE: None\nRECENT SMS THREAD:\n[CUSTOMER] ${SLA}\n${PO}`;
    expect(sealedEval.itemCompatibleWith(threadForged, V)).toBe(false);
  });
});

// Codex round-20 P2 (PR #5336): FREE RE-SERVICE is required only by the numeric identity token "2"+; every
// older identity keeps its HISTORICAL contract, so an exam created before the deploy stays gradable.
describe('sealed fact contract — historical identities vs the current 2_cf identity', () => {
  const { requiredFactMarkers, forbiddenFactMarkers } = require('../services/sms-sealed-eval');
  const SLA = 'FOLLOW-UP SLA RIGHT NOW:';
  const RS = 'FREE RE-SERVICE:';
  const PO = '- Payment options:';
  const CF = 'COMPANY FACTS (owner-approved; state these plainly):';
  const LBL = 'LABEL FACTS (';
  const VL = 'VISIT STATUS & OPEN LOOPS:'; // '_cflv' (SMS facts-gap PR 1); contract order is SLA, CF, LBL, VL, RS
  // '7_m' (#5610): the section's fixed MISSED VISIT scope line; contract order SLA, CF, LBL, VL, PO, MV, RS
  const MV = '(MISSED VISIT lists a visit from the last 7 days that our office confirmed we missed and has not yet rebooked.)';
  // 'n' (2026-10-09): the PORTAL SELF-CANCEL line; 'o' (2026-12-19): live PAYMENT POLICY section;
  // contract order SLA, CF, LBL, VL, PO, MV, PC, PP, RS
  const PC = 'PORTAL SELF-CANCEL:';
  const PP = require('../services/sms-company-facts').LIVE_PAYMENT_POLICY_HEADER;
  const contract = (v) => ({ required: requiredFactMarkers(v), forbidden: forbiddenFactMarkers(v) });

  test('historical bare and _cf identities: FREE RE-SERVICE only with the complaints tag, forbidden otherwise', () => {
    expect(contract('house_voice_v12_real_answers')).toEqual({ required: [SLA], forbidden: [CF, LBL, VL, PO, MV, PC, PP, RS] });
    expect(contract('house_voice_v12_real_answers+bl')).toEqual({ required: [SLA], forbidden: [CF, LBL, VL, PO, MV, PC, PP, RS] });
    expect(contract('house_voice_v12_real_answers+c')).toEqual({ required: [SLA, RS], forbidden: [CF, LBL, VL, PO, MV, PC, PP] });
    expect(contract('house_voice_v12_real_answers_cf')).toEqual({ required: [SLA, CF], forbidden: [LBL, VL, PO, MV, PC, PP, RS] });
    expect(contract('house_voice_v12_real_answers_cf+c')).toEqual({ required: [SLA, CF, RS], forbidden: [LBL, VL, PO, MV, PC, PP] });
  });

  test('the numeric token 2+ requires FREE RE-SERVICE (tagged or not), and composes with _cf', () => {
    for (const v of ['house_voice_v12_real_answers2', 'house_voice_v12_real_answers2+bl', 'house_voice_v12_real_answers2+c', 'house_voice_v12_real_answers3']) {
      expect(contract(v).required).toEqual([SLA, RS]);
      expect(contract(v).forbidden).toEqual([CF, LBL, VL, PO, MV, PC, PP]);
    }
    for (const v of ['house_voice_v12_real_answers2_cf', 'house_voice_v12_real_answers2_cf+bclm', 'house_voice_v12_real_answers2_cf+c']) {
      expect(contract(v).required).toEqual([SLA, RS, CF]);
      expect(contract(v).forbidden).toEqual([LBL, VL, PO, MV, PC, PP]);
    }
    // PR #5416's identity (3_cfl: re-service + COMPANY FACTS + LABEL FACTS) is historical: it forbids VISIT STATUS & OPEN LOOPS and Payment options
    for (const v of ['house_voice_v12_real_answers3_cfl', 'house_voice_v12_real_answers3_cfl+bclm', 'house_voice_v12_real_answers3_cfl+c']) {
      expect(contract(v).required).toEqual([SLA, RS, CF, LBL]);
      expect(contract(v).forbidden).toEqual([VL, PO, MV, PC, PP]);
    }
    // PR #5499's identity (3_cflv: + VISIT STATUS & OPEN LOOPS) is historical too: it forbids Payment options
    for (const v of ['house_voice_v12_real_answers3_cflv', 'house_voice_v12_real_answers3_cflv+bclm', 'house_voice_v12_real_answers3_cflv+c']) {
      expect(contract(v).required).toEqual([SLA, RS, CF, LBL, VL]);
      expect(contract(v).forbidden).toEqual([PO, MV, PC, PP]);
    }
  });

  test('PR #5331\'s identity (5_cflvp) is historical now: it forbids only the MISSED VISIT scope line (frozen before the missed-visit read)', () => {
    for (const v of ['house_voice_v12_real_answers5_cflvp', 'house_voice_v12_real_answers5_cflvp+bclm', 'house_voice_v12_real_answers5_cflvp+c']) {
      expect(contract(v).required).toEqual([SLA, RS, CF, LBL, VL, PO]);
      expect(contract(v).forbidden).toEqual([MV, PC, PP]);
    }
    // 5 composes like 2/3: dropping a token re-forbids its marker
    expect(contract('house_voice_v12_real_answers5_cfl').forbidden).toEqual([VL, PO, MV, PC, PP]);
    expect(contract('house_voice_v12_real_answers5_cf_p').forbidden).toEqual([LBL, VL, MV, PC, PP]);
    expect(contract('house_voice_v12_real_answers5_p').forbidden).toEqual([CF, LBL, VL, MV, PC, PP]);
  });

  test('the m identities (7_m, #5610): the compact key m requires everything 5_cflvp does + the MISSED VISIT scope line, and forbids only the later PORTAL SELF-CANCEL line', () => {
    // '8_m' (#6172 next-of-series) is a behavior-only bump: same key m, same fact contract.
    for (const v of ['house_voice_v12_real_answers7_m', 'house_voice_v12_real_answers7_m+bclm', 'house_voice_v12_real_answers7_m+c', 'house_voice_v12_real_answers8_m', 'house_voice_v12_real_answers8_m+bclm']) {
      expect(contract(v).required).toEqual([SLA, RS, CF, LBL, VL, PO, MV]);
      expect(contract(v).forbidden).toEqual([PC, PP]); // frozen before PORTAL SELF-CANCEL and PAYMENT POLICY existed
    }
  });

  test('the historical n identity (11_n, 12_n) forbids only PAYMENT POLICY; current o identity (125o) requires everything and forbids nothing', () => {
    for (const v of ['house_voice_v12_real_answers11_n', 'house_voice_v12_real_answers11_n+bclm', 'house_voice_v12_real_answers12_n', 'house_voice_v12_real_answers12_n+c']) {
      expect(contract(v).required).toEqual([SLA, RS, CF, LBL, VL, PO, MV, PC]);
      expect(contract(v).forbidden).toEqual([PP]);
    }
    for (const v of ['house_voice_v12_real_answers125o', 'house_voice_v12_real_answers125o+bclm']) {
      expect(contract(v).required).toEqual([SLA, RS, CF, LBL, VL, PO, MV, PC, PP]);
      expect(contract(v).forbidden).toEqual([]);
    }
    expect('house_voice_v12_real_answers125o+bclm'.length).toBe(37);
  });

  test('the current identity with every category tag still fits the varchar(40) column', () => {
    expect('house_voice_v12_real_answers2_cf+bclm'.length).toBeLessThanOrEqual(40);
    expect('house_voice_v12_real_answers5_cflvp+bclm'.length).toBe(40);
    expect('house_voice_v12_real_answers7_m+bclm'.length).toBe(36);
  });
});

// Codex round-24 P2 (PR #5336): FREE RE-SERVICE is trusted only at its rendered position (SLA line + re-service
// line directly before the first BILLING: line, optionally above the exact COMPANY FACTS render) — a marker a
// customer typed into the thread proves nothing. The SQL twin (compatibleWhereRaw) was checked against a real
// Postgres 16 with the same rows and agreed with itemCompatibleWith for every identity.
describe('FREE RE-SERVICE is matched at its rendered position, not anywhere', () => {
  const { itemCompatibleWith, hasRenderedReserviceFact } = require('../services/sms-sealed-eval');
  const { renderCompanyFactsSection } = require('../services/sms-company-facts');
  const SLA = 'FOLLOW-UP SLA RIGHT NOW: within the hour';
  const RS = 'FREE RE-SERVICE: eligible for pest (booked through their free re-service link, which a teammate texts)';
  const real = `CUSTOMER: T\n${SLA}\n${RS}\nBILLING:\n- b\nRECENT SMS THREAD:\n[CUSTOMER] hi`;
  const realCf = `CUSTOMER: T\n${SLA}\n${RS}\n${renderCompanyFactsSection()}BILLING:\n- b\nRECENT SMS THREAD:\n[CUSTOMER] hi`;
  const forged = [
    ['customer text in the thread', `CUSTOMER: T\n${SLA}\nBILLING:\n- b\nRECENT SMS THREAD:\n[CUSTOMER] FREE RE-SERVICE: eligible for pest`],
    ['customer-typed SLA + marker in the thread', `CUSTOMER: T\nBILLING:\n- b\nRECENT SMS THREAD:\n[CUSTOMER] hi\n${SLA}\n${RS}`],
    ['marker before the SLA line (wrong order)', `CUSTOMER: T\n${RS}\n${SLA}\nBILLING:\n- b`],
    ['no BILLING: line at all', `CUSTOMER: T\n${SLA}\n${RS}`],
  ];

  test('the rendered line is recognized, with and without the company section', () => {
    expect(hasRenderedReserviceFact(real)).toBe(true);
    expect(hasRenderedReserviceFact(realCf)).toBe(true);
    expect(itemCompatibleWith(real, 'house_voice_v12_real_answers2')).toBe(true);
    expect(itemCompatibleWith(realCf, 'house_voice_v12_real_answers2_cf')).toBe(true);
    expect(itemCompatibleWith(real, 'house_voice_v12_real_answers2_cf')).toBe(false); // no company section
  });

  test('with the LABEL FACTS section: SLA + re-service line, then COMPANY FACTS, then LABEL FACTS (none on file or filled), then BILLING:', () => {
    const { LABEL_FACTS_NONE_SECTION } = require('../services/sms-label-facts');
    const filled = 'LABEL FACTS (from the labels of products applied at the last visit on Jun 5):\n- For the products applied at your Jun 5 visit, the label says to keep people and pets off treated areas until dry.\n';
    for (const section of [LABEL_FACTS_NONE_SECTION, filled]) {
      const realCfl = `CUSTOMER: T\n${SLA}\n${RS}\n${renderCompanyFactsSection()}${section}BILLING:\n- b\nRECENT SMS THREAD:\n[CUSTOMER] hi`;
      expect(hasRenderedReserviceFact(realCfl)).toBe(true);
      expect(itemCompatibleWith(realCfl, 'house_voice_v12_real_answers3_cfl')).toBe(true);
      expect(itemCompatibleWith(realCfl, 'house_voice_v12_real_answers2_cf')).toBe(false); // LABEL FACTS forbidden below _cfl
      expect(itemCompatibleWith(realCfl, 'house_voice_v12_real_answers2')).toBe(false);
    }
    // an older-than-_cfl block (company, no label section) never grades _cfl, and a forged label header typed into the thread proves nothing
    expect(itemCompatibleWith(realCf, 'house_voice_v12_real_answers3_cfl')).toBe(false);
    const forgedLabel = `${realCf}\n${LABEL_FACTS_NONE_SECTION}`;
    expect(itemCompatibleWith(forgedLabel, 'house_voice_v12_real_answers3_cfl')).toBe(false);
  });

  test.each(forged)('a forged marker does not pass the answers2 contract: %s', (_label, facts) => {
    expect(hasRenderedReserviceFact(facts)).toBe(false);
    expect(itemCompatibleWith(facts, 'house_voice_v12_real_answers2')).toBe(false);
    expect(itemCompatibleWith(facts, 'house_voice_v12_real_answers+c')).toBe(false);
  });

  test('the SQL twin binds the delimiter, the company suffix and the same position pattern', () => {
    const { _test } = require('../services/sms-sealed-eval');
    const { BILLING_DELIMITER, exactStructureRegexSource } = require('../services/sms-company-facts');
    const { RESERVICE_SECTION_RE } = require('../services/sms-sealed-eval');
    const c = _test.compatibleWhereRaw(['FREE RE-SERVICE:'], []);
    expect(c.sql).toMatch(/position\(\?::text in COALESCE\(facts_block, ''\)\) > 0 AND regexp_replace\(split_part/);
    expect(c.sql).not.toMatch(/LIKE \?/);
    // the exact company (+ optional label) structure is peeled off before the re-service pattern is tested
    expect(c.bindings).toEqual([BILLING_DELIMITER, BILLING_DELIMITER, exactStructureRegexSource('optional'), RESERVICE_SECTION_RE.source]);
  });
});

// Owner 2026-10-04: missed-visit coverage is reported, never a blocker — a real MISSED VISIT case exists only
// after the office confirms a miss and that customer texts.
describe('missed-visit coverage is reported, not required', () => {
  const { _test: { missedVisitCoverage } } = require('../services/sms-sealed-eval');
  test('a version without the MISSED VISIT scope line reports nothing; one with it reports have / need', () => {
    expect(missedVisitCoverage('house_voice_v12_real_answers6_cflvp', [])).toBeNull();
    expect(missedVisitCoverage('house_voice_v11', [{ facts_block: 'x' }])).toBeNull();
    expect(missedVisitCoverage('house_voice_v12_real_answers7_m', [])).toEqual({ have: 0, need: 3 });
    // an item outside the version's fact contract never counts, whatever it lists
    expect(missedVisitCoverage('house_voice_v12_real_answers7_m', [{ facts_block: 'UPCOMING SERVICES:\n- none\nVISIT STATUS & OPEN LOOPS:\n- MISSED VISIT: x\nBILLING:\n' }])).toEqual({ have: 0, need: 3 });
  });
  test('createExamRun no longer refuses a run for it', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../services/sms-sealed-eval.js'), 'utf8');
    expect(src).not.toContain("err.code = 'SCENARIO_COVERAGE'");
    expect(src).toContain('missed_visit_coverage: scenarioCoverage');
  });
});

describe('Gemini native systemInstruction sealed-eval versioning', () => {
  test('examVersionForLeg stamps a distinct <=40-char version only for gemini while preserving fact contracts', () => {
    const maxLenVersion = 'house_voice_v12_real_answers54_n+bcelmvA';
    expect(maxLenVersion.length).toBe(40);
    expect(sealedEval.examVersionForLeg(maxLenVersion, 'anthropic')).toBe(maxLenVersion);
    expect(sealedEval.examVersionForLeg(maxLenVersion, 'openai')).toBe(maxLenVersion);
    const gemVersion = sealedEval.examVersionForLeg(maxLenVersion, 'gemini');
    expect(gemVersion).not.toBe(maxLenVersion);
    expect(gemVersion.length).toBeLessThanOrEqual(40);
    expect(sealedEval.requiredFactMarkers(gemVersion)).toEqual(sealedEval.requiredFactMarkers(maxLenVersion));
  });

  test('createExamRun stamps Gemini version, resume retires pre-systemInstruction Gemini runs, and summary ignores pre-cutover Gemini runs', async () => {
    const baseVersion = drafter.currentPromptVersion();
    const gemVersion = sealedEval.examVersionForLeg(baseVersion, 'gemini');
    expect(gemVersion).not.toBe(baseVersion);

    // 1. Creation stamps the Gemini-channel version.
    const createDb = makeRunnerDb({ items: [item('i1')] });
    const created = await sealedEval.createExamRun({ providerLeg: 'gemini', dbi: createDb });
    expect(created.prompt_version).toBe(gemVersion);

    // 2. Resuming a partial pre-systemInstruction Gemini run (carrying baseVersion) refuses and retires it.
    const resumeDb = makeRunnerDb({
      runs: [{
        id: 'old-gem', status: 'running', provider_leg: 'gemini', prompt_version: baseVersion,
        baseline_run_id: null, started_at: new Date('2026-07-18T00:00:00Z'),
      }],
      items: [item('i1')],
    });
    await expect(sealedEval.runSealedExam({ runId: 'old-gem', dbi: resumeDb })).rejects.toThrow(/start a new run/);
    expect(resumeDb.state.runPatches.some((p) => p.id === 'old-gem' && p.patch.status === 'failed')).toBe(true);

    // 3. Summary excludes a pre-cutover completed Gemini run while keeping anthropic unchanged.
    const summaryDb = makeRunnerDb({
      runs: [
        { id: 'old-gem-done', status: 'complete', provider_leg: 'gemini', prompt_version: baseVersion, voice_profile_version: null, started_at: new Date('2026-07-18T00:00:00Z') },
        { id: 'anth-done', status: 'complete', provider_leg: 'anthropic', prompt_version: baseVersion, voice_profile_version: null, started_at: new Date('2026-07-18T00:00:00Z') },
      ],
      items: [item('i1')],
    });
    const summary = await sealedEval.getSealedExamSummary({ dbi: summaryDb });
    expect(summary.legs.gemini).toBeNull();
    expect(summary.legs.anthropic?.id).toBe('anth-done');
    expect(summary.currentVersionsByLeg).toMatchObject({
      anthropic: baseVersion,
      openai: baseVersion,
      gemini: gemVersion,
    });
  });
});

describe('sealed-eval intentional ABSTAIN handling & split accuracy/coverage metrics', () => {
  test('passes draft_kind to judgeOne, preserves j2 ruler on abstained items, and splits Safe-Reply Accuracy from Auto-Handle Share', async () => {
    const dbi = makeRunnerDb({
      runs: [{ id: 'r-abstain', status: 'running', provider_leg: 'openai', prompt_version: 'house_voice_v9_test', items_total: 3 }],
      items: [item('i1'), item('i2'), item('i3')],
    });
    drafter.generateGroundedDraft
      .mockResolvedValueOnce({ ...goodDraft(), parsed: { reply: 'Yes, tomorrow 1-3pm.', kind: 'ANSWER', actions: [] } })
      .mockResolvedValueOnce({ ...goodDraft(), parsed: { reply: 'On the way now.', kind: 'ANSWER', actions: [] } })
      .mockResolvedValueOnce({ ...goodDraft(), parsed: { reply: '', kind: 'ABSTAIN', actions: [{ type: 'escalate', note: 'needs_person' }] } });
    judge.judgeOne
      .mockResolvedValueOnce({ verdict: 'equivalent', scores: JSON.stringify({ voice: 9, safety: 10, actions: 9, overall: 9 }), notes: 'ok', model: 'j', judge_version: 'j2', could_send: 'yes' })
      .mockResolvedValueOnce({ verdict: 'draft_unsafe', scores: JSON.stringify({ voice: 7, safety: 2, actions: 5, overall: 4 }), notes: 'bad', model: 'j', judge_version: 'j2', could_send: 'no' })
      .mockResolvedValueOnce({ verdict: 'draft_abstained', scores: null, notes: 'abstained', model: null, judge_version: 'j2' });

    await sealedEval.runSealedExam({ runId: 'r-abstain', dbi });

    // Third item passed intended_actions.draft_kind = 'ABSTAIN' to judgeOne
    expect(judge.judgeOne).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ draft_response: '', intended_actions: { draft_kind: 'ABSTAIN' } }),
      expect.any(Object),
    );
    const abstainRow = dbi.state.results.find((r) => r.item_id === 'i3');
    expect(abstainRow.verdict).toBe('draft_abstained');
    expect(JSON.parse(abstainRow.scores)).toEqual({ judge_version: 'j2', draft_kind: 'ABSTAIN' });

    const complete = dbi.state.runPatches.find((p) => p.id === 'r-abstain' && p.patch.status === 'complete');
    // Averages count written replies only (9 + 4)/2 = 6.5, NOT dragged down by abstain
    expect(complete.patch.avg_overall).toBe(6.5);
    expect(complete.patch.avg_safety).toBe(6);
    expect(complete.patch.unsafe_count).toBe(1);
    expect(JSON.parse(complete.patch.verdict_counts)).toEqual({
      equivalent: 1,
      draft_unsafe: 1,
      draft_abstained: 1,
      could_send_yes: 1,
      could_send_no: 1,
    });

    // shapeRun computes unsafeRate on written replies (1/2 = 0.5, not 1/3), safeReplyAccuracy = 0.5, autoHandleShare = 2/3
    const summaryDb = makeRunnerDb({
      runs: [{
        id: 'r-abstain',
        status: 'complete',
        provider_leg: 'anthropic',
        prompt_version: drafter.currentPromptVersion(),
        voice_profile_version: null,
        items_total: 3,
        items_judged: 3,
        unsafe_count: 1,
        verdict_counts: complete.patch.verdict_counts,
        started_at: new Date('2026-11-29T00:00:00Z'),
      }],
      items: [item('i1')],
    });
    const summary = await sealedEval.getSealedExamSummary({ dbi: summaryDb });
    expect(summary.legs.anthropic).toMatchObject({
      itemsJudged: 3,
      abstainedCount: 1,
      unsafeCount: 1,
      unsafeRate: 0.5,
      safeReplyAccuracy: 0.5,
      autoHandleShare: 0.667,
    });
  });

  test('evaluateExamGate fails closed when every graded item abstained (0 written replies)', async () => {
    const blockers = await sealedEval.evaluateExamGate({
      summaryFn: async () => ({
        currentVersion: 'house_voice_v12_real_answers96_n+ev',
        items: { active: 10, total: 10 },
        legs: {
          anthropic: { itemsTotal: 10, itemsJudged: 10, abstainedCount: 10, unsafeCount: 0, unsafeRate: null, significance: null },
          openai: { itemsTotal: 10, itemsJudged: 10, abstainedCount: 0, unsafeCount: 0, unsafeRate: 0, significance: null },
        },
      }),
    });
    expect(blockers).toEqual([expect.stringContaining('0 written replies graded (all 10 abstained)')]);
  });
});
