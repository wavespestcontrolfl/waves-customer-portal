'use strict';

/**
 * On-demand live Accela building-permit lookup (Manatee + North Port/Wellen Park).
 * All addresses, permit numbers, and HTML fixtures in this file are synthetic.
 */

let mockDbHandler = () => { throw new Error('db handler not configured'); };

jest.mock('../models/db', () => {
  const mock = jest.fn((...args) => mockDbHandler(...args));
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  return mock;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const trioRecord = { current: null };
jest.mock('../services/property-lookup/ai-property-lookup', () => {
  const actual = jest.requireActual('../services/property-lookup/ai-property-lookup');
  return {
    ...actual,
    lookupPropertyFromAITrio: jest.fn(async () => trioRecord.current()),
    lookupStoriesFromAI: jest.fn(async () => null),
    lookupStoriesEvidenceFromAI: jest.fn(async () => null),
  };
});
jest.mock('../services/property-lookup/county-parcel-gis', () => {
  const actual = jest.requireActual('../services/property-lookup/county-parcel-gis');
  return { ...actual, lookupSubdivisionMedianLivingSqft: jest.fn(async () => null) };
});
jest.mock('../services/property-lookup/manatee-permit-detail', () => ({
  findPermitBuildingFacts: jest.fn(async () => null),
}));

const {
  lookupLiveAccelaPermits,
  resolveAccelaAgency,
  _private: livePrivate,
} = require('../services/property-lookup/accela-live-permit-lookup');
const { performPropertyLookup, _private: routePrivate } = require('../routes/property-lookup-v2');

const { permitStreetMatchesTyped } = routePrivate;

const HOME_FORM_HTML = (withStartDate = true) => `
  <form>
    <input type="hidden" name="__VIEWSTATE" value="VS_TOKEN" />
    <input type="text" name="ctl00$PlaceHolderMain$generalSearchForm$txtGSNumber$ChildControl0" />
    <input type="text" name="ctl00$PlaceHolderMain$generalSearchForm$txtGSNumber$ChildControl1" />
    <input type="text" name="ctl00$PlaceHolderMain$generalSearchForm$txtGSStreetName" />
    ${withStartDate ? '<input type="text" name="ctl00$PlaceHolderMain$generalSearchForm$txtGSStartDate" value="12/16/2023" />' : ''}
  </form>
`;

function makeGridHtml({ headers, rows, showing = null, hasNext = false }) {
  const ths = headers.map((h) => `<th>${h}</th>`).join('');
  const trs = rows.map((r, i) => {
    const cls = i % 2 === 0 ? 'ACA_TabRow_Odd' : 'ACA_TabRow_Even';
    const tds = r.cells.map((c, idx) => (idx === 1 && r.link
      ? `<td><a href="${r.link}">${c}</a></td>`
      : `<td>${c}</td>`)).join('');
    return `<tr class="${cls}">${tds}</tr>`;
  }).join('');
  const nextHtml = hasNext ? '<a class="aca_pagination_next" href="javascript:__doPostBack()">Next &gt;</a>' : '';
  return `
    <div>${showing || `Showing 1-${rows.length} of ${rows.length}`}</div>
    <table id="ctl00_PlaceHolderMain_dgvPermitList_gdvPermitList">
      <tr class="ACA_TabRow_Header">${ths}</tr>
      ${trs}
    </table>
    ${nextHtml}
  `;
}

function makeDetailHtml(pairs, extraText = '') {
  const spans = pairs.map(([k, v]) => `
    <span class='ACA_SmLabelBolder font11px'>${k}</span>
    <span class='ACA_SmLabel ACA_SmLabel_FontSize'>${v}</span>
  `).join('\n');
  return `<html><body><div>${extraText}</div>${spans}</body></html>`;
}

function mockResp({ status = 200, url, text = '' }) {
  return {
    status,
    url,
    headers: { getSetCookie: () => ['ACA_USER=abc123; Path=/'], get: () => null },
    text: async () => text,
  };
}

function fakeTable(cachedRow = null, writes = []) {
  const builder = {
    where() { return builder; },
    whereNotNull() { return builder; },
    whereRaw() { return builder; },
    orderBy() { return builder; },
    first: async () => cachedRow,
    update: async (payload) => { writes.push(payload); return 1; },
    insert() {
      const done = Promise.resolve();
      return {
        onConflict: () => ({ merge: async () => {} }),
        then: (...args) => done.then(...args),
        catch: (...args) => done.catch(...args),
      };
    },
  };
  return builder;
}

describe('accela-live-permit-lookup — routing, parsing, and safety guards', () => {
  beforeEach(() => {
    livePrivate.resetLivePermitStateForTests();
    delete process.env.LIVE_PERMIT_LOOKUP_DISABLED;
  });

  test('routes strictly by ZIP and county so cross-county collisions cannot occur', () => {
    expect(resolveAccelaAgency({ address: '410 Pinecrest Loop, Venice, FL 34293', county: 'Sarasota' })).toBe('NORTHPORT');
    expect(resolveAccelaAgency({ address: '410 Pinecrest Loop, North Port, FL 34286' })).toBe('NORTHPORT');
    expect(resolveAccelaAgency({ address: '410 Pinecrest Loop, Parrish, FL 34219', county: 'Manatee' })).toBe('MANATEE');
    expect(resolveAccelaAgency({ address: '410 Pinecrest Loop, Lakewood Ranch, FL 34211', county: 'Sarasota' })).toBeNull();
    expect(resolveAccelaAgency({ address: '410 Pinecrest Loop, Sarasota, FL 34236', county: 'Sarasota' })).toBeNull();
    expect(resolveAccelaAgency({ address: '410 Pinecrest Loop, Punta Gorda, FL 33950', county: 'Charlotte' })).toBeNull();
    expect(resolveAccelaAgency({ address: '410 Pinecrest Loop, Venice, FL' })).toBeNull();
  });

  test('parses house number and primary street word past directionals', () => {
    expect(livePrivate.parseSearchAddressParts('117 E 53rd Ave, Bradenton, FL 34203')).toEqual({
      houseNumber: '117', streetWord: '53RD', zip: '34203',
    });
    expect(livePrivate.parseSearchAddressParts('410 McAllister Loop, Venice, FL 34293')).toEqual({
      houseNumber: '410', streetWord: 'MCALLISTER', zip: '34293',
    });
  });

  test('North Port lookup extracts building, pool, and enclosure facts even when legal description mentions Addition', async () => {
    const calls = [];
    const npHome = 'https://aca-prod.accela.com/NORTHPORT/Cap/CapHome.aspx?module=Building&TabName=Building';
    const npDet = 'https://aca-prod.accela.com/NORTHPORT/Cap/CapDetail.aspx?Module=Building&capID3=00AAA&agencyCode=NORTHPORT';
    const gridHtml = makeGridHtml({
      headers: ['Date', 'Record Number', 'Record Type', 'Description', 'Address', 'Status'],
      rows: [
        {
          cells: ['09/24/2026', 'BRSE-99-00103', 'Residential Screen Enclosure', 'POOL CAGE ADDITION TO PORT CHARLOTTE LOT 12', '410 PINECREST LOOP, VENICE FL 34293', 'Schedule Inspection'],
          link: 'CapDetail.aspx?Module=Building&capID3=00CCC&agencyCode=NORTHPORT',
        },
        {
          cells: ['07/30/2026', 'BRPOOL-99-00102', 'Residential Pool', 'INGROUND POOL', '410 PINECREST LOOP, VENICE FL 34293', 'Schedule Inspection'],
          link: 'CapDetail.aspx?Module=Building&capID3=00BBB&agencyCode=NORTHPORT',
        },
        {
          cells: ['06/08/2026', 'BRNEW-99-00101', 'Residential New', 'LOT 12, 14TH ADDITION TO PORT CHARLOTTE - NEW SFR', '410 PINECREST LOOP, VENICE FL 34293', 'Closed'],
          link: 'CapDetail.aspx?Module=Building&capID3=00AAA&agencyCode=NORTHPORT',
        },
        {
          // Canceled/void row must be ignored by status allowlist
          cells: ['05/01/2026', 'BRNEW-99-00099', 'Residential New', 'OLD VOID PERMIT', '410 PINECREST LOOP, VENICE FL 34293', 'Void'],
          link: 'CapDetail.aspx?Module=Building&capID3=00ZZZ&agencyCode=NORTHPORT',
        },
      ],
    });
    const detailHtml = makeDetailHtml([
      ['What is the total square footage of the entire structure?:', '5945.00'],
      ['What is the square footage under air conditioning?:', '4661'],
      ['How many dwelling units are in the structure?:', '1'],
      ['How many floors does the structure have?:', '2'],
      ['How many bedrooms?:', '5'],
      ['How many bathrooms with a toilet?:', '6'],
    ]);

    const fetchImpl = jest.fn(async (url, opts) => {
      calls.push({ url, method: opts.method, body: opts.body || null });
      if (url === npHome && opts.method === 'GET') return mockResp({ url, text: HOME_FORM_HTML(true) });
      if (url === npHome && opts.method === 'POST') return mockResp({ url, text: gridHtml });
      if (url === npDet) return mockResp({ url, text: detailHtml });
      throw new Error(`unexpected url: ${url}`);
    });

    const out = await lookupLiveAccelaPermits({
      address: '410 Pinecrest Loop, Venice, FL 34293',
      county: 'Sarasota',
      streetMatcher: permitStreetMatchesTyped,
      hopGapMs: 0,
      fetchImpl,
    });

    expect(out.outcome).toBe('found');
    expect(out.agency).toBe('NORTHPORT');
    expect(out.facts).toMatchObject({
      source: 'accela_live',
      agency: 'NORTHPORT',
      agencyLabel: 'North Port',
      permitNo: 'BRNEW-99-00101',
      status: 'Closed',
      conditionedSqft: 4661,
      underRoofSqft: 5945,
      stories: 2,
      bedrooms: 5,
      bathrooms: 6,
      issuedAt: '2026-06-08',
      parserVersion: 1,
    });
    expect(out.poolPermits).toEqual({
      poolPermit: { permitNo: 'BRPOOL-99-00102', type: 'Residential Pool', issuedAt: '2026-07-30', status: 'Schedule Inspection', source: 'accela_live' },
      enclosurePermit: { permitNo: 'BRSE-99-00103', type: 'Residential Screen Enclosure', issuedAt: '2026-09-24', status: 'Schedule Inspection', source: 'accela_live' },
    });
    // Verify From/To house number range and explicit start date were posted
    const postBody = calls.find((c) => c.method === 'POST').body;
    expect(postBody).toContain('ChildControl0=410');
    expect(postBody).toContain('ChildControl1=410');
    expect(postBody).toContain('txtGSStartDate=01%2F01%2F2018');
  });

  test('rejects ZIP mismatch, dropped-digit ratio typos, duplex units, addition work types, and conflicting permits', () => {
    // ZIP mismatch fails closed even on identical street line
    expect(livePrivate.rowMatchesAddressAndZip(
      '410 Pinecrest Loop, Parrish, FL 34219',
      '34219',
      '410 PINECREST LOOP BRADENTON 34208',
      permitStreetMatchesTyped,
    )).toBe(false);

    // Dropped-digit typo (466 vs 5945 -> ratio 7.8% < 45%) rejected
    expect(livePrivate.parseDetailBuildingFacts(makeDetailHtml([
      ['What is the total square footage of the entire structure?:', '5945'],
      ['What is the square footage under air conditioning?:', '466'],
      ['How many dwelling units are in the structure?:', '1'],
    ]), 'NORTHPORT')).toBeNull();

    // Multi-unit duplex (dwelling units = 2) rejected
    expect(livePrivate.parseDetailBuildingFacts(makeDetailHtml([
      ['Square Footage (Conditioned):', '2400'],
      ['Total Square Footage (Under Roof):', '3200'],
      ['Number of Units:', '2'],
    ]), 'MANATEE')).toBeNull();

    // Manatee Addition / Alteration work type rejected
    expect(livePrivate.parseDetailBuildingFacts(makeDetailHtml([
      ['Type of Work:', 'Residential Addition'],
      ['Square Footage (Conditioned):', '650'],
      ['Total Square Footage (Under Roof):', '800'],
    ]), 'MANATEE')).toBeNull();

    // Valid Manatee new residential build passes
    expect(livePrivate.parseDetailBuildingFacts(makeDetailHtml([
      ['Type of Work:', 'New Single Family'],
      ['Total Square Footage (Under Roof):', '5642'],
      ['Square Footage (Conditioned):', '4282'],
      ['Number of Stories:', '2'],
      ['Number of Units:', '1'],
      ['Number of Bedrooms:', '5'],
      ['Number of Bathrooms:', '4'],
    ]), 'MANATEE')).toEqual({
      conditionedSqft: 4282, underRoofSqft: 5642, stories: 2, bedrooms: 5, bathrooms: 4,
    });

    // Two conflicting live building permits (>10% apart) fail closed
    expect(livePrivate.permitsConflict([{ conditionedSqft: 2200 }, { conditionedSqft: 3400 }])).toBe(true);
    expect(livePrivate.permitsConflict([{ conditionedSqft: 2200 }, { conditionedSqft: 2300 }])).toBe(false);
  });

  test('handles single-result redirect to CapDetail.aspx and pagination incomplete without false not_found', async () => {
    const manHome = 'https://aca-prod.accela.com/MANATEE/Cap/CapHome.aspx?module=Building&TabName=Building';
    const manDet = 'https://aca-prod.accela.com/MANATEE/Cap/CapDetail.aspx?Module=Building&capID3=00999&agencyCode=MANATEE';
    const redirectHtml = makeDetailHtml(
      [
        ['Total Square Footage (Under Roof):', '3100'],
        ['Square Footage (Conditioned):', '2450'],
        ['Number of Stories:', '1'],
        ['Number of Units:', '1'],
      ],
      'Record BLD9901-0001 : Residential Record Status: Closed Expiration Date: 01/01/2027 Work Location 410 PINECREST LOOP PARRISH 34219 United States',
    );
    const outRedirect = await lookupLiveAccelaPermits({
      address: '410 Pinecrest Loop, Parrish, FL 34219',
      county: 'Manatee',
      streetMatcher: permitStreetMatchesTyped,
      hopGapMs: 0,
      fetchImpl: jest.fn(async (url, opts) => (opts.method === 'GET'
        ? mockResp({ url: manHome, text: HOME_FORM_HTML(false) })
        : mockResp({ url: manDet, text: redirectHtml }))),
    });
    expect(outRedirect.outcome).toBe('found');
    expect(outRedirect.facts).toMatchObject({ permitNo: 'BLD9901-0001', conditionedSqft: 2450, stories: 1 });

    // Paginated grid with only trade permits on page 1 -> incomplete (not not_found)
    const pagedGrid = makeGridHtml({
      headers: ['Date', 'Record Number', 'Record Type', 'Address', 'Status'],
      rows: [{ cells: ['10/01/2026', 'BLD9901-0099', 'Electrical', '410 PINECREST LOOP PARRISH 34219', 'Closed'], link: 'CapDetail.aspx?capID3=001' }],
      showing: 'Showing 1-10 of 18',
      hasNext: true,
    });
    const outPaged = await lookupLiveAccelaPermits({
      address: '410 Pinecrest Loop, Parrish, FL 34219',
      county: 'Manatee',
      streetMatcher: permitStreetMatchesTyped,
      hopGapMs: 0,
      fetchImpl: jest.fn(async (url, opts) => (opts.method === 'GET'
        ? mockResp({ url: manHome, text: HOME_FORM_HTML(false) })
        : mockResp({ url: manHome, text: pagedGrid }))),
    });
    expect(outPaged.outcome).toBe('incomplete');
  });

  test('fails open immediately on Cloudflare challenge and opens host-keyed circuit breaker across agencies', async () => {
    let nowMs = 1_700_000_000_000;
    const fetchImpl = jest.fn(async (url) => mockResp({
      status: 403,
      url,
      text: '<html><head><title>Just a moment...</title></head><body>challenges.cloudflare.com</body></html>',
    }));

    const first = await lookupLiveAccelaPermits({
      address: '410 Pinecrest Loop, Venice, FL 34293',
      county: 'Sarasota',
      streetMatcher: permitStreetMatchesTyped,
      hopGapMs: 0,
      fetchImpl,
      now: () => nowMs,
    });
    expect(first.outcome).toBe('unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Manatee shares aca-prod.accela.com -> circuit breaker skips fetch without hammering
    const second = await lookupLiveAccelaPermits({
      address: '810 Meadow Dr, Parrish, FL 34219',
      county: 'Manatee',
      streetMatcher: permitStreetMatchesTyped,
      hopGapMs: 0,
      fetchImpl,
      now: () => nowMs + 60_000,
    });
    expect(second.outcome).toBe('unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('validates detail link host/path and deduplicates concurrent in-flight requests', async () => {
    expect(livePrivate.validateDetailUrl('https://evil.example/NORTHPORT/Cap/CapDetail.aspx', {
      baseUrl: 'https://aca-prod.accela.com/NORTHPORT/Cap/', detailPath: '/NORTHPORT/Cap/CapDetail.aspx',
    })).toBeNull();
    expect(livePrivate.validateDetailUrl('CapDetail.aspx?capID3=001', {
      baseUrl: 'https://aca-prod.accela.com/NORTHPORT/Cap/', detailPath: '/NORTHPORT/Cap/CapDetail.aspx',
    })).toBe('https://aca-prod.accela.com/NORTHPORT/Cap/CapDetail.aspx?capID3=001');

    const npHome = 'https://aca-prod.accela.com/NORTHPORT/Cap/CapHome.aspx?module=Building&TabName=Building';
    const fetchImpl = jest.fn(async (url, opts) => {
      await new Promise((r) => setTimeout(r, 15));
      return opts.method === 'GET'
        ? mockResp({ url: npHome, text: HOME_FORM_HTML(true) })
        : mockResp({ url: npHome, text: '<div>Your search returned no results.</div>' });
    });

    const [a, b] = await Promise.all([
      lookupLiveAccelaPermits({ address: '410 Pinecrest Loop, Venice, FL 34293', county: 'Sarasota', streetMatcher: permitStreetMatchesTyped, hopGapMs: 0, fetchImpl }),
      lookupLiveAccelaPermits({ address: '410 Pinecrest Loop, Venice, FL 34293', county: 'Sarasota', streetMatcher: permitStreetMatchesTyped, hopGapMs: 0, fetchImpl }),
    ]);
    expect(a.outcome).toBe('not_found');
    expect(b.outcome).toBe('not_found');
    expect(fetchImpl).toHaveBeenCalledTimes(2); // 1 GET + 1 POST shared across both callers

    // Distinct suffixes sharing house number + first street word + ZIP must NOT share an in-flight lookup
    const loopGrid = makeGridHtml({
      headers: ['Date', 'Record Number', 'Record Type', 'Address', 'Status'],
      rows: [{ cells: ['06/08/2026', 'BRNEW-99-00101', 'Residential New', '410 PINECREST LOOP, VENICE FL 34293', 'Closed'], link: 'CapDetail.aspx?Module=Building&capID3=00AAA&agencyCode=NORTHPORT' }],
    });
    const loopDetail = makeDetailHtml([
      ['What is the total square footage of the entire structure?:', '3200'],
      ['What is the square footage under air conditioning?:', '2500'],
      ['How many dwelling units are in the structure?:', '1'],
    ]);
    const splitFetch = jest.fn(async (url, opts) => {
      await new Promise((r) => setTimeout(r, 15));
      if (url === npHome && opts.method === 'GET') return mockResp({ url: npHome, text: HOME_FORM_HTML(true) });
      if (url === npHome && opts.method === 'POST') return mockResp({ url: npHome, text: loopGrid });
      return mockResp({ url, text: loopDetail });
    });
    const [loopRes, laneRes] = await Promise.all([
      lookupLiveAccelaPermits({ address: '410 Pinecrest Loop, Venice, FL 34293', county: 'Sarasota', streetMatcher: permitStreetMatchesTyped, hopGapMs: 0, fetchImpl: splitFetch }),
      lookupLiveAccelaPermits({ address: '410 Pinecrest Lane, Venice, FL 34293', county: 'Sarasota', streetMatcher: permitStreetMatchesTyped, hopGapMs: 0, fetchImpl: splitFetch }),
    ]);
    expect(loopRes.outcome).toBe('found');
    expect(loopRes.facts.conditionedSqft).toBe(2500);
    expect(laneRes.outcome).toBe('not_found');
    expect(laneRes.facts).toBeNull();
  });
});

describe('performPropertyLookup — live permit wiring, refresh carry-forward, and cooldown', () => {
  const ADDRESS = '410 Pinecrest Loop, Venice, FL 34293';
  const savedEnv = {};
  const KEYS = ['GOOGLE_MAPS_API_KEY', 'GATE_LOOKUP_PERMIT_FACTS', 'LIVE_PERMIT_LOOKUP_DISABLED'];
  const origFetch = global.fetch;

  beforeEach(() => {
    for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    process.env.GOOGLE_MAPS_API_KEY = 'test-key';
    process.env.GATE_LOOKUP_PERMIT_FACTS = 'true';
    trioRecord.current = () => ({
      formattedAddress: ADDRESS,
      county: 'Sarasota',
      zipCode: '34293',
      squareFootage: null,
      yearBuilt: null,
      lotSize: 12742,
      stories: null,
      propertyType: 'Single Family',
      hasPool: false,
      _provider: 'sarasota_pao',
      _source: 'county',
      _aiProviders: ['sarasota_pao'],
      _fieldEvidence: { lotSize: { value: 12742, sourceType: 'county', fieldVerify: false, evidence: [] } },
      _raw: { county: 'Sarasota', landUse: '0000 - Vacant Land' },
      _parcel: { parcelId: '900000701', paoParcelId: '900000701', county: 'Sarasota', dorUseCode: '0000', landUseDescription: 'Vacant Land', lotSqft: 12742 },
    });
    mockDbHandler = () => fakeTable();
    global.fetch = jest.fn(async (url) => {
      const s = String(url);
      if (s.includes('geocode')) {
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            results: [{
              formatted_address: `${ADDRESS}, USA`,
              types: ['street_address'],
              geometry: { location: { lat: 27.01, lng: -82.34 }, location_type: 'ROOFTOP' },
              address_components: [
                { long_name: 'Sarasota County', types: ['administrative_area_level_2'] },
                { long_name: '34293', types: ['postal_code'] },
              ],
            }],
          }),
        };
      }
      if (s.includes('staticmap')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      throw new Error(`unexpected fetch: ${s}`);
    });
  });

  afterEach(() => {
    global.fetch = origFetch;
    for (const k of KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test('attaches North Port live permit facts and pool permits on opted-in lookup, and skips when not opted in', async () => {
    const liveFn = jest.fn(async () => ({
      outcome: 'found',
      agency: 'NORTHPORT',
      facts: {
        source: 'accela_live',
        agency: 'NORTHPORT',
        agencyLabel: 'North Port',
        permitNo: 'BRNEW-99-00101',
        conditionedSqft: 4661,
        underRoofSqft: 5945,
        stories: 2,
        bedrooms: 5,
        bathrooms: 6,
        issuedAt: '2026-06-08',
        parserVersion: 1,
      },
      poolPermits: {
        poolPermit: { permitNo: 'BRPOOL-99-00102', type: 'Residential Pool', issuedAt: '2026-07-30', source: 'accela_live' },
        enclosurePermit: { permitNo: 'BRSE-99-00103', type: 'Residential Screen Enclosure', issuedAt: '2026-09-24', source: 'accela_live' },
      },
    }));

    // Not opted in -> never calls live permit lookup
    const skipped = await performPropertyLookup(ADDRESS, { refresh: true, _livePermitLookupFn: liveFn });
    expect(liveFn).not.toHaveBeenCalled();
    expect(skipped.enriched.permitBuildingFacts).toBeNull();

    // Opted in -> stamps North Port label, stories, and pool/enclosure permits
    const res = await performPropertyLookup(ADDRESS, { refresh: true, livePermitLookup: true, _livePermitLookupFn: liveFn });
    expect(liveFn).toHaveBeenCalledTimes(1);
    expect(res.enriched.permitBuildingFacts).toMatchObject({
      conditionedSqft: 4661,
      underRoofSqft: 5945,
      stories: 2,
      permitNo: 'BRNEW-99-00101',
      sourceLabel: 'North Port building permit BRNEW-99-00101, issued Jun 2026',
    });
    expect(res.enriched.stories).toBe(2);
    expect(res.enriched.storiesSource).toBe('permit');
    expect(res.enriched.poolPermit).toMatchObject({ permitNo: 'BRPOOL-99-00102' });
    expect(res.enriched.enclosurePermit).toMatchObject({ permitNo: 'BRSE-99-00103' });
  });

  test('runs when the home size came from the web, and not when the county has it', async () => {
    const base = trioRecord.current();
    const sized = (sourceType) => () => ({ ...base, squareFootage: 3000, _fieldEvidence: { squareFootage: { value: 3000, sourceType, evidence: [] } } });
    const liveFn = jest.fn(async () => ({
      outcome: 'found', agency: 'NORTHPORT', poolPermits: null,
      facts: { source: 'accela_live', agency: 'NORTHPORT', agencyLabel: 'North Port', permitNo: 'BRNEW-99-00101', conditionedSqft: 4661 },
    }));
    trioRecord.current = sized('county');
    await performPropertyLookup(ADDRESS, { refresh: true, livePermitLookup: true, _livePermitLookupFn: liveFn });
    expect(liveFn).not.toHaveBeenCalled();
    trioRecord.current = sized('listing');
    const res = await performPropertyLookup(ADDRESS, { refresh: true, livePermitLookup: true, _livePermitLookupFn: liveFn });
    expect(liveFn).toHaveBeenCalledTimes(1);
    expect(res.enriched.homeSqFt).toBe(4661);
    trioRecord.current = () => base;
  });

  test('carries forward prior live permit facts across both Accela outage and non-opted-in refreshes', async () => {
    const priorFacts = {
      source: 'accela_live',
      agency: 'NORTHPORT',
      agencyLabel: 'North Port',
      permitNo: 'BRNEW-99-00101',
      conditionedSqft: 4661,
      underRoofSqft: 5945,
      stories: 2,
      issuedAt: '2026-06-08',
      parserVersion: 1,
    };
    const priorPools = {
      poolPermit: { permitNo: 'BRPOOL-99-00102', type: 'Residential Pool', issuedAt: '2026-07-30', source: 'accela_live' },
      enclosurePermit: { permitNo: 'BRSE-99-00103', type: 'Residential Screen Enclosure', issuedAt: '2026-09-24', source: 'accela_live' },
    };
    mockDbHandler = () => fakeTable({
      normalized_address: ADDRESS.toUpperCase(),
      property_record: { squareFootage: null, _permitBuildingFacts: priorFacts, _poolPermits: priorPools },
      ai_analysis: {},
      verified_overrides: {},
      expires_at: new Date(Date.now() + 86400_000).toISOString(),
      data_saved_at: new Date().toISOString(),
    });
    const outageFn = jest.fn(async () => ({ outcome: 'unavailable', agency: 'NORTHPORT', facts: null, poolPermits: null }));

    const res = await performPropertyLookup(ADDRESS, { refresh: true, livePermitLookup: true, _livePermitLookupFn: outageFn });
    expect(outageFn).toHaveBeenCalledTimes(1);
    expect(res.enriched.permitBuildingFacts).toMatchObject({ conditionedSqft: 4661, permitNo: 'BRNEW-99-00101' });
    expect(res.enriched.poolPermit).toMatchObject({ permitNo: 'BRPOOL-99-00102' });
    expect(res.enriched.enclosurePermit).toMatchObject({ permitNo: 'BRSE-99-00103' });

    // Non-opted-in refresh (e.g. property_service_areas) skips Accela but still preserves prior live building + pool facts
    const skippedRefresh = await performPropertyLookup(ADDRESS, { refresh: true });
    expect(skippedRefresh.enriched.permitBuildingFacts).toMatchObject({ conditionedSqft: 4661, permitNo: 'BRNEW-99-00101' });
    expect(skippedRefresh.enriched.poolPermit).toMatchObject({ permitNo: 'BRPOOL-99-00102' });
    expect(skippedRefresh.enriched.enclosurePermit).toMatchObject({ permitNo: 'BRSE-99-00103' });
  });

  test('Manatee cache hit preserves accela_live pool permit when weekly synced table has no matching row', async () => {
    const manateeAddr = '410 Pinecrest Loop, Parrish, FL 34219';
    const livePool = { permitNo: 'BLD9908-0001', type: 'Pool-Spa', issuedAt: '2026-08-20', status: 'Permit Issued', source: 'accela_live' };
    const cachedRow = {
      normalized_address: manateeAddr.toUpperCase(),
      lat: 27.58,
      lng: -82.42,
      property_record: {
        ...trioRecord.current(),
        county: 'Manatee',
        zipCode: '34219',
        _parcel: { parcelId: '900000801', paoParcelId: '9000008019', county: 'Manatee', dorUseCode: '00', landUseDescription: 'Vacant Residential Platted', lotSqft: 10578 },
        _floodZone: { floodZone: 'X' },
        _waterGis: { checked: true },
        _poolPermits: { poolPermit: livePool, enclosurePermit: null },
        _addressAudit: { county: 'Manatee', houseNumber: '410', streetExists: true, hasExactMatch: true, parcelCount: 1, nearestNumbers: [] },
        _permitBuildingFacts: { source: 'accela_live', agency: 'MANATEE', agencyLabel: 'Manatee', permitNo: 'BLD9902-0001', conditionedSqft: 4282, stories: 2, issuedAt: '2026-02-24' },
      },
      ai_analysis: {},
      verified_overrides: {},
      expires_at: new Date(Date.now() + 86400_000).toISOString(),
      data_saved_at: new Date().toISOString(),
    };
    mockDbHandler = (table) => (table === 'property_lookups' ? fakeTable(cachedRow) : fakeTable(null));

    const hit = await performPropertyLookup(manateeAddr, { livePermitLookup: true });
    expect(hit.enriched.poolPermit).toMatchObject({ permitNo: 'BLD9908-0001', source: 'accela_live' });
  });

  test('cache hit preserves accela_live facts and respects 6h transient cooldown without re-hitting Accela', async () => {
    const writes = [];
    const cachedRow = {
      normalized_address: ADDRESS.toUpperCase(),
      lat: 27.01,
      lng: -82.34,
      property_record: {
        ...trioRecord.current(),
        _floodZone: { floodZone: 'X' },
        _waterGis: { checked: true },
        _poolPermits: { poolPermit: null, enclosurePermit: null },
        _addressAudit: { county: 'Sarasota', houseNumber: '410', streetExists: true, hasExactMatch: true, parcelCount: 1, nearestNumbers: [] },
        _permitLiveStatus: {
          outcome: 'unavailable',
          agency: 'NORTHPORT',
          checkedAt: new Date().toISOString(),
          retryAfter: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
          parserVersion: 1,
        },
      },
      ai_analysis: {},
      verified_overrides: {},
      expires_at: new Date(Date.now() + 86400_000).toISOString(),
      data_saved_at: new Date().toISOString(),
    };
    mockDbHandler = () => fakeTable(cachedRow, writes);
    const liveFn = jest.fn(async () => ({ outcome: 'found', agency: 'NORTHPORT', facts: null, poolPermits: null }));

    await performPropertyLookup(ADDRESS, { livePermitLookup: true, _livePermitLookupFn: liveFn });
    expect(liveFn).not.toHaveBeenCalled();

    // Preserves already-stored accela_live facts across cache hits (DB findPermitBuildingFacts returns null)
    cachedRow.property_record._permitBuildingFacts = {
      source: 'accela_live',
      agency: 'NORTHPORT',
      agencyLabel: 'North Port',
      permitNo: 'BRNEW-99-00101',
      conditionedSqft: 4661,
      stories: 2,
      issuedAt: '2026-06-08',
    };
    const hit = await performPropertyLookup(ADDRESS, { livePermitLookup: true, _livePermitLookupFn: liveFn });
    expect(hit.enriched.permitBuildingFacts).toMatchObject({ conditionedSqft: 4661, sourceLabel: 'North Port building permit BRNEW-99-00101, issued Jun 2026' });
    expect(liveFn).not.toHaveBeenCalled();
  });
});
