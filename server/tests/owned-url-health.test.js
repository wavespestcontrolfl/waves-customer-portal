jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/ops-digest', () => ({ deliverOpsDigest: jest.fn() }));
jest.mock('../services/ops-digest-fall-off', () => ({ retireIfClean: jest.fn() }));
jest.mock('../services/sendgrid-mail', () => ({ isConfigured: () => false, sendOne: jest.fn() }));

const {
  normalizeOwnedUrl,
  isOwnedFleetUrl,
  loadIntentionalNoindexContentUrls,
  mapSharedResultToVerdict,
  checkOwnedUrlHealth,
  collectCitedOwnedUrls,
  getCitedUrlHealthDashboard,
  VERDICTS,
  BAD_VERDICTS,
} = require('../services/seo/owned-url-health');

// Same fetch-mock shape content-registry-live-status.test.js uses — this
// module's fetch/redirect/allowlist mechanism IS that module's
// checkUrlLiveStatus (AGENTS.md: one shared fetcher/classifier), so its
// integration tests are exercised the same way.
function response(status, body = '', headers = {}, url = '') {
  return {
    status,
    url,
    headers: {
      get(name) {
        return headers[String(name || '').toLowerCase()] || null;
      },
    },
    text: async () => body,
  };
}

function fetchMap(routes) {
  return async (url) => {
    const value = routes[url];
    if (!value) throw new Error(`Unexpected fetch ${url}`);
    if (value instanceof Error) throw value;
    return value;
  };
}

describe('normalizeOwnedUrl', () => {
  test('strips utm_ tracking params and the fragment, lowercases the host', () => {
    expect(normalizeOwnedUrl('https://WWW.BradentonFLPestControl.com/pest-control-costs/?utm_source=chatgpt&utm_medium=ai#pricing'))
      .toBe('https://www.bradentonflpestcontrol.com/pest-control-costs/');
  });

  // Codex r4 on #5123: the identity is also what gets probed, so the cited
  // path is never rewritten — /page and /page/ are different requests.
  test('keeps the cited path exactly as cited — no trailing slash is added or removed', () => {
    expect(normalizeOwnedUrl('https://wavespestcontrol.com/pest-control-costs')).toBe('https://wavespestcontrol.com/pest-control-costs');
    expect(normalizeOwnedUrl('https://wavespestcontrol.com/pest-control-costs/')).toBe('https://wavespestcontrol.com/pest-control-costs/');
    expect(normalizeOwnedUrl('http://wavespestcontrol.com/pest-control-costs?utm_source=chatgpt.com')).toBe('https://wavespestcontrol.com/pest-control-costs');
  });

  test('rejects a non-http(s) scheme and malformed input', () => {
    expect(normalizeOwnedUrl('javascript:alert(1)')).toBe('');
    expect(normalizeOwnedUrl('not a url')).toBe('');
    expect(normalizeOwnedUrl('')).toBe('');
  });

  // Codex r3 on #5123: a nonstandard port is a different destination — it is
  // rejected, never rewritten to the default-port page.
  test('rejects a nonstandard port instead of rewriting it; keeps an explicit default port', () => {
    expect(normalizeOwnedUrl('https://wavespestcontrol.com:8443/page')).toBe('');
    expect(normalizeOwnedUrl('https://wavespestcontrol.com:443/page')).toBe('https://wavespestcontrol.com/page');
  });
});

// Codex r1/r3 on #5123: a cited URL is "checked" only by a RECENT health row —
// no row, or a stale one, leaves it unchecked so the panel never reads clean.
describe('getCitedUrlHealthDashboard', () => {
  function twoTableDb({ mentions, health }) {
    return jest.fn((table) => {
      if (table === 'seo_llm_mentions') {
        const b = { where: () => b, whereNotNull: () => b, select: async () => mentions };
        return b;
      }
      let since = null;
      const b = {
        whereIn: () => b,
        where: (col, op, value) => { if (col === 'checked_on' && op === '>=') since = value; return b; },
        orderBy: async () => health.filter((r) => !since || String(r.checked_on) >= since),
      };
      return b;
    });
  }
  const MEASURED = { measurement_version: 2, answer_available: true, citations_complete: true };
  const cited = (urls) => ({ ...MEASURED, waves_cited_urls: JSON.stringify(urls) });

  test('counts URLs without a recent health row as unchecked, not clean', async () => {
    const database = twoTableDb({
      mentions: [cited(['https://wavespestcontrol.com/checked/', 'https://wavespestcontrol.com/new-citation/', 'https://wavespestcontrol.com/stale/'])],
      health: [
        { url: 'https://wavespestcontrol.com/checked/', checked_on: '2026-09-27', verdict: 'ok' },
        { url: 'https://wavespestcontrol.com/stale/', checked_on: '2026-09-10', verdict: 'ok' },
      ],
    });
    const result = await getCitedUrlHealthDashboard({ database, now: new Date('2026-09-27T12:00:00Z') });
    expect(result).toMatchObject({ candidates: 3, checked: 1, unchecked: 2, bad: 0 });
  });
});

