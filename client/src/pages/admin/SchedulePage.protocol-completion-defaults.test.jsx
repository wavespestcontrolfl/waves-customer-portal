// @vitest-environment jsdom
//
// CompletionPanel-level coverage for the protocol-product prefill hook
// (lib/protocol-completion-defaults.js): cockroach_control is a TYPED
// findings visit (findingsType 'cockroach') — the bug this file guards
// against is gating the seed on isTypedFindings, which would silently
// skip the one program the hook is for (owner ruling 2026-09-26/27; see
// the coordinator's correction — the "Products Applied" section renders
// unconditionally, typed or not, so seeding must not be typed-gated).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CompletionPanel, treeShrubHighRateAdvisory, bedFeedRatePer1000 } from './SchedulePage';
import { keepVisitPick } from '../../lib/visit-rates';

// Minimal typed 'cockroach' schema — same shape lawn-closeout's own typed
// fixture uses (a real findingsSchema needs no more to render).
const cockroachSchema = {
  type: 'cockroach',
  fields: [
    { key: 'species', label: 'Species', type: 'text', placeholder: 'Synthetic species' },
  ],
};

const cockroachCatalog = [
  { id: 'c1', name: 'Alpine WSG', category: 'Insecticide', rate_unit: 'oz', default_rate: '0.5-1', default_unit: 'oz' },
  { id: 'c2', name: 'Gentrol IGR', category: 'IGR' },
  { id: 'c3', name: 'Advion Cockroach Gel Bait', category: 'Bait' },
];

function cockroachService(overrides = {}) {
  return {
    id: 'cockroach-visit-1',
    customerId: 'cockroach-customer-1',
    customerName: 'Synthetic Cockroach Customer',
    serviceType: 'Cockroach Control Service',
    status: 'confirmed',
    scheduledDate: '2099-01-01',
    estimatedPrice: 350,
    completionProfile: { serviceKey: 'cockroach_control', findingsType: 'cockroach', requiresProducts: true },
    findingsSchema: cockroachSchema,
    ...overrides,
  };
}

// The server's GET /admin/dispatch/:serviceId/default-products response
// for a cockroach_control visit (server/services/completion-product-
// defaults.js): the owner's three curated defaults, resolved by id, each
// carrying its protocol-specified completionApplicationMethod (Codex r2
// P1, PR #5049) — Alpine WSG and Gentrol IGR have no catalog
// application_method, so without this override the client would infer
// 'perimeter_spray' and wrongly demand linear footage for interior work.
const cockroachDefaultsResponse = {
  serviceId: 'cockroach-visit-1',
  programKey: 'cockroach',
  matchedVisit: { visit: 1, reason: 'cockroach_control', matched: true },
  source: 'protocol_visit',
  products: [
    { id: 'c1', name: 'Alpine WSG', category: 'Insecticide', formulation: null, defaultRatePer1000: null, rateUnit: 'oz', defaultRate: '0.5-1', defaultUnit: 'oz', applicationMethod: null, completionApplicationMethod: 'spot_treatment', epaRegNumber: null, source: { programKey: 'cockroach', visit: 1, origin: 'protocol_visit' } },
    { id: 'c2', name: 'Gentrol IGR', category: 'IGR', formulation: null, defaultRatePer1000: null, rateUnit: null, defaultRate: null, defaultUnit: null, applicationMethod: null, completionApplicationMethod: 'spot_treatment', epaRegNumber: null, source: { programKey: 'cockroach', visit: 1, origin: 'protocol_visit' } },
    { id: 'c3', name: 'Advion Cockroach Gel Bait', category: 'Bait', formulation: null, defaultRatePer1000: null, rateUnit: null, defaultRate: null, defaultUnit: null, applicationMethod: 'bait_placement', completionApplicationMethod: 'bait_placement', epaRegNumber: null, source: { programKey: 'cockroach', visit: 1, origin: 'protocol_visit' } },
  ],
  unresolved: [],
};

// A deferred fetch for /default-products so a test can change state (the
// visit outcome) BEFORE the response lands — proving the gate is checked
// at seed time, not just at mount.
function stubFetchWithDeferredDefaults() {
  let resolveDefaults;
  const pending = new Promise((resolve) => { resolveDefaults = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (String(url).includes('/default-products')) {
      return { ok: true, json: async () => pending };
    }
    return { ok: true, json: async () => ({ customer: {}, actions: [], available: false }) };
  }));
  return { resolveDefaults };
}

