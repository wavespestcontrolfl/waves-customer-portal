/**
 * Dictation 3-engine score-test runner core: hard $1.50 SpendCapGuard,
 * pure scoring (WER, Waves key-word recall, zero-edit, negations, unspoken
 * bank words), Gemini Transcribe 1 + ElevenLabs Scribe v3 adapters, and
 * Markdown report table (PR B1).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_APPROVED_SPEND_CAP_USD = 1.50;
const MICRO = 1_000_000;
const MAX_CLIP_DURATION_SEC = 300;
const ELEVENLABS_KEYTERMS_MIN_SEC = 20;
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const ARM_PRICING_PER_MIN_USD = Object.freeze({
  openai_today: 0.0045,
  openai_bank: 0.0045,
  gemini_plain: 0.0032,
  gemini_bank: 0.0032,
  elevenlabs_plain: 0.003333,
  elevenlabs_keyterms: 0.004,
});

const WORD_NUMS = Object.freeze({
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
});
const NEGATION_RE = /^(?:not|no|never|none|without|don't|didn't|doesn't|won't|can't|couldn't|shouldn't|isn't|aren't|wasn't|weren't)$/;

function spendCapError(message, details = {}) {
  return Object.assign(new Error(message), { code: 'SPEND_CAP_EXCEEDED', ...details });
}

function estimateCallCostMicro(arm, durationSeconds, { keytermsCount = 0 } = {}) {
  const rate = ARM_PRICING_PER_MIN_USD[arm];
  if (!rate) throw new Error(`Unknown score-test arm: ${arm}`);
  const rawSec = Number(durationSeconds);
  if (!Number.isFinite(rawSec) || rawSec <= 0 || rawSec > MAX_CLIP_DURATION_SEC) {
    throw new Error(`Clip durationSeconds must be measured (> 0 and <= ${MAX_CLIP_DURATION_SEC}s) before paid transcription`);
  }
  let billableSec = Math.max(1, rawSec);
  if (arm === 'elevenlabs_keyterms' && Number(keytermsCount) > 100) {
    billableSec = Math.max(billableSec, ELEVENLABS_KEYTERMS_MIN_SEC);
  }
  return Math.ceil((billableSec / 60) * rate * MICRO);
}

/** Fail-closed spend cap guard: checks and reserves cost in integer microdollars before every paid call. */
function createSpendCapGuard(capUsd = MAX_APPROVED_SPEND_CAP_USD) {
  const cap = Number(capUsd);
  if (!Number.isFinite(cap) || cap <= 0 || cap > MAX_APPROVED_SPEND_CAP_USD) {
    throw new Error(`Spend cap must be > $0 and <= $${MAX_APPROVED_SPEND_CAP_USD.toFixed(2)}`);
  }
  const capMicro = Math.round(cap * MICRO);
  let spentMicro = 0;
  let calls = 0;
  return {
    capUsd: cap,
    spentUsd: () => spentMicro / MICRO,
    remainingUsd: () => (capMicro - spentMicro) / MICRO,
    calls: () => calls,
    estimateUsd: (arm, durationSeconds, opts) => estimateCallCostMicro(arm, durationSeconds, opts) / MICRO,
    reserve(arm, durationSeconds, opts = {}) {
      const nextMicro = estimateCallCostMicro(arm, durationSeconds, opts);
      if (spentMicro + nextMicro > capMicro) {
        throw spendCapError(
          `Refused ${arm}: estimated $${(nextMicro / MICRO).toFixed(4)} would exceed $${cap.toFixed(2)} cap (spent $${(spentMicro / MICRO).toFixed(4)})`,
          { arm, spentUsd: spentMicro / MICRO, nextUsd: nextMicro / MICRO, capUsd: cap },
        );
      }
      spentMicro += nextMicro;
      calls += 1;
      return nextMicro / MICRO;
    },
  };
}

const isIntTok = (t) => /^\d+$/.test(String(t || ''));
const isSingleDigitTok = (t) => /^[0-9]$/.test(String(t || ''));