describe('isOwnedFleetUrl (reused fleet allowlist)', () => {
  test('accepts the hub and a spoke domain, rejects an off-fleet host', () => {
    expect(isOwnedFleetUrl('https://www.wavespestcontrol.com/blog/')).toBe(true);
    expect(isOwnedFleetUrl('https://bradentonflpestcontrol.com/pest-control-costs/')).toBe(true);
    expect(isOwnedFleetUrl('https://example.org/pest-control-costs/')).toBe(false);
    expect(isOwnedFleetUrl('https://wavespestcontrol.com.evil.example/')).toBe(false);
  });
});

// Pure mapping tests: the shared checker's (now body-aware) live_status
// vocabulary -> this module's own richer verdicts.
describe('mapSharedResultToVerdict', () => {
  function shared(overrides = {}) {
    return {
      target_url: 'https://wavespestcontrol.com/x/',
      final_url: 'https://wavespestcontrol.com/x/',
      http_status: '200',
      final_http_status: null,
      live_status: 'live',
      redirect_target_url: null,
      canonical_target_url: null,
      noindex_detected: false,
      page_title: 'Pest control costs',
      visible_text_length: 2000,
      truncated: false,
      error: null,
      ...overrides,
    };
  }

  test('a fetch failure classifies as fetch_blocked, never not_found', () => {
    expect(VERDICTS).toContain('fetch_blocked');
    const result = mapSharedResultToVerdict(shared({ live_status: 'error', http_status: 'error', final_url: null, error: 'timeout' }));
    expect(result.verdict).toBe('fetch_blocked');
    expect(result.verdict).not.toBe('not_found');
    expect(result.httpStatus).toBeNull();
    expect(result.detail.reason).toBe('timeout');
  });

  test('an off-fleet/unresolved host classifies as fetch_blocked', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'unknown', http_status: 'unknown', final_url: null, error: 'Live-check URL is outside the content fleet' }));
    expect(result).toMatchObject({ verdict: 'fetch_blocked' });
    expect(result.detail.reason).toMatch(/outside the content fleet/);
  });

  test('a real 404 classifies as not_found', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'missing', http_status: '404' }));
    expect(result.verdict).toBe('not_found');
  });

  test('a 5xx classifies as server_error', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'server_error', http_status: '503' }));
    expect(result.verdict).toBe('server_error');
  });

  test('a 403 (shared "blocked") classifies as challenge', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'blocked', http_status: '403' }));
    expect(result.verdict).toBe('challenge');
  });

  test('a 429 (shared generic "error") is surfaced as challenge, not a bare fetch_blocked', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'error', http_status: '429' }));
    expect(result.verdict).toBe('challenge');
    expect(result.detail.reason).toBe('rate_limited');
  });

  test('a shared "challenge" (interstitial body evidence) classifies as challenge', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'challenge', page_title: 'Just a moment...' }));
    expect(result.verdict).toBe('challenge');
  });

  // Seeded soft-404 fixture: the shared checker flags this from the fleet's
  // own 404.astro template shape (title + noindex meta) under an HTTP 200.
  test('a shared "soft_404" (2xx not-found template) classifies as soft_404', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'soft_404', page_title: 'Page Not Found' }));
    expect(result.verdict).toBe('soft_404');
  });

  test('a shared "noindex" classifies as noindex', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'noindex', noindex_detected: true }));
    expect(result.verdict).toBe('noindex');
  });

  // 2026-11-23: a spoke's own terms page (200, full page, robots noindex) rang
  // as a broken cited page. A legal page is noindex on purpose.
  describe('noindex on a legal page', () => {
    const SPOKE_TERMS = 'https://www.parrishexterminator.com/terms-of-service/';
    test.each([
      SPOKE_TERMS,
      'https://www.wavespestcontrol.com/privacy-policy/',
      'https://bradentonflpestcontrol.com/privacy',
      'https://www.wavespestcontrol.com/Accessibility/',
    ])('%s is ok', (url) => {
      const result = mapSharedResultToVerdict(shared({ target_url: url, final_url: url, live_status: 'noindex', noindex_detected: true }));
      expect(result.verdict).toBe('ok');
    });

    test('a legal page reached through a redirect is redirect_ok', () => {
      const result = mapSharedResultToVerdict(shared({
        target_url: 'https://parrishexterminator.com/terms-of-service/', final_url: SPOKE_TERMS, http_status: '301',
        redirect_target_url: SPOKE_TERMS, live_status: 'noindex', noindex_detected: true,
      }));
      expect(result.verdict).toBe('redirect_ok');
    });

    test('a legal page that reads as not found still fails', () => {
      const result = mapSharedResultToVerdict(shared({ final_url: SPOKE_TERMS, live_status: 'noindex', noindex_detected: true, soft_not_found: true }));
      expect(result.verdict).toBe('noindex');
    });

    test.each([
      'https://www.wavespestcontrol.com/pest-control-costs/',
      'https://www.wavespestcontrol.com/blog/terms-of-service-explained/',
      'https://www.wavespestcontrol.com/terms-of-service/extra/',
    ])('noindex on a non-legal path %s still fails', (url) => {
      const result = mapSharedResultToVerdict(shared({ target_url: url, final_url: url, live_status: 'noindex', noindex_detected: true }));
      expect(result.verdict).toBe('noindex');
    });

    test('a legal path with another bad status is not excused', () => {
      expect(mapSharedResultToVerdict(shared({ final_url: SPOKE_TERMS, live_status: 'missing', http_status: '404' })).verdict).toBe('not_found');
      expect(mapSharedResultToVerdict(shared({ final_url: SPOKE_TERMS, live_status: 'challenge' })).verdict).toBe('challenge');
    });
  });

  // 2026-11-29: hub per-service /estimate/<slug>/ pages (Astro PR #957) and
  // hub-only /quote/ (Astro PR #1009) stay live at HTTP 200 with noindex,follow.
  describe('noindex on intentional hub lead-funnel pages', () => {
    const HUB_ESTIMATE_SLUG = 'https://www.wavespestcontrol.com/estimate/termite-treatment/';
    test.each([
      HUB_ESTIMATE_SLUG,
      'https://wavespestcontrol.com/estimate/lawn-care',
      'https://www.wavespestcontrol.com/quote/',
      'https://wavespestcontrol.com/quote',
    ])('%s is ok', (url) => {
      const result = mapSharedResultToVerdict(shared({ target_url: url, final_url: url, live_status: 'noindex', noindex_detected: true }));
      expect(result.verdict).toBe('ok');
    });

    test('a hub funnel page reached through a redirect is redirect_ok', () => {
      const result = mapSharedResultToVerdict(shared({
        target_url: 'https://wavespestcontrol.com/estimate/wdo-inspection/',
        final_url: 'https://www.wavespestcontrol.com/estimate/wdo-inspection/',
        http_status: '301',
        redirect_target_url: 'https://www.wavespestcontrol.com/estimate/wdo-inspection/',
        live_status: 'noindex',
        noindex_detected: true,
      }));
      expect(result.verdict).toBe('redirect_ok');
    });

    test('a hub funnel page that reads as not found still fails', () => {
      const result = mapSharedResultToVerdict(shared({ final_url: HUB_ESTIMATE_SLUG, live_status: 'noindex', noindex_detected: true, soft_not_found: true }));
      expect(result.verdict).toBe('noindex');
    });

    test.each([
      'https://www.wavespestcontrol.com/estimate/',
      'https://www.wavespestcontrol.com/estimate/termite-treatment/extra/',
      'https://www.bradentonflpestcontrol.com/quote/',
      'https://www.veniceexterminator.com/estimate/lawn-care/',
    ])('noindex on non-funnel or spoke path %s still fails', (url) => {
      const result = mapSharedResultToVerdict(shared({ target_url: url, final_url: url, live_status: 'noindex', noindex_detected: true }));
      expect(result.verdict).toBe('noindex');
    });

    test('a hub funnel path with another bad status is not excused', () => {
      expect(mapSharedResultToVerdict(shared({ final_url: HUB_ESTIMATE_SLUG, live_status: 'missing', http_status: '404' })).verdict).toBe('not_found');
      expect(mapSharedResultToVerdict(shared({ final_url: HUB_ESTIMATE_SLUG, live_status: 'challenge' })).verdict).toBe('challenge');
    });
  });

  // 2026-11-30: off-topic/deprecated blog posts marked robots: noindex,follow
  // in Astro PR #975 stay live at HTTP 200 and sync into content_registry.
  describe('noindex on intentional content_registry blog posts', () => {
    const HUB_BLOG = 'https://www.wavespestcontrol.com/pest-control/artificial-intelligence/';
    const intentionalNoindexUrls = new Set(['/pest-control/artificial-intelligence/']);

    test('a present registry noindex page returning HTTP 200 is ok', () => {
      const result = mapSharedResultToVerdict(
        shared({ target_url: HUB_BLOG, final_url: HUB_BLOG, live_status: 'noindex', noindex_detected: true }),
        { intentionalNoindexUrls },
      );
      expect(result.verdict).toBe('ok');
    });

    test('a present registry noindex page reached through a 301 is redirect_ok', () => {
      const result = mapSharedResultToVerdict(
        shared({
          target_url: 'https://wavespestcontrol.com/pest-control/artificial-intelligence',
          final_url: HUB_BLOG,
          http_status: '301',
          redirect_target_url: HUB_BLOG,
          live_status: 'noindex',
          noindex_detected: true,
        }),
        { intentionalNoindexUrls },
      );
      expect(result.verdict).toBe('redirect_ok');
    });

    test('soft_404, 404, challenge, canonical_elsewhere, and empty_body still fail', () => {
      expect(mapSharedResultToVerdict(
        shared({ final_url: HUB_BLOG, live_status: 'noindex', noindex_detected: true, soft_not_found: true }),
        { intentionalNoindexUrls },
      ).verdict).toBe('noindex');
      expect(mapSharedResultToVerdict(
        shared({ final_url: HUB_BLOG, live_status: 'missing', http_status: '404' }),
        { intentionalNoindexUrls },
      ).verdict).toBe('not_found');
      expect(mapSharedResultToVerdict(
        shared({ final_url: HUB_BLOG, live_status: 'challenge' }),
        { intentionalNoindexUrls },
      ).verdict).toBe('challenge');
      expect(mapSharedResultToVerdict(
        shared({
          final_url: HUB_BLOG,
          live_status: 'noindex',
          noindex_detected: true,
          canonical_target_url: 'https://www.wavespestcontrol.com/other/',
        }),
        { intentionalNoindexUrls },
      ).verdict).toBe('canonical_elsewhere');
      expect(mapSharedResultToVerdict(
        shared({ final_url: HUB_BLOG, live_status: 'noindex', noindex_detected: true, visible_text_length: 10 }),
        { intentionalNoindexUrls },
      ).verdict).toBe('soft_404');
    });

    test('an unlisted hub page with noindex still fails', () => {
      const unlisted = 'https://www.wavespestcontrol.com/pest-control/unlisted-post/';
      const result = mapSharedResultToVerdict(
        shared({ target_url: unlisted, final_url: unlisted, live_status: 'noindex', noindex_detected: true }),
        { intentionalNoindexUrls },
      );
      expect(result.verdict).toBe('noindex');
    });

    test('a spoke page with the same path as a hub registry noindex post still fails', () => {
      const spoke = 'https://www.bradentonflpestcontrol.com/pest-control/artificial-intelligence/';
      const result = mapSharedResultToVerdict(
        shared({ target_url: spoke, final_url: spoke, live_status: 'noindex', noindex_detected: true }),
        { intentionalNoindexUrls },
      );
      expect(result.verdict).toBe('noindex');
    });
  });

  test('a shared "canonicalized" classifies as canonical_elsewhere, carrying the canonical target', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'canonicalized', canonical_target_url: 'https://wavespestcontrol.com/other-page/' }));
    expect(result).toMatchObject({ verdict: 'canonical_elsewhere', detail: { canonicalUrl: 'https://wavespestcontrol.com/other-page/' } });
  });

  test('a truncated response (shared size cap tripped) classifies as fetch_blocked, not ok', () => {
    const result = mapSharedResultToVerdict(shared({ truncated: true }));
    expect(result.verdict).toBe('fetch_blocked');
    expect(result.detail.reason).toBe('response_truncated');
  });

  test('a 2xx with no visible text (or a 204) classifies as soft_404, never ok', () => {
    expect(mapSharedResultToVerdict(shared({ visible_text_length: 0 })).verdict).toBe('soft_404');
    expect(mapSharedResultToVerdict(shared({ http_status: '204', final_http_status: null, visible_text_length: 0 })).verdict).toBe('soft_404');
  });

  test('a 301/308 chain landing on a clean page classifies as redirect_ok', () => {
    const result = mapSharedResultToVerdict(shared({
      live_status: 'redirected', http_status: '301', final_http_status: '200',
      redirect_target_url: 'https://wavespestcontrol.com/new/', final_url: 'https://wavespestcontrol.com/new/',
    }));
    expect(result.verdict).toBe('redirect_ok');
  });

  test('a 302 (temporary) redirect landing on a clean page classifies as ok, not redirect_ok', () => {
    const result = mapSharedResultToVerdict(shared({
      live_status: 'redirected', http_status: '302', final_http_status: '200',
      redirect_target_url: 'https://wavespestcontrol.com/new/', final_url: 'https://wavespestcontrol.com/new/',
    }));
    expect(result.verdict).toBe('ok');
  });

  // codex pre-push audit finding: the shared redirect classifier does not
  // itself reclassify on a canonical mismatch (registry rows keep that as
  // 'redirected' — a content-registry test pins it), so this module must
  // check canonical_target_url itself before calling a redirect healthy.
  test('a redirect landing clean but self-declaring a DIFFERENT canonical classifies as canonical_elsewhere, not redirect_ok', () => {
    const result = mapSharedResultToVerdict(shared({
      live_status: 'redirected', http_status: '301', final_http_status: '200',
      redirect_target_url: 'https://wavespestcontrol.com/new/', final_url: 'https://wavespestcontrol.com/new/',
      canonical_target_url: 'https://wavespestcontrol.com/other-page/',
    }));
    expect(result).toMatchObject({ verdict: 'canonical_elsewhere', detail: { canonicalUrl: 'https://wavespestcontrol.com/other-page/' } });
  });

  test('a redirect landing clean with a canonical matching the landed URL is still redirect_ok', () => {
    const result = mapSharedResultToVerdict(shared({
      live_status: 'redirected', http_status: '301', final_http_status: '200',
      redirect_target_url: 'https://wavespestcontrol.com/new/', final_url: 'https://wavespestcontrol.com/new/',
      canonical_target_url: 'https://wavespestcontrol.com/new/',
    }));
    expect(result.verdict).toBe('redirect_ok');
  });

  test('a clean, directly-served 2xx page classifies as ok', () => {
    expect(mapSharedResultToVerdict(shared()).verdict).toBe('ok');
  });

  test('an unrecognized shared live_status defensively classifies as fetch_blocked, never ok', () => {
    const result = mapSharedResultToVerdict(shared({ live_status: 'something_new' }));
    expect(result.verdict).toBe('fetch_blocked');
    expect(result.detail.reason).toBe('unmapped_live_status_something_new');
  });
});