function stubFetchWithImmediateDefaults(response = cockroachDefaultsResponse) {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (String(url).includes('/default-products')) {
      return { ok: true, json: async () => response };
    }
    return { ok: true, json: async () => ({ customer: {}, actions: [], available: false }) };
  }));
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  vi.stubGlobal('scrollTo', vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('names a product picked in Diagnose that is not on the form, and keeps the card\'s own products', async () => {
  stubFetchWithImmediateDefaults();
  keepVisitPick('cockroach-visit-1', 'pest', 'c3');
  keepVisitPick('cockroach-visit-1', 'pest', 'extra');
  render(<CompletionPanel service={cockroachService()} products={[...cockroachCatalog, { id: 'extra', name: 'Extra Bait', category: 'Bait' }]} onClose={vi.fn()} onSubmit={vi.fn()} />);
  expect(await screen.findByText('Picked in Diagnose and not added yet: Extra Bait.')).toBeTruthy();
  expect(screen.getAllByText(/Alpine WSG/).length).toBeGreaterThan(0);
});

// A one-time lawn visit is a typed form: it loads no lawn plan and no protocol list, so the line comes with this read.
it.each([['bahia', 1], ['st_augustine', 0]])('a one-time lawn visit on %s says what stays off Bahia beside Celsius: %s', async (grassType, times) => {
  const service = cockroachService({ serviceType: 'Lawn Fungicide Treatment', completionProfile: { serviceKey: 'lawn_fungicide', findingsType: 'lawn_fungicide', requiresProducts: true }, findingsSchema: { type: 'lawn_fungicide', fields: [] } });
  const celsius = { id: 'cel', name: 'Celsius WG', category: 'Herbicide', rate_unit: 'oz' };
  stubFetchWithImmediateDefaults({ ...cockroachDefaultsResponse, serviceId: service.id, grassType, products: [celsius] });
  render(<CompletionPanel service={service} products={[celsius]} onClose={() => {}} onSubmit={vi.fn()} />);
  await screen.findAllByText('Celsius WG');
  expect(screen.queryAllByText('Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.')).toHaveLength(times);
  expect(fetch.mock.calls.some(([url]) => /completion-actions|treatment-plans/.test(String(url)))).toBe(false);
});

it('a re-service booked for a named pest opens on that card, never the house mix', async () => {
  const service = cockroachService({ serviceType: 'Pest Control Re-Service', isCallback: true, completionProfile: { serviceKey: 'pest_re_service' }, findingsSchema: null });
  const catalog = [{ id: 'on', name: 'Onslaught Fastcap', category: 'Insecticide' }, { id: 'tau', name: 'Taurus SC', category: 'Insecticide' }, { id: 'cc', name: 'LESCO Crosscheck Plus', category: 'Insecticide' }];
  const card = { serviceId: service.id, unresolved: [], taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 } };
  stubFetchWithImmediateDefaults({ ...card, programKey: 'pest', matchedVisit: { visit: 7, reason: 'reservice_spiders', matched: true }, source: 'protocol_visit', products: [{ id: 'on', name: 'Onslaught Fastcap', completionApplicationMethod: 'spot_treatment' }] });
  render(<CompletionPanel service={service} products={catalog} onClose={() => {}} onSubmit={vi.fn()} />);
  await screen.findByText('Onslaught Fastcap');
  expect(screen.queryByText('LESCO Crosscheck Plus')).toBeNull();
  cleanup();
  stubFetchWithImmediateDefaults({ ...card, programKey: 'pest', matchedVisit: { visit: 1, reason: 'general_pest', matched: true }, source: 'none', products: [] });
  render(<CompletionPanel service={service} products={catalog} onClose={() => {}} onSubmit={vi.fn()} />);
  await screen.findByText('LESCO Crosscheck Plus');
  expect(screen.queryByText('Onslaught Fastcap')).toBeNull();
});

it('an untouched Tree & Shrub suggestion requires an actual quantity before closeout', async () => {
  const service = cockroachService({ serviceType: 'Tree & Shrub Care',
    completionProfile: { serviceKey: 'tree_shrub', findingsType: 'tree_shrub', requiresProducts: false },
    findingsSchema: { type: 'tree_shrub', fields: [], nextStepChips: [] } });
  const catalog = [{ id: 'snapshot', name: 'Snapshot 2.5TG', category: 'herbicide', application_method: 'granular_broadcast', rate_unit: 'lb' }];
  stubFetchWithImmediateDefaults({ source: 'protocol_visit', programKey: 'tree_shrub', products: [
    { id: 'snapshot', treeShrubKey: 'snapshot', requiresDoseSelection: true },
  ] });
  const onSubmit = vi.fn();
  render(<CompletionPanel service={service} products={catalog} onClose={() => {}} onSubmit={onSubmit} />);
  await screen.findByText('Snapshot 2.5TG');
  const blocked = await screen.findByRole('button', { name: /Product Actuals Required/ });
  expect(blocked.disabled).toBe(true);
  fireEvent.click(blocked);
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByPlaceholderText('Total'), { target: { value: '2.76' } });
  await waitFor(() => expect(screen.queryByRole('button', { name: /Product Actuals Required/ })).toBeNull());
});

const TS_ORN = 'LESCO 13-0-13 60% PolyPlus Landscape';
function tsService() {
  return cockroachService({ serviceType: 'Tree & Shrub Care',
    completionProfile: { serviceKey: 'tree_shrub', findingsType: 'tree_shrub', requiresProducts: false },
    findingsSchema: { type: 'tree_shrub', fields: [], nextStepChips: [] } });
}
const tsCatalog = [
  { id: 'orn', name: TS_ORN, category: 'fertilizer', application_method: 'granular_broadcast', rate_unit: 'lb' },
  { id: 'snapshot', name: 'Snapshot 2.5TG', category: 'herbicide', application_method: 'granular_broadcast', rate_unit: 'lb' },
];

it('a Tree & Shrub 13-0-13 rate over the county limit shows a quiet warning before Complete, naming the county limit, and does not block', async () => {
  stubFetchWithImmediateDefaults({ source: 'protocol_visit', programKey: 'tree_shrub', products: [{ id: 'orn', treeShrubKey: 'f13013', requiresDoseSelection: true }] });
  render(<CompletionPanel service={tsService()} products={tsCatalog} onClose={() => {}} onSubmit={vi.fn()} />);
  await screen.findByText(TS_ORN);
  const warning = (text) => screen.queryAllByText((_, node) => node?.children.length === 0 && /county limit/.test(node.textContent || '') && node.textContent.includes(text));
  expect(warning(TS_ORN)).toHaveLength(0);
  fireEvent.change(screen.getAllByPlaceholderText('Rate')[0], { target: { value: '10' } });
  await waitFor(() => expect(warning(TS_ORN).length).toBeGreaterThan(0));
  const text = warning(TS_ORN)[0].textContent;
  expect(text).toContain(`${TS_ORN} rate 10 lb/1k is over the county limit of 7.5 lb/1k (0.75 lb per 100 sq ft)`);
  expect(text).not.toMatch(/label max/);
  // Advisory only: no approval wording, and the rate at the limit clears it.
  expect(screen.queryByText(/manager|approval/i)).toBeNull();
  fireEvent.change(screen.getAllByPlaceholderText('Rate')[0], { target: { value: '7.5' } });
  await waitFor(() => expect(warning(TS_ORN)).toHaveLength(0));
});

