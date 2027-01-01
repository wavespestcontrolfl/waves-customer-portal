// @vitest-environment jsdom
// Lawn Fast Complete (GATE_LAWN_FAST_COMPLETE), the one-screen fast lane
// (owner 2026-10-04): note, photos (Confirm photos), the plan's products already on, tips, a blog post, the
// treatment zone map, and one Complete button. Nothing blocks Complete but what
// the server enforces (plus one product); every refusal the server names reads
// in plain words and sorts through the shared submit hook. Synthetic data only;
// no real provider is ever called (every request is a stub).
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// The visit has no saved photos yet.
vi.mock('../../lib/service-photo-recovery', async (original) => ({
  ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }),
}));
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { amountBlock, amountField, cardAmount, howSelect, lawnNotes, lawnSizeRead, onLawnVisit, pickProduct, productCard, productNames, searchProducts, surfactantBox, tapCard, typeAmount, lawnSizeBox, sqftTreated } from './productLinesTestKit';
import FastCompleteLawnSheet, { plainRefusalMessage } from './FastCompleteLawnSheet';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROJECT_TYPES } from '../../../../server/services/project-types.js';
import { keepExtrasOpen } from './openExtrasInTests';
import { keepVisitPick, keepVisitRates } from '../../lib/visit-rates';

const openCustomer = () => fireEvent.click(within(screen.getByRole('group', { name: 'Customer home?' })).getAllByRole('button')[0]);
const pickCustomer = (name) => { openCustomer(); fireEvent.click(screen.getByRole('button', { name })); };

keepExtrasOpen();

vi.mock('./TechTreatmentZoneModal', () => ({
  default: ({ onClose, onSaved, lawnMode, serviceId, openVisitOnly }) => (
    <div role="dialog" aria-label="Tracer" data-lawn={String(!!lawnMode)} data-service={serviceId} data-open-only={String(openVisitOnly === true)}>
      <button type="button" onClick={() => onSaved({ id: 'zone-1' })}>Save trace</button>
      <button type="button" onClick={onClose}>Close tracer</button>
    </div>
  ),
}));

// Each test mounts the whole sheet and taps through it: slow on a busy runner.
vi.setConfig({ testTimeout: 30000 });

const P_TALAK = 'aaaaaaaa-0000-4000-8000-000000000001';
const P_IRON = 'aaaaaaaa-0000-4000-8000-000000000002';
const P_GRANULE = 'aaaaaaaa-0000-4000-8000-000000000003';
const P_TETRINO = 'aaaaaaaa-0000-4000-8000-000000000004';
const CATALOG = [
  { id: P_TALAK, name: 'Talak 7.9%', category: 'insecticide', formulation: 'SC', service_lines: ['lawn', 'pest'] },
  { id: P_IRON, name: 'Iron Plus', category: 'micronutrient', formulation: 'SC' },
  { id: P_GRANULE, name: 'Green Granules', category: 'fertilizer', formulation: 'granular' },
  { id: P_TETRINO, name: 'Tetrino Insecticide', category: 'insecticide', formulation: 'SC', default_rate_per_1000: 0.367, rate_unit: 'fl_oz' },
];

// The context's whole `service` object, nulls included (what /complete wants back).
const VISIT = {
  id: 'svc-lawn',
  customerId: 'cust-1',
  customerName: 'Pat Jones',
  serviceType: 'Lawn Care',
  status: 'confirmed',
  scheduledDate: '2026-10-04T13:00:00.000Z',
  propertyId: 'prop-1',
  catalogServiceId: null,
  address: { line1: '123 Main St', line2: null, city: 'Bradenton', state: 'FL', zip: '34205' },
  hasPhone: true,
  category: 'lawn_care',
  serviceKey: 'lawn_care_recurring',
  isCallback: false,
  technicianId: null,
};
const SERVICE = {
  id: 'svc-lawn',
  customerName: 'Pat Jones',
  serviceType: 'Lawn Care',
  address: '123 Main St',
  timeLabel: '2:00 PM',
  findingsType: null,
  routedCustomerId: 'cust-1',
  routedScheduledDate: '2026-10-04',
  routedPropertyId: 'prop-1',
  routedAddress: '123 Main St',
};

const PLANNED = [
  { productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'broadcast_spray', amount: 6.4, amountUnit: 'fl_oz', treatedSqft: 6000, areaUnit: 'sqft', ratePer1000: 1.07, rateUnit: 'fl_oz', approvedForReport: true, wateringRule: null, wateringSummary: 'Water in', mowHoldDays: null },
  { productId: P_IRON, name: 'Iron Plus', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'fl_oz', approvedForReport: true, wateringRule: null, wateringSummary: 'No rule', mowHoldDays: null },
];

const context = (overrides = {}) => ({
  enabled: true,
  eligible: true,
  reason: null,
  visitType: 'recurring',
  findingsType: null,
  service: VISIT,
  visitDate: '2026-10-04',
  turfHeightCapture: false,
  plannedProducts: { source: 'plan', items: PLANNED },
  plannedProductsUnavailable: null,
  // The server's method list (lawn-reservice-fast-context LAWN_METHODS), trimmed.
  methods: [
    { value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false },
    { value: 'broadcast_spray', label: 'Broadcast spray', common: true, requiresSqft: true },
    { value: 'granular_broadcast', label: 'Granular broadcast', common: true, requiresSqft: true },
    { value: 'soil_drench', label: 'Soil drench', common: false, requiresSqft: false },
  ],
  assessment: { exists: false, id: null, confirmed: false },
  photoStatus: null,
  previousFrontPhoto: null,
  readFailures: [],
  ...overrides,
});
const ONE_TIME = (extra = {}) => context({ visitType: 'one_time', plannedProducts: { source: null, items: [] }, ...extra });
const plannedOne = (applicationMethod, extra = {}) => context({
  plannedProducts: { source: 'plan', items: [{ productId: P_TALAK, name: 'Talak 7.9%', applicationMethod, amount: 2, amountUnit: 'fl_oz', ...extra }] },
});

const SCORES = { turf_density: 80, weed_suppression: 70, color_health: 60, stress_damage: 50 };
const ASSESSED = { id: 'assessment-1', confirmed_by_tech: false, ...SCORES };
const REVIEW = { status: 'complete', findings: [{ finding_id: 'f-1', name: 'Dollarweed', confidence: 'high' }], photoQuality: [] };

// GET /admin/schedule/:id/property-areas for the visit's own property.
const VERSION = 'a'.repeat(64);
const areasAnswer = (areas, extra = {}) => ({ enabled: true, propertyId: 'prop-1', customerId: 'cust-1', addressKey: 'k', version: VERSION, areas: { beds: null, lawn: null, mosquito: null, ...areas }, ...extra });

const refusal = (status, code, message, details = {}) => Object.assign(new Error(message), { status, code, details: { code, error: message, ...details } });

let requests;
let completeErrors;
let lookup;
let propertyAreasAnswer;
let tips;
let blogAnswer;
let customerAnswer;
let catalogAnswer;
let assessAnswer;
let confirmAnswer;
let guideAnswer;
let completeAnswer;

// A stub of the whole admin API the sheet talks to.
function makeRequest({ ctx = context(), contextError = null } = {}) {
  return vi.fn(async (path, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path, options, body });
    if (path.split('?')[0].endsWith('/lawn-fast/context')) {
      if (contextError) throw contextError;
      return typeof ctx === 'function' ? ctx(path) : ctx;
    }
    if (path.endsWith('/property-areas')) {
      const answer = typeof propertyAreasAnswer === 'function' ? await propertyAreasAnswer() : propertyAreasAnswer;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (/^\/admin\/customers\/[^/]+$/.test(path)) return customerAnswer;
    if (path.endsWith('/tech-tips')) { if (tips instanceof Error) throw tips; return tips; }
    if (path.includes('/blog-posts')) { if (blogAnswer instanceof Error) throw blogAnswer; return typeof blogAnswer === 'function' ? blogAnswer(path) : blogAnswer; }
    if (path.includes('/lawn-fast/treatment-guide')) {
      if (guideAnswer instanceof Error) throw guideAnswer;
      return typeof guideAnswer === 'function' ? guideAnswer() : (guideAnswer ?? {});
    }
    if (path === '/admin/dispatch/products/catalog?fields=form') return catalogAnswer;
    if (path.includes('/lawn-assessment/service/')) {
      if (lookup instanceof Error) throw lookup;
      return lookup;
    }
    if (path.endsWith('/lawn-assessment/assess')) return assessAnswer;
    if (path.endsWith('/lawn-assessment/confirm')) {
      const answer = typeof confirmAnswer === 'function' ? confirmAnswer(body) : confirmAnswer;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (path.endsWith('/complete')) {
      const error = completeErrors.shift();
      if (error) throw error;
      return completeAnswer;
    }
    return {};
  });
}

class FixtureFileReader {
  readAsDataURL() {
    this.result = 'data:image/jpeg;base64,cGhvdG8=';
    this.onload({ target: { result: this.result } });
  }
}
class FixtureImage {
  set src(_value) {
    this.width = 800;
    this.height = 600;
    this.onload();
  }
}

beforeEach(() => {
  localStorage.clear();
  requests = [];
  completeErrors = [];
  guideAnswer = null;
  completeAnswer = { success: true, invoiceId: null };
  lookup = { shotListEnabled: true, assessment: null };
  propertyAreasAnswer = areasAnswer({ lawn: { sqft: 5000, source: 'recorded', reviewedAt: null } });
  tips = { available: false, groups: [] };
  blogAnswer = { available: false, posts: [] };
  customerAnswer = { customer: { email: '' } };
  catalogAnswer = { products: CATALOG };
  assessAnswer = { success: true, assessment: ASSESSED, visitAssessment: REVIEW, adjustedScores: SCORES, observations: 'Synthetic observation' };
  confirmAnswer = { success: true, confirmed: true, assessment: { ...ASSESSED, confirmed_by_tech: true }, visitAssessment: REVIEW };
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.stubGlobal('FileReader', FixtureFileReader);
  vi.stubGlobal('Image', FixtureImage);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openSheet({ request = makeRequest(), props = {} } = {}) {
  const onFullForm = props.onFullForm || vi.fn();
  const onCompleted = props.onCompleted || vi.fn();
  render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} onCompleted={onCompleted} onFullForm={onFullForm} {...props} />);
  await screen.findByRole('heading', { name: 'Lawn photos' });
  await lawnSizeRead(request);
  return { request, onFullForm, onCompleted };
}

async function addPhoto() {
  const input = await screen.findByLabelText('Add turf photos');
  await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
  fireEvent.change(input, { target: { files: [new File(['a'], 'front.jpg', { type: 'image/jpeg' }), new File(['b'], 'closeup.jpg', { type: 'image/jpeg' })] } });
  await screen.findByLabelText('Slot for photo 2');
}
// Photos in: ready to confirm. Nothing is confirmed yet.
async function analyzeOnly() {
  await addPhoto();
}

// The inline product search: type, then tap the match. No sheet opens.
async function addProductByName(name) {
  await screen.findByLabelText('Search products');
  fireEvent.click(within(searchProducts(name)).getAllByRole('button', { name: new RegExp(name) })[0]);
}

const completeButton = () => document.querySelector('.tech-visit-footer .tech-visit-complete');
const completeCalls = () => requests.filter((r) => r.path.endsWith('/complete'));
const confirmCalls = () => requests.filter((r) => r.path.endsWith('/lawn-assessment/confirm'));
const AREA_LABEL = 'Area sprayed (sq ft)';
// The gallons under the cards: one pick for every product of the tank.
const pressGallons = (name) => fireEvent.click(within(screen.getByRole('group', { name: 'Gallons sprayed' })).getByRole('button', { name }));
// The warning under a row of a product the latest decision holds (owner 2026-11-26: only warned, never blocked).
const HELD_ROW_NOTE = 'Not suggested for this lawn today. You can still use it and complete; the visit record keeps it.';
// How an added product went down: its choices, the one picked, and a pick by label.
const methodsOf = (name) => [...howSelect(name).options].map((o) => o.textContent);
const pressedMethod = (name) => { const sel = howSelect(name); return sel.value ? sel.options[sel.selectedIndex].textContent : null; };
const pickMethod = (name, label) => {
  const sel = howSelect(name);
  fireEvent.change(sel, { target: { value: [...sel.options].find((o) => o.textContent === label).value } });
};
const footerNote = () => document.querySelector('.tech-visit-footer [role="status"]')?.textContent || '';

async function submit() {
  fireEvent.click(completeButton());
  await waitFor(() => expect(completeCalls().length).toBeGreaterThan(0));
}
// Confirm photos: the button the full form has too.
async function confirm() {
  fireEvent.click((await screen.findAllByRole('button', { name: 'Confirm photos' }))[0]);
  await screen.findByText('Photos confirmed');
}
// Photos, Confirm photos.
async function analyze() {
  await analyzeOnly();
  await confirm();
}
// ... then Complete.
async function analyzeAndComplete() {
  await analyze();
  await waitFor(() => expect(completeButton().disabled).toBe(false));
  await submit();
}

describe('May Tetrino scouting', () => {
  const offer = { offered: true, selected: false, productId: P_TETRINO, productName: 'Tetrino Insecticide', ratePer1000: 0.367, rateUnit: 'fl oz' };
  const plannedTetrino = (rate) => ({ productId: P_TETRINO, name: 'Tetrino Insecticide', applicationMethod: 'broadcast_spray', amount: rate * 5, amountUnit: 'fl_oz', treatedSqft: 5000, areaUnit: 'sqft', ratePer1000: rate, rateUnit: 'fl_oz' });

  test('records current high chinch evidence, refreshes the plan, and submits the rationale with the high-rate row', async () => {
    const ctx = (path) => path.includes('tetrinoTarget=chinch')
      ? context({ plannedProducts: { source: 'plan', items: [...PLANNED, plannedTetrino(0.735)], tetrinoScout: { ...offer, selected: true, ratePer1000: 0.735 } } })
      : context({ plannedProducts: { source: 'plan', items: PLANNED, tetrinoScout: offer } });
    await openSheet({ request: makeRequest({ ctx }) });
    fireEvent.click(screen.getByRole('button', { name: 'Chinch bugs' }));
    fireEvent.change(screen.getByPlaceholderText(/Bugs you saw at the damaged edge/), { target: { value: '14 counted at the south damaged edge' } });
    fireEvent.click(screen.getByRole('button', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use this decision in the plan' }));
    await screen.findByRole('tab', { name: 'Insecticide 2' });
    expect(onLawnVisit('Tetrino Insecticide')).toBe(true);
    await analyzeAndComplete();
    const body = completeCalls().at(-1).body;
    expect(body.lawnFast.tetrinoScout).toEqual({ target: 'chinch', currentObservations: '14 counted at the south damaged edge', pressure: 'high', grubTimingEvidence: '', tetrinoApplied: true });
    expect(body.products.find((row) => row.productId === P_TETRINO)).toMatchObject({ rate: 0.735, rateUnit: 'fl_oz' });
  });

  // Owner 2026-12-29: Arena first for chinch bugs in any month, Tetrino the backup.
  describe('the product a chinch bug decision adds', () => {
    const P_ARENA = 'aaaaaaaa-0000-4000-8000-0000000000a1';
    const spot = (productId, name, ratePer1000) => ({ productId, name, applicationMethod: 'spot_treatment', amount: null, amountUnit: null, ratePer1000, rateUnit: 'fl oz', gateNotes: [] });
    const chinch = (item, note = null) => ({ item, note, rungIds: [P_ARENA, P_TETRINO], blockedIds: [], unreadableIds: [] });
    const arena = spot(P_ARENA, 'Arena 50 WDG', 0.2203);
    const tetrino = spot(P_TETRINO, 'Tetrino Insecticide', 0.367);
    const open = async (offered) => {
      const plannedProducts = { source: 'plan', items: PLANNED, addOns: [], chinch: offered, tetrinoScout: offer };
      await openSheet({ request: makeRequest({ ctx: (path) => context({ spotRules: true, treatmentGuide: true, plannedProducts: { ...plannedProducts, addOns: path.includes('tetrinoTarget') ? [tetrino] : [] } }) }), props: { catalog: [...CATALOG, { id: P_ARENA, name: 'Arena 50 WDG', category: 'insecticide' }] } });
    };
    const record = (target, words) => {
      fireEvent.click(screen.getByRole('button', { name: target }));
      fireEvent.change(screen.getByPlaceholderText(words), { target: { value: '14 counted at the south damaged edge' } });
    };
    const use = () => fireEvent.click(screen.getByRole('button', { name: 'Use this decision in the plan' }));

    test('Arena while the lawn may have it, with no warning about Tetrino; grubs then take its place with Tetrino', async () => {
      await open(chinch(arena));
      record('Chinch bugs', /Bugs you saw at the damaged edge/);
      use();
      await screen.findByRole('tab', { name: 'Insecticide 2' });
      expect(onLawnVisit('Arena 50 WDG')).toBe(true);
      expect(onLawnVisit('Tetrino Insecticide')).toBe(false);
      expect(document.body.textContent).not.toContain('Update the plan with the recorded scouting decision.');
      record('Grubs', /Current grub signs/);
      fireEvent.change(screen.getByLabelText(/Local peak-flight or egg-hatch evidence/), { target: { value: 'Eggs hatching this week' } });
      productCard('Arena 50 WDG');
      use();
      await waitFor(() => expect(screen.getByRole('tabpanel').textContent).toContain('Tetrino'));
      expect(onLawnVisit('Tetrino Insecticide')).toBe(true);
      expect(onLawnVisit('Arena 50 WDG')).toBe(false);
    });

    test('Tetrino once the lawn has had its Arena', async () => {
      await open(chinch(tetrino, 'Arena yearly limit reached; Tetrino is used in its place.'));
      record('Chinch bugs', /Bugs you saw at the damaged edge/);
      use();
      await screen.findByRole('tab', { name: 'Insecticide 2' });
      expect(onLawnVisit('Tetrino Insecticide')).toBe(true);
    });

    test('neither: the lawn\'s own reason, and no product', async () => {
      await open(chinch(null, 'The yearly limit is reached for the chinch bug products on this lawn.'));
      record('Chinch bugs', /Bugs you saw at the damaged edge/);
      use();
      expect((await screen.findByRole('alert')).textContent).toBe('The yearly limit is reached for the chinch bug products on this lawn.');
      expect(onLawnVisit('Tetrino Insecticide')).toBe(false);
    });
  });

  test('a recorded scout-only decision can complete without inventing a product', async () => {
    const ctx = context({ plannedProducts: { source: 'plan', items: [], tetrinoScout: offer } });
    await openSheet({ request: makeRequest({ ctx }) });
    fireEvent.click(screen.getByRole('button', { name: 'Scout only' }));
    fireEvent.change(screen.getByPlaceholderText(/What you checked/), { target: { value: 'Checked damaged edges and roots; no current insects found' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record scout-only decision' }));
    await analyzeAndComplete();
    const body = completeCalls().at(-1).body;
    expect(body.products).toEqual([]);
    expect(body.lawnFast.tetrinoScout).toMatchObject({ target: 'none', tetrinoApplied: false });
  });

  // Owner 2026-11-26, "everything should only be warned, never blocked from using, for now": the server accepts Tetrino without the
  // scout record, so the sheet keeps asking for it as a warning line and never holds Complete.
  const footerWarnings = () => [...document.querySelectorAll('.tech-visit-footer .tech-visit-status--warn')].map((node) => node.textContent);

  test('Tetrino added through Search with no scout record: the scout prompt stays, a warning shows, Complete is on and the visit submits without a scout record', async () => {
    const ctx = context({ plannedProducts: { source: 'plan', items: PLANNED, tetrinoScout: offer } });
    // The search lists lawn products: the catalog entry carries its service line.
    const catalog = CATALOG.map((product) => (product.id === P_TETRINO ? { ...product, service_lines: ['lawn'] } : product));
    await openSheet({ request: makeRequest({ ctx }), props: { catalog } });
    expect(screen.getByRole('button', { name: 'Record scout-only decision' })).toBeTruthy();
    await addProductByName('Tetrino Insecticide');
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    expect(footerNote()).toBe('Record the May insect scouting decision. You can still complete.');
    expect(footerWarnings()).toEqual(['Record the May insect scouting decision. You can still complete.', 'No amount entered for Iron Plus.']);
    await submit();
    const body = completeCalls().at(-1).body;
    expect(body.products.find((row) => row.productId === P_TETRINO)).toBeTruthy();
    expect(body.lawnFast.tetrinoScout).toBeUndefined();
  });

  test('a recorded Tetrino decision whose product the tech then removed warns and still completes', async () => {
    const ctx = (path) => path.includes('tetrinoTarget=chinch')
      ? context({ plannedProducts: { source: 'plan', items: [...PLANNED, plannedTetrino(0.735)], tetrinoScout: { ...offer, selected: true, ratePer1000: 0.735 } } })
      : context({ plannedProducts: { source: 'plan', items: PLANNED, tetrinoScout: offer } });
    await openSheet({ request: makeRequest({ ctx }) });
    fireEvent.click(screen.getByRole('button', { name: 'Chinch bugs' }));
    fireEvent.change(screen.getByPlaceholderText(/Bugs you saw at the damaged edge/), { target: { value: '14 counted at the south damaged edge' } });
    fireEvent.click(screen.getByRole('button', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use this decision in the plan' }));
    // The plan's Talak, and now Tetrino.
    await screen.findByRole('tab', { name: 'Insecticide 2' });
    tapCard('Tetrino Insecticide');
    await analyze();
    await waitFor(() => expect(footerWarnings()).toEqual(['Update the plan with the recorded scouting decision. You can still complete.', 'No amount entered for Iron Plus.']));
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    // The record follows the final product list: Tetrino was removed, so it says not applied.
    expect(completeCalls().at(-1).body.lawnFast.tetrinoScout).toMatchObject({ target: 'chinch', tetrinoApplied: false });
  });

  test('a scout-only decision with Tetrino then added through Search records it as applied', async () => {
    const ctx = context({ plannedProducts: { source: 'plan', items: [], tetrinoScout: offer } });
    const catalog = CATALOG.map((product) => (product.id === P_TETRINO ? { ...product, service_lines: ['lawn'] } : product));
    await openSheet({ request: makeRequest({ ctx }), props: { catalog } });
    fireEvent.click(screen.getByRole('button', { name: 'Scout only' }));
    fireEvent.change(screen.getByPlaceholderText(/What you checked/), { target: { value: 'Checked damaged edges and roots; no current insects found' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record scout-only decision' }));
    await screen.findByText('Recorded');
    await addProductByName('Tetrino Insecticide');
    // The scout-only record does not cover the product: a warning, and the visit still completes.
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    expect(footerWarnings()).toEqual(['The recorded scout-only decision does not cover Tetrino. Record what you found, or take Tetrino off. You can still complete.']);
    await submit();
    expect(completeCalls().at(-1).body.lawnFast.tetrinoScout).toMatchObject({ target: 'none', tetrinoApplied: true });
  });

  test('a typed Tetrino amount over the high rate warns the same as the plan\'s high rate', async () => {
    const ctx = context({ plannedProducts: { source: 'plan', items: [], tetrinoScout: offer } });
    const catalog = CATALOG.map((product) => (product.id === P_TETRINO ? { ...product, service_lines: ['lawn'] } : product));
    await openSheet({ request: makeRequest({ ctx }), props: { catalog } });
    await addProductByName('Tetrino Insecticide');
    expect(footerWarnings()).toEqual(['Record the May insect scouting decision. You can still complete.']);
    typeAmount('Tetrino Insecticide', '12');
    expect(footerWarnings()).toEqual([
      'Record the May insect scouting decision. You can still complete.',
      'The high Tetrino rate needs high current chinch pressure recorded on this visit. You can still complete.',
    ]);
  });

  test('Complete waits while the scout decision is saving and the plan is read again', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const ctx = (path) => path.includes('tetrinoTarget=chinch')
      ? context({ plannedProducts: { source: 'plan', items: [...PLANNED, plannedTetrino(0.735)], tetrinoScout: { ...offer, selected: true, ratePer1000: 0.735 } } })
      : context({ plannedProducts: { source: 'plan', items: PLANNED, tetrinoScout: offer } });
    const base = makeRequest({ ctx });
    const request = vi.fn(async (path, options) => { if (path.includes('tetrinoTarget=chinch')) await gate; return base(path, options); });
    await openSheet({ request });
    await analyze();
    fireEvent.click(screen.getByRole('button', { name: 'Chinch bugs' }));
    fireEvent.change(screen.getByPlaceholderText(/Bugs you saw at the damaged edge/), { target: { value: '14 counted at the south damaged edge' } });
    fireEvent.click(screen.getByRole('button', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use this decision in the plan' }));
    await waitFor(() => expect(footerNote() || completeButton().textContent).toMatch(/Wait for the scout decision to save\./));
    expect(completeButton().disabled).toBe(true);
    release();
    await screen.findByRole('tab', { name: 'Insecticide 2' });
    await waitFor(() => expect(completeButton().disabled).toBe(false));
  });

  test('the high Tetrino rate without high chinch pressure recorded warns before Complete, which stays on; with the pressure recorded there is no warning', async () => {
    const high = { ...offer, selected: true, ratePer1000: 0.735 };
    const ctx = context({ plannedProducts: { source: 'plan', items: [...PLANNED, plannedTetrino(0.735)], tetrinoScout: high } });
    await openSheet({ request: makeRequest({ ctx }) });
    fireEvent.click(screen.getByRole('button', { name: 'Chinch bugs' }));
    fireEvent.change(screen.getByPlaceholderText(/Bugs you saw at the damaged edge/), { target: { value: '2 counted at the south damaged edge' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ordinary' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use this decision in the plan' }));
    await screen.findByText('Recorded');
    await analyze();
    await waitFor(() => expect(footerWarnings()).toEqual(['The high Tetrino rate needs high current chinch pressure recorded on this visit. You can still complete.', 'No amount entered for Iron Plus.']));
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'High' }));
    expect(footerWarnings()).toEqual(['Record the May insect scouting decision. You can still complete.', 'The high Tetrino rate needs high current chinch pressure recorded on this visit. You can still complete.', 'No amount entered for Iron Plus.']);
  });
});

describe('opening the sheet', () => {
  test('a visit whose plan offers the bermuda removal mix (the server answers ineligible, bermuda_removal) opens the full form once', async () => {
    const request = makeRequest({ ctx: context({ eligible: false, reason: 'bermuda_removal', needsFullForm: 'Bermuda removal mix this visit: use the full form' }) });
    const onFullForm = vi.fn();
    render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} onFullForm={onFullForm} />);
    await waitFor(() => expect(onFullForm).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('heading', { name: 'Lawn photos' })).toBeNull();
  });

  test('a visit the server calls ineligible is handed to the parent once, with no button on the sheet', async () => {
    const request = makeRequest({ ctx: context({ eligible: false, reason: 'has_companions' }) });
    const onFullForm = vi.fn();
    render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} onFullForm={onFullForm} />);
    await waitFor(() => expect(onFullForm).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('heading', { name: 'Lawn photos' })).toBeNull();
  });

  test.each([404, 409])('a %s on the context (gate off, visit gone) is handed to the parent', async (status) => {
    const request = makeRequest({ contextError: Object.assign(new Error('x'), { status }) });
    const onFullForm = vi.fn();
    render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} onFullForm={onFullForm} />);
    await waitFor(() => expect(onFullForm).toHaveBeenCalledTimes(1));
  });

  test('a failed read shows the error with Try again, and no way to a full form', async () => {
    const request = makeRequest({ contextError: Object.assign(new Error('Network down'), { status: 503 }) });
    const onFullForm = vi.fn();
    render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} onFullForm={onFullForm} />);
    await screen.findByText('Network down');
    expect(onFullForm).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /full form/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(request.mock.calls.filter(([path]) => path.split('?')[0].endsWith('/lawn-fast/context'))).toHaveLength(2));
  });

  // The Today page opens the sheet at the tap and reads the catalog meanwhile
  // (null until it arrives): the form, whose planned rows take units and stock
  // from it, waits for it.
  test('a catalog still being read holds the form, which opens once the catalog arrives', async () => {
    const request = makeRequest();
    const { rerender } = render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={null} onClose={() => {}} />);
    await screen.findByText('Loading the product list…');
    expect(screen.queryByRole('heading', { name: 'Lawn photos' })).toBeNull();
    rerender(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} />);
    await screen.findByRole('heading', { name: 'Lawn photos' });
  });

  test('a catalog that never came shows the parent\'s reason in place of the form', async () => {
    render(<FastCompleteLawnSheet service={SERVICE} request={makeRequest()} catalog={null} catalogError="Could not load the product list." onClose={() => {}} />);
    await screen.findByText('Could not load the product list.');
    expect(screen.queryByRole('heading', { name: 'Lawn photos' })).toBeNull();
  });

  // Today's off-route saved attempt: its row holds only the visit id and the
  // attempt's summary, so with no attempt left there is no fresh form to build.
  test('an off-route saved attempt\'s row with no attempt left shows a notice, never the form or the hand-off', async () => {
    const onFullForm = vi.fn();
    render(<FastCompleteLawnSheet service={{ id: 'svc-lawn', customerName: 'Saved completion', serviceType: 'Lawn visit', recoveryOnly: true }}
      request={makeRequest()} catalog={CATALOG} onClose={() => {}} onFullForm={onFullForm} />);
    await screen.findByText(/No saved completion is left for this visit/);
    // The eligible context arrives and changes nothing.
    await waitFor(() => expect(requests.some(({ path }) => path.split('?')[0].endsWith('/lawn-fast/context'))).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByRole('heading', { name: 'Lawn photos' })).toBeNull();
    expect(onFullForm).not.toHaveBeenCalled();
  });

  test('renders Undo / Edit and Send now when a recoveryOnly lawn visit has an active staged hold', async () => {
    const request = makeRequest({
      ctx: context({
        undoSend: {
          enabled: true,
          acceptNew: true,
          holdSeconds: 60,
          directAllowed: true,
          pending: {
            id: 'stg-lawn-recovery',
            status: 'pending',
            idempotencyKey: 'k-lawn-recovery',
            sendAfter: new Date(Date.now() + 45_000).toISOString(),
            submittedBody: { idempotencyKey: 'k-lawn-recovery', technicianNotes: 'Lawn recovery note' },
          },
        },
      }),
    });
    render(<FastCompleteLawnSheet service={{ id: 'svc-lawn', customerName: 'Saved completion', serviceType: 'Lawn visit', recoveryOnly: true }}
      request={request} catalog={CATALOG} onClose={() => {}} />);
    await screen.findByRole('button', { name: /^Undo$/ });
    expect(screen.getByRole('button', { name: /Send now/i })).toBeTruthy();
    expect(screen.queryByText(/No saved completion is left for this visit/)).toBeNull();
  });

  test('a visit that changed since the schedule loaded is named, not completed', async () => {
    const request = makeRequest({ ctx: context({ service: { ...VISIT, propertyId: 'prop-other' } }) });
    render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} />);
    await screen.findByText('This visit changed since your schedule loaded. Close and reopen it from the schedule.');
    expect(screen.queryByRole('heading', { name: 'Lawn photos' })).toBeNull();
  });
});

