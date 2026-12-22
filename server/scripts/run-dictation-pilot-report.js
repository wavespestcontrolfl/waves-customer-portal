#!/usr/bin/env node
/**
 * Report for the 7-day admin-only dictation pilot (owner 2026-12-22): live OpenAI words vs
 * Gemini Transcribe 1 on the same real clips, vs the wording a person finally kept, plus the
 * offline PR C2 spelling pass ($0). OpenAI is never called again: its words were saved live.
 *
 *   --dry-run            counts and the Gemini estimate, spends $0
 *   --no-gemini          edits and C2 only, $0
 *   --days N | --from YYYY-MM-DD --to YYYY-MM-DD   (default: 7 days ending today, ET)
 *   --cap USD            Gemini spend cap (default 0.50, most 1.50), checked before every call
 *   --cleanup-expired    delete pilot objects older than 7 days, then stop
 *   --out PATH           also write the report (owner-only file: it holds customer wording)
 */
const fs = require('fs');
const path = require('path');
const { listPilotObjects, loadPilotJson, loadPilotAudio, deleteExpiredPilotClips } = require('../services/dictation-pilot-storage');
const {
  createSpendCapGuard, computeWordErrorRate, normalizeTokens, evaluateC2Clip, transcribeGeminiClip,
} = require('../services/dictation-score-runner');
const { buildBankSpellingIndex } = require('../utils/dictation-bank-spelling');
const { formatDictationDeterministic } = require('../utils/dictation-format');
const { scrubPansDetailed } = require('../utils/pan-scrub');
const { etDateString, addETDays } = require('../utils/datetime-et');

const DEFAULT_CAP_USD = 0.5;
const GEMINI_ARM = 'gemini_bank';
const VALUE_FLAGS = { '--days': 'days', '--from': 'from', '--to': 'to', '--cap': 'cap', '--out': 'out' };
const SWITCH_FLAGS = { '--dry-run': 'dryRun', '--cleanup-expired': 'cleanupExpired', '--no-gemini': 'noGemini' };

function parseArgs(argv, now = new Date()) {
  const out = { days: 7, cap: DEFAULT_CAP_USD, dryRun: false, cleanupExpired: false, noGemini: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (VALUE_FLAGS[argv[i]]) { out[VALUE_FLAGS[argv[i]]] = argv[i + 1]; i += 1; }
    else if (SWITCH_FLAGS[argv[i]]) out[SWITCH_FLAGS[argv[i]]] = true;
    // A mistyped --dry-run must not become a paid run.
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  const days = Number(out.days);
  if (!Number.isInteger(days) || days < 1 || days > 31) throw new Error('--days must be 1..31');
  out.to = out.to || etDateString(now);
  out.from = out.from || etDateString(addETDays(new Date(`${out.to}T17:00:00Z`), -(days - 1)));
  return out;
}

async function loadPilotWindow({ from, to }, deps = {}) {
  const keys = (await listPilotObjects({ sinceEtDate: from, untilEtDate: to }, deps)).map((o) => o.Key).filter((k) => k.endsWith('.json'));
  const clips = [];
  const edits = [];
  for (const key of keys) {
    const row = await loadPilotJson(key, deps);
    (row.editId ? edits : clips).push(row);
  }
  const byTime = (a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt));
  return { clips: clips.sort(byTime), edits: edits.sort(byTime) };
}

/** Cost of one clip, or null when it cannot be priced (no measured length) or has no saved audio. */
function clipEstimate(guard, clip) {
  if (!clip.audioKey) return null;
  try { return guard.estimateUsd(GEMINI_ARM, clip.durationSeconds); } catch { return null; }
}

function formatDryRun({ clips, edits, guard, from, to }) {
  const estimates = clips.map((c) => clipEstimate(guard, c));
  const total = estimates.reduce((sum, e) => sum + (e || 0), 0);
  const minutes = clips.reduce((sum, c) => sum + (Number(c.durationSeconds) || 0), 0) / 60;
  return `DRY RUN ${from} to ${to}: ${clips.length} clips (${clips.filter((c) => c.empty).length} empty), ${edits.length} edit records, `
    + `${minutes.toFixed(1)} minutes of speech. Gemini estimate $${total.toFixed(4)} (cap $${guard.capUsd.toFixed(2)}); `
    + `${estimates.filter((e) => e === null).length} clips cannot be sent. Spent $0.\n`;
}

