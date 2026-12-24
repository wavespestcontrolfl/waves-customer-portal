const { billedUsage, runRowFor, replayContextForRun, calibrationForRun } = require('../services/lawn-visit-runs');

test('failed billed legs contribute tokens even when neither provider returns an answer', () => {
  expect(billedUsage({ failures: [{ usage: { input_tokens: 5, output_tokens: 1 } }, { reason: 'timeout' }], usage: null }))
    .toEqual({ input_tokens: 5, output_tokens: 1, reasoning_tokens: 0 });
  expect(billedUsage({ failures: [], usage: null })).toEqual({ input_tokens: null, output_tokens: null, reasoning_tokens: null });
});

test('unavailable runs discard raw/provider placeholders and missing context stays unknown', () => {
  const row = runRowFor({
    assessment: { id: 'a', customer_id: 'c' },
    analysis: { status: 'unavailable', reason: 'all_providers_failed', provider: 'gemini', model: 'placeholder', fallbackUsed: true,
      severities: {}, findings: [{ finding_id: 'F1' }], raw: { invalid: true } },
  });
  expect(row).toMatchObject({ provider: null, requested_model: null, fallback_used: false, raw_response: null, severities: null, vision_context: null });
  expect(row).not.toHaveProperty('scores_raw');
  expect(row).not.toHaveProperty('scores_adjusted');
  expect(JSON.parse(row.findings)).toEqual([]);
  expect(replayContextForRun(row)).toMatchObject({ exactInputEligible: false, omitted: [{ field: 'visionContext', reason: 'analysis_time_context_unavailable' }] });
});

test('replay context never includes notes and omitted notes make an exact-input comparison ineligible', () => {
  expect(replayContextForRun({ vision_context: '{"month":9}', technician_notes_present: false }))
    .toEqual({ visionContext: { month: 9 }, omitted: [], exactInputEligible: true });
  for (const run of [
    { vision_context: { month: 9 }, technician_notes_present: true },
    { vision_context: { month: 9, technicianNotes: 'private phrase' }, technician_notes_present: false },
  ]) {
    expect(replayContextForRun(run)).toEqual({ visionContext: { month: 9 }, omitted: [{ field: 'technicianNotes', reason: 'intentionally_not_stored' }], exactInputEligible: false });
  }
  expect(replayContextForRun({ vision_context: {}, technician_notes_present: false })).toMatchObject({ exactInputEligible: true });
  expect(replayContextForRun({ vision_context: {} })).toMatchObject({ exactInputEligible: false, omitted: [{ field: 'technicianNotes', reason: 'presence_unknown' }] });
  expect(replayContextForRun({ vision_context: '[]', technician_notes_present: false })).toMatchObject({ visionContext: null, exactInputEligible: false });
});

test('calibration for a run leaves out the sub-scores that only hold the Condition score', () => {
  const final = { turf_density: 70, weed_suppression: 80, color_health: 70, fungus_control: 80, thatch_level: 85, stress_damage: 80 };
  const ai = { ...final, fungus_control: 20, stress_damage: 20 };
  const run = (extra) => ({ reconciliation: JSON.stringify({ confirmation: { final_scores: final, ai_scores: ai, calibration_eligible: true, technician_id: 't1', ...extra } }) });
  expect(calibrationForRun({}, run({ synthetic_sub_scores: ['fungus_control'] })))
    .toEqual({ aiScores: ai, finalScores: { ...final, fungus_control: null }, technicianId: 't1' });
  // A confirmation saved before the key existed compares every score, as before.
  expect(calibrationForRun({}, run({})).finalScores).toEqual(final);
});
