// Model switchboard: the Models tab's lane catalog must stay attributable to
// the live registry. No DB, no network — config/models.js is plain consts.

describe('model-switchboard', () => {
  let sb;
  let MODELS;
  // The image lane reads ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS at load:
  // default-policy assertions must not inherit an operator's override, and it
  // is handed back afterwards so the suite is environment-independent.
  const ORIGINAL_OVERRIDE = process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS;
  beforeEach(() => {
    delete process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS;
    jest.resetModules();
    MODELS = require('../config/models');
    sb = require('../services/model-switchboard');
  });
  afterAll(() => {
    if (ORIGINAL_OVERRIDE === undefined) delete process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS; else process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS = ORIGINAL_OVERRIDE;
  });

  it('every selector names a real registry export with a model id', () => {
    for (const sel of sb.SELECTORS) {
      expect(typeof MODELS[sel.key]).toBe('string');
      expect(MODELS[sel.key].length).toBeGreaterThan(0);
    }
    const keys = sb.SELECTORS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('scripts/check-models selects only Anthropic tier keys and never flags other providers', () => {
    const { selectAnthropicTiers } = require('../../scripts/check-models');
    const defaults = MODELS.DEFAULTS;
    const defaultExports = Object.fromEntries(
      Object.entries(MODELS).map(([k, v]) => [k, Object.prototype.hasOwnProperty.call(defaults, k) ? defaults[k] : v]),
    );
    const tiers = selectAnthropicTiers(defaultExports);
    expect(tiers).toContain('FLAGSHIP');
    expect(tiers).toContain('SMS_SONNET');
    expect(tiers).toContain('ALERT_CLEAR');
    expect(tiers).toContain('EMAIL_CLASSIFY');
    for (const k of tiers) expect({ k, v: defaultExports[k] }).toEqual({ k, v: expect.stringMatching(/^claude-/) });
    // Key-based exclusion keeps catching a misconfigured Anthropic tier.
    expect(selectAnthropicTiers({ ...defaultExports, FLAGSHIP: 'gpt-typo' })).toContain('FLAGSHIP');
  });

  it('route and policy attributions match the registry (drift guard)', () => {
    for (const [route, selKey] of Object.entries(sb.ROUTE_SELECTOR)) {
      expect(MODELS.ROUTES[route]).toBeDefined();
      expect(MODELS.ROUTES[route].model).toBe(MODELS[selKey]);
    }
    for (const [policy, legs] of Object.entries(sb.POLICY_SELECTOR)) {
      expect(MODELS.TEXT_POLICIES[policy]).toBeDefined();
      expect(MODELS.TEXT_POLICIES[policy].primary.model).toBe(MODELS[legs.primary]);
      expect(MODELS.TEXT_POLICIES[policy].fallback.model).toBe(MODELS[legs.fallback]);
    }
    // Every route / policy the registry ships is attributed here.
    expect(Object.keys(sb.ROUTE_SELECTOR).sort()).toEqual(Object.keys(MODELS.ROUTES).sort());
    expect(Object.keys(sb.POLICY_SELECTOR).sort()).toEqual(Object.keys(MODELS.TEXT_POLICIES).sort());
  });

  it('every lane resolves to a model with a known provider and a listed policy', () => {
    const { lanes, policies, models } = sb.getSwitchboard();
    const policyKeys = new Set(policies.map((p) => p.key));
    const ids = lanes.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const lane of lanes) {
      expect(policyKeys.has(lane.policy)).toBe(true);
      expect(typeof lane.primary.model).toBe('string');
      expect(lane.primary.provider).not.toBe('unknown');
      expect(models[lane.primary.model]).toBeDefined();
      if (lane.fallback) {
        expect(typeof lane.fallback.model).toBe('string');
        expect(models[lane.fallback.model]).toBeDefined();
      }
      expect(['live', 'restart', 'registration']).toContain(lane.applies);
    }
  });

  it('counts the lanes that follow each selector and reports code defaults when no env is set', () => {
    const { selectors } = sb.getSwitchboard();
    const flagship = selectors.find((s) => s.key === 'FLAGSHIP');
    expect(flagship.laneCount).toBeGreaterThan(5);
    expect(flagship.overridden).toBe(!!process.env.MODEL_FLAGSHIP);
    expect(flagship.current).toBe(MODELS.FLAGSHIP);
    // Every non-derived selector reports the default it returns to when its
    // override is deleted, and that default is the registry's own.
    for (const sel of selectors) {
      if (sel.derivesFrom) expect(sel.codeDefault).toBeNull();
      else expect(sel.codeDefault).toBe(MODELS.DEFAULTS[sel.key]);
    }
    expect(MODELS.DEFAULTS.FLAGSHIP).toMatch(/^claude-/);
  });

  it('an override set through a legacy alias is deleted by its own name, and the next alias takes over', () => {
    const prev = { MODEL_OPENAI_BALANCED: process.env.MODEL_OPENAI_BALANCED, MODEL_OPENAI_BEST: process.env.MODEL_OPENAI_BEST, OPENAI_VISION_MODEL: process.env.OPENAI_VISION_MODEL, OPENAI_MODEL: process.env.OPENAI_MODEL };
    try {
      delete process.env.MODEL_OPENAI_BALANCED;
      process.env.MODEL_OPENAI_BEST = 'gpt-9.9-alias';
      process.env.OPENAI_VISION_MODEL = 'gpt-9.9-vision';
      process.env.OPENAI_MODEL = 'gpt-9.9-generic';
      jest.resetModules();
      const { selectors, lanes } = require('../services/model-switchboard').getSwitchboard();
      const balanced = selectors.find((s) => s.key === 'OPENAI_BALANCED');
      expect(balanced.overridden).toBe(true);
      expect(balanced.overrideEnv).toBe('MODEL_OPENAI_BEST');
      expect(balanced.current).toBe('gpt-9.9-alias');
      expect(balanced.unpinnedModel).toBe(require('../config/models').DEFAULTS.OPENAI_BALANCED);
      // Estimate imagery follows its dedicated Sol selector, unaffected by
      // legacy OPENAI_MODEL / OPENAI_VISION_MODEL pins.
      for (const id of ['satellite', 'property_v2_vision']) {
        const lane = lanes.find((l) => l.id === id);
        expect(lane.fallback.selector).toBe('OPENAI_ESTIMATE_VISION');
        expect(lane.fallback.model).toBe(require('../config/models').OPENAI_ESTIMATE_VISION);
        expect(lane.retry).toBeNull();
      }
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it('managed agents are registration-locked: not counted in a selector blast radius, applies at re-registration', () => {
    const { selectors, lanes } = sb.getSwitchboard();
    const agents = lanes.filter((l) => l.policy === 'agents');
    expect(agents.length).toBeGreaterThan(0);
    for (const lane of agents) {
      expect(lane.lock.kind).toBe('registration');
      expect(lane.applies).toBe('registration');
    }
    const flagship = selectors.find((s) => s.key === 'FLAGSHIP');
    const following = lanes.filter((l) => l.primary.selector === 'FLAGSHIP' && !l.primary.pinned && l.lock?.kind !== 'registration').length;
    expect(flagship.laneCount).toBe(following);
  });

  it('turf OCR is a two-model consensus (fan-out), and the SMS canary probes are lanes of their own', () => {
    const { lanes } = sb.getSwitchboard();
    const turf = lanes.find((l) => l.id === 'turf_ocr');
    expect(turf.fanout).toBe(true);
    expect(turf.fallback).toBeNull();
    expect(turf.also.map((a) => a.model)).toEqual([MODELS.VISION]);
    const canary = lanes.find((l) => l.id === 'sms_canary_default');
    expect(canary.primary.model).toBe(MODELS.ROUTES.smsDraftDefault.model);
    expect(canary.fallback).toBeNull();
    expect(lanes.find((l) => l.id === 'sms_canary_save_sale').primary.model).toBe(MODELS.ROUTES.smsDraftSaveSale.model);
    // lead triage maps the JSON without validating it → nothing catches a regression.
    expect(lanes.find((l) => l.id === 'lead_triage').continuity).toBe('unchecked');
    // The fact-check gate passes `{}` (missing findings = none), so nothing deterministic catches a regression.
    expect(lanes.find((l) => l.id === 'fact_check_gate').continuity).toBe('unchecked');
    // turf-height-ocr.js reconciles the consensus against the tech's manual reading and parks divergences as `discrepancy`.
    expect(turf.continuity).toBe('verified');
    // The gauge photo is technician-uploaded content → per-lane approval, never bulk-eligible.
    expect(turf.inbound).toBe(true);
  });

  it('reflects an env override as the running model and as a pin', () => {
    jest.resetModules();
    const prevFlagship = process.env.MODEL_FLAGSHIP;
    const prevIb = process.env.INTELLIGENCE_BAR_MODEL;
    process.env.MODEL_FLAGSHIP = 'claude-opus-5';
    process.env.INTELLIGENCE_BAR_MODEL = 'claude-sonnet-5';
    try {
      const fresh = require('../services/model-switchboard');
      const { selectors, lanes } = fresh.getSwitchboard();
      const flagship = selectors.find((s) => s.key === 'FLAGSHIP');
      expect(flagship.current).toBe('claude-opus-5');
      expect(flagship.overridden).toBe(true);
      expect(flagship.overrideEnv).toBe('MODEL_FLAGSHIP');
      const ib = lanes.find((l) => l.id === 'ib_admin');
      expect(ib.primary.model).toBe('claude-sonnet-5');
      expect(ib.primary.pinned).toBe(true);
      expect(ib.primary.pinEnv).toBe('INTELLIGENCE_BAR_MODEL');
      // Deleting the pin returns the lane to its selector (which is overridden here).
      expect(ib.primary.unpinnedModel).toBe('claude-opus-5');
      // A pinned lane no longer follows its selector, so it is not counted
      // there; nor does a registration-locked managed agent.
      const following = lanes.filter((l) => l.primary.selector === 'FLAGSHIP' && !l.primary.pinned && l.lock?.kind !== 'registration').length;
      expect(flagship.laneCount).toBe(following);
    } finally {
      if (prevFlagship === undefined) delete process.env.MODEL_FLAGSHIP; else process.env.MODEL_FLAGSHIP = prevFlagship;
      if (prevIb === undefined) delete process.env.INTELLIGENCE_BAR_MODEL; else process.env.INTELLIGENCE_BAR_MODEL = prevIb;
    }
  });

  it('completion captions and tree & shrub assessment run on MODEL_GEMINI_REPORT_PHOTOS (Gemini 4 Neon -> Sol), unaffected by GEMINI_VISION_MODEL', () => {
    jest.resetModules();
    const prevPin = process.env.GEMINI_VISION_MODEL;
    const prevReport = process.env.MODEL_GEMINI_REPORT_PHOTOS;
    process.env.GEMINI_VISION_MODEL = 'gemini-pinned-rollback';
    delete process.env.MODEL_GEMINI_REPORT_PHOTOS;
    try {
      const fresh = require('../services/model-switchboard');
      const { lanes } = fresh.getSwitchboard();
      const lawn = lanes.find((l) => l.id === 'lawn_assess');
      for (const id of ['photo_scoring', 'tree_shrub']) {
        const lane = lanes.find((l) => l.id === id);
        expect(lane.primary.model).toBe('gemini-4-neon');
        expect(lane.primary.selector).toBe('GEMINI_REPORT_PHOTOS');
        expect(lane.primary.pinned).toBe(false);
        expect(lane.fallback.selector).toBe('OPENAI_LAWN_ASSESSMENT');
        expect(lane.primary.selector).not.toBe(lawn.primary.selector);
      }
      // The running policies agree with what the tab reports.
      const freshModels = require('../config/models');
      expect(freshModels.TEXT_POLICIES.photoCaptions.primary.model).toBe('gemini-4-neon');
      expect(freshModels.TEXT_POLICIES.treeShrubAssessment.primary.model).toBe('gemini-4-neon');
    } finally {
      if (prevPin === undefined) delete process.env.GEMINI_VISION_MODEL; else process.env.GEMINI_VISION_MODEL = prevPin;
      if (prevReport === undefined) delete process.env.MODEL_GEMINI_REPORT_PHOTOS; else process.env.MODEL_GEMINI_REPORT_PHOTOS = prevReport;
    }
  });

  it('keeps OPENAI_SMS_DRAFT pinned to Luna off OPENAI_FAST and tracks derived selectors like OPENAI_EVENTS_INGEST', () => {
    const { selectors } = sb.getSwitchboard();
    const smsDraft = selectors.find((s) => s.key === 'OPENAI_SMS_DRAFT');
    expect(smsDraft.derivesFrom).toBeNull();
    expect(smsDraft.derived).toBe(false);
    expect(MODELS.OPENAI_SMS_DRAFT).toBe(process.env.MODEL_OPENAI_SMS_DRAFT || 'gpt-5.6-luna');

    const ingest = selectors.find((s) => s.key === 'OPENAI_EVENTS_INGEST');
    expect(ingest.derivesFrom).toBe('OPENAI_BALANCED');
    expect(ingest.derived).toBe(!process.env.MODEL_EVENTS_INGEST);
    expect(MODELS.OPENAI_EVENTS_INGEST).toBe(process.env.MODEL_EVENTS_INGEST || MODELS.OPENAI_BALANCED);
  });

  it('call extraction follows CALL_EXTRACTION_PROVIDER like the processor does (fallback flips)', () => {
    const prev = process.env.CALL_EXTRACTION_PROVIDER;
    try {
      delete process.env.CALL_EXTRACTION_PROVIDER;
      jest.resetModules();
      let lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'call_extraction');
      expect(lane.primary.provider).toBe('openai');
      expect(lane.fallback.model).toBe(MODELS.CALL_EXTRACTION_ANTHROPIC);

      process.env.CALL_EXTRACTION_PROVIDER = 'anthropic';
      jest.resetModules();
      lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'call_extraction');
      expect(lane.primary.model).toBe(MODELS.CALL_EXTRACTION_ANTHROPIC);
      expect(lane.fallback.provider).toBe('openai');

      process.env.CALL_EXTRACTION_PROVIDER = 'gemini';
      jest.resetModules();
      lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'call_extraction');
      expect(lane.primary.provider).toBe('gemini');
      expect(lane.fallback.model).toBe(MODELS.CALL_EXTRACTION_ANTHROPIC);
    } finally {
      if (prev === undefined) delete process.env.CALL_EXTRACTION_PROVIDER; else process.env.CALL_EXTRACTION_PROVIDER = prev;
    }
  });

  it('photo ladders hide duplicate retries; estimate imagery has only Gemini and Sol', () => {
    // Registry default: GEMINI_VISION_FALLBACK equals GEMINI_VISION_BEST, and every
    // ladder skips the retry rung when the two ids match — the card must not
    // show Gemini 3.8 as its own retry.
    expect(MODELS.GEMINI_VISION_FALLBACK).toBe(MODELS.GEMINI_VISION_BEST);
    const { lanes } = sb.getSwitchboard();
    for (const id of ['satellite', 'property_v2_vision']) {
      const lane = lanes.find((l) => l.id === id);
      expect(lane.fanout).toBe(false);
      expect(lane.primary.provider).toBe('gemini');
      expect(lane.primary.model).toBe(MODELS.TEXT_POLICIES.estimateVision.primary.model);
      expect(lane.fallback.selector).toBe('OPENAI_ESTIMATE_VISION');
      expect(lane.fallback.provider).toBe('openai');
      expect(lane.fallback.model).toBe(MODELS.OPENAI_ESTIMATE_VISION);
      expect(lane.retry).toBeNull();
      expect(lane.also).toEqual([]);
    }
    expect(lanes.find((l) => l.id === 'property_trio').also[0].pinEnv).toBe('OPENAI_PROPERTY_MODEL');
    // tech_caption_vision and treatment_zone remain sequential ladders in
    // execution order (Gemini → the prior Gemini model → Claude, with the
    // Gemini retry skipped since it resolves to the same model), not fan-outs.
    // tree_shrub moved onto the guarded Neon -> Flash -> Sol chain (2026-12-18).
    for (const id of ['tech_caption_vision', 'treatment_zone']) {
      const ladder = lanes.find((l) => l.id === id);
      expect({ id, fanout: ladder.fanout, primary: ladder.primary.provider, fallback: ladder.fallback.selector, fallbackSkipped: ladder.fallback.skipped, retry: ladder.retry.selector })
        .toEqual({ id, fanout: false, primary: 'gemini', fallback: 'GEMINI_VISION_FALLBACK', fallbackSkipped: true, retry: 'VISION' });
    }
    // pest_id (owner ruling 2026-09-26): the same Gemini ladder, but its last
    // leg is ChatGPT's best vision model through TEXT_POLICIES.photoIdVision.
    const pest = lanes.find((l) => l.id === 'pest_id');
    expect({ fanout: pest.fanout, primary: pest.primary.provider, fallback: pest.fallback.selector, fallbackSkipped: pest.fallback.skipped, retry: pest.retry.selector, retryProvider: pest.retry.provider })
      .toEqual({ fanout: false, primary: 'gemini', fallback: 'GEMINI_VISION_FALLBACK', fallbackSkipped: true, retry: 'OPENAI_FRONTIER', retryProvider: 'openai' });
  });

  it('estimate image overrides retain the Gemini base and dedicated Sol selector', () => {
    const prev = { GEMINI_VISION_MODEL: process.env.GEMINI_VISION_MODEL, MODEL_OPENAI_ESTIMATE_VISION: process.env.MODEL_OPENAI_ESTIMATE_VISION };
    try {
      process.env.GEMINI_VISION_MODEL = 'gemini-9.9-pinned';
      process.env.MODEL_OPENAI_ESTIMATE_VISION = 'gpt-9.9-sol';
      jest.resetModules();
      const registry = require('../config/models');
      const { lanes } = require('../services/model-switchboard').getSwitchboard();
      for (const id of ['satellite', 'property_v2_vision']) {
        const lane = lanes.find((l) => l.id === id);
        expect(lane.primary.model).toBe(registry.TEXT_POLICIES.estimateVision.primary.model);
        expect(lane.primary.selector).toBe('GEMINI_VISION_BEST');
        expect(lane.primary.unpinnedModel).toBe(registry.GEMINI_VISION_BEST);
        expect(lane.primary.accepts).toEqual({ providers: ['gemini'], cap: 'vision' });
        expect(lane.fallback.model).toBe(registry.TEXT_POLICIES.estimateVision.fallback.model);
        expect(lane.fallback.selector).toBe('OPENAI_ESTIMATE_VISION');
      }
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      jest.resetModules();
    }
  });

  it('an unguarded ladder keeps a fallback that resolves to the same model (video_gen calls every leg)', () => {
    const prev = { MODEL_GEMINI_VIDEO: process.env.MODEL_GEMINI_VIDEO, MODEL_GEMINI_VIDEO_QUALITY: process.env.MODEL_GEMINI_VIDEO_QUALITY };
    try {
      process.env.MODEL_GEMINI_VIDEO = 'veo-9.9-same';
      process.env.MODEL_GEMINI_VIDEO_QUALITY = 'veo-9.9-same';
      jest.resetModules();
      const { lanes } = require('../services/model-switchboard').getSwitchboard();
      const video = lanes.find((l) => l.id === 'video_gen');
      expect(video.primary.model).toBe('veo-9.9-same');
      expect(video.fallback.model).toBe('veo-9.9-same');
      expect(video.fallback.skipped).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      jest.resetModules();
    }
  });

  it('a split GEMINI_VISION_FALLBACK_MODEL re-arms the retry leg on every photo ladder', () => {
    const prev = process.env.GEMINI_VISION_FALLBACK_MODEL;
    try {
      process.env.GEMINI_VISION_FALLBACK_MODEL = 'gemini-9.9-prior';
      jest.resetModules();
      const { lanes } = require('../services/model-switchboard').getSwitchboard();
      // pest_id, tech_caption_vision, and treatment_zone share the legacy
      // Gemini→prior-Gemini→fallback ladder shape (the Gemini retry lives in `fallback`).
      for (const id of ['pest_id', 'tech_caption_vision', 'treatment_zone']) {
        const ladder = lanes.find((l) => l.id === id);
        expect({ id, fallback: ladder.fallback.model, fallbackSelector: ladder.fallback.selector, fallbackSkipped: ladder.fallback.skipped, retry: ladder.retry.selector })
          .toEqual({ id, fallback: 'gemini-9.9-prior', fallbackSelector: 'GEMINI_VISION_FALLBACK', fallbackSkipped: undefined, retry: id === 'pest_id' ? 'OPENAI_FRONTIER' : 'VISION' });
      }
    } finally {
      if (prev === undefined) delete process.env.GEMINI_VISION_FALLBACK_MODEL; else process.env.GEMINI_VISION_FALLBACK_MODEL = prev;
      jest.resetModules();
    }
  });

  it('an uncatalogued Fable id configured through env keeps the deep-only restriction', () => {
    const prev = process.env.MODEL_DEEP;
    process.env.MODEL_DEEP = 'claude-fable-9-9';
    try {
      jest.resetModules();
      const { models } = require('../services/model-switchboard').getSwitchboard();
      expect(models['claude-fable-9-9'].requires).toBe('deep');
      expect(models['claude-fable-9-9'].provider).toBe('anthropic');
    } finally {
      if (prev === undefined) delete process.env.MODEL_DEEP; else process.env.MODEL_DEEP = prev;
    }
  });

  it('research miner: CALL_RESEARCH_MODEL moves the primary only, never the fallback', () => {
    const prevM = process.env.CALL_RESEARCH_MODEL;
    const prevP = process.env.CALL_RESEARCH_PROVIDER;
    try {
      process.env.CALL_RESEARCH_MODEL = 'gpt-9.9-test';
      delete process.env.CALL_RESEARCH_PROVIDER;
      jest.resetModules();
      const lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'call_research');
      expect(lane.primary.model).toBe('gpt-9.9-test');
      expect(lane.fallback.model).toBe(MODELS.CALL_RESEARCH_ANTHROPIC);
      process.env.CALL_RESEARCH_PROVIDER = 'anthropic';
      jest.resetModules();
      const lane2 = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'call_research');
      expect(lane2.primary.model).toBe('gpt-9.9-test'); // override applies to whichever primary
      expect(lane2.fallback.model).toBe('gpt-5.6-sol'); // DEFAULT_MODEL_FOR.openai, untouched by the override
    } finally {
      if (prevM === undefined) delete process.env.CALL_RESEARCH_MODEL; else process.env.CALL_RESEARCH_MODEL = prevM;
      if (prevP === undefined) delete process.env.CALL_RESEARCH_PROVIDER; else process.env.CALL_RESEARCH_PROVIDER = prevP;
    }
  });

  it('the blog image lane resolves BLOG_IMAGE_PROVIDER as a chain: first valid slug, real no-env default (Images 2.5) when none is valid', () => {
    const { DEFAULT_CHAIN, parseChain, MODEL_MAP } = require('../services/content/image-generator')._internals;
    // The literal is computed through the same parse helpers the env-override
    // path uses, so it can never drift from image-generator's own chain.
    const chainModels = parseChain(DEFAULT_CHAIN).map((slug) => MODEL_MAP[slug].model);
    const prev = process.env.BLOG_IMAGE_PROVIDER;
    try {
      // A Gemini slug in the env chain is dropped (SynthID pixel watermark,
      // owner 2026-09-24), so the first VALID leg is the OpenAI one after it.
      process.env.BLOG_IMAGE_PROVIDER = 'gemini-image-best, gpt-image-1.5';
      jest.resetModules();
      let lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'image_gen');
      expect(lane.primary.model).toBe('gpt-image-1.5');
      expect(lane.primary.provider).toBe('openai');
      expect(lane.primary.setEnv).toBe('BLOG_IMAGE_PROVIDER');

      process.env.BLOG_IMAGE_PROVIDER = 'not-a-provider';
      jest.resetModules();
      lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'image_gen');
      // No valid slug in the env chain → the real no-env default, Images 2.6
      // leading since 2026-11-20 — never an old hardcoded slug.
      expect(lane.primary.model).toBe(chainModels[0]);
      expect(lane.primary.model).toBe('gpt-image-2.6-sunburst');

      delete process.env.BLOG_IMAGE_PROVIDER;
      jest.resetModules();
      lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'image_gen');
      expect(lane.primary.model).toBe(chainModels[0]);
      expect(lane.fallback.model).toBe(chainModels[1]);
      expect(lane.fallback.model).toBe('gpt-image-2.5-sunburst');
    } finally {
      if (prev === undefined) delete process.env.BLOG_IMAGE_PROVIDER; else process.env.BLOG_IMAGE_PROVIDER = prev;
    }
  });

  it('the blog image lane is OpenAI-only: fallback gpt-image-2.5-sunburst, Nano Banana Pro selector kept but marked unreachable (owner 2026-09-24)', () => {
    expect(sb.SELECTORS.find((s) => s.key === 'GEMINI_IMAGE_PRO')).toMatchObject({ env: 'MODEL_GEMINI_IMAGE_PRO', accepts: { providers: ['gemini'], cap: 'image' } });
    expect(sb.SELECTORS.find((s) => s.key === 'GEMINI_IMAGE_PRO').description).toMatch(/SynthID/);
    const lane = sb.getSwitchboard().lanes.find((l) => l.id === 'image_gen');
    expect(lane.fallback.model).toBe('gpt-image-2.5-sunburst');
    expect(lane.fallback.provider).toBe('openai');
    expect(lane.note).toMatch(/gpt-image-2\.6-sunburst → gpt-image-2\.5-sunburst → gpt-image-2 → gpt-image-1\.5 → gpt-image-1/);
    expect(lane.note).toMatch(/Images 2\.6 leads since 2026-11-20/);
  });

  it('the social image lane runs the blog chain\'s legs (Images 2.6 first, owner 2026-11-20), env SOCIAL_IMAGE_PROVIDER', () => {
    const { SOCIAL_DEFAULT_CHAIN } = require('../services/social-creative-engine');
    const { parseChain, MODEL_MAP } = require('../services/content/image-generator')._internals;
    const chainModels = parseChain(SOCIAL_DEFAULT_CHAIN).map((slug) => MODEL_MAP[slug].model);
    expect(SOCIAL_DEFAULT_CHAIN).toBe('gpt-image-2.6-sunburst,gpt-image-2.5-sunburst,gpt-image-2,gpt-image-1.5,gpt-image-1');
    const prev = process.env.SOCIAL_IMAGE_PROVIDER;
    try {
      delete process.env.SOCIAL_IMAGE_PROVIDER;
      jest.resetModules();
      let lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'social_image_gen');
      expect(lane.file).toBe('social-creative-engine.js');
      expect(lane.lock).toBeTruthy();
      expect(lane.primary.model).toBe(chainModels[0]);
      expect(lane.primary.model).toBe('gpt-image-2.6-sunburst');
      expect(lane.fallback.model).toBe(chainModels[1]);
      expect(lane.fallback.model).toBe('gpt-image-2.5-sunburst');

      process.env.SOCIAL_IMAGE_PROVIDER = 'gemini-image-best, gpt-image-1';
      jest.resetModules();
      lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'social_image_gen');
      // Same SynthID filter as the blog chain drops the Gemini slug.
      expect(lane.primary.model).toBe('gpt-image-1');
      expect(lane.primary.provider).toBe('openai');
      expect(lane.primary.setEnv).toBe('SOCIAL_IMAGE_PROVIDER');
    } finally {
      if (prev === undefined) delete process.env.SOCIAL_IMAGE_PROVIDER; else process.env.SOCIAL_IMAGE_PROVIDER = prev;
      jest.resetModules();
    }
  });

  it('with ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS=true the blog image lane still leads on Images 2.6 (the Gemini legs sit past the card\'s first two legs, Codex r3 P2 on #4717 predates the sunburst reorder)', () => {
    const prev = process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS;
    const prevChain = process.env.BLOG_IMAGE_PROVIDER;
    try {
      delete process.env.BLOG_IMAGE_PROVIDER;
      process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS = 'true';
      jest.resetModules();
      let lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'image_gen');
      expect(lane.primary.model).toBe('gpt-image-2.6-sunburst');
      expect(lane.fallback.model).toBe('gpt-image-2.5-sunburst');
      expect(lane.fallback.provider).toBe('openai');
      delete process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS;
      jest.resetModules();
      lane = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'image_gen');
      expect(lane.fallback.model).toBe('gpt-image-2.5-sunburst');
    } finally {
      if (prev === undefined) delete process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS; else process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS = prev;
      if (prevChain === undefined) delete process.env.BLOG_IMAGE_PROVIDER; else process.env.BLOG_IMAGE_PROVIDER = prevChain;
      jest.resetModules();
    }
  });

  it('registers the generated-image screen (owner ruling 2026-09-25: Sol first, Claude backup)', () => {
    const { selectors, lanes } = sb.getSwitchboard();
    const sel = selectors.find((s) => s.key === 'OPENAI_IMAGE_SCREEN');
    expect(sel).toMatchObject({ env: 'MODEL_OPENAI_IMAGE_SCREEN', accepts: { providers: ['openai'], cap: 'vision' } });
    expect(sel.current).toBe(MODELS.OPENAI_IMAGE_SCREEN);
    expect(sb.POLICY_SELECTOR.imageScreen).toEqual({ primary: 'OPENAI_IMAGE_SCREEN', fallback: 'VISION' });
    const lane = lanes.find((l) => l.id === 'image_screen');
    expect(lane.file).toBe('content/hero-alt-vision.js');
    expect(lane.primary.model).toBe(MODELS.TEXT_POLICIES.imageScreen.primary.model);
    expect(lane.primary.provider).toBe('openai');
    expect(lane.fallback.model).toBe(MODELS.TEXT_POLICIES.imageScreen.fallback.model);
    expect(lane.fallback.provider).toBe('anthropic');
    expect(lane.continuity).toBe('verified');
    // The alt-text pass on the same file stays on the separate visionAnalysis policy.
    const heroAlt = lanes.find((l) => l.id === 'hero_alt');
    expect(heroAlt.primary.model).toBe(MODELS.TEXT_POLICIES.visionAnalysis.primary.model);
  });

  it('locks the lanes a generic picker must not move', () => {
    const { lanes, selectors } = sb.getSwitchboard();
    for (const id of ['call_extraction', 'transcription', 'embeddings', 'image_gen', 'social_image_gen', 'mentions_prober']) {
      expect(lanes.find((l) => l.id === id).lock).toBeTruthy();
    }
    expect(selectors.find((s) => s.key === 'OPENAI_EMBEDDING').lock.kind).toBe('migration');
    // A selector referenced only by locked lanes is locked too, so the
    // selector picker can't move what the lane lock says is frozen.
    const lockedLaneSelectors = new Set(
      lanes.filter((l) => l.lock).flatMap((l) => [l.primary.selector, l.fallback?.selector]).filter(Boolean),
    );
    for (const key of lockedLaneSelectors) {
      const onlyLocked = lanes.filter((l) => l.primary.selector === key || l.fallback?.selector === key).every((l) => l.lock);
      if (onlyLocked) expect(selectors.find((s) => s.key === key).lock).toBeTruthy();
    }
    // Muse has no adapter: present in the catalog only as an unavailable option.
    expect(sb.MODEL_CATALOG['muse-spark-1.3'].status).toBe('unavailable');
  });

  it('only DEEP-path selectors may take Fable, and inbound-content lanes are flagged', () => {
    const { selectors, lanes } = sb.getSwitchboard();
    // FLAGSHIP feeds image payloads (satellite, property lookup v2): the
    // picker must require vision, so a text-only find cannot be drafted.
    expect(selectors.find((s) => s.key === 'FLAGSHIP').accepts.cap).toBe('vision');
    // OPENAI_BALANCED is the OpenAI leg of ROUTES.visionAnalysis (vision-delta, admin dispatch send images).
    expect(selectors.find((s) => s.key === 'OPENAI_BALANCED').accepts.cap).toBe('vision');
    expect(selectors.find((s) => s.key === 'PLANT_ID_REFEREE')).toBeUndefined();
    // LAWN_ASSESSMENT_REFEREE (owner ruling 2026-09-29) sends the visit's photos
    // the same way: a deep-safe vision selector.
    expect(selectors.find((s) => s.key === 'LAWN_ASSESSMENT_REFEREE')).toMatchObject({ env: 'MODEL_LAWN_ASSESSMENT_REFEREE', accepts: { providers: ['anthropic'], cap: 'vision', deep: true } });
    // Codex #5307 r7 finding 3: LANES lists the plant engine's own Gemini/Sol ladder.
    const plantId = lanes.find((l) => l.id === 'plant_id');
    expect(plantId.primary.model).toBe(MODELS.TEXT_POLICIES.plantIdVision.primary.model);
    expect(plantId.fallback.model).toBe(MODELS.TEXT_POLICIES.plantIdVision.fallback.model);
    expect(plantId.inbound).toBe(true);
    // Codex #5307 r8: the plant lane shows the shared GEMINI_VISION_MODEL pin
    // like pest_id, sits under Photos with a description, and the engine's
    // own call-ledger rows carry these exact lane ids (hub-read joins on id).
    expect(plantId.primary.pinEnv).toBe('GEMINI_VISION_MODEL');
    expect(plantId.area).toBe('photos');
    expect(plantId.describe).toEqual(expect.any(String));
    expect(lanes.find((l) => l.id === 'plant_id_referee')).toBeUndefined();
    const lawnReferee = lanes.find((l) => l.id === 'lawn_assessment_referee');
    expect(lawnReferee.area).toBe('photos');
    expect(lawnReferee.describe).toEqual(expect.any(String));
    expect(lawnReferee.primary.model).toBe(MODELS.ROUTES.lawnAssessmentReferee.model);
    expect(lawnReferee.primary.selector).toBe('LAWN_ASSESSMENT_REFEREE');
    expect(lawnReferee.fallback).toBeNull();
    expect(lawnReferee.inbound).toBe(true);
    const deepSafe = selectors.filter((s) => s.accepts.deep).map((s) => s.key).sort();
    // NEWSLETTER is reached only through the newsletterWriter policy in
    // llm/call.js, whose wire cap gives always-thinking models their floor;
    // its default (Opus 5.5) is itself a requires:'deep' model.
    // SMS_SCHEDULING_DECIDE: dispatched through llm/call.js like the
    // referees; its default (Sonnet 5.5) is a requires:'deep' model.
    // ROUTINE: its default (Sonnet 5.5) is a requires:'deep' model; the
    // routineAnswer policy goes through llm/call.js and the two direct sites
    // (invoice PDFs, lead synopsis) floor max_tokens and read the first text block.
    // CONTENT: its default (Opus 5.5) is a requires:'deep' model; the
    // websiteContent policy and the codex remediation fix go through
    // llm/call.js, and the content agents take the model only at registration.
    // SMS_OPERATIONAL_ACTIONS: its default (Sonnet 5.5) is a requires:'deep' model; its one site goes through llm/call.js.
    // EMAIL_CLASSIFY: its default (Opus 5.5) is a requires:'deep' model; its one site goes through llm/call.js.
    // ALERT_CLEAR: its default (Sonnet 5.5) is a requires:'deep' model; its one direct site floors max_tokens and reads the first text block.
    // REVIEW_ASK_COMMS: its default (Sonnet 5.5) is a requires:'deep' model; its site goes through llm/call.js.
    expect(deepSafe).toEqual(['ADS_ADVISOR', 'ALERT_CLEAR', 'AUTO_DISPATCH_PROOFREADER', 'CONTENT', 'DEEP', 'EMAIL_CLASSIFY', 'EXTREME', 'FAST', 'FLAGSHIP', 'LAWN_ASSESSMENT_REFEREE', 'LAWN_CHALLENGE', 'NEWSLETTER', 'REPORT_ASK', 'REVIEW_ASK_COMMS', 'ROUTINE', 'SMS_OPERATIONAL_ACTIONS', 'SMS_SCHEDULING_DECIDE', 'SMS_SONNET', 'VISION', 'WORKHORSE']);
    for (const tierKey of ['FLAGSHIP', 'WORKHORSE', 'FAST', 'VISION', 'LAWN_CHALLENGE', 'SMS_SONNET']) {
      const sel = selectors.find((s) => s.key === tierKey);
      expect(sel.accepts.catalogOnly).toBe(true);
      expect(sel.accepts.allowedIds).toContain(MODELS.DEFAULTS[tierKey]);
      expect(sel.accepts.allowedIds.some((id) => /^claude-(fable|mythos)/.test(id))).toBe(false);
    }
    // Low effort rides the always-thinking default only; an Opus 4.8 rollback sends none.
    expect(MODELS.ROUTINE_EFFORT).toBe(MODELS.anthropicThinkingAlwaysOn(MODELS.ROUTINE) ? 'low' : undefined);
    const routineLeg = { provider: 'anthropic', model: MODELS.ROUTINE, ...(MODELS.ROUTINE_EFFORT ? { effort: MODELS.ROUTINE_EFFORT } : {}) };
    expect(MODELS.TEXT_POLICIES.routineAnswer.primary).toEqual(routineLeg);
    for (const id of ['wiki_qa_staff', 'invoice_pdf']) {
      expect(lanes.find((l) => l.id === id).primary.selector).toBe('ROUTINE');
    }
    // Path 1 overflow rebalance (owner 2026-12-01): OpenAI primary + Claude fallback.
    expect(sb.MODEL_CATALOG['gpt-6.2-sol']).toMatchObject({ provider: 'openai', caps: ['text', 'vision'], status: 'current' });
    for (const [id, primarySel, fallbackSel] of [
      ['events', 'OPENAI_EVENTS_INGEST', 'WORKHORSE'],
      ['events_editorial', 'OPENAI_EVENTS_EDITORIAL', 'WORKHORSE'],
      ['csr_coach', 'OPENAI_CSR_COACH', 'FLAGSHIP'],
      ['sms_verifier', 'OPENAI_SMS_VERIFIER', 'DEEP'],
      ['intent_composer', 'OPENAI_INTENT_COMPOSER', 'DEEP'],
      ['alert_clear_agent', 'OPENAI_ALERT_CLEAR', 'ALERT_CLEAR'],
      ['lead_synopsis', 'OPENAI_LEAD_SYNOPSIS', 'ROUTINE'],
    ]) {
      const lane = lanes.find((l) => l.id === id);
      expect(lane.primary.selector).toBe(primarySel);
      expect(lane.primary.provider).toBe('openai');
      expect(lane.fallback.selector).toBe(fallbackSel);
      expect(lane.fallback.provider).toBe('anthropic');
    }
    // Claude rollback on ESTIMATOR_ENGINE_MODEL flips intent_composer's displayed fallback to OpenAI.
    const prevEst = process.env.ESTIMATOR_ENGINE_MODEL;
    process.env.ESTIMATOR_ENGINE_MODEL = 'claude-opus-5-5';
    try {
      const rollbackLane = sb.getSwitchboard().lanes.find((l) => l.id === 'intent_composer');
      expect(rollbackLane.primary.model).toBe('claude-opus-5-5');
      expect(rollbackLane.primary.provider).toBe('anthropic');
      expect(rollbackLane.fallback.provider).toBe('openai');
      expect(rollbackLane.fallback.model).toBe(MODELS.TEXT_POLICIES.deepAnalysis.fallback.model);
    } finally {
      if (prevEst === undefined) delete process.env.ESTIMATOR_ENGINE_MODEL;
      else process.env.ESTIMATOR_ENGINE_MODEL = prevEst;
    }
    // The ROUTINE picker never offers Fable / Mythos, and the registry refuses a hand-set one.
    const routineAccepts = selectors.find((s) => s.key === 'ROUTINE').accepts;
    expect(routineAccepts.catalogOnly).toBe(true);
    expect(routineAccepts.allowedIds).toEqual(expect.arrayContaining([MODELS.DEFAULTS.ROUTINE, MODELS.DEFAULTS.FLAGSHIP]));
    expect(routineAccepts.allowedIds.some((id) => /^claude-(fable|mythos)/.test(id))).toBe(false);
    const prevRoutine = process.env.MODEL_ROUTINE;
    try {
      process.env.MODEL_ROUTINE = 'claude-fable-5-1';
      jest.isolateModules(() => { expect(require('../config/models').ROUTINE).toBe(MODELS.DEFAULTS.ROUTINE); });
      process.env.MODEL_ROUTINE = 'claude-opus-4-8';
      jest.isolateModules(() => {
        const rolledBack = require('../config/models');
        expect(rolledBack.ROUTINE).toBe('claude-opus-4-8');
        expect(rolledBack.ROUTINE_EFFORT).toBeUndefined();
        expect(rolledBack.TEXT_POLICIES.routineAnswer.primary).toEqual({ provider: 'anthropic', model: 'claude-opus-4-8' });
      });
    } finally {
      if (prevRoutine === undefined) delete process.env.MODEL_ROUTINE; else process.env.MODEL_ROUTINE = prevRoutine;
    }
    // Expense categories stay on the flagship (owner, 2026-10-04 bake-off).
    expect(lanes.find((l) => l.id === 'expense_categorize').primary.selector).toBe('FLAGSHIP');
    // Published alt text is customer-visible: it stays on the vision policy.
    expect(lanes.find((l) => l.id === 'hero_alt').primary.selector).toBe('VISION');
    // Customer-facing wiki answers stay on the flagship policy.
    expect(lanes.find((l) => l.id === 'wiki_qa').primary.selector).toBe('FLAGSHIP');
    expect(sb.MODEL_CATALOG[MODELS.NEWSLETTER].requires).toBe('deep');
    expect(lanes.find((l) => l.id === 'newsletter').primary.accepts.deep).toBe(true);
    expect(lanes.find((l) => l.id === 'events_curation').primary.accepts.deep).toBe(true);
    for (const id of Object.keys(sb.MODEL_CATALOG).filter((k) => /fable|mythos/.test(k))) {
      expect(sb.MODEL_CATALOG[id].requires).toBe('deep');
    }
    // A pin on a DEEP lane allows Fable; a FLAGSHIP pin keeps Fable/Mythos out via allowedIds while a VOICE selector has no deep access.
    expect(lanes.find((l) => l.id === 'fact_check_gate').primary.accepts.deep).toBe(true);
    const ibAccepts = lanes.find((l) => l.id === 'ib_admin').primary.accepts;
    expect(ibAccepts.catalogOnly).toBe(true);
    expect(ibAccepts.allowedIds.some((id) => /^claude-(fable|mythos)/.test(id))).toBe(false);
    expect(selectors.find((s) => s.key === 'VOICE').accepts.deep).toBeUndefined();
    // intent_composer: the prompt carries the transcript, SMS thread and
    // customer profile, so a pinned ESTIMATOR_ENGINE_MODEL needs per-lane review.
    for (const id of ['sms_draft', 'call_extraction', 'pest_id', 'ask_waves', 'intent_composer']) {
      expect(lanes.find((l) => l.id === id).inbound).toBe(true);
    }
    expect(lanes.find((l) => l.id === 'tax_advisor').inbound).toBe(false);
  });
});

