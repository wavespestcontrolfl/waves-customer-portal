// @vitest-environment jsdom
// Tree & Shrub Fast Complete: suggestion tiles that start off, amounts only
// from last time, the three photo slots, the photo read on a tap,
// and the /complete body contract.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { isOnVisit, openLine } from './productLinesTestKit';
import { keepVisitPick, visitPicks } from '../../lib/visit-rates';
import FastCompleteTreeShrubSheet from './FastCompleteTreeShrubSheet';
import { ProductWarningsProvider } from '../ProductWarnings';
import { prepareCompletionPhoto } from '../../lib/completion-photo';
import { clearGuidedPhotoQueue, saveGuidedPhoto } from '../../lib/photo-local-queue';
import { DEFAULT_CUSTOMER_HOME } from '../../lib/customer-home-choices';
import serverSlots from '../../../../server/config/tree-shrub-photo-slots.js';

const openCustomer = () => fireEvent.click(within(screen.getByRole('group', { name: 'Customer home?' })).getAllByRole('button')[0]);
const pickCustomer = (name) => { openCustomer(); fireEvent.click(screen.getByRole('button', { name })); };

// The canvas downscale needs a browser; the slot only needs what it returns.
vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: vi.fn(async (file) => ({
    data: `data:image/jpeg;base64,${file.name}`,
    name: file.name,
    capturedAt: '2026-10-04T14:00:00.000Z',
  })),
}));

// Each test mounts the whole sheet and taps through it: slow on a busy runner.
vi.setConfig({ testTimeout: 30000 });

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(async () => {
  cleanup();
  // Photos left on the phone by an unfinished visit come back; not between tests.
  await clearGuidedPhotoQueue('svc-ts');
  vi.restoreAllMocks();
});

const CATALOG = [
  // An insecticide: bee-sensitive and a resistance-rotation product.
  { id: 'merit', name: 'Merit 2F', category: 'insecticide', service_lines: ['tree_shrub'], active_ingredient: 'imidacloprid', irac_group: '4A', tsFlags: { insectFamily: true, needsIracFrac: true } },
  // A fungicide: rotation product, no bee block.
  { id: 'heritage', name: 'Heritage G', category: 'fungicide', service_lines: ['tree_shrub'], active_ingredient: 'azoxystrobin', formulation: 'granular', frac_group: '11', tsFlags: { needsIracFrac: true } },
  // A micronutrient spray: no flags at all.
  { id: 'iron', name: 'Chelated Iron Plus', category: 'micronutrient', service_lines: ['tree_shrub'], tsFlags: {} },
  // An N/P fertilizer in the summer blackout.
  { id: 'palmfert', name: 'Palm Special 8-2-12', category: 'fertilizer', service_lines: ['tree_shrub'], tsFlags: { npBlackout: true } },
  // The palm injection flow's product: never on this sheet.
  { id: 'inject', name: 'Arbor Inject Palm', category: 'insecticide', service_lines: ['tree_shrub'], tsFlags: { injection: true, insectFamily: true } },
  // Something the tech adds from the picker: a rotation-logged oil with no
  // resistance group, which the app cannot rotation-check.
  { id: 'oil', name: 'SuffOil-X', category: 'insecticide', service_lines: ['tree_shrub'], tsFlags: { insectFamily: true, needsIracFrac: true } },
  // The bed fertilizer: held to the county cap, so its row carries the treated square feet.
  { id: 'orn', name: 'LESCO 13-0-13 60% PolyPlus Landscape', category: 'fertilizer', service_lines: ['tree_shrub'], formulation: 'granular', rate_unit: 'lb', tsFlags: {} },
  { id: 'snapshot', name: 'Snapshot 2.5 TG', category: 'herbicide', service_lines: ['tree_shrub'], formulation: 'granular', rate_unit: 'lb', tsFlags: {} },
  { id: 'palm812', name: 'LESCO 8-0-12 Palm & Tropical', category: 'fertilizer', service_lines: ['tree_shrub'], formulation: 'granular', rate_unit: 'lb', tsFlags: {} },
  { id: 'palmjet', name: 'Arborjet Palm-Jet Palm Nutrition', category: 'micronutrient', service_lines: ['tree_shrub'], formulation: 'liquid', rate_unit: 'fl_oz/gal', tsFlags: {} },
  { id: 'drench', name: 'Imidacloprid Drench', category: 'insecticide', service_lines: ['tree_shrub'], inventory_unit: 'fl_oz', inventory_on_hand: '0.0000', tsFlags: {} },
  { id: 'nutriroot', name: 'Arborjet NUTRIROOT 1 gal', category: 'fertilizer', service_lines: ['tree_shrub'], formulation: 'liquid', rate_unit: 'fl_oz', tsFlags: {
    nutriRoot: true,
    nutriRootHoldReason: 'NutriRoot 2-2-3 contains phosphorus; use requires a soil test documenting phosphorus-deficient soil',
    nutriRootSoilTestEligible: true,
  } },
];

const VISIT = {
  id: 'svc-ts', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-ts',
  serviceType: 'Tree & Shrub Program', scheduledDate: '2026-10-04', address: { line1: '123 Main St' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-ts', customerName: 'Pat Jones', serviceType: 'Tree & Shrub', address: '123 Main St', timeLabel: '2:00 PM' };

const CONTEXT = {
  eligible: true,
  reason: null,
  service: VISIT,
  products: CATALOG,
  monthProducts: [
    { productId: 'merit', method: 'foliar_spray', lastAmount: { totalAmount: 2, amountUnit: 'fl_oz', serviceDate: '2026-09-01' } },
    { productId: 'heritage', method: 'soil_drench' },
    { productId: 'iron', method: 'foliar_spray' },
    { productId: 'palmfert', method: 'granular_broadcast' },
  ],
  // The server's shapes (server/services/tree-shrub-fast-context.js).
  lastVisit: {
    plantGroups: ['Palms', 'Shrubs'],
    areasTreated: ['Front landscape'],
    products: [{ productId: 'iron', productName: 'Chelated Iron Plus', totalAmount: 1, amountUnit: 'fl_oz' }],
  },
  warnings: [{
    type: 'rotation', productId: 'merit', productName: 'Merit 2F', group: 'IRAC 4A',
    daysAgo: 20, appliedProductName: 'Zylam Insecticide', appliedOn: '2026-09-11',
  }],
};

const PREVIEW = {
  signs: { foliageFullness: 'minor' },
  observations: 'Some thin foliage.',
  scoredCount: 2,
  photoCount: 2,
  signature: 'sig-1',
  aiSummary: 'AI flagged 2 items to review.',
  findings: [
    { key: 'pest_activity', label: 'Pest-pressure signals', detail: 'Possible pest-pressure signals on foliage.', defaultAction: 'monitor' },
    { key: 'leaf_color_vigor', label: 'Leaf color & vigor', detail: 'Some off-color foliage.', defaultAction: 'monitor' },
  ],
  status: 'complete',
};

function makeRequest({ context = CONTEXT, preview = PREVIEW, previewError = null, completeResponse = { success: true } } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/tree-shrub/fast-context')) {
      // An array answers each read in turn (the last one repeats).
      const answer = Array.isArray(context) ? (context.length > 1 ? context.shift() : context[0]) : context;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (path.endsWith('/tree-shrub/assess-preview')) {
      if (previewError) throw previewError;
      return preview;
    }
    if (path.endsWith('/tech-tips')) return { available: false };
    if (path.endsWith('/complete')) return completeResponse;
    return {};
  });
  request.calls = calls;
  return request;
}

async function openSheet(request = makeRequest(), props = {}) {
  render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} {...props} />);
  await screen.findByRole('button', { name: /^Merit 2F/ });
  return request;
}

