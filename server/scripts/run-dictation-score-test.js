#!/usr/bin/env node
/**
 * Mac CLI runner for the 3-engine dictation score test (PR B1).
 * Hard spend cap: $1.50 total, enforced before every paid API call.
 * ElevenLabs key is read ONLY from a local file outside the repo.
 */
const fs = require('fs');
const path = require('path');
const SCORE_SCRIPT = require('../config/dictation-score-test-lines.json');
const { listSessionClips, loadClipAudio, deleteExpiredScoreClips } = require('../services/dictation-score-storage');
const {
  MAX_APPROVED_SPEND_CAP_USD, ARM_PRICING_PER_MIN_USD, createSpendCapGuard, scoreClipResult,
  aggregateArmScores, formatScoreTableMarkdown, loadElevenLabsApiKey, sanitizeElevenLabsKeyterms,
  transcribeGeminiClip, transcribeElevenLabsClip,
} = require('../services/dictation-score-runner');

const ALL_ARMS = Object.keys(ARM_PRICING_PER_MIN_USD);
const LINE_BY_NUM = new Map(SCORE_SCRIPT.lines.map((l) => [l.n, l]));

function parseArgs(argv) {
  const out = { arms: ALL_ARMS, cap: MAX_APPROVED_SPEND_CAP_USD, dryRun: false, cleanupExpired: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--session') out.session = argv[++i];
    else if (a === '--arms') out.arms = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--cap') out.cap = Number(argv[++i]);
    else if (a === '--elevenlabs-key-file') out.elevenLabsKeyFile = argv[++i];
    else if (a === '--out') out.outFile = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--cleanup-expired') out.cleanupExpired = true;
  }
  return out;
}

async function loadBankContext() {
  try {
    const { getDictationWordBank } = require('../services/dictation-word-bank');
    const bank = await getDictationWordBank();
    return (bank?.terms || []).map((t) => t.term).filter(Boolean);
  } catch {
    return [];
  }
}

async function runArmOnClip({ arm, clip, buffer, bankTerms, elevenKey, guard }) {
  const keyterms = arm === 'elevenlabs_keyterms' ? sanitizeElevenLabsKeyterms(bankTerms) : [];
  const costUsd = guard.reserve(arm, clip.durationSeconds, { keytermsCount: keyterms.length });
  const t0 = Date.now();
  if (arm === 'openai_today' || arm === 'openai_bank') {
    const { transcribeWithOpenAI } = require('../services/call-recording-processor');
    const { VOICE_FILL_TRANSCRIBE_MODEL } = require('../services/fast-complete-voice-fill');
    const prompt = arm === 'openai_bank' && bankTerms.length
      ? `Waves Pest Control staff dictation. Terms: ${bankTerms.slice(0, 120).join(', ')}.`
      : 'Waves Pest Control staff dictation.';
    const res = await transcribeWithOpenAI(buffer, {
      model: process.env.OPENAI_VOICE_FILL_TRANSCRIBE_MODEL || VOICE_FILL_TRANSCRIBE_MODEL,
      prompt,
      mimeType: clip.mimeType,
      filename: `line-${clip.lineNumber}.${clip.ext || 'webm'}`,
      emptyOk: true,
    });
    return { text: String(res?.text || '').trim(), hasWordConfidence: false, latencyMs: Date.now() - t0, costUsd };
  }
  if (arm === 'gemini_plain' || arm === 'gemini_bank') {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    const res = await transcribeGeminiClip({
      buffer, mimeType: clip.mimeType, customVocabulary: arm === 'gemini_bank' ? bankTerms.slice(0, 1000) : [], apiKey,
    });
    return { ...res, latencyMs: Date.now() - t0, costUsd };
  }
  const res = await transcribeElevenLabsClip({
    buffer, mimeType: clip.mimeType, filename: `line-${clip.lineNumber}.${clip.ext || 'webm'}`,
    keyterms, apiKey: elevenKey,
  });
  return { ...res, latencyMs: Date.now() - t0, costUsd };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.cleanupExpired) {
    const res = await deleteExpiredScoreClips({ dryRun: args.dryRun });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (!args.session) throw new Error('Pass --session <sessionId> or --cleanup-expired');
  const guard = createSpendCapGuard(Math.min(args.cap, MAX_APPROVED_SPEND_CAP_USD));
  const clips = await listSessionClips(args.session);
  if (!clips.length) throw new Error(`No clips found for session ${args.session}`);
  const bankTerms = await loadBankContext();
  const elevenKey = loadElevenLabsApiKey(args.elevenLabsKeyFile);
  const activeArms = args.arms.filter((arm) => {
    if (arm.startsWith('openai') && !process.env.OPENAI_API_KEY) return false;
    if (arm.startsWith('gemini') && !(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)) return false;
    if (arm.startsWith('elevenlabs') && !elevenKey) return false;
    return Boolean(ARM_PRICING_PER_MIN_USD[arm]);
  });
  if (args.dryRun) {
    const est = activeArms.reduce((sum, arm) => (
      sum + clips.reduce((s, c) => s + guard.estimateUsd(arm, c.durationSeconds, { keytermsCount: arm === 'elevenlabs_keyterms' ? Math.min(bankTerms.length, 1000) : 0 }), 0)
    ), 0);
    console.log(`DRY RUN: ${clips.length} clips x ${activeArms.length} arms (${activeArms.join(', ')}) = est $${est.toFixed(4)} (cap $${guard.capUsd.toFixed(2)}).`);
    return;
  }
  const buffers = new Map();
  for (const clip of clips) buffers.set(clip.audioKey, await loadClipAudio(clip.audioKey));
  const summaries = [];
  for (const arm of activeArms) {
    const scores = [];
    for (const clip of clips) {
      const line = LINE_BY_NUM.get(clip.lineNumber);
      if (!line) continue;
      const run = await runArmOnClip({ arm, clip, buffer: buffers.get(clip.audioKey), bankTerms, elevenKey, guard });
      scores.push(scoreClipResult({ line, actualText: run.text, bankTerms, latencyMs: run.latencyMs, costUsd: run.costUsd, hasWordConfidence: run.hasWordConfidence }));
    }
    summaries.push(aggregateArmScores(arm, scores));
  }
  const report = `${formatScoreTableMarkdown(summaries)}\n\nTotal reserved spend: $${guard.spentUsd().toFixed(4)} / $${guard.capUsd.toFixed(2)} cap.\n`;
  if (args.outFile) fs.writeFileSync(path.resolve(args.outFile), report, 'utf8');
  console.log(report);
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message || err); process.exit(1); });
}
