/**
 * DEV HARNESS — the lawn Fast Complete sheet (the one-screen fast lane), the
 * REAL component full-screen over synthetic data and a fake `request` (no
 * network, no API, no database). Served by `npx vite` at
 * /preview-lawn-fast-lane.html?state=<start|first-visit|photos|confirmed|empty-products|...>.
 * NOT part of the app build (no rollup input) — never a public route.
 *
 *   start           nothing entered: the note and the 3 photo slots beside last visit's photos
 *   first-visit     the same with no earlier photos: no "stand where you stood" line
 *   photos          three photos in their slots, ready to confirm
 *   confirmed       photos confirmed, a note typed, a tip and a blog post
 *                   picked, products on: Complete is on
 *   empty-products  a visit whose plan lists no products
 *   sod             new sod, day 5, whole lawn: the banner, the fertilizer and weed killer lines held
 *   sod-rooted      new sod, day 31: the "Sod mowed twice and does not lift" tick (the fake server saves it)
 *   gallons         photos confirmed, an October plan and the month's weed mix: tap the gallons
 *   spots           December: known trouble areas on every side, and what can be added before any photo
 *   scouting        May: chinch bugs recorded in the scouting box add Arena; &arena=used, Tetrino
 *   reservice       a lawn re-service: the same weed mix, and the last visit's products waiting for a tap
 *   one-time        a one-time lawn on a satellite-estimated size: photos optional, no condition, sprinklers or mowing day
 *
 * The sheet wears the full form's mobile Complete service page (header with a
 * back arrow and a Details pill, the customer block, white cards, pill buttons).
 * The page loads the same global stylesheets the admin app entry loads
 * (index.css, brand-tokens.css; the sheet imports tech-workflow.css itself) and
 * marks <html> as the admin app does, so type and colors match Dispatch.
 *
 * Preview-only behavior: "Add" on a photo shot adds a placeholder picture
 * instead of opening the file picker.
 */
import '../index.css';
import '../styles/brand-tokens.css';
import '../styles/admin-waves.css';
import '../styles/admin-dark.css';
import { withVisitCapture } from './visit-capture-preview';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { AdminPortalShellContext } from '../components/tech/fieldPortal';
import FastCompleteLawnSheet from '../components/tech/FastCompleteLawnSheet';
import FastCompleteLawnReserviceSheet from '../components/tech/FastCompleteLawnReserviceSheet';
import { servePictures } from './sample-product-pictures';

document.documentElement.classList.add('admin-app');
document.body.style.margin = '0';
document.body.style.background = '#fafafa';

const STATES = ['start', 'first-visit', 'photos', 'confirmed', 'empty-products', 'sod', 'sod-rooted', 'one-time', 'gallons', 'spots', 'scouting', 'reservice'];
const requested = new URLSearchParams(window.location.search).get('state');
const STATE = STATES.includes(requested) ? requested : 'start';
const ONE_TIME = STATE === 'one-time';
const CONFIRMED = STATE === 'confirmed' || STATE === 'gallons';
const SPOTS = STATE === 'spots';
const SCOUTING = STATE === 'scouting';
const PLACES = SPOTS || new URLSearchParams(window.location.search).has('places');

