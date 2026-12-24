/**
 * Dictation word bank and usage-ranked word list tests (PR A).
 * Synthetic names only: never uses real customer names or live DB reads.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../services/logger', () => mockLogger);

const mockCatalog = jest.fn();
jest.mock('../services/pest-recap', () => ({
  resolveEligibility: jest.fn(),
  loadRecapCatalogProducts: (...a) => mockCatalog(...a),
  loadCommonProducts: jest.fn(),
  sheetRecordFor: jest.fn(),
}));

const { isCommonEnglishWord } = require('../config/common-english-words');
const {
  ALLOWED_CONNECTOR_SOURCES,
  ALLOWED_TEMPLATE_DOC_TYPES,
  BANK_TTL_MS,
  classifyVisitDomain,
  shortSpokenProductNames,
  pickContextTerms,
  buildDictationWordBank,
  refreshDictationWordBank,
  getDictationWordBankSnapshot,
  resetWordBankCache,
} = require('../services/dictation-word-bank');
const {
  buildDictationHints,
  resetNameCache,
  PROMPT_MAX_CHARS,
  KEYWORD_MAX,
} = require('../services/dictation-word-list');

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const SERVICE_ID = '22222222-2222-4222-8222-222222222222';

function makeWordBankKnex({
  services = [{ id: 's1', name: 'Synthetic Pest Plan', short_name: 'SynthPest', category: 'pest_control' }],
  templates = [{ name: 'Synthetic Prep', category: 'pest', document_type: 'prep_form', title: 'Prep', body: 'Xylophos treatment Xylophos label' }],
  productUsageRows = [],
  serviceUsageRows = [],
  onScreenProducts = [],
  scheduledVisit = null,
  customerRow = { first_name: 'Testa', last_name: 'Examplesmith' },
  calls = [],
} = {}) {
  return (table) => {
    const state = { table, where: [], whereIn: [], whereRaw: [], whereNot: [] };
    calls.push(state);
    const chain = {
      join() { return chain; },
      where(cond, ...rest) { state.where.push(rest.length ? [cond, ...rest] : cond); return chain; },
      whereIn(col, vals) { state.whereIn.push([col, vals]); return chain; },
      whereNot(col, val) { state.whereNot.push([col, val]); return chain; },
      whereNull() { return chain; },
      whereBetween() { return chain; },
      whereRaw(sql) { state.whereRaw.push(sql); return chain; },
      groupBy() { return chain; },
      orderBy() { return chain; },
      limit() { return chain; },
      count() { return Promise.resolve(table === 'product_inventory_movements as pim' ? productUsageRows : serviceUsageRows); },
      first() {
        if (table === 'scheduled_services') return Promise.resolve(scheduledVisit);
        if (table === 'customers') return Promise.resolve(customerRow);
        return Promise.resolve(null);
      },
      select() {
        if (table === 'services') return Promise.resolve(services);
        if (table === 'document_templates as dt') return Promise.resolve(templates);
        if (table === 'product_inventory_movements as pim') {
          if (state.where.some((w) => Array.isArray(w) && (w[0] === 'pim.scheduled_service_id' || w[0] === 'pim.customer_id'))) {
            return Promise.resolve(onScreenProducts);
          }
          return chain;
        }
        if (table === 'scheduled_services as ss') return chain;
        if (table === 'technicians') return Promise.resolve([{ name: 'Alex Samplestaff' }]);
        if (table === 'product_aliases') return Promise.resolve([]);
        return Promise.resolve([]);
      },
    };
    return chain;
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  resetWordBankCache();
  resetNameCache();
  mockCatalog.mockResolvedValue([
    { id: 1, name: 'Examplex Concentrate 78 oz', display_name: 'Examplex', category: 'insecticide', active_ingredient: 'Synthrin 12.5%' },
  ]);
});

describe('common-english-words bundled filter', () => {
  test('filters everyday English, inflections, and URL junk while preserving Waves terms', () => {
    for (const plain of ['feet', 'boxes', 'larger', 'held', 'applied', 'treating', 'customers', 'https', 'wikipedia', 'edis']) {
      expect(isCommonEnglishWord(plain)).toBe(true);
    }
    for (const domain of ['bifenthrin', 'azoxystrobin', 'prodiamine', 'dollarweed', 'kyllinga', 'nutsedge', 'floratam', 'lanai', 'sedgehammer']) {
      expect(isCommonEnglishWord(domain)).toBe(false);
    }
  });
});

describe('dictation-word-bank strict source allow-list and extraction', () => {
  test('never loads or ingests disallowed sources (pricing, cogs, resolution, call_research)', async () => {
    const calledSources = [];
    const fakeConnectors = [
      { source: 'product_label', load: async () => [{ sourceId: 'l1', title: 'Label', content: 'Zylomethrin spray Zylomethrin rate https://edis.ifas.ufl.edu doesn\'t 1234' }] },
      { source: 'kb', load: async () => [{ sourceId: 'k1', title: 'KB', content: 'Zylomethrin and Floratam and Floratam' }] },
      { source: 'pricing', load: async () => [{ sourceId: 'p1', title: 'Price', content: 'Secretpriceword Secretpriceword' }] },
      { source: 'cogs', load: async () => [{ sourceId: 'c1', title: 'COGS', content: 'Secretcogsword Secretcogsword' }] },
      { source: 'resolution', load: async () => [{ sourceId: 'r1', title: 'Res', content: 'Secretresword Secretresword' }] },
      { source: 'call_research', load: async () => [{ sourceId: 'cr1', title: 'Call', content: 'Secretcallword Secretcallword' }] },
    ];
    const knowledgeConnectors = {
      CONNECTORS: fakeConnectors,
      loadCorpus: async (connector) => {
        calledSources.push(connector.source);
        return connector.load();
      },
    };
    const calls = [];
    const knex = makeWordBankKnex({ calls });
    const bank = await buildDictationWordBank(knex, { knowledgeConnectors });

    expect(calledSources).toEqual(['product_label', 'kb']);
    expect(ALLOWED_CONNECTOR_SOURCES).not.toContain('pricing');
    expect(ALLOWED_CONNECTOR_SOURCES).not.toContain('cogs');
    expect(ALLOWED_CONNECTOR_SOURCES).not.toContain('resolution');
    expect(ALLOWED_CONNECTOR_SOURCES).not.toContain('call_research');

    const keys = new Set(bank.terms.map((t) => t.key));
    expect(keys.has('zylomethrin')).toBe(true);
    expect(keys.has('xylophos')).toBe(true);
    expect(keys.has('synthrin')).toBe(true);
    expect(keys.has('secretpriceword')).toBe(false);
    expect(keys.has('secretcogsword')).toBe(false);
    expect(keys.has('secretresword')).toBe(false);
    expect(keys.has('secretcallword')).toBe(false);
    expect(keys.has('edis')).toBe(false);
    expect(keys.has("doesn't")).toBe(false);

    // Document templates query uses explicit allow-list and excludes HR audience.
    const dtCall = calls.find((c) => c.table === 'document_templates as dt');
    expect(dtCall.whereIn).toContainEqual(['dt.document_type', ALLOWED_TEMPLATE_DOC_TYPES]);
    expect(dtCall.whereRaw.join(' ')).toContain("<> 'hr'");

    // Zylomethrin appeared across 2 sources (product_label + kb) and 3 times.
    const zylo = bank.terms.find((t) => t.key === 'zylomethrin');
    expect(zylo.sourceCount).toBe(2);
    expect(zylo.useCount).toBe(3);

    // Brand conflicts never enter the bank.
    expect([...keys].some((k) => /waves pest control and lawn care|waves lawn care/i.test(k))).toBe(false);
  });

  test('daily cache keeps last good bank on failed refresh and logs one warning without words', async () => {
    const knowledgeConnectors = {
      CONNECTORS: [{ source: 'kb', load: async () => [{ sourceId: 'k1', title: 'KB', content: 'Quinocarb Quinocarb' }] }],
      loadCorpus: async (c) => c.load(),
    };
    const t0 = new Date('2026-12-21T12:00:00Z');
    const first = await refreshDictationWordBank(makeWordBankKnex(), { now: t0, knowledgeConnectors });
    expect(first.terms.some((t) => t.key === 'quinocarb')).toBe(true);

    // Cached snapshot is returned immediately without rebuilding inside 24h.
    const snap = getDictationWordBankSnapshot(makeWordBankKnex(), {
      now: new Date(t0.getTime() + BANK_TTL_MS - 1000),
      triggerRefresh: false,
    });
    expect(snap).toBe(first);

    // Next refresh fails across every dynamic source -> keeps `first` and logs a single warning line.
    mockCatalog.mockRejectedValue(new Error('db down'));
    const brokenKnex = () => { throw new Error('db down'); };
    const failedConnectors = {
      CONNECTORS: [{ source: 'kb', load: async () => null }],
      loadCorpus: async () => null,
    };
    const afterFail = await refreshDictationWordBank(brokenKnex, {
      now: new Date(t0.getTime() + BANK_TTL_MS + 1000),
      knowledgeConnectors: failedConnectors,
    });
    expect(afterFail).toBe(first);
    const warnLines = mockLogger.warn.mock.calls.map((c) => String(c[0]));
    expect(warnLines.some((l) => l.includes('[dictation-word-bank] refresh failed'))).toBe(true);
    expect(warnLines.join(' ')).not.toContain('Quinocarb');
  });

  test('the 2,000-word cap never drops one of the owner\'s own words, and still holds', async () => {
    const ownerWords = Object.values(require('../config/dictation-curated-terms.json').domains).flat();
    // 2,500 rare words, each said by two sources, so every one of them outranks a word only the owner listed.
    const letters = (n) => [0, 1, 2].map((i) => String.fromCharCode(97 + (Math.floor(n / 26 ** i) % 26))).join('');
    const corpus = Array.from({ length: 2500 }, (_, n) => `Zyx${letters(n)}qov`).join(' ');
    const knowledgeConnectors = {
      CONNECTORS: ['kb', 'product_label'].map((source) => ({ source, load: async () => [{ sourceId: source, title: 'T', content: corpus }] })),
      loadCorpus: async (c) => c.load(),
    };
    const bank = await buildDictationWordBank(makeWordBankKnex(), { knowledgeConnectors });
    const keys = new Set(bank.terms.map((t) => t.key));
    expect(ownerWords.filter((word) => !keys.has(word.toLowerCase()))).toEqual([]);
    expect(bank.terms).toHaveLength(2000);
    // The other words still fill the rest of the room, best first.
    expect(bank.terms.filter((t) => t.key.startsWith('zyx')).length).toBeGreaterThan(1000);
    expect(keys.has('examplex')).toBe(true);
  });

  test('shortSpokenProductNames puts display name and short alias ahead of full packaging title', () => {
    const names = shortSpokenProductNames(
      { name: 'Zetafix SC Termiticide/Insecticide 78 oz', display_name: 'Zetafix SC' },
      ['Zetafix', 'Longer Zetafix Concentrate Alias Name Here'],
    );
    expect(names[0]).toBe('Zetafix SC');
    expect(names[1]).toBe('Zetafix');
    expect(names[names.length - 1]).toBe('Zetafix SC Termiticide/Insecticide 78 oz');
  });
});

describe('usage-ranked and context-aware buildDictationHints', () => {
  test('ranks most-used products ahead of alphabetical zero-use products and keeps caps unchanged', async () => {
    const catalog = [
      ...Array.from({ length: 25 }, (_, i) => ({
        id: 100 + i,
        name: `Alpha Spray Dye Formula ${i} 32 oz`,
        display_name: `Alpha Dye ${i}`,
        category: 'surfactant',
      })),
      { id: 901, name: 'Zetafix SC Termiticide 78 oz', display_name: 'Zetafix SC', category: 'insecticide' },
      { id: 902, name: 'Ypsilon WSG Granule 20 oz', display_name: 'Ypsilon WSG', category: 'insecticide' },
    ];
    mockCatalog.mockResolvedValue(catalog);

    const wordBank = {
      builtAt: Date.now(),
      size: 420,
      terms: [
        { term: 'Floratam', key: 'floratam', sourceCount: 3, useCount: 15, priority: 3, domains: ['lawn'] },
        { term: 'Smokybrown cockroach', key: 'smokybrown cockroach', sourceCount: 2, useCount: 10, priority: 2, domains: ['pest'] },
        { term: 'Bradenton', key: 'bradenton', sourceCount: 3, useCount: 20, priority: 3, domains: ['sms'] },
      ],
      productUsage: new Map([['901', 371], ['902', 145]]),
      serviceUsage: {
        byId: new Map([['svc-top', 240]]),
        byLabel: new Map([['quarterly pest control', 240]]),
      },
    };

    const knex = makeWordBankKnex({
      services: [
        { id: 'svc-a', name: 'Annual Alpha Inspection', short_name: 'Alpha' },
        { id: 'svc-top', name: 'Quarterly Pest Control', short_name: 'QPC' },
      ],
      scheduledVisit: { customer_id: CUSTOMER_ID, service_type: 'Lawn Fertilization Visit' },
      onScreenProducts: [{ id: 903, name: 'Omegacarb Lawn Granule 50 lb', display_name: 'Omegacarb', category: 'herbicide' }],
    });

    const { prompt, keywords, meta } = await buildDictationHints(
      { serviceId: SERVICE_ID, channel: 'tech_note', scope: {}, wordBank },
      knex,
    );

    expect(prompt.length).toBeLessThanOrEqual(PROMPT_MAX_CHARS);
    expect(keywords.length).toBeLessThanOrEqual(KEYWORD_MAX);
    expect(meta.bankSize).toBe(420);
    expect(meta.productsSent).toBeGreaterThan(0);

    // On-screen visit product comes first, followed by highest-usage products (beating alphabetical Alpha Dye 0).
    const prodSection = prompt.match(/Products that may be said: ([^.]*)\./)[1];
    expect(prodSection.indexOf('Omegacarb')).toBeGreaterThanOrEqual(0);
    expect(prodSection.indexOf('Zetafix SC')).toBeGreaterThan(prodSection.indexOf('Omegacarb'));
    expect(prodSection.indexOf('Ypsilon WSG')).toBeGreaterThan(prodSection.indexOf('Zetafix SC'));

    // Most-used service beats alphabetical service.
    const svcSection = prompt.match(/Services that may be said: ([^.]*)\./)[1];
    expect(svcSection.indexOf('Quarterly Pest Control')).toBeLessThan(svcSection.indexOf('Annual Alpha Inspection'));

    // Lawn visit puts lawn bank terms ahead of pest terms.
    const termsSection = prompt.match(/Other words that may be said: ([^.]*)\./)[1];
    expect(classifyVisitDomain('Lawn Fertilization Visit')).toBe('lawn');
    expect(termsSection.indexOf('Floratam')).toBeLessThan(termsSection.indexOf('Smokybrown cockroach'));

    // SMS channel prioritizes sms/town terms ahead of lawn/pest terms.
    const smsPicked = pickContextTerms(wordBank, { channel: 'sms' });
    expect(smsPicked[0]).toBe('Bradenton');

    // Underscore category keys normalize cleanly before domain classification.
    expect(classifyVisitDomain('lawn_care')).toBe('lawn');
    expect(classifyVisitDomain('tree_shrub')).toBe('tree_shrub');
  });

  test('preserves last good bank when DB sources fail even if file-backed connectors succeed, deduplicates service labels, and surfaces bank terms in default general mode', async () => {
    const t0 = new Date('2026-12-21T12:00:00Z');
    const goodConnectors = {
      CONNECTORS: [{ source: 'protocol', load: async () => [{ sourceId: 'p1', title: 'Proto', content: 'Quinocarb Quinocarb' }] }],
      loadCorpus: async (c) => c.load(),
    };
    const first = await refreshDictationWordBank(makeWordBankKnex(), { now: t0, knowledgeConnectors: goodConnectors });
    expect(first.degraded).toBe(false);

    // DB fails while file-backed protocol connector still succeeds -> preserves `first` instead of overwriting.
    mockCatalog.mockRejectedValueOnce(new Error('db down'));
    const brokenDb = () => { throw new Error('db down'); };
    const afterDbOutage = await refreshDictationWordBank(brokenDb, {
      now: new Date(t0.getTime() + BANK_TTL_MS + 1000),
      knowledgeConnectors: goodConnectors,
    });
    expect(afterDbOutage).toBe(first);

    // Identical service name & short_name must NOT double-count usage.
    const bankWithRare = {
      builtAt: Date.now(),
      size: 10,
      terms: [{ term: 'Zylomethrin', key: 'zylomethrin', sourceCount: 3, useCount: 12, priority: 3, domains: ['general'] }],
      productUsage: new Map(),
      serviceUsage: {
        byId: new Map(),
        byLabel: new Map([['web sweep', 20], ['quarterly pest control', 30]]),
      },
    };
    const knex = makeWordBankKnex({
      services: [
        { id: 's-web', name: 'Web Sweep', short_name: 'Web Sweep' },
        { id: 's-qpc', name: 'Quarterly Pest Control', short_name: 'QPC' },
      ],
    });
    const { prompt } = await buildDictationHints({ scope: {}, wordBank: bankWithRare }, knex);
    const svcSection = prompt.match(/Services that may be said: ([^.]*)\./)[1];
    expect(svcSection.indexOf('Quarterly Pest Control')).toBeLessThan(svcSection.indexOf('Web Sweep'));
    // Default general mode reserves room for top bank terms inside the 450-char terms cap.
    expect(prompt).toContain('Zylomethrin');
  });
});