it('the Tree & Shrub high-rate line says county limit for 13-0-13, label max for another product, and nothing off Tree & Shrub', () => {
  const orn = { name: TS_ORN, rate: '10', rateUnit: 'lb', catalogRateUnit: 'lb', maxLabelRatePer1000: 7.5 };
  expect(treeShrubHighRateAdvisory(orn, 'Tree & Shrub Care')).toMatch(/is over the county limit of 7\.5 lb\/1k \(0\.75 lb per 100 sq ft\)/);
  expect(treeShrubHighRateAdvisory({ ...orn, name: 'Snapshot 2.5TG', maxLabelRatePer1000: 4.6 }, 'Tree & Shrub Care')).toMatch(/exceeds label max 4\.6 lb\/1k/);
  expect(treeShrubHighRateAdvisory(orn, 'Lawn Care')).toBeNull();
});

it('the 13-0-13 line reads the rate from total over treated area when no rate is entered (Codex #6516 r2)', () => {
  const base = { name: TS_ORN, rate: '', rateUnit: 'lb', catalogRateUnit: 'lb', maxLabelRatePer1000: 7.5, areaUnit: 'sqft' };
  expect(bedFeedRatePer1000({ ...base, totalAmount: '12', amountUnit: 'lb', areaValue: 1200 })).toBe(10);
  expect(treeShrubHighRateAdvisory({ ...base, totalAmount: '12', amountUnit: 'lb', areaValue: 1200 }, 'Tree & Shrub Care'))
    .toMatch(/rate 10 lb\/1k is over the county limit of 7\.5 lb\/1k/);
  expect(treeShrubHighRateAdvisory({ ...base, totalAmount: '9', amountUnit: 'lb', areaValue: 1200 }, 'Tree & Shrub Care')).toBeNull();
  expect(treeShrubHighRateAdvisory({ ...base, totalAmount: '192', amountUnit: 'oz', areaValue: 1200 }, 'Tree & Shrub Care')).toMatch(/rate 10 lb/);
  expect(treeShrubHighRateAdvisory({ ...base, totalAmount: '12', amountUnit: 'lb', areaValue: '' }, 'Tree & Shrub Care')).toBeNull();
  // An overridden total above an entered at-cap rate still warns: the higher reading wins.
  expect(treeShrubHighRateAdvisory({ ...base, rate: '7.5', totalAmount: '12', amountUnit: 'lb', areaValue: 1200 }, 'Tree & Shrub Care')).toMatch(/rate 10 lb/);
});

it('seeds Alpine WSG + Gentrol IGR + Advion Cockroach Gel Bait on a completed, typed cockroach visit', async () => {
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={cockroachService()}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });

  await screen.findByText('Alpine WSG');
  expect(screen.getByText('Gentrol IGR')).toBeTruthy();
  expect(screen.getByText('Advion Cockroach Gel Bait')).toBeTruthy();
});

// Protocols audit 2026-11-26, item 11: the form skipped every bed bug visit, so treatment 1 opened with no products, and an
// Antapex row added by hand started at the bottom of the catalog band (10) where the card mixes 20 g per gallon.
const bedBugCatalog = [
  { id: 'b1', name: 'MGK Crossfire Bed Bug Concentrate', category: 'Insecticide', default_unit: 'fl_oz' },
  { id: 'b2', name: 'Atticus Antapex WSG', category: 'Insecticide', default_rate: '10-30', default_unit: 'g/gal' },
];
const bedBugDefaultsResponse = {
  serviceId: 'cockroach-visit-1', programKey: 'bed_bug', matchedVisit: { visit: 2, reason: 'bed_bug_treatment', matched: true }, source: 'protocol_visit',
  products: [
    { id: 'b1', name: 'MGK Crossfire Bed Bug Concentrate', defaultRate: null, defaultUnit: 'fl_oz', completionApplicationMethod: 'spot_treatment' },
    { id: 'b2', name: 'Atticus Antapex WSG', defaultRate: '10-30', defaultUnit: 'g/gal', completionApplicationMethod: 'spot_treatment' },
  ],
  cardRates: [{ id: 'b2', cardStartRate: 20, completionApplicationMethod: 'spot_treatment' }],
  unresolved: [],
};
const bedBugService = () => cockroachService({ serviceType: 'Bed Bug Treatment Service',
  completionProfile: { serviceKey: 'bed_bug_treatment', findingsType: null, requiresProducts: true }, findingsSchema: null });