// The live OpenAI words went through the text formatter before a person saw them; Gemini's get the same.
function formatLikeLive(clip, text) {
  return clip.surface === 'visit_note' ? text : formatDictationDeterministic(text, { channel: clip.channel || 'general' }).text;
}

/** Runs Gemini on every clip that can be priced. The cap is reserved before each call; reaching it stops the run. */
async function transcribeWithGemini({ clips, guard, bankTerms, apiKey, deps = {} }) {
  const transcribe = deps.transcribeGeminiClip || transcribeGeminiClip;
  const loadAudio = deps.loadPilotAudio || loadPilotAudio;
  const result = { texts: new Map(), failed: 0, notSent: 0, capReached: false };
  for (const clip of clips) {
    if (clipEstimate(guard, clip) === null) { result.notSent += 1; continue; }
    try {
      const buffer = await loadAudio(clip.audioKey);
      guard.reserve(GEMINI_ARM, clip.durationSeconds);
      const { text } = await transcribe({ buffer, mimeType: clip.mimeType, customVocabulary: bankTerms.slice(0, 1000), apiKey });
      result.texts.set(clip.clipId, scrubPansDetailed(String(text || '')).text);
    } catch (err) {
      if (err?.code === 'SPEND_CAP_EXCEEDED') { result.capReached = true; break; }
      result.failed += 1;
    }
  }
  return result;
}

const sameWords = (a, b) => normalizeTokens(a).join(' ') === normalizeTokens(b).join(' ');

/** One sent draft scored against the wording the person kept. Null when a clip or its Gemini words are missing. */
function compareDraft({ edit, clipsById, geminiTexts, c2 }) {
  const clips = edit.clipIds.map((id) => clipsById.get(id));
  if (clips.some((c) => !c)) return null;
  const openai = clips.map((c) => c.formattedText).join(' ');
  const hasGemini = clips.every((c) => geminiTexts.has(c.clipId));
  const gemini = hasGemini ? clips.map((c) => formatLikeLive(c, geminiTexts.get(c.clipId))).join(' ') : null;
  const errorsVs = (text) => computeWordErrorRate(edit.finalText, text).errors;
  const c2For = (text) => (c2 ? evaluateC2Clip({ line: { expect: edit.finalText }, rawText: text, bankTerms: c2.bankTerms, index: c2.index }) : null);
  return {
    edit,
    edited: edit.editPairs.length > 0,
    openai: { text: openai, errors: errorsVs(openai), c2: c2For(openai) },
    gemini: hasGemini ? { text: gemini, errors: errorsVs(gemini), c2: c2For(gemini) } : null,
  };
}

const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(0)}%` : 'n/a');
const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

function c2Line(name, drafts, pick) {
  const runs = drafts.map((d) => pick(d)?.c2).filter(Boolean);
  const wrong = runs.reduce((sum, r) => sum + r.wrongSwaps, 0);
  const right = runs.reduce((sum, r) => sum + r.rightSwaps, 0);
  return `- Offline spelling pass (C2) on ${name}: ${right} right, ${wrong} wrong swaps${wrong ? ' (BLOCKED)' : ''}`;
}

function summaryLines({ clips, edits, drafts, gemini }) {
  const submitted = edits.filter((e) => e.action === 'submitted');
  const untouched = submitted.filter((e) => !e.editPairs.length).length;
  const lines = [
    `- Clips: ${clips.length}, empty: ${clips.filter((c) => c.empty).length}`,
    `- Drafts sent: ${submitted.length}, sent with no edits: ${untouched} (${pct(untouched, submitted.length)})`,
  ];
  if (gemini) {
    const compared = clips.filter((c) => gemini.texts.has(c.clipId));
    const agree = compared.filter((c) => sameWords(c.heard, gemini.texts.get(c.clipId))).length;
    const edited = drafts.filter((d) => d.edited && d.gemini);
    lines.push(
      `- OpenAI and Gemini heard the same words: ${agree} of ${compared.length} (${pct(agree, compared.length)})`,
      `- Edited drafts where Gemini was closer to the final wording: ${edited.filter((d) => d.gemini.errors < d.openai.errors).length} of ${edited.length}, exact: ${edited.filter((d) => d.gemini.errors === 0).length}, OpenAI closer: ${edited.filter((d) => d.openai.errors < d.gemini.errors).length}`,
      `- Gemini calls failed: ${gemini.failed}, clips not sent (no audio or length): ${gemini.notSent}${gemini.capReached ? ', STOPPED at the spend cap: results are partial' : ''}`,
      '- People edited the OpenAI words, so the final wording leans toward OpenAI.',
    );
  }
  lines.push(c2Line('OpenAI', drafts, (d) => d.openai));
  if (gemini) lines.push(c2Line('Gemini', drafts, (d) => d.gemini));
  return lines;
}

/** The words that changed, with two words either side; the shared start and end of the draft are dropped. */
function wordDiff(before, after) {
  const a = oneLine(before).split(' ');
  const b = oneLine(after).split(' ');
  const most = Math.min(a.length, b.length);
  let start = 0;
  while (start < most && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < most - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const cut = (words) => words.slice(Math.max(0, start - 2), Math.min(words.length, words.length - end + 2)).join(' ');
  return `"${cut(a)}" -> "${cut(b)}"`;
}

function editLines(draft) {
  const out = [`### ${draft.edit.etDate} ${draft.edit.surface}`];
  for (const p of draft.edit.editPairs) out.push(`- Edit: ${wordDiff(p.before, p.after)}`);
  for (const [name, arm] of [['OpenAI', draft.openai], ['Gemini', draft.gemini]]) {
    if (!arm) continue;
    out.push(`- ${name} (${arm.errors} words off): "${oneLine(arm.text)}"`);
    for (const f of arm.c2?.fixAudit || []) out.push(`  - C2: "${f.heard}" -> "${f.spelled}" (${f.verdict})`);
  }
  return out;
}

