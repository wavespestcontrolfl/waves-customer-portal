const walmart = require('../services/price-scan/adapters/walmart-business');
const { selectAdapterKey, getAdapter } = require('../services/price-scan/adapters/registry');
const { specsNeedBrowser, scanProduct } = require('../services/price-scan/scanner');
const { isOnHost, SCRAPABLE_ADAPTER_KEYS, opportunityToMatch } = require('../services/price-scan/weekly-scan');
const { composeMarkEmail } = require('../services/price-scan/mark-email');
const migration = require('../models/migrations/20261214233000_seed_walmart_business_vendor');

const noSleep = () => Promise.resolve();

function htmlWithNextData(payload, { quoted = false, extraHtml = '' } = {}) {
  const idAttr = quoted ? 'id="__NEXT_DATA__"' : 'id=__NEXT_DATA__';
  return `<!doctype html><html><head>${extraHtml}</head><body><script ${idAttr} type=application/json>${JSON.stringify(payload)}</script></body></html>`;
}

function makeProductPayload(productOverrides = {}, idmlOverrides = {}) {
  return {
    props: {
      pageProps: {
        initialData: {
          data: {
            product: {
              usItemId: '284082140',
              name: 'Boracare 128oz- Borate Wood Preservative & Termite Prevention',
              brand: 'Nisus Corp',
              canonicalUrl: '/ip/Boracare-128oz-Borate-Wood-Preservative-Termite-Prevention/284082140',
              availabilityStatus: 'IN_STOCK',
              isConditionNew: true,
              conditionType: 'New',
              priceInfo: { currentPrice: { price: 84.29, currencyUnit: 'USD' } },
              sellerName: null,
              sellerDisplayName: 'USA Supply',
              fulfillmentType: 'MARKETPLACE',
              fulfillmentOptions: [
                { type: 'SHIPPING', availabilityStatus: 'IN_STOCK' },
                { type: 'PICKUP', availabilityStatus: 'NOT_AVAILABLE' },
              ],
              ...productOverrides,
            },
            idml: {
              longDescription: '<p>EPA Reg. No. 64405-1. Concentrated borate wood treatment.</p>',
              specifications: [],
              ...idmlOverrides,
            },
          },
        },
      },
    },
  };
}

function makeFetch({ status = 200, url = 'https://business.walmart.com/ip/284082140', body = '' } = {}) {
  return jest.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    url,
    text: async () => body,
  }));
}

const vendor = {
  vendor_id: 'wm-id',
  name: 'Walmart Business',
  website: 'https://www.walmart.com',
  url: 'https://business.walmart.com/ip/284082140',
};
const boracare = {
  name: 'Bora-Care',
  productName: 'Bora-Care',
  epaReg: '64405-1',
  quantity: '1 gal',
  baseline: { vendor: 'SiteOne', price: 110, quantity: '1 gal' },
};