it('a bed bug treatment starts with its card\'s products, Antapex at the card\'s 20 g per gallon', async () => {
  stubFetchWithImmediateDefaults(bedBugDefaultsResponse);
  await act(async () => {
    render(<CompletionPanel service={bedBugService()} products={bedBugCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  await screen.findByText('MGK Crossfire Bed Bug Concentrate');
  const antapexRow = screen.getByText('Atticus Antapex WSG').closest('div');
  expect(within(antapexRow).getByDisplayValue('20')).toBeTruthy();
  expect(within(antapexRow).queryByDisplayValue('10')).toBeNull();
  expect(within(antapexRow).getByDisplayValue('Spot treatment')).toBeTruthy();
});

it('with a flea add-on booked, Antapex starts blank: the two cards mix it at 20 and at 10', async () => {
  stubFetchWithImmediateDefaults({ ...bedBugDefaultsResponse, cardRates: [{ id: 'b2', cardStartRate: '', completionApplicationMethod: 'spot_treatment' }] });
  await act(async () => {
    render(<CompletionPanel service={bedBugService()} products={bedBugCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  await screen.findByText('MGK Crossfire Bed Bug Concentrate');
  const antapexRow = screen.getByText('Atticus Antapex WSG').closest('div');
  expect(within(antapexRow).queryByDisplayValue('10')).toBeNull();
  expect(within(antapexRow).queryByDisplayValue('20')).toBeNull();
});

it('a bed bug visit whose card lists no products (the inspection, a follow-up) starts empty', async () => {
  stubFetchWithImmediateDefaults({ ...bedBugDefaultsResponse, source: 'none', products: [] });
  await act(async () => {
    render(<CompletionPanel service={bedBugService()} products={bedBugCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(screen.queryByText('MGK Crossfire Bed Bug Concentrate')).toBeNull();
  expect(screen.queryByText('Atticus Antapex WSG')).toBeNull();
});

// A service with no protocol card (owner pick D18): the close-out states it in place of a list of the card's actions.
// The fixture is a service with no typed findings form and no specialty form: those keep their own close-out and never
// offered the general pest actions (wildlife trapping, bee and wasp).
function stubFetchWithActions(actionsResponse) {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (String(url).includes('/completion-actions')) return { ok: true, json: async () => actionsResponse };
    return { ok: true, json: async () => ({ customer: {}, actions: [], available: false, source: 'none', products: [], taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 } }) };
  }));
}
const NO_CARD_NOTE = 'Inspection only, no product: this service has no protocol card.';

it('a service with no protocol card shows "Inspection only, no product" on the close-out', async () => {
  stubFetchWithActions({ serviceType: 'Courtesy Visit', programKey: null, programName: null, visit: null, actions: [], noProtocol: true, note: NO_CARD_NOTE });
  await act(async () => {
    render(<CompletionPanel service={cockroachService({ serviceType: 'Courtesy Visit', completionProfile: null, findingsSchema: null })} products={cockroachCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  expect(await screen.findByText(NO_CARD_NOTE)).toBeTruthy();
  expect(screen.queryByText('Protocol actions unavailable.')).toBeNull();
  // Inspection only: no action picker, so no generic treatment ("Applied interior treatment") can be ticked.
  expect(screen.queryByLabelText('Add protocol action')).toBeNull();
});

it('a re-service the server calls no card opens on no house mix and shows the note', async () => {
  stubFetchWithActions({ serviceType: 'Re-Service', programKey: null, programName: null, visit: null, actions: [], noProtocol: true, note: NO_CARD_NOTE });
  const mixCatalog = [
    { id: 'm1', name: 'Taurus SC', category: 'Insecticide' },
    { id: 'm2', name: 'LESCO Crosscheck Plus', category: 'Insecticide' },
    { id: 'm3', name: 'LESCO 90/10 Nonionic Surfactant', category: 'Adjuvant' },
  ];
  await act(async () => {
    render(<CompletionPanel service={cockroachService({ serviceType: 'Re-Service', completionProfile: null, findingsSchema: null })} products={mixCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  expect(await screen.findByText(NO_CARD_NOTE)).toBeTruthy();
  expect(screen.queryByText('Taurus SC')).toBeNull();
  expect(screen.queryByText('LESCO Crosscheck Plus')).toBeNull();
});

it('a no-card answer from the defaults read holds the house mix, whatever the actions read says', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (String(url).includes('/completion-actions')) return { ok: true, json: async () => ({ programKey: 'pest', programName: 'Pest Protocol', visit: { visit: 1, month: 'Any' }, actions: [] }) };
    if (String(url).includes('/default-products')) {
      return { ok: true, json: async () => ({ serviceId: 'cockroach-visit-1', programKey: null, matchedVisit: { visit: null, reason: 'no_protocol', matched: false }, source: 'none', products: [], unresolved: [], taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 } }) };
    }
    return { ok: true, json: async () => ({ customer: {}, actions: [], available: false }) };
  }));
  const mixCatalog = [
    { id: 'm1', name: 'Taurus SC', category: 'Insecticide' },
    { id: 'm2', name: 'LESCO Crosscheck Plus', category: 'Insecticide' },
    { id: 'm3', name: 'LESCO 90/10 Nonionic Surfactant', category: 'Adjuvant' },
  ];
  await act(async () => {
    render(<CompletionPanel service={cockroachService({ serviceType: 'Re-Service', completionProfile: null, findingsSchema: null })} products={mixCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/completion-actions'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(screen.queryByText('Taurus SC')).toBeNull();
});

it('a draft restored on a no-card visit drops an untouched house-mix row and keeps a row the tech added or edited', async () => {
  const visit = cockroachService({ serviceType: 'Courtesy Visit', completionProfile: null, findingsSchema: null });
  const taurus = { productId: 'm1', name: 'Taurus SC', totalAmount: 1.6, amountUnit: 'fl_oz', pestDefaultMixProduct: true, applicationMethod: 'perimeter_spray', areaValue: '', areaUnit: 'linear_ft', targets: [] };
  const crosscheck = { productId: 'm2', name: 'LESCO Crosscheck Plus', totalAmount: 1.2, amountUnit: 'fl_oz', pestDefaultMixProduct: true, applicationMethod: 'perimeter_spray', areaValue: '', areaUnit: 'linear_ft', targets: [] };
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: 'Courtesy stop',
    // The house mix as seeded: Taurus is unchanged, the tech changed the Crosscheck amount.
    pestDefaultMixSnapshot: JSON.stringify([taurus, crosscheck]),
    selectedProducts: [
      taurus,
      { productId: 'c3', name: 'Advion Cockroach Gel Bait', totalAmount: 1, amountUnit: 'g', applicationMethod: 'bait_placement', areaValue: '', areaUnit: '' },
      { ...crosscheck, totalAmount: 0.8 },
    ],
  }));
  stubFetchWithActions({ serviceType: 'Courtesy Visit', programKey: null, programName: null, visit: null, actions: [], noProtocol: true, note: NO_CARD_NOTE });
  const catalog = [...cockroachCatalog, { id: 'm1', name: 'Taurus SC', category: 'Insecticide' }, { id: 'm2', name: 'LESCO Crosscheck Plus', category: 'Insecticide' }];
  await act(async () => {
    render(<CompletionPanel service={visit} products={catalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  expect(await screen.findByText('Advion Cockroach Gel Bait')).toBeTruthy();
  await waitFor(() => expect(screen.queryByText('Taurus SC')).toBeNull());
  expect(screen.getByText('LESCO Crosscheck Plus')).toBeTruthy();
  expect(await screen.findByText(NO_CARD_NOTE)).toBeTruthy();
});

it('a restored draft with an automatic row waits for the card answer before it can submit', async () => {
  const visit = cockroachService({ serviceType: 'Courtesy Visit', completionProfile: null, findingsSchema: null });
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: 'Courtesy stop',
    selectedProducts: [
      { productId: 'm1', name: 'Taurus SC', totalAmount: 1.6, amountUnit: 'fl_oz', pestDefaultMixProduct: true, applicationMethod: 'perimeter_spray', areaValue: '', areaUnit: 'linear_ft', targets: [] },
    ],
  }));
  let answer;
  const pending = new Promise((resolve) => { answer = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (String(url).includes('/completion-actions')) {
      await pending;
      return { ok: true, json: async () => ({ serviceType: 'Courtesy Visit', programKey: null, programName: null, visit: null, actions: [], noProtocol: true, note: NO_CARD_NOTE }) };
    }
    if (String(url).includes('/default-products')) {
      await pending;
      return { ok: true, json: async () => ({ serviceId: visit.id, programKey: null, matchedVisit: { visit: null, reason: 'no_protocol', matched: false }, source: 'none', products: [], unresolved: [], taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 } }) };
    }
    return { ok: true, json: async () => ({ customer: {}, actions: [], available: false }) };
  }));
  const onSubmit = vi.fn().mockResolvedValue({});
  const catalog = [...cockroachCatalog, { id: 'm1', name: 'Taurus SC', category: 'Insecticide' }];
  await act(async () => {
    render(<CompletionPanel service={visit} products={catalog} onClose={() => {}} onSubmit={onSubmit} />);
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  const waiting = await screen.findAllByRole('button', { name: /Loading protocol card/ });
  expect(waiting.every((button) => button.disabled)).toBe(true);
  // Generate waits too: the card answer decides which actions the report may name.
  await act(async () => fireEvent.click(await screen.findByRole('button', { name: /Generate AI Service Report/i })));
  expect(screen.getByRole('dialog', { name: 'Confirmation' }).textContent).toContain('The protocol card is still loading. Try again in a moment.');
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'OK' })); });
  await act(async () => { answer(); await pending; });
  expect(await screen.findByText(NO_CARD_NOTE)).toBeTruthy();
  await waitFor(() => expect(screen.queryAllByRole('button', { name: /Loading protocol card/ })).toHaveLength(0));
  expect(onSubmit).not.toHaveBeenCalled();
});

it('a report restored over card actions on a no-card visit is cleared: the record will hold no card action', async () => {
  const visit = cockroachService({ serviceType: 'Courtesy Visit', completionProfile: null, findingsSchema: null });
  const report = 'WHAT WE DID:\nTreated the perimeter.\nWHAT WE FOUND:\nNo activity.';
  stubFetchWithActions({ serviceType: 'Courtesy Visit', programKey: null, programName: null, visit: null, actions: [], noProtocol: true, note: NO_CARD_NOTE });
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: report, generatedReportText: report, aiReportUsed: true, chipLinesDetached: true,
    preGenerationNotes: '[Protocol] Treated the perimeter\nCourtesy stop.',
    selectedProtocolActionLabels: ['Treated the perimeter'],
  }));
  await act(async () => {
    render(<CompletionPanel service={visit} products={cockroachCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  // The no-card answer lands before the Restore tap.
  expect(await screen.findByText(NO_CARD_NOTE)).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  expect(await screen.findByText(/The draft\s+was cleared/)).toBeTruthy();
});

it('an older draft with no seeded copy keeps its house-mix rows on a no-card visit: nothing proves them untouched', async () => {
  const visit = cockroachService({ serviceType: 'Courtesy Visit', completionProfile: null, findingsSchema: null });
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: 'Courtesy stop',
    selectedProducts: [
      { productId: 'm1', name: 'Taurus SC', totalAmount: 1.1, amountUnit: 'fl_oz', pestDefaultMixProduct: true, totalAmountSeeded: false, areaValue: '', areaUnit: '' },
    ],
  }));
  stubFetchWithActions({ serviceType: 'Courtesy Visit', programKey: null, programName: null, visit: null, actions: [], noProtocol: true, note: NO_CARD_NOTE });
  const catalog = [...cockroachCatalog, { id: 'm1', name: 'Taurus SC', category: 'Insecticide' }];
  await act(async () => {
    render(<CompletionPanel service={visit} products={catalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  expect(await screen.findByText(NO_CARD_NOTE)).toBeTruthy();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(screen.getByText('Taurus SC')).toBeTruthy();
});

it('the actions read asks for the card by the booked name, not the schedule display name', async () => {
  stubFetchWithActions({ programKey: 'pest', programName: 'General Pest', visit: { visit: 1, month: 'Any' }, actions: [] });
  await act(async () => {
    render(<CompletionPanel service={cockroachService({ serviceType: 'Service Callback', serviceTypeRaw: 'Callback Visit', completionProfile: null, findingsSchema: null })} products={cockroachCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  await waitFor(() => expect(fetch.mock.calls.some(([u]) => String(u).includes('/completion-actions'))).toBe(true));
  const url = fetch.mock.calls.map(([u]) => String(u)).find((u) => u.includes('/completion-actions'));
  expect(new URL(url, 'http://x').searchParams.get('serviceType')).toBe('Callback Visit');
});

it('a no-card answer from the defaults read alone shows the note and no action picker when the actions read fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (String(url).includes('/completion-actions')) return { ok: false, status: 500, json: async () => ({ error: 'down' }) };
    if (String(url).includes('/default-products')) {
      return { ok: true, json: async () => ({ serviceId: 'cockroach-visit-1', programKey: null, matchedVisit: { visit: null, reason: 'no_protocol', matched: false }, source: 'none', products: [], unresolved: [], taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 } }) };
    }
    return { ok: true, json: async () => ({ customer: {}, actions: [], available: false }) };
  }));
  await act(async () => {
    render(<CompletionPanel service={cockroachService({ serviceType: 'Courtesy Visit', completionProfile: null, findingsSchema: null })} products={cockroachCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  expect(await screen.findByText(NO_CARD_NOTE)).toBeTruthy();
  expect(screen.queryByLabelText('Add protocol action')).toBeNull();
});

it('a booked Waves Assessment under its old name "Lawn Inspection" asks for its own card by visit, not the lawn applications', async () => {
  stubFetchWithActions({ programKey: 'assessment', programName: 'Waves Assessment Protocol', visit: { visit: 1, month: 'Any' }, actions: [{ id: 'w1', label: 'Walk the outside of the home', treatmentApplied: false }] });
  await act(async () => {
    render(<CompletionPanel service={cockroachService({ serviceType: 'Lawn Inspection', completionProfile: { serviceKey: 'lawn_inspection' }, findingsSchema: null })} products={cockroachCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  expect(await screen.findByText('Walk the outside of the home')).toBeTruthy();
  const url = fetch.mock.calls.map(([u]) => String(u)).find((u) => u.includes('/completion-actions'));
  expect(url).toContain('visitId=cockroach-visit-1');
});

it('a service with a card shows no such line', async () => {
  stubFetchWithActions({ programKey: 'cockroach', programName: 'Cockroach Protocol', visit: { visit: 1, month: 'Any' }, actions: [{ id: 'a1', label: 'Apply cockroach gel bait', treatmentApplied: true }] });
  await act(async () => {
    render(<CompletionPanel service={cockroachService({ serviceType: 'German Roach Cleanout', completionProfile: { serviceKey: 'german_roach' }, findingsSchema: null })} products={cockroachCatalog} onClose={() => {}} onSubmit={vi.fn().mockResolvedValue({})} />);
  });
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/completion-actions'))).toBe(true));
  expect(await screen.findByText('Apply cockroach gel bait')).toBeTruthy();
  expect(screen.queryByText(NO_CARD_NOTE)).toBeNull();
  expect(screen.getByLabelText('Add protocol action')).toBeTruthy();
});

it('does NOT seed on a declined outcome, even once the server response lands', async () => {
  const { resolveDefaults } = stubFetchWithDeferredDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={cockroachService()}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });

  // Switch the visit outcome away from "Completed" BEFORE the defaults
  // response arrives — the seed effect must read the outcome at the time
  // it actually tries to seed, not just at mount.
  const outcomeSelect = screen.getByDisplayValue('Completed');
  fireEvent.change(outcomeSelect, { target: { value: 'customer_declined' } });
  await waitFor(() => expect(outcomeSelect.value).toBe('customer_declined'));

  await act(async () => { resolveDefaults(cockroachDefaultsResponse); });
  // Give any pending effect a tick to (not) run.
  await act(async () => { await Promise.resolve(); });

  expect(screen.queryByText('Alpine WSG')).toBeNull();
  expect(screen.queryByText('Gentrol IGR')).toBeNull();
  expect(screen.queryByText('Advion Cockroach Gel Bait')).toBeNull();
});

it('does NOT seed on an inspection-only outcome', async () => {
  const { resolveDefaults } = stubFetchWithDeferredDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={cockroachService()}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });

  const outcomeSelect = screen.getByDisplayValue('Completed');
  fireEvent.change(outcomeSelect, { target: { value: 'inspection_only' } });
  await waitFor(() => expect(outcomeSelect.value).toBe('inspection_only'));

  await act(async () => { resolveDefaults(cockroachDefaultsResponse); });
  await act(async () => { await Promise.resolve(); });

  expect(screen.queryByText('Alpine WSG')).toBeNull();
});

it('does NOT seed on top of a restored draft’s own products', async () => {
  const visit = cockroachService();
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: 'Hand-recorded cockroach visit',
    selectedProducts: [{
      productId: 'c1', name: 'Alpine WSG', rate: 1, rateUnit: 'oz',
      totalAmount: 1, amountUnit: 'oz', applicationMethod: 'bait_placement',
      areaValue: '', areaUnit: '',
    }],
  }));
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });

  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await screen.findByText('Alpine WSG');
  // The restored draft's own product list wins — Gentrol IGR and the
  // Advion gel bait (part of the curated default, not the tech's draft)
  // must never get added on top of it.
  expect(screen.queryByText('Gentrol IGR')).toBeNull();
  expect(screen.queryByText('Advion Cockroach Gel Bait')).toBeNull();
});

it('a restored pre-retirement draft with Next steps chips drops its stale generated report (Codex r1 #5116)', async () => {
  const visit = cockroachService();
  const report = 'WHAT WE DID:\nPlaced gel bait in the kitchen.\nWHAT WE FOUND:\nRoach activity under the sink.';
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: report,
    generatedReportText: report,
    aiReportUsed: true,
    // Retired field: copy generated while these were selected fed the old
    // "Next steps selected" prompt line, so the report must not survive.
    typedNextStepChips: ['Monitor activity'],
  }));
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(screen.getByText(/The draft\s+was cleared/)).toBeTruthy());
});

it('a chips-only pre-retirement draft restored after its profile went untyped drops its stale generated report (Codex r2 #5116)', async () => {
  const visit = cockroachService({
    id: 'cockroach-visit-untyped',
    completionProfile: { serviceKey: 'cockroach_control', findingsType: null, requiresProducts: true },
    findingsSchema: null,
  });
  const report = 'WHAT WE DID:\nPlaced gel bait in the kitchen.';
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: report,
    generatedReportText: report,
    aiReportUsed: true,
    typedNextStepChips: ['Monitor activity'],
  }));
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  expect(await screen.findByRole('dialog', { name: 'Confirmation' })).toBeTruthy();
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: 'OK' })); });
  await waitFor(() => expect(screen.getByText(/The draft\s+was cleared/)).toBeTruthy());
});