const tile = (name) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const addPhoto = async (slot, name) => {
  fireEvent.change(screen.getByLabelText(`${slot} photo file`), { target: { files: [new File(['x'], name, { type: 'image/jpeg' })] } });
  await screen.findByAltText(`${slot} photo`);
};
const addBothPhotos = async () => {
  await addPhoto('Front beds', 'front.jpg');
  await addPhoto('Palm or feature plant', 'palm.jpg');
};
const analyze = async () => fireEvent.click(await screen.findByRole('button', { name: 'Analyze photos' }));
const editorFor = (name) => openLine(name);
const enterAmount = (name, amount) => fireEvent.change(within(editorFor(name)).getByLabelText('How much?'), { target: { value: String(amount) } });
const completeButton = () => screen.getByRole('button', { name: 'Send and finish' });
const completeBody = async (request) => {
  fireEvent.click(completeButton());
  await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true));
  return JSON.parse(request.calls.find((c) => c.path.endsWith('/complete')).options.body);
};

// A visit ready to complete: the two required photos are on.
async function readyVisit(request) {
  await openSheet(request);
  await addBothPhotos();
}

describe('products', () => {
  test('a month product picked with Use in Diagnose starts on; taken off, it is forgotten', async () => {
    keepVisitPick('svc-ts', 'tree_shrub', 'merit');
    await openSheet();
    await waitFor(() => expect(isOnVisit('Merit 2F')).toBe(true));
    expect(isOnVisit('Heritage G')).toBe(false);
    fireEvent.click(within(editorFor('Merit 2F')).getByRole('button', { name: /Didn.t use/ }));
    expect(isOnVisit('Merit 2F')).toBe(false);
    expect(visitPicks('svc-ts', 'tree_shrub')).toEqual([]);
  });

  test('a month product with last time\'s amount starts on; one with a warning, a blackout or no amount starts off', async () => {
    const request = await openSheet();
    expect(isOnVisit('Chelated Iron Plus')).toBe(true);
    for (const name of ['Merit 2F', 'Heritage G', 'Palm Special 8-2-12']) expect(isOnVisit(name)).toBe(false);
    expect(screen.queryByLabelText('How much?')).toBeNull();
    await addBothPhotos();
    expect((await completeBody(request)).products).toMatchObject([{ productId: 'iron', totalAmount: 1, amountUnit: 'fl_oz' }]);
  });

  test('a product that starts on comes off with Didn\'t use, and nothing is sent for it', async () => {
    const request = await openSheet();
    fireEvent.click(tile('Chelated Iron Plus'));
    fireEvent.click(within(editorFor('Chelated Iron Plus')).getByRole('button', { name: /Didn.t use/ }));
    expect(isOnVisit('Chelated Iron Plus')).toBe(false);
    await addBothPhotos();
    expect((await completeBody(request)).products).toEqual([]);
  });

  test('every month product starts off when the application history could not be read', async () => {
    await openSheet(makeRequest({ context: { ...CONTEXT, warnings: [], warningsUnavailable: true } }));
    for (const name of ['Merit 2F', 'Chelated Iron Plus']) expect(isOnVisit(name)).toBe(false);
  });

  test('an amount fills only from last time, labeled; everything else is blank and required', async () => {
    await openSheet();
    fireEvent.click(tile('Merit 2F'));
    const merit = editorFor('Merit 2F');
    expect(within(merit).getByLabelText('How much?').value).toBe('2');
    expect(within(within(merit).getByRole('group', { name: 'Unit' })).getByRole('button', { name: 'fl oz' }).getAttribute('aria-pressed')).toBe('true');
    // With the month row's own method, not a chip.
    expect(within(merit).getByText('Same as last time · Foliar spray')).toBeTruthy();

    // The last visit's recorded products cover a product with no month amount of its own.
    fireEvent.click(tile('Chelated Iron Plus'));
    expect(within(editorFor('Chelated Iron Plus')).getByLabelText('How much?').value).toBe('1');
    expect(within(editorFor('Chelated Iron Plus')).getByText(/^Same as last time/)).toBeTruthy();

    // No last amount: blank, and typing one clears the label.
    fireEvent.click(tile('Heritage G'));
    const heritage = editorFor('Heritage G');
    expect(within(heritage).getByLabelText('How much?').value).toBe('');
    expect(within(heritage).queryByText(/last time/)).toBeNull();
    fireEvent.change(within(editorFor('Merit 2F')).getByLabelText('How much?'), { target: { value: '3' } });
    expect(within(editorFor('Merit 2F')).queryByText(/last time/)).toBeNull();
  });

  test('a blank amount blocks Complete and names the product', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Heritage G'));
    expect(screen.getByText('Enter the amount for Heritage G.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    enterAmount('Heritage G', 0);
    expect(completeButton().disabled).toBe(true);
    enterAmount('Heritage G', 6);
    expect(completeButton().disabled).toBe(false);
  });

  test('NutriRoot asks for no basis and goes to the office for review', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'nutriroot' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /NUTRIROOT/ }));
    expect(tile('Arborjet NUTRIROOT').parentElement.textContent).toMatch(/Held:.*soil test documenting phosphorus-deficient soil/);
    fireEvent.click(tile('Arborjet NUTRIROOT'));
    enterAmount('Arborjet NUTRIROOT 1 gal', 3);
    expect(screen.queryByRole('button', { name: /soil test|office review/ })).toBeNull();
    const body = await completeBody(request);
    expect(body.structuredFindings.values).toEqual({ nutriroot_application_basis: 'Already applied — office review' });
    expect(body.products.find((product) => product.productId === 'nutriroot')).toMatchObject({ totalAmount: 3 });
  });

  test('a tsp amount goes to the server as fl oz, never mL', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Chelated Iron Plus'));
    const editor = editorFor('Chelated Iron Plus');
    fireEvent.click(within(within(editor).getByRole('group', { name: 'Unit' })).getByRole('button', { name: 'tsp' }));
    fireEvent.change(within(editor).getByLabelText('How much?'), { target: { value: '3' } });
    const body = await completeBody(request);
    expect(body.products[0]).toMatchObject({ productId: 'iron', totalAmount: 0.5, amountUnit: 'fl_oz', applicationMethod: 'foliar_spray' });
    expect(within(editor).queryByRole('button', { name: 'mL' })).toBeNull();
  });

  test('the product search sits in the Products section (no picker sheet, no + Other product)', async () => {
    await openSheet();
    expect(screen.queryByRole('button', { name: '+ Other product' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'suff' } });
    expect(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /SuffOil-X/ })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Add a product' })).toBeNull();
  });

  test('an injection product is absent from the search and the sheet', async () => {
    await openSheet();
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'inject' } });
    expect(screen.queryByText('Arbor Inject Palm')).toBeNull();
    expect(screen.getByText('No products match.')).toBeTruthy();
  });

  test('an added product opens its editor with method chips and can be removed', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'imidacloprid' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /Imidacloprid Drench/ }));
    // One tap adds the row and clears the box.
    expect(screen.getByLabelText('Search products').value).toBe('');
    const editor = editorFor('Imidacloprid Drench');
    // Foliar spray by default; soil drench and granular are chips.
    const how = within(editor).getByRole('group', { name: 'How' });
    expect(within(how).getByRole('button', { name: 'Foliar spray' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(how).getByRole('button', { name: 'Soil drench' }));
    // A tracked stock at zero holds Complete before the server refuses it.
    enterAmount('Imidacloprid Drench', 2);
    expect(screen.getByText('Imidacloprid Drench shows 0 in stock. Update inventory, then tap Check stock.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove' }));
    expect(screen.queryByRole('group', { name: 'Imidacloprid Drench' })).toBeNull();
    expect(completeButton().disabled).toBe(false);
  });

  test('an N/P blackout product shows a warning and can still be selected and recorded', async () => {
    const request = makeRequest();
    await readyVisit(request);
    const blackout = tile('Palm Special 8-2-12');
    expect(blackout.disabled).toBe(false);
    expect(blackout.textContent).toContain('Tap if applied');
    expect(screen.getByText('N/P blackout, Jun 1 to Sep 30')).toBeTruthy();
    fireEvent.click(blackout);
    expect(blackout.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('N/P blackout, Jun 1 to Sep 30')).toBeTruthy();
    enterAmount('Palm Special 8-2-12', 4);
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'palmfert')).toMatchObject({ totalAmount: 4 });
  });

  test('the server\'s warnings show under their product, never as a block', async () => {
    const palmSpacing = {
      type: 'palm_fertilizer_spacing', productId: 'palmfert', productName: 'Palm Special 8-2-12',
      windowDays: 75, daysAgo: 40, appliedProductName: 'Palm Special 8-2-12', appliedOn: '2026-08-22',
    };
    const request = makeRequest({ context: { ...CONTEXT, warnings: [...CONTEXT.warnings, palmSpacing] } });
    await openSheet(request);
    // A product's warning shows once that product is on the sheet.
    expect(screen.queryByText(/IRAC 4A went down 20 days ago/)).toBeNull();
    fireEvent.click(tile('Merit 2F'));
    expect(within(editorFor('Merit 2F')).getByText('IRAC 4A went down 20 days ago (Zylam Insecticide). Rotate to another group if you can.')).toBeTruthy();
    await addBothPhotos();
    expect(completeButton().disabled).toBe(false);
  });
});

