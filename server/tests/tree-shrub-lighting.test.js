// GATE_TS_LIGHTING (owner 2026-10-23, "add to tree and shrub"): the lawn lighting-aware
// color rule applied to Tree & Shrub photo reads. Gate off = prompt, validation, stored
// data, preview response and report payload byte-identical. Gate on = the read also
// answers the photo's light (a bad answer is `unknown`, never a failed read), the light
// is stored inside composite_scores (no migration), and the Leaf Color & Vigor trend is
// dropped unless the latest two visits were read in known, compatible light.
// Synthetic data only.
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-gemini-key';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-openai-key';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm/circuit-breaker', () => ({
  beforeAttempt: () => ({ allow: true, disabled: false }),
  afterAttempt: jest.fn(),
  releaseReservation: jest.fn(),
  providerCredential: (provider) => (provider === 'gemini' ? 'test-gemini-key' : provider === 'openai' ? 'test-openai-key' : null),
}));

const gates = require('../config/feature-gates');
const {
  VISION_PROMPT, visionPromptText, analyzePhoto, previewTreeShrubAssessment, isValidTreeShrubScores,
  normalizeTreeShrubScores, averageScores, mergePhotoComposites, scoreAndStoreTreeShrubAssessment,
  storeTreeShrubAssessmentFromReview,
} = require('../services/tree-shrub-assessment');
const lighting = require('../services/tree-shrub-lighting');
const { PALM_CROWN_PROMPT_RULE } = require('../services/service-report/tree-shrub-tech-findings');

const SCORES = {
  foliage_fullness: 70, leaf_color_vigor: 64,
  pest_signals: 'minor', disease_signals: 'none', water_heat_stress: 'none', pruning_mechanical: 'none',
  observations: 'Some thin foliage with scale-like bumps on a few leaves.',
};
const geminiResponse = (body) => ({
  ok: true,
  status: 200,
  json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(body) }] } }] }),
});
const openaiResponse = (body) => ({
  ok: true,
  status: 200,
  json: async () => ({ id: 'resp_1', model: 'gpt-6.2-sol', status: 'completed', output_text: JSON.stringify(body) }),
});
const promptOf = (call) => JSON.parse(call[1].body).contents[0].parts[1].text;

const ENV = ['GATE_TS_LIGHTING', 'GATE_TS_TECH_FINDINGS_COPY', 'GATE_TS_WATCH_LIST'];
const saved = {};
beforeEach(() => {
  jest.clearAllMocks();
  ENV.forEach((name) => { saved[name] = process.env[name]; delete process.env[name]; });
});
afterEach(() => {
  ENV.forEach((name) => { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; });
});
const gateOn = () => { process.env.GATE_TS_LIGHTING = 'true'; };

const SIGNS = { foliageFullness: 'none', leafColorVigor: 'none', pestActivity: 'moderate', diseaseLeafSpot: 'none', waterHeatStress: 'none' };

describe('tsLightingLive', () => {
  test('strict opt-in, read at call time', () => {
    expect(gates.tsLightingLive()).toBe(false);
    for (const value of ['1', 'TRUE', 'yes', ' true', 'false', '']) {
      process.env.GATE_TS_LIGHTING = value;
      expect(gates.tsLightingLive()).toBe(false);
    }
    gateOn();
    expect(gates.tsLightingLive()).toBe(true);
  });
});

describe('gate off: nothing changes', () => {
  test('prompt is exactly today\'s, with and without the tech-findings rule', () => {
    expect(visionPromptText()).toBe(VISION_PROMPT);
    expect(visionPromptText()).not.toMatch(/hard_shadows|LIGHT IN THE PHOTO/);
    process.env.GATE_TS_TECH_FINDINGS_COPY = 'true';
    const withRule = visionPromptText();
    expect(withRule).toBe(VISION_PROMPT.replace('Return this exact JSON structure', (m) => `${PALM_CROWN_PROMPT_RULE} In "observations", never call a palm's crown, spear leaf or newest fronds healthy, fine or normal; if only the crown is in view, say it is not clearly visible.\n\n${m}`));
    expect(withRule).not.toMatch(/hard_shadows/);
  });

  test('a light answer in a reply is ignored: no key added, merge and store carry none', async () => {
    const parsed = normalizeTreeShrubScores({ ...SCORES });
    expect(parsed).toEqual(SCORES);
    const read = { ...SCORES, lighting: 'full_sun', hard_shadows: 'no' };
    expect(averageScores(read, read).composite).not.toHaveProperty('lighting');
    expect(mergePhotoComposites([read])).not.toHaveProperty('light');
    expect(mergePhotoComposites([read])).not.toHaveProperty('photo_lights');
    const preview = await previewTreeShrubAssessment({
      photos: [{}], loadImage: async () => ({ base64: 'x' }), analyze: async () => ({ composite: read }),
    });
    expect(preview).not.toHaveProperty('photoLights');
  });

  test('a signed light is not stored and the stored object is {signs, reviewed} only', async () => {
    const review = { photoLights: [{ lighting: 'full_sun', hard_shadows: false }], lightSignature: lighting.lightSignature([{ lighting: 'full_sun', hard_shadows: false }], 's1', 'h') };
    expect(lighting.verifiedLightFromReview(review, 's1', 'h')).toBeNull();
    const inserts = [];
    const knex = (table) => ({
      where() { return { first: () => Promise.resolve(null), catch: () => Promise.resolve(null) }; },
      insert(row) { if (table === 'tree_shrub_assessments') inserts.push(row); return { returning: () => Promise.resolve([{ id: 'a1' }]), catch: () => Promise.resolve([{ id: 'a1' }]) }; },
    });
    await storeTreeShrubAssessmentFromReview({ service: { id: 'r1', customer_id: 'c1' }, read: SIGNS, decisions: [], photos: [], knex });
    expect(inserts[0].composite_scores).toBe(JSON.stringify({ signs: SIGNS, reviewed: [] }));
  });
});