// ── synthetic data ──────────────────────────────────────────────────────────
const IDS = {
  celsius: 'bbbbbbbb-0000-4000-8000-000000000001',
  headway: 'bbbbbbbb-0000-4000-8000-000000000002',
  primo: 'bbbbbbbb-0000-4000-8000-000000000003',
  prodiamine: 'bbbbbbbb-0000-4000-8000-000000000004',
  dismiss: 'bbbbbbbb-0000-4000-8000-000000000005',
  bag: 'bbbbbbbb-0000-4000-8000-000000000006',
  torque: 'bbbbbbbb-0000-4000-8000-000000000007',
  certainty: '77777777-7777-4777-8777-000000000006',
  surfactant: '77777777-7777-4777-8777-000000000007',
};
const CATALOG = [
  { id: IDS.celsius, name: 'Celsius WG', category: 'herbicide', formulation: 'WG', inventory_on_hand: '120.0000', inventory_unit: 'oz' },
  { id: IDS.headway, name: 'Headway G', category: 'fungicide', formulation: 'granular', dial_rates: [{ lbPer1000: 3, dial: '9½', walkFt: null }], inventory_on_hand: '300.0000', inventory_unit: 'lb' },
  { id: IDS.primo, name: 'Primo Maxx', category: 'pgr', formulation: 'SC', inventory_on_hand: '90.0000', inventory_unit: 'fl_oz' },
  { id: IDS.prodiamine, name: 'Prodiamine 65 WDG', category: 'pre-emergent', formulation: 'WDG', inventory_on_hand: '200.0000', inventory_unit: 'oz' },
  { id: IDS.dismiss, name: 'Dismiss NXT', category: 'herbicide', formulation: 'SC', inventory_on_hand: '60.0000', inventory_unit: 'fl_oz' },
  { id: IDS.torque, name: 'Torque SC', category: 'fungicide', formulation: 'SC', inventory_on_hand: '128.0000', inventory_unit: 'fl_oz' },
  // The sod states' fertilizer: the server holds a granular product as fertilizer only when it carries nitrogen (Headway G is never held).
  { id: IDS.bag, name: 'LESCO 24-0-11 75% PolyPlus OPTI', category: 'fertilizer', formulation: 'granular', analysis_n: 24, inventory_on_hand: '500.0000', inventory_unit: 'lb' },
  // Tagged rows: the lawn sheet lists the lawn-tagged insecticide and not the roach bait.
  { id: '77777777-7777-4777-8777-000000000001', name: 'Arena 50 WDG', category: 'insecticide', formulation: 'WDG', service_lines: ['lawn', 'pest'], default_rate_per_1000: 0.46, default_unit: 'oz/1000sf', inventory_on_hand: '40.0000', inventory_unit: 'oz' },
  { id: '77777777-7777-4777-8777-000000000008', name: 'Tetrino Insecticide', category: 'insecticide', formulation: 'SC', service_lines: ['lawn'], default_rate_per_1000: 0.367, rate_unit: 'fl_oz', inventory_on_hand: '16.0000', inventory_unit: 'fl_oz' },
  { id: '77777777-7777-4777-8777-000000000003', name: 'Artavia 2 SC (Azoxy)', category: 'fungicide', formulation: 'SC', service_lines: ['lawn'], inventory_on_hand: '64.0000', inventory_unit: 'fl_oz' },
  { id: '77777777-7777-4777-8777-000000000004', name: 'Velista', category: 'fungicide', formulation: 'WDG', service_lines: ['lawn'], inventory_on_hand: '20.0000', inventory_unit: 'oz' },
  { id: '77777777-7777-4777-8777-000000000005', name: 'Dylox 6.2 G Granular Insecticide', category: 'insecticide', formulation: 'granular', service_lines: ['lawn'], inventory_on_hand: '30.0000', inventory_unit: 'lb' },
  { id: '77777777-7777-4777-8777-000000000006', name: 'Certainty Turf Herbicide', category: 'herbicide', formulation: 'WG', service_lines: ['lawn'], inventory_on_hand: '1.2500', inventory_unit: 'oz' },
  { id: '77777777-7777-4777-8777-000000000007', name: 'LESCO 90/10 Nonionic Surfactant', category: 'surfactant', formulation: 'liquid', service_lines: ['lawn'], inventory_on_hand: '128.0000', inventory_unit: 'fl_oz', default_rate: '0.32', default_unit: 'fl_oz/gal' },
  { id: '77777777-7777-4777-8777-000000000008', name: 'SedgeHammer Halosulfuron-methyl 75%', category: 'herbicide', formulation: 'WDG', service_lines: ['lawn'], default_rate_per_1000: 0.9, rate_unit: 'g', inventory_on_hand: '12.5', inventory_unit: 'g' },
  { id: '77777777-7777-4777-8777-000000000009', name: 'Recognition Post Emergent Herbicide', category: 'herbicide', formulation: 'WG', service_lines: ['lawn'], default_rate_per_1000: 1.06, rate_unit: 'g', inventory_on_hand: '0', inventory_unit: 'g' },
  { id: '77777777-7777-4777-8777-000000000010', name: 'Armada 50 WDG', category: 'fungicide', formulation: 'WDG', service_lines: ['lawn'], default_rate_per_1000: 1.35, rate_unit: 'oz', inventory_on_hand: '0.9', low_stock_threshold: '1', inventory_unit: 'lb' },
  { id: '77777777-7777-4777-8777-000000000011', name: 'Heritage G', category: 'fungicide', formulation: 'granular', service_lines: ['lawn'], default_rate_per_1000: 3, rate_unit: 'lb', inventory_on_hand: '0', inventory_unit: 'lb' },
  { id: '77777777-7777-4777-8777-000000000002', name: 'Advion WDG Granular', category: 'insecticide', formulation: 'WDG', service_lines: ['pest'], inventory_on_hand: '10.0000', inventory_unit: 'oz' },
];
const LAWN_SQFT = 5750;
const LAWN_AREA = ONE_TIME ? { sqft: 18500, source: 'imagery', reviewedAt: null } : { sqft: LAWN_SQFT, source: 'recorded', reviewedAt: null };
const PLANNED = [
  { productId: IDS.celsius, name: 'Celsius WG', applicationMethod: 'broadcast_spray', amount: 3.4, amountUnit: 'oz', treatedSqft: LAWN_SQFT, areaUnit: 'sqft', ratePer1000: 0.59, rateUnit: 'oz' },
  { productId: IDS.headway, name: 'Headway G', applicationMethod: 'granular_broadcast', amount: 17.3, amountUnit: 'lb', treatedSqft: LAWN_SQFT, areaUnit: 'sqft', ratePer1000: 3, rateUnit: 'lb' },
  { productId: IDS.primo, name: 'Primo Maxx', applicationMethod: 'broadcast_spray', amount: 1.4, amountUnit: 'fl_oz', treatedSqft: LAWN_SQFT, areaUnit: 'sqft', ratePer1000: 0.25, rateUnit: 'fl_oz' },
];
// The planned lines of the sod states: the plan with the fertilizer bag the holds act on.
const SOD_BAG = { productId: IDS.bag, name: 'LESCO 24-0-11 75% PolyPlus OPTI', applicationMethod: 'granular_broadcast', amount: 14.4, amountUnit: 'lb', treatedSqft: LAWN_SQFT, areaUnit: 'sqft', ratePer1000: 2.5, rateUnit: 'lb' };
const OCTOBER = [
  { ...SOD_BAG, amount: 17.97, ratePer1000: 3.125 },
  { productId: IDS.torque, name: 'Torque SC', applicationMethod: 'broadcast_spray', amount: 5.75, amountUnit: 'fl_oz', treatedSqft: LAWN_SQFT, areaUnit: 'sqft', ratePer1000: 1, rateUnit: 'fl_oz', carrierGalPer1000: 2 },
];
const WEED_ITEMS = [
  { productId: IDS.celsius, name: 'Celsius WG', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'oz', ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2, gateNotes: [] },
  { productId: IDS.certainty, name: 'Certainty Turf Herbicide', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'oz', ratePer1000: 0.028, rateUnit: 'oz', carrierGalPer1000: 2, gateNotes: [] },
  { productId: IDS.surfactant, name: 'LESCO 90/10 Nonionic Surfactant', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'fl_oz', concentrationPct: 0.25, carrierGalPer1000: 2, gateNotes: [] },
];
const PLACE_LIST = [['front', 'Front'], ['back', 'Back'], ['left_side', 'Left side'], ['right_side', 'Right side']].map(([id, label]) => ({ id, label }));
const WEED_IDS = WEED_ITEMS.map((item) => item.productId);
const WEED_MIX = {
  mode: 'lead', productIds: WEED_IDS, groupProductIds: WEED_IDS, replacementProductId: null, note: null, surfactant: null, noAreaProductIds: [IDS.surfactant], tempF: 82,
};
const KNOWN_AREAS = SPOTS
  ? [['front', 'chinch'], ['front', 'weeds'], ['back', 'weeds'], ['left_side', 'weeds'], ['right_side', 'weeds']].map(([place, type]) => ({
    id: `${place}-${type}`, place, placeLabel: PLACE_LIST.find(({ id }) => id === place).label, type, typeLabel: { chinch: 'Chinch bugs', weeds: 'Weeds' }[type], lastTreatedOn: '2026-11-22',
  }))
  : [];