test('with product warnings off a blackout, a rotation and a held product say nothing, and each can still go on', async () => {
  render(<ProductWarningsProvider value={false}><FastCompleteTreeShrubSheet service={SERVICE} request={makeRequest()} onClose={() => {}} /></ProductWarningsProvider>);
  await screen.findByRole('button', { name: /^Merit 2F/ });
  expect(within(tile('Palm Special 8-2-12')).getByText('Tap if applied')).toBeTruthy();
  for (const name of ['Merit 2F', 'Palm Special 8-2-12']) { fireEvent.click(tile(name)); expect(editorFor(name)).toBeTruthy(); }
  expect(document.body.textContent).not.toMatch(/blackout|went down 20 days ago|Rotate to another group/);
});

describe('recoverable states', () => {
  test('a failed catalog read offers Try again instead of the full form', async () => {
    const request = makeRequest({ context: [{ enabled: true, eligible: false, reason: 'catalog_unavailable', service: CONTEXT.service }, CONTEXT] });
    render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} />);
    expect(await screen.findByText('Couldn’t load this visit’s products. Try again.')).toBeTruthy();
    expect(screen.queryByText('This visit needs the full form.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /^Merit 2F/ })).toBeTruthy();
  });

  test('a product at 0 stock holds Complete until Check stock reads it restocked', async () => {
    const zero = { ...CONTEXT, products: CONTEXT.products.map((p) => (p.id === 'iron' ? { ...p, inventory_on_hand: 0, inventory_unit: 'fl_oz' } : p)) };
    const restocked = { ...CONTEXT, products: CONTEXT.products.map((p) => (p.id === 'iron' ? { ...p, inventory_on_hand: 64, inventory_unit: 'fl_oz' } : p)) };
    const request = makeRequest({ context: [zero, restocked] });
    await readyVisit(request);
    fireEvent.click(tile('Chelated Iron Plus'));
    expect(screen.getByText('Chelated Iron Plus shows 0 in stock. Update inventory, then tap Check stock.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check stock' }));
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    expect(screen.queryByRole('button', { name: 'Check stock' })).toBeNull();
  });

  // Owner 2026-10-20: /complete takes the stock below zero instead, and the context says so.
  test('stockAdvisory: a product at 0 stock holds nothing and says nothing', async () => {
    const zero = { ...CONTEXT, stockAdvisory: true, products: CONTEXT.products.map((p) => (p.id === 'iron' ? { ...p, inventory_on_hand: 0, inventory_unit: 'fl_oz' } : p)) };
    const restocked = { ...zero, products: zero.products.map((p) => (p.id === 'iron' ? { ...p, inventory_on_hand: 64 } : p)) };
    const request = makeRequest({ context: [zero, restocked] });
    await readyVisit(request);
    fireEvent.click(tile('Chelated Iron Plus'));
    enterAmount('Chelated Iron Plus', 2);
    expect(screen.queryByText(/in stock/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check stock' })).toBeNull();
    expect(completeButton().disabled).toBe(false);
  });
});

describe('questions the tech is no longer asked (owner 2026-12-22)', () => {
  test('no condition, plant group, area, bee, rotation, gallons or palm questions, whatever is applied', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Merit 2F'));
    fireEvent.click(tile('Chelated Iron Plus'));
    for (const text of [/landscape condition/i, /plant groups/i, /areas treated/i, /blooms/i, /rotation (was )?checked/i, /gallons/i, /^Palms/, /watch list/i]) {
      expect(screen.queryByText(text)).toBeNull();
      expect(screen.queryByLabelText(text)).toBeNull();
    }
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    // The app ran the rotation check itself; the bee status is left unanswered, never guessed.
    expect(body.structuredFindings).toEqual({ type: 'tree_shrub', values: { irac_frac_logged: 'Yes' } });
  });

  test('the rotation check is never claimed when the app could not run it', async () => {
    const oil = makeRequest({ context: { ...CONTEXT, monthProducts: [...CONTEXT.monthProducts, { productId: 'oil', method: 'foliar_spray' }] } });
    await readyVisit(oil);
    fireEvent.click(tile('SuffOil-X'));
    enterAmount('SuffOil-X', 8);
    expect((await completeBody(oil)).structuredFindings.values).toEqual({});
    cleanup();
    const down = makeRequest({ context: { ...CONTEXT, warnings: [], warningsUnavailable: true } });
    await readyVisit(down);
    fireEvent.click(tile('Heritage G'));
    enterAmount('Heritage G', 6);
    expect((await completeBody(down)).structuredFindings.values).toEqual({});
  });
});