describe('gate on: the read', () => {
  test('both models are asked for the light, after the plant rules and inside the JSON block', async () => {
    gateOn();
    const prompt = visionPromptText();
    expect(prompt).toContain('LIGHT IN THE PHOTO');
    expect(prompt).toContain('"lighting": <"full_sun" | "overcast" | "open_shade" | "mixed_sun_shade" | "low_light" | "unknown">');
    expect(prompt).toContain('"hard_shadows": <"yes" | "no" | "unknown">');
    expect(prompt.indexOf('LIGHT IN THE PHOTO')).toBeLessThan(prompt.indexOf('Return this exact JSON structure'));
    expect(prompt.endsWith('"hard_shadows": <"yes" | "no" | "unknown">\n}')).toBe(true);
    expect(prompt.startsWith(VISION_PROMPT.slice(0, 400))).toBe(true);

    global.fetch = jest.fn(async () => geminiResponse(SCORES));
    await analyzePhoto('abc', 'image/jpeg');
    expect(promptOf(global.fetch.mock.calls[0])).toBe(prompt);

    // Gemini miss: the OpenAI Sol stand-in gets the same ask.
    global.fetch = jest.fn(async (url) => (
      String(url).includes('openai.com')
        ? openaiResponse({ ...SCORES, lighting: 'overcast', hard_shadows: 'no' })
        : { ok: false, status: 500, statusText: 'x' }
    ));
    const out = await analyzePhoto('abc', 'image/jpeg');
    const openaiCall = global.fetch.mock.calls.find(([url]) => String(url).includes('openai.com'));
    expect(openaiCall).toBeTruthy();
    const openaiBody = JSON.parse(openaiCall[1].body);
    const openaiTextPart = openaiBody.input[0].content.find((part) => part.type === 'input_text');
    expect(openaiTextPart.text).toBe(prompt);
    expect(out.composite).toMatchObject({ lighting: 'overcast', hard_shadows: 'no' });
  });

  test('a missing or invalid light answer becomes unknown and the read is still accepted', async () => {
    gateOn();
    for (const bad of [{}, { lighting: 'sunny', hard_shadows: 'maybe' }, { lighting: 7, hard_shadows: null }, { lighting: '', hard_shadows: [] }]) {
      global.fetch = jest.fn(async () => geminiResponse({ ...SCORES, ...bad }));
      const out = await analyzePhoto('abc', 'image/jpeg');
      expect(out).toBeTruthy();
      expect(out.gemini).toMatchObject({ lighting: 'unknown', hard_shadows: 'unknown' });
      expect(out.composite).toMatchObject({ lighting: 'unknown', hard_shadows: 'unknown' });
      expect(isValidTreeShrubScores(out.gemini)).toBe(true);
    }
    // A valid answer is kept, trimmed and lowercased.
    global.fetch = jest.fn(async () => geminiResponse({ ...SCORES, lighting: ' Open_Shade ', hard_shadows: 'NO' }));
    expect((await analyzePhoto('abc', 'image/jpeg')).composite).toMatchObject({ lighting: 'open_shade', hard_shadows: 'no' });
  });
});