const FUNGUS_ITEMS = [['77777777-7777-4777-8777-000000000004', 'Velista', 0.5, 'oz'], ['77777777-7777-4777-8777-000000000003', 'Artavia 2 SC (Azoxy)', 0.77, 'fl_oz']]
  .map(([productId, name, ratePer1000, rateUnit]) => ({ productId, name, applicationMethod: 'spot_treatment', amount: null, amountUnit: rateUnit, ratePer1000, rateUnit, carrierGalPer1000: 2, gateNotes: [] }));
const ARENA = { productId: '77777777-7777-4777-8777-000000000001', name: 'Arena 50 WDG', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'oz', ratePer1000: 0.147, rateUnit: 'oz', carrierGalPer1000: 4, gateNotes: [] };
const TETRINO = {
  productId: '77777777-7777-4777-8777-000000000008', name: 'Tetrino Insecticide', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'fl_oz', ratePer1000: 0.367, rateUnit: 'fl_oz', carrierGalPer1000: 2,
  gateNotes: ['Keep 25 ft from ponds, lakes and canals; skip that strip.', 'Spray it from FlowZone #2 or #3, never the hose.'],
};
const CHINCH_RUNGS = [ARENA.productId, TETRINO.productId];
const CHINCH = new URLSearchParams(window.location.search).get('arena') === 'used'
  ? { item: TETRINO, note: 'Arena yearly limit reached; Tetrino is used in its place.', rungIds: CHINCH_RUNGS }
  : { item: ARENA, note: null, rungIds: CHINCH_RUNGS };
