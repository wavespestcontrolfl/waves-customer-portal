/**
 * Guard suite for estimate email pricing removal, recalculated Pre-Slab service
 * naming, mixed residential services, concise non-price Scope summaries,
 * link-only recipient fences, and fail-closed opt-in PDFs (owner rulings 2026-12-03).
 */
jest.mock('../models/db', () => {
  const database = jest.fn();
  database.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  database.fn = { now: () => new Date('2026-12-03T20:00:00.000Z') };
  database.transaction = jest.fn(async (cb) => cb(database));
  return database;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn((name) => name === 'estimateDocPdf'),
  gateEnvValue: jest.fn(() => false),
  termiteAnnualPlanSelectionEnabled: jest.fn(() => false),
  commercialProposalSignLive: () => false,
  commercialAutopayLive: jest.fn(() => false),
  buildingUseTaxLive: jest.fn(() => false),
}));
jest.mock('../services/email-fallback-gate', () => ({ smtpFallbackAllowed: jest.fn(() => false) }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  isDefiniteRejection: () => false,
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url, opts = {}) => `https://portal.wavespestcontrol.com/s/${opts.channel || 'e'}`),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, providerMessageId: 'SM-guard-1' })),
}));
jest.mock('../routes/admin-sms-templates', () => ({
  getTemplate: jest.fn(async (_key, vars) => `Estimate ready: ${vars.estimate_url}`),
  isTemplateActive: jest.fn(async () => true),
}));
jest.mock('../services/email-template-library', () => {
  const actual = jest.requireActual('../services/email-template-library');
  return {
    ...actual,
    loadTemplateByKey: jest.fn(async () => ({
      template: { template_key: 'estimate.delivery', status: 'active' },
      activeVersion: {
        id: 'ver-active',
        subject: 'Your estimate',
        blocks: [{ type: 'paragraph', content: '{{first_name}}' }],
      },
    })),
    sendTemplate: jest.fn(async () => ({ sent: true, providerAttempted: true, providerAccepted: true, message: { provider_message_id: 'sg-guard' } })),
  };
});
jest.mock('../services/estimate-lead-linkage', () => ({ leadIdForEstimate: jest.fn(async () => null) }));
jest.mock('../services/estimate-delivery-options', () => ({
  ...jest.requireActual('../services/estimate-delivery-options'),
  estimateDataHasQuoteRequirement: jest.fn(() => false),
  estimateDataHasUnresolvedManagerApproval: jest.fn(() => false),
  commercialRiskTypeReviewNeeded: jest.fn(() => false),
  validateEstimateDeliveryOptions: jest.fn(),
}));
jest.mock('../services/pdf/estimate-doc-pdf', () => ({
  buildEstimateEmailPdfAttachment: jest.fn(async () => null),
  buildEstimateProposalEmailAttachmentPreferred: jest.fn(async () => null),
  recordEmailedPdfDisclosure: jest.fn(async () => 'persisted'),
  ESTIMATE_EMAIL_PDF_NOTES: { delivery: 'PDF copy attached.' },
}));
jest.mock('../routes/estimate-public', () => ({
  reconcileFrozenMembershipSnapshot: jest.fn(async () => {}),
  composeEstimateDataPayload: jest.fn(() => ({})),
  findLinkedUpcomingAppointment: jest.fn(async () => null),
  adoptionServiceModesForContract: jest.fn(() => []),
  buildPricingBundle: jest.fn(async () => ({ services: [] })),
  estimateClosedOnline: jest.fn(() => false),
}));

const db = require('../models/db');
const router = require('../routes/admin-estimates');
const followUp = require('../services/estimate-follow-up');
const emailPdf = require('../services/estimate-email-pdf');
const { buildEstimateScopeSummary, sanitizeEmailServiceSummary } = require('../services/estimate-email-scope');
const { inferEstimateServiceInterest } = require('../services/estimate-service-lines');
const { buildEstimatePersistenceFields } = require('../services/admin-estimate-persistence');
const { renderTemplate } = jest.requireActual('../services/email-template-library');
const migration = require('../models/migrations/20261204033000_estimate_emails_no_price_and_scope');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const docPdf = require('../services/pdf/estimate-doc-pdf');
const EmailTemplateLibrary = require('../services/email-template-library');

