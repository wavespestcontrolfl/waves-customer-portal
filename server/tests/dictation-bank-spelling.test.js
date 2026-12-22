const SCORE_SCRIPT = require('../config/dictation-score-test-lines.json');
const curatedTerms = require('../config/dictation-curated-terms.json');
const { validateProtectedFacts } = require('../utils/dictation-format');
const {
  buildBankSpellingIndex,
  applyBankSpellingAndCasing,
} = require('../utils/dictation-bank-spelling');
const {
  DEFAULT_SCORE_ARMS,
  aggregateArmScores,
  pickWinningArm,
  scoreClipResult,
  evaluateC2Clip,
  formatC2AuditMarkdown,
} = require('../services/dictation-score-runner');
const { parseArgs, evaluateC2OnTranscripts } = require('../scripts/run-dictation-score-test');

const SAMPLE_BANK = [
  'Taurus SC', 'Sedgehammer', 'Bora-Care', 'WaveGuard', 'Floratam', 'Zoysia', 'Bahiagrass',
  'pre-emergent', 'post-emergent', 'nutsedge', 'dollarweed', 'doveweed', 'prodiamine',
  'Metsulfuron', 'Azoxystrobin', 'Propiconazole', 'Bifenthrin', 'Fipronil', 'Trelona',
  'Sentricon', 'Advion', 'Gentrol', 'LESCO', 'SiteOne', 'FlowZone', 'Arborjet',
  'drywood termites', 'swarmers', 'soffits', 're-service', 'retreatment', 'FDACS',
  'Lakewood Ranch', 'Bradenton', 'Parrish', 'kyllinga', 'Antapex', 'Talak', 'Artavia',
  'In2Care', 'lanai', 'frass', 'midges', 'Image', 'Secure', 'Merit', 'Distance',
  'Eagle', 'Talon', 'Pivot', 'Celsius', 'Certainty', 'Onslaught Fastcap', 'Termidor Foam',
  ...Object.values(curatedTerms.domains || {}).flat(),
];

const SAMPLE_SERVICES = [
  'German Roach Cleanout Service',
  'Vehicle German Roach Treatment (2 Visits)',
  'Regular Pest Control',
  'Subterranean Termite Treatment',
];