describe('photos and the photo read', () => {
  test('three slots, none required (owner 2026-12-24); the photos taken are sent', async () => {
    const request = await openSheet();
    const inputs = screen.getAllByLabelText(/ photo file$/).map((el) => el.getAttribute('aria-label'));
    expect(inputs).toEqual(['Front beds photo file', 'Palm or feature plant photo file', 'Problem spot photo file']);
    expect(completeButton().disabled).toBe(false);
    await addPhoto('Problem spot', 'spot.jpg');
    const body = await completeBody(request);
    expect(body.completionPhotos).toHaveLength(1);
  });

  test('a visit with no photos completes, with no question and no warning', async () => {
    const request = await openSheet();
    expect(screen.queryByText(/take the photos|fewer than 2 photos/)).toBeNull();
    const body = await completeBody(request);
    expect(body.completionPhotos || []).toEqual([]);
    expect(request.calls.some((c) => c.path.endsWith('/assess-preview'))).toBe(false);
  });

  test('Away Watch visit requires 3 distinct photos, credits staged photos, and shows no 2-photo warning', async () => {
    const request = makeRequest({ context: { ...CONTEXT, awayWatch: { requiredPhotos: 3, stagedPhotoCount: 1 } } });
    await openSheet(request);
    expect(screen.queryByText(/fewer than 2 photos/)).toBeNull();
    expect(screen.getByText('Away Watch visit: add at least 3 distinct photos of the outside of the home (1 of 3 added).')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    await addPhoto('Front beds', 'same.jpg');
    // Same image chosen in a second slot still counts as 1 distinct sheet photo.
    await addPhoto('Palm or feature plant', 'same.jpg');
    expect(screen.getByText('Away Watch visit: add at least 3 distinct photos of the outside of the home (2 of 3 added).')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    await addPhoto('Palm or feature plant', 'back.jpg');
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.completionPhotos).toHaveLength(2);
  });

  test('photos go in the body as completionPhotos in slot order, not through the staged photo manager', async () => {
    const request = makeRequest();
    await openSheet(request);
    await addPhoto('Problem spot', 'leaf.jpg');
    await addPhoto('Palm or feature plant', 'palm.jpg');
    await addPhoto('Front beds', 'front.jpg');
    const body = await completeBody(request);
    expect(body.completionPhotos).toEqual([
      { data: 'data:image/jpeg;base64,front.jpg', name: 'front.jpg', photoType: 'after', sortOrder: 0, capturedAt: '2026-10-04T14:00:00.000Z', slot: 'front_beds' },
      { data: 'data:image/jpeg;base64,palm.jpg', name: 'palm.jpg', photoType: 'after', sortOrder: 1, capturedAt: '2026-10-04T14:00:00.000Z', slot: 'whole_palm' },
      { data: 'data:image/jpeg;base64,leaf.jpg', name: 'leaf.jpg', photoType: 'after', sortOrder: 2, capturedAt: '2026-10-04T14:00:00.000Z', slot: 'leaf_close_up' },
    ]);
    expect(request.calls.some((c) => c.path.includes('/tech/services/'))).toBe(false);
  });

  test('photos taken before the sheet was closed come back', async () => {
    await openSheet();
    await addBothPhotos();
    cleanup();
    const request = await openSheet();
    expect(await screen.findByAltText('Front beds photo')).toBeTruthy();
    expect(await screen.findByAltText('Palm or feature plant photo')).toBeTruthy();
    expect(request.calls.some((c) => c.path.endsWith('/assess-preview'))).toBe(false);
    expect((await completeBody(request)).completionPhotos.map((photo) => photo.slot)).toEqual(['front_beds', 'whole_palm']);
  });

  test('a photo saved on the phone for a retired slot is shown, can be removed, and is sent', async () => {
    const identity = { customerId: 'cust-1', propertyId: 'prop-1', operatorId: '' };
    const save = (slot) => saveGuidedPhoto('svc-ts', { id: slot, slot, data: `data:image/jpeg;base64,${slot}`, name: `${slot}.jpg`, capturedAt: null }, identity);
    await save('back_landscape');
    await save('oldest_fronds');
    const request = await openSheet();
    expect(await screen.findByAltText('Back or side landscape photo')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Oldest fronds photo' }));
    expect(screen.queryByLabelText('Oldest fronds photo file')).toBeNull();
    await addBothPhotos();
    expect((await completeBody(request)).completionPhotos.map((photo) => photo.slot)).toEqual(['front_beds', 'whole_palm', 'back_landscape']);
  });

  test('every slot the sheet sends is one the server keeps', () => {
    expect(serverSlots.TREE_SHRUB_PHOTO_SLOT_KEYS).toEqual(expect.arrayContaining(['front_beds', 'whole_palm', 'leaf_close_up']));
  });

  test("last visit's photo shows beside its slot with alt text, and only that slot", async () => {
    const context = {
      ...CONTEXT,
      lastVisitPhotos: {
        front_beds: { url: 'https://photos.example.test/front.jpg?sig=1', takenAt: '2026-09-04T14:00:00.000Z' },
        whole_palm: { url: 'https://photos.example.test/palm.jpg?sig=2', takenAt: null },
        // Unknown keys and non-http URLs are ignored.
        not_a_slot: { url: 'https://photos.example.test/x.jpg', takenAt: null },
        leaf_close_up: { url: 'javascript:alert(1)', takenAt: null },
      },
    };
    await openSheet(makeRequest({ context }));
    const front = screen.getByAltText('Front beds, last visit');
    expect(front.getAttribute('src')).toBe('https://photos.example.test/front.jpg?sig=1');
    expect(screen.getByText('Last time · Sep 4')).toBeTruthy();
    expect(screen.getByAltText('Palm or feature plant, last visit').getAttribute('src')).toBe('https://photos.example.test/palm.jpg?sig=2');
    expect(screen.getAllByText('Last time')).toHaveLength(1);
    expect(screen.queryByAltText('Problem spot, last visit')).toBeNull();
    // Today's own photo is separate: it still gets its normal alt text.
    await addPhoto('Front beds', 'front.jpg');
    expect(screen.getByAltText('Front beds, last visit')).toBeTruthy();
  });

  test('no last-visit photos (first Fast Complete visit, or the read failed) shows no thumbnails', async () => {
    await openSheet(makeRequest({ context: { ...CONTEXT, lastVisitPhotos: {} } }));
    expect(screen.queryByText(/Last time/)).toBeNull();
    expect(screen.queryByAltText(/last visit/)).toBeNull();
    cleanup();
    await openSheet(makeRequest({ context: CONTEXT }));
    expect(screen.queryByAltText(/last visit/)).toBeNull();
  });

  test('a last-visit photo that fails to load is hidden, not a broken image', async () => {
    const context = { ...CONTEXT, lastVisitPhotos: { front_beds: { url: 'https://photos.example.test/expired.jpg', takenAt: null } } };
    await openSheet(makeRequest({ context }));
    fireEvent.error(screen.getByAltText('Front beds, last visit'));
    expect(screen.queryByAltText('Front beds, last visit')).toBeNull();
  });

  test('Analyze is the only thing that reads the photos, in slot order; a rejected finding goes in the body as hidden', async () => {
    const request = makeRequest();
    const { rerender } = render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} />);
    await screen.findByRole('button', { name: /^Merit 2F/ });
    const reads = () => request.calls.filter((c) => c.path.endsWith('/assess-preview'));
    await addPhoto('Palm or feature plant', 'palm.jpg');
    await addPhoto('Front beds', 'front.jpg');
    expect(reads()).toHaveLength(0);
    await analyze();
    expect(await screen.findByText('Pest-pressure signals')).toBeTruthy();
    // A parent re-render keeps the read and pays for no other.
    rerender(<FastCompleteTreeShrubSheet service={{ ...SERVICE }} request={request} onClose={() => {}} />);
    // Nor does a problem-spot photo that could not be loaded.
    prepareCompletionPhoto.mockRejectedValueOnce(new Error('Could not open that photo.'));
    fireEvent.change(screen.getByLabelText('Problem spot photo file'), { target: { files: [new File(['x'], 'bad.jpg', { type: 'image/jpeg' })] } });
    expect(await screen.findByText('Could not open that photo.')).toBeTruthy();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(screen.getByText('Pest-pressure signals')).toBeTruthy();
    expect(reads()).toHaveLength(1);
    expect(JSON.parse(reads()[0].options.body)).toEqual({ photos: [{ data: 'data:image/jpeg;base64,front.jpg' }, { data: 'data:image/jpeg;base64,palm.jpg' }] });

    fireEvent.click(screen.getByRole('button', { name: 'Reject Pest-pressure signals' }));
    expect(screen.getByRole('button', { name: 'Reject Pest-pressure signals' }).getAttribute('aria-pressed')).toBe('true');
    const body = await completeBody(request);
    expect(body.treeShrubReview).toEqual({
      signs: PREVIEW.signs,
      observations: 'Some thin foliage.',
      scoredCount: 2,
      signature: 'sig-1',
      decisions: [
        { key: 'pest_activity', action: 'hidden', detail: 'Possible pest-pressure signals on foliage.' },
        { key: 'leaf_color_vigor', action: 'monitor', detail: 'Some off-color foliage.' },
      ],
    });
  });

  test('GATE_TS_LIGHTING: the signed light read from the preview is echoed back in the review', async () => {
    const photoLights = [{ lighting: 'overcast', hard_shadows: false }, { lighting: 'open_shade', hard_shadows: false }];
    const request = makeRequest({ preview: { ...PREVIEW, photoLights, lightSignature: 'light-sig-1' } });
    await openSheet(request);
    await addBothPhotos();
    await analyze();
    expect(await screen.findByText('Pest-pressure signals')).toBeTruthy();
    const body = await completeBody(request);
    expect(body.treeShrubReview).toMatchObject({ signature: 'sig-1', photoLights, lightSignature: 'light-sig-1' });

  });

  test("last time's bare oz on a liquid reads as fluid ounces, never grams", async () => {
    const context = {
      ...CONTEXT,
      lastVisit: { ...CONTEXT.lastVisit, products: [{ productId: 'iron', productName: 'Chelated Iron Plus', totalAmount: 0.5, amountUnit: 'oz' }] },
    };
    await openSheet(makeRequest({ context }));
    fireEvent.click(tile('Chelated Iron Plus'));
    const editor = editorFor('Chelated Iron Plus');
    const units = within(editor).getByRole('group', { name: 'Unit' });
    expect(within(units).queryByRole('button', { name: 'g' })).toBeNull();
    // The liquid units stay on offer.
    expect(within(units).getByRole('button', { name: 'fl oz' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(editor).getByLabelText('How much?').value).toBe('0.5');
  });

  test('a read that did not cover every photo is not reviewable and sends no review', async () => {
    const request = makeRequest({ preview: { ...PREVIEW, scoredCount: 1 } });
    await openSheet(request);
    await addBothPhotos();
    await analyze();
    expect(await screen.findByText(/did not work on these photos/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reject Pest-pressure signals' })).toBeNull();
    const body = await completeBody(request);
    expect(body).not.toHaveProperty('treeShrubReview');
  });

  test('a photo change drops the old read and can be read again', async () => {
    const previews = [PREVIEW, { ...PREVIEW, scoredCount: 3, signature: 'sig-2', findings: [] }];
    const request = makeRequest();
    const base = request.getMockImplementation();
    request.mockImplementation(async (path, options) => {
      const answer = await base(path, options);
      return path.endsWith('/assess-preview') ? previews.shift() : answer;
    });
    await openSheet(request);
    await addBothPhotos();
    await analyze();
    await screen.findByText('Pest-pressure signals');
    await addPhoto('Problem spot', 'spot.jpg');
    expect(screen.queryByText('Pest-pressure signals')).toBeNull();
    // Nothing is paid for until the tech asks again.
    expect(previews).toHaveLength(1);
    await analyze();
    await waitFor(() => expect(previews).toHaveLength(0));
    await screen.findByText('AI flagged 2 items to review.');
    const body = await completeBody(request);
    expect(body.completionPhotos).toHaveLength(3);
    expect(body.treeShrubReview).toMatchObject({ signature: 'sig-2', decisions: [] });
  });

  test('a read that comes back after the photos changed is discarded, and never holds Complete', async () => {
    const releases = [];
    const request = makeRequest();
    const base = request.getMockImplementation();
    request.mockImplementation(async (path, options) => {
      if (path.endsWith('/assess-preview')) await new Promise((resolve) => { releases.push(resolve); });
      return base(path, options);
    });
    await openSheet(request);
    await addBothPhotos();
    await analyze();
    await waitFor(() => expect(releases).toHaveLength(1));
    await addPhoto('Problem spot', 'spot.jpg');
    releases[0]();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(screen.queryByText('Pest-pressure signals')).toBeNull();
    expect(completeButton().disabled).toBe(false);
    expect(await completeBody(request)).not.toHaveProperty('treeShrubReview');
  });

  test('a failed read offers another try, never blocks Complete and sends no review', async () => {
    const request = makeRequest({ previewError: Object.assign(new Error('Tree & shrub assessment preview failed'), { status: 500 }) });
    await openSheet(request);
    await addBothPhotos();
    await analyze();
    expect(await screen.findByText(/The photo read is unavailable right now/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Analyze photos' })).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body).not.toHaveProperty('treeShrubReview');
  });
});

describe('findings and the body', () => {
  test('the body carries the full-form comms flags and never treatments_completed', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Merit 2F'));
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Treated the ixora hedge.' } });
    const body = await completeBody(request);
    expect(request.calls.find((c) => c.path.endsWith('/complete')).path).toBe('/admin/dispatch/svc-ts/complete');
    expect(body).toMatchObject({
      visitOutcome: 'completed',
      sendCompletionSms: true,
      requestReview: true,
      includePayLink: true,
      reviewTiming: 'auto',
      technicianNotes: 'Treated the ixora hedge.',
      techTips: null,
    });
    expect(typeof body.idempotencyKey).toBe('string');
    expect(body.expectedVisit).toEqual({
      customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-ts',
      serviceType: 'Tree & Shrub Program', scheduledDate: '2026-10-04', address: { line1: '123 Main St' },
    });
    expect(body.products).toEqual([
      { productId: 'merit', applicationMethod: 'foliar_spray', totalAmount: 2, amountUnit: 'fl_oz', applicationArea: '', targets: [] },
      { productId: 'iron', applicationMethod: 'foliar_spray', totalAmount: 1, amountUnit: 'fl_oz', applicationArea: '', targets: [] },
    ]);
    expect(body.structuredFindings).toEqual({
      type: 'tree_shrub',
      values: { irac_frac_logged: 'Yes' },
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain('treatments_completed');
    for (const key of ['observed_conditions', 'palms_serviced', 'palm_condition', 'injection_recommended']) expect(text).not.toContain(key);
    expect(await screen.findByText('Service complete')).toBeTruthy();
  });
});

describe('joint mosquito account notice', () => {
  const NOTICE = 'This account also has mosquito service. Check for scale, sooty mold and mites; photo any find.';

  test('the server flag shows one notice near the top', async () => {
    await openSheet(makeRequest({ context: { ...CONTEXT, jointMosquitoAccount: true } }));
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    // A reminder, not an alert: the neutral style, never the red warning one (Codex r1 #6200).
    expect(screen.getByText(NOTICE).className).toBe('tech-visit-muted');
  });

  test.each([false, undefined, 'true'])('flag %s shows nothing', async (flag) => {
    await openSheet(makeRequest({ context: { ...CONTEXT, jointMosquitoAccount: flag } }));
    expect(screen.queryByText(/also has mosquito service/)).toBeNull();
  });
});

describe('blocked states', () => {
  test('the gate being off (404) sends the tech to the full form', async () => {
    const request = makeRequest({ context: Object.assign(new Error('Not found'), { status: 404 }) });
    render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} onFullForm={() => {}} />);
    expect(await screen.findByText('This visit needs the full form.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Full form' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send and finish' })).toBeNull();
  });

  test('a visit that is not eligible needs the full form', async () => {
    const request = makeRequest({ context: { ...CONTEXT, eligible: false, reason: 'companion_sections' } });
    render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} />);
    expect(await screen.findByText('This visit needs the full form.')).toBeTruthy();
  });

  test('a visit that changed since the schedule loaded cannot be completed here', async () => {
    const request = makeRequest();
    const onClose = vi.fn();
    render(<FastCompleteTreeShrubSheet service={{ ...SERVICE, routedScheduledDate: '2026-10-01' }} request={request} onClose={onClose} />);
    expect(await screen.findByText(/This visit changed since your schedule loaded/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledWith({ refresh: true });
  });

  test('a visit already completed is not completed again', async () => {
    const request = makeRequest({ context: { ...CONTEXT, service: { ...VISIT, status: 'completed' } } });
    render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} />);
    expect(await screen.findByText(/This visit is already completed/)).toBeTruthy();
  });

  test('a failed load shows its error', async () => {
    const request = makeRequest({ context: Object.assign(new Error('Server exploded'), { status: 500 }) });
    render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} />);
    expect(await screen.findByText('Server exploded')).toBeTruthy();
  });
});

// The lawn sheet's 2026-10-05 screen rulings (#5951), applied here.
describe('the lawn screen rulings', () => {
  test('Customer is preset to the shared default (home, spoke with them: owner 2026-10-04, #5889) and rides /complete as customerInteraction', async () => {
    const request = makeRequest();
    await readyVisit(request);
    expect(screen.getByRole('group', { name: 'Customer home?' }).textContent).toBe('Customer home?Home, spoke with them');
    pickCustomer('Not home — full access');
    const body = await completeBody(request);
    expect(body.customerInteraction).toBe('not_home_full_access');
  });

  test('a visit with no tap on Customer sends the shared preset', async () => {
    const request = makeRequest();
    await readyVisit(request);
    const body = await completeBody(request);
    expect(body.customerInteraction).toBe(DEFAULT_CUSTOMER_HOME);
  });

  test('the mic sits inside the note box and the hint text is gone', async () => {
    await openSheet();
    const row = screen.getByLabelText('Tell me about the visit').closest('.tech-visit-note-row');
    expect(row.classList.contains('tech-visit-note-row--inside')).toBe(true);
    for (const hint of ['Optional', 'Tap what you applied', 'No suggested products this month. Add what you applied.']) {
      expect(screen.queryByText(hint)).toBeNull();
    }
  });
});

// GATE_FAST_COMPLETE_INVOICED_VISITS (owner 2026-10-09): Dispatch opens this
// sheet for a visit already invoiced from the payment flow, and the completion
// posts the invoice field the full form posts for it.
describe('a visit already invoiced from the payment flow', () => {
  const complete = async (service) => {
    const request = makeRequest();
    render(<FastCompleteTreeShrubSheet service={service} request={request} onClose={() => {}} />);
    await screen.findByRole('button', { name: /^Merit 2F/ });
    await addBothPhotos();
    fireEvent.click(tile('Merit 2F'));
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Treated the ixora hedge.' } });
    const body = await completeBody(request);
    expect(request.calls.filter((c) => c.path.endsWith('/complete'))).toHaveLength(1);
    return body;
  };

  test('posts invoiceAlreadySent: true with the rest of the body unchanged', async () => {
    const plain = await complete(SERVICE);
    cleanup();
    const body = await complete({ ...SERVICE, completionInvoiceAlreadySent: true });
    expect(body.invoiceAlreadySent).toBe(true);
    const { invoiceAlreadySent: _sent, idempotencyKey: _k1, ...rest } = body;
    const { idempotencyKey: _k2, ...plainRest } = plain;
    expect(rest).toEqual(plainRest);
    expect(plain).not.toHaveProperty('invoiceAlreadySent');
  }, 20000);

  test('a visit with only a door-charge marker posts no invoice field, as the full form does', async () => {
    const body = await complete({ ...SERVICE, checkoutInvoiceId: 'inv-fixture', checkoutInvoiceToken: 'tok-fixture' });
    expect(body).not.toHaveProperty('invoiceAlreadySent');
  }, 20000);
});

// Details over the sheet (owner 2026-10-09, option 2): the parent keeps the sheet
// mounted with `suspended` while the appointment details sheet is open. The sheet
// is hidden and inert meanwhile, and what the tech entered is still there after.
describe('suspended behind the appointment details sheet', () => {
  test('hidden while suspended; the note and a tapped product survive the round trip', async () => {
    const request = makeRequest();
    const { rerender } = render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} onViewDetails={() => {}} />);
    await screen.findByRole('button', { name: /^Merit 2F/ });
    const NOTE = 'Treated the front hedge for scale.';
    fireEvent.change(screen.getByPlaceholderText('What did you do?'), { target: { value: NOTE } });
    fireEvent.click(tile('Merit 2F'));
    const usedBefore = isOnVisit('Merit 2F');

    rerender(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} onViewDetails={() => {}} suspended />);
    const overlay = document.querySelector('.tech-visit-overlay');
    expect(overlay.style.display).toBe('none');
    expect(overlay.getAttribute('aria-hidden')).toBe('true');
    expect(overlay.hasAttribute('inert')).toBe(true);

    rerender(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} onViewDetails={() => {}} />);
    expect(document.querySelector('.tech-visit-overlay').style.display).toBe('');
    expect(screen.getByPlaceholderText('What did you do?').value).toBe(NOTE);
    expect(isOnVisit('Merit 2F')).toBe(usedBefore);
  });
});