describe('gate on: storage (existing composite_scores jsonb, no migration)', () => {
  const read = (lightingWord, hard = 'no') => ({ composite: { ...SCORES, lighting: lightingWord, hard_shadows: hard } });
  function captureKnex() {
    const inserts = { tree_shrub_assessments: [], tree_shrub_assessment_photos: [] };
    const knex = (table) => ({
      where() { return { first: () => Promise.resolve(null), catch: () => Promise.resolve(null) }; },
      insert(row) { inserts[table].push(row); return { returning: () => Promise.resolve([{ id: 'a1' }]), catch: () => Promise.resolve([{ id: 'a1' }]) }; },
    });
    return { knex, inserts };
  }
  async function autoScore(...reads) {
    const { knex, inserts } = captureKnex();
    let i = 0;
    await scoreAndStoreTreeShrubAssessment({
      service: { id: 'r1', customer_id: 'c1' },
      photos: reads.map((_, n) => ({ tag: `p${n}` })),
      loadImage: async (p) => ({ base64: p.tag }),
      analyze: async () => reads[i++],
      knex,
    });
    return JSON.parse(inserts.tree_shrub_assessments[0].composite_scores);
  }

  test('auto-score stores each photo\'s read and the visit light', async () => {
    gateOn();
    const stored = await autoScore(read('full_sun'), read('full_sun', 'yes'));
    expect(stored.light).toBe('mixed_sun_shade');
    expect(stored.photo_lights).toEqual([
      { lighting: 'full_sun', hard_shadows: false },
      { lighting: 'full_sun', hard_shadows: true },
    ]);
  });

  test('visit light follows the lawn rule: same, diffuse group, sun beside cloud, unknown', async () => {
    gateOn();
    expect((await autoScore(read('overcast'), read('overcast'))).light).toBe('overcast');
    expect((await autoScore(read('overcast'), read('open_shade'))).light).toBe('overcast');
    expect((await autoScore(read('full_sun'), read('overcast'))).light).toBe('mixed_light');
    expect((await autoScore(read('full_sun'), read('unknown'))).light).toBe('unknown');
    expect((await autoScore(read('overcast', 'yes'))).light).toBe('mixed_light'); // diffuse with hard shadows contradicts itself
    expect((await autoScore(read('low_light'))).light).toBe('low_light');
  });

  test('a photo with no read makes the visit light unknown', async () => {
    gateOn();
    const stored = await autoScore(read('full_sun'), { composite: { ...SCORES } });
    expect(stored.light).toBe('unknown');
  });

  test('preview carries the reads; the signed light is stored by the closeout path only if the signature holds', async () => {
    gateOn();
    const reads = [read('overcast'), read('open_shade')];
    let i = 0;
    const preview = await previewTreeShrubAssessment({
      photos: [{}, {}], loadImage: async () => ({ base64: 'x' }), analyze: async () => reads[i++],
    });
    expect(preview.photoLights).toEqual([
      { lighting: 'overcast', hard_shadows: false },
      { lighting: 'open_shade', hard_shadows: false },
    ]);
    const lightSignature = lighting.lightSignature(preview.photoLights, 's1', 'hash');
    const review = { photoLights: preview.photoLights, lightSignature };
    expect(lighting.verifiedLightFromReview(review, 's1', 'hash')).toEqual({ light: 'overcast', photo_lights: preview.photoLights });
    // Forged reads, another visit, another photo set, no signature: unknown (null).
    expect(lighting.verifiedLightFromReview({ ...review, photoLights: [{ lighting: 'full_sun' }, { lighting: 'full_sun' }] }, 's1', 'hash')).toBeNull();
    expect(lighting.verifiedLightFromReview(review, 's2', 'hash')).toBeNull();
    expect(lighting.verifiedLightFromReview(review, 's1', 'other')).toBeNull();
    expect(lighting.verifiedLightFromReview({ photoLights: preview.photoLights }, 's1', 'hash')).toBeNull();
    expect(lighting.verifiedLightFromReview({}, 's1', 'hash')).toBeNull();

    const { knex, inserts } = captureKnex();
    await storeTreeShrubAssessmentFromReview({
      service: { id: 'r1', customer_id: 'c1' }, read: SIGNS, decisions: [], photos: [], knex,
      light: lighting.verifiedLightFromReview(review, 's1', 'hash'),
    });
    expect(JSON.parse(inserts.tree_shrub_assessments[0].composite_scores)).toEqual({
      signs: SIGNS, reviewed: [], light: 'overcast', photo_lights: preview.photoLights,
    });
  });
});

describe('the stored visit light', () => {
  test('a non-numeric stored light word is unknown', () => {
    expect(lighting.storedVisitLight(JSON.stringify({ light: 'sunny' }))).toBe('unknown');
    expect(lighting.storedVisitLight('not json')).toBe('unknown');
    expect(lighting.storedVisitLight({ light: 'open_shade' })).toBe('open_shade');
  });
});
