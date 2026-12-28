// search_knowledge_base also answers from the approved Pest ID entries.

let mockKbRows = [];
let mockKbDown = false;
// Every shipped entry is approved, so these tests hold one back as a draft would be.
const mockHeld = new Set();
jest.mock('../services/species-catalog-approval', () => {
  const actual = jest.requireActual('../services/species-catalog-approval');
  return { ...actual, isApproved: (entry) => !mockHeld.has(entry?.slug) && actual.isApproved(entry) };
});

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/knowledge-bridge', () => ({
  unifiedSearch: jest.fn(async () => {
    if (mockKbDown) throw new Error('down');
    return { claudeopedia: mockKbRows.map(({ id, title }) => ({ id, title, category: 'pests' })), wiki: [] };
  }),
}));
jest.mock('../models/db', () => jest.fn(() => ({
  whereIn: () => ({ select: async () => mockKbRows.map((r) => ({ visible_to_techs: true, active: true, status: 'active', ...r })) }),
})));

const catalog = require('../services/species-catalog');
const { searchApprovedSpecies } = require('../services/species-staff-search');
const { executeTechTool } = require('../services/intelligence-bar/tech-tools');

const TECH = { techId: 'tech-1', techName: null };
const ask = (query, context = TECH) => executeTechTool('search_knowledge_base', { query }, context);
const titles = (query) => searchApprovedSpecies(query).map((r) => r.title);

beforeEach(() => { mockKbRows = []; mockKbDown = false; });

describe('search_knowledge_base and the approved Pest ID entries', () => {
  test('a question that names a species gets its entry first, with the field check', async () => {
    mockKbRows = [{ id: 1, title: 'Mole cricket article', content: 'Older text.' }];
    const { results } = await ask('How do I check for mole crickets?');
    expect(results[0]).toMatchObject({ category: 'pest_id', title: expect.stringMatching(/^Mole Cricket/) });
    expect(results[0].snippet).toContain('What to check in the field (staff only): Check tunnels and loosened soil');
    expect(results[0].snippet).toContain('Field notes (staff only):');
    expect(results[1].title).toBe('Mole cricket article');
  });

  test('five knowledge base results all stay when a species is added', async () => {
    mockKbRows = [1, 2, 3, 4, 5].map((id) => ({ id, title: `Article ${id}`, content: 'Text.' }));
    const { results } = await ask('large patch');
    expect(results.map((r) => r.category)).toEqual(['pest_id', 'pests', 'pests', 'pests', 'pests', 'pests']);
  });

  test('the species answer survives a knowledge base outage', async () => {
    mockKbDown = true;
    const answer = await ask('large patch');
    expect(answer.results).toHaveLength(1);
    expect(answer.note).toMatch(/unavailable/);
  });

  test('a draft is never returned under any of its names', () => {
    const e = catalog.getEntry('laurel-wilt');
    const named = () => [e.common_name, e.scientific_name, ...e.aliases].flatMap(titles)
      .filter((title) => title.startsWith(`${e.common_name} (${e.scientific_name})`));
    expect(named()).not.toEqual([]);
    mockHeld.add(e.slug);
    try {
      expect(named()).toEqual([]);
    } finally {
      mockHeld.clear();
    }
  });

  test('across every name in the catalog, no name brings up a different species', () => {
    const title = (e) => (e.scientific_name ? `${e.common_name} (${e.scientific_name})` : e.common_name);
    const owners = new Map();
    for (const e of catalog.listEntries()) {
      for (const name of [e.common_name, e.common_name.split('(')[0].trim(), ...(e.aka || []), ...e.aliases]) {
        const key = name.toLowerCase();
        owners.set(key, (owners.get(key) || new Set()).add(title(e)));
      }
    }
    const wrong = [...owners].filter(([name, own]) => titles(name).some((t) => !own.has(t))).map(([name]) => name);
    // "Leaf spots" shows the shrub and the palm entry: both are leaf spots.
    expect(wrong).toEqual(['leaf spots']);
    const unfound = catalog.listEntries().filter(catalog.isApproved).filter((e) => !titles(e.common_name).includes(title(e)));
    expect(unfound.map((e) => e.slug)).toEqual([]);
  });

  test('names match whole words, singular or plural, most specific first, two at most', () => {
    expect(titles('aphids on my hibiscus').some((t) => t.startsWith('Aphid'))).toBe(true);
    expect(titles('pink hibiscus mealybug')[0]).toMatch(/^Pink Hibiscus Mealybug/);
    expect(titles('ficus whitefly on my hedge')[0]).toMatch(/^Ficus Whitefly/);
    // The words of a name must stand together.
    expect(titles('How do I treat bugs in my flower bed?')).toEqual([]);
    expect(titles('how do I treat chinch bugs in St. Augustine?')[0]).toMatch(/Chinch Bug/);
    expect(titles('antenna and walkingstick').filter((t) => /\bant\b|tick\b/i.test(t.split('(')[0]) && !/walking/i.test(t))).toEqual([]);
    expect(titles('ants, roaches, ticks, fleas, wasps and spiders').length).toBeLessThanOrEqual(2);
    expect(titles('what is my schedule today')).toEqual([]);
    // A host named in a common name's parentheses is not a name on its own.
    expect(titles('mealybugs on a palm')).toEqual([expect.stringMatching(/^Mealybug/)]);
    expect(titles('brown grass in the lawn')).toEqual([]);
    // Lawn and palm share this name: the plant in the question decides, and with none both show.
    expect(titles('palm magnesium deficiency and aphids')).toEqual([
      expect.stringMatching(/^Magnesium Deficiency \(palm\)/), expect.stringMatching(/^Aphid/),
    ]);
    expect(titles('iron deficiency in the lawn')).toEqual([expect.stringMatching(/^Iron Deficiency \(lawn\)/)]);
    expect(titles('magnesium deficiency')).toHaveLength(2);
    // A group's name picks no single species; a nickname of one thing still does.
    expect(titles('How do I treat whitefly?')).toEqual([]);
    expect(titles('scale insects')).toEqual([]);
    expect(titles('fall armyworms')[0]).toMatch(/^Fall Armyworm/);
    expect(titles('sod webworms')[0]).toMatch(/Sod Webworm/);
    expect(titles('german roaches')[0]).toMatch(/^German Cockroach/);
    expect(titles('mealybugs')[0]).toMatch(/^Mealybug/);
    // The catalog's own exclusions hold here too.
    expect(titles('bagworm')[0]).toMatch(/^Bagworm/);
    expect(titles('plaster bagworms in the closet')).toEqual([]);
    expect(titles('')).toEqual([]);
  });

  test('no price reaches a technician in a species answer', async () => {
    for (const e of catalog.listEntries().filter(catalog.isApproved)) {
      const [hit] = searchApprovedSpecies(e.common_name);
      expect(`${hit?.title} ${hit?.snippet}`).not.toMatch(/\$\s?\d/);
    }
  });
});
