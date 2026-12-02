const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Readable } = require('stream');

describe('Live portal error fixes (2026-12-01)', () => {
  describe('1. Tax Advisor Sunday cron uses exported singleton', () => {
    test('scheduler.js calls TaxAdvisor.generateWeeklyReport() directly without new TaxAdvisor()', () => {
      const src = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
      expect(src).not.toMatch(/new TaxAdvisor\(/);
      expect(src).toMatch(/TaxAdvisor\.generateWeeklyReport\(\)/);
    });
  });

  describe('2. Sentry Express error filter drops Joi 400 and operational 4xx noise', () => {
    const { shouldCaptureSentryError } = require('../middleware/errors');

    test('skips Joi validation errors, operational 4xx, and explicit 4xx status errors', () => {
      expect(shouldCaptureSentryError({ isJoi: true, message: 'Phone must be in +1XXXXXXXXXX format' })).toBe(false);
      expect(shouldCaptureSentryError({ isOperational: true, statusCode: 400, message: 'Bad input' })).toBe(false);
      expect(shouldCaptureSentryError({ isOperational: true, message: 'Default operational 400' })).toBe(false);
      expect(shouldCaptureSentryError({ status: 404, message: 'Not found' })).toBe(false);
      expect(shouldCaptureSentryError({ statusCode: 422, message: 'Unprocessable' })).toBe(false);
      expect(shouldCaptureSentryError(null)).toBe(false);
    });

    test('captures 5xx and unexpected server errors', () => {
      expect(shouldCaptureSentryError(new Error('unexpected crash'))).toBe(true);
      expect(shouldCaptureSentryError({ isOperational: true, statusCode: 503, message: 'Upstream down' })).toBe(true);
      expect(shouldCaptureSentryError({ status: 500, message: 'Server error' })).toBe(true);
    });
  });

  describe('3. Feature-gate boot logging batches under Railway 500 logs/sec limit', () => {
    test('logGateStatus prints every gate status token in batched lines (<100 console.log calls)', () => {
      const featureGates = require('../config/feature-gates');
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        featureGates.logGateStatus();
        const totalGates = Object.keys(featureGates.gates).length;
        expect(totalGates).toBeGreaterThan(100);
        expect(logSpy.mock.calls.length).toBeLessThan(120);
        const joined = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
        for (const [name, enabled] of Object.entries(featureGates.gates)) {
          expect(joined).toContain(`${name}: ${enabled ? 'ENABLED' : 'DISABLED'}`);
        }
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  describe('4. Plan-restart snapshot totals match quarterly per-application rounding', () => {
    const {
      pricingBundleMatchesEstimateTotals,
      planRestartSnapshotMatchesTotals,
    } = require('../services/estimate-pricing-bundle-utils');
    const { buildPricingBundle, sentSnapshotServesAsIs } = require('../routes/estimate-public');

    function quarterlyPestRestartData({ pa, ann, mo }) {
      return {
        engineInputs: { homeSqFt: 2364, lotSqFt: 9000, stories: 1, propertyType: 'single_family', services: { pest: { frequency: 'quarterly', version: 'v2' } } },
        noEngagementAutomation: true,
        planRestart: { families: ['pest_control'], mintedAt: '2026-11-23T19:22:00.000Z' },
        result: {
          hasRecurring: true,
          hasOneTime: true,
          quoteRequired: false,
          fieldVerify: [],
          engineVersion: 'test',
          recurring: {
            serviceCount: 1, tier: 'Bronze', waveGuardTier: 'Bronze', discount: 0, monthlyTotal: mo, annualTotal: ann, annualAfterDiscount: ann,
            services: [{ name: 'Pest Control', service: 'pest_control', mo, monthly: mo, perTreatment: pa, visitsPerYear: 4, annualAfterDiscount: ann, pricingVersion: 'v2' }],
          },
          oneTime: { items: [], specItems: [], total: 99, tmInstall: 0, membershipFee: 99, otSubtotal: 99 },
          totals: { monthlyTotal: mo, annualTotal: ann, onetimeTotal: 99 },
          results: {
            pestTiers: [
              { label: 'Quarterly', pa, apps: 4, ann, mo, init: 99, recommended: true, pricingVersion: 'v2' },
              { label: 'Bi-Monthly', pa: 83.6, apps: 6, ann: 501.6, mo: 41.8, init: 99, recommended: false, dimmed: true, pricingVersion: 'v2' },
              { label: 'Monthly', pa: 74.1, apps: 12, ann: 889.2, mo: 74.1, init: 99, recommended: false, dimmed: true, pricingVersion: 'v2' },
            ],
          },
        },
        setupFeeQuote: { amount: 99, kind: 'waveguard_membership' },
      };
    }

    test('accepts $380/yr ($95 x 4, $31.67/mo -> $380.04 bundle annual) for plan_restart and serves snapshot as-is', async () => {
      const estData = quarterlyPestRestartData({ pa: 95, ann: 380, mo: 31.67 });
      const row = {
        id: 'pr-380',
        source: 'plan_restart',
        status: 'sent',
        sent_at: '2026-11-23T19:22:00.000Z',
        customer_id: null,
        waveguard_tier: 'Bronze',
        monthly_total: 31.67,
        annual_total: 380,
        onetime_total: 99,
        estimate_data: JSON.stringify(estData),
      };
      const frozen = await buildPricingBundle(row, { monthlyBilled: false });
      const sentData = { ...estData, sendSnapshot: { pricingBundle: frozen } };

      expect(pricingBundleMatchesEstimateTotals(frozen, row)).toBe(false);
      expect(planRestartSnapshotMatchesTotals(frozen, row, sentData)).toBe(true);
      expect(sentSnapshotServesAsIs(frozen, row, sentData)).toBe(true);
      // Unrelated source or drifted total still fails closed.
      expect(planRestartSnapshotMatchesTotals(frozen, { ...row, source: null }, sentData)).toBe(false);
      expect(planRestartSnapshotMatchesTotals(frozen, { ...row, annual_total: 390 }, sentData)).toBe(false);
    });

    test('accepts multi-service plan_restart when itemized visit totals sum to annual_total', () => {
      const bundle = {
        frequencies: [
          {
            key: 'quarterly',
            monthly: 81.67,
            annual: 980.04,
            perServiceTreatments: [
              { displayPrice: 95, visitsPerYear: 4 },
              { displayPrice: 100, visitsPerYear: 6 },
            ],
          },
        ],
      };
      const row = { source: 'plan_restart', monthly_total: 81.67, annual_total: 980 };
      const estData = { planRestart: { families: ['pest_control', 'lawn_care'] } };
      expect(planRestartSnapshotMatchesTotals(bundle, row, estData)).toBe(true);
      expect(planRestartSnapshotMatchesTotals(bundle, { ...row, annual_total: 981 }, estData)).toBe(false);
    });
  });

  describe('5. Short-url fits >40-char engagement purposes without truncation or suffix collisions', () => {
    test('compacts estimate_engage_*_not_ready and _accept to <=40 chars and preserves uniqueness', async () => {
      jest.resetModules();
      const inserts = [];
      jest.doMock('../models/db', () => {
        const mockDb = jest.fn(() => {
          const b = {};
          b.insert = jest.fn((payload) => { inserts.push(payload); return b; });
          b.returning = jest.fn(async () => [{ code: inserts[inserts.length - 1].code }]);
          return b;
        });
        mockDb.raw = jest.fn((x) => x);
        mockDb.fn = { now: jest.fn(() => 'NOW()') };
        return mockDb;
      });
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

      const { createShortCode } = require('../services/short-url');
      await createShortCode('https://portal.wavespestcontrol.com/estimate/a', {
        kind: 'estimate',
        channel: 'email',
        purpose: 'estimate_engage_viewed_gone_quiet_72h_not_ready',
      });
      await createShortCode('https://portal.wavespestcontrol.com/estimate/a', {
        kind: 'estimate',
        channel: 'email',
        purpose: 'estimate_engage_viewed_gone_quiet_72h_accept',
      });
      await createShortCode('https://portal.wavespestcontrol.com/estimate/a', {
        kind: 'estimate',
        channel: 'email',
        purpose: 'very_long_future_engagement_rule_name_with_extra_detail_not_ready',
      });
      await createShortCode('https://portal.wavespestcontrol.com/estimate/a', {
        kind: 'estimate',
        channel: 'email',
        purpose: 'very_long_future_engagement_rule_name_with_extra_detail_accept',
      });

      const purposes = inserts.map((r) => r.purpose);
      for (const p of purposes) expect(p.length).toBeLessThanOrEqual(40);
      expect(purposes[0]).toBe('est_eng_viewed_gone_quiet_72h_not_ready');
      expect(purposes[1]).toBe('est_eng_viewed_gone_quiet_72h_accept');
      expect(purposes[2]).not.toBe(purposes[3]);
      expect(purposes[2].endsWith('_not_ready')).toBe(true);
      expect(purposes[3].endsWith('_accept')).toBe(true);
      jest.dontMock('../models/db');
      jest.dontMock('../services/logger');
    });
  });

  describe('6. PostHog ingest proxy detaches upload close listener and emits no MaxListeners warning', () => {
    test('streaming response with extra close listeners does not emit MaxListenersExceededWarning', async () => {
      jest.resetModules();
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      const origFetch = global.fetch;
      const origGate = process.env.GATE_POSTHOG_INGEST_PROXY;
      const warnings = [];
      const onWarning = (w) => { if (w && w.name === 'MaxListenersExceededWarning') warnings.push(w); };
      process.on('warning', onWarning);
      let srv;
      try {
        process.env.GATE_POSTHOG_INGEST_PROXY = 'true';
        global.fetch = jest.fn(async () => ({
          status: 200,
          headers: new Map([['content-type', 'application/javascript']]),
          body: Readable.toWeb(Readable.from([Buffer.from('console.log(1);')])),
        }));
        const router = require('../routes/posthog-ingest');
        const app = express();
        // Simulate morgan + Sentry close listeners on ServerResponse.
        app.use((req, res, next) => {
          res.once('close', () => {});
          res.once('close', () => {});
          next();
        });
        app.use('/ingest', router);
        srv = await new Promise((resolve) => {
          const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const port = srv.address().port;
        const status = await new Promise((resolve, reject) => {
          const req = http.request(`http://127.0.0.1:${port}/ingest/static/array.js`, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          });
          req.on('error', reject);
          req.end();
        });
        expect(status).toBe(200);
        await new Promise((r) => setImmediate(r));
        expect(warnings).toHaveLength(0);
      } finally {
        process.off('warning', onWarning);
        if (srv) await new Promise((resolve) => srv.close(resolve));
        global.fetch = origFetch;
        if (origGate === undefined) delete process.env.GATE_POSTHOG_INGEST_PROXY;
        else process.env.GATE_POSTHOG_INGEST_PROXY = origGate;
        jest.dontMock('../services/logger');
      }
    });
  });

  describe('7. SEO site auditor classifies nested blog URLs cleanly and avoids false schema/duplicate alarms', () => {
    const siteAuditor = require('../services/seo/site-auditor');

    test('classifyUrlType marks top-level service pages as service_page and nested category posts as blog', () => {
      expect(siteAuditor.classifyUrlType('https://www.wavespestcontrol.com/')).toBe('service_page');
      expect(siteAuditor.classifyUrlType('https://www.wavespestcontrol.com/pest-control-bradenton-fl/')).toBe('service_page');
      expect(siteAuditor.classifyUrlType('https://www.wavespestcontrol.com/lawn-care/')).toBe('service_page');
      expect(siteAuditor.classifyUrlType('https://www.wavespestcontrol.com/pest-control/ant-control-in-bradenton/')).toBe('blog');
      expect(siteAuditor.classifyUrlType('https://www.wavespestcontrol.com/lawn-care/chinch-bugs-florida/')).toBe('blog');
      expect(siteAuditor.classifyUrlType('https://www.wavespestcontrol.com/termite/termite-bond/')).toBe('blog');
    });

    test('site-auditor source drops removed 404 seeds (/mosquito-control/, /tree-and-shrub/) and uses schema_missing', () => {
      const src = fs.readFileSync(path.join(__dirname, '../services/seo/site-auditor.js'), 'utf8');
      expect(src).not.toContain("'/mosquito-control/'");
      expect(src).not.toContain("'/tree-and-shrub/'");
      expect(src).not.toMatch(/!r\.has_local_business_schema && r\.url\.includes\('pest-control'\)/);
    });

    test('runSiteAudit merges blog_posts onto existing sitemap category URL, skips redirect duplicates, and counts 0 missing schema for blog posts', async () => {
      jest.resetModules();
      const fetchedUrls = [];
      let updatedRun = null;
      const insertedAudits = [];
      const makeQ = (rows = [], { first = null, returning } = {}) => {
        const q = {};
        for (const m of ['where', 'whereIn', 'orWhereNull', 'orderBy', 'select', 'onConflict', 'merge']) {
          q[m] = jest.fn((arg) => { if (typeof arg === 'function') arg.call(q, q); return q; });
        }
        q.insert = jest.fn((payload) => {
          if (returning) q._ret = returning;
          else insertedAudits.push(payload);
          return q;
        });
        q.returning = jest.fn(async () => q._ret || [{ id: 'run-1' }]);
        q.update = jest.fn(async (patch) => { updatedRun = { ...(updatedRun || {}), ...patch }; return 1; });
        q.first = jest.fn(async () => first);
        q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
        return q;
      };
      const dbMock = jest.fn((table) => {
        if (table === 'seo_site_audit_runs') return makeQ([], { first: null, returning: [{ id: 'run-1' }] });
        if (table === 'blog_posts') {
          return makeQ([
            { id: 'bp-1', title: 'Ant Guide', slug: 'ant-guide', keyword: 'ant control', city: 'Bradenton' },
            { id: 'bp-2', title: 'Old Redirect', slug: 'old-slug', keyword: 'ants', city: 'Bradenton' },
          ]);
        }
        if (table === 'seo_page_audits') return makeQ([]);
        if (table === 'seo_audit_issue_trends') return makeQ([]);
        return makeQ([]);
      });
      jest.doMock('../models/db', () => dbMock);
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      const origFetch = global.fetch;
      const origGKey = process.env.GOOGLE_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      try {
        const blogHtml = '<html><head><title>Ant Guide in Bradenton</title><meta name="description" content="Call Waves Pest Control in Bradenton for ant control today."><script type="application/ld+json">{"@type":"BlogPosting"}</script></head><body><h1>Ant Guide</h1><h2>Steps</h2><p>' + 'word '.repeat(350) + 'Waves Pest Control 941-297-3334 Bradenton</p></body></html>';
        const makeSvcHtml = (u) => `<html><head><title>Waves Service ${u}</title><meta name="description" content="Call Waves Pest Control in Bradenton for pest control today."><script type="application/ld+json">{"@type":"LocalBusiness"}</script></head><body><h1>Pest Control</h1><h2>Plan</h2><p>${'word '.repeat(350)}Waves Pest Control 941-297-3334 Bradenton</p></body></html>`;
        global.fetch = jest.fn(async (url) => {
          fetchedUrls.push(String(url));
          if (String(url).endsWith('/old-slug/')) {
            return { ok: true, status: 200, url: 'https://www.wavespestcontrol.com/pest-control/ant-guide/', text: async () => blogHtml };
          }
          if (String(url).includes('/pest-control/ant-guide/')) {
            return { ok: true, status: 200, url: String(url), text: async () => blogHtml };
          }
          return { ok: true, status: 200, url: String(url), text: async () => makeSvcHtml(String(url)) };
        });
        const auditor = require('../services/seo/site-auditor');
        auditor.discoverUrlsFromSitemaps = jest.fn(async () => ['https://www.wavespestcontrol.com/pest-control/ant-guide/']);
        await auditor.runSiteAudit({ domain: 'wavespestcontrol.com' });

        // Did not request dead 404 seeds or duplicate root /ant-guide/
        expect(fetchedUrls).not.toContain('https://www.wavespestcontrol.com/mosquito-control/');
        expect(fetchedUrls).not.toContain('https://www.wavespestcontrol.com/tree-and-shrub/');
        expect(fetchedUrls).not.toContain('https://www.wavespestcontrol.com/ant-guide/');
        // Redirected /old-slug/ -> /pest-control/ant-guide/ was skipped instead of creating duplicate title/content
        expect(insertedAudits.map((a) => a.url)).not.toContain('https://www.wavespestcontrol.com/old-slug/');
        expect(updatedRun.pages_missing_schema).toBe(0);
        expect(updatedRun.pages_with_duplicate_titles).toBe(0);
      } finally {
        global.fetch = origFetch;
        if (origGKey !== undefined) process.env.GOOGLE_API_KEY = origGKey;
        jest.dontMock('../models/db');
        jest.dontMock('../services/logger');
      }
    });
  });

  describe('8. County scrapers honor COUNTY_LOOKUP_UA when set and keep WavesPortal fallback', () => {
    test('clerk-deed-list uses COUNTY_LOOKUP_UA when configured and sends Accept-Language', async () => {
      const { fetchDayList, USER_AGENT } = require('../services/mail/clerk-deed-list');
      const prevUa = process.env.COUNTY_LOOKUP_UA;
      const seenHeaders = [];
      const fakeFetch = jest.fn(async (_url, opts) => {
        seenHeaders.push(opts.headers);
        return { status: 403, headers: { get: () => null }, body: { getReader: () => ({ read: async () => ({ done: true }) }) } };
      });
      try {
        delete process.env.COUNTY_LOOKUP_UA;
        await expect(fetchDayList('2026-11-20', { fetchImpl: fakeFetch })).rejects.toThrow('HTTP 403');
        expect(seenHeaders[0]['User-Agent']).toBe(USER_AGENT);
        expect(seenHeaders[0]['Accept-Language']).toBe('en-US,en;q=0.9');

        process.env.COUNTY_LOOKUP_UA = 'Mozilla/5.0 (TestBrowser/1.0)';
        await expect(fetchDayList('2026-11-20', { fetchImpl: fakeFetch })).rejects.toThrow('HTTP 403');
        expect(seenHeaders[1]['User-Agent']).toBe('Mozilla/5.0 (TestBrowser/1.0)');
      } finally {
        if (prevUa === undefined) delete process.env.COUNTY_LOOKUP_UA;
        else process.env.COUNTY_LOOKUP_UA = prevUa;
      }
    });

    test('manatee-permit-sync fetchWithSession uses COUNTY_LOOKUP_UA when configured', async () => {
      const { _private: { fetchWithSession } } = require('../services/property-lookup/manatee-permit-sync');
      const prevUa = process.env.COUNTY_LOOKUP_UA;
      const origFetch = global.fetch;
      const seenHeaders = [];
      try {
        global.fetch = jest.fn(async (_url, opts) => {
          seenHeaders.push(opts.headers);
          return { ok: true, status: 200, url: _url, text: async () => 'ok', headers: { getSetCookie: () => [] } };
        });
        process.env.COUNTY_LOOKUP_UA = 'Mozilla/5.0 (TestChrome/1.0)';
        await fetchWithSession('https://aca-prod.accela.com/MANATEE/Default.aspx', {
          cookies: [],
          timeoutMs: 5000,
          referer: 'https://aca-prod.accela.com/MANATEE/',
          step: 'test',
        });
        expect(seenHeaders[0]['User-Agent']).toBe('Mozilla/5.0 (TestChrome/1.0)');
        expect(seenHeaders[0]['Accept-Language']).toBe('en-US,en;q=0.9');
      } finally {
        global.fetch = origFetch;
        if (prevUa === undefined) delete process.env.COUNTY_LOOKUP_UA;
        else process.env.COUNTY_LOOKUP_UA = prevUa;
      }
    });
  });

  describe('9. Inactive billing SMS templates skip cleanly without CONTRACT_VIOLATION or false error logs', () => {
    test('payment-expiry skips SMS quietly when template is inactive and still creates alert on fresh email', async () => {
      jest.resetModules();
      const alertInsert = jest.fn(async () => [1]);
      const interactionInsert = jest.fn(async () => [1]);
      const sendCustomerMessage = jest.fn();
      const loggerMock = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const makeQuery = (rows = [], { first = null, insert } = {}) => {
        const q = {};
        for (const m of ['join', 'from', 'where', 'andWhere', 'whereNull', 'whereIn', 'whereNotIn', 'whereRaw', 'orWhere', 'orWhereExists', 'orWhereNotIn']) {
          q[m] = jest.fn((arg) => { if (typeof arg === 'function') arg.call(q); return q; });
        }
        q.select = jest.fn(() => q);
        q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
        q.first = jest.fn(async () => first);
        q.insert = insert || jest.fn(async () => [1]);
        return q;
      };
      const dbMock = jest.fn((table) => {
        if (table === 'payment_methods as pm') {
          return makeQuery([{ id: 'pm-1', customer_id: 'cust-1', last_four: '4242', exp_month: '12', exp_year: '2026', card_brand: 'Visa' }]);
        }
        if (table === 'customers') {
          return makeQuery([], { first: { id: 'cust-1', first_name: 'Pat', last_name: 'Customer', phone: '+19415550100' } });
        }
        if (table === 'sms_log') return makeQuery([], { first: null });
        if (table === 'inventory_alerts') return makeQuery([], { insert: alertInsert });
        if (table === 'customer_interactions') return makeQuery([], { insert: interactionInsert });
        throw new Error(`Unexpected table ${table}`);
      });
      dbMock.schema = { hasColumn: jest.fn(async () => true) };
      dbMock.fn = { now: jest.fn(() => 'NOW()') };
      dbMock.raw = jest.fn((x) => x);

      jest.doMock('../models/db', () => dbMock);
      jest.doMock('../services/logger', () => loggerMock);
      jest.doMock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage }));
      jest.doMock('../services/sms-template-renderer', () => ({ renderSmsTemplate: jest.fn(async () => undefined) }));
      jest.doMock('../services/payment-lifecycle-email', () => ({
        sendPaymentMethodExpiring: jest.fn(async () => ({ ok: true, deliveryOutcome: 'accepted' })),
      }));
      jest.doMock('../services/annual-prepay-renewals', () => ({
        getCardExpiryExemptions: jest.fn(async () => ({ customerIds: new Set(), chargeMethodIdsByCustomer: new Map() })),
      }));
      jest.doMock('../services/card-expiry-exemptions', () => ({
        emptyCardExpiryExemptions: jest.fn(() => ({ customerIds: new Set(), chargeMethodIdsByCustomer: new Map() })),
        isCardExpiryExemptMethod: jest.fn(() => false),
        cardExpiryAlertResolvableCustomerIds: jest.fn(() => new Set()),
      }));

      const paymentExpiry = require('../services/workflows/payment-expiry');
      paymentExpiry.resolveAlertsForExemptCustomers = jest.fn(async () => {});
      const result = await paymentExpiry.checkExpiringCards();

      expect(result).toEqual({ notified: 1, totalExpiring: 1 });
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(loggerMock.error).not.toHaveBeenCalled();
      expect(alertInsert).toHaveBeenCalledTimes(1);
      expect(interactionInsert).toHaveBeenCalledWith(expect.objectContaining({
        interaction_type: 'email_outbound',
        channel: 'email',
      }));

      // Deduped email or dispute hold with inactive SMS template creates no alert and logs no error.
      alertInsert.mockClear();
      interactionInsert.mockClear();
      loggerMock.error.mockClear();
      require('../services/payment-lifecycle-email').sendPaymentMethodExpiring
        .mockResolvedValueOnce({ ok: true, deduped: true });
      await expect(paymentExpiry.checkExpiringCards()).resolves.toEqual({ notified: 0, totalExpiring: 1 });
      expect(alertInsert).not.toHaveBeenCalled();
      expect(loggerMock.error).not.toHaveBeenCalled();

      require('../services/payment-lifecycle-email').sendPaymentMethodExpiring
        .mockResolvedValueOnce({ ok: false, skipped: true, code: 'COLLECTION_HOLD_DEFER' });
      await expect(paymentExpiry.checkExpiringCards()).resolves.toEqual({ notified: 0, totalExpiring: 1 });
      expect(alertInsert).not.toHaveBeenCalled();
      expect(loggerMock.error).not.toHaveBeenCalled();

      jest.dontMock('../models/db');
      jest.dontMock('../services/logger');
      jest.dontMock('../services/messaging/send-customer-message');
      jest.dontMock('../services/sms-template-renderer');
      jest.dontMock('../services/payment-lifecycle-email');
      jest.dontMock('../services/annual-prepay-renewals');
      jest.dontMock('../services/card-expiry-exemptions');
    });

    test('admin-sms-templates.getTemplate signals opts.onInactive only for inactive rows (not missing rows)', async () => {
      jest.resetModules();
      let rowToReturn = { template_key: 'autopay_charge_success', body: 'Hi {first_name}', is_active: false };
      const dbMock = jest.fn(() => ({
        where: jest.fn().mockReturnThis(),
        first: jest.fn(async () => rowToReturn),
        insert: jest.fn(async () => [1]),
      }));
      dbMock.schema = { hasTable: jest.fn(async () => true) };
      jest.doMock('../models/db', () => dbMock);
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      jest.doMock('../services/sms-template-variants', () => ({ selectVariant: jest.fn(async () => null) }));

      const smsTemplates = require('../routes/admin-sms-templates');
      const onInactive = jest.fn();
      const inactiveResult = await smsTemplates.getTemplate('autopay_charge_success', { first_name: 'Pat' }, {}, { onInactive, audit: false });
      expect(inactiveResult).toBeNull();
      expect(onInactive).toHaveBeenCalledTimes(1);

      onInactive.mockClear();
      rowToReturn = null;
      const missingResult = await smsTemplates.getTemplate('autopay_charge_success', { first_name: 'Pat' }, {}, { onInactive, audit: false });
      expect(missingResult).toBeNull();
      expect(onInactive).not.toHaveBeenCalled();

      jest.dontMock('../models/db');
      jest.dontMock('../services/logger');
      jest.dontMock('../services/sms-template-variants');
    });
  });

  describe('10. Transaction-bound evidence loaders serialize queries to prevent pg@9 deprecation warnings', () => {
    test('loadPhoneEvidence never runs two concurrent queries when conn.isTransaction is true', async () => {
      jest.resetModules();
      let inFlight = 0;
      let maxInFlight = 0;
      const makeTrxBuilder = () => {
        const b = {};
        for (const m of ['where', 'whereIn', 'whereRaw', 'whereNot', 'whereNull', 'orderBy', 'limit', 'select', 'modify', 'andWhere']) {
          b[m] = jest.fn(() => b);
        }
        b.then = (resolve, reject) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          return new Promise((r) => setTimeout(r, 15))
            .then(() => { inFlight -= 1; return []; })
            .then(resolve, reject);
        };
        return b;
      };
      const trx = jest.fn(() => makeTrxBuilder());
      trx.isTransaction = true;
      trx.raw = jest.fn((sql) => sql);

      const { loadPhoneEvidence } = require('../services/call-promise-phone-evidence');
      const res = await loadPhoneEvidence(
        trx,
        { id: 'c1' },
        { created_at: new Date('2026-12-01T10:00:00Z'), phone_identity: '9415550100' },
        new Date('2026-12-01T12:00:00Z'),
      );
      expect(res.failures).toEqual([]);
      expect(maxInFlight).toBe(1);
    });

    test('loadSmsFulfillmentEvidence never runs two concurrent queries when conn.isTransaction is true', async () => {
      jest.resetModules();
      let inFlight = 0;
      let maxInFlight = 0;
      const makeTrxBuilder = () => {
        const b = {};
        for (const m of [
          'where', 'whereIn', 'whereRaw', 'whereNot', 'whereNull', 'whereNotNull', 'whereNotExists',
          'orWhere', 'orWhereIn', 'orWhereExists', 'orWhereRaw', 'orderBy', 'orderByRaw', 'distinctOn',
          'limit', 'select', 'from', 'join', 'joinRaw', 'leftJoin', 'modify', 'andWhere', 'as', 'pluck',
        ]) {
          b[m] = jest.fn((arg) => { if (typeof arg === 'function') arg.call(b, b); return b; });
        }
        b.then = (resolve, reject) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          return new Promise((r) => setTimeout(r, 10))
            .then(() => { inFlight -= 1; return []; })
            .then(resolve, reject);
        };
        return b;
      };
      const trx = jest.fn(() => makeTrxBuilder());
      trx.isTransaction = true;
      trx.raw = jest.fn((sql) => sql);
      trx.select = jest.fn(() => makeTrxBuilder());

      const { loadSmsFulfillmentEvidence } = require('../services/sms-commitment-fulfillment');
      const res = await loadSmsFulfillmentEvidence(
        trx,
        { id: 'c1', kind: 'callback', party: 'waves', sms_context: {} },
        { created_at: new Date('2026-12-01T10:00:00Z'), customer_id: 'cust-1', direction: 'inbound', from_phone: '+19415550100' },
        new Date('2026-12-01T12:00:00Z'),
      );
      expect(res.failures).toEqual([]);
      expect(maxInFlight).toBe(1);
    });
  });
});