const scoutingPlan = () => (SCOUTING ? { month: 5, chinch: CHINCH, tetrinoScout: { offered: true, productId: TETRINO.productId, productName: TETRINO.name } } : {});
const plannedItems = () => {
  if (STATE === 'gallons' || SPOTS) return OCTOBER;
  if (STATE === 'empty-products' || ONE_TIME) return [];
  return STATE === 'sod' || STATE === 'sod-rooted' ? [...PLANNED, SOD_BAG] : PLANNED;
};
const VISIT = {
  id: 'svc-preview',
  customerId: 'cust-preview',
  customerName: 'Jordan Sample',
  serviceType: ONE_TIME ? 'One-Time Lawn Care Service' : 'Every 6 Weeks Lawn Care Service',
  status: 'confirmed',
  scheduledDate: '2026-10-05T13:00:00.000Z',
  propertyId: 'prop-preview',
  catalogServiceId: null,
  address: { line1: '100 Sample Street', line2: null, city: 'Bradenton', state: 'FL', zip: '34205' },
  hasPhone: true,
  category: 'lawn_care',
  serviceKey: 'lawn_care_recurring',
  isCallback: false,
  technicianId: null,
};
const SERVICE = {
  id: 'svc-preview',
  customerName: 'Jordan Sample',
  serviceType: ONE_TIME ? 'One-Time Lawn Care Service' : 'Every 6 Weeks Lawn Care Service',
  address: '100 Sample Street, Bradenton',
  customerId: 'cust-preview',
  fullAddress: '100 Sample Street, Bradenton, FL 34205',
  customerPhone: '+19415550100',
  timeLabel: '9:00 AM',
  routedCustomerId: 'cust-preview',
  routedScheduledDate: '2026-10-05',
  routedPropertyId: 'prop-preview',
  routedAddress: '100 Sample Street, Bradenton',
};

const REVIEW = { status: 'complete', findings: [], addedDetails: [], photoQuality: [] };
const ASSESSMENT = { id: 'assessment-preview', confirmed_by_tech: false, observations: 'Thin turf along the sunny edge.' };
// Last visit's photos, beside today's slots.
const lastPhoto = (id, zone, color) => ({ id, zone, date: '2026-10-28', url: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="${color}"/><path d="M0 330 Q160 290 320 330 T640 320 V480 H0Z" fill="#5f7f45"/></svg>`)}` });
const LAST_VISIT_PHOTOS = [lastPhoto('last-front', 'front', '#b7c9a0'), lastPhoto('last-close', 'close_up', '#8fa876')];

const TIPS = {
  available: true,
  groups: [{
    id: 'lawn',
    tips: [
      { id: 'tip-mow-high', label: 'Mow high', copy: 'Keep the grass 3.5 to 4 inches tall so the canopy shades out weeds.', keywords: ['mow', 'height'] },
      { id: 'tip-water-morning', label: 'Water early', copy: 'Water in the early morning so the blades dry before evening.', keywords: ['water', 'morning'] },
      { id: 'tip-sharp-blades', label: 'Sharpen the mower blade', copy: 'A dull blade tears the grass and invites disease.', keywords: ['mower', 'blade'] },
      { id: 'tip-edge-shade', label: 'Thin turf in shade', copy: 'Shaded turf thins out; trimming back branches lets in light.', keywords: ['shade'] },
    ],
  }],
};
const POSTS = [
  { id: '99999999-9999-4999-8999-000000000001', title: 'Why St. Augustine Thins Out Every Summer', url: 'https://www.wavespestcontrol.com/lawn-care/st-augustine-summer-thinning/' },
  { id: '99999999-9999-4999-8999-000000000002', title: 'Chinch Bugs in Bradenton Lawns: What to Look For', url: 'https://www.wavespestcontrol.com/lawn-care/chinch-bugs-bradenton/' },
];

