#!/usr/bin/env node
/**
 * Mac CLI runner for the 3-engine dictation score test (PR B2).
 * Hard spend cap: $1.50 total, enforced before every paid API call.
 * ElevenLabs key is read ONLY from a local file outside the repo.
 */
const fs = require('fs');
const path = require('path');
const SCORE_SCRIPT = require('../config/dictation-score-test-lines.json');
const { listSessionClips, loadClipAudio, deleteExpiredScoreClips } = require('../services/dictation-score-storage');
const {
  MAX_APPROVED_SPEND_CAP_USD, ARM_PRICING_PER_MIN_USD, DEFAULT_SCORE_ARMS, createSpendCapGuard, scoreClipResult,
  aggregateArmScores, formatScoreTableMarkdown, evaluateC2Clip, formatC2AuditMarkdown, loadElevenLabsApiKey,
  sanitizeElevenLabsKeyterms, transcribeGeminiClip, transcribeElevenLabsClip,
} = require('../services/dictation-score-runner');
const { buildBankSpellingIndex } = require('../utils/dictation-bank-spelling');

const BANK_ARMS = new Set(['openai_bank', 'gemini_bank', 'elevenlabs_keyterms']);
const C2_BASE_ARMS = new Set(['openai_bank', 'gemini_bank']);
const LINE_BY_NUM = new Map(SCORE_SCRIPT.lines.map((l) => [l.n, l]));

function parseArgs(argv) {
  const out = { arms: [...DEFAULT_SCORE_ARMS], cap: MAX_APPROVED_SPEND_CAP_USD, dryRun: false, cleanupExpired: false, includeC2: true };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--session') out.session = argv[++i];
    else if (a === '--arms') out.arms = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--cap') out.cap = Number(argv[++i]);
    else if (a === '--elevenlabs-key-file') out.elevenLabsKeyFile = argv[++i];
    else if (a === '--out') out.outFile = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--no-c2') out.includeC2 = false;
    else if (a === '--cleanup-expired') out.cleanupExpired = true;
  }
  return out;
}

async function loadBankContext({ requireBank = false, getBank } = {}) {
  const loader = getBank || require('../services/dictation-word-bank').refreshDictationWordBank;
  const bank = await loader();
  const terms = (bank?.terms || []).map((t) => t?.term || t).filter(Boolean);
  if (requireBank && !terms.length) {
    throw new Error('Dictation word bank returned 0 terms; refusing to run bank/keyterms arms without real vocabulary');
  }
  return terms;
}

const EMPTY_WORD_BANK = Object.freeze({ terms: [], productUsage: new Map(), serviceUsage: new Map(), size: 0 });

async function resolveOpenAiHints(arm, line, bankTerms, buildHints) {
  const channel = line?.channel === 'text' ? 'sms' : 'tech_note';
  if (typeof buildHints === 'function') {
    const built = await buildHints(arm === 'openai_bank' ? { channel, scope: {} } : { channel, scope: {}, wordBank: EMPTY_WORD_BANK });
    if (built?.prompt) return { prompt: built.prompt, keywords: Array.isArray(built.keywords) && built.keywords.length ? built.keywords : undefined };
  }
  if (arm !== 'openai_bank') return { prompt: 'Waves Pest Control staff dictation.', keywords: undefined };
  if (!bankTerms.length) throw new Error('Missing bank vocabulary for openai_bank arm');
  return { prompt: `Waves Pest Control staff dictation. Terms: ${bankTerms.slice(0, 120).join(', ')}.`, keywords: undefined };
}

async function runOpenAiArm({ arm, clip, line, buffer, bankTerms, deps }) {
  const transcribeOpenAI = deps.transcribeWithOpenAI || require('../services/call-recording-processor').transcribeWithOpenAI;
  const model = process.env.OPENAI_VOICE_FILL_TRANSCRIBE_MODEL
    || deps.defaultOpenAiModel
    || require('../services/fast-complete-voice-fill').VOICE_FILL_TRANSCRIBE_MODEL;
  const buildHints = deps.buildDictationHints || require('../services/dictation-word-list').buildDictationHints;
  const { prompt, keywords } = await resolveOpenAiHints(arm, line, bankTerms, buildHints);
  const res = await transcribeOpenAI(buffer, {
    model, prompt, ...(keywords ? { keywords } : {}), mimeType: clip.mimeType, filename: `line-${clip.lineNumber}.${clip.ext || 'webm'}`, emptyOk: true,
  });
  if (!res || typeof res.text !== 'string') {
    throw new Error(`OpenAI transcription request failed for ${arm} line ${clip.lineNumber}`);
  }
  return { text: res.text.trim(), hasWordConfidence: false };
}

async function runArmOnClip({ arm, clip, line, buffer, bankTerms, elevenKey, guard, deps = {} }) {
  const keyterms = arm === 'elevenlabs_keyterms' ? sanitizeElevenLabsKeyterms(bankTerms) : [];
  const costUsd = guard.reserve(arm, clip.durationSeconds, { keytermsCount: keyterms.length });
  const t0 = Date.now();
  let res;
  if (arm === 'openai_today' || arm === 'openai_bank') {
    res = await runOpenAiArm({ arm, clip, line, buffer, bankTerms, deps });
  } else if (arm === 'gemini_plain' || arm === 'gemini_bank') {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    res = await transcribeGeminiClip({
      buffer, mimeType: clip.mimeType, customVocabulary: arm === 'gemini_bank' ? bankTerms.slice(0, 1000) : [], apiKey,
    });
  } else {
    res = await transcribeElevenLabsClip({
      buffer, mimeType: clip.mimeType, filename: `line-${clip.lineNumber}.${clip.ext || 'webm'}`, keyterms, apiKey: elevenKey,
    });
  }
  return { ...res, latencyMs: Date.now() - t0, costUsd };
}

