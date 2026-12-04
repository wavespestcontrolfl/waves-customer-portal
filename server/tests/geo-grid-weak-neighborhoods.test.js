jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));

const { dispatchWithFallback } = require('../services/llm/call');
const SocialMediaService = require('../services/social-media');
const Studio = require('../services/social-content-studio');
const WeakNeighborhoods = require('../services/seo/geo-grid-weak-neighborhoods');

const {
  OFFICE_NEIGHBORHOODS,
  normalizeOfficeId,
  isPrimaryOfficeCity,
  rankWeakNeighborhoods,
  textMentionsNeighborhood,
  selectWeakNeighborhoodFromHistory,
  extractGbpTextsForOffice,
  pickWeakNeighborhood,
} = WeakNeighborhoods;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('geo-grid-weak-neighborhoods pure helpers', () => {
  test('every catalog neighborhood passes Studio.mentionsOtherCity for its office primary city', () => {
    const primaryCities = {
      bradenton: ['Bradenton', 'Lakewood Ranch'],
      parrish: ['Parrish'],
      sarasota: ['Sarasota'],
      venice: ['Venice'],
    };

    for (const [officeId, neighborhoods] of Object.entries(OFFICE_NEIGHBORHOODS)) {
      expect(neighborhoods.length).toBeGreaterThanOrEqual(8);
      for (const item of neighborhoods) {
        for (const city of primaryCities[officeId]) {
          expect(Studio.mentionsOtherCity(`${item.name} homeowners in ${city}: check your lanai.`, city)).toBe(false);
        }
      }
    }
  });

  test('normalizeOfficeId and isPrimaryOfficeCity allow primary cities and block outer towns', () => {
    expect(normalizeOfficeId('Lakewood Ranch')).toBe('bradenton');
    expect(normalizeOfficeId('lakewood-ranch')).toBe('bradenton');
    expect(normalizeOfficeId('Bradenton')).toBe('bradenton');
    expect(normalizeOfficeId('Parrish')).toBe('parrish');
    expect(normalizeOfficeId('Sarasota')).toBe('sarasota');
    expect(normalizeOfficeId('Venice')).toBe('venice');
    expect(normalizeOfficeId('North Port')).toBe('venice');

    expect(isPrimaryOfficeCity('bradenton', 'Lakewood Ranch')).toBe(true);
    expect(isPrimaryOfficeCity('bradenton', 'Bradenton')).toBe(true);
    expect(isPrimaryOfficeCity('parrish', 'Parrish')).toBe(true);
    expect(isPrimaryOfficeCity('sarasota', 'Sarasota')).toBe(true);
    expect(isPrimaryOfficeCity('venice', 'Venice')).toBe(true);

    expect(isPrimaryOfficeCity('venice', 'North Port')).toBe(false);
    expect(isPrimaryOfficeCity('venice', 'Englewood')).toBe(false);
    expect(isPrimaryOfficeCity('venice', 'Port Charlotte')).toBe(false);
    expect(isPrimaryOfficeCity('parrish', 'Palmetto')).toBe(false);
    expect(isPrimaryOfficeCity('sarasota', 'Siesta Key')).toBe(false);
  });

  test('rankWeakNeighborhoods prioritizes missed pins over rank 4+, ignores top-3 and far-away pins', () => {
    const pins = [
      // Strong #1 pin near Heritage Harbour -> ignored
      { latitude: 27.4795, longitude: -82.4635, found_in_pack: true, map_pack_rank: 1 },
      // Rank 5 pin near Tara -> weak (severity 5)
      { latitude: 27.4410, longitude: -82.4760, found_in_pack: true, map_pack_rank: 5 },
      // Two missed pins near The Lake Club -> weakest (2 missed, severity 50)
      { latitude: 27.3910, longitude: -82.3920, found_in_pack: false, map_pack_rank: null },
      { latitude: 27.3915, longitude: -82.3915, found_in_pack: false, map_pack_rank: null },
      // Far away pin (> 5 miles offshore) -> ignored
      { latitude: 27.4000, longitude: -82.7500, found_in_pack: false, map_pack_rank: null },
    ];

    const ranked = rankWeakNeighborhoods('bradenton', pins);
    expect(ranked.map((r) => r.name)).toEqual(['The Lake Club', 'Tara']);
    expect(ranked[0]).toMatchObject({ name: 'The Lake Club', missedPins: 2, weakPins: 2 });
    expect(ranked[1]).toMatchObject({ name: 'Tara', missedPins: 0, weakPins: 1 });
  });

  test('textMentionsNeighborhood matches whole neighborhood names including ampersands and avoids partial substrings', () => {
    expect(textMentionsNeighborhood('Tara homeowners: watch for ghost ants.', 'Tara')).toBe(true);
    expect(textMentionsNeighborhood('Tarantulas are rare in Sarasota.', 'Tara')).toBe(false);
    expect(textMentionsNeighborhood('Venetian Golf & River Club lawns need aeration checks.', 'Venetian Golf & River Club')).toBe(true);
    expect(textMentionsNeighborhood('The Lake Club near Lakewood Ranch sees chinch bugs.', 'The Lake Club')).toBe(true);
  });

  test('selectWeakNeighborhoodFromHistory rotates sequentially in pairs across cycles and >21d windows without starving later neighborhoods', () => {
    const ranked = [
      { name: 'The Lake Club', officeId: 'bradenton', catalogIndex: 8, weakPins: 3, missedPins: 3, severitySum: 75 },
      { name: 'Waterside', officeId: 'bradenton', catalogIndex: 9, weakPins: 2, missedPins: 2, severitySum: 50 },
      { name: 'Tara', officeId: 'bradenton', catalogIndex: 10, weakPins: 1, missedPins: 1, severitySum: 25 },
    ];

    // Newest-first history (matching SQL ORDER BY published_at DESC)
    expect(selectWeakNeighborhoodFromHistory(ranked, [])).toMatchObject({ name: 'The Lake Club', recentPosts: 0 });
    expect(selectWeakNeighborhoodFromHistory(ranked, ['Unrelated review post', 'The Lake Club post 1'])).toMatchObject({ name: 'The Lake Club', recentPosts: 1 });
    expect(selectWeakNeighborhoodFromHistory(ranked, ['The Lake Club post 2', 'The Lake Club post 1'])).toMatchObject({ name: 'Waterside', recentPosts: 0 });
    // Even after The Lake Club's older posts age out of the window, Waterside's pair advances to Tara (never starving Tara)
    expect(selectWeakNeighborhoodFromHistory(ranked, ['Waterside post 2', 'Waterside post 1'])).toMatchObject({ name: 'Tara', recentPosts: 0 });
    // After Tara's pair completes, wraps cleanly back to The Lake Club and keeps cycle-2 posts paired
    expect(selectWeakNeighborhoodFromHistory(ranked, ['Tara post 2', 'Tara post 1', 'Waterside post 2', 'Waterside post 1'])).toMatchObject({ name: 'The Lake Club', recentPosts: 0 });
    expect(selectWeakNeighborhoodFromHistory(ranked, ['The Lake Club post 3', 'Tara post 2', 'Tara post 1'])).toMatchObject({ name: 'The Lake Club', recentPosts: 1 });
    expect(selectWeakNeighborhoodFromHistory(ranked, ['The Lake Club post 4', 'The Lake Club post 3', 'Tara post 2'])).toMatchObject({ name: 'Waterside', recentPosts: 0 });
    // 3 consecutive queued posts on The Lake Club still advance (>= 2), never picking a 4th
    expect(selectWeakNeighborhoodFromHistory(ranked, ['The Lake Club p3', 'The Lake Club p2', 'The Lake Club p1'])).toMatchObject({ name: 'Waterside', recentPosts: 0 });
    // A Waterside-led post that casually mentions Tara later counts toward Waterside, not Tara
    expect(selectWeakNeighborhoodFromHistory(ranked, [
      'Waterside homeowners: check sunny edges. Neighboring Tara yards see this too.',
      'Waterside homeowners: check irrigation timers.',
    ])).toMatchObject({ name: 'Tara', recentPosts: 0 });
  });

  test('extractGbpTextsForOffice counts successful publishToAll and content_engine GBP rows and skips failed attempts', () => {
    const rows = [
      {
        source_type: 'rss',
        description: 'Blog summary mentioning The Lake Club',
        platforms_posted: JSON.stringify([
          { platform: 'gbp', location: 'bradenton', success: false, error: 'rate limit', content: 'The Lake Club failed post' },
          { platform: 'gbp', location: 'sarasota', success: true, content: 'Artistry live post' },
        ]),
        published_content: JSON.stringify({ gbp_bradenton: 'The Lake Club failed post', gbp_sarasota: 'Artistry live post' }),
      },
      {
        source_type: 'rss',
        description: 'Blog summary',
        platforms_posted: JSON.stringify([{ platform: 'gbp', location: 'bradenton', success: true }]),
        published_content: JSON.stringify({ gbp_bradenton: 'The Lake Club published post 1' }),
      },
      {
        source_type: 'content_engine',
        description: 'The Lake Club content engine post 2',
        platforms_posted: JSON.stringify([{ platform: 'gbp', location: 'bradenton', success: true, postId: 'p2' }]),
        published_content: null,
      },
      {
        source_type: 'rss',
        description: 'RSS summary mentioning Waterside (not GBP text)',
        platforms_posted: JSON.stringify([{ platform: 'gbp', location: 'bradenton', success: true }]),
        published_content: null,
      },
    ];

    const bradentonTexts = extractGbpTextsForOffice(rows, 'bradenton');
    expect(bradentonTexts).toEqual([
      'The Lake Club published post 1',
      'The Lake Club content engine post 2',
    ]);

    const sarasotaTexts = extractGbpTextsForOffice(rows, 'sarasota');
    expect(sarasotaTexts).toEqual(['Artistry live post']);
  });

  test('pickWeakNeighborhood returns null for outer cities without querying DB, and fails open to null on history query errors', async () => {
    const mockKnex = jest.fn();
    const res = await pickWeakNeighborhood('North Port', { cityLabel: 'North Port', knex: mockKnex });
    expect(res).toBeNull();
    expect(mockKnex).not.toHaveBeenCalled();

    // If geo_grid_ranks succeeds but social_media_posts errors, return null
    // instead of restarting targeting at the first neighborhood.
    const failingHistoryKnex = jest.fn((table) => {
      if (table === 'social_media_posts') throw new Error('history read timeout');
      return {
        where() { return this; },
        groupBy() { return this; },
        havingRaw() { return this; },
        orderBy() { return this; },
        whereRaw() { return this; },
        select() {
          return {
            whereRaw() { return this; },
            first: async () => ({ scan_run_id: '2026-12-01T10:00:00Z', keyword: 'pest control' }),
            then: (resolve) => resolve([{ latitude: 27.3910, longitude: -82.3920, found_in_pack: false, map_pack_rank: null }]),
          };
        },
      };
    });
    const failed = await pickWeakNeighborhood('bradenton', { knex: failingHistoryKnex });
    expect(failed).toBeNull();
  });
});