describe('Pre-Slab naming, stale service_interest recalc, Scope summary, and price-free emails', () => {
  const preslabEditedData = {
    isCommercial: true,
    inputs: { isCommercial: true },
    result: {
      oneTime: {
        specItems: [
          {
            service: 'pre_slab_termiticide',
            slabSqFt: 6500,
            productLabel: 'Termidor SC - Fipronil',
            warrantyLabel: 'No Warranty',
            isCommercial: true,
            amount: 2596,
          },
        ],
      },
    },
  };

  test('Pre-Slab edit recalculates stale Termite+Rodent label and builds Scope with zero dollars', () => {
    const persistenceFields = buildEstimatePersistenceFields({
      category: 'COMMERCIAL',
      serviceInterest: 'Termite + Rodent',
      onetimeTotal: 2596,
      estimateData: preslabEditedData,
    });
    expect(persistenceFields.service_interest).toBe('Pre-Slab Termite Treatment');
    expect(persistenceFields.service_interest).toContain('Termite');

    const estimate = {
      id: 'est-preslab-repro',
      token: 'tok-preslab-repro',
      address: '500 Example Industrial Pkwy, Bradenton, FL',
      category: 'COMMERCIAL',
      service_interest: 'Termite + Rodent',
      onetime_total: '2596.00',
      estimate_data: preslabEditedData,
    };

    expect(inferEstimateServiceInterest(estimate, { preferStructured: true })).toBe('Pre-Slab Termite Treatment');
    expect(buildEstimateScopeSummary(estimate)).toBe('6,500 sq ft · Termidor SC - Fipronil · Commercial');

    const deliveryPayload = router._internals.estimateEmailPayload({
      estimate,
      firstName: 'Taylor',
      viewUrl: 'https://portal.wavespestcontrol.com/estimate/tok-preslab-repro',
    });
    expect(deliveryPayload.service_summary).toBe('Pre-Slab Termite Treatment');
    expect(deliveryPayload.scope_summary).toBe('6,500 sq ft · Termidor SC - Fipronil · Commercial');
    expect(deliveryPayload).not.toHaveProperty('price_summary');
    expect(JSON.stringify(deliveryPayload)).not.toContain('$');

    const followUpPayload = followUp._private.estimateEmailPayload(estimate, 'Taylor', 'https://portal.wavespestcontrol.com/estimate/tok-preslab-repro');
    expect(followUpPayload.service_summary).toBe('Pre-Slab Termite Treatment');
    expect(followUpPayload).not.toHaveProperty('price_summary');
    expect(JSON.stringify(followUpPayload)).not.toContain('$');
  });

  test('mixed residential estimate preserves both recurring and separately priced one-time service labels', () => {
    const mixedEstimate = {
      id: 'est-mixed-res',
      token: 'tok-mixed-res',
      category: 'RESIDENTIAL',
      service_interest: 'Lawn Care + Pre-Slab Termite Treatment',
      monthly_total: '55.00',
      onetime_total: '1200.00',
      estimate_data: {
        result: {
          recurring: { services: [{ service: 'lawn_care', monthly: 55, visitsPerYear: 9 }] },
          oneTime: {
            specItems: [{ service: 'pre_slab_termiticide', slabSqFt: 3000, productLabel: 'Termidor SC', amount: 1200 }],
          },
        },
      },
    };
    expect(inferEstimateServiceInterest(mixedEstimate, { preferStructured: true })).toBe('Lawn Care + Pre-Slab Termite Treatment');

    const trenchingAndPreslab = {
      id: 'est-trenching-preslab',
      token: 'tok-trenching-preslab',
      category: 'COMMERCIAL',
      estimate_data: {
        result: {
          oneTime: {
            items: [
              { service: 'trenching', name: 'Trenching', price: 900 },
              { service: 'pre_slab_termiticide', name: 'Pre-Slab Termiticide', price: 2100 },
            ],
          },
        },
      },
    };
    expect(inferEstimateServiceInterest(trenchingAndPreslab, { preferStructured: true })).toBe('Termite + Pre-Slab Termite Treatment');

    const serverRepricePersisted = buildEstimatePersistenceFields({
      serviceInterest: 'Termite + Rodent',
      estimateData: {
        result: { recurring: { services: [{ service: 'pest_control', monthly: 94, visitsPerYear: 4 }] } },
        engineResult: {
          oneTime: {
            specItems: [{ service: 'pre_slab_termiticide', slabSqFt: 6500, productLabel: 'Termidor SC', amount: 2596 }],
          },
        },
      },
    }, { pricingAuthority: 'SERVER' });
    expect(serverRepricePersisted.service_interest).toBe('Pest Control');

    const retainedInputReprice = buildEstimatePersistenceFields({
      category: 'COMMERCIAL',
      serviceInterest: 'Termite + Rodent',
      estimateData: {
        inputs: { svcTrenching: true, svcRodentTrap: true },
        result: {
          oneTime: { items: [{ service: 'trenching', name: 'Trenching', price: 900 }] },
        },
      },
    }, { pricingAuthority: 'SERVER' });
    expect(retainedInputReprice.service_interest).toBe('Termite');

    const recurringWithAreaAddon = {
      id: 'est-lawn-web-sweep',
      token: 'tok-lawn-web-sweep',
      category: 'RESIDENTIAL',
      estimate_data: {
        result: {
          recurring: { services: [{ service: 'lawn_care', monthly: 75, visitsPerYear: 9 }] },
          oneTime: { items: [{ service: 'area_addon', addOnKey: 'web_sweep', price: 95 }] },
        },
      },
    };
    expect(inferEstimateServiceInterest(recurringWithAreaAddon, { preferStructured: true })).toBe('Lawn Care + Web Sweep');

    const wdoOnly = {
      id: 'est-wdo-only',
      token: 'tok-wdo-only',
      category: 'RESIDENTIAL',
      service_interest: 'WDO Inspection',
      estimate_data: {
        result: {
          oneTime: { items: [{ service: 'wdo_inspection', name: 'WDO Inspection', price: 250 }] },
        },
      },
    };
    expect(inferEstimateServiceInterest(wdoOnly, { preferStructured: true })).toBe('WDO Inspection');

    const repricedRemovedAddon = {
      id: 'est-addon-removed',
      token: 'tok-addon-removed',
      category: 'RESIDENTIAL',
      pricing_authority: 'SERVER',
      estimate_data: {
        inputs: { areaAddOns: { web_sweep: { sqFt: 2500 } } },
        result: { recurring: { services: [{ service: 'lawn_care', monthly: 75, visitsPerYear: 9 }] } },
      },
    };
    expect(inferEstimateServiceInterest(repricedRemovedAddon, { preferStructured: true })).toBe('Lawn Care');

    expect(sanitizeEmailServiceSummary('Annual termite plan, 2,596 USD')).toBe('');

    const rawMixedEngine = {
      id: 'est-raw-mixed-engine',
      token: 'tok-raw-mixed-engine',
      category: 'RESIDENTIAL',
      pricing_authority: 'SERVER',
      service_interest: 'Lawn Care + Pre-Slab Termite Treatment',
      estimate_data: {
        engineResult: {
          lineItems: [
            { service: 'lawn_care', name: 'Lawn Care', billing: 'monthly', monthly: 79 },
            { service: 'pre_slab_termiticide', name: 'Pre-Slab Termiticide', billing: 'one_time', price: 2596, slabSqFt: 6500 },
          ],
        },
      },
    };
    expect(inferEstimateServiceInterest(rawMixedEngine, { preferStructured: true })).toBe('Lawn Care + Pre-Slab Termite Treatment');

    const sameFamily = {
      id: 'est-termite-plus-preslab',
      token: 'tok-termite-plus-preslab',
      category: 'COMMERCIAL',
      estimate_data: {
        result: {
          recurring: { services: [{ service: 'termite', monthly: 89, visitsPerYear: 1 }] },
          oneTime: {
            specItems: [{ service: 'pre_slab_termiticide', slabSqFt: 6500, productLabel: 'Termidor SC', amount: 2596 }],
          },
        },
      },
    };
    expect(inferEstimateServiceInterest(sameFamily, { preferStructured: true })).toBe('Termite + Pre-Slab Termite Treatment');

    const genericSameFamily = {
      id: 'est-termite-dup',
      token: 'tok-termite-dup',
      category: 'RESIDENTIAL',
      estimate_data: {
        result: {
          recurring: { services: [{ service: 'termite', monthly: 89, visitsPerYear: 1 }] },
          oneTime: { items: [{ service: 'termite', amount: 400 }] },
        },
      },
    };
    expect(inferEstimateServiceInterest(genericSameFamily, { preferStructured: true })).toBe('Termite');

    const rawEngineLinePreslab = {
      id: 'est-raw-preslab',
      token: 'tok-raw-preslab',
      category: 'COMMERCIAL',
      pricing_authority: 'SERVER',
      service_interest: 'Termite + Rodent',
      estimate_data: {
        engineResult: {
          lineItems: [{ service: 'pre_slab_termiticide', slabSqFt: 5200, productLabel: 'Termidor SC', price: 2100 }],
        },
      },
    };
    expect(inferEstimateServiceInterest(rawEngineLinePreslab, { preferStructured: true })).toBe('Pre-Slab Termite Treatment');
    const rawPayload = router._internals.estimateEmailPayload({
      estimate: rawEngineLinePreslab,
      firstName: 'Jordan',
      viewUrl: 'https://portal.wavespestcontrol.com/estimate/tok-raw-preslab',
      proposalMode: false,
    });
    expect(rawPayload.service_summary).toBe('Pre-Slab Termite Treatment');
    expect(rawPayload.scope_summary).toBe('5,200 sq ft · Termidor SC · Commercial');
  });

  test('SERVER reprice replacing result while keeping older engineResult never resurfaces removed Pre-Slab treatment', () => {
    const repriced = {
      id: 'est-server-reprice',
      token: 'tok-server-reprice',
      category: 'RESIDENTIAL',
      pricing_authority: 'SERVER',
      monthly_total: '94.00',
      onetime_total: '0',
      estimate_data: {
        result: {
          recurring: { services: [{ service: 'pest_control', monthly: 94, visitsPerYear: 4 }] },
        },
        engineResult: {
          oneTime: {
            specItems: [{ service: 'pre_slab_termiticide', slabSqFt: 6500, productLabel: 'Termidor SC', amount: 2596 }],
          },
        },
      },
    };
    expect(inferEstimateServiceInterest(repriced, { preferStructured: true })).toBe('Pest Control');
    expect(buildEstimateScopeSummary(repriced)).toBe('4 visits/yr');
    expect(buildEstimateScopeSummary(repriced)).not.toContain('Termidor');
  });

  test('free-text service_interest containing $ never leaks into service_summary for authored proposals or fallbacks', () => {
    const proposalWithPrice = {
      id: 'est-prop-dollar',
      token: 'tok-prop-dollar',
      category: 'COMMERCIAL',
      service_interest: 'Commercial Termite Plan - $2,596/yr',
      estimate_data: {
        proposal: {
          enabled: true,
          buildings: [{ name: 'B1', lineItems: [{ description: 'Pre-Slab', unitPrice: 2596, frequency: 'one_time' }] }],
        },
      },
    };
    expect(sanitizeEmailServiceSummary('$999 Special')).toBe('');
    const deliveryPayload = router._internals.estimateEmailPayload({
      estimate: proposalWithPrice,
      firstName: 'Jordan',
      viewUrl: 'https://portal.wavespestcontrol.com/estimate/tok-prop-dollar',
      proposalMode: true,
    });
    expect(deliveryPayload.service_summary).not.toContain('$');
    const followUpPayload = followUp._private.estimateEmailPayload(proposalWithPrice, 'Jordan', 'https://portal.wavespestcontrol.com/estimate/tok-prop-dollar');
    expect(followUpPayload.service_summary).not.toContain('$');
  });

  test('buildEstimateScopeSummary formats proposal, recurring cadence, and blocks any dollar sign', () => {
    expect(buildEstimateScopeSummary({
      category: 'COMMERCIAL',
      estimate_data: {
        proposal: {
          enabled: true,
          buildings: [{ name: 'B1', lineItems: [{ description: 'x', unitPrice: 100 }] }, { name: 'B2', lineItems: [{ description: 'y', unitPrice: 200 }] }],
        },
      },
    })).toBe('Commercial proposal · 2 buildings');

    expect(buildEstimateScopeSummary({
      category: 'RESIDENTIAL',
      estimate_data: { result: { recurring: { services: [{ visitsPerYear: 4 }] } } },
    })).toBe('4 visits/yr');

    expect(buildEstimateScopeSummary({
      category: 'COMMERCIAL',
      estimate_data: { result: { recurring: { services: [{ visitsPerYear: 12 }] } } },
    })).toBe('Commercial · 12 visits/yr');

    expect(buildEstimateScopeSummary({
      estimate_data: {
        result: { oneTime: { specItems: [{ service: 'pre_slab_termiticide', slabSqFt: 1000, productLabel: 'Termidor $500' }] } },
      },
    })).toBe('');

    expect(buildEstimateScopeSummary({
      category: 'COMMERCIAL',
      pricing_authority: 'SERVER',
      estimate_data: {
        engineResult: {
          lineItems: [{ service: 'pre_slab_termiticide', slabSqFt: 5200, productLabel: 'Termidor SC' }],
        },
      },
    })).toBe('5,200 sq ft · Termidor SC · Commercial');

    expect(buildEstimateScopeSummary({
      category: 'COMMERCIAL',
      estimate_data: {
        result: {
          oneTime: { items: [{ name: 'Pre-Slab', slabSqFt: 4800, productLabel: 'Termidor SC' }] },
        },
      },
    })).toBe('4,800 sq ft · Termidor SC · Commercial');

    expect(buildEstimateScopeSummary({
      category: 'RESIDENTIAL',
      estimate_data: {
        result: {
          recurring: { services: [{ service: 'pest_control', visitsPerYear: 4 }, { service: 'shrub_care' }] },
        },
      },
    })).toBe('2 services · recurring plan');
  });

  test('migration 20261204033000 removes adjacent price rows, strips tokens across all 8 templates, adds Scope, and keeps deposit_abandoned untouched', () => {
    const sampleDetails = {
      type: 'details',
      rows: [
        { label: 'Service', value: '{{service_summary}}' },
        { label: 'Property', value: '{{property_address}}' },
        { label: 'Estimated price', value: '{{price_summary}}' },
        { label: 'Monthly average', value: '{{estimate_average_note}}' },
      ],
    };
    const sampleBlocks = [
      { type: 'paragraph', content: 'Hi {{first_name}}, we put together an estimate that fits your home.' },
      sampleDetails,
      { type: 'paragraph', content: '{{estimate_average_note}}' },
      { type: 'cta', label: 'View estimate', url: '{{estimate_url}}' },
    ];

    for (const key of migration._private.TARGET_KEYS) {
      const plan = migration._private.planTemplateVersion(key, {
        subject: 'Your Waves Estimate',
        preview_text: 'Preview {{price_summary}}',
        blocks: sampleBlocks,
        text_body: null,
      });
      expect(plan.outcome).toBe('changed');
      const serialized = JSON.stringify(plan.blocks) + plan.subject + plan.previewText;
      expect(serialized).not.toMatch(/price_summary|estimate_average_note/);

      if (key === 'estimate.delivery' || key === 'estimate.updated_delivery') {
        expect(serialized).toContain('fits your property');
        expect(serialized).not.toContain('fits your home');
      }
      if (migration._private.DELIVERY_KEYS.has(key)) {
        expect(serialized).toContain('{{scope_summary}}');
      }

      const renderedNoScope = renderTemplate({
        template: { template_key: key },
        version: { subject: plan.subject, preview_text: plan.previewText, blocks: plan.blocks, text_body: null },
        payload: {
          first_name: 'Taylor',
          service_summary: 'Pre-Slab Termite Treatment',
          property_address: '500 Example Industrial Pkwy',
          scope_summary: '',
          estimate_url: 'https://portal.wavespestcontrol.com/estimate/tok-preslab-repro',
        },
      });
      expect(renderedNoScope.text).not.toContain('$');
      expect(renderedNoScope.html).not.toContain('Scope');

      if (migration._private.DELIVERY_KEYS.has(key)) {
        const renderedWithScope = renderTemplate({
          template: { template_key: key },
          version: { subject: plan.subject, preview_text: plan.previewText, blocks: plan.blocks, text_body: null },
          payload: {
            first_name: 'Taylor',
            service_summary: 'Pre-Slab Termite Treatment',
            property_address: '500 Example Industrial Pkwy',
            scope_summary: '6,500 sq ft · Termidor SC - Fipronil · Commercial',
            estimate_url: 'https://portal.wavespestcontrol.com/estimate/tok-preslab-repro',
          },
        });
        expect(renderedWithScope.text).toContain('Scope: 6,500 sq ft · Termidor SC - Fipronil · Commercial');
        expect(renderedWithScope.html).toContain('6,500 sq ft');
      }
    }

    expect(migration._private.TARGET_KEYS).not.toContain('estimate.deposit_abandoned');
  });

  test('migration field-level fixture rollback preserves post-migration staff edits', async () => {
    const updatedRows = [];
    const currentFixture = {
      id: 'fix-1',
      payload: {
        first_name: 'StaffEditedName',
        scope_summary: migration._private.SCOPE_FIXTURE_SAMPLE,
      },
    };
    const fakeKnex = Object.assign(
      jest.fn(() => {
        const b = {
          where: jest.fn(() => b),
          whereIn: jest.fn(() => b),
          orderBy: jest.fn(() => b),
          forUpdate: jest.fn(async () => [currentFixture]),
          first: jest.fn(async () => currentFixture),
          update: jest.fn(async (patch) => {
            updatedRows.push(JSON.parse(patch.payload));
            return 1;
          }),
        };
        return b;
      }),
      { schema: { hasTable: jest.fn(async () => true) } },
    );

    await migration._private.revertFixtureChanges(fakeKnex, [
      { id: 'fix-1', removed: { price_summary: '$99/mo' }, added_scope: true },
    ]);

    expect(updatedRows).toEqual([
      { first_name: 'StaffEditedName', price_summary: '$99/mo' },
    ]);
  });

  test('link-only delivery keeps the recipient and state fence on both SendGrid and SMTP', async () => {
    const staleRow = {
      id: 'est-link-fence',
      status: 'sending',
      archived_at: null,
      customer_email: 'corrected@example.invalid',
      estimate_data: {},
    };
    db.mockImplementation(() => {
      const b = {};
      b.where = jest.fn(() => b);
      b.whereNull = jest.fn(() => b);
      b.first = jest.fn(async () => staleRow);
      return b;
    });

    const copy = await emailPdf.prepareDeliveryPdfCopy({
      freshEstimate: { ...staleRow, customer_email: 'old@example.invalid' },
      sendTo: 'old@example.invalid',
      attachPdf: false,
    });
    expect(copy.expected).toBe(false);
    expect(copy.attachment).toBeNull();
    expect(copy.fence).not.toBeNull();

    const pieces = emailPdf.deliverySendPieces(copy);
    expect(pieces.templateOptions.withProviderHandoff).toEqual(expect.any(Function));
    await expect(
      pieces.templateOptions.withProviderHandoff(async (_d, check) => check()),
    ).rejects.toMatchObject({ providerBoundaryBlocked: true, reason: 'recipient_changed' });
    await expect(pieces.assertSmtpFence()).rejects.toMatchObject({
      fenceVetoed: true,
      message: expect.stringMatching(/before delivery; the email was not sent/),
    });
  });

  test('explicit attachPdf: true fails closed with 422 before SMS when PDF render fails and releases the claim', async () => {
    const row = {
      id: 'est-pdf-422',
      token: 'tok-pdf-422',
      status: 'draft',
      customer_id: null,
      customer_name: 'Taylor Demo',
      customer_phone: '+19415550199',
      customer_email: 'taylor@example.invalid',
      address: '500 Example Industrial Pkwy, Bradenton, FL',
      category: 'COMMERCIAL',
      onetime_total: '2596.00',
      estimate_data: preslabEditedData,
      updated_at: '2026-12-03T19:55:00.000Z',
    };
    const updates = [];
    db.mockImplementation(() => {
      const b = {};
      b.where = jest.fn(() => b);
      b.whereNull = jest.fn(() => b);
      b.whereRaw = jest.fn(() => b);
      b.whereNotIn = jest.fn(() => b);
      b.orderBy = jest.fn(() => b);
      b.select = jest.fn(() => b);
      b.forUpdate = jest.fn(() => b);
      b.modify = jest.fn((fn) => { fn(b); return b; });
      b.first = jest.fn(async () => row);
      b.update = jest.fn(async (patch) => {
        updates.push(patch);
        return 1;
      });
      return b;
    });
    docPdf.buildEstimateEmailPdfAttachment.mockResolvedValueOnce(null);

    const previewRes = await router.estimateSendPreviewForBar({ estimateId: row.id });
    expect(previewRes.status).toBe(200);
    expect(previewRes.json.canAttachPdf).toBe(true);
    expect(previewRes.json.attachPdf).toBe(false);

    const sendRes = await router.sendEstimateFromBar({
      estimateId: row.id,
      body: {
        sendMethod: 'both',
        attachPdf: true,
        expectedEditVersion: previewRes.json.editVersion,
      },
    });

    expect(sendRes.status).toBe(422);
    expect(sendRes.json.code).toBe('ESTIMATE_PDF_FAILED');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    expect(updates).toContainEqual(expect.objectContaining({ status: 'draft' }));
  });

  test('deliveryPdfFence excludes SMS leadServiceHandoffAt/leadServiceHandoffParkId bookkeeping from fingerprint', async () => {
    const emailPdf = require('../services/estimate-email-pdf');
    const preSmsRow = {
      id: 'est-fence-parkid',
      status: 'sending',
      archived_at: null,
      customer_email: 'taylor@example.invalid',
      estimate_data: { leadServiceHandoffAttempt: { parkId: 'park-9', at: '2026-12-04T00:00:00.000Z' } },
    };
    const postSmsRow = {
      ...preSmsRow,
      estimate_data: {
        ...preSmsRow.estimate_data,
        leadServiceHandoffAt: '2026-12-04T00:00:01.000Z',
        leadServiceHandoffParkId: 'park-9',
      },
    };
    db.mockImplementation(() => {
      const b = {};
      b.where = jest.fn(() => b);
      b.whereNull = jest.fn(() => b);
      b.first = jest.fn(async () => postSmsRow);
      return b;
    });

    const fence = await emailPdf.deliveryPdfFence(preSmsRow, { recipient: 'taylor@example.invalid' });
    await expect(
      fence.withProviderHandoff(async (_d, check) => check()),
    ).resolves.toEqual({ ok: true });
  });
});
