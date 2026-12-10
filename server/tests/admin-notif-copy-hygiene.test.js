'use strict';

// Tests for PR 2 of the Dec 7 admin notification audit fix pack (owner ruling 2026-12-07):
//   1. Plain-English residential verification hold labels in public-quote admin bells.
//   2. Synthesized 1-line body preview for owner-facing Main Bell ops_digest rows with summary: null.
//   3. Updated CEO Brief copy (all-services Tech #2 label + autonomous agent runs vs Auto-Dispatch).
//   4. Suppress municipal supplier/procurement outreach invites from regulatory_email_alert
//      without loosening real FDACS/EPA/IRS/FL DOR/licensing/enforcement detection.
//   5. Suppress one-time Lawn plan-offer hand-quote alerts when customer has an accepted or
//      active/recently-expired Termite quote.

const { _internals: { residentialVerificationLabel } } = require('../routes/public-quote');
const { digestRowFields } = require('../services/ops-digest');
const { buildDetailText, formatBriefWhy } = require('../services/ceo-brief');
const {
  handleRegulatoryEmail,
  isMunicipalProcurementOutreach,
  isAutomatedGovBidPortalNotice,
  isGovTrainingWebinarPromo,
  regulatoryAlertSuppressionReason,
} = require('../services/email/email-actions');
const { _test: planOfferTest } = require('../services/onetime-plan-offer');

describe('public-quote residential verification plain-English labels', () => {
  test('maps known snake_case hold keys to plain English and strips underscores on unknown keys', () => {
    expect(residentialVerificationLabel('low_confidence_turf_requires_field_verification')).toBe('needs yard size check');
    expect(residentialVerificationLabel('home_size_above_public_limit')).toBe('home size above calculator limit');
    expect(residentialVerificationLabel('stories_estimated')).toBe('story count needs check');
    expect(residentialVerificationLabel('lot_size_requires_verification')).toBe('needs lot size check');
    expect(residentialVerificationLabel('custom_new_hold_key')).toBe('custom new hold key');
    expect(residentialVerificationLabel('')).toBe('needs property check');
  });
});

describe('ops-digest body preview synthesis', () => {
  test('derives a 1-line body preview from detail for owner-facing Main Bell digests with summary null', () => {
    const out = digestRowFields({
      subject: 'ACT: follow up overdue quotes',
      headline: 'Follow up overdue quotes',
      summary: null,
      text: '• 3 quotes viewed over 48h ago without a call.\n• Open Quotes -> Call today to reach them.',
      audience: 'owner',
    });
    expect(out.activityOnly).toBe(false);
    expect(out.body).toBe('3 quotes viewed over 48h ago without a call.');
    expect(out.detail).toContain('Open Quotes -> Call today');
  });

  test('keeps body null for engineering/activity-only digests when summary is omitted', () => {
    const out = digestRowFields({
      subject: 'FIX: unworked comms',
      text: 'Engineering detail text',
    });
    expect(out.activityOnly).toBe(true);
    expect(out.body).toBeNull();
  });
});

describe('CEO Brief copy alignment', () => {
  const sampleBrief = {
    techNumber2: {
      technicianId: null,
      seatStatus: 'unassigned',
      monThuPestStops: 0,
      target: 48,
      gapToTarget: 48,
      weekRange: { startDate: '2026-12-07', endDate: '2026-12-10' },
    },
    yesterdayWins: { totalSucceeded: 0, totalErrored: 0, workflows: [] },
    graduationScoreboard: [{ ready: false }],
    exceptions: [],
    funnelMetrics: null,
    bellCount: { total: 4, open: 1 },
  };

  test('uses all-services Tech #2 copy and clarifies autonomous agent runs vs Auto-Dispatch', () => {
    const detail = buildDetailText(sampleBrief);
    expect(detail).toContain('Tech #2 Mon-Thu stops (all services): seat unassigned (0/48 stops, 2026-12-07 to 2026-12-10).');
    expect(detail).not.toContain('Tech #2 Mon-Thu pest:');
    expect(detail).toContain('Yesterday autonomous agent runs (excludes nightly Auto-Dispatch): 0 succeeded, 0 errored across 0 lanes.');
    expect(formatBriefWhy(sampleBrief)).toContain('autonomous agent runs succeeded yesterday');
  });
});

