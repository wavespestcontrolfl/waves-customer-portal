// Guards the cross-provider routing additions in server/config/models.js:
// legacy tier exports stay backward-compatible bare strings, ROUTES resolve to
// { provider, model }, and env overrides flow through. No network.

describe('models registry — cross-provider routing', () => {
  test('legacy tier exports are still bare claude- strings (81 importers untouched)', () => {
    const M = require('../config/models');
    for (const tier of ['DEEP', 'EXTREME', 'FLAGSHIP', 'WORKHORSE', 'FAST', 'VOICE', 'VISION', 'LAWN_CHALLENGE', 'DEFAULT']) {
      expect(typeof M[tier]).toBe('string');
      expect(M[tier]).toMatch(/^claude-/);
    }
  });

  test('PROVIDER ids and ROUTES resolve to { provider, model }', () => {
    const M = require('../config/models');
    expect(M.PROVIDER).toMatchObject({ ANTHROPIC: 'anthropic', OPENAI: 'openai', GEMINI: 'gemini' });
    expect(M.ROUTES.leadClassify).toEqual({ provider: M.PROVIDER.OPENAI, model: M.OPENAI_FAST });
    expect(M.ROUTES.knowledgeAnswer).toEqual({ provider: M.PROVIDER.OPENAI, model: M.OPENAI_BALANCED });
    expect(M.ROUTES.estimateAssistant).toEqual({ provider: M.PROVIDER.OPENAI, model: M.OPENAI_BALANCED });
  });

  test('cross-provider defaults (env or fallback)', () => {
    const M = require('../config/models');
    expect(M.OPENAI_BALANCED).toBe(process.env.MODEL_OPENAI_BALANCED || process.env.MODEL_OPENAI_BEST || 'gpt-6.2-sol');
    expect(M.OPENAI_BEST).toBe(M.OPENAI_BALANCED);
    expect(M.OPENAI_FAST).toBe(process.env.MODEL_OPENAI_FAST || 'gpt-6.2-sol');
    expect(M.OPENAI_REPORT_WRITER).toBe(process.env.MODEL_OPENAI_REPORT_WRITER || 'gpt-5.6-sol');
    expect(M.GEMINI_VISION_BEST).toBe(process.env.MODEL_GEMINI_VISION || 'gemini-3.8-flash');
    expect(M.MODEL_CATALOG['claude-haiku-5-5']).toEqual({ label: 'Claude Haiku 5.5', provider: 'anthropic', caps: ['text', 'vision'], status: 'current' });
  });

  test('MODEL_OPENAI_BEST env override flows into OPENAI_BEST + ROUTES', () => {
    const saved = process.env.MODEL_OPENAI_BEST;
    jest.resetModules();
    process.env.MODEL_OPENAI_BEST = 'gpt-5.5-canary';
    try {
      const M = require('../config/models');
      expect(M.OPENAI_BEST).toBe('gpt-5.5-canary');
      expect(M.ROUTES.knowledgeAnswer.model).toBe('gpt-5.5-canary');
    } finally {
      if (saved === undefined) delete process.env.MODEL_OPENAI_BEST;
      else process.env.MODEL_OPENAI_BEST = saved;
      jest.resetModules();
    }
  });

  test('MODEL_OPENAI_REPORT_WRITER overrides the completed-report primary only', () => {
    const saved = process.env.MODEL_OPENAI_REPORT_WRITER;
    jest.resetModules();
    process.env.MODEL_OPENAI_REPORT_WRITER = 'gpt-report-canary';
    try {
      const M = require('../config/models');
      expect(M.OPENAI_REPORT_WRITER).toBe('gpt-report-canary');
      expect(M.TEXT_POLICIES.report.primary.model).toBe('gpt-report-canary');
      expect(M.TEXT_POLICIES.report.fallback.model).toBe(M.FLAGSHIP);
    } finally {
      if (saved === undefined) delete process.env.MODEL_OPENAI_REPORT_WRITER;
      else process.env.MODEL_OPENAI_REPORT_WRITER = saved;
      jest.resetModules();
    }
  });

  test('the Fast Complete fact readers keep Luna when MODEL_OPENAI_FAST moves, and only MODEL_OPENAI_FAST_INTERACTIVE moves them (2026-10-25)', () => {
    const saved = { fast: process.env.MODEL_OPENAI_FAST, interactive: process.env.MODEL_OPENAI_FAST_INTERACTIVE };
    const restore = () => {
      for (const [key, env] of [['fast', 'MODEL_OPENAI_FAST'], ['interactive', 'MODEL_OPENAI_FAST_INTERACTIVE']]) {
        if (saved[key] === undefined) delete process.env[env]; else process.env[env] = saved[key];
      }
      jest.resetModules();
    };
    try {
      jest.resetModules();
      process.env.MODEL_OPENAI_FAST = 'gpt-6.1-sol';
      delete process.env.MODEL_OPENAI_FAST_INTERACTIVE;
      let M = require('../config/models');
      expect(M.TEXT_POLICIES.fastStructured.primary.model).toBe('gpt-6.1-sol');
      expect(M.TEXT_POLICIES.fastStructuredInteractive.primary).toEqual({ provider: M.PROVIDER.OPENAI, model: 'gpt-5.6-luna' });
      expect(M.TEXT_POLICIES.fastStructuredInteractive.fallback).toEqual(M.TEXT_POLICIES.fastStructured.fallback);

      jest.resetModules();
      process.env.MODEL_OPENAI_FAST_INTERACTIVE = 'gpt-interactive-canary';
      M = require('../config/models');
      expect(M.OPENAI_FAST_INTERACTIVE).toBe('gpt-interactive-canary');
      expect(M.TEXT_POLICIES.fastStructuredInteractive.primary.model).toBe('gpt-interactive-canary');
      expect(M.TEXT_POLICIES.fastStructured.primary.model).toBe('gpt-6.1-sol');
    } finally {
      restore();
    }
  });

  test('every generated-text policy crosses providers', () => {
    const M = require('../config/models');
    for (const policy of Object.values(M.TEXT_POLICIES)) {
      expect(policy.primary.provider).not.toBe(policy.fallback.provider);
      expect(policy.primary.model).toBeTruthy();
      expect(policy.fallback.model).toBeTruthy();
    }
    expect(M.TEXT_POLICIES.report.primary).toEqual({ provider: 'openai', model: M.OPENAI_REPORT_WRITER });
    expect(M.TEXT_POLICIES.report.fallback).toEqual({ provider: 'anthropic', model: M.FLAGSHIP });
  });

  test('photoCaptions and treeShrubAssessment run on dedicated GEMINI_REPORT_PHOTOS (Gemini 4 Neon) with GPT-6.2 Sol backup, off MODEL_GEMINI_VISION (owners 2026-12-16 & 2026-12-18)', () => {
    const saved = { report: process.env.MODEL_GEMINI_REPORT_PHOTOS, vision: process.env.MODEL_GEMINI_VISION, legacyPin: process.env.GEMINI_VISION_MODEL };
    jest.resetModules();
    delete process.env.MODEL_GEMINI_REPORT_PHOTOS;
    process.env.MODEL_GEMINI_VISION = 'gemini-4-hydrogen';
    process.env.GEMINI_VISION_MODEL = 'gemini-legacy-pin';
    try {
      let M = require('../config/models');
      expect(M.GEMINI_REPORT_PHOTOS).toBe('gemini-4-neon');
      expect(M.TEXT_POLICIES.photoCaptions.primary).toEqual({ provider: 'gemini', model: 'gemini-4-neon' });
      expect(M.TEXT_POLICIES.photoCaptions.fallback).toEqual({ provider: 'openai', model: M.OPENAI_LAWN_ASSESSMENT });
      expect(M.TEXT_POLICIES.treeShrubAssessment.primary).toEqual({ provider: 'gemini', model: 'gemini-4-neon' });
      expect(M.TEXT_POLICIES.treeShrubAssessment.fallback).toEqual({ provider: 'openai', model: M.OPENAI_LAWN_ASSESSMENT });
      // Other photo lanes still follow MODEL_GEMINI_VISION / GEMINI_VISION_MODEL.
      expect(M.GEMINI_VISION_BEST).toBe('gemini-4-hydrogen');
      expect(M.TEXT_POLICIES.estimateVision.primary.model).toBe('gemini-legacy-pin');
      expect(M.TEXT_POLICIES.visionAnalysis.primary).toEqual({ provider: 'anthropic', model: M.VISION });

      jest.resetModules();
      process.env.MODEL_GEMINI_REPORT_PHOTOS = 'gemini-report-canary';
      M = require('../config/models');
      expect(M.GEMINI_REPORT_PHOTOS).toBe('gemini-report-canary');
      expect(M.TEXT_POLICIES.photoCaptions.primary.model).toBe('gemini-report-canary');
      expect(M.TEXT_POLICIES.treeShrubAssessment.primary.model).toBe('gemini-report-canary');
      expect(M.GEMINI_VISION_BEST).toBe('gemini-4-hydrogen');
    } finally {
      if (saved.report === undefined) delete process.env.MODEL_GEMINI_REPORT_PHOTOS; else process.env.MODEL_GEMINI_REPORT_PHOTOS = saved.report;
      if (saved.vision === undefined) delete process.env.MODEL_GEMINI_VISION; else process.env.MODEL_GEMINI_VISION = saved.vision;
      if (saved.legacyPin === undefined) delete process.env.GEMINI_VISION_MODEL; else process.env.GEMINI_VISION_MODEL = saved.legacyPin;
      jest.resetModules();
    }
  });

  test('photoIdVision runs Gemini first and ChatGPT\'s best vision model second, no Claude (owner 2026-09-26)', () => {
    const M = require('../config/models');
    expect(M.TEXT_POLICIES.photoIdVision.primary).toEqual({ provider: 'gemini', model: M.GEMINI_VISION_BEST });
    expect(M.TEXT_POLICIES.photoIdVision.fallback).toEqual({ provider: 'openai', model: M.OPENAI_FRONTIER });
  });

  test('plantIdVision runs Gemini first and GPT-6 Sol second, no Claude (owner 2026-09-28) — the pest engine keeps photoIdVision unchanged', () => {
    const M = require('../config/models');
    expect(M.TEXT_POLICIES.plantIdVision.primary).toEqual({ provider: 'gemini', model: M.GEMINI_VISION_BEST });
    expect(M.TEXT_POLICIES.plantIdVision.fallback).toEqual({ provider: 'openai', model: M.OPENAI_PLANT_ID });
    expect(M.OPENAI_PLANT_ID).not.toBe(M.OPENAI_FRONTIER);
    // The pest engine's own ladder is untouched by the 2026-09-28 ruling.
    expect(M.TEXT_POLICIES.photoIdVision.fallback).toEqual({ provider: 'openai', model: M.OPENAI_FRONTIER });
  });

  test('lawnVisitAssessment runs Gemini first and GPT-6 Sol second on its own selector (owner 2026-09-29, was Astra)', () => {
    const M = require('../config/models');
    expect(M.TEXT_POLICIES.lawnVisitAssessment.primary).toEqual({ provider: 'gemini', model: M.GEMINI_LAWN_ASSESSMENT });
    expect(M.TEXT_POLICIES.lawnVisitAssessment.fallback).toEqual({ provider: 'openai', model: M.OPENAI_LAWN_ASSESSMENT });
    expect(M.OPENAI_LAWN_ASSESSMENT).toBe(process.env.MODEL_OPENAI_LAWN_ASSESSMENT || 'gpt-6.2-sol');
    // The pest identifier's Astra second look is untouched.
    expect(M.TEXT_POLICIES.photoIdVision.fallback).toEqual({ provider: 'openai', model: M.OPENAI_FRONTIER });
  });

  test('the lawn read and paired recheck run on their own Gemini selector, Flash by default, not the shared photo-lane model (owner 2026-10-24)', () => {
    const saved = { lawn: process.env.MODEL_GEMINI_LAWN_ASSESSMENT, vision: process.env.MODEL_GEMINI_VISION };
    jest.resetModules();
    delete process.env.MODEL_GEMINI_LAWN_ASSESSMENT;
    process.env.MODEL_GEMINI_VISION = 'gemini-4-argon';
    try {
      let M = require('../config/models');
      expect(M.GEMINI_LAWN_ASSESSMENT).toBe('gemini-3.8-flash');
      expect(M.TEXT_POLICIES.lawnVisitAssessment.primary).toEqual({ provider: 'gemini', model: 'gemini-3.8-flash' });
      expect(M.TEXT_POLICIES.lawnPairedRecheck.primary).toEqual({ provider: 'gemini', model: 'gemini-3.8-flash' });
      // The other photo lanes still follow MODEL_GEMINI_VISION.
      expect(M.GEMINI_VISION_BEST).toBe('gemini-4-argon');
      jest.resetModules();
      process.env.MODEL_GEMINI_LAWN_ASSESSMENT = 'gemini-lawn-canary';
      M = require('../config/models');
      expect(M.TEXT_POLICIES.lawnVisitAssessment.primary.model).toBe('gemini-lawn-canary');
      expect(M.TEXT_POLICIES.lawnPairedRecheck.primary.model).toBe('gemini-lawn-canary');
    } finally {
      if (saved.lawn === undefined) delete process.env.MODEL_GEMINI_LAWN_ASSESSMENT; else process.env.MODEL_GEMINI_LAWN_ASSESSMENT = saved.lawn;
      if (saved.vision === undefined) delete process.env.MODEL_GEMINI_VISION; else process.env.MODEL_GEMINI_VISION = saved.vision;
      jest.resetModules();
    }
  });

  test('MODEL_OPENAI_LAWN_ASSESSMENT overrides only the lawn backup leg', () => {
    const saved = process.env.MODEL_OPENAI_LAWN_ASSESSMENT;
    jest.resetModules();
    process.env.MODEL_OPENAI_LAWN_ASSESSMENT = 'gpt-lawn-canary';
    try {
      const M = require('../config/models');
      expect(M.TEXT_POLICIES.lawnVisitAssessment.fallback.model).toBe('gpt-lawn-canary');
      expect(M.TEXT_POLICIES.photoIdVision.fallback.model).toBe(M.OPENAI_FRONTIER);
      expect(M.TEXT_POLICIES.plantIdVision.fallback.model).toBe(M.OPENAI_PLANT_ID);
    } finally {
      if (saved === undefined) delete process.env.MODEL_OPENAI_LAWN_ASSESSMENT; else process.env.MODEL_OPENAI_LAWN_ASSESSMENT = saved;
      jest.resetModules();
    }
  });

  test('adsAdvisor policy is Fable 5.1 at effort high with the OpenAI report writer behind it (owner 2026-10-01); MODEL_ADS_ADVISOR moves only its Anthropic leg', () => {
    const M = require('../config/models');
    expect(M.TEXT_POLICIES.adsAdvisor.primary).toEqual({ provider: 'anthropic', model: M.ADS_ADVISOR, effort: 'high' });
    expect(M.TEXT_POLICIES.adsAdvisor.fallback).toEqual({ provider: 'openai', model: M.OPENAI_REPORT_WRITER });
    expect(M.ADS_ADVISOR).toBe(process.env.MODEL_ADS_ADVISOR || 'claude-fable-5-1');
    expect(M.MODEL_CATALOG[M.ADS_ADVISOR].requires).toBe('deep');
    const saved = process.env.MODEL_ADS_ADVISOR;
    jest.resetModules();
    process.env.MODEL_ADS_ADVISOR = 'claude-fable-canary';
    try {
      const N = require('../config/models');
      expect(N.TEXT_POLICIES.adsAdvisor.primary.model).toBe('claude-fable-canary');
      expect(N.TEXT_POLICIES.highStakes.primary.model).toBe(N.FLAGSHIP);
    } finally {
      if (saved === undefined) delete process.env.MODEL_ADS_ADVISOR; else process.env.MODEL_ADS_ADVISOR = saved;
      jest.resetModules();
    }
  });

  test('lawnAssessmentReferee is a single-leg Anthropic route on Claude Fable at effort high (owner 2026-09-29), outside TEXT_POLICIES', () => {
    const M = require('../config/models');
    expect(M.ROUTES.lawnAssessmentReferee).toEqual({ provider: 'anthropic', model: M.LAWN_ASSESSMENT_REFEREE, effort: 'high' });
    expect(M.LAWN_ASSESSMENT_REFEREE).toBe(process.env.MODEL_LAWN_ASSESSMENT_REFEREE || 'claude-fable-5-1');
    expect(M.MODEL_CATALOG[M.LAWN_ASSESSMENT_REFEREE].requires).toBe('deep');
  });

  test('MODEL_LAWN_ASSESSMENT_REFEREE overrides only the lawn referee route', () => {
    const saved = process.env.MODEL_LAWN_ASSESSMENT_REFEREE;
    jest.resetModules();
    process.env.MODEL_LAWN_ASSESSMENT_REFEREE = 'claude-fable-canary';
    try {
      const M = require('../config/models');
      expect(M.ROUTES.lawnAssessmentReferee.model).toBe('claude-fable-canary');
    } finally {
      if (saved === undefined) delete process.env.MODEL_LAWN_ASSESSMENT_REFEREE; else process.env.MODEL_LAWN_ASSESSMENT_REFEREE = saved;
      jest.resetModules();
    }
  });

  test('MODEL_OPENAI_PLANT_ID env override flows into the registry', () => {
    const savedOpenai = process.env.MODEL_OPENAI_PLANT_ID;
    jest.resetModules();
    process.env.MODEL_OPENAI_PLANT_ID = 'gpt-plant-canary';
    try {
      const M = require('../config/models');
      expect(M.OPENAI_PLANT_ID).toBe('gpt-plant-canary');
      expect(M.TEXT_POLICIES.plantIdVision.fallback.model).toBe('gpt-plant-canary');
    } finally {
      if (savedOpenai === undefined) delete process.env.MODEL_OPENAI_PLANT_ID; else process.env.MODEL_OPENAI_PLANT_ID = savedOpenai;
      jest.resetModules();
    }
  });

  test('photoCaptions ignores the shared GEMINI_VISION_MODEL pin and uses MODEL_GEMINI_REPORT_PHOTOS instead', () => {
    const prev = { pin: process.env.GEMINI_VISION_MODEL, report: process.env.MODEL_GEMINI_REPORT_PHOTOS };
    process.env.GEMINI_VISION_MODEL = 'gemini-pinned-rollback';
    delete process.env.MODEL_GEMINI_REPORT_PHOTOS;
    try {
      jest.isolateModules(() => {
        const M = require('../config/models');
        expect(M.TEXT_POLICIES.photoCaptions.primary).toEqual({ provider: 'gemini', model: 'gemini-4-neon' });
        expect(M.TEXT_POLICIES.estimateVision.primary).toEqual({ provider: 'gemini', model: 'gemini-pinned-rollback' });
      });
    } finally {
      if (prev.pin === undefined) delete process.env.GEMINI_VISION_MODEL; else process.env.GEMINI_VISION_MODEL = prev.pin;
      if (prev.report === undefined) delete process.env.MODEL_GEMINI_REPORT_PHOTOS; else process.env.MODEL_GEMINI_REPORT_PHOTOS = prev.report;
    }
  });

  test('Path 1 overflow policies default to OpenAI balanced/fast with Claude fallback and honor per-lane env overrides', () => {
    const M = require('../config/models');
    expect(M.MODEL_CATALOG['gpt-6.2-sol']).toEqual({ label: 'GPT-6.2 Sol', provider: 'openai', caps: ['text', 'vision'], status: 'current' });
    expect(M.TEXT_POLICIES.eventsIngest).toEqual({
      name: 'eventsIngest',
      primary: { provider: 'openai', model: M.OPENAI_EVENTS_INGEST },
      fallback: { provider: 'anthropic', model: M.WORKHORSE },
    });
    expect(M.TEXT_POLICIES.eventsEditorial).toEqual({
      name: 'eventsEditorial',
      primary: { provider: 'openai', model: M.OPENAI_EVENTS_EDITORIAL },
      fallback: { provider: 'anthropic', model: M.WORKHORSE },
    });
    expect(M.TEXT_POLICIES.csrCoach).toEqual({
      name: 'csrCoach',
      primary: { provider: 'openai', model: M.OPENAI_CSR_COACH },
      fallback: { provider: 'anthropic', model: M.FLAGSHIP },
    });
    expect(M.TEXT_POLICIES.smsVerifier).toEqual({
      name: 'smsVerifier',
      primary: { provider: 'openai', model: M.OPENAI_SMS_VERIFIER },
      fallback: { provider: 'anthropic', model: M.DEEP, effort: 'medium', deep: true },
    });
    expect(M.TEXT_POLICIES.intentComposer).toEqual({
      name: 'intentComposer',
      primary: { provider: 'openai', model: M.OPENAI_INTENT_COMPOSER },
      fallback: { provider: 'anthropic', model: M.DEEP, deep: true },
    });
    expect(M.TEXT_POLICIES.alertClear).toEqual({
      name: 'alertClear',
      primary: { provider: 'openai', model: M.OPENAI_ALERT_CLEAR },
      fallback: { provider: 'anthropic', model: M.ALERT_CLEAR },
    });
    expect(M.TEXT_POLICIES.leadSynopsis.primary).toEqual({ provider: 'openai', model: M.OPENAI_LEAD_SYNOPSIS });
    expect(M.TEXT_POLICIES.leadSynopsis.fallback.provider).toBe('anthropic');
    expect(M.TEXT_POLICIES.leadSynopsis.fallback.model).toBe(M.ROUTINE);

    const saved = {
      MODEL_OPENAI_BALANCED: process.env.MODEL_OPENAI_BALANCED,
      MODEL_EVENTS_INGEST: process.env.MODEL_EVENTS_INGEST,
      MODEL_SMS_VERIFIER: process.env.MODEL_SMS_VERIFIER,
      MODEL_OPENAI_ALERT_CLEAR: process.env.MODEL_OPENAI_ALERT_CLEAR,
      MODEL_LEAD_SYNOPSIS: process.env.MODEL_LEAD_SYNOPSIS,
    };
    try {
      process.env.MODEL_OPENAI_BALANCED = 'gpt-6.2-sol';
      process.env.MODEL_EVENTS_INGEST = 'gpt-events-pin';
      process.env.MODEL_SMS_VERIFIER = 'gpt-verifier-pin';
      process.env.MODEL_OPENAI_ALERT_CLEAR = 'gpt-alert-pin';
      process.env.MODEL_LEAD_SYNOPSIS = 'gpt-synopsis-pin';
      jest.isolateModules(() => {
        const N = require('../config/models');
        expect(N.OPENAI_EVENTS_INGEST).toBe('gpt-events-pin');
        expect(N.OPENAI_EVENTS_EDITORIAL).toBe('gpt-6.2-sol');
        expect(N.OPENAI_CSR_COACH).toBe('gpt-6.2-sol');
        expect(N.OPENAI_SMS_VERIFIER).toBe('gpt-verifier-pin');
        expect(N.OPENAI_INTENT_COMPOSER).toBe('gpt-6.2-sol');
        expect(N.OPENAI_ALERT_CLEAR).toBe('gpt-alert-pin');
        expect(N.OPENAI_LEAD_SYNOPSIS).toBe('gpt-synopsis-pin');
        // Setting MODEL_OPENAI_ALERT_CLEAR never mutates the Anthropic fallback selector.
        expect(N.ALERT_CLEAR).toBe(N.DEFAULTS.ALERT_CLEAR);
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});
