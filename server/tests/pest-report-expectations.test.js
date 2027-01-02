// Unit tests for the Pest Report V2 "expectations" blocks (owner-approved
// 2026-09-27). Pure module, synthetic data only.

const {
  classifyProductExpectation,
  buildSpiderExpectation,
  buildWhatToExpect,
  buildPestExpectations,
  toExpectationProduct,
} = require('../services/service-report/pest-report-expectations');

describe('classifyProductExpectation — explicit product-name map (no heuristics)', () => {
  const cases = [
    [{ name: 'Taurus SC' }, 'non_repellent'],
    [{ name: 'Alpine WSG' }, 'non_repellent'],
    // Atticus Talak: the CATALOG's canonical spelling (no suffix) and the
    // longer display form some fixtures use both classify (codex P2
    // 2026-09-29 round 2 — see the dedicated describe block below).
    [{ name: 'Atticus Talak' }, 'pyrethroid'],
    [{ name: 'Atticus Talak 7.9 F' }, 'pyrethroid'],
    [{ name: 'Demand CS' }, 'pyrethroid'],
    [{ name: 'Onslaught Fastcap' }, 'pyrethroid'],
    // Delta Dust is its OWN class ('dust'), not 'pyrethroid' (owner ruling
    // 2026-09-28, P1 audit round 2): a dust formulation is never a surface
    // barrier — see the 'dust' class copy in buildWhatToExpect below.
    [{ name: 'Delta Dust' }, 'dust'],
    [{ name: 'Advion Evolution Cockroach Gel Bait' }, 'roach_gel_bait'],
    [{ name: 'Advion Cockroach Gel Bait' }, 'roach_gel_bait'],
    [{ name: 'Advion Ant Bait Gel' }, 'ant_bait'],
    [{ name: 'Advion WDG Granular' }, null],
    [{ name: 'Gentrol IGR' }, 'igr'],
    [{ name: 'Tekko Pro IGR' }, 'igr'],
    // Surfactant — explicitly mapped to no class, not merely absent.
    [{ name: 'LESCO 90/10 Nonionic Surfactant' }, null],
    // Unmapped product — fail closed, never guess.
    [{ name: 'Some Unlisted Product 2000' }, null],
    [{}, null],
  ];
  it.each(cases)('%j → %s', (product, expected) => {
    expect(classifyProductExpectation(product)).toBe(expected);
  });

  it('is case/whitespace-insensitive on the name (same matching style cleanText() uses elsewhere)', () => {
    expect(classifyProductExpectation({ name: '  taurus sc  ' })).toBe('non_repellent');
    expect(classifyProductExpectation({ name: 'TAURUS SC' })).toBe('non_repellent');
  });

  // The actual bug this replaces: a category/active-ingredient/moa_group
  // heuristic would have classified an Advion Ant Bait Gel as roach gel
  // bait (both are "bait" category with an "Advion" name prefix). The
  // explicit map only ever matches the FULL product name, so this never
  // happens now — and never reintroduces any other combination of
  // active-ingredient/category/moa_group without a matching name either.
  it('active ingredient / category / moa_group ALONE (no matching name) never classify anything', () => {
    expect(classifyProductExpectation({ activeIngredient: 'Fipronil', category: 'insecticide', moaGroup: 'Group 2B' })).toBeNull();
    expect(classifyProductExpectation({ category: 'bait', activeIngredient: 'Indoxacarb' })).toBeNull();
    expect(classifyProductExpectation({ category: 'IGR' })).toBeNull();
  });
});

// codex P2 2026-09-29 (round 2): the closed map is only useful if its keys
// match the CATALOG's actual canonical name — a spelling mismatch silently
// drops a product's classification with no error, since an unmapped
// product just gets no line. Every name below is spelled EXACTLY as
// server/models/migrations/20260712100000_catalog_label_rate_backfill.js
// (and every other seed/backfill migration touching these rows) seeds
// products_catalog.name — the same spelling client/src/lib/pest-default-mix.js's
// house-mix matcher resolves against for the standard recurring-pest tank
// mix (Taurus SC + Atticus Talak + LESCO 90/10 Nonionic Surfactant).
test('Cyzmic CS prints the two approved lines: outside confirmed, and not (owner 2027-01-02)', () => {
  const outside = buildWhatToExpect({ products: [{ name: 'Cyzmic CS', applicationArea: 'Foundation perimeter' }] });
  expect(outside.lines).toEqual(['We applied a residual lambda-cyhalothrin barrier around the outside of your home. Lambda-cyhalothrin binds to the treated surfaces and eliminates insects on contact as they cross it. Finding a few affected insects near doors and windows over the next couple of weeks means the barrier is working.']);
  const unknown = buildWhatToExpect({ products: [{ name: 'Cyzmic CS' }] });
  expect(unknown.lines).toEqual(['We applied lambda-cyhalothrin, a residual insecticide that binds to treated surfaces and eliminates insects on contact. Finding a few affected insects over the next couple of weeks means it\'s working.']);
});