it('a removed companion whose saved draft held only retired chips still drops the stale generated report (pre-push audit #5116)', async () => {
  const visit = cockroachService({ id: 'cockroach-visit-removed-companion' });
  const report = 'WHAT WE DID:\nPlaced gel bait in the kitchen.';
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: report,
    generatedReportText: report,
    aiReportUsed: true,
    // A companion the profile no longer declares; its only saved input was
    // the retired Next steps chips.
    companionState: { termite_bait_station: { values: {}, chips: ['Continue scheduled monitoring'], score: null } },
  }));
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(screen.getByText(/The draft\s+was cleared/)).toBeTruthy());
});

it('clears the seeded rows on customer_declined, then reseeds once the outcome returns to completed (pre-push audit P1, PR #5049 r1)', async () => {
  // cockroach has no specialtyCompletionFor preset, so the submit-time
  // noApplicationOutcomeConflict guard never runs for it — a seeded
  // default left on the form after a customer_declined/inspection_only
  // switch would otherwise still submit service_products rows for a visit
  // declared not performed. The seed must police itself.
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={cockroachService()}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  await screen.findByText('Alpine WSG');

  const outcomeSelect = screen.getByDisplayValue('Completed');
  fireEvent.change(outcomeSelect, { target: { value: 'customer_declined' } });
  await waitFor(() => expect(screen.queryByText('Alpine WSG')).toBeNull());
  expect(screen.queryByText('Gentrol IGR')).toBeNull();
  expect(screen.queryByText('Advion Cockroach Gel Bait')).toBeNull();

  fireEvent.change(outcomeSelect, { target: { value: 'completed' } });
  await waitFor(() => expect(screen.queryByText('Alpine WSG')).not.toBeNull());
  expect(screen.getByText('Gentrol IGR')).toBeTruthy();
  expect(screen.getByText('Advion Cockroach Gel Bait')).toBeTruthy();
});

