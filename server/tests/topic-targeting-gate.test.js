/**
 * Topic-targeting gate — owner rulings 2026-08-27 after astro #476 (Tampa),
 * #490 (second Taexx post), #491 ("… in Florida") each targeted the wrong
 * thing. Pinned behaviors: geo scope precedence, statewide-only = too broad,
 * entity ownership is corpus-adaptive + category-scoped + refresh-exempt,
 * and a missing corpus throws (fail closed) rather than passing.
 */
const gate = require('../services/content/topic-targeting-gate');

const post = (slug, title, extra = '', headings = [], prose = 'Intro prose that mentions Tampa and Florida everywhere but is NOT a targeting field.') => ({
  path: `src/content/blog${slug.replace(/\/$/, '')}.mdx`,
  url: slug,
  body: `---\ntitle: ${JSON.stringify(title)}\nslug: ${slug}\nmeta_description: ${JSON.stringify(extra)}\nprimary_keyword: ${JSON.stringify(title.toLowerCase())}\nsecondary_keywords:\n  - ${JSON.stringify(`${title.toLowerCase()} cost`)}\ncategory: ${slug.split('/')[1]}\n---\n\n${prose}\n\n${headings.map((h) => `## ${h}`).join('\n\n')}\n`,
});

// A miniature of the live corpus: the in-wall post names Taexx in meta +
// several headings (owner); a roach guide names bug bombs twice (not an
// owner); a mosquito post is built around In2Care (owner, other category).
const CORPUS = [
  post('/pest-control/in-wall-pest-control/', "So…You're Pumping Pesticides Into Your Walls on Purpose?",
    'What Taexx in-wall pest control actually pumps into your walls.',
    ['What Is Taexx Pest Control?', 'So What Is the Taexx System Actually Doing?', 'Already Have Taexx? No Judgment.'],
    'Builders install Taexx during framing. The Taexx tubes run inside the walls, and most owners never see Taexx work.'),
  post('/pest-control/get-rid-of-cockroaches/', 'How to Get Rid of Cockroaches', 'Roach control that works.',
    ['Do bug bombs work?', 'Why bug bombs make roaches spread']),
  post('/mosquito/professional-mosquito-treatment/', 'Professional Mosquito Treatment', 'In2Care station programs explained.',
    ['What In2Care does', 'How long In2Care lasts', 'In2Care and pollinators'],
    'Each In2Care station holds a larvicide. Mosquitoes visit the In2Care trap and carry it onward.'),
  // "drywood" is generic vocabulary: four termite posts are built around it.
  post('/termite/drywood-termites-sarasota/', 'Drywood Termites in Sarasota', 'Drywood termite signs.', ['Drywood frass', 'Drywood swarmers', 'Drywood treatment']),
  post('/termite/drywood-termites-venice/', 'Drywood Termites in Venice', 'Drywood termite signs.', ['Drywood frass', 'Drywood swarmers', 'Drywood treatment']),
  post('/termite/drywood-termites-bradenton/', 'Drywood Termites in Bradenton', 'Drywood termite signs.', ['Drywood frass', 'Drywood swarmers', 'Drywood treatment']),
  post('/termite/drywood-termites-parrish/', 'Drywood Termites in Parrish', 'Drywood termite signs.', ['Drywood frass', 'Drywood swarmers', 'Drywood treatment']),
  post('/termite/subterranean-termites-venice/', 'Subterranean Termites in Venice', 'Subterranean termite signs.', ['Mud tubes', 'Swarmers']),
  post('/lawn-care/fertilizer-blackout-manatee-county/', 'Manatee County Fertilizer Blackout', 'Blackout dates.', ['Blackout dates', 'Blackout rules', 'After the blackout']),
];

const blog = (over) => ({ actionType: 'new_supporting_blog', pageType: 'supporting-blog', ...over });

describe('classifyGeoScope', () => {
  test('out-of-footprint metro wins over everything ("Tampa" next to "Florida" and a served city)', () => {
    const g = gate.classifyGeoScope('WDO Inspection Near Tampa: What Florida Buyers in Sarasota Should Know');
    expect(g.scope).toBe('out_of_area');
    expect(g.out_of_area.map((c) => c.toLowerCase())).toContain('tampa');
  });
  test('served city → footprint; region phrase → regional; bare Florida → statewide; nothing → none', () => {
    expect(gate.classifyGeoScope('pest control new home lakewood ranch').scope).toBe('footprint');
    expect(gate.classifyGeoScope('Why national lawn programs fail in SWFL').scope).toBe('regional');
    expect(gate.classifyGeoScope('Manatee County fertilizer blackout').scope).toBe('regional');
    expect(gate.classifyGeoScope('new construction pest control florida').scope).toBe('statewide');
    expect(gate.classifyGeoScope('termite inspection fl').scope).toBe('statewide');
    expect(gate.classifyGeoScope('house came with taexx').scope).toBe('none');
  });
  test('"Florida" WITH a served-city anchor is footprint, not statewide', () => {
    expect(gate.classifyGeoScope('Sarasota, Florida termite season').scope).toBe('footprint');
  });
  test('word boundaries: "St. Augustine" grass and "Tampa" inside another word never match', () => {
    expect(gate.classifyGeoScope('your St. Augustine lawn in Parrish').scope).toBe('footprint');
    expect(gate.classifyGeoScope('tampanade recipes').scope).toBe('none');
  });
  test('"St. Petersburg" matches with or without the period', () => {
    expect(gate.classifyGeoScope('pest control st petersburg').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('pest control St. Petersburg').scope).toBe('out_of_area');
  });
});

describe('geoBlockReason (shared by miner + idea lane)', () => {
  test('blocks out-of-area and statewide-only; passes footprint / regional / no-geo', () => {
    expect(gate.geoBlockReason('wdo inspection tampa')).toBe(gate.CODES.GEO_OUT_OF_AREA);
    expect(gate.geoBlockReason('new construction pest control florida')).toBe(gate.CODES.GEO_STATEWIDE);
    expect(gate.geoBlockReason('ghost ants sarasota kitchen')).toBeNull();
    expect(gate.geoBlockReason('mosquito season southwest florida')).toBeNull();
    expect(gate.geoBlockReason('do bug bombs work')).toBeNull();
  });
  test('allowStatewide (the miner): statewide DEMAND passes, out-of-area still blocks', () => {
    expect(gate.geoBlockReason('kinds of ants in florida', { allowStatewide: true })).toBeNull();
    expect(gate.geoBlockReason('wdo inspection tampa', { allowStatewide: true })).toBe(gate.CODES.GEO_OUT_OF_AREA);
  });
});

describe('evaluateDraftFraming (post-draft, the writer\'s own title/slug/keyword)', () => {
  test('#491 shape: a statewide-only title is a P0 even when the demand query was allowed', () => {
    const r = gate.evaluateDraftFraming({ frontmatter: { title: 'New-Construction Pest Control in Florida: Your First-Year Plan', slug: '/pest-control/new-construction-pest-control-first-year-plan/', primary_keyword: 'new construction pest control florida' } });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.code)).toEqual([gate.CODES.GEO_STATEWIDE]);
  });
  test('the localized rewrite passes', () => {
    const r = gate.evaluateDraftFraming({ frontmatter: { title: 'New-Construction Pest Control in Lakewood Ranch: Your First-Year Plan', slug: '/pest-control/new-construction-pest-control-first-year-plan/', primary_keyword: 'new construction pest control florida' } });
    expect(r.ok).toBe(true);
    expect(r.geo.scope).toBe('footprint');
  });
  test('out-of-area framing is a P0; no-geo framing passes; metadata-shape drafts use top-level title/url', () => {
    expect(gate.evaluateDraftFraming({ frontmatter: { title: 'WDO Inspection Near Tampa', slug: '/termite/wdo-inspection-tampa/' } }).ok).toBe(false);
    expect(gate.evaluateDraftFraming({ frontmatter: { title: 'Do Bug Bombs Actually Work?', slug: '/pest-control/do-bug-bombs-work/' } }).ok).toBe(true);
    expect(gate.evaluateDraftFraming({ title: 'Termite Season in Florida', url: 'https://www.wavespestcontrol.com/termite/termite-season-florida/' }).ok).toBe(false);
    expect(gate.evaluateDraftFraming({}).ok).toBe(true);
  });
});

describe('evaluate — applicability', () => {
  test('refreshes and non-blog actions are exempt (refreshing the entity owner is the sanctioned move)', () => {
    const r = gate.evaluate({ actionType: 'refresh_existing_page', query: 'taexx system review', slug: '/pest-control/in-wall-pest-control/' }, { corpus: CORPUS });
    expect(r).toMatchObject({ ok: true, applicable: false, skipped: 'not_a_new_blog' });
    expect(gate.isApplicable({ actionType: 'create_or_refresh_city_service_page' })).toBe(false);
    expect(gate.isApplicable({ actionType: 'new_supporting_blog' })).toBe(true);
    expect(gate.isApplicable({ pageType: 'supporting-blog' })).toBe(true);
  });
});

describe('evaluate — geo (the #476 / #491 shapes)', () => {
  test('#476: a post built around Tampa is blocked before the corpus is even consulted', () => {
    const r = gate.evaluate(blog({ query: 'wdo inspection tampa', title: 'WDO Inspection Near Tampa: What Florida Buyers Should Know', slug: '/termite/wdo-inspection-tampa/' }), { requireCorpus: true });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.code)).toEqual([gate.CODES.GEO_OUT_OF_AREA]);
    expect(r.findings[0].severity).toBe('P0');
  });
  test('#491: a PINNED statewide-only title is too broad pre-draft (the query alone never decides framing)', () => {
    const r = gate.evaluate(blog({ query: 'new construction pest control florida', title: 'New-Construction Pest Control in Florida: Your First-Year Plan', slug: '/pest-control/new-construction-pest-control-first-year-plan/' }), { corpus: CORPUS });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.code)).toEqual([gate.CODES.GEO_STATEWIDE]);
  });
  test('a bare statewide QUERY (no pinned framing) passes pre-draft — the writer localizes and evaluateDraftFraming judges the result', () => {
    const r = gate.evaluate(blog({ query: 'kinds of ants in florida', service: 'pest' }), { corpus: CORPUS });
    expect(r.ok).toBe(true);
    expect(r.geo.scope).toBe('statewide');
  });
  test('a bare out-of-area QUERY is still blocked pre-draft (demand Waves cannot serve)', () => {
    const r = gate.evaluate(blog({ query: 'wdo inspection tampa', service: 'termite' }), { requireCorpus: true });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.code)).toEqual([gate.CODES.GEO_OUT_OF_AREA]);
  });
  test('the same brief re-anchored to a served city passes', () => {
    const r = gate.evaluate(blog({ query: 'new construction pest control lakewood ranch', title: 'New-Construction First-Year Pest & Termite Plan for SWFL Builds', slug: '/pest-control/new-construction-pest-control-first-year-plan/' }), { corpus: CORPUS });
    expect(r.ok).toBe(true);
    expect(r.geo.scope).toBe('footprint');
  });
  test('a served-city query + "Florida" in the pinned title is footprint, not statewide', () => {
    const r = gate.evaluate(blog({ query: 'termite season sarasota', title: 'Termite Season in Sarasota, Florida', slug: '/termite/termite-season-sarasota/' }), { corpus: CORPUS });
    expect(r.ok).toBe(true);
    expect(r.geo.scope).toBe('footprint');
  });
});

describe('evaluate — entity ownership (the #490 shape)', () => {
  test('#490: a second Taexx post is blocked because the in-wall post owns the entity', () => {
    const r = gate.evaluate(blog({ query: 'house came with taexx', title: 'Your New Parrish Home Came With Taexx: What It Misses', slug: '/pest-control/taexx-system-new-home-parrish/' }), { corpus: CORPUS });
    expect(r.ok).toBe(false);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ severity: 'P0', code: gate.CODES.CANNIBALIZES_EXISTING, entities: ['taexx'], owners: ['/pest-control/in-wall-pest-control/'] });
    expect(r.entity_owners[0].title).toMatch(/Pumping Pesticides/);
  });
  test('entities come from the PRIMARY keyword, not title framing words', () => {
    const r = gate.evaluate(blog({ query: 'termite sensor subscription', title: 'Sensor Subscriptions vs. Actual Inspections: What Smart Protection Really Means', slug: '/termite/sensor-subscriptions/' }), { corpus: CORPUS });
    expect(r.ok).toBe(true);
  });
  test('generic vocabulary with high document frequency never trips it', () => {
    const r = gate.evaluate(blog({ query: 'drywood termite frass', title: 'Drywood Termite Frass: What the Piles Mean', slug: '/termite/drywood-termite-frass/' }), { corpus: CORPUS });
    expect(r.ok).toBe(true);
  });
  test('an owner must be BUILT AROUND the entity — two passing heading mentions are not ownership', () => {
    const r = gate.evaluate(blog({ query: 'do bug bombs work for roaches', title: 'Do Bug Bombs Actually Work?', slug: '/pest-control/do-bug-bombs-work/' }), { corpus: CORPUS });
    expect(r.ok).toBe(true);
  });
  test('ownership is scoped to the category (a termite In2Care post does not collide with the mosquito owner)', () => {
    const termite = gate.evaluate(blog({ query: 'in2care pre-treatment', title: 'How Long a Builder In2Care Pre-Treat Lasts', slug: '/termite/in2care-pretreat/' }), { corpus: CORPUS });
    expect(termite.ok).toBe(true);
    const mosquito = gate.evaluate(blog({ query: 'in2care mosquito stations', title: 'In2Care Mosquito Stations', slug: '/mosquito/in2care-mosquito-stations/' }), { corpus: CORPUS });
    expect(mosquito.ok).toBe(false);
    expect(mosquito.findings[0].owners).toEqual(['/mosquito/professional-mosquito-treatment/']);
  });
  test('category can come from the engine service key when no slug is pinned; unknown category compares against all', () => {
    const viaService = gate.evaluate(blog({ query: 'in2care pre-treatment', service: 'termite' }), { corpus: CORPUS });
    expect(viaService.ok).toBe(true);
    const unknown = gate.evaluate(blog({ query: 'in2care pre-treatment' }), { corpus: CORPUS });
    expect(unknown.ok).toBe(false);
  });
  test('a NEW action pinned to the owner\'s own slug is NOT exempt — live rows are exempted upstream (isLiveRow / refresh_existing_page), never by URL match', () => {
    const r = gate.evaluate(blog({ query: 'taexx pest control', title: 'In-wall pest control', slug: '/pest-control/in-wall-pest-control/' }), { corpus: CORPUS });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.code)).toEqual([gate.CODES.SLUG_COLLIDES_LIVE, gate.CODES.CANNIBALIZES_EXISTING]);
  });
  test('a pre-built index is reused across candidates and reports corpus size', () => {
    const index = gate.indexCorpus(CORPUS);
    const r = gate.evaluate(blog({ query: 'house came with taexx', slug: '/pest-control/x/' }), { index });
    expect(r.corpus_size).toBe(CORPUS.length);
    expect(r.ok).toBe(false);
  });
});