describe('walmart-business adapter', () => {
  beforeEach(() => walmart.resetState());

  describe('registry routing, host validation, and apiOnly batching', () => {
    test('routes walmart.com and business.walmart.com to the walmart adapter', () => {
      expect(selectAdapterKey({ name: 'Walmart Business', website: 'https://www.walmart.com' })).toBe('walmart');
      expect(selectAdapterKey({ url: 'https://business.walmart.com/ip/284082140' })).toBe('walmart');
      expect(selectAdapterKey({ host: 'walmart.com' })).toBe('walmart');
      expect(getAdapter('walmart').key).toBe('walmart');
      expect(getAdapter('walmart').apiOnly).toBe(true);
      expect(SCRAPABLE_ADAPTER_KEYS).toContain('walmart');
    });

    test('rejects international, spoofed, and name-only Walmart hosts', () => {
      for (const bad of [
        { website: 'https://www.walmart.com.mx' },
        { website: 'https://www.walmart.ca' },
        { website: 'https://notwalmart.com' },
        { website: 'https://walmart.com.evil.com' },
        { website: 'https://walmart.com@127.0.0.1/ip/284082140' },
        { name: 'Walmart Business' },
      ]) {
        expect(selectAdapterKey(bad)).toBe('generic');
      }
    });

    test('isOnHost validates both business.walmart.com and www.walmart.com against www.walmart.com', () => {
      expect(isOnHost('https://business.walmart.com/ip/284082140', 'https://www.walmart.com')).toBe(true);
      expect(isOnHost('https://www.walmart.com/ip/284082140', 'https://www.walmart.com')).toBe(true);
      expect(isOnHost('https://www.walmart.com.mx/ip/284082140', 'https://www.walmart.com')).toBe(false);
      expect(isOnHost('https://www.walmart.ca/ip/284082140', 'https://www.walmart.com')).toBe(false);
      expect(isOnHost('https://notwalmart.com/ip/284082140', 'https://www.walmart.com')).toBe(false);
      expect(isOnHost('https://walmart.com.evil.com/ip/284082140', 'https://www.walmart.com')).toBe(false);
    });

    test('specsNeedBrowser is false for a Walmart-only batch (no Chromium launch)', () => {
      expect(specsNeedBrowser([{ product: boracare, vendors: [vendor] }])).toBe(false);
    });
  });

  describe('curated URL parsing', () => {
    test('extracts usItemId from curated /ip/ URLs and rejects search or foreign URLs', () => {
      expect(walmart.itemIdFromUrl('https://business.walmart.com/ip/284082140')).toBe('284082140');
      expect(walmart.itemIdFromUrl('https://www.walmart.com/ip/Boracare-128oz/284082140?athbdg=L1100')).toBe('284082140');
      expect(walmart.itemIdFromUrl('https://business.walmart.com/ip/284082140?selectedSellerId=10101')).toBeNull();
      expect(walmart.itemIdFromUrl('https://business.walmart.com/ip/284082140?sellerId=123')).toBeNull();
      expect(walmart.itemIdFromUrl('https://business.walmart.com/ip/284082140?offerId=ABC')).toBeNull();
      expect(walmart.itemIdFromUrl('https://business.walmart.com/search?q=Bora-Care')).toBeNull();
      expect(walmart.itemIdFromUrl('https://www.walmart.com.mx/ip/284082140')).toBeNull();
      expect(walmart.itemIdFromUrl('https://notwalmart.com/ip/284082140')).toBeNull();
      expect(walmart.itemIdFromUrl(null)).toBeNull();
    });

    test('returns null with zero network calls when no curated URL is provided', async () => {
      const f = makeFetch({ body: htmlWithNextData(makeProductPayload()) });
      const res = await walmart.fetchCandidate(null, { ...vendor, url: null }, boracare, { walmartDeps: { fetch: f, sleep: noSleep } });
      expect(res).toBeNull();
      expect(f).not.toHaveBeenCalled();
    });
  });

  describe('product payload extraction and guards', () => {
    test('parses unquoted __NEXT_DATA__ even when PerimeterX beacon script exists on a 200 page', async () => {
      const html = htmlWithNextData(makeProductPayload(), {
        quoted: false,
        extraHtml: '<script src="/px-captcha/beacon.js">window._pxAppId="perimeterx";</script>',
      });
      const f = makeFetch({ body: html });
      const cand = await walmart.fetchCandidate(null, vendor, boracare, { walmartDeps: { fetch: f, sleep: noSleep } });
      expect(cand).toMatchObject({
        price: 84.29,
        currency: 'USD',
        availability: 'in_stock',
        quantity: '128 oz',
        seller_name: 'USA Supply',
        fulfillment_type: 'MARKETPLACE',
        vendor_sku: '284082140',
        vendor_id: 'wm-id',
        vendor: 'Walmart Business',
        source_url: 'https://business.walmart.com/ip/Boracare-128oz-Borate-Wood-Preservative-Termite-Prevention/284082140',
      });
      expect(cand.text).toContain('64405-1');
    });

    test('reads Walmart.com FC seller cleanly', async () => {
      const payload = makeProductPayload({
        usItemId: '584986458',
        name: 'Copy Paper 10 Ream 50 lb Case',
        canonicalUrl: '/ip/Copy-Paper/584986458',
        priceInfo: { currentPrice: { price: 39.97, currencyUnit: 'USD' } },
        sellerDisplayName: 'Walmart.com',
        fulfillmentType: 'FC',
      });
      const f = makeFetch({ url: 'https://business.walmart.com/ip/584986458', body: htmlWithNextData(payload) });
      const cand = await walmart.fetchCandidate(null, { ...vendor, url: 'https://business.walmart.com/ip/584986458' }, boracare, { walmartDeps: { fetch: f, sleep: noSleep } });
      expect(cand).toMatchObject({ price: 39.97, seller_name: 'Walmart.com', fulfillment_type: 'FC' });
    });

    test('reads size from structured specifications when title lacks size, never from free-form dilution copy', async () => {
      const payloadFromDescOnly = makeProductPayload(
        { name: 'Boracare Borate Wood Preservative' },
        { longDescription: '<p>Mix with 1 gallon of water before spraying.</p>', specifications: [] },
      );
      const c1 = walmart.parseProductPayload(payloadFromDescOnly, '284082140', vendor);
      expect(c1.quantity).toBeNull();

      const payloadWithSpec = makeProductPayload(
        { name: 'Boracare Borate Wood Preservative' },
        {
          longDescription: '<p>Mix with 5 gallons of water.</p>',
          specifications: [{ name: 'Container Size', value: '1 gal' }],
        },
      );
      const c2 = walmart.parseProductPayload(payloadWithSpec, '284082140', vendor);
      expect(c2.quantity).toBe('1 gal');
    });

    test('maps pickup-only items (SHIPPING NOT_AVAILABLE or SHIPPING omitted) to out_of_stock', () => {
      const shippingOff = makeProductPayload({
        availabilityStatus: 'IN_STOCK',
        fulfillmentOptions: [
          { type: 'SHIPPING', availabilityStatus: 'NOT_AVAILABLE' },
          { type: 'PICKUP', availabilityStatus: 'IN_STOCK' },
        ],
      });
      expect(walmart.parseProductPayload(shippingOff, '284082140', vendor).availability).toBe('out_of_stock');

      const shippingOmitted = makeProductPayload({
        availabilityStatus: 'IN_STOCK',
        fulfillmentOptions: [
          { type: 'PICKUP', availabilityStatus: 'IN_STOCK' },
        ],
      });
      const cand = walmart.parseProductPayload(shippingOmitted, '284082140', vendor);
      expect(cand.availability).toBe('out_of_stock');
      expect(cand.special_freight).toBe(true);

      const emptyFulfillment = makeProductPayload({
        availabilityStatus: 'IN_STOCK',
        fulfillmentOptions: [],
      });
      expect(walmart.parseProductPayload(emptyFulfillment, '284082140', vendor).availability).toBe('out_of_stock');
    });

    test('sets special_freight on hazmat/freight listings and ignores negative spec values like Hazardous: No', () => {
      const hazmat = makeProductPayload({
        sellerDisplayName: 'Walmart.com',
        fulfillmentType: 'FC',
        isHazmat: true,
      });
      expect(walmart.parseProductPayload(hazmat, '284082140', vendor).special_freight).toBe(true);

      const negativeHazmatSpec = makeProductPayload(
        { sellerDisplayName: 'Walmart.com', fulfillmentType: 'FC' },
        { specifications: [{ name: 'Hazardous', value: 'No' }, { name: 'Hazmat', value: 'False' }] },
      );
      expect(walmart.parseProductPayload(negativeHazmatSpec, '284082140', vendor).special_freight).toBe(false);

      const positiveHazmatSpec = makeProductPayload(
        { sellerDisplayName: 'Walmart.com', fulfillmentType: 'FC' },
        { specifications: [{ name: 'Hazardous', value: 'Yes' }] },
      );
      expect(walmart.parseProductPayload(positiveHazmatSpec, '284082140', vendor).special_freight).toBe(true);

      const freightShipMethod = makeProductPayload({
        sellerDisplayName: 'Walmart.com',
        fulfillmentType: 'FC',
        shippingOption: { shipMethod: 'TRUCK_FREIGHT' },
      });
      expect(walmart.parseProductPayload(freightShipMethod, '284082140', vendor).special_freight).toBe(true);
      const standaloneFreight = makeProductPayload({
        sellerDisplayName: 'Walmart.com',
        fulfillmentType: 'FC',
        shippingOption: { shipMethod: 'FREIGHT' },
      });
      expect(walmart.parseProductPayload(standaloneFreight, '284082140', vendor).special_freight).toBe(true);
    });

    test('keeps HTTP abort deadline active while reading the response body', async () => {
      const stalledBodyFetch = jest.fn((_url, init) => Promise.resolve({
        ok: true,
        status: 200,
        url: vendor.url,
        text: () => new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')));
        }),
      }));
      await expect(walmart.fetchCandidate(null, vendor, boracare, {
        walmartDeps: { fetch: stalledBodyFetch, sleep: noSleep, timeoutMs: 25 },
      })).rejects.toThrow(/timeout/i);
    });

    test('weekly-scan toScanSpec omits Walmart from products without a curated URL so fetchFailureOf is never masked', () => {
      const { toScanSpec } = require('../services/price-scan/weekly-scan');
      const row = {
        id: 'p1', name: 'Bora-Care', epa_reg_number: '64405-1', container_size: '1 gal', unit_size_oz: 128,
        siteone_price: 88.75, siteone_quantity: '1 gal',
      };
      const allVendors = [
        { id: 'sol', name: 'Solutions Pest & Lawn', website: 'https://www.solutionsstores.com' },
        { id: 'wm', name: 'Walmart Business', website: 'https://www.walmart.com' },
      ];
      const withoutUrl = toScanSpec(row, allVendors, new Map());
      expect(withoutUrl.vendors.map((v) => v.vendor_id)).toEqual(['sol']);

      const withSearchUrl = toScanSpec(row, allVendors, new Map([['wm', 'https://business.walmart.com/search?q=Bora-Care']]));
      expect(withSearchUrl.vendors.map((v) => v.vendor_id)).toEqual(['sol']);

      const withUrl = toScanSpec(row, allVendors, new Map([['wm', 'https://business.walmart.com/ip/284082140']]));
      expect(withUrl.vendors.map((v) => v.vendor_id)).toEqual(['sol', 'wm']);
    });

    test('weekly-scan assembleScanSpecs skips products with no eligible curated vendor before applying limit and degrades on all shape_changed', () => {
      const { assembleScanSpecs, classifyFetchFailures } = require('../services/price-scan/weekly-scan');
      const rows = [
        { id: 'p1', name: 'Top No URL', container_size: '1 gal', unit_size_oz: 128, siteone_price: 90, siteone_quantity: '1 gal' },
        { id: 'p2', name: 'Second With URL', container_size: '1 gal', unit_size_oz: 128, siteone_price: 80, siteone_quantity: '1 gal' },
      ];
      const wmOnly = [{ id: 'wm', name: 'Walmart Business', website: 'https://www.walmart.com' }];
      const urls = new Map([['p2', new Map([['wm', 'https://business.walmart.com/ip/284082140']])]]);
      const spend = new Map([['p1', 500], ['p2', 100]]);
      const specs = assembleScanSpecs(rows, urls, { limit: 1, vendors: wmOnly, spendByProduct: spend });
      expect(specs.map((s) => s.product.product_id)).toEqual(['p2']);

      const drifted = [{ product: { name: 'Bora-Care' }, scan: { verified: [], skipped: [{ vendor: 'Walmart Business', reason: 'shape_changed', detail: 'missing condition' }] } }];
      expect(classifyFetchFailures(drifted, 1).degraded).toBe(true);
    });

    test('rejects dead-item redirects when returned usItemId differs from requested ID', () => {
      const payload = makeProductPayload({ usItemId: '999888777' });
      expect(walmart.parseProductPayload(payload, '284082140', vendor)).toBeNull();
    });

    test('rejects non-new listings (refurbished / used / isConditionNew=false)', () => {
      expect(walmart.parseProductPayload(makeProductPayload({ isConditionNew: false, conditionType: 'Refurbished' }), '284082140', vendor)).toBeNull();
      expect(walmart.parseProductPayload(makeProductPayload({ isConditionNew: true, conditionType: 'Used - Like New' }), '284082140', vendor)).toBeNull();
    });

    test('throws SHAPE_CHANGED when condition or core product fields disappear and scanner records shape_changed', async () => {
      const missingCond = makeProductPayload({ isConditionNew: undefined, conditionType: undefined, condition: undefined });
      expect(() => walmart.parseProductPayload(missingCond, '284082140', vendor)).toThrow(/shape changed/i);

      const f = makeFetch({ body: htmlWithNextData(missingCond) });
      const scan = await scanProduct(boracare, [vendor], {
        fetchCandidate: (adapter, v, p) => adapter.fetchCandidate(null, v, p, { walmartDeps: { fetch: f, sleep: noSleep } }),
      });
      expect(scan.verified).toHaveLength(0);
      expect(scan.skipped).toEqual([
        expect.objectContaining({ vendor: 'Walmart Business', reason: 'shape_changed' }),
      ]);
    });

    test('preserves non-USD currency so scanner drops it as non_usd', async () => {
      const cad = makeProductPayload({ priceInfo: { currentPrice: { price: 70, currencyUnit: 'CAD' } } });
      const f = makeFetch({ body: htmlWithNextData(cad) });
      const scan = await scanProduct(boracare, [vendor], {
        fetchCandidate: (adapter, v, p) => adapter.fetchCandidate(null, v, p, { walmartDeps: { fetch: f, sleep: noSleep } }),
      });
      expect(scan.verified).toHaveLength(0);
      expect(scan.skipped[0]).toMatchObject({ reason: 'non_usd', detail: 'CAD' });
    });

    test('sanitizes unexpected canonicalUrl paths back to safe business.walmart.com/ip/<id>', () => {
      expect(walmart.canonicalProofUrl({ canonicalUrl: '//evil.example/ip/284082140' }, '284082140'))
        .toBe('https://business.walmart.com/ip/284082140');
      expect(walmart.canonicalProofUrl({ canonicalUrl: '/ip/../../other/284082140' }, '284082140'))
        .toBe('https://business.walmart.com/ip/284082140');
    });
  });

  describe('block detection and 1-strike circuit breaker', () => {
    test.each([403, 412, 429, 503])('HTTP %s throws VENDOR_BLOCKED and trips 1-strike circuit breaker', async (status) => {
      let clock = 10_000;
      const f = makeFetch({ status, body: 'Access Denied' });
      const opts = { walmartDeps: { fetch: f, sleep: noSleep, now: () => clock } };

      await expect(walmart.fetchCandidate(null, vendor, boracare, opts)).rejects.toMatchObject({ code: 'VENDOR_BLOCKED' });
      expect(f).toHaveBeenCalledTimes(1);

      // Second call skips network while breaker is open
      await expect(walmart.fetchCandidate(null, vendor, boracare, opts)).rejects.toMatchObject({ code: 'VENDOR_BLOCKED' });
      expect(f).toHaveBeenCalledTimes(1);

      // After cooldown, breaker resets cleanly
      clock += walmart.BLOCK_COOLDOWN_MS + 1;
      f.mockResolvedValueOnce({ ok: true, status: 200, url: vendor.url, text: async () => htmlWithNextData(makeProductPayload()) });
      const recovered = await walmart.fetchCandidate(null, vendor, boracare, opts);
      expect(recovered.price).toBe(84.29);
      expect(f).toHaveBeenCalledTimes(2);
    });

    test('redirect to /blocked or HTTP 200 missing __NEXT_DATA__ throws VENDOR_BLOCKED', async () => {
      const blockedRedirect = makeFetch({ status: 200, url: 'https://business.walmart.com/blocked?url=abc', body: '<html>Robot or human?</html>' });
      await expect(walmart.fetchCandidate(null, vendor, boracare, { walmartDeps: { fetch: blockedRedirect, sleep: noSleep } }))
        .rejects.toMatchObject({ code: 'VENDOR_BLOCKED' });

      walmart.resetState();
      const empty200 = makeFetch({ status: 200, body: '<html><body>Press & Hold</body></html>' });
      await expect(walmart.fetchCandidate(null, vendor, boracare, { walmartDeps: { fetch: empty200, sleep: noSleep } }))
        .rejects.toMatchObject({ code: 'VENDOR_BLOCKED' });

      walmart.resetState();
      const shellNextData = makeFetch({ status: 200, body: htmlWithNextData({ props: { pageProps: {} } }) });
      await expect(walmart.fetchCandidate(null, vendor, boracare, { walmartDeps: { fetch: shellNextData, sleep: noSleep } }))
        .rejects.toMatchObject({ code: 'VENDOR_BLOCKED' });
    });

    test('HTTP 404 or pageProps.statusCode 404 returns null without tripping breaker', async () => {
      const f = makeFetch({ status: 404, body: 'Not found' });
      const opts = { walmartDeps: { fetch: f, sleep: noSleep } };
      expect(await walmart.fetchCandidate(null, vendor, boracare, opts)).toBeNull();

      f.mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: vendor.url,
        text: async () => htmlWithNextData({ props: { pageProps: { statusCode: 404 } } }),
      });
      expect(await walmart.fetchCandidate(null, vendor, boracare, opts)).toBeNull();
      expect(f).toHaveBeenCalledTimes(2);
    });

    test('HTTP 500 throws retryable fetch error without tripping VENDOR_BLOCKED breaker', async () => {
      const f = makeFetch({ status: 500, body: 'Internal Server Error' });
      const opts = { walmartDeps: { fetch: f, sleep: noSleep } };
      await expect(walmart.fetchCandidate(null, vendor, boracare, opts)).rejects.toThrow(/walmart http 500/);

      f.mockResolvedValueOnce({ ok: true, status: 200, url: vendor.url, text: async () => htmlWithNextData(makeProductPayload()) });
      const ok = await walmart.fetchCandidate(null, vendor, boracare, opts);
      expect(ok.price).toBe(84.29);
    });
  });

  describe('end-to-end opportunity and Mark draft rendering', () => {
    test('carries seller_name into Mark draft and labels Walmart shipping as estimated', async () => {
      const f = makeFetch({ body: htmlWithNextData(makeProductPayload()) });
      const scan = await scanProduct(boracare, [vendor], {
        fetchCandidate: (adapter, v, p) => adapter.fetchCandidate(null, v, p, { walmartDeps: { fetch: f, sleep: noSleep } }),
      });
      expect(scan.opportunity.isOpportunity).toBe(true);
      expect(scan.opportunity.best.shipping).toMatchObject({ amount: 15, basis: 'estimated' });
      expect(scan.opportunity.best.landedPrice).toBe(99.29);

      const match = opportunityToMatch(boracare, scan);
      expect(match.competitor.seller_name).toBe('USA Supply');

      const draft = composeMarkEmail([match]);
      expect(draft).not.toBeNull();
      expect(draft.html).toContain('sold by USA Supply');
      expect(draft.text).toContain('Walmart Business (sold by USA Supply)');
      expect(draft.text).toContain('shipping estimated ~$15.00 (not a quote)');
    });
  });
});