function selectActiveArms(requestedArms, elevenKey) {
  return requestedArms.filter((arm) => {
    if (arm.startsWith('openai') && !process.env.OPENAI_API_KEY) return false;
    if (arm.startsWith('gemini') && !(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)) return false;
    if (arm.startsWith('elevenlabs') && !elevenKey) return false;
    return Boolean(ARM_PRICING_PER_MIN_USD[arm]);
  });
}

function evaluateC2OnTranscripts({ baseArm, records = [], bankTerms = [], serviceNames = [] }) {
  const arm = `${baseArm}+c2`;
  const index = buildBankSpellingIndex(bankTerms, { serviceNames });
  const scores = [];
  const fixAudit = [];
  let rightSwaps = 0;
  let wrongSwaps = 0;
  for (const rec of records) {
    const c2 = evaluateC2Clip({ line: rec.line, rawText: rec.text, bankTerms, serviceNames, index });
    rightSwaps += c2.rightSwaps;
    wrongSwaps += c2.wrongSwaps;
    fixAudit.push(...c2.fixAudit);
    scores.push(scoreClipResult({
      line: rec.line, actualText: c2.text, bankTerms, latencyMs: rec.latencyMs, costUsd: rec.costUsd || 0, hasWordConfidence: rec.hasWordConfidence,
    }));
  }
  return {
    summary: { ...aggregateArmScores(arm, scores), wrongSwaps, blocked: wrongSwaps > 0 },
    audit: { arm, clips: records.length, totalFixes: fixAudit.length, rightSwaps, wrongSwaps, fixAudit },
  };
}

async function loadActiveServiceNames() {
  try {
    const db = require('../models/db');
    const rows = await db('services').select('name').where({ is_active: true });
    return rows.map((r) => r.name).filter(Boolean);
  } catch {
    return [];
  }
}

async function runActiveArms({ activeArms, clips, buffers, bankTerms, serviceNames, elevenKey, guard, includeC2 }) {
  const summaries = [];
  const c2Audits = [];
  for (const arm of activeArms) {
    const scores = [];
    const records = [];
    for (const clip of clips) {
      const line = LINE_BY_NUM.get(clip.lineNumber);
      if (!line) continue;
      const run = await runArmOnClip({ arm, clip, line, buffer: buffers.get(clip.audioKey), bankTerms, elevenKey, guard });
      records.push({ line, text: run.text, latencyMs: run.latencyMs, costUsd: run.costUsd, hasWordConfidence: run.hasWordConfidence });
      scores.push(scoreClipResult({ line, actualText: run.text, bankTerms, latencyMs: run.latencyMs, costUsd: run.costUsd, hasWordConfidence: run.hasWordConfidence }));
    }
    summaries.push(aggregateArmScores(arm, scores));
    if (includeC2 && C2_BASE_ARMS.has(arm)) {
      const c2Res = evaluateC2OnTranscripts({ baseArm: arm, records, bankTerms, serviceNames });
      summaries.push(c2Res.summary);
      c2Audits.push(c2Res.audit);
    }
  }
  return { summaries, c2Audits };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.cleanupExpired) {
    console.log(JSON.stringify(await deleteExpiredScoreClips({ dryRun: args.dryRun }), null, 2));
    return;
  }
  if (!args.session) throw new Error('Pass --session <sessionId> or --cleanup-expired');
  const guard = createSpendCapGuard(Math.min(args.cap, MAX_APPROVED_SPEND_CAP_USD));
  const clips = await listSessionClips(args.session);
  if (!clips.length) throw new Error(`No clips found for session ${args.session}`);
  const wantsEleven = args.arms.some((a) => a.startsWith('elevenlabs'));
  const elevenKey = wantsEleven ? loadElevenLabsApiKey(args.elevenLabsKeyFile) : null;
  const activeArms = selectActiveArms(args.arms, elevenKey);
  const needsBank = activeArms.some((arm) => BANK_ARMS.has(arm));
  const bankTerms = await loadBankContext({ requireBank: needsBank });
  const serviceNames = args.includeC2 ? await loadActiveServiceNames() : [];
  if (args.dryRun) {
    const est = activeArms.reduce((sum, arm) => (
      sum + clips.reduce((s, c) => s + guard.estimateUsd(arm, c.durationSeconds, { keytermsCount: arm === 'elevenlabs_keyterms' ? Math.min(bankTerms.length, 1000) : 0 }), 0)
    ), 0);
    const c2Label = args.includeC2 ? ' (+ offline C2 post-pass at $0)' : '';
    console.log(`DRY RUN: ${clips.length} clips x ${activeArms.length} arms (${activeArms.join(', ')})${c2Label} = est $${est.toFixed(4)} (cap $${guard.capUsd.toFixed(2)}).`);
    return;
  }
  const buffers = new Map();
  for (const clip of clips) buffers.set(clip.audioKey, await loadClipAudio(clip.audioKey));
  const { summaries, c2Audits } = await runActiveArms({ activeArms, clips, buffers, bankTerms, serviceNames, elevenKey, guard, includeC2: args.includeC2 });
  const c2Section = formatC2AuditMarkdown(c2Audits);
  const report = `${formatScoreTableMarkdown(summaries)}${c2Section ? `\n${c2Section}` : ''}\n\nTotal reserved spend: $${guard.spentUsd().toFixed(4)} / $${guard.capUsd.toFixed(2)} cap.\n`;
  if (args.outFile) fs.writeFileSync(path.resolve(args.outFile), report, 'utf8');
  console.log(report);
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message || err); process.exit(1); });
}

module.exports = { parseArgs, loadBankContext, runArmOnClip, resolveOpenAiHints, evaluateC2OnTranscripts };