function collapseMagnitude(tokens, idx) {
  let total = isIntTok(tokens[idx]) ? Number(tokens[idx]) : 1;
  let cur = isIntTok(tokens[idx]) ? idx + 1 : idx;
  if (tokens[cur] === 'thousand') {
    total *= 1000;
    cur += 1;
    if (isIntTok(tokens[cur]) && tokens[cur + 1] === 'hundred') {
      total += Number(tokens[cur]) * 100;
      cur += 2;
    }
  } else if (tokens[cur] === 'hundred') {
    total *= 100;
    cur += 1;
  } else {
    return null;
  }
  if (tokens[cur] === 'and' && isIntTok(tokens[cur + 1])) cur += 1;
  if (isIntTok(tokens[cur]) && Number(tokens[cur]) < 100) {
    total += Number(tokens[cur]);
    cur += 1;
  }
  return { value: String(total), next: cur };
}

function collapsePointDecimal(tokens, idx) {
  const hasInt = isIntTok(tokens[idx]) && tokens[idx + 1] === 'point';
  const pointIdx = hasInt ? idx + 1 : (tokens[idx] === 'point' ? idx : -1);
  if (pointIdx < 0 || !isSingleDigitTok(tokens[pointIdx + 1])) return null;
  let digits = '';
  let cur = pointIdx + 1;
  while (cur < tokens.length && isSingleDigitTok(tokens[cur]) && digits.length < 4) {
    digits += tokens[cur];
    cur += 1;
  }
  const intPart = hasInt ? tokens[idx] : '0';
  return { value: `${intPart}.${digits}`, next: cur };
}

function collapseCompoundNumbers(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const dec = collapsePointDecimal(tokens, i);
    if (dec) { out.push(dec.value); i = dec.next - 1; continue; }
    const mag = collapseMagnitude(tokens, i);
    if (mag) { out.push(mag.value); i = mag.next - 1; continue; }
    if (tokens[i] === 'half' && tokens[i + 1] === 'an') { out.push('0.5'); i += 1; continue; }
    if (tokens[i] === 'dollars' && out.length && /^\d+(?:\.\d+)?$/.test(out[out.length - 1])) {
      out[out.length - 1] = `$${out[out.length - 1]}`;
      continue;
    }
    out.push(tokens[i]);
  }
  return out;
}