describe('evaluate — fail closed', () => {
  test('an applicable candidate with no corpus THROWS when the corpus is required — never a pass', () => {
    expect(() => gate.evaluate(blog({ query: 'house came with taexx' }), { requireCorpus: true })).toThrow(/corpus required/);
  });
  test('requireCorpus:false reports skipped=no_corpus so the caller can load the corpus and re-run', () => {
    const r = gate.evaluate(blog({ query: 'house came with taexx' }), { requireCorpus: false });
    expect(r).toMatchObject({ ok: true, skipped: 'no_corpus' });
  });
  test('geo blocks do not need a corpus at all', () => {
    const r = gate.evaluate(blog({ query: 'wdo inspection tampa' }), { requireCorpus: true });
    expect(r.ok).toBe(false);
  });
});

describe('corpus parsing', () => {
  test('reads targeting fields (frontmatter scalars, secondary_keywords list, H2/H3) and ignores body prose', () => {
    const f = gate._internals.parseTargetingFields(CORPUS[0].body);
    expect(f.title).toMatch(/Pumping Pesticides/);
    expect(f.slug).toBe('/pest-control/in-wall-pest-control/');
    expect(f.secondary_keywords).toHaveLength(1);
    expect(f.headings).toHaveLength(3);
    expect(f.category).toBe('pest-control');
    const idx = gate.indexCorpus([CORPUS[0]]);
    // "tampa" appears only in body prose → not indexed.
    expect(idx.df.get('tampa') || 0).toBe(0);
    expect(idx.posts[0].counts.get('taexx')).toBeGreaterThanOrEqual(3);
  });
  test('category falls back to the slug prefix; malformed items are skipped', () => {
    expect(gate._internals.categoryFromSlug('https://www.wavespestcontrol.com/termite/wdo-inspection-tampa/')).toBe('termite');
    expect(gate._internals.categoryFromSlug('/termite/')).toBeNull();
    expect(gate.indexCorpus([null, { path: 'x' }, { body: 42 }]).posts).toHaveLength(0);
  });
});

describe('entity rarity is judged within the candidate category', () => {
  const post = (url, title, extra = '') => ({ url, body: `---\ntitle: ${title}\nslug: ${url}\nprimary_keyword: ${title.toLowerCase()}\n---\nTechnicians place Advion where pests travel. Most Advion placements last a season.\n${extra}` });
  // "Advion" is a proper noun common across the whole corpus (4 posts) but
  // only ONE termite post is built around it — a global count hides that owner.
  const corpus = [
    post('/termite/advion-termite-bait/', 'Advion Termite Bait Stations', '## How Advion stations work\n## When Advion beats liquid\n'),
    post('/pest-control/advion-ant-gel/', 'Advion Ant Gel Basics'),
    post('/pest-control/advion-roach-gel/', 'Advion Roach Gel Explained'),
    post('/pest-control/advion-rodent-safety/', 'Advion Rodent Safety With Pets'),
  ];

  test('same-category owner is found even when the token is common corpus-wide', () => {
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'advion station cost', service: 'termite' }, { corpus });
    expect(r.ok).toBe(false);
    expect(r.findings[0].code).toBe(gate.CODES.CANNIBALIZES_EXISTING);
    expect(r.findings[0].owners).toEqual(['/termite/advion-termite-bait/']);
  });

  test('unknown candidate category is judged against EVERY category and the owners are unioned (hook, PR codex r5 push)', () => {
    // A global frequency (advion in 4 posts > RARE_ENTITY_DF_MAX) used to hide every owner here.
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'advion station cost' }, { corpus });
    expect(r.ok).toBe(false);
    expect(r.findings[0].code).toBe(gate.CODES.CANNIBALIZES_EXISTING);
    expect(r.findings[0].owners).toEqual(expect.arrayContaining(['/termite/advion-termite-bait/']));
  });

  test('index caches one frequency table per category', () => {
    const index = gate.indexCorpus(corpus);
    const a = gate._internals.dfForCategory(index, 'termite');
    const b = gate._internals.dfForCategory(index, 'termite');
    expect(a).toBe(b);
    expect(a.get('advion')).toBe(1);
    expect(index.df.get('advion')).toBe(4);
  });
});

describe('framing parts are judged on their own (hook r3)', () => {
  test('a served-city keyword does not rescue a statewide title — pre-draft (pinned) and post-draft', () => {
    const pre = gate.evaluate({ actionType: 'new_supporting_blog', query: 'pest control sarasota', title: 'Pest Control in Florida: What It Costs' }, { requireCorpus: false });
    expect(pre.ok).toBe(false);
    expect(pre.findings.map((f) => f.code)).toEqual([gate.CODES.GEO_STATEWIDE]);
    const post = gate.evaluateDraftFraming({ frontmatter: { title: 'Pest Control in Florida: What It Costs', slug: '/pest-control/pest-control-costs/', primary_keyword: 'pest control sarasota' } });
    expect(post.ok).toBe(false);
    expect(post.findings[0].code).toBe(gate.CODES.GEO_STATEWIDE);
  });

  test('a statewide slug alone is a block; a statewide KEYWORD alone never is', () => {
    expect(gate.evaluateDraftFraming({ frontmatter: { title: 'Ants in Sarasota Kitchens', slug: '/pest-control/ants-in-florida/', primary_keyword: 'ants sarasota' } }).ok).toBe(false);
    expect(gate.evaluateDraftFraming({ frontmatter: { title: 'Ants in Sarasota Kitchens', slug: '/pest-control/ants-sarasota/', primary_keyword: 'kinds of ants in florida' } }).ok).toBe(true);
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'kinds of ants in florida', title: 'Ants in Sarasota Kitchens' }, { requireCorpus: false }).ok).toBe(true);
  });
});

describe('frontmatter is read by the canonical YAML parser', () => {
  test('inline arrays and folded scalars count toward targeting', () => {
    const body = '---\ntitle: >-\n  Taexx Systems\n  Explained\nslug: /pest-control/taexx-explained/\nsecondary_keywords: [taexx cost, taexx refill]\nmeta_description: "Taexx, folded: fine"\n---\n## Taexx basics\n';
    const f = gate._internals.parseTargetingFields(body);
    expect(f.title).toBe('Taexx Systems Explained');
    expect(f.secondary_keywords).toEqual(['taexx cost', 'taexx refill']);
    expect(f.headings).toEqual(['Taexx basics']);
    const idx = gate.indexCorpus([{ url: '/pest-control/taexx-explained/', body }]);
    expect(idx.posts[0].counts.get('taexx')).toBe(6);
  });

  test('unparseable frontmatter yields empty targeting, never a throw', () => {
    const f = gate._internals.parseTargetingFields('---\ntitle: [unclosed\n---\n## H\n');
    expect(f.title).toBe('');
    expect(f.headings).toEqual([]);
  });
});

describe('out-of-footprint coverage beyond the original 48-name list (hook r4)', () => {
  test('destination geos, second-tier FL cities, US metros, and other states all classify out_of_area', () => {
    for (const t of ['pest control in key west', 'termite inspection coral springs', 'pest control atlanta', 'Termite Season in Georgia', 'mosquito control texas', 'lawn care pasco county']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
      expect(gate.geoBlockReason(t, { allowStatewide: true })).toBe(gate.CODES.GEO_OUT_OF_AREA);
    }
  });
  test('south-Hillsborough towns are out_of_area; Parrish/Palmetto/Duette stay footprint; person-name places stay clear', () => {
    expect(gate.classifyGeoScope('pest control ruskin').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('pest control apollo beach').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('pest control riverview').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('pest control parrish').scope).toBe('footprint');
    expect(gate.classifyGeoScope('pest control palmetto').scope).toBe('footprint');
    expect(gate.classifyGeoScope('pest control duette').scope).toBe('footprint');
    expect(gate.classifyGeoScope('ask virginia about your plan').scope).toBe('none');
    expect(gate.classifyGeoScope('brandon asked about ghost ants').scope).toBe('none');
  });
  test('PR codex r2: Hillsborough County always blocks targeting (owner 2026-12-17: South Hillsborough excluded)', () => {
    expect(gate.classifyGeoScope('pest control hillsborough county').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('Tampa, Hillsborough County termite bond').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('pest control in Ruskin, Hillsborough County').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('Sun City Center, south Hillsborough County lawn care').scope).toBe('out_of_area');
    expect(gate._internals.outOfAreaCityList().map((c) => c.toLowerCase())).toContain('hillsborough county');
  });
});

