/**
 * Specialty Service Details PDF guides (PR 2A):
 *   bora_care, termite_trenching, pre_slab_termiticide,
 *   commercial_proposal, termite_foam, rodent.
 */
jest.mock('../models/db', () => {
  const rows = { products: [], usage: [], estimate: null };
  const db = jest.fn((table) => {
    if (table === 'products_catalog') {
      const q = {
        where: jest.fn(() => q),
        select: jest.fn(() => q),
        orderBy: jest.fn(async () => rows.products),
      };
      db.__lastCatalogWhere = q.where;
      return q;
    }
    if (table === 'service_product_usage') {
      const q = { whereIn: jest.fn(() => q), select: jest.fn(async () => rows.usage) };
      return q;
    }
    if (table === 'estimates') {
      const q = { where: jest.fn(() => q), forUpdate: jest.fn(() => q), first: jest.fn(async () => rows.estimate) };
      return q;
    }
    const empty = { where: jest.fn(() => empty), whereIn: jest.fn(() => empty), select: jest.fn(async () => []), first: jest.fn(async () => null) };
    return empty;
  });
  db.__rows = rows;
  return db;
});
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));
jest.mock('express-rate-limit', () => () => (req, res, next) => next());

const PDFDocument = require('pdfkit');
const db = require('../models/db');
const {
  SERVICE_DETAILS_COPY,
  serviceGuideLabel,
  serviceDetailsAvailable,
  buildServiceDetailsContent,
} = require('../services/estimate-service-details');
const { renderServiceDetailsPdf } = require('../services/pdf/service-details-pdf');
const { estimateServiceDetailsScope, availableServiceGuidesForEstimate } = require('../routes/estimate-public');
const { WAVES_SUPPORT_PHONE_TEL } = require('../constants/business');

const SPECIALTY_KEYS = ['bora_care', 'termite_trenching', 'pre_slab_termiticide', 'commercial_proposal', 'termite_foam', 'rodent'];

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectStrings(v, out));
  return out;
}