describe('20261214233000_seed_walmart_business_vendor migration', () => {
  function makeMockKnex(initialRows = []) {
    const rows = initialRows.map((r, i) => ({ id: r.id || `v-${i + 1}`, ...r }));
    const query = (table) => {
      let preds = [];
      const chain = {
        where(cond) { preds.push((r) => Object.entries(cond).every(([k, v]) => r[k] === v)); return chain; },
        whereRaw(sql, bindings = []) {
          if (/LOWER\(name\)/i.test(sql)) {
            const targets = bindings.length
              ? [String(bindings[0] || '').toLowerCase()]
              : ['walmart business', 'walmart'];
            preds.push((r) => targets.includes(String(r.name || '').toLowerCase()));
          }
          return chain;
        },
        async first() { return rows.find((r) => preds.every((p) => p(r))) || null; },
        async insert(row) { rows.push({ id: `v-${rows.length + 1}`, ...row }); return [row]; },
        async update(patch) {
          for (const r of rows) {
            if (preds.every((p) => p(r))) Object.assign(r, patch);
          }
          return 1;
        },
      };
      return table === 'vendors' ? chain : null;
    };
    query.schema = {
      hasTable: async (t) => t === 'vendors',
      hasColumn: async () => true,
    };
    query._rows = rows;
    return query;
  }

  test('seeds code 26 with price_scraping_enabled false and is idempotent on rerun', async () => {
    const knex = makeMockKnex();
    await migration.up(knex);
    expect(knex._rows).toHaveLength(1);
    expect(knex._rows[0]).toMatchObject({
      code: 26,
      name: 'Walmart Business',
      type: 'online',
      website: 'https://www.walmart.com',
      price_scraping_enabled: false,
      scraping_priority: 'high',
      active: true,
    });

    await migration.up(knex);
    expect(knex._rows).toHaveLength(1);

    await migration.down(knex);
    expect(knex._rows).toHaveLength(1); // documented no-op
  });

  test('backfills code 26 when an existing Walmart Business row lacks a code', async () => {
    const knex = makeMockKnex([{ id: 'existing-wm', name: 'Walmart Business', code: null, website: 'https://www.walmart.com' }]);
    await migration.up(knex);
    expect(knex._rows).toHaveLength(1);
    expect(knex._rows[0].code).toBe(26);
  });

  test('throws clearly if another vendor already holds code 26', async () => {
    const knex = makeMockKnex([{ id: 'other', name: 'Other Shop', code: 26, website: 'https://other.example' }]);
    await expect(migration.up(knex)).rejects.toThrow(/already holds code 26/);
  });
});