describe('13-0-13 treated square feet (the county cap needs an area)', () => {
  const withOrn = (bedSqft) => ({ ...CONTEXT, ...(bedSqft === undefined ? {} : { bedSqft }), monthProducts: [...CONTEXT.monthProducts, { productId: 'orn', method: 'granular_broadcast' }] });
  const areaField = () => within(editorFor('LESCO 13-0-13 60% PolyPlus Landscape')).getByLabelText('Treated square feet');
  const ready = async (context) => {
    const request = makeRequest({ context });
    await readyVisit(request);
    fireEvent.click(tile('LESCO 13-0-13'));
    return request;
  };

  test('the property\'s bed square feet prefill the row, and the tech can edit it', async () => {
    await ready(withOrn(1200));
    expect(areaField().value).toBe('1200');
    fireEvent.change(areaField(), { target: { value: '1500' } });
    expect(areaField().value).toBe('1500');
  });

  test('a size no one reviewed says it is an estimate until the tech types one', async () => {
    await ready({ ...withOrn(1200), bedSqftEstimated: true });
    const estimate = within(editorFor('LESCO 13-0-13 60% PolyPlus Landscape')).getByLabelText('Treated square feet (estimate)');
    expect(estimate.value).toBe('1200');
    fireEvent.change(estimate, { target: { value: '1500' } });
    expect(areaField().value).toBe('1500');
  });

  test('numeric areaValue and areaUnit sqft ride the 13-0-13 row, and only that row', async () => {
    const request = await ready(withOrn(1200));
    enterAmount('LESCO 13-0-13 60% PolyPlus Landscape', 9);
    fireEvent.click(tile('Chelated Iron Plus'));
    enterAmount('Chelated Iron Plus', 1);
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'orn')).toMatchObject({ totalAmount: 9, amountUnit: 'lb', areaValue: 1200, areaUnit: 'sqft' });
    expect(typeof body.products.find((p) => p.productId === 'orn').areaValue).toBe('number');
    expect(body.products.find((p) => p.productId === 'iron')).not.toHaveProperty('areaValue');
  });

  test('an edited area is what is sent', async () => {
    const request = await ready(withOrn(1200));
    enterAmount('LESCO 13-0-13 60% PolyPlus Landscape', 9);
    fireEvent.change(areaField(), { target: { value: '800' } });
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'orn')).toMatchObject({ areaValue: 800, areaUnit: 'sqft' });
  });

  test('the pounds work out the square feet and they the pounds; past the beds it warns, and worked-out feet are marked', async () => {
    const orn = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const request = await ready(withOrn(1200));
    const pounds = () => within(editorFor(orn)).getByLabelText('How much?').value;
    enterAmount(orn, 6);
    expect([areaField().value, areaField().placeholder]).toEqual(['', 'about 800']);
    fireEvent.change(areaField(), { target: { value: '1000' } });
    expect(pounds()).toBe('7.5');
    // Another unit for pounds the square feet worked out: the square feet stand.
    fireEvent.click(within(editorFor(orn)).getByRole('button', { name: 'oz' }));
    expect([pounds(), areaField().value]).toEqual(['120', '1000']);
    fireEvent.click(within(editorFor(orn)).getByRole('button', { name: 'lb' }));
    expect([pounds(), areaField().value]).toEqual(['7.5', '1000']);
    enterAmount(orn, 10);
    expect(within(editorFor(orn)).getByText('The beds are 1,200 sq ft.')).toBeTruthy();
    expect(within(editorFor(orn)).getByText(/over the county limit/)).toBeTruthy();
    enterAmount(orn, 6);
    expect(within(editorFor(orn)).queryByText(/over the county limit/)).toBeNull();
    const [sent] = (await completeBody(request)).products.filter((p) => p.productId === 'orn');
    expect(sent).toMatchObject({ totalAmount: 6, areaValue: 800, sprayEntry: { entered: 'amount', typed: ['amount'], estimatedSqft: 800 } });
  });

  test('no recorded bed area: the pounds alone work one out, marked for the office to check; square feet of 0 hold Complete', async () => {
    const request = await ready(withOrn(null));
    enterAmount('LESCO 13-0-13 60% PolyPlus Landscape', 9);
    expect(areaField().placeholder).toBe('about 1,200');
    expect(completeButton().disabled).toBe(false);
    fireEvent.change(areaField(), { target: { value: '0' } });
    expect(completeButton().disabled).toBe(true);
    fireEvent.change(areaField(), { target: { value: '1000' } });
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'orn')).toMatchObject({ areaValue: 1000, areaUnit: 'sqft' });
  });

  test('with product warnings off an amount over the county limit says nothing', async () => {
    const orn = 'LESCO 13-0-13 60% PolyPlus Landscape';
    render(<ProductWarningsProvider value={false}><FastCompleteTreeShrubSheet service={SERVICE} request={makeRequest({ context: withOrn(1200) })} onClose={() => {}} /></ProductWarningsProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /^LESCO 13-0-13/ }));
    enterAmount(orn, 12);
    expect(within(editorFor(orn)).getByText(/^County limit: 0.75 lb/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/over the county limit/);
  });

  test('an amount over the county limit shows a quiet line near the row and never blocks Complete', async () => {
    const request = await ready(withOrn(1200));
    const orn = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const line = () => within(editorFor(orn)).queryByText(/over the county limit/);
    enterAmount(orn, 9);
    expect(line()).toBeNull();
    enterAmount(orn, 12);
    expect(line().textContent).toBe(`${orn} rate 10 lb/1k is over the county limit of 7.5 lb/1k (0.75 lb per 100 sq ft). It will be recorded and the office will review it.`);
    expect(line().textContent).not.toMatch(/label max/);
    // At a rate of its own the pounds and the square feet stand apart: a smaller area raises the rate, a larger one clears it.
    fireEvent.click(within(editorFor(orn)).getByRole('switch', { name: 'Different rate' }));
    fireEvent.change(areaField(), { target: { value: '2000' } });
    expect(line()).toBeNull();
    fireEvent.change(areaField(), { target: { value: '1000' } });
    expect(line().textContent).toContain('rate 12 lb/1k');
    fireEvent.change(areaField(), { target: { value: '1200' } });
    enterAmount(orn, 12);
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'orn')).toMatchObject({ totalAmount: 12, amountUnit: 'lb', areaValue: 1200 });
  });

  test('a held 13-0-13 added by hand shows the hold reason on its row and still records; a product that is not held shows none', async () => {
    const orn = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const holds = [{ name: orn, reason: 'The last 13-0-13 application was less than five months ago.' }];
    const request = makeRequest({ context: { ...CONTEXT, bedSqft: 900, monthProductHolds: holds } });
    await openSheet(request);
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: '13-0-13' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /LESCO 13-0-13/ }));
    const line = within(editorFor(orn)).getByText(/^Held:/);
    expect(line.textContent).toBe('Held: The last 13-0-13 application was less than five months ago. It will be recorded and the office will review it.');
    // The hold is a line, never a reason Complete is held.
    expect(screen.queryByText(/Held:.*Complete|cannot be completed/i)).toBeNull();
    // No hold, no line.
    cleanup();
    await openSheet(makeRequest({ context: { ...CONTEXT, bedSqft: 900 } }));
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: '13-0-13' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /LESCO 13-0-13/ }));
    expect(within(editorFor(orn)).queryByText(/^Held:/)).toBeNull();
  });

  test('a palm feed added early tells the technician they can still use it, and the visit completes with it', async () => {
    const palm = 'LESCO 8-0-12 Palm & Tropical';
    const context = { ...CONTEXT, monthProductHolds: [{ name: palm, reason: 'The last palm feeding was less than three months ago.' }] };
    const request = makeRequest({ context });
    await readyVisit(request);
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: '8-0-12' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /LESCO 8-0-12/ }));
    expect(within(editorFor(palm)).getByText('The last palm feeding was less than three months ago. You can still use it.')).toBeTruthy();
    expect(within(editorFor(palm)).queryByText(/^Held:|office/)).toBeNull();
    enterAmount(palm, 3);
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.products.find((p) => p.totalAmount === 3)).toMatchObject({ amountUnit: 'lb' });
  });

  test('a held 13-0-13 still completes: the hold line never blocks the send', async () => {
    const orn = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const request = await ready({ ...withOrn(1200), monthProductHolds: [{ name: orn, reason: 'Two 13-0-13 applications are already recorded in the past year.' }] });
    enterAmount(orn, 9);
    expect(within(editorFor(orn)).getByText(/^Held: Two 13-0-13 applications are already recorded in the past year\. It will be recorded/)).toBeTruthy();
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'orn')).toMatchObject({ totalAmount: 9, areaValue: 1200 });
  });

  test('the 13-0-13 amount starts blank even when last time recorded one', async () => {
    const context = { ...withOrn(1200), lastVisit: { ...CONTEXT.lastVisit, products: [{ productId: 'orn', productName: 'LESCO 13-0-13 60% PolyPlus Landscape', totalAmount: 9, amountUnit: 'lb' }] } };
    await ready(context);
    const field = within(editorFor('LESCO 13-0-13 60% PolyPlus Landscape')).getByLabelText('How much?');
    expect(field.value).toBe('');
    expect(within(editorFor('LESCO 13-0-13 60% PolyPlus Landscape')).queryByText(/last time/)).toBeNull();
  });

  test('a 13-0-13 the tech adds by hand gets the same area field, prefilled', async () => {
    const request = makeRequest({ context: { ...CONTEXT, bedSqft: 900 } });
    await openSheet(request);
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: '13-0-13' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /LESCO 13-0-13/ }));
    expect(areaField().value).toBe('900');
  });
});

