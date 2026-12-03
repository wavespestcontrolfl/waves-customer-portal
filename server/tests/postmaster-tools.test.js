/**
 * Gmail Postmaster Tools API v2 unit tests (server/services/email/postmaster-tools.js):
 *   - Healthy domain closes open deliverability alert
 *   - High spam rate (>= 0.3% critical, >= 0.1% warning) raises admin alert
 *   - Compliance failure (NEEDS_WORK) raises admin alert
 *   - 401/403 missing scope skips gracefully, logs once, raises no alert
 *   - Timeout / 5xx / network error handled gracefully without throwing or falsely closing alerts
 *   - Unconfigured OAuth returns { configured: false }
 *   - Alert specs pass real admin-alert-compose validation rules
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/email/gmail-client', () => {
  const actual = jest.requireActual('../services/email/gmail-client');
  return {
    ...actual,
    getAuthClient: jest.fn(),
  };
});
jest.mock('../services/admin-alert-compose', () => {
  const actual = jest.requireActual('../services/admin-alert-compose');
  return {
    ...actual,
    raiseAdminAlert: jest.fn(async (_cat, spec, opts) => {
      // Run real composeAdminAlert rules so any headline/why violation fails the test immediately.
      actual.composeAdminAlert(spec);
      return { id: 'alert-1', deduped: false, suppressed: false, spec, opts };
    }),
  };
});
jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: jest.fn(),
  closeAdminAlertKeys: jest.fn(),
}));

const logger = require('../services/logger');
const gmailClient = require('../services/email/gmail-client');
const { raiseAdminAlert } = require('../services/admin-alert-compose');
const episodes = require('../services/admin-alert-episodes');
const retention = require('../services/admin-alert-retention');
const postmaster = require('../services/email/postmaster-tools');

const NOW = new Date('2026-11-28T12:33:00.000Z');

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body == null ? '' : JSON.stringify(body)),
  };
}

function mockAuthClient(token = 'test-access-token') {
  return { getAccessToken: jest.fn().mockResolvedValue({ token }) };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.POSTMASTER_DOMAINS = 'wavespestcontrol.com';
  delete process.env.POSTMASTER_REFRESH_TOKEN;
  postmaster._private.scopeMissingLogged.clear();
  gmailClient.getAuthClient.mockResolvedValue(mockAuthClient());
  episodes.openAdminAlertKeys.mockResolvedValue([]);
  episodes.closeAdminAlertKeys.mockResolvedValue(0);
});

describe('getConfiguredDomains', () => {
  test('defaults to wavespestcontrol.com and news.wavespestcontrol.com, and parses comma-separated POSTMASTER_DOMAINS', () => {
    delete process.env.POSTMASTER_DOMAINS;
    expect(postmaster.getConfiguredDomains()).toEqual(['wavespestcontrol.com', 'news.wavespestcontrol.com']);
    process.env.POSTMASTER_DOMAINS = '   ';
    expect(postmaster.getConfiguredDomains()).toEqual(['wavespestcontrol.com', 'news.wavespestcontrol.com']);
    process.env.POSTMASTER_DOMAINS = ' WavesPestControl.com , mail.wavespestcontrol.com , wavespestcontrol.com ';
    expect(postmaster.getConfiguredDomains()).toEqual(['wavespestcontrol.com', 'mail.wavespestcontrol.com']);
  });

  test('runDailyPostmasterCheck checks both default domains when POSTMASTER_DOMAINS is unset', async () => {
    delete process.env.POSTMASTER_DOMAINS;
    const fetchImpl = jest.fn(async () => jsonResponse({ complianceData: { rowData: [] }, domainStats: [] }));
    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(summary.checked).toBe(2);
    expect(summary.results.map((r) => r.domain)).toEqual(['wavespestcontrol.com', 'news.wavespestcontrol.com']);
  });
});

describe('unconfigured OAuth fallback', () => {
  test('returns configured: false when Gmail is not connected and no dedicated token is set', async () => {
    gmailClient.getAuthClient.mockResolvedValue(null);
    const compliance = await postmaster.getComplianceStatus('wavespestcontrol.com');
    const spam = await postmaster.querySpamStats('wavespestcontrol.com');
    expect(compliance).toMatchObject({ ok: false, configured: false, domain: 'wavespestcontrol.com' });
    expect(spam).toMatchObject({ ok: false, configured: false, domain: 'wavespestcontrol.com' });

    const run = await postmaster.runDailyPostmasterCheck({ now: NOW });
    expect(run.checked).toBe(1);
    expect(run.alerted).toBe(0);
    expect(run.results[0].status).toBe('not_configured');
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });
});

describe('healthy domain', () => {
  test('closes an open deliverability alert when compliance passes and spam rate is < 0.1%', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue(['postmaster-tools:wavespestcontrol.com']);
    episodes.closeAdminAlertKeys.mockResolvedValue(1);

    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            rowData: [
              { requirement: 'SPF', status: { status: 'COMPLIANT' } },
              { requirement: 'DKIM', status: { status: 'COMPLIANT' } },
              { requirement: 'DMARC_ALIGNMENT', status: { status: 'COMPLIANT' } },
              { requirement: 'ENCRYPTION', status: { status: 'COMPLIANT' } },
              { requirement: 'ONE_CLICK_UNSUBSCRIBE', status: { status: 'COMPLIANT' } },
            ],
          },
        });
      }
      return jsonResponse({
        domainStats: [
          { metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.0002 } },
          { metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 26 }, value: { doubleValue: 0.0004 } },
        ],
      });
    });

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(summary).toMatchObject({ checked: 1, alerted: 0, closed: 1, scopeMissing: 0 });
    expect(summary.results[0]).toMatchObject({
      domain: 'wavespestcontrol.com',
      status: 'healthy',
      closed: 1,
    });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(
      expect.anything(),
      ['postmaster-tools:wavespestcontrol.com'],
      'deliverability_healthy',
      expect.objectContaining({ now: NOW })
    );
  });
});

describe('spam rate thresholds', () => {
  test('raises an admin alert when spam rate hits >= 0.3% (critical)', async () => {
    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }],
          },
        });
      }
      return jsonResponse({
        domainStats: [
          { metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.0035 } },
          { metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 26 }, value: { doubleValue: 0.0012 } },
        ],
      });
    });

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(summary).toMatchObject({ checked: 1, alerted: 1, closed: 0 });
    expect(summary.results[0].spam.status).toBe('critical');
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = raiseAdminAlert.mock.calls[0];
    expect(category).toBe('system');
    expect(spec).toMatchObject({
      area: 'Comms',
      action: 'fix high email spam rate',
      severity: 'needs-you',
      link: '/admin/communications',
    });
    expect(spec.why).toContain('0.35%');
    expect(opts).toMatchObject({
      dedupeKey: 'postmaster-tools:wavespestcontrol.com',
      dedupeOpenOnly: true,
      refreshOnDedupe: true,
    });
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('raises a warning alert when spam rate is >= 0.1% and < 0.3%', async () => {
    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({ complianceData: { rowData: [] } });
      }
      return jsonResponse({
        domainStats: [
          { metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.0015 } },
        ],
      });
    });

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(summary.alerted).toBe(1);
    expect(summary.results[0].spam.status).toBe('warning');
    expect(raiseAdminAlert.mock.calls[0][1].action).toBe('check rising email spam rate');
  });
});

describe('compliance failure', () => {
  test('raises an admin alert when any compliance requirement is NEEDS_WORK', async () => {
    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            rowData: [
              { requirement: 'SPF', status: { status: 'COMPLIANT' } },
              { requirement: 'DMARC_ALIGNMENT', status: { status: 'NEEDS_WORK' } },
              { requirement: 'ONE_CLICK_UNSUBSCRIBE', status: { status: 'NEEDS_WORK' } },
            ],
          },
        });
      }
      return jsonResponse({ domainStats: [] });
    });

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(summary.alerted).toBe(1);
    expect(summary.results[0].compliance).toMatchObject({
      ok: true,
      compliant: false,
      failing: ['DMARC_ALIGNMENT', 'ONE_CLICK_UNSUBSCRIBE'],
    });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [, spec, opts] = raiseAdminAlert.mock.calls[0];
    expect(spec.action).toBe('fix email deliverability setup');
    expect(spec.why).toContain('DMARC alignment');
    expect(opts.metadata.failingRequirements).toEqual(['DMARC_ALIGNMENT', 'ONE_CLICK_UNSUBSCRIBE']);
  });
});

describe('missing OAuth scope (401/403)', () => {
  test('skips gracefully on 403, logs once at info, never raises alert or closes open alert', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ error: { message: 'Request had insufficient authentication scopes.' } }, 403));

    const first = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    const second = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });

    expect(first).toMatchObject({ checked: 1, alerted: 0, closed: 0, scopeMissing: 1 });
    expect(first.results[0].status).toBe('scope_missing');
    expect(second.results[0].status).toBe('scope_missing');
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('timeout and error handling', () => {
  test('handles AbortError timeout and 5xx errors gracefully without throwing or falsely closing alerts', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue(['postmaster-tools:wavespestcontrol.com']);
    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      return jsonResponse({ error: { message: 'Internal error' } }, 503);
    });

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW, timeoutMs: 50 });
    expect(summary).toMatchObject({ checked: 1, alerted: 0, closed: 0, scopeMissing: 0 });
    expect(summary.results[0].status).toBe('error');
    expect(summary.results[0].compliance).toMatchObject({ ok: false, timedOut: true });
    expect(summary.results[0].spam).toMatchObject({ ok: false, status: 503 });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('wiring contracts', () => {
  test('gmail-client OAuth URL includes postmaster.traffic.readonly scope', () => {
    const url = gmailClient.getAuthUrl('state-1');
    expect(decodeURIComponent(url)).toContain('https://www.googleapis.com/auth/postmaster.traffic.readonly');
    expect(postmaster.POSTMASTER_SCOPE).toBe('https://www.googleapis.com/auth/postmaster.traffic.readonly');
  });

  test('admin-alert-retention RERING covers postmaster-tools dedupeOpenOnly keys', () => {
    const entry = retention.ringRiskFor({
      metadata: { dedupeKey: postmaster.alertKey('wavespestcontrol.com') },
    });
    expect(entry).toMatchObject({
      emitter: 'postmaster-tools',
      kind: 'periodic',
    });
  });
});

describe('recovery, pagination, date-range & auth-reason guards', () => {
  test('does not close an open alert when compliance rows are empty or spam has no_data', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue(['postmaster-tools:wavespestcontrol.com']);
    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) return jsonResponse({ complianceData: { rowData: [] } });
      return jsonResponse({ domainStats: [] });
    });

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(summary).toMatchObject({ checked: 1, alerted: 0, closed: 0 });
    expect(summary.results[0].status).toBe('inconclusive');
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('follows nextPageToken pagination so a spam spike on page 2 raises an alert', async () => {
    let statsCalls = 0;
    const fetchImpl = jest.fn(async (url, init) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: { rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }] },
        });
      }
      statsCalls += 1;
      const body = JSON.parse(init.body);
      if (statsCalls === 1) {
        expect(body.pageToken).toBeUndefined();
        return jsonResponse({
          domainStats: [
            { metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.0002 } },
          ],
          nextPageToken: 'page-2-token',
        });
      }
      expect(body.pageToken).toBe('page-2-token');
      return jsonResponse({
        domainStats: [
          { metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 24 }, value: { doubleValue: 0.0034 } },
        ],
      });
    });

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(statsCalls).toBe(2);
    expect(summary.alerted).toBe(1);
    expect(summary.results[0].spam.maxRate).toBe(0.0034);
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('queries exactly 7 inclusive calendar dates (start = end - 6 days)', () => {
    const body = postmaster._private.buildSpamStatsBody(7, NOW);
    const range = body.timeQuery.dateRanges.dateRanges[0];
    expect(range).toEqual({
      start: { year: 2026, month: 11, day: 22 },
      end: { year: 2026, month: 11, day: 28 },
    });
  });

  test('treats non-scope 403 domain-access denial as error rather than missing scope', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({
      error: { message: 'Caller does not have access to domain wavespestcontrol.com', status: 'PERMISSION_DENIED' },
    }, 403));

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(summary.scopeMissing).toBe(0);
    expect(summary.results[0].status).toBe('error');
    expect(summary.results[0].compliance.authFailed).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
  });

  test('still raises a confirmed compliance alert even when spam stats return missing scope', async () => {
    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: { rowData: [{ requirement: 'DKIM', status: { status: 'NEEDS_WORK' } }] },
        });
      }
      return jsonResponse({
        error: {
          message: 'Request had insufficient authentication scopes.',
          details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }],
        },
      }, 403);
    });

    const summary = await postmaster.runDailyPostmasterCheck({ fetchImpl, now: NOW });
    expect(summary.alerted).toBe(1);
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('keeps alert open when DKIM is STATE_UNSPECIFIED or omitted after a prior DKIM failure', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue(['postmaster-tools:wavespestcontrol.com']);
    const healthySpam = jsonResponse({
      domainStats: [{ metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.0001 } }],
    });

    // Case 1: DKIM returns STATE_UNSPECIFIED while SPF passes
    const fetchUnknown = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            domainId: 'wavespestcontrol.com',
            rowData: [
              { requirement: 'SPF', status: { status: 'COMPLIANT' } },
              { requirement: 'DKIM', status: { status: 'STATE_UNSPECIFIED' } },
            ],
          },
        });
      }
      return healthySpam;
    });
    const resUnknown = await postmaster.runDailyPostmasterCheck({ fetchImpl: fetchUnknown, now: NOW });
    expect(resUnknown.results[0].status).toBe('inconclusive');
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();

    // Case 2: DKIM is omitted while SPF passes, and the open alert recorded failingRequirements: ['DKIM']
    const fetchOmitted = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            domainId: 'wavespestcontrol.com',
            rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }],
          },
        });
      }
      return healthySpam;
    });
    const resOmitted = await postmaster.runDailyPostmasterCheck({
      fetchImpl: fetchOmitted,
      now: NOW,
      loadFailing: async () => ['DKIM'],
    });
    expect(resOmitted.results[0].status).toBe('inconclusive');
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('keeps parent-domain and subdomain compliance evidence separate by domainId', async () => {
    const healthySpam = jsonResponse({
      domainStats: [{ metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.0001 } }],
    });
    const fetchSubdomain = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            domainId: 'wavespestcontrol.com',
            rowData: [{ requirement: 'SPF', status: { status: 'NEEDS_WORK' } }],
          },
          subdomainComplianceData: {
            domainId: 'mail.wavespestcontrol.com',
            rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }],
          },
        });
      }
      return healthySpam;
    });

    const healthySub = await postmaster.runDailyPostmasterCheck({
      domains: ['mail.wavespestcontrol.com'],
      fetchImpl: fetchSubdomain,
      now: NOW,
    });
    expect(healthySub.alerted).toBe(0);
    expect(healthySub.results[0].status).toBe('healthy');
    expect(raiseAdminAlert).not.toHaveBeenCalled();

    // Parent pass without matching subdomain section must stay inconclusive (never clear subdomain alert)
    episodes.openAdminAlertKeys.mockResolvedValue(['postmaster-tools:mail.wavespestcontrol.com']);
    const fetchParentOnly = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            domainId: 'wavespestcontrol.com',
            rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }],
          },
        });
      }
      return healthySpam;
    });
    const missingSub = await postmaster.runDailyPostmasterCheck({
      domains: ['mail.wavespestcontrol.com'],
      fetchImpl: fetchParentOnly,
      now: NOW,
    });
    expect(missingSub.results[0].status).toBe('inconclusive');
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('reads Google nested verdict.status.status for both failing and healthy unsubscribe verdicts', async () => {
    const fetchFailing = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            domainId: 'wavespestcontrol.com',
            rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }],
            oneClickUnsubscribeVerdict: { status: { status: 'NEEDS_WORK' } },
            honorUnsubscribeVerdict: { status: { status: 'COMPLIANT' } },
          },
        });
      }
      return jsonResponse({ domainStats: [] });
    });

    const failingSummary = await postmaster.runDailyPostmasterCheck({ fetchImpl: fetchFailing, now: NOW });
    expect(failingSummary.alerted).toBe(1);
    expect(failingSummary.results[0].compliance.failing).toEqual(['ONE_CLICK_UNSUBSCRIBE']);
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);

    // Healthy nested verdicts clear an open alert
    episodes.openAdminAlertKeys.mockResolvedValue(['postmaster-tools:wavespestcontrol.com']);
    episodes.closeAdminAlertKeys.mockResolvedValue(1);
    const fetchHealthy = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            domainId: 'wavespestcontrol.com',
            rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }],
            oneClickUnsubscribeVerdict: { status: { status: 'COMPLIANT' } },
            honorUnsubscribeVerdict: { status: { status: 'COMPLIANT' } },
          },
        });
      }
      return jsonResponse({
        domainStats: [{ metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.0001 } }],
      });
    });

    const healthySummary = await postmaster.runDailyPostmasterCheck({
      fetchImpl: fetchHealthy,
      now: NOW,
      loadFailing: async () => ['ONE_CLICK_UNSUBSCRIBE'],
    });
    expect(healthySummary.closed).toBe(1);
    expect(healthySummary.results[0].status).toBe('healthy');
  });

  test('preserves unresolved prior failingRequirements when a spam alert refreshes during a compliance error', async () => {
    const fetchImpl = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({ error: { message: 'Backend error' } }, 503);
      }
      return jsonResponse({
        domainStats: [{ metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.002 } }],
      });
    });

    const summary = await postmaster.runDailyPostmasterCheck({
      fetchImpl,
      now: NOW,
      loadFailing: async () => ['DKIM'],
    });
    expect(summary.alerted).toBe(1);
    expect(raiseAdminAlert.mock.calls[0][2].metadata.failingRequirements).toEqual(['DKIM']);
  });

  test('checks deliverabilityStatusVerdict.state.status, rings on warning->critical escalation, and reports alert write failures', async () => {
    // 1. deliverabilityStatusVerdict NEEDS_WORK raises an alert
    const fetchDeliverabilityFail = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({
          complianceData: {
            domainId: 'wavespestcontrol.com',
            rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }],
            deliverabilityStatusVerdict: { state: { status: 'NEEDS_WORK' } },
          },
        });
      }
      return jsonResponse({
        domainStats: [{ metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.0001 } }],
      });
    });
    const res1 = await postmaster.runDailyPostmasterCheck({ fetchImpl: fetchDeliverabilityFail, now: NOW });
    expect(res1.alerted).toBe(1);
    expect(res1.results[0].compliance.failing).toEqual(['DELIVERABILITY_STATUS']);

    // 2. ringOnRefresh returns true when escalating from warning to critical, false when already critical
    const fetchCritical = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) {
        return jsonResponse({ complianceData: { domainId: 'wavespestcontrol.com', rowData: [{ requirement: 'SPF', status: { status: 'COMPLIANT' } }] } });
      }
      return jsonResponse({
        domainStats: [{ metric: 'user_reported_spam_rate', date: { year: 2026, month: 11, day: 27 }, value: { doubleValue: 0.004 } }],
      });
    });
    await postmaster.runDailyPostmasterCheck({ fetchImpl: fetchCritical, now: NOW });
    const ringFn = raiseAdminAlert.mock.calls[1][2].ringOnRefresh;
    expect(ringFn({ metadata: { spamStatus: 'warning' } })).toBe(true);
    expect(ringFn({ metadata: { spamStatus: 'critical' } })).toBe(false);

    // 3. null return from raiseAdminAlert reports error and alerted: 0
    raiseAdminAlert.mockResolvedValueOnce(null);
    const resFail = await postmaster.runDailyPostmasterCheck({ fetchImpl: fetchCritical, now: NOW });
    expect(resFail.alerted).toBe(0);
    expect(resFail.results[0]).toMatchObject({ status: 'error', alerted: false, error: 'alert_write_failed' });
  });

  test('ignores DELIVERABILITY_STATUS=NEEDS_WORK ONLY when all 8 technical checks are COMPLIANT and reason is MESSAGE_VOLUME_LOW, and auto-closes prior false alarm without closing spam-only alerts on no_data', async () => {
    // Synthetic Google Postmaster v2 complianceStatus fixture
    process.env.POSTMASTER_DOMAINS = 'example-pest.test';
    const syntheticLowVolumePayload = {
      name: 'domains/example-pest.test/complianceStatus',
      complianceData: {
        domainId: 'example-pest.test',
        rowData: [
          { requirement: 'SPF_AND_DKIM', status: { status: 'COMPLIANT' } },
          { requirement: 'DMARC_ALIGNMENT', status: { status: 'COMPLIANT' } },
          { requirement: 'DMARC_POLICY', status: { status: 'COMPLIANT' } },
          { requirement: 'ENCRYPTION', status: { status: 'COMPLIANT' } },
          { requirement: 'USER_REPORTED_SPAM_RATE', status: { status: 'COMPLIANT' } },
          { requirement: 'DNS_RECORDS', status: { status: 'COMPLIANT' } },
        ],
        oneClickUnsubscribeVerdict: { status: { status: 'COMPLIANT' } },
        honorUnsubscribeVerdict: { status: { status: 'COMPLIANT' } },
        deliverabilityStatusVerdict: {
          state: { status: 'NEEDS_WORK' },
          reason: 'MESSAGE_VOLUME_LOW',
        },
      },
    };
    episodes.openAdminAlertKeys.mockResolvedValue(['postmaster-tools:example-pest.test']);
    episodes.closeAdminAlertKeys.mockResolvedValue(1);
    const fetchLowVol = jest.fn(async (url) => {
      if (url.includes('/complianceStatus')) return jsonResponse(syntheticLowVolumePayload);
      return jsonResponse({ domainStats: [] }); // no_data daily spam stats on low-volume domain
    });

    const summary = await postmaster.runDailyPostmasterCheck({
      fetchImpl: fetchLowVol,
      now: NOW,
      loadFailing: async () => ['DELIVERABILITY_STATUS'],
    });
    expect(summary).toMatchObject({ checked: 1, alerted: 0, closed: 1 });
    expect(summary.results[0].status).toBe('healthy');
    expect(summary.results[0].compliance.lowVolumeDeliverability).toBe(true);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(
      expect.anything(),
      ['postmaster-tools:example-pest.test'],
      'deliverability_healthy',
      expect.objectContaining({ now: NOW }),
    );

    // Spam-only alert (empty failingRequirements) must NOT close on spam no_data
    episodes.closeAdminAlertKeys.mockClear();
    const spamAlertSummary = await postmaster.runDailyPostmasterCheck({
      fetchImpl: fetchLowVol,
      now: NOW,
      loadFailing: async () => [],
    });
    expect(spamAlertSummary).toMatchObject({ checked: 1, alerted: 0, closed: 0 });
    expect(spamAlertSummary.results[0].status).toBe('inconclusive');
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });

  test('fails closed on DELIVERABILITY_STATUS=NEEDS_WORK when a required technical check is omitted or non-COMPLIANT or reason differs', async () => {
    // Missing DNS_RECORDS even with MESSAGE_VOLUME_LOW -> MUST still alert
    const missingCheckPayload = {
      complianceData: {
        domainId: 'wavespestcontrol.com',
        rowData: [
          { requirement: 'SPF_AND_DKIM', status: { status: 'COMPLIANT' } },
          { requirement: 'DMARC_ALIGNMENT', status: { status: 'COMPLIANT' } },
          { requirement: 'DMARC_POLICY', status: { status: 'COMPLIANT' } },
          { requirement: 'ENCRYPTION', status: { status: 'COMPLIANT' } },
          { requirement: 'USER_REPORTED_SPAM_RATE', status: { status: 'COMPLIANT' } },
        ],
        oneClickUnsubscribeVerdict: { status: { status: 'COMPLIANT' } },
        honorUnsubscribeVerdict: { status: { status: 'COMPLIANT' } },
        deliverabilityStatusVerdict: { state: { status: 'NEEDS_WORK' }, reason: 'MESSAGE_VOLUME_LOW' },
      },
    };
    const fetchMissing = jest.fn(async (url) => (
      url.includes('/complianceStatus') ? jsonResponse(missingCheckPayload) : jsonResponse({ domainStats: [] })
    ));
    const resMissing = await postmaster.runDailyPostmasterCheck({ fetchImpl: fetchMissing, now: NOW });
    expect(resMissing.alerted).toBe(1);
    expect(resMissing.results[0].compliance.failing).toEqual(['DELIVERABILITY_STATUS']);

    // ringOnRefresh rings on a newly failing requirement, not on unchanged repeat
    const ringFn = raiseAdminAlert.mock.calls[0][2].ringOnRefresh;
    expect(ringFn({ metadata: { spamStatus: 'no_data', failingRequirements: ['DELIVERABILITY_STATUS'] } })).toBe(false);
    expect(ringFn({ metadata: { spamStatus: 'no_data', failingRequirements: ['DMARC_POLICY'] } })).toBe(true);
  });
});
