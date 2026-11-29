'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const SearchConsole = require('../services/seo/search-console-v2');

describe('Search Console SWFL buyer vs. Huntsman Spider segment split', () => {
  const { classifyGscPageSegment, summarizeGscSegments } = SearchConsole._internals;

  test('classifies Huntsman Spider, regular blog posts, and SWFL buyer pages cleanly', () => {
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/pest-control/florida-huntsman-spider/')).toBe('huntsmanNational');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/florida-huntsman-spider/?utm_source=x')).toBe('huntsmanNational');

    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/pest-control/get-rid-of-ants/')).toBe('regularBlog');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/lawn-care/chinch-bugs-bradenton-fl/')).toBe('regularBlog');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/termite/termite-bond/')).toBe('regularBlog');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/blog/')).toBe('regularBlog');

    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/')).toBe('swflBuyer');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/pest-control-bradenton-fl/')).toBe('swflBuyer');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/lawn-care-sarasota-fl/')).toBe('swflBuyer');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/pest-control/')).toBe('swflBuyer');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/mosquito-control/')).toBe('swflBuyer');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/field-report/')).toBe('swflBuyer');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/estimate/pest-control/')).toBe('swflBuyer');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/service-areas/')).toBe('swflBuyer');

    // Informational / utility pages stay separate from local commercial buyer pages
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/which-florida-spider-is-this/')).toBe('other');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/about/authors/adam-benetti/')).toBe('other');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/newsletter/archive/foo/')).toBe('other');
    expect(classifyGscPageSegment('https://www.wavespestcontrol.com/privacy-policy/')).toBe('other');
  });

  test('summarizes clicks, impressions, CTR, and page counts per segment', () => {
    const summary = summarizeGscSegments([
      { page_url: 'https://www.wavespestcontrol.com/pest-control-bradenton-fl/', clicks: 40, impressions: 800 },
      { page_url: 'https://www.wavespestcontrol.com/field-report/', clicks: 10, impressions: 200 },
      { page_url: 'https://www.wavespestcontrol.com/pest-control/get-rid-of-ants/', clicks: 25, impressions: 500 },
      { page_url: 'https://www.wavespestcontrol.com/pest-control/florida-huntsman-spider/', clicks: 300, impressions: 6000 },
      { page_url: 'https://www.wavespestcontrol.com/which-florida-spider-is-this/', clicks: 15, impressions: 300 },
    ]);

    expect(summary.swflBuyer).toEqual({ clicks: 50, impressions: 1000, ctr: 0.05, pages: 2 });
    expect(summary.regularBlog).toEqual({ clicks: 25, impressions: 500, ctr: 0.05, pages: 1 });
    expect(summary.huntsmanNational).toEqual({ clicks: 300, impressions: 6000, ctr: 0.05, pages: 1 });
    expect(summary.other).toEqual({ clicks: 15, impressions: 300, ctr: 0.05, pages: 1 });
  });

  test('getPerformanceSummary returns segments current, previous, and change', async () => {
    const curPages = [
      { page_url: 'https://www.wavespestcontrol.com/pest-control-bradenton-fl/', clicks: '120', impressions: '2000' },
      { page_url: 'https://www.wavespestcontrol.com/pest-control/get-rid-of-ants/', clicks: '40', impressions: '1000' },
      { page_url: 'https://www.wavespestcontrol.com/pest-control/florida-huntsman-spider/', clicks: '200', impressions: '4000' },
    ];
    const prevPages = [
      { page_url: 'https://www.wavespestcontrol.com/pest-control-bradenton-fl/', clicks: '100', impressions: '2000' },
      { page_url: 'https://www.wavespestcontrol.com/pest-control/get-rid-of-ants/', clicks: '80', impressions: '2000' },
      { page_url: 'https://www.wavespestcontrol.com/pest-control/florida-huntsman-spider/', clicks: '400', impressions: '8000' },
    ];

    let gscPagesCall = 0;
    const makeChain = (rows) => {
      const q = {
        where: jest.fn(() => q),
        whereNot: jest.fn(() => q),
        select: jest.fn(() => q),
        sum: jest.fn(() => q),
        avg: jest.fn(() => q),
        groupBy: jest.fn(() => q),
        havingRaw: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        limit: jest.fn(() => q),
        then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
      };
      return q;
    };

    db.mockImplementation((table) => {
      if (table === 'gsc_pages') {
        gscPagesCall += 1;
        // 1st call = topPages, 2nd call = curSegmentPages, 3rd call = prevSegmentPages
        if (gscPagesCall === 1) return makeChain(curPages);
        if (gscPagesCall === 2) return makeChain(curPages);
        return makeChain(prevPages);
      }
      return makeChain([]);
    });

    const summary = await SearchConsole.getPerformanceSummary(28);
    expect(summary.segments.current.swflBuyer.clicks).toBe(120);
    expect(summary.segments.previous.swflBuyer.clicks).toBe(100);
    expect(summary.segments.change.swflBuyer.clicks).toBe(20);
    expect(summary.segments.change.regularBlog.clicks).toBe(-50);
    expect(summary.segments.change.huntsmanNational.clicks).toBe(-50);
  });
});