describe('dictation-bank-spelling (PR C2 offline pass)', () => {
  const index = buildBankSpellingIndex(SAMPLE_BANK, { serviceNames: SAMPLE_SERVICES });

  test('fixes spacing, hyphenation, and non-English phonetic misspellings using catalog spelling', () => {
    const cases = [
      ['Applied sedge hammer on the nut sedge.', 'Applied Sedgehammer on the nutsedge.'],
      ['Sprayed bora care on the joists.', 'Sprayed Bora-Care on the joists.'],
      ['Customer asked about wave guard gold.', 'Customer asked about WaveGuard Gold.'],
      ['Checked the flora tam and bahia grass.', 'Checked the Floratam and Bahiagrass.'],
      ['Treated dollar weed, dove weed, and nuts edge.', 'Treated dollarweed, doveweed, and nutsedge.'],
      ['Put down pre emergent and post emergent with pro diamine.', 'Put down pre-emergent and post-emergent with prodiamine.'],
      ['Used ad vion gel, tre lona stations, and les co fertilizer.', 'Used Advion gel, Trelona stations, and LESCO fertilizer.'],
      ['Picked up flow zone and arbor jet at site one.', 'Picked up FlowZone and Arborjet at SiteOne.'],
      ['Found dry wood termites near the soff its.', 'Found drywood termites near the soffits.'],
      ['Scheduled a re service and re treatment per f dacs rules in lake wood ranch.', 'Scheduled a re-service and retreatment per FDACS rules in Lakewood Ranch.'],
      ['Checked Zoya and Zoisha turf in Breadenton.', 'Checked Zoysia and Zoysia turf in Bradenton.'],
      ['Replaced Centricon bait after seeing termite swammers.', 'Replaced Sentricon bait after seeing termite swarmers.'],
      ['Mixed Meta sulfur on and Aza oxy strobin.', 'Mixed Metsulfuron and Azoxystrobin.'],
      ['Sprayed Prop a conazole, Bifen throne, and Fip renil near Tree lona.', 'Sprayed Propiconazole, Bifenthrin, and Fipronil near Trelona.'],
    ];

    for (const [input, expected] of cases) {
      const out = applyBankSpellingAndCasing(input, { index });
      expect(out.text).toBe(expected);
      expect(out.fixes.length).toBeGreaterThan(0);
    }
  });

  test('applies small g rule for German cockroach/roach mid-sentence while protecting sentence starts, live services, and other place-name pests', () => {
    expect(applyBankSpellingAndCasing('Heavy German cockroach activity under the sink.', { index }).text)
      .toBe('Heavy german cockroach activity under the sink.');
    expect(applyBankSpellingAndCasing('Saw German Roach nymphs behind the fridge.', { index }).text)
      .toBe('Saw german roach nymphs behind the fridge.');
    expect(applyBankSpellingAndCasing('German Roach activity under the sink.', { index }).text)
      .toBe('German roach activity under the sink.');
    expect(applyBankSpellingAndCasing('German cockroach activity under the sink.', { index }).text)
      .toBe('German cockroach activity under the sink.');
    expect(applyBankSpellingAndCasing('Booked German Roach Cleanout Service and Vehicle German Roach Treatment (2 Visits).', { index }).text)
      .toBe('Booked German Roach Cleanout Service and Vehicle German Roach Treatment (2 Visits).');
    expect(applyBankSpellingAndCasing('Found American Cockroach, Florida Woods Cockroach, and Formosan Termites with Chinch Bugs.', { index }).text)
      .toBe('Found American cockroach, Florida woods cockroach, and Formosan termites with chinch bugs.');
  });

  test('never swaps plain-word products, guarded homophones, blocked context splits, or ambiguous bank matches', () => {
    const untouched = [
      'Take an image of the secure gate and check the distance by the eagle nest.',
      'We checked merit, talon, pivot, and safari gear today.',
      'The grass looks dry near the parish hall; no midgets or Taurus essay here.',
      'We were on site one hour checking exposed dry wood in the attic.',
      'Met at the site one more time to inspect dry wood beams.',
    ];
    for (const sentence of untouched) {
      const out = applyBankSpellingAndCasing(sentence, { index });
      expect(out.text).toBe(sentence);
      expect(out.fixes).toEqual([]);
    }

    // Numeric-joined tokens (e.g. "Bifenthrin0.5", "Fipronil2") must never lose digits via fuzzy fallback.
    expect(applyBankSpellingAndCasing('Used Bifenthrin0.5 ounces and Fipronil2 ounces.', { index }).text)
      .toBe('Used Bifenthrin0.5 ounces and Fipronil2 ounces.');

    // Two or three conflicting spellings collapsing to one key stay permanently ambiguous.
    const ambigIndex = buildBankSpellingIndex(['Talstar', 'Talstor']);
    const ambig = applyBankSpellingAndCasing('Sprayed Talstvr on the turf.', { index: ambigIndex });
    expect(ambig.text).toBe('Sprayed Talstvr on the turf.');
    expect(ambig.fixes).toEqual([]);

    const tripleAmbig = buildBankSpellingIndex(['Bora-Care', 'Bora Care', 'Boracare']);
    expect(applyBankSpellingAndCasing('Applied bora care.', { index: tripleAmbig }).text).toBe('Applied bora care.');
  });

  test('produces zero wrong swaps across all 25 clean score-test lines', () => {
    for (const line of SCORE_SCRIPT.lines) {
      const res = evaluateC2Clip({ line, rawText: line.expect, bankTerms: SAMPLE_BANK, serviceNames: SAMPLE_SERVICES, index });
      expect(res.wrongSwaps).toBe(0);
      expect(res.text).toBe(line.expect);
    }
  });

  test('validateProtectedFacts blocks dropping hedging words (suspected, possibly, appears to be)', () => {
    expect(validateProtectedFacts('Suspected termite damage on the sill.', 'Termite damage on the sill.')).toBe(false);
    expect(validateProtectedFacts('Large patch in the front lawn, possibly from overwatering.', 'Large patch in the front lawn, from overwatering.')).toBe(false);
    expect(validateProtectedFacts('It appears to be chinch bug damage.', 'It is chinch bug damage.')).toBe(false);
    expect(validateProtectedFacts('Large patch in the front lawn, possibly from overwatering.', 'Large patch in the front lawn, possibly from overwatering.')).toBe(true);
  });

  test('defaults runner arms to OpenAI and Gemini only (skip ElevenLabs) and scores offline +c2 arms with swap audit', () => {
    const parsed = parseArgs(['--session', '11111111-2222-3333-4444-555555555555']);
    expect(parsed.arms).toEqual(DEFAULT_SCORE_ARMS);
    expect(parsed.arms.some((a) => a.startsWith('elevenlabs'))).toBe(false);
    expect(parsed.includeC2).toBe(true);

    const line2 = SCORE_SCRIPT.lines[1];
    const line11 = SCORE_SCRIPT.lines[10];
    const cleanRun = evaluateC2OnTranscripts({
      baseArm: 'openai_bank',
      bankTerms: SAMPLE_BANK,
      serviceNames: SAMPLE_SERVICES,
      records: [
        { line: line2, text: 'Heavy German cockroach activity under the kitchen sink. Placed ad vion gel, sprayed Gentrol in the cabinet voids.', latencyMs: 900, costUsd: 0.0007, hasWordConfidence: false },
        { line: line11, text: 'Bora care on the exposed wood in the attic, about 1,500 square feet.', latencyMs: 850, costUsd: 0.0006, hasWordConfidence: false },
      ],
    });
    expect(cleanRun.summary.arm).toBe('openai_bank+c2');
    expect(cleanRun.summary.totalCostUsd).toBeCloseTo(0.0013, 4);
    expect(cleanRun.summary.zeroEditPct).toBe(100);
    expect(cleanRun.audit.wrongSwaps).toBe(0);
    expect(cleanRun.audit.rightSwaps).toBe(3);

    const md = formatC2AuditMarkdown([cleanRun.audit]);
    expect(md).toContain('PASS (0 wrong swaps)');
    expect(md).toContain('"German cockroach" -> "german cockroach"');
    expect(md).toContain('"Bora care" -> "Bora-Care"');

    // Wrong swap (fixing a word that does not match expected text) is flagged and blocks C2 gate.
    const badRun = evaluateC2Clip({
      line: SCORE_SCRIPT.lines[0],
      rawText: 'Sprayed the perimeter with Bora care at 0.8 ounces per gallon, about 200 linear feet.',
      bankTerms: SAMPLE_BANK,
      serviceNames: SAMPLE_SERVICES,
      index,
    });
    expect(badRun.wrongSwaps).toBeGreaterThan(0);
    expect(formatC2AuditMarkdown([{ arm: 'openai_bank+c2', clips: 1, totalFixes: badRun.fixes.length, rightSwaps: badRun.rightSwaps, wrongSwaps: badRun.wrongSwaps, fixAudit: badRun.fixAudit }])).toContain('BLOCKED');

    // Blocked C2 arm stays visible in summaries but is excluded from pickWinningArm.
    const baseSummary = aggregateArmScores('openai_bank', [
      scoreClipResult({ line: line2, actualText: 'Heavy German cockroach activity under the kitchen sink. Placed ad vion gel, sprayed Gentrol in the cabinet voids.', bankTerms: SAMPLE_BANK }),
      scoreClipResult({ line: SCORE_SCRIPT.lines[0], actualText: 'Sprayed the perimeter with Bora care at 0.8 ounces per gallon, about 200 linear feet.', bankTerms: SAMPLE_BANK }),
    ]);
    const blockedC2 = evaluateC2OnTranscripts({
      baseArm: 'openai_bank',
      bankTerms: SAMPLE_BANK,
      serviceNames: SAMPLE_SERVICES,
      records: [
        { line: line2, text: 'Heavy German cockroach activity under the kitchen sink. Placed ad vion gel, sprayed Gentrol in the cabinet voids.', latencyMs: 800, costUsd: 0.0007 },
        { line: SCORE_SCRIPT.lines[0], text: 'Sprayed the perimeter with Bora care at 0.8 ounces per gallon, about 200 linear feet.', latencyMs: 800, costUsd: 0.0007 },
      ],
    });
    expect(blockedC2.summary.blocked).toBe(true);
    expect(blockedC2.summary.keyRecallPct).toBeGreaterThan(baseSummary.keyRecallPct);
    expect(pickWinningArm([blockedC2.summary, baseSummary]).arm).toBe('openai_bank');
  });
});
