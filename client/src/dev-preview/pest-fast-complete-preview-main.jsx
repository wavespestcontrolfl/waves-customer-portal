/**
 * DEV HARNESS — the pest-only Complete service sheet: the REAL FastCompleteSheet over synthetic data and a fake
 * `request` (no network, no API, no database). Served by `npx vite` at
 * /preview-pest-fast-complete.html. Open it at phone width (390px) to match the tech's screen.
 * NOT part of the app build (no rollup input) — never a public route. Nothing is saved: the packet POST answers a
 * canned "done".
 */
import '../index.css';
import '../styles/brand-tokens.css';
import '../styles/admin-waves.css';
import '../styles/admin-dark.css';
import { withVisitCapture } from './visit-capture-preview';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { AdminPortalShellContext } from '../components/tech/fieldPortal';
import FastCompleteSheet from '../components/tech/FastCompleteSheet';
import { servePictures } from './sample-product-pictures';
import { ROACH_CATALOG, ROACH_VISITS } from './roach-visits';

document.documentElement.classList.add('admin-app');
document.body.style.margin = '0';
document.body.style.background = '#fafafa';
const previewRole = new URLSearchParams(window.location.search).get('role') === 'admin' ? 'admin' : 'technician';
localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'preview-op', role: previewRole }));