// What the server sends for a home with new sod (the words are the server's; see lawn-sod-sheet.js).
let sodTicked = false;
const newSodFor = () => {
  if (STATE === 'sod') {
    return {
      v: 1, day: 5, sodLaidOn: '2026-10-01', covers: 'whole', area: null,
      headline: 'New sod, day 5. Laid Oct 1, 2026.', where: 'Whole lawn.',
      heldLine: 'Held: fertilizer, weed killer, pre-emergent, Tetrino, Dylox, Gravex.', largePatch: 'Watch for large patch.',
      swap: null, noWholeLawn: null, rooted: null,
      lines: {
        [IDS.bag]: { held: true, kinds: ['fertilizer'], reason: 'Held: new sod. Fertilizer starts Oct 31, 2026.' },
        [IDS.celsius]: { held: true, kinds: ['weedKiller'], reason: 'Held: new sod. Weed killer starts Oct 31, 2026, once the sod has been mowed twice and does not lift.' },
      },
    };
  }
  if (STATE === 'sod-rooted') {
    return {
      v: 1, day: 31, sodLaidOn: '2026-09-05', covers: 'whole', area: null,
      headline: 'New sod, day 31. Laid Sep 5, 2026.', where: 'Whole lawn.',
      heldLine: sodTicked ? 'Held: pre-emergent, Gravex.' : 'Held: weed killer, pre-emergent, Gravex.', largePatch: null, swap: null, noWholeLawn: null,
      rooted: sodTicked ? null : { sodLaidOn: '2026-09-05', label: 'Sod mowed twice and does not lift' },
      lines: sodTicked ? {} : { [IDS.celsius]: { held: true, kinds: ['weedKiller'], reason: 'Held: new sod. Weed killer waits until the sod has been mowed twice and does not lift.' } },
    };
  }
  return null;
};