function formatReport({ from, to, clips, edits, gemini, c2, guard }) {
  const clipsById = new Map(clips.map((c) => [c.clipId, c]));
  const geminiTexts = gemini ? gemini.texts : new Map();
  const drafts = edits.filter((e) => e.action === 'submitted').map((edit) => compareDraft({ edit, clipsById, geminiTexts, c2 })).filter(Boolean);
  const empties = clips.filter((c) => c.empty);
  return [
    `# Dictation pilot ${from} to ${to}`, '',
    ...summaryLines({ clips, edits, drafts, gemini }), '',
    '## Edited drafts', ...drafts.filter((d) => d.edited).flatMap(editLines), '',
    '## Empty clips',
    ...empties.map((c) => `- ${c.recordedAt} ${c.surface} bytes=${c.bytes} durationSec=${c.durationSeconds} ${c.captureMeta}${geminiTexts.get(c.clipId) ? ` Gemini heard: "${oneLine(geminiTexts.get(c.clipId))}"` : ''}`), '',
    `Gemini spend reserved: $${guard.spentUsd().toFixed(4)} of $${guard.capUsd.toFixed(2)}.`, '',
  ].join('\n');
}

async function loadC2({ required }) {
  const bankTerms = await require('./run-dictation-score-test').loadBankContext({ requireBank: required });
  if (!bankTerms.length) return null;
  const rows = await require('../models/db')('services').select('name').where({ is_active: true });
  return { bankTerms, index: buildBankSpellingIndex(bankTerms, { serviceNames: rows.map((r) => r.name).filter(Boolean) }) };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.cleanupExpired) return `${JSON.stringify(await deleteExpiredPilotClips())}\n`;
  const guard = createSpendCapGuard(args.cap);
  const { clips, edits } = await loadPilotWindow(args);
  if (args.dryRun) return formatDryRun({ clips, edits, guard, from: args.from, to: args.to });
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!args.noGemini && !apiKey) throw new Error('Missing GEMINI_API_KEY (or pass --no-gemini)');
  const c2 = await loadC2({ required: !args.noGemini });
  const gemini = args.noGemini ? null : await transcribeWithGemini({ clips, guard, bankTerms: c2.bankTerms, apiKey });
  const report = formatReport({ from: args.from, to: args.to, clips, edits, gemini, c2, guard });
  if (args.out) fs.writeFileSync(path.resolve(args.out), report, { encoding: 'utf8', mode: 0o600 });
  return report;
}

if (require.main === module) {
  // The word bank opens a DB pool; leave once the report is out.
  main().then((text) => process.stdout.write(text, () => process.exit(0)))
    .catch((err) => { console.error(err.message || err); process.exit(1); });
}

module.exports = { parseArgs, loadPilotWindow, formatDryRun, transcribeWithGemini, formatReport, wordDiff };