describe('GBP 150-220 word prompts, line-1 weak neighborhood, and phone/word-count guards', () => {
  test('generateContent(gbp) prompts for 150-220 words, names explicit neighborhood on line 1, keeps maxTokens 500, and strips phones while keeping paragraphs', async () => {
    const p1 = '🌱 Seeing crispy turf in The Lake Club near Lakewood Ranch? Call (941) 318-7612 or check the driveway edge first.';
    const p2 = 'Southern chinch bugs gather in sunny St. Augustine hot spots along concrete edges. +19412975749 Push the grass apart at the border to inspect the soil line.';
    const p3 = 'Overwatering only invites fungus while insects keep feeding. Full breakdown on the blog.\n\n*(162 words, 1,020 characters)*';
    dispatchWithFallback.mockResolvedValue({ ok: true, text: `${p1}\n\n${p2}\n\n${p3}` });

    const out = await SocialMediaService.generateContent('gbp', {
      title: 'Chinch Bugs vs Drought in St. Augustine',
      description: 'How to tell chinch bug patches from dry lawn spots.',
      link: 'https://www.wavespestcontrol.com/blog/chinch-bugs/',
      locationName: 'Lakewood Ranch',
      source: 'rss',
      neighborhood: 'The Lake Club',
    });

    const [, opts] = dispatchWithFallback.mock.calls[0];
    expect(opts.maxTokens).toBe(500);
    expect(opts.text).toContain('150-220 words total (stay strictly under 1,400 characters)');
    expect(opts.text).toContain('2-3 short, scannable paragraphs');
    expect(opts.text).toContain('Name The Lake Club (in the Lakewood Ranch area) naturally in the very first sentence');
    expect(opts.text).toContain('NEVER "Schedule an inspection"');

    // Phone numbers stripped, paragraph breaks intact, word-count footer stripped
    expect(out).not.toMatch(/318-7612|2975749/);
    expect(out).not.toMatch(/162 words/i);
    expect(out.split('\n\n')).toHaveLength(3);
  });

  test('generateContent(gbp) deterministically enforces line-1 neighborhood on normal and near-1,500-char drafts while preserving emoji and CTA', async () => {
    dispatchWithFallback.mockResolvedValue({
      ok: true,
      text: '🌱 Lakewood Ranch lawns are showing crispy St. Augustine patches along driveways.\n\nFull breakdown on the blog.',
    });

    const out = await SocialMediaService.generateContent('gbp', {
      title: 'Chinch Bugs in St. Augustine',
      description: 'How to spot chinch bugs early.',
      link: 'https://www.wavespestcontrol.com/blog/chinch-bugs/',
      locationName: 'Lakewood Ranch',
      source: 'rss',
      neighborhood: 'The Lake Club',
    });

    expect(out.startsWith('🌱 The Lake Club homeowners: Lakewood Ranch lawns')).toBe(true);

    // Near-limit 1,490-char draft omitting neighborhood must still keep lead, CTA, and <= 1,500 chars
    const longBody = 'Checking sunny turf edges along driveways catches chinch bug feeding early. '.repeat(19).trim();
    const nearLimit = `${longBody}\n\nSchedule an inspection.`;
    expect(nearLimit.length).toBeGreaterThan(1450);
    expect(nearLimit.length).toBeLessThanOrEqual(1500);
    dispatchWithFallback.mockResolvedValue({ ok: true, text: nearLimit });

    const trimmed = await SocialMediaService.generateContent('gbp', {
      title: 'Chinch Bugs in St. Augustine',
      description: 'How to spot chinch bugs early.',
      link: 'https://www.wavespestcontrol.com/pest-control-bradenton-fl/',
      locationName: 'Lakewood Ranch',
      source: 'manual',
      neighborhood: 'The Lake Club',
    });

    expect(trimmed.startsWith('The Lake Club homeowners: ')).toBe(true);
    expect(trimmed.endsWith('Schedule an inspection.')).toBe(true);
    expect(trimmed.length).toBeLessThanOrEqual(1500);
    expect(SocialMediaService.validateContent(trimmed, 'gbp').valid).toBe(true);
  });

  test('generateContent(gbp) non-blogShare keeps service CTA, 150-220 word target, and falls back to city when neighborhood is null', async () => {
    dispatchWithFallback.mockResolvedValue({
      ok: true,
      text: 'North Port homeowners: ghost ants follow kitchen moisture lines.\n\nSchedule an inspection.\n\n*Note: This is 175 words — right in your range.*',
    });

    const out = await SocialMediaService.generateContent('gbp', {
      title: 'Ghost Ants in North Port',
      description: 'Kitchen moisture attracts foraging trails.',
      link: 'https://www.wavespestcontrol.com/pest-control-venice-fl/',
      locationName: 'North Port',
      source: 'manual',
      neighborhood: null,
    });

    const [, opts] = dispatchWithFallback.mock.calls[0];
    expect(opts.maxTokens).toBe(500);
    expect(opts.text).toContain('Mention North Port naturally in the first sentence');
    expect(opts.text).toContain('End with a clear next step ("Schedule an inspection" or "See the full guide")');
    expect(opts.text).toContain('150-220 words total (stay strictly under 1,400 characters)');
    expect(out).toBe('North Port homeowners: ghost ants follow kitchen moisture lines.\n\nSchedule an inspection.');
  });

  test('generateCampaignDrafts forwards neighborhood to GBP prompt, enforces omitted neighborhood, keeps maxTokens 600, and strips GBP phones without flattening paragraphs', async () => {
    const body = 'Sarasota homeowners often spot fire ant mounds along sunny walkways after afternoon showers.\n\nCheck fence lines and pavers before mowing. Call (941) 297-2606 for details.\n\nSchedule an inspection.';
    dispatchWithFallback.mockResolvedValue({ ok: true, text: `${body}\n\n*(Word count: ~168)*` });

    const drafts = await SocialMediaService.generateCampaignDrafts({
      topic: 'fire ant mounds after rain',
      facts: '- Fire ant mounds pop up along sunny walkways after rain.',
      cta: 'Schedule an inspection',
      city: 'Sarasota',
      service: 'pest control',
      channels: ['gbp'],
      neighborhood: 'Artistry',
    });

    const [, opts] = dispatchWithFallback.mock.calls[0];
    expect(opts.maxTokens).toBe(600);
    expect(opts.text).toContain('Name Artistry (in Sarasota) naturally in the very first sentence — keep Sarasota as the ONLY city or town name');
    expect(opts.text).toContain('150-220 words total (stay strictly under 1,400 characters)');

    expect(drafts.gbp.startsWith('Artistry homeowners: Sarasota homeowners')).toBe(true);
    expect(drafts.gbp).not.toMatch(/297-2606/);
    expect(drafts.gbp).not.toMatch(/Word count/i);
    expect(drafts.gbp.split('\n\n')).toHaveLength(3);
  });

  test('Studio.buildCampaignDrafts and buildCampaignDraftsAI keep weak neighborhood on AI success, missing API key, and AI throw', async () => {
    const context = {
      location: { id: 'venice', city: 'Venice', name: 'Venice' },
      weakNeighborhood: { name: 'Pinebrook South' },
      services: [{ name: 'Pest Control', short_name: 'Pest', description: 'Ghost ants trail along humid plumbing lines.' }],
      content: [],
      recentSocials: [],
      pestPressure: null,
      reviews: [],
      competitorPatterns: Studio.DEFAULT_COMPETITOR_PATTERNS,
    };
    const input = {
      topic: 'ghost ants after rain',
      city: 'Venice',
      service: 'pest control',
      angle: 'what we are seeing',
      cta: 'book inspection',
      channels: ['gbp', 'facebook'],
    };

    const template = Studio.buildCampaignDrafts(input, context);
    expect(template.gbp.startsWith('Pinebrook South (Venice) homeowners:')).toBe(true);
    expect(Studio.mentionsOtherCity(template.gbp, 'Venice')).toBe(false);
    expect(Studio.validateDrafts(template).gbp.valid).toBe(true);

    const prevKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const noKeyOut = await Studio.buildCampaignDraftsAI(input, context);
    expect(noKeyOut.gbp.startsWith('Pinebrook South (Venice) homeowners:')).toBe(true);

    process.env.ANTHROPIC_API_KEY = 'test-key';
    const throwSpy = jest.spyOn(SocialMediaService, 'generateCampaignDrafts').mockRejectedValue(new Error('provider outage'));
    try {
      const errOut = await Studio.buildCampaignDraftsAI(input, context);
      expect(errOut.gbp.startsWith('Pinebrook South (Venice) homeowners:')).toBe(true);
    } finally {
      throwSpy.mockRestore();
    }

    const spy = jest.spyOn(SocialMediaService, 'generateCampaignDrafts').mockResolvedValue({
      facebook: 'Venice ghost ants are trailing indoors after the rain.',
      gbp: 'Pinebrook South homeowners in Venice are spotting ghost ant trails near kitchen sinks.',
    });
    try {
      const out = await Studio.buildCampaignDraftsAI(input, context);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        city: 'Venice',
        neighborhood: 'Pinebrook South',
      }));
      expect(out.gbp).toContain('Pinebrook South');
      expect(Studio.mentionsOtherCity(out.gbp, 'Venice')).toBe(false);
    } finally {
      spy.mockRestore();
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }

    // Explicit foreign or outer-town neighborhood on input is rejected cleanly
    const northPortCtx = { ...context, location: { id: 'venice', city: 'North Port', name: 'Venice' }, weakNeighborhood: null };
    const badDrafts = Studio.buildCampaignDrafts({ ...input, city: 'North Port', neighborhood: 'Artistry' }, northPortCtx);
    expect(badDrafts.gbp.startsWith('North Port homeowners:')).toBe(true);
    expect(badDrafts.gbp).not.toContain('Artistry');

    const wrongOfficeDrafts = Studio.buildCampaignDrafts({ ...input, neighborhood: 'Artistry' }, { ...context, weakNeighborhood: null });
    expect(wrongOfficeDrafts.gbp.startsWith('Venice homeowners:')).toBe(true);
    expect(wrongOfficeDrafts.gbp).not.toContain('Artistry');
  });

  test('previewContent keeps shared 4-office GBP preview neutral (no Bradenton neighborhood injected)', async () => {
    dispatchWithFallback.mockResolvedValue({ ok: true, text: 'Lakewood Ranch seasonal update.' });
    await SocialMediaService.previewContent({
      title: 'Seasonal Ants',
      description: 'Ant pressure rises after rain.',
      link: 'https://www.wavespestcontrol.com/blog/ants/',
    });
    const gbpCall = dispatchWithFallback.mock.calls.find(([, opts]) => opts.text.includes('Google Business Profile'));
    expect(gbpCall[1].text).toContain('Mention Lakewood Ranch naturally in the first sentence');
    expect(gbpCall[1].text).not.toContain('in the Lakewood Ranch area');
  });
});