const context = () => ({
  enabled: true,
  eligible: true,
  reason: null,
  visitType: ONE_TIME ? 'one_time' : 'recurring',
  findingsType: ONE_TIME ? 'one_time_lawn_treatment' : null,
  service: VISIT,
  visitDate: '2026-10-05',
  turfHeightCapture: SPOTS,
  mowDayCapture: true,
  plannedProducts: { source: 'plan', items: plannedItems(), ...(STATE === 'gallons' ? { addOns: WEED_ITEMS, month: 10, weedMix: WEED_MIX } : {}), ...(SPOTS ? { addOns: [...WEED_ITEMS, ...FUNGUS_ITEMS], month: 12, weedMix: WEED_MIX, chinch: CHINCH } : {}), ...scoutingPlan() },
  ...(SPOTS || SCOUTING ? { treatmentGuide: true } : {}), ...(STATE === 'gallons' || SPOTS || SCOUTING ? { spotRules: true, ...(PLACES ? { troubleAreas: { v: 1, places: [], known: KNOWN_AREAS, limitWarned: {} } } : {}) } : {}),
  plannedProductsUnavailable: null,
  methods: [
    { value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false },
    { value: 'broadcast_spray', label: 'Broadcast spray', common: true, requiresSqft: true },
    { value: 'granular_broadcast', label: 'Granular broadcast', common: true, requiresSqft: true },
    { value: 'soil_drench', label: 'Soil drench', common: false, requiresSqft: false },
    { value: 'foliar_spray', label: 'Foliar spray', common: false, requiresSqft: false },
  ],
  assessment: CONFIRMED
    ? { exists: true, id: ASSESSMENT.id, confirmed: true, unusableReason: null }
    : { exists: false, id: null, confirmed: false },
  photoStatus: null,
  previousFrontPhoto: null,
  readFailures: [],
  ...(newSodFor() ? { newSod: newSodFor() } : {}),
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Order: an office price, or none with ?role=tech. The Artavia is a cart product, and Dylox comes back to the cart with a reason.
const TECH = new URLSearchParams(window.location.search).get('role') === 'tech';
const quickOffers = () => ({ products: Object.fromEntries(CATALOG.map((product, index) => [product.id, { order: product.name.startsWith('Artavia') ? 'add' : 'buy', onList: null, sizeKey: 'one', quantity: 1, amountText: '1 container', ...(TECH ? {} : { cents: 4995 + index * 1250 }) }])) });
const quickAnswer = ({ productId, buy }) => {
  if (!buy) return { state: 'cart' };
  return CATALOG.find(({ id }) => id === productId).name.startsWith('Dylox') ? { state: 'cart', why: 'The Mac is not running' } : { state: 'ordered' };
};

const STATIC_RESPONSES = {
  '/admin/visit-customer-info/svc-preview': () => ({ info: { customerId: 'cust-preview', editable: true, reason: null, secondHome: false, sprinklers: { irrigationRunMinutes: 20, irrigationZones: 6, wateringDays: ['Tue', 'Sat'], fromLastHome: false, version: 's1' } } }),
  '/admin/inventory/quick-order': (body) => (body ? quickAnswer(body) : quickOffers()),
  '/tech-tips': () => TIPS,
  '/lawn-reservice/fast-context': () => reserviceContext(),
  '/admin/customers/cust-preview': () => ({ customer: { email: 'jordan.sample@example.com' } }),
  '/admin/dispatch/products/catalog': () => ({ products: CATALOG }),
};

async function handleStaticOrMowRequest(path, body) {
  if (path.endsWith('/lawn-assessment/mowing-day')) {
    await wait(120);
    return { ok: true, mowingDays: [body?.mowingDay || 'Wed'] };
  }
  const hit = Object.entries(STATIC_RESPONSES).find(([suffix]) => path.split('?')[0].endsWith(suffix));
  return hit ? hit[1](body) : undefined;
}

const reserviceContext = () => ({
  enabled: true, eligible: true, reason: null, lawnSqft: LAWN_SQFT, products: CATALOG, methods: context().methods,
  service: { ...VISIT, serviceType: 'Lawn Re-Service', serviceKey: 'lawn_re_service', isCallback: true },
  customerRequest: { text: 'Weeds are back by the driveway.', pests: [] },
  weedMix: { mixes: [{ note: null, items: WEED_ITEMS }] },
  lastVisit: { serviceRecordId: 'rec-preview', serviceDate: '2026-09-20', serviceType: 'Lawn Care', products: OCTOBER.map((item) => ({ productId: item.productId, name: item.name, totalAmount: null, amountUnit: item.amountUnit, method: item.applicationMethod, areaValue: null, areaUnit: null })) },
});

// The fake admin API: no network, ever.
async function request(path, options = {}) {
  const body = options.body ? JSON.parse(options.body) : null;
  const quick = await handleStaticOrMowRequest(path, body);
  if (quick !== undefined) return quick;
  if (path.split('?')[0].endsWith('/lawn-fast/context')) return context();
  if (path.split('?')[0].endsWith('/lawn-fast/sod-rooted')) { sodTicked = true; return { enabled: true, sodRootedOn: '2026-10-06', changed: true }; }
  if (path.includes('/lawn-assessment/service/')) {
    if (CONFIRMED) return { shotListEnabled: true, assessment: { ...ASSESSMENT, confirmed_by_tech: true }, visitAssessment: REVIEW };
    return { shotListEnabled: true, assessment: null, lastVisitPhotos: STATE === 'first-visit' ? [] : LAST_VISIT_PHOTOS };
  }
  if (path.endsWith('/lawn-assessment/assess')) {
    await wait(300);
    return { success: true, scoringMode: 'tech', assessment: { ...ASSESSMENT, id: 'assess-preview-tech' }, visitAssessment: REVIEW, observations: 'No observations noted.' };
  }
  if (path.endsWith('/lawn-assessment/confirm')) {
    await wait(400);
    return { success: true, confirmed: true, assessment: { ...ASSESSMENT, confirmed_by_tech: true }, visitAssessment: REVIEW };
  }
  if (path.includes('/blog-posts')) return path.includes('?q=') ? { available: true, posts: POSTS } : { available: true, posts: [] };
  // The visit's own property areas (the sheet reads nothing customer-wide).
  if (path.endsWith('/property-areas')) return { enabled: true, propertyId: 'prop-preview', customerId: 'cust-preview', addressKey: 'preview', version: 'c'.repeat(64), areas: { beds: null, mosquito: null, lawn: LAWN_AREA } };
  if (path.endsWith('/complete')) {
    await wait(700);
    return { success: true, invoiceId: null };
  }
  return {};
}
const captureRequest = withVisitCapture(request, { note: 'Chinch bug damage along the driveway. Thin near the oak.', slots: ['front', 'close_up', 'trouble'] });

// ── photos: placeholder pictures instead of the file picker ─────────────────
const SHOT_COLORS = ['#a3b18a', '#8fa876', '#b7c9a0', '#7f9c68', '#a9bd93'];
let photoCount = 0;
function placeholderFile() {
  const color = SHOT_COLORS[photoCount % SHOT_COLORS.length];
  photoCount += 1;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="${color}"/><path d="M0 330 Q160 290 320 330 T640 320 V480 H0Z" fill="#6b8f4e"/><text x="320" y="170" font-family="sans-serif" font-size="34" fill="#fff" text-anchor="middle">Sample photo ${photoCount}</text></svg>`;
  return new File([svg], `sample-${photoCount}.svg`, { type: 'image/svg+xml' });
}
const nativeClick = HTMLInputElement.prototype.click;
HTMLInputElement.prototype.click = function click() {
  if (this.type === 'file' && this.getAttribute('aria-label') === 'Add turf photos') {
    const transfer = new DataTransfer();
    transfer.items.add(placeholderFile());
    this.files = transfer.files;
    this.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  nativeClick.call(this);
};

// ── set the state up by tapping the real controls ──────────────────────────
async function until(find, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const found = find();
    if (found) return found;
    await wait(60);
  }
  return null;
}
const buttonLabeled = (text) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === text || b.getAttribute('aria-label') === text);
function typeInto(el, value) {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function arrange() {
  if (['start', 'empty-products', 'gallons', 'spots', 'reservice'].includes(STATE)) return;
  if (STATE === 'photos') {
    for (const shot of ['Front', 'Close-up', 'Problem spot']) {
      const add = await until(() => { const b = buttonLabeled(`Add photo for ${shot}`); return b && !b.disabled ? b : null; });
      if (!add) return;
      add.click();
      await until(() => Array.from(document.querySelectorAll('li')).some((li) => li.textContent.includes(`${shot} (added)`)));
    }
    return;
  }
  const note = await until(() => document.querySelector('textarea'));
  if (note) typeInto(note, 'Treated the whole lawn. Thin turf along the sunny east edge, no chinch bugs found. Customer asked about the shaded corner by the oak.');
  if (STATE !== 'confirmed') return;
  const tip = await until(() => buttonLabeled('Mow high') || Array.from(document.querySelectorAll('button')).find((b) => b.textContent.startsWith('Mow high')));
  tip?.click();
  const search = await until(() => document.querySelector('input[type="search"]'));
  if (search) {
    typeInto(search, 'augustine');
    const post = await until(() => Array.from(document.querySelectorAll('button')).find((b) => b.textContent.startsWith('Why St. Augustine')), 4000);
    post?.click();
  }
}
servePictures(CATALOG);

function Preview() {
  const [closed, setClosed] = React.useState(null);
  React.useEffect(() => { arrange(); }, []);
  if (closed) {
    return (
      <main style={{ maxWidth: 480, margin: '0 auto', padding: '48px 16px', fontSize: 16 }}>
        <p>{closed}</p>
        <p><a href={window.location.href}>Open the sheet again</a></p>
      </main>
    );
  }
  const Sheet = STATE === 'reservice' ? FastCompleteLawnReserviceSheet : FastCompleteLawnSheet;
  return (
    <Sheet
      service={STATE === 'reservice' ? { ...SERVICE, serviceType: 'Lawn Re-Service' } : SERVICE}
      request={captureRequest}
      catalog={CATALOG}
      onClose={() => setClosed('Closed without completing.')}
      onCompleted={() => setClosed('Visit completed (preview: nothing was saved).')}
      onFullForm={() => setClosed('The server would open the full form for this visit.')}
      onViewDetails={() => setClosed('Details: Dispatch would open the appointment details sheet here.')}
    />
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<AdminPortalShellContext.Provider value="admin-shell-v2"><div className="admin-shell-v2"><Preview /></div></AdminPortalShellContext.Provider>);