describe('specialty service-details guides (PR 2A)', () => {
  beforeEach(() => {
    db.__rows.products = [];
    db.__rows.usage = [];
    db.__rows.estimate = null;
    jest.clearAllMocks();
  });

  test.each(SPECIALTY_KEYS)('%s passes FIFRA/brand/guarantee compliance and renders valid PDF', async (key) => {
    expect(serviceDetailsAvailable(key)).toBe(true);
    expect(SERVICE_DETAILS_COPY[key].title).toMatch(/Service Details$/);
    const estimate = key === 'rodent'
      ? { customer_name: 'Shakedown T.', address: '100 Main St', estimate_data: { result: { oneTime: { items: [{ service: 'rodent_exclusion', label: 'Rodent Exclusion', price: 2400, includesReentryGuarantee: true, reentryGuaranteeMonths: 12 }] } } } }
      : { customer_name: 'Shakedown T.', address: '100 Main St', token: 'tok-spec-1' };
    const content = await buildServiceDetailsContent(key, estimate);
    const allText = collectStrings({
      title: content.title, tagline: content.tagline, included: content.included,
      process: content.process, sections: content.sections, faq: content.faq,
      safety: content.safety, ctaMicro: content.ctaMicro, ctaSubtext: content.ctaSubtext,
    }).join('\n');

    expect(allText).not.toMatch(/\b(safe|pet[- ]?safe|non[- ]?toxic|harmless|epa[- ]?approved)\b/i);
    expect(allText).not.toMatch(/\b\d+\s*(?:-\s*\d+\s*)?(?:min|minute|minutes|hour|hours)\b/i);
    expect(allText).not.toMatch(/Waves Pest Control & Lawn Care|Waves Lawn & Pest/i);
    expect(allText).not.toMatch(/money[- ]back|100% guarantee/i);

    const pdf = await renderServiceDetailsPdf(content);
    expect(Buffer.isBuffer(pdf)).toBe(true);
    expect(pdf.length).toBeGreaterThan(1500);
    expect(pdf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  }, 15000);

  test('pre_slab_termiticide cites FDACS-13692 + Florida rules and never FDACS-13645', async () => {
    const content = await buildServiceDetailsContent('pre_slab_termiticide', { customer_name: 'Shakedown T.', token: 'tok-ps' });
    const text = collectStrings(content).join('\n');
    expect(text).toContain('FDACS-13692');
    expect(text).toContain('5E-14.106');
    expect(text).toContain('5E-14.105');
    expect(text).toContain('482.226(5)');
    expect(text).not.toContain('FDACS-13645');
  });

  test('termite_trenching CTA links strictly to tel:+19412975749 and never online self-booking', async () => {
    const linkTargets = [];
    const linkSpy = jest.spyOn(PDFDocument.prototype, 'link').mockImplementation(function mockLink(x, y, w, h, url) {
      linkTargets.push(String(url));
      return this;
    });
    try {
      const content = await buildServiceDetailsContent('termite_trenching', { customer_name: 'Shakedown T.', token: 'tok-tr' });
      expect(content.ctaHref).toBe(WAVES_SUPPORT_PHONE_TEL);
      await renderServiceDetailsPdf(content);
      expect(linkTargets).toContain(WAVES_SUPPORT_PHONE_TEL);
      expect(linkTargets.some((u) => /\/estimate\//.test(u))).toBe(false);
    } finally {
      linkSpy.mockRestore();
    }
  });

  test('rodent guide filters strictly to quoted sub-scopes and fails closed on 1-yr re-entry guarantee', async () => {
    const trapOnly = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'rodent_trapping', label: 'Rodent Trapping', price: 450 }] } } },
    });
    const trapText = collectStrings(trapOnly.included).join('\n');
    expect(trapText).toContain('attic snap traps');
    expect(trapText).not.toContain('Entry-point sealing');
    expect(trapText).not.toContain('antimicrobial');
    expect(trapText).not.toContain('1-year re-entry guarantee');

    const unflaggedExclusion = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'rodent_exclusion', label: 'Spot Sealing', price: 850 }] } } },
    });
    expect(collectStrings(unflaggedExclusion.included).join('\n')).not.toContain('1-year re-entry guarantee');
    expect(collectStrings(unflaggedExclusion.sections).join('\n')).toContain('carry no 1-year re-entry guarantee');

    const wholeHome = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'rodent_exclusion', label: 'Whole-Home Exclusion', price: 2400, includesReentryGuarantee: true, reentryGuaranteeMonths: 12 }] } } },
    });
    expect(collectStrings(wholeHome.included).join('\n')).toContain('1-year re-entry guarantee');
  });

  test('read-only public catalog lookup queries only public/approved products without writing service_product_usage', async () => {
    db.__rows.products = [
      { id: 'prod-bc', name: 'Bora-Care', epa_reg_number: '64405-1', active_ingredient: 'Disodium Octaborate Tetrahydrate' },
      { id: 'prod-tm', name: 'Termidor SC', epa_reg_number: '7969-210', active_ingredient: 'Fipronil' },
    ];
    const bora = await buildServiceDetailsContent('bora_care', { customer_name: 'Shakedown T.' });
    expect(bora.products.map((p) => p.id)).toEqual(['prod-bc']);
    expect(db.__lastCatalogWhere).toHaveBeenCalledWith({
      active: true,
      customer_visibility: 'public',
      content_status: 'approved_for_public',
    });
    const trench = await buildServiceDetailsContent('termite_trenching', { customer_name: 'Shakedown T.' });
    expect(trench.products.map((p) => p.id)).toEqual(['prod-tm']);
  });

  test('estimateServiceDetailsScope & availableServiceGuidesForEstimate include specialty quotes and exclude WDO/Palm', async () => {
    const boraQuote = { estimate_data: { result: { oneTime: { items: [{ service: 'bora_care', label: 'Bora-Care', price: 1100 }] } } } };
    expect((await estimateServiceDetailsScope(boraQuote)).keys.has('bora_care')).toBe(true);
    expect((await availableServiceGuidesForEstimate(boraQuote)).map((g) => g.key)).toEqual(['bora_care']);

    const commercialPreSlab = {
      estimate_data: {
        proposal: {
          enabled: true,
          buildings: [{ lineItems: [{ service: 'pre_slab_termiticide', description: 'Pre-Slab Soil Treatment', quantity: 1, unitPrice: 1800, frequency: 'one_time' }] }],
        },
      },
    };
    const comKeys = (await estimateServiceDetailsScope(commercialPreSlab)).keys;
    expect(comKeys.has('commercial_proposal')).toBe(true);
    expect(comKeys.has('pre_slab_termiticide')).toBe(true);

    const wdoAndPalm = {
      estimate_data: {
        result: {
          oneTime: {
            items: [
              { service: 'wdo_inspection', label: 'WDO Inspection', price: 195 },
              { service: 'palm_injection', label: 'Palm Injection', price: 250 },
            ],
          },
        },
      },
    };
    const excludedScope = await estimateServiceDetailsScope(wdoAndPalm);
    expect(excludedScope.keys.has('wdo_inspection')).toBe(false);
    expect(excludedScope.keys.has('palm_injection')).toBe(false);
    expect(await availableServiceGuidesForEstimate(wdoAndPalm)).toEqual([]);

    const unpricedQuote = {
      estimate_data: {
        result: { oneTime: { items: [{ service: 'bora_care', label: 'Bora-Care', amount: null, quoteRequired: true }] } },
        proposal: { enabled: true, buildings: [{ lineItems: [{ description: 'Pre-Slab Soil Treatment', quantity: 1, unitPrice: 0 }] }] },
      },
    };
    expect((await estimateServiceDetailsScope(unpricedQuote)).keys.size).toBe(0);

    const labels = SPECIALTY_KEYS.map((k) => serviceGuideLabel(k));
    expect(new Set(labels).size).toBe(SPECIALTY_KEYS.length);
    labels.forEach((lbl) => expect(lbl).not.toBe('Service'));

    const multi = { estimate_data: { result: { oneTime: { items: [{ service: 'bora_care', price: 1100 }, { service: 'termite_foam', price: 650 }] } } } };
    expect(await availableServiceGuidesForEstimate(multi)).toEqual([
      { key: 'bora_care', label: 'Bora-Care Wood Treatment' },
      { key: 'termite_foam', label: 'Termite Foam Treatment' },
    ]);
  });

  test('trap_only retainer preserves scheduled terms, sanitation omits rodenticide cards, and trenching honors purchased warranty', async () => {
    db.__rows.products = [{ id: 'prod-ct', name: 'Contrac', epa_reg_number: '12455-133', active_ingredient: 'Bromadiolone' }];
    const retainer = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'trap_only', label: 'Trap-Only Trapping Retainer', price: 99 }] } } },
    });
    expect(retainer.included.join('\n')).toContain('quoted schedule');
    expect(retainer.included.join('\n')).not.toContain('return trap checks when you report');
    expect(retainer.ctaMicro).not.toMatch(/No ongoing contract/i);

    const sanitationOnly = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'rodent_sanitation', label: 'Attic Sanitation', price: 1400 }] } } },
    });
    expect(sanitationOnly.showProducts).toBe(false);
    expect(sanitationOnly.products).toEqual([]);

    const trenchingWithWarranty = await buildServiceDetailsContent('termite_trenching', {
      estimate_data: { result: { oneTime: { items: [{ service: 'termite_trenching', label: 'Termite Trenching', price: 1650, warrantyTier: 'one_year', warrantyAdder: 0 }] } } },
    });
    const trenchText = collectStrings(trenchingWithWarranty).join('\n');
    expect(trenchText).toContain('Includes the termite retreatment warranty tier');
    expect(trenchText).not.toContain('without a separate written retreatment agreement carries no ongoing warranty');
  });

  test('commercial one-time proposal omits recurring IPM promises, rodent ignores unrelated kitchen sanitation, and recurring bait keeps scheduled CTA', async () => {
    const oneTimeCommercial = {
      estimate_data: {
        proposal: { enabled: true, buildings: [{ lineItems: [{ description: 'Pre-Slab Soil Treatment', quantity: 1, unitPrice: 1800, frequency: 'one_time' }] }] },
      },
    };
    const scopeOneTimeCom = await estimateServiceDetailsScope(oneTimeCommercial);
    const comContent = await buildServiceDetailsContent('commercial_proposal', oneTimeCommercial, { pestRecurringOnly: scopeOneTimeCom.pestRecurringOnly });
    expect(collectStrings(comContent.process).join('\n')).not.toContain('Ongoing scheduled IPM');
    expect(comContent.ctaButtonLabel).toBe('Review & approve your commercial proposal');
    expect(comContent.showProducts).toBe(false);
    expect(comContent.products).toEqual([]);

    const legacyTrap = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'rodent_trapping', label: 'Legacy Trapping', price: 450, unlimitedCallbacks: true }] } } },
    });
    expect(legacyTrap.included.join('\n')).toContain('until activity stops');

    const stringUnlimitedTrap = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'rodent_trapping', label: 'Legacy String Trap', price: 450, includedFollowUps: 'unlimited' }] } } },
    });
    expect(stringUnlimitedTrap.included.join('\n')).toContain('until activity stops');

    const zeroTrap = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'rodent_trapping', label: 'Setup Only Trap', price: 350, includedFollowUps: 0 }] } } },
    });
    expect(zeroTrap.included.join('\n')).toContain('Setup visit only');

    const cappedTrap = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { oneTime: { items: [{ service: 'rodent_trapping', label: 'Rodent Trapping', price: 450, includedFollowUps: 2 }] } } },
    });
    expect(cappedTrap.included.join('\n')).toContain('2 trap-check visits');

    const mixedProposal = {
      estimate_data: {
        proposal: {
          enabled: true,
          correctiveWork: [
            { label: 'Kitchen sanitation', amount: 400 },
            { service: 'rodent_trapping', label: 'Attic rodent trapping', amount: 550 },
          ],
        },
      },
    };
    const mixedRodent = await buildServiceDetailsContent('rodent', mixedProposal);
    expect(mixedRodent.included.join('\n')).not.toContain('antimicrobial');

    const recurringBait = await buildServiceDetailsContent('rodent', {
      estimate_data: { result: { recurring: { services: [{ service: 'rodent_bait', mo: 49 }] } } },
    });
    expect(recurringBait.ctaMicro).not.toMatch(/No ongoing contract/i);

    const zeroRecurring = await estimateServiceDetailsScope({
      estimate_data: { result: { recurring: { services: [{ service: 'rodent_trapping', mo: 0, quoteRequired: true }] } } },
    });
    expect(zeroRecurring.keys.has('rodent')).toBe(false);
  });
});