// Integration: checkOwnedUrlHealth calls the SHARED checkUrlLiveStatus, so
// these exercise the real fetch/redirect-walk/allowlist path end to end —
// the same fetchImpl contract content-registry-live-status.test.js uses.
describe('checkOwnedUrlHealth (shared checker, injected fetchImpl)', () => {
  test('a disallowed host never reaches the fetcher and reports fetch_blocked', async () => {
    const fetchImpl = jest.fn();
    const result = await checkOwnedUrlHealth('https://example.org/x/', { fetchImpl });
    expect(result).toMatchObject({ verdict: 'fetch_blocked' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('a redirect hop that leaves the owned fleet is blocked before it is fetched', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://wavespestcontrol.com/old/': response(301, '', { location: 'https://attacker.example/steal' }),
    }));
    const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/old/', { fetchImpl });
    expect(result.verdict).toBe('fetch_blocked');
    expect(fetchImpl).toHaveBeenCalledTimes(1); // the off-fleet hop itself was never requested
  });

  test('a redirect chain that stays on owned fleet hosts resolves to redirect_ok', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://wavespestcontrol.com/old/': response(301, '', { location: 'https://bradentonflpestcontrol.com/pest-control-costs/' }),
      'https://bradentonflpestcontrol.com/pest-control-costs/': response(200, '<html><head><title>Pest control costs</title></head><body>Real content here, plenty of it, well past the minimum visible length this module enforces for a clean page.</body></html>', {}, 'https://bradentonflpestcontrol.com/pest-control-costs/'),
    }));
    const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/old/', { fetchImpl });
    expect(result.verdict).toBe('redirect_ok');
    expect(result.finalUrl).toBe('https://bradentonflpestcontrol.com/pest-control-costs/');
  });

  // The motivating case: a 301 landing on the fleet's own soft-404 template.
  test('the motivating case — a 301 landing on a soft-404 template is flagged, not read as healthy', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://bradentonflpestcontrol.com/pest-control-costs/': response(301, '', { location: 'https://bradentonflpestcontrol.com/404' }),
      'https://bradentonflpestcontrol.com/404': response(200, '<html><head><title>Page Not Found &mdash; Waves Pest Control</title><meta name="robots" content="noindex,nofollow"></head><body>Page Not Found</body></html>', {}, 'https://bradentonflpestcontrol.com/404'),
    }));
    const result = await checkOwnedUrlHealth('https://bradentonflpestcontrol.com/pest-control-costs/', { fetchImpl });
    expect(result.verdict).toBe('soft_404');
  });

  test('a redirect landing clean but self-declaring a different canonical is flagged end to end', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://wavespestcontrol.com/old/': response(301, '', { location: 'https://wavespestcontrol.com/new/' }),
      'https://wavespestcontrol.com/new/': response(
        200,
        '<html><head><title>Pest control costs</title><link rel="canonical" href="https://wavespestcontrol.com/other-page/"></head><body>Real content here, plenty of it, well past the minimum visible length this module enforces.</body></html>',
        {},
        'https://wavespestcontrol.com/new/',
      ),
    }));
    const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/old/', { fetchImpl });
    expect(result.verdict).toBe('canonical_elsewhere');
  });

  // Codex r4 on #5123: the cited slash-less form is what gets fetched — a
  // healthy /page/ must not stand in for a broken cited /page.
  test('probes the cited path as cited, not a trailing-slash rewrite of it', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://wavespestcontrol.com/pest-control-costs': response(404, 'Not found', {}, 'https://wavespestcontrol.com/pest-control-costs'),
      'https://wavespestcontrol.com/pest-control-costs/': response(200, '<html><head><title>Pest control costs</title></head><body>Real content here, plenty of it, well past the minimum visible length this module enforces for a clean page.</body></html>'),
    }));
    const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/pest-control-costs?utm_source=chatgpt.com', { fetchImpl });
    expect(result).toMatchObject({ url: 'https://wavespestcontrol.com/pest-control-costs', verdict: 'not_found' });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://wavespestcontrol.com/pest-control-costs');
  });

  test('a redirect landing on /page with a /page/ canonical is the same page, still redirect_ok', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://wavespestcontrol.com/old/': response(301, '', { location: 'https://wavespestcontrol.com/new' }),
      'https://wavespestcontrol.com/new': response(
        200,
        '<html><head><title>Pest control costs</title><link rel="canonical" href="https://wavespestcontrol.com/new/"></head><body>Real content here, plenty of it, well past the minimum visible length this module enforces.</body></html>',
        {},
        'https://wavespestcontrol.com/new',
      ),
    }));
    const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/old/', { fetchImpl });
    expect(result.verdict).toBe('redirect_ok');
  });

  // Codex r5 on #5123: an HTTPS -> HTTP downgrade is never a clean verdict.
  test('a redirect that downgrades to http:// is fetch_blocked, never redirect_ok', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://wavespestcontrol.com/old/': response(301, '', { location: 'http://bradentonflpestcontrol.com/pest-control-costs/' }),
      'http://bradentonflpestcontrol.com/pest-control-costs/': response(200, '<html><head><title>Pest control costs</title></head><body>Real content here, plenty of it, well past the minimum visible length this module enforces for a clean page.</body></html>', {}, 'http://bradentonflpestcontrol.com/pest-control-costs/'),
    }));
    const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/old/', { fetchImpl });
    expect(result).toMatchObject({ verdict: 'fetch_blocked', detail: { reason: 'insecure_redirect' } });
  });

  // Codex r5 on #5123: the real Content-Type reaches the shared classifier.
  test('a 200 JSON error at a cited page URL is soft_404, never ok', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://wavespestcontrol.com/pest-control-costs/': response(200, JSON.stringify({ error: 'not_found', message: 'The requested resource could not be located on this server.' }), { 'content-type': 'application/json' }),
    }));
    const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/pest-control-costs/', { fetchImpl });
    expect(result).toMatchObject({ verdict: 'soft_404', detail: { contentType: 'application/json' } });
  });

  // 2026-11-07: the hub's live /llms.txt (Markdown served as text/plain) read
  // soft_404 because it has no HTML element. A cited .txt file is judged as a
  // plain-text document; a page URL with the same body still fails.
  describe('a cited plain-text .txt file', () => {
    const LLMS = 'https://www.wavespestcontrol.com/llms.txt';
    const MARKDOWN = '# Waves Pest Control\n\n> Family-owned pest control and lawn care in Southwest Florida.\n\n## Services\n\n- [Pest control](https://www.wavespestcontrol.com/pest-control/): recurring plans\n';
    const TEXT = { 'content-type': 'text/plain; charset=utf-8' };
    const check = (url, body, headers = TEXT) => checkOwnedUrlHealth(url, {
      fetchImpl: jest.fn(fetchMap({ [url]: response(200, body, headers) })),
    });

    test('a live llms.txt is ok', async () => {
      expect(await check(LLMS, MARKDOWN)).toMatchObject({ verdict: 'ok', detail: { contentType: 'text/plain; charset=utf-8' } });
    });

    test('a 301 that lands on a live .txt is redirect_ok', async () => {
      const fetchImpl = jest.fn(fetchMap({
        'https://wavespestcontrol.com/llms.txt': response(301, '', { location: LLMS }),
        [LLMS]: response(200, MARKDOWN, TEXT, LLMS),
      }));
      const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/llms.txt', { fetchImpl });
      expect(result).toMatchObject({ verdict: 'redirect_ok', finalUrl: LLMS });
    });

    test('the same body at a page URL is still soft_404', async () => {
      expect((await check('https://www.wavespestcontrol.com/pest-control/', MARKDOWN)).verdict).toBe('soft_404');
    });

    test('a .txt that is not served as text/plain is still soft_404', async () => {
      expect((await check(LLMS, MARKDOWN, { 'content-type': 'application/octet-stream' })).verdict).toBe('soft_404');
    });

    test('a .txt carrying a not-found message is still soft_404', async () => {
      expect((await check(LLMS, '404 - Page not found. The requested file could not be located on this server.')).verdict).toBe('soft_404');
    });

    test('a near-empty .txt is soft_404 (empty body)', async () => {
      expect(await check(LLMS, '# Waves\n')).toMatchObject({ verdict: 'soft_404', detail: { reason: 'empty_body' } });
    });

    test('a .txt sent with X-Robots-Tag noindex is noindex', async () => {
      expect((await check(LLMS, MARKDOWN, { ...TEXT, 'x-robots-tag': 'noindex' })).verdict).toBe('noindex');
    });
  });

  test('a network-level failure surfaces as fetch_blocked', async () => {
    const fetchImpl = jest.fn(fetchMap({
      'https://wavespestcontrol.com/x/': new Error('timeout'),
    }));
    const result = await checkOwnedUrlHealth('https://wavespestcontrol.com/x/', { fetchImpl });
    expect(result.verdict).toBe('fetch_blocked');
  });

  test('checkOwnedUrlHealth honors intentionalNoindexUrls end to end', async () => {
    const blogUrl = 'https://www.wavespestcontrol.com/pest-control/artificial-intelligence/';
    const html = '<html><head><title>AI at Waves</title><meta name="robots" content="noindex,follow"><link rel="canonical" href="https://www.wavespestcontrol.com/pest-control/artificial-intelligence/"></head><body>Real article content here, plenty of it, well past the minimum visible length this module enforces for a clean page.</body></html>';
    const fetchImpl = jest.fn(fetchMap({ [blogUrl]: response(200, html, { 'content-type': 'text/html' }, blogUrl) }));
    const withoutSet = await checkOwnedUrlHealth(blogUrl, { fetchImpl });
    expect(withoutSet.verdict).toBe('noindex');
    const withSet = await checkOwnedUrlHealth(blogUrl, {
      fetchImpl,
      intentionalNoindexUrls: new Set(['/pest-control/artificial-intelligence/']),
    });
    expect(withSet.verdict).toBe('ok');
  });
});

