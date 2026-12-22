const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseArgs, formatDryRun, transcribeWithGemini, formatReport, wordDiff, writePrivate,
} = require('../scripts/run-dictation-pilot-report');
const { createSpendCapGuard } = require('../services/dictation-score-runner');
const { buildBankSpellingIndex } = require('../utils/dictation-bank-spelling');

const clip = (n, over = {}) => ({
  clipId: `clip-${n}`, audioKey: `dictation-pilot/2026-12-22/clip-${n}.webm`, mimeType: 'audio/webm', bytes: 900, durationSeconds: 60,
  surface: 'visit_note', channel: 'tech_note', captureMeta: 'ec=1 peak=12', heard: 'treated with tall star', formattedText: 'treated with tall star',
  empty: false, recordedAt: `2026-12-22T1${n}:00:00Z`, ...over,
});
const edit = (over = {}) => ({
  editId: 'e1', etDate: '2026-12-22', clipIds: ['clip-1'], surface: 'visit_note', action: 'submitted',
  editPairs: [{ before: 'treated with tall star', after: 'treated with Talstar' }], finalText: 'treated with Talstar', ...over,
});
const window = { from: '2026-12-22', to: '2026-12-28' };

describe('options', () => {
  const now = new Date('2026-12-28T23:00:00Z');
  test('default to the 7 days ending today at a $0.50 cap', () => {
    expect(parseArgs([], now)).toMatchObject({ from: '2026-12-22', to: '2026-12-28', cap: 0.5, dryRun: false });
  });
  test('a mistyped option stops before anything is spent', () => {
    expect(() => parseArgs(['--dryrun'], now)).toThrow(/Unknown option/);
  });
  test.each([[['--out', '--dry-run']], [['--cap']], [['--days', '--no-gemini']]])('%j is refused: an option is missing its value', (argv) => {
    expect(() => parseArgs(argv, now)).toThrow(/needs a value/);
  });
  test('the cap cannot go over $1.50', () => {
    expect(() => createSpendCapGuard(parseArgs(['--cap', '1.51'], now).cap)).toThrow(/Spend cap/);
  });
});

test('dry run prices the clips and spends nothing', () => {
  const guard = createSpendCapGuard(0.5);
  const text = formatDryRun({ clips: [clip(1), clip(2, { empty: true }), clip(3, { audioKey: null })], edits: [edit()], guard, ...window });
  expect(text).toMatch(/3 clips \(1 empty\), 1 edit records, 3\.0 minutes/);
  expect(text).toMatch(/\$0\.0064.*1 clips cannot be sent\. Spent \$0/);
  expect(guard.calls()).toBe(0);
});

describe('Gemini run', () => {
  const run = (clips, cap, transcribe) => transcribeWithGemini({
    clips, guard: createSpendCapGuard(cap), bankTerms: ['Talstar'], apiKey: 'k',
    deps: { loadPilotAudio: async () => Buffer.from('a'), transcribeGeminiClip: transcribe },
  });
  test('refuses the call that would pass the cap', async () => {
    const transcribe = jest.fn(async () => ({ text: 'ok' }));
    const out = await run([clip(1), clip(2)], 0.004, transcribe);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ capReached: true });
  });
  test('skips clips with no audio or length, counts failures, scrubs card numbers', async () => {
    const transcribe = jest.fn().mockRejectedValueOnce(new Error('HTTP 500')).mockResolvedValueOnce({ text: 'card 4111 1111 1111 1111' });
    const out = await run([clip(1, { audioKey: null }), clip(2, { durationSeconds: 0 }), clip(3), clip(4)], 0.5, transcribe);
    expect(out).toMatchObject({ failed: 1, notSent: 2, capReached: false });
    expect(out.texts.get('clip-4')).not.toMatch(/4111/);
  });
});

