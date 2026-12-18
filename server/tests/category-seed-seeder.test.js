/**
 * Category-seed backlog (lawn / tree-shrub hub blog) — owner rulings 2026-07-27.
 *
 * Covers the pieces that let the autonomous content engine work a curated
 * lawn/tree-shrub topic backlog through the existing chain:
 *   - category-seed-seeder: manifest validation → operator-pinned rows
 *   - drip pacing: available_at windows + 45-day expiry
 *   - content-brief-builder: category overlay precedence (never the
 *     competitor-comparison overlay, never the spoke overlay)
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const fs = require('fs');
const os = require('os');
const path = require('path');

const seeder = require('../services/content/category-seed-seeder');

function writeManifest(briefs, extra = {}) {
  const p = path.join(os.tmpdir(), `catseed-manifest-${briefs[0]?.id || 'empty'}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(p, JSON.stringify({ version: 1, set: 'catseed-test', briefs, ...extra }));
  return p;
}

// The content brief the engine composes from one shipped manifest brief.
function composeSeedBrief(manifest, id) {
  const { ContentBriefBuilder } = require('../services/content/content-brief-builder');
  const payload = manifest.briefs.find((brief) => brief.id === id);
  const opportunity = seeder._internals.rowForBrief(payload, manifest);
  return new ContentBriefBuilder()._composeBrief({
    opportunity: { ...opportunity, id: `opp-${id}` },
    signals: { serp_profile: null, customer_signal: null, conversion_feedback: null },
    decision: {
      action_type: 'new_supporting_blog',
      page_type: 'supporting-blog',
      final_score: opportunity.score,
      score_breakdown: opportunity.score_breakdown,
      human_review_required: false,
      human_review_reason: null,
      router_notes: null,
    },
    existingBriefVersions: 0,
  });
}

const VALID_BRIEF = {
  id: 'X1',
  action: 'new_supporting_blog',
  slug: '/lawn-care/test-topic-sarasota-fl/',
  city: 'Sarasota',
  working_title: 'Test Topic',
  primary_kw: 'test topic sarasota',
  window: '2026-08-03',
  byline: 'adam-augusta',
  thesis: 'A test thesis.',
  outline: ['Section one', 'Section two'],
  sources: ['https://edis.ifas.ufl.edu/', 'Verify against UF/IFAS.'],
  verify_notes: ['Verify everything.'],
};

describe('category-seed-seeder: shipped manifest', () => {
  test('the shipped manifest loads and validates (24 lawn + 8 tree-shrub + 11 pest-ID + 1 mosquito-ID + 4 customer-question how-tos: Q01 pest, Q02 + Q03 + Q04 lawn)', () => {
    const m = seeder.loadManifest();
    expect(m.briefs.length).toBe(48);
    const ids = m.briefs.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    const services = m.briefs.map((b) => seeder._internals.serviceForBrief(b));
    expect(services.filter((s) => s === 'lawn').length).toBe(27);
    expect(services.filter((s) => s === 'tree-shrub').length).toBe(8);
    expect(services.filter((s) => s === 'pest').length).toBe(12);
    expect(services.filter((s) => s === 'mosquito').length).toBe(1);
    for (const b of m.briefs) {
      expect(b.action).toBe('new_supporting_blog');
      expect(b.sources.length).toBeGreaterThan(0);
      expect(b.verify_notes.length).toBeGreaterThan(0);
      expect(b.window).toMatch(/^\d{4}-\d{2}-\d{2}$/); // every brief dripped, none immediate
    }
  });

  test('every shipped window is unique — ~2/week drip, never a same-day pile-up', () => {
    const m = seeder.loadManifest();
    const windows = m.briefs.map((b) => b.window);
    expect(new Set(windows).size).toBe(windows.length);
  });
});

describe('category-seed-seeder: manifest validation', () => {
  test('rejects an unknown slug prefix and a non-blog action', () => {
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, slug: '/rodent-control/nope/' }])))
      .toThrow(/slug must start with one of/);
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, action: 'refresh_existing_page' }])))
      .toThrow(/action must be new_supporting_blog/);
  });

  test('rejects missing sources / verify_notes (truth-rule grounding is mandatory)', () => {
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, sources: [] }])))
      .toThrow(/sources are required/);
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, verify_notes: [] }])))
      .toThrow(/verify_notes are required/);
  });

  test('rejects duplicate ids, duplicate slugs, unknown bylines, malformed windows', () => {
    expect(() => seeder.loadManifest(writeManifest([VALID_BRIEF, { ...VALID_BRIEF }])))
      .toThrow(/duplicate id/);
    expect(() => seeder.loadManifest(writeManifest([VALID_BRIEF, { ...VALID_BRIEF, id: 'X2' }])))
      .toThrow(/duplicate slug/);
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, byline: 'nobody' }])))
      .toThrow(/unknown byline/);
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, window: 'August 3' }])))
      .toThrow(/unrecognized window/);
  });

  test('rejects shape-valid but impossible calendar dates (Date.UTC must not silently normalize)', () => {
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, window: '2026-02-31' }])))
      .toThrow(/not a real calendar date/);
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, window: '2026-13-01' }])))
      .toThrow(/not a real calendar date/);
    expect(() => seeder.loadManifest(writeManifest([{ ...VALID_BRIEF, window: '2026-02-28' }]))).not.toThrow();
  });

  test('rejects an FAQ request on an FAQ-blocked pest topic (guards manifest drift)', () => {
    const drifted = {
      ...VALID_BRIEF,
      slug: '/lawn-care/termites-in-lawn/',
      working_title: 'Termites in the Lawn',
      schema_types: ['Article', 'FAQPage'],
    };
    expect(() => seeder.loadManifest(writeManifest([drifted])))
      .toThrow(/FAQ-policy-blocked/);
  });

  test('rejects an FAQ request on the tree-shrub SERVICE (FAQ_BLOCKED_SERVICES)', () => {
    const tsFaq = {
      ...VALID_BRIEF,
      slug: '/tree-shrub/some-shrub-topic/',
      schema_types: ['Article', 'FAQPage'],
    };
    expect(() => seeder.loadManifest(writeManifest([tsFaq])))
      .toThrow(/FAQ-policy-blocked/);
  });

  test('rejects a city-suffixed slug whose manifest city is missing or mismatched', () => {
    const noCity = { ...VALID_BRIEF }; // slug ends -sarasota-fl/ …
    delete noCity.city; // …but no city field
    expect(() => seeder.loadManifest(writeManifest([noCity])))
      .toThrow(/set city to match/);
    const wrongCity = { ...VALID_BRIEF, city: 'Bradenton' };
    expect(() => seeder.loadManifest(writeManifest([wrongCity])))
      .toThrow(/set city to match/);
    expect(() => seeder.loadManifest(writeManifest([VALID_BRIEF]))).not.toThrow();
  });

  test('accepts only the explicit commercial-pest service contract with a published commercial city hub', () => {
    const commercial = {
      ...VALID_BRIEF,
      id: 'C1',
      slug: '/pest-control/commercial-observation-log/',
      service: 'commercial-pest',
      hub_link: '/commercial-pest-control-bradenton-fl/',
      byline: 'adam',
    };
    expect(() => seeder.loadManifest(writeManifest([commercial]))).not.toThrow();
    expect(() => seeder.loadManifest(writeManifest([{ ...commercial, service: 'pest' }])))
      .toThrow(/unsupported service override/);
    expect(() => seeder.loadManifest(writeManifest([{ ...commercial, hub_link: '/commercial-pest-control-fort-myers-fl/' }])))
      .toThrow(/published \/commercial-pest-control-\{served-city\}-fl\/ hub_link/);
    expect(() => seeder.loadManifest(writeManifest([{ ...commercial, slug: '/mosquito/commercial-observation-log/' }])))
      .toThrow(/requires a \/pest-control\/ blog slug/);
    const missingHub = { ...commercial };
    delete missingHub.hub_link;
    expect(() => seeder.loadManifest(writeManifest([missingHub])))
      .toThrow(/requires a published .* hub_link/);
    const hubWithoutService = { ...commercial };
    delete hubWithoutService.service;
    expect(() => seeder.loadManifest(writeManifest([hubWithoutService])))
      .toThrow(/hub_link is supported only with service "commercial-pest"/);
  });
});

describe('category-seed-seeder: rows', () => {
  test('rowForBrief builds an operator-pinned, category-tagged HUB row', () => {
    const m = seeder.loadManifest();
    const now = new Date('2026-07-28T12:00:00Z');
    const row = seeder._internals.rowForBrief(m.briefs[0], m, { now });
    expect(row.bucket).toBe('operator_intercept'); // inherits router pin + serp/gsc exemptions + runner skipSerp
    expect(row.city).toBeNull(); // facts gate "not applicable" — locality rides the outline
    expect(['lawn', 'tree-shrub']).toContain(row.service);
    expect(row.score).toBe(seeder._internals.DEFAULT_SCORE);
    expect(row.dedupe_key).toBe(`catseed:v1:${m.briefs[0].id}`);
    expect(row.signal_metadata.operator_pinned).toBe(true);
    expect(row.signal_metadata.category_seed).toBe(true);
    // Hub-only by construction: no spoke flags, no target_sites.
    expect(row.signal_metadata.spoke_seed).toBeUndefined();
    expect(row.signal_metadata.target_sites).toBeUndefined();
    expect(row.signal_metadata.category_brief.id).toBe(m.briefs[0].id);
  });

  test('windows become midnight-ET available_at with expiry 45 days after activation', () => {
    const m = seeder.loadManifest();
    const now = new Date('2026-07-28T12:00:00Z');
    const brief = m.briefs.find((b) => b.window === '2026-11-19');
    const row = seeder._internals.rowForBrief(brief, m, { now });
    expect(row.available_at).toBeInstanceOf(Date);
    expect(row.available_at.getTime()).toBeGreaterThan(now.getTime());
    expect(row.expires_at.getTime() - row.available_at.getTime()).toBe(45 * 86400_000);
    expect(row.status).toBe('pending');
  });

  test('seeding after a window has elapsed anchors expiry on NOW, not the past window', () => {
    // Otherwise a late first-seed / re-seed creates a pending row that
    // expireStale() sweeps away immediately.
    const m = seeder.loadManifest();
    const brief = m.briefs.find((b) => b.window === '2026-08-03');
    const lateNow = new Date('2026-12-01T12:00:00Z');
    const row = seeder._internals.rowForBrief(brief, m, { now: lateNow });
    expect(row.available_at.getTime()).toBeLessThan(lateNow.getTime()); // window already open
    expect(row.expires_at.getTime()).toBe(lateNow.getTime() + 45 * 86400_000);
  });

  test('a spoke-seed row is NOT a category seed and vice versa', () => {
    const spokeRow = { signal_metadata: { operator_pinned: true, spoke_seed: true } };
    const catRow = { signal_metadata: { operator_pinned: true, category_seed: true } };
    expect(seeder.isCategorySeed(spokeRow)).toBe(false);
    expect(seeder.isCategorySeed(catRow)).toBe(true);
    const spokeSeeder = require('../services/content/spoke-seed-seeder');
    expect(spokeSeeder.isSpokeSeed(catRow)).toBe(false);
  });
});

describe('category-seed-seeder: overlay', () => {
  function overlayFor(brief, { requiredSections = [], schemaTypes = [] } = {}) {
    const m = seeder.loadManifest();
    const payload = brief || m.briefs[0];
    const opportunity = seeder._internals.rowForBrief(payload, m, { now: new Date('2026-07-28T12:00:00Z') });
    return seeder.buildCategoryOverlay({ opportunity, pageType: 'supporting-blog', requiredSections, schemaTypes });
  }

  test('outline becomes the required-sections plan; schema gains Article + BreadcrumbList', () => {
    const m = seeder.loadManifest();
    const brief = m.briefs[0];
    const overlay = overlayFor(brief, { requiredSections: ['intro', 'faq section'] });
    for (const section of brief.outline) expect(overlay.required_sections).toContain(section);
    expect(overlay.schema_types).toContain('Article');
    expect(overlay.schema_types).toContain('BreadcrumbList');
    expect(overlay.operator_brief.category_seed).toBe(true);
    expect(overlay.operator_brief.slug).toBe(brief.slug);
    expect(overlay.operator_brief).not.toHaveProperty('hub_link');
  });

  test('image_avoid flows into operator_brief as trimmed strings (the publisher feeds it to every image prompt); absent → []', () => {
    const m = seeder.loadManifest();
    const withAvoid = { ...m.briefs[0], image_avoid: [' irrigation repair scenes ', '', 'a competitor truck'] };
    expect(overlayFor(withAvoid).operator_brief.image_avoid).toEqual(['irrigation repair scenes', 'a competitor truck']);
    expect(overlayFor(m.briefs[0]).operator_brief.image_avoid).toEqual([]);
  });

  test('binding instructions carry the informational-lane rule, verify notes, and relative CTAs', () => {
    const overlay = overlayFor();
    const joined = overlay.operator_brief.binding_instructions.join('\n');
    expect(joined).toMatch(/no near-me phrasing/i);
    // The CTA exemption must ride WITH the ban — a blanket transactional ban
    // contradicts the publish gate's required conversion CTA and dead-ends
    // every post at the zero-P1 canary.
    expect(joined).toMatch(/EXCEPTION: the required conversion CTAs .* are MANDATORY/);
    expect(joined).toMatch(/VERIFY BEFORE WRITING/);
    expect(joined).toMatch(/RELATIVE on-site path/);
    // Lawn/tree-shrub have no calculator flow — pricing questions route to
    // /contact/, never /pest-control-calculator/.
    expect(joined).toMatch(/direct readers to \/contact\//);
    expect(joined).not.toMatch(/link to \/pest-control-calculator/);
  });

  test('a city-specific brief threads its city into operator_brief.city and the locality instruction', () => {
    const m = seeder.loadManifest();
    const cityBrief = m.briefs.find((b) => b.city === 'Sarasota');
    const overlay = overlayFor(cityBrief);
    expect(overlay.operator_brief.city).toBe('Sarasota');
    const joined = overlay.operator_brief.binding_instructions.join('\n');
    expect(joined).toMatch(/this is a Sarasota post/);
    expect(joined).toMatch(/mention Sarasota by name at least twice/);
    const regional = m.briefs.find((b) => !b.city);
    const regionalOverlay = overlayFor(regional);
    expect(regionalOverlay.operator_brief.city).toBeNull();
    expect(regionalOverlay.operator_brief.binding_instructions.join('\n')).toMatch(/at least two of our SWFL cities/);
  });

  test('a blocked-service payload (tree-shrub) can never emerge with an FAQ, even from an unvalidated row', () => {
    // Guards rows seeded from an older/edited manifest that loadManifest
    // never saw: the overlay itself must strip the FAQ and pin
    // faq_required=false so the operator-intercept FAQ exemption can't fire.
    const payload = {
      ...VALID_BRIEF,
      id: 'TX',
      slug: '/tree-shrub/some-topic/',
      schema_types: ['Article', 'FAQPage'],
      outline: ['Section one', 'FAQ: common questions'],
    };
    const opportunity = {
      bucket: 'operator_intercept',
      service: 'tree-shrub',
      signal_metadata: { operator_pinned: true, category_seed: true, category_brief: payload, cta_codes: {} },
    };
    const overlay = seeder.buildCategoryOverlay({ opportunity, pageType: 'supporting-blog', requiredSections: ['faq section'], schemaTypes: [] });
    expect(overlay.operator_brief.faq_required).toBe(false);
    expect(overlay.schema_types).not.toContain('FAQPage');
    expect(overlay.operator_brief.schema_types).not.toContain('FAQPage');
    expect(overlay.required_sections.join(' ')).not.toMatch(/faq section/);
    expect(overlay.operator_brief.binding_instructions.join('\n')).toMatch(/FAQ-policy-blocked/);
  });

  test('sources split: URLs become required_sources, directives become source_notes', () => {
    const overlay = overlayFor();
    expect(overlay.operator_brief.required_sources.every((s) => /^https?:\/\//.test(s))).toBe(true);
    expect(overlay.operator_brief.source_notes.length).toBeGreaterThan(0);
    expect(overlay.operator_brief.source_notes.every((s) => !/^https?:\/\//.test(s))).toBe(true);
  });

  test('returns null for a non-category-seed opportunity', () => {
    expect(seeder.buildCategoryOverlay({ opportunity: { signal_metadata: { spoke_seed: true } }, pageType: 'supporting-blog' })).toBeNull();
  });
});

describe('content-brief-builder: overlay precedence', () => {
  test('a category seed never routes to the spoke or intercept overlay', () => {
    // The dispatch in content-brief-builder is: spoke → category → intercept.
    // A category seed shares the operator_intercept bucket (so
    // isOperatorIntercept() is true), which without the category branch would
    // wrongly apply the competitor-comparison overlay.
    const interceptSeeder = require('../services/content/intercept-brief-seeder');
    const m = seeder.loadManifest();
    const row = seeder._internals.rowForBrief(m.briefs[0], m, { now: new Date('2026-07-28T12:00:00Z') });
    expect(interceptSeeder.isOperatorIntercept(row)).toBe(true); // shares the pinned bucket
    expect(seeder.isCategorySeed(row)).toBe(true); // …but the builder branches here first
    // The intercept overlay keys on intercept_brief and returns null for us —
    // belt and suspenders on top of the dispatch order.
    expect(interceptSeeder.buildOperatorOverlay({ opportunity: row, pageType: 'supporting-blog' })).toBeNull();
    const src = fs.readFileSync(path.join(__dirname, '../services/content/content-brief-builder.js'), 'utf8');
    const spokeIdx = src.indexOf('spokeSeeder.isSpokeSeed(opportunity)\n      ? spokeSeeder.buildSpokeOverlay');
    const catIdx = src.indexOf('categorySeeder.isCategorySeed(opportunity)');
    const interceptIdx = src.indexOf('!spokeOverlay && !categoryOverlay && interceptSeeder.isOperatorIntercept(opportunity)');
    expect(spokeIdx).toBeGreaterThan(-1);
    expect(catIdx).toBeGreaterThan(spokeIdx);
    expect(interceptIdx).toBeGreaterThan(catIdx);
  });
});

describe('shipped-manifest content rules', () => {
  test('no shipped brief uses a calculator CTA (lawn/tree-shrub have no calculator flow) and none requests an FAQ on tree-shrub', () => {
    const m = seeder.loadManifest();
    for (const b of m.briefs) {
      expect(b.cta).not.toContain('CALC');
      if (seeder._internals.serviceForBrief(b) === 'tree-shrub') {
        expect(seeder._internals.briefRequestsFaq(b)).toBe(false);
      }
    }
    expect(Object.keys(m.cta_codes).sort()).toEqual(['CONTACT', 'QUOTE']);
  });

  test('tree-shrub briefs all carry the no-service-scope-claims verify note', () => {
    const m = seeder.loadManifest();
    const ts = m.briefs.filter((b) => seeder._internals.serviceForBrief(b) === 'tree-shrub');
    for (const b of ts) {
      const joined = b.verify_notes.join(' ');
      expect(joined).toMatch(/facts bank is unverified|no claims about our service/i);
    }
  });

  test('no fertilizer-application topic activates inside the Jun 1 – Sep 30 restricted season', () => {
    // Content ABOUT the restricted season is fine any time; briefs that direct
    // N/P application timing (the October fertilization brief) must activate
    // on/after Oct 1.
    const m = seeder.loadManifest();
    const fertBriefs = m.briefs.filter((b) => /fertiliz/i.test(`${b.slug} ${b.working_title}`));
    expect(fertBriefs.length).toBeGreaterThan(0);
    for (const b of fertBriefs) {
      const [, month, day] = b.window.split('-').map(Number);
      const inBlackout = (month > 6 || (month === 6 && day >= 1)) && (month < 10);
      expect(inBlackout).toBe(false);
    }
  });

  test('pest-ID briefs are identification-first with a sourced interesting-facts section and no FAQ on blocked pests', () => {
    const m = seeder.loadManifest();
    const pestId = m.briefs.filter((b) => /^P\d+$/.test(b.id));
    expect(pestId.length).toBe(12);
    for (const b of pestId) {
      const outline = b.outline.join(' ');
      expect(outline).toMatch(/interesting facts/i);
      expect(outline).toMatch(/UF\/IFAS/);
      expect(b.verify_notes.join(' ')).toMatch(/Identification-first/);
      if (seeder._internals.blockedTopicIdFor(b)) {
        expect(seeder._internals.briefRequestsFaq(b)).toBe(false);
      }
    }
  });

  test('list-shaped briefs carry the citable-listicle architecture in their outlines', () => {
    const m = seeder.loadManifest();
    const listicles = m.briefs.filter((b) => /^\d+ /.test(b.working_title));
    expect(listicles.length).toBeGreaterThanOrEqual(3);
    for (const b of listicles) {
      const joined = b.outline.join(' ');
      expect(joined).toMatch(/quick answer/i);
      expect(joined).toMatch(/how we chose/i);
      expect(joined).toMatch(/last updated/i);
    }
  });
});


describe('manifest framing (PR #3549 topic-targeting gate)', () => {
  test('every curated brief\'s pinned title and slug pass the framing gate strictly — the runner would otherwise skip the row at step 2d', () => {
    const fs = require('fs');
    const path = require('path');
    const gate = require('../services/content/topic-targeting-gate');
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'category-seed-topics-v1.json'), 'utf8'));
    const failures = [];
    for (const brief of manifest.briefs) {
      for (const [where, text] of [['working_title', brief.working_title], ['slug', gate._internals.slugWords(brief.slug)]]) {
        const reason = gate.geoBlockReason(String(text || ''));
        if (reason) failures.push(`${brief.id} ${where}: ${reason} — ${text}`);
      }
    }
    expect(failures).toEqual([]);
  });
});


// ── affiliate pilot briefs (owner monetization pilot 2026-08-31) ──────

describe('category-seed-seeder: affiliate_products (pilot briefs)', () => {
  const affiliate = (over = {}) => ({ ...VALID_BRIEF, id: 'AF1', slug: '/lawn-care/affiliate-test-sarasota-fl/', affiliate_products: [{ product_id: 'acurite-glass-rain-gauge', placement: 'primary-rec', anchor: 'a glass rain gauge', section: 'the reading section' }], ...over });

  test('a valid product list seeds and rides the overlay verbatim with binding lines', () => {
    const manifest = seeder.loadManifest(writeManifest([affiliate()]));
    const row = seeder._internals.rowForBrief(manifest.briefs[0], manifest);
    const overlay = seeder.buildCategoryOverlay({ opportunity: { signal_metadata: row.signal_metadata }, pageType: 'supporting-blog', requiredSections: [], schemaTypes: [] });
    expect(overlay.operator_brief.affiliate_products).toEqual([{ product_id: 'acurite-glass-rain-gauge', placement: 'primary-rec', anchor: 'a glass rain gauge', section: 'the reading section' }]);
    const joined = overlay.operator_brief.binding_instructions.join('\n');
    expect(joined).toMatch(/AFFILIATE PRODUCTS \(binding/);
    expect(joined).toContain('<AffiliateLink product="acurite-glass-rain-gauge" placement="primary-rec">a glass rain gauge</AffiliateLink>');
    expect(joined).toMatch(/disclosure to \{ "type": "affiliate" \}/);
    expect(joined).toMatch(/BEFORE the first affiliate link/);
  });

  test('a brief without affiliate_products carries none and no affiliate binding line', () => {
    const manifest = seeder.loadManifest(writeManifest([VALID_BRIEF]));
    const row = seeder._internals.rowForBrief(manifest.briefs[0], manifest);
    const overlay = seeder.buildCategoryOverlay({ opportunity: { signal_metadata: row.signal_metadata }, pageType: 'supporting-blog' });
    expect(overlay.operator_brief.affiliate_products).toEqual([]);
    expect(overlay.operator_brief.binding_instructions.join('\n')).not.toMatch(/AFFILIATE/);
  });

  test('rejects an unknown product, an unlisted placement, a missing anchor, a duplicate, and more than three', () => {
    expect(() => seeder.loadManifest(writeManifest([affiliate({ affiliate_products: [{ product_id: 'no-such-product', placement: 'primary-rec', anchor: 'x' }] })]))).toThrow(/unknown affiliate product "no-such-product"/);
    expect(() => seeder.loadManifest(writeManifest([affiliate({ affiliate_products: [{ product_id: 'acurite-glass-rain-gauge', placement: 'sidebar', anchor: 'x' }] })]))).toThrow(/does not allow placement "sidebar"/);
    expect(() => seeder.loadManifest(writeManifest([affiliate({ affiliate_products: [{ product_id: 'acurite-glass-rain-gauge', placement: 'primary-rec' }] })]))).toThrow(/non-empty anchor/);
    expect(() => seeder.loadManifest(writeManifest([affiliate({ affiliate_products: [{ product_id: 'acurite-glass-rain-gauge', placement: 'primary-rec', anchor: 'a' }, { product_id: 'acurite-glass-rain-gauge', placement: 'alt-rec', anchor: 'b' }] })]))).toThrow(/listed twice/);
    const four = ['acurite-glass-rain-gauge', 'xlux-soil-moisture-meter', 'orbit-sprinkler-catch-cups', 'stuff-it-copper-mesh'].map((id) => ({ product_id: id, placement: 'primary-rec', anchor: id }));
    expect(() => seeder.loadManifest(writeManifest([affiliate({ affiliate_products: four })]))).toThrow(/at most 3/);
    expect(() => seeder.loadManifest(writeManifest([affiliate({ affiliate_products: [] })]))).toThrow(/at most 3/);
  });

  test('the shipped affiliate pilot manifest loads: five hub posts, every product an active registry row, ≤3 per post, unique slugs', () => {
    const file = path.join(__dirname, '../data/affiliate-pilot-briefs-v1.json');
    const manifest = seeder.loadManifest(file);
    expect(manifest.briefs).toHaveLength(5);
    const { productIndex } = require('../../packages/affiliate-registry');
    const idx = productIndex();
    for (const b of manifest.briefs) {
      expect(b.action).toBe('new_supporting_blog');
      expect(Array.isArray(b.affiliate_products) && b.affiliate_products.length >= 1 && b.affiliate_products.length <= 3).toBe(true);
      for (const p of b.affiliate_products) expect(idx.get(p.product_id)?.state).toBe('active');
      expect(b.window).toBe('immediate');
    }
    expect(new Set(manifest.briefs.map((b) => b.slug)).size).toBe(5);
    // Composition: 2 prevention (pest exclusion), 2 measurement, 1 field-tool — five distinct products.
    // AP05 (catch cups, Parrish) left the set 2026-11-06: a live post owns its topic.
    expect(new Set(manifest.briefs.flatMap((b) => b.affiliate_products.map((p) => p.product_id))).size).toBe(5);
    expect(manifest.briefs.map((b) => b.id)).not.toContain('AP05');
  });

  // The 2026-09-29/30 lawn drafts failed hub_link_present twice each: a
  // lawn post has no hub page, so the check wants the brief city's own lawn
  // page, and the briefs never named it.
  test.each([
    ['AP03', '/lawn-care-venice-fl/'],
    ['AP04', '/lawn-care-lakewood-ranch-fl/'],
  ])('lawn pilot brief %s requires %s, and a draft linking it passes hub_link_present', (id, route) => {
    const manifest = seeder.loadManifest(path.join(__dirname, '../data/affiliate-pilot-briefs-v1.json'));
    const { checkHubLinkPresent } = require('../services/content/content-quality-gate')._internals;
    const brief = composeSeedBrief(manifest, id);
    expect(brief.internal_links_to_add).toContain(route);
    expect(checkHubLinkPresent({ body: `Ask about [lawn care](${route}).` }, brief)).toEqual({ ok: true });
    expect(checkHubLinkPresent({ body: 'Questions? [Contact us](/contact/).' }, brief)).toEqual({ ok: false, reason: 'no_hub_link_found' });
  });
});


describe('regional service-diversity manifest', () => {
  const manifest = seeder.loadManifest(path.join(__dirname, '../data/service-diversity-briefs-20260924.json'));
  const { checkHubLinkPresent } = require('../services/content/content-quality-gate')._internals;

  const composeBrief = (id) => composeSeedBrief(manifest, id);

  test.each([
    ['BG01', '/tree-and-shrub-care-bradenton-fl/'],
    ['BG03', '/lawn-care-bradenton-fl/'],
    ['BG04', '/tree-and-shrub-care-bradenton-fl/'],
  ])('%s composes a real served-city service link and passes hub_link_present', (id, route) => {
    const brief = composeBrief(id);
    expect(brief.city).toBeNull();
    expect(brief.internal_links_to_add).toContain(route);
    const writerBody = brief.internal_links_to_add.map((href) => `[required link](${href})`).join('\n');
    expect(checkHubLinkPresent({ body: writerBody }, brief)).toEqual({ ok: true });
    expect(brief.voice_constraints.operator_brief.binding_instructions.join(' ')).toContain('Southwest-Florida-regional');
  });

  test('BG06 composes through the commercial service contract without residential pest links', () => {
    const brief = composeBrief('BG06');
    const commercialHub = '/commercial-pest-control-bradenton-fl/';
    expect(brief.service).toBe('commercial-pest');
    expect(brief.internal_links_to_add).toEqual([commercialHub, '/contact/']);
    expect(brief.voice_constraints.operator_brief.hub_link).toBe(commercialHub);
    const writerBody = brief.internal_links_to_add.map((href) => `[required link](${href})`).join('\n');
    expect(checkHubLinkPresent({ body: writerBody }, brief)).toEqual({ ok: true });
  });

  test('only the lawn brief carries the Augusta turf-care byline emphasis', () => {
    for (const id of ['BG01', 'BG02', 'BG04', 'BG05', 'BG06']) {
      const byline = composeBrief(id).voice_constraints.operator_brief.byline;
      expect(byline.key).toBe('adam');
      expect(byline.emphasis).toBeNull();
    }
    const lawnByline = composeBrief('BG03').voice_constraints.operator_brief.byline;
    expect(lawnByline.key).toBe('adam-augusta');
    expect(lawnByline.emphasis).toMatch(/Augusta National/);
  });

  test.each(['BG01', 'BG02', 'BG03'])('%s carries its own pinned listicle architecture', (id) => {
    const payload = manifest.briefs.find((brief) => brief.id === id);
    const opportunity = seeder._internals.rowForBrief(payload, manifest);
    const overlay = seeder.buildCategoryOverlay({ opportunity, pageType: 'supporting-blog' });
    const plan = overlay.required_sections.join(' ');
    expect(plan).toContain('first 60 words naming every list item');
    expect(plan).toContain('numbered H2 count');
    expect(plan).toContain('Last updated: [Month Year]');
    expect(plan).toContain('How we put this list together');
  });
});

// ── customer-question manifest, 2026-11-18 (CQ01-CQ12) ───────────────
// A separate manifest, like the regional one above. Seed it with
// `--file=server/data/customer-question-briefs-20261118.json`.
describe('customer-question manifest 2026-11-18', () => {
  const manifest = seeder.loadManifest(path.join(__dirname, '../data/customer-question-briefs-20261118.json'));
  const gate = require('../services/content/topic-targeting-gate');
  const { checkHubLinkPresent, checkRedactionPassed } = require('../services/content/content-quality-gate')._internals;
  const ids = manifest.briefs.map((b) => b.id);

  test('loads twelve briefs whose ids, slugs and drip windows are unique, also against the other shipped manifests', () => {
    expect(ids).toEqual(['CQ01', 'CQ02', 'CQ03', 'CQ04', 'CQ05', 'CQ06', 'CQ07', 'CQ08', 'CQ09', 'CQ10', 'CQ11', 'CQ12']);
    const windows = manifest.briefs.map((b) => b.window);
    expect(new Set(windows).size).toBe(windows.length);
    // The queue key is catseed:v1:<id>, so an id shared with another manifest
    // would overwrite that manifest's row at seed time.
    const others = [
      ...seeder.loadManifest().briefs,
      ...seeder.loadManifest(path.join(__dirname, '../data/service-diversity-briefs-20260924.json')).briefs,
    ];
    expect(ids.filter((id) => others.some((b) => b.id === id))).toEqual([]);
    const slugs = manifest.briefs.map((b) => b.slug);
    expect(slugs.filter((slug) => others.some((b) => b.slug === slug))).toEqual([]);
  });

  test('every pinned title and slug passes the framing gate, and every title passes the publish name check', () => {
    const failures = [];
    for (const brief of manifest.briefs) {
      for (const [where, text] of [['working_title', brief.working_title], ['slug', gate._internals.slugWords(brief.slug)]]) {
        const reason = gate.geoBlockReason(String(text || ''));
        if (reason) failures.push(`${brief.id} ${where}: ${reason} — ${text}`);
      }
      // The runner hands the working title to the writer as the title
      // direction; a title the name check reads as a person holds the draft.
      const named = checkRedactionPassed({ body: 'Plain text for the check. It names Sarasota once.', frontmatter: { title: brief.working_title } });
      if (!named.ok) failures.push(`${brief.id} working_title: ${named.reason} — ${brief.working_title}`);
    }
    expect(failures).toEqual([]);
  });

  // A post that is not on a blocked pest can still mention one (CQ01 covers
  // roaches after a treatment). faq_required is the operator FAQ mandate the
  // quality gate and the runner's guardrails honor, so the curated FAQ is not
  // read as an FAQ on a blocked topic.
  test('an FAQ is asked for, and composes as required, only on the seven topics clear of the FAQ-blocked pests', () => {
    const blocked = manifest.briefs.filter((b) => seeder._internals.blockedTopicIdFor(b)).map((b) => b.id);
    expect(blocked).toEqual(['CQ02', 'CQ03', 'CQ05', 'CQ07', 'CQ10']);
    const faq = manifest.briefs.filter((b) => (b.schema_types || []).includes('FAQPage')).map((b) => b.id);
    expect(faq).toEqual(['CQ01', 'CQ04', 'CQ06', 'CQ08', 'CQ09', 'CQ11', 'CQ12']);
    for (const id of ids) {
      expect([id, composeSeedBrief(manifest, id).voice_constraints.operator_brief.faq_required]).toEqual([id, faq.includes(id)]);
    }
  });

  // The manifest notes tell the writer to use each outline label (the words
  // before its first colon) and each FAQ question word for word as a heading,
  // and the outline text is the writer's binding direction. The live publish
  // name check reads two capitalized words in a heading as a person and holds
  // the draft; a phrase the publish guardrails block ("EPA approval", even
  // negated) fails it. Either one in a brief would stop every draft that
  // follows the brief.
  test('every outline heading passes the live name check, and no heading or outline direction trips the publish guardrails', () => {
    const { checkRedactionPassedAllLanes } = require('../services/content/content-quality-gate')._internals;
    const contentGuardrails = require('../services/content/content-guardrails');
    const failures = [];
    const asHeading = (heading) => `## ${heading}\n\nGuidance for homes in Sarasota and Bradenton.`;
    const nameFails = (heading) => !checkRedactionPassedAllLanes({ body: asHeading(heading), frontmatter: {} }).ok;
    const blocking = (body, service) => (contentGuardrails.evaluate({ body, frontmatter: {} }, { targetIsBlog: true, service }).findings || [])
      .filter((f) => f.severity === 'P0' || f.severity === 'P1')
      .map((f) => f.code);
    for (const brief of manifest.briefs) {
      const { service } = composeSeedBrief(manifest, brief.id);
      for (const item of brief.outline) {
        const colon = item.indexOf(':');
        const label = (colon > 0 ? item.slice(0, colon) : item).trim();
        const direction = colon > 0 ? item.slice(colon + 1) : '';
        const isFaq = /^faq$/i.test(label);
        const headings = isFaq
          ? direction.split(';').map((q) => q.trim()).filter(Boolean).map((q) => `${q.charAt(0).toUpperCase()}${q.slice(1)}?`)
          : [label];
        for (const heading of headings) {
          if (nameFails(heading)) failures.push(`${brief.id} name check: ${heading}`);
          const codes = blocking(asHeading(heading), service);
          if (codes.length) failures.push(`${brief.id} guardrails ${codes.join(',')}: ${heading}`);
        }
        if (!isFaq && direction) {
          const codes = blocking(direction.replace(/\(link [^)]*\)/g, ''), service);
          if (codes.length) failures.push(`${brief.id} guardrails ${codes.join(',')}: ${label}`);
        }
      }
    }
    expect(failures).toEqual([]);
    // Both checks are live in this test: a name in a heading still holds
    // the draft, and a banned phrase in a heading still fails it.
    expect(nameFails('What John Smith found')).toBe(true);
    expect(blocking(asHeading('Do plug-in repellers need EPA approval?'), 'pest')).toContain('REENTRY_SAFETY_CLAIM');
  });

  // CQ10's Waves section gives what the pest identifier tells a customer with
  // a honey bee wall colony: a referral to a bee removal and relocation
  // specialist, with no Waves inspection offer (pre-push audit).
  test('CQ10 gives the honey bee referral that the pest identifier gives', () => {
    const { referralFor } = require('../services/photo-id-v2/pest-engine');
    const colony = require('../data/species-catalog-v1/entries/wasps-bees.json')
      .find((entry) => entry.slug === 'honey-bee-wall-colony' && entry.service);
    expect(referralFor(colony)).toMatchObject({ kind: 'bee_relocation' });
    expect(referralFor(colony).text).toContain('bee removal/relocation specialist');
    const waves = manifest.briefs.find((b) => b.id === 'CQ10').outline
      .find((item) => item.startsWith('What Waves does and does not do:'));
    expect(waves).toContain('Waves refers you to a licensed bee removal and relocation specialist');
    expect(waves).not.toMatch(/inspect/i);
  });

  // Section 482.227 lists "no warranty" among a contract's options, but
  // Florida Administrative Code rule 5E-14.105(3) requires a retreatment
  // warranty on preventive treatment for new construction, so the builder
  // guide names no warranty type (pre-push audit).
  test('CQ07 names no warranty type and no longer cites section 482.227', () => {
    const b = manifest.briefs.find((brief) => brief.id === 'CQ07');
    expect([b.thesis, ...b.outline].join(' ')).not.toMatch(/warrant|guarantee|482\.227/i);
    expect(composeSeedBrief(manifest, 'CQ07').voice_constraints.operator_brief.required_sources.join(' ')).not.toContain('482.227');
    expect(b.outline.join(' ')).toContain('read what it says about retreatment and repair');
  });

  // The UF/IFAS line on frequent inspections lived in IN1397, which CQ04
  // dropped for the review's source budget; its FAQ must not still quote it.
  test('CQ04 quotes no line from a guide it no longer cites', () => {
    const b = manifest.briefs.find((brief) => brief.id === 'CQ04');
    expect(b.sources).not.toContain('https://edis.ifas.ufl.edu/publication/IN1397');
    expect(JSON.stringify(b)).not.toMatch(/inspected frequently|frequent inspections/i);
  });

  // CQ03 gives no Waves waiting time (no fetched source documents one), but a
  // cleaner still needs an endpoint: the waits for vacuuming droppings and
  // wet-mopping cabinet insides point to the prep guide the visit sent, not
  // to "right away" (pre-push audit).
  test('CQ03 gives the vacuum and wet-mop waits an endpoint', () => {
    const b = manifest.briefs.find((brief) => brief.id === 'CQ03');
    expect([b.thesis, ...b.outline].join(' ')).not.toMatch(/(?:vacuum|mop)[^;.]*right away/i);
    const cleaner = b.outline.find((item) => item.startsWith('If you have a house cleaner:'));
    expect(cleaner).toContain('show them the waiting times in your prep guide for vacuuming dead roaches and droppings and for wet-mopping the insides of cabinets');
    expect(b.verify_notes.join(' ')).toContain('give an endpoint without a number');
  });

  // The topic-ownership check reads a new post's title, slug, keywords and
  // headings, and two live posts own "Norway" there, so CQ05 names Norway
  // rats in body prose only (pre-push audit).
  test('CQ05 keeps Norway rats out of the fields the topic check reads', () => {
    const b = manifest.briefs.find((brief) => brief.id === 'CQ05');
    const labels = b.outline.map((item) => item.slice(0, item.indexOf(':')));
    expect(labels).toContain('Which rats you may see');
    expect([b.working_title, b.slug, b.primary_kw, ...b.secondary_kws, ...labels].join(' ')).not.toMatch(/norway/i);
    expect(b.verify_notes.join(' ')).toContain('Keep the words Norway rats out of the title, the meta description, every heading and the keywords');
  });

  // MedlinePlus encyclopedia pages are A.D.A.M. content. Their terms bar
  // automated extraction and any AI use without written consent, and
  // editorial review sends each source's text to a model (pre-push audit).
  test('no brief cites a MedlinePlus encyclopedia page', () => {
    const cited = ids.flatMap((id) => composeSeedBrief(manifest, id).voice_constraints.operator_brief.required_sources);
    expect(cited.length).toBeGreaterThan(0);
    expect(cited.filter((url) => /medlineplus\.gov\/ency\//i.test(url))).toEqual([]);
  });

  // Global rule 3 bans prices outright. The completion gate and the publish
  // guardrails turn a brief's ban on only for the wording they recognize
  // ("no ... prices"), and under a ban nothing is exempt, so a price framed
  // around the quote CTA still fails. "never state prices" left it off
  // (pre-push audit).
  test('every brief turns on the all-prices ban, so a price beside the quote CTA still fails', () => {
    const { detectHardcodedPrice } = require('../services/content/seo-completion-gate')._internals;
    const { findHardcodedPrice } = require('../services/content/content-guardrails');
    const { deriveSyncGuardrailOptions, OPERATOR_INTERCEPT_BUCKET } = require('../services/content/guardrail-options');
    const framed = 'Most homes pay about $123 for this; [request a pest control quote](/pest-control-quote/) for yours.';
    // Control: without a ban, the quote framing exempts this price.
    expect(findHardcodedPrice(framed, { forbidAllPrices: false })).toBeNull();
    const failures = [];
    for (const id of ids) {
      const brief = composeSeedBrief(manifest, id);
      if (deriveSyncGuardrailOptions({ bucket: OPERATOR_INTERCEPT_BUCKET, service: brief.service }, brief).forbidAllPrices !== true) failures.push(`${id} guardrails`);
      if (detectHardcodedPrice(framed, brief) !== true) failures.push(`${id} completion gate`);
    }
    expect(failures).toEqual([]);
  });

  // Every source URL is a required citation the writer is told to cite, and
  // a cited source is usually a link. A link the publish guardrails refuse
  // (an "&" or "%" in the address is UNSUPPORTED_BODY_SYNTAX) parks the
  // draft, so each one is linked here under the runner's own options.
  test('linking any required source adds no blocking guardrail finding', () => {
    const contentGuardrails = require('../services/content/content-guardrails');
    const { deriveSyncGuardrailOptions, OPERATOR_INTERCEPT_BUCKET } = require('../services/content/guardrail-options');
    const failures = [];
    const base = 'Guidance for homes in Sarasota and Bradenton.';
    const withLink = (url) => `${base} The [cited source](${url}) says so.`;
    let blockingCodes = null;
    for (const id of ids) {
      const brief = composeSeedBrief(manifest, id);
      const options = deriveSyncGuardrailOptions({ bucket: OPERATOR_INTERCEPT_BUCKET, service: brief.service }, brief);
      blockingCodes = (body) => new Set((contentGuardrails.evaluate({ body, frontmatter: {} }, options).findings || [])
        .filter((f) => f.severity === 'P0' || f.severity === 'P1')
        .map((f) => f.code));
      const before = blockingCodes(base);
      const urls = brief.voice_constraints.operator_brief.required_sources;
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) {
        const added = [...blockingCodes(withLink(url))].filter((code) => !before.has(code));
        if (added.length) failures.push(`${id} ${added.join(',')}: ${url}`);
      }
    }
    expect(failures).toEqual([]);
    // Control: the statute address form these briefs first used still parks.
    expect(blockingCodes(withLink('https://www.leg.state.fl.us/statutes/index.cfm?App_mode=Display_Statute&URL=0000-0099/0083/Sections/0083.51.html')))
      .toContain('UNSUPPORTED_BODY_SYNTAX');
  });

  // Editorial review fetches at most LIMITS.sourceUrls sources, reads only
  // HTML or plain text, and fails a draft on any source it cannot read. A
  // draft that links every required source must fit, so the review's own
  // source list is built for such a draft (pre-push audit).
  test('a draft that links every required source stays within the editorial review source limit, with no PDF source', () => {
    const { LIMITS } = require('../services/content/editorial-review-contracts');
    const { sourceUrls } = require('../services/content/editorial-evidence');
    const failures = [];
    for (const id of ids) {
      const brief = composeSeedBrief(manifest, id);
      const required = brief.voice_constraints.operator_brief.required_sources;
      const body = required.map((url, i) => `Point ${i + 1}: the [cited source](${url}) says so.`).join('\n\n');
      const urls = sourceUrls(`---\ntitle: "Draft"\n---\n\n${body}\n`, { ...brief, required_sources: required });
      expect(urls.length).toBe(new Set(required).size);
      if (urls.length > LIMITS.sourceUrls) failures.push(`${id}: ${urls.length} source URLs`);
      for (const url of urls) if (/\.pdf$|\/pdf\/?$/i.test(new URL(url).pathname)) failures.push(`${id} PDF: ${url}`);
    }
    expect(failures).toEqual([]);
  });

  // The review checks a claim only against the fetched sources, so a statute
  // section a brief cites by number must be one of its required sources
  // (pre-push audit on CQ06 and CQ07).
  test('every statute section a brief cites by number is one of its required sources', () => {
    const failures = [];
    const citing = [];
    for (const payload of manifest.briefs) {
      const text = [payload.thesis, ...payload.outline].join(' ');
      const sections = [...new Set([...text.matchAll(/\bsections? (\d{2,3}\.\d{2,4})\b/g)].map((m) => m[1]))];
      if (sections.length) citing.push(payload.id);
      const required = composeSeedBrief(manifest, payload.id).voice_constraints.operator_brief.required_sources;
      for (const section of sections) {
        // florida.public.law copies end in _<section>; the Florida Senate's pages end in /<section>.
        if (!required.some((url) => url.endsWith(`_${section}`) || url.endsWith(`/${section}`))) failures.push(`${payload.id} section ${section}`);
      }
    }
    expect(citing).toEqual(['CQ06', 'CQ07']);
    expect(failures).toEqual([]);
  });

  // A writer copies the brief's own wording into the body. "Call Poison
  // Control" reads as a person's name to the live all-lanes check (pre-push
  // audit), so CQ09 names the poison control center in lowercase.
  test('CQ09 gives its exposure line in wording the live name check accepts', () => {
    const { checkRedactionPassedAllLanes } = require('../services/content/content-quality-gate')._internals;
    const verify = composeSeedBrief(manifest, 'CQ09').voice_constraints.operator_brief.verify_notes.join(' ');
    expect(verify).toContain('your local poison control center');
    expect(verify).not.toMatch(/Poison Control/);
    const draft = (line) => ({ body: `Guidance for homes in Sarasota and Bradenton.\n\n${line}\n`, frontmatter: {} });
    expect(checkRedactionPassedAllLanes(draft('For an exposure, call your local poison control center or 911, or see a doctor.')).ok).toBe(true);
    // Control: the capitalized form holds the draft.
    expect(checkRedactionPassedAllLanes(draft('Call Poison Control or 911.')).ok).toBe(false);
  });

  // The completion gate's conversion CTA is judged on the link anchor: it
  // must ask for an estimate or quote and name the brief's own service
  // ("the contact page" does not qualify). Each Waves section names the
  // anchor and the path, so the composed brief is checked with both.
  test.each(['CQ01', 'CQ02', 'CQ03', 'CQ04', 'CQ05', 'CQ06', 'CQ07', 'CQ08', 'CQ09', 'CQ10', 'CQ11', 'CQ12'])('%s names a CTA anchor that the conversion CTA and name checks accept on its CTA path', (id) => {
    const { hasConversionCta } = require('../services/content/seo-completion-gate')._internals;
    const { checkRedactionPassedAllLanes } = require('../services/content/content-quality-gate')._internals;
    const brief = composeSeedBrief(manifest, id);
    const waves = brief.voice_constraints.operator_brief.outline.find((item) => /^What Waves does and does not do:/.test(item));
    const named = /call to action: link "([^"]+)" to (\/[a-z-]+\/)/.exec(waves || '');
    expect(named).not.toBeNull();
    const [, anchor, href] = named;
    const payload = manifest.briefs.find((b) => b.id === id);
    expect(href).toBe(payload.cta.includes('CONTACT') ? '/contact/' : '/pest-control-quote/');
    const body = `Guidance for homes in Sarasota and Bradenton.\n\n[${anchor}](${href})\n`;
    expect(hasConversionCta(body, brief)).toBe(true);
    // Control: the wording this replaced does not qualify.
    expect(hasConversionCta(`Guidance for homes in Sarasota and Bradenton.\n\n[the contact page](${href})\n`, brief)).toBe(false);
    expect(checkRedactionPassedAllLanes({ body, frontmatter: {} }).ok).toBe(true);
  });

  test.each(['CQ01', 'CQ02', 'CQ03', 'CQ04', 'CQ05', 'CQ06', 'CQ07', 'CQ08', 'CQ09', 'CQ10', 'CQ11', 'CQ12'])('%s composes as a regional post with a hub link the gate accepts, a CTA route and the series rule', (id) => {
    const brief = composeSeedBrief(manifest, id);
    expect(brief.city).toBeNull();
    const writerBody = brief.internal_links_to_add.map((href) => `[required link](${href})`).join('\n');
    expect(checkHubLinkPresent({ body: writerBody }, brief)).toEqual({ ok: true });
    const operatorBrief = brief.voice_constraints.operator_brief;
    const binding = operatorBrief.binding_instructions.join(' ');
    expect(binding).toContain('Southwest-Florida-regional');
    expect(binding).toContain('CUSTOMER-QUESTION SERIES');
    expect(operatorBrief.cta_directives.join(' ')).toMatch(/\/pest-control-quote\/|\/contact\//);
    expect(operatorBrief.outline.join(' ')).toMatch(/what waves does and does not do/i);
  });
});

// ── Waves Pest Insider fact manifest v1 (PI-<fact id>) ────────────────
// A separate manifest, like the two above. Seed it with
// `--file=server/data/pest-insider-briefs-v1.json`. Each brief gives a blog
// post to one fact in server/data/pest-insider-facts-v1.json that no post on
// the Waves blog states yet (owner 2026-11-22, "queue"). The drip windows open
// two a month; the queue has no cap for one series.
// The email links a fact to its post by copying a passage, so each brief
// requires one sentence that states the fact as the bank's quotes do.
describe('pest insider fact manifest v1', () => {
  const manifest = seeder.loadManifest(path.join(__dirname, '../data/pest-insider-briefs-v1.json'));
  const bank = require('../data/pest-insider-facts-v1.json');
  const gate = require('../services/content/topic-targeting-gate');
  const { checkHubLinkPresent, checkRedactionPassed, checkRedactionPassedAllLanes } = require('../services/content/content-quality-gate')._internals;
  const ALL = ['PI-P03', 'PI-L11', 'PI-L07', 'PI-P01', 'PI-P05', 'PI-T04', 'PI-M04', 'PI-M02', 'PI-L13'];
  const ids = manifest.briefs.map((b) => b.id);
  const byId = (id) => manifest.briefs.find((b) => b.id === id);
  const claims = (b) => [b.thesis, ...b.outline].join(' ');

  test('loads nine briefs whose drip windows open at most two a month, and whose ids, slugs and windows are unique, also against the other shipped manifests', () => {
    expect(ids).toEqual(ALL);
    const windows = manifest.briefs.map((b) => b.window);
    expect(new Set(windows).size).toBe(windows.length);
    const perMonth = {};
    for (const w of windows) perMonth[w.slice(0, 7)] = (perMonth[w.slice(0, 7)] || 0) + 1;
    expect(Object.values(perMonth).filter((n) => n > 2)).toEqual([]);
    // The queue key is catseed:v1:<id>, so an id shared with another manifest
    // would overwrite that manifest's row at seed time.
    const others = [
      ...seeder.loadManifest().briefs,
      ...seeder.loadManifest(path.join(__dirname, '../data/service-diversity-briefs-20260924.json')).briefs,
      ...seeder.loadManifest(path.join(__dirname, '../data/customer-question-briefs-20261118.json')).briefs,
      ...seeder.loadManifest(path.join(__dirname, '../data/affiliate-pilot-briefs-v1.json')).briefs,
    ];
    expect(ids.filter((id) => others.some((b) => b.id === id))).toEqual([]);
    const slugs = manifest.briefs.map((b) => b.slug);
    expect(slugs.filter((slug) => others.some((b) => b.slug === slug))).toEqual([]);
  });

  test('every brief is tied to one fact in the reviewed fact bank and requires the sentence that states it', () => {
    expect(manifest.set).toBe('pest-insider-facts-v1');
    for (const b of manifest.briefs) {
      const factId = b.id.replace(/^PI-/, '');
      expect([b.id, bank.facts.filter((f) => f.id === factId).length]).toEqual([b.id, 1]);
      expect(b.intent).toContain(`Waves Pest Insider fact ${factId} in pest-insider-facts-v1`);
      expect(b.verify_notes[0]).toContain(`(Waves Pest Insider fact ${factId})`);
      expect(b.verify_notes[0]).toMatch(/the post must contain this (sentence|passage)/);
    }
  });

  // The words below are the amounts, time words and strength of the bank's
  // quotes. A required sentence that loses one would let a post state the
  // fact differently, and the fact-to-post link would then be refused.
  test.each([
    ['PI-P03', ['typically extend out 50 feet or more', 'even 30 feet away', 'has been known to kill palms']],
    ['PI-L11', ['not the cause of it', 'shades the soil so sunlight cannot reach weed seeds']],
    ['PI-L07', ['commonly observed in Florida lawns in the spring', 'normally dissipate within a few weeks']],
    ['PI-P01', ['providing potassium to the palm', 'removes potassium from the next fronds up']],
    ['PI-P05', ['cannot survive outside a plant or an insect', 'shows symptoms and tests positive', 'removed immediately']],
    ['PI-T04', ['does not directly harm the health of the tree', 'can weaken the tree structurally', 'especially in high winds']],
    ['PI-M04', ['one-night test that UF/IFAS reported in 1997', 'about 10,000 insects', 'only eight were mosquitoes']],
    ['PI-M02', ['will only fly a few blocks in their lifetime', 'has a long flight range', 'after rains and flooding events']],
    ['PI-L13', ['encourage brown patch and gray leaf spot diseases', 'more of a problem on newly established turf', 'heavily fertilized in late summer']],
  ])('%s requires its fact with the amounts, time words and strength of the bank quotes', (id, phrases) => {
    for (const phrase of phrases) expect(byId(id).verify_notes[0]).toContain(phrase);
  });

  // The stronger version of each fact is the error the briefs exist to
  // prevent. The verify notes forbid it; the thesis and outline, which the
  // writer argues as written, must not state it themselves.
  test('no thesis or outline states the stronger version of its fact', () => {
    // P03: "have been known to kill", never a certainty.
    expect(claims(byId('PI-P03'))).not.toMatch(/\b(?:will|always) kills?\b|\bkills palms\b/i);
    // M04: the 1997 count is dated wherever it appears, and never a rate.
    for (const item of [byId('PI-M04').thesis, ...byId('PI-M04').outline].filter((text) => /10,000/.test(text))) expect(item).toContain('1997');
    expect(claims(byId('PI-M04'))).not.toMatch(/%|percent|more than 10,000|over 10,000/i);
    // M02: "a few blocks" is the only distance; no cited page gives a figure.
    expect(claims(byId('PI-M02'))).not.toMatch(/\b\d[\d,.]*\s*(?:feet|foot|ft|yards?|miles?|km|kilometers?|meters?)\b/i);
    // P05: removal is for a palm that shows symptoms AND tests positive.
    const removal = byId('PI-P05').outline.find((item) => item.startsWith('When a palm should be removed:'));
    expect(removal).toContain('shows symptoms and tests positive');
    expect(removal).toContain('do not tell readers to remove a palm because of symptoms alone');
    // T04: the tree is weakened structurally; its health is not harmed directly.
    expect(claims(byId('PI-T04'))).not.toMatch(/\bkills? (?:the|a|live|living) trees?\b|\bkills? trees\b/i);
    // L07: "normally ... within a few weeks", with no count of days or weeks.
    expect(claims(byId('PI-L07'))).not.toMatch(/\b\d+\s*(?:days?|weeks?)\b|always fades/i);
  });

  test('every pinned title and slug passes the framing gate, and every title passes the publish name check', () => {
    const failures = [];
    for (const brief of manifest.briefs) {
      for (const [where, text] of [['working_title', brief.working_title], ['slug', gate._internals.slugWords(brief.slug)]]) {
        const reason = gate.geoBlockReason(String(text || ''));
        if (reason) failures.push(`${brief.id} ${where}: ${reason} — ${text}`);
      }
      const named = checkRedactionPassed({ body: 'Plain text for the check. It names Sarasota once.', frontmatter: { title: brief.working_title } });
      if (!named.ok) failures.push(`${brief.id} working_title: ${named.reason} — ${brief.working_title}`);
    }
    expect(failures).toEqual([]);
  });

  // The name check reads two capitalized words in a row as a person. The
  // disease name is on the redactor's domain-term list as that exact pair
  // (pii-redactor.js DOMAIN_TERM_PAIRS), so the title carries the real name.
  test('PI-P05 names the disease in its title and in one heading, and the name check still holds a person name next to either word', () => {
    const b = byId('PI-P05');
    expect(b.working_title).toBe('Lethal Bronzing in Southwest Florida Palms: How It Spreads');
    const labels = b.outline.map((item) => item.slice(0, item.indexOf(':')));
    expect(labels.filter((label) => /lethal|bronzing/i.test(label))).toEqual(['What lethal bronzing is']);
    expect(b.verify_notes.join(' ')).toContain('write lethal bronzing in lowercase');
    const titleOk = (title) => checkRedactionPassed({ body: 'Plain text for the check. It names Sarasota once.', frontmatter: { title } }).ok;
    expect(titleOk(b.working_title)).toBe(true);
    // Control: only the exact pair is cleared.
    expect(titleOk('James Bronzing in Southwest Florida Palms')).toBe(false);
    expect(titleOk('Lethal Smith in Southwest Florida Palms')).toBe(false);
  });

  // The topic check (topic-targeting-gate.js) reads a rare proper noun in a
  // post's title, headings, keywords or meta description as that post's
  // subject. On 2026-11-22 two live mosquito posts own "IFAS", so the check
  // refused a mosquito brief that named UF/IFAS in its title (pre-push audit).
  // Which posts own a name is live data that a unit test cannot read: this
  // pins the manifest side.
  test('a mosquito brief names UF/IFAS in its sentences only: not in its title, a heading, an FAQ question or a keyword, and it tells the writer so', () => {
    for (const id of ['PI-M04', 'PI-M02']) {
      const b = byId(id);
      const headings = b.outline.map((item) => (/^faq:/i.test(item) ? item : item.slice(0, item.indexOf(':'))));
      const named = [b.working_title, b.primary_kw, ...b.secondary_kws, ...headings].filter((text) => /ifas/i.test(text));
      expect([id, named]).toEqual([id, []]);
      expect(b.verify_notes.join(' ')).toContain('Do not name UF/IFAS in the title, in a heading, in the meta description or in a keyword');
    }
  });

  // Tree and shrub posts are FAQ-blocked by service, and PI-T04 by its topic
  // (termites), so only the lawn and mosquito briefs carry an FAQ.
  test('an FAQ is asked for, and composes as required, only on the five lawn and mosquito topics', () => {
    const { isFaqBlockedService } = require('../services/content/content-guardrails');
    const blocked = manifest.briefs
      .filter((b) => isFaqBlockedService(composeSeedBrief(manifest, b.id).service) || seeder._internals.blockedTopicIdFor(b))
      .map((b) => b.id);
    expect(blocked).toEqual(['PI-P03', 'PI-P01', 'PI-P05', 'PI-T04']);
    const faq = manifest.briefs.filter((b) => (b.schema_types || []).includes('FAQPage')).map((b) => b.id);
    expect(faq).toEqual(['PI-L11', 'PI-L07', 'PI-M04', 'PI-M02', 'PI-L13']);
    for (const id of ids) {
      expect([id, composeSeedBrief(manifest, id).voice_constraints.operator_brief.faq_required]).toEqual([id, faq.includes(id)]);
    }
  });

  test('every outline heading passes the live name check, and no heading or outline direction trips the publish guardrails', () => {
    const contentGuardrails = require('../services/content/content-guardrails');
    const failures = [];
    const asHeading = (heading) => `## ${heading}\n\nGuidance for homes in Sarasota and Bradenton.`;
    const nameFails = (heading) => !checkRedactionPassedAllLanes({ body: asHeading(heading), frontmatter: {} }).ok;
    const blocking = (body, service) => (contentGuardrails.evaluate({ body, frontmatter: {} }, { targetIsBlog: true, service }).findings || [])
      .filter((f) => f.severity === 'P0' || f.severity === 'P1')
      .map((f) => f.code);
    for (const brief of manifest.briefs) {
      const { service } = composeSeedBrief(manifest, brief.id);
      for (const item of brief.outline) {
        const colon = item.indexOf(':');
        const label = (colon > 0 ? item.slice(0, colon) : item).trim();
        const direction = colon > 0 ? item.slice(colon + 1) : '';
        const isFaq = /^faq$/i.test(label);
        const headings = isFaq
          ? direction.split(';').map((q) => q.trim()).filter(Boolean).map((q) => `${q.charAt(0).toUpperCase()}${q.slice(1)}?`)
          : [label];
        for (const heading of headings) {
          if (nameFails(heading)) failures.push(`${brief.id} name check: ${heading}`);
          const codes = blocking(asHeading(heading), service);
          if (codes.length) failures.push(`${brief.id} guardrails ${codes.join(',')}: ${heading}`);
        }
        if (!isFaq && direction) {
          const codes = blocking(direction.replace(/\(link [^)]*\)/g, ''), service);
          if (codes.length) failures.push(`${brief.id} guardrails ${codes.join(',')}: ${label}`);
        }
      }
    }
    expect(failures).toEqual([]);
    // Control: a name in a heading still holds the draft.
    expect(nameFails('What John Smith found')).toBe(true);
  });

  // A writer copies the brief's own wording into the body, and the live
  // check reads two capitalized words in a row as a person. The sources name
  // two cities and a former disease name that it would hold a draft on, so
  // the briefs leave them out.
  test('no thesis, outline text, source note or verify note has a capitalized pair that the live name check reads as a person', () => {
    const draft = (text) => ({ body: `Guidance for homes in Sarasota and Bradenton.\n\n${text}\n`, frontmatter: {} });
    const held = (text) => {
      const result = checkRedactionPassedAllLanes(draft(text));
      return !result.ok && result.reason !== 'pii_confidence_low';
    };
    const failures = [];
    for (const b of manifest.briefs) {
      const prose = [b.thesis, ...b.outline, ...b.sources.filter((s) => !/^https?:\/\//.test(s)), ...b.verify_notes];
      prose.forEach((text, i) => { if (held(text)) failures.push(`${b.id} text ${i + 1}: ${text.slice(0, 80)}`); });
    }
    expect(failures).toEqual([]);
    // Control: the city of the research center behind PI-P03 holds a draft.
    expect(held('The trials were run at a research center in Fort Lauderdale.')).toBe(true);
  });

  test('no brief cites a MedlinePlus encyclopedia page', () => {
    const cited = ids.flatMap((id) => composeSeedBrief(manifest, id).voice_constraints.operator_brief.required_sources);
    expect(cited.length).toBeGreaterThan(0);
    expect(cited.filter((url) => /medlineplus\.gov\/ency\//i.test(url))).toEqual([]);
  });

  test('every brief turns on the all-prices ban, so a price beside the quote CTA still fails', () => {
    const { detectHardcodedPrice } = require('../services/content/seo-completion-gate')._internals;
    const { deriveSyncGuardrailOptions, OPERATOR_INTERCEPT_BUCKET } = require('../services/content/guardrail-options');
    const framed = 'Most homes pay about $123 for this; [request a pest control quote](/pest-control-quote/) for yours.';
    const failures = [];
    for (const id of ids) {
      const brief = composeSeedBrief(manifest, id);
      if (deriveSyncGuardrailOptions({ bucket: OPERATOR_INTERCEPT_BUCKET, service: brief.service }, brief).forbidAllPrices !== true) failures.push(`${id} guardrails`);
      if (detectHardcodedPrice(framed, brief) !== true) failures.push(`${id} completion gate`);
    }
    expect(failures).toEqual([]);
  });

  test('linking any required source adds no blocking guardrail finding', () => {
    const contentGuardrails = require('../services/content/content-guardrails');
    const { deriveSyncGuardrailOptions, OPERATOR_INTERCEPT_BUCKET } = require('../services/content/guardrail-options');
    const failures = [];
    const base = 'Guidance for homes in Sarasota and Bradenton.';
    const withLink = (url) => `${base} The [cited source](${url}) says so.`;
    for (const id of ids) {
      const brief = composeSeedBrief(manifest, id);
      const options = deriveSyncGuardrailOptions({ bucket: OPERATOR_INTERCEPT_BUCKET, service: brief.service }, brief);
      const blockingCodes = (body) => new Set((contentGuardrails.evaluate({ body, frontmatter: {} }, options).findings || [])
        .filter((f) => f.severity === 'P0' || f.severity === 'P1')
        .map((f) => f.code));
      const before = blockingCodes(base);
      const urls = brief.voice_constraints.operator_brief.required_sources;
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) {
        const added = [...blockingCodes(withLink(url))].filter((code) => !before.has(code));
        if (added.length) failures.push(`${id} ${added.join(',')}: ${url}`);
      }
    }
    expect(failures).toEqual([]);
  });

  // Editorial review reads only HTML or plain text and fails a draft on a
  // source it cannot read. It reads LIMITS.sourceChars of each source and
  // LIMITS.totalSourceChars in all, so a brief cites no more sources than
  // the total can hold in full: a source read short could hide the one
  // statement the post's fact rests on.
  test('a draft that links every required source stays within the editorial review source and text limits, with no PDF source', () => {
    const { LIMITS } = require('../services/content/editorial-review-contracts');
    const { sourceUrls } = require('../services/content/editorial-evidence');
    const mostSources = Math.min(LIMITS.sourceUrls, Math.floor(LIMITS.totalSourceChars / LIMITS.sourceChars));
    const failures = [];
    for (const id of ids) {
      const brief = composeSeedBrief(manifest, id);
      const required = brief.voice_constraints.operator_brief.required_sources;
      const body = required.map((url, i) => `Point ${i + 1}: the [cited source](${url}) says so.`).join('\n\n');
      const urls = sourceUrls(`---\ntitle: "Draft"\n---\n\n${body}\n`, { ...brief, required_sources: required });
      expect(urls.length).toBe(new Set(required).size);
      if (urls.length > mostSources) failures.push(`${id}: ${urls.length} source URLs`);
      for (const url of urls) if (/\.pdf$|\/pdf\/?$/i.test(new URL(url).pathname)) failures.push(`${id} PDF: ${url}`);
    }
    expect(failures).toEqual([]);
  });

  test.each(ALL)('%s names a CTA anchor that the conversion CTA and name checks accept on its CTA path', (id) => {
    const { hasConversionCta } = require('../services/content/seo-completion-gate')._internals;
    const brief = composeSeedBrief(manifest, id);
    const waves = brief.voice_constraints.operator_brief.outline.find((item) => /^What Waves does and does not do:/.test(item));
    const named = /call to action: link "([^"]+)" to (\/[a-z-]+\/)/.exec(waves || '');
    expect(named).not.toBeNull();
    const [, anchor, href] = named;
    expect(href).toBe(byId(id).cta.includes('CONTACT') ? '/contact/' : '/pest-control-quote/');
    const body = `Guidance for homes in Sarasota and Bradenton.\n\n[${anchor}](${href})\n`;
    expect(hasConversionCta(body, brief)).toBe(true);
    // Control: wording that names no estimate or quote does not qualify.
    expect(hasConversionCta(`Guidance for homes in Sarasota and Bradenton.\n\n[the contact page](${href})\n`, brief)).toBe(false);
    expect(checkRedactionPassedAllLanes({ body, frontmatter: {} }).ok).toBe(true);
  });

  test.each(ALL)('%s composes as a regional post with a hub link the gate accepts, a CTA route and the series rule', (id) => {
    const brief = composeSeedBrief(manifest, id);
    expect(brief.city).toBeNull();
    const writerBody = brief.internal_links_to_add.map((href) => `[required link](${href})`).join('\n');
    expect(checkHubLinkPresent({ body: writerBody }, brief)).toEqual({ ok: true });
    const operatorBrief = brief.voice_constraints.operator_brief;
    const binding = operatorBrief.binding_instructions.join(' ');
    expect(binding).toContain('Southwest-Florida-regional');
    expect(binding).toContain('WAVES PEST INSIDER SERIES');
    expect(operatorBrief.cta_directives.join(' ')).toMatch(/\/pest-control-quote\/|\/contact\//);
    expect(operatorBrief.outline.join(' ')).toMatch(/what waves does and does not do/i);
  });
});