describe('municipal procurement outreach suppression for regulatory alerts', () => {
  test('suppresses City of St. Petersburg supplier diversity outreach invites when body is benign', () => {
    expect(isMunicipalProcurementOutreach({
      from_address: 'osd@stpete.org',
      from_name: 'Office of Supplier Diversity',
      subject: 'City of St. Petersburg Outreach Event',
      body_text: 'Join local businesses for our quarterly networking breakfast and vendor showcase.',
    }, { summary: 'Invitation to local vendor procurement outreach workshop.' })).toBe(true);
  });

  test('preserves alert when body is missing or carries a compliance term hidden behind a workshop subject', () => {
    expect(isMunicipalProcurementOutreach({
      from_address: 'osd@stpete.org',
      from_name: 'Office of Supplier Diversity',
      subject: 'City of St. Petersburg Outreach Event',
    }, { summary: 'Invitation to local vendor procurement outreach workshop.' })).toBe(false);

    expect(isMunicipalProcurementOutreach({
      from_address: 'osd@stpete.org',
      from_name: 'Office of Supplier Diversity',
      subject: 'Vendor workshop',
      body_text: 'Join us for coffee and networking.',
      body_html: '<p>Mandatory business tax filing deadline is Friday.</p>',
    }, { summary: 'Invitation to vendor workshop.' })).toBe(false);

    expect(isMunicipalProcurementOutreach({
      from_address: 'osd@stpete.org',
      from_name: 'Office of Supplier Diversity',
      subject: 'City of St. Petersburg Outreach Event',
      body_text: 'See attached details.',
      has_attachments: true,
    }, { summary: 'Invitation to vendor outreach event.' })).toBe(false);
  });

  test('never suppresses real FDACS, EPA, IRS, FL DOR, licensing, tax, or compliance notices', () => {
    expect(isMunicipalProcurementOutreach({
      from_address: 'licensing@fdacs.gov',
      from_name: 'FDACS',
      subject: 'Pest Control License Renewal Notice',
      body_text: 'Annual license renewal required.',
    }, { summary: 'Annual license renewal required.' })).toBe(false);

    expect(isMunicipalProcurementOutreach({
      from_address: 'osd@stpete.org',
      from_name: 'City of St. Petersburg',
      subject: 'Notice of Compliance Inspection',
      body_text: 'Mandatory code enforcement inspection.',
    }, { summary: 'Mandatory code enforcement inspection.' })).toBe(false);

    expect(isMunicipalProcurementOutreach({
      from_address: 'osd@stpete.org',
      from_name: 'Office of Supplier Diversity',
      subject: 'Vendor registration revoked',
      body_text: 'Your vendor registration has been revoked.',
    }, { summary: 'Your vendor registration has been revoked.' })).toBe(false);

    expect(isMunicipalProcurementOutreach({
      from_address: 'notices@floridadep.gov',
      from_name: 'Florida DEP',
      subject: 'Permit hearing following vendor workshop',
      body_text: 'Public permit hearing notice.',
    }, { summary: 'Public permit hearing notice.' })).toBe(false);

    expect(isMunicipalProcurementOutreach({
      from_address: 'notices@floridarevenue.com',
      from_name: 'Florida Department of Revenue',
      subject: 'Sales Tax Filing Reminder',
      body_text: 'Sales tax filing reminder.',
    }, {})).toBe(false);
  });
});

