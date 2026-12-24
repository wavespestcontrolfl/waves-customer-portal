/**
 * Every place that starts a home termite bait quote sells the yearly plan (owner 2026-12-23), and a quote saved
 * without a plan stays the quarterly program it was sold as.
 */
const fs = require('fs');
const path = require('path');

const { generateEstimate } = require('../services/pricing-engine');
const {
  NEW_TERMITE_BAIT_OFFER: OFFER, withNewTermiteBaitOffer, savedTermitePlanFields,
} = require('../services/pricing-engine/new-termite-bait-offer');

const OLD_REQUEST = { system: 'trelona', monitoringTier: 'basic' };
const home = (homeSqFt, services, extra = {}) => generateEstimate({ homeSqFt, lotSqFt: 8000, propertyType: 'Single Family', ...extra, services });
const bait = (estimate) => estimate.lineItems.find((l) => /termite_bait$/.test(l.service));
const yearly = (estimate, service) => estimate.lineItems.find((l) => l.service === service).annualAfterDiscount;

describe('what the plan costs', () => {
  test.each([[1500, 330, 299], [2000, 360, 299], [2500, 420, 299], [3200, 450, 299], [4000, 510, 349]])('%i sq ft: $%i setup, then $%i a year on one visit', (sqFt, setup, fee) => {
    expect(bait(home(sqFt, { termite: { ...OFFER } }))).toMatchObject({
      plan: 'annual_monitoring', perApp: fee, visitsPerYear: 1, annual: fee, installation: { price: setup, kind: 'setup' },
    });
  });

  test('no plan on the request is still the quarterly program at its old price', () => {
    expect(bait(home(2000, { termite: OLD_REQUEST }))).toMatchObject({ plan: 'quarterly', perApp: 72, visitsPerYear: 4, annual: 288, installation: { price: 522 } });
  });

  test('pest, lawn and the bundle tier are the same beside either plan', () => {
    const others = { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine', tier: 'enhanced' } };
    const [before, after] = [OLD_REQUEST, OFFER].map((termite) => home(2000, { ...others, termite: { ...termite } }));
    const facts = (e) => [yearly(e, 'pest_control'), yearly(e, 'lawn_care'), e.waveGuard.tier];
    expect(facts(after)).toEqual(facts(before));
  });

  test('a commercial property never gets the home plan, even when the request names it', () => {
    const commercial = home(2000, { termite: { ...OFFER } }, { propertyType: 'commercial', isCommercial: true, footprintSqFt: 2000, buildingSizeMeasured: true });
    expect(bait(commercial)).toMatchObject({ service: 'commercial_termite_bait', visitsPerYear: 4 });
  });

  test('a home whose type is unknown is priced as a home', () => {
    expect(bait(home(2000, { termite: { ...OFFER } }, { propertyType: 'unknown' }))).toMatchObject({ service: 'termite_bait', perApp: 299 });
  });
});

describe('a request written by a phone model or the assistant', () => {
  test('gets the plan and loses a rental or a bond; other services are untouched', () => {
    const pest = { frequency: 'quarterly' };
    expect(withNewTermiteBaitOffer({ pest, termite: { ownership: 'rent', bondTerm: '5yr', plan: 'quarterly', measurements: { perimeterLF: 180 } } }))
      .toEqual({ pest, termite: { ...OFFER, measurements: { perimeterLF: 180 } } });
    expect(withNewTermiteBaitOffer({ pest })).toEqual({ pest });
    expect(withNewTermiteBaitOffer(undefined)).toBeUndefined();
  });

  test('a plan the office named by name is kept only where the caller says so', () => {
    const named = { termiteBait: { plan: 'quarterly' } };
    expect(withNewTermiteBaitOffer(named, { keepPlan: true })).toEqual(named);
    expect(withNewTermiteBaitOffer(named).termiteBait).toEqual(OFFER);
    // The engine prices a plan name it does not sell as quarterly, so such a name is not a choice.
    for (const plan of ['annual', 'yearly', 'annual_protection']) {
      expect(withNewTermiteBaitOffer({ termite: { plan } }, { keepPlan: true }).termite).toEqual(OFFER);
    }
  });

  test('a phone draft for a home gets it, whatever the model wrote; a business does not', () => {
    const { buildEngineInput } = require('../services/estimator-engine/draft-builder');
    const termite = { plan: 'quarterly', ownership: 'rent' };
    const facts = { home: { value: 2000, source: 'county' }, lot: { value: 8000, source: 'county' } };
    expect(buildEngineInput({ intent: { services: { termite } }, propertyFacts: facts, context: {} }).services.termite).toEqual(OFFER);
    expect(buildEngineInput({ intent: { is_commercial: true, services: { termite } }, propertyFacts: facts, context: {} }).services.termite).toEqual(termite);
  });
});

describe('the other places that start a quote', () => {
  const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
  const PROFILE = { homeSqFt: 2000, lotSqFt: 8000, stories: 1, propertyType: 'single_family' };
  const office = (options) => translateV2CallToV1Input(PROFILE, ['TERMITE_BAIT'], options).services.termite;

  test('a web lead that names termite bait', () => {
    const { mapServiceInterestToEstimateServices, compactLineItem } = require('../services/lead-estimate-automation');
    expect(mapServiceInterestToEstimateServices('Termite Bait Stations').services.termite).toEqual(OFFER);
    const line = bait(home(2000, { termite: { ...OFFER } }));
    expect(compactLineItem(line)).toMatchObject({ plan: 'annual_monitoring', stationsOwnedBy: 'waves', annualFee: 299, setup: { price: 360 } });
  });

  test('a web lead draft counts the station setup as upfront money', async () => {
    const { buildAutomatedLeadDraftEstimate, evaluateLeadEstimateAutomationReadiness } = require('../services/lead-estimate-automation');
    const serviceInterest = 'Termite Bait Stations';
    const address = '100 Example Lane, Sarasota, FL 34232';
    const intake = { serviceInterest, fullAddress: address, normalizedAddress: { line1: '100 Example Lane', city: 'Sarasota', state: 'FL', zip: '34232' }, email: 'jordan@example.com' };
    const customer = { service_interest: serviceInterest, address, email: 'jordan@example.com' };
    const body = { propertyType: 'Single Family', stories: 1 };
    const readiness = evaluateLeadEstimateAutomationReadiness({ intake, customer, body, phone: '+19415550101', serviceInterest });
    const draft = await buildAutomatedLeadDraftEstimate({ intake, customer, body, readiness, measurements: { homeSqFt: 2000, lotSqFt: 8000, stories: 1, source: 'county_assessed' } });
    expect(draft).toMatchObject({ annual: 299, oneTimeTotal: 360 });
  });

  test('a customer adding it to a saved quote, and the customer app', () => {
    const { addRequestedServiceToInputs } = require('../services/estimate-add-service-request');
    expect(addRequestedServiceToInputs({ homeSqFt: 2000 }, {}, 'termite_bait').updatedInputs.services.termite_bait).toEqual(OFFER);
    const { optionServices, currentServiceObjectsFor, variantsForService } = require('../services/customer-pricing-ai');
    expect(optionServices({ serviceKey: 'termite' }, {})).toEqual({ termite: OFFER });
    expect(variantsForService('termite', '', true)[0].cadence).toBe('One full station inspection a year, billed yearly');
    // Someone who already has stations is modeled on the program they are on, not on the new offer.
    expect(currentServiceObjectsFor(['termite'], {}).termite).toEqual(OLD_REQUEST);
  });

  test('the office form: the plan it names is the one priced, and a saved form with no plan is still quarterly', () => {
    expect(office({ termitePlan: 'annual_monitoring', termiteOwnership: 'rent', termiteBondTerm: '5yr' })).toEqual({ ...OFFER, measurements: expect.any(Object) });
    for (const saved of [{}, { termitePlan: 'quarterly' }]) {
      expect(office(saved)).toEqual({ ...OLD_REQUEST, measurements: expect.any(Object) });
    }
  });
});

describe('an old saved quote keeps the plan it was sold on', () => {
  const { draftRequestedServicesFromEstimate } = require('../services/estimate-draft-requested-services');
  const { pricedTermiteProgram } = require('../services/estimate-termite-program-rows');
  const oldLine = { service: 'termite_bait', name: 'Termite Bait', annual: 288, monthly: 24, perApp: 72, visitsPerYear: 4, installation: { price: 653 } };
  const newLine = { ...oldLine, annual: 299, perApp: 299, visitsPerYear: 1, ...savedTermitePlanFields(bait(home(2000, { termite: { ...OFFER } }))) };
  const planOf = (estData, serviceInterest) => draftRequestedServicesFromEstimate({ service_interest: serviceInterest }, estData)?.termitePlan;
  const asked = { termite: { enabled: true } };

  test.each([
    ['a website draft', { services: asked, engineInput: { services: { termite: OLD_REQUEST } }, engineResult: { lineItems: [oldLine] } }],
    ['a website draft from before the priced request was saved', { services: asked, engineResult: { lineItems: [oldLine] } }],
    ['a phone draft', { engineInputs: { services: { termite: OLD_REQUEST } }, engineResult: { lineItems: [oldLine] } }],
  ])('%s opens in the office form as quarterly', (_name, estData) => {
    expect(planOf(estData)).toBe('quarterly');
    expect(pricedTermiteProgram(estData)).toBe('');
  });

  test('a new website draft opens as the yearly plan, though the visitor\'s own copy of the request names none', () => {
    const estData = { services: asked, engineInput: { services: { termite: { ...OFFER } } }, engineResult: { lineItems: [newLine] } };
    expect(planOf(estData)).toBe('annual_monitoring');
    expect(pricedTermiteProgram(estData)).toBe('annual_monitoring');
  });

  test('a lead that was never priced opens on the plan we sell today, and a quote with no termite names none', () => {
    expect(planOf({}, 'Termite Bait Stations')).toBe('annual_monitoring');
    const onRequest = { service: 'termite_bait', name: 'Termite Bait', quoteRequired: true, reason: 'quote_on_request' };
    expect(planOf({ services: asked, engineResult: { lineItems: [onRequest] } })).toBe('annual_monitoring');
    expect(planOf({ services: { pest: { frequency: 'quarterly' } } })).toBeUndefined();
    expect(planOf({ engineResult: { lineItems: [{ service: 'commercial_termite_bait', annual: 900 }] } })).toBeUndefined();
  });

  test('a saved quarterly line gains no new fields', () => {
    expect(savedTermitePlanFields(bait(home(2000, { termite: OLD_REQUEST })))).toEqual({});
  });
});

describe('the quick check rides a pest visit, so it is promised only beside a recurring pest plan', () => {
  const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
  const { buildServiceDetailsContent } = require('../services/estimate-service-details');
  const quoted = (extra) => mapV1ToLegacyShape(home(2000, { termite: { ...OFFER }, ...extra }));
  const guide = async (result) => JSON.stringify(await buildServiceDetailsContent('termite_bait', { estimate_data: JSON.stringify({ result }) }));

  test.each([
    ['termite alone', {}, false],
    ['beside a one-time pest visit', { oneTimePest: {} }, false],
    ['beside a recurring pest plan', { pest: { frequency: 'quarterly' } }, true],
  ])('%s', async (_name, extra, promised) => {
    const result = quoted(extra);
    expect(result.recurring.services.find((s) => s.service === 'termite_bait').detail.includes('quick check')).toBe(promised);
    const text = await guide(result);
    expect(text).toContain('1 standalone annual inspection per year');
    expect(text.includes('quick visual checks')).toBe(promised);
  });

  test('a pest line left behind by a revision promises nothing', async () => {
    const estimate = { estimate_data: JSON.stringify({ result: quoted({}), engineResult: { lineItems: [{ service: 'pest_control', annual: 540 }] } }) };
    expect(JSON.stringify(await buildServiceDetailsContent('termite_bait', estimate))).not.toContain('quick visual checks');
  });
});

// The plan was missed in six places because each wrote its own request. A new file that writes one lands here and fails:
// use the shared offer, then add the file.
test('every file that builds a home termite bait request uses the shared offer', () => {
  const root = path.join(__dirname, '..');
  const BUILDS = /services\.(?:termite|termiteBait|termite_bait)\s*=[^=]|\b(?:termite|termiteBait|termite_bait)\s*:\s*\{\s*(?:\.\.\.|system\b|ownership\b|plan\b|monitoringTier\b)|withNewTermiteBaitOffer\(/;
  const files = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    if (entry.isDirectory()) { if (!['node_modules', 'tests', 'migrations'].includes(entry.name)) walk(path.join(dir, entry.name)); return; }
    if (entry.name.endsWith('.js') && BUILDS.test(fs.readFileSync(path.join(dir, entry.name), 'utf8'))) files.push(path.relative(root, path.join(dir, entry.name)));
  });
  walk(root);
  expect(files.sort()).toEqual([
    'routes/property-lookup-v2.js',
    'routes/public-quote.js',
    'services/customer-pricing-ai.js',
    'services/estimate-add-service-request.js',
    'services/estimator-engine/draft-builder.js',
    'services/intelligence-bar/estimate-tools.js',
    'services/lead-estimate-automation.js',
    'services/pricing-engine/new-termite-bait-offer.js',
    'services/public-services-menu.js',
    'services/tech-estimate-price.js',
    'services/voice-agent/relay-context.js',
  ]);
  for (const file of files) expect({ file, shared: fs.readFileSync(path.join(root, file), 'utf8').includes('NEW_TERMITE_BAIT_OFFER') || fs.readFileSync(path.join(root, file), 'utf8').includes('withNewTermiteBaitOffer') }).toEqual({ file, shared: true });
});
