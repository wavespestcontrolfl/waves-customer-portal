const express = require('express');
const {
  WAVES_LOCATIONS,
  findGbpLocationByUtmContent,
  isGbpUtmCampaign,
} = require('../config/locations');

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const {
  PLACE_ACTIONS_API_BASE,
  buildExpectedBookOnlineUrl,
  inspectBookOnlineUri,
  classifyAppointmentLinks,
  listPlaceActionLinks,
  auditLocationBookOnlineLinks,
  auditAllBookOnlineLinks,
} = require('../services/gbp-place-actions-audit');

function jsonResponse(body, { status = 200, contentType = 'application/json' } = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null),
    },
    text: async () => payload,
  };
}

describe('GBP Place Actions "Book Online" Read-Only Audit', () => {
  test('builds canonical UTM-tagged Book Online URLs for all 4 Waves locations aligned with attribution', () => {
    expect(WAVES_LOCATIONS).toHaveLength(4);
    for (const loc of WAVES_LOCATIONS) {
      const href = buildExpectedBookOnlineUrl(loc);
      const parsed = new URL(href);
      expect(parsed.origin).toBe('https://www.wavespestcontrol.com');
      expect(parsed.pathname).toBe('/book/');
      expect(parsed.searchParams.get('utm_source')).toBe('gbp');
      expect(parsed.searchParams.get('utm_medium')).toBe('organic');
      expect(parsed.searchParams.get('utm_campaign')).toBe('book-online');
      expect(parsed.searchParams.get('utm_content')).toBe(loc.gbpUtmContent);

      // Must classify cleanly in the portal's existing GBP attribution helpers
      expect(isGbpUtmCampaign({
        source: parsed.searchParams.get('utm_source'),
        medium: parsed.searchParams.get('utm_medium'),
        campaign: parsed.searchParams.get('utm_campaign'),
      })).toBe(true);
      expect(findGbpLocationByUtmContent(parsed.searchParams.get('utm_content'))?.id).toBe(loc.id);
    }
    expect(buildExpectedBookOnlineUrl('nonexistent')).toBeNull();
  });

  test('inspectBookOnlineUri accepts www and portal booking hosts and flags drift issues', () => {
    const sarasota = WAVES_LOCATIONS.find((l) => l.id === 'sarasota');

    const wwwOk = inspectBookOnlineUri(buildExpectedBookOnlineUrl(sarasota), sarasota);
    expect(wwwOk.ok).toBe(true);
    expect(wwwOk.issues).toEqual([]);

    const portalOk = inspectBookOnlineUri(
      'https://portal.wavespestcontrol.com/book?utm_source=gbp&utm_medium=organic&utm_campaign=book_online&utm_content=sarasota',
      sarasota,
      { bookingCustomersOnly: false, selfBooking: true },
    );
    expect(portalOk.ok).toBe(true);
    expect(portalOk.issues).toEqual([]);

    const portalSelfBookingOff = inspectBookOnlineUri(
      'https://portal.wavespestcontrol.com/book?utm_source=gbp&utm_medium=organic&utm_campaign=book_online&utm_content=sarasota',
      sarasota,
      { bookingCustomersOnly: false, selfBooking: false },
    );
    expect(portalSelfBookingOff.ok).toBe(false);
    expect(portalSelfBookingOff.issues).toContain('portal_self_booking_disabled');

    const portalCustomersOnly = inspectBookOnlineUri(
      'https://portal.wavespestcontrol.com/book?utm_source=gbp&utm_medium=organic&utm_campaign=book_online&utm_content=sarasota',
      sarasota,
    );
    // In non-prod test env, featureGates.isEnabled('bookingCustomersOnly') is true by default
    expect(portalCustomersOnly.ok).toBe(false);
    expect(portalCustomersOnly.issues).toContain('portal_host_customers_only');

    const nonStandardPort = inspectBookOnlineUri(
      'https://www.wavespestcontrol.com:8443/book/?utm_source=gbp&utm_medium=organic&utm_campaign=book-online&utm_content=sarasota-profile',
      sarasota,
    );
    expect(nonStandardPort.ok).toBe(false);
    expect(nonStandardPort.issues).toContain('unexpected_host');

    const wrongLocation = inspectBookOnlineUri(
      'https://www.wavespestcontrol.com/book/?utm_source=gbp&utm_medium=organic&utm_campaign=book-online&utm_content=venice-profile',
      sarasota,
    );
    expect(wrongLocation.ok).toBe(false);
    expect(wrongLocation.issues).toContain('utm_content_mismatch');

    const wrongHostAndNoUtm = inspectBookOnlineUri('http://example.com/schedule', sarasota);
    expect(wrongHostAndNoUtm.ok).toBe(false);
    expect(wrongHostAndNoUtm.issues).toEqual(expect.arrayContaining([
      'non_https_protocol',
      'unexpected_host',
      'unexpected_path',
      'missing_utm_source',
      'missing_utm_medium',
      'missing_utm_campaign',
      'missing_utm_content',
    ]));
  });

  test('audits all 4 locations covering ok, missing, drift, and unconfigured/403/404 fallbacks using GET only', async () => {
    const byId = Object.fromEntries(WAVES_LOCATIONS.map((l) => [l.id, l]));
    const fakeGbp = {
      _getHeaders: jest.fn(async (locationId) => {
        if (locationId === 'venice') {
          throw new Error('No GBP credentials for location: venice');
        }
        return { Authorization: `Bearer token-${locationId}`, 'Content-Type': 'application/json' };
      }),
    };

    const fetchCalls = [];
    const fakeFetch = jest.fn(async (url, init) => {
      fetchCalls.push({ url, init });
      if (url.includes(byId.bradenton.googleLocationId)) {
        return jsonResponse({
          placeActionLinks: [
            {
              name: `locations/${byId.bradenton.googleLocationId}/placeActionLinks/1`,
              providerType: 'MERCHANT',
              placeActionType: 'APPOINTMENT',
              isPreferred: true,
              isEditable: true,
              uri: buildExpectedBookOnlineUrl(byId.bradenton),
            },
          ],
        });
      }
      if (url.includes(byId.parrish.googleLocationId)) {
        // Only a non-APPOINTMENT link exists -> APPOINTMENT is missing
        return jsonResponse({
          placeActionLinks: [
            {
              name: `locations/${byId.parrish.googleLocationId}/placeActionLinks/2`,
              providerType: 'MERCHANT',
              placeActionType: 'SHOP_ONLINE',
              uri: 'https://www.wavespestcontrol.com/',
            },
          ],
        });
      }
      if (url.includes(byId.sarasota.googleLocationId)) {
        // Drift: missing UTM tags
        return jsonResponse({
          placeActionLinks: [
            {
              name: `locations/${byId.sarasota.googleLocationId}/placeActionLinks/3`,
              providerType: 'MERCHANT',
              placeActionType: 'APPOINTMENT',
              uri: 'https://www.wavespestcontrol.com/book/',
            },
          ],
        });
      }
      return jsonResponse({ error: { status: 'NOT_FOUND' } }, { status: 404 });
    });

    const report = await auditAllBookOnlineLinks({ gbpService: fakeGbp, fetchImpl: fakeFetch });

    expect(report.readOnly).toBe(true);
    expect(report.summary).toEqual({
      total: 4,
      ok: 1,
      missing: 1,
      drift: 1,
      unconfigured: 1,
      error: 0,
    });

    const rows = Object.fromEntries(report.locations.map((r) => [r.locationId, r]));
    expect(rows.bradenton.status).toBe('ok');
    expect(rows.bradenton.matchedLink?.uri).toBe(buildExpectedBookOnlineUrl('bradenton'));

    expect(rows.parrish.status).toBe('missing');
    expect(rows.parrish.expectedUrl).toBe(buildExpectedBookOnlineUrl('parrish'));
    expect(rows.parrish.totalPlaceActionLinks).toBe(1);

    expect(rows.sarasota.status).toBe('drift');
    expect(rows.sarasota.expectedUrl).toBe(buildExpectedBookOnlineUrl('sarasota'));
    expect(rows.sarasota.issues).toEqual(expect.arrayContaining([
      'missing_utm_source',
      'missing_utm_medium',
      'missing_utm_campaign',
      'missing_utm_content',
    ]));

    expect(rows.venice.status).toBe('unconfigured');
    expect(rows.venice.errorCode).toBe('unconfigured');
    expect(rows.venice.expectedUrl).toBe(buildExpectedBookOnlineUrl('venice'));

    // Strictly read-only: every single HTTP call is GET to Place Actions v1
    expect(fetchCalls).toHaveLength(3);
    for (const call of fetchCalls) {
      expect(call.init.method).toBe('GET');
      expect(call.init.body).toBeUndefined();
      expect(call.url.startsWith(`${PLACE_ACTIONS_API_BASE}/locations/`)).toBe(true);
      expect(call.url).toContain('/placeActionLinks');
    }
  });

  test('paginates through nextPageToken and reports incomplete pagination as an audit error', async () => {
    const loc = WAVES_LOCATIONS[0];
    const fakeGbp = { _getHeaders: jest.fn(async () => ({ Authorization: 'Bearer tok' })) };
    const fakeFetch = jest.fn()
      .mockResolvedValueOnce(jsonResponse({
        placeActionLinks: [{ name: 'link-1', placeActionType: 'SHOP_ONLINE', uri: 'https://www.wavespestcontrol.com/' }],
        nextPageToken: 'page-2',
      }))
      .mockResolvedValueOnce(jsonResponse({
        placeActionLinks: [{
          name: 'link-2',
          providerType: 'MERCHANT',
          placeActionType: 'APPOINTMENT',
          uri: buildExpectedBookOnlineUrl(loc),
        }],
      }));

    const links = await listPlaceActionLinks(loc, { gbpService: fakeGbp, fetchImpl: fakeFetch });
    expect(links).toHaveLength(2);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    expect(fakeFetch.mock.calls[0][1].method).toBe('GET');
    expect(fakeFetch.mock.calls[1][0]).toContain('pageToken=page-2');
    expect(fakeFetch.mock.calls[1][1].method).toBe('GET');

    // Repeated nextPageToken must return an incomplete_pagination error, not partial ok/missing
    const loopingFetch = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ placeActionLinks: [], nextPageToken: 'stuck-token' }))
      .mockResolvedValueOnce(jsonResponse({ placeActionLinks: [], nextPageToken: 'stuck-token' }));
    const incomplete = await auditLocationBookOnlineLinks(loc, { gbpService: fakeGbp, fetchImpl: loopingFetch });
    expect(incomplete.status).toBe('error');
    expect(incomplete.errorCode).toBe('incomplete_pagination');
    expect(incomplete.expectedUrl).toBe(buildExpectedBookOnlineUrl(loc));
  });

  test('flags drift when a preferred third-party appointment link is broken despite a valid merchant link', () => {
    const loc = WAVES_LOCATIONS[0];
    const result = classifyAppointmentLinks([
      {
        name: 'link-merchant',
        providerType: 'MERCHANT',
        placeActionType: 'APPOINTMENT',
        isPreferred: false,
        uri: buildExpectedBookOnlineUrl(loc),
      },
      {
        name: 'link-aggregator',
        providerType: 'AGGREGATOR',
        placeActionType: 'APPOINTMENT',
        isPreferred: true,
        uri: 'https://thirdparty.example.com/book',
      },
    ], loc);

    expect(result.status).toBe('drift');
    expect(result.issues).toContain('unexpected_host');
  });

  test('excludes disabled appointment links and reports missing when no active link remains', () => {
    const loc = WAVES_LOCATIONS[0];
    const result = classifyAppointmentLinks([
      {
        name: 'link-disabled',
        providerType: 'AGGREGATOR',
        placeActionType: 'APPOINTMENT',
        isDisabled: true,
        uri: buildExpectedBookOnlineUrl(loc),
      },
    ], loc);

    expect(result.status).toBe('missing');
    expect(result.matchedLink).toBeNull();
    expect(result.appointmentLinks).toHaveLength(1);
    expect(result.appointmentLinks[0].isDisabled).toBe(true);
  });

  test('gracefully handles 403 PERMISSION_DENIED and 404 NOT_FOUND without crashing', async () => {
    const fakeGbp = { _getHeaders: jest.fn(async () => ({ Authorization: 'Bearer tok' })) };

    const res403 = await auditLocationBookOnlineLinks(WAVES_LOCATIONS[0], {
      gbpService: fakeGbp,
      fetchImpl: jest.fn(async () => jsonResponse({ error: { status: 'PERMISSION_DENIED' } }, { status: 403 })),
    });
    expect(res403.status).toBe('error');
    expect(res403.errorCode).toBe('forbidden');
    expect(res403.httpStatus).toBe(403);
    expect(res403.error).toContain('403 PERMISSION_DENIED');
    expect(res403.expectedUrl).toBe(buildExpectedBookOnlineUrl(WAVES_LOCATIONS[0]));

    const res404 = await auditLocationBookOnlineLinks(WAVES_LOCATIONS[1], {
      gbpService: fakeGbp,
      fetchImpl: jest.fn(async () => jsonResponse({ error: { status: 'NOT_FOUND' } }, { status: 404 })),
    });
    expect(res404.status).toBe('error');
    expect(res404.errorCode).toBe('not_found');
    expect(res404.httpStatus).toBe(404);
    expect(res404.error).toContain('404 NOT_FOUND');
    expect(res404.expectedUrl).toBe(buildExpectedBookOnlineUrl(WAVES_LOCATIONS[1]));

    const malformed = await auditLocationBookOnlineLinks(WAVES_LOCATIONS[0], {
      gbpService: fakeGbp,
      fetchImpl: jest.fn(async () => jsonResponse({ placeActionLinks: 'not-an-array' })),
    });
    expect(malformed.status).toBe('error');
    expect(malformed.errorCode).toBe('invalid_payload');

    const malformedRecord = await auditLocationBookOnlineLinks(WAVES_LOCATIONS[0], {
      gbpService: fakeGbp,
      fetchImpl: jest.fn(async () => jsonResponse({ placeActionLinks: [null] })),
    });
    expect(malformedRecord.status).toBe('error');
    expect(malformedRecord.errorCode).toBe('invalid_payload');

    const dbErrGbp = {
      _tokenLookupErrors: { [WAVES_LOCATIONS[0].id]: 'connection reset' },
      _getHeaders: jest.fn(async (id) => { throw new Error(`No GBP credentials for location: ${id}`); }),
    };
    const tokenLookupFail = await auditLocationBookOnlineLinks(WAVES_LOCATIONS[0], {
      gbpService: dbErrGbp,
      fetchImpl: jest.fn(),
    });
    expect(tokenLookupFail.status).toBe('error');
    expect(tokenLookupFail.errorCode).toBe('token_lookup_failed');
  });
});