describe('loadIntentionalNoindexContentUrls', () => {
  test('queries present content_registry rows and normalizes canonical_url into a Set', async () => {
    const whereCalls = [];
    const builder = {
      where(col, val) {
        if (typeof col === 'function') col.call(builder);
        else whereCalls.push([col, val]);
        return builder;
      },
      whereNotNull: jest.fn(() => builder),
      whereRaw: jest.fn(() => builder),
      orWhereRaw: jest.fn(() => builder),
      select: jest.fn(async () => [
        { canonical_url: 'https://www.wavespestcontrol.com/pest-control/artificial-intelligence/' },
        { canonical_url: 'https://www.bradentonflpestcontrol.com/some-spoke-page/' },
        { canonical_url: null },
      ]),
    };
    const database = jest.fn(() => builder);
    const urls = await loadIntentionalNoindexContentUrls(database);
    expect(database).toHaveBeenCalledWith('content_registry');
    expect(whereCalls).toContainEqual(['astro_status', 'present']);
    expect(builder.whereNotNull).toHaveBeenCalledWith('canonical_url');
    expect(urls.has('/pest-control/artificial-intelligence/')).toBe(true);
    expect(urls.has('https://bradentonflpestcontrol.com/some-spoke-page/')).toBe(true);
    expect(urls.size).toBe(2);
  });
});