describe('the screen', () => {
  test('shows the note first, then the photos, then the products, and one Complete button (Phase 1 off by default)', async () => {
    await openSheet();
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Tell me about the visit', 'Lawn photos', 'Products', 'Treatment zone map']);
    expect(screen.queryByRole('region', { name: 'Tip, blog & zone map' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Quick visit notes' })).toBeNull();
    expect(document.querySelectorAll('.tech-visit-footer .tech-visit-complete')).toHaveLength(1);
    expect(screen.getByRole('dialog').querySelector('header h2').textContent).toBe('Complete service');
  });

  test('Phase 1 on (fastCompletePhase1: true): keeps optional extras visible without starter notes', async () => {
    await openSheet({ request: makeRequest({ ctx: { ...context(), fastCompletePhase1: true } }) });
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Tell me about the visit', 'Lawn photos', 'Products', 'Treatment zone map']);
    expect(screen.queryByRole('region', { name: 'Tip, blog & zone map' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Quick visit notes' })).toBeNull();
  });

  test('has no Full form button, watering preview or area box, and asks for none of them', async () => {
    const { request } = await openSheet();
    await analyze();
    expect(screen.queryByRole('button', { name: /full form/i })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Watering after this visit' })).toBeNull();
    // The server did not ask for a lawn length: no box.
    expect(screen.queryByText('Lawn length (inches)')).toBeNull();
    expect(screen.queryByPlaceholderText('e.g. 4')).toBeNull();
    expect(screen.queryByLabelText(/Area sprayed|Linear feet/)).toBeNull();
    expect(screen.queryByText(/Re-check last visit/)).toBeNull();
    expect(screen.queryByText('Photo findings')).toBeNull();
    expect(request.mock.calls.some(([path]) => /watering-preview/.test(path))).toBe(false);
    // The only button in the header without a Details handler: the X.
    expect(within(screen.getByRole('dialog').querySelector('header')).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Close']);
  });

  test('before adding photos: three quick slots, no score to enter, and nothing to confirm', async () => {
    await openSheet();
    expect(screen.getByTestId('lawn-shot-list')).toBeTruthy();
    expect(screen.getByTestId('lawn-shot-front').textContent).toMatch(/\S+/);
    expect(screen.queryByRole('button', { name: 'Analyze lawn' })).toBeNull();
    expect(screen.queryByLabelText(/score/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm photos' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add turf photos' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retake' })).toBeNull();
  });

  test('Confirm is ready with the Front photo alone; Close-up and Problem spot are optional', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    const input = await screen.findByLabelText('Add turf photos');
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    fireEvent.change(input, { target: { files: [new File(['a'], 'front.jpg', { type: 'image/jpeg' })] } });
    await screen.findByLabelText('Slot for photo 1');
    expect(screen.queryByTestId('lawn-shot-list-hint')).toBeNull();
    expect(completeButton().textContent).toBe('Confirm photos');
    // The bottom button is the only one that confirms.
    expect(screen.getAllByRole('button', { name: 'Confirm photos' })).toEqual([completeButton()]);
    expect(completeButton().disabled).toBe(false);
  });

  test('a Close-up alone still waits for the Front photo', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    const input = await screen.findByLabelText('Add turf photos');
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Add photo for Close-up' }));
    fireEvent.change(input, { target: { files: [new File(['b'], 'closeup.jpg', { type: 'image/jpeg' })] } });
    await screen.findByLabelText('Slot for photo 1');
    expect(completeButton().textContent).toBe('Add Front photo');
  });

  test('the photo list asks for Front, and offers Close-up and Problem spot', async () => {
    await openSheet();
    const slots = within(screen.getByTestId('lawn-shot-list')).getAllByRole('listitem');
    expect(slots.map((li) => li.getAttribute('data-testid'))).toEqual(['lawn-shot-front', 'lawn-shot-close_up', 'lawn-shot-trouble']);
    expect(slots.map((li) => li.querySelector('.font-medium').textContent)).toEqual(['FrontRequired', 'Close-up', 'Problem spot']);
    expect(screen.queryByText(/\/8/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Add photo for Close-up' })).toBeTruthy();
  });

  test('a photo with a hidden shot key (blade_crown) still shows once, counts, and satisfies Close-up', async () => {
    await openSheet();
    await addPhoto();
    fireEvent.change(screen.getByLabelText('Slot for photo 2'), { target: { value: 'blade_crown' } });
    expect(screen.getByLabelText('Slot for photo 2').value).toBe('blade_crown');
    expect(screen.getAllByRole('button', { name: /^Remove .+ photo$/ }).map((el) => el.getAttribute('aria-label'))).toEqual(['Remove Front photo', 'Remove Close-up photo']);
    await confirm();
    expect(requests.find((r) => r.path.endsWith('/lawn-assessment/assess')).body.photos[1].zone).toBe('blade_crown');
  });

  test('Confirm stores the photos and confirms with no score posted (scoringMode tech on assess)', async () => {
    await openSheet();
    await analyzeOnly();
    await confirm();
    expect(requests.find((r) => r.path.endsWith('/lawn-assessment/assess')).body.scoringMode).toBe('tech');
    expect(confirmCalls()).toHaveLength(1);
    expect(confirmCalls()[0].body).not.toHaveProperty('adjustedScores');
    expect(document.body.textContent).not.toMatch(/\d+\/100|Density|Weed control|Condition score/);
  });

  test('Retake is offered once the photos are confirmed. It clears them, and Complete says Add Front photo', async () => {
    await openSheet();
    await analyzeOnly();
    expect(screen.queryByRole('button', { name: 'Retake' })).toBeNull();
    await confirm();
    fireEvent.click(screen.getByRole('button', { name: 'Retake' }));
    await screen.findByTestId('lawn-shot-list');
    expect(completeButton().textContent).toBe('Add Front photo');
  });
});

describe('what Complete says while it is off', () => {
  test('Add Front photo, Confirm photos, then Send and finish; one thing at a time, in the button', async () => {
    await openSheet();
    expect(completeButton().textContent).toBe('Add Front photo');
    await addPhoto();
    await waitFor(() => expect(completeButton().textContent).toBe('Confirm photos'));
    expect(completeButton().disabled).toBe(false);
    await confirm();
    await waitFor(() => expect(completeButton().textContent).toBe('Send and finish'));
    expect(completeButton().disabled).toBe(false);
    // Iron Plus is planned with no amount: said, and Complete stays on until it is entered or not.
    expect(footerNote()).toBe('No amount entered for Iron Plus.');
    typeAmount('Iron Plus', '6');
    expect(footerNote()).toBe('');
  });

  test('the bar confirms in one click (assess scoringMode tech + confirm), and Complete comes after', async () => {
    await openSheet();
    await analyzeOnly();
    await waitFor(() => expect(completeButton().textContent).toBe('Confirm photos'));
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(completeButton());
    await screen.findByText('Photos confirmed');
    const assessCalls = requests.filter((r) => r.path.endsWith('/lawn-assessment/assess'));
    expect(assessCalls).toHaveLength(1);
    expect(assessCalls[0].body).toEqual({
      customerId: 'cust-1',
      serviceId: 'svc-lawn',
      scoringMode: 'tech',
      photos: [
        { data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'front' },
        { data: 'cGhvdG8=', mimeType: 'image/jpeg', zone: 'close_up' },
      ],
      turfHeightIn: null,
      technicianNotes: '',
    });
    expect(confirmCalls()).toHaveLength(1);
    expect(confirmCalls()[0].body).toEqual({
      assessmentId: 'assessment-1',
      reviewedFindings: [{ finding_id: 'f-1', keep: true, name: null, tech_note: null }],
      addedDetails: [],
    });
    expect(completeCalls()).toHaveLength(0);
    await waitFor(() => expect(completeButton().textContent).toBe('Send and finish'));
    await submit();
    expect(completeCalls()[0].body.lawnAssessmentId).toBe('assessment-1');
  });

  test('while it confirms the bar shows the busy text and is off, and a confirm that leaves it unconfirmed still blocks Complete', async () => {
    let finish;
    confirmAnswer = new Promise((resolve) => { finish = resolve; });
    await openSheet();
    await analyzeOnly();
    await waitFor(() => expect(completeButton().textContent).toBe('Confirm photos'));
    fireEvent.click(completeButton());
    await waitFor(() => expect(completeButton().textContent).toBe('Confirming...'));
    expect(completeButton().disabled).toBe(true);
    await act(async () => { finish({ success: true, confirmed: false, assessment: ASSESSED, visitAssessment: REVIEW }); });
    await waitFor(() => expect(completeButton().textContent).toBe('Confirm photos'));
    fireEvent.click(completeButton());
    await waitFor(() => expect(confirmCalls()).toHaveLength(2));
    expect(completeCalls()).toHaveLength(0);
  });

  test('while the Front photo is missing the bottom button opens the camera roll', async () => {
    await openSheet();
    const input = await screen.findByLabelText('Add turf photos');
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    const open = vi.spyOn(input, 'click');
    expect(completeButton().textContent).toBe('Add Front photo');
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(completeButton());
    expect(open).toHaveBeenCalledTimes(1);
    expect(completeCalls()).toHaveLength(0);
    expect(completeCalls()).toHaveLength(0);
  });

  test('with no products on, Add the products applied; adding one turns it on', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    await analyze();
    await waitFor(() => expect(completeButton().textContent).toBe('Products applied required'));
    expect(completeButton().disabled).toBe(true);
    await addProductByName('Iron Plus');
    await waitFor(() => expect(completeButton().textContent).toBe('Send and finish'));
    expect(completeButton().disabled).toBe(false);
  });

  test('removing every planned product asks for the products again', async () => {
    await openSheet();
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    tapCard('Talak 7.9%');
    tapCard('Iron Plus');
    await waitFor(() => expect(completeButton().textContent).toBe('Products applied required'));
  });
});

describe('Confirm assessment, then Complete', () => {
  test('Confirm sends the default keep-all review; Complete then sends the confirmed id', async () => {
    await openSheet();
    await analyzeAndComplete();
    expect(confirmCalls()).toHaveLength(1);
    expect(confirmCalls()[0].body).toEqual({
      assessmentId: 'assessment-1',
      reviewedFindings: [{ finding_id: 'f-1', keep: true, name: null, tech_note: null }],
      addedDetails: [],
    });
    expect(completeCalls()[0].body.lawnAssessmentId).toBe('assessment-1');
    const order = requests.map((r) => r.path).filter((path) => /\/lawn-assessment\/confirm$|\/complete$/.test(path));
    expect(order).toEqual(['/admin/lawn-assessment/confirm', '/admin/dispatch/svc-lawn/complete']);
  });

  test('a failed confirm shows the error, leaves Complete off, and Confirm can be tapped again', async () => {
    confirmAnswer = Object.assign(new Error('Could not save the photos'), { status: 500 });
    await openSheet();
    await analyzeOnly();
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm photos' })[0]);
    await screen.findByText('Could not save the photos');
    await waitFor(() => expect(completeButton().textContent).toBe('Confirm photos'));
    // The bar's Confirm can try again; it is still no completion.
    expect(completeButton().disabled).toBe(false);
    expect(completeCalls()).toHaveLength(0);
  });

  test('a confirm that leaves the assessment unconfirmed says why and Complete stays off', async () => {
    confirmAnswer = { success: true, confirmed: false, assessment: ASSESSED, visitAssessment: REVIEW };
    await openSheet();
    await analyzeOnly();
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm photos' })[0]);
    await screen.findByText('The photos were not confirmed. Try again.');
    await waitFor(() => expect(completeButton().textContent).toBe('Confirm photos'));
    expect(completeCalls()).toHaveLength(0);
  });

  test('a visit that already has a confirmed assessment completes without confirming', async () => {
    lookup = { shotListEnabled: true, assessment: { ...ASSESSED, confirmed_by_tech: true }, visitAssessment: REVIEW };
    await openSheet({ request: makeRequest({ ctx: context({ assessment: { exists: true, id: 'assessment-1', confirmed: true, unusableReason: null } }) }) });
    await screen.findByText('Photos confirmed');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(confirmCalls()).toHaveLength(0);
    expect(requests.some((r) => r.path.endsWith('/lawn-assessment/assess'))).toBe(false);
    expect(completeCalls()[0].body.lawnAssessmentId).toBe('assessment-1');
  });

  test('a confirmed assessment the report would reject (another property) does not count until redone', async () => {
    lookup = { shotListEnabled: true, assessment: { ...ASSESSED, confirmed_by_tech: true }, visitAssessment: REVIEW };
    await openSheet({ request: makeRequest({ ctx: context({ assessment: { exists: true, id: 'assessment-1', confirmed: false, unusableReason: 'property_scope' } }) }) });
    await screen.findByText('Photos confirmed');
    await waitFor(() => expect(footerNote()).toBe('This lawn check was made for a different property than this visit. Retake the photos, then analyze and confirm again.'));
    expect(completeButton().disabled).toBe(true);
  });

  test('the property-check wording differs from the property-scope wording', async () => {
    lookup = { shotListEnabled: true, assessment: { ...ASSESSED, confirmed_by_tech: true }, visitAssessment: REVIEW };
    await openSheet({ request: makeRequest({ ctx: context({ assessment: { exists: true, id: 'assessment-1', confirmed: true, unusableReason: 'property_check_failed' } }) }) });
    await waitFor(() => expect(footerNote()).toBe('We could not check this lawn assessment against this visit. Try again, or retake the photos and confirm again.'));
  });
});

describe('a confirmed assessment when the detail lookup fails', () => {
  const confirmedContext = (assessment = {}) => context({ assessment: { exists: true, id: 'assessment-ctx', confirmed: true, unusableReason: null, ...assessment } });

  test('the context\'s confirmed id stands, so Complete stays on and sends it without confirming', async () => {
    lookup = new Error('lookup down');
    await openSheet({ request: makeRequest({ ctx: confirmedContext() }) });
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(completeCalls()[0].body.lawnAssessmentId).toBe('assessment-ctx');
    expect(confirmCalls()).toHaveLength(0);
  });

  test('a retake that starts (a new photo) ends it; the new assessment is confirmed, then Complete sends its id', async () => {
    lookup = new Error('lookup down');
    await openSheet({ request: makeRequest({ ctx: confirmedContext() }) });
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    const input = screen.getByLabelText('Add turf photos');
    await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
    fireEvent.change(input, { target: { files: [new File(['a'], 'front.jpg', { type: 'image/jpeg' }), new File(['b'], 'closeup.jpg', { type: 'image/jpeg' })] } });
    await screen.findByLabelText('Slot for photo 2');
    await waitFor(() => expect(completeButton().textContent).toBe('Confirm photos'));
    await confirm();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(confirmCalls()).toHaveLength(1);
    expect(completeCalls()[0].body.lawnAssessmentId).toBe('assessment-1');
  });

  test.each([
    ['unusable (another property)', { confirmed: true, unusableReason: 'property_scope' }],
    ['unusable (check failed)', { confirmed: true, unusableReason: 'property_check_failed' }],
    ['not confirmed', { confirmed: false }],
  ])('is never used when the context says %s', async (_label, assessment) => {
    lookup = new Error('lookup down');
    await openSheet({ request: makeRequest({ ctx: confirmedContext(assessment) }) });
    await waitFor(() => expect(completeButton().textContent).toBe('Add Front photo'));
    expect(completeCalls()).toHaveLength(0);
  });

  test('a lookup that succeeds with no assessment does not fall back to the context\'s id', async () => {
    lookup = { shotListEnabled: true, assessment: null };
    await openSheet({ request: makeRequest({ ctx: confirmedContext() }) });
    await waitFor(() => expect(completeButton().textContent).toBe('Add Front photo'));
  });
});

describe('products', () => {
  test('a recurring visit opens with the plan\'s products on: each card says its amount, its tab counts it, and there is no list of them', async () => {
    await openSheet();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Dyes', 'Fertilizer 1', 'Fungicide', 'Herbicide', 'Insecticide 1', 'Micros', 'Soil']);
    expect(cardAmount('Talak 7.9%')).toBe('6.4 fl oz');
    // The plan had no quantity for this one: never invented.
    expect(cardAmount('Iron Plus')).toBe('How much?');
    expect(screen.queryByText('On this visit')).toBeNull();
    // How the plan's own products go down is the plan's: it is not asked.
    expect(howSelect('Talak 7.9%')).toBeNull();
    expect(howSelect('Iron Plus')).toBeNull();
  });

  test('no area box and no rate box', async () => {
    await openSheet();
    expect(screen.queryByLabelText(/Area sprayed|Linear feet/)).toBeNull();
    expect(screen.queryByLabelText(/ rate$/)).toBeNull();
    expect(screen.queryByLabelText(/label max/)).toBeNull();
  });

  test('an added product\'s method is one dropdown of the ways that fit the product, no chips and no More methods box', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    await addProductByName('Talak 7.9%');
    await addProductByName('Iron Plus');
    expect(methodsOf('Iron Plus')).toEqual(['Broadcast spray']);
    expect(methodsOf('Talak 7.9%')).toEqual(['Spot treatment', 'Broadcast spray']);
    expect(screen.queryByRole('group', { name: 'How' })).toBeNull();
    expect(screen.queryByLabelText('More methods for Talak 7.9%')).toBeNull();
    expect(screen.queryByText('Perimeter spray? Use Full form.')).toBeNull();
  });

  describe('granular method default', () => {
    const arena = { id: 'aaaaaaaa-0000-4000-8000-0000000000a1', name: 'Arena 0.25G', category: 'insecticide', formulation: 'granular' };
    const ctxWith = () => context({
      plannedProducts: { source: 'plan', items: [
        { productId: arena.id, name: arena.name, applicationMethod: 'broadcast_spray', amount: 8, amountUnit: 'lb' },
        PLANNED[0],
      ] },
    });
    const open = () => openSheet({ request: makeRequest({ ctx: ctxWith() }), props: { catalog: [...CATALOG, arena] } });

    test('a granular product starts on Granular broadcast even when the plan carries a spray method; a spray product keeps it', async () => {
      await open();
      await analyzeAndComplete();
      expect(completeCalls()[0].body.products.map((p) => p.applicationMethod)).toEqual(['granular_broadcast', 'broadcast_spray']);
    });
  });

  test('an older context with no methods still offers the common ones that fit', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME({ methods: undefined }) }) });
    await addProductByName('Talak 7.9%');
    expect(methodsOf('Talak 7.9%')).toEqual(['Spot treatment', 'Broadcast spray']);
  });

  test('a catalog rate unit spelled with a space ("fl oz/1000sf") still figures, and the rate rides the record as fl_oz', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: [{ ...CATALOG[0], default_rate_per_1000: 2, default_unit: 'fl oz/1000sf' }] } });
    await addProductByName('Talak 7.9%');
    expect(cardAmount('Talak 7.9%')).toBe('10 fl oz');
    await analyze();
    await submit();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ totalAmount: 10, amountUnit: 'fl_oz', rate: 2, rateUnit: 'fl_oz' });
  });

  // ── the figured amount (owner 2026-10-05: nobody types one on a fast complete) ──
  const RATED = [{ ...CATALOG[0], default_rate_per_1000: 2, default_unit: 'fl_oz/1000sf' }, CATALOG[1], { ...CATALOG[2], default_rate_per_1000: 3, default_unit: 'lb' }];

  test('an added sprayed product is figured from the catalog rate per 1,000 sq ft on the whole lawn, says so, and sends that amount with no rate keys', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: RATED } });
    await addProductByName('Talak 7.9%');
    // 2 fl oz per 1,000 on the 5,000 sq ft lawn.
    expect(cardAmount('Talak 7.9%')).toBe('10 fl oz');
    await analyze();
    await submit();
    const sent = completeCalls()[0].body.products.find((p) => p.productId === P_TALAK);
    // The rate it was figured from is on the record (annual-limit checks sum it), in its base unit.
    expect(sent).toMatchObject({ applicationMethod: 'broadcast_spray', totalAmount: 10, amountUnit: 'fl_oz', areaValue: 5000, areaUnit: 'sqft', rate: 2, rateUnit: 'fl_oz' });
  });

  test('a product added by hand is figured from the rate it was mixed at on this visit, before the catalog rate', async () => {
    keepVisitRates(VISIT.id, { [P_TALAK]: { label: 'High', amount: 3, unit: 'fl oz', per: '1000', carrier: 2 } }, true);
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: RATED } });
    await addProductByName('Talak 7.9%');
    expect(cardAmount('Talak 7.9%')).toBe('15 fl oz');
    await analyze();
    await submit();
    expect(completeCalls()[0].body.products.find((p) => p.productId === P_TALAK)).toMatchObject({ totalAmount: 15, rate: 3, rateUnit: 'fl_oz' });
  });

  test('a product listed per acre is figured per 1,000 sq ft, at the rate it was mixed at when the visit has one', async () => {
    const perAcre = [{ ...CATALOG[0], default_rate_per_1000: 43.56, default_unit: 'fl_oz/acre' }, ...CATALOG.slice(1)];
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: perAcre } });
    await addProductByName('Talak 7.9%');
    // 43.56 fl oz an acre is 1 per 1,000 sq ft, on 5,000 sq ft.
    expect(cardAmount('Talak 7.9%')).toBe('5 fl oz');
    cleanup();
    localStorage.clear();
    keepVisitRates(VISIT.id, { [P_TALAK]: { label: 'High', amount: 3, unit: 'fl oz', per: '1000', carrier: 2 } }, true);
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: perAcre } });
    await addProductByName('Talak 7.9%');
    expect(cardAmount('Talak 7.9%')).toBe('15 fl oz');
  });

  test('a granular product is figured in its dry unit, and a small liquid dose in fl oz', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: RATED } });
    await addProductByName('Green Granules');
    expect(cardAmount('Green Granules')).toBe('15 lb');
    // 0.1 fl oz per 1,000 on 5,000 sq ft is half a fluid ounce.
    cleanup();
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: [{ ...RATED[0], default_rate_per_1000: 0.1 }] } });
    await addProductByName('Talak 7.9%');
    expect(cardAmount('Talak 7.9%')).toBe('0.5 fl oz');
    await analyze();
    await submit();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ totalAmount: 0.5, amountUnit: 'fl_oz' });
  });

  test('a granule shows its spreader dial for the pounds going down, and none for another rate', async () => {
    const dial = [{ lbPer1000: 2.3, dial: '9½', walkFt: null }, { lbPer1000: 3, dial: '10½', walkFt: 8 }];
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: RATED.map((product) => (product.name === 'Green Granules' ? { ...product, dial_rates: dial } : product)) } });
    await addProductByName('Green Granules');
    expect(amountBlock('Green Granules').textContent).toContain('3 lb per 1,000 sq ft · Dial 10½, walk 8 ft apart');
    // Another setting on the same lawn: the pounds and the square feet stand apart, and the rate is what they come to.
    fireEvent.click(screen.getByRole('switch', { name: 'Different rate: Green Granules' }));
    typeAmount('Green Granules', '11.5');
    expect(sqftTreated('Green Granules').value).toBe('5000');
    expect(amountBlock('Green Granules').textContent).toContain('2.3 lb per 1,000 sq ft · Dial 9½');
    typeAmount('Green Granules', '25');
    expect(amountBlock('Green Granules').textContent).not.toContain('Dial');
    await analyzeAndComplete();
    // Nobody typed the lawn's own size.
    expect(completeCalls()[0].body.products[0]).toMatchObject({ productId: P_GRANULE, totalAmount: 25, areaValue: 5000, sprayEntry: { entered: 'mix', typed: ['amount'] } });
  });

  test('a small dry dose is the same whichever number it was entered by', async () => {
    const dry = { ...CATALOG[0], name: 'Dry Fungicide WG', category: 'fungicide', formulation: 'WG', default_rate_per_1000: 0.028, default_unit: 'oz', use_site_rates: [{ serviceLines: ['lawn'], carrierGalPer1000: 2 }] };
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: [dry] } });
    await addProductByName('Dry Fungicide WG');
    fireEvent.change(sqftTreated('Dry Fungicide WG'), { target: { value: '250' } });
    const byFeet = cardAmount('Dry Fungicide WG');
    fireEvent.click(within(screen.getByRole('group', { name: /^Gallons sprayed/ })).getByRole('button', { name: '½' }));
    expect(cardAmount('Dry Fungicide WG')).toBe(byFeet);
    fireEvent.change(sqftTreated('Dry Fungicide WG'), { target: { value: '125' } });
    expect(cardAmount('Dry Fungicide WG')).not.toBe('How much?');
  });

  test('Different rate on and off again with nothing entered keeps the plan\'s own pounds, not the catalog\'s', async () => {
    await openSheet({ request: makeRequest({ ctx: plannedOne('granular_broadcast', { productId: P_GRANULE, name: 'Green Granules', amount: 20, amountUnit: 'lb' }) }), props: { catalog: RATED } });
    const was = cardAmount('Green Granules');
    const box = () => screen.getByRole('switch', { name: 'Different rate: Green Granules' });
    fireEvent.click(box());
    fireEvent.click(box());
    expect([was, cardAmount('Green Granules')]).toEqual(['20 lb', '20 lb']);
  });

  test('a tiny liquid dose is rounded once, to the record\'s precision, and still recorded (never zeroed by a two-decimal pre-round)', async () => {
    // 0.0008 fl oz per 1,000 on 5,000 sq ft is 0.004 fl oz: no spoon reading
    // (not an eighth of a teaspoon), so it stays in fl oz at three decimals.
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: [{ ...RATED[0], default_rate_per_1000: 0.0008 }] } });
    await addProductByName('Talak 7.9%');
    expect(cardAmount('Talak 7.9%')).toBe('0.004 fl oz');
    await analyze();
    await submit();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ totalAmount: 0.004, amountUnit: 'fl_oz', rate: 0.0008, rateUnit: 'fl_oz' });
  });

  test('without the spot rules, a product moved to Spot treatment has no area, so nothing is figured and its card asks again', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: RATED } });
    await addProductByName('Talak 7.9%');
    pickMethod('Talak 7.9%', 'Spot treatment');
    expect(cardAmount('Talak 7.9%')).toBe('How much?');
    pickMethod('Talak 7.9%', 'Broadcast spray');
    expect(cardAmount('Talak 7.9%')).toBe('10 fl oz');
  });

  test('with the spot rules, a product with no water rate of its own goes by the usual 2 gallons per 1,000 sq ft, at its rate on the whole lawn until the tech types an amount', async () => {
    await openSheet({ request: makeRequest({ ctx: context({ spotRules: true, lawnReportFacts: true, plannedProducts: { source: 'plan', items: [], month: 10 } }) }), props: { catalog: RATED } });
    await addProductByName('Talak 7.9%');
    expect(cardAmount('Talak 7.9%')).toBe('10 fl oz');
    pickMethod('Talak 7.9%', 'Spot treatment');
    expect(screen.queryByLabelText(AREA_LABEL)).toBeNull();
    expect(within(screen.getByRole('group', { name: 'Gallons sprayed' })).getByRole('button', { name: '10' }).getAttribute('aria-pressed')).toBe('true');
    expect(cardAmount('Talak 7.9%')).toBe('10 fl oz');
    typeAmount('Talak 7.9%', '1');
    await analyzeAndComplete();
    const sent = completeCalls()[0].body;
    expect(sent.products.find((p) => p.productId === P_TALAK)).toMatchObject({ applicationMethod: 'spot_treatment', totalAmount: 1 });
    expect(sent.lawnFast).not.toHaveProperty('spotAreas');
  });

  const MOUND_CATALOG = [{ ...RATED[0], default_rate_per_1000: 0.125, default_unit: 'fl_oz/gal', use_site_rates: [{ serviceLines: ['lawn'], carrierGalPer1000: 4 }] }, ...RATED.slice(1)];
  const openMounds = async (item = {}) => {
    await openSheet({
      request: makeRequest({ ctx: context({ spotRules: true, lawnReportFacts: true, plannedProducts: { source: 'plan', month: 10, items: [
        { productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'spot_treatment', amount: null, amountUnit: null, flOzPerMound: 1, ...item },
      ] } }) }),
      props: { catalog: MOUND_CATALOG },
    });
    expect(cardAmount('Talak 7.9%')).toBe('How much?'); // opens its section
  };
  const typeMounds = (value) => fireEvent.change(screen.getByLabelText('Fire ant mounds'), { target: { value } });
  const sentTalak = () => completeCalls()[0].body.products.find((p) => p.productId === P_TALAK);

  test('fire ant mounds are counted: each records its own ounces, whatever water it took, and no gallons or square feet', async () => {
    await openMounds();
    expect(screen.queryByRole('group', { name: 'Gallons sprayed' })).toBeNull();
    expect(screen.queryByLabelText(AREA_LABEL)).toBeNull();
    typeMounds('3');
    expect(cardAmount('Talak 7.9%')).toBe('3 fl oz');
    await analyzeAndComplete();
    expect(sentTalak()).toMatchObject({ applicationMethod: 'spot_treatment', totalAmount: 3, amountUnit: 'fl_oz' });
    expect(sentTalak().areaValue ?? null).toBeNull();
    expect(sentTalak().sprayedGallons ?? null).toBeNull();
    expect(sentTalak().sprayEntry).toEqual({ entered: 'amount', typed: ['amount'] });
  });

  test('an amount typed by hand takes the place of the mounds', async () => {
    await openMounds();
    typeMounds('3');
    typeAmount('Talak 7.9%', '2.5');
    expect(screen.getByLabelText('Fire ant mounds').value).toBe('');
    expect(cardAmount('Talak 7.9%')).toBe('2.5 fl oz');
  });

  test('where the month has a rate for crickets too, the gallons stand until mounds are entered, and come back without them', async () => {
    await openMounds({ ratePer1000: 0.5, rateUnit: 'fl oz', carrierGalPer1000: 2 });
    const two = () => within(screen.getByRole('group', { name: 'Gallons sprayed' })).getByRole('button', { name: '2' });
    fireEvent.click(two());
    expect(cardAmount('Talak 7.9%')).toBe('0.5 fl oz');
    typeMounds('2');
    expect(cardAmount('Talak 7.9%')).toBe('2 fl oz');
    expect(screen.queryByRole('group', { name: 'Gallons sprayed' })).toBeNull();
    typeMounds('');
    expect(cardAmount('Talak 7.9%')).toBe('How much?');
    fireEvent.click(two());
    expect(cardAmount('Talak 7.9%')).toBe('0.5 fl oz');
  });

  const openGrubs = (spotTargets) => openSheet({
    request: makeRequest({ ctx: context({ spotRules: true, lawnReportFacts: true, spotTargets, plannedProducts: { source: 'plan', month: 6, items: [
      { productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'spot_treatment', amount: null, amountUnit: null, ratePer1000: 0.2, rateUnit: 'fl oz', carrierGalPer1000: 4, grubRatePer1000: 0.3 },
    ] } }) }),
    props: { catalog: RATED },
  });
  const grubs = () => screen.getByRole('switch', { name: 'Talak 7.9% on grubs' });
  const fourGallons = () => fireEvent.click(within(screen.getByRole('group', { name: 'Gallons sprayed' })).getByRole('button', { name: '4' }));

  test('a product with a rate of its own for grubs goes by the pest: chinch bugs until the switch is on, and back', async () => {
    await openGrubs();
    expect(cardAmount('Talak 7.9%')).toBe('How much?');
    fourGallons();
    expect(cardAmount('Talak 7.9%')).toBe('0.2 fl oz');
    fireEvent.click(grubs());
    expect(cardAmount('Talak 7.9%')).toBe('0.3 fl oz');
    fireEvent.click(grubs());
    expect(cardAmount('Talak 7.9%')).toBe('0.2 fl oz');
  });

  test('a grub spray is recorded at the grub rate and for white grubs, whatever strength the mix sheet was left at', async () => {
    keepVisitRates(VISIT.id, { [P_TALAK]: { label: 'Low', amount: 0.2, unit: 'fl oz', per: '1000', carrier: 4 } }, true);
    await openGrubs({ v: 1, fungicide: [], insecticide: ['White grubs', 'Southern chinch bugs'] });
    expect(cardAmount('Talak 7.9%')).toBe('How much?');
    fourGallons();
    fireEvent.click(grubs());
    await analyzeAndComplete();
    expect(sentTalak()).toMatchObject({ totalAmount: 0.3, amountUnit: 'fl_oz', rate: 0.3, rateUnit: 'fl_oz', targets: ['White grubs'] });
  });

  test('an amount the tech clears stays empty: the figured one does not come back, and the row is recorded without one', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: RATED } });
    await addProductByName('Talak 7.9%');
    expect(cardAmount('Talak 7.9%')).toBe('10 fl oz');
    typeAmount('Talak 7.9%', '12');
    typeAmount('Talak 7.9%', '');
    expect(cardAmount('Talak 7.9%')).toBe('How much?');
    // The box stays open to enter another.
    expect(amountField('Talak 7.9%').value).toBe('');
    await analyze();
    await submit();
    const sent = completeCalls()[0].body.products[0];
    expect(sent.totalAmount).toBeUndefined();
    expect(sent.amountUnit).toBeUndefined();
    expect(sent.rate).toBeUndefined();
  });

  test('an amount the tech types wins over the figured one and survives a method change', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: RATED } });
    await addProductByName('Talak 7.9%');
    typeAmount('Talak 7.9%', '12');
    expect(within(amountBlock('Talak 7.9%')).getByText('2.4 fl oz per 1,000 sq ft on 5,000')).toBeTruthy();
    pickMethod('Talak 7.9%', 'Spot treatment');
    expect(cardAmount('Talak 7.9%')).toBe('12 fl oz');
    await analyze();
    await submit();
    const typed = completeCalls()[0].body.products[0];
    expect(typed).toMatchObject({ applicationMethod: 'spot_treatment', totalAmount: 12, amountUnit: 'fl_oz' });
    expect(typed.rate).toBeUndefined();
  });

  test('a planned product with no plan quantity is figured on the plan\'s own area; one with a quantity keeps the plan\'s', async () => {
    const ctx = context({ plannedProducts: { source: 'plan', items: [
      { productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'broadcast_spray', amount: 6.4, amountUnit: 'fl_oz', treatedSqft: 6000, areaUnit: 'sqft' },
      { productId: P_IRON, name: 'Iron Plus', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'fl_oz', treatedSqft: 1500, areaUnit: 'sqft' },
    ] } });
    const catalog = [RATED[0], { ...CATALOG[1], default_rate_per_1000: 4, default_unit: 'fl_oz' }, RATED[2]];
    await openSheet({ request: makeRequest({ ctx }), props: { catalog } });
    // The plan's 6.4 stands, not 2 x 6 = 12.
    expect(cardAmount('Talak 7.9%')).toBe('6.4 fl oz');
    // 4 fl oz per 1,000 on the plan's 1,500 sq ft spot area.
    expect(cardAmount('Iron Plus')).toBe('6 fl oz');
  });

  test('a planned row the plan gave a rate but no quantity for records the rate it was figured from, not the plan\'s', async () => {
    // The plan's rate (1 fl oz) and no amount; the catalog says 2 fl oz per 1,000 on the plan's 6,000 sq ft.
    const ctx = plannedOne('broadcast_spray', { amount: null, treatedSqft: 6000, areaUnit: 'sqft', ratePer1000: 1, rateUnit: 'fl_oz' });
    await openSheet({ request: makeRequest({ ctx }), props: { catalog: RATED } });
    expect(cardAmount('Talak 7.9%')).toBe('12 fl oz');
    await analyze();
    await submit();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ totalAmount: 12, amountUnit: 'fl_oz', rate: 2, rateUnit: 'fl_oz', areaValue: 6000 });
  });

  test.each([
    ['a per-gallon rate', { default_rate_per_1000: 2, default_unit: 'fl_oz/gal' }],
    ['a rate in mL', { default_rate_per_1000: 2, default_unit: 'ml' }],
    ['no catalog rate', {}],
  ])('%s figures nothing: its card asks how much', async (_label, fields) => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: [{ ...CATALOG[0], ...fields }] } });
    await addProductByName('Talak 7.9%');
    expect(cardAmount('Talak 7.9%')).toBe('How much?');
    // With no rate there are no gallons to work it out from: its amount box is there.
    expect(screen.queryByRole('group', { name: /^Gallons/ })).toBeNull();
    expect(amountField('Talak 7.9%').value).toBe('');
  });

  test('a method past the common three is sent as is (a drench the catalog sets on the product)', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog: [{ ...CATALOG[0], application_method: 'soil_drench' }, ...CATALOG.slice(1)] } });
    await addProductByName('Talak 7.9%');
    pickMethod('Talak 7.9%', 'Soil drench');
    expect(pressedMethod('Talak 7.9%')).toBe('Soil drench');
    await analyze();
    await submit();
    expect(completeCalls()[0].body.products.find((p) => p.productId === P_TALAK)).toMatchObject({ applicationMethod: 'soil_drench' });
  });

  test('a visit with no planned products shows the inline search and no empty-state text', async () => {
    const request = makeRequest({ ctx: ONE_TIME() });
    await openSheet({ request });
    expect(screen.queryByRole('group', { name: 'Talak 7.9%' })).toBeNull();
    expect(screen.queryByText(/No products yet/)).toBeNull();
    expect(screen.getByLabelText('Search products').placeholder).toBe('Products');
    expect(screen.queryByRole('button', { name: '+ Other product' })).toBeNull();
    expect(request.mock.calls.some(([path]) => path.includes('/treatment-plans/'))).toBe(false);
    await analyze();
    // The button reads "Confirming..." until the block's progress report reaches the sheet, one render after "Assessment confirmed".
    await waitFor(() => expect(completeButton().textContent).toBe('Products applied required'));
  });

  test('the search sits in the Products section: typing filters the catalog in place and one tap adds the row, with no sheet opened', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    const box = screen.getByLabelText('Search products');
    expect(screen.queryByRole('dialog', { name: 'Add a product' })).toBeNull();
    // Nothing is listed until the tech types.
    expect(screen.queryByRole('button', { name: /Green Granules/ })).toBeNull();
    fireEvent.change(box, { target: { value: 'granul' } });
    expect(screen.queryByRole('button', { name: /Iron Plus/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Green Granules/ }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: 'Add a product' })).toBeNull();
    // The box clears for the next product, and the added one is marked as on the sheet.
    expect(box.value).toBe('');
    fireEvent.change(box, { target: { value: 'granul' } });
    const match = within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /Green Granules/ });
    expect(match.disabled).toBe(true);
    expect(match.textContent).toMatch(/Already on the sheet/);
  });

  test('matches that appear are scrolled into view (nearest), so they are not left under the bar; no match scrolls nothing', async () => {
    // jsdom has no scrollIntoView; the picker guards for that and calls it where it exists.
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
      const box = screen.getByLabelText('Search products');
      fireEvent.change(box, { target: { value: 'zzzz' } });
      expect(screen.getByText('No products match.')).toBeTruthy();
      expect(scrollIntoView).not.toHaveBeenCalled();
      fireEvent.change(box, { target: { value: 'granul' } });
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      expect(scrollIntoView.mock.instances[0]).toBe(screen.getByRole('group', { name: 'Matching products' }));
    } finally {
      delete Element.prototype.scrollIntoView;
    }
  });

  test('a search with no match says so', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'zzzz' } });
    expect(screen.getByText('No products match.')).toBeTruthy();
  });

  test('with no catalog to pick from, + Other product hands the visit to the full form instead of doing nothing', async () => {
    const onFullForm = vi.fn();
    render(<FastCompleteLawnSheet service={SERVICE} request={makeRequest({ ctx: ONE_TIME() })} catalog={[]} onClose={() => {}} onFullForm={onFullForm} />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Other product' }));
    expect(onFullForm).toHaveBeenCalledTimes(1);
  });

  test('an amount is typed with nothing to open; it is recorded and stands when the lawn size changes', async () => {
    await openSheet();
    expect(amountField('Talak 7.9%').value).toBe('6.4');
    typeAmount('Talak 7.9%', '9');
    fireEvent.change(lawnSizeBox(), { target: { value: '10000' } });
    expect(cardAmount('Talak 7.9%')).toBe('9 fl oz');
    await analyzeAndComplete();
    const sent = completeCalls()[0].body.products[0];
    // 9 fl oz at the plan's 1.07 per 1,000 sq ft.
    expect(sent).toMatchObject({ productId: P_TALAK, totalAmount: 9, amountUnit: 'fl_oz', areaValue: 8411, sprayEntry: { entered: 'amount', typed: ['amount'], estimatedSqft: 8411 } });
    expect(sent.rate).toBeUndefined();
  });

  test('square feet typed for a planned spray take the plan\'s amount and area down with them, and only its own', async () => {
    await openSheet();
    expect(sqftTreated('Talak 7.9%').value).toBe('6000');
    fireEvent.change(sqftTreated('Talak 7.9%'), { target: { value: '1500' } });
    expect(cardAmount('Talak 7.9%')).toBe('1.6 fl oz');
    await analyzeAndComplete();
    const [talak, iron] = completeCalls()[0].body.products;
    expect(talak).toMatchObject({ totalAmount: 1.6, amountUnit: 'fl_oz', areaValue: 1500, areaUnit: 'sqft', rate: 1.07 });
    expect(iron.areaValue).not.toBe(1500);
  });
  test('square feet typed after Other was opened and left empty still set the amount', async () => {
    await openSheet();
    productCard('Talak 7.9%');
    pressGallons('Other');
    expect(cardAmount('Talak 7.9%')).toBe('How much?');
    fireEvent.change(sqftTreated('Talak 7.9%'), { target: { value: '1500' } });
    expect(cardAmount('Talak 7.9%')).toBe('1.6 fl oz');
  });
  test('the lawn\'s own square feet is with the fertilizers only', async () => {
    await openSheet();
    expect(lawnSizeBox()).toBeTruthy();
    productCard('Talak 7.9%');
    expect(screen.queryByLabelText('Lawn (sq ft)')).toBeNull();
  });
  test('a lawn size out of range is not used, and the footer says which size is', async () => {
    await openSheet();
    fireEvent.change(lawnSizeBox(), { target: { value: '50' } });
    expect(screen.getByText('Lawn size must be 100 to 500,000 sq ft. 5,000 sq ft is used.')).toBeTruthy();
    expect(cardAmount('Talak 7.9%')).toBe('6.4 fl oz');
    for (const value of ['10000', '']) {
      fireEvent.change(lawnSizeBox(), { target: { value } });
      expect(screen.queryByText(/^Lawn size must be/)).toBeNull();
    }
  });

  test('a planned amount nobody typed follows the lawn size at the plan\'s rate', async () => {
    await openSheet();
    fireEvent.change(lawnSizeBox(), { target: { value: '10000' } });
    expect(cardAmount('Talak 7.9%')).toBe('12.8 fl oz');
    await analyzeAndComplete();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ totalAmount: 12.8, rate: 1.07, rateUnit: 'fl_oz', areaValue: 12000 });
  });

  test('a planned product the tech removes is sent as skipped, the way the full form does', async () => {
    await openSheet();
    tapCard('Iron Plus');
    expect(onLawnVisit('Iron Plus')).toBe(false);
    await analyzeAndComplete();
    const { body } = completeCalls()[0];
    expect(body.products.map((p) => p.productId)).toEqual([P_TALAK]);
    expect(body.lawnProtocolCompletion).toEqual({ skippedProducts: [{ productId: P_IRON, productName: 'Iron Plus' }] });
  });

  test('a product picked with Use in Diagnose is on; taken back there, it is gone from the saved draft too', async () => {
    const oneTime = () => openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    keepVisitPick(VISIT.id, 'lawn', P_IRON);
    await oneTime();
    await screen.findByRole('tab', { name: 'Fertilizer 1' });
    expect(onLawnVisit('Iron Plus')).toBe(true);
    cleanup();
    await oneTime();
    await screen.findByRole('tab', { name: 'Fertilizer 1' });
    expect(onLawnVisit('Iron Plus')).toBe(true);
    cleanup();
    keepVisitPick(VISIT.id, 'lawn', P_IRON, false);
    await oneTime();
    expect(onLawnVisit('Iron Plus')).toBe(false);
  });

  test('a product added from the picker joins on its own default method; a tap takes it off', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    await addProductByName('Iron Plus');
    expect(howSelect('Iron Plus').value).toBe('broadcast_spray');
    tapCard('Iron Plus');
    expect(onLawnVisit('Iron Plus')).toBe(false);
  });

  test('a sprayed product the tech adds goes down on the WHOLE-lawn area (the property\'s saved one), not a planned product\'s area; nobody types one', async () => {
    await openSheet();
    await addProductByName('Green Granules');
    expect(within(amountBlock('Green Granules')).queryByText(/sq ft/)).toBeNull();
    await analyzeAndComplete();
    expect(completeCalls()[0].body.products.find((p) => p.productId === P_GRANULE)).toMatchObject({ areaValue: 5000, areaUnit: 'sqft' });
    // The planned Talak row keeps its own area.
    expect(completeCalls()[0].body.products.find((p) => p.productId === P_TALAK)).toMatchObject({ areaValue: 6000 });
  });

  test('a spot-factor plan: the spot row submits its own partial area, an added broadcast product the whole lawn, and the visit coverage is the whole lawn', async () => {
    propertyAreasAnswer = areasAnswer({ lawn: { sqft: 5750, source: 'recorded', reviewedAt: null } });
    const ctx = context({ plannedProducts: { source: 'plan', items: [
      { productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'broadcast_spray', amount: 2, amountUnit: 'fl_oz', treatedSqft: 1437.5, areaUnit: 'sqft' },
    ] } });
    await openSheet({ request: makeRequest({ ctx }) });
    // Named for what it is: never "whole lawn" for a partial area.
    expect(amountBlock('Talak 7.9%').textContent).toContain('Planned area, 1,437.5 sq ft');
    expect(amountBlock('Talak 7.9%').textContent).not.toContain('whole lawn');
    typeAmount('Talak 7.9%', '2');
    await addProductByName('Green Granules');
    expect(within(amountBlock('Green Granules')).queryByText(/sq ft/)).toBeNull();
    await analyzeAndComplete();
    const { body } = completeCalls()[0];
    expect(body.products.find((p) => p.productId === P_TALAK)).toMatchObject({ areaValue: 1437.5, areaUnit: 'sqft' });
    expect(body.products.find((p) => p.productId === P_GRANULE)).toMatchObject({ areaValue: 5750, areaUnit: 'sqft' });
    expect(body.propertyServiceArea).toEqual({ propertyId: 'prop-1', version: VERSION, kind: 'lawn', treatedSqft: 5750 });
  });

  test('a planned row\'s own area equal to the saved whole lawn needs no area line', async () => {
    propertyAreasAnswer = areasAnswer({ lawn: { sqft: 6000, source: 'recorded', reviewedAt: null } });
    await openSheet();
    await waitFor(() => expect(lawnSizeBox().value).toBe('6000'));
    expect(amountBlock('Talak 7.9%').textContent).not.toContain('Planned area');
  });

  test('plan area only, property areas off: the planned row completes with its own area, and no visit coverage is sent', async () => {
    propertyAreasAnswer = { enabled: false };
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray', { treatedSqft: 1437.5, areaUnit: 'sqft' }) }) });
    expect(amountBlock('Talak 7.9%').textContent).toContain('Planned area, 1,437.5 sq ft');
    typeAmount('Talak 7.9%', '2');
    await analyzeAndComplete();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ areaValue: 1437.5 });
    expect(completeCalls()[0].body).not.toHaveProperty('propertyServiceArea');
  });

  test('an added broadcast product with no whole-lawn area known warns without blocking Complete, though the planned row has its own area', async () => {
    propertyAreasAnswer = { enabled: false };
    await openSheet({ request: makeRequest({ ctx: plannedOne('spot_treatment', { treatedSqft: 1437.5, areaUnit: 'sqft' }) }) });
    await addProductByName('Green Granules');
    await analyze();
    expect(await screen.findByText('The lawn area is not on file for Green Granules. Tell the office.')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
  });

  const talakNeedsArea = async () => {
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    await analyze();
  };
  const warnedInWords = async () => {
    await talakNeedsArea();
    expect(await screen.findByText('The lawn area is not on file for Talak 7.9%. Tell the office.')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
  };

  test('a plan with no area uses the lawn area its own property has recorded (the primary property), read from the visit, never the customer\'s turf profile', async () => {
    const { request } = await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    expect(amountBlock('Talak 7.9%').textContent).not.toContain('Planned area');
    typeAmount('Talak 7.9%', '2');
    await analyzeAndComplete();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ areaValue: 5000, areaUnit: 'sqft' });
    expect(request.mock.calls.some(([path]) => path === '/admin/schedule/svc-lawn/property-areas')).toBe(true);
    expect(request.mock.calls.some(([path]) => /turf-profile/.test(path))).toBe(false);
  });

  test('a secondary property\'s own reviewed area is the one used', async () => {
    propertyAreasAnswer = areasAnswer({ lawn: { sqft: 2200, source: 'measured', reviewedAt: '2026-09-01T00:00:00.000Z', reviewedBy: 'tech-1' } }, { propertyId: 'prop-2' });
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    expect(amountBlock('Talak 7.9%').textContent).not.toContain('Planned area');
    typeAmount('Talak 7.9%', '2');
    await analyzeAndComplete();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ areaValue: 2200, areaUnit: 'sqft' });
  });

  test('a secondary property with no saved area warns in words, and the primary\'s figure is not borrowed', async () => {
    propertyAreasAnswer = areasAnswer({ lawn: null }, { propertyId: 'prop-2' });
    await warnedInWords();
  });

  test('a recorded area of zero is no lawn area: warns in words without blocking', async () => {
    propertyAreasAnswer = areasAnswer({ lawn: { sqft: 0, source: 'recorded', reviewedAt: null } });
    await warnedInWords();
  });

  test.each(['imagery', 'computed'])('the %s estimate is the lawn area, with no card asking about it (owner 2026-12-24)', async (source) => {
    propertyAreasAnswer = areasAnswer({ lawn: { sqft: 18500, source, reviewedAt: null } });
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    await analyzeAndComplete();
    expect(screen.queryByText('Property areas')).toBeNull();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ areaValue: 18500, areaUnit: 'sqft' });
    expect(completeCalls()[0].body.propertyServiceArea).toEqual({ propertyId: 'prop-1', version: VERSION, kind: 'lawn', treatedSqft: 18500 });
  });

  test.each([
    ['the feature is off (enabled false)', { enabled: false }],
    ['the feature answers 404', Object.assign(new Error('Not found'), { status: 404 })],
    ['the read fails', new Error('down')],
  ])('when %s, no lawn area is known: warns in words, completes without sqft, and no turf profile is read', async (_label, answer) => {
    propertyAreasAnswer = answer;
    const request = makeRequest({ ctx: plannedOne('broadcast_spray') });
    await openSheet({ request });
    await analyze();
    expect(await screen.findByText('The lawn area is not on file for Talak 7.9%. Tell the office.')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    expect(request.mock.calls.some(([path]) => /turf-profile/.test(path))).toBe(false);
    await submit();
    expect(completeCalls()).toHaveLength(1);
    expect(completeCalls()[0].body.products[0].areaValue).toBeNull();
  });

  test('a plan that gives the area still completes with the property areas off, and sends no property coverage', async () => {
    propertyAreasAnswer = { enabled: false };
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray', { treatedSqft: 4100, areaUnit: 'sqft' }) }) });
    await analyzeAndComplete();
    expect(completeCalls()[0].body.products[0]).toMatchObject({ areaValue: 4100 });
    expect(completeCalls()[0].body).not.toHaveProperty('propertyServiceArea');
  });

  test('the completion carries the visit\'s coverage as the full form does: property, version, lawn, the area treated', async () => {
    propertyAreasAnswer = areasAnswer({ lawn: { sqft: 2200, source: 'measured', reviewedAt: '2026-09-01T00:00:00.000Z' } }, { propertyId: 'prop-2' });
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    await analyzeAndComplete();
    expect(completeCalls()[0].body.propertyServiceArea).toEqual({ propertyId: 'prop-2', version: VERSION, kind: 'lawn', treatedSqft: 2200 });
  });

  test('no coverage is sent for a visit the server would not read as a lawn service', async () => {
    const ctx = plannedOne('spot_treatment', { treatedSqft: 4100, areaUnit: 'sqft' });
    await openSheet({ request: makeRequest({ ctx: { ...ctx, service: { ...VISIT, serviceType: 'Quarterly Pest Control' } } }), props: { service: { ...SERVICE, routedServiceType: undefined } } });
    await analyzeAndComplete();
    expect(completeCalls()[0].body).not.toHaveProperty('propertyServiceArea');
  });

  test('the visit coverage is the saved whole lawn, never a planned product\'s own area', async () => {
    await openSheet({ request: makeRequest({ ctx: plannedOne('spot_treatment', { treatedSqft: 4100, areaUnit: 'sqft' }) }) });
    await analyzeAndComplete();
    expect(completeCalls()[0].body.propertyServiceArea).toMatchObject({ kind: 'lawn', treatedSqft: 5000, version: VERSION });
    expect(completeCalls()[0].body.products[0]).toMatchObject({ applicationMethod: 'spot_treatment' });
  });

  test('property_service_area_changed (409): the areas are read again once, the words say tap Complete again, and the next tap sends the new version under a new key', async () => {
    completeErrors.push(refusal(409, 'property_service_area_changed', 'Property areas changed. Reload and review the job coverage.'));
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    await analyze();
    const reads = () => requests.filter((r) => r.path.endsWith('/property-areas')).length;
    expect(reads()).toBe(1);
    propertyAreasAnswer = areasAnswer({ lawn: { sqft: 5200, source: 'recorded', reviewedAt: null } }, { version: 'b'.repeat(64) });
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    await screen.findByText('This property\u2019s lawn area changed. We reloaded it. Tap Complete again.');
    await waitFor(() => expect(reads()).toBe(2));
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    fireEvent.click(completeButton());
    await waitFor(() => expect(completeCalls()).toHaveLength(2));
    expect(completeCalls()[1].body.propertyServiceArea).toMatchObject({ version: 'b'.repeat(64), treatedSqft: 5200 });
    expect(completeCalls()[1].body.idempotencyKey).not.toBe(completeCalls()[0].body.idempotencyKey);
    expect(confirmCalls()).toHaveLength(1);
    expect(reads()).toBe(2);
  });

  const refuseOnce = () => completeErrors.push(refusal(409, 'property_service_area_changed', 'Property areas changed. Reload and review the job coverage.'));
  const FRESH = () => areasAnswer({ lawn: { sqft: 5200, source: 'recorded', reviewedAt: null } }, { version: 'b'.repeat(64) });

  test('after property_service_area_changed Complete is held until the fresh areas have loaded, then released', async () => {
    refuseOnce();
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    let release;
    propertyAreasAnswer = () => new Promise((resolve) => { release = () => resolve(FRESH()); });
    await submit();
    await screen.findByText('This property\u2019s lawn area changed. We reloaded it. Tap Complete again.');
    await waitFor(() => expect(footerNote()).toBe('Reloading the property areas\u2026'));
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(completeButton());
    expect(completeCalls()).toHaveLength(1);
    release();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    expect(footerNote()).toBe('');
  });

  test('a failed refresh keeps the hold with a visible Retry, and Retry brings the fresh version back', async () => {
    refuseOnce();
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    propertyAreasAnswer = new Error('down');
    await submit();
    await waitFor(() => expect(footerNote()).toBe('The property areas did not reload. Tap Retry, then Complete.'));
    expect(completeButton().disabled).toBe(true);
    propertyAreasAnswer = FRESH();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    fireEvent.click(completeButton());
    await waitFor(() => expect(completeCalls()).toHaveLength(2));
    expect(completeCalls()[1].body.propertyServiceArea).toMatchObject({ version: 'b'.repeat(64), treatedSqft: 5200 });
  });

  test('a failed refresh never lets a row that carries its own area go out without the version fence', async () => {
    refuseOnce();
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray', { treatedSqft: 4100, areaUnit: 'sqft' }) }) });
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    propertyAreasAnswer = new Error('down');
    await submit();
    await waitFor(() => expect(footerNote()).toBe('The property areas did not reload. Tap Retry, then Complete.'));
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(completeButton());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(completeCalls()).toHaveLength(1);
  });

  test('a lawn with no area at all offers the estimate and never asks for the area treated', async () => {
    propertyAreasAnswer = areasAnswer({ lawn: null });
    await openSheet({ request: makeRequest({ ctx: plannedOne('broadcast_spray') }) });
    expect(await screen.findByRole('button', { name: 'Get area estimate' })).toBeTruthy();
    expect(screen.queryByLabelText('Area treated today (sq ft)')).toBeNull();
  });

  test('a recorded lawn shows no Property areas card and no area box', async () => {
    await openSheet();
    expect(screen.queryByText('Property areas')).toBeNull();
    expect(screen.queryByLabelText('Area treated today (sq ft)')).toBeNull();
  });

  // Linear feet are optional (owner 2026-10-22): a perimeter product no longer holds the sheet.
  test('a perimeter product holds nothing: linear feet are optional', async () => {
    await openSheet({ request: makeRequest({ ctx: plannedOne('perimeter_spray', { treatedSqft: 6000, areaUnit: 'sqft' }) }) });
    await analyzeAndComplete();
    expect(screen.queryByText(/needs linear feet/)).toBeNull();
    expect(completeCalls()).toHaveLength(1);
  });

  // [method as the plan or catalog spells it, the unit the server wants or null]
  test.each([
    ['broadcast_spray', 'sqft'],
    ['Broadcast', 'sqft'],
    ['granular_broadcast', 'sqft'],
    ['spot_treatment', null],
    ['soil_drench', null],
    ['foliar_spray', null],
    ['bait_placement', null],
    ['station_check', null],
    ['fog_ulv', null],
    ['trunk_injection', null],
    ['pin_stream', null],
  ])('%s sends %s as /complete needs it', async (method, unit) => {
    await openSheet({ request: makeRequest({ ctx: plannedOne(method, { treatedSqft: 4100, areaUnit: 'sqft' }) }) });
    await analyzeAndComplete();
    const sent = completeCalls()[0].body.products[0];
    if (unit) expect(sent).toMatchObject({ areaValue: 4100, areaUnit: unit });
    else {
      expect(sent).not.toHaveProperty('areaValue');
      expect(sent).not.toHaveProperty('areaUnit');
    }
  });

  test('the server\'s area refusals get plain words with no button to follow', () => {
    expect(plainRefusalMessage({ code: 'area_sqft_required' })).toBe('The lawn area is missing for a sprayed or spread product. Tell the office.');
  });
});