describe('one-tap product helpers', () => {
  test('GATE_FAST_COMPLETE_PHASE1 off (default): hides Apply this month\'s mix', async () => {
    const request = makeRequest();
    await readyVisit(request);
    expect(screen.queryByRole('button', { name: /Apply this month’s mix:/ })).toBeNull();
  });

  test('Phase 1A (fastCompletePhase1: true): explicit Apply this month\'s mix button prints eligible names and activates them in 1 tap', async () => {
    const request = makeRequest({ context: { ...CONTEXT, fastCompletePhase1: true } });
    await readyVisit(request);
    const applyBtn = screen.getByRole('button', { name: /Apply this month’s mix:/ });
    // The iron is already on: only what is still off is named.
    expect(applyBtn.textContent).not.toContain('Chelated Iron Plus');
    expect(applyBtn.textContent).toContain('Heritage G');
    fireEvent.click(applyBtn);
    expect(screen.queryByRole('button', { name: /Apply this month’s mix:/ })).toBeNull();
    expect(isOnVisit('Heritage G')).toBe(true);
  });

  test('Snapshot and palm feed open on this home\'s amount and follow it until one is typed; the 13-0-13 cap fills only on tap', async () => {
    await readyVisit(makeRequest({
      context: {
        ...CONTEXT,
        bedSqft: 2000,
        bedSqftEstimated: true,
        monthProducts: [
          ...CONTEXT.monthProducts,
          { productId: 'snapshot', method: 'granular_broadcast', lastAmount: { totalAmount: 3, amountUnit: 'lb', serviceDate: '2026-09-01' } },
          { productId: 'orn', method: 'granular_broadcast' },
          { productId: 'palm812', method: 'granular_broadcast' },
        ],
      },
    }));

    expect(isOnVisit('Snapshot 2.5 TG')).toBe(true);
    fireEvent.click(tile('Snapshot 2.5 TG'));
    if (!isOnVisit('Snapshot 2.5 TG')) fireEvent.click(tile('Snapshot 2.5 TG'));
    const snapGroup = screen.getByRole('group', { name: 'Snapshot 2.5 TG' });
    expect(within(snapGroup).getByLabelText('How much?').value).toBe('6.8');
    expect(within(snapGroup).getByText('1 cup/100 sq ft · 2,000 sq ft bed (estimate)')).toBeTruthy();
    fireEvent.change(within(snapGroup).getByLabelText('How much?'), { target: { value: '5' } });
    fireEvent.click(within(snapGroup).getByRole('button', { name: 'Use 6.8 lb · 1 cup/100 sq ft · 2,000 sq ft bed (estimate)' }));
    expect(within(snapGroup).getByLabelText('How much?').value).toBe('6.8');

    fireEvent.click(tile('LESCO 13-0-13 60% PolyPlus Landscape'));
    const ornGroup = screen.getByRole('group', { name: 'LESCO 13-0-13 60% PolyPlus Landscape' });
    expect(within(ornGroup).getByLabelText('How much?').value).toBe('');
    expect(within(ornGroup).getByRole('button', { name: 'Use 15 lb · 0.75 lb/100 sq ft max · 2,000 sq ft' })).toBeTruthy();
    fireEvent.change(within(ornGroup).getByLabelText('Treated square feet (estimate)'), { target: { value: '800' } });
    fireEvent.click(within(ornGroup).getByRole('button', { name: 'Use 6 lb · 0.75 lb/100 sq ft max · 800 sq ft' }));
    expect(within(ornGroup).getByLabelText('How much?').value).toBe('6');

    fireEvent.click(tile('LESCO 8-0-12 Palm & Tropical'));
    const palmGroup = screen.getByRole('group', { name: 'LESCO 8-0-12 Palm & Tropical' });
    fireEvent.change(within(palmGroup).getByLabelText('Palm dose total count'), { target: { value: '5' } });
    fireEvent.change(within(palmGroup).getByLabelText('Palm dose large count'), { target: { value: '2' } });
    expect(within(palmGroup).getByLabelText('How much?').value).toBe('7');
    fireEvent.change(within(palmGroup).getByLabelText('How much?'), { target: { value: '6' } });
    fireEvent.change(within(palmGroup).getByLabelText('Palm dose total count'), { target: { value: '8' } });
    expect(within(palmGroup).getByLabelText('How much?').value).toBe('6');

    // Non-granular liquid palm products (Palm-Jet) never get granular lb chips or PalmDoseHelper.
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Palm-Jet' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /Arborjet Palm-Jet Palm Nutrition/ }));
    const palmJetGroup = screen.getByRole('group', { name: 'Arborjet Palm-Jet Palm Nutrition' });
    expect(within(palmJetGroup).queryByLabelText('Palm dose total count')).toBeNull();
    expect(within(palmJetGroup).queryByRole('button', { name: /Use 7 lb/ })).toBeNull();
  });
});

