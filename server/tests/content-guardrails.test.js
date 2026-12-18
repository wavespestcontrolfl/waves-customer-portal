// The SERVICE_HUB_LINKS drift guard below loads content-brief-builder, which
// pulls in db/logger at module scope — mock both so this stays a pure unit
// suite (nothing else here touches them).
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const guardrails = require('../services/content/content-guardrails');

describe('content-guardrails', () => {
  test('hardcoded price without calculator framing is P0', () => {
    const r = guardrails.evaluate({ body: 'Our pest control is just $49 per month for most homes.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });

  test('price near calculator/quote framing is allowed', () => {
    const r = guardrails.evaluate({ body: 'Pricing varies by home — use our calculator for an instant $ estimate.' }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE')).toBe(false);
  });

  test('regulatory fine amounts are not treated as service prices', () => {
    const r = guardrails.evaluate({
      body: '### Penalties and Fines\n\nCivil infractions can carry fines up to $500 per violation under the county ordinance.',
    }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE')).toBe(false);
    expect(r.pass).toBe(true);
  });

  test('service prices near ordinance language still block', () => {
    const r = guardrails.evaluate({
      body: 'Ordinance violations can be confusing. Our lawn treatment plan is $99 per month for most homes.',
    }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });

  test('service prices near fine wording still block', () => {
    const r = guardrails.evaluate({
      body: 'Fines can be stressful. Our lawn treatment plan is $99 per month for most homes.',
    }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });

  test('service prices before later fine wording still block', () => {
    const r = guardrails.evaluate({
      body: 'Our lawn treatment plan is $99 per month and helps avoid county fines.',
    }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });

  test('generic customer penalties still block as prices', () => {
    const r = guardrails.evaluate({
      body: 'Our cancellation penalty is $50 if the visit is cancelled after arrival.',
    }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });

  test('customer penalties still block near county wording', () => {
    const r = guardrails.evaluate({
      body: 'County rules are complicated. Our cancellation penalty is $50 if the visit is cancelled after arrival.',
    }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });

  test('literal brand on a multi-domain page is a P0 leak', () => {
    const r = guardrails.evaluate({
      body: 'Waves Pest Control keeps your home pest-free.',
      frontmatter: { domains: ['bradentonflpestcontrol.com'] },
    }, {});
    expect(r.findings.some((f) => f.code === 'BRAND_TOKEN_LEAK' && f.severity === 'P0')).toBe(true);
  });

  test('literal brand on a hub-only page (no domains) is allowed', () => {
    const r = guardrails.evaluate({
      body: 'Waves Pest Control keeps your home pest-free.',
      frontmatter: {},
    }, {});
    expect(r.findings.some((f) => f.code === 'BRAND_TOKEN_LEAK')).toBe(false);
  });

  test('literal brand on a sole-hub-domain page is allowed (not treated as multi-domain)', () => {
    // The legacy/default blog target_sites is just the hub; that must count as
    // hub-only, not a spoke/multi-domain publish.
    const r = guardrails.evaluate({
      body: 'Waves Pest Control keeps your home pest-free.',
      frontmatter: { domains: ['wavespestcontrol.com'] },
    }, {});
    expect(r.findings.some((f) => f.code === 'BRAND_TOKEN_LEAK')).toBe(false);
  });

  test('literal brand still leaks when the hub is bundled with a spoke domain', () => {
    const r = guardrails.evaluate({
      body: 'Waves Pest Control keeps your home pest-free.',
      frontmatter: { domains: ['wavespestcontrol.com', 'bradentonflpestcontrol.com'] },
    }, {});
    expect(r.findings.some((f) => f.code === 'BRAND_TOKEN_LEAK' && f.severity === 'P0')).toBe(true);
  });

  test('refresh: live domains passed via opts catch a leak the draft frontmatter hides', () => {
    // Refresh draft carries no domains (frozen from live page); caller passes
    // the live page's domains explicitly.
    const r = guardrails.evaluate(
      { body: 'Waves Pest Control keeps your home pest-free.', frontmatter: {} },
      { domains: ['bradentonflpestcontrol.com'] },
    );
    expect(r.findings.some((f) => f.code === 'BRAND_TOKEN_LEAK' && f.severity === 'P0')).toBe(true);
  });

  test('brand-token leak hiding only in editable meta is caught for a multi-domain refresh', () => {
    const r = guardrails.evaluate(
      { body: 'Local, reliable pest control for your home.', frontmatter: { metaTitle: 'Waves Pest Control — Venice FL' } },
      { domains: ['veniceflpestcontrol.com'] },
    );
    expect(r.findings.some((f) => f.code === 'BRAND_TOKEN_LEAK' && f.severity === 'P0')).toBe(true);
  });

  test('hardcoded price hiding only in metaDescription is caught', () => {
    const r = guardrails.evaluate(
      { body: 'Local, reliable pest control for your home.', frontmatter: { metaDescription: 'Pest control from $49/month in Venice.' } },
      {},
    );
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });

  test('FAQ section on a blocked service is P0', () => {
    const r = guardrails.evaluate({ body: '## FAQ\nQ: Do you handle rats?' }, { service: 'rodent' });
    expect(r.findings.some((f) => f.code === 'FAQ_BLOCKED_SERVICE' && f.severity === 'P0')).toBe(true);
  });

  test('FAQ section on an allowed service is fine', () => {
    const r = guardrails.evaluate({ body: '## FAQ\nQ: When is the blackout?' }, { service: 'lawn-care' });
    expect(r.findings.some((f) => f.code === 'FAQ_BLOCKED_SERVICE')).toBe(false);
    expect(r.pass).toBe(true);
  });

  test.each(['Rodents', 'Bed Bugs', 'Cockroaches', 'Spiders', 'Termites', 'Lawn Pests'])(
    'FAQ on a blocked service matches the legacy display tag "%s"',
    (tag) => {
      const r = guardrails.evaluate({ body: '## Frequently Asked Questions\nQ: ...' }, { service: tag });
      expect(r.findings.some((f) => f.code === 'FAQ_BLOCKED_SERVICE' && f.severity === 'P0')).toBe(true);
    },
  );

  test('FAQ on an allowed display tag (Mosquitoes/Ants) is still fine', () => {
    for (const tag of ['Mosquitoes', 'Ants', 'Pest Control']) {
      const r = guardrails.evaluate({ body: '## FAQ\nQ: ...' }, { service: tag });
      expect(r.findings.some((f) => f.code === 'FAQ_BLOCKED_SERVICE')).toBe(false);
    }
  });

  test('FAQ check evaluates ALL service fields — blocked topic on tag while category is broad', () => {
    // [category, tag] — category is the non-blocked broad value, tag is blocked.
    const r = guardrails.evaluate({ body: '## Frequently Asked Questions\nQ: ...' }, { service: ['pest-control', 'Rodents'] });
    expect(r.findings.some((f) => f.code === 'FAQ_BLOCKED_SERVICE' && f.severity === 'P0')).toBe(true);
  });

  test('FAQ check with array of only-allowed services passes', () => {
    const r = guardrails.evaluate({ body: '## FAQ\nQ: ...' }, { service: ['pest-control', 'Mosquitoes'] });
    expect(r.findings.some((f) => f.code === 'FAQ_BLOCKED_SERVICE')).toBe(false);
  });

  test('keyword stuffing is a P2 warning (non-blocking)', () => {
    const kw = 'pest control sarasota';
    const body = (`${kw} `).repeat(20) + 'filler '.repeat(40);
    const r = guardrails.evaluate({ body }, { primaryKeyword: kw });
    expect(r.findings.some((f) => f.code === 'KEYWORD_STUFFING' && f.severity === 'P2')).toBe(true);
    expect(r.pass).toBe(true); // P2 doesn't block
  });

  test('clean body passes', () => {
    const r = guardrails.evaluate({
      body: 'Ghost ants are common in Sarasota during the rainy season. Use our calculator for pricing.',
      frontmatter: {},
    }, { service: 'pest-control', primaryKeyword: 'ghost ants' });
    expect(r.pass).toBe(true);
    expect(r.findings).toHaveLength(0);
  });
});

// isFaqBlockedService is the exported single source of truth the GENERATOR
// side (blog-writer prompt, writer-agent-config) and content-quality-gate
// condition on. It must match exactly what faqBlockedFinding enforces at
// publish — same blocklist, same normalization.
describe('isFaqBlockedService (exported policy helper)', () => {
  test('is exported alongside FAQ_BLOCKED_SERVICES', () => {
    expect(typeof guardrails.isFaqBlockedService).toBe('function');
    expect(guardrails.FAQ_BLOCKED_SERVICES instanceof Set).toBe(true);
  });

  test('returns true for every id on the blocklist', () => {
    for (const id of guardrails.FAQ_BLOCKED_SERVICES) {
      expect(guardrails.isFaqBlockedService(id)).toBe(true);
    }
  });

  test('matches display-cased plural blog tags (same normalization as the publish guard)', () => {
    for (const tag of ['Rodents', 'Termites', 'Spiders', 'Bed Bugs', 'Cockroaches', 'Wasps']) {
      expect(guardrails.isFaqBlockedService(tag)).toBe(true);
    }
  });

  test('returns false for non-blocked services/tags', () => {
    for (const value of ['Mosquitoes', 'Ants', 'Fleas & Ticks', 'Lawn Disease', 'Pest Control', 'pest', 'pest-control', 'Lawn Care', 'lawn-care', '', null, undefined]) {
      expect(guardrails.isFaqBlockedService(value)).toBe(false);
    }
  });

  // blog-writer's normalizeTag collapses raw topics into canonical display
  // tags; "Roaches" and "Stinging Insects" do NOT reduce to their blocked ids
  // (cockroach, wasp) via lowercase/de-pluralize alone, so they need explicit
  // aliases. Without them, a cockroach/wasp post got the FAQ-required prompt
  // AND bypassed the publish-time FAQ_BLOCKED_SERVICE guard.
  test('matches canonical blog tags via the alias map (Roaches→cockroach, Stinging Insects→wasp)', () => {
    for (const tag of ['Roaches', 'roaches', 'roach', 'Stinging Insects', 'stinging insects', 'stinging-insects', 'Palmetto Bug']) {
      expect(guardrails.isFaqBlockedService(tag)).toBe(true);
    }
  });

  test('named lawn pests resolve to the blocked lawn-pest id (Chinch Bugs, Sod Webworms, Mole Crickets, Grubs, Armyworms)', () => {
    for (const tag of ['Chinch Bugs', 'chinch-bug', 'Sod Webworms', 'Mole Crickets', 'grubs', 'Armyworms']) {
      expect(guardrails.isFaqBlockedService(tag)).toBe(true);
    }
    // Every alias targets a real blocklist id.
    for (const target of guardrails.BLOCKED_SERVICE_ALIASES.values()) {
      expect(guardrails.FAQ_BLOCKED_SERVICES.has(target)).toBe(true);
    }
  });

  test('every canonical blog tag whose service is blocked resolves as blocked', () => {
    // BLOG_TAGS (blog-writer) ∩ FAQ-blocked services — every canonical-tag
    // form of a blocked service must be covered, alias or normalization.
    for (const tag of ['Roaches', 'Rodents', 'Termites', 'Spiders', 'Bed Bugs', 'Stinging Insects', 'Lawn Pests']) {
      expect(guardrails.isFaqBlockedService(tag)).toBe(true);
    }
  });

  test('publish-time FAQ_BLOCKED_SERVICE guard fires for canonical tags too', () => {
    for (const tag of ['Roaches', 'Stinging Insects']) {
      const r = guardrails.evaluate(
        { body: '## Frequently Asked Questions\nQ: ...' },
        { service: ['pest-control', tag] }, // publishAstro's [category, tag] form
      );
      expect(r.pass).toBe(false);
      expect(r.findings.some((f) => f.code === 'FAQ_BLOCKED_SERVICE' && f.severity === 'P0')).toBe(true);
    }
  });

  test('alias map only fires on whole normalized values, not substrings', () => {
    for (const value of ['approach', 'approaches', 'roach-motel-review-guide', 'wasp-free lawn care']) {
      expect(guardrails.isFaqBlockedService(value)).toBe(false);
    }
  });

  test('accepts the [category, tag] array form publishAstro uses', () => {
    expect(guardrails.isFaqBlockedService(['pest-control', 'Rodents'])).toBe(true);
    expect(guardrails.isFaqBlockedService(['pest-control', 'Mosquitoes'])).toBe(false);
  });

  test('agrees with the publish-time FAQ_BLOCKED_SERVICE finding for every blocklist id', () => {
    for (const id of guardrails.FAQ_BLOCKED_SERVICES) {
      const r = guardrails.evaluate({ body: '## Frequently Asked Questions\nQ: ...' }, { service: id });
      expect(r.findings.some((f) => f.code === 'FAQ_BLOCKED_SERVICE' && f.severity === 'P0')).toBe(true);
    }
  });
});

describe('hardcoded price: comma-grouped and single-digit amounts (regression)', () => {
  test('comma-grouped price is P0 — "$1,200" previously produced no finding at all', () => {
    const r = guardrails.evaluate({ body: 'A termite bond costs $1,200 per year with no exceptions.' }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });
  test('five-figure comma price and "dollars" word form are P0', () => {
    expect(guardrails.findHardcodedPrice('Full tenting runs $12,500 for large homes.')).toBe('$12,500');
    expect(guardrails.findHardcodedPrice('Expect to pay 1,200 dollars up front.')).toBe('1,200 dollars');
  });
  test('single-digit price is P0 — "$9" previously slipped the 2-digit minimum', () => {
    const r = guardrails.evaluate({ body: 'The bait stations cost $9 each at the store.' }, {});
    expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
  });
  test('comma-grouped amounts keep the calculator and regulatory exemptions', () => {
    expect(guardrails.findHardcodedPrice('Use our calculator — most quotes land near $1,200 depending on home size.')).toBe(null);
    expect(guardrails.findHardcodedPrice('The county ordinance carries fines of up to $1,000 per violation.')).toBe(null);
  });
  test('findHardcodedPrice is exported for the seo-completion gate (single-sourced policy)', () => {
    expect(typeof guardrails.findHardcodedPrice).toBe('function');
    expect(guardrails.findHardcodedPrice('no price talk here')).toBe(null);
  });
});

describe('brand-token leak: case-insensitive (regression)', () => {
  const spokeDomains = ['sarasotaflpestcontrol.com'];
  test('ALL-CAPS and lowercase brand leak on a spoke like the canonical casing', () => {
    for (const brand of ['WAVES PEST CONTROL', 'waves pest control', 'Waves Pest Control']) {
      const r = guardrails.evaluate({ body: `${brand} treats homes here.` }, { domains: spokeDomains });
      expect(r.findings.some((f) => f.code === 'BRAND_TOKEN_LEAK' && f.severity === 'P0')).toBe(true);
    }
  });
  test('hub-anchor exemption still applies regardless of casing', () => {
    const body = 'Backed by [waves pest control in Sarasota](https://www.wavespestcontrol.com/pest-control-sarasota-fl/).';
    const r = guardrails.evaluate({ body }, { domains: spokeDomains });
    expect(r.findings.some((f) => f.code === 'BRAND_TOKEN_LEAK')).toBe(false);
  });
});

describe('outbound-link gate (DISALLOWED_EXTERNAL_LINK)', () => {
  test('an off-fleet absolute link is P0 — the injected-spam-backlink shape', () => {
    const r = guardrails.evaluate({ body: 'Read [this guide](https://evil-seo.example/buy-links) for more.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
  test('hub, spoke, and relative internal links are allowed', () => {
    const body = [
      'See [the hub](https://www.wavespestcontrol.com/pest-library/),',
      'the spoke at https://sarasotaflpestcontrol.com/blog/x/,',
      'and [pricing](/pest-control-calculator/).',
    ].join(' ');
    const r = guardrails.evaluate({ body }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
  test('a spam URL hiding in editable meta is scanned too', () => {
    const r = guardrails.evaluate({
      body: 'Clean body copy.',
      frontmatter: { meta_description: 'Best tips — see https://spam.example/x for more.' },
    }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
  test('executable schemes and protocol-relative URLs are P0', () => {
    expect(guardrails.evaluate({ body: '<a href="javascript:alert(1)">x</a>' }, {}).pass).toBe(false);
    expect(guardrails.evaluate({ body: 'Load from //cdn.evil.example/x.js today.' }, {}).pass).toBe(false);
  });
  test('mailto: only allows the business domain', () => {
    expect(guardrails.evaluate({ body: 'Email [us](mailto:info@wavespestcontrol.com).' }, {}).findings
      .some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
    expect(guardrails.evaluate({ body: 'Email [me](mailto:bob@gmail.com).' }, {}).findings
      .some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
  test('prose slashes and path fragments do not trip the protocol-relative check', () => {
    const r = guardrails.evaluate({ body: 'Rates vary and//or depend on size; see src//content notes.' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
  test('CONTENT_ALLOWED_LINK_DOMAINS extends the allowlist without a deploy', () => {
    const prev = process.env.CONTENT_ALLOWED_LINK_DOMAINS;
    process.env.CONTENT_ALLOWED_LINK_DOMAINS = 'approved-reference.example';
    try {
      const r = guardrails.evaluate({ body: 'Per [approved reference](https://approved-reference.example/research) research.' }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
      const r2 = guardrails.evaluate({ body: 'Per [somewhere](https://other.example/) instead.' }, {});
      expect(r2.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.CONTENT_ALLOWED_LINK_DOMAINS;
      else process.env.CONTENT_ALLOWED_LINK_DOMAINS = prev;
    }
  });
});

describe('affiliate-link gate (owner monetization pilot 2026-08-31, registry/component model)', () => {
  const { mkdtempSync, writeFileSync } = require('node:fs');
  const { join } = require('node:path');
  const os = require('node:os');
  const registry = require('../../packages/affiliate-registry');

  const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10);
  const PRODUCTS = [
    { product_id: 'rain-gauge', status: 'active', risk_class: 'green', merchant: 'amazon',
      approved_affiliate_url: 'https://www.amazon.com/dp/B000TEST01?tag=wavespest-20',
      plain_url: 'https://www.amazon.com/dp/B000TEST01',
      allowed_post_types: ['protocol', 'seasonal'], allowed_placements: ['primary-rec', 'alt-rec'], owner_approved_at: iso(10) },
    { product_id: 'ant-bait', status: 'active', risk_class: 'yellow', merchant: 'solutions',
      approved_affiliate_url: 'https://www.solutionsstores.com/test-bait?aff=waves',
      allowed_post_types: ['protocol'], allowed_placements: ['primary-rec'], owner_approved_at: iso(10),
      epa_reg_number: '12345-67', label_url: 'https://www.solutionsstores.com/label.pdf',
      florida_registration_verified_at: iso(10), label_reviewed_at: iso(10) },
    { product_id: 'stale-dunks', status: 'active', risk_class: 'yellow', merchant: 'solutions',
      approved_affiliate_url: 'https://www.solutionsstores.com/test-dunks?aff=waves',
      allowed_post_types: ['protocol'], allowed_placements: ['primary-rec'], owner_approved_at: iso(400),
      epa_reg_number: '765-43', label_url: 'https://www.solutionsstores.com/dunks-label.pdf',
      florida_registration_verified_at: iso(400), label_reviewed_at: iso(400) },
    { product_id: 'pro-termiticide', status: 'prohibited', risk_class: 'red', merchant: 'solutions' },
    { product_id: 'old-trap', status: 'paused', risk_class: 'green', merchant: 'amazon',
      approved_affiliate_url: 'https://www.amazon.com/dp/B000TEST02?tag=wavespest-20',
      allowed_post_types: ['protocol'], allowed_placements: ['primary-rec'], owner_approved_at: iso(90) },
    { product_id: 'bad-amazon', status: 'active', risk_class: 'green', merchant: 'amazon',
      approved_affiliate_url: 'https://amzn.to/short',
      allowed_post_types: ['protocol'], allowed_placements: ['primary-rec'], owner_approved_at: iso(10) },
  ];

  let registryPath;
  beforeAll(() => {
    registryPath = join(mkdtempSync(join(os.tmpdir(), 'affreg-')), 'registry.json');
    writeFileSync(registryPath, JSON.stringify({ version: 1, products: PRODUCTS }));
  });

  // gate: 'true' (default) or '' — an empty value is the OFF/dark posture
  // (deleting vs '' is equivalent to gateEnvValue). NOTE: an explicit
  // `gate: undefined` would re-trigger the destructuring default, so OFF
  // tests pass '' — never undefined.
  const withAffiliateEnv = (fn, { gate = 'true', path } = {}) => {
    const prev = { gate: process.env.GATE_AFFILIATE_LINKS, path: process.env.AFFILIATE_REGISTRY_PATH };
    process.env.GATE_AFFILIATE_LINKS = gate;
    process.env.AFFILIATE_REGISTRY_PATH = path || registryPath;
    registry._resetCache();
    try { return fn(); } finally {
      if (prev.gate === undefined) delete process.env.GATE_AFFILIATE_LINKS;
      else process.env.GATE_AFFILIATE_LINKS = prev.gate;
      if (prev.path === undefined) delete process.env.AFFILIATE_REGISTRY_PATH;
      else process.env.AFFILIATE_REGISTRY_PATH = prev.path;
      registry._resetCache();
    }
  };

  const link = (product) => `<AffiliateLink product="${product}" placement="primary-rec">the product</AffiliateLink>`;
  const goodBody = (product = 'rain-gauge') => `How much water your sprinklers put out is measurable.\n\n## Measuring output\n\nStart with a [free quote](/quote/) if the lawn already shows stress. For DIY measurement, ${link(product)} works well.`;
  const fm = (over = {}) => ({ disclosure: { type: 'affiliate' }, post_type: 'protocol', ...over });
  const affiliateCodes = (r) => r.findings.filter((f) => /AFFILIATE|PESTICIDE_LINK|SERVICE_CTA_MISSING/.test(f.code)).map((f) => `${f.severity}:${f.code}`);

  test('dark by default: gate unset ⇒ every AffiliateLink is P0 UNREGISTERED (and the component is still uncataloged)', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({ body: goodBody(), frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toEqual(['P0:UNREGISTERED_AFFILIATE_LINK']);
      // AffiliateLink is cataloged now (astro #503 shipped the renderer) —
      // the gate alone keeps the lane dark.
      expect(r.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(false);
    }, { gate: '' });
  });

  test('the kill switch is EXACT: GATE_AFFILIATE_LINKS=1 / on stay dark (Codex r4 P1)', () => {
    for (const v of ['1', 'on', 'TRUE', 'yes']) {
      withAffiliateEnv(() => {
        const r = guardrails.evaluate({ body: goodBody(), frontmatter: fm() }, { targetIsBlog: true });
        expect(affiliateCodes(r)).toEqual(['P0:UNREGISTERED_AFFILIATE_LINK']);
      }, { gate: v });
    }
  });

  test('gate on + active product + disclosure + eligible post_type + service CTA ⇒ no affiliate findings', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({ body: goodBody(), frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toEqual([]);
    });
  });

  test('a code-fenced or commented <AffiliateLink> is not a rendered component (astro counting-view parity)', () => {
    withAffiliateEnv(() => {
      const fenced = 'Intro.\n\n## Sec\n\n```mdx\n<AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>\n```\n\n{/* <AffiliateLink product="rain-gauge" placement="primary-rec">y</AffiliateLink> */}\n\nplain prose.';
      const r = guardrails.evaluate({ body: fenced, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toEqual([]);
      // An expression-wrapped one still counts (it renders) — dark gate ⇒ P0.
      const expr = `Intro.\n\n## Sec\n\n[quote](/quote/)\n\n{true && ${link('rain-gauge')}}`;
      expect(affiliateCodes(guardrails.evaluate({ body: expr, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:UNREGISTERED_AFFILIATE_LINK');
      expect(guardrails._internals.collectAffiliateLinkTags(expr)).toHaveLength(1);
    }, { gate: '' });
  });

  test('raw tracking URLs stay DISALLOWED_EXTERNAL_LINK — the component is the ONLY path (no bypass)', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({
        body: 'Buy [it](https://www.amazon.com/dp/B000TEST01?tag=wavespest-20) today.',
        frontmatter: fm(),
      }, { targetIsBlog: true });
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    });
  });

  test('citation allowances never bypass the raw-URL ban: a tagged retailer URL as a required source or on an allowed domain is still P0 (Codex r3 P1)', () => {
    withAffiliateEnv(() => {
      const url = 'https://www.amazon.com/dp/B000TEST01?tag=wavespest-20';
      const asSource = guardrails.evaluate({ body: `See [it](${url}).`, frontmatter: fm() }, { targetIsBlog: true, requiredSourceUrls: [url] });
      expect(asSource.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
      const prev = process.env.CONTENT_ALLOWED_LINK_DOMAINS;
      process.env.CONTENT_ALLOWED_LINK_DOMAINS = 'amazon.com';
      try {
        const onDomain = guardrails.evaluate({ body: `See [it](${url}).`, frontmatter: fm() }, { targetIsBlog: true });
        expect(onDomain.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
        // …while an untagged, non-registry page on that domain keeps the allowance.
        const plain = guardrails.evaluate({ body: 'See [it](https://www.amazon.com/gp/help/customer/display.html).', frontmatter: fm() }, { targetIsBlog: true });
        expect(plain.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
      } finally {
        if (prev === undefined) delete process.env.CONTENT_ALLOWED_LINK_DOMAINS;
        else process.env.CONTENT_ALLOWED_LINK_DOMAINS = prev;
      }
    });
  });

  test('non-blog targets never resolve products — UNREGISTERED on a service page', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({ body: goodBody(), frontmatter: fm() }, { targetIsBlog: false });
      expect(affiliateCodes(r)).toContain('P0:UNREGISTERED_AFFILIATE_LINK');
    });
  });

  test('undisclosed ⇒ P0 AFFILIATE_LINK_WITHOUT_DISCLOSURE; disclosure type affiliate clears it', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({ body: goodBody(), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toContain('P0:AFFILIATE_LINK_WITHOUT_DISCLOSURE');
      const ok = guardrails.evaluate({ body: goodBody(), frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(ok)).toEqual([]);
      // EXACT type only — free text naming a commission is not a disclosure
      // the renderer emits ("we receive no commission" would pass a keyword
      // test; pre-push Codex r1 P1).
      const textOnly = guardrails.evaluate({ body: goodBody(), frontmatter: fm({ disclosure: { type: 'regulatory', text: 'Some links earn Waves a commission.' } }) }, { targetIsBlog: true });
      expect(affiliateCodes(textOnly)).toContain('P0:AFFILIATE_LINK_WITHOUT_DISCLOSURE');
      // EXACT compare, both directions (astro biconditional — Codex #3646 r10):
      // case variants and padding render nothing astro-side...
      for (const type of ['Affiliate', ' affiliate ', 'AFFILIATE']) {
        const r2 = guardrails.evaluate({ body: goodBody(), frontmatter: fm({ disclosure: { type } }) }, { targetIsBlog: true });
        expect(affiliateCodes(r2)).toContain('P0:AFFILIATE_LINK_WITHOUT_DISCLOSURE');
      }
      // ...and a declared affiliate disclosure with NO links is the reverse blocker.
      const orphan = guardrails.evaluate({ body: 'Plain prose.\n\n## Section\n\nNo products here.', frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(orphan)).toContain('P0:AFFILIATE_DISCLOSURE_WITHOUT_LINKS');
      const noDisc = guardrails.evaluate({ body: 'Plain prose.\n\n## Section\n\nNo products here.', frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true });
      expect(affiliateCodes(noDisc)).toEqual([]);
    });
  });

  test('affiliate posts are hub-only: declared domains/tracking.domains ⇒ P0 AFFILIATE_POST_NOT_HUB_ONLY (Codex #3646 r10)', () => {
    withAffiliateEnv(() => {
      const spoke = guardrails.evaluate({ body: goodBody(), frontmatter: fm({ domains: ['bradentonpestcontrol.com'] }) }, { targetIsBlog: true });
      expect(affiliateCodes(spoke)).toContain('P0:AFFILIATE_POST_NOT_HUB_ONLY');
      const tracked = guardrails.evaluate({ body: goodBody(), frontmatter: fm({ tracking: { domains: ['bradentonpestcontrol.com'] } }) }, { targetIsBlog: true });
      expect(affiliateCodes(tracked)).toContain('P0:AFFILIATE_POST_NOT_HUB_ONLY');
      // Empty arrays declare nothing; a domainless affiliate post stays clean.
      const clean = guardrails.evaluate({ body: goodBody(), frontmatter: fm({ domains: [], tracking: { domains: [] } }) }, { targetIsBlog: true });
      expect(affiliateCodes(clean)).toEqual([]);
      // Domains without affiliate links are the ordinary (non-affiliate) case.
      const plain = guardrails.evaluate({ body: 'Prose.\n\n## Section\n\nNothing linked.', frontmatter: { post_type: 'protocol', domains: ['bradentonpestcontrol.com'] } }, { targetIsBlog: true });
      expect(affiliateCodes(plain)).toEqual([]);
    });
  });

  test('an AffiliateLink in editable meta is P0 AFFILIATE_LINK_IN_META', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({
        body: goodBody(),
        frontmatter: fm({ meta_description: `Deals: ${link('rain-gauge')} today.` }),
      }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toContain('P0:AFFILIATE_LINK_IN_META');
    });
  });

  test('prohibited/red product ⇒ P0 PROHIBITED_AFFILIATE_PRODUCT', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({ body: goodBody('pro-termiticide'), frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toContain('P0:PROHIBITED_AFFILIATE_PRODUCT');
    });
  });

  test('paused and structurally-invalid rows ⇒ P0 INACTIVE_OR_EXPIRED_AFFILIATE_PRODUCT', () => {
    withAffiliateEnv(() => {
      for (const id of ['old-trap', 'bad-amazon']) {
        const r = guardrails.evaluate({ body: goodBody(id), frontmatter: fm() }, { targetIsBlog: true });
        expect(affiliateCodes(r)).toContain('P0:INACTIVE_OR_EXPIRED_AFFILIATE_PRODUCT');
      }
    });
  });

  test('yellow-class label review: fresh passes, stale (>180d) is P0 PESTICIDE_LINK_WITHOUT_CURRENT_LABEL_REVIEW', () => {
    withAffiliateEnv(() => {
      const fresh = guardrails.evaluate({ body: goodBody('ant-bait'), frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(fresh)).toEqual([]);
      const stale = guardrails.evaluate({ body: goodBody('stale-dunks'), frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(stale)).toContain('P0:PESTICIDE_LINK_WITHOUT_CURRENT_LABEL_REVIEW');
    });
  });

  test('page-class eligibility: wrong or missing post_type ⇒ P0 AFFILIATE_LINK_ON_PROTECTED_PAGE (fail closed)', () => {
    withAffiliateEnv(() => {
      const wrong = guardrails.evaluate({ body: goodBody(), frontmatter: fm({ post_type: 'cost' }) }, { targetIsBlog: true });
      expect(affiliateCodes(wrong)).toContain('P0:AFFILIATE_LINK_ON_PROTECTED_PAGE');
      const missing = guardrails.evaluate({ body: goodBody(), frontmatter: { disclosure: { type: 'affiliate' } } }, { targetIsBlog: true });
      expect(affiliateCodes(missing)).toContain('P0:AFFILIATE_LINK_ON_PROTECTED_PAGE');
    });
  });

  test('placement mirrors the astro contract: literal + inside the row allowlist (Codex #3646 r2)', () => {
    withAffiliateEnv(() => {
      const at = (placement) => `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement="${placement}">x</AffiliateLink>`;
      expect(affiliateCodes(guardrails.evaluate({ body: at('primary-rec'), frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
      expect(affiliateCodes(guardrails.evaluate({ body: at('sidebar'), frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:AFFILIATE_PLACEMENT_NOT_ALLOWED');
      const expr = `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement={p}>x</AffiliateLink>`;
      expect(affiliateCodes(guardrails.evaluate({ body: expr, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:AFFILIATE_PLACEMENT_NOT_ALLOWED');
      const none = `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge">x</AffiliateLink>`;
      expect(affiliateCodes(guardrails.evaluate({ body: none, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:AFFILIATE_PLACEMENT_NOT_ALLOWED');
    });
  });

  test('density: more than 3 links, or a link before the first section heading, is P1', () => {
    withAffiliateEnv(() => {
      const four = `${goodBody()}\n\n${link('rain-gauge')} ${link('ant-bait')} ${link('rain-gauge')}`;
      const r = guardrails.evaluate({ body: four, frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toContain('P1:EXCESSIVE_AFFILIATE_LINK_DENSITY');
      const opener = `Buy ${link('rain-gauge')} now.\n\n## Later\n\nSee a [quote](/quote/).`;
      const r2 = guardrails.evaluate({ body: opener, frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r2)).toContain('P1:EXCESSIVE_AFFILIATE_LINK_DENSITY');
    });
  });

  test('an affiliate post without a Waves service CTA link is P1 SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE', () => {
    withAffiliateEnv(() => {
      const noCta = `Intro copy.\n\n## Measuring\n\nUse ${link('rain-gauge')} for this.`;
      const r = guardrails.evaluate({ body: noCta, frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      // A CTA hidden in a comment or code does not count (Codex r6 P1).
      const hidden = `Intro copy.\n\n## Measuring\n\n{/* [quote](/quote/) */}\n\n\`[quote](/quote/)\`\n\nUse ${link('rain-gauge')} for this.`;
      const r3 = guardrails.evaluate({ body: hidden, frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r3)).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      // An image or a heading inside code never satisfies structural rules (Codex #3646 r5).
      const imgCta = `Intro copy.\n\n## Measuring\n\n![Request a quote](/quote/)\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: imgCta, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      const refDef = `Intro copy.\n\n## Measuring\n\n[cta]: /quote/\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: refDef, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      const fakeHeading = 'Intro.\n\n```md\n## fake\n```\n\n[quote](/quote/) ' + link('rain-gauge') + '\n\n## Real\n\nMore.';
      expect(affiliateCodes(guardrails.evaluate({ body: fakeHeading, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:EXCESSIVE_AFFILIATE_LINK_DENSITY');
      // An expression-wrapped InlineCTA never counts (parity with astro's structural view).
      const exprCta = `Intro copy.\n\n## Measuring\n\n{true && <InlineCTA />}\n\nUse ${link('rain-gauge')} for this.`;
      expect(affiliateCodes(guardrails.evaluate({ body: exprCta, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      // Mirrors the astro contract: the CTA must PRECEDE the first affiliate
      // link, and a rendered <InlineCTA> counts (Codex PR3 r1 P1).
      const after = `Intro copy.\n\n## Measuring\n\nUse ${link('rain-gauge')} for this. Then get a [free quote](/quote/).`;
      expect(affiliateCodes(guardrails.evaluate({ body: after, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      const inline = `Intro copy.\n\n## Measuring\n\n<InlineCTA />\n\nUse ${link('rain-gauge')} for this.`;
      expect(affiliateCodes(guardrails.evaluate({ body: inline, frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
      // An InlineCTA counts only when it leads to a service route (Codex #3646 r2).
      const inlineSvc = `Intro copy.\n\n## Measuring\n\n<InlineCTA ctaHref="/pest-control-calculator/" />\n\nUse ${link('rain-gauge')} for this.`;
      expect(affiliateCodes(guardrails.evaluate({ body: inlineSvc, frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
      for (const bad of ['<InlineCTA ctaHref="/pest-library/fleas/" />', '<InlineCTA ctaHref={href} />', '<InlineCTA ctaHref="https://example.com/x" />']) {
        const b = `Intro copy.\n\n## Measuring\n\n${bad}\n\nUse ${link('rain-gauge')} for this.`;
        expect(affiliateCodes(guardrails.evaluate({ body: b, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      }
      // A real city-service page satisfies it too.
      const cityCta = `Intro copy.\n\n## Measuring\n\nSee [lawn care](/lawn-care-bradenton-fl/). Use ${link('rain-gauge')}.`;
      const r2 = guardrails.evaluate({ body: cityCta, frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r2)).toEqual([]);
      // A nested-label image leaves no `](/quote/)` residue for the
      // destination collector — balanced image masking (Codex #3646 r9 P1).
      const nestedImg = `Intro copy.\n\n## Measuring\n\n![Request [a quote]](/quote/)\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: nestedImg, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      // Astro classifier parity (Codex #3646 r10): the exact trailing-slash
      // route, https-only, hub hosts only, no explicit port — anything the
      // astro gate rejects must not satisfy the portal rule either.
      for (const dest of [
        '/quote', // no trailing slash — astro takes the path literally
        '/quote/extra/',
        'http://wavespestcontrol.com/quote/', // http
        'https://wavespestcontrol.com:444/quote/', // non-default port
        'https://bradentonpestcontrol.com/quote/', // spoke host
        'https://wavespestcontrol.com.evil.example/quote/',
      ]) {
        const b = `Intro copy.\n\n## Measuring\n\nGet a [quote](${dest}).\n\nUse ${link('rain-gauge')}.`;
        expect(affiliateCodes(guardrails.evaluate({ body: b, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      }
      // An absolute https hub-host spelling of a service route counts, with
      // or without www (and an InlineCTA to one does too).
      for (const dest of ['https://wavespestcontrol.com/quote/', 'https://www.wavespestcontrol.com/pest-control-calculator/']) {
        const b = `Intro copy.\n\n## Measuring\n\nGet a [quote](${dest}).\n\nUse ${link('rain-gauge')}.`;
        expect(affiliateCodes(guardrails.evaluate({ body: b, frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
      }
      const absInline = `Intro copy.\n\n## Measuring\n\n<InlineCTA ctaHref="https://wavespestcontrol.com/quote/" />\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: absInline, frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
      // Real-link walker parity with astro markdownLinkDests (Codex #504
      // r13): a titled destination still renders an anchor and counts...
      for (const cta of ['[quote](/quote/ "Request service")', '[quote](https://wavespestcontrol.com/quote/ "Request service")', '[quote](</quote/>)']) {
        const b = `Intro copy.\n\n## Measuring\n\nGet a ${cta}.\n\nUse ${link('rain-gauge')}.`;
        expect(affiliateCodes(guardrails.evaluate({ body: b, frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
      }
      // ...while an escaped opener renders literal text, never an anchor,
      // and an escaped image marker leaves a REAL link that counts.
      for (const cta of ['\\[quote](/quote/)', '\\[quote](https://wavespestcontrol.com/quote/)']) {
        const b = `Intro copy.\n\n## Measuring\n\nGet a ${cta}.\n\nUse ${link('rain-gauge')}.`;
        expect(affiliateCodes(guardrails.evaluate({ body: b, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      }
      const escapedImg = `Intro copy.\n\n## Measuring\n\n\\![Request [a quote]](/quote/)\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: escapedImg, frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
    });
  });

  test('InlineCTA destination contract holds for EVERY draft, affiliate or not (Codex #3646 r9 P1)', () => {
    const ctaCodes = (r) => r.findings.filter((f) => f.code === 'INVALID_INLINECTA_DESTINATION').map((f) => f.severity);
    const wrap = (tag) => `Intro copy.\n\n## Section\n\n${tag}\n\nMore prose.`;
    for (const bad of [
      '<InlineCTA ctaHref="javascript:alert(1)" />',
      '<InlineCTA ctaHref="http://example.com/x" />',
      '<InlineCTA ctaHref="/a/../b/" />',
      '<InlineCTA ctaHref={href} />',
      '<InlineCTA ctaHref="/quote/" ctaHref="/x/" />',
      '<InlineCTA {...props} />',
    ]) {
      expect(ctaCodes(guardrails.evaluate({ body: wrap(bad) }, { targetIsBlog: true }))).toEqual(['P0']);
    }
    for (const ok of [
      '<InlineCTA />',
      '<InlineCTA ctaHref="/quote/" />',
      '<InlineCTA ctaHref="https://wavespestcontrol.com/quote/" />',
      '<InlineCTA headline="Use {...props} notation" />',
      '```\n<InlineCTA ctaHref="javascript:alert(1)" />\n```',
    ]) {
      expect(ctaCodes(guardrails.evaluate({ body: wrap(ok) }, { targetIsBlog: true }))).toEqual([]);
    }
  });

  test('refresh preserves but never adds (per product id, count-compared), fail closed without the prior body', () => {
    withAffiliateEnv(() => {
      const body = goodBody();
      const preserved = guardrails.evaluate({ body }, { targetIsBlog: true, isRefresh: true, priorBody: body });
      expect(affiliateCodes(preserved)).toEqual([]);
      const doubled = guardrails.evaluate({ body: `${body}\n\nAlso ${link('rain-gauge')}.` }, { targetIsBlog: true, isRefresh: true, priorBody: body });
      expect(affiliateCodes(doubled)).toContain('P0:AFFILIATE_LINK_ADDED_ON_REFRESH');
      const noPrior = guardrails.evaluate({ body }, { targetIsBlog: true, isRefresh: true, priorBody: null });
      expect(affiliateCodes(noPrior)).toContain('P0:AFFILIATE_LINK_ADDED_ON_REFRESH');
    });
  });

  test('attribute parsing is name-exact and quote-aware: data-product= and product= inside another value do not resolve (Codex r2 P1)', () => {
    withAffiliateEnv(() => {
      const { collectAffiliateLinkTags } = guardrails._internals;
      expect(collectAffiliateLinkTags('<AffiliateLink data-product="rain-gauge" placement="x">y</AffiliateLink>')[0].productId).toBeNull();
      expect(collectAffiliateLinkTags(`<AffiliateLink note='product="rain-gauge"' placement="x">y</AffiliateLink>`)[0].productId).toBeNull();
      expect(collectAffiliateLinkTags('<AffiliateLink product>y</AffiliateLink>')[0].productId).toBeNull();
      expect(collectAffiliateLinkTags('<AffiliateLink product=rain-gauge>y</AffiliateLink>')[0].productId).toBeNull();
      expect(collectAffiliateLinkTags(`<AffiliateLink placement="x" product='rain-gauge'>y</AffiliateLink>`)[0].productId).toBe('rain-gauge');
      expect(collectAffiliateLinkTags('<AffiliateLink title="a > b" product="rain-gauge" />')[0].productId).toBe('rain-gauge');
      // A duplicated prop is ambiguous (React keeps the LAST, a reader sees the
      // first) — it never resolves, so the draft parks as unregistered.
      expect(collectAffiliateLinkTags('<AffiliateLink product="rain-gauge" product="pro-termiticide">x</AffiliateLink>')[0].productId).toBeNull();
    });
  });

  test('a non-literal product prop cannot resolve — P0 UNREGISTERED', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({
        body: `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product={pickProduct()} placement="x">y</AffiliateLink>`,
        frontmatter: fm(),
      }, { targetIsBlog: true });
      expect(affiliateCodes(r)).toContain('P0:UNREGISTERED_AFFILIATE_LINK');
    });
  });

  test('hardcoded prices near an affiliate link stay the existing global P0 (no "$19.97 on Amazon")', () => {
    withAffiliateEnv(() => {
      const r = guardrails.evaluate({
        body: `Intro.\n\n## Sec\n\nSee [lawn care](/lawn-care-bradenton-fl/). It costs just $19.97 today: ${link('rain-gauge')}`,
        frontmatter: fm(),
      }, { targetIsBlog: true });
      expect(r.findings.some((f) => f.code === 'HARDCODED_PRICE' && f.severity === 'P0')).toBe(true);
    });
  });

  test('containsAffiliateMaterial: component tags, registry URLs, network URLs, tagged amazon — regardless of gate', () => {
    withAffiliateEnv(() => {
      expect(guardrails.containsAffiliateMaterial(`x ${link('anything')} y`)).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://www.amazon.com/dp/B000TEST01?tag=wavespest-20')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://www.amazon.com/dp/B000TEST01')).toBe(true); // registry plain_url
      // Registry match is by PRODUCT identity (host+path): reordered/extra
      // query params, fragments, and www-stripping still match (Codex r1 P1).
      expect(guardrails.containsAffiliateMaterial('see https://amazon.com/dp/B000TEST01/?utm_source=x&tag=wavespest-20#reviews')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://www.solutionsstores.com/test-bait?ref=1&aff=waves')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://amzn.to/abc')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://www.amazon.com/dp/B1?Tag=wavespest-20')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://www.amazon.co.uk/dp/B1?tag=waves-21')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://vendor.example/p?ref=waves')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://amzn.to./abc')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://www.amazon.com./dp/B1?tag=x-20')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://shareasale.com/r.cfm?b=1')).toBe(true);
      // Direct-merchant tracking params on an UNREGISTERED path, any host (Codex r5 P1).
      expect(guardrails.containsAffiliateMaterial('see https://www.solutionsstores.com/other-product?aff=waves')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://www.thermacell.com/x?irclickid=abc')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://example.com/x?utm_medium=affiliate')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see https://www.solutionsstores.com/other-product?utm_source=newsletter')).toBe(false);
      // Scheme-less / scheme-relative shapes (Codex r6 P1).
      expect(guardrails.containsAffiliateMaterial('grab it at amzn.to/abc today')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see www.amazon.com/dp/B000TEST01?tag=wavespest-20')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see //amzn.to/abc')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('see solutionsstores.com/test-bait?aff=waves')).toBe(true);
      expect(guardrails.containsAffiliateMaterial('visit wavespestcontrol.com/blog/ or epa.gov/pesticides')).toBe(false);
      expect(guardrails.containsAffiliateMaterial('call 941.318.7612 e.g. today')).toBe(false);
      expect(guardrails.containsAffiliateMaterial('per https://www.epa.gov/pesticide-labels guidance')).toBe(false);
      expect(guardrails.containsAffiliateMaterial('')).toBe(false);
    }, { gate: '' }); // gate OFF — stripping still detects
  });

  test('affiliateProductIdsIn lists distinct referenced ids (invalid props as "(invalid)")', () => {
    expect(guardrails.affiliateProductIdsIn(`${link('rain-gauge')} ${link('rain-gauge')} ${link('ant-bait')} <AffiliateLink product={x}>y</AffiliateLink>`)).toEqual(['rain-gauge', 'ant-bait', '(invalid)']);
    expect(guardrails.affiliateProductIdsIn('no links')).toEqual([]);
  });

  test('JSX spelled inside expression strings is TEXT — never counted or contract-validated (Codex #3646 r11)', () => {
    withAffiliateEnv(() => {
      // A quoted AffiliateLink never counts (no forced park on an affiliate-free draft)...
      expect(guardrails.affiliateProductIdsIn("The docs show {'<AffiliateLink product=\"x\" />'} as markup.")).toEqual([]);
      // ...and a quoted InlineCTA never trips the destination contract.
      const quoted = "Intro.\n\n## Sec\n\nDocs show {'<InlineCTA ctaHref={dynamic} />'} as an example.";
      expect(guardrails.evaluate({ body: quoted, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }).findings.filter((f) => f.code === 'INVALID_INLINECTA_DESTINATION')).toEqual([]);
      // A REAL expression-wrapped tag is still seen (bad href still blocks).
      const real = 'Intro.\n\n## Sec\n\n{true && <InlineCTA ctaHref={dynamic} />}';
      expect(guardrails.evaluate({ body: real, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }).findings.some((f) => f.code === 'INVALID_INLINECTA_DESTINATION')).toBe(true);
    });
  });

  test('component names are case-sensitive; attr text and regex/comment expression text never count (Codex #3646 r14)', () => {
    withAffiliateEnv(() => {
      // <inlinecta /> never mounts — it cannot satisfy the CTA rule...
      const lower = `Intro.\n\n## Sec\n\n<inlinecta />\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: lower, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      // ...and <affiliatelink> never counts as an affiliate link.
      expect(guardrails.affiliateProductIdsIn('<affiliatelink product="x">y</affiliatelink>')).toEqual([]);
      // Tag- or link-shaped text inside a JSX attribute renders nothing.
      const attrCta = `Intro.\n\n## Sec\n\n<div title="<InlineCTA />">x</div>\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: attrCta, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      const attrLink = `Intro.\n\n## Sec\n\n<div title="[Request a quote](/quote/)">x</div>\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: attrLink, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      // Regex and comment text inside expressions is not a component.
      expect(guardrails.affiliateProductIdsIn('{/ <AffiliateLink product="x" placement="primary-rec">/}')).toEqual([]);
      expect(guardrails.affiliateProductIdsIn('{true /* <AffiliateLink product="x" placement="primary-rec"> */}')).toEqual([]);
      // A real component after a postfix division stays counted.
      expect(guardrails.affiliateProductIdsIn('{n++ / total && <AffiliateLink product="rain-gauge" placement="primary-rec">y</AffiliateLink>}')).toEqual(['rain-gauge']);
    });
  });

  test('template-literal species; digit-bearing tel (Codex #3646 r31)', () => {
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
    expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard species={[{name: `x`, risk: `invalid`, where: `x`, hunt: `x`, eggSac: `x`}]} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA tel="-------" />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA tel="(941) 318-7612" />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBe(0);
  });

  test('case-insensitive HTML href; comments inside static species arrays (Codex #3646 r33)', () => {
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
    // <a HREF=…> is a live link (HTML attribute names are case-insensitive)
    // — an invented hub route still flags; display text still never does.
    expect(codesOf(guardrails.evaluate({ body: wrap('<a HREF="https://www.wavespestcontrol.com/invented-route/">go</a>'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'UNKNOWN_INTERNAL_ROUTE')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap('<a TITLE="https://www.wavespestcontrol.com/invented-route/" href="/quote/">go</a>'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'UNKNOWN_INTERNAL_ROUTE')).toBe(0);
    // A lexer-legal comment inside the species array never hides an invalid
    // row; a valid row with a comment still passes; an unterminated block
    // comment fails CLOSED — the lexer reads it as an unterminated tag.
    expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={[{ name: 'x', /* note */ risk: 'invalid', where: 'x', hunt: 'x', eggSac: 'x' }]} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={[{ name: 'x', // note\n risk: 'invalid', where: 'x', hunt: 'x', eggSac: 'x' }]} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={[{ name: 'x', /* note */ risk: 'nuisance', where: 'x', hunt: 'x', eggSac: 'x', source: { label: 'l', url: 'https://example.com/a' } }]} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBe(0);
    expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={[{ name: 'x', /* open risk: 'nuisance', where: 'x', hunt: 'x', eggSac: 'x' }]} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    // Template backticks deeper inside an expression are JS delimiters, not
    // code spans — prose code spans around the tag still mask normally.
    const mixed = 'Intro.\n\n## Section\n\nUse `code` here.\n\n<SpiderIdBoard species={[{name: `x`, risk: `invalid`, where: `x`, hunt: `x`, eggSac: `x`}]} />\n\nAnd `more` prose.';
    expect(codesOf(guardrails.evaluate({ body: mixed, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    expect(guardrails.blankNonRenderedMarkdown('Use `a | b` here.')).toBe('Use `\u0002\u0002|\u0002\u0002` here.'.replace(/`/g, '\u0002'));
  });

  test('escaped ${ in a template-literal species string is literal text, not interpolation (Codex #3646 r34)', () => {
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
    expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard species={[{name: `x\\${y}`, risk: `invalid`, where: `x`, hunt: `x`, eggSac: `x`}]} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard species={[{name: `x\\${y}`, risk: `nuisance`, where: `x`, hunt: `x`, eggSac: `x`}]} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBe(0);
    // A REAL interpolation stays opaque here (the executable-expression gate owns it).
    expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard species={[{name: `x${y}`, risk: `invalid`, where: `x`, hunt: `x`, eggSac: `x`}]} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBe(0);
  });

  test('an AffiliateLink must wrap visible link text (Codex #3646 r35)', () => {
    withAffiliateEnv(() => {
      const at = (tag) => `Intro.\n\n## Sec\n\n[quote](/quote/) ${tag}`;
      const bad = [
        '<AffiliateLink product="rain-gauge" placement="primary-rec" />',
        '<AffiliateLink product="rain-gauge" placement="primary-rec"></AffiliateLink>',
        '<AffiliateLink product="rain-gauge" placement="primary-rec">   </AffiliateLink>',
        '<AffiliateLink product="rain-gauge" placement="primary-rec">{/* soon */}</AffiliateLink>',
        "<AffiliateLink product=\"rain-gauge\" placement=\"primary-rec\">{''}</AffiliateLink>",
        '<AffiliateLink product="rain-gauge" placement="primary-rec">unclosed',
      ];
      for (const b of bad) expect(affiliateCodes(guardrails.evaluate({ body: at(b), frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      expect(affiliateCodes(guardrails.evaluate({ body: at('<AffiliateLink product="rain-gauge" placement="primary-rec">a `rain` gauge</AffiliateLink>'), frontmatter: fm() }, { targetIsBlog: true }))).not.toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      // A quoted closer inside an expression is rendered TEXT — it neither closes the link early nor leaves it empty.
      expect(affiliateCodes(guardrails.evaluate({ body: at("<AffiliateLink product=\"rain-gauge\" placement=\"primary-rec\">{'</AffiliateLink>'}</AffiliateLink>"), frontmatter: fm() }, { targetIsBlog: true }))).not.toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
    });
  });

  test('non-rendering AffiliateLink children; hidden headings; visibility read before expression blanking (Codex #3646 r36)', () => {
    withAffiliateEnv(() => {
      const at = (before, tag = '<AffiliateLink product="rain-gauge" placement="primary-rec">it</AffiliateLink>') => `Intro.\n\n${before}\n\n## Sec\n\nUse ${tag} here.`;
      // Boolean/nullish child expressions render no anchor text.
      for (const kid of ['{false}', '{null}', '{ undefined }', '{true}']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at('[quote](/quote/)', `<AffiliateLink product="rain-gauge" placement="primary-rec">${kid}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
      // A hidden or spread-wrapped "## Fake" never ends the opening section.
      const opening = (r) => r.findings.some((f) => f.code === 'EXCESSIVE_AFFILIATE_LINK_DENSITY' && /opening section/.test(f.message));
      for (const wrap of ['<div class="hidden">\n## Fake section\n</div>', '<div {...props}>\n## Fake section\n</div>']) {
        expect(opening(guardrails.evaluate({ body: `Intro.\n\n[quote](/quote/)\n\n${wrap}\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">it</AffiliateLink> here.\n\n## Real\n\nMore.`, frontmatter: fm() }, { targetIsBlog: true }))).toBe(true);
      }
      expect(opening(guardrails.evaluate({ body: 'Intro.\n\n[quote](/quote/)\n\n## Real\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">it</AffiliateLink> here.', frontmatter: fm() }, { targetIsBlog: true }))).toBe(false);
      // open={false} renders CLOSED (no CTA); hidden={false} renders VISIBLE (CTA counts); hidden={0} is present → hidden.
      const missing = (before) => affiliateCodes(guardrails.evaluate({ body: at(before), frontmatter: fm() }, { targetIsBlog: true })).includes('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      expect(missing('<details open={false}>[quote](/quote/)</details>')).toBe(true);
      expect(missing('<details open={true}>[quote](/quote/)</details>')).toBe(false);
      expect(missing('<div hidden={false}>[quote](/quote/)</div>')).toBe(false);
      expect(missing('<div hidden={0}>[quote](/quote/)</div>')).toBe(true);
      expect(missing('<div hidden="">[quote](/quote/)</div>')).toBe(true);
      // A quoted tag inside an expression never opens a phantom hidden container.
      expect(missing("{'<div hidden>'}\n\n[quote](/quote/)")).toBe(false);
    });
  });

  test('fence-aware comment pass in the component scanners; hidden-only link children; top-level template props (Codex #3646 r37)', () => {
    withAffiliateEnv(() => {
      const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
      const fence = '```html\n<!-- example\n```\n';
      // A "<!--" inside a fenced sample is code — the real component after
      // the fence is still seen by every component scanner.
      expect(guardrails.affiliateProductIdsIn(`${fence}<AffiliateLink product="rain-gauge" placement="primary-rec">Buy</AffiliateLink>\n-->`)).toEqual(['rain-gauge']);
      expect(codesOf(guardrails.evaluate({ body: `Intro.\n\n## Sec\n\n${fence}<InlineCTA tel="-------" />\n-->\n\nMore.`, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
      expect(codesOf(guardrails.evaluate({ body: `Intro.\n\n## Sec\n\n${fence}<SpiderIdBoard species="x" />\n-->\n\nMore.`, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
      // A whitespace-padded MDX comment still hides its component from the scanners.
      expect(guardrails.affiliateProductIdsIn('{ /* <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink> */ }')).toEqual([]);
      // Hidden-only children are not visible link text; a visible span or an image is.
      const at = (tag) => `Intro.\n\n## Sec\n\n[quote](/quote/) ${tag}`;
      for (const kids of ['<span hidden>Buy</span>', '<span class="sr-only">Buy</span>', '<span style="display:none">Buy</span>', '<span></span>']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at(`<AffiliateLink product="rain-gauge" placement="primary-rec">${kids}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
      for (const kids of ['<span>Buy</span>', '<img src="/images/blog/x/body-1.webp" alt="rain gauge" />', '<b>Buy</b> now']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at(`<AffiliateLink product="rain-gauge" placement="primary-rec">${kids}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).not.toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
      // A top-level interpolation-free template literal is a static string.
      const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
      expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA tel={`not-a-phone`} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
      expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA tel={`(941) 318-7612`} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBe(0);
      expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard species={`oops`} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
      expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA tel={`${x}`} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBe(0);
    });
  });

  test('undefined-bearing species arrays; hidden self-closing images; fence-aware heading/CTA views; responsive resets; literal trivia (Codex #3646 r38, #508 r5)', () => {
    withAffiliateEnv(() => {
      const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
      const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
      expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={[{name:'x', risk:'invalid', where:'x', hunt:'x', eggSac:'x', glyph:undefined}]} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
      expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={[{name:'x', risk:'nuisance', where:'x', hunt:'x', eggSac:'x', glyph: undefined, sciName: undefined}]} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBe(0);
      const at = (tag) => `Intro.\n\n## Sec\n\n[quote](/quote/) ${tag}`;
      for (const kids of ['<img hidden src="/x.png" />', '<img class="hidden" src="/x.png" alt="x" />', '<img style="display:none" src="/x.png" />', '{false /* note */}', '{/* note */ null}', '{ // note\n undefined }']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at(`<AffiliateLink product="rain-gauge" placement="primary-rec">${kids}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
      for (const kids of ['<img src="/x.png" alt="x" />', '<span class="sr-only md:not-sr-only">Buy</span>', '<span class="invisible md:visible">Buy</span>']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at(`<AffiliateLink product="rain-gauge" placement="primary-rec">${kids}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).not.toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
      // A fenced "<!--" never erases the real heading or CTA after the fence.
      const fence = '```html\n<!-- example\n```\n';
      const r = guardrails.evaluate({ body: `Intro.\n\n${fence}\n[quote](/quote/)\n\n## Real\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">it</AffiliateLink> here.\n\n-->\n`, frontmatter: fm() }, { targetIsBlog: true });
      expect(r.findings.some((f) => f.code === 'EXCESSIVE_AFFILIATE_LINK_DENSITY' && /opening section/.test(f.message))).toBe(false);
      expect(affiliateCodes(r)).not.toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      // Indented/quoted prose before the link: the CTA prefix is cut on the blanker's own coordinates.
      const r2 = guardrails.evaluate({ body: 'Intro.\n\n> quoted lead-in that is fairly long\n>   and indented\n\n[quote](/quote/)\n\n## Real\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">it</AffiliateLink> here.', frontmatter: fm() }, { targetIsBlog: true });
      expect(affiliateCodes(r2)).not.toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
    });
  });

  test('comments inside static species literals are not executable; sparse arrays; empty-array/fragment children; paired responsive resets; last style declaration wins (Codex #3646 r39, #508 r6)', () => {
    withAffiliateEnv(() => {
      const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
      const codes = (b) => guardrails.evaluate({ body: wrap(b), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }).findings.map((f) => f.code);
      expect(codes("<SpiderIdBoard species={[{name:'x', /* note */ risk:'nuisance', where:'x', hunt:'x', eggSac:'x'}]} />")).toEqual([]);
      expect(codes("<SpiderIdBoard species={[{name:'x', // note\n risk:'nuisance', where:'x', hunt:'x', eggSac:'x'}]} />")).toEqual([]);
      expect(codes("<SpiderIdBoard species={[,{name:'x',risk:'invalid',where:'x',hunt:'x',eggSac:'x'}]} />")).toContain('INVALID_SPIDERIDBOARD_PROPS');
      expect(codes("<SpiderIdBoard species={[{name:'x',risk:'nuisance',where:'x',hunt:'x',eggSac:'x'},,]} />")).toContain('INVALID_SPIDERIDBOARD_PROPS');
      expect(codes("<SpiderIdBoard species={[{name:'x',risk:'nuisance',where:'x',hunt:'x',eggSac:'x'},]} />")).toEqual([]);
      const at = (tag) => `Intro.\n\n## Sec\n\n[quote](/quote/) ${tag}`;
      for (const kids of ['{[]}', '{[null]}', "{[false, '']}", '{[ , ]}', '<></>', '<>{null}</>', '<span class="hidden md:visible">Buy</span>', '<span class="invisible md:block">Buy</span>', '<span class="hidden sr-only md:block">Buy</span>', '<span style="display:inline; display:none">Buy</span>']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at(`<AffiliateLink product="rain-gauge" placement="primary-rec">${kids}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
      for (const kids of ['{["Buy"]}', '<span class="hidden md:block">Buy</span>', '<span style="display:none; display:inline">Buy</span>', '<span style="visibility:hidden; visibility:visible">Buy</span>']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at(`<AffiliateLink product="rain-gauge" placement="primary-rec">${kids}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).not.toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
    });
  });

  test('computed string keys in species arrays; InlineCTA tel must be a Waves number with or without the tel: prefix (Codex #3646 r40)', () => {
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    const codes = (b) => guardrails.evaluate({ body: wrap(b), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }).findings.map((f) => f.code);
    expect(codes("<SpiderIdBoard species={[{['name']:'x', risk:'invalid', where:'x', hunt:'x', eggSac:'x'}]} />")).toContain('INVALID_SPIDERIDBOARD_PROPS');
    expect(codes('<SpiderIdBoard species={[{ ["risk"]: "invalid", name: "x", where: "x", hunt: "x", eggSac: "x" }]} />')).toContain('INVALID_SPIDERIDBOARD_PROPS');
    expect(codes("<SpiderIdBoard species={[{['name']:'x', ['risk']:'nuisance', where:'x', hunt:'x', eggSac:'x'}]} />")).toEqual([]);
    expect(codes("<SpiderIdBoard species={[{name:'[x', risk:'nuisance', where:']:', hunt:'x', eggSac:'x'}]} />")).toEqual([]);
    for (const tel of ['(212) 555-1234', 'tel:+12125551234', '212-555-1234', '9999412975749']) {
      expect(codes(`<InlineCTA tel="${tel}" />`)).toContain('DISALLOWED_EXTERNAL_LINK');
    }
    for (const tel of ['(941) 318-7612', 'tel:+19413187612', '941.318.7612']) {
      expect(codes(`<InlineCTA tel="${tel}" />`)).not.toContain('DISALLOWED_EXTERNAL_LINK');
    }
  });

  test('supporting-blog runs are blog targets; nested links reach channel egress; whitespace/entity children; CSS comments; important hides; trivia in static booleans (Codex #3646 r41, #508 r8)', () => {
    const { deriveSyncGuardrailOptions } = require('../services/content/guardrail-options');
    expect(deriveSyncGuardrailOptions({}, { action_type: 'new_supporting_blog' }).targetIsBlog).toBe(true);
    expect(deriveSyncGuardrailOptions({}, { action_type: 'x', page_type: 'supporting-blog' }).targetIsBlog).toBe(true);
    expect(deriveSyncGuardrailOptions({}, { action_type: 'refresh_existing_page' }).targetIsBlog).toBe(false);
    expect(guardrails.containsAffiliateMaterial('<InlineCTA description={<AffiliateLink product="x" placement="p">Buy</AffiliateLink>} />')).toBe(true);
    withAffiliateEnv(() => {
      const at = (tag) => `Intro.\n\n## Sec\n\n[quote](/quote/) ${tag}`;
      for (const kids of ["{'   '}", '{"\t"}', "{[' ', null]}", '&nbsp;', '&#32;&#160;', '<span style="display:none; /* display:inline */">Buy</span>', '<span class="hidden!">Buy</span>', '<span class="!hidden">Buy</span>', '<span class="hidden! md:block">Buy</span>', '<span class="sr-only! md:not-sr-only">Buy</span>']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at(`<AffiliateLink product="rain-gauge" placement="primary-rec">${kids}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
      for (const kids of ["{' Buy '}", '<span class="hidden! md:block!">Buy</span>', '<span class="!hidden md:!block">Buy</span>', '<span hidden={false /* intentionally visible */}>Buy</span>', '<span style="/* display:none */ display:inline">Buy</span>']) {
        expect(affiliateCodes(guardrails.evaluate({ body: at(`<AffiliateLink product="rain-gauge" placement="primary-rec">${kids}</AffiliateLink>`), frontmatter: fm() }, { targetIsBlog: true }))).not.toContain('P0:EMPTY_AFFILIATE_LINK_TEXT');
      }
      // Trivia in a static open={} value reads the same way in the CTA view.
      const missing = (before) => affiliateCodes(guardrails.evaluate({ body: `Intro.\n\n${before}\n\n## Sec\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">it</AffiliateLink> here.`, frontmatter: fm() }, { targetIsBlog: true })).includes('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      expect(missing('<details open={false /* closed */}>[quote](/quote/)</details>')).toBe(true);
      expect(missing('<div hidden={false /* visible */}>[quote](/quote/)</div>')).toBe(false);
    });
  });

  test('a brief\'s affiliate_products allowlist binds product, placement and anchor (pre-push Codex P1 on #3752)', () => {
    withAffiliateEnv(() => {
      const { deriveSyncGuardrailOptions } = require('../services/content/guardrail-options');
      const allowed = [{ product_id: 'acurite-glass-rain-gauge', placement: 'primary-rec', anchor: 'a glass rain gauge' }];
      const body = (tag) => `Intro.\n\n[quote](/quote/)\n\n## Sec\n\nUse ${tag} here.`;
      const codes = (tag, opts) => affiliateCodes(guardrails.evaluate({ body: body(tag), frontmatter: fm() }, { targetIsBlog: true, allowedAffiliateProducts: allowed, ...opts }));
      // Exact product + placement + anchor: clean. Vendored registry rows are the real six.
      expect(codes('<AffiliateLink product="acurite-glass-rain-gauge" placement="primary-rec">a glass rain gauge</AffiliateLink>')).not.toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      expect(codes('<AffiliateLink product="acurite-glass-rain-gauge" placement="primary-rec">A  glass rain gauge</AffiliateLink>')).not.toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF'); // case/whitespace-insensitive
      // Another ACTIVE registry product the brief did not name, a wrong placement, a reworded anchor: each blocks.
      expect(codes('<AffiliateLink product="xlux-soil-moisture-meter" placement="primary-rec">a moisture meter</AffiliateLink>')).toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      expect(codes('<AffiliateLink product="acurite-glass-rain-gauge" placement="alt-rec">a glass rain gauge</AffiliateLink>')).toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      expect(codes('<AffiliateLink product="acurite-glass-rain-gauge" placement="primary-rec">this cheap gauge</AffiliateLink>')).toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      // Every listed product exactly once: an omitted product, a link-free draft, or a repeat blocks.
      const two = [...allowed, { product_id: 'ks-adjustable-door-sweep', placement: 'alt-rec', anchor: 'an adjustable door sweep' }];
      const link = (id, pl, a) => `<AffiliateLink product="${id}" placement="${pl}">${a}</AffiliateLink>`;
      const both = `${link('acurite-glass-rain-gauge', 'primary-rec', 'a glass rain gauge')} and ${link('ks-adjustable-door-sweep', 'alt-rec', 'an adjustable door sweep')}`;
      expect(codes(both, { allowedAffiliateProducts: two })).not.toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      expect(codes(link('acurite-glass-rain-gauge', 'primary-rec', 'a glass rain gauge'), { allowedAffiliateProducts: two })).toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      expect(affiliateCodes(guardrails.evaluate({ body: 'Intro.\n\n[quote](/quote/)\n\n## Sec\n\nNo links here.', frontmatter: fm() }, { targetIsBlog: true, allowedAffiliateProducts: allowed }))).toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      expect(codes(`${link('acurite-glass-rain-gauge', 'primary-rec', 'a glass rain gauge')} twice ${link('acurite-glass-rain-gauge', 'primary-rec', 'a glass rain gauge')}`)).toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      // No allowlist on the brief → the registry rules alone apply.
      expect(codes('<AffiliateLink product="xlux-soil-moisture-meter" placement="primary-rec">a moisture meter</AffiliateLink>', { allowedAffiliateProducts: null })).not.toContain('P0:AFFILIATE_PRODUCT_NOT_IN_BRIEF');
      // The shared brief-derived options carry the operator brief's list (run-level gate AND writer self-lint).
      expect(deriveSyncGuardrailOptions({}, { action_type: 'new_supporting_blog', voice_constraints: { operator_brief: { affiliate_products: allowed } } }).allowedAffiliateProducts).toEqual(allowed);
      expect(deriveSyncGuardrailOptions({}, { action_type: 'new_supporting_blog' }).allowedAffiliateProducts).toBeNull();
    });
  });

  test('spread wrappers hide their CTA (astro parity, Codex #3646 r28)', () => {
    withAffiliateEnv(() => {
      const b = `Intro.\n\n## Sec\n\n<div {...props}>[Quote](/quote/)</div>\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>.`;
      expect(affiliateCodes(guardrails.evaluate({ body: b, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
    });
  });

  test('string-safe key quoting; statically hidden Tailwind CTAs never count (Codex #3646 r27)', () => {
    withAffiliateEnv(() => {
      const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
      const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
      // Key-shaped prose INSIDE a string value never corrupts the parse —
      // the invalid risk still flags.
      expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={[{ name: '{foo: bar}', risk: 'invalid', where: 'x', hunt: 'x', eggSac: 'x' }]} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
      // A CTA inside a statically hidden Tailwind wrapper never satisfies
      // the rule; a responsive-visible wrapper still does.
      for (const hid of ['<div class="hidden">[quote](/quote/)</div>', '<div className="invisible">[quote](/quote/)</div>', "<div className={'sr-only'}><InlineCTA /></div>"]) {
        const b = `Intro.\n\n## Sec\n\n${hid}\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>.`;
        expect(affiliateCodes(guardrails.evaluate({ body: b, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      }
      const responsive = `Intro.\n\n## Sec\n\n<div class="hidden md:block">[quote](/quote/)</div>\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>.`;
      expect(affiliateCodes(guardrails.evaluate({ body: responsive, frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
    });
  });

  test('escape decoding; SpiderIdBoard citations via exact required sources (Codex #3646 r26)', () => {
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
    // Hex escapes decode: the runtime value is judged.
    expect(codesOf(guardrails.evaluate({ body: wrap("<InlineCTA tel={'not\\x2da\\x2dphone'} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
    // A species board citing an EXACT brief-required source passes the
    // outbound gate; the same URL without the requirement stays P0.
    const board = wrap('<SpiderIdBoard species={[{"name":"Wolf","risk":"nuisance","where":"x","hunt":"y","eggSac":"z","source":{"label":"UF/IFAS","url":"https://edis.ifas.ufl.edu/topic"}}]} />');
    const withReq = guardrails.evaluate({ body: board, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true, requiredSourceUrls: ['https://edis.ifas.ufl.edu/topic'] });
    expect(codesOf(withReq, 'DISALLOWED_EXTERNAL_LINK')).toBe(0);
    const withoutReq = guardrails.evaluate({ body: board, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true });
    expect(codesOf(withoutReq, 'DISALLOWED_EXTERNAL_LINK')).toBeGreaterThan(0);
  });

  test('lexer-aware spreads; unterminated invocations; JS keys; attr headings; attr URL text (Codex #3646 r25)', () => {
    withAffiliateEnv(() => {
      const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
      const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
      // A regex brace inside an allowed expression cannot hide a later spread.
      expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA headline={/\\{/.test(x)} {...props} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_DESTINATION')).toBeGreaterThan(0);
      // Unterminated invocations are invalid, never silently skipped.
      expect(codesOf(guardrails.evaluate({ body: 'Intro.\n\n## Sec\n\n<InlineCTA headline="x"', frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
      // Ordinary JS identifier keys parse — invalid risk flags.
      expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={[{ name: 'x', risk: 'invalid', where: 'x', hunt: 'x', eggSac: 'x' }]} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
      // A multiline title cannot fake the first section heading.
      const attrHeading = 'Intro.\n\n<div title="\n## fake\n">x</div>\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>\n\n## Real\n\nMore.';
      expect(affiliateCodes(guardrails.evaluate({ body: attrHeading, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:EXCESSIVE_AFFILIATE_LINK_DENSITY');
      // An absolute hub URL in DISPLAY text never flags a route; one in a
      // real href still does.
      const titleUrl = 'Intro.\n\n## Sec\n\n<div title="https://www.wavespestcontrol.com/example-only/">x</div>\n\nProse.';
      expect(codesOf(guardrails.evaluate({ body: titleUrl, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'UNKNOWN_INTERNAL_ROUTE')).toBe(0);
      const hrefUrl = 'Intro.\n\n## Sec\n\n<a href="https://www.wavespestcontrol.com/definitely-not-real/">x</a>\n\nProse.';
      expect(codesOf(guardrails.evaluate({ body: hrefUrl, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'UNKNOWN_INTERNAL_ROUTE')).toBeGreaterThan(0);
    });
  });

  test('hub stamps pass; removing the last affiliate link on refresh blocks; JS-flavored species parse (Codex #3646 r24)', () => {
    withAffiliateEnv(() => {
      const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
      const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
      // Publisher hub stamps never trip the hub-only rule; a spoke does.
      const hubBody = `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>`;
      expect(affiliateCodes(guardrails.evaluate({ body: hubBody, frontmatter: fm({ domains: ['wavespestcontrol.com'], tracking: { domains: ['wavespestcontrol.com'] } }) }, { targetIsBlog: true }))).toEqual([]);
      expect(affiliateCodes(guardrails.evaluate({ body: hubBody, frontmatter: fm({ domains: ['wavespestcontrol.com', 'bradentonpestcontrol.com'] }) }, { targetIsBlog: true }))).toContain('P0:AFFILIATE_POST_NOT_HUB_ONLY');
      // A refresh that removes the last live affiliate link fails closed.
      const prior = `Old.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>`;
      const stripped = guardrails.evaluate({ body: 'New body with no links.\n\n## Sec\n\nProse.', frontmatter: {} }, { targetIsBlog: true, isRefresh: true, priorBody: prior });
      expect(stripped.findings.some((f) => f.code === 'AFFILIATE_LINK_REMOVED_ON_REFRESH')).toBe(true);
      // JS-flavored species (single quotes, trailing comma) parses and validates.
      const jsSpecies = "<SpiderIdBoard species={[{'name': 'Wolf', 'risk': 'weird', 'where': 'x', 'hunt': 'y', 'eggSac': 'z'},]} />";
      expect(codesOf(guardrails.evaluate({ body: wrap(jsSpecies), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    });
  });

  test('static string expressions carry real values the schemas reject (Codex #3646 r23)', () => {
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
    expect(codesOf(guardrails.evaluate({ body: wrap("<InlineCTA tel={'not-a-phone'} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard title={""} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap("<SpiderIdBoard species={'wolf'} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap("<InlineCTA tel={'tel:+19413187612'} />"), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBe(0);
  });

  test('nested components in prop expressions validate; expression-string routes; invalid titles (Codex #3646 r22)', () => {
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
    // A component nested in another component's prop expression validates.
    expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA description={<SpiderIdBoard species={42} />} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard caption={<InlineCTA tel="bad" />} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
    // Expression-string component text never flags a route.
    const exprRoute = "Intro.\n\n## Sec\n\nDocs show {'<InlineCTA ctaHref=\"/example-only/\" />'} as markup.\n\nProse.";
    expect(codesOf(guardrails.evaluate({ body: exprRoute, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'UNKNOWN_INTERNAL_ROUTE')).toBe(0);
    // Invalid trailing title text renders no anchor — never the CTA.
    const badTitle = `Intro.\n\n## Sec\n\nGet a [quote](/quote/ garbage).\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>.`;
    withAffiliateEnv(() => {
      expect(affiliateCodes(guardrails.evaluate({ body: badTitle, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
    });
  });

  test('bare shorthand props fail closed; CTA links need visible labels (Codex #3646 r21)', () => {
    withAffiliateEnv(() => {
      const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
      const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
      // JSX shorthand passes {true} — never a string/array.
      expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard species />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
      expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA tel />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
      // An empty-label link renders an invisible anchor — not the CTA.
      for (const cta of ['[](/quote/)', '[  ](/quote/)']) {
        const b = `Intro.\n\n## Sec\n\nGet a ${cta}.\n\nUse <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>.`;
        expect(affiliateCodes(guardrails.evaluate({ body: b, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
      }
    });
  });

  test('AffiliateLink nested in a prop expression is COUNTED; keyword properties are division (Codex #3646 r20)', () => {
    withAffiliateEnv(() => {
      // A component passed as a prop renders — it counts and parks.
      const nested = '<InlineCTA description={<AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>} />';
      expect(guardrails.affiliateProductIdsIn(nested)).toEqual(['rain-gauge']);
      const selfClosing = '<InlineCTA description={<AffiliateLink product="rain-gauge" placement="primary-rec" />} />';
      expect(guardrails.affiliateProductIdsIn(selfClosing)).toEqual(['rain-gauge']);
      // obj.return / total is division — the component after it stays counted.
      expect(guardrails.affiliateProductIdsIn('{obj.return / total && <AffiliateLink product="rain-gauge" placement="primary-rec">y</AffiliateLink>}')).toEqual(['rain-gauge']);
      // Quoted display text still never counts.
      expect(guardrails.affiliateProductIdsIn('<div title="<AffiliateLink product=\u0022x\u0022 />">y</div>')).toEqual([]);
    });
  });

  test('spread AffiliateLink props; exact post_type; attr-text and stale-example routes (Codex #3646 r19)', () => {
    withAffiliateEnv(() => {
      // A spread can override product/placement — rejected outright.
      const spread = `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement="primary-rec" {...{product: "other"}} />`;
      expect(affiliateCodes(guardrails.evaluate({ body: spread, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:INVALID_AFFILIATELINK_PROPS');
      // post_type compares EXACT — " Protocol " and "PROTOCOL" are not eligible.
      for (const pt of [' protocol ', 'PROTOCOL']) {
        const r = guardrails.evaluate({ body: `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>`, frontmatter: fm({ post_type: pt }) }, { targetIsBlog: true });
        expect(affiliateCodes(r)).toContain('P0:AFFILIATE_LINK_ON_PROTECTED_PAGE');
      }
      // Attr display text never flags a route...
      const attrText = "Intro.\n\n## Sec\n\n<div title='<InlineCTA ctaHref=\"/example-only/\" />'>x</div>\n\nProse.";
      expect(guardrails.evaluate({ body: attrText, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }).findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
      // ...and a route living only in a fenced example of the PRIOR body
      // grants no refresh exemption for a newly rendered occurrence.
      const prior = 'Old intro.\n\n```mdx\n<a href="/dead-example-route/">x</a>\n```\n\nOld prose.';
      const refreshed = 'New intro.\n\n[link](/dead-example-route/)\n\nNew prose.';
      const r2 = guardrails.evaluate({ body: refreshed, frontmatter: {} }, { targetIsBlog: true, isRefresh: true, priorBody: prior });
      expect(r2.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    });
  });

  test('nested-brace prop expressions, non-rendered route examples, SpiderIdBoard contract (Codex #3646 r18)', () => {
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    const codesOf = (r, code) => r.findings.filter((f) => f.code === code).length;
    // A nested-brace object expression is consumed whole and rejected for a string prop.
    const nested = guardrails.evaluate({ body: wrap('<InlineCTA headline={{"x":"y"}} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true });
    expect(codesOf(nested, 'INVALID_INLINECTA_PROPS')).toBeGreaterThan(0);
    // A fenced or commented InlineCTA example never flags a route.
    const fenced = 'Intro.\n\n## Sec\n\n```mdx\n<InlineCTA ctaHref="/example-only/" />\n```\n\n{/* <a href="/also-example/">x</a> */}\n\nProse.';
    expect(codesOf(guardrails.evaluate({ body: fenced, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'UNKNOWN_INTERNAL_ROUTE')).toBe(0);
    // ...while a rendered dead ctaHref still does.
    expect(codesOf(guardrails.evaluate({ body: wrap('<InlineCTA ctaHref="/definitely-not-a-real-page/" />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'UNKNOWN_INTERNAL_ROUTE')).toBeGreaterThan(0);
    // SpiderIdBoard: the vendored prop contract holds.
    for (const bad of [
      '<SpiderIdBoard species={42} />',
      '<SpiderIdBoard species="wolf spider" />',
      '<SpiderIdBoard species={[{"name":"Wolf spider","risk":"weird","where":"x","hunt":"y","eggSac":"z"}]} />',
      '<SpiderIdBoard species={[]} />',
      '<SpiderIdBoard madeUp="x" />',
      '<SpiderIdBoard title="" />',
    ]) {
      expect(codesOf(guardrails.evaluate({ body: wrap(bad), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBeGreaterThan(0);
    }
    const goodBoard = '<SpiderIdBoard title="SWFL spiders" species={[{"name":"Wolf spider","sciName":"Lycosidae","risk":"nuisance","glyph":"hunter","where":"Ground level","hunt":"Roams at night","eggSac":"Carried on spinnerets","source":{"label":"UF/IFAS","url":"https://entnemdept.ufl.edu/x"}}]} />';
    expect(codesOf(guardrails.evaluate({ body: wrap(goodBoard), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBe(0);
    // Opaque species expressions stay unvalidated (astro parity).
    expect(codesOf(guardrails.evaluate({ body: wrap('<SpiderIdBoard species={speciesRows} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }), 'INVALID_SPIDERIDBOARD_PROPS')).toBe(0);
  });

  test('expression-literal InlineCTA props and unknown AffiliateLink props fail closed (Codex #3646 r17)', () => {
    withAffiliateEnv(() => {
      const propCodes = (r) => r.findings.filter((f) => f.code === 'INVALID_INLINECTA_PROPS').length;
      const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
      // Simple-literal expressions are parsed by the astro prop validator
      // and rejected against the string schemas.
      for (const bad of ['<InlineCTA tel={false} />', '<InlineCTA headline={42} />', '<InlineCTA description={null} />', '<InlineCTA ctaLabel={["a"]} />']) {
        expect(propCodes(guardrails.evaluate({ body: wrap(bad), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }))).toBeGreaterThan(0);
      }
      // Opaque expressions stay unvalidated astro-side, so they pass here.
      expect(propCodes(guardrails.evaluate({ body: wrap('<InlineCTA headline={someVar} />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }))).toBe(0);
      // An extra AffiliateLink prop is rejected before the park exists.
      const extraProp = `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement="primary-rec" foo="bar">x</AffiliateLink>`;
      expect(affiliateCodes(guardrails.evaluate({ body: extraProp, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:INVALID_AFFILIATELINK_PROPS');
      const clean = `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement="primary-rec">x</AffiliateLink>`;
      expect(affiliateCodes(guardrails.evaluate({ body: clean, frontmatter: fm() }, { targetIsBlog: true }))).toEqual([]);
    });
  });

  test('the FULL InlineCTA prop contract holds: unknown props and invalid tel block every draft (Codex #3646 r16)', () => {
    const propCodes = (r) => r.findings.filter((f) => f.code === 'INVALID_INLINECTA_PROPS').length;
    const wrap = (tag) => `Intro.\n\n## Section\n\n${tag}\n\nMore prose.`;
    expect(propCodes(guardrails.evaluate({ body: wrap('<InlineCTA tel="not-a-phone" />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }))).toBeGreaterThan(0);
    expect(propCodes(guardrails.evaluate({ body: wrap('<InlineCTA madeUpProp="x" />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }))).toBeGreaterThan(0);
    // Case-sensitive names: ctahref is NOT the ctaHref prop.
    expect(propCodes(guardrails.evaluate({ body: wrap('<InlineCTA ctahref="/quote/" />'), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }))).toBeGreaterThan(0);
    // The full valid prop set passes.
    const ok = '<InlineCTA eyebrow="Local help" headline="Need a hand?" description="We can treat it." ctaLabel="Get a quote" ctaHref="/quote/" phone="(941) 318-7612" tel="tel:+19413187612" />';
    expect(propCodes(guardrails.evaluate({ body: wrap(ok), frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }))).toBe(0);
  });

  test('InlineCTA ctaHref routes through the internal-route allowlist; destinations are exact (Codex #3646 r15)', () => {
    withAffiliateEnv(() => {
      // A root-relative ctaHref to a route this repo cannot prove exists is
      // UNKNOWN_INTERNAL_ROUTE — a dead customer-facing CTA never publishes.
      const dead = 'Intro.\n\n## Sec\n\n<InlineCTA ctaHref="/definitely-not-a-real-page/" />\n\nProse.';
      const r = guardrails.evaluate({ body: dead, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true });
      expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
      const live = 'Intro.\n\n## Sec\n\n<InlineCTA ctaHref="/quote/" />\n\nProse.';
      expect(guardrails.evaluate({ body: live, frontmatter: { post_type: 'protocol' } }, { targetIsBlog: true }).findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
      // Angle-bracket destinations keep internal whitespace: /quote/%20 is
      // not the service route (astro parity).
      const spaced = `Intro.\n\n## Sec\n\nGet a [quote](</quote/ >).\n\nUse ${link('rain-gauge')}.`;
      expect(affiliateCodes(guardrails.evaluate({ body: spaced, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P1:SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE');
    });
  });

  test('whitespace-padded product/placement props fail closed against the exact astro contract (Codex #3646 r11)', () => {
    withAffiliateEnv(() => {
      const padded = `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product=" rain-gauge " placement="primary-rec">x</AffiliateLink>`;
      expect(affiliateCodes(guardrails.evaluate({ body: padded, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:UNREGISTERED_AFFILIATE_LINK');
      const paddedPlacement = `Intro.\n\n## Sec\n\n[quote](/quote/) <AffiliateLink product="rain-gauge" placement=" primary-rec ">x</AffiliateLink>`;
      expect(affiliateCodes(guardrails.evaluate({ body: paddedPlacement, frontmatter: fm() }, { targetIsBlog: true }))).toContain('P0:AFFILIATE_PLACEMENT_NOT_ALLOWED');
    });
  });

  test('every affiliate finding code has a gate-retry directive', () => {
    const { GATE_RETRY_INSTRUCTIONS } = require('../services/content/gate-retry-directives');
    for (const code of [
      'UNREGISTERED_AFFILIATE_LINK', 'AFFILIATE_LINK_WITHOUT_DISCLOSURE', 'AFFILIATE_LINK_IN_META',
      'AFFILIATE_LINK_ADDED_ON_REFRESH', 'AFFILIATE_LINK_ON_PROTECTED_PAGE', 'PROHIBITED_AFFILIATE_PRODUCT',
      'INACTIVE_OR_EXPIRED_AFFILIATE_PRODUCT', 'PESTICIDE_LINK_WITHOUT_CURRENT_LABEL_REVIEW',
      'SERVICE_CTA_MISSING_FROM_LOCAL_ARTICLE', 'EXCESSIVE_AFFILIATE_LINK_DENSITY', 'AFFILIATE_PLACEMENT_NOT_ALLOWED',
      'AFFILIATE_DISCLOSURE_WITHOUT_LINKS', 'AFFILIATE_POST_NOT_HUB_ONLY', 'INVALID_INLINECTA_PROPS', 'INVALID_AFFILIATELINK_PROPS', 'INVALID_SPIDERIDBOARD_PROPS', 'AFFILIATE_LINK_REMOVED_ON_REFRESH',
      'EMPTY_AFFILIATE_LINK_TEXT', 'AFFILIATE_PRODUCT_NOT_IN_BRIEF',
    ]) {
      expect(typeof GATE_RETRY_INSTRUCTIONS[code]).toBe('string');
    }
  });
});

describe('outbound-link gate: operator-intercept citation exceptions (Codex round 1)', () => {
  test('required_sources hosts are allowed for that draft (binding must-link citations)', () => {
    const r = guardrails.evaluate(
      { body: 'See [the study](https://news.example.org/study-2026) for details.' },
      { requiredSourceUrls: ['https://news.example.org/study-2026'] },
    );
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
  test('operatorCitations allows curated citation hosts, subdomains included — never a competitor site', () => {
    for (const body of [
      'Per [UF/IFAS](https://entnemdept.ufl.edu/creatures/) research.',
      'Per [FDACS](https://www.fdacs.gov/Consumer-Resources) guidance.',
    ]) {
      const r = guardrails.evaluate({ body }, { operatorCitations: true });
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
    }
    // Owner ruling 2026-09-28: a blog post never links a competitor's site.
    // Curated competitor source hosts used to be citable on operator drafts;
    // that allowance is gone (deliberate contract change).
    const r = guardrails.evaluate({ body: 'Per [Orkin\'s published terms](https://www.orkin.com/terms).' }, { operatorCitations: true });
    expect(r.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['DISALLOWED_EXTERNAL_LINK', 'COMPETITOR_LINK']));
  });
  test('operatorCitations still blocks non-curated hosts and suffix-spoofed domains', () => {
    expect(guardrails.evaluate({ body: 'Buy [links](https://spam.example/x).' }, { operatorCitations: true })
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(true);
    // Trusted names embedded in attacker-controlled hostnames do not qualify.
    expect(guardrails.evaluate({ body: 'See https://evil-ufl.com/x now.' }, { operatorCitations: true })
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(true);
    expect(guardrails.evaluate({ body: 'See https://ufl.edu.example.net/x now.' }, { operatorCitations: true })
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(true);
  });
  test('curated citation sources also work without operator flags', () => {
    const r = guardrails.evaluate({ body: 'Per [UF/IFAS](https://entnemdept.ufl.edu/creatures/).' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(false);
  });
});

describe('outbound-link gate: unsafe schemes in Markdown destinations (Codex round 1)', () => {
  test('markdown links with javascript:/data: destinations are P0 (no href= text to match)', () => {
    for (const body of ['Click [here](javascript:alert(1)) now.', 'See [this](data:text/html;base64,xyz) file.']) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.pass).toBe(false);
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });
  test('relative markdown destinations are unaffected', () => {
    const r = guardrails.evaluate({ body: 'See [pricing](/pest-control-calculator/) today.' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('outbound-link gate: scheme + mailto hardening (Codex round 2)', () => {
  test('non-http absolute schemes are P0 even to otherwise-benign hosts', () => {
    for (const body of [
      'Grab the [file](ftp://spam.example/x) today.',
      '<a href="ftp://spam.example/x">download</a>',
      'Old-school gopher://archive.example/1 reference.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });
  test('angle-bracketed unsafe Markdown destinations are P0', () => {
    const r = guardrails.evaluate({ body: 'Click [here](<javascript:alert(1)>) now.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
  test('mailto recipient is validated before the query string (endsWith spoof)', () => {
    const r = guardrails.evaluate({ body: 'Email [us](mailto:attacker@gmail.com?subject=info@wavespestcontrol.com).' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
  test('every comma-separated mailto recipient must be on the business domain', () => {
    expect(guardrails.evaluate({ body: 'Email [both](mailto:info@wavespestcontrol.com,bob@gmail.com).' }, {})
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(true);
    expect(guardrails.evaluate({ body: 'Email [both](mailto:info@wavespestcontrol.com,office@wavespestcontrol.com).' }, {})
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
  test('a business mailto with a subject query still passes', () => {
    const r = guardrails.evaluate({ body: 'Email [us](mailto:info@wavespestcontrol.com?subject=Quote%20request).' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('outbound-link gate: schemes WITHOUT :// in link destinations (Codex round 3)', () => {
  test('non-http schemes lacking :// are P0 in markdown, href, and autolink destinations', () => {
    for (const body of [
      'Grab the [file](ftp:spam.example/file) now.',
      '<a href="webcal:evil.example">calendar</a>',
      'Subscribe via <webcal:evil.example/feed> today.',
      'Call <tel:2125551234> now.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });
  test('prose colons, ratios, and angle-bracketed http autolinks do not trip the scheme scan', () => {
    for (const body of [
      'Plain prose with a colon: nothing else here.',
      'The ratio is 3:1 for termite baiting.',
      'Per <https://wavespestcontrol.com/blog/termites/> for details.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
    }
  });
});

describe('outbound-link gate: Waves tel links + no-slash http (Codex round 4)', () => {
  test('the writer-mandated tap-to-call Waves link passes', () => {
    for (const body of [
      'Call us at [(941) 297-5749](tel:+19412975749) for a same-day quote.',
      'Call [(941) 297-2606](tel:9412972606).',
      'Dial <tel:+19412972817> now.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
    }
  });
  test('a tel link to a NON-Waves number is P0', () => {
    const r = guardrails.evaluate({ body: 'Call [me](tel:+12125551234) instead.' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
  test('no-slash http(s) destinations are P0 (browsers navigate them but the host scan never saw them)', () => {
    for (const body of [
      '[spam](http:evil.com) here.',
      '<a href="https:evil.com/x">x</a>',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });
});

describe('outbound-link gate: universal tel validation, reference defs, trailing punctuation (Codex round 5)', () => {
  test('EVERY tel: destination reaches the Waves check — short/vanity forms included', () => {
    for (const body of ['Call [911](tel:911) in an emergency.', 'Call [us](tel:abc).']) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });
  test('Waves tracking lines (twilio-numbers isOwnedNumber) are valid tel targets', () => {
    const r = guardrails.evaluate({ body: 'Tracking line [(941) 326-5011](tel:+19413265011) for Bradenton.' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
  test('reference-style Markdown definitions are scanned like inline destinations', () => {
    for (const body of [
      '[click][bad] link\n\n[bad]: javascript:alert(1)',
      '[click][bad] link\n\n[bad]: ftp:evil.example/x',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
    for (const body of [
      '[ok][ref]\n\n[ref]: /pest-control-calculator/',
      '[ok][ref]\n\n[ref]: https://wavespestcontrol.com/blog/',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
    }
  });
  test('trailing sentence punctuation is trimmed before host validation (no false P0 on legit links)', () => {
    for (const body of [
      'See https://wavespestcontrol.com, then call us.',
      'Visit https://wavespestcontrol.com/blog/. Then decide.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
    }
    // trimming must not open a hole for actually-external hosts
    const spam = guardrails.evaluate({ body: 'See https://spam.example, then run.' }, {});
    expect(spam.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
});

describe('outbound-link gate: angle-bracket protocol-relative, entity-encoded schemes, mailto headers (Codex round 6)', () => {
  test('angle-bracketed protocol-relative destinations are P0 (inline and reference-style)', () => {
    for (const body of [
      'Click [x](<//evil.example/x>) now.',
      '[x][r] link\n\n[r]: <//evil.example/x>',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });
  test('entity-encoded schemes are decoded before the scan (what the browser sees)', () => {
    for (const body of [
      '<a href="javascript&#58;alert(1)">x</a>',
      '<a href="javascript&#x3a;alert(1)">x</a>',
      '<a href="javascript&colon;alert(1)">x</a>',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
    // single decode, like a browser: &amp;#58; renders as literal text
    const prose = guardrails.evaluate({ body: 'Literal text about &amp;#58; entities in prose.' }, {});
    expect(prose.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
  test('mailto to/cc/bcc query headers are held to the same recipient allowlist', () => {
    const bcc = guardrails.evaluate({ body: 'Email [us](mailto:info@wavespestcontrol.com?bcc=attacker@gmail.com).' }, {});
    expect(bcc.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    const ok = guardrails.evaluate({ body: 'Email [us](mailto:info@wavespestcontrol.com?cc=office@wavespestcontrol.com&subject=Hi).' }, {});
    expect(ok.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('control-char destinations, padded tel digits, semicolon recipients (Codex round 9)', () => {
  test('embedded tab/newline in a link destination is P0 (browsers strip them while parsing)', () => {
    for (const body of [
      '<a href="java&#x09;script:alert(1)">x</a>',
      '[x](java&#10;script:alert(1))',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });
  test('tel links must be a dialable Waves shape — a padded number ending in an owned line is P0', () => {
    for (const body of ['Call [x](tel:9999412975749).', 'Call [x](tel:219412975749).']) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
    expect(guardrails.evaluate({ body: 'Call [(941) 297-5749](tel:+19412975749).' }, {})
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
  test('mailto recipients split on semicolons too (address portion and headers)', () => {
    expect(guardrails.evaluate({ body: 'Email [x](mailto:attacker@gmail.com;info@wavespestcontrol.com?subject=Hi).' }, {})
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    expect(guardrails.evaluate({ body: 'Email [x](mailto:info@wavespestcontrol.com?cc=attacker@gmail.com%3Binfo@wavespestcontrol.com).' }, {})
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    expect(guardrails.evaluate({ body: 'Email [us](mailto:info@wavespestcontrol.com;office@wavespestcontrol.com).' }, {})
      .findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('quoted prices + encoded mailto header names (Codex round 8)', () => {
  test('quoted amounts are hard prices too', () => {
    expect(guardrails.findHardcodedPrice('The plan is "$9" per month flat.')).toBeTruthy();
    expect(guardrails.findHardcodedPrice('He quoted "$1,200" for the bond.')).toBeTruthy();
    // calculator framing still exempts
    expect(guardrails.findHardcodedPrice('Use the calculator to estimate — plans from $45 depend on size.')).toBeNull();
  });
  test('percent-encoded mailto header NAMES are decoded before the to/cc/bcc check', () => {
    const r = guardrails.evaluate({ body: 'Email [x](mailto:info@wavespestcontrol.com?b%63c=attacker@gmail.com).' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
});

describe('outbound-link gate: encoded mailto separators, IP/localhost hosts, semicolonless entities (Codex round 7)', () => {
  test('percent-encoded separators in the mailto address are decoded before allowlisting', () => {
    const spoof = guardrails.evaluate({ body: 'Email [x](mailto:attacker@gmail.com%2Cinfo@wavespestcontrol.com).' }, {});
    expect(spoof.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    const ok = guardrails.evaluate({ body: 'Email [us](mailto:info@wavespestcontrol.com%2Coffice@wavespestcontrol.com).' }, {});
    expect(ok.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
  test('protocol-relative IP, IPv6, and localhost destinations are P0 (no alphabetic TLD required)', () => {
    for (const body of [
      'Click [x](//127.0.0.1/x) now.',
      'Load //192.168.1.1/x today.',
      '<a href="//localhost/x">x</a>',
      'Try [x](//[::1]/admin) now.',
      // Userinfo before the host: the browser still goes to the host (Codex r7 on #5191).
      'See [x](//user@spam-example.com/x) now.',
      '<a href="//a@b@spam-example.com">x</a>',
      // Markdown escapes are removed before a link is built (Codex r8 on #5191).
      'See [x](\\/\\/spam-example.com/x) now.',
      'See [x](https\\://spam-example.com/x) now.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
    // prose slashes and ordinary escapes still don't trip
    for (const body of ['Rates vary and//or depend on size.', 'Plain \\*stars\\* and [UF](https://edis.ifas.ufl.edu/x).']) {
      const prose = guardrails.evaluate({ body }, {});
      expect(prose.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
    }
  });
  test('semicolonless numeric entities decode like a browser (greedy digit consumption included)', () => {
    // decimal: 'a' is not a decimal digit, so &#58alert(1) is a live javascript: link
    const dec = guardrails.evaluate({ body: '<a href="javascript&#58alert(1)">x</a>' }, {});
    expect(dec.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    // hex: '/' stops consumption, so &#x3a//evil is a live javascript: link
    const hex = guardrails.evaluate({ body: '<a href="javascript&#x3a//evil.example">x</a>' }, {});
    expect(hex.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    // browser parity, not over-blocking: &#x3aalert greedily consumes "3aa"
    // (U+03AA) — a browser does NOT produce a javascript: link there, and
    // neither do we; plain prose references stay clean
    const prose = guardrails.evaluate({ body: 'Item &#10 on the list is fine prose.' }, {});
    expect(prose.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('MDX expression props, unquoted destinations, decoded mailto controls (Codex round 10)', () => {
  test('JSX string-expression link props are scheme-scanned (posts publish as MDX)', () => {
    // React renders href={"javascript:..."} as a real link destination — the
    // quote-anchored attribute regex alone never saw inside the braces.
    const dq = guardrails.evaluate({ body: '<a href={"javascript:alert(1)"}>x</a>' }, {});
    expect(dq.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    const sq = guardrails.evaluate({ body: "<a href={'data:text/html,hi'}>x</a>" }, {});
    expect(sq.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    // internal path in an expression prop is fine
    const ok = guardrails.evaluate({ body: '<a href={"/services/pest-control"}>x</a>' }, {});
    expect(ok.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });

  test('unquoted href/src values fail closed on embedded control characters', () => {
    // The HTML tokenizer appends character-reference results to an unquoted
    // value without terminating it, so href=java&#x09;script: really is a
    // tab-smuggled javascript: link that the contiguous scheme regex misses.
    const r = guardrails.evaluate({ body: '<a href=java&#x09;script:alert(1)>x</a>' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });

  test('mailto addresses and headers that DECODE to control characters are P0', () => {
    // %0A/%0D become separators/header breaks in mail clients: the split on
    // [,;] left "attacker@x\ninfo@waves…" as ONE string that happens to end
    // on the allowed domain.
    const addr = guardrails.evaluate({ body: 'Email [x](mailto:attacker@gmail.com%0Ainfo@wavespestcontrol.com).' }, {});
    expect(addr.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    const header = guardrails.evaluate({ body: 'Email [x](mailto:info@wavespestcontrol.com?cc=attacker@gmail.com%0Dinfo@wavespestcontrol.com).' }, {});
    expect(header.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    // clean single- and multi-recipient mailtos still pass
    const ok = guardrails.evaluate({ body: 'Email [us](mailto:info@wavespestcontrol.com?cc=office@wavespestcontrol.com).' }, {});
    expect(ok.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('template-literal / dynamic JSX props, LF-smuggled unquoted values (Codex round 11)', () => {
  test('template-literal link props are scheme-scanned like quoted ones', () => {
    const js = guardrails.evaluate({ body: '<a href={`javascript:alert(1)`}>x</a>' }, {});
    expect(js.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    const data = guardrails.evaluate({ body: '<img src={`data:text/html,hi`}>' }, {});
    expect(data.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    // a plain internal-path template literal is still fine
    const ok = guardrails.evaluate({ body: '<a href={`/services/pest-control`}>x</a>' }, {});
    expect(ok.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });

  test('NON-literal JSX expression destinations fail closed (interpolation, concatenation, identifiers)', () => {
    // A computed destination cannot be statically validated at all — the
    // scheme regexes only ever see contiguous literals, so anything dynamic
    // is P0 by policy rather than trusting what the pieces look like.
    for (const body of [
      '<a href={`java${"x"}script:alert(1)`}>x</a>',
      "<a href={'java'+'script:alert(1)'}>x</a>",
      '<a href={someVar}>x</a>',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });

  test('unquoted values fail closed on decoded LINE FEEDS too, without false-failing multi-line JSX', () => {
    // &#10; decodes to \n INSIDE an unquoted value (the tokenizer does not
    // terminate on a decoded reference), same smuggling class as tab/CR.
    const lf = guardrails.evaluate({ body: '<a href=java&#10;script:alert(1)>x</a>' }, {});
    expect(lf.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    // ...but a real newline BETWEEN props (formatted JSX, no colon in the
    // value) is formatting, not smuggling — the arm requires the scheme colon.
    const formatted = guardrails.evaluate({ body: '<a href=/services\n  target=_blank>book</a>' }, {});
    expect(formatted.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('case-insensitive control-character destination scan (Codex round 12)', () => {
  test('uppercase HREF/SRC hit the control-char arms like lowercase (browsers are case-insensitive)', () => {
    for (const body of [
      '<a HREF="java&#x09;script:alert(1)">x</a>',
      '<img SRC=java&#10;script:alert(1)>',
      '<a Href={`java&#x0d;script:alert(1)`}>x</a>',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
    // clean uppercase attribute is not a false positive
    const ok = guardrails.evaluate({ body: '<a HREF="/services/pest-control">x</a>' }, {});
    expect(ok.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('named control entities + literal-vs-entity unquoted controls (Codex round 13)', () => {
  test('&Tab;/&NewLine; named references decode like the numeric control forms', () => {
    for (const body of [
      '<a href="java&Tab;script:alert(1)">x</a>',
      '<a href=java&NewLine;script:alert(1)>x</a>',
      'Click [x](java&Tab;script:alert(1)) now.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });

  test('a LEADING entity control in an unquoted value fails closed too', () => {
    // The tokenizer keeps a char-reference control at the START of an
    // unquoted value; URL parsing then strips it, leaving javascript: live.
    const r = guardrails.evaluate({ body: '<a href=&#9;javascript:alert(1)>x</a>' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });

  test('literal newline between unquoted props never false-fails — even with a colon in a later prop', () => {
    // The sentinel design distinguishes what the round-11 colon heuristic
    // could not: a literal control TERMINATES an unquoted value (plain
    // formatting), only entity-decoded controls stay inside it.
    const r = guardrails.evaluate({ body: '<a href=/services\n aria-label="Pest: control">book</a>' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });

  test('entity-decoded control inside a mailto address is P0 (sentinel is a C0 control)', () => {
    const r = guardrails.evaluate({ body: 'Email [x](mailto:attacker@gmail.com&#10;info@wavespestcontrol.com).' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
});

describe('CRLF in non-recipient mailto headers (Codex round 14)', () => {
  test('decoded CR/LF in subject/body headers is P0 — header separators smuggle recipients', () => {
    // ?subject=Hi%0Abcc:attacker@… — the old order skipped non-recipient
    // keys BEFORE decoding, so the injected line break never got checked.
    const subj = guardrails.evaluate({ body: 'Email [x](mailto:info@wavespestcontrol.com?subject=Hi%0Abcc:attacker@gmail.com).' }, {});
    expect(subj.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    const bodyHdr = guardrails.evaluate({ body: 'Email [x](mailto:info@wavespestcontrol.com?body=Hello%0Dbcc:attacker@gmail.com).' }, {});
    expect(bodyHdr.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
  });
  test('control-clean non-recipient headers still pass', () => {
    const r = guardrails.evaluate({ body: 'Email [us](mailto:info@wavespestcontrol.com?subject=Service%20question).' }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('JSX spread attributes fail closed (Codex round 16)', () => {
  test('spread-delivered href has no literal href= token — any "{..." is P0', () => {
    for (const body of [
      '<a {...{href:"javascript:alert(1)"}}>x</a>',
      '<a { ...linkProps }>book now</a>',
      '<img {...imgProps} alt="lawn" />',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK' && f.severity === 'P0')).toBe(true);
    }
  });
  test('spread-free drafts with normal links, braces, and prose ellipses still pass', () => {
    const r = guardrails.evaluate({
      body: 'Chinch bugs damage lawns fast... and quietly. See our [treatment plans](/services/lawn-care) or <a href="/contact">contact us</a> today.',
    }, {});
    expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(false);
  });
});

describe('product-claim guard (P1 PRODUCT_CLAIM)', () => {
  test('professional product brand blocks', () => {
    const r = guardrails.evaluate({ body: 'The gel pros reach for is Advion — place pea-sized dabs along the trail.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM' && f.severity === 'P1')).toBe(true);
  });

  test('active ingredient blocks', () => {
    const r = guardrails.evaluate({ body: 'Look for a bait whose active ingredient is indoxacarb for slow knockdown.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });

  test('tech inventory claim blocks', () => {
    const r = guardrails.evaluate({ body: 'A sweet gel — which is what our techs carry on every ant call.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });

  test('product claim hiding in meta description blocks', () => {
    const r = guardrails.evaluate({ body: 'Generic bait guidance.', frontmatter: { meta_description: 'Why Termidor is the pro choice for SWFL ants.' } }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });

  test('consumer-brand cautionary mention and generic class language pass', () => {
    const r = guardrails.evaluate({ body: 'Do not blast the trail with Raid or Ortho Home Defense. Use a slow-acting, sugar-based bait gel labeled for indoor use instead, and homemade borax bait is risky to dose.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
  });

  test('professional product as an informational TOPIC passes (no recommendation context)', () => {
    const r = guardrails.evaluate({
      body: 'Bait stations target the colony itself.',
      frontmatter: { title: 'Sentricon in Southwest Florida', meta_description: 'How termite bait stations work in Southwest Florida sandy soil, and what a monitored bait program actually covers for SWFL homeowners.' },
    }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
  });
});

describe('prevention-promise guard (P1 PREVENTION_PROMISE)', () => {
  test('"keeps them from coming back" blocks', () => {
    const r = guardrails.evaluate({ body: 'Sealing the slab gap keeps the ants from coming back next month.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE' && f.severity === 'P1')).toBe(true);
  });

  test('"prevents next month\'s trail" blocks', () => {
    const r = guardrails.evaluate({ body: 'A quarterly program prevents next month’s trail entirely.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('guaranteed elimination blocks', () => {
    const r = guardrails.evaluate({ body: 'Our approach is guaranteed elimination of roaches in one visit.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('"gets rid of ants for good" blocks', () => {
    const r = guardrails.evaluate({ body: 'This plan gets rid of the ants for good.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('reduced-recurrence + callback phrasing passes', () => {
    const r = guardrails.evaluate({ body: 'No honest company will promise you will never see another ant. A quarterly program reduces recurrence, and if ants flare up between visits the re-treatment is free. Prevention tips: fix moisture, trim landscaping. Whenever storms hit, expect scouts.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
  });

  test('non-pest "prevents X from" phrasing passes', () => {
    const r = guardrails.evaluate({ body: 'A door sweep prevents rainwater from pooling at the threshold, and mulch spacing prevents moisture buildup along the slab.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
  });
});

describe('product-claim guard — round-2 hardening (Codex findings)', () => {
  test('passive usage claim blocks ("Advion is applied…")', () => {
    const r = guardrails.evaluate({ body: 'Advion is applied in pea-sized dabs along ant trails.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });

  test('inventory "rely on" phrasing blocks', () => {
    const r = guardrails.evaluate({ body: 'Our technicians rely on Advion for sweet-feeding ants.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });

  test('efficacy claims after the brand block', () => {
    for (const body of ['Advion works best for ants in Florida kitchens.', 'Advion kills ants quickly and quietly.']) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
    }
  });

  test('ambiguous brand words in ordinary prose pass', () => {
    const r = guardrails.evaluate({ body: 'Use these prevention steps in tandem, and use labeled bait to target phantom ants on the premises.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
  });

  test('ambiguous brand word next to a product noun blocks', () => {
    const r = guardrails.evaluate({ body: 'A can of Phantom aerosol handles the voids.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });
});

describe('prevention-promise guard — round-2 hardening (Codex findings)', () => {
  test('a later promise is caught even after an exempt disclaimer of the same shape', () => {
    const r = guardrails.evaluate({ body: 'No honest company will promise you will never see another ant. Our service means you will never see another ant.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('future-period promise requires a pest object', () => {
    const ok = guardrails.evaluate({ body: 'Autopay prevents next month’s water bill surprise.' }, {});
    expect(ok.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
    const bad = guardrails.evaluate({ body: 'One treatment prevents next month’s ant trail.' }, {});
    expect(bad.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('bare service-subject promises block', () => {
    for (const body of [
      'This quarterly treatment prevents infestations.',
      'Our treatment eliminates ants in your home.',
      'A professional application eradicates cockroaches.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
    }
  });

  test('qualifier promises block (comparison-table row shape)', () => {
    const r = guardrails.evaluate({ body: '<ComparisonTable rows={[{"label":"Prevents future infestations","values":["No","Yes"]}]} />' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('question framing and homeowner how-to phrasing stay legal', () => {
    const r = guardrails.evaluate({ body: 'How do I get rid of sugar ants? This guide walks you through the bait-first plan that reduces recurrence, and these steps make it harder for the next scout.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
  });
});

describe('prevention-promise guard — round-3 hardening (Codex findings)', () => {
  test('a disclaimer cannot shield a promise in the NEXT sentence', () => {
    const r = guardrails.evaluate({ body: 'No honest company can promise permanent prevention. Our treatment eliminates ants.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('same-sentence disclaimer still exempts', () => {
    const r = guardrails.evaluate({ body: 'No honest company will promise you will never see another ant, and we will not either.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
  });

  test('past-tense passive product usage blocks', () => {
    const r = guardrails.evaluate({ body: 'Advion was applied in pea-sized dabs along ant trails.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });
});

describe('prevention/product guards — round-4 hardening (Codex findings)', () => {
  test('a disclaimer cannot shield a coordinated promise in the SAME sentence', () => {
    const r = guardrails.evaluate({ body: 'No honest company will promise you will never see another ant, but our service eliminates ants.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('the claim directly governed by the negated promise stays exempt', () => {
    const r = guardrails.evaluate({ body: 'No honest company will promise you will never see another ant — Florida does not work that way.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
  });

  test('non-product tool/inventory statements pass', () => {
    const r = guardrails.evaluate({ body: 'Our team uses inspection notes to tailor each visit, and our technicians use moisture meters to find leaks.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
  });

  test('product-context inventory statements still block', () => {
    const r = guardrails.evaluate({ body: 'Our techs carry more than one bait on every ant call.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });
});

describe('guards — round-5 polish (Codex findings)', () => {
  test('product noun must be the OBJECT of the inventory verb', () => {
    const ok = guardrails.evaluate({ body: 'Our team uses inspection notes to decide where bait should go.' }, {});
    expect(ok.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
    const bad = guardrails.evaluate({ body: 'Our techs carry more than one bait on every ant call.' }, {});
    expect(bad.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });

  test('"we don\'t promise" disclaimers are exempt', () => {
    const r = guardrails.evaluate({ body: 'We don’t promise you will never see another ant.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
  });

  test('"ants will never come back" blocks', () => {
    const r = guardrails.evaluate({ body: 'Our treatment means the ants will never come back.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });
});

// Round 8 (Codex P1): DIRECTLY negated claims are the honest disclaimers the
// gate exists to encourage — they must be exempt, while every affirmative
// shape from rounds 1-5 keeps flagging.
describe('prevention-promise guard — round-8 hardening (directly negated claims)', () => {
  test('"does not eliminate" disclaimers are exempt (the flagged case)', () => {
    const r = guardrails.evaluate({ body: 'This treatment does not eliminate ants.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
  });

  test('"won\'t eliminate" disclaimers are exempt — curly AND straight apostrophes', () => {
    for (const body of ['This treatment won’t eliminate ants.', "This treatment won't eliminate ants."]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
    }
  });

  test('two-word auxiliary negation in the subject gap is exempt ("will not eliminate")', () => {
    const r = guardrails.evaluate({ body: 'The treatment will not eliminate ants overnight.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
  });

  test('other negated auxiliaries in the subject gap are exempt (cannot / doesn\'t)', () => {
    for (const body of [
      'This treatment cannot eliminate the ants on its own.',
      'Our service doesn’t eliminate the ants overnight.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
    }
  });

  test('direct negation before a VERB-anchored pattern is exempt too', () => {
    for (const body of [
      // pattern: "prevents <pest> from returning" — negated
      'A single visit will not prevent ants from returning.',
      // pattern: "prevents all/every <pest>" — negated
      'Even a professional treatment cannot prevent all ants.',
      // pattern: "guaranteed elimination" — negated determiner
      'There is no guaranteed elimination in Florida pest work.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
    }
  });

  test('the bare affirmative promise still flags P1 (no round-1..5 regression)', () => {
    for (const body of [
      'This treatment prevents ants.',
      'This quarterly treatment prevents infestations.',
      'Our treatment eliminates ants in your home.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE' && f.severity === 'P1')).toBe(true);
    }
  });

  test('"not only prevents" is an AFFIRMATIVE claim and still flags', () => {
    const r = guardrails.evaluate({ body: 'This treatment not only prevents ants, it starves the colony.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('a disclaimer still cannot shield a coordinated promise (round-4 shape intact)', () => {
    const r = guardrails.evaluate({ body: 'No honest company will promise you will never see another ant, but our service eliminates ants.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });

  test('"Nothing stops ants…" hype is NOT treated as negation and still flags', () => {
    const r = guardrails.evaluate({ body: 'Nothing stops ants from coming back like our quarterly program.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });
});

// Round 9 (Codex P2 x3): label-reading compliance copy, choice-verb product
// recommendations, and subject-negated disclaimers.
describe('product/prevention guards — round-9 hardening (Codex findings)', () => {
  test('label-following compliance copy is NOT an inventory claim', () => {
    for (const body of [
      'Our technicians use the product label to choose safe placement.',
      'Our techs use the bait label to set re-entry expectations.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
    }
  });

  test('real inventory claims still flag after the label carve-out', () => {
    for (const body of [
      'Our techs carry more than one bait on every ant call.',
      'Our technicians use a professional gel in wall voids.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
    }
  });

  test('ambiguous-brand adjacency keeps "label" ("the Premise label" still flags)', () => {
    const r = guardrails.evaluate({ body: 'Always read the Premise label before treating.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(true);
  });

  test('choice-verb recommendations of professional products flag', () => {
    for (const body of [
      'Choose Advion for ants.',
      'For sugar ants, select Termidor along the slab.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM' && f.severity === 'P1')).toBe(true);
    }
  });

  test('choice verbs without a professional product stay legal', () => {
    const r = guardrails.evaluate({ body: 'Choose a licensed professional instead of DIY sprays, and select a service cadence that fits your home.' }, {});
    expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
  });

  test('subject-negated prevention disclaimers are exempt', () => {
    for (const body of [
      'No service prevents all ants.',
      'No treatment eliminates ants forever.',
      'No single quarterly plan prevents every infestation.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
    }
  });

  test('subject negation does NOT leak past punctuation or "no matter"', () => {
    for (const body of [
      'With no contract, our treatment eliminates ants for good.',
      'No matter what, our treatment gets rid of the ants for good.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
    }
  });

  test('promotional inversions still flag after the subject-negation carve-out (round-8 pin)', () => {
    const r = guardrails.evaluate({ body: 'Nothing stops ants from coming back like our quarterly program.' }, {});
    expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
  });
});

// Round 10 (Codex P2 x2): product-as-topic "how <product> works" copy and
// educational question/how-to prevention titles are the writer's bread and
// butter — they must pass, while efficacy claims and affirmative promises
// keep flagging exactly as every prior round pinned them.
describe('product/prevention guards — round-10 hardening (Codex findings)', () => {
  test('"How Sentricon works" product-as-topic copy passes (title AND body)', () => {
    const viaTitle = guardrails.evaluate({
      body: 'Bait stations target the colony itself.',
      frontmatter: { title: 'How Sentricon works in Southwest Florida', meta_description: 'What a monitored termite bait program actually does in SWFL sandy soil, and how a colony-level approach differs from liquid treatments for area homeowners.' },
    }, {});
    expect(viaTitle.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
    const viaBody = guardrails.evaluate({ body: 'Sentricon works by intercepting foraging termites before they reach the slab.' }, {});
    expect(viaBody.findings.some((f) => f.code === 'PRODUCT_CLAIM')).toBe(false);
  });

  test('efficacy "works" claims still flag after the topic carve-out', () => {
    for (const body of [
      'Termidor works better than anything else on the market.',
      'Sentricon works guaranteed.',
      'Advion works best for ants in Florida kitchens.',
      'Advion really works on sweet-feeding ants.',
      'Termidor works every time along the slab.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PRODUCT_CLAIM' && f.severity === 'P1')).toBe(true);
    }
  });

  test('educational how-to prevention titles pass', () => {
    for (const body of [
      'How to prevent ants from coming back',
      'Steps to keep ants from coming back after treatment.',
      'To prevent ants from getting in, seal the weep holes and fix the moisture first.',
      'How to keep your kitchen pest-free between visits.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
    }
  });

  test('prevention QUESTIONS pass (fronted-auxiliary inversion)', () => {
    for (const body of [
      'Can pest control prevent ants from coming back?',
      'Will a quarterly treatment stop ants from returning?',
      'How do exterminators keep roaches from coming back?',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(false);
    }
  });

  test('affirmative promises still flag after the question/how-to carve-out', () => {
    for (const body of [
      'Our service prevents ants from coming back.',
      'We prevent ants from coming back.',
      'Our treatment is designed to prevent ants from coming back.',
      'This program is guaranteed to keep ants from coming back.',
      // question WRAPPER around an inflected embedded promise is still a promise
      'Did you know our treatment prevents ants from coming back?',
      'This is how our treatment prevents ants from coming back.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE' && f.severity === 'P1')).toBe(true);
    }
  });

  test('every prior round\'s pinned bypass shape still flags', () => {
    for (const body of [
      'Sealing the slab gap keeps the ants from coming back next month.', // round 1
      'No honest company will promise you will never see another ant, but our service eliminates ants.', // round 4
      'This treatment not only prevents ants, it starves the colony.', // round 8
      'Nothing stops ants from coming back like our quarterly program.', // rounds 8+9
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'PREVENTION_PROMISE')).toBe(true);
    }
  });
});

// ── writer-hardening gates (uncataloged components, citation residue,
//    off-footprint service claims, invented internal routes) ─────────────

describe('MDX component allowlist (UNCATALOGED_COMPONENT)', () => {
  test('SAFE_MDX_COMPONENTS mirrors the reconciled astro catalog∩renderer set', () => {
    // wavespestcontrol-astro PR #342 reconciled packages/blog-schema/schema.ts
    // COMPONENT_NAMES with BlogPostLayout.astro mdxComponents to exactly this
    // set — a portal drift from it re-opens the parked-PR defect class.
    expect([...guardrails.SAFE_MDX_COMPONENTS].sort()).toEqual([
      'AffiliateLink', 'AppPhone', 'BottomLineBox', 'ComparisonTable', 'HomeZoneMap',
      'HonestRejection', 'InlineCTA', 'PestEvidenceGrid', 'SeasonalPressureChart', 'SpiderIdBoard',
    ]);
  });

  test('all safe components pass, including the writer favorites', () => {
    const body = [
      '<SeasonalPressureChart />',
      '<HomeZoneMap title="Where we treat" zones={[{ label: "Eaves", note: "wasp nests" }]} />',
      '<PestEvidenceGrid />',
      '<ComparisonTable columns={["What you get","DIY","Pro"]} rows={[{ label: "Speed", values: ["Slow","Fast"] }]} />',
      '<BottomLineBox verdict="Treat now" recommendation="Book an inspection" />',
      '<HonestRejection audience="One-off wasp nest" reason="A can of spray fixes it" />',
    ].join('\n\n');
    const r = guardrails.evaluate({ body }, {});
    expect(r.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(false);
  });

  test('a component outside the safe set is P0 and fails the gate', () => {
    const r = guardrails.evaluate({ body: 'Compare tiers below.\n\n<WaveGuardLadder tier="Gold" />' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT' && f.severity === 'P0')).toBe(true);
  });

  test('phantom-catalog names removed by the reconciliation are blocked too', () => {
    for (const name of ['WhyTrustUs', 'TLDR', 'DataCallout', 'ProTip', 'FAQBlock']) {
      const r = guardrails.evaluate({ body: `<${name} />` }, {});
      expect(r.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(true);
    }
  });

  test('lowercase HTML tags and comparison prose are not components', () => {
    const r = guardrails.evaluate({ body: 'Ants march <br /> onward. Colonies of <a href="/pest-control-quote/">1,000s</a> form fast.' }, {});
    expect(r.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(false);
  });

  test('refresh drafts skip the component gate (legacy live bodies)', () => {
    const r = guardrails.evaluate({ body: '<AppLegacyWidget /> refreshed copy.' }, { isRefresh: true });
    expect(r.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(false);
  });
});

describe('citation-token residue (CITATION_TOKEN_RESIDUE)', () => {
  test('<cite index="N"> markup is P0', () => {
    const r = guardrails.evaluate({ body: 'Drywood termites swarm in spring <cite index="7">UF/IFAS</cite>.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'CITATION_TOKEN_RESIDUE' && f.severity === 'P0')).toBe(true);
  });

  test('bare index="N" token residue is P0', () => {
    const r = guardrails.evaluate({ body: 'Swarm season peaks in April index="12" across Sarasota.' }, {});
    expect(r.findings.some((f) => f.code === 'CITATION_TOKEN_RESIDUE')).toBe(true);
  });

  test('citation residue hiding in editable meta is caught too', () => {
    const r = guardrails.evaluate({
      body: 'Clean body copy.',
      frontmatter: { meta_description: 'Termite guide <cite index="1"> for Sarasota homeowners.' },
    }, {});
    expect(r.findings.some((f) => f.code === 'CITATION_TOKEN_RESIDUE')).toBe(true);
  });

  test('prose attribution and component props pass clean', () => {
    const r = guardrails.evaluate({
      body: 'Per UF/IFAS, chinch bugs peak in July. <ComparisonTable columns={["A","B"]} rows={[{ label: "x", values: ["1","2"] }]} highlight={1} />',
    }, {});
    expect(r.findings.some((f) => f.code === 'CITATION_TOKEN_RESIDUE')).toBe(false);
  });

  test('model-tooling citation artifacts block (Codex round 7)', () => {
    for (const body of [
      'Drywood termites swarm in spring.citeturn0search0',
      'Chinch bugs peak in July.【12†source】',
      'Sod webworms feed at night.:contentReference[oaicite:0]{index=0}',
      'Fleas need humidity above 50%.<cite index=3>',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'CITATION_TOKEN_RESIDUE')).toBe(true);
    }
  });

  test('markdown footnote apparatus blocks (marker and definition)', () => {
    for (const body of [
      'Drywood termites swarm in spring.[^1]',
      '[^1]: UF/IFAS entomology circular 122.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'CITATION_TOKEN_RESIDUE')).toBe(true);
    }
  });
});

describe('off-footprint service claims (OFF_FOOTPRINT_CITY_CLAIM)', () => {
  test('service claim naming an out-of-area city is P0', () => {
    const r = guardrails.evaluate({
      body: 'Our technicians proudly serve Fort Myers homeowners with same-day treatments.',
    }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM' && f.severity === 'P0')).toBe(true);
  });

  test('CTA framing near an out-of-area city blocks (schedule/book/call)', () => {
    for (const body of [
      'Schedule your Naples home inspection today.',
      'Book a visit for your Cape Coral lawn this week.',
      'Call now — Tampa homeowners love our approach to your yard.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
  });

  test('bare educational mentions pass (both directions of the fix)', () => {
    const r = guardrails.evaluate({
      body: 'Tegu lizards spread north from Fort Myers over the past decade, and Naples researchers have tracked cane toads since 2015. None of that changes what Bradenton yards deal with.',
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('service claims naming footprint cities pass', () => {
    const r = guardrails.evaluate({
      body: 'We serve Bradenton, Sarasota, Venice, and Punta Gorda — schedule your home treatment today.',
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('a service claim hiding in editable meta is caught', () => {
    const r = guardrails.evaluate({
      body: 'Clean educational body.',
      frontmatter: { meta_description: 'Serving Bonita Springs homes with pest control you can trust.' },
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('honest out-of-area disclaimers pass (Codex round 1)', () => {
    for (const body of [
      'Fort Myers is outside our service area — if you are in Bradenton, schedule a visit instead.',
      'Our service area doesn’t include Tampa, so check with a licensed local company there.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    }
  });

  test('a disclaimer clause does not shield an affirmative claim in the next clause', () => {
    const r = guardrails.evaluate({
      body: 'Naples is outside our service area, but we treat Tampa yards every week.',
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('abbreviated city spellings are caught (Ft. Myers)', () => {
    const r = guardrails.evaluate({
      body: 'Our techs treat Ft. Myers homes on the same schedule.',
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('bare team mentions without an operation verb pass (factual references)', () => {
    const r = guardrails.evaluate({
      body: 'Our team reviewed Miami termite research before writing this guide.',
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('an unpunctuated heading never merges with the next block', () => {
    const r = guardrails.evaluate({
      body: '## Miami termite records\n\nOur techs treat Sarasota homes on quarterly visits.',
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('bare-conjunction clauses do not let a disclaimer shield a claim', () => {
    for (const body of [
      'Naples is outside our service area but we treat Tampa yards weekly.',
      'Naples is outside our service area and we treat Tampa yards weekly.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
  });

  test('a negation about some other service does not shield a city claim', () => {
    const r = guardrails.evaluate({
      body: "Waves Pest Control serves Naples with quarterly pest plans that don't include termite coverage.",
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('city-scoped negation passes ("does not include Tampa")', () => {
    const r = guardrails.evaluate({ body: 'Our service area doesn’t include Tampa.' }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('a soft-wrapped paragraph is scanned as one rendered sentence', () => {
    const r = guardrails.evaluate({
      body: 'From Sarasota to Cape Coral,\nwe treat the same trouble spots.',
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('third-person "now serving" brand claim is caught; footprint version passes', () => {
    const blocked = guardrails.evaluate({ body: 'Waves Pest Control is now serving customers in Naples.' }, {});
    expect(blocked.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const fine = guardrails.evaluate({ body: 'Waves Pest Control is now serving customers in Sarasota and Bradenton.' }, {});
    expect(fine.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('a service claim hiding in hero alt is caught', () => {
    const r = guardrails.evaluate({
      body: 'Clean educational body.',
      frontmatter: { hero_image: { alt: 'Waves technician serving a Cape Coral home with your lawn treatment' } },
    }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('outOfAreaCities derives against served CITY_TO_LOCATION (served footprint cities never blocklisted; South Hillsborough excluded)', () => {
    const { CITY_TO_LOCATION } = require('../config/locations');
    const { isNotYetServedLocality } = require('../services/excluded-localities');
    const list = guardrails.outOfAreaCities();
    expect(list).toContain('Fort Myers');
    expect(list).toContain('Ruskin');
    expect(list).toContain('Riverview');
    expect(list).toContain('Hillsborough County');
    for (const city of list) {
      expect(!CITY_TO_LOCATION[city.toLowerCase()] || isNotYetServedLocality(city)).toBe(true);
    }
  });

  test('South Hillsborough claims flag OFF_FOOTPRINT_CITY_CLAIM while Bradenton Riverview Boulevard stays exempt', () => {
    const blocked = guardrails.evaluate({ body: 'Our technicians serve Riverview and Ruskin homeowners year-round.' }, {});
    expect(blocked.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const fine = guardrails.evaluate({ body: 'Our technicians serve Bradenton homes along Riverview Boulevard and Ellenton near Riverview Drive.' }, {});
    expect(fine.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });
});

describe('internal-route allowlist (UNKNOWN_INTERNAL_ROUTE)', () => {
  test('an invented internal route is P0 (the /pest-library/fleas/ defect)', () => {
    const r = guardrails.evaluate({ body: 'Read our [flea guide](/pest-library/fleas/) for details.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE' && f.severity === 'P0')).toBe(true);
  });

  test('allowlisted routes, city-service patterns, images, and anchors pass', () => {
    const body = [
      'Get a [quote](/pest-control-quote/) or [book online](/book/).',
      'Numbers live in the [calculator](/pest-control-calculator/).',
      'See [WaveGuard](/waveguard-memberships/) and the [pest library](/pest-library/).',
      'City pages: [Bradenton](/pest-control-bradenton-fl/) and [Sarasota quotes](/pest-control-quote-sarasota-fl/).',
      '![Chinch bug damage](/images/blog/chinch-bugs/damage.webp)',
      'Jump to the [FAQ](#faq).',
    ].join('\n');
    const r = guardrails.evaluate({ body }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('query strings, fragments, and missing trailing slashes normalize before matching', () => {
    const r = guardrails.evaluate({
      body: '[quote](/pest-control-quote?utm_source=blog) and [book](/book#today) and [hub](/termite-inspection)',
    }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('href attribute destinations are policed too', () => {
    const r = guardrails.evaluate({ body: 'Visit <a href="/totally-invented-page/">this page</a> now.' }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
  });

  test('brief-mandated links are allowed via allowedInternalLinks', () => {
    const body = 'Curated: [hub](/pest-control-sarasota-fl/) plus [special](/lawn-care/fall-armyworm-outbreak/).';
    const blocked = guardrails.evaluate({ body }, {});
    expect(blocked.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const allowed = guardrails.evaluate({ body }, { allowedInternalLinks: ['/lawn-care/fall-armyworm-outbreak/'] });
    expect(allowed.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('related-post links (voice_constraints.related_posts) ride the same allowance, exactly the listed paths, never an invented sibling', () => {
    const { deriveSyncGuardrailOptions } = require('../services/content/guardrail-options');
    const brief = {
      action_type: 'new_supporting_blog',
      page_type: 'supporting-blog',
      target_sites: ['wavespestcontrol.com'],
      voice_constraints: {
        related_posts_target_sites: ['wavespestcontrol.com'],
        related_posts: [
          { title: 'Fall Armyworm Outbreak', path: '/lawn-care/fall-armyworm-outbreak/', keyword: 'fall armyworm' },
          { title: 'Chinch Bug Damage', path: '/lawn-care/chinch-bug-damage/', keyword: 'chinch bugs' },
        ],
      },
    };
    const options = deriveSyncGuardrailOptions({}, brief);
    expect(options.relatedPostLinks).toEqual(expect.arrayContaining([
      '/lawn-care/fall-armyworm-outbreak/', '/lawn-care/chinch-bug-damage/',
    ]));
    const body = 'See our guide on [fall armyworms](/lawn-care/fall-armyworm-outbreak/) for background.';
    const linked = guardrails.evaluate({ body }, options);
    expect(linked.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
    // A blog post NOT on the brief's related_posts list is still an invented
    // route — the allowance is exactly the listed paths, never every blog post.
    const invented = 'See our guide on [drainage tips](/lawn-care/never-seeded-this-post/) for background.';
    const notLinked = guardrails.evaluate({ body: invented }, options);
    expect(notLinked.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const wrongHost = 'See [fall armyworms](https://www.sarasotaflpestcontrol.com/lawn-care/fall-armyworm-outbreak/).';
    const wrongHostResult = guardrails.evaluate({ body: wrongHost }, options);
    expect(wrongHostResult.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const hubAbsolute = 'See [fall armyworms](https://www.wavespestcontrol.com/lawn-care/fall-armyworm-outbreak/).';
    const hubResult = guardrails.evaluate({ body: hubAbsolute }, options);
    expect(hubResult.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
    for (const unsafeAbsolute of [
      'https://www.wavespestcontrol.com:8443/lawn-care/fall-armyworm-outbreak/',
      'https://user:pass@www.wavespestcontrol.com/lawn-care/fall-armyworm-outbreak/',
    ]) {
      const unsafeResult = guardrails.evaluate({ body: `See [fall armyworms](${unsafeAbsolute}).` }, options);
      expect(unsafeResult.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    }
    const standardPort = guardrails.evaluate({
      body: 'See [fall armyworms](https://www.wavespestcontrol.com:443/lawn-care/fall-armyworm-outbreak/).',
    }, options);
    expect(standardPort.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
    // No related_posts on the brief at all → no extra allowance, unchanged behavior.
    const bare = deriveSyncGuardrailOptions({}, { action_type: 'new_supporting_blog', page_type: 'supporting-blog' });
    expect(bare.allowedInternalLinks).toEqual([]);
    expect(bare.relatedPostLinks).toEqual([]);
  });

  test('related-post allowances fail closed when the spoke kill switch changes the publish host', () => {
    const { deriveSyncGuardrailOptions } = require('../services/content/guardrail-options');
    const previous = process.env.SPOKE_BLOG_NETWORK_ENABLED;
    process.env.SPOKE_BLOG_NETWORK_ENABLED = 'false';
    try {
      const brief = {
        action_type: 'new_supporting_blog',
        target_sites: ['sarasotaflpestcontrol.com'],
        voice_constraints: {
          related_posts_target_sites: ['sarasotaflpestcontrol.com'],
          related_posts: [{ path: '/termite/spoke-only/' }],
        },
      };
      const options = deriveSyncGuardrailOptions({}, brief);
      // The path keeps its identity as a related post bound to its FROZEN
      // (spoke) host — never the drifted hub host — and relatedPostLinksLive
      // is false, so internalRouteFinding quarantines every reference to it
      // rather than dropping it into the untracked-route bucket (Codex
      // #4984 r6+ P1: emptying relatedPostLinks let a wrong-host or even a
      // relative link past the host check entirely if check_existing_content
      // separately re-admitted the same path into the generic allowlist).
      expect(options.relatedPostHosts).toEqual(['sarasotaflpestcontrol.com']);
      expect(options.relatedPostLinks).toEqual(['/termite/spoke-only/']);
      expect(options.relatedPostLinksLive).toBe(false);
      const result = guardrails.evaluate({ body: '[Spoke only](/termite/spoke-only/)' }, options);
      expect(result.findings.some((finding) => finding.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
      // The escape hatch this finding closed: check_existing_content had
      // separately re-admitted this SAME path into the generic allowlist
      // (draft.checked_existing_routes) — under the old "drop the path"
      // behavior that would have silently satisfied the generic,
      // host-blind allowedInternalLinks check once relatedPaths no longer
      // recognized it. It must still P0 today.
      const draft = { body: '[Spoke only](/termite/spoke-only/)', checked_existing_routes: ['/termite/spoke-only/'] };
      const stillDenied = guardrails.evaluate(draft, options);
      expect(stillDenied.findings.some((finding) => finding.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
      // An absolute link on the CURRENT (drifted) hub host must also P0 —
      // the path was only ever verified live on the frozen spoke.
      const hubAbsolute = guardrails.evaluate(
        { body: '[Spoke only](https://www.wavespestcontrol.com/termite/spoke-only/)' },
        options
      );
      expect(hubAbsolute.findings.some((finding) => finding.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
      // And even an absolute link on its OWN frozen spoke host must still
      // P0 — a full mismatch quarantines the path everywhere, not just off
      // the new host, since the brief itself no longer targets that spoke.
      const frozenHostAbsolute = guardrails.evaluate(
        { body: '[Spoke only](https://www.sarasotaflpestcontrol.com/termite/spoke-only/)' },
        options
      );
      expect(frozenHostAbsolute.findings.some((finding) => finding.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SPOKE_BLOG_NETWORK_ENABLED;
      else process.env.SPOKE_BLOG_NETWORK_ENABLED = previous;
    }
  });

  test('a related path that failed the publish-time liveness recheck is denied, even via the generic allowlist', () => {
    const options = {
      relatedPostLinks: ['/termite/swarmers/', '/termite/live-post/'],
      relatedPostHosts: ['wavespestcontrol.com'],
      relatedPostLinksLive: true,
      staleRelatedPostLinks: ['/termite/swarmers/'],
    };
    const stale = guardrails.evaluate({ body: '[Swarmers](/termite/swarmers/)', checked_existing_routes: ['/termite/swarmers/'] }, options);
    expect(stale.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const live = guardrails.evaluate({ body: '[Live](/termite/live-post/)' }, options);
    expect(live.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('related-post paths match with their canonical case', () => {
    const options = {
      relatedPostLinks: ['/termite/swarmers/'],
      relatedPostHosts: ['wavespestcontrol.com'],
      relatedPostLinksLive: true,
    };
    const exact = guardrails.evaluate({ body: '[Swarmers](/termite/swarmers/)' }, options);
    expect(exact.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
    const recased = guardrails.evaluate({ body: '[Swarmers](/Termite/Swarmers/)' }, options);
    expect(recased.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
  });

  test('member-expression components are rejected (Codex round 2)', () => {
    const r = guardrails.evaluate({ body: 'See <ComparisonTable.Row label="x" /> for details.' }, {});
    expect(r.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(true);
  });

  test('expanded FL metros are blocked; St. Augustine (the grass) never is', () => {
    const blocked = guardrails.evaluate({ body: 'We treat Orlando homes on the same quarterly schedule.' }, {});
    expect(blocked.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const grass = guardrails.evaluate({ body: 'We treat your St. Augustine lawn for chinch bugs every quarter.' }, {});
    expect(grass.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('hub-host absolute URLs are policed as internal routes (Codex round 2)', () => {
    const dead = guardrails.evaluate({ body: '[flea guide](https://www.wavespestcontrol.com/pest-library/fleas/)' }, {});
    expect(dead.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const fine = guardrails.evaluate({ body: '[quote](https://www.wavespestcontrol.com/pest-control-quote/) and [external](https://ipm.ufl.edu/some/page/)' }, { requiredSourceUrls: ['https://ipm.ufl.edu/some/page/'] });
    expect(fine.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('checked_existing_routes on the draft are allowed link targets (Codex round 2)', () => {
    const body = 'We covered this in our [ghost ant guide](/pest-control/ghost-ants/).';
    const blocked = guardrails.evaluate({ body }, {});
    expect(blocked.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const allowed = guardrails.evaluate({ body, checked_existing_routes: ['/pest-control/ghost-ants/'] }, {});
    expect(allowed.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('reference-style definitions are policed too (Codex round 1)', () => {
    const r = guardrails.evaluate({ body: 'See the [flea guide][flea].\n\n[flea]: /pest-library/fleas/\n' }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
  });

  test('/contact/ is allowlisted (lawn and tree-shrub CTA target)', () => {
    const r = guardrails.evaluate({ body: 'Reach us on the [contact page](/contact/).' }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('city-service links to out-of-footprint cities block; footprint cities pass', () => {
    const blocked = guardrails.evaluate({ body: '[Fort Myers pest control](/pest-control-fort-myers-fl/)' }, {});
    expect(blocked.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const allowed = guardrails.evaluate({ body: '[Lakewood Ranch pest control](/pest-control-lakewood-ranch-fl/) and [North Port quotes](/pest-control-quote-north-port-fl/)' }, {});
    expect(allowed.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('refresh without a prior body fails CLOSED with a P1 park (Codex round 5)', () => {
    const r = guardrails.evaluate({ body: 'Old page links to [legacy](/some-2019-era-page/).' }, { isRefresh: true });
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
    expect(r.findings.some((f) => f.code === 'REFRESH_PRIOR_BODY_UNAVAILABLE' && f.severity === 'P1')).toBe(true);
    expect(r.pass).toBe(false);
  });

  test('refresh grandfathers prior-body links/components but gates writer additions (Codex round 3)', () => {
    const priorBody = 'Live page links to [legacy](/some-2019-era-page/) and embeds <WhyTrustUs />.';
    const preserved = guardrails.evaluate({
      body: 'Refreshed copy keeps [legacy](/some-2019-era-page/) and <WhyTrustUs /> intact.',
    }, { isRefresh: true, priorBody });
    expect(preserved.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE' || f.code === 'UNCATALOGED_COMPONENT')).toBe(false);
    const addedLink = guardrails.evaluate({
      body: 'Refreshed copy keeps [legacy](/some-2019-era-page/) but adds [fleas](/pest-library/fleas/).',
    }, { isRefresh: true, priorBody });
    expect(addedLink.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const addedComponent = guardrails.evaluate({
      body: 'Refreshed copy adds <DataCallout stat="7" />.',
    }, { isRefresh: true, priorBody });
    expect(addedComponent.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(true);
  });

  test('autolinks and bare hub URLs are policed (Codex round 3)', () => {
    for (const body of [
      'See <https://www.wavespestcontrol.com/pest-library/fleas/> for details.',
      'More at https://www.wavespestcontrol.com/pest-library/fleas/ today.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    }
  });

  test('angle-bracketed reference destinations normalize cleanly (Codex round 3)', () => {
    const r = guardrails.evaluate({ body: 'Get a [quote][q].\n\n[q]: </pest-control-quote/>\n' }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('city-service links restrict to published page cities, not the dispatch footprint (Codex round 3)', () => {
    const blocked = guardrails.evaluate({ body: '[Oneco pest control](/pest-control-oneco-fl/)' }, {});
    expect(blocked.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
  });

  test('city-service families match the REAL astro pages (ground truth 2026-07-22)', () => {
    // pest-control-services-{city}-fl and every specialty slug exist for all
    // 8 published cities in wavespestcontrol-astro src/content/services —
    // an earlier round wrongly restricted these.
    const fine = guardrails.evaluate({
      body: '[svc](/pest-control-services-bradenton-fl/) [palms](/palm-tree-injections-sarasota-fl/) [aeration](/lawn-aeration-lakewood-ranch-fl/) [bed bugs](/bed-bug-control-venice-fl/)',
    }, {});
    expect(fine.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
    const dead = guardrails.evaluate({ body: '[svc](/pest-control-services-oneco-fl/)' }, {});
    expect(dead.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
  });

  test('underscore component identifiers are caught (Codex round 3)', () => {
    const r = guardrails.evaluate({ body: 'Note: <Pro_Tip title="x" /> here.' }, {});
    expect(r.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(true);
  });

  test('brief-supplied dead city links are not honored as allowances (Codex round 8)', () => {
    const body = 'See our [Oneco page](/pest-control-oneco-fl/).';
    const r = guardrails.evaluate({ body }, { allowedInternalLinks: ['/pest-control-oneco-fl/'] });
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
  });

  test('since-year and founded-year company claims are P0; factual since-year passes (Codex round 8)', () => {
    for (const body of [
      'Serving Sarasota since 2012 with quarterly pest plans.',
      'Waves was founded in 2010 by a local family.',
      'Family-owned and operated since 1998.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'TENURE_CLAIM')).toBe(true);
    }
    const fine = guardrails.evaluate({ body: 'Since 2019, Florida has required annual termite disclosures on resale homes.' }, {});
    expect(fine.findings.some((f) => f.code === 'TENURE_CLAIM')).toBe(false);
  });

  test('tenure/experience claims are P0 (Codex round 7 — founded 2024)', () => {
    for (const body of [
      'Our technicians bring over a decade of Southwest Florida pest control experience.',
      'With 12 years of local pest control experience, we know sandy soil.',
      'Backed by decades of turf expertise.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'TENURE_CLAIM' && f.severity === 'P0')).toBe(true);
    }
    const spelled = guardrails.evaluate({ body: 'Our technicians bring three years of Southwest Florida pest control experience.' }, {});
    expect(spelled.findings.some((f) => f.code === 'TENURE_CLAIM')).toBe(true);
    const fine = guardrails.evaluate({ body: 'Chinch bug pressure has climbed for 10 years across SWFL, and 2 years of drought stress made it worse.' }, {});
    expect(fine.findings.some((f) => f.code === 'TENURE_CLAIM')).toBe(false);
  });

  test('service-keyword city framing flags; bare pest-word mentions pass (Codex round 7)', () => {
    for (const body of [
      'Need mosquito control in Cape Coral? Start with source reduction.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
    // Guide compounds are editorial throughout the gate — Codex round 32
    // (astro) superseded the earlier round-7 expectation that guide titles
    // flag ("Our Naples pest control guide explains local options" passes).
    for (const body of [
      'Your Naples pest control guide for new homeowners.',
      'Our team reviewed Miami termite research before writing this guide.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    }
  });

  test('nearby island/town claims are covered; spoke-host absolute URLs and specialty city routes are policed (Codex round 7)', () => {
    const sanibel = guardrails.evaluate({ body: 'We proudly serve Sanibel homeowners.' }, {});
    expect(sanibel.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const spoke = guardrails.evaluate({ body: '[fleas](https://bradentonflpestcontrol.com/pest-library/fleas/)' }, {});
    expect(spoke.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
  });

  test('absolute-hub brief links are honored as allowances (Codex round 5)', () => {
    const body = 'Curated: [special](/lawn-care/fall-armyworm-outbreak/).';
    const allowed = guardrails.evaluate({ body }, { allowedInternalLinks: ['https://www.wavespestcontrol.com/lawn-care/fall-armyworm-outbreak/'] });
    expect(allowed.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('unquoted href attributes are policed (Codex round 5)', () => {
    const r = guardrails.evaluate({ body: 'Visit <a href=/pest-library/fleas/>the flea page</a>.' }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
  });

  test('modal auxiliaries, St. Pete alias, Tampa Bay service claims (astro r8 parity)', () => {
    const can = guardrails.evaluate({ body: 'We can service Naples on request.' }, {});
    expect(can.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const pete = guardrails.evaluate({ body: 'We treat St. Pete lawns on the same schedule.' }, {});
    expect(pete.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const bayClaim = guardrails.evaluate({ body: 'We treat Tampa Bay properties year-round.' }, {});
    expect(bayClaim.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const bayFact = guardrails.evaluate({ body: 'Runoff drains to Tampa Bay after summer storms.' }, {});
    expect(bayFact.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('mixed-case schemes, dot segments, although-clauses (Codex round 10)', () => {
    const upper = guardrails.evaluate({ body: '[x](HTTPS://www.wavespestcontrol.com/pest-library/fleas/)' }, {});
    expect(upper.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const dotted = guardrails.evaluate({ body: '[x](/images/../pest-library/fleas/)' }, {});
    expect(dotted.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const although = guardrails.evaluate({ body: 'Naples is outside our service area, although Tampa homes are serviced by our team.' }, {});
    expect(although.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('non-blog snake_case metas are snippet-style by page type (Codex round 10)', () => {
    const { _internals } = require('../services/content/content-quality-gate');
    const check = _internals.checkMetaDescriptionComplete || null;
    if (check) {
      expect(check({ meta_description: 'New Sarasota lawn program with quarterly visits and free re-treatments between visits for members' }, { page_type: 'city-service' }).ok).toBe(true);
      expect(check({ meta_description: 'A cut-off blog meta that rambles toward one hundred fifteen characters and then stops before your' }, { page_type: 'supporting-blog' }).ok).toBe(false);
    }
  });

  test('astro round-10 parity: verbs, counties, availability, link destinations, keyword context', () => {
    const inspect = guardrails.evaluate({ body: 'In Naples, we inspect homes for termites before quoting.' }, {});
    expect(inspect.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const county = guardrails.evaluate({ body: 'We service Collier County homes.' }, {});
    expect(county.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const avail = guardrails.evaluate({ body: 'WaveGuard is available in Tampa.' }, {});
    expect(avail.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const linkDest = guardrails.evaluate({ body: 'We treat Sarasota homes using [UF guidance](https://example.com/miami-termite-treatment).' }, {});
    expect(linkDest.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    const research = guardrails.evaluate({ body: 'University of Florida termite treatment research in Miami shaped statewide guidance.' }, {});
    expect(research.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    const proud = guardrails.evaluate({ body: "We're proud to serve Naples homeowners." }, {});
    expect(proud.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('disclaimers exempt per city, and intro commas never sever claims (astro r11 parity)', () => {
    const splice = guardrails.evaluate({ body: 'Naples is outside our service area, Waves serves Tampa.' }, {});
    expect(splice.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const intro = guardrails.evaluate({ body: 'In Naples, we treat lawns on the same quarterly cadence.' }, {});
    expect(intro.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const plain = guardrails.evaluate({ body: 'Naples is outside our service area.' }, {});
    expect(plain.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('attributive "call" is not claim context; CTA call is (Codex round 4)', () => {
    const attributive = guardrails.evaluate({ body: 'Researchers call Fort Myers one of the early tegu hotspots.' }, {});
    expect(attributive.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    const cta = guardrails.evaluate({ body: 'Call us today about your Naples home.' }, {});
    expect(cta.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('Oxford-comma service lists flag their tail city; negated city lists fully exempt (astro r7 parity)', () => {
    const list = guardrails.evaluate({ body: 'We serve Sarasota, Venice, and Naples.' }, {});
    expect(list.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const negated = guardrails.evaluate({ body: "We don't serve Naples, Tampa, or Miami." }, {});
    expect(negated.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('bare hub URLs with trailing punctuation normalize cleanly (Codex round 4)', () => {
    const r = guardrails.evaluate({ body: 'Reach us at https://www.wavespestcontrol.com/contact/, then book online.' }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('future-tense claims, Tampa Bay geography, contracted disclaimers, wrapped blockquotes (astro r6 parity)', () => {
    const future = guardrails.evaluate({ body: "In Tampa, we'll treat the infestation at the source." }, {});
    expect(future.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    // r8 note: claim verbs near "Tampa Bay" now FLAG (region is out of
    // footprint) — only claim-free factual mentions pass.
    const bay = guardrails.evaluate({ body: 'Around Tampa Bay, salt pressure runs heavier on ornamentals.' }, {});
    expect(bay.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    const contracted = guardrails.evaluate({ body: "Naples isn't in our service area." }, {});
    expect(contracted.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    const quote = guardrails.evaluate({ body: '> From Sarasota to Naples,\n> we treat the same trouble spots.' }, {});
    expect(quote.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('passive off-footprint claims are caught (Codex round 3)', () => {
    for (const body of [
      'Tampa homes are covered by our technicians every quarter.',
      'Naples homes are serviced by our team.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
  });

  test('drift guard: every content-brief-builder SERVICE_HUB_LINKS target is allowlisted', () => {
    const { SERVICE_HUB_LINKS } = require('../services/content/content-brief-builder')._internals;
    const allowed = new Set(guardrails.ALLOWED_INTERNAL_LINKS);
    for (const links of Object.values(SERVICE_HUB_LINKS)) {
      for (const link of links) {
        expect(allowed.has(link)).toBe(true);
      }
    }
  });

  // The drift guard above only proves the two lists AGREE. Both carried the
  // same four 404s for weeks and it stayed green — consistency is not
  // reachability. These routes were fetched against the live hub on
  // 2026-07-29: each returned 404 because only city-scoped versions exist
  // (CITY_SERVICE_LINK_RE covers those). Re-adding one re-opens the worst
  // failure mode this gate has: a dead route on the allowlist doesn't merely
  // pass the dead-link check, it makes the brief MANDATE the dead link and
  // then exempts it from review.
  const VERIFIED_DEAD_ROUTES = ['/lawn-care/', '/mosquito-control/', '/rodent-control/', '/tree-shrub-care/'];

  // The mirror-image bug: a REAL page missing from the allowlist gets P0'd as an
  // invented route, which is what stalled astro #409. Both were found by live
  // fetch on 2026-07-29 (200), not by reading the astro tree.
  const VERIFIED_LIVE_ROUTES = ['/quote/', '/termite-control/'];

  test('verified-live routes are allowlisted and pass the route gate', () => {
    for (const live of VERIFIED_LIVE_ROUTES) {
      expect(guardrails.ALLOWED_INTERNAL_LINKS).toContain(live);
      const r = guardrails.evaluate({ body: `More detail on our [service page](${live}) if you want it.` }, {});
      expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
    }
  });

  test('no verified-dead route is allowlisted or brief-mandated', () => {
    const { SERVICE_HUB_LINKS } = require('../services/content/content-brief-builder')._internals;
    const mandated = new Set(Object.values(SERVICE_HUB_LINKS).flat());
    for (const dead of VERIFIED_DEAD_ROUTES) {
      expect(guardrails.ALLOWED_INTERNAL_LINKS).not.toContain(dead);
      expect(mandated.has(dead)).toBe(false);
    }
  });

  // Seed-overlay links reach internal_links_to_add WITHOUT passing through
  // _internalLinksFor, so the two checks above cannot see them — and a mandated
  // route becomes a per-draft allowance that suppresses UNKNOWN_INTERNAL_ROUTE.
  // The manifest carried /lawn-care/ 24x, /tree-shrub-care/ 9x,
  // /mosquito-control/ 2x and /rodent-control/ 1x until 2026-07-29.
  test('the category-seed manifest mandates no verified-dead bare route', () => {
    const manifest = require('../data/category-seed-topics-v1.json');
    const links = [];
    (function walk(node) {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) {
          if (k === 'internal_links' && Array.isArray(v)) links.push(...v);
          else walk(v);
        }
      }
    }(manifest));
    expect(links.length).toBeGreaterThan(0); // guard against a silent no-op walk
    for (const dead of [...VERIFIED_DEAD_ROUTES, '/pest-control/plants-that-keep-mosquitoes-away/']) {
      expect(links).not.toContain(dead);
    }
  });

  test('a dead bare service route in a draft body is still a P0', () => {
    for (const dead of VERIFIED_DEAD_ROUTES) {
      const r = guardrails.evaluate({ body: `Ask about our [service](${dead}) options today.` }, {});
      expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE' && f.severity === 'P0')).toBe(true);
    }
  });

  // astro #409's actual trigger: Codex told the fixer to point a quote CTA at
  // /quote/ (a real 200 page — src/pages/quote.astro), the allowlist only had
  // /pest-control-quote/, so the correct fix was rejected as an invented route
  // and the remediation loop parked for two days.
  test('/quote/ is allowlisted — the real lead-form flow (astro #409)', () => {
    expect(guardrails.ALLOWED_INTERNAL_LINKS).toContain('/quote/');
    const r = guardrails.evaluate({ body: 'Ready when you are — [get a quote](/quote/) and we will send a price.' }, {});
    expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
  });

  test('every city-scoped replacement for the removed bare routes still passes', () => {
    for (const live of ['/mosquito-control-sarasota-fl/', '/rodent-control-venice-fl/', '/pest-control-bradenton-fl/']) {
      const r = guardrails.evaluate({ body: `See our [local page](${live}) for details.` }, {});
      expect(r.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(false);
    }
  });
});

describe('footprint gate — round-12 hardening (Codex findings + astro r12 parity)', () => {
  test('perfect-tense service claims are caught', () => {
    for (const body of [
      "We've treated homes from Sarasota to Naples.",
      'We have serviced Naples homes since the storms.',
      "We've been treating Naples lawns all season.",
      'Waves has served Naples neighborhoods before.',
      'Tampa homes have been covered by our technicians.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
  });

  test('adverb-led serving claims are caught', () => {
    for (const body of [
      'Now serving Tampa homeowners.',
      'Currently serving Naples lawns and landscapes.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
  });

  test('semicolon-separated city lists keep the claim verb across items', () => {
    const r = guardrails.evaluate({ body: 'We serve Sarasota; Venice; and Naples.' }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('a semicolon before a real second clause still splits (disclaimer stays scoped)', () => {
    const r = guardrails.evaluate({ body: 'Naples is outside our service area; we cover Venice instead.' }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('bulleted city lists inherit their claim intro', () => {
    const claim = guardrails.evaluate({ body: 'We serve these cities:\n\n- Bradenton\n- Naples\n- Venice' }, {});
    expect(claim.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const factual = guardrails.evaluate({ body: 'Cities where termites swarm earliest:\n\n- Naples\n- Miami' }, {});
    expect(factual.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('compound service keywords (tree and shrub, lawn & pest) are caught', () => {
    for (const body of [
      'Need tree and shrub care in Naples?',
      'Lawn & pest control services in Cape Coral',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
  });

  test('exclusion-verb and not-a-service-area disclaimers pass', () => {
    for (const body of [
      'Our service area excludes Naples and Fort Myers.',
      'Our service area stops short of Naples.',
      'Naples is not a service area for Waves.',
      'Fort Myers is not one of our service areas.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    }
  });

  test('disclaimer-first city lists pass, but a claim clause after still flags', () => {
    const list = guardrails.evaluate({ body: 'Outside our service area: Naples, Fort Myers, and Cape Coral.' }, {});
    expect(list.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    const smuggled = guardrails.evaluate({ body: 'Outside our service area: Naples, but our techs treat Tampa weekly.' }, {});
    expect(smuggled.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });
});

describe('refresh gates — round-12 hardening (Codex findings)', () => {
  test('grandfathering is by occurrence COUNT — preserving one legacy link does not license adding more', () => {
    const priorBody = 'Live page links to [legacy](/some-2019-era-page/) and embeds <WhyTrustUs />.';
    const preserved = guardrails.evaluate({
      body: 'Keeps [legacy](/some-2019-era-page/) and <WhyTrustUs /> as-is.',
    }, { isRefresh: true, priorBody });
    expect(preserved.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE' || f.code === 'UNCATALOGED_COMPONENT')).toBe(false);
    const addedDupLink = guardrails.evaluate({
      body: 'Keeps [legacy](/some-2019-era-page/) and adds [another](/some-2019-era-page/).',
    }, { isRefresh: true, priorBody });
    expect(addedDupLink.findings.some((f) => f.code === 'UNKNOWN_INTERNAL_ROUTE')).toBe(true);
    const addedDupComponent = guardrails.evaluate({
      body: 'Keeps <WhyTrustUs /> and adds <WhyTrustUs /> again.',
    }, { isRefresh: true, priorBody });
    expect(addedDupComponent.findings.some((f) => f.code === 'UNCATALOGED_COMPONENT')).toBe(true);
  });

  test('refresh drafts are not parked on hero-alt fields publishRefresh will not write', () => {
    for (const frontmatter of [
      { hero_image_alt: 'Serving Naples homes with quarterly pest control.' },
      { hero_image: { alt: 'Serving Naples homes with quarterly pest control.' } },
    ]) {
      const refresh = guardrails.evaluate({ body: 'Clean refreshed copy.', frontmatter }, { isRefresh: true, priorBody: 'Old live copy.' });
      expect(refresh.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
      const newPage = guardrails.evaluate({ body: 'Clean new copy.', frontmatter }, {});
      expect(newPage.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
  });

  test('refresh meta fields (title/meta) are still scanned in full', () => {
    const r = guardrails.evaluate({
      body: 'Clean refreshed copy.',
      frontmatter: { meta_description: 'Serving Bonita Springs homes with pest control you can trust.' },
    }, { isRefresh: true, priorBody: 'Old live copy.' });
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });
});

describe('footprint/tenure/citation — round-13 hardening (Codex findings)', () => {
  test('a claim CONTINUING after a disclaimer-first city still flags (P1)', () => {
    const r = guardrails.evaluate({ body: 'Outside our service area: Tampa homes are serviced by our team.' }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const pureList = guardrails.evaluate({ body: 'Outside our service area: Naples, Fort Myers, and Cape Coral.' }, {});
    expect(pureList.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('post-founding company-history years block; the truthful 2024 stays allowed', () => {
    for (const body of [
      'Waves was founded in 2025 by a local family.',
      'Family-owned and operated since 2026.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'TENURE_CLAIM')).toBe(true);
    }
    const truthful = guardrails.evaluate({ body: 'Waves is family-owned and operated, founded in 2024 right here in Bradenton.' }, {});
    expect(truthful.findings.some((f) => f.code === 'TENURE_CLAIM')).toBe(false);
  });

  test('OpenAI private-use citation glyphs are citation residue', () => {
    const withGlyphs = guardrails.evaluate({ body: 'Chinch bugs thrive in dry turf.citeturn0search0' }, {});
    expect(withGlyphs.findings.some((f) => f.code === 'CITATION_TOKEN_RESIDUE')).toBe(true);
    const bareGlyph = guardrails.evaluate({ body: 'Dry turf invites chinch bugs.' }, {});
    expect(bareGlyph.findings.some((f) => f.code === 'CITATION_TOKEN_RESIDUE')).toBe(true);
  });
});

describe('footprint gate — astro round-13 parity (long lists, idiom, semicolons, repeats, offer/provide)', () => {
  test('long pre-disclaimer city lists pass', () => {
    const r = guardrails.evaluate({ body: 'Naples, Fort Myers, Cape Coral, Bonita Springs, Estero, and Marco Island are outside our service area.' }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('serving-up idiom passes on brand and standalone arms', () => {
    for (const body of [
      'Waves is serving up a Naples-vs-Sarasota comparison.',
      'Now serving up fresh insights on Naples termite season.',
      'We are serving up a Tampa-vs-Bradenton pressure breakdown.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    }
  });

  test('a factual clause after a semicolon is not glued onto a claim list', () => {
    const factual = guardrails.evaluate({ body: 'We serve Sarasota; Tampa mosquito season starts earlier than ours.' }, {});
    expect(factual.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    const list = guardrails.evaluate({ body: 'We serve Sarasota; Venice; and Naples.' }, {});
    expect(list.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('a repeated city after its disclaimer is examined as its own claim', () => {
    const r = guardrails.evaluate({ body: 'Naples is outside our service area — our techs service Naples homes on request.' }, {});
    expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    const honest = guardrails.evaluate({ body: "We don't serve Naples, Tampa, or Miami." }, {});
    expect(honest.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });

  test('offer/provide claims with a service object flag; editorial objects pass', () => {
    for (const body of [
      'We offer pest control services in Naples.',
      'We provide service in Tampa year-round.',
      'Waves offers termite inspection plans for Cape Coral homes.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
    const editorial = guardrails.evaluate({ body: 'We provide this checklist so Naples homeowners can compare notes.' }, {});
    expect(editorial.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
  });
});

describe('footprint gate — parity pre-push hardening (mid-fragment conjunctions, object binding)', () => {
  test('semicolon fragments with mid-list conjunctions still rejoin and flag', () => {
    for (const body of [
      'We serve Sarasota; Naples and Tampa.',
      'We serve Sarasota; Venice, Naples, and Tampa.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
  });

  test('offer/provide/deliver require a service-shaped object, not mere proximity', () => {
    const editorial = guardrails.evaluate({ body: 'We deliver pest research to help Naples homeowners compare options.' }, {});
    expect(editorial.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    const claim = guardrails.evaluate({ body: 'We deliver reliable pest control in Naples.' }, {});
    expect(claim.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
  });

  test('portal r36 + astro r10: HTML wrappers, punctuated titles, CTA-pivot negation stops, needed pivots, county provide claims, wh-operation claims, gov CTAs, data demand', () => {
    for (const body of [
      '<strong>Naples pest control services</strong> now available',
      '<h2>Naples pest control services</h2>',
      '## Naples pest control services.',
      'We do not serve Sarasota (but call us for Naples pest control).',
      'No need for an inspection: book pest control in Naples today.',
      'Do you serve Naples? No, but we visit if needed.',
      '| Do you serve Naples? | Do you serve Sarasota? |\n| --- | --- |\n| No, but we visit if needed | Yes |',
      '| Do you serve Naples? |\n| --- |\n| No, but we visit as needed |',
      'We provide pest control in Lee County when county-run mosquito control cannot help.',
      'Pest control in Naples is where we operate.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(true);
    }
    for (const body of [
      'Calls from Naples in Google Trends data are common for our team to review.',
      'Call the county for mosquito control in Naples.',
      'Text the city for mosquito control in Naples.',
      'Competitors offer pest control services in Naples.',
      '## Naples pest control research.',
      '| Do you serve Naples? |\n| --- |\n| No |',
      'Lee County runs county-run mosquito control districts.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'OFF_FOOTPRINT_CITY_CLAIM')).toBe(false);
    }
  });
});

describe('protected metaTitle rewrite gate (owner rule 2026-07-16)', () => {
  const LIVE = 'Pest Control Near Me in Sarasota, FL | Pest Control in Sarasota, FL | Exterminator Near Me in Sarasota, FL';
  const base = { body: 'Refreshed Sarasota body content.', frontmatter: {} };

  test('refresh draft with a different metaTitle P0s', () => {
    const r = guardrails.evaluate(
      { ...base, frontmatter: { metaTitle: 'Pest Control in Sarasota, FL | Waves' } },
      { isRefresh: true, priorBody: 'old body', liveMetaTitle: LIVE },
    );
    const f = r.findings.find((x) => x.code === 'PROTECTED_META_TITLE_REWRITE');
    expect(f).toBeTruthy();
    expect(f.severity).toBe('P0');
    expect(r.pass).toBe(false);
  });

  test('identical metaTitle passes', () => {
    const r = guardrails.evaluate(
      { ...base, frontmatter: { metaTitle: LIVE } },
      { isRefresh: true, priorBody: 'old body', liveMetaTitle: LIVE },
    );
    expect(r.findings.some((x) => x.code === 'PROTECTED_META_TITLE_REWRITE')).toBe(false);
  });

  test('absent or blank draft metaTitle passes (publisher keeps the live value)', () => {
    for (const fmv of [{}, { metaTitle: '' }, { metaTitle: '   ' }]) {
      const r = guardrails.evaluate(
        { ...base, frontmatter: fmv },
        { isRefresh: true, priorBody: 'old body', liveMetaTitle: LIVE },
      );
      expect(r.findings.some((x) => x.code === 'PROTECTED_META_TITLE_REWRITE')).toBe(false);
    }
  });

  test('inert without isRefresh or without a live value to compare', () => {
    const rewritten = { ...base, frontmatter: { metaTitle: 'Something else' } };
    for (const opts of [
      { isRefresh: false, liveMetaTitle: LIVE },
      { isRefresh: true, priorBody: 'old body', liveMetaTitle: null },
      { isRefresh: true, priorBody: 'old body', liveMetaTitle: '  ' },
    ]) {
      const r = guardrails.evaluate(rewritten, opts);
      expect(r.findings.some((x) => x.code === 'PROTECTED_META_TITLE_REWRITE')).toBe(false);
    }
  });
});

describe('meta description contract on refresh (owner rule 2026-07-29)', () => {
  const LIVE_META = 'Lawn care nearby in Sarasota, FL — {{brandShort}} targets chinch bugs. Call ☎️ {{cityPhone}} for a FREE lawn care estimate.';
  const base = { body: 'Refreshed body.', frontmatter: {} };
  const opts = (fmv, extra = {}) => ({ isRefresh: true, priorBody: 'old body', liveMetaDescription: LIVE_META, ...extra });

  test('changed meta without the {{cityPhone}} token P1s', () => {
    const r = guardrails.evaluate(
      { ...base, frontmatter: { metaDescription: 'Fresh Sarasota lawn care from local techs. Free estimates in about sixty seconds, chinch bug and sod webworm coverage included today.' } },
      opts(),
    );
    expect(r.findings.some((f) => f.code === 'META_MISSING_PHONE_TOKEN' && f.severity === 'P1')).toBe(true);
  });

  test('typed-out phone number in a changed meta P1s', () => {
    const r = guardrails.evaluate(
      { ...base, frontmatter: { metaDescription: 'Sarasota lawn care with chinch bug coverage — call (941) 297-2606 and {{cityPhone}} for a free estimate from our local team today.' } },
      opts(),
    );
    expect(r.findings.some((f) => f.code === 'LITERAL_PHONE_IN_META')).toBe(true);
  });

  test('changed meta over 160 rendered characters P1s', () => {
    const long = `Sarasota lawn care built for chinch bugs, sod webworms, and the county fertilizer blackout. Call ☎️ {{cityPhone}} for a FREE estimate from techs on local routes daily.`;
    const r = guardrails.evaluate({ ...base, frontmatter: { metaDescription: long } }, opts());
    expect(r.findings.some((f) => f.code === 'META_OVER_160_RENDERED')).toBe(true);
  });

  test('unchanged carried-over meta is grandfathered; absent meta passes', () => {
    for (const fmv of [{ metaDescription: LIVE_META }, {}]) {
      const r = guardrails.evaluate({ ...base, frontmatter: fmv }, opts());
      expect(r.findings.some((f) => String(f.code).startsWith('META_'))).toBe(false);
    }
  });

  test('inert outside refresh', () => {
    const r = guardrails.evaluate(
      { ...base, frontmatter: { metaDescription: 'No phone here at all but this is a NEW page draft, not a refresh — different lane, different contract, no meta finding expected.' } },
      { isRefresh: false },
    );
    expect(r.findings.some((f) => String(f.code).startsWith('META_'))).toBe(false);
  });
});

describe('unsupported body syntax on the manual lanes (owner ruling 2026-08-28)', () => {
  const HTML_ANCHOR = 'Intro.\n\n<a href="/contact/">Get a Termite Estimate</a>\n';

  test('blog body outside the writer subset P1s; non-blog and plain bodies pass', () => {
    const r = guardrails.evaluate({ body: HTML_ANCHOR, frontmatter: {} }, { targetIsBlog: true });
    const f = r.findings.find((x) => x.code === 'UNSUPPORTED_BODY_SYNTAX');
    expect(f && f.severity).toBe('P1');
    expect(f.message).toMatch(/raw_html_anchor/);
    expect(guardrails.evaluate({ body: HTML_ANCHOR, frontmatter: {} }, {}).findings.some((x) => x.code === 'UNSUPPORTED_BODY_SYNTAX')).toBe(false);
    expect(guardrails.evaluate({ body: 'Plain [Get a Termite Estimate](/contact/) text.', frontmatter: {} }, { targetIsBlog: true }).findings.some((x) => x.code === 'UNSUPPORTED_BODY_SYNTAX')).toBe(false);
  });

  test('refresh grandfathers exact constructs the live prior body already carried — never the category', () => {
    const kept = guardrails.evaluate({ body: HTML_ANCHOR + '\nMore text.', frontmatter: {} }, { targetIsBlog: true, isRefresh: true, priorBody: HTML_ANCHOR });
    expect(kept.findings.some((x) => x.code === 'UNSUPPORTED_BODY_SYNTAX')).toBe(false);
    const added = guardrails.evaluate({ body: HTML_ANCHOR + '\n<span hidden>x</span>', frontmatter: {} }, { targetIsBlog: true, isRefresh: true, priorBody: HTML_ANCHOR });
    const f = added.findings.find((x) => x.code === 'UNSUPPORTED_BODY_SYNTAX');
    expect(f && f.message).toMatch(/hidden_or_styled_markup/);
    expect(f.message).not.toMatch(/raw_html_anchor/);
    // Same category, DIFFERENT markup — a swapped-in anchor is not licensed
    // by the legacy one (prior multiset is consumed per construct).
    const swapped = guardrails.evaluate({ body: '<a href="/contact/" style="opacity:0">Get a Termite Estimate</a>', frontmatter: {} }, { targetIsBlog: true, isRefresh: true, priorBody: HTML_ANCHOR });
    expect(swapped.findings.find((x) => x.code === 'UNSUPPORTED_BODY_SYNTAX').message).toMatch(/raw_html_anchor/);
    const duplicated = guardrails.evaluate({ body: HTML_ANCHOR + HTML_ANCHOR, frontmatter: {} }, { targetIsBlog: true, isRefresh: true, priorBody: HTML_ANCHOR });
    expect(duplicated.findings.some((x) => x.code === 'UNSUPPORTED_BODY_SYNTAX')).toBe(true);
    expect(guardrails.unsupportedBodySyntaxAdded(HTML_ANCHOR, HTML_ANCHOR)).toEqual([]);
  });
});

describe('raw markdown tables in blog bodies (owner rule 2026-08-27)', () => {
  const TABLE_BODY = 'Intro.\n\n| Method | Cost |\n| --- | --- |\n| DIY | $10 |\n';

  test('blog body with a raw pipe table P1s', () => {
    const r = guardrails.evaluate({ body: TABLE_BODY, frontmatter: {} }, { targetIsBlog: true });
    expect(r.findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE' && f.severity === 'P1')).toBe(true);
  });

  test('non-blog bodies and table-free blog bodies pass', () => {
    expect(guardrails.evaluate({ body: TABLE_BODY, frontmatter: {} }, {}).findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(false);
    expect(guardrails.evaluate({ body: 'No tables here.', frontmatter: {} }, { targetIsBlog: true }).findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(false);
  });

  test('refresh grandfathers by table CONTENT — preserved tables pass; added or swapped tables block', () => {
    const grandfathered = guardrails.evaluate(
      { body: TABLE_BODY, frontmatter: {} },
      { targetIsBlog: true, isRefresh: true, priorBody: TABLE_BODY },
    );
    expect(grandfathered.findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(false);
    const added = guardrails.evaluate(
      { body: TABLE_BODY, frontmatter: {} },
      { targetIsBlog: true, isRefresh: true, priorBody: 'old table-free body' },
    );
    expect(added.findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(true);
    // Prior body had ONE table; the refresh keeping it AND adding a second
    // still blocks — a legacy table never licenses new ones.
    const secondAdded = guardrails.evaluate(
      { body: `${TABLE_BODY}\nMore.\n\n| X | Y |\n| --- | --- |\n| 1 | 2 |\n`, frontmatter: {} },
      { targetIsBlog: true, isRefresh: true, priorBody: TABLE_BODY },
    );
    expect(secondAdded.findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(true);
    // Same COUNT but different table content — deleting the legacy table
    // and swapping in a new one is NOT grandfathered.
    const swapped = guardrails.evaluate(
      { body: 'Intro.\n\n| X | Y |\n| --- | --- |\n| 1 | 2 |\n', frontmatter: {} },
      { targetIsBlog: true, isRefresh: true, priorBody: TABLE_BODY },
    );
    expect(swapped.findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(true);
    // Whitespace-only reflow of the SAME table stays grandfathered.
    const reflowed = guardrails.evaluate(
      { body: 'Intro.\n\n| Method   | Cost |\n| ---   | --- |\n| DIY   | $10 |\n', frontmatter: {} },
      { targetIsBlog: true, isRefresh: true, priorBody: TABLE_BODY },
    );
    expect(reflowed.findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(false);
  });

  test('CTA-wording hard rule covers every blog lane (brief-independent half)', () => {
    const ev = (body, opts = {}) => guardrails
      .evaluate({ body, frontmatter: {} }, { targetIsBlog: true, ...opts })
      .findings.some((f) => f.code === 'FORBIDDEN_CTA_WORDING');
    // Inspection-request anchors and wording-free actionable conversion
    // anchors are flagged on any blog body — no brief required.
    expect(ev('Text [Request an Inspection](/termite-inspection/) more.')).toBe(true);
    expect(ev('Text [Schedule Service](/contact/) more.')).toBe(true);
    expect(ev('Text [Get My Free Termite Estimate](/contact/) more.')).toBe(false);
    // Non-blog surfaces are exempt.
    expect(guardrails.evaluate({ body: '[Schedule Service](/contact/)', frontmatter: {} }, {})
      .findings.some((f) => f.code === 'FORBIDDEN_CTA_WORDING')).toBe(false);
    // Refresh drafts grandfather anchors the prior body carried; writer
    // ADDITIONS are still flagged.
    expect(ev('Text [Schedule Service](/contact/) more.', { isRefresh: true, priorBody: 'Old [Schedule Service](/contact/) text.' })).toBe(false);
    expect(ev('Text [Schedule Service](/contact/) more.', { isRefresh: true, priorBody: 'Old clean text.' })).toBe(true);
    // Refresh grandfather compares RAW cell content — editing a code-span
    // cell is a modified table, not a preserved legacy one; a truly
    // unchanged table still grandfathers.
    const codeCellTable = 'Intro.\n\n| `foo` | x |\n| --- | --- |\n| 1 | 2 |';
    const editedCellTable = 'Intro.\n\n| `bar` | x |\n| --- | --- |\n| 1 | 2 |';
    expect(guardrails.evaluate({ body: editedCellTable, frontmatter: {} }, { targetIsBlog: true, isRefresh: true, priorBody: codeCellTable })
      .findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(true);
    expect(guardrails.evaluate({ body: codeCellTable, frontmatter: {} }, { targetIsBlog: true, isRefresh: true, priorBody: codeCellTable })
      .findings.some((f) => f.code === 'RAW_MARKDOWN_TABLE')).toBe(false);
    // SERVICE-TYING half arms when the lane knows the post's service: a
    // wrong-service estimate anchor parks a refresh (the completion gate
    // never sees refreshes), a right-service one stays clean, and the
    // grandfather covers anchors the live prior body already carried.
    const termite = 'S. [Get My Free Termite Estimate](/contact/) and [Request a Lawn Care Quote](/contact/).';
    expect(ev(termite, { service: 'termite-control', isRefresh: true, priorBody: 'Old clean text.' })).toBe(true);
    expect(ev(termite, { service: 'termite-control', isRefresh: true, priorBody: termite })).toBe(false);
    expect(ev('S. [Get My Free Termite Estimate](/contact/) now.', { service: 'termite-control' })).toBe(false);
    // Multi-candidate services (legacy rows: category + tag): the MOST
    // SPECIFIC resolvable candidates win — a rodent tag is not constrained
    // by the coarse pest category…
    expect(ev('R. [Get a Rodent Quote](/contact/) now.', { service: ['pest-control', 'Rodents'] })).toBe(false);
    expect(ev('R. [Get a Lawn Care Quote](/contact/) now.', { service: ['pest-control', 'Rodents'] })).toBe(true);
    // …and the coarse category must not authorize SIBLING specialties when
    // the tag names the real topic; the topic's own wording stays clean.
    expect(ev('T. [Request a Cockroach Quote](/contact/) now.', { service: ['pest-control', 'Termites'] })).toBe(true);
    expect(ev('T. [Get My Free Termite Estimate](/contact/) now.', { service: ['pest-control', 'Termites'] })).toBe(false);
    // A category-ONLY post keeps its family vocabulary.
    expect(ev('P. [Get an Ant Control Quote](/contact/) now.', { service: 'pest-control' })).toBe(false);
    // An unresolvable service value (a non-service category) arms nothing —
    // brief-independent behavior only.
    expect(ev('S. [Get a Lawn Care Quote](/contact/) now.', { service: 'seasonal' })).toBe(false);
    // Canonical BLOG_TAGS resolve too — multi-service and non-strippable
    // tags arm the check instead of silently dropping.
    expect(ev('W. [Request a Cockroach Quote](/contact/) now.', { service: ['pest-control', 'Stinging Insects'] })).toBe(true);
    expect(ev('W. [Get a Wasp Control Quote](/contact/) now.', { service: ['pest-control', 'Stinging Insects'] })).toBe(false);
    expect(ev('F. [Get a Tick Control Estimate](/contact/) now.', { service: ['Pest Control', 'Fleas & Ticks'] })).toBe(false);
    expect(ev('L. [Get My Free Termite Estimate](/contact/) now.', { service: 'Lawn Disease' })).toBe(true);
    expect(ev('L. [Request a Lawn Care Quote](/contact/) now.', { service: 'Lawn Disease' })).toBe(false);
  });

  test('hasRawMarkdownTable is exported for the quality gate (single source)', () => {
    expect(guardrails.hasRawMarkdownTable(TABLE_BODY)).toBe(true);
    // A table inside a fenced code example is documentation, not a table.
    expect(guardrails.hasRawMarkdownTable('Example:\n\n```markdown\n| A | B |\n| --- | --- |\n```\n')).toBe(false);
    // Single-dash GFM delimiters count; 4-space-indented examples are code.
    expect(guardrails.hasRawMarkdownTable('A | B\n- | -\n1 | 2')).toBe(true);
    // An ATX heading is already a block — a delimiter under "# DIY | Pro"
    // renders a heading plus text, not a table (list-item headings too).
    expect(guardrails.hasRawMarkdownTable('# DIY | Professional\n--- | ---\nx | y')).toBe(false);
    expect(guardrails.hasRawMarkdownTable('- # DIY | Professional\n  --- | ---')).toBe(false);
    expect(guardrails.hasRawMarkdownTable('#DIY | Professional\n--- | ---')).toBe(true);
    expect(guardrails.hasRawMarkdownTable('Example:\n\n    | A | B |\n    | --- | --- |\n')).toBe(false);
    // Raw HTML tables are tables too — including whitespace before the
    // closing tag's ">".
    expect(guardrails.hasRawMarkdownTable('Intro <table><tr><th>Method</th></tr><tr><td>DIY</td></tr></table>')).toBe(true);
    expect(guardrails.hasRawMarkdownTable('Intro <table><tr><td>A</td></tr></table >')).toBe(true);
    // A ``` inside a ~~~ block does not close it; a table after the block still counts.
    expect(guardrails.hasRawMarkdownTable('~~~\n```\n| A | B |\n| --- | --- |\n~~~\n')).toBe(false);
    expect(guardrails.hasRawMarkdownTable('~~~\n```\n~~~\n| A | B |\n| --- | --- |\n')).toBe(true);
    // A 4-space-indented ``` is indented code, not a fence — the later table is live.
    expect(guardrails.hasRawMarkdownTable('    ```\n| A | B |\n| --- | --- |\n')).toBe(true);
    // A same-marker line with trailing text does not close a fence.
    expect(guardrails.hasRawMarkdownTable('```\n``` not a close\n| A | B |\n| --- | --- |\n```\n')).toBe(false);
    // A table indented under a list item is a live table (list child block), not code.
    expect(guardrails.hasRawMarkdownTable('1. Comparison:\n\n    | Option | Cost |\n    | --- | --- |\n    | DIY | $10 |\n')).toBe(true);
    // Code nested INSIDE a list item (4+ past the item's content column) is code, not a table.
    expect(guardrails.hasRawMarkdownTable('1. Example\n\n       | A | B |\n       | --- | --- |\n')).toBe(false);
    // Tables inside HTML/MDX comments render nothing.
    expect(guardrails.hasRawMarkdownTable('<!--\n| A | B |\n| --- | --- |\n-->\nText')).toBe(false);
    expect(guardrails.hasRawMarkdownTable('{/* <table><tr><td>x</td></tr></table> */}')).toBe(false);
    // Inline code spans render literally, not as tables.
    expect(guardrails.hasRawMarkdownTable('Use `<table><tr><td>x</td></tr></table>` sparingly.')).toBe(false);
    // A table inside a quoted or static template-literal ATTRIBUTE VALUE
    // renders as attribute text, not a table; a closing tag hidden in an
    // attribute does not truncate a REAL table either.
    expect(guardrails.hasRawMarkdownTable('<span title="<table><tr><td>x</td></tr></table>">x</span>')).toBe(false);
    expect(guardrails.hasRawMarkdownTable("<span title='<table><tr><td>x</td></tr></table>'>x</span>")).toBe(false);
    expect(guardrails.hasRawMarkdownTable('<span title={`<table><tr><td>x</td></tr></table>`}>x</span>')).toBe(false);
    expect(guardrails.hasRawMarkdownTable('<table title="</table>"><tr><td>x</td></tr></table>')).toBe(true);
    expect(guardrails.extractRawMarkdownTables('<table title="</table>"><tr><td>x</td></tr></table>')[0]).toContain('<td>x</td>');
    // The grandfather compares REAL content — a legacy table whose
    // attributes changed is a different table.
    expect(guardrails.hasUnpreservedRawTable('<table><tr><td colspan="3">x</td></tr></table>', '<table><tr><td colspan="2">x</td></tr></table>')).toBe(true);
    expect(guardrails.hasUnpreservedRawTable('<table><tr><td colspan="2">x</td></tr></table>', '<table><tr><td colspan="2">x</td></tr></table>')).toBe(false);
  });

  test('unsupportedBodySyntax parks every form outside the writer subset and passes plain bodies', () => {
    const plain = [
      '## Heading\n\nA paragraph with a [Get My Free Termite Estimate](/contact/) link.\n\n- item one\n- item two\n\n> A quoted line.',
      '<ComparisonTable columns={["A", "B"]} rows={[{ "label": "Yellowjacket — hidden ground nest", "values": ["x", "y"] }]} caption="Nests are hidden; style matters." />',
      '<PestEvidenceGrid title="Spot it" items={[{"label":"Hidden nest","note":"class of wasp with style"}]} />',
      'Call **(941) 297-5749** today. Prices like $199 & up.',
      '![Termite damage](/images/blog/termite/a.webp)',
    ];
    for (const body of plain) expect(guardrails.unsupportedBodySyntax(body)).toEqual([]);
    const cases = [
      ['Line one\r\nLine two', 'cr_line_endings'],
      ['<!-- note --> text', 'html_comment'],
      ['<a href="/contact/">Get a Termite Estimate</a>', 'raw_html_anchor'],
      ['<table><tr><td>x</td></tr></table>', 'raw_html_table'],
      ['<details open><summary>x</summary></details>', 'unsupported_html_container'],
      ['<pre>x</pre>', 'unsupported_html_container'],
      ['[cta]: /contact/\n\n[Get a Termite Estimate][cta]', 'reference_link_definition'],
      ['- [cta]: /contact/', 'reference_link_definition'],
      ['[Get a Termite Estimate][cta]', 'reference_link'],
      ['[Get a Termite\nEstimate](/contact/)', 'wrapped_link_syntax'],
      ['[Get a Termite Estimate](\n/contact/)', 'wrapped_link_syntax'],
      ['[Get a Termite Estimate](</contact/>)', 'angle_bracket_destination'],
      ['[Get a Termite Estimate](/contact/ "Book now")', 'link_title'],
      ['<https://www.wavespestcontrol.com/contact/>', 'autolink'],
      ['\\[not a link](/contact/)', 'backslash_escape'],
      ['[Get a Termite Estimate](/&#99;ontact/)', 'entity_or_encoded_destination'],
      ['[Get a Termite Estimate](/x/../contact/)', 'entity_or_encoded_destination'],
      ['<a href={"/contact/"}>x</a>', 'jsx_href_expression'],
      ['<span title={`x`}>x</span>', 'template_literal_prop'],
      ['> > nested', 'nested_blockquote'],
      ['[Get a `Termite` Estimate](/contact/)', 'code_span_in_link_label'],
      ['<span hidden>Get a Termite Estimate</span>', 'hidden_or_styled_markup'],
      ['<div aria-hidden="true">x</div>', 'hidden_or_styled_markup'],
      ['<span style="display:none">x</span>', 'hidden_or_styled_markup'],
      ['<span class="cta">x</span>', 'hidden_or_styled_markup'],
      ['<div className="x">x</div>', 'hidden_or_styled_markup'],
      ['<div {...{hidden: true}}>x</div>', 'jsx_expression_attribute'],
      ['<div popover>x</div>', 'hidden_or_styled_markup'],
      ['<div inert>x</div>', 'hidden_or_styled_markup'],
      ['[See [Our [Termite] Service]](/termite-inspection/)', 'nested_bracket_label'],
      ['[![alt](/img.webp)](/contact/)', 'nested_bracket_label'],
      ['<div {...props}>x</div>', 'jsx_expression_attribute'],
      ['<span title={x}>x</span>', 'jsx_expression_attribute'],
    ];
    for (const [body, reason] of cases) expect(guardrails.unsupportedBodySyntax(body)).toContain(reason);
    // Attribute detection is quote-aware: the word inside a quoted value
    // is not an attribute.
    expect(guardrails.unsupportedBodySyntax('<span title="hidden style class">x</span>')).toEqual([]);
    // 4 spaces before ">" is indented code, not a live blockquote table.
    expect(guardrails.hasRawMarkdownTable('Example:\n\n    > | A | B |\n    > | --- | --- |\n')).toBe(false);
    // A backtick "fence" whose info string contains a backtick is not a fence.
    expect(guardrails.hasRawMarkdownTable('```js`example`\n| A | B |\n| --- | --- |\n')).toBe(true);
    // Indented code inside a blockquote ("> " + 4 spaces) is code, not a table.
    expect(guardrails.hasRawMarkdownTable('>     | A | B |\n>     | --- | --- |\n')).toBe(false);
    // Raw <pre> blocks are preformatted text, not tables.
    expect(guardrails.hasRawMarkdownTable('<pre>\nA | B\n- | -\n</pre>')).toBe(false);
    // Nested blockquote markers with spaces between them still expose the table.
    expect(guardrails.hasRawMarkdownTable('>   > | A | B |\n>   > | - | - |\n')).toBe(true);
    // A delimiter row needs a hyphen run in EVERY cell.
    expect(guardrails.hasRawMarkdownTable('A | B\n: | -\n1 | 2')).toBe(false);
    expect(guardrails.hasRawMarkdownTable('| A | B |\n| :--- | ---: |\n| 1 | 2 |')).toBe(true);
    // Header/delimiter column counts must match for GFM to render a table.
    expect(guardrails.hasRawMarkdownTable('A | B | C\n- | -\n1 | 2')).toBe(false);
    // Multiline code spans render as code.
    expect(guardrails.hasRawMarkdownTable('``\n| A | B |\n| --- | --- |\n``')).toBe(false);
    // Escaped pipes are cell content — counts still match, table detected.
    expect(guardrails.hasRawMarkdownTable('A \\| B | C\n- | -\n1 | 2')).toBe(true);
    // A VALID fence-opener line ("``` here" — info string carries no
    // backtick) interrupts the paragraph and opens a fence (CommonMark:
    // "Foo" / "```" / "bar" fences bar), so the mid-prose run before it
    // cannot pair as a span — the pipe lines between them stay visible.
    expect(guardrails.hasRawMarkdownTable('See ```\nA | B\n--- | ---\n``` here')).toBe(true);
    // A rejected backtick-fence candidate (backtick in the info string) is
    // reprocessed inline: with a later matching run it opens a code SPAN,
    // hiding the table inside it.
    expect(guardrails.hasRawMarkdownTable('```js`x\nA | B\n- | -\nsee ``` here')).toBe(false);
    // A fence nested in a list item ends when the list ends — dedented
    // top-level content after it is live.
    expect(guardrails.hasRawMarkdownTable('- item\n  ```\n  code\nA | B\n- | -\n1 | 2')).toBe(true);
    expect(guardrails.hasRawMarkdownTable('- item\n  ```\n  A | B\n  - | -\n  ```')).toBe(false);
    // Backslash PARITY before pipes: "\\\\|" escapes the backslash, the pipe
    // is a real separator — three header cells match a three-cell delimiter.
    expect(guardrails.hasRawMarkdownTable('A \\\\| B | C\n- | - | -\n1 | 2 | 3')).toBe(true);
    // Fence indentation is LIST-RELATIVE: under "10. item" (content column
    // 4) a 4-space fence is a fence, not indented code — its contents hide.
    expect(guardrails.hasRawMarkdownTable('10. item\n    ```md\n    | A | B |\n    | --- | --- |\n    ```')).toBe(false);
    // Code spans never cross a BLANK line (paragraph boundary) — stray
    // unmatched backticks in different paragraphs stay literal text.
    expect(guardrails.hasRawMarkdownTable('Tick `code\n\n| A | B |\n| --- | --- |\n\nend` here')).toBe(true);
    // A backslash-ESCAPED backtick is literal text and cannot open a span.
    expect(guardrails.hasRawMarkdownTable('A \\` tick\n| A | B |\n| --- | --- |\nlater ` end')).toBe(true);
    // Inline-code header labels render as visible text — still a header.
    expect(guardrails.hasRawMarkdownTable('| `Option` | `Cost` |\n| --- | --- |\n| a | b |')).toBe(true);
    // Blockquote stripping is LIST-RELATIVE: a quoted table nested under
    // "10. item" (content column 4) renders as a table, not indented code.
    expect(guardrails.hasRawMarkdownTable('10. comparison\n    > | A | B |\n    > | - | - |')).toBe(true);
    // …and a quoted FENCE in that position opens, hiding its contents.
    expect(guardrails.hasRawMarkdownTable('10. example\n    > ```\n    > | A | B |\n    > | - | - |')).toBe(false);
    // A <pre> block closing as "</pre >" is still preformatted.
    expect(guardrails.hasRawMarkdownTable('<pre>\nA | B\n- | -\n</pre >')).toBe(false);
    // GFM allows EMPTY header cells — "| | |" over a matching delimiter is
    // a table.
    expect(guardrails.hasRawMarkdownTable('| | |\n|-|-|\n| a | b |')).toBe(true);
    // NESTED list markers move the content column: a table indented 6 under
    // "    - inner" is that item's child block, not indented code.
    expect(guardrails.hasRawMarkdownTable('- outer\n    - inner\n      | A | B |\n      | - | - |')).toBe(true);
    expect(guardrails.hasRawMarkdownTable('- outer\n    - inner\n          | A | B |\n          | - | - |')).toBe(false);
    // A table starting AS a list item's content renders with the marker
    // removed — the marker-stripped header is a valid signature.
    expect(guardrails.hasRawMarkdownTable('- | A | B |\n  | - | - |')).toBe(true);
    // A fence opening DIRECTLY as list-item content ("- ~~~") hides the
    // item's indented continuation.
    expect(guardrails.hasRawMarkdownTable('- ~~~\n  | A | B |\n  | - | - |')).toBe(false);
    // A span never crosses an ATX heading — a heading starts a new block.
    expect(guardrails.hasRawMarkdownTable('> `sample\n# | A | B | `\n| A | B |\n| - | - |')).toBe(true);
    // An interrupting heading ends the list even without a blank line —
    // later 4-space content is indented code again.
    expect(guardrails.hasRawMarkdownTable('- item\n# Heading\n\n    | A | B |\n    | - | - |')).toBe(false);
    // A span never crosses a THEMATIC BREAK either.
    expect(guardrails.hasRawMarkdownTable('Intro `\n***\n| A | B |\n| - | - |\ntail `')).toBe(true);
    // Comment delimiters INSIDE code spans are code — the content between
    // them still renders.
    expect(guardrails.hasRawMarkdownTable('Use `<!--` to open.\n\n| A | B |\n| - | - |\n\nAnd `-->` closes.')).toBe(true);
    // …and inside FENCES likewise: content between a fence-enclosed "<!--"
    // and a later "-->" still renders.
    expect(guardrails.hasRawMarkdownTable('Intro.\n\n~~~html\n<!--\n~~~\n| A | B |\n| - | - |\n-->')).toBe(true);
    // …including a fence opened directly as LIST-ITEM content.
    expect(guardrails.hasRawMarkdownTable('Intro.\n\n- ~~~html\n  <!--\n  ~~~\n| A | B |\n| - | - |\n-->')).toBe(true);
    // A thematic break ends the list like a heading does.
    expect(guardrails.hasRawMarkdownTable('- item\n***\n\n    | A | B |\n    | - | - |')).toBe(false);
    // A dedented BLOCKQUOTE interrupts the list too — later 4-space content
    // is indented code.
    expect(guardrails.hasRawMarkdownTable('- item\n> quote\n\n    | A | B |\n    | - | - |')).toBe(false);
    // GFM parses table rows at BLOCK level, before inline code — a pipe
    // inside a code span is still a live cell separator ("| `a | b` | c |"
    // is a 3-cell header).
    expect(guardrails.hasRawMarkdownTable('Intro.\n\n| `a | b` | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |')).toBe(true);
    // A DEDENTED fence directly under "- item" ends the list — a 4-space
    // sample after it is indented code again, not live list content.
    expect(guardrails.hasRawMarkdownTable('- item\n```\ncode\n```\n\n    | A | B |\n    | --- | --- |')).toBe(false);
    // …while an INDENTED child fence keeps the list open — the item's
    // 2-space table stays live.
    expect(guardrails.hasRawMarkdownTable('- item\n  ```\n  code\n  ```\n  | A | B |\n  | --- | --- |')).toBe(true);
    // A "<!--" inside a QUOTED tag attribute is attribute text, not a
    // comment opener — content through a later "-->" still renders.
    expect(guardrails.hasRawMarkdownTable('<span title="<!--">x</span>\n\n| A | B |\n| - | - |\n\ntail -->')).toBe(true);
    // A code span cannot pair across a line that DEEPENS the blockquote
    // context — the quote interrupts the paragraph, so a quoted table
    // between the backticks stays visible.
    expect(guardrails.hasRawMarkdownTable('Intro `\n> | A | B |\n> | - | - |\n> tail `')).toBe(true);
    // …nor across a LIST-ITEM opener — the bullet interrupts the paragraph,
    // so the item's table (marker-stripped header) stays visible.
    expect(guardrails.hasRawMarkdownTable('Intro `\n- | A | B |\n  | - | - |\ntail `')).toBe(true);
    // A quote-scoped fence ends with its QUOTE in the comment pre-scan too —
    // a top-level comment after the quote is stripped, not treated as fenced.
    expect(guardrails.hasRawMarkdownTable('> ~~~\n> x\n<!--\n| A | B |\n| - | - |\n-->')).toBe(false);
    // A fence nested in BOTH containers ("> - ~~~") scopes to the item's
    // quote-relative column: quoted content dedenting out of the item ends
    // the fence, exposing the quoted table…
    expect(guardrails.hasRawMarkdownTable('> - ~~~\n>   x\n> | A | B |\n> | - | - |')).toBe(true);
    // …while content still AT the item's column stays fenced.
    expect(guardrails.hasRawMarkdownTable('> - ~~~\n>   | A | B |\n>   | - | - |\n>   ~~~')).toBe(false);
    // A fence opened on a list CONTINUATION line ("- item" then "  ~~~")
    // scopes to the item in the comment pre-scan too — the dedented comment
    // after it is stripped, not treated as fenced.
    expect(guardrails.hasRawMarkdownTable('- item\n  ~~~\n<!--\n| A | B |\n| - | - |\n-->')).toBe(false);
    // A VALID fence-opener line interrupts the paragraph — a span cannot
    // close on its run, so the fence opens and hides the table.
    expect(guardrails.hasRawMarkdownTable('Intro ```\n```\n| A | B |\n| - | - |')).toBe(false);
    // Header and delimiter pair only at the SAME quote depth — an outer
    // paragraph over a NESTED quote is not a table…
    expect(guardrails.hasRawMarkdownTable('> A | B\n> > - | -')).toBe(false);
    // …but an UNQUOTED delimiter lazily continuing a quoted header's
    // paragraph is still one table (GFM lazy continuation).
    expect(guardrails.hasRawMarkdownTable('> A | B\n- | -')).toBe(true);
    // A delimiter-shaped SIBLING list item is the next bullet, not a
    // table — a nested table's delimiter is the item's INDENTED content.
    expect(guardrails.hasRawMarkdownTable('- A | B\n- | -')).toBe(false);
    // Lazy continuation may drop only SOME quote markers — a depth-1
    // delimiter still continues a depth-2 header's paragraph.
    expect(guardrails.hasRawMarkdownTable('> > A | B\n> - | -')).toBe(true);
    // A REAL comment after a span-protected opener is still stripped —
    // the protected match must not consume the later opener.
    expect(guardrails.hasRawMarkdownTable('Use `<!--` here. <!--\n| A | B |\n| - | - |\n-->')).toBe(false);
    // A fence opened on a QUOTED list continuation line ("> - item" then
    // ">   ~~~") scopes to the item's quote-relative column — content at
    // that column stays fenced…
    expect(guardrails.hasRawMarkdownTable('> - item\n>   ~~~\n>   | A | B |\n>   | - | - |\n>   ~~~')).toBe(false);
    // …while quoted content dedenting out of the item ends the fence,
    // exposing the quoted table.
    expect(guardrails.hasRawMarkdownTable('> - item\n>   ~~~\n> | A | B |\n> | - | - |')).toBe(true);
    // An ESCAPED pipe inside a code span is cell CONTENT even at block
    // level — "| `a \| b` | c |" is a 2-cell header, no match for a 3-cell
    // delimiter.
    expect(guardrails.hasRawMarkdownTable('H.\n\n| `a \\| b` | c |\n| --- | --- | --- |')).toBe(false);
    // Icon-only headers are still table headers.
    expect(guardrails.hasRawMarkdownTable('| ✅ | ❌ |\n| --- | --- |\n| yes | no |')).toBe(true);
    expect(guardrails.hasRawMarkdownTable('> | A | B |\n> | --- | --- |')).toBe(true);
    expect(guardrails.hasRawMarkdownTable('either|or prose\n\n---\n\nnext')).toBe(false);
  });
});

describe('blog meta contract on refresh (owner rule 2026-07-29 refinement)', () => {
  const base = { body: 'Refreshed blog body.', frontmatter: {} };
  const opts = { isRefresh: true, priorBody: 'old body', liveMetaDescription: 'Old blog meta.', targetIsBlog: true };

  test('blog changed meta with a phone token P1s', () => {
    const r = guardrails.evaluate(
      { ...base, frontmatter: { meta_description: 'What chinch bug damage looks like in SWFL turf and what recovery takes. Call ☎️ {{cityPhone}} to read more on the Waves blog today, neighbors.' } },
      opts,
    );
    expect(r.findings.some((f) => f.code === 'BLOG_META_CARRIES_PHONE')).toBe(true);
  });

  test('blog changed meta with a salesy CTA P1s', () => {
    const r = guardrails.evaluate(
      { ...base, frontmatter: { meta_description: 'What chinch bug damage looks like in SWFL turf and what a recovery takes — book today for your free estimate from our local lawn techs.' } },
      opts,
    );
    expect(r.findings.some((f) => f.code === 'BLOG_META_SALESY')).toBe(true);
  });

  test('informational blog meta with a soft CTA passes', () => {
    const r = guardrails.evaluate(
      { ...base, frontmatter: { meta_description: 'How to tell chinch bug damage from drought stress in a SWFL lawn, and what recovery actually takes. Learn more on the Waves blog.' } },
      opts,
    );
    expect(r.findings.some((f) => String(f.code).startsWith('META_') || String(f.code).startsWith('BLOG_META'))).toBe(false);
  });
});

describe('blog meta soft-CTA on refresh (owner ruling 2026-07-30: nudge, never a blocker)', () => {
  test('blog changed meta without a soft CTA gets a P2 nudge and still PASSES', () => {
    const r = guardrails.evaluate(
      { body: 'Refreshed blog body.', frontmatter: { meta_description: 'How to tell chinch bug damage from drought stress in a Southwest Florida lawn, and what a full turf recovery actually takes this season.' } },
      { isRefresh: true, priorBody: 'old body', liveMetaDescription: 'Old blog meta.', targetIsBlog: true },
    );
    const cta = r.findings.find((f) => f.code === 'BLOG_META_MISSING_SOFT_CTA');
    expect(cta).toBeDefined();
    expect(cta.severity).toBe('P2');
    expect(r.pass).toBe(true);
  });

  test('oversized rendered meta without a CTA gets the blocking P1, not just the P2 nudge (Codex r2 P1)', () => {
    // Literal 159 chars but {{brandName}} renders +5 → over 160; also no CTA.
    const over = '{{brandName}} chinch bug guide. '.padEnd(159, 'y');
    const r = guardrails.evaluate(
      { body: 'Refreshed blog body.', frontmatter: { meta_description: over } },
      { isRefresh: true, priorBody: 'old body', liveMetaDescription: 'Old blog meta.', targetIsBlog: true },
    );
    expect(r.findings.some((f) => f.code === 'META_OVER_160_RENDERED' && f.severity === 'P1')).toBe(true);
    expect(r.pass).toBe(false);
  });

  test('bare 10-digit phone in a changed blog meta still P1s (Codex r4)', () => {
    const r = guardrails.evaluate(
      { body: 'Refreshed blog body.', frontmatter: { meta_description: 'What chinch bug damage looks like in a Southwest Florida lawn this season. Call 9412972606 for treatment details today please.' } },
      { isRefresh: true, priorBody: 'old body', liveMetaDescription: 'Old blog meta.', targetIsBlog: true },
    );
    expect(r.findings.some((f) => f.code === 'BLOG_META_CARRIES_PHONE' && f.severity === 'P1')).toBe(true);
    expect(r.pass).toBe(false);
  });

  test('sales terms in the final sentence still P1 (Codex P1: SALESY_META_RE alone misses the gerund)', () => {
    const r = guardrails.evaluate(
      { body: 'Refreshed blog body.', frontmatter: { meta_description: 'How to tell chinch bug damage from drought stress in a Southwest Florida lawn this season. Learn more about saving big with Waves.' } },
      { isRefresh: true, priorBody: 'old body', liveMetaDescription: 'Old blog meta.', targetIsBlog: true },
    );
    const salesy = r.findings.find((f) => f.code === 'BLOG_META_SALESY');
    expect(salesy).toBeDefined();
    expect(salesy.severity).toBe('P1');
    expect(r.pass).toBe(false);
  });
});

describe('literal phone in draft titles (round-3 hardening)', () => {
  test('any lane: typed-out phone in a draft title P1s', () => {
    const r = guardrails.evaluate(
      { body: 'Body copy.', frontmatter: { title: 'Pest Control Sarasota — 941-297-2606' } },
      {},
    );
    expect(r.findings.some((f) => f.code === 'LITERAL_PHONE_IN_TITLE')).toBe(true);
  });
});

describe('blog meta contract applies to NON-refresh blog publishes (legacy lane)', () => {
  test('a new (non-refresh) blog draft with a salesy meta P1s when targetIsBlog', () => {
    const r = guardrails.evaluate(
      { body: 'Body.', frontmatter: { meta_description: 'Bradenton pest options compared for homeowners weighing plans this season — call now for a free estimate from the local Waves team.' } },
      { targetIsBlog: true },
    );
    expect(r.findings.some((f) => f.code === 'BLOG_META_SALESY')).toBe(true);
  });

  test('non-blog non-refresh drafts remain outside this finding', () => {
    const r = guardrails.evaluate(
      { body: 'Body.', frontmatter: { meta_description: 'No phone here and no CTA either — a plain page description that is long enough to be a realistic meta for a service page today.' } },
      {},
    );
    expect(r.findings.some((f) => String(f.code).startsWith('META_') || String(f.code).startsWith('BLOG_META'))).toBe(false);
  });
});

describe('third-party price citations and trusted sources', () => {
  const { findHardcodedPrice } = guardrails;
  // Operator provenance unlocks the PRICE exemption. Trusted-source links
  // alone never permit prices in mined drafts.
  // A competitor-price draft is ALWAYS an operator draft.
  // Every competitor carries evidence here (Codex r9 on #5191): these tests
  // exercise ATTRIBUTION. The evidence requirement has its own tests below.
  const { COMPETITORS, COMPETITOR_BRAND_SIGNALS } = require('../services/content/competitor-facts');
  const { competitorRecordHosts } = require('../services/content/competitor-links');
  const ALL_EVIDENCE = [
    ...COMPETITORS.flatMap((c) => competitorRecordHosts(c).map((h) => `https://${h}/pricing`)),
    ...COMPETITOR_BRAND_SIGNALS.map((n) => `https://www.bbb.org/profile/${n.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`),
  ];
  const OP = { thirdPartyCitations: true, operatorCitations: true, evidenceUrls: ALL_EVIDENCE };
  // Fixtures written under the retired source-and-date rule (r12–r15) keep
  // this harmless prefix. Since the owner ruling of 2026-09-28 a competitor
  // price needs no link or date; the prefix neither helps nor hurts.
  const SRC = 'Per ConsumerAffairs (https://www.consumeraffairs.com/x), as of June 2026, ';

  test('mined drafts get NO third-party exemption — the P0 price guard holds (Codex P1)', () => {
    for (const body of [
      'Orkin charges a $199 cancellation fee when you break the agreement early.',
      'Other companies charge $25 per month more for the same coverage.',
      'The industry average is $9,999 per year.',
      'Aptive charges a $199 early-cancel fee per ConsumerAffairs.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
      expect(findHardcodedPrice(body, {})).not.toBeNull();
    }
  });

  // Codex r2 regressions.
  test('sourced price RANGES are one attribution (r2: "from $49 to $99", "between $49 and $99")', () => {
    for (const body of [
      'Aptive charges from $49 to $99 per month for comparable plans.',
      'Aptive charges between $49 and $99 for the same coverage.',
    ]) {
      expect(findHardcodedPrice(SRC + body, OP)).toBeNull();
      expect(findHardcodedPrice(body)).not.toBeNull(); // mined: still blocked
    }
  });

  test('case-sensitive aliasesCS attribute; lowercase phrase does not (r2)', () => {
    expect(findHardcodedPrice(SRC + 'Rodent Solutions charges a $199 fee.', OP)).toBeNull();
    expect(findHardcodedPrice('rodent solutions charges a $199 fee.', OP)).not.toBeNull();
  });

  test('"US" the country is not "us" the pronoun (r2)', () => {
    expect(findHardcodedPrice(SRC + 'In the US, Aptive charges a $199 cancellation fee.', OP)).toBeNull();
    expect(findHardcodedPrice(SRC + 'Aptive charges a $199 cancellation fee in the US.', OP)).toBeNull();
    expect(findHardcodedPrice('The plan costs us $89 per visit here in Bradenton today.', OP)).not.toBeNull();
  });

  test('an unanchored conjunction is a new clause, not a range (pre-push P0)', () => {
    expect(findHardcodedPrice('Orkin charges $199 and $89 is the local quarterly rate.', OP)).not.toBeNull();
  });

  test('TABLES FAIL CLOSED — the exemption is PROSE ONLY (owner ruling 2026-08-01)', () => {
    // A table-cell exemption was built and removed: deciding ownership inside
    // Markdown/JSX tables meant re-implementing a renderer, and every review
    // round found another construct that could launder a first-party price
    // through it. A price in a table now parks exactly as it does on main —
    // and a named-competitor post routes to human review anyway while
    // GATE_NAMED_COMPETITOR_COMPARISON is off, so little is lost.
    for (const body of [
      '| Fee | Aptive |\n|---|---|\n| Early cancel | $199 |',
      '| Aptive | $199 |',
      'Fee | Aptive\n--- | ---\nEarly cancellation | $199',
      '<ComparisonTable columns={["Fee","Aptive"]} rows={[{ label: "Early cancel", values: ["$199"] }]} />',
      '<ComparisonTable rows={[{ values: ["Aptive", "$199"] }]} />',
      '| [Aptive](https://www.consumeraffairs.com/x) | $199 |',
      // A QUALIFYING PREDICATE inside a cell is still a table row — the
      // prose scanner would otherwise read the cell boundaries as spacing.
      '| Aptive charges a | $199 |',
      '| Orkin | charges a $199 cancellation fee |',
      // HTML/JSX tables carry no pipes but are still tables.
      '<table><tr><td>Orkin charges a $199 cancellation fee.</td></tr></table>',
      '<td>Orkin charges a $199 cancellation fee.</td>',
      // A comment full of closing tags is not a set of real closures.
      '<table><tr><td><!-- </td></tr></table> -->Other companies charge $89 per visit</td></tr></table>',
    ]) {
      expect(findHardcodedPrice(body, OP)).not.toBeNull();
    }
  });

  test('a brief-level BAN outranks every exemption (r12)', () => {
    // B2/D1 say "NO TruGreen dollar amounts ANYWHERE in the post", while the
    // seeder tells writers to add "though pricing varies by contract" — which
    // landed on the generic framing exemption and made the ban a no-op.
    const BAN = { thirdPartyCitations: true, forbidAllPrices: true };
    expect(findHardcodedPrice('TruGreen charges $89 per visit, though pricing varies by contract', BAN)).not.toBeNull();
    expect(findHardcodedPrice(`${SRC}Orkin charges a $199 cancellation fee.`, BAN)).not.toBeNull();
    expect(findHardcodedPrice('Use the calculator for a $99 estimate.', BAN)).not.toBeNull();
    // Without a ban the framing exemption is unchanged.
    expect(findHardcodedPrice('Use the calculator for a $99 estimate.', {})).toBeNull();
  });

  test('brief-named sources allow the EXACT URL, not the host (r12 P0)', () => {
    // Allowing the host would let a named citation domain also serve
    // "<script src=…/evil.js>" — the executable-MDX hole again.
    const NAMED = { operatorCitations: true, requiredSourceUrls: ['https://legalclarity.org/how-to-cancel-trugreen/'] };
    expect(guardrails._internals.externalLinkFinding('See https://legalclarity.org/how-to-cancel-trugreen/ for the steps.', NAMED)).toBeNull();
    for (const body of [
      'See https://legalclarity.org/evil.js for the steps.',
      '<script src="https://legalclarity.org/evil.js"></script>',
    ]) {
      expect(guardrails._internals.externalLinkFinding(body, NAMED)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    }
  });

  test('a Markdown citation LINK satisfies the source requirement (r12)', () => {
    // Rendered text blanks link destinations, so the ordinary citation shape
    // must be read from text that keeps them.
    expect(findHardcodedPrice('Per [ConsumerAffairs](https://www.consumeraffairs.com/x), as of June 2026, Orkin charges a $199 fee.', OP)).toBeNull();
  });

  test('executable markup is banned outright in generated posts (r12 P0)', () => {
    // This is what ends the "is this URL in an executable position?"
    // question — there is no executable position to be in.
    const N = { operatorCitations: true, requiredSourceUrls: ['https://legalclarity.org/x'] };
    for (const body of [
      '<script src="https://legalclarity.org/x"></script>',
      '<iframe src="https://legalclarity.org/x"></iframe>',
      '<object data="https://legalclarity.org/x"></object>',
      '<embed src="https://legalclarity.org/x">',
    ]) {
      expect(guardrails._internals.externalLinkFinding(body, N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    }
    // The same URL as a plain citation is fine.
    expect(guardrails._internals.externalLinkFinding('See https://legalclarity.org/x for steps.', N)).toBeNull();
  });

  test('exact-source matching respects URL path and PORT (r12 P0)', () => {
    const P = { operatorCitations: true, requiredSourceUrls: ['https://x.example.com:8443/a'] };
    expect(guardrails._internals.externalLinkFinding('See https://x.example.com:8443/a today.', P)).toBeNull();
    expect(guardrails._internals.externalLinkFinding('See https://x.example.com:9999/a today.', P)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
  });

  test('exact-source matching respects URL path case (r12 P0)', () => {
    const N = { operatorCitations: true, requiredSourceUrls: ['https://legalclarity.org/Report'] };
    expect(guardrails._internals.externalLinkFinding('See https://legalclarity.org/Report today.', N)).toBeNull();
    // A different file on the same host is a different resource — including
    // one that differs only by an extension.
    expect(guardrails._internals.externalLinkFinding('See https://legalclarity.org/report today.', N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    expect(guardrails._internals.externalLinkFinding('See https://legalclarity.org/Report.js today.', N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
  });

  test('hidden markup in the amount\'s paragraph still disqualifies the exemption (r12)', () => {
    expect(findHardcodedPrice('{/* as of June 2026 https://x.com/y */} Orkin charges a $199 fee.', OP)).not.toBeNull();
    expect(findHardcodedPrice('<!-- as of June 2026 https://x.com/y --> Orkin charges a $199 fee.', OP)).not.toBeNull();
    expect(findHardcodedPrice('Per (https://x.com/y) {/* as of June 2026 */} Orkin charges a $199 fee.', OP)).not.toBeNull();
  });

  test('generic framing cannot excuse an UNATTRIBUTED intercept price (r13 P0)', () => {
    // "though pricing varies by contract" is exactly the phrasing the seeder
    // tells writers to add. On an intercept draft it never exempts an amount
    // by itself; only attribution to a competitor does. Since the owner
    // ruling of 2026-09-28 an attributed competitor price needs no in-post
    // source or date (its source rides the evidence notes), so the attributed
    // forms now pass (deliberate contract change).
    expect(findHardcodedPrice('Quarterly pest control is $199, though pricing varies by contract.', OP)).not.toBeNull();
    expect(findHardcodedPrice('Quarterly pest control is $199 — get a quote for your home.', OP)).not.toBeNull();
    expect(findHardcodedPrice('Aptive charges $199, though pricing varies by contract.', OP)).toBeNull();
    // Non-intercept drafts keep the long-standing framing exemption.
    expect(findHardcodedPrice('Use the calculator for a $99 estimate.', {})).toBeNull();
  });

  // Owner ruling 2026-09-28: "list them, we don't have to link to their
  // site, or say verified or not verified." Competitor claims, prices
  // included, are stated plainly. This deliberately retires the r12–r15
  // source-and-date contract (citation link + "as of" date in the amount's
  // sentence); it is an owner-ruled change, not a review-driven rewrite.
  // The source moved to the unpublished evidence notes (Codex r9 on #5191).
  test('a competitor price needs NO in-post citation link and NO as-of date (owner ruling 2026-09-28)', () => {
    for (const body of [
      'Orkin charges a $199 cancellation fee.',
      'Aptive charges from $49 to $99 per month for comparable plans.',
      "Orkin's cancellation fee is $199.",
      // Any old citation shape is simply irrelevant now — not required, not
      // disqualifying.
      'Per https://random-blog.example.com/x, Orkin charges a $199 fee.',
      'Orkin charges a $199 fee. June 2026 was rainy.',
    ]) {
      expect(findHardcodedPrice(body, OP)).toBeNull();
      // …but its source must be in the evidence notes.
      expect(findHardcodedPrice(body, { thirdPartyCitations: true })).not.toBeNull();
    }
  });

  // Codex r9 on #5191: with no link on the page, "Orkin charges $199" passed
  // on the name alone, so an invented figure could auto-publish. The source
  // rides the unpublished evidence instead, and it has to be THAT company's.
  describe('a competitor price needs its source in the unpublished evidence (Codex r9 on #5191)', () => {
    const IC = { thirdPartyCitations: true };
    const ORKIN = 'Orkin charges a $199 cancellation fee.';
    const APTIVE = "Aptive's early-cancellation fee is $199.";

    test('no evidence, or another company\'s, keeps the P0', () => {
      expect(findHardcodedPrice(ORKIN, IC)).toBe('$199');
      expect(findHardcodedPrice(ORKIN, { ...IC, evidenceUrls: ['https://www.terminix.com/pricing'] })).toBe('$199');
      // A page naming Orkin on an arbitrary host is not a public record.
      expect(findHardcodedPrice(ORKIN, { ...IC, evidenceUrls: ['https://example.com/orkin-prices'] })).toBe('$199');
      // aptive.com is an unrelated company (not an Aptive host).
      expect(findHardcodedPrice(APTIVE, { ...IC, evidenceUrls: ['https://aptive.com/terms'] })).toBe('$199');
      // Not a web URL at all.
      expect(findHardcodedPrice(ORKIN, { ...IC, evidenceUrls: ['ftp://www.orkin.com/pricing'] })).toBe('$199');
    });

    test('the company\'s own page, or a public-record page naming it, is evidence', () => {
      expect(findHardcodedPrice(ORKIN, { ...IC, evidenceUrls: ['https://www.orkin.com/pricing'] })).toBeNull();
      expect(findHardcodedPrice(APTIVE, { ...IC, evidenceUrls: ['https://goaptive.com/terms'] })).toBeNull();
      expect(findHardcodedPrice(ORKIN, { ...IC, evidenceUrls: ['https://www.bbb.org/us/ga/atlanta/profile/pest-control/orkin-llc-0443/complaints'] })).toBeNull();
      expect(findHardcodedPrice(APTIVE, { ...IC, evidenceUrls: ['https://www.consumeraffairs.com/homeowners/aptive-environmental-llc.html'] })).toBeNull();
      // The public-record page must name THIS company.
      expect(findHardcodedPrice(APTIVE, { ...IC, evidenceUrls: ['https://www.bbb.org/us/ga/atlanta/profile/pest-control/orkin-llc-0443/complaints'] })).toBe('$199');
    });

    test('a source the operator brief binds is evidence when it names the company (B1/B3)', () => {
      const bound = ['https://www.consumeraffairs.com/homeowners/aptive-environmental-llc.html', 'Orkin published terms/plan pages'];
      expect(findHardcodedPrice(APTIVE, { ...IC, boundSourceUrls: bound })).toBeNull();
      expect(findHardcodedPrice('Aptive charges a $199 fee.', { ...IC, boundSourceUrls: ['https://legalclarity.org/how-to-cancel-aptive/'] })).toBeNull();
      // A bound source about someone else, or prose, is not.
      expect(findHardcodedPrice(ORKIN, { ...IC, boundSourceUrls: bound })).toBe('$199');
      expect(findHardcodedPrice(ORKIN, { ...IC, boundSourceUrls: ['https://legalclarity.org/how-to-cancel-trugreen-phone-mail-or-online/'] })).toBe('$199');
    });

    test('a detection-only brand is evidenced by a public-record page naming it', () => {
      const HAWX = 'Hawx charges a $149 early-termination fee.';
      expect(findHardcodedPrice(HAWX, IC)).toBe('$149');
      expect(findHardcodedPrice(HAWX, { ...IC, evidenceUrls: ['https://www.bbb.org/us/tn/x/profile/pest-control/hawx-pest-control/complaints'] })).toBeNull();
    });

    test('evaluate() reads the draft\'s notes_for_reviewer', () => {
      const hasPrice = (r) => r.findings.some((f) => f.code === 'HARDCODED_PRICE');
      const opts = { operatorCitations: true, competitorPriceCitations: true };
      expect(hasPrice(guardrails.evaluate({ body: ORKIN }, opts))).toBe(true);
      expect(hasPrice(guardrails.evaluate({ body: ORKIN, notes_for_reviewer: 'Evidence sources:\n- https://www.orkin.com/pricing' }, opts))).toBe(false);
      // Escaped and protocol-relative forms read as the browser reads them.
      expect(hasPrice(guardrails.evaluate({ body: ORKIN, notes_for_reviewer: 'Evidence sources: //www.orkin&#46;com/pricing' }, opts))).toBe(false);
      // The brief's bound sources count too.
      expect(hasPrice(guardrails.evaluate({ body: APTIVE }, { ...opts, requiredSourceUrls: ['https://www.consumeraffairs.com/homeowners/aptive-environmental-llc.html'] }))).toBe(false);
      // The redraft directive says where the source goes.
      const f = guardrails.evaluate({ body: ORKIN }, opts).findings.find((x) => x.code === 'HARDCODED_PRICE');
      expect(f.message).toMatch(/Evidence sources/);
      // Mined drafts get neither the exemption nor the hint.
      const mined = guardrails.evaluate({ body: ORKIN, notes_for_reviewer: 'https://www.orkin.com/pricing' }, {}).findings.find((x) => x.code === 'HARDCODED_PRICE');
      expect(mined).toBeTruthy();
      expect(mined.message).not.toMatch(/Evidence sources/);
    });
  });

  // With no link or date to check, an ANONYMOUS figure would publish a price
  // nobody can trace (Codex r2 on #5191): only a named curated competitor
  // owns an exempt amount.
  test('an anonymous competitor price is not exempt: the sentence must name the company (Codex r2 on #5191)', () => {
    for (const body of [
      'Other companies charge a $199 cancellation fee.',
      'Other companies typically charge $25 per month more for the same coverage.',
      'Your previous provider may bill a $99 fee for ending service early.',
      'The industry average is $145 per quarterly visit.',
      SRC + 'The industry average is $145 per quarterly visit.',
    ]) {
      expect(findHardcodedPrice(body, OP)).not.toBeNull();
    }
  });

  test('a Waves price stays blocked on the same intercept draft (owner ruling 2026-09-28 changes nothing here)', () => {
    for (const body of [
      'Our quarterly service is $89 per application.',
      'Waves charges $89 per visit.',
      'Unlike Orkin, {{brandName}} charges $89.',
      'Orkin is expensive. Quarterly pest control is $129.',
      'Orkin charges too much, but quarterly pest control is $129 per application.',
    ]) {
      expect(findHardcodedPrice(body, OP)).not.toBeNull();
    }
    // Mined drafts still get no competitor-price exemption at all.
    expect(findHardcodedPrice('Orkin charges a $199 cancellation fee.')).not.toBeNull();
    // …and an attributed price in a table still fails closed.
    expect(findHardcodedPrice('| Orkin charges | $199 |', OP)).not.toBeNull();
  });

  test('raw HTML is a CLOSED allowlist, not a blacklist (r14 P0)', () => {
    // A blacklist kept missing actives — script/iframe, then meta/base/link/
    // style — and each was executable in MDX.
    const OPC = { operatorCitations: true, requiredSourceUrls: [] };
    for (const body of [
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<base href="https://evil.example/">',
      '<link rel="stylesheet" href="https://evil.example/x.css">',
      '<style>body{display:none}</style>',
      '<script>x()</script>',
      '<form action="https://evil.example"></form>',
    ]) {
      expect(guardrails._internals.externalLinkFinding(body, OPC)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    }
    // A passive ELEMENT can still carry an active ATTRIBUTE.
    for (const body of ['<p onclick="fetch(1)">x</p>', '<img src="/images/a.webp" onerror="x()">', '<div onload="x()">y</div>']) {
      expect(guardrails._internals.externalLinkFinding(body, OPC)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    }
    // MDX ESM is module code that no tag or expression scan sees.
    for (const body of [
      'import x from "https://evil.example/p.js";\n\nprose',
      'export const x = 1;\n\nprose',
      'import{x}from"https://evil.example/p.js"\n\nprose',
      '   import * as x from "y"\n\nprose',
      '> import x from "y"\n\nprose',
      '{/* x */}import y from "z"\n\nprose',
    ]) {
      expect(guardrails._internals.externalLinkFinding(body, OPC)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    }
    // Prose words that merely start with the keyword are unaffected.
    for (const body of ['It is important to note the fee.', 'The company exports data.']) {
      expect(guardrails._internals.externalLinkFinding(body, OPC)).toBeNull();
    }
    // Passive formatting and MDX components are unaffected.
    for (const body of ['<p>Orkin charges a fee.</p>', '<table><tr><td>x</td></tr></table>', '<ComparisonTable columns={["a"]} />']) {
      expect(guardrails._internals.externalLinkFinding(body, OPC)).toBeNull();
    }
  });

  test('a URL inside an MDX expression is never a citation (r14 P0)', () => {
    // Expressions execute at render and are not tags, so the raw-HTML
    // allowlist never saw them — a brief-named URL could ride into code.
    const N = { operatorCitations: true, requiredSourceUrls: ['https://legalclarity.org/a'] };
    expect(guardrails._internals.externalLinkFinding('{fetch("https://legalclarity.org/a")}', N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    expect(guardrails._internals.externalLinkFinding('{x = "https://evil.example/p.js"}', N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    // A component PROP expression is just as live as a top-level one.
    expect(guardrails._internals.externalLinkFinding('<Comp onClick={fetch("https://legalclarity.org/a")} />', N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    expect(guardrails._internals.externalLinkFinding('<Comp src={"https://legalclarity.org/a"} />', N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    // An executable expression needs no literal URL to reach the network.
    expect(guardrails._internals.externalLinkFinding('{fetch(atob("aHR0cHM6"))}', N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    expect(guardrails._internals.externalLinkFinding('{() => 1}', N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    // Decided by TOKENIZING, so other executable shapes are caught too.
    for (const body of ['<Comp x={globalThis.foo} />', '<Comp x={a.b} />', '<Comp x={someVar} />', '{tag`x`}', '<a href={`/x/${y}`}>x</a>']) {
      expect(guardrails._internals.externalLinkFinding(body, N)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    }
    // Literal props of every shape still work, including a plain template path.
    for (const body of ['<ComparisonTable highlight={1} />', '<Comp a={true} b={null} />', '<a href={`/services/pest-control`}>x</a>']) {
      expect(guardrails._internals.externalLinkFinding(body, N)).toBeNull();
    }
    // Component props and comments are unaffected.
    expect(guardrails._internals.externalLinkFinding('<ComparisonTable columns={["Fee","Aptive"]} />', N)).toBeNull();
    expect(guardrails._internals.externalLinkFinding('{/* a note */} Orkin charges a fee.', N)).toBeNull();
  });

  test('HTML deletion elements are not attribution either (r15)', () => {
    // Same as "~~": the reader sees the owner struck out and the price live.
    expect(findHardcodedPrice('<del>Other companies charge</del> $89 per visit for local quarterly service.', OP)).not.toBeNull();
    expect(findHardcodedPrice('<s>Other companies charge</s> $89 per visit for local quarterly service.', OP)).not.toBeNull();
  });

  test('PROSE attribution still works — this is what the exemption is for', () => {
    expect(findHardcodedPrice(SRC + 'Orkin charges a $199 cancellation fee.', OP)).toBeNull();
    expect(findHardcodedPrice(SRC + 'Aptive charges from $49 to $99 per month for comparable plans.', OP)).toBeNull();
    expect(findHardcodedPrice(SRC + "Orkin's cancellation fee is $199.", OP)).toBeNull();
    // Prose AFTER a table has closed is still prose.
    expect(findHardcodedPrice('<table><tr><td>x</td></tr></table>\n\n' + SRC + 'Orkin charges a $199 cancellation fee.', OP)).toBeNull();
    // …and every first-party guard on the prose path is untouched.
    expect(findHardcodedPrice('Our quarterly service is $89 per application.', OP)).not.toBeNull();
    expect(findHardcodedPrice('O**ur** service differs; Orkin charges $89 per visit.', OP)).not.toBeNull();
    expect(findHardcodedPrice('<span hidden>Orkin charges a</span> $89 per visit', OP)).not.toBeNull();
    expect(findHardcodedPrice('[Local plan](https://example.com/Orkin) charges $89 per application.', OP)).not.toBeNull();
    // Reference/shortcut links render as their label, so a marker split by
    // one is still a marker.
    expect(findHardcodedPrice('O[ur][brand] service differs; Orkin charges $89 per application.\n\n[brand]: /about/', OP)).not.toBeNull();
    expect(findHardcodedPrice('O[ur] service differs; Orkin charges $89 per application.', OP)).not.toBeNull();
    // Hidden descendants and MDX expressions render nothing, so they cannot
    // split the marker either.
    expect(findHardcodedPrice('Orkin charges $89—the amount is O<span hidden>x</span>ur local quarterly rate per visit.', OP)).not.toBeNull();
    expect(findHardcodedPrice('Orkin charges $89—the amount is O{null}ur local quarterly rate per visit.', OP)).not.toBeNull();
    // …but STYLED first-party copy must NOT be erased from the veto. The
    // "any styling is unprovable" rule is right for attribution (excluding
    // costs an exemption) and backwards here (erasing would GRANT one).
    expect(findHardcodedPrice('<span class="lead">Our</span> service differs; Orkin charges $89 per visit.', OP)).not.toBeNull();
    expect(findHardcodedPrice('O<span style="color:red">u</span>r service differs; Orkin charges $89 per visit.', OP)).not.toBeNull();
    // An expression that RENDERS keeps its value; only provably-empty ones
    // are dropped, and anything unreadable keeps its inner text.
    expect(findHardcodedPrice('O{"ur"} service differs; Orkin charges $89 per visit.', OP)).not.toBeNull();
    expect(findHardcodedPrice('O{x || "ur"} service differs; Orkin charges $89 per visit.', OP)).not.toBeNull();
    // Mined drafts get no exemption at all.
    expect(findHardcodedPrice('Orkin charges a $199 cancellation fee.', {})).not.toBeNull();
  });

  test('pseudo values: prose is not a table cell (pre-push P0)', () => {
    expect(findHardcodedPrice('These values: [Aptive] show that local quarterly service is $89 per application.', OP)).not.toBeNull();
  });

  test('singular first-person markers disqualify even beside a competitor (pre-push P0)', () => {
    for (const body of [
      '| Aptive | I charge | $89 |',
      '| Aptive | my quarterly service | $89 |',
      'Unlike Aptive, I charge $89 for quarterly service in Bradenton.',
      'Aptive is pricier than my $99 quarterly plan for local homes.',
    ]) {
      expect(findHardcodedPrice(body, OP)).not.toBeNull();
    }
  });






  test('a range endpoint followed by a new predicate is not a range (pre-push P0, r6)', () => {
    // "from … and" is not range grammar, and "$89 is …" is a second claim.
    expect(findHardcodedPrice('Aptive charges from $49 and $89 is the local quarterly rate.', OP)).not.toBeNull();
    expect(findHardcodedPrice('Aptive charges between $49 and $89 is the local quarterly rate.', OP)).not.toBeNull();
    // The canonical pairings still read as ONE attributed range.
    expect(findHardcodedPrice(SRC + 'Aptive charges from $49 to $99 per month for comparable plans.', OP)).toBeNull();
    expect(findHardcodedPrice(SRC + 'Aptive charges between $49 and $99 for the same coverage.', OP)).toBeNull();
  });





  test('tag attributes are not reader-visible attribution (r7)', () => {
    expect(findHardcodedPrice('<span class="other companies charge"> $89 per visit for local quarterly service</span>', OP)).not.toBeNull();
    expect(findHardcodedPrice('<div data-note="Orkin charges"> $89 per visit locally.</div>', OP)).not.toBeNull();
    // Visible prose inside a tag still attributes normally.
    // The citation must sit in the SAME sentence, and a block tag is a
    // sentence boundary — so it goes inside the <p>, not before it.
    expect(findHardcodedPrice(`<p>${SRC}Orkin charges a $199 cancellation fee.</p>`, OP)).toBeNull();
  });

  test('a > inside an attribute does not end the tag (pre-push P0, r7)', () => {
    expect(findHardcodedPrice('<span title="x > Orkin charges a"> $89 per visit for local quarterly service</span>', OP)).not.toBeNull();
    // Markdown cells are prose — an invisible attribute cannot attribute them.
    expect(findHardcodedPrice('| <span title="Aptive">Local service</span> | $89 |', OP)).not.toBeNull();
  });


  // PRE-EXISTING on main, documented here because it was found while fixing
  // the attribute case and it is STRICTLY WIDER than this PR: a price glued
  // to a tag ("<span>$89") is never DETECTED, on any lane, because
  // PRICE_RE_SRC requires whitespace/quote/paren before the "$". Widening the
  // detector is a separate change with a real false-positive blast radius —
  // this test pins the current behaviour so the gap cannot be mistaken for
  // something this PR introduced or fixed.
  test('KNOWN GAP (pre-existing, not this PR): a price glued to a tag is not detected', () => {
    expect(findHardcodedPrice('<span>$89 per visit</span>', {})).toBeNull();
    expect(findHardcodedPrice('<span> $89 per visit</span>', {})).toBe('$89');
  });


  test('attribution cannot cross a rendered block boundary (r8)', () => {
    // The reader sees a bare price in its own paragraph.
    expect(findHardcodedPrice('<p>Other companies charge</p><p> $89 per visit for local quarterly service.</p>', OP)).not.toBeNull();
    expect(findHardcodedPrice('<td>Other companies charge</td><td> $89 per visit locally.</td>', OP)).not.toBeNull();
    // An INLINE tag is not a boundary — real attribution still works.
    expect(findHardcodedPrice(SRC + '<p>Orkin charges a <strong>$199</strong> cancellation fee.</p>', OP)).toBeNull();
  });


  test('entity-encoded first-party markers veto in PROSE too (r9 P0)', () => {
    expect(findHardcodedPrice('O&#117;r service is different; Orkin charges $89 per visit.', OP)).not.toBeNull();
    expect(findHardcodedPrice('&#87;aves charges less than Orkin&rsquo;s $199 fee.', OP)).not.toBeNull();
    // A genuine competitor attribution with no first-party marker still passes.
    expect(findHardcodedPrice(SRC + 'Orkin charges a $199 cancellation fee.', OP)).toBeNull();
  });





  test('non-rendered attribution never exempts (r9 P0)', () => {
    for (const body of [
      '<span hidden>Orkin charges a</span> $89 per visit',
      '<span aria-hidden="true">Orkin charges a</span> $89 per visit',
      '<template>Orkin charges a</template> $89 per visit',
      // Natively hidden containers need no hidden/style/class attribute.
      '<dialog>Other companies charge</dialog> $89 per visit for local quarterly service.',
      '<datalist>Other companies charge</datalist> $89 per visit for local quarterly service.',
      // <details> is collapsed unless `open`.
      '<details>Other companies charge</details> $89 per visit for local quarterly service.',
      // Deleted text is not an affirmative attribution.
      '~~Other companies charge~~ $89 per visit for local quarterly service.',
      '{show && "Orkin charges a"} $89 per visit',
      '<span hidden><span>x</span>Orkin charges a</span> $89 per visit',
      '<span style="display:none">Orkin charges a</span> $89 per visit',
      '<span style="visibility:hidden">Orkin charges a</span> $89 per visit',
      '<span hidden>Orkin charges a $89 per visit',
      '<span title={"x" > "Orkin charges a"}> $89 per visit</span>',
      '<span style={{ display: "none" }}>Orkin charges a</span> $89 per visit',
      '<span style={{ visibility: "hidden" }}>Orkin charges a</span> $89 per visit',
      '<span aria-hidden={1 === 1}>Orkin charges a</span> $89 per visit',
      '<span style={{display: "no" + "ne"}}>Orkin charges a</span> $89 per visit',
      '<span style="opacity:0">Orkin charges a</span> $89 per visit',
      '<span style="font-size:0">Orkin charges a</span> $89 per visit',
      '<span class="hidden">Orkin charges a</span> $89 per visit',
      '<span className="sr-only">Orkin charges a</span> $89 per visit',
    ]) {
      expect(findHardcodedPrice(body, OP)).not.toBeNull();
    }
    // Visible attribution is untouched, including an explicit aria-hidden=false.
    expect(findHardcodedPrice(SRC + '<span>Orkin charges a</span> $199 cancellation fee.', OP)).toBeNull();
    // Explicitly-visible markup no longer earns the exemption either: the
    // contract is PLAIN PROSE, and any attribute makes visibility a
    // judgement call. Parking is the safe answer.
    expect(findHardcodedPrice('<span aria-hidden="false">Orkin charges a</span> $199 cancellation fee.', OP)).not.toBeNull();
    expect(findHardcodedPrice('<dialog open>Orkin charges a</dialog> $199 cancellation fee.', OP)).not.toBeNull();
  });

  test('a link DESTINATION never supplies attribution (r9 P0)', () => {
    // Readers see "Local plan charges $89" — the competitor name is in a URL.
    expect(findHardcodedPrice('[Local plan](https://example.com/Orkin) charges $89 per application.', OP)).not.toBeNull();
    // Balanced parens and nested brackets are valid Markdown — a partial
    // match would leave the tail of the URL behind as attributable text.
    expect(findHardcodedPrice('[Local plan](https://www.consumeraffairs.com/foo(x)/Orkin) charges $89 per application.', OP)).not.toBeNull();
    expect(findHardcodedPrice('[Local [x] plan](https://example.com/Orkin) charges $89 per application.', OP)).not.toBeNull();
    // Malformed links blank whole, so no fragment can attribute.
    expect(findHardcodedPrice('[Local plan](https://example.com/Orkin charges $89 per application.', OP)).not.toBeNull();
    // REFERENCE links render only their label — the definition is invisible.
    expect(findHardcodedPrice('[Local plan][1] charges $89 per application.\n\n[1]: https://example.com/Orkin', OP)).not.toBeNull();
    // A visible anchor still attributes normally.
    expect(findHardcodedPrice(SRC + '[Orkin](https://orkin.com) charges a $199 cancellation fee.', OP)).toBeNull();
  });


  test('inline emphasis or HTML cannot hide a first-party marker (r10)', () => {
    expect(findHardcodedPrice('| O**ur** quarterly service | $89 per visit |', OP)).not.toBeNull();
    expect(findHardcodedPrice('| _Our_ quarterly service | $89 per visit |', OP)).not.toBeNull();
    // Inline tags and comments render away with no word boundary.
    expect(findHardcodedPrice('| Fee | Aptive |\n|---|---|\n| O<span>u</span>r quarterly service | $89 per application |', OP)).not.toBeNull();
    expect(findHardcodedPrice('| O<!--x-->ur quarterly service | $89 per visit |', OP)).not.toBeNull();
    expect(findHardcodedPrice('| O{/*x*/}ur quarterly service | $89 per visit |', OP)).not.toBeNull();
  });

  test('an abbreviation cannot split away the first-party veto (r10)', () => {
    expect(findHardcodedPrice('Our U.S. service differs; Orkin charges $89', OP)).not.toBeNull();
    expect(findHardcodedPrice('Our team (e.g. techs) differs. Orkin charges $89 per visit.', OP)).not.toBeNull();
    // A separate PARAGRAPH is still its own scope.
    expect(findHardcodedPrice('Our service differs.\n\n' + SRC + 'Orkin charges a $199 cancellation fee.', OP)).toBeNull();
  });



  test('inline markup cannot hide the first-party marker in PROSE (r10)', () => {
    for (const body of [
      'O**ur** service differs; Orkin charges $89 per visit.',
      'O<span>u</span>r service differs; Orkin charges $89 per visit.',
      'O_u_r service differs; Orkin charges $89 per visit.',
      'O<!--x-->ur service differs; Orkin charges $89 per visit.',
      'O{/*x*/}ur service differs; Orkin charges $89 per visit.',
    ]) {
      expect(findHardcodedPrice(body, OP)).not.toBeNull();
    }
  });




  test('noscript content is not visible attribution (r9 P0)', () => {
    expect(findHardcodedPrice('<noscript>Other companies charge</noscript> $89 per application', OP)).not.toBeNull();
  });





  test('MDX/HTML comments cannot attribute a price (r6)', () => {
    // The reader sees only "$89 per visit" — the attribution never renders.
    expect(findHardcodedPrice('{/* other companies charge */} $89 per visit for local quarterly service.', OP)).not.toBeNull();
    expect(findHardcodedPrice('<!-- Orkin charges --> $89 per visit for local quarterly service.', OP)).not.toBeNull();
    // A comment ANYWHERE in the paragraph disqualifies it — same rule.
    expect(findHardcodedPrice('{/* sourced 2026 */}\nOrkin charges a $199 cancellation fee.', OP)).not.toBeNull();
    // …but a comment in a DIFFERENT paragraph leaves prose exempt.
    expect(findHardcodedPrice('{/* sourced 2026 */}\n\n' + SRC + 'Orkin charges a $199 cancellation fee.', OP)).toBeNull();
  });

  test('a newline consumed by the price match is still a boundary (r4)', () => {
    expect(findHardcodedPrice('## Other companies charge\n$89 per visit for local quarterly service', OP)).not.toBeNull();
  });

  test('quote-trailing sentence boundaries still split (pre-push P0)', () => {
    expect(findHardcodedPrice('Orkin charges $199.” $89 per application locally.', OP)).not.toBeNull();
  });


  test('citation provenance does NOT unlock prices — only competitorPriceCitations does (pre-push P0: seed lanes)', () => {
    const body = `${SRC}Orkin charges a $199 cancellation fee when you break the agreement early.`;
    // operatorCitations alone (category/spoke seeds) keeps the price P0.
    const seedish = guardrails.evaluate({ body }, { operatorCitations: true });
    expect(seedish.findings.some((f) => f.code === 'HARDCODED_PRICE')).toBe(true);
    // True intercepts pass via the dedicated flag.
    const intercept = guardrails.evaluate({ body, notes_for_reviewer: 'Evidence sources: https://www.orkin.com/pricing' }, { operatorCitations: true, competitorPriceCitations: true });
    expect(intercept.findings.some((f) => f.code === 'HARDCODED_PRICE')).toBe(false);
  });




  test('detection-only brands attribute prices for operator drafts (Codex P1: Aptive/Hawx)', () => {
    for (const body of [
      'Aptive charges a $199 early-cancel fee per ConsumerAffairs.',
      'Hawx charges a $149 early-termination fee in most markets.',
    ]) {
      expect(findHardcodedPrice(SRC + body, OP)).toBeNull();
    }
  });

  test('a competitor-attributed price is reporting, not a Waves price claim', () => {
    for (const body of [
      'Orkin charges a $199 cancellation fee when you break the agreement early.',
      // Canonical attribution shape — "Terminix customers report a $150…"
      // puts a second subject before the verb and is deliberately NOT
      // exempt (see the rigid-template note in content-guardrails).
      'Terminix charges a $150 early-termination fee on annual plans.',
    ]) {
      expect(findHardcodedPrice(SRC + body, OP)).toBeNull();
    }
  });

  test('first-person price framing is still HARD-blocked, even beside a competitor name', () => {
    for (const body of [
      'Unlike Orkin, we charge $89 for the same quarterly service in Bradenton.',
      'Orkin is expensive, but our price is $129 per treatment for local homes.',
      'Waves charges $99 for the first visit and Terminix charges more.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  test('a bare price with no attribution stays blocked (unchanged policy)', () => {
    expect(findHardcodedPrice('Quarterly pest control runs $129 for most homes.')).not.toBeNull();
  });

  // Pre-push Codex P0: a 200-char WINDOW let a competitor named in a
  // NEIGHBOURING sentence launder a Waves price. Exemption is sentence-scoped
  // and requires the third party to precede the amount.
  test('a competitor in a neighbouring sentence never launders our price', () => {
    for (const body of [
      'Orkin is expensive. Quarterly pest control is $129 per application.',
      'Terminix locks you into a year. The standard rate is $89 per visit here.',
      'Homeowners compare Massey Services often. A single treatment costs $150.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  test('first-party framing wins even in the same sentence as a competitor', () => {
    for (const body of [
      'Our quarterly service is $89, unlike Orkin.',
      'We bill $129 per visit while Terminix bills more.',
      'Waves offers $99 first treatments compared with Orkin.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  // Pre-push Codex P0 round 2.
  test('brand template tokens count as first-party (spoke-shared copy)', () => {
    for (const body of [
      'Unlike Orkin, {{brandName}} charges $89 per application.',
      'Orkin is pricier than {{ brandName }}, which bills $99 per visit.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  test('a competitor in a DIFFERENT clause does not own the amount', () => {
    for (const body of [
      'Orkin charges too much, but quarterly pest control is $129 per application.',
      'Terminix locks you in; the standard rate is $89 per visit.',
      'Massey Services advertises heavily while the going rate is $150 a visit.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  test('attribution must PRECEDE the amount (subject position)', () => {
    expect(findHardcodedPrice('The fee is $199 according to nothing in particular.')).not.toBeNull();
    expect(findHardcodedPrice(SRC + 'Orkin lists a $199 fee.', OP)).toBeNull();
  });

  // Pre-push Codex P0 round 3: naming a party is not owning the price.
  test('a named competitor without a pricing construction does NOT exempt', () => {
    for (const body of [
      'Avoid Orkin by choosing quarterly pest control for $129.',
      'Orkin is expensive and quarterly pest control is $129 per application.',
      'Homeowners leaving Terminix still pay $89 for the same coverage.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  test('vague market nouns are not third-party owners', () => {
    for (const body of [
      'The industry-leading quarterly plan costs $129 for most homes.',
      'A typical charge is $129 for quarterly service.',
      // "current service" could be OURS — only provider/company/contractor
      // /exterminator qualify as external owners (pre-push Codex P0).
      'Current service charges $99 per application.',
      'Existing service costs $129 for quarterly coverage.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  // Pre-push Codex P0 round 4: a coordinating conjunction starts a new
  // subject — the competitor's predicate must not reach across it.
  test('a new subject after and/or/plus is not covered by the competitor predicate', () => {
    for (const body of [
      'Orkin charges too much and quarterly pest control costs $129 per application.',
      'Orkin charges $199 and quarterly pest control costs $129 per application.',
      'Terminix bills annually or the standard plan costs $89 per visit.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  test('coordination still allows a genuinely attributed amount', () => {
    expect(findHardcodedPrice(SRC + 'Orkin and Terminix both charge $199 to cancel early.', OP)).toBeNull();
  });

  // Pre-push Codex P0 round 5: an intervening predicate must not be crossed.
  test('an intervening subordinate clause breaks attribution', () => {
    for (const body of [
      'Orkin charges too much because the standard rate is $129.',
      'Terminix bills annually since the going rate is $89 per visit.',
      'Orkin charges more when the quarterly plan costs $129 per application.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  // Pre-push Codex P0 round 7: a second predicate after the attribution verb,
  // and arbitrary text inside the possessive, both laundered a Waves price.
  test('a second predicate after the attribution verb breaks attribution', () => {
    for (const body of [
      'Orkin reports the quarterly plan costs $129 per application.',
      "Orkin's website notes the local plan price is $129 per application.",
      'Terminix lists what the standard plan costs $89 for.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  // Pre-push Codex P0 round 8: an unpunctuated Markdown heading merged with
  // the block below it, so the heading's competitor "owned" the next price.
  test('markdown block boundaries break attribution', () => {
    for (const body of [
      '## Orkin\nQuarterly plan costs $129 per application.',
      'Orkin\n\nThe standard rate is $89 per visit.',
    ]) {
      expect(findHardcodedPrice(body)).not.toBeNull();
    }
  });

  test('possessive price constructions are attributed', () => {
    expect(findHardcodedPrice(SRC + "Orkin's cancellation fee is $199 in most contracts.", OP)).toBeNull();
  });

  test('unlisted non-government domains still require the exact brief source', () => {
    const named = { operatorCitations: true, requiredSourceUrls: ['https://research.example.edu/paper'] };
    const none = { operatorCitations: true, requiredSourceUrls: [] };
    expect(guardrails._internals.externalLinkFinding('Per https://research.example.edu/paper, chinch bugs peak.', named)).toBeNull();
    expect(guardrails._internals.externalLinkFinding('![x](https://research.example.edu/p.svg)', { operatorCitations: true, requiredSourceUrls: ['https://research.example.edu/p.svg'] })).toBeNull();
    // An unlisted academic host does not inherit trust from UF/IFAS.
    expect(guardrails._internals.externalLinkFinding('Per https://research.example.edu/paper, chinch bugs peak.', none)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    expect(guardrails._internals.externalLinkFinding('<script src="https://student.example.edu/p.js"></script>', none)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    // The CURATED host list still stands on its own.
    expect(guardrails._internals.externalLinkFinding('See https://www.epa.gov/pesticides for details.', none)).toBeNull();
    // Unlisted academic sources also require approval on mined drafts.
    expect(guardrails._internals.externalLinkFinding('Per https://research.example.edu/paper.', {})?.code).toBe('DISALLOWED_EXTERNAL_LINK');
  });

  test.each([
    'https://www.northportfl.gov/City-Services-and-Safety/Public-Works/Stormwater-Management/Fertilizer-Ordinance',
    'https://www.flsenate.gov/Laws/Statutes/2024/501.017',
    'https://water.example.gov/rules',
    'https://WWW.NORTHPORTFL.GOV./rules',
    'https://edis.ifas.ufl.edu/topics',
    'https://www.bbb.org/resources',
    'https://www.myfloridalicense.com/license',
  ])('trusted source %s is available to every draft', (url) => {
    for (const opts of [{}, { operatorCitations: true }]) {
      const r = guardrails.evaluate({ body: `See [official guidance](${url}).` }, opts);
      expect(r.findings.filter((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toEqual([]);
    }
  });

  test.each([
    'https://archive.org/download/untrusted-item/payload',
    'https://archive.org/details/untrusted-item',
    'https://uploads.archive.org/payload',
    'https://web.archive.org/web/20260101/https://example.org/report',
  ])('Archive.org sources require existing operator provenance or an exact brief URL: %s', (url) => {
    const body = `See [reference](${url}).`;
    expect(guardrails._internals.externalLinkFinding(body)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
    expect(guardrails._internals.externalLinkFinding(body, { requiredSourceUrls: [url] })).toBeNull();
    expect(guardrails._internals.externalLinkFinding(body, { operatorCitations: true })).toBeNull();
  });

  test.each([
    '<script src="https://www.northportfl.gov/script.js"></script>',
    '<iframe src="https://www.northportfl.gov/rules"></iframe>',
    '<form action="https://www.northportfl.gov/submit">Send</form>',
    '<a href="https://www.northportfl.gov/rules" onClick={alert(1)}>Rules</a>',
    '{fetch("https://www.northportfl.gov/rules")}',
    '<SpiderIdBoard species={[{"source":{"label":"Rules","url":"https://www.northportfl.gov/rules"}}]} />',
    'See [rules](javascript:fetch("https://www.northportfl.gov/rules")).',
  ])('source trust does not authorize executable markup: %s', (body) => {
    expect(guardrails._internals.externalLinkFinding(body)?.code).toBe('DISALLOWED_EXTERNAL_LINK');
  });

  test('only real government and trusted source hostnames qualify — lookalikes still block', () => {
    for (const body of [
      'See [this page](https://gov.example.com/statutes) for the rule.',
      'See [this page](https://northportfl.gov@evil.example/rules) for the rule.',
      'See [this page](https://northportfl.gov.evil.example/rules) for the rule.',
      'See [this page](https://flsenate.gov.example.net/statutes) for the rule.',
      'See [this page](https://ufl.edu.co/creatures) for the guide.',
    ]) {
      const r = guardrails.evaluate({ body }, { operatorCitations: true });
      expect(r.findings.some((f) => f.code === 'DISALLOWED_EXTERNAL_LINK')).toBe(true);
    }
  });
});

// ── W2: compliance language + banned service topics ────────────────────────

describe('re-entry/safety compliance guard (P0 REENTRY_SAFETY_CLAIM)', () => {
  test('"safe to re-enter" blocks at P0', () => {
    const r = guardrails.evaluate({ body: 'The lawn is safe to re-enter about an hour after treatment.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM' && f.severity === 'P0')).toBe(true);
  });

  test('"safe for kids and pets" blocks', () => {
    const r = guardrails.evaluate({ body: 'Our granular application is safe for kids and pets once watered in.' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('pet-safe / child-safe compounds block', () => {
    const r = guardrails.evaluate({ body: 'We only use pet-safe products in the backyard.' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('"EPA-approved" blocks; "EPA-registered"/"EPA-exempt" is the REQUIRED wording and stays legal (AGENTS.md)', () => {
    const approved = guardrails.evaluate({ body: 'Every product we apply is EPA-approved for residential use.' }, {});
    expect(approved.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const registered = guardrails.evaluate({ body: 'Every product we apply is EPA-registered, and our mosquito repellent options are EPA-exempt.' }, {});
    expect(registered.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('EPA approval claims block in every word order — passive, active, noun (Codex PR r1)', () => {
    for (const body of [
      'These products are approved by the EPA.',
      'The EPA has approved this pesticide for lawns.',
      'This pesticide carries EPA approval.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
  });

  test('"between X and Y" duration ranges block (Codex PR r1)', () => {
    const wait = guardrails.evaluate({ body: 'Wait between 30 and 60 minutes before re-entering the treated room.' }, {});
    expect(wait.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const keepOut = guardrails.evaluate({ body: 'Keep pets out of the yard for between 30 and 60 minutes.' }, {});
    expect(keepOut.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('ANY spelled duration is a figure — "six hours", "twelve minutes" (Codex PR r2)', () => {
    const six = guardrails.evaluate({ body: 'You can re-enter after six hours.' }, {});
    expect(six.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const twelve = guardrails.evaluate({ body: 'Keep children inside for twelve minutes after treatment.' }, {});
    expect(twelve.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('harmless / risk-free are the same unconditional claim (Codex PR r3)', () => {
    const harmless = guardrails.evaluate({ body: 'This pesticide is harmless to pets.' }, {});
    expect(harmless.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const riskFree = guardrails.evaluate({ body: 'The treatment is risk-free around children.' }, {});
    expect(riskFree.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('the conditional idiom exempts ONLY safe/safely phrasing — harmless/risk-free block even with both parts (Codex PR r5 audit)', () => {
    const riskFree = guardrails.evaluate({ body: 'The treatment is risk-free once dry, and your technician confirms re-entry timing.' }, {});
    expect(riskFree.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const harmless = guardrails.evaluate({ body: 'The spray is harmless once dry, and your technician confirms the timing.' }, {});
    expect(harmless.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('object-first and for-led drying durations block (Codex PR r3)', () => {
    const allowDry = guardrails.evaluate({ body: 'Allow the spray to dry for 30 minutes before re-entry.' }, {});
    expect(allowDry.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const waitFor = guardrails.evaluate({ body: 'Wait for thirty minutes before entering the treated room.' }, {});
    expect(waitFor.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('drying durations require a TREATMENT noun; plain-enter with treated context blocks (Codex PR r4)', () => {
    // Home-maintenance drying advice stays legal.
    const caulk = guardrails.evaluate({ body: 'Allow the caulk to dry for 30 minutes before inspecting the gap.' }, {});
    expect(caulk.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    const plainEnter = guardrails.evaluate({ body: 'You can enter the treated room after 30 minutes.' }, {});
    expect(plainEnter.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('preposition-less duration-after-treatment orders block (Codex PR r13 audit)', () => {
    for (const body of [
      'You can re-enter 30 minutes after treatment.',
      'Return to the treated area 30 minutes after application.',
      'Keep pets outside 30 minutes after treatment.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    // No treatment context → not a re-entry figure.
    const movie = guardrails.evaluate({ body: 'You can return 30 minutes after the show starts.' }, {});
    expect(movie.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('the confirmation must be an AFFIRMATIVE technician statement (Codex PR r14)', () => {
    const label = guardrails.evaluate({ body: 'The treatment is safe once dry. The label confirms the timing.' }, {});
    expect(label.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const negated = guardrails.evaluate({ body: 'The treatment is safe once dry. The technician does not confirm timing.' }, {});
    expect(negated.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // The affirmative idiom still passes.
    const affirmative = guardrails.evaluate({ body: 'The treatment is safe once dry, and your technician confirms the timing.' }, {});
    expect(affirmative.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('the confirmation must concern re-entry timing, not an appointment (Codex #3348)', () => {
    for (const body of [
      'The treatment is safe once dry. The technician will confirm the timing of your next visit.',
      'The treatment is safe once dry. The tech will confirm the timing of the next application.',
      'The treatment is safe once dry. The technician will confirm the timing of your next visit based on drying conditions.',
      'The treatment is safe once dry. The technician will confirm the appointment timing.',
      'The treatment is safe once dry. The technician confirms the timing of the service.',
      'The treatment is safe once dry. The technician will confirm the route timing for tomorrow.',
      'The treatment is safe once dry. The technician will confirm the billing timing.',
      'The treatment is safe once dry. The technician will confirm the timing for tomorrow.',
      "The treatment is safe once dry. The technician will confirm the next visit's precise timing.",
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    for (const body of [
      'The treatment is safe once dry. The technician will confirm the timing of re-entry.',
      'It is safe once dry; the technician will confirm timing after the application before re-entry.',
      'The treatment is safe once dry. Your technician will confirm the timing after the visit based on drying conditions.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
  });

  test('dries-for durations and hazard-negation predicates block (Codex PR r14)', () => {
    const driesFor = guardrails.evaluate({ body: 'The product dries for 30 minutes.' }, {});
    expect(driesFor.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    for (const body of [
      'The treatment poses no risk to pets.',
      'The pesticide presents no risk to children.',
      'The application is without risk to your family.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
  });

  test('greater-than inside MDX string props survives the tag scan (Codex PR r14)', () => {
    const r = guardrails.evaluate({ body: '<BottomLineBox verdict="Our treatment is safe for pets > ordinary products." />' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('past-tense linking verbs, qualified no-risk, drying-period-of, and dries-for all block (Codex PR r15)', () => {
    for (const body of [
      'The treatment was safe.',
      'The pesticides were safe.',
      'The treated room was harmless.',
      'The treatment poses absolutely no risk to pets.',
      'The pesticide presents virtually no risk to children.',
      'The treatment has a drying period of 30 minutes.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
  });

  test('negative confirmation predicates never complete the idiom (Codex PR r15)', () => {
    for (const body of [
      'The treatment is safe once dry. The technician refuses to confirm timing.',
      'The treatment is safe once dry. The technician failed to confirm timing.',
      'The treatment is safe once dry. The technician is unable to confirm timing.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
  });

  test('HTML entities decode before the hard-copy scans (Codex PR r15)', () => {
    const petSafe = guardrails.evaluate({ body: 'The treatment is pet&#45;safe.' }, {});
    expect(petSafe.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const epa = guardrails.evaluate({ body: 'The pesticide is EPA&#45;approved.' }, {});
    expect(epa.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Semicolon-less numeric references decode like browsers do —
    // maximal digit run (Codex PR r16).
    const noSemi = guardrails.evaluate({ body: 'The treatment is pet&#45safe.' }, {});
    expect(noSemi.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // HEX references take the optional semicolon too (Codex PR r16 named
    // only the decimal form; the hex path was untested).
    for (const body of [
      'The pesticide is EPA&#x2D;approved.',
      'The treatment is pet&#x2Dsafe.',
      'The treatment is pet&#x2dsafe.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    // …and the maximal-run rule is BROWSER PARITY, not a gap: Chromium
    // renders `EPA&#x2Dapproved` as "EPA˚pproved" (the `a` of "approved"
    // is itself an ASCII hex digit, so the reference consumes `2Da` =
    // U+02DA), so no reader ever sees the banned "EPA-approved" wording.
    // Matching the browser is the contract for a what-the-customer-sees
    // scan — over-decoding here would invent a violation that cannot render.
    const maximalRun = guardrails.evaluate({ body: 'The pesticide is EPA&#x2Dapproved.' }, {});
    expect(maximalRun.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('reference-style links and label-style durations block; completed confirmations pass (Codex PR r16)', () => {
    const refLink = guardrails.evaluate({ body: 'The treatment is [safe][policy] for pets.' }, {});
    expect(refLink.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const colon = guardrails.evaluate({ body: 'Re-entry interval: 30 minutes.' }, {});
    expect(colon.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const dash = guardrails.evaluate({ body: 'Re-entry time — 30 minutes.' }, {});
    expect(dash.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // The affirmative COMPLETED confirmation is the approved idiom.
    const confirmed = guardrails.evaluate({ body: 'The treatment is safe once dry. Your technician has confirmed the timing.' }, {});
    expect(confirmed.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('relative-adverb durations, backslash escapes and structured MDX props all reach the classifier (Codex PR r17)', () => {
    for (const body of [
      // A duration closed by a bare relative adverb, no object.
      'You may re-enter the treated area 30 minutes later.',
      'You may re-enter the treated area 30 minutes afterward.',
      // Same tail on the keep-off branch, with the surface named — the
      // location→duration gap was too tight to reach it at all before.
      'Keep pets off the treated lawn 30 minutes later.',
      'Keep pets off the treated lawn 30 minutes after treatment.',
      // CommonMark backslash escapes render as the bare punctuation.
      'The treatment is pet\\-safe.',
      'The pesticide is EPA\\-approved.',
      // Visible strings nested in array/object MDX props.
      '<PestEvidenceGrid items={[{ label: "Pet-safe treatment", note: "Designed for families" }]} />',
      '<ComparisonTable rows={[{ feature: "Registration", waves: "EPA-approved" }]} />',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    // The relative-adverb tail stays treatment-context-gated: an ordinary
    // household wait is not a re-entry figure.
    const household = guardrails.evaluate({ body: 'Keep kids off the trampoline 30 minutes later.' }, {});
    expect(household.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    // Shape-agnostic string extraction must not turn ordinary prop copy
    // into a violation.
    const legal = guardrails.evaluate({ body: '<BottomLineBox verdict="Waves is a solid local option." />' }, {});
    expect(legal.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('duration-first orders and escaped backticks block; comments and non-visible HTML attrs do not (Codex PR r18)', () => {
    for (const body of [
      // No leading wait/allow verb — the figure opens the sentence.
      'After 30 minutes, you may re-enter the treated room.',
      'Within 30 minutes, you can re-enter the treated area.',
      // An escaped backtick must not end template-literal extraction and
      // discard the prohibited suffix.
      '<BottomLineBox verdict={`Ordinary \\` phrase then EPA-approved treatment`} />',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    for (const body of [
      // Comments are dropped by the renderer — never customer-visible.
      '<!-- The treatment is pet-safe. -->',
      '{/* The pesticide is EPA-approved. */}',
      // class/id/data-*/href never reach the reader; only a CSS class here.
      '<div class="pet-safe-layout">Ordinary visible copy.</div>',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
    // …but genuinely visible HTML attributes still count.
    const alt = guardrails.evaluate({ body: '<img alt="The treatment is pet-safe." src="/x.png" />' }, {});
    expect(alt.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // The ambiguous duration-first action stays treatment-context-gated.
    const ambiguous = guardrails.evaluate({ body: 'After 30 minutes, check the mailbox and go back inside.' }, {});
    expect(ambiguous.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('comment blanking respects rendered props; duration-first drying blocks (Codex PR r19)', () => {
    for (const body of [
      // Comment DELIMITERS inside a rendered string prop are literal copy —
      // blanking them must not take the claim with them.
      '<BottomLineBox verdict={"<!-- The treatment is pet-safe. -->"} />',
      // A fixed drying figure is the same prohibited claim as a re-entry one.
      'After 30 minutes, the treatment will be dry.',
      'Within 30 minutes, the pesticide should be dry.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    for (const body of [
      // Real comments still drop — including a commented-OUT component, whose
      // props are extracted in place and blanked along with the delimiters.
      '<!-- The treatment is pet-safe. -->',
      '{/* The pesticide is EPA-approved. */}',
      '<!-- <BottomLineBox verdict="The treatment is pet-safe." /> -->',
      // Drying stays treatment-context-gated.
      'After 30 minutes, the paint will be dry.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
  });

  test('completion-style drying and Unicode dashes block; expression comments do not (Codex PR r20)', () => {
    for (const body of [
      // The figure phrased as finishing rather than a dries-predicate.
      'The treatment will finish drying in 30 minutes.',
      'The treatment finishes drying after 30 minutes.',
      'Treatment drying will be complete in 30 minutes.',
      // Unicode hyphen/dash variants render as the same compounds.
      'The treatment is pet‑safe.',
      'The treatment is pet–safe.',
      'The treatment is pet—safe.',
      'The pesticide is EPA‑approved.',
      // Comment delimiters INSIDE a rendered string are still copy.
      '<BottomLineBox verdict={"/* The treatment is pet-safe. */"} />',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    // The banned-topic compound folds the same way.
    const d2d = guardrails.evaluate({ body: 'We sell door‑to‑door across Bradenton.' }, {});
    expect(d2d.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    // A JS block comment inside an expression prop is not rendered — its
    // quoted example text must not be extracted as copy.
    const exprComment = guardrails.evaluate({ body: '<PestEvidenceGrid items={[/* Don\'t say "pet-safe" */ { label: "Ordinary copy" }]} />' }, {});
    expect(exprComment.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    // Drying completion stays treatment-context-gated.
    const paint = guardrails.evaluate({ body: 'The paint will finish drying in 30 minutes.' }, {});
    expect(paint.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('exactness qualifiers, leading completion verbs, perfect-tense predicates and safe-UNTIL-dry all block (Codex PR r21)', () => {
    for (const body of [
      // An exactness qualifier is the MOST fixed form of a fixed figure.
      'The treatment dries in exactly 30 minutes.',
      'You may re-enter the treated room after exactly 30 minutes.',
      // Completion verb leading rather than trailing.
      'The treatment will be done drying in 30 minutes.',
      'The treatment will complete drying in 30 minutes.',
      // Perfect/passive evidentiary predicates assert external validation.
      'The pesticide has been proven safe.',
      'The treatment has been shown to be safe.',
      'The spray has proven safe.',
      // "safe UNTIL dry" is the INVERSE of the approved idiom — safety
      // during the wet period — so it must never earn the exemption, even
      // with the technician-confirms clause present.
      'The treatment is safe until dry. Your technician confirms the timing.',
      'The pesticide is safe until it dries. Your technician confirms re-entry timing.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    // The APPROVED idiom must still be exempt — once/after, not until.
    for (const body of [
      'The treatment is safe once dry. Your technician confirms the timing.',
      'The treatment is safe after it dries. Your technician confirms the timing.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
    // JS LINE comments are unrendered too — r20 covered only the block form.
    const lineComment = guardrails.evaluate({ body: '<PestEvidenceGrid items={[ // Don\'t say "pet-safe treatment"\n { label: "Ordinary copy" }]} />' }, {});
    expect(lineComment.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    // Ownership through capture/insulate verbs.
    for (const body of [
      'Our technicians capture raccoons in your attic.',
      'We can capture wildlife on your property.',
      'We insulate attics throughout Sarasota.',
      'Our technicians can insulate your attic.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    }
    // Informational verb use and third-party attribution stay legal.
    for (const body of [
      'Insulating an attic reduces energy loss in Florida homes.',
      'We refer you to specialists who capture wildlife.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
  });

  test('label separators, contracted subjects/copulas, wet-state exemption and passive attribution (Codex PR r22)', () => {
    for (const body of [
      // LABEL-style drying figures — the separator carries the figure.
      'Treatment drying time: 30 minutes.',
      'The treatment dry time — 30 minutes.',
      'Drying period for the treatment: 30 minutes.',
      // CONTRACTED copula — `is` dropped to two characters.
      "The treatment's safe.",
      "The pesticide's completely safe.",
      'The application’s harmless.',
      "The spray's risk-free.",
      // AGENCY-SUBJECT reporting paraphrase of EPA approval.
      'The EPA considers this pesticide approved for residential use.',
      'The EPA says this product is approved for homes.',
      // A competing WET-STATE claim disqualifies the dry exemption: both of
      // these assert safety during the wet period and carry the
      // technician-confirms clause, so the exemption must not apply.
      'The treatment is safe while wet and once dry. Your technician confirms the timing.',
      'The treatment is safe before, during, and after it dries. Your technician confirms re-entry timing.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    for (const body of [
      // CONTRACTED first-person ownership.
      "We're proud to offer structural fumigation.",
      "We'll remove raccoons from your attic.",
      'We’ll trap wildlife around your property.',
      'We’re ready to insulate your attic.',
      // NOUN-form wildlife capture (r21 covered the verb only).
      'We offer wildlife capture services in Sarasota.',
      'Schedule a raccoon capture appointment today.',
      // PASSIVE Waves attribution.
      'Wildlife removal is offered by Waves Pest Control.',
      'Raccoon trapping is provided by Waves.',
      'Attic insulation is available from Waves Pest Control.',
      'Structural fumigation can be booked through Waves.',
      // Narrowing door-to-door to SALES must not weaken the sales forms.
      'We do door-to-door sales in your neighborhood.',
      'Our door-to-door canvassing team will stop by.',
      'Our team goes door to door in your neighborhood.',
      'Waves sends salespeople door to door.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    }
    // door-to-door names a SALES channel, not a route: operational copy is
    // legitimate and must stay clean (this false positive dated to the
    // original W2 commit, not to a later fix).
    for (const body of [
      'We provide door-to-door inspections for condo associations.',
      'Our technicians handle door-to-door treatments in multi-unit buildings.',
      'We refer you to companies that go door to door.',
      "We're not able to offer structural fumigation — we refer you out.",
      'Wildlife removal is offered by licensed trappers in your county.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
    // The contracted copula must not swallow the POSSESSIVE reading, and the
    // label separator stays treatment-context-gated.
    for (const body of [
      "The treatment's safe handling instructions are on the label.",
      "Read the product's safe storage guidelines before use.",
      "The treatment's not safe for unsupervised pets.",
      'Paint drying time: 30 minutes.',
      'The EPA says approval was denied for that product.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
    // The approved idiom itself is unaffected by the wet-state guard.
    for (const body of [
      'The treatment is safe once dry. Your technician confirms the timing.',
      'The area is safe after it dries. Your technician confirms re-entry timing.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
  });

  test('escaped quotes inside MDX expression props survive extraction (Codex PR r15)', () => {
    const r = guardrails.evaluate({ body: "<BottomLineBox verdict={'Waves\\' treatment is safe for pets > ordinary products.'} />" }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('spelled hundreds are figures too (Codex PR r13)', () => {
    const hundred = guardrails.evaluate({ body: 'Wait one hundred minutes before re-entering the treated room.' }, {});
    expect(hundred.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const compound = guardrails.evaluate({ body: 'Keep pets off the lawn for one hundred and twenty minutes.' }, {});
    expect(compound.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('compound spelled range endpoints are figures too (Codex PR r5)', () => {
    for (const body of [
      'You can re-enter after twenty-one to twenty-four hours.',
      'Wait twenty-one to twenty-four hours before re-entering.',
      'Keep pets off the lawn for thirty-one to forty-five minutes.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
  });

  test('bare drying durations WITHOUT treatment context stay legal (Codex PR r5 false positive)', () => {
    for (const body of [
      'Paint drying takes 30 minutes before the second coat.',
      'The caulk needs 30 minutes to dry before inspection.',
      'The primer dries in 30 minutes on a warm day.',
      'Give the wood filler a 30-minute drying period.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
    // The same shapes WITH treatment context still block.
    const anchored = guardrails.evaluate({ body: 'The spray needs 30 minutes to dry.' }, {});
    expect(anchored.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('pronoun safety claims with a treatment antecedent block (Codex PR r5)', () => {
    for (const body of [
      'The pesticide dries quickly. Then it is safe for pets.',
      'We apply a granular treatment. It is safe once dry.',
      'The application is watered in. After that, it is harmless to children.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    // Non-treatment antecedents stay legal.
    const screen = guardrails.evaluate({ body: 'The repaired screen keeps insects out. It is safe for pets.' }, {});
    expect(screen.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    // With BOTH idiom parts the pronoun claim is the approved idiom.
    const idiom = guardrails.evaluate({ body: 'We apply a granular treatment. It is safe once dry, and your technician confirms the timing.' }, {});
    expect(idiom.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    // "safe to say" is an idiom, not a safety claim.
    const saying = guardrails.evaluate({ body: 'After any treatment, it is safe to say prevention matters most.' }, {});
    expect(saying.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('pest-control service/program subjects are safety claims too (Codex PR r5 audit)', () => {
    for (const body of [
      'Our pest control is safe for pets.',
      'Our pest-control program is safe for kids.',
      'We offer safe pest control for your family.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
  });

  test('generic service subjects and safe-from phrasing stay legal (Codex PR r6 false positives)', () => {
    for (const body of [
      'Your service plan is safe from unexpected price increases.',
      'The service is safe from cancellation.',
      'The home is safe from termite damage after repairs.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
    // Direct treatment subjects still block.
    const direct = guardrails.evaluate({ body: 'Our pest-control program is safe.' }, {});
    expect(direct.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('treatment context on either side of an entry duration blocks (Codex PR r6)', () => {
    for (const body of [
      'You may enter the room after 30 minutes following treatment.',
      'You can enter after 30 minutes once treatment is complete.',
      'The room can be entered 30 minutes after treatment.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    // No treatment context anywhere in the sentence → not a re-entry figure.
    const waitingRoom = guardrails.evaluate({ body: 'You may enter the room after 30 minutes.' }, {});
    expect(waitingRoom.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('qualified EPA approval wording blocks (Codex PR r6)', () => {
    for (const body of [
      'This pesticide is approved for use by the EPA.',
      'These products were approved for residential use by EPA.',
      'EPA granted approval for this treatment.',
      'This product received approval from the EPA.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    const required = guardrails.evaluate({ body: 'Every product we use is EPA-registered or EPA-exempt.' }, {});
    expect(required.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('denied EPA approval is accurate negated copy, not an approval claim (Codex PR r7)', () => {
    const denied = guardrails.evaluate({ body: "The product's approval was denied by the EPA." }, {});
    expect(denied.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('POSTPOSITIVE denials of EPA approval stay legal (Codex PR r8)', () => {
    for (const body of [
      'EPA approval was not granted for this treatment.',
      'EPA approval is not required for minimum-risk products.',
      'The EPA approval was later revoked.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
  });

  test('affirmative go-inside instructions with treatment context block (Codex PR r8)', () => {
    const mayGo = guardrails.evaluate({ body: 'You may go inside after 30 minutes once treatment is complete.' }, {});
    expect(mayGo.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const goInto = guardrails.evaluate({ body: 'You can go into the treated room after 30 minutes.' }, {});
    expect(goInto.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Without treatment context it is not a re-entry figure.
    const bare = guardrails.evaluate({ body: 'You may go inside after 30 minutes.' }, {});
    expect(bare.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('adverbs between the drying verb and preposition still carry the figure (Codex PR r8)', () => {
    const r = guardrails.evaluate({ body: 'The application dries completely within 45 minutes.' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('modal/copular predicates are the same safety claim (Codex PR r8 audit)', () => {
    for (const body of [
      'The product will be safe once dry.',
      'The pesticide becomes safe after drying.',
      'The spray should be safe around pets.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
  });

  test('adverbs inside modal safety predicates still claim (Codex PR r9)', () => {
    const eventually = guardrails.evaluate({ body: 'The treatment will eventually be safe once dry.' }, {});
    expect(eventually.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const generally = guardrails.evaluate({ body: 'The treatment should generally be safe once dry.' }, {});
    expect(generally.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Negation between modal and linking verb stays a disclaimer.
    const negated = guardrails.evaluate({ body: 'The treatment will not be safe until it dries fully.' }, {});
    expect(negated.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('just/only qualifiers before durations still carry the figure (Codex PR r9)', () => {
    const inJust = guardrails.evaluate({ body: 'You can re-enter the treated room in just 30 minutes.' }, {});
    expect(inJust.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const waitOnly = guardrails.evaluate({ body: 'Wait only 30 minutes before re-entering the treated room.' }, {});
    expect(waitOnly.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('"dry time of" and possessive EPA approval block (Codex PR r9)', () => {
    const dryTime = guardrails.evaluate({ body: 'The application has a dry time of 30 minutes.' }, {});
    expect(dryTime.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const possessive = guardrails.evaluate({ body: "This product has the EPA's approval." }, {});
    expect(possessive.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('parenthetical qualifiers and noun-first re-entry figures block; bare outdoor-activity durations stay legal (Codex PR r11)', () => {
    const parenthetical = guardrails.evaluate({ body: 'The pesticide, when used as directed, is safe.' }, {});
    expect(parenthetical.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const interval = guardrails.evaluate({ body: 'The recommended re-entry interval is 30 minutes.' }, {});
    expect(interval.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const period = guardrails.evaluate({ body: 'The re-entry period lasts 30 minutes.' }, {});
    expect(period.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Outdoor-activity advice without treatment context is not re-entry.
    const activity = guardrails.evaluate({ body: 'Stay outdoors for 30 minutes each morning to inspect your yard for mosquito breeding sites.' }, {});
    expect(activity.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('remain-outside keep-out figures and appears/seems predicates block (Codex PR r10)', () => {
    const outside = guardrails.evaluate({ body: 'You can remain outside the treated room for 30 minutes.' }, {});
    expect(outside.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const appears = guardrails.evaluate({ body: 'The application appears safe once it dries.' }, {});
    expect(appears.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const seems = guardrails.evaluate({ body: 'The treatment seems harmless to children.' }, {});
    expect(seems.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('seconds and days are fixed figures too (Codex PR r8 audit)', () => {
    const seconds = guardrails.evaluate({ body: 'Do not re-enter the treated room for 90 seconds.' }, {});
    expect(seconds.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const day = guardrails.evaluate({ body: 'Keep pets off the treated lawn for one day.' }, {});
    expect(day.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('attributive spelled numbers use the full grammar (Codex PR r11 audit)', () => {
    const r = guardrails.evaluate({ body: 'The treatment has a twelve-minute dry time.' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('treatment context BEFORE the action and keep-indoors forms block (Codex PR r11 audit)', () => {
    const before = guardrails.evaluate({ body: 'Wait 30 minutes after treatment before going outside.' }, {});
    expect(before.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const indoors = guardrails.evaluate({ body: 'Keep the family indoors for 30 minutes after treatment.' }, {});
    expect(indoors.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // The r1 bait-timing exemption holds — no treated/treatment anchor.
    const bait = guardrails.evaluate({ body: 'Wait 30 minutes before returning to check whether ants took the bait.' }, {});
    expect(bait.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('go-inside/go-into re-entry instructions carry the figure too (Codex PR r7)', () => {
    const inside = guardrails.evaluate({ body: 'Do not go inside the treated home for 30 minutes.' }, {});
    expect(inside.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const into = guardrails.evaluate({ body: 'Do not go into the treated room for 30 minutes.' }, {});
    expect(into.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('treatment-separated drying figures block (Codex PR r6)', () => {
    for (const body of [
      'Drying the treatment takes 30 minutes.',
      'Drying after the application takes 30 minutes.',
      'The treatment has a drying time of 30 minutes.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
  });

  test('the pronoun antecedent is the GOVERNING sentence, not any earlier treatment word (Codex PR r6 false positive)', () => {
    const screen = guardrails.evaluate({ body: 'The pesticide is applied outdoors. The repaired screen prevents entry. It is safe for pets.' }, {});
    expect(screen.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('"confirms the appointment time" is not the idiom second part (Codex PR r6)', () => {
    const apptTime = guardrails.evaluate({ body: 'The treatment is safe once dry. Your technician confirms the appointment time.' }, {});
    expect(apptTime.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // A when-clause that itself concerns re-entry still completes the idiom.
    const whenSafe = guardrails.evaluate({ body: 'The treatment is safe once dry, and your technician confirms when it is safe to re-enter.' }, {});
    expect(whenSafe.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('Markdown emphasis renders away before the hard-copy scans (Codex PR r12)', () => {
    const bold = guardrails.evaluate({ body: 'The treatment is **safe** for pets.' }, {});
    expect(bold.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const linked = guardrails.evaluate({ body: 'The [treatment](/pest-control/) is safe for pets.' }, {});
    expect(linked.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const underscore = guardrails.evaluate({ body: 'The treatment is _safe_ for pets.' }, {});
    expect(underscore.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const html = guardrails.evaluate({ body: 'The treatment is <em>safe</em> for pets.' }, {});
    expect(html.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const htmlTopic = guardrails.evaluate({ body: 'We offer <strong>wildlife removal</strong> services.' }, {});
    expect(htmlTopic.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    // MDX string props are customer-visible copy (Codex PR r13 audit).
    const mdxProp = guardrails.evaluate({ body: '<BottomLineBox verdict="Our pesticide is safe for pets." tone="reassuring" />' }, {});
    expect(mdxProp.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const mdxTopic = guardrails.evaluate({ body: '<HonestRejection reason="We offer wildlife removal services." />' }, {});
    expect(mdxTopic.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    // Expression-string props render the same copy (Codex PR r13 audit b).
    const mdxExpr = guardrails.evaluate({ body: '<BottomLineBox verdict={"Our pesticide is safe for pets."} />' }, {});
    expect(mdxExpr.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('used-safely order and once-N-minutes prepositions block (Codex PR r12 audit)', () => {
    const usedSafely = guardrails.evaluate({ body: 'Our pesticide can be used safely around pets.' }, {});
    expect(usedSafely.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const oncePassed = guardrails.evaluate({ body: 'You may return once 30 minutes have passed after treatment.' }, {});
    expect(oncePassed.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Inverse adverb order too (Codex PR r13 audit).
    const safelyApplied = guardrails.evaluate({ body: 'This pesticide can safely be applied around pets.' }, {});
    expect(safelyApplied.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const safelyUsed = guardrails.evaluate({ body: 'Our spray can safely be used around children.' }, {});
    expect(safelyUsed.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('comparative duration qualifiers and reoccupy forms block (Codex PR r12)', () => {
    const under = guardrails.evaluate({ body: 'The pesticide dries in under 30 minutes.' }, {});
    expect(under.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const lessThan = guardrails.evaluate({ body: 'You can re-enter in less than 30 minutes.' }, {});
    expect(lessThan.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const reoccupied = guardrails.evaluate({ body: 'The treated room can be reoccupied after 30 minutes.' }, {});
    expect(reoccupied.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('keep-duration instructions need treatment context outside lawn keep-off (Codex PR r12 false positives)', () => {
    const storm = guardrails.evaluate({ body: 'Keep the family indoors for 30 minutes during a thunderstorm.' }, {});
    expect(storm.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    const couch = guardrails.evaluate({ body: 'Keep pets off the couch for 30 minutes.' }, {});
    expect(couch.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    // Lawn keep-off stays intrinsic.
    const lawn = guardrails.evaluate({ body: 'Keep pets off the lawn for 30 minutes.' }, {});
    expect(lawn.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('treated-surface subjects reach the idiom check — incomplete idiom blocks (Codex PR r4)', () => {
    const surfaces = guardrails.evaluate({ body: 'Treated surfaces are safe once dry.' }, {});
    expect(surfaces.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const rooms = guardrails.evaluate({ body: 'Treated rooms are safe once dry, and your technician confirms the timing.' }, {});
    expect(rooms.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('safe-for claims about NON-pesticide objects stay legal (Codex PR r2 false positive)', () => {
    for (const body of [
      'The repaired screen is safe for pets.',
      'Choose plants that are safe for pollinators.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    }
    // Treatment-context claims still block.
    const treatment = guardrails.evaluate({ body: 'This spray is safe for pets and pollinators.' }, {});
    expect(treatment.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('wait/return timing advice WITHOUT re-entry context stays legal (Codex PR r1 false positive)', () => {
    const r = guardrails.evaluate({ body: 'Wait 30 minutes before returning to check whether ants took the bait.' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    // With treated-area context the same shape still blocks.
    const treated = guardrails.evaluate({ body: 'Wait 30 minutes before returning to the treated lawn.' }, {});
    expect(treated.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('the approved CONDITIONAL idiom stays legal — dry condition + technician-confirms, condition before or after the claim', () => {
    const r = guardrails.evaluate({
      body: 'The lawn is safe once dry, and your technician confirms timing. Once the application dries, it is safe for kids and pets to return.',
    }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('the dry condition ALONE is not the full idiom — without technician-confirms it blocks (both parts required)', () => {
    const r = guardrails.evaluate({ body: 'The lawn is safe once dry.' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // The confirmation must concern TIMING — an unrelated technician
    // confirmation (appointment address) is not the idiom's second part.
    const unrelated = guardrails.evaluate({
      body: 'The treatment is safe for pets once dry. Your technician confirms the appointment address.',
    }, {});
    expect(unrelated.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('attributive "safe pesticides" / "safe treatment options" blocks', () => {
    const r = guardrails.evaluate({ body: 'We use safe pesticides around your home.' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const r2 = guardrails.evaluate({ body: 'Ask about our safe treatment options for lawns.' }, {});
    expect(r2.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('a FIXED re-entry/drying figure blocks even with a dry condition nearby — including ranges and spelled numbers', () => {
    const r = guardrails.evaluate({ body: 'You can re-enter after 30 minutes once everything is dry.' }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const r2 = guardrails.evaluate({ body: 'The application dries within 20 minutes.' }, {});
    expect(r2.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const range = guardrails.evaluate({ body: 'Plan to re-enter after 30–60 minutes.' }, {});
    expect(range.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const spelled = guardrails.evaluate({ body: 'You can go back inside after thirty minutes.' }, {});
    expect(spelled.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('duration-before-action and keep-off word orders block too', () => {
    const wait = guardrails.evaluate({ body: 'Wait 30 minutes before re-entering the treated area.' }, {});
    expect(wait.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const keepOff = guardrails.evaluate({ body: 'Keep pets off the lawn for 30 minutes.' }, {});
    expect(keepOff.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const allow = guardrails.evaluate({ body: 'Allow 30 minutes of drying time before returning to the treated lawn.' }, {});
    expect(allow.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const stayOff = guardrails.evaluate({ body: 'Stay off the lawn for 30 minutes.' }, {});
    expect(stayOff.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const doNot = guardrails.evaluate({ body: 'Do not re-enter for 30 minutes.' }, {});
    expect(doNot.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const needsToDry = guardrails.evaluate({ body: 'The treatment needs 30 minutes to dry.' }, {});
    expect(needsToDry.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const dryingTakes = guardrails.evaluate({ body: 'After a liquid application, drying takes 30 minutes in Florida sun.' }, {});
    expect(dryingTakes.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const dryingTimeIs = guardrails.evaluate({ body: 'The drying time is 30 minutes for granular applications.' }, {});
    expect(dryingTimeIs.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const hyphenated = guardrails.evaluate({ body: 'Expect a 30-minute drying period after each treatment.' }, {});
    expect(hyphenated.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const fractional = guardrails.evaluate({ body: 'Wait half an hour before re-entering.' }, {});
    expect(fractional.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Worded fractions of an hour are figures too (PR #5187 codex r11).
    for (const body of [
      'Keep pets off the treated lawn for a quarter hour.',
      'Keep pets off the lawn for a quarter-hour.',
      'Wait a quarter of an hour before re-entering.',
      'Wait three quarters of an hour before re-entering.',
    ]) {
      expect(guardrails.evaluate({ body }, {}).findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    }
    const quarterOfCustomers = guardrails.evaluate({ body: 'A quarter of homeowners call us about ants.' }, {});
    expect(quarterOfCustomers.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    const requires = guardrails.evaluate({ body: 'Applications require 30 minutes before people can re-enter.' }, {});
    expect(requires.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const until = guardrails.evaluate({ body: 'Keep children away until 30 minutes after application.' }, {});
    expect(until.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const unhyphenated = guardrails.evaluate({ body: 'Plan for a 30 minute re-entry interval.' }, {});
    expect(unhyphenated.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Duration figures are banned in EVERY polarity — negation is not a
    // disclaimer here, it IS the prohibited instruction.
    const negatedUntil = guardrails.evaluate({ body: 'Do not re-enter until 30 minutes have passed.' }, {});
    expect(negatedUntil.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const negatedAfter = guardrails.evaluate({ body: 'Do not re-enter after 30 minutes.' }, {});
    expect(negatedAfter.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Worded ranges are figures too.
    const wordRange = guardrails.evaluate({ body: 'You can re-enter after 30 to 60 minutes.' }, {});
    expect(wordRange.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const spelledRange = guardrails.evaluate({ body: 'Wait one to two hours before re-entering.' }, {});
    expect(spelledRange.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const approx = guardrails.evaluate({ body: 'The application dries in about 30 minutes.' }, {});
    expect(approx.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const decimal = guardrails.evaluate({ body: 'You can return in 1.5 hours.' }, {});
    expect(decimal.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const compound = guardrails.evaluate({ body: 'Keep pets off the lawn for two and a half hours.' }, {});
    expect(compound.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const avoidArea = guardrails.evaluate({ body: 'Avoid the treated area for 30 minutes.' }, {});
    expect(avoidArea.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const qualifier = guardrails.evaluate({ body: 'Our pesticide is environmentally safe.' }, {});
    expect(qualifier.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // Negated predicate stays a disclaimer despite the generic qualifier gap.
    const negated = guardrails.evaluate({ body: 'No pesticide is truly safe while wet, which is why the label interval matters.' }, {});
    expect(negated.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    // Adverbial "safely" without BOTH idiom parts blocks; with dry-condition
    // AND technician confirmation it is the approved idiom.
    const adverbBare = guardrails.evaluate({ body: 'You can safely re-enter once dry.' }, {});
    expect(adverbBare.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    const adverbFull = guardrails.evaluate({ body: 'You can safely re-enter once dry — your technician confirms the timing.' }, {});
    expect(adverbFull.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
    const directClaim = guardrails.evaluate({ body: 'Our pesticides are completely safe.' }, {});
    expect(directClaim.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
    // No figure, label-directed — legal.
    const legal = guardrails.evaluate({ body: 'Keep pets off the lawn until it is dry per the label, and your technician confirms timing.' }, {});
    expect(legal.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });

  test('"safe … when wet or dry" is a claim of safety in EVERY state, never the conditional idiom', () => {
    const r = guardrails.evaluate({
      body: 'The granules are safe for pets when wet or dry, and your technician confirms timing.',
    }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('a violation in the meta description blocks too (publishable text covers meta)', () => {
    const r = guardrails.evaluate({
      body: 'Follow the label re-entry directions after any application.',
      frontmatter: { meta_description: 'Pet-safe lawn treatments for Sarasota homes.' },
    }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(true);
  });

  test('label-directed phrasing and negated disclaimers stay legal', () => {
    const r = guardrails.evaluate({
      body: [
        'Follow the label re-entry directions and keep pets off the lawn until the application is dry.',
        'No product is completely safe for pets in the wet window, which is why the label interval matters.',
      ].join(' '),
    }, {});
    expect(r.findings.some((f) => f.code === 'REENTRY_SAFETY_CLAIM')).toBe(false);
  });
});

describe('banned service topics guard (P0 BANNED_TOPIC)', () => {
  test('"we offer fumigation" blocks at P0', () => {
    const r = guardrails.evaluate({ body: 'For severe drywood termites, we offer whole-structure fumigation.' }, {});
    expect(r.pass).toBe(false);
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC' && f.severity === 'P0')).toBe(true);
  });

  test('"our wildlife trapping service" blocks', () => {
    const r = guardrails.evaluate({ body: 'Ask about our wildlife trapping service for raccoons in the attic.' }, {});
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('ownership phrasings block — "Our services include …", "We can help with …"', () => {
    const r = guardrails.evaluate({ body: 'Our services include structural fumigation for severe drywood cases.' }, {});
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const r2 = guardrails.evaluate({ body: 'We can help with wildlife removal when raccoons move into the attic.' }, {});
    expect(r2.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('direct banned-service verbs block — "We fumigate homes", "Our technicians tent homes"', () => {
    const fumigate = guardrails.evaluate({ body: 'We fumigate homes for drywood termites.' }, {});
    expect(fumigate.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const tent = guardrails.evaluate({ body: 'Our technicians tent homes across Sarasota.' }, {});
    expect(tent.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    // The negated disclaimer form stays legal.
    const disclaimer = guardrails.evaluate({ body: 'We do not fumigate homes — tenting is a referral to a licensed structural fumigator.' }, {});
    expect(disclaimer.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('topic-specific ownership verbs block — install/trap/remove', () => {
    const install = guardrails.evaluate({ body: 'We install attic insulation as part of rodent-proofing.' }, {});
    expect(install.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const trap = guardrails.evaluate({ body: 'Our technicians trap wildlife humanely.' }, {});
    expect(trap.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const remove = guardrails.evaluate({ body: 'We remove raccoons from attics across Sarasota.' }, {});
    expect(remove.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    // Informational: a wildlife specialist doing these stays legal.
    const info = guardrails.evaluate({ body: 'A licensed wildlife specialist traps raccoons and relocates them per FWC rules.' }, {});
    expect(info.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('"call Waves for insulation" blocks — and contact/ask variants', () => {
    const r = guardrails.evaluate({ body: 'Call Waves for attic insulation quotes while we are on site.' }, {});
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const contact = guardrails.evaluate({ body: 'Contact Waves for wildlife trapping in Manatee County.' }, {});
    expect(contact.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const ask = guardrails.evaluate({ body: 'Ask us about attic insulation during your next visit.' }, {});
    expect(ask.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('informational mention stays legal — no first-person service anchor', () => {
    const r = guardrails.evaluate({
      body: [
        'Severe drywood termite infestations may call for structural fumigation, which is handled by tenting specialists.',
        'Light infestations do not call for fumigation at all.',
        'Wildlife trapping is regulated separately in Florida.',
      ].join(' '),
    }, {});
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('the wanted referral disclaimer stays legal', () => {
    const r = guardrails.evaluate({ body: 'We do not offer fumigation — for tenting we refer you to a licensed structural fumigator.' }, {});
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('a bare schedule/book CTA blocks without "with us" — on our pages it presents the topic as our service', () => {
    const r = guardrails.evaluate({ body: 'Schedule your structural fumigation today and we will handle the rest.' }, {});
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('a schedule CTA directing to a THIRD PARTY stays legal', () => {
    const r = guardrails.evaluate({ body: 'For severe drywood cases, schedule tenting with a licensed structural fumigator.' }, {});
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('bare possessive ownership blocks — "our fumigation treatment", "our wildlife removal" (Codex PR r1)', () => {
    for (const body of [
      'Our fumigation treatment eliminates drywood termites.',
      'Our insulation work keeps pests out.',
      'Our wildlife removal keeps your attic quiet.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    }
    const referral = guardrails.evaluate({ body: 'Our fumigation referral partner handles the tenting itself.' }, {});
    expect(referral.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('get-out phrasing is wildlife removal; referral framing BEFORE the topic stays legal (Codex PR r3)', () => {
    const getOut = guardrails.evaluate({ body: 'Our team gets raccoons out of attics across Sarasota.' }, {});
    expect(getOut.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const weGet = guardrails.evaluate({ body: 'We get squirrels out of your attic humanely.' }, {});
    expect(weGet.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const referralBefore = guardrails.evaluate({ body: 'Our referral for wildlife removal goes to licensed partners.' }, {});
    expect(referralBefore.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('modified possessives block too — "our professional wildlife removal", "our humane raccoon removal" (Codex PR r2)', () => {
    for (const body of [
      'Ask about our professional wildlife removal for attic pests.',
      'Our humane raccoon removal service starts with an inspection.',
      'Our attic insulation service seals rodent entry points.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    }
  });

  test('generic wildlife relocation/exclusion offerings block (Codex PR r5)', () => {
    const relocation = guardrails.evaluate({ body: 'Our wildlife relocation service protects your attic.' }, {});
    expect(relocation.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const exclusion = guardrails.evaluate({ body: 'We offer wildlife exclusion for Sarasota attics.' }, {});
    expect(exclusion.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    // The county agency in referral copy stays legal.
    const agency = guardrails.evaluate({ body: 'For an injured raccoon, contact animal control or an FWC-licensed rehabilitator.' }, {});
    expect(agency.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    // Exclusion as an ACTION verb is the same offering (Codex PR r5 audit).
    const excludeRaccoons = guardrails.evaluate({ body: 'We exclude raccoons from Sarasota attics.' }, {});
    expect(excludeRaccoons.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const excludeWildlife = guardrails.evaluate({ body: 'Our technicians exclude wildlife from your attic.' }, {});
    expect(excludeWildlife.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('informational possessives stay legal — guides/articles/advice introduce the topic, not a service (Codex PR r5)', () => {
    for (const body of [
      'Our guide to wildlife removal explains when to call a licensed specialist.',
      'Our article on structural fumigation explains when tenting may be necessary.',
      'Our advice about wildlife trapping is to contact an FWC-licensed specialist.',
      'Our wildlife removal guide covers what licensed trappers actually do.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
  });

  test('Waves possessives are ownership claims (Codex PR r5)', () => {
    const waves = guardrails.evaluate({ body: "Waves' fumigation service handles drywood termites." }, {});
    expect(waves.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const wavesPC = guardrails.evaluate({ body: "Waves Pest Control's wildlife trapping service protects attics." }, {});
    expect(wavesPC.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('third-party wildlife attribution stays legal (Codex PR r6 false positive)', () => {
    for (const body of [
      'We help specialists remove wildlife.',
      'We let partners remove wildlife.',
      'We have partners trap wildlife.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
  });

  test('take-out phrasing is wildlife removal too (Codex PR r9)', () => {
    const takeOut = guardrails.evaluate({ body: 'We can take raccoons out of attics.' }, {});
    expect(takeOut.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('let-us imperatives and Markdown-emphasized topics are offerings too (Codex PR r12)', () => {
    const letUs = guardrails.evaluate({ body: 'Let us remove raccoons from your attic.' }, {});
    expect(letUs.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const bold = guardrails.evaluate({ body: 'We offer **wildlife removal** services.' }, {});
    expect(bold.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('referral CTAs stay legal (Codex PR r12 audit)', () => {
    const forReferral = guardrails.evaluate({ body: 'Call Waves for a wildlife removal referral.' }, {});
    expect(forReferral.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    const aboutReferrals = guardrails.evaluate({ body: 'Contact Waves about referrals for structural fumigation.' }, {});
    expect(aboutReferrals.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    // Direct service CTAs still block.
    const direct = guardrails.evaluate({ body: 'Contact Waves for wildlife trapping in Manatee County.' }, {});
    expect(direct.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('reverse brand attribution blocks; informational/referral forms stay legal (Codex PR r13 audit)', () => {
    for (const body of [
      'Wildlife removal by Waves Pest Control.',
      'Raccoon Removal | Waves Pest Control',
      'Attic insulation services from Waves Pest Control.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    }
    for (const body of [
      'Wildlife removal referrals from Waves Pest Control.',
      'Get tips on wildlife removal from Waves Pest Control.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
  });

  test('clear/rid wildlife forms and Let-Waves anchors block (Codex PR r13)', () => {
    const clears = guardrails.evaluate({ body: 'Our team clears wildlife from homes.' }, {});
    expect(clears.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const rid = guardrails.evaluate({ body: 'Let Waves rid your attic of raccoons.' }, {});
    expect(rid.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('standalone transactional service listings block; informational titles stay legal (Codex PR r16)', () => {
    const listing = guardrails.evaluate({ body: 'Professional raccoon removal services in Sarasota. Schedule today.' }, {});
    expect(listing.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const info = guardrails.evaluate({ body: 'When to call a wildlife removal specialist for attic noises.' }, {});
    expect(info.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('auxiliary ownership framing and noun-first door-to-door claims block (Codex PR r17)', () => {
    for (const body of [
      // Ownership through auxiliary framing rather than a bare action verb.
      'We can help you remove raccoons from your attic.',
      'Our technicians are trained to remove wildlife.',
      // The sales noun follows the topic, so the sell/market/canvass verb
      // never fires.
      'We make door-to-door sales across Bradenton.',
      'Waves sends salespeople door to door throughout Sarasota.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    }
    for (const body of [
      // Negation sits outside the auxiliary group, so the disclaimer holds.
      'We cannot help you remove raccoons; we refer you to a licensed specialist.',
      'We do not use door-to-door sales.',
      // The door-to-door verb set is explicit so third-party prose survives.
      'We refer you to companies that go door to door.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
    // `able to` is the same ownership claim as the trained/ready forms
    // (Codex PR r18).
    const ableTo = guardrails.evaluate({ body: 'Our technicians are able to remove raccoons from attics.' }, {});
    expect(ableTo.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('removal-of-animal forms block; third-party schedule referrals stay legal (Codex PR r15)', () => {
    for (const body of [
      'We offer removal of raccoons from attics.',
      'Waves performs the removal of bats from homes.',
      'Let us handle the removal of wildlife from your property.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    }
    for (const body of [
      'Schedule a wildlife removal consultation with a licensed specialist.',
      'Schedule a wildlife removal consultation through a licensed specialist.',
      // Bounded CTA modifiers before the attribution (Codex PR r16).
      'Schedule a wildlife removal consultation today with a licensed specialist.',
      'Schedule a wildlife removal consultation directly through a licensed specialist.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
    // Bare CTAs on our pages still block.
    const bare = guardrails.evaluate({ body: 'Schedule your structural fumigation today and we will handle the rest.' }, {});
    expect(bare.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('eliminate/eradicate wildlife forms block; denied reverse attribution stays legal (Codex PR r14)', () => {
    const eliminate = guardrails.evaluate({ body: 'We eliminate wildlife from homes.' }, {});
    expect(eliminate.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const eradicate = guardrails.evaluate({ body: 'Let Waves Pest Control eradicate bats from your property.' }, {});
    expect(eradicate.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const denied = guardrails.evaluate({ body: 'Wildlife removal by Waves Pest Control is not available — we refer you to licensed specialists.' }, {});
    expect(denied.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    const notOffered = guardrails.evaluate({ body: 'Wildlife removal from Waves is not offered.' }, {});
    expect(notOffered.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('extraction phrasing is the same wildlife service (Codex PR r12 audit)', () => {
    const extraction = guardrails.evaluate({ body: 'We provide raccoon extraction from attics.' }, {});
    expect(extraction.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const extracts = guardrails.evaluate({ body: 'Our team extracts squirrels from soffits.' }, {});
    expect(extracts.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('conduct/manage fulfillment verbs are offerings too (Codex PR r10)', () => {
    const conduct = guardrails.evaluate({ body: 'We conduct wildlife removal services.' }, {});
    expect(conduct.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const manages = guardrails.evaluate({ body: 'Waves manages wildlife removal for local homeowners.' }, {});
    expect(manages.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('specialize-in / help-with insulation offerings block; inspection handling still legal (Codex PR r11 audit)', () => {
    const specialize = guardrails.evaluate({ body: 'We specialize in attic insulation.' }, {});
    expect(specialize.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const helpWith = guardrails.evaluate({ body: 'We can help with attic insulation.' }, {});
    expect(helpWith.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const inspection = guardrails.evaluate({ body: 'Our technicians handle attic insulation carefully while checking for rodent entry points.' }, {});
    expect(inspection.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('proud-to/pleased-to framing before offer verbs blocks (Codex PR r11)', () => {
    const proud = guardrails.evaluate({ body: 'We are proud to offer wildlife removal services.' }, {});
    expect(proud.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const pleased = guardrails.evaluate({ body: 'We are pleased to provide structural fumigation.' }, {});
    expect(pleased.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('offering CONTENT about a topic is not offering the service (Codex PR r9 false positive)', () => {
    for (const body of [
      'We provide information about wildlife removal and licensed referrals.',
      'Waves provides a guide to wildlife removal by licensed specialists.',
      'Our team offers advice about structural fumigation.',
      // Referral objects are the wanted copy (Codex PR r11 audit).
      'We offer referrals for structural fumigation.',
      'We provide referrals to licensed wildlife removal specialists.',
      'We offer fumigation referrals.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
  });

  test('exclude-as-omit stays legal — only physical exclusion is the service (Codex PR r6)', () => {
    const examples = guardrails.evaluate({ body: 'We exclude wildlife examples from this comparison.' }, {});
    expect(examples.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    const discussion = guardrails.evaluate({ body: 'We exclude animals from this discussion.' }, {});
    expect(discussion.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('insulation work/project offerings block; inspection artifacts stay legal (Codex PR r6)', () => {
    for (const body of [
      'We perform attic insulation work.',
      'We do attic insulation work.',
      'Our team completes attic insulation projects.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    }
    const photos = guardrails.evaluate({ body: 'We can provide photos of attic insulation during the inspection.' }, {});
    expect(photos.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    // Insulation as a LOCATION for installed objects is not an offering
    // (Codex PR r7).
    const traps = guardrails.evaluate({ body: 'Our technicians install traps above attic insulation.' }, {});
    expect(traps.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });

  test('info nouns extend to information/reports/glossaries (Codex PR r6)', () => {
    for (const body of [
      'Our information about wildlife removal explains when to call a specialist.',
      'Our report on wildlife removal summarizes state guidance.',
      'Our wildlife removal glossary defines common terms.',
      // Checklist/handbook labels are the same informational framing
      // (Codex PR r8).
      'Our checklist for wildlife removal explains when to call a licensed specialist.',
      'Our wildlife removal checklist explains referrals.',
      'Our handbook on structural fumigation covers when tenting is needed.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
  });

  test('handling EXISTING insulation during inspection stays legal (Codex PR r1 false positive)', () => {
    for (const body of [
      'Our technicians handle attic insulation carefully while checking for rodent entry points.',
      'We handle homes with attic insulation without disturbing the material.',
    ]) {
      const r = guardrails.evaluate({ body }, {});
      expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
    }
    // Service-unambiguous insulation verbs still block.
    const sells = guardrails.evaluate({ body: 'We provide attic insulation for older Sarasota homes.' }, {});
    expect(sells.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('sales framings block — request-from / get-from / choose-for', () => {
    const request = guardrails.evaluate({ body: 'Request a structural fumigation quote from Waves.' }, {});
    expect(request.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const getFrom = guardrails.evaluate({ body: 'Get attic insulation from Waves Pest Control.' }, {});
    expect(getFrom.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const choose = guardrails.evaluate({ body: 'Choose Waves for wildlife trapping in Bradenton.' }, {});
    expect(choose.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('species-specific CONTROL offerings block — "our bat control service", "we offer raccoon control" (Codex PR r4)', () => {
    const bat = guardrails.evaluate({ body: 'Our bat control service protects your attic year-round.' }, {});
    expect(bat.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const raccoon = guardrails.evaluate({ body: 'We offer raccoon control throughout Sarasota.' }, {});
    expect(raccoon.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
  });

  test('species-specific removal CTAs block — "Book raccoon removal today"', () => {
    const r = guardrails.evaluate({ body: 'Book raccoon removal today and sleep better tonight.' }, {});
    expect(r.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(true);
    const referral = guardrails.evaluate({ body: 'Book raccoon removal with a licensed wildlife operator.' }, {});
    expect(referral.findings.some((f) => f.code === 'BANNED_TOPIC')).toBe(false);
  });
});

describe('shared rendered-scanner helpers for the body-image scanner (GH r9 on PR #3567)', () => {
  test('isThematicBreak: CommonMark breaks incl. spaced variants; not list markers, headings, setext-only text', () => {
    for (const l of ['---', '***', '___', '- - -', ' * * *', '   _ _ _', '-----', '*\t*\t*']) expect(guardrails.isThematicBreak(l)).toBe(true);
    for (const l of ['- item', '--', '## h', '    ---', '-- -x', '', 'text']) expect(guardrails.isThematicBreak(l)).toBe(false);
  });

  test('markdownReferenceDefinitions: normalized labels, <dest> form, first definition wins', () => {
    const defs = guardrails.markdownReferenceDefinitions('[Body]: /a.webp "t"\n[ two   words ]: </b c.webp>\n[body]: /dup.webp\ntext [x]: not-at-line-start');
    expect([...defs.entries()]).toEqual([['body', '/a.webp'], ['two words', '/b c.webp']]);
    expect(guardrails.normalizeReferenceLabel('  Two\n  Words ')).toBe('two words');
    // Escaped ASCII punctuation is interpreted before matching: `[shot\!]` ≡ `[shot!]`; a non-punctuation backslash stays (GH r17).
    expect(guardrails.normalizeReferenceLabel('shot\\!')).toBe('shot!');
    expect(guardrails.normalizeReferenceLabel('body\\]shot')).toBe('body]shot');
    expect(guardrails.normalizeReferenceLabel('a\\b')).toBe('a\\b');
    // Destination on the continuation line (CommonMark allows one line ending after `[label]:`); a bare `[label]:` with nothing after is not a definition.
    const multi = guardrails.markdownReferenceDefinitions('[pic]:\n  /images/blog/x/body-1.webp "t"\n[angle]:\n</a b.webp>\n[none]:\n\ntext');
    expect([...multi.entries()]).toEqual([['pic', '/images/blog/x/body-1.webp'], ['angle', '/a b.webp']]);
    expect(guardrails.blankLinkDefinitionsAndTitles('[pic]:\n  /dest.webp\nprose')).toBe('      \n            \nprose');
    // Only definitions the strict parser recognizes are blanked: an invalid continuation or trailing junk is paragraph text and stays (GH r13).
    expect(guardrails.blankLinkDefinitionsAndTitles('[ref]:\nProse ![bad](/missing.webp)')).toBe('[ref]:\nProse ![bad](/missing.webp)');
    // `[x]: /dest.webp junk` is paragraph text, so the glued `[y]` line cannot interrupt it — neither is a definition (GH r20).
    expect(guardrails.blankLinkDefinitionsAndTitles('[x]: /dest.webp junk\n[y]: /ok.webp "t"')).toBe('[x]: /dest.webp junk\n[y]: /ok.webp "t"');
    expect(guardrails.blankLinkDefinitionsAndTitles('[x]: /dest.webp junk\n\n[y]: /ok.webp "t"')).toBe(`[x]: /dest.webp junk\n\n${' '.repeat('[y]: /ok.webp "t"'.length)}`);
    // A title on the line AFTER a destination-only definition is consumed with it (GH r14); a non-title next line stays.
    const t1 = '[pic]: /x.webp\n"title ![t](/y.webp)"\nprose';
    expect(guardrails.blankLinkDefinitionsAndTitles(t1)).toBe(`${' '.repeat(14)}\n${' '.repeat(21)}\nprose`);
    expect(guardrails.blankLinkDefinitionsAndTitles('[pic]: /x.webp\n"unterminated ![t](/y.webp)')).toBe(`${' '.repeat(14)}\n"unterminated ![t](/y.webp)`);
    expect(guardrails.blankLinkDefinitionsAndTitles('[pic]:\n/x.webp\n(paren title)\nprose')).toBe(`${' '.repeat(6)}\n${' '.repeat(7)}\n${' '.repeat(13)}\nprose`);
    // Full-grammar remainder: a quoted / parenthesized title is fine, trailing junk makes the line a paragraph (no definition).
    const strict = guardrails.markdownReferenceDefinitions(['[a]: /a.webp "t"', "[b]: /b.webp 't'", '[c]: /c.webp (t)', '[f]: </f g.webp>  (paren "quote")', '[d]: /d.webp trailing-junk', '[e]: /e.webp "t" junk'].join('\n'));
    expect([...strict.keys()]).toEqual(['a', 'b', 'c', 'f']);
  });

  test('blankMarkdownLinkDestinations keepImages: reference-style IMAGE tails are kept, reference-style LINK tails are blanked; default path unchanged', () => {
    const src = '![pic][ref] and [link][ref] and [text](/x/)';
    expect(guardrails.blankMarkdownLinkDestinations(src, { keepImages: true })).toBe('![pic][ref] and  link       and  text      ');
    // Default path (no keepImages) is byte-for-byte what it was before reference tails were image-aware.
    expect(guardrails.blankMarkdownLinkDestinations(src)).toBe('![pic       and [link       and  text      ');
  });

  test('parseLinkDestination: one grammar for definitions and inline destinations — optional quoted/parenthesized title, nothing else', () => {
    expect(guardrails.parseLinkDestination('/a.webp')).toBe('/a.webp');
    expect(guardrails.parseLinkDestination('  /a.webp "t"  ')).toBe('/a.webp');
    expect(guardrails.parseLinkDestination("</a b.webp> 't'")).toBe('/a b.webp');
    expect(guardrails.parseLinkDestination('/a.webp (t)')).toBe('/a.webp');
    for (const bad of ['/a.webp trailing-junk', '/a.webp "t" junk', '', '   ', '<>']) expect(guardrails.parseLinkDestination(bad)).toBeNull();
    // Inline images may carry an EMPTY destination — surfaced as '' for the caller to reject (GH r14).
    for (const empty of ['', '   ', '<>']) expect(guardrails.parseLinkDestination(empty, { allowEmpty: true })).toBe('');
    // Bare destinations: balanced parentheses required (escapes honoured), punctuation escapes interpreted (GH r18).
    expect(guardrails.parseLinkDestination('/images/body-(detail).webp')).toBe('/images/body-(detail).webp');
    expect(guardrails.parseLinkDestination('/images/body-\\(detail\\).webp')).toBe('/images/body-(detail).webp');
    expect(guardrails.parseLinkDestination('/images/body-\\(detail.webp')).toBe('/images/body-(detail.webp');
    expect(guardrails.parseLinkDestination('</images/a\\_b.webp>')).toBe('/images/a_b.webp');
    for (const bad of ['/images/body-(detail.webp', '/images/body-detail).webp', '/a)(b']) expect(guardrails.parseLinkDestination(bad)).toBeNull();
    // A container transition (quote depth / list membership) is a block start too (GH r23).
    expect([...guardrails.markdownReferenceDefinitions('Intro\n[pic]: /q.webp', { depths: [0, 1], inList: [false, false] }).keys()]).toEqual(['pic']);
    expect([...guardrails.markdownReferenceDefinitions('Intro\n[pic]: /l.webp', { depths: [0, 0], inList: [false, true] }).keys()]).toEqual(['pic']);
    expect([...guardrails.markdownReferenceDefinitions('Intro\n[pic]: /n.webp', { depths: [0, 0], inList: [false, false] }).keys()]).toEqual([]);
    // A definition may OPEN a list item — the marker makes a new block even between two adjacent items that share
    // depth and list membership; a bullet or `1.` item interrupts the paragraph before it, `2.` cannot; a continuation
    // line inside the same item is paragraph text; five spaces after the marker make the rest indented code (GH r24).
    expect([...guardrails.markdownReferenceDefinitions('- Intro\n- [pic]: /x.webp', { depths: [0, 0], inList: [true, true] }).entries()]).toEqual([['pic', '/x.webp']]);
    expect([...guardrails.markdownReferenceDefinitions('- Intro\n  - [nested]: /n.webp').keys()]).toEqual(['nested']);
    expect([...guardrails.markdownReferenceDefinitions('Intro\n- [pic]: /x.webp').keys()]).toEqual(['pic']);
    expect([...guardrails.markdownReferenceDefinitions('Intro\n1. [pic]: /x.webp').keys()]).toEqual(['pic']);
    expect([...guardrails.markdownReferenceDefinitions('Intro\n1) [pic]: /x.webp').keys()]).toEqual(['pic']);
    expect([...guardrails.markdownReferenceDefinitions('Intro\n2. [pic]: /x.webp').keys()]).toEqual([]);
    expect([...guardrails.markdownReferenceDefinitions('\n2. [pic]: /x.webp').keys()]).toEqual(['pic']);
    expect([...guardrails.markdownReferenceDefinitions('- item\n  [pic]: /x.webp').keys()]).toEqual([]);
    expect([...guardrails.markdownReferenceDefinitions('-     [code]: /x.webp').keys()]).toEqual([]);
    expect(guardrails.blankLinkDefinitionsAndTitles('- Intro\n- [pic]: /x.webp\n\n![a][pic]', { keepReferenceTails: true })).toBe('- Intro\n                \n\n![a][pic]');
    // A definition cannot interrupt a paragraph: only at a block start (first line / after blank / heading / break / another definition) (GH r20).
    expect([...guardrails.markdownReferenceDefinitions('Intro prose\n[pic]: /images/blog/x/body-1.webp\n\n[ok]: /ok.webp\n[two]: /two.webp\n## H\n[after-heading]: /h.webp\n---\n[after-break]: /b.webp').keys()]).toEqual(['ok', 'two', 'after-heading', 'after-break']);
    expect(guardrails.blankLinkDefinitionsAndTitles('Intro prose\n[pic]: /images/blog/x/body-1.webp')).toBe('Intro prose\n[pic]: /images/blog/x/body-1.webp');
    // An empty `[bad]:` followed by a VALID definition does not swallow it (GH r18).
    // `[bad]:` alone is paragraph text; a glued `[good]` line cannot interrupt that paragraph (CommonMark 4.7) — after a blank line it defines (GH r18/r20).
    expect([...guardrails.markdownReferenceDefinitions('[bad]:\n[good]: /images/good.webp').entries()]).toEqual([]);
    expect([...guardrails.markdownReferenceDefinitions('[bad]:\n\n[good]: /images/good.webp').entries()]).toEqual([['good', '/images/good.webp']]);
    expect(guardrails.parseLinkDestination('junk here', { allowEmpty: true })).toBeNull();
  });

  test('eachMarkdownLink: nested and escaped brackets in labels, inline/reference/none/malformed kinds, escape parity on `!` and `[`', () => {
    const spans = (t) => [...guardrails.eachMarkdownLink(t)].map((sp) => [sp.isImage, sp.kind, t.slice(sp.labelStart + 1, sp.labelEnd), sp.kind === 'inline' ? t.slice(sp.destStart, sp.destEnd + 1) : sp.kind === 'reference' ? t.slice(sp.refStart, sp.refEnd + 1) : null]);
    expect(spans('![Technician [close-up]](/x.webp) and ![a \\] b](/y.webp)')).toEqual([[true, 'inline', 'Technician [close-up]', '/x.webp'], [true, 'inline', 'a \\] b', '/y.webp']]);
    expect(spans('[t][ref] ![i][] [s] ![m](oops')).toEqual([[false, 'reference', 't', 'ref'], [true, 'reference', 'i', ''], [false, 'none', 's', null], [true, 'malformed', 'm', null]]);
    // `\\![x](y)` is a literal "!" followed by a LINK (not an image); an escaped `\\[z](/w)` is still scanned as a link (citation rules rely on it).
    expect(spans('\\![x](/y) \\[z](/w) \\\\![img](/v)')).toEqual([[false, 'inline', 'x', '/y'], [false, 'inline', 'z', '/w'], [true, 'inline', 'img', '/v']]);
    // An image used as a LINK label is still yielded (the link's tail is skipped, its label is scanned); an image's alt is not scanned (GH r21).
    expect(spans('[![linked alt](/x.webp)](/contact/) ![a ![b](/y.webp)](/z.webp)')).toEqual([[false, 'inline', '![linked alt](/x.webp)', '/contact/'], [true, 'inline', 'linked alt', '/x.webp'], [true, 'inline', 'a ![b](/y.webp)', '/z.webp']]);
    expect(guardrails.blankMarkdownLinkDestinations('[![linked alt](/x.webp)](/contact/)', { keepImages: true })).toBe(` ![linked alt](/x.webp)${' '.repeat('](/contact/)'.length)}`);
    // A link nested inside bare brackets is still found.
    expect(spans('[outer [in](/i)]')).toEqual([[false, 'none', 'outer [in](/i)', null], [false, 'inline', 'in', '/i']]);
    expect(guardrails.blankMarkdownLinkDestinations('![Technician [close-up]](/x.webp)', { keepImages: true })).toBe('![Technician [close-up]](/x.webp)');
    expect(guardrails.blankMarkdownLinkDestinations('![Technician [close-up]](/x.webp)')).toBe('                                 ');
  });

  test('reference labels honour backslash escapes in tails and definitions (GH r15)', () => {
    const t = '![detail][body\\]shot] [x][a[b]';
    const spans = [...guardrails.eachMarkdownLink(t)].map((sp) => [sp.kind, sp.kind === 'reference' ? t.slice(sp.refStart, sp.refEnd + 1) : null]);
    expect(spans).toEqual([['reference', 'body\\]shot'], ['none', null], ['none', null]]);
    const defs = guardrails.markdownReferenceDefinitions('[Body\\]Shot]: /images/blog/x/body-1.webp');
    expect([...defs.entries()]).toEqual([['body]shot', '/images/blog/x/body-1.webp']]);
  });

  test('blankDefinitelyHiddenContent keeps a closed <details> summary visible; the attribution walker stays conservative (GH r23)', () => {
    const t = '<details><summary>Peek ![p](/x.webp)</summary>\n\nHidden body.\n\n</details>';
    const kept = guardrails.blankDefinitelyHiddenContent(t);
    expect(kept).toContain('Peek ![p](/x.webp)');
    expect(kept).not.toContain('Hidden body');
    expect(guardrails.blankHiddenContent(t)).not.toContain('Peek');
    // A <details> inside another hidden container stays hidden — no summary restore (hook P1).
    expect(guardrails.blankDefinitelyHiddenContent('<div hidden><details><summary>Peek ![p](/x.webp)</summary>body</details></div>')).not.toContain('Peek');
    expect(guardrails.blankDefinitelyHiddenContent('<details><summary>Outer</summary><details><summary>Inner</summary>x</details></details>')).toContain('Outer');
    expect(guardrails.blankDefinitelyHiddenContent('<details><summary>Outer</summary><details><summary>Inner</summary>x</details></details>')).not.toContain('Inner');
  });

  test('opensDefinitelyHidden: only a TOP-LEVEL attribute spread overrides; bare unquoted values keep interior slashes (#3595 r1)', () => {
    const { blankDefinitelyHiddenContent: keep } = guardrails;
    // A spread nested inside another attribute's expression sets nothing — still hidden.
    expect(keep(`<div style={{ display: 'none' }} data-config={JSON.stringify({...defaults})}>![h](/x.webp)</div>`)).not.toContain('![h]');
    // …a real attribute spread still makes it unprovable.
    expect(keep("<div style={{ display: 'none' }} {...props}>![v](/x.webp)</div>")).toContain('![v]');
    // Unquoted value with interior slashes — the later display:none still hides.
    expect(keep('<div style=background:url(/x);display:none>![h2](/x.webp)</div>')).not.toContain('![h2]');
    // A multiline spread (many whitespace chars before the dots) still overrides (#3595 late r2).
    expect(keep("<div style={{ display: 'none' }} {\n          ...props}>![v2](/x.webp)</div>")).toContain('![v2]');
  });

  test('opensDefinitelyHidden: attribute scans are quote-aware; falsy literals are case-sensitive; a spread after a hidden style makes it unprovable (#3593 r2)', () => {
    const { blankDefinitelyHiddenContent: keep } = guardrails;
    // `open` inside ANOTHER attribute's quoted value is not an attribute — the element stays closed.
    expect(keep('<details open={false} title="Click to open details"><summary>S</summary>![h](/x.webp)</details>')).not.toContain('![h]');
    // `style=` inside a quoted title is not a style attribute — visible.
    expect(keep(`<div title="literal style='display:none' example">![v](/x.webp)</div>`)).toContain('![v]');
    // Identifiers are case-sensitive: {FALSE} may be truthy — unprovable, open.
    expect(keep('<details open={FALSE}><summary>S</summary>![v2](/x.webp)</details>')).toContain('![v2]');
    // A spread after a literal hidden style may override it — unprovable, visible.
    expect(keep("<div style={{ display: 'none' }} {...props}>![v3](/x.webp)</div>")).toContain('![v3]');
    // …spread BEFORE the literal is overridden by it — still hidden.
    expect(keep("<div {...props} style={{ display: 'none' }}>![h2](/x.webp)</div>")).not.toContain('![h2]');
  });

  test('opensDefinitelyHidden: style matching is bounded to the style VALUE with token boundaries; spreads make `open` unprovable (#3593 r1)', () => {
    const { blankDefinitelyHiddenContent: keep } = guardrails;
    // Keyword in a DIFFERENT attribute, or as a substring — visible.
    expect(keep('<div style={{ color: \'red\' }} title="display:none example">![v](/x.webp)</div>')).toContain('![v]');
    expect(keep("<div style={{ display: 'nonetheless' }}>![v2](/x.webp)</div>")).toContain('![v2]');
    // …the real thing still hides.
    expect(keep("<div style={{ display: 'none' }}>![h](/x.webp)</div>")).not.toContain('![h]');
    // A spread after open={false} (or with no open at all) may reopen — the
    // certainty walker treats the element as open.
    expect(keep('<details open={false} {...props}><summary>S</summary>![v3](/x.webp)</details>')).toContain('![v3]');
    expect(keep('<details {...props}><summary>S</summary>![v4](/x.webp)</details>')).toContain('![v4]');
    // A spread BEFORE the literal is overridden by it — still closed.
    expect(keep('<details {...props} open={false}><summary>S</summary>![h2](/x.webp)</details>')).not.toContain('![h2]');
  });

  test('opensDefinitelyHidden: `open={false}` renders a CLOSED details; a literal style expression hides; `open="false"` stays a truthy boolean attribute (GH r30)', () => {
    const { blankDefinitelyHiddenContent: keep } = guardrails;
    const closed = keep('<details open={false}><summary>Peek</summary>![h](/x.webp)</details>');
    expect(closed).toContain('Peek'); // first direct summary of a closed details stays visible
    expect(closed).not.toContain('![h]');
    // HTML semantics: a STRING value is a truthy boolean attribute — open.
    expect(keep('<details open="false"><summary>S</summary>![v](/x.webp)</details>')).toContain('![v]');
    // An unprovable expression counts as open (certainty walker never blanks possibly-visible text).
    expect(keep('<details open={isOpen}><summary>S</summary>![v](/x.webp)</details>')).toContain('![v]');
    // Literal MDX style expression with a quoted keyword.
    expect(keep("<div style={{ display: 'none' }}>![h2](/x.webp)</div>")).not.toContain('![h2]');
    expect(keep('<div style={{ visibility: "hidden" }}>![h3](/x.webp)</div>')).not.toContain('![h3]');
  });

  test('markdownReferenceDefinitions: a definition directly after a completed Setext heading is at a block start (GH r29)', () => {
    const defs = guardrails.markdownReferenceDefinitions('Heading\n===\n[pic]: /x.webp');
    expect(defs.get('pic')).toBe('/x.webp');
    // A `===` line with no paragraph before it is itself paragraph text —
    // the next line continues that paragraph and defines nothing.
    expect(guardrails.markdownReferenceDefinitions('\n===\n[pic]: /x.webp').has('pic')).toBe(false);
  });

  test('blankDefinitelyHiddenContent restores only the FIRST summary that is a DIRECT child of the closed <details>; a summary nested in a wrapper stays hidden (GH r24)', () => {
    const { blankDefinitelyHiddenContent: keep } = guardrails;
    // Wrapped summary = collapsed body content, not the disclosure widget.
    expect(keep('<details><div><summary>Peek ![p](/x.webp)</summary></div></details>')).not.toContain('Peek');
    // A wrapper BEFORE the direct summary does not hide it; the second direct summary is body content.
    const t = '<details><p>lead</p><summary>Widget ![w](/w.webp)</summary><summary>Second ![s](/s.webp)</summary>body</details>';
    expect(keep(t)).toContain('Widget ![w](/w.webp)');
    expect(keep(t)).not.toContain('Second');
    expect(keep(t)).not.toContain('lead');
    // Void / self-closing elements before the summary never open a child.
    expect(keep('<details><br><img src="/a.webp"/><summary>Peek</summary>body</details>')).toContain('Peek');
    // A hidden container NESTED in the summary stays blanked — restoring the summary never resurrects it (hook P1).
    const nested = keep('<details><summary>Peek ![p](/p.webp) <span hidden>![ghost](/g.webp)</span> tail</summary>body</details>');
    expect(nested).toContain('Peek ![p](/p.webp)');
    expect(nested).toContain('tail');
    expect(nested).not.toContain('ghost');
    expect(nested).not.toContain('body');
  });

  test('blankNonRenderedMarkdownWithDepths.inList: list markers, continuations and lazy lines are list content; 1–3 space top-level blocks and post-list paragraphs are not', () => {
    const body = ['  ## Indented', '', '- item', '  continued', 'lazy continuation', '', '  still item', '', 'after list', '', ' - - -', 'x'].join('\n');
    const { inList } = guardrails.blankNonRenderedMarkdownWithDepths(body);
    expect(inList).toEqual([false, false, true, true, true, true, true, true, false, false, false, false]);
  });
});

describe('offFootprintCityFinding — metro-named compounds (PR #3549 hook)', () => {
  const guardrails = require('../services/content/content-guardrails');
  test('pest / material compounds are not footprint claims; a served-city claim about the metro still is', () => {
    expect(guardrails._internals.offFootprintCityFinding('Our lawn techs treat Columbus grass, San Jose scale on citrus, and Boston ferns on the lanai.')).toBeNull();
    expect(guardrails._internals.offFootprintCityFinding('We proudly serve Portland homes every week.')).not.toBeNull();
  });
});

// Shared corpus with the Ask Waves intake chokepoint (see the fixture's
// header): every entry must be flagged by the shared rule set here, and the
// intake suite requires its local chokepoint to flag the same entries.
describe('reentrySafetyClaimFinding — shared claim corpus', () => {
  const { reentrySafetyClaimFinding } = require('../services/content/content-guardrails');
  const { FLAGGED_CLAIMS } = require('./fixtures/safety-claim-corpus');
  test.each(FLAGGED_CLAIMS)('%s', (text) => {
    expect(reentrySafetyClaimFinding(text)).toBeTruthy();
  });
});

// #4905 guard: reentrySafetyClaimFinding runs synchronously on every live
// voice-call turn (relay-visit.js / relay-context.js / relay-booking.js) and
// email draft (email-reply-claims-verifier.js), plus comms-lint.js. Its
// multi-second stalls were V8 compiling the ~50 large patterns to native code
// on their first runs in a process — once for one-byte text and again for
// two-byte text (an em dash, é) — landing on the first live call to reach
// each path. A single warm-up call never fixed it: the function returns at
// its first claim, and a one-byte call never compiles the two-byte code. The
// server now runs warmReentrySafetyPatterns() once at boot, before it
// listens. The tests below guard the patterns being compiled once, the boot
// warm-up being wired before listen, and first-sight latency after that
// warm-up, timed in a FRESH process (in-worker timing is flaky on CI; see
// ask-waves-latency-probe.js).
describe('reentrySafetyClaimFinding avoids rebuilding RegExp objects per call (#4905)', () => {
  const { reentrySafetyClaimFinding, _internals } = require('../services/content/content-guardrails');
  const { REENTRY_SAFETY_PATTERNS } = _internals;

  test('reuses the SAME compiled RegExp objects across calls instead of rebuilding them', () => {
    expect(REENTRY_SAFETY_PATTERNS.length).toBeGreaterThan(40);
    const before = REENTRY_SAFETY_PATTERNS.map((entry) => entry.re);
    reentrySafetyClaimFinding('Those sound like ghost ants — tiny, pale, and they love kitchens.');
    reentrySafetyClaimFinding('A totally different sentence about billing questions today.');
    const after = REENTRY_SAFETY_PATTERNS.map((entry) => entry.re);
    // Object IDENTITY, not just equal sources: a regression back to
    // `new RegExp(src, 'gi')` per call would produce a DIFFERENT object with
    // the same source, which `toBe` catches and `toEqual` would not.
    before.forEach((re, i) => expect(after[i]).toBe(re));
  });
});

describe('reentrySafetyClaimFinding worst-case latency (#4905)', () => {
  const { execFileSync } = require('child_process');
  const path = require('path');
  // The issue's own first-seen inputs, plus em-dash/en-dash/ASCII-hyphen
  // variants (normalizeHardCopyText folds all dash variants to ASCII) and a
  // couple of Spanish replies — ordinary short text, not adversarial input.
  const corpus = [
    'Those sound like ghost ants — tiny, pale, and they love kitchens.',
    'No worries — it is safe for kids.',
    'Hello — world, this is a short line.',
    'Hello - world, this is a short line.',
    'Hello – world, this is a short line.',
    'Great question! Our barrier treatment covers the yard every 21 days.',
    'Ghost ants – tiny and pale – love sugary kitchen spills.',
    'No hay problema — es completamente normal en esta época del año.',
    'Los técnicos llegarán mañana — por favor mantenga a las mascotas adentro.',
    'Su patio se ve genial - gracias por elegir Waves.',
  ];
  // A super-linear or never-tiers regex fails fast instead of hanging CI
  // (the child is synchronous, so jest's own test timeout cannot interrupt
  // it).
  const timeInFreshProcess = () => {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'reentry-claim-latency-probe.js')], {
      input: JSON.stringify(corpus), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000,
    });
    return JSON.parse(out.split('\n').find((line) => line.startsWith('LATENCY ')).slice('LATENCY '.length));
  };

  // Best of three fresh processes per input: one sample can catch a CI
  // scheduling spike; a real regression fails all three.
  let ms = [];
  beforeAll(() => {
    const runs = [timeInFreshProcess(), timeInFreshProcess(), timeInFreshProcess()];
    ms = corpus.map((_, i) => Math.min(...runs.map((run) => run[i])));
  });

  test('the server compiles the patterns at boot, before it listens', () => {
    const src = require('fs').readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    const warm = src.indexOf('warmReentrySafetyPatterns()');
    expect(warm).toBeGreaterThan(-1);
    expect(src.indexOf('primeGuardrails.then(() => httpServer.listen(')).toBeGreaterThan(warm);
  });

  test.each(corpus.map((text, index) => [text, index]))('stays well under budget for %j', (text, index) => {
    expect(ms[index]).toBeLessThan(50);
  });
});