describe('GET /api/admin/gbp/place-actions/audit route & auth guard', () => {
  let server;
  let base;
  let authMode;
  let mockAuditAll;

  beforeAll(() => {
    jest.resetModules();
    authMode = 'unauthenticated';
    mockAuditAll = jest.fn(async ({ locationId }) => ({
      readOnly: true,
      checkedAt: '2026-11-29T00:00:00.000Z',
      summary: { total: locationId ? 1 : 4, ok: locationId ? 1 : 4, missing: 0, drift: 0, unconfigured: 0, error: 0 },
      locations: [],
    }));

    jest.doMock('../middleware/admin-auth', () => ({
      adminAuthenticate: (req, res, next) => {
        if (authMode === 'unauthenticated') return res.status(401).json({ error: 'Authentication required' });
        req.adminUser = { email: 'staff@wavespestcontrol.com', role: authMode === 'admin' ? 'admin' : 'technician' };
        return next();
      },
      requireAdmin: (req, res, next) => {
        if (req.adminUser?.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        return next();
      },
    }));
    jest.doMock('../models/db', () => jest.fn());
    jest.doMock('../services/google-business', () => ({ _getHeaders: jest.fn() }));
    jest.doMock('../services/gbp-place-actions-audit', () => ({
      auditAllBookOnlineLinks: (...args) => mockAuditAll(...args),
    }));

    const adminGbpRouter = require('../routes/admin-gbp');
    const app = express();
    app.use('/api/admin/gbp', adminGbpRouter);
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    mockAuditAll.mockClear();
  });

  test('blocks unauthenticated requests with 401', async () => {
    authMode = 'unauthenticated';
    const res = await fetch(`${base}/api/admin/gbp/place-actions/audit`);
    expect(res.status).toBe(401);
    expect(mockAuditAll).not.toHaveBeenCalled();
  });

  test('blocks non-admin technicians with 403', async () => {
    authMode = 'technician';
    const res = await fetch(`${base}/api/admin/gbp/place-actions/audit`);
    expect(res.status).toBe(403);
    expect(mockAuditAll).not.toHaveBeenCalled();
  });

  test('returns read-only audit report for admin and validates locationId query param', async () => {
    authMode = 'admin';
    const res = await fetch(`${base}/api/admin/gbp/place-actions/audit`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.readOnly).toBe(true);
    expect(mockAuditAll).toHaveBeenCalledWith({ locationId: null });

    const filtered = await fetch(`${base}/api/admin/gbp/place-actions/audit?locationId=sarasota`);
    expect(filtered.status).toBe(200);
    expect(mockAuditAll).toHaveBeenCalledWith({ locationId: 'sarasota' });

    const invalid = await fetch(`${base}/api/admin/gbp/place-actions/audit?locationId=invalid-city`);
    expect(invalid.status).toBe(400);

    const blank = await fetch(`${base}/api/admin/gbp/place-actions/audit?locationId=`);
    expect(blank.status).toBe(400);

    const repeated = await fetch(`${base}/api/admin/gbp/place-actions/audit?locationId=sarasota&locationId=venice`);
    expect(repeated.status).toBe(400);
  });
});

describe('runWeeklyGbpPlaceActionsAudit bell lifecycle & retention', () => {
  const NOW = new Date('2026-12-01T12:42:00.000Z');
  let mockDb;
  let mockRaiseAdminAlert;
  let mockOpenAdminAlertKeys;
  let mockCloseAdminAlertKeys;
  let mockLogger;
  let auditMod;
  let retention;

  beforeEach(() => {
    jest.resetModules();
    jest.dontMock('../services/gbp-place-actions-audit');
    mockDb = jest.fn();
    mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    mockOpenAdminAlertKeys = jest.fn(async () => []);
    mockCloseAdminAlertKeys = jest.fn(async () => 1);
    const actualCompose = jest.requireActual('../services/admin-alert-compose');
    mockRaiseAdminAlert = jest.fn(async (_cat, spec, opts) => {
      actualCompose.composeAdminAlert(spec);
      return { id: `notif-${spec.subject.id}`, deduped: false, suppressed: false, spec, opts };
    });

    jest.doMock('../services/logger', () => mockLogger);
    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/admin-alert-compose', () => ({
      ...actualCompose,
      raiseAdminAlert: mockRaiseAdminAlert,
    }));
    jest.doMock('../services/admin-alert-episodes', () => ({
      openAdminAlertKeys: mockOpenAdminAlertKeys,
      closeAdminAlertKeys: mockCloseAdminAlertKeys,
    }));

    auditMod = require('../services/gbp-place-actions-audit');
    retention = require('../services/admin-alert-retention');
  });

  test('raises needs-you bells on missing and drift with valid compose specs and metadata', async () => {
    const byId = Object.fromEntries(WAVES_LOCATIONS.map((l) => [l.id, l]));
    const fakeGbp = {
      _getHeaders: jest.fn(async () => ({ Authorization: 'Bearer tok' })),
    };
    const driftUri = 'https://www.wavespestcontrol.com/book/';
    const fakeFetch = jest.fn(async (url) => {
      if (url.includes(byId.parrish.googleLocationId)) {
        return jsonResponse({ placeActionLinks: [] });
      }
      if (url.includes(byId.sarasota.googleLocationId)) {
        return jsonResponse({
          placeActionLinks: [{
            name: 'link-sarasota',
            providerType: 'MERCHANT',
            placeActionType: 'APPOINTMENT',
            uri: driftUri,
          }],
        });
      }
      const loc = WAVES_LOCATIONS.find((l) => url.includes(l.googleLocationId));
      return jsonResponse({
        placeActionLinks: [{
          name: `link-${loc.id}`,
          providerType: 'MERCHANT',
          placeActionType: 'APPOINTMENT',
          uri: auditMod.buildExpectedBookOnlineUrl(loc),
        }],
      });
    });

    const summary = await auditMod.runWeeklyGbpPlaceActionsAudit({
      gbpService: fakeGbp,
      fetchImpl: fakeFetch,
      now: NOW,
    });

    expect(summary.alerted).toBe(2);
    expect(summary.closed).toBe(0);
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(2);

    const byKey = Object.fromEntries(mockRaiseAdminAlert.mock.calls.map(([, spec, opts]) => [opts.dedupeKey, { spec, opts }]));
    const parrishCall = byKey['gbp-place-actions-audit:parrish'];
    expect(parrishCall).toBeDefined();
    expect(parrishCall.spec).toMatchObject({
      area: 'Content',
      severity: 'needs-you',
      link: '/admin/seo',
      subject: { type: 'check', id: 'gbp-place-actions-audit:parrish' },
      doneWhen: 'gbp_book_online_ok',
      who: 'person',
    });
    expect(parrishCall.opts).toMatchObject({
      bellDefault: true,
      dedupeKey: 'gbp-place-actions-audit:parrish',
      dedupeOpenOnly: true,
      refreshOnDedupe: true,
      metadata: {
        source: 'gbp-place-actions-audit',
        locationId: 'parrish',
        status: 'missing',
        issues: ['missing_appointment_link'],
        actualUri: null,
        expectedUri: auditMod.buildExpectedBookOnlineUrl('parrish'),
      },
    });

    const sarasotaCall = byKey['gbp-place-actions-audit:sarasota'];
    expect(sarasotaCall).toBeDefined();
    expect(sarasotaCall.spec).toMatchObject({
      area: 'Content',
      severity: 'needs-you',
      link: '/admin/seo',
      subject: { type: 'check', id: 'gbp-place-actions-audit:sarasota' },
      doneWhen: 'gbp_book_online_ok',
      who: 'person',
    });
    expect(sarasotaCall.opts).toMatchObject({
      bellDefault: true,
      dedupeKey: 'gbp-place-actions-audit:sarasota',
      dedupeOpenOnly: true,
      refreshOnDedupe: true,
      metadata: {
        source: 'gbp-place-actions-audit',
        locationId: 'sarasota',
        status: 'drift',
        issues: expect.arrayContaining(['missing_utm_source', 'missing_utm_medium', 'missing_utm_campaign', 'missing_utm_content']),
        actualUri: driftUri,
        expectedUri: auditMod.buildExpectedBookOnlineUrl('sarasota'),
      },
    });
    expect(mockCloseAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('closes only open keys when locations recover to ok', async () => {
    const fakeGbp = { _getHeaders: jest.fn(async () => ({ Authorization: 'Bearer tok' })) };
    const fakeFetch = jest.fn(async (url) => {
      const loc = WAVES_LOCATIONS.find((l) => url.includes(l.googleLocationId));
      return jsonResponse({
        placeActionLinks: [{
          name: `link-${loc.id}`,
          providerType: 'MERCHANT',
          placeActionType: 'APPOINTMENT',
          uri: auditMod.buildExpectedBookOnlineUrl(loc),
        }],
      });
    });

    // Only sarasota has an open alert; the other 3 ok locations have no open bell.
    mockOpenAdminAlertKeys.mockImplementation(async (_db, prefix) => (
      prefix === 'gbp-place-actions-audit:sarasota' ? ['gbp-place-actions-audit:sarasota'] : []
    ));

    const summary = await auditMod.runWeeklyGbpPlaceActionsAudit({
      gbpService: fakeGbp,
      fetchImpl: fakeFetch,
      now: NOW,
    });

    expect(summary.alerted).toBe(0);
    expect(summary.closed).toBe(1);
    expect(mockRaiseAdminAlert).not.toHaveBeenCalled();
    expect(mockOpenAdminAlertKeys).toHaveBeenCalledTimes(4);
    expect(mockCloseAdminAlertKeys).toHaveBeenCalledTimes(1);
    expect(mockCloseAdminAlertKeys).toHaveBeenCalledWith(
      mockDb,
      ['gbp-place-actions-audit:sarasota'],
      'gbp_book_online_ok',
      expect.objectContaining({
        now: NOW,
        resolution: 'Google Business Profile Book Online link matches expected booking URL and UTMs',
      }),
    );
  });

  test('logs a warning and neither raises nor closes alerts on error or unconfigured', async () => {
    const byId = Object.fromEntries(WAVES_LOCATIONS.map((l) => [l.id, l]));
    const fakeGbp = {
      _getHeaders: jest.fn(async (locationId) => {
        if (locationId === 'venice') throw new Error('No GBP credentials for location: venice');
        return { Authorization: 'Bearer tok' };
      }),
    };
    const fakeFetch = jest.fn(async (url) => {
      if (url.includes(byId.sarasota.googleLocationId)) {
        return jsonResponse({ error: { status: 'PERMISSION_DENIED' } }, { status: 403 });
      }
      if (url.includes(byId.parrish.googleLocationId)) {
        return jsonResponse({ error: { status: 'INTERNAL' } }, { status: 500 });
      }
      return jsonResponse({ error: { status: 'NOT_FOUND' } }, { status: 404 });
    });

    mockOpenAdminAlertKeys.mockResolvedValue([
      'gbp-place-actions-audit:venice',
      'gbp-place-actions-audit:sarasota',
    ]);

    const summary = await auditMod.runWeeklyGbpPlaceActionsAudit({
      gbpService: fakeGbp,
      fetchImpl: fakeFetch,
      now: NOW,
    });

    expect(summary.alerted).toBe(0);
    expect(summary.closed).toBe(0);
    expect(summary.summary).toEqual({
      total: 4,
      ok: 0,
      missing: 0,
      drift: 0,
      unconfigured: 1,
      error: 3,
    });
    expect(mockRaiseAdminAlert).not.toHaveBeenCalled();
    expect(mockOpenAdminAlertKeys).not.toHaveBeenCalled();
    expect(mockCloseAdminAlertKeys).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('leaving alerts unchanged'));
  });

  test('admin-alert-retention RERING covers gbp-place-actions-audit: dedupeOpenOnly keys', () => {
    const entry = retention.ringRiskFor({
      metadata: { dedupeKey: auditMod.alertKey('sarasota') },
    });
    expect(entry).toMatchObject({
      emitter: 'gbp-place-actions-audit',
      kind: 'periodic',
    });
  });
});