// Owner 2026-12-26: a spray kept by the gallon is entered in the gallons used; any other keeps its amount box.
describe('a spray entered in gallons', () => {
  const TANK = { id: 'tank', name: 'Tank Spray', category: 'insecticide', service_lines: ['tree_shrub'], formulation: 'SC', default_rate_per_1000: 0.5, rate_unit: 'fl oz/gal', default_unit: 'fl oz/gal', tsFlags: {} };
  const open = async (lastAmount = null) => {
    const request = makeRequest({ context: { ...CONTEXT, products: [...CATALOG, TANK], monthProducts: [...CONTEXT.monthProducts, { productId: 'tank', method: 'foliar_spray', lastAmount }] } });
    await readyVisit(request);
    fireEvent.click(tile('Tank Spray'));
    return request;
  };
  const pick = (label) => fireEvent.click(within(screen.getByRole('group', { name: 'Gallons of Tank Spray sprayed' })).getByRole('button', { name: label }));

  test('the rate reads per gallon, the gallons work out the amount, and both go on the record', async () => {
    const request = await open();
    const editor = editorFor('Tank Spray');
    expect(within(editor).getByText(/per gallon$/)).toBeTruthy();
    expect(within(editor).getByLabelText('How much?').value).toBe('');
    expect(screen.getByText('Pick how many gallons of Tank Spray you sprayed.')).toBeTruthy();
    pick('4');
    const sent = (await completeBody(request)).products.find((row) => row.productId === 'tank');
    expect(sent).toMatchObject({ productId: 'tank', applicationMethod: 'foliar_spray', sprayedGallons: 4, totalAmount: 2, amountUnit: 'fl_oz' });
  });

  test('an amount entered works out the gallons, never recorded as sprayed', async () => {
    const request = await open();
    const type = (value) => fireEvent.change(within(editorFor('Tank Spray')).getByLabelText('How much?'), { target: { value } });
    const picked = (label) => within(screen.getByRole('group', { name: 'Gallons of Tank Spray sprayed' })).getByRole('button', { name: label }).getAttribute('aria-pressed');
    pick('4');
    type('1');
    expect([picked('2'), picked('4')]).toEqual(['true', 'false']);
    const [first] = (await completeBody(request)).products.filter((row) => row.productId === 'tank');
    expect(first).toMatchObject({ totalAmount: 1, sprayEntry: { entered: 'amount', typed: ['amount'], gallons: 2 } });
    expect(first).not.toHaveProperty('sprayedGallons');
  });

  test('Different mix sends the amount and the gallons as entered', async () => {
    const request = await open();
    fireEvent.click(screen.getByRole('switch', { name: 'Different mix: Tank Spray' }));
    pick('4');
    fireEvent.change(within(editorFor('Tank Spray')).getByLabelText('How much?'), { target: { value: '3' } });
    const sent = (await completeBody(request)).products.find((row) => row.productId === 'tank');
    expect(sent).toMatchObject({ totalAmount: 3, sprayedGallons: 4, sprayEntry: { entered: 'mix', typed: ['amount', 'gallons'] } });
    expect(sent.rate).toBeFalsy();
  });

  test('Different mix does not call a worked-out amount typed', async () => {
    const request = await open();
    pick('4');
    // On, off and on again.
    for (let taps = 0; taps < 3; taps += 1) fireEvent.click(screen.getByRole('switch', { name: 'Different mix: Tank Spray' }));
    const sent = (await completeBody(request)).products.find((row) => row.productId === 'tank');
    expect(sent.sprayEntry).toEqual({ entered: 'mix', typed: ['gallons'] });
  });

  test('gallons picked after a different mix is switched off work the amount out again', async () => {
    const request = await open();
    const mix = () => fireEvent.click(screen.getByRole('switch', { name: 'Different mix: Tank Spray' }));
    pick('4');
    mix();
    pick('Other');
    mix();
    pick('2');
    expect((await completeBody(request)).products.find((row) => row.productId === 'tank')).toMatchObject({ sprayedGallons: 2, totalAmount: 1 });
  });

  test('last time\'s amount stands until gallons are picked', async () => {
    const request = await open({ totalAmount: 3, amountUnit: 'fl_oz', serviceDate: '2026-09-01' });
    pick('2');
    expect((await completeBody(request)).products.find((row) => row.productId === 'tank')).toMatchObject({ sprayedGallons: 2, totalAmount: 1 });
  });

  test('a product with no rate per gallon keeps its amount box and sends no gallons', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Merit 2F'));
    expect(within(editorFor('Merit 2F')).getByLabelText('How much?')).toBeTruthy();
    expect((await completeBody(request)).products[0]).not.toHaveProperty('sprayedGallons');
  });
});