describe('every catalog product name this map claims to know classifies (codex P2 2026-09-29 round 2)', () => {
  const CATALOG_NAMES = [
    ['Taurus SC', 'non_repellent'],
    ['Alpine WSG', 'non_repellent'],
    ['Atticus Antapex WSG', 'non_repellent'],
    ['Atticus Talak', 'pyrethroid'],
    ['Demand CS', 'pyrethroid'],
    ['Cyzmic CS', 'pyrethroid'],
    ['Onslaught Fastcap', 'pyrethroid'],
    ['Delta Dust', 'dust'],
    ['Advion Evolution Cockroach Gel Bait', 'roach_gel_bait'],
    ['Advion Cockroach Gel Bait', 'roach_gel_bait'],
    ['Advion Ant Bait Gel', 'ant_bait'],
    ['Advion WDG Granular', null],
    ['Gentrol IGR', 'igr'],
    ['Gentrol Complete EC3', 'igr'],
    ['Tekko Pro IGR', 'igr'],
    // Deliberately mapped to no class (documented decision, not a gap) —
    // this is the ONE catalog name in the map that is EXPECTED to be null.
    ['LESCO 90/10 Nonionic Surfactant', null],
  ];
  it.each(CATALOG_NAMES)('catalog name %j → %s', (name, expected) => {
    expect(classifyProductExpectation({ name })).toBe(expected);
  });

  it('the recurring-pest house-mix trio (client/src/lib/pest-default-mix.js) all classify to a non-null class', () => {
    // LESCO is the mix's own third product but is deliberately no-class —
    // asserted separately above, not part of this "must have a class" check.
    expect(classifyProductExpectation({ name: 'Taurus SC' })).not.toBeNull();
    expect(classifyProductExpectation({ name: 'Atticus Talak' })).not.toBeNull();
  });
});

// Owner-flagged P1 (2026-09-28): the AI-grounding path (report-copy-context.js)
// used to build its own product list WITHOUT `name`, so a name-dependent
// classification (e.g. roach gel bait vs. ant bait — both "Advion ... Bait"
// products) could come out different for the grounded AI copy than for the
// customer-facing render block. toExpectationProduct is the ONE shared
// normalizer both paths now funnel through.
describe('toExpectationProduct — shared normalizer (grounding/render can\'t drift)', () => {
  const GEL_BAIT = { name: 'Advion Cockroach Gel Bait', activeIngredient: 'Indoxacarb', category: 'bait' };

  it('reads the same fields from the render (applications) shape and the grounding (productSafety) shape', () => {
    const renderShape = { product: { name: GEL_BAIT.name, active_ingredient: GEL_BAIT.activeIngredient, category: GEL_BAIT.category, moa_group: null, rainfast_minutes: null } };
    const groundingShape = { ...GEL_BAIT, moaGroup: null, rainfastMinutes: null };
    expect(toExpectationProduct(renderShape)).toEqual(toExpectationProduct(groundingShape));
  });

  it('classification of a gel-bait product (name-dependent) is IDENTICAL whichever shape it came from', () => {
    const fromRender = toExpectationProduct({ product: { name: GEL_BAIT.name, active_ingredient: GEL_BAIT.activeIngredient, category: GEL_BAIT.category } });
    const fromGrounding = toExpectationProduct(GEL_BAIT);
    expect(classifyProductExpectation(fromRender)).toBe('roach_gel_bait');
    expect(classifyProductExpectation(fromGrounding)).toBe('roach_gel_bait');
    expect(classifyProductExpectation(fromRender)).toBe(classifyProductExpectation(fromGrounding));
  });

  it('regression: WITHOUT the shared normalizer preserving name, the product would fail to classify at all', () => {
    // Simulates the pre-fix bug directly: a product object missing `name`.
    const missingName = classifyProductExpectation({ category: 'bait' });
    expect(missingName).not.toBe('roach_gel_bait');
    expect(missingName).toBeNull();
  });

  it('end-to-end: buildPestExpectations (render path, applications shape) and buildWhatToExpect fed via the grounding path (productSafety shape) produce IDENTICAL what-to-expect lines for the same visit', () => {
    const renderExpectations = buildPestExpectations({
      applications: [{ product: { name: GEL_BAIT.name, active_ingredient: GEL_BAIT.activeIngredient, category: GEL_BAIT.category }, targets: [] }],
    });
    // Mirrors exactly what report-copy-context.js does: productSafety
    // entries (camelCase, name included) mapped through the same normalizer.
    const groundingProducts = [GEL_BAIT].map(toExpectationProduct);
    const groundingWhatToExpect = buildWhatToExpect({ products: groundingProducts });
    expect(renderExpectations.whatToExpect).toEqual(groundingWhatToExpect);
    expect(renderExpectations.whatToExpect.lines[0]).toMatch(/gel bait/);
  });
});