// &nests=3: mud dauber nests added to the visit. The count is saved over the network, so its one route is answered here.
const nestCount = Number(new URLSearchParams(window.location.search).get('nests'));
const NEST_ADDON = nestCount ? { treatmentAddons: [{ id: 'nest-addon', serviceKey: 'mud_dauber_removal', serviceName: `Mud Dauber Nest Removal (${nestCount} nests)`, nests: { visitId: 'svc-pest-preview', count: nestCount, unitPrice: 10, max: 20 } }] } : {};
const realFetch = window.fetch.bind(window);
window.fetch = (input, options) => (String(input).endsWith('/nests')
  ? Promise.resolve(new Response(JSON.stringify({ nests: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  : realFetch(input, options));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PEST_ID = 'svc-pest-preview';
const LAWN_ID = 'svc-lawn-preview';
const IDS = { celsius: 'bbbbbbbb-0000-4000-8000-000000000001', headway: 'bbbbbbbb-0000-4000-8000-000000000002', taurus: 'taurus' };
const CATALOG = [
  { id: 'fert-g', name: 'LESCO 24-0-11 Granular Fertilizer', category: 'fertilizer', formulation: 'granular', default_unit: 'lb', inventory_unit: 'lb' },
  { id: 'fert-l', name: 'Green Flo Liquid Fertilizer', category: 'fertilizer', formulation: 'liquid', default_unit: 'fl_oz', inventory_unit: 'fl_oz' },
  { id: 'advion', name: 'Advion Ant Gel', category: 'Bait', formulation: 'gel bait', default_unit: 'g', inventory_unit: 'g' },
  { id: IDS.celsius, name: 'Celsius WG', category: 'herbicide', formulation: 'WG', inventory_on_hand: '120.0000', inventory_unit: 'oz' },
  { id: IDS.headway, name: 'Headway G', category: 'fungicide', formulation: 'granular', inventory_on_hand: '300.0000', inventory_unit: 'lb' },
  { id: IDS.taurus, name: 'Taurus SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'crosscheck', name: 'LESCO Crosscheck Plus', category: 'Insecticide', default_rate: '0.33-1', default_unit: 'fl_oz/gal', inventory_on_hand: '0.0000', inventory_unit: 'fl_oz' },
  { id: 'antapex', name: 'Atticus Antapex WSG', category: 'Insecticide', formulation: 'WSG', default_rate: '10-30', default_unit: 'g/gal', inventory_unit: 'g' },
  { id: 'surfactant', name: 'LESCO 90/10 Nonionic Surfactant', category: 'Adjuvant', inventory_on_hand: '64.0000', inventory_unit: 'fl_oz' },
  { id: 'gentrol', name: 'Gentrol IGR', category: 'IGR', default_rate: '1', default_unit: 'fl_oz/gal', inventory_unit: 'fl_oz' },
];
const ADDRESS = { line1: '100 Sample Street', line2: null, city: 'Bradenton', state: 'FL', zip: '34205' };
const LAWN_VISIT = {
  id: LAWN_ID, customerId: 'cust-preview', customerName: 'Jordan Sample', serviceType: 'Every 6 Weeks Lawn Care Service', status: 'confirmed',
  scheduledDate: '2026-10-05T13:00:00.000Z', propertyId: 'prop-preview', catalogServiceId: null, address: ADDRESS, hasPhone: true,
  category: 'lawn_care', serviceKey: 'lawn_care_recurring', isCallback: false, technicianId: null,
};
// ?date=2026-12-18 dates the pest visit (with &role=admin, a past day offers the backdated closeout).
const PREVIEW_DATE = new URLSearchParams(window.location.search).get('date') || '2026-10-05';
// ?visit=reservice opens the free re-service instead.
// ?visit=german | palmetto | followup | vehicle opens a cockroach visit; fireant | wasp | wasp2 those (&topchoice=used: applied this year).
const ROACH_VISIT = ROACH_VISITS[new URLSearchParams(window.location.search).get('visit')] || null;
// ?visit=bora opens a Bora-Care wood treatment; &attic=lookup its attic size from the property record, &attic=none with none on file.
const BORA = new URLSearchParams(window.location.search).get('visit') === 'bora';
const BORA_HINTS = {
  none: { mixGalPerAtticSqFt: 0.00875, atticFloorSqFt: null, atticSource: null, dilutionLabel: '1:1 mix' },
  lookup: { mixGalPerAtticSqFt: 0.00875, atticFloorSqFt: 1800, atticSource: 'property_lookup', dilutionLabel: '1:1 mix' },
}[new URLSearchParams(window.location.search).get('attic')] || { mixGalPerAtticSqFt: 13.6 / 1554, atticFloorSqFt: 1554, atticSource: 'accepted_estimate', estimatedFinishedGal: 13.6, estimatedConcentrateGal: 6.8, dilutionLabel: '1:1 mix', linkedEstimateStatus: 'accepted' };
const RESERVICE = new URLSearchParams(window.location.search).get('visit') === 'reservice';
const PEST_VISIT = {
  id: PEST_ID, customerName: 'Jordan Sample', customerId: 'cust-preview', propertyId: 'prop-preview', catalogServiceId: 'cat-1',
  serviceType: 'Quarterly Pest Control', scheduledDate: PREVIEW_DATE, address: ADDRESS, serviceKey: 'pest_general_quarterly', status: 'confirmed',
  ...(RESERVICE && { serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', isCallback: true }),
  ...(ROACH_VISIT && { serviceType: ROACH_VISIT.serviceType, serviceKey: ROACH_VISIT.serviceKey }),
  ...(BORA && { serviceType: 'Bora-Care Wood Treatment Service', serviceKey: 'bora_care' }),
};
const ASSESSMENT = { id: 'assessment-preview', confirmed_by_tech: false, observations: 'Thin turf along the sunny edge.' };
const REVIEW = { status: 'complete', findings: [], addedDetails: [], photoQuality: [] };
const REPORT = 'WHAT WE FOUND\nGhost ants were trailing along the counter, light activity.\n\nWHAT WE DID AND WHY\nWe baited the counter edge and treated around the outside.\n\nWHAT TO EXPECT\nA few more ants near the bait for a few days.\n\nWHAT\'S NEXT\nKeeping the counters wiped helps the bait work.';

const PLANNED = [
  { productId: IDS.celsius, name: 'Celsius WG', applicationMethod: 'broadcast_spray', amount: 3.4, amountUnit: 'oz', treatedSqft: 5750, areaUnit: 'sqft', ratePer1000: 0.59, rateUnit: 'oz' },
];
const lawnContext = () => ({
  enabled: true, eligible: true, reason: null, visitType: 'recurring', findingsType: null, service: LAWN_VISIT, visitDate: '2026-10-05', turfHeightCapture: false,
  plannedProducts: { source: 'plan', items: PLANNED }, plannedProductsUnavailable: null,
  methods: [
    { value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false },
    { value: 'broadcast_spray', label: 'Broadcast spray', common: true, requiresSqft: true },
  ],
  assessment: { exists: false, id: null, confirmed: false }, photoStatus: null, previousFrontPhoto: null, readFailures: [],
});

const EXACT_PREVIEW_ROUTES = {
  '/admin/dispatch/products/catalog': { products: CATALOG },
  '/admin/dispatch/svc-preview/followup-visit-line': { visitId: 'visit-preview', line: 'Your re-service is set for Mon, Dec 28, arriving between 8:00 AM and 10:00 AM.', date: '2026-12-28', noun: 're-service' },
  '/admin/reviews/send-time-preview': {
    schedulerEnabled: true,
    reviewSequencesEnabled: true,
    afterReport: true,
    afterReportMinutes: 10,
    smsSendWindowEnabled: true,
    cadenceTickMinutesOfHour: [4, 9, 14, 19, 24, 29, 34, 39, 44, 49, 54, 59],
    visitFollowupComposerEnabled: true,
    reviewComposerEnabled: true,
    aiRewriteEnabled: true,
    composerServiceName: 'Quarterly Pest Control Service',
    composerFirstName: 'Ronni',
    composerTechName: 'Adam',
    composerClosing: 'Share how it went:',
    composerServiceDate: '2026-12-18',
    composerServiceId: 'svc-preview',
    composerCustomer: { id: 'cust-preview', firstName: 'Ronni', lastName: 'Sample' },
    pendingFollowups: [],
  },
  '/admin/reviews/compose-ai-options': {
    enabled: true,
    skipReason: null,
    dailyRemaining: 49,
    options: [
      'Glad we handled those mud daubers around your home.',
      'Appreciate you having us out for those mud daubers.',
      'Good getting those mud dauber spots taken care of.',
      'Thanks for trusting us with those mud daubers.',
      'Happy we got those mud daubers taken care of.',
    ],
  },
};

// A stand-in for the server's note reader: a listed name in the note, with the grams or ounces said just before it.
const HEARD = [['taurus', /taurus/i], ['crosscheck', /cross-?\s?check/i], ['surfactant', /surfactant/i], ['advion', /advion/i]];
function readNote(note) {
  const products = HEARD.filter(([, name]) => name.test(note) && !new RegExp(`\\b(?:no|not) (?:the )?${name.source}`, 'i').test(note)).map(([productId, name]) => {
    const amount = note.slice(0, note.search(name)).match(/(\d+(?:\.\d+)?)\s*(grams?|fl oz|ounces)\s+(?:of\s+)?(?:the\s+)?$/i);
    return { productId, heard: note.match(name)[0], amount: amount ? Number(amount[1]) : null, unit: amount ? (/gram/i.test(amount[2]) ? 'g' : 'fl_oz') : null, method: productId === 'advion' ? 'bait_placement' : '', sameAsLast: false };
  });
  return { enabled: true, available: true, status: 'read', products, unclear: /pink stuff/i.test(note) ? [{ heard: 'the pink stuff', reason: 'unknown_product' }] : [] };
}
// ?feet=215 gives the home its linear feet; without it the sheet says they are missing. ?taurus=limit: at its yearly limit.
const previewQuery = new URLSearchParams(window.location.search);
const previewFeet = Number(previewQuery.get('feet')) || null;
const TAURUS_YEARLY = previewQuery.get('taurus') === 'limit' ? { count: 4, high: 4, low: 0, eligible: false, year: 2026 } : { count: 1, high: 1, low: 0, eligible: true, year: 2026 };

const PREVIEW_ENDINGS = {
  '/photos': () => ({ photos: [] }),
  '/treatment-zone': () => ({ enabled: true, treatmentZone: null }),
  '/voice-fill/products': async (options) => { await wait(400); return readNote(JSON.parse(options.body).note); },
};

// The sheets' fake admin API.
let clip = null;
async function socialClip({ method, body }) {
  if (method === 'POST') { await wait(1200); clip = { id: 'clip-preview', url: URL.createObjectURL(body), removable: true }; }
  if (method === 'DELETE') clip = null;
  return { clip };
}
if (ROACH_VISIT) {
  Object.assign(EXACT_PREVIEW_ROUTES, {
    [`/admin/dispatch/${PEST_ID}/default-products`]: ROACH_VISIT.defaults,
    [`/admin/dispatch/${PEST_ID}/pest-recap/context`]: { ok: true, eligible: false, reportFlow: true, typedType: ROACH_VISIT.typedType, lane: ROACH_VISIT.laneKey, taurusYearly: TAURUS_YEARLY, topchoiceYearly: previewQuery.get('topchoice') === 'used' ? { count: 1, eligible: false, lastAppliedDate: '2026-06-15' } : { count: 0, eligible: true, lastAppliedDate: null }, propertySizedAutofill: true, dosageHints: { linearFtPerimeter: previewFeet, homeSqft: 2000, lawnSqft: 5750 }, service: PEST_VISIT, products: ROACH_CATALOG, materials: /roach/.test(ROACH_VISIT.typedType) ? [{ label: 'Glue boards', productIds: ['glueboards'], step: 1 }] : [], contact: {} },
  });
}
if (BORA) {
  Object.assign(EXACT_PREVIEW_ROUTES, {
    [`/admin/dispatch/${PEST_ID}/default-products`]: { matchedVisit: { reason: 'bora_care', completionDefaultProducts: ['Bora-Care'] }, products: [{ name: 'Bora-Care' }], pickerProducts: [{ name: 'Bora-Care', productId: 'bora' }] },
    [`/admin/dispatch/${PEST_ID}/pest-recap/context`]: { ok: true, eligible: false, reportFlow: true, boraCare: true, dosageHints: { boraCare: BORA_HINTS }, service: PEST_VISIT, products: [{ id: 'bora', name: 'Bora-Care', epa_reg: '64405-1', category: 'termiticide', default_rate: '1', default_unit: 'gal/gal' }], contact: {} },
  });
}
async function request(path, options = {}) {
  const bare = path.split('?')[0];
  if (EXACT_PREVIEW_ROUTES[bare]) return EXACT_PREVIEW_ROUTES[bare];
  if (bare.endsWith('/lawn-fast/context')) return lawnContext();
  if (bare.endsWith('/pest-recap/context')) return { ok: true, eligible: true, reportFlow: true, taurusYearly: TAURUS_YEARLY, propertySizedAutofill: true, dosageHints: { linearFtPerimeter: previewFeet }, service: PEST_VISIT, products: CATALOG, materials: [{ label: 'Glue boards', productIds: ['glueboards'], step: 1 }], contact: { phone: '+19415550100', email: 'jordan.sample@example.com' }, ...NEST_ADDON, oneTap: true, stockAdvisory: true, wrapUp: true, followupBooking: true };
  if (bare.endsWith('/tech-rating-allowed')) return { allowed: true, firstVisit: false, scaleLabels: null };
  if (bare.endsWith('/tech-tips')) return { available: true, groups: [{ tips: [{ id: 'light_warm_bulbs', label: 'Warm porch bulbs', copy: 'A warm 2700K bulb draws far fewer insects to the door.' }, { id: 'mulch_back', label: 'Pull mulch back', copy: 'Keep mulch a few inches off the slab.' }] }], more: [] };
  if (bare.includes('/blog-posts')) return { available: true, posts: [{ id: 'b1', title: 'Why ghost ants come inside after rain', url: 'https://www.wavespestcontrol.com/blog/ghost-ants-after-rain/' }] };
  const byEnding = Object.keys(PREVIEW_ENDINGS).find((ending) => bare.endsWith(ending));
  if (byEnding) return PREVIEW_ENDINGS[byEnding](options);
  if (bare === '/admin/schedule/generate-report') { await wait(600); return { report: REPORT }; }
  if (bare.endsWith('/voice-facts')) return { available: true, status: 'read', areas: ['Inside', 'Outside'], pests: ['ghost ants'] };
  if (bare.includes('/lawn-assessment/service/')) return { shotListEnabled: true, assessment: null };
  if (bare.endsWith('/lawn-assessment/assess')) { await wait(700); return { success: true, assessment: ASSESSMENT, visitAssessment: REVIEW, observations: ASSESSMENT.observations }; }
  if (bare.endsWith('/lawn-assessment/confirm')) return { success: true, confirmed: true, assessment: { ...ASSESSMENT, confirmed_by_tech: true }, visitAssessment: REVIEW };
  if (bare.endsWith('/property-areas')) return { enabled: true, propertyId: 'prop-preview', customerId: 'cust-preview', addressKey: 'preview', version: 'c'.repeat(64), areas: { beds: null, mosquito: null, lawn: { sqft: 5750, source: 'recorded', reviewedAt: null } } };
  if (/^\/admin\/customers\//.test(bare)) return { customer: { email: 'jordan.sample@example.com' } };
  return {};
}

const previewRequest = withVisitCapture((path, options = {}) => (path.includes('/social-videos/') ? socialClip(options) : request(path, options)), { note: 'Ant trail at the back slider.' });
// The container's own reads go through adminFetch (window.fetch); answer them locally.
const MEMBERS = [
  { id: LAWN_ID, serviceType: 'Every 6 Weeks Lawn Care Service', status: 'confirmed', requiresForm: true },
  { id: PEST_ID, serviceType: 'Quarterly Pest Control', status: 'confirmed', requiresForm: true },
];
window.fetch = async (url, options = {}) => {
  const target = String(url);
  let body = {};
  if (options.method === 'POST') body = { packetId: 'packet-preview', state: 'done', payment: { state: 'payment_needed' } };
  else if (/\/admin\/schedule\?/.test(target)) body = { services: MEMBERS.map((m) => ({ ...m, visitId: 'visit-preview' })) };
  else if (/\/admin\/visit-closeouts\//.test(target)) body = { visitId: 'visit-preview', serviceDate: '2026-10-05', members: MEMBERS, packet: null };
  await wait(150);
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
servePictures([...CATALOG, ...ROACH_CATALOG]);

function Preview() {
  const [closed, setClosed] = React.useState(null);
  if (closed) {
    return (
      <main style={{ maxWidth: 480, margin: '0 auto', padding: '48px 16px', fontSize: 16 }}>
        <p>{closed}</p>
        <p><a href={window.location.href}>Open the sheet again</a></p>
      </main>
    );
  }
  return (
    <FastCompleteSheet
      service={{ id: PEST_ID, customerName: 'Jordan Sample', serviceType: ROACH_VISIT ? ROACH_VISIT.serviceType : RESERVICE ? 'Pest Control Re-Service' : 'Quarterly Pest Control Service', address: '100 Sample Street, Bradenton', timeLabel: '9:00 AM', reportFlow: true, traceEligible: true, routedCustomerId: 'cust-preview', routedScheduledDate: PREVIEW_DATE, routedPropertyId: 'prop-preview', routedAddress: '100 Sample Street, Bradenton', routedServiceType: null, routedServiceKey: PEST_VISIT.serviceKey, noteBoxPhotosEnabled: true, ...(ROACH_VISIT && (ROACH_VISIT.laneKey ? { laneFlow: true, laneKey: ROACH_VISIT.laneKey, traceEligible: false } : { typedFlow: true, typedType: ROACH_VISIT.typedType, typedSchema: ROACH_VISIT.schema, traceEligible: false })), ...(BORA && { serviceType: PEST_VISIT.serviceType, boraCareFlow: true, traceEligible: false }) }}
      request={previewRequest}
      operatorId="preview-op"
      voiceFillEnabled
      onClose={() => setClosed('Closed.')}
      onCompleted={() => setClosed('Completed (preview: nothing saved).')}
      onFullForm={() => setClosed('The long visit closeout would open here.')}
      onViewDetails={() => setClosed('Visit details would open here.')}
    />
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<AdminPortalShellContext.Provider value="admin-shell-v2"><div className="admin-shell-v2"><Preview /></div></AdminPortalShellContext.Provider>);