describe('a product the plan lists twice', () => {
  const twice = () => context({
    plannedProducts: {
      source: 'plan',
      items: [
        { productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'spot_treatment', amount: 3, amountUnit: 'fl_oz' },
        { productId: P_TALAK.toUpperCase(), name: 'Talak 7.9%', applicationMethod: 'spot_treatment', amount: 5, amountUnit: 'fl_oz' },
        { productId: P_IRON, name: 'Iron Plus', applicationMethod: 'spot_treatment', amount: 1, amountUnit: 'fl_oz' },
      ],
    },
  });

  test('is one row with the first amount (as the full form keeps the first)', async () => {
    await openSheet({ request: makeRequest({ ctx: twice() }) });
    expect(cardAmount('Talak 7.9%')).toBe('3 fl oz');
    expect(screen.getAllByRole('button', { name: /^Talak/ })).toHaveLength(1);
    await analyzeAndComplete();
    const { body } = completeCalls()[0];
    expect(body.products.map((p) => p.productId)).toEqual([P_TALAK, P_IRON]);
    expect(body).not.toHaveProperty('lawnProtocolCompletion');
  });

  test('removed, it is one skipped entry, so /complete\'s unique-list rule holds', async () => {
    await openSheet({ request: makeRequest({ ctx: twice() }) });
    tapCard('Talak 7.9%');
    await analyzeAndComplete();
    const { body } = completeCalls()[0];
    expect(body.lawnProtocolCompletion.skippedProducts).toEqual([{ productId: P_TALAK, productName: 'Talak 7.9%' }]);
    expect(body.products.map((p) => p.productId)).toEqual([P_IRON]);
  });
});