describe('buildWhatToExpect', () => {
  it('returns null with no classifiable products', () => {
    expect(buildWhatToExpect({ products: [{ name: 'Some Unlisted Product' }] })).toBeNull();
    expect(buildWhatToExpect({ products: [] })).toBeNull();
  });

  it('an unmapped product gets NO line (fail closed)', () => {
    expect(buildWhatToExpect({ products: [{ name: 'Not In The Map' }] })).toBeNull();
  });

  // The exact P1 scenario this round fixes: an Advion Ant Bait Gel must
  // NEVER print the roach-gel "dead roaches" line.
  it('Advion Ant Bait Gel gets the ant_bait line, never the roach gel bait line', () => {
    const out = buildWhatToExpect({ products: [{ name: 'Advion Ant Bait Gel' }] });
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toMatch(/share it through the colony/);
    expect(out.lines[0]).not.toMatch(/Roaches/);
  });

  // codex P1 2026-09-28 round 4: the ant line is ant-specific copy — it
  // needs a non-repellent application the tech TAGGED for ants. Owner
  // 2026-10-01: it also names the 6-foot perimeter band, so the same
  // application must be recorded outside.
  describe('non-repellent ant wording requires an ant-tagged application recorded outside', () => {
    it('tagged for ants and sprayed on the perimeter → the 6-foot band line, active ingredient, no brand', () => {
      const out = buildWhatToExpect({ products: [{ name: 'Taurus SC', targets: ['Ants'], method: 'perimeter_spray', methodInferred: false }] });
      expect(out.lines[0]).toMatch(/^We applied a fipronil-based non-repellent as a 6-foot perimeter band around your foundation\./);
      expect(out.lines[0]).toMatch(/spike in ant activity/);
      expect(out.lines[0]).not.toMatch(/Taurus/);
    });

    it('tagged for ants but nowhere recorded outside → the general wording, no band', () => {
      const out = buildWhatToExpect({ products: [{ name: 'Taurus SC', targets: ['Ants'] }] });
      expect(out.lines[0]).toMatch(/Insects can't detect the treated zone/);
      expect(out.lines[0]).not.toMatch(/6-foot|ants/i);
    });

    it('an exterior spot chip (Lanai, Bait stations) is not a band: the general wording', () => {
      for (const applicationArea of ['Lanai', 'Bait stations', 'Eaves / soffit', 'Yard']) {
        const out = buildWhatToExpect({ products: [{ name: 'Taurus SC', targets: ['Ants'], applicationArea }] });
        expect(out.lines[0]).not.toMatch(/6-foot|perimeter band/);
      }
      const foundation = buildWhatToExpect({ products: [{ name: 'Taurus SC', targets: ['Ants'], applicationArea: 'Foundation' }] });
      expect(foundation.lines[0]).toMatch(/6-foot perimeter band/);
    });

    it('the ant tag and the exterior record must be on the SAME application', () => {
      const out = buildWhatToExpect({ products: [
        { name: 'Taurus SC', targets: ['Ants'] },
        { name: 'Alpine WSG', targets: ['Roaches'], method: 'perimeter_spray', methodInferred: false },
      ] });
      expect(out.lines[0]).not.toMatch(/6-foot/);
    });

    it('tagged for roaches only → pest-neutral transfer wording, no ants', () => {
      const out = buildWhatToExpect({ products: [{ name: 'Alpine WSG', targets: ['Roaches'] }] });
      expect(out.lines[0]).toMatch(/^We applied a dinotefuran-based non-repellent\. Insects can't detect the treated zone/);
      expect(out.lines[0]).not.toMatch(/ants/i);
      expect(out.lines[0]).not.toMatch(/colony/i);
    });

    it('Atticus Antapex WSG (the catalog row since 2026-10-26) reads like Alpine WSG: dinotefuran-based, no roach timeframe', () => {
      // Its label states no roach die-off time either, so a roach-only application gives no window.
      for (const name of ['Alpine WSG', 'Atticus Antapex WSG']) {
        const roach = buildWhatToExpect({ products: [{ name, targets: ['Roaches'] }] });
        expect(roach.lines[0]).toMatch(/^We applied a dinotefuran-based non-repellent\. Insects can't detect the treated zone/);
        expect(roach.lines[0]).not.toMatch(/spike|few days|couple of weeks/);
      }
      const ants = buildWhatToExpect({ products: [{ name: 'Atticus Antapex WSG', targets: ['Ants'] }] });
      expect(ants.lines[0]).toMatch(/dinotefuran-based non-repellent/);
    });

    it('no targets recorded (e.g. the grounding path) → pest-neutral transfer wording', () => {
      const out = buildWhatToExpect({ products: [{ name: 'Taurus SC' }] });
      expect(out.lines[0]).toMatch(/Insects can't detect the treated zone/);
      expect(out.lines[0]).not.toMatch(/ants/i);
    });

    it('one ant-tagged non-repellent among several applications is enough', () => {
      const out = buildWhatToExpect({ products: [
        { name: 'Alpine WSG', targets: ['Roaches'] },
        { name: 'Taurus SC', targets: ['ants'], method: 'perimeter_spray', methodInferred: false },
      ] });
      expect(out.lines[0]).toMatch(/spike in ant activity/);
      // The band names only the application sprayed outside for ants, never
      // the indoor roach application beside it.
      expect(out.lines[0]).toMatch(/^We applied a fipronil-based non-repellent as a 6-foot perimeter band/);
      expect(out.lines[0]).not.toMatch(/dinotefuran/);
    });

    it('toExpectationProduct carries the application targets (trimmed), null when absent', () => {
      expect(toExpectationProduct({ product: { name: 'Taurus SC' }, targets: [' Ants ', '', 'Spiders'] }).targets).toEqual(['Ants', 'Spiders']);
      expect(toExpectationProduct({ product: { name: 'Taurus SC' } }).targets).toBeNull();
    });
  });

  // A granular bait broadcast by the pound: no approved line describes it
  // (the ant-bait line says "gel bait"), so it fails closed (codex #5523 P1).
  it('Advion WDG Granular gets no line, never the gel bait or non-repellent line', () => {
    expect(buildWhatToExpect({ products: [{ name: 'Advion WDG Granular' }] })).toBeNull();
  });

  it('LESCO 90/10 Nonionic Surfactant gets no line (explicitly mapped to no class)', () => {
    expect(buildWhatToExpect({ products: [{ name: 'LESCO 90/10 Nonionic Surfactant' }] })).toBeNull();
  });

  // P1-D fix (owner ruling 2026-09-28, P1 audit round 2): Delta Dust is a
  // DUST formulation (cracks/voids), never a surface barrier — it must
  // never share the pyrethroid barrier copy or mention doors/windows.
  describe('Delta Dust — dedicated dust class, never a barrier claim', () => {
    it('gets its own dust-class line, not the pyrethroid barrier line', () => {
      const out = buildWhatToExpect({ products: [{ name: 'Delta Dust' }] });
      expect(out.lines).toHaveLength(1);
      expect(out.lines[0]).toMatch(/^We applied a deltamethrin insecticide dust\. Dust holds up in cracks and voids/);
      expect(out.lines[0]).not.toMatch(/barrier|doors and windows/i);
    });

    it('still gets the dust line even applied via an exterior/perimeter method (the class, not the method, decides)', () => {
      const out = buildWhatToExpect({
        products: [{ name: 'Delta Dust', method: 'perimeter_spray', methodInferred: false }],
      });
      expect(out.lines[0]).not.toMatch(/barrier|doors and windows/i);
    });
  });

  // P1-D fix, second half: even an actual pyrethroid SPRAY product (Demand
  // CS / Onslaught Fastcap / Atticus Talak 7.9 F) only earns the barrier
  // claim with CONFIRMED exterior/perimeter application evidence — method
  // and area were previously discarded before classification.
  describe('pyrethroid barrier claim requires confirmed exterior/perimeter application evidence', () => {
    it('EXPLICIT exterior method (methodInferred: false) earns the barrier line', () => {
      const out = buildWhatToExpect({
        products: [{ name: 'Demand CS', method: 'perimeter_spray', methodInferred: false }],
      });
      expect(out.lines[0]).toMatch(/barrier around the outside/);
      expect(out.lines[0]).toMatch(/near doors and windows/);
    });

    it('an applicationArea naming an exterior/perimeter chip earns the barrier line even with no explicit method', () => {
      const out = buildWhatToExpect({
        products: [{ name: 'Demand CS', applicationArea: 'Foundation perimeter' }],
      });
      expect(out.lines[0]).toMatch(/barrier around the outside/);
    });

    it('UNKNOWN method/area (nothing recorded) falls back to non-barrier wording for the SAME product class', () => {
      const out = buildWhatToExpect({ products: [{ name: 'Demand CS' }] });
      expect(out.lines[0]).not.toMatch(/barrier|doors and windows/i);
      expect(out.lines[0]).toMatch(/a residual insecticide that binds to treated surfaces/);
    });

    it('an INFERRED method (methodInferred: true) is treated as UNKNOWN, never assumed exterior — even though the pest-line default guess IS perimeter_spray', () => {
      const out = buildWhatToExpect({
        products: [{ name: 'Onslaught Fastcap', method: 'perimeter_spray', methodInferred: true }],
      });
      expect(out.lines[0]).not.toMatch(/barrier|doors and windows/i);
    });

    it('an EXPLICIT interior/non-perimeter method never earns the barrier line', () => {
      const out = buildWhatToExpect({
        products: [{ name: 'Atticus Talak 7.9 F', method: 'spot_treatment', methodInferred: false, applicationArea: 'Kitchen' }],
      });
      expect(out.lines[0]).not.toMatch(/barrier|doors and windows/i);
    });

    // codex P1 2026-09-29 (pre-push audit round 3): the PRIOR unanchored
    // "entry points?" regex alternative matched the controlled INTERIOR chip
    // "Interior entry points" too, since it never anchored on the "Interior"
    // prefix. A Demand CS application chipped there — with an explicit
    // interior method (spot_treatment) — must never earn the barrier line.
    // Area evidence now resolves through an EXACT lookup against the
    // controlled interior/exterior classification (shared/treatment-area-scopes.json),
    // never a substring match.
    it('the controlled INTERIOR chip "Interior entry points" never earns the barrier line, even with the collision-prone substring "entry points"', () => {
      const out = buildWhatToExpect({
        products: [{ name: 'Demand CS', method: 'spot_treatment', methodInferred: false, applicationArea: 'Interior entry points' }],
      });
      expect(out.lines[0]).not.toMatch(/barrier|doors and windows/i);
    });

    // The genuine controlled EXTERIOR chips this predicate exists to
    // recognize — straight from shared/treatment-area-scopes.json.
    it.each([
      'Perimeter',
      'Foundation',
      'Foundation perimeter',
      'Eaves / soffit',
      'Eaves / soffits',
      'Exterior perimeter',
    ])('the real controlled exterior chip %j still earns the barrier line', (applicationArea) => {
      const out = buildWhatToExpect({ products: [{ name: 'Demand CS', applicationArea }] });
      expect(out.lines[0]).toMatch(/barrier around the outside/);
    });

    it('an unrecognized / free-text area string never qualifies as exterior (fail closed, no guessing)', () => {
      const out = buildWhatToExpect({
        products: [{ name: 'Demand CS', applicationArea: 'Somewhere out back, per the tech\'s note' }],
      });
      expect(out.lines[0]).not.toMatch(/barrier|doors and windows/i);
    });

    it('never guarantees/eliminates in either pyrethroid wording', () => {
      const confirmed = buildWhatToExpect({ products: [{ name: 'Demand CS', method: 'perimeter_spray', methodInferred: false }] });
      const unconfirmed = buildWhatToExpect({ products: [{ name: 'Demand CS' }] });
      expect(confirmed.lines[0]).not.toMatch(/guarantee|eliminated\b/i);
      expect(unconfirmed.lines[0]).not.toMatch(/guarantee|eliminated\b/i);
    });
  });

  it('one line per class, de-duplicated across products of the same class (two roach-gel product names)', () => {
    const out = buildWhatToExpect({
      products: [
        { name: 'Advion Evolution Cockroach Gel Bait' },
        { name: 'Advion Cockroach Gel Bait' }, // same class — must not double the line
      ],
    });
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toMatch(/gel bait/);
  });

  it('caps to 3 lines in fixed priority order when 5 classes are present', () => {
    const out = buildWhatToExpect({
      products: [
        { name: 'Gentrol IGR' },
        { name: 'Demand CS' }, // pyrethroid
        { name: 'Advion Cockroach Gel Bait' },
        { name: 'Advion Ant Bait Gel' },
        { name: 'Taurus SC' }, // non_repellent
      ],
    });
    expect(out.lines).toHaveLength(3);
    // priority order: non_repellent, ant_bait, roach_gel_bait, pyrethroid, igr
    // — pyrethroid and igr dropped.
    expect(out.lines[0]).toMatch(/non-repellent/);
    expect(out.lines[1]).toMatch(/share it through the colony/);
    expect(out.lines[2]).toMatch(/gel bait for the roaches/);
    expect(out.lines.join(' ')).not.toMatch(/barrier around the outside|breeding cycle/);
  });

  it('never uses guarantee/eliminate language', () => {
    const out = buildWhatToExpect({
      products: [
        { name: 'Taurus SC' }, { name: 'Demand CS' },
        { name: 'Advion Cockroach Gel Bait' }, { name: 'Gentrol IGR' }, { name: 'Advion Ant Bait Gel' },
      ],
    });
    const joined = out.lines.join(' ');
    expect(joined).not.toMatch(/guarantee/i);
    expect(joined).not.toMatch(/eliminated\b/i);
  });
});

// Owner 2026-10-01 (review page v7): the active ingredient, never a brand;
// "eliminates", never "die"/"kill"; every class keeps a line through the
// customer-copy guard.
describe('buildWhatToExpect — owner wording rules 2026-10-01', () => {
  const ALL = [
    { name: 'Taurus SC', targets: ['Ants'], method: 'perimeter_spray', methodInferred: false },
    { name: 'Alpine WSG' },
    { name: 'Atticus Antapex WSG' },
    { name: 'Atticus Talak', method: 'perimeter_spray', methodInferred: false },
    { name: 'Demand CS' },
    { name: 'Onslaught Fastcap' },
    { name: 'Delta Dust' },
    { name: 'Advion Evolution Cockroach Gel Bait' },
    { name: 'Advion Ant Bait Gel' },
    { name: 'Gentrol IGR' },
    { name: 'Tekko Pro IGR' },
  ];

  it.each(ALL.map((p) => [p.name, p]))('%s gets a line with no brand name and no die/kill wording', (_name, product) => {
    const out = buildWhatToExpect({ products: [product] });
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).not.toMatch(/Taurus|Alpine|Antapex|Advion|Talak|Demand|Onslaught|Delta Dust|Gentrol|Tekko/);
    expect(out.lines[0]).not.toMatch(/\b(die|dies|dying|dead|kill\w*)\b/i);
  });

  it('the barrier sentence names only the products recorded outside', () => {
    const out = buildWhatToExpect({ products: [
      { name: 'Atticus Talak', method: 'perimeter_spray', methodInferred: false },
      { name: 'Demand CS' },
    ] });
    expect(out.lines[0]).toMatch(/^We applied a residual bifenthrin barrier around the outside of your home\. Bifenthrin binds/);
    expect(out.lines[0]).not.toMatch(/lambda-cyhalothrin/);
  });

  it('states each growth regulator label\'s own duration', () => {
    // Owner 2026-10-05: Gentrol's label gives 4 months of continuous protection.
    const gentrol = buildWhatToExpect({ products: [{ name: 'Gentrol IGR' }] });
    expect(gentrol.lines[0]).toMatch(/with \(S\)-hydroprene.*Its label gives up to 4 months of continuous protection\.$/);
    expect(gentrol.lines[0]).not.toMatch(/6 months/);
    const tekko = buildWhatToExpect({ products: [{ name: 'Tekko Pro IGR', targets: ['German cockroaches'] }] });
    expect(tekko.lines[0]).toMatch(/with pyriproxyfen and novaluron.*up to 6 months of activity on cockroach nymphs\.$/);
    // Gentrol Complete EC3 (the catalog row since 2026-10-25) names the growth regulator half and states no
    // duration: the 4-month sentence is the Gentrol IGR Concentrate label's.
    const ec3 = buildWhatToExpect({ products: [{ name: 'Gentrol Complete EC3' }] });
    expect(ec3.lines[0]).toMatch(/^We added an insect growth regulator \(IGR\) with \(S\)-hydroprene\. /);
    expect(ec3.lines[0]).not.toMatch(/months/);
    // The figure is for cockroach nymphs: a flea visit never brings up roaches.
    const fleas = buildWhatToExpect({ products: [{ name: 'Tekko Pro IGR', targets: ['Fleas'] }] });
    expect(fleas.lines[0]).not.toMatch(/cockroach|6 months/);
    // Label durations never reach the writer (they are not follow-up windows).
    const plain = buildWhatToExpect({ plain: true, products: [{ name: 'Tekko Pro IGR', targets: ['German cockroaches'] }, { name: 'Delta Dust' }] });
    expect(plain.lines.join(' ')).not.toMatch(/months/);
    // Two growth regulators share one line: no single label's duration.
    for (const order of [
      [{ name: 'Gentrol IGR' }, { name: 'Tekko Pro IGR', targets: ['German cockroaches'] }],
      [{ name: 'Tekko Pro IGR', targets: ['German cockroaches'] }, { name: 'Gentrol IGR' }],
    ]) {
      expect(buildWhatToExpect({ products: order }).lines.join(' ')).not.toMatch(/months/);
    }
    const plainGentrol = buildWhatToExpect({ plain: true, products: [{ name: 'Gentrol IGR' }] });
    expect(plainGentrol.lines.join(' ')).not.toMatch(/months/);
  });

  it('the roach gel line keeps the over-the-counter spray warning from the label', () => {
    const out = buildWhatToExpect({ products: [{ name: 'Advion Evolution Cockroach Gel Bait' }] });
    expect(out.lines[0]).toMatch(/^We placed an indoxacarb gel bait for the roaches\./);
    // No placement claim: the builder reads no area or method.
    expect(out.lines[0]).not.toMatch(/hinges|voids|crack-and-crevice/);
    expect(out.lines[0]).toMatch(/a residual spray contaminates the bait/);
  });
});

describe('buildSpiderExpectation', () => {
  const EAVE_ACTION = ['Swept eaves, window frames, door frames, and lanai'];

  it('returns null with no eave/web/soffit action at all', () => {
    expect(buildSpiderExpectation({ actionLabels: ['Treated exterior perimeter band'], applications: [] })).toBeNull();
  });

  // Owner ruling 2026-09-28 (P1 audit): a spider-targeted product does NOT
  // establish that eaves were treated — the tech may have tagged it while
  // applying it somewhere else entirely. This is the exact required
  // regression test: no recorded action => no spider section, REGARDLESS
  // of any spider-targeted (even pyrethroid-classified) product.
  // Owner 2026-10-05: the regular pest completion form's "Swept eaves and
  // webs" box records exactly this protocol action (scope exterior, no
  // treatment applied). The label it sends must be the protocol's own sweep
  // step and must earn the spider section.
  it('the "Swept eaves and webs" box label is the pest protocol sweep and earns the spider section', () => {
    const protocols = require('../config/protocols.json');
    const label = 'Swept eaves, window frames, door frames, and lanai';
    const visitsWithSweep = protocols.pest.visits.filter((visit) => visit.lineMeta?.[label]);
    expect(visitsWithSweep.length).toBeGreaterThan(0);
    const entry = visitsWithSweep[0].lineMeta[label];
    expect(entry).toMatchObject({ scope: 'exterior', treatmentApplied: false });
    const out = buildSpiderExpectation({
      actionLabels: [label],
      actionEntries: [{ label, scope: entry.scope, treatmentApplied: entry.treatmentApplied }],
      applications: [],
    });
    expect(out.headline).toBe('Spiders');
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
  });

  it('a spider-targeted product WITHOUT a recorded eave/web/soffit action => NO spider section', () => {
    const out = buildSpiderExpectation({
      actionLabels: ['Treated exterior perimeter band'],
      applications: [{ product: { name: 'Demand CS' }, targets: ['spiders'] }],
    });
    expect(out).toBeNull();
  });

  it('action recorded, no spider-labeled pyrethroid residual applied: de-web wording only, no treatment claim', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      applications: [],
    });
    expect(out.headline).toBe('Spiders');
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
    // No treatment/residual claim anywhere in the card.
    expect(out.whatWeDid).not.toMatch(/treated|residual/i);
    expect(out.expectation).not.toMatch(/The residual binds/);
    expect(out.expectation).toMatch(/takes out established harborage/);
    expect(out.nextStep).toBeUndefined();
    // The raw protocol-action label text never leaks into the customer copy.
    expect(out.whatWeDid).not.toMatch(/Swept eaves, window frames, door frames, and lanai/);
  });

  it('a differently-worded web action (no eave named) renders the fixed LOCATION-NEUTRAL de-web sentence, never its own text', () => {
    const out = buildSpiderExpectation({
      actionLabels: ['Internal SKU-4471 cobweb removal — do not quote to customer'],
      applications: [],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from the exterior of your home.');
    expect(out.whatWeDid).not.toMatch(/SKU-4471/);
    expect(out.whatWeDid).not.toMatch(/eaves/);
  });

  // codex P2 2026-09-28 round 5: the canonical exterior action opens the
  // section (it is a web action) but places the work nowhere in particular,
  // so the eaves are never named.
  it('the canonical "Removed accessible webs from the recorded exterior areas." action: section renders, wording is location-neutral', () => {
    const out = buildSpiderExpectation({
      actionLabels: ['Removed accessible webs from the recorded exterior areas.'],
      actionEntries: [{ label: 'Removed accessible webs from the recorded exterior areas.', treatmentApplied: false }],
      applications: [],
    });
    expect(out).not.toBeNull();
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from the exterior of your home.');
    expect(out.whatWeDid).not.toMatch(/eaves|entry points/);
    expect(out.expectation).toMatch(/takes out established harborage/);
  });

  it('a generic web action plus a TREATED generic web entry (no eave named anywhere) never earns the eave residual wording', () => {
    const out = buildSpiderExpectation({
      actionLabels: ['Removed accessible webs from the recorded exterior areas.'],
      actionEntries: [{ label: 'Treated webs on exterior surfaces', treatmentApplied: true }],
      applications: [{ product: { name: 'Demand CS' }, targets: ['spiders'] }],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from the exterior of your home.');
    expect(out.expectation).not.toMatch(/The residual binds/);
  });

  // P1-C fix (owner ruling 2026-09-28, P1 audit round 2): a spider-targeted
  // pyrethroid applied ANYWHERE is not evidence the EAVES were treated —
  // the sweep-only eave action alone (treatmentApplied: false) must not be
  // combined with an unrelated product's spider tag to claim a residual is
  // present. This is the exact false-positive the fix closes: NO area
  // evidence tying the product to the eaves, and NO separately-recorded
  // eave TREATMENT (only the sweep) => de-web wording, never combined.
  it('spider-targeted pyrethroid applied with NO location evidence tying it to the eaves: de-web wording only (no false residual credit)', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'] }],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
    expect(out.expectation).not.toMatch(/The residual binds/);
  });

  it('action recorded AND a spider-labeled pyrethroid residual applied WITH its own application area naming eaves/soffit: combined wording', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'], applicationArea: 'Eaves / soffit' }],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs, then applied a residual insecticide to the eaves and entry points where spiders build.');
    expect(out.expectation).toMatch(/The residual binds/);
    expect(out.expectation).toMatch(/thins out over the next few weeks/);
    expect(out.nextStep).toBeUndefined();
  });

  it('the OTHER real controlled eave chip, "Eaves / soffits" (plural), also earns the combined wording', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'], applicationArea: 'Eaves / soffits' }],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs, then applied a residual insecticide to the eaves and entry points where spiders build.');
  });

  // codex P1 2026-09-29 (pre-push audit round 3): eave/soffit area evidence
  // resolves by EXACT controlled-chip key, never a substring match. Neither
  // the controlled INTERIOR chip "Interior entry points" nor an
  // eave-sounding but uncontrolled free-text string may stand in for the
  // real "Eaves / soffit(s)" chip(s).
  it('the controlled INTERIOR chip "Interior entry points" is not eave/soffit evidence (no false residual credit)', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'], applicationArea: 'Interior entry points' }],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
  });

  it('an eave-sounding but uncontrolled free-text area does not qualify as eave/soffit evidence', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'], applicationArea: 'Cleaned out the eaves and gutters' }],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
  });

  it('action recorded AND a spider-labeled pyrethroid residual applied, AND the visit separately recorded a genuine (treatmentApplied: true) eave action: combined wording', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      actionEntries: [{ label: 'Treated eaves and soffit with residual', treatmentApplied: true }],
      applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'] }], // no area of its own
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs, then applied a residual insecticide to the eaves and entry points where spiders build.');
    expect(out.expectation).toMatch(/The residual binds/);
  });

  it('a SWEEP-only actionEntries (treatmentApplied: false) does NOT count as eave-treatment evidence', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      actionEntries: [{ label: EAVE_ACTION[0], treatmentApplied: false }],
      applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'] }],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
  });

  it('action recorded, a spider-targeted product applied but it is NOT pyrethroid-classified: still de-web only (no false residual credit)', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      applications: [{ product: { name: 'Taurus SC' }, targets: ['spiders'], applicationArea: 'Eaves / soffit' }], // non_repellent, not pyrethroid
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
  });

  it('action recorded, a pyrethroid product applied but NOT targeted for spiders: still de-web only', () => {
    const out = buildSpiderExpectation({
      actionLabels: EAVE_ACTION,
      applications: [{ product: { name: 'Demand CS' }, targets: ['ants'], applicationArea: 'Eaves / soffit' }],
    });
    expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
  });

  // codex P2 #5137 deferred finding b: "Completed the recorded eave and
  // soffit service." (client/src/lib/service-completion-choices.js's
  // "serviced-eaves" choice) names the eaves but records no web-removal
  // work at all — it matched SPIDER_ACTION_RE (and so opened the section)
  // purely because it contains "eave"/"soffit". Selecting it alone must no
  // longer produce "We knocked down webs around the eaves and entry
  // points." with nothing to back up that webs were ever touched.
  describe('a location-only eave-service action records no web removal (codex P2 deferred finding b, #5137)', () => {
    const EAVE_SERVICE_ONLY = ['Completed the recorded eave and soffit service.'];

    it('no card at all — no residual, no web-removal wording of any kind', () => {
      const out = buildSpiderExpectation({ actionLabels: EAVE_SERVICE_ONLY, applications: [] });
      expect(out).toBeNull();
    });

    it('still no card even with a spider-labeled pyrethroid residual applied at the eaves — the "knocked down webs" claim needs web-removal evidence, not just a treatment', () => {
      const out = buildSpiderExpectation({
        actionLabels: EAVE_SERVICE_ONLY,
        applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'], applicationArea: 'Eaves / soffit' }],
      });
      expect(out).toBeNull();
    });

    it('paired with an actual web-removal action ("removed-webs"), the section renders with the eave-named wording as before', () => {
      const out = buildSpiderExpectation({
        actionLabels: [...EAVE_SERVICE_ONLY, 'Removed accessible webs from the recorded exterior areas.'],
        applications: [],
      });
      expect(out).not.toBeNull();
      expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
    });

    it('the protocol library\'s "Swept eaves, window frames, door frames, and lanai" action still counts as web-removal evidence (sweeping IS the act)', () => {
      const out = buildSpiderExpectation({
        actionLabels: ['Swept eaves, window frames, door frames, and lanai'],
        applications: [],
      });
      expect(out).not.toBeNull();
      expect(out.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
    });
  });

  it('never guarantees a result, in either combo', () => {
    const combos = [
      buildSpiderExpectation({ actionLabels: EAVE_ACTION, applications: [] }),
      buildSpiderExpectation({
        actionLabels: EAVE_ACTION,
        applications: [{ product: { name: 'Onslaught Fastcap' }, targets: ['spiders'], applicationArea: 'Eaves / soffit' }],
      }),
    ];
    for (const out of combos) {
      expect(out.expectation).not.toMatch(/guarantee/i);
    }
  });
});

