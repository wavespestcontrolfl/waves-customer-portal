const { DataForSEO, _test } = require('../services/seo/dataforseo');

describe('DataForSEO checkIndexed / siteSearchVerdict', () => {
  test('returns unknown when request has no task result', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue(null);

    await expect(client.checkIndexedDetailed('https://example.com/resource')).resolves.toEqual({
      verdict: 'unknown',
      cost: 0,
    });
  });

  test('returns unknown with cost 0 on 40101 / null result', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{ status_code: 40101, status_message: 'Internal SE Server Error.', cost: 0, result: null }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/resource')).resolves.toEqual({
      verdict: 'unknown',
      cost: 0,
    });
  });

  test('returns indexed when wrapped google.com/goto organic item matches breadcrumb host (ignoring www)', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{
        status_code: 20000,
        cost: 0.01,
        result: [{
          items: [
            {
              type: 'paid',
              domain: 'www.google.com',
              url: 'https://www.google.com/webmasters/tools/home',
              breadcrumb: 'www.google.com/webmasters/',
            },
            {
              type: 'organic',
              domain: 'google.com',
              url: 'https://google.com/goto?url=opaque&gsessionid=abc',
              breadcrumb: 'https://www.example.com › resource',
            },
          ],
        }],
      }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/resource')).resolves.toEqual({
      verdict: 'indexed',
      cost: 0.01,
    });
  });

  test('returns not_indexed when only paid promo items appear (zero organic items)', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{
        status_code: 20000,
        cost: 0.01,
        result: [{
          items: [
            {
              type: 'paid',
              domain: 'www.google.com',
              url: 'https://www.google.com/webmasters/tools/home',
              breadcrumb: 'www.google.com/webmasters/',
            },
          ],
        }],
      }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/missing')).resolves.toEqual({
      verdict: 'not_indexed',
      cost: 0.01,
    });
  });

  test('returns unknown when organic items belong only to another host (poisoned SERP)', async () => {
    // A site: search cannot legitimately return another host; treat as poisoned/unreadable.
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{ cost: 0.01, result: [{ items: [{ url: 'https://other.example.com/' }] }] }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/resource')).resolves.toEqual({
      verdict: 'unknown',
      cost: 0.01,
    });
  });

  test('returns unknown when wrapped goto organic item has no readable breadcrumb host', () => {
    const result = {
      items: [
        {
          type: 'organic',
          domain: 'google.com',
          url: 'https://google.com/goto?url=opaque',
          breadcrumb: '5 comments',
        },
      ],
    };

    expect(_test.siteSearchVerdict(result, 'example.com/resource')).toBe('unknown');
  });

  test('does not treat sibling URL prefixes on the target host as the checked indexed URL', async () => {
    const client = new DataForSEO();
    client.request = jest.fn().mockResolvedValue({
      tasks: [{ cost: 0.01, result: [{ items: [{ url: 'https://example.com/page-2' }] }] }],
    });

    await expect(client.checkIndexedDetailed('https://example.com/page')).resolves.toEqual({
      verdict: 'not_indexed',
      cost: 0.01,
    });
  });

  test('allows exact matches and true URL boundaries', () => {
    expect(_test.hasUrlBoundary('example.com/page?ref=google', 'example.com/page')).toBe(true);
    expect(_test.hasUrlBoundary('example.com/page#section', 'example.com/page')).toBe(true);
    expect(_test.hasUrlBoundary('example.com/page/child', 'example.com/page')).toBe(true);
    expect(_test.hasUrlBoundary('example.com/page-2', 'example.com/page')).toBe(false);
  });
});