describe('a one-time lawn service (owner 2026-12-24)', () => {
  const oneTime = (extra = {}) => ({ ...ONE_TIME(), findingsType: 'one_time_lawn_treatment', mowDayCapture: true, ...extra });
  const headings = () => screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);

  test('completes with no photos and no lawn condition, and claims no assessment', async () => {
    await openSheet({ request: makeRequest({ ctx: oneTime() }) });
    expect(headings()).toEqual(['Tell me about the visit', 'Lawn photos', 'Products', 'Treatment zone map']);
    expect(screen.queryByText(/· Required/)).toBeNull();
    await addProductByName('Iron Plus');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    const { body } = completeCalls()[0];
    expect(body.structuredFindings).toEqual({ type: 'one_time_lawn_treatment', values: {} });
    expect(body).not.toHaveProperty('lawnAssessmentId');
  });

  test('photos that are added are still confirmed and sent', async () => {
    await openSheet({ request: makeRequest({ ctx: oneTime() }) });
    await addProductByName('Iron Plus');
    await analyzeOnly();
    await waitFor(() => expect(completeButton().textContent).toBe('Confirm photos'));
    await confirm();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(completeCalls()[0].body.lawnAssessmentId).toBe('assessment-1');
  });

  test('asks for neither the sprinklers nor the mowing day; a recurring visit still does', async () => {
    await openSheet({ request: makeRequest({ ctx: oneTime() }) });
    expect(screen.queryByText('Mowing day')).toBeNull();
    expect(requests.some((r) => /customer-info/.test(r.path))).toBe(false);
    cleanup();
    requests.length = 0;
    await openSheet({ request: makeRequest({ ctx: context({ mowDayCapture: true }) }) });
    await waitFor(() => expect(requests.some((r) => /customer-info/.test(r.path))).toBe(true));
  });

  test('a recurring visit sends no typed findings', async () => {
    await openSheet();
    await analyzeAndComplete();
    expect(completeCalls()[0].body).not.toHaveProperty('structuredFindings');
  });

  test('typed findings come from the context only: null there means no row, whatever the schedule row says', async () => {
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { service: { ...SERVICE, findingsType: 'one_time_lawn_treatment' } } });
    await addProductByName('Iron Plus');
    await analyzeAndComplete();
    expect(completeCalls()[0].body).not.toHaveProperty('structuredFindings');
  });

  test('the key absent (an older server) is handed to the parent instead of guessed; a findings type that is not the lawn one too', async () => {
    const { findingsType: _omit, ...older } = ONE_TIME();
    const onFullForm = vi.fn();
    render(<FastCompleteLawnSheet service={SERVICE} request={makeRequest({ ctx: older })} catalog={CATALOG} onClose={() => {}} onFullForm={onFullForm} />);
    await waitFor(() => expect(onFullForm).toHaveBeenCalledTimes(1));
    cleanup();
    const second = vi.fn();
    render(<FastCompleteLawnSheet service={SERVICE} request={makeRequest({ ctx: context({ findingsType: 'tree_shrub' }) })} catalog={CATALOG} onClose={() => {}} onFullForm={second} />);
    await waitFor(() => expect(second).toHaveBeenCalledTimes(1));
  });
});

describe('the submit body', () => {
  test('echoes the context and sends no mowing height (not asked for) or watering token', async () => {
    await openSheet();
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Synthetic note' } });
    typeAmount('Iron Plus', '2');
    await analyzeAndComplete();
    const { body } = completeCalls()[0];
    expect(body.expectedVisit).toEqual(VISIT);
    // Every key, nulls included.
    expect(Object.keys(body.expectedVisit).sort()).toEqual(Object.keys(VISIT).sort());
    expect(body.lawnFast).toEqual({ visitType: 'recurring' });
    expect(body.lawnAssessmentId).toBe('assessment-1');
    expect(typeof body.idempotencyKey).toBe('string');
    expect(body.idempotencyKey.length).toBeGreaterThan(8);
    expect(body).toMatchObject({
      visitOutcome: 'completed', technicianNotes: 'Synthetic note', techTips: null,
      sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto',
      customerInteraction: 'tech_home_spoke_with_them',
    });
    expect(body).not.toHaveProperty('manualHeightIn');
    expect(body).not.toHaveProperty('blogPostId');
    expect(JSON.stringify(body)).not.toMatch(/watering/i);
    expect(body.products).toEqual([
      { productId: P_TALAK, applicationMethod: 'broadcast_spray', totalAmount: 6.4, amountUnit: 'fl_oz', rate: 1.07, rateUnit: 'fl_oz', applicationArea: 'Front yard, Back yard, Side yards', areaValue: 6000, areaUnit: 'sqft', targets: [] },
      { productId: P_IRON, applicationMethod: 'spot_treatment', totalAmount: 2, amountUnit: 'fl_oz', applicationArea: 'Front yard, Back yard, Side yards', sprayEntry: { entered: 'amount', typed: ['amount'] }, targets: [] },
    ]);
    expect(body).not.toHaveProperty('lawnProtocolCompletion');
  });

  // Owner 2026-10-04: customer home is the default (replaces 2026-10-01).
  test('Customer is preset to home, spoke with them, sits after the products before the tips, and rides /complete as customerInteraction', async () => {
    await openSheet();
    expect(within(screen.getByRole('group', { name: 'Customer home?' })).getByRole('button').textContent).toBe('Customer home?Home, spoke with them');
    openCustomer();
    const chips = within(screen.getByRole('heading', { name: 'Customer' }).closest('section')).getAllByRole('button');
    expect(chips.map((b) => b.textContent)).toEqual([
      'Home — spoke with them',
      "Home — didn't speak with them",
      'Not home — full access',
      'Not home — partial access',
    ]);
    expect(screen.getByRole('button', { name: 'Home — spoke with them' }).getAttribute('aria-pressed')).toBe('true');
    await analyzeAndComplete();
    expect(completeCalls()[0].body.customerInteraction).toBe('tech_home_spoke_with_them');
  });

  test('a different customer choice is the one sent', async () => {
    await openSheet();
    pickCustomer('Not home — partial access');
    await analyzeAndComplete();
    expect(completeCalls()[0].body.customerInteraction).toBe('not_home_partial_access');
  });

  test('the note typed before Analyze rides along to the photo read', async () => {
    await openSheet();
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Chinch bugs by the curb' } });
    await analyze();
    expect(requests.find((r) => r.path.endsWith('/lawn-assessment/assess')).body.technicianNotes).toBe('Chinch bugs by the curb');
  });

  test('a successful save goes straight on and hands the response up', async () => {
    const { onCompleted } = await openSheet();
    await analyzeAndComplete();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledWith({ success: true, invoiceId: null }));
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });
});

describe('application rate on the product rows', () => {
  const planned = (extra = {}, method = 'broadcast_spray') => plannedOne(method, { treatedSqft: 6000, areaUnit: 'sqft', ratePer1000: 1.07, rateUnit: 'fl_oz', ...extra });
  const sentRow = () => completeCalls()[0].body.products[0];
  const noRateKeys = () => { expect(sentRow()).not.toHaveProperty('rate'); expect(sentRow()).not.toHaveProperty('rateUnit'); };
  const run = async (ctx, before) => {
    await openSheet({ request: makeRequest({ ctx }) });
    if (before) before();
    await analyzeAndComplete();
  };

  test('an untouched planned row sends the plan rate and unit exactly as given', async () => {
    await run(planned());
    expect(sentRow()).toMatchObject({ rate: 1.07, rateUnit: 'fl_oz', totalAmount: 2, amountUnit: 'fl_oz', areaValue: 6000 });
  });

  test.each([
    ['the amount', () => typeAmount('Talak 7.9%', '3')],
  ])('a change to %s sends no rate keys', async (_label, change) => {
    await run(planned(), change);
    noRateKeys();
  });

  test.each([['fl oz', 'fl_oz'], ['Fl Oz', 'fl_oz'], ['oz/1000sf', 'oz/1000sf']])('a plan rate in %s is sent in the record\'s spelling, %s', async (rateUnit, sent) => {
    await run(planned({ rateUnit }));
    expect(completeCalls()[0].body.products[0]).toMatchObject({ rate: 1.07, rateUnit: sent });
  });

  test.each(['ml', 'percent_solution'])('a plan rate in %s (a unit /complete does not accept) is not sent', async (rateUnit) => {
    await run(planned({ rateUnit }));
    noRateKeys();
  });

  test('a plan with no rate sends none', async () => {
    await run(planned({ ratePer1000: null, rateUnit: null }));
    noRateKeys();
  });

  test('an added product sends no rate keys, even with a catalog default rate', async () => {
    const catalog = [{ ...CATALOG[0], default_unit: 'fl_oz', default_rate_per_1000: 2, max_label_rate_per_1000: 1 }, CATALOG[1], CATALOG[2]];
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }), props: { catalog } });
    await addProductByName('Talak 7.9%');
    typeAmount('Talak 7.9%', '2');
    await analyzeAndComplete();
    noRateKeys();
  });
});

// ── tips, the blog post and the treatment zone map (owner 2026-10-04) ───────
const lib = (labels) => ({ available: true, groups: [{ id: 'lawn', tips: labels.map((label) => ({ id: `tip-${label.toLowerCase().replace(/\W+/g, '-')}`, label, copy: `Copy ${label}.`, keywords: [label.toLowerCase()] })) }] });
const tipRead = (path) => path.endsWith('/tech-tips');
const POST = { id: '99999999-9999-4999-8999-999999999999', title: 'Why St. Augustine Thins in Summer', url: 'https://www.wavespestcontrol.com/lawn-care/st-augustine-summer-thinning/' };

const openLawnExtras = async () => {
  const btn = screen.queryByRole('button', { name: 'Edit Tip, blog & zone map' });
  if (btn) fireEvent.click(btn);
};

describe('tips from your tech', () => {
  const takeOffTip = async () => fireEvent.click(await screen.findByRole('button', { name: 'Remove tip' }));

  test('opens with this service’s tip and its blog post, and a tip taken off stays off (owner 2026-12-24)', async () => {
    const linkedPost = { id: 'post-mow', title: 'Mowing height', url: 'https://wavespestcontrol.com/lawn-care/mow-height/' };
    tips = { ...lib(['Mow high', 'Sedge']), blogPosts: { 'tip-mow-high': linkedPost } };
    blogAnswer = { available: true, posts: [linkedPost] };
    await openSheet();
    await openLawnExtras();
    expect((await screen.findByRole('button', { name: /^Mow high/ })).getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByText('Mowing height')).toBeTruthy();
    await takeOffTip();
    expect(screen.queryByRole('button', { name: 'Remove blog' })).toBeNull();
    await analyzeAndComplete();
    expect(completeCalls()[0].body.techTips).toEqual({ ids: [], custom: null });
  });

  test('sits after the products, finds a tip by keyword, and sends the pick', async () => {
    tips = lib(['Mow high', 'Dollarweed', 'Sedge']);
    await openSheet();
    await openLawnExtras();
    await takeOffTip();
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Tell me about the visit', 'Lawn photos', 'Products', 'Treatment zone map', 'Tips']);
    fireEvent.change(await screen.findByLabelText('Search tips'), { target: { value: 'sedge' } });
    expect(screen.queryByRole('button', { name: /Mow high/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Sedge/ }));
    await analyzeAndComplete();
    expect(completeCalls()[0].body.techTips).toEqual({ ids: ['tip-sedge'], custom: null });
  });

  test('shows search-only Tips (no pre-listed chips, no Write your own), shows no placeholder hints, and auto-pairs linked Waves blog post on search pick (owner 2026-12-19)', async () => {
    const linkedPost = { id: 'post-mow', title: 'How High Should You Mow St. Augustine?', url: 'https://wavespestcontrol.com/lawn-care/mow-height/' };
    tips = { ...lib(['Mow high', 'Dollarweed', 'Chinch bugs']), blogPosts: { 'tip-mow-high': linkedPost } };
    blogAnswer = { available: true, posts: [linkedPost] };
    await openSheet();
    await openLawnExtras();
    await takeOffTip();
    const searchBox = await screen.findByLabelText('Search tips');
    expect(searchBox.getAttribute('placeholder')).toBe('Tips');
    expect(screen.getByLabelText('Search the Waves blog').getAttribute('placeholder')).toBe('Blog');
    expect(screen.queryByRole('button', { name: 'Write your own' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Quick-pick tips' })).toBeNull();
    // Guard: zero tip chips render before typing in Search tips.
    expect(screen.queryByRole('button', { name: /Mow high/ })).toBeNull();
    fireEvent.change(searchBox, { target: { value: 'mow' } });
    fireEvent.click(screen.getByRole('button', { name: /Mow high/ }));
    expect(await screen.findByText('How High Should You Mow St. Augustine?')).toBeTruthy();
    // Search still filters cleanly when tip is removed.
    fireEvent.click(screen.getByRole('button', { name: 'Remove tip' }));
    fireEvent.change(screen.getByLabelText('Search tips'), { target: { value: 'chinch' } });
    expect(screen.getByRole('button', { name: /Chinch bugs/ })).toBeTruthy();
  });

  test('no tip library, no section, and techTips is null', async () => {
    await openSheet();
    await openLawnExtras();
    expect(screen.queryByLabelText('Search tips')).toBeNull();
    await analyzeAndComplete();
    expect(completeCalls()[0].body.techTips).toBeNull();
  });

  test('no "Search tips" label and no "Pick 1 (optional)" hint; the box is reachable by aria-label and one tip still caps at one', async () => {
    tips = lib(['Mow high', 'Sedge']);
    await openSheet();
    await openLawnExtras();
    await takeOffTip();
    const box = await screen.findByLabelText('Search tips');
    expect(box.tagName).toBe('INPUT');
    expect([...document.querySelectorAll('label')].some((l) => l.textContent === 'Search tips')).toBe(false);
    expect(screen.queryByText('Pick 1 (optional)')).toBeNull();
    fireEvent.change(box, { target: { value: 'mow' } });
    fireEvent.click(screen.getByRole('button', { name: /Mow high/ }));
    // One pick at a time: the search is gone until the pick is removed.
    expect(screen.queryByLabelText('Search tips')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove tip' }));
    fireEvent.change(screen.getByLabelText('Search tips'), { target: { value: 'sedge' } });
    fireEvent.click(screen.getByRole('button', { name: /Sedge/ }));
    expect(screen.queryByRole('button', { name: /Mow high/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Sedge/ }).getAttribute('aria-pressed')).toBe('true');
    await analyzeAndComplete();
    expect(completeCalls()[0].body.techTips).toEqual({ ids: ['tip-sedge'], custom: null });
  });

  test('reads the list again once the assessment settles, and keeps the tip already picked', async () => {
    tips = lib(['Mow high', 'Dollarweed']);
    await openSheet();
    await openLawnExtras();
    await takeOffTip();
    fireEvent.change(await screen.findByLabelText('Search tips'), { target: { value: 'mow' } });
    fireEvent.click(screen.getByRole('button', { name: /Mow high/ }));
    expect(requests.filter((r) => tipRead(r.path))).toHaveLength(1);
    tips = lib(['Dollarweed', 'Mow high']);
    await analyze();
    // the open, the confirm settling
    await waitFor(() => expect(requests.filter((r) => tipRead(r.path))).toHaveLength(2));
    expect(screen.getByRole('button', { name: /Mow high/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: /Dollarweed/ })).toBeNull();
  });

  test('a re-read that answers unavailable clears the tips (the server would drop the pick)', async () => {
    tips = lib(['Mow high']);
    await openSheet();
    await openLawnExtras();
    await takeOffTip();
    fireEvent.change(await screen.findByLabelText('Search tips'), { target: { value: 'mow' } });
    fireEvent.click(screen.getByRole('button', { name: /Mow high/ }));
    tips = { available: false, groups: [] };
    await analyze();
    await waitFor(() => expect(screen.queryByRole('button', { name: /Mow high/ })).toBeNull());
    expect(screen.queryByRole('heading', { name: 'Tips' })).toBeNull();
  });
});

describe('the blog post for the customer', () => {
  test('is offered only while the server says it is available (GATE_REPORT_BLOG_POST), after the tips', async () => {
    await openSheet();
    await openLawnExtras();
    expect(screen.queryByRole('heading', { name: 'Blog' })).toBeNull();
    cleanup();
    tips = lib(['Mow high']);
    blogAnswer = { available: true, posts: [] };
    await openSheet();
    await openLawnExtras();
    await screen.findByRole('heading', { name: 'Blog' });
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Tell me about the visit', 'Lawn photos', 'Products', 'Treatment zone map', 'Tips', 'Blog']);
  });

  test('a failed availability read is no section', async () => {
    blogAnswer = new Error('down');
    await openSheet();
    await analyze();
    await openLawnExtras();
    expect(screen.queryByRole('heading', { name: 'Blog' })).toBeNull();
  });

  test('searches the Waves blog, and the pick rides /complete as blogPostId', async () => {
    blogAnswer = (path) => (path.includes('?q=') ? { available: true, posts: [POST] } : { available: true, posts: [] });
    await openSheet();
    await openLawnExtras();
    fireEvent.change(await screen.findByLabelText('Search the Waves blog'), { target: { value: 'augustine' } });
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(POST.title) }));
    await analyzeAndComplete();
    expect(completeCalls()[0].body.blogPostId).toBe(POST.id);
  });

  test('no "Search the Waves blog" label and no "Pick 1 (optional)" hint; the box is reachable by aria-label', async () => {
    blogAnswer = { available: true, posts: [] };
    await openSheet();
    await openLawnExtras();
    const box = await screen.findByLabelText('Search the Waves blog');
    expect(box.tagName).toBe('INPUT');
    expect([...document.querySelectorAll('label')].some((l) => l.textContent === 'Search the Waves blog')).toBe(false);
    expect(screen.queryByText('Pick 1 (optional)')).toBeNull();
  });

  test('with no pick, no blogPostId is sent', async () => {
    blogAnswer = { available: true, posts: [] };
    await openSheet();
    await openLawnExtras();
    await screen.findByRole('heading', { name: 'Blog' });
    await analyzeAndComplete();
    expect(completeCalls()[0].body).not.toHaveProperty('blogPostId');
  });
});

describe('the treatment zone map', () => {
  test('is one closed row after the rest with no "Optional" hint; it never blocks Complete', async () => {
    await openSheet();
    await openLawnExtras();
    const row = screen.getByRole('region', { name: 'Treatment zone map' });
    expect(within(row).queryByText('Optional')).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Tracer' })).toBeNull();
    await analyzeAndComplete();
    expect(completeCalls()).toHaveLength(1);
  });

  test('opens the lawn tracer over the sheet for this visit, makes the sheet inert, and marks it saved', async () => {
    await openSheet();
    await openLawnExtras();
    fireEvent.click(screen.getByRole('button', { name: 'Outline' }));
    const tracer = await screen.findByRole('dialog', { name: 'Tracer' });
    expect(tracer.getAttribute('data-lawn')).toBe('true');
    expect(tracer.getAttribute('data-service')).toBe('svc-lawn');
    // Codex r1: a visit completed elsewhere while the map is open must refuse the save.
    expect(tracer.getAttribute('data-open-only')).toBe('true');
    expect(document.querySelector('section[role="dialog"][aria-hidden="true"]')).not.toBeNull();
    fireEvent.click(within(tracer).getByRole('button', { name: 'Save trace' }));
    fireEvent.click(within(tracer).getByRole('button', { name: 'Close tracer' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Tracer' })).toBeNull());
    const row = screen.getByRole('region', { name: 'Treatment zone map' });
    expect(within(row).getByText('Saved')).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Edit' })).toBeTruthy();
  });

  test('when the property already has a prior outline, notes it honestly and stays optional', async () => {
    await openSheet({ request: makeRequest({ ctx: context({ hasPriorTreatmentZone: true }) }) });
    const row = screen.getByRole('region', { name: 'Treatment zone map' });
    expect(within(row).getByText('Prior outline on file')).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Outline' })).toBeTruthy();
  });

  test('a visit the schedule says cannot be traced shows no row', async () => {
    await openSheet({ props: { service: { ...SERVICE, traceEligible: false } } });
    expect(screen.queryByRole('region', { name: 'Treatment zone map' })).toBeNull();
  });
});

describe('the lawn length (the full form\'s optional mowing height box)', () => {
  const lengthCtx = () => makeRequest({ ctx: context({ turfHeightCapture: true }) });

  test('shows only when the server asks for it, in the Lawn assessment section, and is optional: Analyze, Confirm and Complete never wait for it', async () => {
    await openSheet({ request: lengthCtx() });
    expect(screen.getByText('Lawn length (inches)')).toBeTruthy();
    // With the shot list it is one more row under the photo slots; without it, the box beside the photo button.
    expect(screen.queryByTestId('lawn-length-row') || screen.getByText('inches')).toBeTruthy();
    expect(screen.getByPlaceholderText('e.g. 4').closest('section').querySelector('h3').textContent).toBe('Lawn photos');
    await analyzeAndComplete();
    // Left empty: the body carries the key as null, as the full form's does.
    expect(completeCalls()[0].body.manualHeightIn).toBeNull();
  });

  test('a typed length rides /complete as manualHeightIn, and Analyze gets it as turfHeightIn', async () => {
    await openSheet({ request: lengthCtx() });
    fireEvent.change(screen.getByPlaceholderText('e.g. 4'), { target: { value: '3.5' } });
    await analyzeAndComplete();
    expect(requests.find((r) => r.path.endsWith('/lawn-assessment/assess')).body.turfHeightIn).toBe(3.5);
    expect(completeCalls()[0].body.manualHeightIn).toBe(3.5);
  });

  test('the box stays after the read, and a length the server would refuse (outside 0.5 to 8 inches) holds Complete in words', async () => {
    await openSheet({ request: lengthCtx() });
    await analyze();
    fireEvent.change(screen.getByPlaceholderText('e.g. 4'), { target: { value: '12' } });
    await waitFor(() => expect(footerNote()).toBe('Lawn length must be between 0.5 and 8 inches.'));
    expect(completeButton().disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('e.g. 4'), { target: { value: '' } });
    await waitFor(() => expect(completeButton().disabled).toBe(false));
  });
});

describe('the note box', () => {
  test('the mic sits inside the note\'s box, not beside it', async () => {
    await openSheet();
    const note = screen.getByLabelText('Tell me about the visit');
    const row = note.closest('.tech-visit-note-row');
    expect(row.classList.contains('tech-visit-note-row--inside')).toBe(true);
    // The mic shares the textarea's own wrapper, so it sits in the text area's corner.
    const field = note.closest('.tech-visit-note-field');
    expect(field.querySelector('.tech-visit-note-mic')).not.toBeNull();
    // Only the Waves face comes before the textarea, and the wrapper leads the row.
    expect(note.previousElementSibling.dataset.icon).toBe('waves-face');
    expect(field.firstElementChild).toBe(note.previousElementSibling);
    expect(row.firstElementChild).toBe(field);
  });
});

describe('what the server refuses', () => {
  // [status, code, words from the server, extra body, the plain words shown]
  const TERMINAL = [
    [409, 'lawn_fast_disabled', 'Lawn Fast Complete is not available. Use the full completion form.', {}, 'The quick lawn sheet is off right now. Close it and tell the office.'],
    [409, 'lawn_fast_not_eligible', 'This visit cannot be completed on the quick sheet. Use the full completion form.', { reason: 'grouped_visit' }, 'This visit cannot be completed on this sheet. Close it and tell the office.'],
    [409, 'visit_identity_changed', 'This visit changed since it was opened.', { reason: 'visit_type_changed' }, 'This visit changed since you opened it. Close it and open it again from the schedule.'],
  ];

  test.each(TERMINAL)('%i %s is terminal: the words show, Complete stays off, and no full form is offered', async (status, code, serverText, extra, shown) => {
    completeErrors.push(refusal(status, code, serverText, extra));
    await openSheet({ request: makeRequest({ ctx: ONE_TIME() }) });
    await addProductByName('Iron Plus');
    await analyzeAndComplete();
    await screen.findByText(shown);
    expect(completeButton().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /full form/i })).toBeNull();
    // Nothing is sent again.
    expect(completeCalls()).toHaveLength(1);
  });

  const CORRECTABLE = [
    [400, 'lawn_fast_expected_visit_required', 'Reopen this visit from the schedule so the sheet can confirm it is the same visit.', {}, 'Close this sheet and open the visit again from the schedule. The sheet must confirm it is the same visit.'],
    [400, 'lawn_fast_assessment_required', 'Analyze and confirm the lawn assessment before completing this visit.', {}, 'Add the lawn photos and confirm them first.'],
    [400, 'lawn_fast_assessment_required', 'This lawn assessment was captured for a different property than this visit.', { reason: 'property_scope' }, 'This lawn check was made for a different property than this visit. Retake the photos, then analyze and confirm again.'],
    [400, 'lawn_assessment_unconfirmed', 'Confirm the lawn assessment before completing this service so it appears in the customer report.', {}, 'Confirm the lawn assessment, then tap Complete again.'],
  ];

  test.each(CORRECTABLE)('%i %s is correctable: the words show and the next try goes under a new key', async (status, code, serverText, extra, shown) => {
    completeErrors.push(refusal(status, code, serverText, extra));
    await openSheet();
    await analyzeAndComplete();
    await screen.findByText(shown);
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    fireEvent.click(completeButton());
    await waitFor(() => expect(completeCalls()).toHaveLength(2));
    expect(completeCalls()[1].body.idempotencyKey).not.toBe(completeCalls()[0].body.idempotencyKey);
  });

  const RETRY = [
    [503, 'completion_profile_lookup_failed', 'Could not verify the completion type for this service. Try again in a moment.'],
    [503, 'lawn_fast_visit_type_unavailable', 'Could not verify the visit type for this service. Try again in a moment.'],
  ];

  test.each(RETRY)('%i %s is a retry: the same body goes again under the same key', async (status, code, serverText) => {
    completeErrors.push(refusal(status, code, serverText));
    await openSheet();
    await analyzeAndComplete();
    await screen.findByText(/We could not check this visit type\. We couldn't confirm it saved\. Tap Retry/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(completeCalls()).toHaveLength(2));
    expect(completeCalls()[1].body).toEqual(completeCalls()[0].body);
  });

  test('a code the sheet has no words for keeps the server\'s own message', () => {
    expect(plainRefusalMessage({ code: 'something_else', message: 'x' })).toBeNull();
    expect(plainRefusalMessage({ code: 'lawn_fast_assessment_required', reason: 'property_scope' })).toMatch(/different property/);
  });
});

describe('a visit type that could not be read', () => {
  test.each([
    ['unknown type', { visitType: 'unknown', readFailures: ['billing_mode'] }],
    ['billing read failure listed', { readFailures: ['billing_mode'] }],
    ['no type at all', { visitType: null }],
  ])('%s shows the retry state and no form', async (_label, overrides) => {
    const request = makeRequest({ ctx: context(overrides) });
    const onFullForm = vi.fn();
    render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} onFullForm={onFullForm} />);
    await screen.findByText('Couldn’t load this visit. Try again.');
    expect(screen.queryByRole('heading', { name: 'Lawn photos' })).toBeNull();
    expect(onFullForm).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /full form/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(request.mock.calls.filter(([path]) => path.split('?')[0].endsWith('/lawn-fast/context'))).toHaveLength(2));
  });

  test.each(['photo_status', 'turf_height_flag', 'planned_products', 'assessment'])('an advisory %s failure still opens the sheet', async (failure) => {
    await openSheet({ request: makeRequest({ ctx: context({ readFailures: [failure] }) }) });
    expect(screen.getByRole('heading', { name: 'Lawn photos' })).toBeTruthy();
  });

  test.each([
    ['service type', { routedServiceType: 'Lawn Re-Service' }],
    ['catalog service', { routedCatalogServiceId: 'cat-other' }],
  ])('a visit whose %s changed since the schedule loaded shows the changed-visit message', async (_label, routed) => {
    render(<FastCompleteLawnSheet service={{ ...SERVICE, ...routed }} request={makeRequest({ ctx: context({ service: { ...VISIT, catalogServiceId: 'cat-1' } }) })} catalog={CATALOG} onClose={() => {}} />);
    await screen.findByText('This visit changed since your schedule loaded. Close and reopen it from the schedule.');
  });

  test('the same service type (any case) and a matching catalog id open the sheet', async () => {
    await openSheet({ request: makeRequest({ ctx: context({ service: { ...VISIT, catalogServiceId: 'cat-1' } }) }), props: { service: { ...SERVICE, routedServiceType: 'lawn care', routedCatalogServiceId: 'cat-1' } } });
    expect(screen.getByRole('heading', { name: 'Lawn photos' })).toBeTruthy();
  });
});

describe('zero stock', () => {
  const EMPTY_CATALOG = [{ ...CATALOG[0], inventory_on_hand: '0.0000', inventory_unit: 'fl_oz' }, CATALOG[1], CATALOG[2]];
  const open = (props = {}, ctx = plannedOne('spot_treatment')) => openSheet({ request: makeRequest({ ctx }), props: { catalog: EMPTY_CATALOG, ...props } });

  test('holds Complete on a non-member visit, says so, and a stock refresh releases it', async () => {
    await open();
    await analyze();
    await waitFor(() => expect(footerNote()).toBe('Talak 7.9% shows 0 in stock. Update inventory, then tap Check stock.'));
    expect(completeButton().disabled).toBe(true);
    catalogAnswer = { products: [{ ...EMPTY_CATALOG[0], inventory_on_hand: '40.0000' }] };
    fireEvent.click(screen.getByRole('button', { name: 'Check stock' }));
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    expect(footerNote()).toBe('');
  });

  test('does not hold a product with no amount (the server deducts nothing)', async () => {
    await open({}, plannedOne('spot_treatment', { amount: null }));
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
  });

  test('does not hold a real WaveGuard tier lawn visit (the server lets stock go negative)', async () => {
    await open({ service: { ...SERVICE, waveguardTier: 'Gold' } });
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
  });

  test('holds a tier the server does not count (Commercial, or none)', async () => {
    await open({ service: { ...SERVICE, waveguardTier: 'Commercial' } });
    await analyze();
    await waitFor(() => expect(footerNote()).toMatch(/shows 0 in stock/));
  });

  test('the context\'s stockAdvisory wins over the schedule row, both ways', async () => {
    await open({ service: { ...SERVICE, waveguardTier: 'Gold' } }, { ...plannedOne('spot_treatment'), stockAdvisory: false });
    await analyze();
    await waitFor(() => expect(footerNote()).toMatch(/shows 0 in stock/));
    cleanup();
    await open({}, { ...plannedOne('spot_treatment'), stockAdvisory: true });
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
  });

  test('waveguard_inventory_lockout from the server reads as a correctable stock message with Check stock offered', async () => {
    completeErrors.push(refusal(400, 'waveguard_inventory_lockout', 'Talak requires 2 fl_oz, but only 1 fl_oz is on hand.'));
    await openSheet({ request: makeRequest({ ctx: plannedOne('spot_treatment') }) });
    await analyzeAndComplete();
    await screen.findByText('A product is out of stock. Update inventory, tap Check stock, then complete again.');
    expect(screen.getByRole('button', { name: 'Check stock' })).toBeTruthy();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    fireEvent.click(completeButton());
    await waitFor(() => expect(completeCalls()).toHaveLength(2));
    expect(completeCalls()[1].body.idempotencyKey).not.toBe(completeCalls()[0].body.idempotencyKey);
    expect(confirmCalls()).toHaveLength(1);
  });
});