it('clears the seeded rows on inspection_only too (the same no-application pair the submit-time guard defines)', async () => {
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={cockroachService()}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  await screen.findByText('Alpine WSG');

  const outcomeSelect = screen.getByDisplayValue('Completed');
  fireEvent.change(outcomeSelect, { target: { value: 'inspection_only' } });
  await waitFor(() => expect(screen.queryByText('Alpine WSG')).toBeNull());
});

it('does NOT persist a draft merely from an untouched seed; removing one seeded row DOES (pre-push audit P2, PR #5049 r1)', async () => {
  const visit = cockroachService();
  const draftKey = `waves_completion_draft_${visit.id}`;

  stubFetchWithImmediateDefaults();
  let view;
  await act(async () => {
    view = render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  await screen.findByText('Alpine WSG');
  // Let the autosave effect settle on the untouched-seed snapshot.
  await act(async () => { await Promise.resolve(); });
  view.unmount();
  expect(localStorage.getItem(draftKey)).toBeNull();

  // Fresh mount, seed again, then remove ONE row by hand — that edit is
  // real tech input and must persist a draft.
  await act(async () => {
    view = render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  await screen.findByText('Alpine WSG');
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Remove product' })).toHaveLength(2));
  view.unmount();
  expect(localStorage.getItem(draftKey)).not.toBeNull();
});

it('does NOT re-seed when a restored draft deliberately saved an EMPTY product list (pre-push audit P1)', async () => {
  // The tech removed every prefilled default before the drawer closed, and
  // the draft saved that empty list. selectedProducts.length is falsy
  // either way ("never seeded yet" and "restored empty on purpose" look
  // identical to that check alone) — restoreDraft() must mark the ref done
  // itself so the seed effect can never mistake one for the other.
  const visit = cockroachService();
  localStorage.setItem(`waves_completion_draft_${visit.id}`, JSON.stringify({
    serviceId: visit.id,
    savedAt: Date.now(),
    notes: 'Removed every default product on purpose',
    selectedProducts: [],
  }));
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });

  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(screen.getByPlaceholderText(/Notes about this service/).value).toBe('Removed every default product on purpose'));
  // Give the seed effect a tick — it must NOT fire now that the draft
  // (empty) has been restored.
  await act(async () => { await Promise.resolve(); });

  expect(screen.queryByText('Alpine WSG')).toBeNull();
  expect(screen.queryByText('Gentrol IGR')).toBeNull();
  expect(screen.queryByText('Advion Cockroach Gel Bait')).toBeNull();
});

it('removing ALL three seeded rows persists a draft; restoring it re-seeds nothing (pre-push audit P1, PR #5049 r2)', async () => {
  const visit = cockroachService();
  const draftKey = `waves_completion_draft_${visit.id}`;

  stubFetchWithImmediateDefaults();
  let view;
  await act(async () => {
    view = render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  await screen.findByText('Alpine WSG');

  // Remove all three, one tap at a time — the OTHER two stay put after
  // each single removal (never all-or-nothing).
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Remove product' })).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Remove product' })).toHaveLength(1));
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Remove product' })).toHaveLength(0));

  view.unmount();
  // A deliberate removal of every seeded row is still draft content — the
  // removal ledger, not selectedProducts.length, is what autosave counts.
  expect(localStorage.getItem(draftKey)).not.toBeNull();

  // Reopen: the draft exists, so a Restore prompt appears — clicking it
  // must re-seed NOTHING, not even the products it once carried.
  await act(async () => {
    render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await act(async () => { await Promise.resolve(); });

  expect(screen.queryByText('Alpine WSG')).toBeNull();
  expect(screen.queryByText('Gentrol IGR')).toBeNull();
  expect(screen.queryByText('Advion Cockroach Gel Bait')).toBeNull();
});

it('removing ONE seeded row and restoring keeps only the other two — the removed one never comes back (pre-push audit P1, PR #5049 r2)', async () => {
  const visit = cockroachService();
  const draftKey = `waves_completion_draft_${visit.id}`;

  stubFetchWithImmediateDefaults();
  let view;
  await act(async () => {
    view = render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  await screen.findByText('Alpine WSG');

  // Remove Gentrol IGR specifically (identifiable, unlike a bare index).
  const gentrolRow = screen.getByText('Gentrol IGR').closest('div');
  fireEvent.click(within(gentrolRow).getByRole('button', { name: 'Remove product' }));
  await waitFor(() => expect(screen.queryByText('Gentrol IGR')).toBeNull());
  expect(screen.getByText('Alpine WSG')).toBeTruthy();
  expect(screen.getByText('Advion Cockroach Gel Bait')).toBeTruthy();

  view.unmount();
  expect(localStorage.getItem(draftKey)).not.toBeNull();

  await act(async () => {
    render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore', exact: true }));
  await waitFor(() => expect(screen.getByText('Alpine WSG')).toBeTruthy());
  expect(screen.getByText('Advion Cockroach Gel Bait')).toBeTruthy();
  // The deliberately removed one never comes back.
  expect(screen.queryByText('Gentrol IGR')).toBeNull();
});

it('seeded Alpine WSG / Gentrol IGR carry the protocol\'s spot_treatment method (not the catalog-inferred perimeter_spray) and never demand linear footage; Advion keeps bait_placement (Codex r2 P1, PR #5049)', async () => {
  stubFetchWithImmediateDefaults();
  await act(async () => {
    render(
      <CompletionPanel
        service={cockroachService()}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  await screen.findByText('Alpine WSG');

  const alpineRow = screen.getByText('Alpine WSG').closest('div');
  const gentrolRow = screen.getByText('Gentrol IGR').closest('div');
  const advionRow = screen.getByText('Advion Cockroach Gel Bait').closest('div');

  // Alpine WSG and Gentrol IGR have no catalog application_method, so
  // without the protocol's own completionApplicationMethod override the
  // seed would land them on the catalog-inferred 'perimeter_spray'
  // (Codex r2 P1) instead of the German-roach protocol's interior method.
  expect(within(alpineRow).getByDisplayValue('Spot treatment')).toBeTruthy();
  expect(within(gentrolRow).getByDisplayValue('Spot treatment')).toBeTruthy();
  // Advion already resolves to bait_placement via its own catalog category
  // — the lineMeta override matches it rather than disturbing it.
  expect(within(advionRow).getByDisplayValue('Bait')).toBeTruthy();

  // 'perimeter_spray' is the ONLY method that takes linear footage,
  // client-side (requiresLinearFt) and at server submit
  // (requiresLinearFtForReportApplication; optional since 2026-10-22) — none
  // of these three rows may render that input.
  expect(within(alpineRow).queryByPlaceholderText('Linear ft')).toBeNull();
  expect(within(gentrolRow).queryByPlaceholderText('Linear ft')).toBeNull();
  expect(within(advionRow).queryByPlaceholderText('Linear ft')).toBeNull();
});

it('a saved draft carries the untouched-seed snapshot so a restore keeps treating those rows as the baseline (pre-push audit, PR #5049)', async () => {
  const visit = cockroachService();
  const draftKey = `waves_completion_draft_${visit.id}`;

  stubFetchWithImmediateDefaults();
  let view;
  await act(async () => {
    view = render(
      <CompletionPanel
        service={visit}
        products={cockroachCatalog}
        onClose={() => {}}
        onSubmit={vi.fn().mockResolvedValue({})}
      />,
    );
  });
  await screen.findByText('Alpine WSG');
  // A real edit (removing one row) persists a draft; the seed snapshot must
  // ride along with it, the same way lawnDefaultMixSnapshot does.
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove product' })[0]);
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Remove product' })).toHaveLength(2));
  view.unmount();

  const saved = JSON.parse(localStorage.getItem(draftKey));
  expect(typeof saved.protocolCompletionDefaultsSnapshot).toBe('string');
  const snapshotNames = JSON.parse(saved.protocolCompletionDefaultsSnapshot).map((row) => row.name || row.productName);
  expect(snapshotNames.join(' ')).toContain('Alpine WSG');
  expect(snapshotNames.join(' ')).toContain('Gentrol IGR');
});