describe('PR codex r1: ambiguous place names need geo context; postal abbreviations', () => {
  test('common-word places count only as "in/near <Name>" or "<Name>, <state>"', () => {
    expect(gate.classifyGeoScope('pest control in homestead').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('homestead fl pest control').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('Boston, MA termite season').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('protects your homestead from year-round pressure').scope).toBe('none');
    expect(gate.classifyGeoScope('boston fern pests').scope).toBe('none');
    expect(gate.classifyGeoScope('phoenix palm scale').scope).toBe('none');
  });
  test('the guardrails\' documented exclusions (Brandon, Sunrise, Plantation, Cocoa, Mobile, Stuart) are covered here with context', () => {
    for (const t of ['pest control in Brandon', 'Brandon, FL exterminator', 'lawn care in sunrise', 'termite treatment plantation fl', 'pest control near cocoa', 'exterminator mobile, al', 'Stuart, Florida termite bond']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['brandon asked about ghost ants', 'treat at sunrise before the heat', 'plantation shutters and wasps', 'cocoa mulch and termites', 'mobile app for scheduling', 'stuart little and the mice',
      // "in/near <Name>" followed by an ordinary noun is a topic, not a place (hook r7)
      'pest control in mobile homes', 'pests in cocoa mulch', 'ants in plantation shutters', 'termites in homestead lumber']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
    expect(gate.classifyGeoScope('Ants in Cocoa: What to Do').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('Pest Control in Homestead, FL').scope).toBe('out_of_area');
  });
  test('common-word names in the context list are NOT in the shared prose blocklist (except the metros the guardrails already carry)', () => {
    const shared = new Set(gate._internals.outOfAreaCityList().map((c) => c.toLowerCase()));
    for (const n of gate._internals.CONTEXT_PLACE_NAMES) {
      if (['orlando', 'lakeland'].includes(n.toLowerCase())) continue;
      expect(shared.has(n.toLowerCase())).toBe(false);
    }
  });
  test('"<city> tx" / "fresno, ca" / "Mobile, AL" are out-of-area; "va loan" and "ants in kitchen" are not', () => {
    for (const t of ['termite treatment plano tx', 'pest control fresno, ca', 'Mobile, AL termite control', 'exterminator omaha, ne cost']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['wdo inspection va loan', 'ants in kitchen', 'is pest control ok for pets', 'contact me about termites', 'pest control or exterminator']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
  test('hook (PR codex r2 push): a safe abbreviation LEADING the text or slug is out-of-state; ambiguous ones stay context-gated', () => {
    for (const t of ['TX termite treatment', 'ca pest control laws', 'tx termite control']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    expect(gate.evaluateDraftFraming({ frontmatter: { title: 'Termite Control Basics', slug: '/tx-termite-control/' } }).ok).toBe(false);
    for (const t of ['in wall pest control', 'me and my ants', 'or exterminator', 'ok pest control for pets']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
  test('hook (PR codex r2 push 2): "in <Name> homes/neighborhoods/residents" is a place; "mobile homes" / "cocoa mulch" stay topics', () => {
    for (const t of ['Pest Control in Brandon Homes', 'Lawn Care in Stuart Neighborhoods', 'Pest Control in Austin Homes', 'termite risk for homeowners in plantation communities']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['pest control in mobile homes', 'pests in cocoa mulch', 'ants in homestead kitchens', 'pest control for mobile home residents']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
  test('PR codex r2: "mt" is Montana only trailing or after a comma — "mt dora" / "mt pleasant" are towns', () => {
    for (const t of ['termite control billings mt', 'Billings, MT pest control', 'exterminator missoula mt?']) {
      expect(gate.classifyGeoScope(t).out_of_area).toContain('MT');
    }
    for (const t of ['termite bond mt pleasant', 'pest control mt dora fl', 'mt pleasant exterminator cost']) {
      expect(gate.classifyGeoScope(t).out_of_area).not.toContain('MT');
    }
  });
});

describe('evaluateDraftTargeting / evaluateBlogPostRow', () => {
  test('a clean brief whose writer emits an owned primary_keyword is caught at the ownership stage', () => {
    const index = gate.indexCorpus(CORPUS);
    const r = gate.evaluateDraftTargeting({ frontmatter: { title: 'Your New Lakewood Ranch Home Came With an In-Wall System', slug: '/pest-control/lakewood-ranch-in-wall-system/', primary_keyword: 'taexx in wall system' } }, { index, service: 'pest' });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('ownership');
    expect(r.findings[0].code).toBe(gate.CODES.CANNIBALIZES_EXISTING);
    expect(r.findings[0].owners).toEqual(['/pest-control/in-wall-pest-control/']);
  });
  test('an owned entity carried only by the title or slug (generic/empty keyword) is still caught', () => {
    const index = gate.indexCorpus(CORPUS);
    const byTitle = gate.evaluate(blog({ query: 'new home pest control', title: 'Your New Lakewood Ranch Home Came With Taexx', slug: '/pest-control/new-home-pest-control-lakewood-ranch/' }), { index });
    expect(byTitle.ok).toBe(false);
    expect(byTitle.findings[0].entities).toEqual(['taexx']);
    const bySlug = gate.evaluate(blog({ query: '', title: 'What Came With Your New Build', slug: '/pest-control/lakewood-ranch-taexx/' }), { index });
    expect(bySlug.ok).toBe(false);
    // A word one post merely mentions (heading-only "judgment", 1×) is not owned — an owner is BUILT AROUND the token (≥ 3×).
    expect(gate.evaluate(blog({ query: 'no judgment pest control', title: 'No Judgment: Pest Control Basics for New Owners' }), { index }).ok).toBe(true);
  });

  test('the EMITTED frontmatter.category is authoritative for ownership scope; tree-shrub is its own category', () => {
    const arborjet = (url, cat) => ({ url, body: `---\ntitle: Arborjet Trunk Injection\nslug: ${url}\nprimary_keyword: arborjet trunk injection\ncategory: ${cat}\n---\nArborists inject Arborjet at the flare. One Arborjet dose protects the canopy for a season.\n## How Arborjet works\n## When Arborjet is worth it\n` });
    const index = gate.indexCorpus([arborjet('/tree-shrub/arborjet-trunk-injection/', 'tree-shrub')]);
    const draft = { frontmatter: { title: 'Arborjet Costs for Sarasota Palms', slug: '/tree-shrub/arborjet-costs-sarasota/', primary_keyword: 'arborjet cost', category: 'tree-shrub' } };
    const r = gate.evaluateDraftTargeting(draft, { index, service: 'tree-shrub' });
    expect(r.ok).toBe(false);
    expect(r.category).toBe('tree-shrub');
    expect(r.findings[0].owners).toEqual(['/tree-shrub/arborjet-trunk-injection/']);
    // An emitted category that differs from the coarse service wins.
    const other = gate.evaluateDraftTargeting({ frontmatter: { ...draft.frontmatter, category: 'mosquito' } }, { index, service: 'tree-shrub' });
    expect(other.category).toBe('mosquito');
    expect(other.ok).toBe(true);
    expect(gate._internals.SERVICE_TO_CATEGORY['tree-shrub']).toBe('tree-shrub');
  });

  test('a NEW blog that reuses a live post URL is blocked (no self-exemption for new actions)', () => {
    const r = gate.evaluate(blog({ query: 'in wall pest control', title: 'In-Wall Pest Control, Revisited', slug: '/pest-control/in-wall-pest-control/' }), { corpus: CORPUS });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.code)).toContain(gate.CODES.SLUG_COLLIDES_LIVE);
  });

  test('framing failures report stage=framing before any ownership work', () => {
    const r = gate.evaluateDraftTargeting({ frontmatter: { title: 'Ants in Florida', slug: '/pest-control/ants/', primary_keyword: 'taexx' } }, { index: gate.indexCorpus(CORPUS) });
    expect(r.stage).toBe('framing');
    expect(r.findings[0].code).toBe(gate.CODES.GEO_STATEWIDE);
  });
  test('a blog_posts row already live on the hub is exempt BEFORE the corpus loads; a new row is judged', async () => {
    const loadIndex = jest.fn().mockRejectedValue(new Error('github_down'));
    const live = await gate.evaluateBlogPostRow({ title: 'Taexx Refill Guide', keyword: 'taexx refill', slug: 'taexx-refill', astro_status: 'live' }, { loadIndex });
    expect(live.skipped).toBe('already_live');
    expect(loadIndex).not.toHaveBeenCalled();
    await expect(gate.evaluateBlogPostRow({ title: 'Taexx Refill Guide', keyword: 'taexx refill', slug: 'taexx-refill' }, { loadIndex })).rejects.toThrow('github_down');
    const r = await gate.evaluateBlogPostRow({ title: 'Taexx Refill Guide', keyword: 'taexx refill', slug: 'taexx-refill' }, { index: gate.indexCorpus(CORPUS), category: 'pest-control' });
    expect(r.ok).toBe(false);
    expect(r.findings[0].code).toBe(gate.CODES.CANNIBALIZES_EXISTING);
  });
  test('Washington / Virginia count with state context, never as a person name', () => {
    for (const t of ['pest control in Washington', 'termite treatment in Virginia', 'pest control spokane washington', 'Washington State termite season', 'exterminator richmond, virginia']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['ask virginia about your plan', 'Meet Virginia', 'Virginia: Our Office Manager', 'thanks virginia', 'call virginia']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
});

describe('entity identity = proper noun in body prose (uncapped audit 2026-08-27; measured on the live corpus)', () => {
  const owner = (url, title, prose) => ({ url, body: `---\ntitle: ${title}\nslug: ${url}\nprimary_keyword: ${title.toLowerCase()}\n---\n${prose}\n## ${title} basics\n## Why ${title.split(' ')[0]} matters\n` });
  test('an ordinary rare word a post is built around does NOT become an owned entity (Seasonal Ant Pressure vs Seasonal Roach Pressure)', () => {
    const corpus = [owner('/pest-control/seasonal-ant-pressure/', 'Seasonal Ant Pressure', 'Ants surge when the seasonal rains start; the pressure follows the water.')];
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'seasonal roach pressure', title: 'Seasonal Roach Pressure in Sarasota Homes', slug: '/pest-control/seasonal-roach-pressure/' }, { corpus });
    expect(r.ok).toBe(true);
  });
  test('species, chemicals, and months are not entities; a capitalized brand is', () => {
    const corpus = [
      owner('/pest-control/get-rid-of-clover-mites/', 'Clover Mites', 'Tiny red mites gather on sunny walls; the mites do not bite.'),
      owner('/lawn-care/december-lawn-care/', 'December Lawn Care', 'Growth slows by December, and by late December the lawn is nearly dormant.'),
      owner('/termite/termidor-treatment/', 'Termidor Treatment', 'Applicators trench and apply Termidor along the slab. A Termidor barrier lasts years.'),
    ];
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'rat mites bradenton', title: 'Rat Mites in Bradenton Homes' }, { corpus }).ok).toBe(true);
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'december pest control', title: 'December Pest Control Checklist for Venice' }, { corpus }).ok).toBe(true);
    const brand = gate.evaluate({ actionType: 'new_supporting_blog', query: 'termidor cost', title: 'What Termidor Costs in Sarasota', slug: '/termite/termidor-cost/' }, { corpus });
    expect(brand.ok).toBe(false);
    expect(brand.findings[0].entities).toEqual(['termidor']);
    const index = gate.indexCorpus(corpus);
    expect([...index.properNouns]).toEqual(['termidor']);
  });
  test('a brand with no prose mentions (headings only) is not an entity — the signal is prose capitalization', () => {
    const corpus = [{ url: '/pest-control/x/', body: '---\ntitle: Taexx Basics\nslug: /pest-control/x/\nprimary_keyword: taexx basics\n---\n## Taexx one\n## Taexx two\n## Taexx three\n' }];
    expect(gate.indexCorpus(corpus).properNouns.size).toBe(0);
  });
});

describe('PR codex r3 (86e165cc1)', () => {
  test('"Florida room" and "fl oz" are not statewide targeting; "in Florida" still is', () => {
    expect(gate.classifyGeoScope('Pest Control for Florida Rooms').scope).toBe('none');
    expect(gate.classifyGeoScope('Pesticide Dilution in fl oz').scope).toBe('none');
    expect(gate.evaluateDraftFraming({ frontmatter: { title: 'Keeping Bugs Out of Your Florida Room', slug: '/pest-control/florida-room-bugs/' } }).ok).toBe(true);
    expect(gate.classifyGeoScope('new construction pest control in florida').scope).toBe('statewide');
    expect(gate.classifyGeoScope('florida room pest control in florida').scope).toBe('statewide');
  });
  test('Hillsborough County always blocks targeting including all 6 former south-Hillsborough towns (owner 2026-12-17)', () => {
    expect(gate.classifyGeoScope('Hillsborough County vs Sarasota County pest control').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('Pest control across Hillsborough County and Bradenton').scope).toBe('out_of_area');
    for (const town of ['Ruskin', 'Apollo Beach', 'Sun City Center', 'Wimauma', 'Gibsonton', 'Riverview']) {
      expect(gate.classifyGeoScope(`pest control in ${town}, Hillsborough County`).scope).toBe('out_of_area');
    }
  });
  test('a legacy status=published row (no astro fields) is an existing post → refresh-exempt before the corpus loads', async () => {
    const loadIndex = jest.fn().mockRejectedValue(new Error('github_down'));
    const r = await gate.evaluateBlogPostRow({ title: 'Your Home Came With Taexx', keyword: 'taexx', slug: 'taexx-home', status: 'published', astro_status: null, astro_live_url: null }, { loadIndex });
    expect(r).toMatchObject({ ok: true, applicable: false, skipped: 'already_live' });
    expect(loadIndex).not.toHaveBeenCalled();
    const fresh = await gate.evaluateBlogPostRow({ title: 'Your Home Came With Taexx', keyword: 'taexx', slug: 'taexx-home', status: 'draft' }, { loadIndex }).catch((e) => e);
    expect(fresh).toBeInstanceOf(Error);
  });
  test('possessives normalize to the entity: "Taexx\'s" owns nothing new', () => {
    const index = gate.indexCorpus(CORPUS);
    const r = gate.evaluateDraftTargeting({ frontmatter: { title: "What Taexx's Tubes Mean for Your Home", slug: '/pest-control/what-taexxs-tubes-mean/', primary_keyword: "taexx's tubes" } }, { index, service: 'pest' });
    expect(r.ok).toBe(false);
    expect(r.findings.some((f) => f.code === gate.CODES.CANNIBALIZES_EXISTING)).toBe(true);
  });
});

describe('PR codex r4 (2b1bcc9cb)', () => {
  test('place-first service phrases are geographic; Mobile/Sunrise stay ordinary words', () => {
    for (const t of ['Boston pest control', 'Austin exterminator', 'homestead termite treatment', 'phoenix lawn care cost']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['mobile pest control service', 'sunrise mosquito activity', 'plantation shutters and pests']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
  test('ambiguous abbreviations count after a geo preposition at phrase end, or between a word and a service; English words never', () => {
    expect(gate.classifyGeoScope('pest control in va').out_of_area).toContain('VA');
    expect(gate.classifyGeoScope('termites in la?').out_of_area).toContain('LA');
    expect(gate.classifyGeoScope('boulder co pest control').out_of_area).toContain('CO');
    expect(gate.classifyGeoScope('birmingham al exterminator').out_of_area).toContain('AL');
    for (const t of ['ants in or around the house', 'wdo inspection va loan', 'pest control or exterminator', 'is pest control ok for pets', 'what pests live in me and my walls']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
  test('Florida vernacular ("palmetto bugs", "laurel oaks") is not a footprint anchor, so statewide framing still blocks', () => {
    expect(gate.classifyGeoScope('Palmetto Bugs in Florida').scope).toBe('statewide');
    expect(gate.classifyGeoScope('Florida Laurel Oak Problems').scope).toBe('statewide');
    expect(gate.evaluateDraftFraming({ frontmatter: { title: 'Palmetto Bugs in Florida: What They Are', slug: '/pest-control/palmetto-bugs-florida/' } }).ok).toBe(false);
    expect(gate.classifyGeoScope('pest control palmetto').scope).toBe('footprint');
    expect(gate.classifyGeoScope('saw palmetto beds in sarasota').scope).toBe('footprint');
  });
  test('an owner whose prose only uses the possessive ("Acme\u2019s") still owns the entity', () => {
    const corpus = [{ url: '/termite/acme-bait/', body: "---\ntitle: Acme Bait Stations Explained\nslug: /termite/acme-bait/\nprimary_keyword: acme bait stations\nmeta_description: How Acme stations work.\ncategory: termite\n---\n\nTechnicians place Acme\u2019s stations along the slab. Most of Acme\u2019s baits last a season, and Acme\u2019s monitors tell you when.\n" }];
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'acme bait review', title: 'Is Acme Bait Worth It?', slug: '/termite/acme-bait-review/', category: 'termite' }, { corpus });
    expect(r.ok).toBe(false);
    expect(r.findings[0]).toMatchObject({ code: gate.CODES.CANNIBALIZES_EXISTING, entities: ['acme'] });
  });
  test('a persisted row\u2019s city is targeting: generic fields + city=Tampa is out-of-area; city=Sarasota is fine', async () => {
    const index = gate.indexCorpus(CORPUS);
    const generic = { title: 'How Often Should Pest Control Come?', keyword: 'pest control frequency', slug: 'pest-control-frequency', status: 'draft' };
    const tampa = await gate.evaluateBlogPostRow({ ...generic, city: 'Tampa' }, { index });
    expect(tampa.ok).toBe(false);
    expect(tampa.findings[0]).toMatchObject({ code: gate.CODES.GEO_OUT_OF_AREA, cities: ['Tampa'] });
    expect(tampa.findings[0].message).toMatch(/Row city/);
    expect((await gate.evaluateBlogPostRow({ ...generic, city: 'Sarasota' }, { index })).ok).toBe(true);
  });
});

describe('hook (PR codex r5 push): state names / leading abbreviations before a service; unknown category unions per-category ownership', () => {
  test('"Virginia termite treatment", "Washington pest control", "AL termite treatment", "PA pest control laws" are out-of-state', () => {
    for (const t of ['Virginia termite treatment', 'Washington pest control', 'AL termite treatment', 'PA pest control laws', 'virginia pest control services cost']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['ask virginia about pest control', 'in wall pest control', 'or pest control', 'virginia creeper vine pests', 'washington navel orange pests']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
  test('an unmapped tag (unknown category) still finds the same-category owner of a brand named across categories', () => {
    const prose = 'Technicians place Advion where pests travel. Most Advion placements last a season.';
    const termite = { url: '/termite/advion-termite-bait/', body: `---\ntitle: Advion Termite Bait Stations\nslug: /termite/advion-termite-bait/\nprimary_keyword: advion termite bait stations\ncategory: termite\n---\n${prose}\n## How Advion stations work\n## When Advion beats liquid\n` };
    const pest = ['advion-ant-gel', 'advion-roach-gel', 'advion-rodent-safety'].map((leaf) => ({ url: `/pest-control/${leaf}/`, body: `---\ntitle: ${leaf.replace(/-/g, ' ')}\nslug: /pest-control/${leaf}/\nprimary_keyword: ${leaf.replace(/-/g, ' ')}\ncategory: pest-control\n---\n${prose}\n` }));
    const corpus = [termite, ...pest];
    // Global DF for "advion" is 4 (> RARE_ENTITY_DF_MAX) — a global pass would hide the termite owner.
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'advion termite bait review', title: 'Is Advion Termite Bait Worth It?', slug: '/advion-termite-bait-review/' }, { corpus });
    expect(r.category).toBeNull();
    expect(r.ok).toBe(false);
    expect(r.findings[0]).toMatchObject({ code: gate.CODES.CANNIBALIZES_EXISTING, entities: ['advion'] });
    // The termite owner (hidden by a global pass) is found; the pest posts,
    // each built around Advion in their own category, are owners too.
    expect(r.findings[0].owners).toEqual(expect.arrayContaining(['/termite/advion-termite-bait/']));
  });
});

describe('PR codex r5 (ab050983a)', () => {
  test('service-first place phrases are geographic too; Mobile/Sunrise still ordinary words', () => {
    for (const t of ['pest control Boston', 'termite treatment Austin', 'exterminator Houston', 'lawn care wellington']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['pest control mobile app', 'mosquito sunrise spraying', 'pest control homesteading tips']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
});

describe('PR codex r6 (3203b54ac): every emitted targeting field is ownership evidence', () => {
  const index = () => gate.indexCorpus(CORPUS);
  const generic = { title: 'New-Home Pest Control in Lakewood Ranch: The First Year', slug: '/pest-control/new-home-pest-control-lakewood-ranch/', primary_keyword: 'new home pest control lakewood ranch' };
  test('an owned entity in secondary_keywords, meta_description, or an H2 blocks the draft; a generic body passes', () => {
    expect(gate.evaluateDraftTargeting({ frontmatter: { ...generic, secondary_keywords: ['taexx in wall system'] } }, { index: index(), service: 'pest' })).toMatchObject({ ok: false, stage: 'ownership' });
    expect(gate.evaluateDraftTargeting({ frontmatter: { ...generic, meta_description: 'Why the Taexx tubes in your walls are not a plan.' } }, { index: index(), service: 'pest' }).ok).toBe(false);
    expect(gate.evaluateDraftTargeting({ frontmatter: generic, body: '## Your first quarter\n\ntext\n\n## What Taexx actually does\n\ntext\n' }, { index: index(), service: 'pest' }).ok).toBe(false);
    expect(gate.evaluateDraftTargeting({ frontmatter: generic, body: '## Your first quarter\n\nBuilders may mention Taexx in passing.\n' }, { index: index(), service: 'pest' }).ok).toBe(true);
  });
  test('a full file (frontmatter + body, the merge-time shape) is read the same way', () => {
    const file = `---\ntitle: '${generic.title}'\nslug: ${generic.slug}\nprimary_keyword: ${generic.primary_keyword}\nsecondary_keywords:\n  - taexx system\n---\n\n## Intro\n`;
    expect(gate.evaluateDraftTargeting({ frontmatter: { ...generic }, body: file }, { index: index(), service: 'pest' }).ok).toBe(false);
  });
  test('a persisted row: secondary_keywords / meta_description / content headings count too', async () => {
    const row = { title: generic.title, keyword: generic.primary_keyword, slug: 'pest-control/new-home-pest-control-lakewood-ranch', status: 'draft', city: 'Lakewood Ranch' };
    expect((await gate.evaluateBlogPostRow({ ...row, secondary_keywords: 'taexx tubes, new build' }, { index: index() })).ok).toBe(false);
    expect((await gate.evaluateBlogPostRow({ ...row, content: '## What Taexx Leaves Out\n\ntext' }, { index: index() })).ok).toBe(false);
    expect((await gate.evaluateBlogPostRow({ ...row, content: '## Your first quarter\n\ntext' }, { index: index() })).ok).toBe(true);
  });
});

describe('PR codex r7 (f50a87557)', () => {
  test('a trailing non-word ambiguous abbreviation after "<service> <locality>" is out-of-state; "pest control near me" is not', () => {
    expect(gate.classifyGeoScope('pest control omaha ne').out_of_area).toContain('NE');
    expect(gate.classifyGeoScope('termite treatment boulder co').out_of_area).toContain('CO');
    expect(gate.classifyGeoScope('exterminator services nearby ok?').scope).toBe('none'); // ok = English word, never
    for (const t of ['pest control near me', 'pest control for me', 'termite treatment cost or price', 'lawn care is it ok']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
  });
  test('a hyphenated brand in prose ("Pestie-Pro") yields the same proper-noun tokens the targeting counts use', () => {
    const owner = { url: '/pest-control/pestie-pro-review/', body: "---\ntitle: Pestie-Pro Review\nslug: /pest-control/pestie-pro-review/\nprimary_keyword: pestie-pro subscription\nmeta_description: Is Pestie-Pro worth it?\ncategory: pest-control\n---\n\nWe tried Pestie-Pro for a season. Most Pestie-Pro boxes ship monthly, and Pestie-Pro support answered fast.\n" };
    const idx = gate.indexCorpus([owner]);
    expect(idx.properNouns.has('pestie')).toBe(true);
    expect(idx.properNouns.has('pestie-pro')).toBe(false);
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'pestie-pro vs local pest control', title: 'Pestie-Pro or a Local Company?', slug: '/pest-control/pestie-pro-vs-local/', category: 'pest-control' }, { index: idx });
    expect(r.ok).toBe(false);
    expect(r.findings[0]).toMatchObject({ code: gate.CODES.CANNIBALIZES_EXISTING, entities: ['pestie'] });
  });
});

describe('PR codex r8 (864fcd91a)', () => {
  test('governed "Florida <species>" names are not statewide framing; "in Florida" still is', () => {
    for (const t of ['Florida Woods Cockroach Control', 'Florida carpenter ants in the attic', 'florida pusley weed control', 'Florida dampwood termite signs']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
      expect(gate.evaluateDraftFraming({ frontmatter: { title: t, slug: `/pest-control/${t.toLowerCase().replace(/[^a-z]+/g, '-')}/` } }).ok).toBe(true);
    }
    expect(gate.classifyGeoScope('Florida Woods Cockroach Control in Florida').scope).toBe('statewide');
    expect(gate.classifyGeoScope('cockroach control in florida').scope).toBe('statewide');
  });
  test('a leaf-only row slug collides with the live category-qualified post', async () => {
    const index = gate.indexCorpus(CORPUS);
    const r = await gate.evaluateBlogPostRow({ title: 'In-Wall Pest Control Basics', keyword: 'in wall pest control basics', slug: 'in-wall-pest-control', status: 'draft' }, { index });
    expect(r.ok).toBe(false);
    expect(r.findings.find((f) => f.code === gate.CODES.SLUG_COLLIDES_LIVE)).toMatchObject({ url: '/pest-control/in-wall-pest-control/' });
    expect((await gate.evaluateBlogPostRow({ title: 'Ghost Ants in Sarasota Kitchens', keyword: 'ghost ants sarasota', slug: 'ghost-ants-sarasota-kitchens', status: 'draft' }, { index })).ok).toBe(true);
  });
  test('a row city must be a served locality or a footprint region — an unknown city is out-of-area', async () => {
    const index = gate.indexCorpus(CORPUS);
    const generic = { title: 'How Often Should Pest Control Come?', keyword: 'pest control frequency', slug: 'pest-control-frequency', status: 'draft' };
    for (const city of ['Boise', 'Portland', 'Springfield']) {
      const r = await gate.evaluateBlogPostRow({ ...generic, city }, { index });
      expect(r.ok).toBe(false);
      expect(r.findings[0]).toMatchObject({ code: gate.CODES.GEO_OUT_OF_AREA, cities: [city] });
    }
    for (const city of ['Sarasota', 'Lakewood Ranch', 'Parrish', 'Manatee County', 'Southwest Florida']) {
      expect((await gate.evaluateBlogPostRow({ ...generic, city }, { index })).ok).toBe(true);
    }
    expect((await gate.evaluateBlogPostRow({ ...generic, city: 'Apollo Beach' }, { index })).ok).toBe(false);
  });
});

describe('PR codex r9 (6c1590f89)', () => {
  test('Osprey is a served town only with geo/service context; the bird is not a footprint anchor', () => {
    expect(gate.classifyGeoScope('Osprey Nests and Pest Control in Florida').scope).toBe('statewide');
    expect(gate.classifyGeoScope('nesting ospreys near the lanai').scope).toBe('none');
    for (const t of ['pest control in osprey', 'Osprey, FL termite bond', 'osprey pest control', 'termite treatment Osprey', 'lawn care in Osprey homes']) {
      expect(gate.classifyGeoScope(t).scope).toBe('footprint');
    }
  });
  test('a row city of Osprey (the town) passes the served-locality check; Boise still does not', async () => {
    const index = gate.indexCorpus(CORPUS);
    const generic = { title: 'How Often Should Pest Control Come?', keyword: 'pest control frequency', slug: 'pest-control-frequency', status: 'draft' };
    expect((await gate.evaluateBlogPostRow({ ...generic, city: 'Osprey' }, { index })).ok).toBe(true);
    expect((await gate.evaluateBlogPostRow({ ...generic, city: 'Boise' }, { index })).ok).toBe(false);
  });
  test('evaluateDraftTargeting takes the brief/operator city and validates it', () => {
    const index = gate.indexCorpus(CORPUS);
    const draft = { frontmatter: { title: 'How Often Should Pest Control Come?', slug: '/pest-control/pest-control-frequency/', primary_keyword: 'pest control frequency' } };
    const boise = gate.evaluateDraftTargeting(draft, { index, service: 'pest', city: 'Boise' });
    expect(boise.ok).toBe(false);
    expect(boise.findings[0]).toMatchObject({ code: gate.CODES.GEO_OUT_OF_AREA, cities: ['Boise'] });
    expect(gate.evaluateDraftTargeting(draft, { index, service: 'pest', city: 'Sarasota' }).ok).toBe(true);
    // The emitted service_areas_tag is the fallback city.
    expect(gate.evaluateDraftTargeting({ frontmatter: { ...draft.frontmatter, service_areas_tag: ['Portland'] } }, { index, service: 'pest' }).ok).toBe(false);
  });
});

describe('PR codex r10 (7854a3c91)', () => {
  test('a semantic city must EQUAL a served locality or region — containing one is not enough', async () => {
    const index = gate.indexCorpus(CORPUS);
    const generic = { title: 'How Often Should Pest Control Come?', keyword: 'pest control frequency', slug: 'pest-control-frequency', status: 'draft' };
    for (const city of ['Venice Beach', 'Sarasota Springs', 'North Sarasota Heights']) {
      const r = await gate.evaluateBlogPostRow({ ...generic, city }, { index });
      expect(r.ok).toBe(false);
      expect(r.findings[0]).toMatchObject({ code: gate.CODES.GEO_OUT_OF_AREA, cities: [city] });
    }
    // Out-of-state suffix is caught by the free-text rule first (cities [GA]) — still blocked.
    expect((await gate.evaluateBlogPostRow({ ...generic, city: 'Bradenton, GA' }, { index })).findings[0].code).toBe(gate.CODES.GEO_OUT_OF_AREA);
    for (const city of ['Venice', 'Venice, FL', 'venice florida', 'Lakewood Ranch', 'Duette', 'Manatee County', 'Southwest Florida', 'SWFL']) {
      expect((await gate.evaluateBlogPostRow({ ...generic, city }, { index })).ok).toBe(true);
    }
    expect((await gate.evaluateBlogPostRow({ ...generic, city: 'Sun City Center' }, { index })).ok).toBe(false);
  });
  test('"or" is Oregon between a locality and service intent, or trailing "<service> <locality>"; never as the conjunction', () => {
    for (const t of ['Portland OR pest control', 'Salem OR termite treatment', 'pest control Portland OR', 'exterminator services bend or?']) {
      expect(gate.classifyGeoScope(t).out_of_area).toContain('OR');
    }
    for (const t of ['pest control or exterminator', 'termite treatment cost or price', 'ants or termites in the kitchen', 'pest control for ants or roaches', 'mosquito control near me or diy']) {
      expect(gate.classifyGeoScope(t).out_of_area).not.toContain('OR');
    }
  });
});

describe('PR codex r11 (1c55e2875)', () => {
  test('the remaining major metros block, place-first and service-first; name-like metros need context', () => {
    for (const t of ['Columbus pest control', 'Omaha termite treatment', 'Boise pest control', 'Portland pest control', 'pest control fresno', 'spokane exterminator cost']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['jackson asked about ghost ants', 'a lincoln log cabin pest inspection', 'the mesa behind the lanai', 'orange oil for termites', 'buffalo grass vs st augustine', 'madison avenue of pests']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
    for (const t of ['pest control in Jackson', 'Madison pest control', 'Springfield, IL exterminator']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    const shared = new Set(gate._internals.outOfAreaCityList().map((c) => c.toLowerCase()));
    for (const n of gate._internals.CONTEXT_PLACE_NAMES) {
      if (['orlando', 'lakeland'].includes(n.toLowerCase())) continue;
      expect(shared.has(n.toLowerCase())).toBe(false);
    }
  });
  test('state-named plants / breeds / species are not out-of-state targeting', () => {
    for (const t of ['Texas sage pests in Sarasota', 'Maine Coon flea prevention in Sarasota', 'California carpenter bee identification in Sarasota', 'kentucky bluegrass vs st augustine in bradenton', 'carolina jasmine pests venice fl']) {
      expect(gate.classifyGeoScope(t).scope).toBe('footprint');
    }
    expect(gate.classifyGeoScope('texas sage care').scope).toBe('none');
    expect(gate.classifyGeoScope('pest control in texas').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('maine coon breeders in maine').scope).toBe('out_of_area');
  });
  test('Setext and HTML headings are ownership evidence like ATX headings', () => {
    expect(gate._internals.headingsOf('Intro\n\nWhat Taexx Does\n----------------\n\ntext\n\nAnother Heading\n===\n\n<h2 class="x">Inside <em>Taexx</em> Tubes</h2>\n<h3>Costs</h3>\n## ATX Heading\n')).toEqual(['ATX Heading', 'What Taexx Does', 'Inside Taexx Tubes', 'Costs']); // a === underline is an H1 (the title again) — not ownership evidence (r27)
    const index = gate.indexCorpus(CORPUS);
    const generic = { title: 'New-Home Pest Control in Lakewood Ranch: The First Year', slug: '/pest-control/new-home-pest-control-lakewood-ranch/', primary_keyword: 'new home pest control lakewood ranch' };
    expect(gate.evaluateDraftTargeting({ frontmatter: generic, body: 'Your first quarter\n---\n\ntext\n\nWhat Taexx Does\n----------------\n\ntext\n' }, { index, service: 'pest' }).ok).toBe(false);
    expect(gate.evaluateDraftTargeting({ frontmatter: generic, body: '<h2>What Taexx Leaves Out</h2>\n\ntext\n' }, { index, service: 'pest' }).ok).toBe(false);
  });
  test('a draft with bad framing AND an owned entity reports both on the first attempt', () => {
    const index = gate.indexCorpus(CORPUS);
    const r = gate.evaluateDraftTargeting({ frontmatter: { title: 'New-Construction Pest Control in Florida', slug: '/pest-control/new-construction-pest-control-florida/', primary_keyword: 'taexx in wall system' } }, { index, service: 'pest' });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('framing');
    expect(r.findings.map((f) => f.code)).toEqual([gate.CODES.GEO_STATEWIDE, gate.CODES.CANNIBALIZES_EXISTING]);
  });
});

describe('withTopicMergeLock (hook, PR codex r11 push)', () => {
  const fakeDb = (locked) => ({ transaction: jest.fn(async (fn) => fn({ raw: jest.fn().mockResolvedValue({ rows: [{ locked }] }) })) });
  test('runs fn inside a transaction holding the advisory lock and returns its result', async () => {
    const db = fakeDb(true);
    const fn = jest.fn().mockResolvedValue('merged');
    await expect(gate.withTopicMergeLock(db, fn)).resolves.toBe('merged');
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });
  test('a busy lock throws TOPIC_MERGE_LOCK_BUSY without running fn', async () => {
    const db = fakeDb(false);
    const fn = jest.fn();
    await expect(gate.withTopicMergeLock(db, fn)).rejects.toMatchObject({ code: 'TOPIC_MERGE_LOCK_BUSY' });
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('metro-named compounds (hook, PR codex r11 push)', () => {
  test('"San Jose scale", "Portland cement", "Columbus grass", "Boston fern" are not places; the metros still block as places', () => {
    expect(gate.classifyGeoScope('San Jose scale on citrus in Sarasota').scope).toBe('footprint');
    for (const t of ['Portland cement and termites', 'Columbus grass control tips', 'boston fern pests indoors', 'st augustine grass chinch bugs']) {
      expect(gate.classifyGeoScope(t).scope).toBe('none');
    }
    for (const t of ['pest control San Jose', 'portland pest control', 'termite treatment columbus']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
  });
});

describe('PR codex r12 (4e38a9eb8)', () => {
  test('a comma before "or" is a list (category seeds P03/P04/P06/P08); locality-aware "or" forms accept a comma', () => {
    for (const t of ['Roof Rat, Norway Rat, or Mouse?', 'Termites, Carpenter Ants, or Powderpost Beetles?', 'Fleas, ticks, or mites in Sarasota']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    expect(gate.classifyGeoScope('portland, or pest control').out_of_area).toContain('OR');
    expect(gate.classifyGeoScope('pest control portland, or').out_of_area).toContain('OR');
  });
  test('foreign countries and localities are out of footprint; name-like foreign cities need context; species with country words are not', () => {
    for (const t of ['Toronto pest control', 'termite treatment London UK', 'pest control Canada', 'pest control in London', 'Sydney, Australia termite bond', 'mumbai exterminator cost']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['london plane tree pests in sarasota', 'victoria asked about ants', 'nice weather for termites', 'norway rat vs roof rat', 'turkey oak pests', 'Turkey mites in Sarasota lawns', 'turkey gnats biting in venice', 'spanish moss removal in sarasota', 'mexican petunia pests in venice', 'german cockroach control in bradenton']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
  });
  test('the semantic city validates through the publisher service-area mapping', async () => {
    const index = gate.indexCorpus(CORPUS);
    const generic = { title: 'How Often Should Pest Control Come?', keyword: 'pest control frequency', slug: 'pest-control-frequency', status: 'draft' };
    for (const city of ['Parrish', 'Anna Maria', 'Venice, FL', 'Manatee County', 'Southwest Florida']) {
      expect((await gate.evaluateBlogPostRow({ ...generic, city }, { index })).ok).toBe(true);
    }
    for (const city of ['Ruskin', 'Boise', 'Venice Beach', 'Toronto']) {
      expect((await gate.evaluateBlogPostRow({ ...generic, city }, { index })).ok).toBe(false);
    }
  });
});

describe('PR codex r13 (1673eea02)', () => {
  test('accented spellings match the ASCII matchers', () => {
    for (const t of ['pest control México', 'termite treatment São Paulo', 'pest control Montréal', 'Cancún exterminator']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
  });
  test('ATX headings with ≤3 leading spaces count; 4 spaces is code', () => {
    expect(gate._internals.headingsOf('   ## What Taexx Does\n\n  ### Costs\n    ## not a heading\n')).toEqual(['What Taexx Does', 'Costs']);
  });
});

describe('PR codex r15 (a25de03e8)', () => {
  test('formulation suffixes on governed products are not states; a real SC locality still is', () => {
    for (const t of ['Termidor SC application rate', 'taurus sc vs termidor sc for termites', 'Suspend SC mixing per gallon', 'Demand CS for spiders in sarasota', 'Celsius WG on st augustine', 'bifen sc termiticide label']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    expect(gate.classifyGeoScope('Columbia SC pest control').out_of_area).toContain('SC');
    expect(gate.classifyGeoScope('pest control charleston, sc').out_of_area).toContain('SC');
  });
});

describe('PR codex r17 (600d484ae)', () => {
  test('a compound out-of-footprint locality containing a served name is out-of-area, not footprint', () => {
    for (const t of ['Venice Beach pest control', 'pest control in Sarasota Springs', 'Palmetto Bay termite bond', 'Englewood Cliffs exterminator']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    expect(gate.classifyGeoScope('Venice pest control').scope).toBe('footprint');
    expect(gate.classifyGeoScope('pest control englewood fl').scope).toBe('footprint');
  });
  test('active catalog formulations (Adjourn SC, Floramite SC/LS, Roundup QuikPro SC) and any "<name> SC <product context>" are not South Carolina', () => {
    for (const t of ['Adjourn SC mosquito control', 'Floramite SC for mites', 'Floramite SC/LS miticide', 'Roundup QuikPro SC weed control', 'newbrand sc application rate per gallon']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    expect(gate.classifyGeoScope('Columbia SC pest control').out_of_area).toContain('SC');
  });
  test('every populated emitted city source is validated: a served brief city cannot mask a drifted fm.city or service_areas_tag', () => {
    const index = gate.indexCorpus(CORPUS);
    const generic = { title: 'How Often Should Pest Control Come?', slug: '/pest-control/pest-control-frequency/', primary_keyword: 'pest control frequency' };
    const drifted = gate.evaluateDraftTargeting({ frontmatter: { ...generic, city: 'Tampa' } }, { index, service: 'pest', city: 'Sarasota' });
    expect(drifted.ok).toBe(false);
    expect(drifted.findings[0].cities).toEqual(['Tampa']);
    const tagDrift = gate.evaluateDraftTargeting({ frontmatter: { ...generic, service_areas_tag: ['Sarasota', 'Boise'] } }, { index, service: 'pest', city: 'Sarasota' });
    expect(tagDrift.ok).toBe(false);
    expect(tagDrift.findings[0].cities).toEqual(['Boise']);
    expect(gate.evaluateDraftTargeting({ frontmatter: { ...generic, city: 'Venice', service_areas_tag: ['Sarasota'] } }, { index, service: 'pest', city: 'Sarasota' }).ok).toBe(true);
  });
  test('Setext and HTML headings do not feed the proper-noun statistics', () => {
    const body = "---\ntitle: Yellow Mites Guide\nslug: /lawn-care/yellow-mites/\nprimary_keyword: yellow mites\ncategory: lawn-care\n---\n\nGuide To Yellow Mites\n----------------------\n\nSome yellow mites feed on grass.\n\n<h2>Yellow Mites In Summer</h2>\n\nMore yellow mites appear in summer.\n\nYellow Mites And Heat\n=====\n\ntext about yellow mites again.\n";
    const idx = gate.indexCorpus([{ url: '/lawn-care/yellow-mites/', body }]);
    expect(idx.properNouns.has('yellow')).toBe(false);
    expect(idx.properNouns.has('mites')).toBe(false);
  });
});

describe('PR codex r20 (1306d052d)', () => {
  test('turkey mites are a pest, not the nation — GSC demand keeps its footprint anchor', () => {
    expect(gate.classifyGeoScope('Turkey mites in Sarasota lawns').scope).not.toBe('out_of_area');
    expect(gate.classifyGeoScope('pest control turkey').scope).toBe('out_of_area');
  });
  test('an unrecognized semantic city is reported next to a recognized out-of-area one (one retry hears both)', async () => {
    const index = gate.indexCorpus(CORPUS);
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'pest control frequency', title: 'How Often Should Pest Control Come?', slug: 'pest-control-frequency', city: ['Tampa', 'Atlantis'] }, { index });
    expect(r.ok).toBe(false);
    const cities = r.findings.flatMap((f) => f.cities || []);
    expect(cities).toContain('Tampa');
    expect(cities).toContain('Atlantis');
    // …and a city the geo scan already named is not reported twice.
    expect(cities.filter((c) => c === 'Tampa')).toHaveLength(1);
  });
  test('unordered / ordered list labels do not feed the proper-noun statistics', () => {
    const body = "---\ntitle: Termite Bond Guide\nslug: /termite/termite-bond-guide/\nprimary_keyword: termite bond\ncategory: termite\n---\n\nA bond is a contract.\n\n- Warranty details\n- Warranty length\n* Warranty renewal\n1. Warranty transfer\n> Warranty fine print\n\nthe warranty covers retreatment.\n";
    const idx = gate.indexCorpus([{ url: '/termite/termite-bond-guide/', body }]);
    expect(idx.properNouns.has('warranty')).toBe(false);
  });
});

describe('PR codex r22 (b4db7a542)', () => {
  test('Orange (CA) counts with service / preposition context; orange oil stays a topic', () => {
    for (const t of ['Orange pest control', 'pest control in Orange', 'termite treatment Orange, CA']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['orange oil termite treatment in sarasota', 'orange pests', 'washington navel orange pests', 'orange tree pests in bradenton', 'citrus rust mites on oranges']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
  });
  test('Charlotte (NC) and St. Augustine count with context; Charlotte County / Port Charlotte / St. Augustine grass stay footprint or topic (r23)', () => {
    for (const t of ['Charlotte pest control', 'pest control in Charlotte', 'termite treatment Charlotte, NC', 'St. Augustine termite treatment', 'St Augustine pest control', 'pest control in St. Augustine']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['pest control in Port Charlotte', 'Port Charlotte pest control']) {
      expect(gate.classifyGeoScope(t).scope).toBe('footprint');
    }
    expect(gate.classifyGeoScope('Charlotte County pest control').scope).toBe('regional');
    for (const t of ['mosquito control Charlotte Harbor', 'st. augustine grass chinch bugs in venice', 'St Augustine sod pests', 'charlotte asked about ants',
      'kentucky bluegrass vs st augustine in bradenton', 'which is better st augustine or bahia in venice fl', 'zoysia vs. St. Augustine for sarasota lawns']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
  });
  test('an ambiguous postal abbreviation after a contextual name needs the comma ("Boston in July" is a month, "Boston, IN" is Indiana)', () => {
    for (const t of ['boston in july pest season', 'jupiter in the summer sky', 'homestead in bradenton', 'pests in jupiter or sarasota', 'weston me about ants']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    for (const t of ['Boston, IN pest control', 'pest control in Salem, OR', 'Homestead, FL termite bond', 'in Boston, MA', 'in Boston TX']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
  });
  test('post-draft: a geo finding does not hide an ownership or slug-collision finding (one retry hears all) (r24)', () => {
    const r = gate.evaluate(blog({ query: 'house came with taexx', title: 'Your New Tampa Home Came With Taexx: What It Misses', slug: '/pest-control/in-wall-pest-control/', city: ['Tampa'] }), { corpus: CORPUS });
    expect(r.ok).toBe(false);
    const codes = r.findings.map((f) => f.code);
    expect(codes).toContain(gate.CODES.GEO_OUT_OF_AREA);
    expect(codes).toContain(gate.CODES.SLUG_COLLIDES_LIVE);
    expect(codes).toContain(gate.CODES.CANNIBALIZES_EXISTING);
    // Pre-spend (no corpus): the geo verdict stands alone, no corpus needed.
    expect(gate.evaluate(blog({ query: 'house came with taexx', title: 'Taexx in Tampa', slug: 'taexx-tampa' }), { requireCorpus: true }).findings.map((f) => f.code)).toEqual([gate.CODES.GEO_OUT_OF_AREA]);
  });
  test('metro / regional aliases are out-of-footprint geography (r25)', () => {
    for (const t of ['NYC pest control', 'DFW pest control', 'pest control in the Bay Area', 'SF Bay Area termite treatment', 'SoCal exterminator', 'Philly rodent control', 'pest control Twin Cities', 'PNW carpenter ants', 'Vegas scorpion control', 'ATL mosquito service']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    expect(gate.classifyGeoScope('NYC pest control').out_of_area).toContain('New York City');
    for (const t of ['bay area lawn care in sarasota', 'the twin ant colonies in a lakewood ranch yard', 'atlas of florida ants']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
  });
  test('the District of Columbia and dotted D.C. are out-of-footprint (r26)', () => {
    for (const t of ['pest control in the District of Columbia', 'termite regulations in the District of Columbia', 'D.C. termite treatment', 'Washington, D.C. rodent control']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    expect(gate.classifyGeoScope('a.c. units and rodents in sarasota attics').out_of_area).toEqual([]);
  });
  test('slug collision is judged on the publisher\'s category route, not just the emitted slug (r26)', () => {
    // Emitted under /termite/, committed under its category as /pest-control/in-wall-pest-control/ — which is LIVE.
    const r = gate.evaluate(blog({ query: 'in wall pest tubes', title: 'In-Wall Pest Tubes Explained', slug: '/termite/in-wall-pest-control/', category: 'pest-control' }), { corpus: CORPUS });
    expect(r.ok).toBe(false);
    const hit = r.findings.find((f) => f.code === gate.CODES.SLUG_COLLIDES_LIVE);
    expect(hit).toMatchObject({ url: '/pest-control/in-wall-pest-control/' });
    expect(hit.message).toMatch(/commits it under its category/);
    // The same emitted slug under the termite category is a different route — no collision.
    expect(gate.evaluate(blog({ query: 'in wall termite tubes', title: 'In-Wall Termite Tubes Explained', slug: '/termite/in-wall-pest-control/', category: 'termite' }), { corpus: CORPUS }).findings.map((f) => f.code)).not.toContain(gate.CODES.SLUG_COLLIDES_LIVE);
  });
  test('pest nouns after a leading state abbreviation and after bare US count like the full-name forms (r27)', () => {
    for (const t of ['PA ant control', 'VA cockroach control', 'CO spider guide', 'US ant control', 'US cockroach control', 'US spider guide']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['what keeps us bug-free in sarasota', 'mosquitoes that bite us', 'in wall ant control', 'or ant control']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
  });
  test('a leaf-only slug WITH a category collides only on its canonical category route (r27)', () => {
    // /springtails/ in mosquito → the publisher writes /mosquito/springtails/; a live /pest-control/springtails/ is a different route.
    const corpus = [{ url: '/pest-control/springtails/', body: '---\ntitle: Springtails Explained\nslug: /pest-control/springtails/\nprimary_keyword: springtails\ncategory: pest-control\n---\n\ntext\n' }];
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'springtails near pools', title: 'Springtails Near Sarasota Pools', slug: 'springtails', category: 'mosquito' }, { corpus }).findings.map((f) => f.code)).not.toContain(gate.CODES.SLUG_COLLIDES_LIVE);
    // Same category → the canonical route IS the live one.
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'springtails near pools', title: 'Springtails Near Sarasota Pools', slug: 'springtails', category: 'pest-control' }, { corpus }).findings.map((f) => f.code)).toContain(gate.CODES.SLUG_COLLIDES_LIVE);
    // No category at all → the flat file can overwrite the legacy leaf: still a collision.
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'springtails near pools', title: 'Springtails Near Sarasota Pools', slug: 'springtails' }, { corpus }).findings.map((f) => f.code)).toContain(gate.CODES.SLUG_COLLIDES_LIVE);
  });
  test('a Setext === H1 is not an ownership heading; the --- H2 form still is (r27)', () => {
    const h = gate._internals.headingsOf('Taexx Guide\n===========\n\nWhy Taexx\n---------\n\n## Costs\n');
    expect(h).toEqual(['Costs', 'Why Taexx']); // ATX first, then Setext
  });
  test('full "Saint" spellings match their St. entries (r28)', () => {
    for (const t of ['Saint Petersburg pest control', 'Saint Louis termite treatment', 'pest control in Saint Paul', 'Saint Augustine termite treatment', 'saint pete rodent control']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    expect(gate.classifyGeoScope('saint augustine grass pests in sarasota').out_of_area).toEqual([]);
  });
  test('"Mt" / "Mt." match Mount localities; Texas Phoenix palm decline is a disease (r29)', () => {
    for (const t of ['Mt Dora pest control', 'pest control in Mt. Dora', 'Mount Dora termite treatment']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    expect(gate.classifyGeoScope('Texas Phoenix palm decline in Sarasota').scope).toBe('footprint');
    expect(gate.classifyGeoScope('texas phoenix palm decline treatment').out_of_area).toEqual([]);
  });
  test('out-of-footprint Florida regions are out of area; abbreviated Southwest FL forms anchor the footprint (r30)', () => {
    for (const t of ['Treasure Coast pest control', 'Space Coast termite control', 'pest control on the First Coast', 'Emerald Coast mosquito control', 'the Panhandle termite season', 'South Florida pest control', 'Central Florida lawn care', 'Florida Keys termite treatment']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
      expect(gate.geoBlockReason(t, { allowStatewide: true })).toBe(gate.CODES.GEO_OUT_OF_AREA);
    }
    for (const t of ['Southwest FL pest control', 'SW FL termite treatment', 'SW Fla. lawn care', 'Southwest Fla mosquito control', 'swfl pest control']) {
      expect(gate.classifyGeoScope(t).scope).toBe('regional');
      expect(gate.geoBlockReason(t)).toBeNull();
    }
  });
  test('bare Palm Beach is out of area like its West / Gardens / County forms (r31)', () => {
    for (const t of ['Palm Beach pest control', 'pest control in Palm Beach', 'termite treatment West Palm Beach']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    expect(gate.classifyGeoScope('palm trees on a bradenton beach lot').out_of_area).toEqual([]);
  });
  test('turf-cultivar shorthand in lawn context is the grass, not the city / country (r32)', () => {
    for (const t of ['doveweed in st augustine', 'torpedograss in st augustine lawns', 'my palmetto lawn is bermuda', 'chinch bugs in St. Augustine', 'zoysia vs bermuda for a sarasota yard', 'fertilizing bahia in venice fl']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    for (const t of ['pest control in St. Augustine', 'Bermuda pest control', 'bahamas or bermuda termite bond', 'St. Augustine termite treatment']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
  });
  test('Wi-Fi is not Wisconsin; "The Villages" counts only with geo / service context (03:02Z round on 864fcd91a)', () => {
    for (const t of ['Wi-Fi Pest Monitoring for Termites', 'wifi pest monitors for sarasota homes', 'we serve the villages around lakewood ranch', 'the villages of palmetto']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    for (const t of ['WI pest control', 'The Villages pest control', 'pest control in The Villages', 'The Villages, FL termite bond']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
  });
  test("an owner's sentence-start brand mentions are ownership evidence; a Title-Case common word with lowercase uses is not (03:02Z round on 864fcd91a)", () => {
    const owner = { url: '/pest-control/taexx-system-guide/', body: '---\ntitle: Taexx System Guide\nslug: /pest-control/taexx-system-guide/\nprimary_keyword: taexx system\ncategory: pest-control\n---\n\nTaexx routes product inside the walls. Taexx ports sit outside the home. Taexx service visits are quick.\n\n## How Taexx works\n' };
    const idx = gate.indexCorpus([owner]);
    expect(idx.properNouns.has('taexx')).toBe(true);
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'taexx new home', title: 'Your New Home Came With Taexx', slug: '/pest-control/taexx-new-home/', category: 'pest-control' }, { index: idx });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.code)).toContain(gate.CODES.CANNIBALIZES_EXISTING);
    // A targeting token that is an ordinary word: capitalized at sentence starts but lowercase mid-sentence → not a proper noun.
    const bond = { url: '/termite/termite-bond-warranty/', body: '---\ntitle: Termite Bond Warranty Guide\nslug: /termite/termite-bond-warranty/\nprimary_keyword: termite bond warranty\ncategory: termite\n---\n\nWarranty terms vary. Warranty renewals are yearly. Warranty transfers happen at sale. Most owners read the warranty once, and the warranty covers retreatment.\n' };
    expect(gate.indexCorpus([bond]).properNouns.has('warranty')).toBe(false);
  });
  test('a legacy-lane row (flat write) keeps the same-leaf collision even with a category; more countries; bare Fla. is statewide (r34)', () => {
    const corpus = [{ url: '/pest-control/springtails/', body: '---\ntitle: Springtails Explained\nslug: /pest-control/springtails/\nprimary_keyword: springtails\ncategory: pest-control\n---\n\ntext\n' }];
    const index = gate.indexCorpus(corpus);
    // publishAstro writes src/content/blog/springtails.md — the live legacy route's file — whatever the category.
    return gate.evaluateBlogPostRow({ id: 'p1', title: 'Springtails Near Sarasota Pools', keyword: 'springtails near pools', slug: 'springtails', category: 'mosquito', astro_status: null }, { index, category: 'mosquito' }).then((r) => {
      expect(r.findings.map((f) => f.code)).toContain(gate.CODES.SLUG_COLLIDES_LIVE);
      for (const t of ['Russia pest control', 'Ukraine termite treatment', 'pest control in Iran', 'Moscow exterminator', 'Prague bed bugs']) {
        expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
        expect(gate.geoBlockReason(t, { allowStatewide: true })).toBe(gate.CODES.GEO_OUT_OF_AREA);
      }
      expect(gate.classifyGeoScope('Pest Control in Fla.').scope).toBe('statewide');
      expect(gate.classifyGeoScope('pest control fla').scope).toBe('statewide');
      expect(gate.classifyGeoScope('Southwest Fla. pest control').scope).toBe('regional');
      expect(gate.classifyGeoScope('a flag on the lawn in sarasota').scope).toBe('footprint');
    });
  });
  test('NYC boroughs / Long Island; audience suffixes survive the turf scrub; a slug is judged on its leaf (r35)', () => {
    for (const t of ['Brooklyn pest control', 'Bronx termite treatment', 'pest control in Long Island', 'Manhattan bed bugs', 'pest control in Queens', 'Queens, NY exterminator', 'weeds in St. Augustine homes', 'chinch bugs in St Augustine neighborhoods', 'lawn fungus in St Augustine properties']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['queen ants in a sarasota colony', 'termite queens and their colonies', 'weeds in st augustine lawns', 'chinch bugs in st augustine']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    // The category segment of a slug is taxonomy, not framing.
    expect(gate._internals.slugWords('/lawn-care/st-augustine-mowing-mistakes/')).toBe('st augustine mowing mistakes');
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'st augustine mowing height', title: '7 St. Augustine Mowing Mistakes That Are Quietly Wrecking Venice Lawns', slug: '/lawn-care/st-augustine-mowing-mistakes/', category: 'lawn-care' }, { requireCorpus: false });
    expect(r.findings.map((f) => f.code)).not.toContain(gate.CODES.GEO_OUT_OF_AREA);
  });
  test('abbreviated Fort / St. Pete localities match their blocklist entries', () => {
    for (const t of ['Ft Myers pest control', 'Ft. Lauderdale pest control', 'St Pete termite treatment', 'pest control st. pete']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
  });
  test('Virginia / Washington before a pest noun are the states; the person and the plant are not', () => {
    for (const t of ['Virginia ant control', 'Virginia cockroach control', 'Washington spiders', 'Washington wasp removal']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['ask virginia about ants', 'virginia creeper vine pests in sarasota', 'virginia opossums in bradenton attics']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
  });
});

describe('slug collision scope (hook, PR codex r17 push)', () => {
  test('a category-qualified route with the same leaf under another category is NOT a collision; a leaf-only slug still is', () => {
    const corpus = [{ url: '/termite/foo/', body: '---\ntitle: Foo for termites\nslug: /termite/foo/\nprimary_keyword: foo termite\ncategory: termite\n---\n\ntext\n' }];
    const idx = gate.indexCorpus(corpus);
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'foo mosquito', title: 'Foo for mosquitoes', slug: '/mosquito/foo/', category: 'mosquito' }, { index: idx }).ok).toBe(true);
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'foo termite', title: 'Foo again', slug: '/termite/foo/', category: 'termite' }, { index: idx }).findings.map((f) => f.code)).toContain(gate.CODES.SLUG_COLLIDES_LIVE);
    // Leaf-only WITH a category: the publisher canonicalizes to /mosquito/foo/ (a different route) — no collision (r27);
    // leaf-only WITHOUT a category is written flat and can overwrite the legacy leaf — still a collision.
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'foo', title: 'Foo', slug: '/foo/', category: 'mosquito' }, { index: idx }).findings.map((f) => f.code)).not.toContain(gate.CODES.SLUG_COLLIDES_LIVE);
    expect(gate.evaluate({ actionType: 'new_supporting_blog', query: 'foo', title: 'Foo', slug: '/foo/' }, { index: idx }).findings.map((f) => f.code)).toContain(gate.CODES.SLUG_COLLIDES_LIVE);
  });
});

describe('PR codex r18 (fa945c056)', () => {
  test('nationwide domestic targeting is out of footprint', () => {
    for (const t of ['United States pest control guide', 'USA termite treatment', 'U.S. pest control costs', 'pest control nationwide']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    expect(gate.classifyGeoScope('american cockroach control in sarasota').scope).toBe('footprint');
    expect(gate.classifyGeoScope('let us help with ants').scope).toBe('none');
  });
  test('a slug with a query string or fragment collides with the live route', () => {
    const index = gate.indexCorpus(CORPUS);
    for (const slug of ['/pest-control/in-wall-pest-control/?utm_source=x', '/pest-control/in-wall-pest-control/#faq']) {
      const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'in wall pest control basics', title: 'Basics', slug, category: 'pest-control' }, { index });
      expect(r.findings.map((f) => f.code)).toContain(gate.CODES.SLUG_COLLIDES_LIVE);
    }
  });
  test('a framing failure also reports a bad semantic city on the first attempt', () => {
    const index = gate.indexCorpus(CORPUS);
    const r = gate.evaluateDraftTargeting({ frontmatter: { title: 'New-Construction Pest Control in Florida', slug: '/pest-control/new-construction-pest-control-florida/', primary_keyword: 'new construction pest control', city: 'Boise' } }, { index, service: 'pest' });
    expect(r.ok).toBe(false);
    expect(r.stage).toBe('framing');
    expect(r.findings.map((f) => f.code)).toEqual([gate.CODES.GEO_STATEWIDE, gate.CODES.GEO_OUT_OF_AREA]);
    expect(r.findings[1].cities).toEqual(['Boise']);
  });
  test('a served town (Osprey included) is never an owned topic entity', () => {
    const owner = { url: '/mosquito/osprey-mosquito-control/', body: "---\ntitle: Mosquito Control in Osprey\nslug: /mosquito/osprey-mosquito-control/\nprimary_keyword: mosquito control osprey\nmeta_description: Mosquito control for Osprey homes.\ncategory: mosquito\n---\n\nHomes in Osprey sit near the bay. Most Osprey yards hold water, and Osprey breezes carry mosquitoes.\n" };
    const idx = gate.indexCorpus([owner]);
    const r = gate.evaluate({ actionType: 'new_supporting_blog', query: 'osprey mosquito pools', title: 'Mosquito Pools in Osprey Backyards', slug: '/mosquito/osprey-mosquito-pools/', category: 'mosquito' }, { index: idx });
    expect(r.ok).toBe(true);
  });
  test('the species/plant scrub applies to the served-city match too', () => {
    expect(gate.classifyGeoScope('Texas Mountain Laurel Pests in Florida').scope).toBe('statewide');
    expect(gate.classifyGeoScope('California Laurel Pests in Florida').scope).toBe('statewide');
    expect(gate.classifyGeoScope('pest control in laurel fl').scope).toBe('footprint');
  });
});

describe('PR codex r19 (9a7979af4)', () => {
  test('bare US / America nationwide forms are out of footprint; "let us help" and "American cockroach" are not', () => {
    for (const t of ['US pest control guide', 'pest control in the US', 'pest control across America', 'termite treatment throughout America', 'best exterminators in the states']) {
      expect(gate.classifyGeoScope(t).scope).toBe('out_of_area');
    }
    for (const t of ['let us help with ants', 'american cockroach control in sarasota', 'contact us about termites']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
  });
  test('"Reading …" before a service is a gerund; Reading with geo context is still a place', () => {
    for (const t of ['Reading pest control labels', 'Reading pest control service reports', 'Reading termite inspection reports']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    expect(gate.classifyGeoScope('pest control in Reading').scope).toBe('out_of_area');
    expect(gate.classifyGeoScope('Reading, PA exterminator').scope).toBe('out_of_area');
  });
  test('chemical / agronomic / measurement abbreviations are not postal codes', () => {
    for (const t of ['Low Ca in St. Augustine lawns', 'GA applications for turf growth', 'CT values for termite fumigation', 'soil Mg deficiency in bahia grass', 'K levels in florida lawns']) {
      expect(gate.classifyGeoScope(t).out_of_area).toEqual([]);
    }
    expect(gate.classifyGeoScope('pest control fresno, ca').out_of_area).toContain('CA');
    expect(gate.classifyGeoScope('atlanta ga pest control').out_of_area).toContain('GA');
  });
});

// Owner 2026-10-01 blog prune (D1): merged-away posts 301 to a stronger page;
// a new blog must not bring the retired URL or topic back.
describe('retired topics', () => {
  const codes = (r) => r.findings.map((f) => f.code);

  test('a keyword, title or slug on a retired topic is refused before any corpus fetch, naming the page to refresh', () => {
    for (const cand of [
      { query: 'how to get rid of paper wasps in Sarasota' },
      { title: 'Paper Wasps: Removal Guide for Bradenton' },
      { slug: '/pest-control/paper-wasp-removal/' },
    ]) {
      const r = gate.evaluate(blog(cand), { requireCorpus: false });
      expect(r.ok).toBe(false);
      expect(codes(r)).toEqual([gate.CODES.RETIRED_TOPIC]);
      expect(r.findings[0]).toMatchObject({ url: '/pest-control/get-rid-of-paper-wasps/', merged_into: '/pest-control/get-rid-of-wasps/' });
    }
  });

  test('the retired URL itself is refused, by route or (leaf-only write) by leaf', () => {
    expect(codes(gate.evaluate(blog({ slug: '/pest-control/get-rid-of-earwigs/', query: 'earwig facts' }), { requireCorpus: false }))).toContain(gate.CODES.RETIRED_TOPIC);
    expect(codes(gate.evaluate(blog({ slug: '/get-rid-of-earwigs/', query: 'earwig facts', flatWrite: true }), { requireCorpus: false }))).toContain(gate.CODES.RETIRED_TOPIC);
  });

  test('generic service words or framing added to a retired topic do not evade it (codex r1)', () => {
    for (const [query, url] of [
      ['paper wasp pest control', '/pest-control/get-rid-of-paper-wasps/'],
      ['paper wasps removal tips', '/pest-control/get-rid-of-paper-wasps/'],
      ['what do exterminators get rid of', '/pest-control/what-do-exterminators-get-rid-of/'],
      ['How to get rid of paper wasps in Manatee County', '/pest-control/get-rid-of-paper-wasps/'],
      ['paper wasps southwest fla.', '/pest-control/get-rid-of-paper-wasps/'],
    ]) {
      const r = gate.evaluate(blog({ query }), { requireCorpus: false });
      expect(r.findings.find((f) => f.code === gate.CODES.RETIRED_TOPIC)).toMatchObject({ url });
    }
  });

  test('only the deliberately generic topic-protected retirements have no topic (URL protection only)', () => {
    const { topicKey, RETIRED_POSTS } = gate._internals;
    const urlOnly = RETIRED_POSTS
      .filter((p) => !p.url_only && ![...(p.topics || []), p.url.split('/').filter(Boolean).pop().replace(/-/g, ' ')].some((t) => topicKey(t)))
      .map((p) => p.url).sort();
    expect(urlOnly).toEqual(['/lawn-care/get-rid-of-lawn-pest/', '/pest-control/get-rid-of-pests/', '/pest-control/pest-control-in-lakewood-ranch/']);
  });

  test('#975 consolidated URLs block recreating the retired URL and resolve links without hijacking broad topics', () => {
    const slugBlocked = gate.evaluate(blog({ slug: '/pest-control/taexx-system-new-home-lakewood-ranch/', query: 'taexx tubes' }), { requireCorpus: false });
    expect(slugBlocked.findings.find((f) => f.code === gate.CODES.RETIRED_TOPIC)).toMatchObject({
      url: '/pest-control/taexx-system-new-home-lakewood-ranch/',
      merged_into: '/pest-control/in-wall-pest-control/',
    });
    const broadTermite = gate.evaluate(blog({ query: 'termite cost', category: 'termite' }), { requireCorpus: false });
    expect(broadTermite.findings.filter((f) => f.code === gate.CODES.RETIRED_TOPIC)).toEqual([]);
    const { resolveRetiredLinks } = require('../services/content/retired-blog-links');
    expect(resolveRetiredLinks(['/pest-control/taexx-system-new-home-lakewood-ranch/'])).toEqual(['/pest-control/in-wall-pest-control/']);
  });

  test('"getting rid of" / "eliminating" phrasing is framing too, pre- and post-draft (local codex pass 2)', () => {
    for (const query of ['getting rid of paper wasps', 'eliminating fire ants', 'dealing with earwigs', 'how to treat paper wasps', 'paper wasps removed', 'eliminated paper wasps', 'killed fire ants']) {
      expect(codes(gate.evaluate(blog({ query }), { requireCorpus: false }))).toContain(gate.CODES.RETIRED_TOPIC);
    }
    const r = gate.evaluateDraftTargeting({ frontmatter: { title: 'Getting Rid of Paper Wasps in Sarasota', slug: '/pest-control/getting-rid-of-paper-wasps-sarasota/', primary_keyword: 'getting rid of paper wasps' } }, { index: gate.indexCorpus(CORPUS) });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => f.code)).toContain(gate.CODES.RETIRED_TOPIC);
  });

  test('alternate names and closed compounds of a retired pest still match (codex r2)', () => {
    for (const [query, url] of [
      ['how to get rid of cockroaches', '/pest-control/get-rid-of-roaches/'],
      ['bedbugs treatment', '/pest-control/bed-bug-treatment-bradenton/'],
      ['yellowjackets', '/pest-control/get-rid-of-yellow-jackets/'],
      ['box elder bugs', '/pest-control/get-rid-of-boxelder-bugs/'],
    ]) {
      const hit = gate.evaluate(blog({ query }), { requireCorpus: false }).findings.find((f) => f.code === gate.CODES.RETIRED_TOPIC);
      expect(hit).toBeTruthy();
      expect(hit.url).toBe(url);
    }
  });

  test('extermination wording frames a retired pest; "exterminator" alone stays a topic (codex r3)', () => {
    for (const [query, url] of [
      ['paper wasp extermination', '/pest-control/get-rid-of-paper-wasps/'],
      ['bed bug exterminator', '/pest-control/bed-bug-treatment-bradenton/'],
      ['what do exterminators get rid of', '/pest-control/what-do-exterminators-get-rid-of/'],
    ]) {
      expect(gate.evaluate(blog({ query }), { requireCorpus: false }).findings.find((f) => f.code === gate.CODES.RETIRED_TOPIC)).toMatchObject({ url });
    }
  });

  test('hub retirements do not apply to a spoke-only publication; hub or unlisted sites still checked (codex r3)', () => {
    const retired = (extra) => gate.evaluate(blog({ query: 'carpenter ants Sarasota', ...extra }), { requireCorpus: false }).findings.some((f) => f.code === gate.CODES.RETIRED_TOPIC);
    expect(retired({ targetSites: ['sarasotaflpestcontrol.com'] })).toBe(false);
    expect(retired({ targetSites: ['https://www.sarasotaflpestcontrol.com/'] })).toBe(false);
    expect(retired({ targetSites: ['sarasotaflpestcontrol.com', 'wavespestcontrol.com'] })).toBe(true);
    expect(retired({ targetSites: [] })).toBe(true);
    expect(retired({})).toBe(true);
    const draft = (domains) => gate.evaluateDraftTargeting({ frontmatter: { title: 'Carpenter Ants in Sarasota Live Oaks', slug: '/pest-control/carpenter-ants-sarasota-coastal-live-oaks/', primary_keyword: 'carpenter ants Sarasota', domains } }, { index: gate.indexCorpus(CORPUS) })
      .findings.some((f) => f.code === gate.CODES.RETIRED_TOPIC);
    expect(draft([{ domain: 'sarasotaflpestcontrol.com' }])).toBe(false);
    expect(draft(undefined)).toBe(true);
  });

  test('a post deleted without a redirect says so, naming the closest page to refresh', () => {
    const f = gate.evaluate(blog({ query: 'kid safe lawn' }), { requireCorpus: false }).findings.find((x) => x.code === gate.CODES.RETIRED_TOPIC);
    expect(f.message).toMatch(/deleted with no redirect/);
    expect(f.merged_into).toBe('/pest-control/what-pest-control-is-safe-for-pets/');
  });

  test('a legacy row still marked live at a retired URL is refused before the refresh exemption (codex r4)', async () => {
    for (const row of [
      { slug: 'get-rid-of-earwigs', status: 'published' },
      { slug: 'pest-control/get-rid-of-earwigs', astro_status: 'merged' },
      { slug: 'get-rid-of-earwigs', astro_live_url: 'https://www.wavespestcontrol.com/pest-control/get-rid-of-earwigs/' },
    ]) {
      const r = await gate.evaluateBlogPostRow(row, { loadIndex: async () => { throw new Error('corpus must not be needed'); } });
      expect(r.ok).toBe(false);
      expect(r.findings[0]).toMatchObject({ code: gate.CODES.RETIRED_TOPIC, merged_into: '/pest-control/silverfish-earwig-booklice-identification/' });
    }
    // A live row on a different URL is still a refresh, even on a retired topic.
    expect((await gate.evaluateBlogPostRow({ slug: 'earwig-facts-sarasota', status: 'published', keyword: 'earwigs' })).skipped).toBe('already_live');
  });

  test('post-draft: the caller target sites keep a spoke draft out of hub retirements (codex r4)', () => {
    const draft = { frontmatter: { title: 'Carpenter Ants in Sarasota Live Oaks', slug: '/pest-control/carpenter-ants-sarasota-coastal-live-oaks/', primary_keyword: 'carpenter ants Sarasota' } };
    const codesFor = (opts) => gate.evaluateDraftTargeting(draft, { index: gate.indexCorpus(CORPUS), ...opts }).findings.map((f) => f.code);
    expect(codesFor({ targetSites: ['sarasotaflpestcontrol.com'] })).not.toContain(gate.CODES.RETIRED_TOPIC);
    expect(codesFor({})).toContain(gate.CODES.RETIRED_TOPIC);
    // A caller-resolved HUB scope wins over writer-emitted spoke domains (codex r10).
    const spokeDomainsDraft = { frontmatter: { ...draft.frontmatter, domains: [{ domain: 'sarasotaflpestcontrol.com' }] } };
    expect(gate.evaluateDraftTargeting(spokeDomainsDraft, { index: gate.indexCorpus(CORPUS), targetSites: ['wavespestcontrol.com'] }).findings.map((f) => f.code)).toContain(gate.CODES.RETIRED_TOPIC);
  });

  test('canonical topics catch phrasings a decorative slug misses (codex r5)', () => {
    for (const [query, url] of [
      ['DIY pest control vs pro', '/pest-control/skip-the-guesswork-diy-pest-control-vs-pro/'],
      ['diy vs professional pest control', '/pest-control/skip-the-guesswork-diy-pest-control-vs-pro/'],
      ['how long to water lawn', '/lawn-care/lawn-watering-tips/'],
      ['blind mosquitoes', '/pest-control/midge-fly-parrish-fl/'],
    ]) {
      expect(gate.evaluate(blog({ query }), { requireCorpus: false }).findings.find((f) => f.code === gate.CODES.RETIRED_TOPIC)).toMatchObject({ url });
    }
  });

  test('a legacy row targeting only a spoke is still checked (the legacy publisher writes hub frontmatter)', async () => {
    const r = await gate.evaluateBlogPostRow({ slug: 'get-rid-of-earwigs', status: 'published', target_sites: ['sarasotaflpestcontrol.com'] }, { loadIndex: async () => { throw new Error('unused'); } });
    expect(r.findings[0].code).toBe(gate.CODES.RETIRED_TOPIC);
  });

  test('retired topics are scoped to the categories they were retired from (codex r6)', () => {
    const hit = (query, category) => gate.evaluate(blog({ query, category }), { requireCorpus: false }).findings.find((f) => f.code === gate.CODES.RETIRED_TOPIC);
    expect(hit('rainy season lawn guide', 'lawn-care')).toBeUndefined();
    expect(hit('rainy season pests', 'pest-control')).toMatchObject({ url: '/pest-control/rainy-season-pest-control/' });
    // A pest-control post merged into a lawn-care page retires the topic in both.
    expect(hit('mole crickets', 'lawn-care')).toMatchObject({ url: '/pest-control/get-rid-of-mole-crickets-sarasota-fl/' });
    expect(hit('paper wasp nest removal', 'pest-control')).toMatchObject({ url: '/pest-control/get-rid-of-wasp-nest/' });
  });

  test('exact topics only: a new angle that merely contains a retired topic stays open', () => {
    for (const query of ['drywood termite frass', 'red ants vs fire ants', 'Roof Rat, Norway Rat, or Mouse? Reading Droppings', 'bed bug bites vs flea bites']) {
      expect(gate.evaluate(blog({ query }), { requireCorpus: false }).findings.filter((f) => f.code === gate.CODES.RETIRED_TOPIC)).toEqual([]);
    }
  });

  test('venice dollar spot was consolidated in #975: retired URL + topic refuse new posts and resolve links to large-patch', async () => {
    const f = gate.evaluate(blog({ query: 'dollar spot treatment', category: 'lawn-care' }), { requireCorpus: false }).findings.find((x) => x.code === gate.CODES.RETIRED_TOPIC);
    expect(f).toMatchObject({
      url: '/lawn-care/venice-dollar-spot-fungus-lawn-treatment/',
      merged_into: '/lawn-care/large-patch-fungus-lakewood-ranch-fl/',
    });
    const row = await gate.evaluateBlogPostRow({ slug: 'venice-dollar-spot-fungus-lawn-treatment', status: 'published' });
    expect(row.ok).toBe(false);
    expect(row.findings[0].code).toBe(gate.CODES.RETIRED_TOPIC);
    const { resolveRetiredLinks } = require('../services/content/retired-blog-links');
    expect(resolveRetiredLinks(['/lawn-care/venice-dollar-spot-fungus-lawn-treatment/'])).toEqual(['/lawn-care/large-patch-fungus-lakewood-ranch-fl/']);
  });

  test('a live topic owner: its topic is refused for NEW blogs, its own URL and its refreshes are not', () => {
    const { retiredTopicFindings, extraTargetingOf } = gate._internals;
    const syntheticLive = [{
      url: '/lawn-care/large-patch-fungus-lakewood-ranch-fl/',
      merged_into: '/lawn-care/large-patch-fungus-lakewood-ranch-fl/',
      live: true,
      topics: ['dollar spot', 'dollar spot fungus', 'dollar spot treatment'],
    }];
    const find = (opts) => retiredTopicFindings({ category: 'lawn-care', posts: syntheticLive, ...opts }).find((x) => x.code === gate.CODES.RETIRED_TOPIC);
    const f = find({ query: 'dollar spot treatment' });
    expect(f).toMatchObject({ url: '/lawn-care/large-patch-fungus-lakewood-ranch-fl/' });
    expect(f.message).toMatch(/live post/);
    for (const query of ['dollar spot management', 'dollar spot on st augustine', 'what causes dollar spot in lawns']) {
      expect(find({ query })).toMatchObject({ url: '/lawn-care/large-patch-fungus-lakewood-ranch-fl/' });
    }
    expect(find({ query: 'dollar weed control' })).toBeUndefined();
    // Words from different fields never combine into the phrase (codex r5).
    expect(find({ query: 'lawn fungus guide', targeting: 'dollar weed control\u001eGray leaf spot treatment' })).toBeUndefined();
    // Nor in a primary field (codex r6).
    expect(find({ query: 'dollar weed vs gray leaf spot' })).toBeUndefined();
    // A field that itself spans lines still matches (codex r6).
    expect(find({ query: 'lawn fungus guide', targeting: 'What is\nDollar\nspot?' })).toBeTruthy();
    // Through the real extractor: frontmatter meta + headings.
    if (extraTargetingOf) {
      const targeting = extraTargetingOf({ frontmatter: { meta_description: 'Dollar weed guide', secondary_keywords: ['gray leaf spot'] } });
      expect(find({ query: 'lawn fungus guide', targeting })).toBeUndefined();
    }
    // Only in the other targeting fields (codex r4).
    expect(find({ query: 'lawn fungus guide', title: 'Lawn Fungus in Venice', targeting: 'Dollar spot on St. Augustine: what to do' })).toMatchObject({ url: '/lawn-care/large-patch-fungus-lakewood-ranch-fl/' });
    // Own URL is not blocked when urlOnly: true (refreshes stay open).
    expect(find({ slug: '/lawn-care/large-patch-fungus-lakewood-ranch-fl/', urlOnly: true })).toBeUndefined();
  });

  test('registry size is deliberate (45 retired on 10-01, quarterly-pest-control on 10-22, 148 consolidated in #975)', () => {
    expect(gate._internals.RETIRED_POSTS.filter((p) => !p.live)).toHaveLength(194);
    expect(gate._internals.RETIRED_POSTS.filter((p) => p.live)).toHaveLength(0);
  });

  test('quarterly pest control is merged into the visit post (2026-10-22): its topic is refused, its links resolve there', () => {
    for (const cand of [{ query: 'quarterly pest control in Venice' }, { title: 'Quarterly Pest Control in Lakewood Ranch' }, { slug: '/pest-control/quarterly-pest-control/' }]) {
      const r = gate.evaluate(blog(cand), { requireCorpus: false });
      expect(r.findings.find((f) => f.code === gate.CODES.RETIRED_TOPIC)).toMatchObject({ url: '/pest-control/quarterly-pest-control/', merged_into: '/pest-control/what-to-expect-pest-control-visit/' });
    }
    expect(gate.evaluate(blog({ query: 'quarterly vs monthly pest control' }), { requireCorpus: false }).findings.filter((f) => f.code === gate.CODES.RETIRED_TOPIC)).toEqual([]);
    const { resolveRetiredLinks } = require('../services/content/retired-blog-links');
    expect(resolveRetiredLinks(['/pest-control/quarterly-pest-control/', '/pest-control/what-to-expect-pest-control-visit/'])).toEqual(['/pest-control/what-to-expect-pest-control-visit/']);
  });

  test('a different topic in the same family still passes', () => {
    for (const query of ['german cockroach identification', 'how to get rid of wasps', 'drywood termite frass', 'pest control sarasota', 'lawn treatment sarasota', 'termite cost']) {
      expect(gate.evaluate(blog({ query }), { requireCorpus: false }).findings.filter((f) => f.code === gate.CODES.RETIRED_TOPIC)).toEqual([]);
    }
  });

  test('refreshes are exempt', () => {
    expect(gate.evaluate({ actionType: 'refresh_existing_page', query: 'paper wasps' }, { requireCorpus: false }).ok).toBe(true);
  });

  test('the post-draft check reports it alongside a framing failure', () => {
    const r = gate.evaluateDraftTargeting({ frontmatter: { title: 'Paper Wasps in Florida', slug: '/pest-control/paper-wasps-florida/', primary_keyword: 'paper wasps' } }, { index: gate.indexCorpus(CORPUS) });
    expect(r.stage).toBe('framing');
    expect(r.findings.map((f) => f.code)).toEqual(expect.arrayContaining([gate.CODES.GEO_STATEWIDE, gate.CODES.RETIRED_TOPIC]));
  });

  test('data: every merge target is itself live (no redirect chains), and each retired URL appears once', () => {
    const { RETIRED_POSTS } = gate._internals;
    const urls = RETIRED_POSTS.map((p) => p.url);
    expect(new Set(urls).size).toBe(urls.length);
    for (const p of RETIRED_POSTS.filter((r) => !r.live)) {
      expect(p.url).toMatch(/^\/[a-z-]+\/[a-z0-9-]+\/$/);
      expect(p.merged_into).toMatch(/^\/[a-z0-9-]+\/(?:[a-z0-9-]+\/)?$/);
      expect(urls).not.toContain(p.merged_into);
    }
  });

  test('topicKey: singular, no cities, geo or framing words', () => {
    const { topicKey } = gate._internals;
    expect(topicKey('How to get rid of roof rats in Lakewood Ranch, FL')).toBe('rat roof');
    expect(topicKey('dollar spot fungus')).toBe('dollar fungus spot');
    expect(topicKey('flies')).toBe('fly');
    expect(topicKey('blind mosquitoes')).toBe(topicKey('blind mosquito'));
    expect(topicKey('mosquitoes')).toBe('mosquito');
  });
});