describe('report', () => {
  const bankTerms = ['Talstar'];
  const c2 = { bankTerms, index: buildBankSpellingIndex(bankTerms, { serviceNames: [] }) };
  test('scores both engines against the wording the person kept', () => {
    const gemini = { texts: new Map([['clip-1', 'treated with Talstar'], ['clip-2', 'hello']]), failed: 0, notSent: 0, capReached: false };
    const clips = [clip(1), clip(2, { empty: true, heard: '', formattedText: '' })];
    const { text, summary } = formatReport({ ...window, clips, edits: [edit(), edit({ editId: 'e2', action: 'discarded' })], gemini, c2, guard: createSpendCapGuard(0.5) });
    expect(text).toMatch(/Clips: 2, empty: 1/);
    expect(text).toMatch(/Drafts sent: 1, sent with no edits: 0 \(0%\)/);
    expect(text).toMatch(/Gemini was closer to the final wording: 1 of 1, exact: 1, OpenAI closer: 0/);
    expect(text).toMatch(/Edit: "treated with tall star" -> "treated with Talstar"/);
    expect(text).toMatch(/peak=12 Gemini heard: "hello"/);
    expect(summary).not.toMatch(/tall star|Talstar|hello/);
  });
  test('a name our own code corrected after OpenAI does not count for either engine', () => {
    const live = clip(1, { surface: 'visit_note', heard: 'Hi Sarah, applied', formattedText: 'Hi Sara, applied' });
    const sent = edit({ editPairs: [{ before: 'Hi Sara, applied', after: 'Hi Sara, applied today' }], finalText: 'Hi Sara, applied today' });
    const gemini = { texts: new Map([['clip-1', 'Hi Sarah, applied']]), failed: 0, notSent: 0, capReached: false };
    const { summary } = formatReport({ ...window, clips: [live], edits: [sent], gemini, c2, guard: createSpendCapGuard(0.5) });
    expect(summary).toMatch(/Gemini was closer to the final wording: 0 of 1, exact: 0, OpenAI closer: 0/);
  });
  test.each([
    ['typed text around the clip', { editPairs: [], finalText: 'Hi Sam, treated with tall star' }],
    ['an undone clip', { editPairs: [], finalText: 'typed instead' }],
    ['a machine rewrite after the edit', { finalText: 'We treated your home with Talstar today' }],
    ['a clip that is no longer stored', { clipIds: ['clip-1', 'gone'] }],
    ['two rounds of edits', { editPairs: [{ before: 'treated with tall star', after: 'a' }, { before: 'b', after: 'treated with Talstar' }] }],
  ])('%s is listed but never scored', (_name, over) => {
    const { summary } = formatReport({ ...window, clips: [clip(1)], edits: [edit(over)], gemini: null, c2, guard: createSpendCapGuard(0.5) });
    expect(summary).toMatch(/Drafts scored: 0\. Left out: 1/);
    expect(summary).toMatch(/0 right, 0 wrong swaps/);
  });
  test('a rewritten report file is owner-only even over a readable one', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-')), 'r.md');
    fs.writeFileSync(file, 'old', { mode: 0o644 });
    writePrivate(file, 'new');
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
  test('works without Gemini and says when the cap cut a run short', () => {
    const base = { ...window, clips: [clip(1)], edits: [edit()], c2, guard: createSpendCapGuard(0.5) };
    expect(formatReport({ ...base, gemini: null }).text).not.toMatch(/Gemini was closer/);
    const cut = { texts: new Map(), failed: 0, notSent: 0, capReached: true };
    expect(formatReport({ ...base, gemini: cut }).text).toMatch(/results are partial/);
  });
  test('word diff shows only what changed, with a little context', () => {
    expect(wordDiff('we will be there at two on Friday ok thanks', 'we will be there at three on Friday ok thanks')).toBe('"there at two on Friday" -> "there at three on Friday"');
    expect(wordDiff('same', 'same extra')).toBe('"same" -> "same extra"');
  });
});
