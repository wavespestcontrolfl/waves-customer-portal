jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config', () => ({ s3: {} }));

const gbpService = require('../services/google-business');
const { determineLeadSource } = require('../services/lead-source-classify');
const {
  postToGBP,
  gbpLocationIdFromUrl,
  pickGbpServicePath,
  resolveGbpCtaUrl,
  GBP_SERVICE_PAGES_BY_LOCATION,
} = require('../services/social-media');

describe('gbpLocationIdFromUrl', () => {
  test('maps city-specific hub URLs to their owning GBP location', () => {
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/lawn-care/salt-tolerant-grass-coastal-venice-fl')).toBe('venice');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/lawn-care/rust-fungus-lawn-north-port-fl')).toBe('venice');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/lawn-care/soil-moisture-meter-overwatering-lawn-lakewood-ranch-fl')).toBe('bradenton');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/pest-control/door-sweep-stops-ants-roaches-bradenton-fl')).toBe('bradenton');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/tree-shrub/crape-myrtle-powdery-mildew-parrish-fl')).toBe('parrish');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/rodent-control-sarasota-fl/')).toBe('sarasota');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/pest-control-university-park-fl/')).toBe('bradenton');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/termite-control-port-charlotte-fl/')).toBe('venice');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/venice-pest-control/')).toBe('venice');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/sarasota-lawn-aeration/')).toBe('sarasota');
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/pest-control/ghost-ant-control-sarasota/')).toBe('sarasota');
  });

  test('returns null for city-agnostic or invalid URLs', () => {
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/pest-control/what-odor-do-mice-hate')).toBeNull();
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/pests/palmetto-bugs')).toBeNull();
    expect(gbpLocationIdFromUrl('https://example.com/pest-control-venice-fl/')).toBeNull();
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/pest-control-reviews/')).toBeNull();
    expect(gbpLocationIdFromUrl('https://www.wavespestcontrol.com/book/')).toBeNull();
    expect(gbpLocationIdFromUrl('')).toBeNull();
    expect(gbpLocationIdFromUrl('not-a-url')).toBeNull();
  });
});