// agent-control's lane-id check (services/agent-control/context.js) loads
// this module inside every ledgerCall, including suites that stub
// config/models with only the tiers they use — so nothing here may
// dereference a registry field at load (the voice_relay row's code-default
// fallback is a thunk for exactly this reason).
describe('loads under a narrow config/models stub', () => {
  it('requires cleanly with a stub that has no DEFAULTS or catalog', () => {
    jest.isolateModules(() => {
      jest.doMock('../config/models', () => ({ DEEP: 'test-model', FLAGSHIP: 'test-model' }));
      expect(() => require('../services/model-switchboard')).not.toThrow();
      expect(require('../services/model-switchboard').LANES.some((l) => l.id === 'voice_relay')).toBe(true);
    });
    jest.dontMock('../config/models');
  });
});

describe('voice_relay — picker vs runtime allowlist, and blast-radius attribution', () => {
  const ENV_KEYS = ['VOICE_RELAY_INBOUND_MODEL', 'VOICE_RELAY_MODEL'];
  let SAVED;
  beforeEach(() => {
    SAVED = {};
    for (const k of ENV_KEYS) { SAVED[k] = process.env[k]; delete process.env[k]; }
    jest.resetModules();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; }
  });

  it('voice_relay is catalogOnly (the picker must not offer a live-discovered id); collections is not', () => {
    const { lanes } = require('../services/model-switchboard').getSwitchboard();
    const inbound = lanes.find((l) => l.id === 'voice_relay');
    const collections = lanes.find((l) => l.id === 'voice_relay_collections');
    expect(inbound.primary.accepts.catalogOnly).toBe(true);
    expect(collections.primary.accepts.catalogOnly).toBeFalsy();
  });

  it('with VOICE_RELAY_INBOUND_MODEL unset, voice_relay reports VOICE_RELAY_MODEL as a dependency — the composer must attribute a VOICE_RELAY_MODEL change to BOTH lanes', () => {
    process.env.VOICE_RELAY_MODEL = 'claude-sonnet-5';
    jest.resetModules();
    const { lanes } = require('../services/model-switchboard').getSwitchboard();
    const inbound = lanes.find((l) => l.id === 'voice_relay');
    const collections = lanes.find((l) => l.id === 'voice_relay_collections');
    expect(inbound.primary.pinEnv).toBe('VOICE_RELAY_INBOUND_MODEL');
    expect(inbound.primary.dependsOnEnvs).toEqual(['VOICE_RELAY_MODEL']);
    expect(collections.primary.pinEnv).toBe('VOICE_RELAY_MODEL');
    // Every lane a change to VOICE_RELAY_MODEL must move — the composer's
    // blast-radius grouping (modelDraft.js's computeChanges) matches a lane
    // in by `leg.pinEnv === env || leg.dependsOnEnvs.includes(env)`.
    const affected = lanes.filter((l) => [l.primary, l.fallback, l.retry, ...(l.also || [])].filter(Boolean)
      .some((leg) => leg.pinEnv === 'VOICE_RELAY_MODEL' || leg.dependsOnEnvs?.includes('VOICE_RELAY_MODEL')));
    expect(affected.map((l) => l.id).sort()).toEqual(['voice_relay', 'voice_relay_collections']);
  });

  // The relay takes the shared VOICE_RELAY_MODEL only as an allowlisted
  // Anthropic id (gate or no gate — collections reads the same env), so the
  // inbound row must not show an OpenAI value as what inbound calls run on.
  it('an OpenAI VOICE_RELAY_MODEL shows as rejected on voice_relay and on collections (both runtimes fall back)', () => {
    const savedGate = process.env.GATE_VOICE_RELAY_OPENAI;
    process.env.GATE_VOICE_RELAY_OPENAI = 'true';
    process.env.VOICE_RELAY_MODEL = 'gpt-6-sol';
    try {
      jest.resetModules();
      const MODELS = require('../config/models');
      const { lanes } = require('../services/model-switchboard').getSwitchboard();
      const inbound = lanes.find((l) => l.id === 'voice_relay');
      const collections = lanes.find((l) => l.id === 'voice_relay_collections');
      expect(inbound.primary.model).toBe(MODELS.VOICE);
      expect(inbound.primary.via).toMatch(/VOICE_RELAY_MODEL rejected/);
      expect(inbound.primary.dependsOnEnvs).toContain('VOICE_RELAY_MODEL');
      // collections-conversation.js validates the same chain since #5151.
      expect(collections.primary.model).toBe(MODELS.VOICE);
    } finally {
      if (savedGate === undefined) delete process.env.GATE_VOICE_RELAY_OPENAI; else process.env.GATE_VOICE_RELAY_OPENAI = savedGate;
    }
  });

  // Codex r8 P2: the tab walks the same validated chain the relay does —
  // VOICE_RELAY_MODEL, then MODEL_VOICE, then the code default.
  it.each([
    ['a rejected VOICE_RELAY_MODEL over a valid MODEL_VOICE shows MODEL_VOICE', { VOICE_RELAY_MODEL: 'gpt-6-sol', MODEL_VOICE: 'claude-haiku-4-5-20251001' }, 'claude-haiku-4-5-20251001'],
    ['a MODEL_VOICE the relay refuses shows the code default', { MODEL_VOICE: 'gpt-6-sol' }, 'CODE_DEFAULT'],
  ])('%s — matching resolveSessionModel', (_label, env, inboundModel) => {
    const saved = { MODEL_VOICE: process.env.MODEL_VOICE };
    Object.assign(process.env, env);
    try {
      jest.resetModules();
      const { lanes } = require('../services/model-switchboard').getSwitchboard();
      const { resolveSessionModel } = require('../services/voice-agent/relay-conversation');
      const inbound = lanes.find((l) => l.id === 'voice_relay');
      const expected = inboundModel === 'CODE_DEFAULT' ? require('../config/models').DEFAULTS.VOICE : inboundModel;
      expect(inbound.primary.model).toBe(expected);
      expect(resolveSessionModel({ sandbox: false }).model).toBe(expected);
      // Collections walks the same validated chain (collections-conversation.js MODEL).
      expect(lanes.find((l) => l.id === 'voice_relay_collections').primary.model).toBe(expected);
    } finally {
      if (saved.MODEL_VOICE === undefined) delete process.env.MODEL_VOICE; else process.env.MODEL_VOICE = saved.MODEL_VOICE;
    }
  });

  it('with VOICE_RELAY_INBOUND_MODEL set to a valid override, voice_relay no longer depends on VOICE_RELAY_MODEL — only collections is affected', () => {
    process.env.VOICE_RELAY_INBOUND_MODEL = 'claude-haiku-4-5-20251001';
    process.env.VOICE_RELAY_MODEL = 'claude-sonnet-5';
    jest.resetModules();
    const { lanes } = require('../services/model-switchboard').getSwitchboard();
    const inbound = lanes.find((l) => l.id === 'voice_relay');
    expect(inbound.primary.model).toBe('claude-haiku-4-5-20251001');
    expect(inbound.primary.dependsOnEnvs).toEqual([]);
    const affected = lanes.filter((l) => [l.primary, l.fallback, l.retry, ...(l.also || [])].filter(Boolean)
      .some((leg) => leg.pinEnv === 'VOICE_RELAY_MODEL' || leg.dependsOnEnvs?.includes('VOICE_RELAY_MODEL')));
    expect(affected.map((l) => l.id)).toEqual(['voice_relay_collections']);
  });

  it('an unknown override id still resolves through the fallback — dependsOnEnvs reports the dependency exactly as the runtime falls back', () => {
    process.env.VOICE_RELAY_INBOUND_MODEL = 'claude-nope-9000';
    process.env.VOICE_RELAY_MODEL = 'claude-sonnet-5';
    jest.resetModules();
    const { lanes } = require('../services/model-switchboard').getSwitchboard();
    const inbound = lanes.find((l) => l.id === 'voice_relay');
    expect(inbound.primary.model).toBe('claude-sonnet-5');
    expect(inbound.primary.dependsOnEnvs).toEqual(['VOICE_RELAY_MODEL']);
  });

  it('a rejected override with VOICE_RELAY_MODEL unset is NOT a pin — voice_relay follows the VOICE selector, so a MODEL_VOICE change lists it', () => {
    process.env.VOICE_RELAY_INBOUND_MODEL = 'claude-nope-9000';
    jest.resetModules();
    const { lanes } = require('../services/model-switchboard').getSwitchboard();
    const inbound = lanes.find((l) => l.id === 'voice_relay');
    expect(inbound.primary.pinned).toBe(false);
    expect(inbound.primary.selector).toBe('VOICE');
    // Still deletable from the tab: setEnv names the rejected var.
    expect(inbound.primary.setEnv).toBe('VOICE_RELAY_INBOUND_MODEL');
    expect(inbound.primary.via).toMatch(/VOICE_RELAY_INBOUND_MODEL rejected/);
    // The Models tab's selector-follower filter (`g.selector === key && !g.pinned`).
    const followers = lanes.filter((l) => [l.primary, l.fallback, l.retry, ...(l.also || [])].filter(Boolean)
      .some((leg) => leg.selector === 'VOICE' && !leg.pinned)).map((l) => l.id);
    expect(followers).toEqual(expect.arrayContaining(['voice_relay', 'voice_relay_collections']));
  });

  it('with only VOICE_RELAY_MODEL set, voice_relay is env-pinned (not a VOICE selector follower) and has no own pin to delete', () => {
    process.env.VOICE_RELAY_MODEL = 'claude-sonnet-5';
    jest.resetModules();
    const { lanes } = require('../services/model-switchboard').getSwitchboard();
    const inbound = lanes.find((l) => l.id === 'voice_relay');
    expect(inbound.primary.pinned).toBe(true);
    expect(inbound.primary.setEnv).toBeNull();
  });

  it('reports the whole env chain with a per-link verdict, even while the override is active, so the composer can resolve any draft', () => {
    process.env.VOICE_RELAY_INBOUND_MODEL = 'claude-haiku-4-5-20251001';
    process.env.VOICE_RELAY_MODEL = 'claude-sonnet-5';
    jest.resetModules();
    const inbound = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'voice_relay');
    expect(inbound.primary.chain.map((k) => [k.env, k.model, k.accepted])).toEqual([
      ['VOICE_RELAY_INBOUND_MODEL', 'claude-haiku-4-5-20251001', true],
      ['VOICE_RELAY_MODEL', 'claude-sonnet-5', true],
    ]);
    expect(inbound.primary.chainBase).toEqual({ selector: 'VOICE', model: require('../config/models').VOICE });
  });

  it('an override that is rejected but equal to VOICE_RELAY_MODEL is still reported as rejected (verdict, not id equality)', () => {
    process.env.VOICE_RELAY_INBOUND_MODEL = 'claude-nope-9000';
    process.env.VOICE_RELAY_MODEL = 'claude-nope-9000';
    jest.resetModules();
    const inbound = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'voice_relay');
    expect(inbound.primary.chain[0]).toMatchObject({ env: 'VOICE_RELAY_INBOUND_MODEL', accepted: false });
    expect(inbound.primary.dependsOnEnvs).toEqual(['VOICE_RELAY_MODEL']);
    expect(inbound.primary.via).toMatch(/rejected/);
  });

  it('the catalog-only picker receives the runtime allowlist itself', () => {
    const inbound = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'voice_relay');
    const { ALLOWED_OVERRIDE_MODEL_IDS } = require('../services/voice-agent/relay-conversation');
    expect(inbound.primary.accepts.allowedIds).toEqual([...ALLOWED_OVERRIDE_MODEL_IDS]);
    expect(inbound.primary.accepts.allowedIds).toContain('claude-haiku-4-5-20251001');
    expect(inbound.primary.accepts.allowedIds.some((id) => id.includes('fable'))).toBe(false);
  });

  // Production inbound voice_relay stays Anthropic-only even while
  // GATE_VOICE_RELAY_OPENAI is live for the sandbox/eval lane.
  describe('voice_relay production inbound stays Anthropic-only', () => {
    it('keeps the picker allowlist Anthropic-only and rejects an OpenAI VOICE_RELAY_INBOUND_MODEL', () => {
      const savedOther = process.env.GATE_VOICE_RELAY_OPENAI;
      process.env.GATE_VOICE_RELAY_OPENAI = 'true';
      process.env.VOICE_RELAY_INBOUND_MODEL = 'gpt-6-luna';
      try {
        jest.resetModules();
        const { lanes } = require('../services/model-switchboard').getSwitchboard();
        const { ALLOWED_OVERRIDE_MODEL_IDS, resolveSessionModel } = require('../services/voice-agent/relay-conversation');
        const inbound = lanes.find((l) => l.id === 'voice_relay');
        const expected = require('../config/models').DEFAULTS.VOICE;
        expect(inbound.primary.accepts.allowedIds).toEqual([...ALLOWED_OVERRIDE_MODEL_IDS]);
        expect(inbound.primary.accepts.allowedIds).not.toContain('gpt-6-luna');
        expect(inbound.primary.accepts.providers).toEqual(['anthropic']);
        expect(inbound.primary.model).toBe(expected);
        expect(inbound.primary.via).toMatch(/VOICE_RELAY_INBOUND_MODEL rejected/);
        expect(resolveSessionModel({ sandbox: false }).model).toBe(expected);
      } finally {
        if (savedOther === undefined) delete process.env.GATE_VOICE_RELAY_OPENAI; else process.env.GATE_VOICE_RELAY_OPENAI = savedOther;
      }
    });

    it('the shared VOICE_RELAY_MODEL chain rejects an OpenAI id', () => {
      process.env.VOICE_RELAY_MODEL = 'gpt-6-luna';
      jest.resetModules();
      const { lanes } = require('../services/model-switchboard').getSwitchboard();
      const inbound = lanes.find((l) => l.id === 'voice_relay');
      const collections = lanes.find((l) => l.id === 'voice_relay_collections');
      const expected = require('../config/models').VOICE;
      expect(inbound.primary.model).toBe(expected);
      expect(inbound.primary.via).toMatch(/VOICE_RELAY_MODEL rejected/);
      expect(collections.primary.model).toBe(expected);
    });
  });

  it('marks inbound Gemini lanes that lack a separated system prompt with geminiFoldsSystem', () => {
    const savedGate = process.env.GATE_CALL_EXTRACTION_SYSTEM_PROMPT;
    delete process.env.GATE_CALL_EXTRACTION_SYSTEM_PROMPT;
    try {
      jest.resetModules();
      const { lanes } = require('../services/model-switchboard').getSwitchboard();
      const byId = Object.fromEntries(lanes.map((l) => [l.id, l]));
      for (const id of [
        'pest_id', 'lawn_assess', 'tree_shrub', 'treatment_zone', 'turf_ocr',
        'satellite', 'property_trio', 'property_v2_vision', 'lawn_diag_vision',
        'address_recovery', 'call_extraction_v1', 'transcription',
        'contact_dictation', 'photo_scoring', 'ts_watch_signals', 'call_sound_check', 'call_research', 'call_extraction',
      ]) {
        expect(byId[id].inbound).toBe(true);
        expect(byId[id].geminiFoldsSystem).toBe(true);
      }
      // Every lane flagged geminiFoldsSystem must also be inbound so the Models tab warning never skips it.
      expect(lanes.filter((l) => l.geminiFoldsSystem && !l.inbound).map((l) => l.id)).toEqual([]);
      for (const id of ['pest_id_app', 'plant_id_app', 'plant_id', 'lawn_visit_assessment', 'lawn_paired_recheck', 'sms_draft']) {
        expect(byId[id].inbound).toBe(true);
        expect(byId[id].geminiFoldsSystem).toBe(false);
      }
      process.env.GATE_CALL_EXTRACTION_SYSTEM_PROMPT = 'true';
      jest.resetModules();
      const withGate = require('../services/model-switchboard').getSwitchboard().lanes.find((l) => l.id === 'call_extraction');
      expect(withGate.geminiFoldsSystem).toBe(false);
    } finally {
      if (savedGate === undefined) delete process.env.GATE_CALL_EXTRACTION_SYSTEM_PROMPT;
      else process.env.GATE_CALL_EXTRACTION_SYSTEM_PROMPT = savedGate;
    }
  });

  it('warnUncataloguedModels is silent on defaults and warns once for an uncatalogued non-locked model', () => {
    const cleanLog = { warn: jest.fn() };
    jest.resetModules();
    require('../services/model-switchboard').warnUncataloguedModels(cleanLog);
    expect(cleanLog.warn).not.toHaveBeenCalled();

    const prevFlagship = process.env.MODEL_FLAGSHIP;
    process.env.MODEL_FLAGSHIP = 'claude-uncatalogued-99';
    try {
      jest.resetModules();
      const warnLog = { warn: jest.fn() };
      require('../services/model-switchboard').warnUncataloguedModels(warnLog);
      expect(warnLog.warn).toHaveBeenCalledTimes(1);
      expect(warnLog.warn.mock.calls[0][0]).toContain('claude-uncatalogued-99');
    } finally {
      if (prevFlagship === undefined) delete process.env.MODEL_FLAGSHIP;
      else process.env.MODEL_FLAGSHIP = prevFlagship;
    }
  });
});