// Spoke rewrite 2026-11-01: pages that moved to the hub became noindexed
// stubs with an instant refresh + canonical to the hub copy. The cited URL
// still lands visitors on the page, so it is judged by the hub copy.
describe('checkOwnedUrlHealth — moved-page refresh stubs', () => {
  const HUB = 'https://www.wavespestcontrol.com/inspections/';
  const SPOKE = 'https://www.sarasotaflpestcontrol.com/inspections/';
  const HUB_PAGE = '<html><head><title>Inspections</title><link rel="canonical" href="https://www.wavespestcontrol.com/inspections/"></head><body>Real content here, plenty of it, well past the minimum visible length this module enforces for a clean page.</body></html>';
  const stub = (target, canonical = target, delay = '0') => `<!doctype html><html><head><meta charset="utf-8"><title>Redirecting</title><meta name="robots" content="noindex,follow"><link rel="canonical" href="${canonical}"><meta http-equiv="refresh" content="${delay}; url=${target}"></head><body></body></html>`;

  test('a stub whose refresh and canonical name a live hub page is redirect_ok', async () => {
    const fetchImpl = jest.fn(fetchMap({
      [SPOKE]: response(200, stub(HUB), { 'content-type': 'text/html' }),
      [HUB]: response(200, HUB_PAGE, { 'content-type': 'text/html' }),
    }));
    const result = await checkOwnedUrlHealth(SPOKE, { fetchImpl });
    expect(result).toMatchObject({
      url: SPOKE,
      verdict: 'redirect_ok',
      finalUrl: HUB,
      detail: { reason: 'instant_refresh_stub', refreshTargetUrl: HUB, stubVerdict: 'noindex', requestedUrl: SPOKE },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('a 301 that lands on a stub is judged by the stub target too', async () => {
    const OLD = 'https://sarasotaflexterminator.com/top-10-pests-in-sarasota/';
    const STUB = 'https://www.sarasotaflexterminator.com/pest-library/';
    const TARGET = 'https://www.wavespestcontrol.com/pest-library/';
    const fetchImpl = jest.fn(fetchMap({
      [OLD]: response(301, '', { location: STUB }),
      [STUB]: response(200, stub(TARGET), { 'content-type': 'text/html' }),
      [TARGET]: response(200, HUB_PAGE.replace(HUB, TARGET), { 'content-type': 'text/html' }),
    }));
    const result = await checkOwnedUrlHealth(OLD, { fetchImpl });
    expect(result).toMatchObject({ verdict: 'redirect_ok', finalUrl: TARGET, detail: { refreshTargetUrl: TARGET } });
  });

  test('a stub whose target is broken reports the target verdict', async () => {
    const fetchImpl = jest.fn(fetchMap({
      [SPOKE]: response(200, stub(HUB), { 'content-type': 'text/html' }),
      [HUB]: response(404, 'Not found'),
    }));
    const result = await checkOwnedUrlHealth(SPOKE, { fetchImpl });
    expect(result).toMatchObject({ verdict: 'not_found', finalUrl: HUB, detail: { refreshTargetUrl: HUB, stubVerdict: 'noindex' } });
    expect(result.detail.reason).toBeUndefined();
  });

  test('a stub pointing at another stub stays noindex (one hop only)', async () => {
    const SECOND = 'https://www.wavespestcontrol.com/old-inspections/';
    const fetchImpl = jest.fn(fetchMap({
      [SPOKE]: response(200, stub(SECOND), { 'content-type': 'text/html' }),
      [SECOND]: response(200, stub(HUB), { 'content-type': 'text/html' }),
    }));
    const result = await checkOwnedUrlHealth(SPOKE, { fetchImpl });
    expect(result.verdict).toBe('noindex');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('a refresh that does not match the canonical is not a declared move', async () => {
    const fetchImpl = jest.fn(fetchMap({
      [SPOKE]: response(200, stub(HUB, 'https://www.wavespestcontrol.com/other/'), { 'content-type': 'text/html' }),
    }));
    const result = await checkOwnedUrlHealth(SPOKE, { fetchImpl });
    expect(result.verdict).toBe('noindex');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('a delayed refresh is not a stub', async () => {
    const fetchImpl = jest.fn(fetchMap({
      [SPOKE]: response(200, stub(HUB, HUB, '5'), { 'content-type': 'text/html' }),
    }));
    const result = await checkOwnedUrlHealth(SPOKE, { fetchImpl });
    expect(result.verdict).toBe('noindex');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('a stub that points off the owned fleet or to http:// is never followed', async () => {
    for (const target of ['https://attacker.example/inspections/', 'http://www.wavespestcontrol.com/inspections/']) {
      const fetchImpl = jest.fn(fetchMap({
        [SPOKE]: response(200, stub(target), { 'content-type': 'text/html' }),
      }));
      const result = await checkOwnedUrlHealth(SPOKE, { fetchImpl });
      expect(result.verdict).toBe('noindex');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
});

describe('collectCitedOwnedUrls', () => {
  function fakeDb(rows) {
    const builder = {
      where: () => builder,
      whereNotNull: () => builder,
      select: async () => rows,
    };
    return jest.fn(() => builder);
  }

  const measuredRow = (waves_cited_urls) => ({
    waves_cited_urls, measurement_version: 2, answer_available: true, citations_complete: true,
  });

  test('dedupes tracking-param variants, counts one citation credit per row, and drops non-owned URLs', async () => {
    const database = fakeDb([
      measuredRow([
        'https://wavespestcontrol.com/pest-control-costs/?utm_source=chatgpt',
        'https://wavespestcontrol.com/pest-control-costs/?utm_source=gemini', // same page, different tracking param, same row
        'https://example.org/not-owned/',
      ]),
      measuredRow(['https://wavespestcontrol.com/pest-control-costs/']),
      measuredRow([]),
    ]);
    const result = await collectCitedOwnedUrls({ database, now: new Date('2026-09-27T12:00:00Z') });
    expect(result).toEqual([{ url: 'https://wavespestcontrol.com/pest-control-costs/', citationCount: 2 }]);
  });

  test('keeps the slash and no-slash forms of a cited path as separate candidates', async () => {
    const database = fakeDb([
      measuredRow(['https://wavespestcontrol.com/pest-control-costs']),
      measuredRow(['https://wavespestcontrol.com/pest-control-costs/']),
    ]);
    const result = await collectCitedOwnedUrls({ database, now: new Date('2026-09-27T12:00:00Z') });
    expect(result.map((r) => r.url).sort()).toEqual([
      'https://wavespestcontrol.com/pest-control-costs',
      'https://wavespestcontrol.com/pest-control-costs/',
    ]);
  });

  test('an empty window returns an empty list', async () => {
    const database = fakeDb([]);
    const result = await collectCitedOwnedUrls({ database, now: new Date('2026-09-27T12:00:00Z') });
    expect(result).toEqual([]);
  });

  test('a legacy (non-attributable) row contributes no candidates', async () => {
    const database = fakeDb([
      { waves_cited_urls: ['https://wavespestcontrol.com/pest-control-costs/'], measurement_version: null, answer_available: true, citations_complete: true },
    ]);
    const result = await collectCitedOwnedUrls({ database, now: new Date('2026-09-27T12:00:00Z') });
    expect(result).toEqual([]);
  });
});

describe('BAD_VERDICTS', () => {
  test('noindex and challenge are bad; ok and redirect_ok are not', () => {
    expect(BAD_VERDICTS.has('noindex')).toBe(true);
    expect(BAD_VERDICTS.has('challenge')).toBe(true);
    expect(BAD_VERDICTS.has('ok')).toBe(false);
    expect(BAD_VERDICTS.has('redirect_ok')).toBe(false);
  });
});