describe('buildPestExpectations — composition', () => {
  it('returns null when spiders and what-to-expect are both null (no data)', () => {
    expect(buildPestExpectations({ applications: [], actionLabels: [] })).toBeNull();
  });

  it('composes both from realistic applications shape', () => {
    const out = buildPestExpectations({
      applications: [
        { product: { name: 'Taurus SC', active_ingredient: 'Fipronil', category: 'insecticide', moa_group: null, rainfast_minutes: null }, targets: ['ants'] },
      ],
      actionLabels: ['Swept eaves, window frames, door frames, and lanai'],
    });
    // The rain key was removed for good (owner 2026-10-05).
    expect(out).not.toHaveProperty('rain');
    // Action recorded, but the only applied product is Taurus SC (targeted
    // for ants, not spiders, and non_repellent-classified anyway) => de-web
    // wording, not the combined/residual wording.
    expect(out.spiders.headline).toBe('Spiders');
    expect(out.spiders.whatWeDid).toBe('We swept webs and any egg sacs from your eaves and entry points.');
    expect(out.whatToExpect.lines[0]).toMatch(/non-repellent/);
  });
});

describe('buildPestExpectations — child keys present only with content (codex P0 #5137 r6)', () => {
  it('nothing → null, never an object of nulls', () => {
    expect(buildPestExpectations({ applications: [] })).toBeNull();
  });
});