describe('automated gov bid portal and training webinar promo suppression for regulatory alerts', () => {
  test('suppresses automated MFMP bid advertisement HTML-only emails when no attachments or compliance terms exist', () => {
    const email = {
      from_address: 'MFMP.NoReply@dms.myflorida.com',
      from_name: 'MFMP.NoReply@dms.myflorida.com',
      subject: 'Advertisement Posted - RFP-99999',
      body_text: '',
      body_html: '<p>A bid advertisement was posted to the MyFloridaMarketPlace (MFMP) Vendor Information Portal (VIP). Advertisement Type: Request for Proposals. Commodity Code: 70111706.</p>',
      has_attachments: false,
    };
    expect(isAutomatedGovBidPortalNotice(email, {})).toBe(true);
    expect(regulatoryAlertSuppressionReason(email, {})).toBe('automated gov bid portal notice');
  });

  test('preserves MFMP alert when attachments, missing body, non-MFMP domain, or compliance terms are present', () => {
    expect(isAutomatedGovBidPortalNotice({
      from_address: 'MFMP.NoReply@dms.myflorida.com',
      subject: 'Advertisement Posted - RFP-99999',
      body_html: '<p>MyFloridaMarketPlace bid advertisement commodity code 70111706.</p>',
      has_attachments: true,
    }, {})).toBe(false);

    expect(isAutomatedGovBidPortalNotice({
      from_address: 'alerts@example-agency.gov',
      subject: 'Advertisement Posted - RFP-99999',
      body_html: '<p>MyFloridaMarketPlace bid advertisement commodity code.</p>',
    }, {})).toBe(false);

    expect(isAutomatedGovBidPortalNotice({
      from_address: 'MFMP.NoReply@dms.myflorida.com',
      subject: 'Notice of Vendor Suspension - RFP-99999',
      body_html: '<p>MyFloridaMarketPlace bid advertisement commodity code.</p>',
    }, {})).toBe(false);

    expect(isAutomatedGovBidPortalNotice({
      from_address: 'MFMP.NoReply@dms.myflorida.com',
      subject: 'Advertisement Posted - RFP-99999',
      body_html: '<p>MyFloridaMarketPlace bid advertisement commodity code. Vendor registration violation notice.</p>',
    }, {})).toBe(false);

    expect(regulatoryAlertSuppressionReason({
      from_address: 'MFMP.NoReply@dms.myflorida.com',
      subject: 'Advertisement Posted - RFP-99999',
      body_html: '<p>MyFloridaMarketPlace Vendor Information Portal bid advertisement Commodity Code: 70111706.</p>',
      has_attachments: false,
    }, { is_urgent: true })).toBeNull();
  });

  test('suppresses DHS/GovDelivery free training webinar promos even with trademark license footer copy', () => {
    const email = {
      from_address: 'E-Verify.USCIS@messages.dhs.gov',
      from_name: 'E-Verify',
      subject: "Reminder: There's Still Time to Register for FREE December E-Verify & Form I-9 Trainings!",
      body_text: 'Grab your FREE spot in our upcoming webinar. Apply to use the E-Verify logo. Complete and submit the License Application for the Use of the E-Verify Trademark.',
      has_attachments: false,
    };
    expect(isGovTrainingWebinarPromo(email, {})).toBe(true);
    expect(regulatoryAlertSuppressionReason(email, {})).toBe('gov training webinar promo');
  });

  test('preserves real DHS/E-Verify/agency compliance, TNC, inspection, license renewal, or attachment notices', () => {
    const basePromo = {
      from_address: 'E-Verify.USCIS@messages.dhs.gov',
      from_name: 'E-Verify',
      subject: "Reminder: There's Still Time to Register for FREE December E-Verify & Form I-9 Trainings!",
      body_text: 'Grab your FREE spot in our upcoming webinar.',
      has_attachments: false,
    };
    expect(isGovTrainingWebinarPromo(basePromo, {})).toBe(true);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      body_text: `${basePromo.body_text} Tentative Nonconfirmation action required for case number 12345.`,
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      body_text: `${basePromo.body_text} Notice of Inspection scheduled for next week.`,
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      body_text: `${basePromo.body_text} Mandatory license renewal notice.`,
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      from_address: 'notices@public.govdelivery.com',
      body_text: `${basePromo.body_text} Your annual filing is due Friday and tax compliance audit starts Monday.`,
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      from_address: 'notices@public.govdelivery.com',
      subject: 'Register for required training',
      body_text: 'You must attend by Friday.',
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      from_address: 'notices@public.govdelivery.com',
      body_text: `${basePromo.body_text} You must attend by Friday.`,
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      body_text: undefined,
      body_html: '<p>Grab your FREE spot in our upcoming webinar. Action&nbsp;required for your employer account.</p>',
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo(basePromo, { is_urgent: true })).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      from_address: 'notices@public.govdelivery.com',
      subject: 'Free training webinar',
      body_text: `${basePromo.body_text} Attendance is required by Friday.`,
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      has_attachments: true,
    }, {})).toBe(false);

    expect(isGovTrainingWebinarPromo({
      ...basePromo,
      from_address: 'licensing@fdacs.gov',
    }, {})).toBe(false);
  });

  test('handleRegulatoryEmail suppresses non-regulatory MFMP/training promos without calling triggerNotification', async () => {
    const triggers = require('../services/notification-triggers');
    const spy = jest.spyOn(triggers, 'triggerNotification').mockResolvedValue({ bellWritten: true });
    const updateCalls = [];
    const mockDatabase = jest.fn(() => ({
      where: jest.fn(() => ({
        update: jest.fn(async (patch) => {
          updateCalls.push(patch);
          return 1;
        }),
      })),
    }));

    try {
      await handleRegulatoryEmail({
        id: 'email-mfmp-synthetic',
        from_address: 'MFMP.NoReply@dms.myflorida.com',
        subject: 'Advertisement Posted - IN-99999',
        body_html: '<p>MyFloridaMarketPlace Vendor Information Portal bid advertisement Commodity Code: 70141603.</p>',
        has_attachments: false,
      }, {}, { database: mockDatabase });

      expect(spy).not.toHaveBeenCalled();
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].auto_action).toBe('regulatory_alert_suppressed');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('onetime-plan-offer holds manual Lawn cross-sell when customer has an accepted or recent Termite quote', () => {
  test('isTermiteEstimateRow prefers authoritative priced lines over stale service_interest and handles legacy rows', () => {
    expect(planOfferTest.isTermiteEstimateRow({ service_interest: 'Termite Treatment' })).toBe(true);
    expect(planOfferTest.isTermiteEstimateRow({
      service_interest: 'Home Protection',
      estimate_data: { items: [{ name: 'Bora-Care Pre-Treat' }] },
    })).toBe(true);
    expect(planOfferTest.isTermiteEstimateRow({
      service_interest: 'Home Service',
      estimate_data: { items: [{ serviceKey: 'termite_bait' }] },
    })).toBe(true);
    expect(planOfferTest.isTermiteEstimateRow({
      service_interest: 'Home Service',
      estimate_data: { items: [{ serviceKey: 'bora_care' }] },
    })).toBe(true);
    expect(planOfferTest.isTermiteEstimateRow({
      service_interest: 'Home Service',
      estimate_data: { oneTimeServices: [{ name: 'Subterranean Termite Trenching', price: 1400 }] },
    })).toBe(true);
    // Authoritative priced revision switched to Pest Control overrides stale service_interest / legacy items.
    expect(planOfferTest.isTermiteEstimateRow({
      service_interest: 'Termite Treatment',
      pricing_authority: 'engine',
      estimate_data: {
        engineResult: {
          recurring: { services: [{ serviceKey: 'pest_control', name: 'Quarterly Pest Control', monthlyPrice: 55 }] },
        },
        items: [{ name: 'Old Termite Bait' }],
      },
    })).toBe(false);
    expect(planOfferTest.isTermiteEstimateRow({ service_interest: 'Quarterly Pest Control', estimate_data: {} })).toBe(false);
    expect(planOfferTest.isTermiteEstimateRow({ id: 'e-plain' })).toBe(false);
  });

  test('recentOrAcceptedTermiteEstimate returns true on accepted or recently expired Termite quotes', async () => {
    const mockConn = (rows) => jest.fn(() => {
      const q = {};
      const chain = () => q;
      ['where', 'whereNull', 'whereIn', 'whereNotNull', 'orWhere', 'whereRaw'].forEach((m) => { q[m] = jest.fn(chain); });
      q.select = jest.fn(() => Promise.resolve(rows));
      return q;
    });
    const now = new Date('2026-12-07T15:00:00Z');
    expect(await planOfferTest.recentOrAcceptedTermiteEstimate(
      mockConn([{ id: 'est-t1', status: 'accepted', service_interest: 'Termite Bait System', estimate_data: {} }]),
      { customerId: 'c1', jobId: 'job-1', now },
    )).toBe(true);
    expect(await planOfferTest.recentOrAcceptedTermiteEstimate(
      mockConn([{ id: 'est-t2', status: 'expired', service_interest: 'WDO & Termite Treatment', estimate_data: {} }]),
      { customerId: 'c1', jobId: 'job-1', now },
    )).toBe(true);
    expect(await planOfferTest.recentOrAcceptedTermiteEstimate(
      mockConn([{ id: 'est-p1', status: 'expired', service_interest: 'One-Time Pest Control', estimate_data: {} }]),
      { customerId: 'c1', jobId: 'job-1', now },
    )).toBe(false);
  });
});