describe('text size and look', () => {
  test('no text on the sheet, including the shared photo step, is set under 14px', async () => {
    await openSheet();
    await analyze();
    const sized = Array.from(document.querySelectorAll('[style]')).filter((el) => el.style.fontSize);
    for (const el of sized) expect(parseFloat(el.style.fontSize)).toBeGreaterThanOrEqual(14);
    const small = Array.from(document.querySelectorAll('[class]')).filter((el) => /(^|\s)text-(11|12|13)(\s|$)/.test(el.getAttribute('class')));
    expect(small).toEqual([]);
  });

  test('one admin look: Confirm assessment and Retake are both action buttons, and nothing is green', async () => {
    await openSheet();
    await analyzeOnly();
    expect(screen.getAllByRole('button', { name: 'Confirm photos' })[0].className).toContain('bg-zinc-900');
    await confirm();
    expect(screen.getByRole('button', { name: 'Retake' }).className).toContain('ui-btn-primary');
    // The confirmed state is a neutral row, not a green box.
    expect(screen.getByText('Photos confirmed').className).toContain('bg-[#F5F5F5]');
    expect(document.body.innerHTML).not.toMatch(/green|emerald|#16A34A|#10B981|rgba?\(22, 163, 74/i);
  });

  test('the sheet wears the full form\'s page look: the dialog carries the scoped class', async () => {
    await openSheet();
    expect(document.querySelector('section[role="dialog"].tech-lawn-sheet')).not.toBeNull();
    expect(document.querySelector('.tech-visit-footer .tech-visit-complete')).not.toBeNull();
  });

  test('the sheet shows no price and no estimate card', async () => {
    await openSheet();
    await analyze();
    expect(screen.queryByText(/\$\d/)).toBeNull();
    expect(screen.queryByText(/estimate|pricing/i)).toBeNull();
  });
});

// ── the full form's mobile page look: header, Details, customer block ───────
describe('header and customer block, as on the full form\'s Complete service page', () => {
  test('the title is Complete service, with an X that closes, as on every other service', async () => {
    const onClose = vi.fn();
    await openSheet({ props: { onClose } });
    expect(screen.getByRole('heading', { name: 'Complete service' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('a Details pill shows only when the parent can open the details, and opens them', async () => {
    await openSheet();
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull();
    cleanup();
    const onViewDetails = vi.fn();
    await openSheet({ props: { onViewDetails } });
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(onViewDetails).toHaveBeenCalledTimes(1);
  });

  test('the customer block: the name links to the customer, then directions, call and email links', async () => {
    customerAnswer = { customer: { email: 'pat@example.com' } };
    await openSheet({ props: { service: { ...SERVICE, customerId: 'cust-1', fullAddress: '123 Main St, Bradenton, FL 34205', customerPhone: '+19415550100' } } });
    expect(screen.getByRole('link', { name: 'Pat Jones' }).getAttribute('href')).toBe('/admin/customers?customerId=cust-1');
    const maps = screen.getByRole('link', { name: '123 Main St, Bradenton, FL 34205' });
    expect(maps.getAttribute('href')).toBe('https://www.google.com/maps/dir/?api=1&destination=123%20Main%20St%2C%20Bradenton%2C%20FL%2034205&travelmode=driving');
    expect(maps.getAttribute('target')).toBe('_blank');
    // The phone is the Waves call bridge, not a tel: link (owner 2026-10-06).
    expect(screen.queryByRole('link', { name: '+19415550100' })).toBeNull();
    const call = screen.getByRole('button', { name: 'Call Pat Jones' });
    expect(call.textContent).toBe('+19415550100');
    // No inline font/color: the contact block's CSS sizes it like the other links.
    expect(call.getAttribute('style') || '').not.toMatch(/font|color/);
    expect((await screen.findByRole('link', { name: 'pat@example.com' })).getAttribute('href')).toBe('mailto:pat@example.com');
  });

  test('tapping the phone asks Waves to ring the caller first, never dials from the handset', async () => {
    await openSheet({ props: { service: { ...SERVICE, customerId: 'cust-1', customerPhone: '+19415550100' } } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true }) });
    try {
      const phone = screen.getByRole('button', { name: 'Call Pat Jones' });
      const question = () => screen.getByRole('dialog', { name: 'Confirmation' });
      fireEvent.click(phone);
      expect(question().textContent).toMatch(/Waves will call your phone first/);
      await act(async () => { fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' })); });
      expect(fetchSpy).not.toHaveBeenCalled();
      fireEvent.click(phone);
      fireEvent.click(within(question()).getByRole('button', { name: 'Call' }));
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toMatch(/\/admin\/communications\/call$/);
      expect(JSON.parse(init.body)).toMatchObject({ to: '+19415550100', customerIdHint: 'cust-1' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('the bottom pill reads Send and finish when ready, and the page\'s own wording while off', async () => {
    await openSheet();
    expect(completeButton().textContent).toBe('Add Front photo');
    await analyze();
    await waitFor(() => expect(completeButton().textContent).toBe('Send and finish'));
  });
});

// ── Time on-site, as the full form's Complete service page shows it ─────────
describe('time on-site', () => {
  const CHECK_IN = '2026-10-05T13:00:00.000Z';
  afterEach(() => { vi.useRealTimers(); });
  const clock = () => screen.getByLabelText('Time on-site');

  test('shows the time since check-in in hours and minutes, with no seconds and no standard beside it', async () => {
    // Real timers stay for the sheet's own waits; only the clock and the tick are faked.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-10-05T14:19:39.000Z'));
    await openSheet({ props: { service: { ...SERVICE, onSiteAt: CHECK_IN } } });
    expect(within(clock()).getByText('Time on-site')).toBeTruthy();
    expect(within(clock()).getByText('1 hr 19 min')).toBeTruthy();
    expect(screen.queryByText(/^of \d+ min$/)).toBeNull();
    await act(async () => { vi.advanceTimersByTime(25000); });
    expect(within(clock()).getByText('1 hr 20 min')).toBeTruthy();
  });

  test('under an hour it reads in minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-10-05T13:07:05.000Z'));
    await openSheet({ props: { service: { ...SERVICE, onSiteAt: CHECK_IN } } });
    expect(within(clock()).getByText('7 min')).toBeTruthy();
  });

  test('with no check-in time there is no card at all, as on the full form', async () => {
    await openSheet();
    expect(screen.queryByLabelText('Time on-site')).toBeNull();
    expect(screen.queryByText('Time on-site')).toBeNull();
  });

  test('sits after the customer block and before the lawn assessment', async () => {
    await openSheet({ props: { service: { ...SERVICE, onSiteAt: CHECK_IN, customerId: 'cust-1' } } });
    const order = Array.from(document.querySelectorAll('.tech-visit-body .tech-lawn-contact, .tech-visit-body .tech-visit-on-site, .tech-visit-body h3'))
      .filter((el) => !el.closest('.tech-visit-on-site') || el.classList.contains('tech-visit-on-site'))
      .map((el) => (el.classList.contains('tech-lawn-contact') ? 'contact' : el.classList.contains('tech-visit-on-site') ? 'time on-site' : el.textContent));
    expect(order.slice(0, 4)).toEqual(['contact', 'time on-site', 'Tell me about the visit', 'Lawn photos']);
  });
});

// ── Time on-site: one line (style only; the clock is branch 2's) ─
describe('time on-site look', () => {
  test('is one line with the small label and the time', async () => {
    await openSheet({ props: { service: { ...SERVICE, onSiteAt: '2026-10-05T13:00:00.000Z' } } });
    const line = screen.getByLabelText('Time on-site');
    expect(line.classList.contains('tech-visit-on-site')).toBe(true);
    expect(line.closest('section[role="dialog"].tech-lawn-sheet')).not.toBeNull();
    expect(line.querySelector('h3.tech-visit-section-title').textContent).toBe('Time on-site');
    expect(line.querySelector('p.tech-visit-on-site-time')).not.toBeNull();
  });

  test('the stylesheet has one look for it on every service, and the cards the page\'s values on field and Waves V2 tokens in Admin', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/tech-workflow.css'), 'utf8');
    const rule = (selector) => css.split('\n').find((line) => line.startsWith(selector)) || '';
    expect(css).toContain('--tech-lawn-card-radius: 16px;');
    expect(css).toContain('--tech-card: #ffffff;');
    expect(css).toContain('--tech-border: #e5e5e5;');
    expect(css).not.toContain('.tech-lawn-sheet .tech-visit-on-site');
    expect(rule('.tech-visit-on-site {')).toContain('justify-content: space-between');
    expect(rule('.tech-visit-on-site-time')).toContain('tabular-nums');
    expect(rule('.tech-lawn-sheet .tech-visit-section-title')).not.toMatch(/text-transform|letter-spacing/);
    const wavesCss = readFileSync(resolve(process.cwd(), 'src/styles/admin-waves.css'), 'utf8');
    expect(wavesCss).toContain('.admin-shell-v2 .tech-lawn-sheet');
    expect(wavesCss).toContain('--tech-lawn-card-radius: 14px;');
  });
});

describe('the plan\'s opt-in products', () => {
  const ADD_ONS = [
    {
      productId: P_GRANULE, name: 'Green Granules', applicationMethod: 'granular_broadcast', amount: 20, amountUnit: 'lb', treatedSqft: 5000, areaUnit: 'sqft',
      ratePer1000: 4, rateUnit: 'lb', line: 'If thin turf: Green Granules', substituteFor: 'Old Feed', gateNotes: ['Granular product: apply on a spreader visit, not from the hose pass.'],
      approvedForReport: true, wateringRule: null, wateringSummary: 'Water in', mowHoldDays: null,
    },
    // On the sheet already (a planned row): read as such.
    { productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'fl_oz', line: null, substituteFor: null, gateNotes: [] },
    // Not in the sheet's catalog (inactive): cannot be built into a row, so not offered.
    { productId: 'aaaaaaaa-0000-4000-8000-000000000099', name: 'Ghost', applicationMethod: 'spot_treatment', amount: null, amountUnit: 'oz', line: null, substituteFor: null, gateNotes: [] },
  ];
  const withAddOns = () => context({ plannedProducts: { source: 'plan', items: [PLANNED[0]], addOns: ADD_ONS, month: 10 } });

  test('a product the program offers has its card and is not on the visit until it is tapped; the plan\'s longer words never show', async () => {
    await openSheet({ request: makeRequest({ ctx: withAddOns() }) });
    expect(productCard('Ghost')).toBeNull();
    expect(onLawnVisit('Green Granules')).toBe(false);
    tapCard('Green Granules');
    expect(screen.queryByText(/In place of|If thin turf/)).toBeNull();
    expect(lawnNotes('Green Granules')).toEqual(['Granular product: apply on a spreader visit, not from the hose pass.']);
  });

  // Owner 2026-12-29: "the month's products or protocols should be for recurring lawn care services".
  describe('the order of a tab', () => {
    const counted = (id, name) => ({ id, name, category: 'fertilizer', formulation: 'granular', service_lines: ['lawn'], inventory_on_hand: 9 });
    const catalog = [counted('bbbbbbbb-0000-4000-8000-0000000000b1', 'Ace Feed'), counted('bbbbbbbb-0000-4000-8000-0000000000b2', 'Mid Feed'), counted('bbbbbbbb-0000-4000-8000-0000000000b3', 'Zed Feed')];
    const cards = async (plannedProducts, extra = {}) => {
      await openSheet({ request: makeRequest({ ctx: context({ ...extra, plannedProducts }) }), props: { catalog } });
      productCard('Ace Feed');
      return productNames();
    };

    test('a recurring lawn with no program has the month\'s products first, A to Z, and nothing is picked for it', async () => {
      expect(await cards({ source: 'plan', items: [], addOns: [], month: 10, monthProductIds: [catalog[2].id, catalog[1].id] })).toEqual(['Mid Feed', 'Zed Feed', 'Ace Feed']);
      for (const { name } of catalog) expect(onLawnVisit(name)).toBe(false);
    });

    test('one of them held for this lawn is not put first', async () => {
      const held = { source: 'plan', items: [], addOns: [], month: 10, monthProductIds: [catalog[2].id, catalog[1].id], group11HeldProductIds: [catalog[2].id] };
      expect(await cards(held)).toEqual(['Mid Feed', 'Ace Feed', 'Zed Feed']);
    });

    test('a one-time lawn goes by stock and name', async () => {
      expect(await cards({ source: null, items: [], addOns: [] })).toEqual(['Ace Feed', 'Mid Feed', 'Zed Feed']);
    });
  });

  test('what is not in stock is folded to one line, opens with a tap, and stays in sight while it is on the visit', async () => {
    const feed = (id, name, onHand) => ({ id, name, category: 'fertilizer', formulation: 'granular', service_lines: ['lawn'], inventory_on_hand: onHand });
    const catalog = [feed('bbbbbbbb-0000-4000-8000-0000000000b1', 'Ace Feed', 9), feed('bbbbbbbb-0000-4000-8000-0000000000b2', 'Empty Feed', 0), feed('bbbbbbbb-0000-4000-8000-0000000000b3', 'Gone Feed', 0), feed('bbbbbbbb-0000-4000-8000-0000000000b4', 'Never Counted Feed', null)];
    await openSheet({ request: makeRequest({ ctx: context({ plannedProducts: { source: null, items: [], addOns: [] } }) }), props: { catalog } });
    productCard('Ace Feed');
    const fold = () => screen.getByRole('button', { name: /^Not in stock/ });
    expect([fold().textContent, productNames()]).toEqual(['Not in stock3 ›', ['Ace Feed']]);
    fireEvent.click(fold());
    expect(productNames()).toEqual(['Ace Feed', 'Empty Feed', 'Gone Feed', 'Never Counted Feed']);
    tapCard('Gone Feed');
    fireEvent.click(fold());
    expect(productNames()).toEqual(['Ace Feed', 'Gone Feed']);
  });

  test('a product\'s note stays in sight when another tab is open', async () => {
    await openSheet({ request: makeRequest({ ctx: withAddOns() }) });
    tapCard('Green Granules');
    fireEvent.click(screen.getByRole('tab', { name: /^Herbicide/ }));
    expect(productNames()).not.toContain('Green Granules');
    expect(lawnNotes('Green Granules')).toEqual(['Granular product: apply on a spreader visit, not from the hose pass.']);
  });

  test('a planned product the catalog does not list has its card, to take it off by', async () => {
    const ghost = { ...PLANNED[0], productId: 'aaaaaaaa-0000-4000-8000-000000000099', name: 'Ghost Spray' };
    await openSheet({ request: makeRequest({ ctx: context({ plannedProducts: { source: 'plan', items: [ghost] } }) }) });
    expect(onLawnVisit('Ghost Spray')).toBe(true);
    tapCard('Ghost Spray');
    expect(onLawnVisit('Ghost Spray')).toBe(false);
  });

  test('a tapped add-on opens with the plan\'s amount and method, marked from the protocol, sends the plan rate, and is never a skipped plan product', async () => {
    await openSheet({ request: makeRequest({ ctx: withAddOns() }) });
    tapCard('Green Granules');
    expect(pressedMethod('Green Granules')).toBe('Granular broadcast');
    expect(cardAmount('Green Granules')).toBe('20 lb');
    await analyze();
    await submit();
    const body = completeCalls()[0].body;
    expect(body.products.find((p) => p.productId === P_GRANULE)).toMatchObject({ applicationMethod: 'granular_broadcast', totalAmount: 20, amountUnit: 'lb', rate: 4, rateUnit: 'lb', areaValue: 5000 });
    expect(body.lawnProtocolCompletion).toBeUndefined();
  });

});

// ── weed spots and the spot area (GATE_LAWN_SPOT_RULES, owner 2026-10-08) ──────────
// The server decides the weed entry (the cap, the surfactant by temperature) and sends
// `spotRules` and `plannedProducts.weedMix`; the sheet only renders and enforces what it
// is given. With neither field it renders exactly as before.
describe('weed spots and the spot area', () => {
  const P_LEAD = 'bbbbbbbb-0000-4000-8000-000000000001';
  const P_CERT = 'bbbbbbbb-0000-4000-8000-000000000002';
  const P_SURF = 'bbbbbbbb-0000-4000-8000-000000000003';
  const P_BLIND = 'bbbbbbbb-0000-4000-8000-000000000004';
  const WEED_CATALOG = [
    { id: P_LEAD, name: 'Lead WG', category: 'herbicide', formulation: 'WG', default_rate_per_1000: 2, default_unit: 'oz' },
    { id: P_CERT, name: 'Cert Herbicide', category: 'herbicide', formulation: 'SC', default_rate_per_1000: 0.5, default_unit: 'fl_oz' },
    // The surfactant is a percent of the tank: the catalog may carry a rate, but it figures nothing.
    { id: P_SURF, name: 'Tank Surfactant', category: 'adjuvant', formulation: 'SL', default_rate_per_1000: 1, default_unit: 'fl_oz' },
    { id: P_BLIND, name: 'Blind Herbicide', category: 'herbicide', formulation: 'SC', default_rate_per_1000: 1, default_unit: 'fl_oz' },
    ...CATALOG,
  ];
  const addOn = (productId, name, extra = {}) => ({ productId, name, applicationMethod: 'spot_treatment', amount: null, amountUnit: 'oz', line: null, substituteFor: null, gateNotes: [], ...extra });
  // The program's rates per 1,000 sq ft and the month's water: 2 gallons per 1,000 for the lead mix, 1 for the replacement.
  const ADD_ONS = [
    addOn(P_LEAD, 'Lead WG', { ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2 }),
    addOn(P_CERT, 'Cert Herbicide', { ratePer1000: 0.028, rateUnit: 'fl_oz', carrierGalPer1000: 2 }),
    addOn(P_SURF, 'Tank Surfactant', { concentrationPct: 0.25, carrierGalPer1000: 2 }),
    addOn(P_BLIND, 'Blind Herbicide', { ratePer1000: 0.149, rateUnit: 'fl_oz', carrierGalPer1000: 1 }),
  ];
  const MIX = (overrides = {}) => ({
    mode: 'lead',
    productIds: [P_LEAD, P_CERT, P_SURF],
    groupProductIds: [P_LEAD, P_CERT, P_SURF, P_BLIND],
    replacementProductId: P_BLIND,
    note: null,
    surfactant: { productId: P_SURF, included: true, note: null },
    noAreaProductIds: [P_SURF],
    tempF: 82,
    ...overrides,
  });
  const weedContext = (mix = MIX(), extra = {}) => context({
    spotRules: true,
    plannedProducts: { source: 'plan', items: [PLANNED[0]], addOns: ADD_ONS, month: 10, weedMix: mix },
    ...extra,
  });
  const open = (ctx = weedContext()) => openSheet({ request: makeRequest({ ctx }), props: { catalog: WEED_CATALOG } });
  const sentProduct = (id) => completeCalls()[0].body.products.find((p) => p.productId === id);

  test('each weed product is its own card: one alone, both together, and the surfactant box adds the surfactant', async () => {
    await open();
    for (const name of ['Lead WG', 'Cert Herbicide', 'Blind Herbicide']) expect(productCard(name)).toBeTruthy();
    expect(productCard('Tank Surfactant')).toBeNull();
    tapCard('Lead WG');
    tapCard('Cert Herbicide');
    expect(onLawnVisit('Lead WG') && onLawnVisit('Cert Herbicide')).toBe(true);
    expect(screen.getByRole('tab', { name: 'Herbicide 2' })).toBeTruthy();
    tapCard('Cert Herbicide');
    expect(onLawnVisit('Cert Herbicide')).toBe(false);
    await analyzeAndComplete();
    expect(completeCalls()[0].body.products.map((p) => p.productId)).toEqual([P_TALAK, P_LEAD]);
  });

  test('the surfactant box saves its product with the surfactant, is one surfactant for the tank, and leaves with the last product that takes it', async () => {
    const named = { [P_LEAD]: 'Recognition Post Emergent Herbicide', [P_CERT]: 'Certainty Turf Herbicide', [P_BLIND]: 'Celsius WG', [P_SURF]: 'LESCO 90/10 Nonionic Surfactant' };
    const rename = (item, id) => ({ ...item, name: named[id] || item.name });
    const ctx = weedContext(MIX(), { plannedProducts: { source: 'plan', items: [PLANNED[0]], addOns: ADD_ONS.map((item) => rename(item, item.productId)), month: 10, weedMix: MIX() } });
    await openSheet({ request: makeRequest({ ctx }), props: { catalog: WEED_CATALOG.map((item) => rename(item, item.id)) } });
    // One line under the gallons, never a card of its own, and its tab counts the weed killers only.
    const surfactant = () => !!document.querySelector('.tech-tank-surfactant');
    // Celsius takes one on heavy weeds: its box starts off, with when to use it beside it.
    tapCard('Celsius WG');
    expect(surfactantBox('Celsius WG').getAttribute('aria-checked')).toBe('false');
    expect(productCard('Celsius WG').textContent).toContain('For heavy weeds. Not above 90°F or on a stressed lawn.');
    tapCard('Celsius WG');
    expect(surfactantBox('Recognition Post Emergent Herbicide')).toBeNull();
    tapCard('Recognition Post Emergent Herbicide');
    fireEvent.click(surfactantBox('Recognition Post Emergent Herbicide'));
    expect(onLawnVisit('Recognition Post Emergent Herbicide') && surfactant()).toBe(true);
    expect(productCard('LESCO 90/10 Nonionic Surfactant')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Herbicide 1' })).toBeTruthy();
    tapCard('Certainty Turf Herbicide');
    expect(surfactantBox('Certainty Turf Herbicide').getAttribute('aria-checked')).toBe('true');
    tapCard('Recognition Post Emergent Herbicide');
    expect(surfactant()).toBe(true);
    tapCard('Certainty Turf Herbicide');
    expect(surfactant()).toBe(false);
    // With Celsius still on, the surfactant stays, and its box takes it off.
    tapCard('Celsius WG');
    tapCard('Certainty Turf Herbicide');
    fireEvent.click(surfactantBox('Certainty Turf Herbicide'));
    tapCard('Certainty Turf Herbicide');
    expect(surfactant()).toBe(true);
    fireEvent.click(surfactantBox('Celsius WG'));
    expect(surfactant()).toBe(false);
    tapCard('Celsius WG');
    // The box off again leaves the product on.
    tapCard('Recognition Post Emergent Herbicide');
    fireEvent.click(surfactantBox('Recognition Post Emergent Herbicide'));
    fireEvent.click(surfactantBox('Recognition Post Emergent Herbicide'));
    expect(surfactant()).toBe(false);
    expect(onLawnVisit('Recognition Post Emergent Herbicide')).toBe(true);
    fireEvent.click(surfactantBox('Recognition Post Emergent Herbicide'));
    pressGallons('4');
    expect(screen.getByText('1.28 fl oz').parentElement.textContent).toBe('Surfactant 1.28 fl oz');
    await analyzeAndComplete();
    expect(sentProduct(P_SURF)).toMatchObject({ sprayedGallons: 4, totalAmount: 1.28, amountUnit: 'fl_oz', rate: 0.32, rateUnit: 'fl_oz/gal' });
  });

  test('a surfactant that no box shows has a card, and a tap takes it off', async () => {
    await open();
    pickProduct('Tank Surfactant');
    expect(screen.getByRole('tab', { name: 'Herbicide 1' })).toBeTruthy();
    tapCard('Tank Surfactant');
    expect(productCard('Tank Surfactant')).toBeNull();
    await analyzeAndComplete();
    expect(sentProduct(P_SURF)).toBeUndefined();
  });

  test('a pick stays when the tab changes, and its tab counts it', async () => {
    await open();
    tapCard('Lead WG');
    fireEvent.click(screen.getByRole('tab', { name: 'Fertilizer' }));
    expect(productNames()).not.toContain('Lead WG');
    fireEvent.click(screen.getByRole('tab', { name: 'Herbicide 1' }));
    expect(onLawnVisit('Lead WG')).toBe(true);
    expect(cardAmount('Lead WG')).toBe('12 g');
  });

  // Owner 2026-10-09: every lawn product is in the search. Owner 2026-10-30: a yearly limit is a warning, never a block, so a limit keeps none out.
  test('the search lists every weed product and the surfactant', async () => {
    await open(weedContext(MIX({
      productIds: [P_LEAD, P_CERT], note: 'Surfactant left out: it is 90°F or hotter.',
      surfactant: { productId: P_SURF, included: false, note: 'Surfactant left out: it is 90°F or hotter.' }, tempF: 93,
    })));
    for (const name of ['Lead WG', 'Tank Surfactant', 'Blind Herbicide']) {
      expect(within(searchProducts(name)).getAllByRole('button').length).toBe(1);
    }
  });

  test('a member at its own yearly limit while the lead stays open is still in the search (a limit only warns)', async () => {
    await open(weedContext(MIX({ productIds: [P_LEAD], blockedIds: [P_CERT], surfactant: null, note: 'Cert yearly limit reached; left out.' })));
    expect(within(searchProducts('Lead WG')).getAllByRole('button', { name: /^Lead WG/ }).length).toBeGreaterThan(0);
    expect(within(searchProducts('Cert Herbicide')).getAllByRole('button', { name: /^Cert Herbicide/ }).length).toBeGreaterThan(0);
  });

  test('lead at its yearly limit: the search lists the lead too, with the replacement and the members (a limit only warns)', async () => {
    await open(weedContext(MIX({ mode: 'replacement', productIds: [P_BLIND], blockedIds: [P_LEAD], surfactant: null, note: 'Lead yearly limit reached; Blind is used in its place.' })));
    for (const name of ['Blind Herbicide', 'Tank Surfactant']) {
      expect(within(searchProducts(name)).getAllByRole('button').length).toBe(1);
    }
    expect(within(searchProducts('Lead WG')).getAllByRole('button', { name: /^Lead WG/ }).length).toBeGreaterThan(0);
  });

  test('when the limits could not be read the search lists the weed products again', async () => {
    await open(weedContext(MIX({ mode: 'unavailable', productIds: [], surfactant: null, note: 'The weed-spray limits could not be checked. Use Other product for what you sprayed.' })));
    expect(within(searchProducts('Lead WG')).getAllByRole('button', { name: /Lead WG/ }).length).toBeGreaterThan(0);
  });

  test('the gallons start at what the whole lawn takes, and one pick works out every product in the tank; no area goes on the record', async () => {
    await open();
    tapCard('Lead WG');
    tapCard('Cert Herbicide');
    const pressed = () => within(screen.getByRole('group', { name: 'Gallons sprayed' })).getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent);
    // The property's lawn at the mix's 2 gallons per 1,000 sq ft.
    expect(pressed()).toEqual(['10']);
    await analyze();
    pressGallons('4');
    expect(pressed()).toEqual(['4']);
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentProduct(P_LEAD)).toMatchObject({ applicationMethod: 'spot_treatment', sprayedGallons: 4, totalAmount: 4.819, amountUnit: 'g' });
    expect(sentProduct(P_CERT)).toMatchObject({ sprayedGallons: 4, totalAmount: 0.056, amountUnit: 'fl_oz' });
    for (const id of [P_LEAD, P_CERT]) expect(sentProduct(id).areaValue).toBeUndefined();
  });

  test.each([
    ['Spot treatment', 'spot_treatment'],
    ['Broadcast spray', 'broadcast_spray'],
  ])('a surfactant the program has no line for goes in its product\'s tank and follows its gallons: %s', async (label, method) => {
    const catalog = [
      { id: P_LEAD, name: 'Certainty Turf Herbicide', category: 'herbicide', formulation: 'WG', default_rate_per_1000: 0.085, default_unit: 'oz', inventory_on_hand: 5 },
      { id: P_SURF, name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant', formulation: 'SL', default_rate: 0.32, default_unit: 'fl_oz/gal' },
      ...CATALOG,
    ];
    const ctx = weedContext(null, { plannedProducts: { source: 'plan', items: [PLANNED[0]], month: 10, weedMix: null, addOns: [] } });
    await openSheet({ request: makeRequest({ ctx }), props: { catalog } });
    tapCard('Certainty Turf Herbicide');
    fireEvent.click(surfactantBox('Certainty Turf Herbicide'));
    pickMethod('Certainty Turf Herbicide', label);
    pressGallons('4');
    await analyzeAndComplete();
    expect(sentProduct(P_LEAD)).toMatchObject({ applicationMethod: method });
    expect(sentProduct(P_SURF)).toMatchObject({ applicationMethod: method, totalAmount: 1.28, amountUnit: 'fl_oz', rate: 0.32, rateUnit: 'fl_oz/gal' });
  });

  test('two products in one tank share its water: a product mixed in less water alone never goes down above its own rate', async () => {
    await open();
    // Blind calls for 1 gallon per 1,000 sq ft, the lead for 2. In the lead's 2 gallons, 4 gallons cover 2,000 sq ft: 0.149 x 2.
    tapCard('Blind Herbicide');
    tapCard('Lead WG');
    pressGallons('4');
    await analyzeAndComplete();
    expect(sentProduct(P_BLIND).totalAmount).toBeCloseTo(0.298, 3);
    expect(sentProduct(P_LEAD).totalAmount).toBeCloseTo(4.819, 3);
  });

  describe('two whole-lawn sprays in one tank, one mixed in 1 gallon per 1,000 sq ft alone and one in 2', () => {
    const lawnSpray = (productId, name, ratePer1000, carrierGalPer1000) => addOn(productId, name, { applicationMethod: 'broadcast_spray', ratePer1000, rateUnit: 'fl_oz', carrierGalPer1000 });
    const twoSprays = () => weedContext(MIX({ mode: 'none', productIds: [], groupProductIds: [], surfactant: null }), {
      plannedProducts: { source: 'plan', items: [PLANNED[0]], month: 10, weedMix: null, addOns: [lawnSpray(P_BLIND, 'Blind Herbicide', 1, 1), lawnSpray(P_CERT, 'Cert Herbicide', 0.5, 2)] },
    });

    test('gallons picked before the second product still give each its own rate, and taking one off brings the other back', async () => {
      await open(twoSprays());
      const amount = () => cardAmount('Blind Herbicide');
      tapCard('Blind Herbicide');
      pressGallons('4');
      expect(amount()).toBe('4 fl oz');
      tapCard('Cert Herbicide');
      expect(amount()).toBe('2 fl oz');
      tapCard('Cert Herbicide');
      expect(amount()).toBe('4 fl oz');
      tapCard('Cert Herbicide');
      await analyzeAndComplete();
      // 4 gallons at 2 per 1,000 sq ft cover 2,000 sq ft.
      expect(sentProduct(P_BLIND)).toMatchObject({ totalAmount: 2, amountUnit: 'fl_oz' });
      expect(sentProduct(P_CERT)).toMatchObject({ totalAmount: 1, amountUnit: 'fl_oz' });
    });

    const cert = () => cardAmount('Cert Herbicide');
    test('an amount for one works out the gallons, the square feet and the other product\'s amount', async () => {
      await joined();
      typeAmount('Blind Herbicide', '3');
      // 3 fl oz at 1 per 1,000 sq ft is 3,000 sq ft: 6 gallons at 2, and 1.5 fl oz of the other.
      expect([cardAmount('Blind Herbicide'), cert()]).toEqual(['3 fl oz', '1.5 fl oz']);
      expect(within(screen.getByRole('group', { name: /^Gallons sprayed/ })).getByRole('button', { name: '6' }).getAttribute('aria-pressed')).toBe('true');
      expect(sqftTreated('Blind Herbicide').placeholder).toBe('about 3,000');
      // Back the other way: the numbers come out the same.
      typeAmount('Cert Herbicide', '1.5');
      expect(cardAmount('Blind Herbicide')).toBe('3 fl oz');
      // The one it was typed on comes off: the tank stays at what it came to.
      tapCard('Cert Herbicide');
      expect(cardAmount('Blind Herbicide')).toBe('3 fl oz');
      await analyzeAndComplete();
      expect(sentProduct(P_BLIND)).toMatchObject({ totalAmount: 3, areaValue: 3000 });
    });

    test('Different mix: amounts and gallons stand apart, and no square feet are worked out', async () => {
      await joined();
      fireEvent.click(screen.getByRole('switch', { name: /^Different mix/ }));
      typeAmount('Blind Herbicide', '3');
      expect([cardAmount('Blind Herbicide'), cert()]).toEqual(['3 fl oz', '1 fl oz']);
      expect([sqftTreated('Blind Herbicide').value, sqftTreated('Blind Herbicide').placeholder]).toEqual(['', '']);
      fireEvent.click(within(screen.getByRole('group', { name: /^Gallons sprayed/ })).getByRole('button', { name: '2' }));
      expect([cardAmount('Blind Herbicide'), cert()]).toEqual(['3 fl oz', '1 fl oz']);
      expect(screen.getAllByText('Enter the square feet treated for Blind Herbicide.', { exact: false }).length).toBeGreaterThan(0);
      await analyzeAndComplete();
      expect(sentProduct(P_BLIND)).toMatchObject({ totalAmount: 3, areaValue: null, sprayEntry: { entered: 'mix', typed: ['amount', 'gallons'], gallons: 2 } });
      expect(sentProduct(P_BLIND).sprayEntry.estimatedSqft).toBeUndefined();
    });

    test('Different mix: an amount that is cleared stays empty, and gallons nobody entered do not come along', async () => {
      await joined();
      typeAmount('Blind Herbicide', '3');
      fireEvent.click(screen.getByRole('switch', { name: /^Different mix/ }));
      const group = () => within(screen.getByRole('group', { name: /^Gallons sprayed/ }));
      expect(group().queryAllByRole('button', { pressed: true })).toEqual([]);
      fireEvent.click(group().getByRole('button', { name: '4' }));
      typeAmount('Blind Herbicide', '');
      expect([cardAmount('Blind Herbicide'), cert()]).toEqual(['How much?', '1.5 fl oz']);
      await analyzeAndComplete();
      // The other product's amount came along as it was worked out: it is recorded, and not as typed.
      expect(sentProduct(P_CERT)).toMatchObject({ totalAmount: 1.5, sprayEntry: { entered: 'mix', typed: ['gallons'], gallons: 4 } });
    });

    test('an amount past the whole lawn: every product of the tank shows the rate the lawn got, and none sends its normal one', async () => {
      await joined();
      typeAmount('Blind Herbicide', '8');
      productCard('Cert Herbicide');
      expect(within(amountBlock('Blind Herbicide')).getByText('1.6 fl oz per 1,000 sq ft on 5,000')).toBeTruthy();
      expect(within(amountBlock('Cert Herbicide')).getByText('0.8 fl oz per 1,000 sq ft on 5,000')).toBeTruthy();
      await analyzeAndComplete();
      for (const id of [P_BLIND, P_CERT]) { expect(sentProduct(id).areaValue).toBe(5000); expect(sentProduct(id).rate).toBe(id === P_BLIND ? 1.6 : 0.8); }
    });

    test('gallons picked past the whole lawn stay the ones picked', async () => {
      await open(twoSprays());
      fireEvent.change(lawnSizeBox(), { target: { value: '1000' } });
      tapCard('Blind Herbicide');
      pressGallons('4');
      const group = () => within(screen.getByRole('group', { name: 'Gallons sprayed' }));
      expect(group().getAllByRole('button', { pressed: true }).map((button) => button.textContent)).toEqual(['4']);
    });

    test('Different mix taken off goes by the amount typed last, not by one that only came along', async () => {
      await joined();
      typeAmount('Cert Herbicide', '1.5');
      const box = () => screen.getByRole('switch', { name: /^Different mix/ });
      fireEvent.click(box());
      typeAmount('Cert Herbicide', '2');
      expect(cardAmount('Blind Herbicide')).toBe('3 fl oz');
      fireEvent.click(box());
      expect([cardAmount('Blind Herbicide'), cert()]).toEqual(['4 fl oz', '2 fl oz']);
    });

    test('Different mix on and off again with nothing entered leaves everything as it was', async () => {
      await joined();
      typeAmount('Blind Herbicide', '3');
      const was = [cardAmount('Blind Herbicide'), cert()];
      const box = () => screen.getByRole('switch', { name: /^Different mix/ });
      fireEvent.click(box());
      fireEvent.click(box());
      expect([cardAmount('Blind Herbicide'), cert()]).toEqual(was);
      await analyzeAndComplete();
      expect(sentProduct(P_BLIND).sprayEntry).toMatchObject({ entered: 'amount', typed: ['amount'] });
      expect(sentProduct(P_CERT).sprayEntry).toMatchObject({ entered: 'amount', typed: [] });
    });

    test('Different mix does not bring back an amount that was emptied', async () => {
      await joined();
      typeAmount('Blind Herbicide', '3');
      fireEvent.click(within(screen.getByRole('group', { name: /^Gallons sprayed/ })).getByRole('button', { name: 'Other' }));
      expect(cardAmount('Blind Herbicide')).toBe('How much?');
      fireEvent.click(screen.getByRole('switch', { name: /^Different mix/ }));
      expect(cardAmount('Blind Herbicide')).toBe('How much?');
    });

    test('Different mix taken off puts the tank back to one answer, its gallons', async () => {
      await joined();
      const box = () => screen.getByRole('switch', { name: /^Different mix/ });
      fireEvent.click(box());
      typeAmount('Blind Herbicide', '3');
      fireEvent.click(box());
      expect(box().getAttribute('aria-checked')).toBe('false');
      expect([cardAmount('Blind Herbicide'), cert()]).toEqual(['2 fl oz', '1 fl oz']);
      expect(sqftTreated('Blind Herbicide').placeholder).toBe('about 2,000');
    });

    const joined = async () => {
      await open(twoSprays());
      tapCard('Blind Herbicide');
      pressGallons('4');
      tapCard('Cert Herbicide');
      expect(cert()).toBe('1 fl oz');
    };

    test.each([
      ['is taken off', () => tapCard('Blind Herbicide')],
      ['goes to spots', () => pickMethod('Blind Herbicide', 'Spot treatment')],
    ])('the gallons stay with the tank when the product they were picked on %s', async (_what, change) => {
      await joined();
      change();
      expect(cert()).toBe('1 fl oz');
    });

    test('a product moved to its own spot tank is worked out from its gallons there: 4 gallons at 1 fl oz a gallon', async () => {
      await joined();
      pickMethod('Blind Herbicide', 'Spot treatment');
      await analyzeAndComplete();
      expect(sentProduct(P_BLIND)).toMatchObject({ applicationMethod: 'spot_treatment', sprayedGallons: 4, totalAmount: 4, amountUnit: 'fl_oz' });
      expect(sentProduct(P_CERT)).toMatchObject({ totalAmount: 1 });
    });

    test('new gallons after a product left the tank are for the ones still in it', async () => {
      await joined();
      tapCard('Blind Herbicide');
      pressGallons('2');
      expect(cert()).toBe('0.5 fl oz');
    });

    test('an amount typed after the gallons stands when a product joins the tank', async () => {
      await open(twoSprays());
      tapCard('Blind Herbicide');
      pressGallons('4');
      typeAmount('Blind Herbicide', '3');
      tapCard('Cert Herbicide');
      expect(cardAmount('Blind Herbicide')).toBe('3 fl oz');
      await analyzeAndComplete();
      expect(sentProduct(P_BLIND)).toMatchObject({ totalAmount: 3, amountUnit: 'fl_oz' });
    });
  });

  test('"Other" opens a box for the gallons ; a new pick replaces them', async () => {
    await open();
    tapCard('Lead WG');
    pressGallons('Other');
    const box = () => screen.queryByRole('spinbutton', { name: 'Gallons sprayed' });
    expect(box().value).toBe('');
    fireEvent.change(box(), { target: { value: '41' } });
    expect(screen.getByText('Enter 40 gallons or less.')).toBeTruthy();
    fireEvent.change(box(), { target: { value: '5' } });
    expect(cardAmount('Lead WG')).toMatch(/^6(\.\d+)? g$/);
    pressGallons('½');
    expect(box()).toBeNull();
    expect(cardAmount('Lead WG')).toMatch(/^0\.6\d* g$/);
  });

  // Owner 2026-12-26: a spray is entered in the gallons used.
  const gallons = () => within(screen.getByRole('group', { name: 'Gallons sprayed' }));
  const soloContext = (item, extra = {}) => weedContext(MIX(), {
    plannedProducts: { source: 'plan', items: [PLANNED[0]], month: 10, weedMix: MIX({ mode: 'none', productIds: [], groupProductIds: [], surfactant: null }), addOns: [{ ...addOn(P_LEAD, 'Lead WG'), ...item }] },
    ...extra,
  });

  test('a program spot spray opens at the gallons the whole lawn takes, with everything filled in', async () => {
    await open(soloContext({ ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2, line: 'Lead WG — a long protocol paragraph' }));
    tapCard('Lead WG');
    // 5,000 sq ft at 2 gallons per 1,000 is 10 gallons; 0.5 oz in 2 gallons is 7.087 g in each.
    expect(cardAmount('Lead WG')).toBe('70.9 g');
    const panel = within(screen.getByRole('tabpanel'));
    // Its square feet, its gallons (buttons) and its amount: any one of them, and nothing else.
    expect(panel.getAllByRole('spinbutton')).toEqual([sqftTreated('Lead WG'), amountField('Lead WG')]);
    expect(sqftTreated('Lead WG').value).toBe('5000');
    expect(howSelect('Lead WG')).toBeNull();
    for (const gone of [/Treating/, /Area sprayed/, /^How$/, /protocol paragraph/, /^(All|Front|Back|Left|Right)( side)?$/]) expect(panel.queryByText(gone)).toBeNull();
    fireEvent.click(gallons().getByRole('button', { name: '4' }));
    expect(cardAmount('Lead WG')).toBe('28.4 g');
    // 4 gallons at 2 per 1,000 sq ft, marked as worked out.
    expect([sqftTreated('Lead WG').value, sqftTreated('Lead WG').placeholder]).toEqual(['', 'about 2,000']);
    await analyzeAndComplete();
    // The gallons and the program's rate go on the record. The estimate is beside the product, never as its area.
    expect(sentProduct(P_LEAD).sprayEntry).toEqual({ entered: 'gallons', typed: ['gallons'], gallons: 4, estimatedSqft: 2000 });
    expect(sentProduct(P_LEAD)).toMatchObject({ applicationMethod: 'spot_treatment', sprayedGallons: 4, rate: 0.5, rateUnit: 'oz' });
    expect(sentProduct(P_LEAD).totalAmount).toBeCloseTo(sentProduct(P_LEAD).amountUnit === 'g' ? 28.35 : 1, 1);
    for (const gone of ['areaValue', 'areaUnit', 'areaPlaces', 'areaPlace', 'troubleType']) expect(sentProduct(P_LEAD)[gone]).toBeUndefined();
  });

  test('a whole-lawn spray looks the same: gallons, amount; other gallons change the amount and the area with it', async () => {
    const whole = { ...PLANNED[0], amount: 5, treatedSqft: 5000, ratePer1000: 1, carrierGalPer1000: 2 };
    await open(weedContext(MIX(), { plannedProducts: { source: 'plan', items: [whole], month: 10, weedMix: MIX(), addOns: [] } }));
    expect(cardAmount('Talak 7.9%')).toBe('5 fl oz');
    const names = gallons().getAllByRole('button').map((button) => button.textContent.trim());
    expect(names).toEqual(['10', '¼', '½', '¾', '1', '2', '3', '4', 'Other']);
    fireEvent.click(gallons().getByRole('button', { name: '4' }));
    expect(cardAmount('Talak 7.9%')).toBe('2 fl oz');
    await analyzeAndComplete();
    expect(sentProduct(P_TALAK)).toMatchObject({ applicationMethod: 'broadcast_spray', totalAmount: 2, amountUnit: 'fl_oz', areaValue: 2000, areaUnit: 'sqft', sprayEntry: { entered: 'gallons', typed: ['gallons'], gallons: 4, estimatedSqft: 2000 } });
    // The plan's rate no longer describes that amount.
    expect(sentProduct(P_TALAK).rate).toBeUndefined();
  });

  test('whole-lawn gallons left empty, zero or impossible never keep the earlier amount, and Complete asks for them', async () => {
    const whole = { ...PLANNED[0], amount: 5, treatedSqft: 5000, ratePer1000: 1, carrierGalPer1000: 2 };
    await open(weedContext(MIX(), { plannedProducts: { source: 'plan', items: [whole], month: 10, weedMix: MIX(), addOns: [] } }));
    productCard('Talak 7.9%');
    const typed = (value) => fireEvent.change(gallons().getByRole('spinbutton', { name: 'Gallons sprayed' }), { target: { value } });
    await analyze();
    fireEvent.click(gallons().getByRole('button', { name: 'Other' }));
    expect(cardAmount('Talak 7.9%')).toBe('How much?');
    for (const bad of ['3', '', '3', '0', '3', '5000']) {
      typed(bad);
      if (bad === '3') expect(cardAmount('Talak 7.9%')).toBe('1.5 fl oz');
      else {
        expect(cardAmount('Talak 7.9%')).toBe('How much?');
        expect(footerNote()).toBe('Pick how many gallons of Talak 7.9% you sprayed.');
      }
    }
  });

  test('the same product found in the search opens in gallons too, not as an amount in grams', async () => {
    await open(soloContext({ ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2 }));
    fireEvent.change(await screen.findByLabelText('Search products'), { target: { value: 'Lead WG' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /^Lead WG/ }));
    expect(cardAmount('Lead WG')).toBe('70.9 g');
    expect(screen.getByRole('group', { name: 'Gallons sprayed' })).toBeTruthy();
    expect(within(screen.getByRole('tabpanel')).getAllByRole('spinbutton')).toEqual([sqftTreated('Lead WG'), amountField('Lead WG')]);
  });
  test('square feet typed for a spot spray set its gallons and its amount, and go on the record as typed', async () => {
    await open(soloContext({ ratePer1000: 0.2203, rateUnit: 'oz', carrierGalPer1000: 4 }));
    tapCard('Lead WG');
    fireEvent.change(sqftTreated('Lead WG'), { target: { value: '1500' } });
    // 1,500 sq ft at 4 gallons per 1,000 is 6 gallons; 0.2203 oz per 1,000 is 9.37 g.
    expect(gallons().getByRole('button', { name: '6' }).getAttribute('aria-pressed')).toBe('true');
    expect(cardAmount('Lead WG')).toBe('9.37 g');
    await analyzeAndComplete();
    expect(sentProduct(P_LEAD)).toMatchObject({ applicationMethod: 'spot_treatment', areaValue: 1500, areaUnit: 'sqft', rate: 0.2203, rateUnit: 'oz', sprayEntry: { entered: 'sqft', typed: ['sqft'], gallons: 6 } });
    // Nobody entered the gallons: they are beside the product as worked out, not as sprayed.
    expect(sentProduct(P_LEAD).sprayedGallons).toBeUndefined();
    // The customer's report reads the size only from this marker (owner 2026-12-30: it stays as it is).
    expect(completeCalls()[0].body.lawnFast.spotAreas).toBeUndefined();
  });
  test('gallons past the whole lawn on a spot spray send the rate the lawn got, so its warnings show, and no area', async () => {
    await open(soloContext({ ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2 }));
    tapCard('Lead WG');
    fireEvent.click(gallons().getByRole('button', { name: 'Other' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Gallons sprayed' }), { target: { value: '12' } });
    await analyzeAndComplete();
    // 3 oz on 5,000 sq ft is 0.6 oz for each 1,000: in the program's own unit, not the grams on the sheet, as the year's limits add it up.
    expect(sentProduct(P_LEAD)).toMatchObject({ amountUnit: 'g', rate: 0.6, rateUnit: 'oz' });
    expect(sentProduct(P_LEAD).areaValue).toBeUndefined();
  });
  test('an amount typed for a spot spray sends its normal rate, as the gallons do', async () => {
    await open(soloContext({ ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2 }));
    tapCard('Lead WG');
    typeAmount('Lead WG', '10');
    await analyzeAndComplete();
    expect(sentProduct(P_LEAD)).toMatchObject({ totalAmount: 10, rate: 0.5, rateUnit: 'oz' });
  });
  test('Different mix with gallons and no amount asks for the amount', async () => {
    await open(soloContext({ ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2 }));
    tapCard('Lead WG');
    fireEvent.click(screen.getByRole('switch', { name: /^Different mix/ }));
    typeAmount('Lead WG', '');
    fireEvent.click(gallons().getByRole('button', { name: '2' }));
    await analyze();
    expect(screen.getAllByText('Enter the amount used for Lead WG.').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Pick how many gallons/)).toBeNull();
  });
  test('Different mix on a spot spray nobody gave a size: the whole lawn it opened at is not recorded as its area', async () => {
    await open(soloContext({ ratePer1000: 0.2203, rateUnit: 'oz', carrierGalPer1000: 4 }));
    tapCard('Lead WG');
    fireEvent.click(screen.getByRole('switch', { name: /^Different mix/ }));
    expect(sqftTreated('Lead WG').value).toBe('');
    fireEvent.click(gallons().getByRole('button', { name: '2' }));
    await analyzeAndComplete();
    expect(sentProduct(P_LEAD)).toMatchObject({ sprayedGallons: 2, sprayEntry: { entered: 'mix', typed: ['gallons'], gallons: 2 } });
    expect(sentProduct(P_LEAD).areaValue).toBeUndefined();
  });
  test('a small patch keeps its own gallons, and the last thing entered wins', async () => {
    await open(soloContext({ ratePer1000: 0.5, rateUnit: 'oz', carrierGalPer1000: 2 }));
    tapCard('Lead WG');
    fireEvent.change(sqftTreated('Lead WG'), { target: { value: '130' } });
    // 0.26 gallons, not rounded up to 0.3: that would be above the label rate.
    expect(cardAmount('Lead WG')).toBe('1.84 g');
    fireEvent.click(gallons().getByRole('button', { name: '1' }));
    expect([sqftTreated('Lead WG').placeholder, cardAmount('Lead WG')]).toEqual(['about 500', '7.09 g']);
    fireEvent.change(sqftTreated('Lead WG'), { target: { value: '9000' } });
    expect(screen.getByText('The lawn is 5,000 sq ft.')).toBeTruthy();
    // The owner's own way in: 28.35 g at 0.5 oz per 1,000 sq ft.
    typeAmount('Lead WG', '28.35');
    expect([sqftTreated('Lead WG').value, sqftTreated('Lead WG').placeholder]).toEqual(['', 'about 2,000']);
    expect(gallons().getByRole('button', { name: '4' }).getAttribute('aria-pressed')).toBe('true');
    await analyzeAndComplete();
    expect(sentProduct(P_LEAD)).toMatchObject({ totalAmount: 28.35, amountUnit: 'g', sprayEntry: { entered: 'amount', typed: ['amount'], gallons: 4, estimatedSqft: 2000 } });
    // Worked-out gallons are never recorded as sprayed, and worked-out feet never as the area.
    for (const gone of ['areaValue', 'areaUnit', 'sprayedGallons']) expect(sentProduct(P_LEAD)[gone]).toBeUndefined();
  });

  test('an amount past the whole lawn warns, shows the rate the lawn got, and is recorded on the lawn, not on more of it', async () => {
    await open(weedContext(MIX(), { plannedProducts: { source: 'plan', items: [{ ...PLANNED[0], amount: 5, treatedSqft: 5000, ratePer1000: 1, carrierGalPer1000: 2 }], month: 10, weedMix: MIX(), addOns: [] } }));
    typeAmount('Talak 7.9%', '8');
    expect(sqftTreated('Talak 7.9%').placeholder).toBe('about 8,000');
    expect(screen.getByText('The lawn is 5,000 sq ft.')).toBeTruthy();
    expect(screen.getByText('1.6 fl oz per 1,000 sq ft on 5,000')).toBeTruthy();
    await analyzeAndComplete();
    expect(sentProduct(P_TALAK)).toMatchObject({ totalAmount: 8, areaValue: 5000, sprayEntry: { estimatedSqft: 8000 } });
  });

  test('gallons at a water rate nobody has on file give no area: not a guess, and not the whole lawn', async () => {
    await open(weedContext(MIX(), { plannedProducts: { source: 'plan', items: [{ ...PLANNED[0], amount: 5, treatedSqft: 5000, ratePer1000: 1 }], month: 10, weedMix: MIX(), addOns: [] } }));
    productCard('Talak 7.9%');
    fireEvent.click(gallons().getByRole('button', { name: '4' }));
    expect([sqftTreated('Talak 7.9%').value, sqftTreated('Talak 7.9%').placeholder]).toEqual(['', '']);
    expect([...document.querySelectorAll('.tech-visit-footer .tech-visit-status--warn')].map((node) => node.textContent)).toContain('Enter the square feet treated for Talak 7.9%.');
    await analyzeAndComplete();
    expect(sentProduct(P_TALAK)).toMatchObject({ totalAmount: 2, areaValue: null });
    expect(sentProduct(P_TALAK).sprayEntry).toEqual({ entered: 'gallons', typed: ['gallons'], gallons: 4 });
  });

  test('a granule: pounds work out the square feet, square feet the pounds, and it has no gallons', async () => {
    const bag = { productId: P_GRANULE, name: 'Green Granules', applicationMethod: 'granular_broadcast', amount: 20, amountUnit: 'lb', treatedSqft: 5000, areaUnit: 'sqft', ratePer1000: 4, rateUnit: 'lb' };
    await open(weedContext(MIX(), { plannedProducts: { source: 'plan', items: [bag], month: 10, weedMix: MIX(), addOns: [] } }));
    typeAmount('Green Granules', '6');
    expect(sqftTreated('Green Granules').placeholder).toBe('about 1,500');
    expect(screen.queryByRole('group', { name: /^Gallons/ })).toBeNull();
    fireEvent.change(sqftTreated('Green Granules'), { target: { value: '2000' } });
    expect(cardAmount('Green Granules')).toBe('8 lb');
    typeAmount('Green Granules', '6');
    await analyzeAndComplete();
    expect(sentProduct(P_GRANULE)).toMatchObject({ totalAmount: 6, amountUnit: 'lb', areaValue: 1500, sprayEntry: { entered: 'amount', typed: ['amount'], estimatedSqft: 1500 } });
  });

  test('a program spot spray with no water rate of its own goes by the usual 2 gallons per 1,000 sq ft', async () => {
    await open(soloContext({ ratePer1000: 0.5, rateUnit: 'oz' }));
    tapCard('Lead WG');
    expect(gallons().getByRole('button', { name: '10' }).getAttribute('aria-pressed')).toBe('true');
    expect(cardAmount('Lead WG')).toBe('70.9 g');
  });

  test('a planned spot row never carries the plan\'s estimated quantity: its card asks, and Complete waits for the amount', async () => {
    // The plan sized this spot from its own estimate of the area (9 fl oz on 1,500 sq ft).
    const planned = { ...PLANNED[1], amount: 9, amountUnit: 'fl_oz', treatedSqft: 1500, areaUnit: 'sqft' };
    await open(weedContext(MIX({ mode: 'none', productIds: [], note: null, surfactant: null }), { plannedProducts: { source: 'plan', items: [planned], addOns: [], month: 10 } }));
    expect(cardAmount('Iron Plus')).toBe('How much?');
    await analyze();
    await waitFor(() => expect(footerNote()).toBe('Enter the amount used for Iron Plus.'));
  });

  test('a spot row with no water rate on file asks for the amount alone', async () => {
    await open(weedContext(MIX({ mode: 'none', productIds: [], note: null, surfactant: null }), { plannedProducts: { source: 'plan', items: [{ ...PLANNED[1], amount: null }], addOns: [], month: 10 } }));
    await analyze();
    await waitFor(() => expect(footerNote()).toBe('Enter the amount used for Iron Plus.'));
    // Its own control, since it is not a weed-mix row.
    typeAmount('Iron Plus', '3');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentProduct(P_IRON)).toMatchObject({ applicationMethod: 'spot_treatment', totalAmount: 3 });
    expect(sentProduct(P_IRON).areaValue).toBeUndefined();
  });

  describe('no spot row is named as having a recorded area (GATE_LAWN_REPORT_FACTS)', () => {
    const spotContext = (extra = {}) => weedContext(MIX(), extra);

    test('weed products are never named: gallons are not an area, so the report says plain "Spot treatment"', async () => {
      await open(spotContext({ lawnReportFacts: true }));
      tapCard('Lead WG');
      await analyzeAndComplete();
      expect(completeCalls()[0].body.lawnFast).not.toHaveProperty('spotAreas');
    });

    test('a spot row sized by a typed amount is not named (its card says plain "Spot treatment"); nothing is sent when no row has an area', async () => {
      await open(weedContext(MIX({ mode: 'none', productIds: [], note: null, surfactant: null }), { lawnReportFacts: true, plannedProducts: { source: 'plan', items: [{ ...PLANNED[1], amount: null }], addOns: [], month: 10 } }));
      await analyze();
      typeAmount('Iron Plus', '3');
      await waitFor(() => expect(completeButton().disabled).toBe(false));
      await submit();
      expect(sentProduct(P_IRON)).toMatchObject({ applicationMethod: 'spot_treatment', totalAmount: 3 });
      expect(completeCalls()[0].body.lawnFast).not.toHaveProperty('spotAreas');
    });
  });

  test('a whole-lawn row has no area box and is unchanged', async () => {
    await open(weedContext(MIX({ mode: 'none', productIds: [], note: null, surfactant: null })));
    productCard('Talak 7.9%');
    expect(screen.queryByLabelText(AREA_LABEL)).toBeNull();
    await analyze();
    await submit();
    expect(sentProduct(P_TALAK)).toMatchObject({ applicationMethod: 'broadcast_spray', areaValue: 6000, areaUnit: 'sqft' });
  });

  test('with no new context fields the sheet is exactly as before: a spot row asks for no area and does not hold Complete', async () => {
    await openSheet();
    expect(screen.queryByLabelText(AREA_LABEL)).toBeNull();
    expect(screen.queryByRole('group', { name: 'Weed spots' })).toBeNull();
    await analyze();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentProduct(P_IRON).areaValue).toBeUndefined();
    expect(sentProduct(P_IRON).areaUnit).toBeUndefined();
  });

});


// ── Suggested from this lawn (GATE_LAWN_TREATMENT_GUIDE, owner 2026-10-08) ──────────────
// The server decides every card (rules, products, caps); the sheet asks once the assessment is
// confirmed, renders the cards between the plan's rows and the protocol add-ons, performs their
// taps and reports what the tech did on /complete. With no `treatmentGuide` flag it is exactly as before.
describe('suggested from this lawn', () => {
  const P_LEAD = 'cccccccc-0000-4000-8000-000000000001';
  const P_CERT = 'cccccccc-0000-4000-8000-000000000002';
  const P_ART = 'cccccccc-0000-4000-8000-000000000003';
  const P_VEL = 'cccccccc-0000-4000-8000-000000000004';
  const P_ARENA = 'cccccccc-0000-4000-8000-000000000005';
  const P_BIF = 'cccccccc-0000-4000-8000-000000000006';
  const P_ACE = 'cccccccc-0000-4000-8000-000000000007';
  const P_DISP = 'cccccccc-0000-4000-8000-000000000008';
  const GUIDE_CATALOG = [
    { id: P_LEAD, name: 'Lead WG', category: 'herbicide', formulation: 'WG', default_rate_per_1000: 2, default_unit: 'oz' },
    { id: P_CERT, name: 'Cert Herbicide', category: 'herbicide', formulation: 'SC', default_rate_per_1000: 0.5, default_unit: 'fl_oz' },
    { id: P_ART, name: 'Art Fungicide', category: 'fungicide', formulation: 'SC', default_rate_per_1000: 0.5, default_unit: 'fl_oz' },
    { id: P_VEL, name: 'Vel Fungicide', category: 'fungicide', formulation: 'SC', default_rate_per_1000: 0.5, default_unit: 'fl_oz' },
    { id: P_ACE, name: 'Ace Insecticide', category: 'insecticide', service_lines: ['lawn'], formulation: 'SC', default_rate_per_1000: 0.07, default_unit: 'fl_oz' },
    { id: P_DISP, name: 'Disp Wetting Agent', category: 'adjuvant', formulation: 'SL', default_rate_per_1000: 1, default_unit: 'fl_oz' },
    { id: P_ARENA, name: 'Arena 50 WDG', category: 'insecticide', formulation: 'WDG', service_lines: ['lawn', 'pest'], default_rate_per_1000: 0.29, default_unit: 'oz' },
    { id: P_BIF, name: 'Atticus Talak 7.9 F', category: 'insecticide', formulation: 'SC', service_lines: ['lawn', 'pest'], default_rate_per_1000: 0.5, default_unit: 'fl_oz' },
    ...CATALOG,
  ];
  const addOn = (productId, name, line = null) => ({ productId, name, applicationMethod: 'spot_treatment', amount: null, amountUnit: 'oz', line, substituteFor: null, gateNotes: [] });
  const ADD_ONS = [
    { ...addOn(P_LEAD, 'Lead WG'), ratePer1000: 0.085, rateUnit: 'oz', carrierGalPer1000: 2 }, { ...addOn(P_CERT, 'Cert Herbicide'), ratePer1000: 0.028, rateUnit: 'fl_oz', carrierGalPer1000: 2 }, addOn(P_ART, 'Art Fungicide', 'Art Fungicide — mapped large patch'),
    addOn(P_VEL, 'Vel Fungicide', 'Vel Fungicide — large patch, next application'), addOn(P_ACE, 'Ace Insecticide', 'Ace Insecticide — caterpillars'), addOn(P_DISP, 'Disp Wetting Agent'),
  ];
  const WEED_MIX = { mode: 'lead', productIds: [P_LEAD, P_CERT], groupProductIds: [P_LEAD, P_CERT], replacementProductId: null, note: null, surfactant: null, noAreaProductIds: [], tempF: 82 };
  // Arena is not in the month's add-ons: the server builds its item from the program's staged row.
  const ARENA_ITEM = { productId: P_ARENA, name: 'Arena 50 WDG', applicationMethod: 'spot_treatment', amount: null, amountUnit: null, treatedSqft: null, areaUnit: null, ratePer1000: null, rateUnit: null, line: null, substituteFor: null, gateNotes: [] };
  const BIF_ITEM = { ...ARENA_ITEM, productId: P_BIF, name: 'Atticus Talak 7.9 F' };
  const card = (kind, extra = {}) => ({
    kind, title: kind, finding: `Finding for ${kind}.`, check: null, detail: null, note: null, productIds: [], items: [], actionLabel: 'Add it', dismissLabel: null, ...extra,
  });
  const CARDS = {
    weeds: () => card('weeds', { title: 'Weed spots', finding: 'Your note names dollarweed.', detail: 'Lead WG, Cert Herbicide', productIds: [P_LEAD, P_CERT], items: [ADD_ONS[0], ADD_ONS[1]], actionLabel: 'Add weed spots' }),
    fungus: () => card('fungus', {
      title: 'Fungus', finding: 'Photos show minor fungus activity.', check: 'Check first: look at the blades and the edge of the patch.',
      detail: 'Art Fungicide — mapped large patch', productIds: [P_ART], items: [ADD_ONS[2]], actionLabel: 'I checked. Add it', dismissLabel: 'Nothing found',
    }),
    chinch: (item = ARENA_ITEM, note = null) => card('chinch', {
      title: 'Insects: check for chinch bugs', finding: 'Photos show moderate insect damage.', check: 'Check first: at one sunny spot where yellow grass meets green, part the grass and look at the soil. None showing: flood it with plain water from the hose or the truck and watch for 5 minutes. Look for small black bugs with white wings, or orange-red young ones with a white stripe, not big-eyed bugs (wide head, bulging eyes). Write found or not found in the notes.',
      detail: `Chinch bugs at the edge of the damage: ${item.name}, spot treatment, recheck at 5 and 12 days.`, note, productIds: [item.productId], items: [item], actionLabel: 'Found at the edge. Add it', dismissLabel: 'Nothing found',
    }),
    takeAll: () => card('fungus', {
      title: 'Fungus', finding: 'Photos show moderate fungus activity.', check: 'Check first: look at the blades and the edge of the patch.',
      note: 'Take-all is treated on known trouble areas only. None is on file for this lawn.', heldProductIds: [P_ART], actionLabel: null,
    }),
    caterpillars: () => card('caterpillars', {
      title: 'Insects: check for caterpillars', finding: 'Photos show moderate insect damage.', check: 'Check first: soap flush to bring them to the surface.',
      detail: 'Ace Insecticide — caterpillars', productIds: [P_ACE], items: [ADD_ONS[4]], actionLabel: 'Found them. Add it', dismissLabel: 'Nothing found',
    }),
    dry_spots: () => card('dry_spots', { title: 'Dry spots', finding: 'Photos show minor drought stress.', productIds: [P_DISP], items: [ADD_ONS[5]], actionLabel: 'Add Disp Wetting Agent' }),
  };
  const RUNGS = [P_ARENA, P_BIF];
  const guideContext = (extra = {}, chinch = { item: ARENA_ITEM, note: null, rungIds: RUNGS }) => context({
    spotRules: true,
    treatmentGuide: true,
    plannedProducts: { source: 'plan', items: [PLANNED[0]], addOns: ADD_ONS, month: 7, weedMix: WEED_MIX, guidedProductIds: [P_ART, P_ACE, P_DISP], ...(chinch ? { chinch } : {}) },
    ...extra,
  });
  // The guide answers the Weed spots decision it read fresh, with the cards.
  const answer = (cards, weedMix = WEED_MIX, extra = {}) => { guideAnswer = { enabled: true, v: 1, assessmentId: 'assessment-1', cards, weedMix, ...extra }; };
  const open = (ctx = guideContext()) => openSheet({ request: makeRequest({ ctx }), props: { catalog: GUIDE_CATALOG } });
  const guideCalls = () => requests.filter((r) => r.path.includes('/lawn-fast/treatment-guide'));
  const suggested = () => screen.findByRole('group', { name: 'Suggested from this lawn' });
  // The guide has answered, with cards or with none (then there is no box).
  const answered = async () => {
    await waitFor(() => expect(guideCalls().length).toBeGreaterThan(0));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
  };
  const present = (name) => onLawnVisit(name);
  const cardGroup = (title) => screen.getByRole('group', { name: `${title} suggestion` });
  const sentProduct = (id) => completeCalls()[0].body.products.find((p) => p.productId === id);
  const sentGuide = () => completeCalls()[0].body.lawnFast.treatmentGuide;

  test('no treatmentGuide flag: nothing is asked, nothing shows, and the submit carries no record', async () => {
    answer([CARDS.fungus()]);
    await open(guideContext({ treatmentGuide: false }, null));
    await analyzeAndComplete();
    expect(guideCalls()).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Suggested from this lawn' })).toBeNull();
    expect(completeCalls()[0].body.lawnFast).toEqual({ visitType: 'recurring' });
  });

  test('nothing is asked until the assessment is confirmed; then the cards sit under the products', async () => {
    answer([CARDS.fungus(), CARDS.caterpillars()]);
    await open();
    expect(guideCalls()).toHaveLength(0);
    await analyzeOnly();
    expect(guideCalls()).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Suggested from this lawn' })).toBeNull();
    await confirm();
    const group = await suggested();
    expect(guideCalls()).toHaveLength(1);
    expect(guideCalls()[0].path).toBe('/admin/dispatch/svc-lawn/lawn-fast/treatment-guide?assessmentId=assessment-1');
    expect(within(group).getByText('Photos show minor fungus activity.')).toBeTruthy();
    expect(within(group).getByText('Check first: look at the blades and the edge of the patch.')).toBeTruthy();
    expect(within(group).getByText('Art Fungicide — mapped large patch')).toBeTruthy();
    expect(within(group).getByText('Check first: soap flush to bring them to the surface.')).toBeTruthy();
  });

  // Owner 2026-12-22: the weed card follows the weeds the technician names, not a score.
  test('weeds named in the note are asked for by key, never in the note\'s own words, and the cards on screen stay while it reads', async () => {
    guideAnswer = null;
    answer([CARDS.fungus()]);
    await open();
    await analyze();
    await answered();
    answer([CARDS.weeds(), CARDS.fungus()]);
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Gate code 4411. Dollarweed by the driveway, no bugs' } });
    expect(screen.getByText('Photos show minor fungus activity.')).toBeTruthy();
    await screen.findByText('Your note names dollarweed.');
    expect(guideCalls().map((call) => call.path.split('?')[1])).toEqual(['assessmentId=assessment-1', 'assessmentId=assessment-1&weeds=dollarweed']);
  });

  test('a weed taken out of the note takes its card away, even when the new read fails; the other cards stay', async () => {
    answer([CARDS.weeds(), CARDS.fungus()]);
    await open();
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Dollarweed by the driveway' } });
    await analyze();
    await screen.findByText('Your note names dollarweed.');
    guideAnswer = refusal(500, 'boom', 'Internal error');
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'No dollarweed' } });
    await waitFor(() => expect(guideCalls()).toHaveLength(2));
    expect(screen.queryByText('Your note names dollarweed.')).toBeNull();
    expect(screen.getByText('Photos show minor fungus activity.')).toBeTruthy();
  });

  test('a confirmed lawn with no findings shows no box', async () => {
    answer([]);
    await open();
    await analyze();
    await answered();
    expect(screen.queryByRole('group', { name: 'Suggested from this lawn' })).toBeNull();
    expect(screen.queryByText(/Nothing extra suggested/)).toBeNull();
  });

  test('a guide that cannot be read leaves the sheet as it was', async () => {
    guideAnswer = refusal(500, 'boom', 'Internal error');
    await open();
    await analyze();
    await waitFor(() => expect(guideCalls()).toHaveLength(1));
    expect(screen.queryByRole('group', { name: 'Suggested from this lawn' })).toBeNull();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(completeCalls()[0].body.lawnFast).toEqual({ visitType: 'recurring' });
  });

  test('the weed card adds each product it names', async () => {
    answer([CARDS.weeds()]);
    await open();
    await analyze();
    const group = await suggested();
    fireEvent.click(within(group).getByRole('button', { name: 'Add weed spots' }));
    expect(within(group).getByText('On the sheet')).toBeTruthy();
    expect(present('Lead WG') && present('Cert Herbicide')).toBe(true);
  });

  test('the fungus card: "I checked. Add it" puts the first fungicide on the visit; the other one stays a card', async () => {
    answer([CARDS.fungus()]);
    await open();
    await analyze();
    const group = await suggested();
    fireEvent.click(within(group).getByRole('button', { name: 'I checked. Add it' }));
    expect(screen.queryByRole('group', { name: 'Vel Fungicide' })).toBeNull();
    expect(productCard('Vel Fungicide')).toBeTruthy();
    expect(within(cardGroup('Fungus')).getByRole('button', { name: 'Fungus: on the sheet' }).disabled).toBe(true);
    expect(within(cardGroup('Fungus')).queryByRole('button', { name: 'Nothing found' })).toBeNull();
  });

  test('a take-all fungus card is the check only: no product, no add button, recorded as shown and not taken', async () => {
    answer([CARDS.takeAll()]);
    await open();
    await analyze();
    const group = await suggested();
    const fungus = cardGroup('Fungus');
    expect(within(fungus).getByText('Check first: look at the blades and the edge of the patch.')).toBeTruthy();
    expect(within(fungus).getByText('Take-all is treated on known trouble areas only. None is on file for this lawn.')).toBeTruthy();
    expect(within(group).queryByRole('button')).toBeNull();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentGuide().cards).toEqual([{ kind: 'fungus', shown: true, checked: null, taken: false, productIds: [] }]);
  });

  test('the chinch card adds Arena even though the month\'s plan does not hold it', async () => {
    answer([CARDS.chinch()]);
    await open();
    await analyze();
    const group = await suggested();
    expect(within(group).getByText('Chinch bugs at the edge of the damage: Arena 50 WDG, spot treatment, recheck at 5 and 12 days.')).toBeTruthy();
    fireEvent.click(within(group).getByRole('button', { name: 'Found at the edge. Add it' }));
    expect(present('Arena 50 WDG')).toBe(true);
  });

  test('the chinch fallback names why the bifenthrin product is offered, and adds that product', async () => {
    const note = 'Arena yearly limit reached; Atticus is used in its place.';
    answer([CARDS.chinch(BIF_ITEM, note)]);
    await open(guideContext({}, { item: BIF_ITEM, note }));
    await analyze();
    const group = await suggested();
    expect(within(group).getByText(note)).toBeTruthy();
    fireEvent.click(within(group).getByRole('button', { name: 'Found at the edge. Add it' }));
    expect(present('Atticus Talak 7.9 F')).toBe(true);
    expect(present('Arena 50 WDG')).toBe(false);
  });

  test('"Nothing found" dismisses its card only', async () => {
    answer([CARDS.caterpillars(), CARDS.chinch()]);
    await open();
    await analyze();
    const group = await suggested();
    fireEvent.click(within(cardGroup('Insects: check for chinch bugs')).getByRole('button', { name: 'Nothing found' }));
    expect(screen.queryByRole('group', { name: 'Insects: check for chinch bugs suggestion' })).toBeNull();
    expect(within(group).getByText('Check first: soap flush to bring them to the surface.')).toBeTruthy();
    // Dismissing every card hides the group.
    fireEvent.click(within(cardGroup('Insects: check for caterpillars')).getByRole('button', { name: 'Nothing found' }));
    expect(screen.queryByRole('group', { name: 'Suggested from this lawn' })).toBeNull();
  });

  test('there is no chinch bug button: the program\'s own chinch product has its card in every month, before any photo, and a tap on it is no find', async () => {
    answer([]);
    await open(guideContext({ lawnReportTies: true }));
    expect(screen.queryByText(/chinch bug/i)).toBeNull();
    tapCard('Arena 50 WDG');
    await analyze();
    await answered();
    expect(present('Arena 50 WDG')).toBe(true);
    typeAmount('Arena 50 WDG', '2');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentGuide()).toEqual({ v: 1, cards: [] });
  });

  test('Arena picked in the tab first leaves the photo card\'s check to answer: "Found" records the find on it, once', async () => {
    answer([CARDS.chinch()]);
    await open(guideContext({ lawnReportTies: true }));
    tapCard('Arena 50 WDG');
    await analyze();
    await suggested();
    const card = () => within(cardGroup('Insects: check for chinch bugs'));
    fireEvent.click(card().getByRole('button', { name: 'Found at the edge. Add it' }));
    expect(card().getByRole('button', { name: /on the sheet/ }).disabled).toBe(true);
    typeAmount('Arena 50 WDG', '2');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentGuide().cards).toEqual([{ kind: 'chinch', shown: true, checked: 'found', taken: true, productIds: [P_ARENA] }]);
    expect(completeCalls()[0].body.products.filter((p) => p.productId === P_ARENA)).toHaveLength(1);
  });

  describe('Arena from the chinch bug card, then the grub switch', () => {
    const targets = { v: 1, fungicide: [], insecticide: ['White grubs', 'Southern chinch bugs'] };
    const grubItem = { ...ARENA_ITEM, applicationMethod: 'spot_treatment', ratePer1000: 0.22, rateUnit: 'oz', grubRatePer1000: 0.29 };
    const sendAfter = async (steps) => {
      answer([{ ...CARDS.chinch(), items: [grubItem] }]);
      await open(guideContext({ lawnReportTies: true, spotTargets: targets }));
      await analyze();
      await suggested();
      const found = () => fireEvent.click(within(cardGroup('Insects: check for chinch bugs')).getByRole('button', { name: 'Found at the edge. Add it' }));
      const grubs = () => { fireEvent.click(screen.getByRole('tab', { name: /^Insecticide/ })); fireEvent.click(screen.getByRole('switch', { name: 'Arena on grubs' })); };
      steps({ found, grubs });
      typeAmount('Arena 50 WDG', '2');
      await waitFor(() => expect(completeButton().disabled).toBe(false));
      await submit();
      return { sent: completeCalls()[0].body.products.find((p) => p.productId === P_ARENA), card: sentGuide().cards.find((c) => c.kind === 'chinch') };
    };

    test('on grubs it is sent for white grubs, with no chinch bug find left behind', async () => {
      const { sent, card } = await sendAfter(({ found, grubs }) => { found(); grubs(); });
      expect(sent.targets).toEqual(['White grubs']);
      expect(sent).not.toHaveProperty('targetFind');
      expect(card.taken).toBe(false);
    });

    test('switched back, it is the chinch bug find again', async () => {
      const { sent, card } = await sendAfter(({ found, grubs }) => { found(); grubs(); grubs(); });
      expect(sent).toMatchObject({ targets: [], targetFind: 'chinch' });
      expect(card).toMatchObject({ checked: 'found', taken: true, productIds: [P_ARENA] });
    });
  });

  test('the dry-spot card adds the wetting agent with one tap; no check, no dismiss', async () => {
    answer([CARDS.dry_spots()]);
    await open();
    await analyze();
    const dry = cardGroup('Dry spots');
    expect(within(dry).queryByRole('button', { name: 'Nothing found' })).toBeNull();
    fireEvent.click(within(dry).getByRole('button', { name: 'Add Disp Wetting Agent' }));
  });

  test('the completion carries which cards showed and what the tech did', async () => {
    answer([CARDS.weeds(), CARDS.fungus(), CARDS.chinch(), CARDS.caterpillars()]);
    await open();
    await analyze();
    const group = await suggested();
    // Weeds taken, fungus checked and taken, chinch dismissed, caterpillars left alone.
    fireEvent.click(within(group).getByRole('button', { name: 'Add weed spots' }));
    fireEvent.click(within(group).getByRole('button', { name: 'I checked. Add it' }));
    fireEvent.click(within(cardGroup('Insects: check for chinch bugs')).getByRole('button', { name: 'Nothing found' }));
    typeAmount('Art Fungicide', '2');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(completeCalls()[0].body.lawnFast).toEqual({
      visitType: 'recurring',
      treatmentGuide: {
        v: 1,
        cards: [
          { kind: 'weeds', shown: true, checked: null, taken: true, productIds: [P_LEAD, P_CERT] },
          { kind: 'fungus', shown: true, checked: 'found', taken: true, productIds: [P_ART] },
          { kind: 'chinch', shown: true, checked: 'none', taken: false, productIds: [P_ARENA] },
          { kind: 'caterpillars', shown: true, checked: null, taken: false, productIds: [P_ACE] },
        ],
      },
    });
    expect(sentProduct(P_ART)).toMatchObject({ applicationMethod: 'spot_treatment' });
  });

  test('a card whose product the tech removed again is recorded as not taken', async () => {
    answer([CARDS.fungus()]);
    await open();
    await analyze();
    const group = await suggested();
    fireEvent.click(within(group).getByRole('button', { name: 'I checked. Add it' }));
    tapCard('Art Fungicide');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentGuide().cards).toEqual([{ kind: 'fungus', shown: true, checked: 'found', taken: false, productIds: [P_ART] }]);
  });

  test('a guide with no cards is recorded as shown empty', async () => {
    answer([]);
    await open();
    await analyzeAndComplete();
    expect(sentGuide()).toEqual({ v: 1, cards: [] });
  });

  test('a weed card adds the products it names even when the catalog does not list one of them', async () => {
    answer([CARDS.weeds()]);
    await openSheet({ request: makeRequest({ ctx: guideContext() }), props: { catalog: GUIDE_CATALOG.filter((p) => p.id !== P_CERT) } });
    await analyze();
    const group = await suggested();
    fireEvent.click(within(group).getByRole('button', { name: 'Add weed spots' }));
    expect(present('Lead WG') && present('Cert Herbicide')).toBe(true);
  });

  describe('the fresh guide is the one weed offer on screen', () => {
    // The sheet opened with the full mix; after Confirm the guide re-read the plan: it is February
    // now (the lead alone), and the surfactant would be the exempt member.
    const FRESH = { ...WEED_MIX, productIds: [P_LEAD], note: 'February: Lead only while the lawn greens up.', surfactant: null, noAreaProductIds: [] };
    const freshCard = () => ({ ...CARDS.weeds(), detail: 'Lead WG', note: FRESH.note, productIds: [P_LEAD], items: [ADD_ONS[0]] });

    test('the tap adds what the fresh card names, not the context\'s older mix', async () => {
      answer([freshCard()], FRESH);
      await open();
      await analyze();
      const group = await suggested();
      expect(within(group).getByText(FRESH.note)).toBeTruthy();
      fireEvent.click(within(group).getByRole('button', { name: 'Add weed spots' }));
      expect(present('Lead WG')).toBe(true);
      expect(present('Cert Herbicide')).toBe(false);
      expect(within(cardGroup('Weed spots')).getByRole('button', { name: 'Weed spots: on the sheet' }).disabled).toBe(true);
    });

    test('the search follows the fresh decision: it lists the weed group the fresh read does not forbid', async () => {
      answer([freshCard()], FRESH);
      await open();
      await analyze();
      await answered();
      for (const name of ['Cert Herbicide', 'Lead WG']) {
        expect(within(searchProducts(name)).getAllByRole('button')).toHaveLength(1);
      }
    });

  });

  describe('nothing waits for the photos (owner 2026-12-26)', () => {
    test('before any photo every product takes a tap, and the rows stay once the guide answers', async () => {
      answer([]);
      await open();
      for (const name of ['Lead WG', 'Arena 50 WDG', 'Art Fungicide', 'Ace Insecticide', 'Vel Fungicide']) {
        expect(within(productCard(name)).getAllByRole('button')[0].disabled).toBe(false);
      }
      pickProduct('Arena 50 WDG');
      tapCard('Lead WG');
      await analyze();
      await answered();
      expect(present('Arena 50 WDG') && present('Lead WG')).toBe(true);
    });

    test.each([
      ['the read fails (network or 5xx)', () => refusal(500, 'boom', 'Internal error')],
      ['the answer is malformed', () => ({ unexpected: true })],
    ])('%s: the context\'s decisions stand', async (_label, make) => {
      guideAnswer = make();
      await open();
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(1));
      expect(screen.queryByRole('group', { name: 'Suggested from this lawn' })).toBeNull();
      tapCard('Arena 50 WDG');
      expect(present('Arena 50 WDG')).toBe(true);
      // And nothing is sent as a guide record.
      typeAmount('Arena 50 WDG', '2');
      await waitFor(() => expect(completeButton().disabled).toBe(false));
      await submit();
      expect(completeCalls()[0].body.lawnFast).toEqual({ visitType: 'recurring' });
    });

    test('a second answer keeps the rows it no longer offers, each with the held warning and no "Removed" line; Complete is free', async () => {
      let calls = 0;
      const first = { enabled: true, v: 1, assessmentId: 'assessment-1', cards: [CARDS.weeds(), CARDS.chinch()], weedMix: WEED_MIX, chinch: { item: ARENA_ITEM, note: null } };
      // The limits changed: Arena is capped (the bifenthrin product is offered) and the lead is capped (nothing to add).
      const second = { ...first, cards: [CARDS.chinch(BIF_ITEM, 'Arena yearly limit reached; Atticus is used in its place.')], weedMix: { ...WEED_MIX, mode: 'none', productIds: [] }, chinch: { item: BIF_ITEM, note: null } };
      guideAnswer = () => { calls += 1; return calls === 1 ? first : second; };
      await open();
      await analyze();
      const group = await suggested();
      fireEvent.click(within(group).getByRole('button', { name: 'Add weed spots' }));
      fireEvent.click(within(group).getByRole('button', { name: 'Found at the edge. Add it' }));
      tapCard('Vel Fungicide');
      for (const name of ['Lead WG', 'Arena 50 WDG', 'Vel Fungicide']) expect(present(name)).toBe(true);
      // Retake and confirm again: the second answer replaces the first.
      fireEvent.click(screen.getByRole('button', { name: 'Retake' }));
      await screen.findByTestId('lawn-shot-list');
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(2));
      await answered();
      // Owner 2026-11-26: only warned, never blocked. The rows the tech chose stay, each says it is no longer suggested.
      for (const name of ['Lead WG', 'Arena 50 WDG']) {
        expect(present(name)).toBe(true);
        expect(lawnNotes(name)).toContain(HELD_ROW_NOTE);
      }
      expect(screen.queryByText(/^Removed:/)).toBeNull();
      // A row the tech added from the generic list is not the guide's and carries no such warning.
      expect(lawnNotes('Vel Fungicide')).toEqual([]);
      expect(footerNote()).not.toMatch(/not offered for this lawn|Wait for the lawn guide/);
      expect(guideCalls()).toHaveLength(2);
    });

    test('a second answer that still offers a row leaves it, with no line', async () => {
      answer([CARDS.fungus()]);
      await open();
      await analyze();
      fireEvent.click(within(await suggested()).getByRole('button', { name: 'I checked. Add it' }));
      fireEvent.click(screen.getByRole('button', { name: 'Retake' }));
      await screen.findByTestId('lawn-shot-list');
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(2));
      await answered();
      expect(present('Art Fungicide')).toBe(true);
      expect(screen.queryByText(/The limits changed/)).toBeNull();
    });
  });

  test('a take-all card holds its product: no add button on the card; the search still adds it, with a warning, and Complete is free', async () => {
    answer([CARDS.takeAll()]);
    await open();
    await analyze();
    expect(within(await suggested()).queryByRole('button')).toBeNull();
    // Owner 2026-11-26: a hold only warns.
    pickProduct('Art Fungicide');
    expect(lawnNotes('Art Fungicide')).toContain(HELD_ROW_NOTE);
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentProduct(P_ART)).toBeTruthy();
  });

  test('a product on the sheet through its card is recorded as checked', async () => {
    answer([CARDS.caterpillars()]);
    await open();
    await analyze();
    fireEvent.click(within(await suggested()).getByRole('button', { name: 'Found them. Add it' }));
    typeAmount('Ace Insecticide', '2');
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    await submit();
    expect(sentGuide().cards).toEqual([{ kind: 'caterpillars', shown: true, checked: 'found', taken: true, productIds: [P_ACE] }]);
  });

  describe('the plan\'s notes for an off-month chinch product (a watering hold) are shown', () => {
    const HOLD = 'Delay watering for 24 hours.';
    const TALAK = { ...BIF_ITEM, gateNotes: [HOLD] };
    const NOTE = 'Arena yearly limit reached; Atticus is used in its place.';

    test('on the card, and on the row the tap opens', async () => {
      answer([CARDS.chinch(TALAK, NOTE)], WEED_MIX, { chinch: { item: TALAK, note: NOTE } });
      await open();
      await analyze();
      const group = await suggested();
      expect(within(group).getByText(HOLD)).toBeTruthy();
      fireEvent.click(within(group).getByRole('button', { name: 'Found at the edge. Add it' }));
      expect(lawnNotes('Atticus Talak 7.9 F')).toEqual([HOLD]);
    });

    test('a plan add-on row carries its notes the same way', async () => {
      const heldAddOn = { ...ADD_ONS[4], gateNotes: ['Delay watering (irrigation) or mowing for 24 hours after application (label).'] };
      answer([])
      await open(guideContext({ plannedProducts: { source: 'plan', items: [PLANNED[0]], addOns: [ADD_ONS[2], heldAddOn], month: 7, weedMix: null } }, null));
      await analyze();
      await answered();
      tapCard('Ace Insecticide');
      expect(lawnNotes('Ace Insecticide')).toEqual(heldAddOn.gateNotes);
    });
  });

  // ── the matrix: one invariant, every path, every state ─────────────────────────────────
  // A product that belongs to a guide-governed kind (the weed group, the chinch rungs, the month's
  // fungicide / caterpillar / dry-spot picks) may be ON the sheet only if the LATEST decision offers it,
  // and may be ADDED only through the entry or card that decision offers. The latest decision is the
  // fresh guide answer, or, when the read failed, the context's own decisions.
  describe('governance matrix: paths by states', () => {
    const P_BLIND = 'cccccccc-0000-4000-8000-000000000009';
    const TALAK_ADDON = addOn(P_BIF, 'Atticus Talak 7.9 F', 'Atticus Talak 7.9 F — chinch bugs, second product');
    const BLIND_ADDON = addOn(P_BLIND, 'Blind Herbicide');
    const MX_CATALOG = [...GUIDE_CATALOG, { id: P_BLIND, name: 'Blind Herbicide', category: 'herbicide', formulation: 'SC', default_rate_per_1000: 1, default_unit: 'fl_oz' }];
    const MX_WEED = { ...WEED_MIX, groupProductIds: [P_LEAD, P_CERT, P_BLIND], replacementProductId: P_BLIND };
    const mxContext = (extra = {}) => guideContext({
      plannedProducts: { source: 'plan', items: [PLANNED[0]], addOns: [...ADD_ONS, TALAK_ADDON, BLIND_ADDON], month: 7, weedMix: MX_WEED, guidedProductIds: [P_ART, P_ACE, P_DISP], chinch: { item: ARENA_ITEM, note: null, rungIds: RUNGS } },
      ...extra,
    });
    const mxOpen = (ctx = mxContext()) => openSheet({ request: makeRequest({ ctx }), props: { catalog: MX_CATALOG } });
    const answerOf = (cards, weedMix, chinch, blockedProductIds = []) => ({ enabled: true, v: 1, assessmentId: 'assessment-1', cards, weedMix, chinch, blockedProductIds });
    const NEVER = () => new Promise(() => {});
    const UNREADABLE = 'The limits could not be checked. Use Search products for what you applied; the office will review it.';
    const UNREAD_CHINCH = { item: null, note: UNREADABLE, rungIds: RUNGS, blockedIds: [], unreadableIds: RUNGS };
    const mxPlanned = (over = {}) => ({ source: 'plan', items: [PLANNED[0]], addOns: [...ADD_ONS, TALAK_ADDON, BLIND_ADDON], month: 7, weedMix: MX_WEED, guidedProductIds: [P_ART, P_ACE, P_DISP], chinch: { item: ARENA_ITEM, note: null, rungIds: RUNGS }, ...over });
    // The answer when the limit read failed: nothing offered, nothing forbidden, everything governed unreadable.
    const UNREADABLE_ANSWER = () => ({
      ...answerOf([], { ...MX_WEED, mode: 'unavailable', productIds: [], note: UNREADABLE }, UNREAD_CHINCH, []),
      unreadableProductIds: [P_ART, P_ACE, P_DISP, P_ARENA, P_BIF, P_LEAD, P_CERT, P_BLIND], unreadableNote: UNREADABLE,
    });

    // Probes: what a path says right now.
    const cardState = (title, button) => {
      const card = screen.queryByRole('group', { name: `${title} suggestion` });
      if (!card) return 'absent';
      return within(card).queryByRole('button', { name: button }) ? 'addable' : 'present';
    };
    const searchState = (term, re) => {
      const found = searchProducts(term);
      const rows = found ? within(found).queryAllByRole('button', { name: re }) : [];
      if (!rows.length) return 'hidden';
      return rows.some((row) => row.disabled) ? 'held' : 'addable';
    };
    const probe = async () => ({
      artSearch: await searchState('Art Fungicide', /^Art Fungicide/),
      leadSearch: await searchState('Lead WG', /^Lead WG/),
      arenaSearch: await searchState('Arena', /^Arena 50 WDG/),
      weedCard: cardState('Weed spots', 'Add weed spots'),
      chinchCard: cardState('Insects: check for chinch bugs', /Add it/),
      fungusCard: cardState('Fungus', 'I checked. Add it'),
      catCard: cardState('Insects: check for caterpillars', /Add it/),
      dryCard: cardState('Dry spots', 'Add Disp Wetting Agent'),
    });
    const NO_CARDS = { weedCard: 'absent', chinchCard: 'absent', fungusCard: 'absent', catCard: 'absent', dryCard: 'absent' };
    const CLEAN_CHINCH = { item: ARENA_ITEM, note: null, rungIds: RUNGS };

    const STATES = [
      ['guide off', async () => { await mxOpen(mxContext({ treatmentGuide: false })); await analyze(); },
        { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      ['idle (before Confirm)', async () => { answer([]); await mxOpen(); },
        { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      ['pending (asked, not answered)', async () => { guideAnswer = NEVER; await mxOpen(); await analyze(); },
        { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      ['answered, everything offered', async () => {
        guideAnswer = answerOf([CARDS.weeds(), CARDS.fungus(), CARDS.chinch(), CARDS.caterpillars(), CARDS.dry_spots()], MX_WEED, CLEAN_CHINCH);
        await mxOpen(); await analyze(); await answered();
      }, { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', weedCard: 'addable', chinchCard: 'addable', fungusCard: 'addable', catCard: 'addable', dryCard: 'addable' }],
      ['answered, everything blocked', async () => {
        const note = 'The yearly weed-spray limit is reached for this lawn.';
        guideAnswer = answerOf([], { ...MX_WEED, mode: 'none', productIds: [], note, blockedIds: [P_LEAD, P_CERT, P_BLIND] }, { item: null, note: 'The chinch bug product limits could not be checked.', rungIds: RUNGS, blockedIds: RUNGS }, [P_ART, P_ACE, P_DISP, P_ARENA, P_BIF, P_LEAD, P_CERT, P_BLIND]);
        await mxOpen(); await analyze(); await answered();
        // The picks stay held here (the answer's blockedProductIds: a hold): never suggested, off the list, but the search still lists
        // them (owner 2026-11-26: only warned, never blocked). The weed group and the chinch rungs are only at a limit (a warning):
        // the entries are lines, and the search keeps the products.
      }, { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      ['answered, no finding and nothing blocked', async () => {
        guideAnswer = answerOf([], MX_WEED, CLEAN_CHINCH);
        await mxOpen(); await analyze(); await answered();
      }, { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      ['guide request fails after a clean context (failed on the first read)', async () => { guideAnswer = refusal(500, 'boom', 'Internal error'); await mxOpen(); await analyze(); await waitFor(() => expect(guideCalls()).toHaveLength(1)); },
        { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      // Unreadable is not blocked: nothing is offered (no card, no tap), but every product is released to
      // the search, a pick to the list, so a real application can still be recorded.
      ['answered, limits unreadable', async () => {
        guideAnswer = UNREADABLE_ANSWER();
        await mxOpen(); await analyze(); await answered();
      }, { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      // Per rung: Arena's limit was READ (a warning: it stays in the search), Talak's own read failed (released to the
      // search and the list, with the note); nothing is offered.
      ['answered, one rung blocked and one unreadable', async () => {
        guideAnswer = {
          ...answerOf([], MX_WEED, { item: null, note: UNREADABLE, rungIds: RUNGS, blockedIds: [P_ARENA], unreadableIds: [P_BIF] }, [P_ARENA]),
          unreadableProductIds: [P_BIF], unreadableNote: UNREADABLE,
        };
        await mxOpen(); await analyze(); await answered();
      }, { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      ['failed on the first read, context weed mix unavailable', async () => {
        guideAnswer = refusal(500, 'boom', 'Internal error');
        await mxOpen(mxContext({ plannedProducts: mxPlanned({ weedMix: { ...MX_WEED, mode: 'unavailable', productIds: [], note: UNREADABLE }, chinch: UNREAD_CHINCH }) }));
        await analyze(); await waitFor(() => expect(guideCalls()).toHaveLength(1));
      }, { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
      // Control: guide off, limits unreadable: exactly #6129 (the weed products stay searchable, with its own note).
      ['guide off, weed limits unreadable (control)', async () => {
        await mxOpen(mxContext({ treatmentGuide: false, plannedProducts: mxPlanned({ weedMix: { ...MX_WEED, mode: 'unavailable', productIds: [], note: 'The weed-spray limits could not be checked. Use Other product for what you sprayed.' }, chinch: undefined }) }));
        await analyze();
      }, { artSearch: 'addable', leadSearch: 'addable', arenaSearch: 'addable', ...NO_CARDS }],
    ];

    const answered0 = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    test.each(STATES)('%s', async (_name, setup, expected) => {
      await setup();
      // Let a first answer or failure settle before reading the paths.
      await answered0();
      expect(await probe()).toEqual(expected);
    });

    // Owner 2026-10-30: a limit warns, never blocks. With the guide off a capped weed member is in the search; its row still
    // carries the limit's words, from the context's own weed decision.
    test('guide off: a weed product at its yearly limit is added through the search with the limit warning on its row', async () => {
      const capped = 'Lead WG: 3/3 applications this year — LIMIT REACHED.';
      await mxOpen(mxContext({ treatmentGuide: false, plannedProducts: mxPlanned({ weedMix: { ...MX_WEED, mode: 'replacement', productIds: [P_BLIND], blockedIds: [P_LEAD], limitMessages: { [P_LEAD]: capped } } }) }));
      await analyze();
      expect(await searchState('Lead WG', /^Lead WG/)).toBe('addable');
      pickProduct('Lead WG');
      expect(onLawnVisit('Lead WG')).toBe(true);
      expect(screen.getByText(`${capped} You can still complete. The office gets an alert.`)).toBeTruthy();
    });

    test('a failed guide request keeps the context\'s read limits as warnings: Arena at its yearly limit and Talak are both listed', async () => {
      guideAnswer = refusal(500, 'boom', 'Internal error');
      const interval = 'Arena 50 WDG: last applied 20 days ago; the label needs 56 days between applications.';
      const chinch = { item: { ...ARENA_ITEM, productId: P_BIF, name: 'Atticus Talak 7.9 F' }, note: 'Arena yearly limit reached; Atticus is used in its place.', rungIds: RUNGS, blockedIds: [P_ARENA], limitedIds: [P_ARENA], limitMessages: { [P_ARENA]: interval } };
      await mxOpen(mxContext({ plannedProducts: mxPlanned({ chinch }) }));
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(1));
      expect(await searchState('Atticus', /^Atticus Talak 7\.9 F/)).toBe('addable');
      expect(await searchState('Arena', /^Arena 50 WDG/)).toBe('addable');
      // The row added through the search carries the context decision's own words (the interval), not the generic yearly line.
      pickProduct('Arena 50 WDG');
      expect(onLawnVisit('Arena 50 WDG')).toBe(true);
      expect(screen.getByText(`${interval} You can still complete. The office gets an alert.`)).toBeTruthy();
    });

    test('weed members are judged one by one: the member read as capped is listed (a warning), its sibling is released', async () => {
      const weedMix = { ...MX_WEED, mode: 'unavailable', productIds: [], note: UNREADABLE, blockedIds: [P_LEAD] };
      guideAnswer = { ...answerOf([], weedMix, CLEAN_CHINCH, [P_LEAD]), unreadableProductIds: [P_CERT, P_BLIND], unreadableNote: UNREADABLE };
      await mxOpen(); await analyze(); await answered();
      expect(await searchState('Lead WG', /^Lead WG/)).toBe('addable');
      expect(await searchState('Cert Herbicide', /^Cert Herbicide/)).toBe('addable');
    });

    test('pending also holds Complete until the guide has answered', async () => {
      guideAnswer = NEVER;
      await mxOpen();
      await analyze();
      await waitFor(() => expect(footerNote()).toBe('Wait for the lawn guide to finish.'));
      expect(completeButton().disabled).toBe(true);
    });

    // Owner 2026-10-24: "Arena 50 WDG does not show up when I search". Typed before the guide answered, the search
    // listed only the granules (no guide governs them), and the granules went on three visits.
    test('while the guide decides, the search lists a governed product beside the others and adds it at once', async () => {
      const P_GRANULE = 'cccccccc-0000-4000-8000-000000000010';
      const catalog = [...MX_CATALOG, { id: P_GRANULE, name: 'Arena 0.25G', category: 'insecticide', formulation: 'granular', service_lines: ['lawn', 'pest'], default_rate_per_1000: 1.84, default_unit: 'lb' }];
      let release;
      guideAnswer = () => new Promise((resolve) => { release = resolve; });
      await openSheet({ request: makeRequest({ ctx: mxContext() }), props: { catalog } });
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(1));
      fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Arena' } });
      const matches = await screen.findByRole('group', { name: 'Matching products' });
      expect(within(matches).getAllByRole('button').map((row) => row.textContent)).toEqual(expect.arrayContaining([expect.stringMatching(/^Arena 0\.25G/), expect.stringMatching(/^Arena 50 WDG/)]));
      fireEvent.click(within(matches).getByRole('button', { name: /^Arena 50 WDG/ }));
      expect(present('Arena 50 WDG')).toBe(true);
      release(answerOf([], MX_WEED, CLEAN_CHINCH));
      await answered();
      expect(present('Arena 50 WDG')).toBe(true);
    });

    // Rows already on the sheet when a new decision arrives.
    const weedsFor = (id, name) => ({ ...CARDS.weeds(), detail: name, productIds: [id], items: [addOn(id, name)] });
    const SECOND = 'Atticus is used in its place.';
    const FIRST_ANSWER = () => answerOf(
      [weedsFor(P_BLIND, 'Blind Herbicide'), CARDS.chinch(BIF_ITEM, SECOND), CARDS.fungus()],
      { ...MX_WEED, mode: 'replacement', productIds: [P_BLIND] },
      { item: BIF_ITEM, note: SECOND, rungIds: RUNGS },
      [P_LEAD, P_CERT, P_ARENA],
    );
    const retake = async () => { fireEvent.click(screen.getByRole('button', { name: 'Retake' })); await screen.findByTestId('lawn-shot-list'); };
    // The tech takes what the first answer offers, plus a row from the generic list.
    const takeFirstAnswer = async () => {
      guideAnswer = FIRST_ANSWER();
      await mxOpen(); await analyze();
      const group = await suggested();
      fireEvent.click(within(group).getByRole('button', { name: 'Add weed spots' }));
      fireEvent.click(within(group).getByRole('button', { name: 'Found at the edge. Add it' }));
      fireEvent.click(within(group).getByRole('button', { name: 'I checked. Add it' }));
      tapCard('Vel Fungicide');
      for (const name of ['Blind Herbicide', 'Atticus Talak 7.9 F', 'Art Fungicide', 'Vel Fungicide']) expect(present(name)).toBe(true);
    };

    // Owner 2026-11-26: a new decision never drops a row the tech chose. A row the new decision no longer offers (or holds)
    // stays and carries the held warning; there is no "Removed" line.
    // The weed mix says it once, on its card.
    const ALL_ROWS = ['Blind Herbicide', 'Atticus Talak 7.9 F', 'Art Fungicide', 'Vel Fungicide'];
    test.each([
      ['a retake (no decision yet): every row stays, with no warning', async () => { await retake(); }, []],
      ['answered, then the same answer again: every row is still offered', async () => { await retake(); await analyze(); await waitFor(() => expect(guideCalls()).toHaveLength(2)); await answered(); }, []],
      ['answered, then a refresh that failed: the context decides, the rows it does not offer stay with the warning', async () => {
        await retake(); guideAnswer = refusal(500, 'boom', 'Internal error'); await analyze();
        await waitFor(() => expect(guideCalls()).toHaveLength(2));
        await answered();
      }, ['Blind Herbicide', 'Atticus Talak 7.9 F']],
      ['answered, then a changed answer: blocked and unoffered rows stay with the warning, a generic row has none', async () => {
        await retake();
        guideAnswer = answerOf([], { ...MX_WEED, mode: 'none', productIds: [] }, CLEAN_CHINCH, [P_ART, P_ACE, P_DISP]);
        await analyze(); await waitFor(() => expect(guideCalls()).toHaveLength(2)); await answered();
      }, ['Blind Herbicide', 'Atticus Talak 7.9 F', 'Art Fungicide']],
    ])('rows after: %s', async (_name, move, warned) => {
      await takeFirstAnswer();
      await move();
      for (const name of ALL_ROWS) expect(present(name)).toBe(true);
      for (const name of ALL_ROWS) {
        expect([name, lawnNotes(name).includes(HELD_ROW_NOTE)]).toEqual([name, warned.includes(name)]);
      }
      expect(screen.queryByText(/^Removed:/)).toBeNull();
      expect(footerNote()).not.toMatch(/not offered for this lawn/);
    });

    test('answered offered, then unreadable: the rows stay (we cannot say the products are forbidden) and Complete is not held by the guide', async () => {
      await takeFirstAnswer();
      await retake();
      guideAnswer = UNREADABLE_ANSWER();
      await analyze();
      await answered();
      for (const name of ['Blind Herbicide', 'Atticus Talak 7.9 F', 'Art Fungicide', 'Vel Fungicide']) expect(present(name)).toBe(true);
      expect(screen.queryByText(/^Removed:/)).toBeNull();
      expect(footerNote()).not.toMatch(/not offered for this lawn|Wait for the lawn guide/);
    });

    test('answered unreadable, then held and limited: the held pick stays with the held warning (no "Removed" line); a row at a limit stays with its limit warning; a generic row stays', async () => {
      guideAnswer = UNREADABLE_ANSWER();
      await mxOpen(); await analyze(); await answered();
      // The tech records what he applied: a pick from the list, a weed product from the search.
      tapCard('Art Fungicide');
      pickProduct('Disp Wetting Agent');
      pickProduct('Lead WG');
      tapCard('Vel Fungicide');
      for (const name of ['Art Fungicide', 'Disp Wetting Agent', 'Lead WG', 'Vel Fungicide']) expect(present(name)).toBe(true);
      await retake();
      // Now the read succeeds: the city holds Art; Disp and the lead are only at a yearly limit (a warning, never a block).
      guideAnswer = {
        ...answerOf([], { ...MX_WEED, mode: 'none', productIds: [], blockedIds: [P_LEAD, P_CERT, P_BLIND] }, CLEAN_CHINCH, [P_ART]),
        limitWarned: { [P_DISP]: 'Disp Wetting Agent: 3/3 applications in 2026 — LIMIT REACHED.' },
      };
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(2));
      await answered();
      // Owner 2026-11-26: the city hold only warns. The row stays, says so, and the visit record keeps it.
      expect(screen.queryByText(/^Removed:/)).toBeNull();
      expect(present('Art Fungicide')).toBe(true);
      expect(lawnNotes('Art Fungicide')).toContain(HELD_ROW_NOTE);
      expect(present('Lead WG')).toBe(true);
      expect(present('Disp Wetting Agent')).toBe(true);
      expect(present('Vel Fungicide')).toBe(true);
      // The rows at a limit say so in the limit's own words and promise the office an alert; Complete is not held by the guide.
      expect(lawnNotes('Disp Wetting Agent')).toEqual(['3/3 applications in 2026 — LIMIT REACHED. You can still complete. The office gets an alert.']);
      expect(lawnNotes('Lead WG')).toEqual(['A yearly limit is reached for this product. You can still complete. The office gets an alert.']);
      expect(footerNote()).not.toMatch(/not offered for this lawn|Wait for the lawn guide/);
    });

    test('a product whose limit could not be read says so', async () => {
      guideAnswer = UNREADABLE_ANSWER();
      await mxOpen(); await analyze(); await answered();
      for (const name of ['Lead WG', 'Arena 50 WDG', 'Art Fungicide', 'Vel Fungicide']) tapCard(name);
      for (const name of ['Lead WG', 'Arena 50 WDG', 'Art Fungicide']) expect(lawnNotes(name).join()).toContain(UNREADABLE);
      expect(lawnNotes('Vel Fungicide').join()).not.toContain(UNREADABLE);
    });

    test('failed on the first read, then a changed answer: the rows stay, and the held one says so', async () => {
      guideAnswer = refusal(500, 'boom', 'Internal error');
      await mxOpen(); await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(1));
      tapCard('Lead WG');
      tapCard('Arena 50 WDG');
      tapCard('Art Fungicide');
      tapCard('Vel Fungicide');
      for (const name of ['Lead WG', 'Arena 50 WDG', 'Art Fungicide', 'Vel Fungicide']) expect(present(name)).toBe(true);
      await retake();
      guideAnswer = answerOf([], { ...MX_WEED, mode: 'none', productIds: [] }, { item: null, note: 'The yearly limit is reached for the chinch bug products on this lawn.', rungIds: RUNGS }, [P_ART, P_ARENA, P_BIF, P_LEAD, P_CERT]);
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(2));
      await answered();
      // Nothing is dropped (owner 2026-11-26): each row the new decision no longer offers keeps its place and says so.
      expect(screen.queryByText(/^Removed:/)).toBeNull();
      for (const name of ['Lead WG', 'Arena 50 WDG', 'Art Fungicide']) expect(present(name)).toBe(true);
      expect(lawnNotes('Art Fungicide')).toContain(HELD_ROW_NOTE);
      expect(present('Vel Fungicide')).toBe(true);
      expect(lawnNotes('Vel Fungicide')).toEqual([]);
    });

    test('the belt is a warning only: a planned row of a held pick stays, says so, and never holds Complete', async () => {
      // A planned default that is also a held pick: it used to block Complete with "Remove Art Fungicide: it is not offered".
      // Owner 2026-11-26: only warned, never blocked. The row keeps its place with HELD_ROW_NOTE and the product is sent.
      const planned = [PLANNED[0], { productId: P_ART, name: 'Art Fungicide', applicationMethod: 'broadcast_spray', amount: 1, amountUnit: 'fl_oz', treatedSqft: 5000, areaUnit: 'sqft' }];
      guideAnswer = answerOf([], MX_WEED, CLEAN_CHINCH, [P_ART]);
      await mxOpen(mxContext({ plannedProducts: { source: 'plan', items: planned, addOns: ADD_ONS, month: 7, weedMix: MX_WEED, guidedProductIds: [P_ART, P_ACE, P_DISP], chinch: CLEAN_CHINCH } }));
      await analyze();
      await answered();
      await waitFor(() => expect(lawnNotes('Art Fungicide')).toContain(HELD_ROW_NOTE));
      expect(footerNote()).not.toMatch(/not offered for this lawn/);
      await waitFor(() => expect(completeButton().disabled).toBe(false));
      await submit();
      expect(sentProduct(P_ART)).toBeTruthy();
    });

    test('the same row is fine when the decision offers it (no finding, nothing blocked)', async () => {
      const planned = [PLANNED[0], { productId: P_ART, name: 'Art Fungicide', applicationMethod: 'broadcast_spray', amount: 1, amountUnit: 'fl_oz', treatedSqft: 5000, areaUnit: 'sqft' }];
      guideAnswer = answerOf([], MX_WEED, CLEAN_CHINCH, []);
      await mxOpen(mxContext({ plannedProducts: { source: 'plan', items: planned, addOns: ADD_ONS, month: 7, weedMix: MX_WEED, guidedProductIds: [P_ART, P_ACE, P_DISP], chinch: CLEAN_CHINCH } }));
      await analyze();
      await answered();
      await waitFor(() => expect(completeButton().disabled).toBe(false));
    });
  });

  test('malformed cards in the answer are ignored', async () => {
    guideAnswer = { enabled: true, v: 1, cards: [null, { kind: 'mystery', title: 'x', productIds: [], items: [] }, { kind: 'fungus' }, CARDS.dry_spots()] };
    await open();
    await analyze();
    const group = await suggested();
    expect(within(group).getAllByRole('button')).toHaveLength(1);
  });
  // ── take-all fungicide: preventive on MAPPED areas only (owner 2026-10-08) ─────────────────
  // The month's take-all rows (Artavia in March and September, Headway in April and October) are never in
  // the plain add-on list and no tap offers them. Once the guide has decided, the search alone reaches
  // them (the deliberate way for a known mapped lawn), and the row it opens says so. A limit that was
  // READ keeps one out of the search too. March, April and September put the take-all row first in the
  // program order (a guide pick, released to the list when no finding holds it); October does not.
  describe('take-all fungicide is reachable by the search only', () => {
    const P_HEAD = 'cccccccc-0000-4000-8000-0000000000a1';
    const HEAD_NOTE = 'Take-all fungicide is for mapped take-all areas only.';
    const TA_CATALOG = [...GUIDE_CATALOG, { id: P_HEAD, name: 'Head Fungicide', category: 'fungicide', formulation: 'SC', default_rate_per_1000: 3, default_unit: 'fl_oz' }];
    const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    // [month, protocol line, is the take-all row also the guide's fungus pick]
    const MONTHS = [
      [3, 'Head Fungicide — mapped take-all areas, first spring application', true],
      [4, 'Head Fungicide — mapped take-all areas, second spring application', true],
      [9, 'Head Fungicide — mapped take-all areas, first fall application', true],
      [10, 'Head Fungicide — mapped take-all areas, second fall application', false],
    ];
    const taContext = (month, line, pick) => guideContext({
      plannedProducts: {
        source: 'plan', items: [PLANNED[0]], addOns: [...ADD_ONS, addOn(P_HEAD, 'Head Fungicide', line)], month, weedMix: WEED_MIX,
        guidedProductIds: pick ? [P_HEAD, P_ACE, P_DISP] : [P_ART, P_ACE, P_DISP], takeAllProductIds: [P_HEAD], chinch: { item: ARENA_ITEM, note: null, rungIds: [P_ARENA, P_BIF] },
      },
    });
    // It has no card of its own (nobody has counted it): the search is the way in.
    const hasCard = () => !!productCard('Head Fungicide');
    const headFound = () => within(searchProducts('Head Fungicide')).queryAllByRole('button', { name: /^Head Fungicide/ }).some((row) => !row.disabled);
    const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    const openTa = (month, line, pick) => openSheet({ request: makeRequest({ ctx: taContext(month, line, pick) }), props: { catalog: TA_CATALOG } });
    const takeAllHeld = () => card('fungus', {
      title: 'Fungus', finding: 'Photos show moderate fungus activity.', check: 'Check first: look at the blades and the edge of the patch.',
      note: 'Take-all is treated on known trouble areas only. None is on file for this lawn.', heldProductIds: [P_HEAD], actionLabel: null,
    });
    const UNREAD_NOTE = 'The limits could not be checked. Use Search products for what you applied; the office will review it.';
    const STATE_CASES = [
      ['before the guide has decided', () => { guideAnswer = () => new Promise(() => {}); }, { list: false, search: true }],
      ['no finding, nothing blocked', () => { answer([]); }, { list: false, search: true }],
      ['a take-all check-only card', () => { answer([takeAllHeld()]); }, { list: false, search: true }],
      // A limit that was read (a hold) only warns: the search still lists the product, the row carries HELD_ROW_NOTE (owner 2026-11-26).
      ['a limit that was read holds it (warned, not blocked)', () => { answer([], WEED_MIX, { blockedProductIds: [P_HEAD] }); }, { list: false, search: true }],
      ['the guide request failed', () => { guideAnswer = refusal(500, 'boom', 'Internal error'); }, { list: false, search: true }],
      ['the limit could not be read', () => { answer([], WEED_MIX, { unreadableProductIds: [P_HEAD], unreadableNote: UNREAD_NOTE }); }, { list: false, search: true }],
    ];
    for (const [month, line, pick] of MONTHS) {
      test.each(STATE_CASES)(`month ${month} (${pick ? 'a guide pick' : 'not a pick'}), %s`, async (_name, arrange, expected) => {
        arrange();
        await openTa(month, line, pick);
        await analyze();
        await settle();
        if (_name !== 'before the guide has decided') await waitFor(() => expect(guideCalls()).toHaveLength(1));
        expect(hasCard()).toBe(expected.list);
        expect(headFound()).toBe(expected.search);
      });
    }

    // Group 11 stacking: October's large patch Artavia row on a take-all lawn is passed over. The context names it (takeAllProductIds, held, and
    // group11HeldProductIds, blocked), so it is out of the list from the start, even when the guide request fails. The search still finds it, with a warning.
    describe('a Group 11 row the plan passed over (blocked from the start)', () => {
      const group11Context = (extra = {}) => guideContext({
        plannedProducts: {
          ...taContext(10, MONTHS[3][1], false).plannedProducts, guidedProductIds: [P_ACE, P_DISP], takeAllProductIds: [P_HEAD], group11HeldProductIds: [P_HEAD], ...extra,
        },
      });
      const openG11 = (extra) => openSheet({ request: makeRequest({ ctx: group11Context(extra) }), props: { catalog: TA_CATALOG } });
      const G11_CASES = [
        ['before the guide has decided', () => { guideAnswer = () => new Promise(() => {}); }],
        ['the guide request failed', () => { guideAnswer = refusal(500, 'boom', 'Internal error'); }],
        ['the guide answered with the row blocked', () => { answer([], WEED_MIX, { takeAllProductIds: [P_HEAD], blockedProductIds: [P_HEAD] }); }],
      ];
      test.each(G11_CASES)('%s: not in the protocol list, but the search finds it (warned, not blocked)', async (name, arrange) => {
        arrange();
        await openG11();
        await analyze();
        await settle();
        if (name !== 'before the guide has decided') await waitFor(() => expect(guideCalls()).toHaveLength(1));
        expect(hasCard()).toBe(false);
        expect(headFound()).toBe(true);
      });

      test('the guide is OFF: the held row stays out of the protocol list but the search finds it', async () => {
        const planned = { source: 'plan', items: [PLANNED[0]], addOns: [...ADD_ONS, addOn(P_HEAD, 'Head Fungicide', MONTHS[3][1])], month: 10, weedMix: WEED_MIX };
        await openSheet({ request: makeRequest({ ctx: guideContext({ treatmentGuide: false, plannedProducts: { ...planned, group11HeldProductIds: [P_HEAD] } }) }), props: { catalog: TA_CATALOG } });
        await analyze();
        expect(hasCard()).toBe(false);
        expect(headFound()).toBe(true);
        pickProduct('Head Fungicide');
        expect(lawnNotes('Head Fungicide')).toContain(HELD_ROW_NOTE);
      });

      test('the guide is OFF and nothing is held: the row stays a plain add-on and searchable', async () => {
        const planned = { source: 'plan', items: [PLANNED[0]], addOns: [...ADD_ONS, addOn(P_HEAD, 'Head Fungicide', MONTHS[3][1])], month: 10, weedMix: WEED_MIX };
        await openSheet({ request: makeRequest({ ctx: guideContext({ treatmentGuide: false, plannedProducts: planned }) }), props: { catalog: TA_CATALOG } });
        await analyze();
        expect(hasCard()).toBe(true);
        expect(headFound()).toBe(true);
      });

      test('contrast: the same take-all row with no Group 11 hold stays reachable by the search when the guide request fails', async () => {
        guideAnswer = refusal(500, 'boom', 'Internal error');
        await openG11({ group11HeldProductIds: [] });
        await analyze();
        await waitFor(() => expect(guideCalls()).toHaveLength(1));
        expect(hasCard()).toBe(false);
        expect(headFound()).toBe(true);
      });
    });

    test('guide off: Head Fungicide is a plain add-on and searchable, as before', async () => {
      await openSheet({ request: makeRequest({ ctx: guideContext({ treatmentGuide: false, plannedProducts: { source: 'plan', items: [PLANNED[0]], addOns: [...ADD_ONS, addOn(P_HEAD, 'Head Fungicide', MONTHS[3][1])], month: 10, weedMix: WEED_MIX } }) }), props: { catalog: TA_CATALOG } });
      await analyze();
      expect(hasCard()).toBe(true);
      expect(headFound()).toBe(true);
    });

    test('a take-all row added from the search says it is for mapped areas only, and Complete is not held by the guide', async () => {
      answer([takeAllHeld()]);
      await openTa(4, MONTHS[1][1], true);
      await analyze();
      await answered();
      await addProductByName('Head Fungicide');
      // The take-all note and the held note both show (the card holds the product).
      for (const note of [HEAD_NOTE, HELD_ROW_NOTE]) expect(lawnNotes('Head Fungicide')).toContain(note);
      expect(footerNote()).not.toMatch(/not offered for this lawn/);
      await waitFor(() => expect(completeButton().disabled).toBe(false));
    });

    test('the check-only card still names no product to tap', async () => {
      answer([takeAllHeld()]);
      await openTa(10, MONTHS[3][1], false);
      await analyze();
      const group = await suggested();
      expect(within(group).queryAllByRole('button')).toHaveLength(0);
      expect(within(group).getByText('Take-all is treated on known trouble areas only. None is on file for this lawn.')).toBeTruthy();
    });

    test('a take-all row whose limit could not be read shows the unreadable-limit warning first, then the take-all note', async () => {
      answer([], WEED_MIX, { unreadableProductIds: [P_HEAD], unreadableNote: UNREAD_NOTE });
      await openTa(10, MONTHS[3][1], false);
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(1));
      await addProductByName('Head Fungicide');
      expect(lawnNotes('Head Fungicide')).toContain(`${UNREAD_NOTE} ${HEAD_NOTE}`);
    });

    test('the fresh guide answer\'s take-all ids replace the context\'s once it settles', async () => {
      // The context (read at open) knows no take-all row; the fresh answer (the plan as read now) names Head Fungicide.
      answer([], WEED_MIX, { takeAllProductIds: [P_HEAD] });
      await openSheet({ request: makeRequest({ ctx: guideContext({ plannedProducts: { ...taContext(10, MONTHS[3][1], false).plannedProducts, takeAllProductIds: [] } }) }), props: { catalog: TA_CATALOG } });
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(1));
      await waitFor(() => expect(hasCard()).toBe(false));
      expect(headFound()).toBe(true);
    });

    test('a fresh answer with no take-all row releases what the context named', async () => {
      answer([], WEED_MIX, { takeAllProductIds: [] });
      await openTa(10, MONTHS[3][1], false);
      await analyze();
      await waitFor(() => expect(guideCalls()).toHaveLength(1));
      await waitFor(() => expect(hasCard()).toBe(true));
    });
  });
  // Owner ruling 2026-12-04: retired close-up prompt nags on Problem spot photos.
  describe('no close-up nag prompt on Problem spot photos', () => {
    test('tagging Problem spot never shows the retired blade-and-crown close-up nag', async () => {
      await open();
      await addPhoto();
      fireEvent.change(screen.getByLabelText('Slot for photo 1'), { target: { value: 'trouble' } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByTestId('lawn-close-up-prompt')).toBeNull();
    });
  });
});

// GATE_FAST_COMPLETE_INVOICED_VISITS (owner 2026-10-09): Dispatch opens this
// sheet for a visit already invoiced from the payment flow, and the completion
// posts the invoice field the full form posts for it.
describe('a visit already invoiced from the payment flow', () => {
  const complete = async (service) => {
    await openSheet({ props: { service } });
    await analyzeAndComplete();
    expect(completeCalls()).toHaveLength(1);
    return completeCalls()[0].body;
  };

  test('posts invoiceAlreadySent: true with the rest of the body unchanged', async () => {
    const plain = await complete(SERVICE);
    cleanup();
    requests.length = 0;
    const body = await complete({ ...SERVICE, completionInvoiceAlreadySent: true });
    expect(body.invoiceAlreadySent).toBe(true);
    const { invoiceAlreadySent: _sent, idempotencyKey: _k1, ...rest } = body;
    const { idempotencyKey: _k2, ...plainRest } = plain;
    expect(rest).toEqual(plainRest);
    expect(plain).not.toHaveProperty('invoiceAlreadySent');
  });

  test('a visit with only a door-charge marker posts no invoice field, as the full form does', async () => {
    const body = await complete({ ...SERVICE, checkoutInvoiceId: 'inv-fixture', checkoutInvoiceToken: 'tok-fixture' });
    expect(body).not.toHaveProperty('invoiceAlreadySent');
  });
});

// Owner 2026-12-26: product warnings after a visit are the office's notifications, never this screen.
describe('the finished screen', () => {
  test('a product warning shows no line and holds nothing: straight to the next stop', async () => {
    const warning = 'Celsius WG: 114 g recorded on this lawn in the last 365 days.';
    completeAnswer = { success: true, invoiceId: null, completionAdvisories: [warning] };
    const { onCompleted } = await openSheet();
    await analyzeAndComplete();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(warning)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next stop' })).toBeNull();
  });

  test('a completion with none shows no warning lines', async () => {
    await openSheet();
    await analyzeAndComplete();
    await screen.findByTestId('fast-complete-sent');
    expect(document.querySelectorAll('.tech-visit-card .tech-visit-status--warn')).toHaveLength(0);
  });
});