function normalizeTokens(text) {
  const cleaned = String(text || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/(\d),(\d{3})\b/g, '$1$2')
    .replace(/(^|\s)\.(\d)/g, '$10.$2')
    .replace(/[^a-z0-9'$:.\s-]/g, ' ')
    .replace(/-/g, ' ');
  const raw = cleaned.split(/\s+/).map((t) => t.replace(/^[.'$]+|[.:]+$/g, (m) => (m === '$' ? '$' : ''))).filter(Boolean);
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const w = raw[i].replace(/\.+$/g, '');
    if (!w) continue;
    const n1 = WORD_NUMS[w];
    const n2 = i + 1 < raw.length ? WORD_NUMS[raw[i + 1].replace(/\.+$/g, '')] : null;
    if (n1 >= 20 && n1 <= 90 && n1 % 10 === 0 && n2 > 0 && n2 < 10) {
      out.push(String(n1 + n2));
      i += 1;
    } else if (n1 != null) {
      out.push(String(n1));
    } else {
      out.push(w);
    }
  }
  return collapseCompoundNumbers(out);
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const prev = Array.from({ length: n + 1 }, (_, j) => j);
  const curr = new Array(n + 1);
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
  }
  return prev[n];
}

function computeWordErrorRate(expected, actual) {
  const ref = normalizeTokens(expected);
  const hyp = normalizeTokens(actual);
  if (!ref.length) return { errors: hyp.length, refWords: 0, wer: hyp.length ? 1 : 0 };
  const errors = levenshtein(ref, hyp);
  return { errors, refWords: ref.length, wer: errors / ref.length };
}

function hasSubsequence(haystack, needle) {
  if (!needle.length || needle.length > haystack.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    let ok = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isNumericKey = (key) => /[\d$]/.test(key) || /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|fifty)\b/i.test(key);

function keyMatched(key, actual, actualNormTokens) {
  const k = String(key || '').trim();
  if (!k) return true;
  if (isNumericKey(k)) {
    const keyNorm = normalizeTokens(k);
    if (hasSubsequence(actualNormTokens, keyNorm)) return true;
  }
  const exactRe = new RegExp(`(?<![a-z0-9])${escapeRe(k.toLowerCase())}(?![a-z0-9])`);
  return exactRe.test(String(actual || '').toLowerCase().replace(/[\u2018\u2019]/g, "'"));
}

function countNegations(text) {
  return normalizeTokens(text).filter((t) => NEGATION_RE.test(t)).length;
}

function findUnspokenBankWords(expected, actual, bankTerms = []) {
  const expLow = String(expected || '').toLowerCase();
  const actLow = String(actual || '').toLowerCase();
  const hits = [];
  for (const raw of bankTerms) {
    const term = String(raw || '').trim();
    if (term.length < 4) continue;
    const re = new RegExp(`(?<![a-z0-9])${escapeRe(term.toLowerCase())}(?![a-z0-9])`);
    if (re.test(actLow) && !re.test(expLow)) hits.push(term);
  }
  return hits;
}

function isZeroEditMatch(actual, expectedNorm, actualNorm, keyHits, keyTotal) {
  return Boolean(actual) && keyHits === keyTotal && expectedNorm.join(' ') === actualNorm.join(' ');
}

function scoreClipResult(opts) {
  const { line = {}, actualText = '', bankTerms = [], latencyMs = 0, costUsd = 0, hasWordConfidence = false } = opts;
  const actual = String(actualText).trim();
  const expected = String(line.expect || '');
  const keys = Array.isArray(line.keys) ? line.keys : [];
  const actualNorm = normalizeTokens(actual);
  const expectedNorm = normalizeTokens(expected);
  const werStats = computeWordErrorRate(expected, actual);
  const keyHits = keys.filter((k) => keyMatched(k, actual, actualNorm)).length;
  return {
    lineNumber: line.n ?? null,
    empty: !actual,
    ...werStats,
    keyHits,
    keyTotal: keys.length,
    zeroEdit: isZeroEditMatch(actual, expectedNorm, actualNorm, keyHits, keys.length),
    negationOk: countNegations(actual) >= countNegations(expected),
    unspokenBankWords: findUnspokenBankWords(expected, actual, bankTerms),
    latencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
    costUsd: Number(costUsd) || 0,
    hasWordConfidence: Boolean(hasWordConfidence),
  };
}

function aggregateArmScores(arm, clipScores = []) {
  const n = clipScores.length;
  const sum = (fn) => clipScores.reduce((acc, s) => acc + fn(s), 0);
  const refWords = sum((s) => s.refWords);
  const errors = sum((s) => s.errors);
  const keyTotal = sum((s) => s.keyTotal);
  const keyHits = sum((s) => s.keyHits);
  return {
    arm,
    clips: n,
    keyRecallPct: keyTotal ? Number(((keyHits / keyTotal) * 100).toFixed(1)) : 0,
    zeroEditPct: n ? Number(((sum((s) => (s.zeroEdit ? 1 : 0)) / n) * 100).toFixed(1)) : 0,
    werPct: refWords ? Number(((errors / refWords) * 100).toFixed(2)) : 0,
    negationFails: sum((s) => (s.negationOk ? 0 : 1)),
    unspokenBankWords: sum((s) => s.unspokenBankWords.length),
    emptyCount: sum((s) => (s.empty ? 1 : 0)),
    avgLatencySec: n ? Number((sum((s) => s.latencyMs) / n / 1000).toFixed(2)) : 0,
    totalCostUsd: Number(sum((s) => s.costUsd).toFixed(4)),
    hasWordConfidence: clipScores.some((s) => s.hasWordConfidence),
  };
}

function pickWinningArm(summaries = []) {
  const valid = summaries.filter((s) => s.clips > 0);
  if (!valid.length) return null;
  const ranked = [...valid].sort((a, b) => (
    (a.negationFails - b.negationFails)
    || (b.keyRecallPct - a.keyRecallPct)
    || (b.zeroEditPct - a.zeroEditPct)
    || (a.werPct - b.werPct)
    || (a.unspokenBankWords - b.unspokenBankWords)
    || (a.totalCostUsd - b.totalCostUsd)
  ));
  return ranked[0];
}

function formatScoreTableMarkdown(summaries = []) {
  const header = [
    '| Arm | Clips | Key recall | Zero-edit | WER | Negation fails | Unspoken bank words | Empty | Avg sec | Cost | Word conf |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |',
  ];
  const rows = summaries.map((s) => (
    `| ${s.arm} | ${s.clips} | ${s.keyRecallPct.toFixed(1)}% | ${s.zeroEditPct.toFixed(1)}% | ${s.werPct.toFixed(2)}% | ${s.negationFails} | ${s.unspokenBankWords} | ${s.emptyCount} | ${s.avgLatencySec.toFixed(2)}s | $${s.totalCostUsd.toFixed(4)} | ${s.hasWordConfidence ? 'yes' : 'no'} |`
  ));
  const winner = pickWinningArm(summaries);
  const pickLine = winner
    ? `\nPick: **${winner.arm}** (${winner.keyRecallPct.toFixed(1)}% key recall, ${winner.zeroEditPct.toFixed(1)}% zero-edit, ${winner.werPct.toFixed(2)}% WER, ${winner.negationFails} negation fails, $${winner.totalCostUsd.toFixed(4)}).`
    : '\nPick: none (no clips scored).';
  return `${[...header, ...rows].join('\n')}${pickLine}`;
}

function loadElevenLabsApiKey(explicitPath) {
  const keyPath = path.resolve(explicitPath || process.env.ELEVENLABS_API_KEY_FILE || path.join(os.homedir(), '.config', 'waves-elevenlabs.key'));
  if (keyPath === REPO_ROOT || keyPath.startsWith(`${REPO_ROOT}${path.sep}`)) {
    throw new Error('ElevenLabs key file must live outside the repository');
  }
  if (!fs.existsSync(keyPath)) return null;
  const val = fs.readFileSync(keyPath, 'utf8').trim();
  return val || null;
}

function sanitizeElevenLabsKeyterms(terms = []) {
  const out = [];
  const seen = new Set();
  for (const raw of terms) {
    const t = String(raw || '').trim();
    if (!t || t.length > 50 || t.split(/\s+/).length > 5) continue;
    const low = t.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(t);
    if (out.length >= 1000) break;
  }
  return out;
}

async function transcribeGeminiClip({ buffer, mimeType = 'audio/webm', customVocabulary = [], apiKey, fetchImpl = fetch }) {
  if (!apiKey) throw new Error('Missing Gemini API key');
  const vocab = customVocabulary.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 1000);
  const body = {
    model: 'gemini-transcribe-1',
    input: [{ type: 'audio', data: buffer.toString('base64'), mime_type: mimeType }],
    generation_config: {
      transcription_config: {
        language_codes: ['en-US'],
        ...(vocab.length ? { custom_vocabulary: vocab } : {}),
      },
    },
  };
  const resp = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`Gemini transcribe HTTP ${resp.status}`);
  const data = (await resp.json()) || {};
  const outputs = Array.isArray(data.outputs) ? data.outputs : [];
  const text = String(data.output_text || outputs.find((o) => typeof o?.text === 'string')?.text || data.text || '').trim();
  const words = Array.isArray(data.words) ? data.words : outputs.flatMap((o) => (Array.isArray(o?.words) ? o.words : []));
  const hasWordConfidence = words.some((w) => Number.isFinite(w?.confidence) || Number.isFinite(w?.logprob));
  return { text, hasWordConfidence };
}

async function transcribeElevenLabsClip({ buffer, mimeType = 'audio/webm', filename = 'clip.webm', keyterms = [], apiKey, fetchImpl = fetch }) {
  if (!apiKey) throw new Error('Missing ElevenLabs API key');
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), filename);
  form.append('model_id', 'scribe_v3');
  form.append('language_code', 'eng');
  for (const term of sanitizeElevenLabsKeyterms(keyterms)) form.append('keyterms', term);
  const resp = await fetchImpl('https://api.elevenlabs.io/v1/speech-to-text', {
    method: 'POST',
    headers: { 'xi-api-key': apiKey },
    body: form,
  });
  if (!resp.ok) throw new Error(`ElevenLabs transcribe HTTP ${resp.status}`);
  const data = (await resp.json()) || {};
  const words = Array.isArray(data.words) ? data.words : [];
  const hasWordConfidence = words.some((w) => w?.type === 'word' && Number.isFinite(w?.logprob) && w.logprob !== 0);
  return { text: String(data.text || '').trim(), hasWordConfidence };
}

module.exports = {
  MAX_APPROVED_SPEND_CAP_USD,
  ARM_PRICING_PER_MIN_USD,
  estimateCallCostMicro,
  createSpendCapGuard,
  normalizeTokens,
  computeWordErrorRate,
  scoreClipResult,
  aggregateArmScores,
  pickWinningArm,
  formatScoreTableMarkdown,
  loadElevenLabsApiKey,
  sanitizeElevenLabsKeyterms,
  transcribeGeminiClip,
  transcribeElevenLabsClip,
};