describe('resolveGbpCtaUrl', () => {
  const fixedDate = new Date('2026-11-28T15:00:00Z');

  test('never falls back to the bare homepage for missing, root, or non-hub links', () => {
    for (const badLink of [null, '', '   ', 'https://www.wavespestcontrol.com', 'https://www.wavespestcontrol.com/', 'https://sarasotaflpestcontrol.com/rodent-control/', 'http://www.wavespestcontrol.com/book/']) {
      const resolved = new URL(resolveGbpCtaUrl('sarasota', badLink, 'General seasonal tip', fixedDate));
      expect(resolved.origin).toBe('https://www.wavespestcontrol.com');
      expect(resolved.pathname).not.toBe('/');
      expect(resolved.pathname).toMatch(/sarasota-fl\/$/);
      expect(resolved.searchParams.get('utm_source')).toBe('gbp');
      expect(resolved.searchParams.get('utm_medium')).toBe('post');
      expect(resolved.searchParams.get('utm_campaign')).toBe('sarasota');
      expect(resolved.searchParams.get('utm_content')).toBe('sarasota-profile');
    }
  });

  test('replaces cross-city blog links with the posting profile own city service page', () => {
    const lwr = new URL(resolveGbpCtaUrl(
      'bradenton',
      'https://www.wavespestcontrol.com/lawn-care/salt-tolerant-grass-coastal-venice-fl',
      'Lakewood Ranch irrigation and lawn care tips',
      fixedDate,
    ));
    expect(lwr.pathname).toBe('/lawn-care-lakewood-ranch-fl/');
    expect(lwr.searchParams.get('utm_campaign')).toBe('bradenton');
    expect(lwr.searchParams.get('utm_content')).toBe('bradenton-profile');

    const venice = new URL(resolveGbpCtaUrl(
      'venice',
      'https://www.wavespestcontrol.com/lawn-care/soil-moisture-meter-overwatering-lawn-lakewood-ranch-fl',
      'Got a soil moisture meter for your Venice lawn?',
      fixedDate,
    ));
    expect(venice.pathname).toBe('/lawn-care-venice-fl/');
    expect(venice.searchParams.get('utm_campaign')).toBe('venice');

    const parrish = new URL(resolveGbpCtaUrl(
      'parrish',
      'https://www.wavespestcontrol.com/lawn-care/rust-fungus-lawn-north-port-fl',
      'Shoes coming back orange after you mow in Parrish? Rust fungus alert.',
      fixedDate,
    ));
    expect(parrish.pathname).toBe('/lawn-care-parrish-fl/');
    expect(parrish.searchParams.get('utm_campaign')).toBe('parrish');
  });

  test('preserves same-city and city-agnostic hub links while adding GBP post UTMs', () => {
    const sameCity = new URL(resolveGbpCtaUrl(
      'parrish',
      'https://www.wavespestcontrol.com/tree-shrub/crape-myrtle-powdery-mildew-parrish-fl',
      'Crape myrtle powdery mildew in Parrish',
      fixedDate,
    ));
    expect(sameCity.pathname).toBe('/tree-shrub/crape-myrtle-powdery-mildew-parrish-fl');
    expect(sameCity.searchParams.get('utm_source')).toBe('gbp');
    expect(sameCity.searchParams.get('utm_medium')).toBe('post');
    expect(sameCity.searchParams.get('utm_campaign')).toBe('parrish');
    expect(sameCity.searchParams.get('utm_content')).toBe('parrish-profile');

    const agnostic = new URL(resolveGbpCtaUrl(
      'venice',
      'https://www.wavespestcontrol.com/pest-control/what-odor-do-mice-hate',
      'Trying peppermint oil for mice in Venice',
      fixedDate,
    ));
    expect(agnostic.pathname).toBe('/pest-control/what-odor-do-mice-hate');
    expect(agnostic.searchParams.get('utm_campaign')).toBe('venice');
  });

  test('matches topic keywords to verified city service pages and rotates when generic', () => {
    expect(pickGbpServicePath('bradenton', 'Hearing roof rats in your attic', fixedDate)).toBe('/rodent-control-lakewood-ranch-fl/');
    expect(pickGbpServicePath('sarasota', 'Subterranean termite swarmers spotted', fixedDate)).toBe('/termite-control-sarasota-fl/');
    expect(pickGbpServicePath('venice', 'Chinch bugs browning St. Augustine', fixedDate)).toBe('/lawn-care-venice-fl/');
    expect(pickGbpServicePath('parrish', 'Mosquitoes around the lanai', fixedDate)).toBe('/mosquito-control-parrish-fl/');
    // Offices without a dedicated mosquito page fall back to their local pest page, never lawn care.
    expect(pickGbpServicePath('sarasota', 'Mosquitoes around the lanai', fixedDate)).toBe('/pest-control-sarasota-fl/');
    expect(pickGbpServicePath('venice', 'Mosquitoes around the lanai', fixedDate)).toBe('/pest-control-venice-fl/');
    // Recognizable pest topics (ants, roaches, bed bugs) route to the local pest page, not lawn care rotation.
    expect(pickGbpServicePath('sarasota', 'Total-release foggers scatter roaches', fixedDate)).toBe('/pest-control-sarasota-fl/');
    expect(pickGbpServicePath('bradenton', 'Emergency spray for ants in the pantry', fixedDate)).toBe('/pest-control-bradenton-fl/');
    // Company name "Waves Pest Control" must not override a lawn care summary.
    expect(pickGbpServicePath('sarasota', 'Waves Pest Control shares lawn watering tips', fixedDate)).toBe('/lawn-care-sarasota-fl/');
    // Tree/shrub plant names take precedence over mildew/fungus keywords.
    expect(pickGbpServicePath('parrish', 'Crape myrtle powdery mildew in Parrish', fixedDate)).toBe('/tree-and-shrub-care-parrish-fl/');
    // Full fertilizer and irrigation words route to lawn care even without "lawn" or "grass".
    expect(pickGbpServicePath('venice', 'Check your irrigation timer before winter', fixedDate)).toBe('/lawn-care-venice-fl/');
    expect(pickGbpServicePath('bradenton', 'Fall fertilizer tips for Southwest Florida', fixedDate)).toBe('/lawn-care-lakewood-ranch-fl/');

    const rotated = new Set();
    // Simulate Bradenton getting every 4th day (matching the 4-office rotation)
    // and verify all 6 Bradenton service slots are visited.
    const startMs = Date.UTC(2026, 10, 1, 15, 0, 0);
    for (let turn = 0; turn < 6; turn += 1) {
      const d = new Date(startMs + turn * 4 * 86400000);
      rotated.add(pickGbpServicePath('bradenton', 'Seasonal home tip for Florida homeowners', d));
    }
    expect(rotated.size).toBe(6);
  });

  test('catalog never uses spoke-only lawn subpages or retired mosquito city URLs', () => {
    for (const [locId, catalog] of Object.entries(GBP_SERVICE_PAGES_BY_LOCATION)) {
      for (const pagePath of Object.values(catalog)) {
        expect(pagePath).toMatch(/^\/[a-z0-9-]+-fl\/$/);
        expect(pagePath).not.toMatch(/^\/(?:chinch-bug-control|lawn-fungus-control)-/);
        if (locId === 'sarasota' || locId === 'venice') {
          expect(pagePath).not.toMatch(/^\/mosquito-control-/);
        }
      }
    }
  });

  test('generated UTM parameters attribute cleanly to the office in lead-source-classify', () => {
    for (const locId of Object.keys(GBP_SERVICE_PAGES_BY_LOCATION)) {
      const url = new URL(resolveGbpCtaUrl(locId, null, 'Termite check', fixedDate));
      const lead = determineLeadSource(
        url.toString(),
        url.toString(),
        url.searchParams.get('utm_source'),
        url.searchParams.get('utm_medium'),
        url.searchParams.get('utm_campaign'),
        url.searchParams.get('utm_content'),
      );
      expect(lead.source).toBe('google_business');
      expect(lead.area).toBe(locId);
    }
  });
});

describe('postToGBP CTA integration', () => {
  afterEach(() => jest.restoreAllMocks());

  test('passes resolved city service URL with UTMs to gbpService.createPost', async () => {
    const createSpy = jest.spyOn(gbpService, 'createPost').mockResolvedValue({ name: 'accounts/1/locations/2/localPosts/99' });
    const res = await postToGBP('sarasota', 'Total-release foggers scatter roaches', null, null, {
      now: new Date('2026-11-28T15:00:00Z'),
    });
    expect(res.success).toBe(true);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const [, payload] = createSpy.mock.calls[0];
    expect(payload.callToAction.actionType).toBe('LEARN_MORE');
    const cta = new URL(payload.callToAction.url);
    expect(cta.pathname).not.toBe('/');
    expect(cta.pathname).toMatch(/sarasota-fl\/$/);
    expect(cta.searchParams.get('utm_source')).toBe('gbp');
    expect(cta.searchParams.get('utm_medium')).toBe('post');
    expect(cta.searchParams.get('utm_campaign')).toBe('sarasota');
    expect(cta.searchParams.get('utm_content')).toBe('sarasota-profile');
  });
});
