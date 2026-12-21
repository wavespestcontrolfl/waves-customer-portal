const fs = require('fs');
const os = require('os');
const path = require('path');
const SCORE_SCRIPT = require('../config/dictation-score-test-lines.json');
const {
  MAX_APPROVED_SPEND_CAP_USD,
  createSpendCapGuard,
  computeWordErrorRate,
  scoreClipResult,
  aggregateArmScores,
  pickWinningArm,
  formatScoreTableMarkdown,
  loadElevenLabsApiKey,
  sanitizeElevenLabsKeyterms,
  transcribeGeminiClip,
  transcribeElevenLabsClip,
} = require('../services/dictation-score-runner');

describe('dictation-score-runner', () => {
  test('enforces the approved $1.50 spend cap before paid API calls fire (fail-first guard)', () => {
    expect(() => createSpendCapGuard(1.51)).toThrow(/1\.50/);
    expect(() => createSpendCapGuard(0)).toThrow();
    expect(() => createSpendCapGuard(Number.NaN)).toThrow();

    const guard = createSpendCapGuard(MAX_APPROVED_SPEND_CAP_USD);
    // ElevenLabs keyterms (>100 terms) charges $0.004/min with a 20s min billable duration.
    const bigCallCost = guard.reserve('openai_bank', 60 * 300); // 300 min * $0.0045 = $1.35
    expect(bigCallCost).toBeCloseTo(1.35, 4);
    expect(guard.spentUsd()).toBeCloseTo(1.35, 4);

    // Next 40-min call ($0.18) would push spend to $1.53 > $1.50 and MUST throw before calling API.
    let apiCalled = false;
    expect(() => {
      guard.reserve('openai_bank', 60 * 40);
      apiCalled = true;
    }).toThrow(/SPEND_CAP|exceed \$1\.50/i);
    expect(apiCalled).toBe(false);
    // Refused call must not mutate spentUsd.
    expect(guard.spentUsd()).toBeCloseTo(1.35, 4);

    // Unknown/0-second duration falls back conservatively (never $0) and >100 keyterms applies 20s minimum.
    const g2 = createSpendCapGuard(0.05);
    const elCost = g2.reserve('elevenlabs_keyterms', 4, { keytermsCount: 250 });
    expect(elCost).toBeGreaterThanOrEqual((20 / 60) * 0.004 - 0.00001);
    const unknownDurCost = g2.reserve('gemini_plain', 0);
    expect(unknownDurCost).toBeGreaterThan(0);
  });

  test('scores WER, exact Waves key recall, zero-edit, negations, and unspoken bank words', () => {
    const line1 = SCORE_SCRIPT.lines[0];
    const exact = scoreClipResult({
      line: line1,
      actualText: 'Sprayed the perimeter with Taurus SC at 0.8 ounces per gallon, about 200 linear feet.',
      bankTerms: ['Taurus SC', 'Sedgehammer', 'Acelepryn'],
      latencyMs: 920,
      costUsd: 0.0006,
    });
    expect(exact.zeroEdit).toBe(true);
    expect(exact.keyHits).toBe(3);
    expect(exact.wer).toBe(0);
    expect(exact.unspokenBankWords).toEqual([]);

    const hallucinated = scoreClipResult({
      line: SCORE_SCRIPT.lines[2], // "Did not treat the backyard, two dogs were out..."
      actualText: 'Treated the backyard, 2 dogs were out with Sedgehammer. Customer asked us to come back Thursday.',
      bankTerms: ['Sedgehammer', 'Taurus SC'],
      latencyMs: 1100,
      costUsd: 0.0007,
    });
    expect(hallucinated.negationOk).toBe(false);
    expect(hallucinated.unspokenBankWords).toEqual(['Sedgehammer']);
    expect(hallucinated.zeroEdit).toBe(false);

    // Exact Waves spelling for hyphenated product names (Bora-Care) must not pass as "Bora Care".
    const line11 = SCORE_SCRIPT.lines[10];
    const misspelled = scoreClipResult({
      line: line11,
      actualText: 'Bora Care on the exposed wood in the attic, about 1,500 square feet.',
      bankTerms: ['Bora-Care'],
    });
    expect(misspelled.keyHits).toBe(1); // 1,500 square feet hits, Bora-Care misses
    expect(computeWordErrorRate('two dogs', '2 dogs').wer).toBe(0);
  });

  test('aggregates arms, picks winner avoiding negation failures, and renders Markdown table', () => {
    const a = aggregateArmScores('openai_bank', [
      scoreClipResult({ line: SCORE_SCRIPT.lines[0], actualText: SCORE_SCRIPT.lines[0].expect, latencyMs: 800, costUsd: 0.0006 }),
    ]);
    const b = aggregateArmScores('elevenlabs_keyterms', [
      scoreClipResult({ line: SCORE_SCRIPT.lines[2], actualText: 'Treated the backyard, two dogs were out.', latencyMs: 700, costUsd: 0.001, hasWordConfidence: true }),
    ]);
    expect(pickWinningArm([b, a]).arm).toBe('openai_bank');
    const md = formatScoreTableMarkdown([a, b]);
    expect(md).toContain('| openai_bank |');
    expect(md).toContain('| elevenlabs_keyterms |');
    expect(md).toContain('Pick: **openai_bank**');
  });

  test('loads ElevenLabs key only from outside the repo and formats Gemini/ElevenLabs API requests', async () => {
    expect(() => loadElevenLabsApiKey(path.resolve(__dirname, 'fake.key'))).toThrow(/outside the repository/);
    const tmpKey = path.join(os.tmpdir(), `waves-el-test-${Date.now()}.key`);
    fs.writeFileSync(tmpKey, 'el_test_secret_123\n', 'utf8');
    try {
      expect(loadElevenLabsApiKey(tmpKey)).toBe('el_test_secret_123');
    } finally {
      fs.unlinkSync(tmpKey);
    }

    expect(sanitizeElevenLabsKeyterms(['Taurus SC', 'Taurus SC', 'a'.repeat(55), 'one two three four five six'])).toEqual(['Taurus SC']);

    let geminiReq;
    const gemRes = await transcribeGeminiClip({
      buffer: Buffer.from('audio-bytes'),
      mimeType: 'audio/mp4',
      customVocabulary: ['Taurus SC', 'kyllinga'],
      apiKey: 'gem_key',
      fetchImpl: async (url, opts) => {
        geminiReq = { url, opts, body: JSON.parse(opts.body) };
        return { ok: true, json: async () => ({ output_text: 'Taurus SC applied' }) };
      },
    });
    expect(geminiReq.url).toContain('/v1beta/interactions');
    expect(geminiReq.body.model).toBe('gemini-transcribe-1');
    expect(geminiReq.body.generation_config.transcription_config.custom_vocabulary).toEqual(['Taurus SC', 'kyllinga']);
    expect(gemRes).toEqual({ text: 'Taurus SC applied', hasWordConfidence: false });

    const elRes = await transcribeElevenLabsClip({
      buffer: Buffer.from('audio-bytes'),
      mimeType: 'audio/webm',
      keyterms: ['Taurus SC'],
      apiKey: 'el_key',
      fetchImpl: async (url, opts) => {
        expect(url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
        expect(opts.headers['xi-api-key']).toBe('el_key');
        return {
          ok: true,
          json: async () => ({
            text: 'Taurus SC applied',
            words: [{ text: 'Taurus', type: 'word', logprob: -0.05 }],
          }),
        };
      },
    });
    expect(elRes).toEqual({ text: 'Taurus SC applied', hasWordConfidence: true });
  });
});
