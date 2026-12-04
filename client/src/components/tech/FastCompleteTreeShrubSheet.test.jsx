// @vitest-environment jsdom
// Tree & Shrub Fast Complete: suggestion tiles that start off, amounts only
// from last time, the server's compliance taps (pollinator, IRAC / FRAC), the
// five photo slots and the Analyze read, and the /complete body contract.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FastCompleteTreeShrubSheet from './FastCompleteTreeShrubSheet';
import { DEFAULT_CUSTOMER_HOME } from './FastCompleteReport';
import serverSlots from '../../../../server/config/tree-shrub-photo-slots.js';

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
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const CATALOG = [
  // An insecticide: bee-sensitive and a resistance-rotation product.
  { id: 'merit', name: 'Merit 2F', category: 'insecticide', active_ingredient: 'imidacloprid', irac_group: '4A', tsFlags: { insectFamily: true, needsIracFrac: true } },
  // A fungicide: rotation product, no bee block.
  { id: 'heritage', name: 'Heritage G', category: 'fungicide', active_ingredient: 'azoxystrobin', formulation: 'granular', frac_group: '11', tsFlags: { needsIracFrac: true } },
  // A micronutrient spray: no flags at all.
  { id: 'iron', name: 'Chelated Iron Plus', category: 'micronutrient', tsFlags: {} },
  // An N/P fertilizer in the summer blackout.
  { id: 'palmfert', name: 'Palm Special 8-2-12', category: 'fertilizer', tsFlags: { npBlackout: true } },
  // The palm injection flow's product: never on this sheet.
  { id: 'inject', name: 'Arbor Inject Palm', category: 'insecticide', tsFlags: { injection: true, insectFamily: true } },
  // Something the tech adds from the picker: a rotation-logged oil with no
  // resistance group, which the app cannot rotation-check.
  { id: 'oil', name: 'SuffOil-X', category: 'insecticide', tsFlags: { insectFamily: true, needsIracFrac: true } },
  // The bed fertilizer: held to the county cap, so its row carries the treated square feet.
  { id: 'orn', name: 'LESCO 13-0-13 60% PolyPlus Landscape', category: 'fertilizer', formulation: 'granular', rate_unit: 'lb', tsFlags: {} },
  { id: 'snapshot', name: 'Snapshot 2.5 TG', category: 'herbicide', formulation: 'granular', rate_unit: 'lb', tsFlags: {} },
  { id: 'palm812', name: 'LESCO 8-0-12 Palm & Tropical', category: 'fertilizer', formulation: 'granular', rate_unit: 'lb', tsFlags: {} },
  { id: 'palmjet', name: 'Arborjet Palm-Jet Palm Nutrition', category: 'micronutrient', formulation: 'liquid', rate_unit: 'fl_oz/gal', tsFlags: {} },
  { id: 'drench', name: 'Imidacloprid Drench', category: 'insecticide', inventory_unit: 'fl_oz', inventory_on_hand: '0.0000', tsFlags: {} },
  { id: 'nutriroot', name: 'Arborjet NUTRIROOT 1 gal', category: 'fertilizer', formulation: 'liquid', rate_unit: 'fl_oz', tsFlags: {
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
  scores: { foliageFullness: 80 },
  observations: 'Some thin foliage.',
  scoredCount: 2,
  photoCount: 2,
  signature: 'sig-1',
  aiSummary: 'AI flagged 2 items to review.',
  findings: [
    { key: 'pest_activity', label: 'Pest-pressure signals', detail: 'Possible pest-pressure signals on foliage.', defaultAction: 'monitor' },
    { key: 'leaf_color_vigor', label: 'Leaf color & vigor', detail: 'Some off-color foliage.', defaultAction: 'monitor' },
  ],
  suggestedCondition: 'Fair',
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
  await addPhoto('Back or side landscape', 'back.jpg');
};
const editorFor = (name) => screen.getByRole('group', { name });
const enterAmount = (name, amount) => fireEvent.change(within(editorFor(name)).getByLabelText('How much?'), { target: { value: String(amount) } });
const completeButton = () => screen.getByRole('button', { name: 'Complete tree & shrub' });
const completeBody = async (request) => {
  fireEvent.click(completeButton());
  await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true));
  return JSON.parse(request.calls.find((c) => c.path.endsWith('/complete')).options.body);
};

// A visit ready to complete with Iron only (no flags): photos, condition set.
async function readyVisit(request) {
  await openSheet(request);
  await addBothPhotos();
  fireEvent.click(screen.getByRole('button', { name: 'Good' }));
}

describe('products', () => {
  test('this month\'s products are suggestions that start off, and nothing is assumed applied', async () => {
    const request = await openSheet();
    for (const name of ['Merit 2F', 'Heritage G', 'Chelated Iron Plus']) {
      expect(tile(name).getAttribute('aria-pressed')).toBe('false');
    }
    expect(screen.queryByRole('group', { name: 'Merit 2F' })).toBeNull();
    // Nothing on the sheet means an inspection-only visit: no products sent.
    await addBothPhotos();
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    const body = await completeBody(request);
    expect(body.products).toEqual([]);
  });

  test('an amount fills only from last time, labeled; everything else is blank and required', async () => {
    await openSheet();
    fireEvent.click(tile('Merit 2F'));
    const merit = editorFor('Merit 2F');
    expect(within(merit).getByLabelText('How much?').value).toBe('2');
    expect(within(within(merit).getByRole('group', { name: 'Unit' })).getByRole('button', { name: 'fl oz' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(merit).getByText('last time')).toBeTruthy();
    // The month row's own method, not a chip.
    expect(within(merit).getByText('How: Foliar spray')).toBeTruthy();

    // The last visit's recorded products cover a product with no month amount of its own.
    fireEvent.click(tile('Chelated Iron Plus'));
    expect(within(editorFor('Chelated Iron Plus')).getByLabelText('How much?').value).toBe('1');
    expect(within(editorFor('Chelated Iron Plus')).getByText('last time')).toBeTruthy();

    // No last amount: blank, and typing one clears the label.
    fireEvent.click(tile('Heritage G'));
    const heritage = editorFor('Heritage G');
    expect(within(heritage).getByLabelText('How much?').value).toBe('');
    expect(within(heritage).queryByText('last time')).toBeNull();
    fireEvent.change(within(editorFor('Merit 2F')).getByLabelText('How much?'), { target: { value: '3' } });
    expect(within(editorFor('Merit 2F')).queryByText('last time')).toBeNull();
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

  test('manual NutriRoot warns when basis or soil-test reference is missing without blocking Complete', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'nutriroot' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /NUTRIROOT/ }));
    expect(tile('Arborjet NUTRIROOT').getAttribute('aria-pressed')).toBe('false');
    expect(tile('Arborjet NUTRIROOT').textContent).toMatch(/Held:.*soil test documenting phosphorus-deficient soil/);
    fireEvent.click(tile('Arborjet NUTRIROOT'));
    enterAmount('Arborjet NUTRIROOT 1 gal', 3);
    expect(screen.getByText('Record the NutriRoot application basis (warning only — recorded on visit).')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'P-deficient soil documented by soil test' }));
    expect(screen.getByText('Enter the P-deficient soil-test report date or file reference (warning only — recorded on visit).')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('Soil-test report date / file reference'), { target: { value: 'UF report 2026-10-14, customer file' } });
    expect(screen.queryByText(/warning only — recorded on visit/)).toBeNull();
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.structuredFindings.values).toMatchObject({
      nutriroot_application_basis: 'P-deficient soil documented by soil test',
      nutriroot_soil_test_reference: 'UF report 2026-10-14, customer file',
    });
    expect(body.products.find((product) => product.productId === 'nutriroot')).toMatchObject({ totalAmount: 3 });
  });

  test('a restricted-site NutriRoot row offers only the truthful already-applied office-review exception', async () => {
    const products = CATALOG.map((product) => (product.id === 'nutriroot' ? {
      ...product,
      tsFlags: {
        nutriRoot: true,
        nutriRootHoldReason: "NutriRoot 2-2-3 has all-soluble nitrogen and does not meet this zone's 50% slow-release nitrogen rule",
        nutriRootSoilTestEligible: false,
      },
    } : product));
    const request = makeRequest({ context: { ...CONTEXT, products } });
    await readyVisit(request);
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'nutriroot' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /NUTRIROOT/ }));
    fireEvent.click(tile('Arborjet NUTRIROOT'));
    enterAmount('Arborjet NUTRIROOT 1 gal', 3);
    expect(screen.queryByRole('button', { name: 'P-deficient soil documented by soil test' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Already applied — office review' }));
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.structuredFindings.values.nutriroot_application_basis).toBe('Already applied — office review');
    expect(body.structuredFindings.values.nutriroot_soil_test_reference).toBeUndefined();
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
    expect(within(blackout).getByText('N/P blackout warning (Jun 1–Sep 30) — recorded on visit')).toBeTruthy();
    fireEvent.click(blackout);
    expect(blackout.getAttribute('aria-pressed')).toBe('true');
    const editor = editorFor('Palm Special 8-2-12');
    expect(within(editor).getByText('N/P blackout warning (Jun 1–Sep 30) — recorded on visit')).toBeTruthy();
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
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    fireEvent.click(screen.getByRole('button', { name: 'No blooms or no bees' }));
    expect(completeButton().disabled).toBe(false);
  });
});

describe('recoverable states', () => {
  test('a failed catalog read offers Try again instead of the full form', async () => {
    const request = makeRequest({ context: [{ enabled: true, eligible: false, reason: 'catalog_unavailable', service: CONTEXT.service }, CONTEXT] });
    render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} />);
    expect(await screen.findByText('Couldn’t load this visit’s products. Try again.')).toBeTruthy();
    expect(screen.queryByText('This visit needs the full form.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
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
  test('stockAdvisory: a product at 0 stock holds nothing; the line says the office will restock it', async () => {
    const zero = { ...CONTEXT, stockAdvisory: true, products: CONTEXT.products.map((p) => (p.id === 'iron' ? { ...p, inventory_on_hand: 0, inventory_unit: 'fl_oz' } : p)) };
    const restocked = { ...zero, products: zero.products.map((p) => (p.id === 'iron' ? { ...p, inventory_on_hand: 64 } : p)) };
    const request = makeRequest({ context: [zero, restocked] });
    await readyVisit(request);
    fireEvent.click(tile('Chelated Iron Plus'));
    enterAmount('Chelated Iron Plus', 2);
    expect(screen.getByText('Chelated Iron Plus shows 0 in stock. You can still send. The office will restock it.')).toBeTruthy();
    expect(screen.queryByText(/Update inventory, then tap Check stock/)).toBeNull();
    expect(completeButton().disabled).toBe(false);
    // Check stock still re-reads the count, and the line goes once the office has restocked it.
    fireEvent.click(screen.getByRole('button', { name: 'Check stock' }));
    await waitFor(() => expect(screen.queryByText(/shows 0 in stock/)).toBeNull());
    expect(screen.queryByRole('button', { name: 'Check stock' })).toBeNull();
    expect(completeButton().disabled).toBe(false);
  });
});

describe('compliance taps', () => {
  test('pollinator status warns when missing or bees active without blocking Complete, and omits blank status', async () => {
    const request = makeRequest();
    await readyVisit(request);
    // A rotation product that is no insect product: no pollinator tap.
    fireEvent.click(tile('Heritage G'));
    enterAmount('Heritage G', 6);
    expect(screen.queryByRole('button', { name: 'No blooms or no bees' })).toBeNull();
    expect(completeButton().disabled).toBe(false);

    fireEvent.click(tile('Merit 2F'));
    expect(screen.getByText('Select the flowering / bee status (warning only — recorded on visit).')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    // Never offered: the server flags it beside an insect product.
    expect(screen.queryByRole('button', { name: /No insecticide applied/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Blooming — bees active' }));
    expect(screen.getByText('Do not complete bee-sensitive insect/contact applications on blooming plants while bees are active.')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Blooming — no bees active' }));
    expect(screen.queryByText(/bees are active/)).toBeNull();
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.structuredFindings.values.pollinator_status).toBe('Blooming — no bees active');
  });

  test('an unselected pollinator status is omitted from the completion body instead of sending blank', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Merit 2F'));
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.structuredFindings.values).not.toHaveProperty('pollinator_status');
  });

  test('without an insect product no pollinator status is sent', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Chelated Iron Plus'));
    const body = await completeBody(request);
    expect(body.structuredFindings.values).not.toHaveProperty('pollinator_status');
    expect(body.structuredFindings.values).not.toHaveProperty('irac_frac_logged');
  });

  test('spray gallons ride the findings only while a product is on the visit (owner 2026-10-21)', async () => {
    const request = makeRequest();
    await readyVisit(request);
    // No product: the gallons box is not offered at all.
    expect(screen.queryByLabelText('Spray mix used (gallons, office only)')).toBeNull();
    fireEvent.click(tile('Chelated Iron Plus'));
    fireEvent.change(screen.getByLabelText('Spray mix used (gallons, office only)'), { target: { value: '4.5' } });
    // Deselecting the last product hides the box AND drops the stale value
    // from the body — spray volume never records against an empty products
    // array (Codex on #6398).
    fireEvent.click(tile('Chelated Iron Plus'));
    expect(screen.queryByLabelText('Spray mix used (gallons, office only)')).toBeNull();
    const empty = await completeBody(request);
    expect(empty.products).toEqual([]);
    expect(empty.structuredFindings.values).not.toHaveProperty('spray_mix_gallons');
  });

  test('spray gallons are sent as entered when a product is on the visit', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Chelated Iron Plus'));
    fireEvent.change(screen.getByLabelText('Spray mix used (gallons, office only)'), { target: { value: '4.5' } });
    const body = await completeBody(request);
    expect(body.products).toHaveLength(1);
    expect(body.structuredFindings.values.spray_mix_gallons).toBe('4.5');
  });

  test('spray gallons are offered and sent only for a LIQUID application — a granular-only visit has no mix (Codex #6398 r11)', async () => {
    // The month lists the iron as a granular broadcast: no finished mix exists.
    const context = { ...CONTEXT, monthProducts: CONTEXT.monthProducts.map((mp) => (mp.productId === 'iron' ? { ...mp, method: 'granular_broadcast' } : mp)) };
    const request = makeRequest({ context });
    await readyVisit(request);
    fireEvent.click(tile('Chelated Iron Plus'));
    expect(screen.queryByLabelText('Spray mix used (gallons, office only)')).toBeNull();
    const body = await completeBody(request);
    expect(body.products).toHaveLength(1);
    expect(body.products[0].applicationMethod).toBe('granular_broadcast');
    expect(body.structuredFindings.values).not.toHaveProperty('spray_mix_gallons');
  });

  test('IRAC / FRAC is sent as Yes when the app ran the rotation check, with no tap asked', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Heritage G'));
    enterAmount('Heritage G', 6);
    expect(screen.queryByText('IRAC / FRAC rotation checked & logged')).toBeNull();
    expect(screen.getByText('IRAC / FRAC rotation checked by the app.')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.structuredFindings.values.irac_frac_logged).toBe('Yes');
  });

  test('a rotation product with no resistance group (an oil) warns until confirmed without blocking Complete', async () => {
    const context = { ...CONTEXT, monthProducts: [...CONTEXT.monthProducts, { productId: 'oil', method: 'foliar_spray' }] };
    const request = makeRequest({ context });
    await readyVisit(request);
    fireEvent.click(tile('SuffOil-X'));
    enterAmount('SuffOil-X', 8);
    fireEvent.click(screen.getByRole('button', { name: 'No blooms or no bees' }));
    // The app has no group to compare, so it never claims the check.
    expect(screen.queryByText('IRAC / FRAC rotation checked by the app.')).toBeNull();
    expect(screen.getByText('Confirm the IRAC / FRAC rotation was checked and logged (warning only — recorded on visit).')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(screen.queryByText(/IRAC \/ FRAC rotation was checked and logged/)).toBeNull();
    const body = await completeBody(request);
    expect(body.structuredFindings.values.irac_frac_logged).toBe('Yes');
  });

  test('when the rotation check is unavailable, unconfirmed or No warns without blocking and never fabricates Yes', async () => {
    const request = makeRequest({ context: { ...CONTEXT, warnings: [], warningsUnavailable: true } });
    await readyVisit(request);
    fireEvent.click(tile('Heritage G'));
    enterAmount('Heritage G', 6);
    expect(screen.getByText('Confirm the IRAC / FRAC rotation was checked and logged (warning only — recorded on visit).')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(completeButton().disabled).toBe(false);
    const noBody = await completeBody(request);
    expect(noBody.structuredFindings.values.irac_frac_logged).toBe('No');

    cleanup();
    const blankRequest = makeRequest({ context: { ...CONTEXT, warnings: [], warningsUnavailable: true } });
    await readyVisit(blankRequest);
    fireEvent.click(tile('Heritage G'));
    enterAmount('Heritage G', 6);
    const blankBody = await completeBody(blankRequest);
    expect(blankBody.structuredFindings.values).not.toHaveProperty('irac_frac_logged');
  });
});

describe('photos and the photo read', () => {
  test('five slots show their one-line captions and missing floor photos warn without blocking Complete', async () => {
    const request = await openSheet();
    for (const label of ['Front beds', 'Back or side landscape', 'Whole palm', 'Oldest fronds', 'Leaf close-up']) {
      expect(screen.getByLabelText(`${label} photo file`)).toBeTruthy();
    }
    expect(screen.getByText('Whole front bed line, same spot as last time.')).toBeTruthy();
    expect(screen.getByText('The worst palm, top to bottom, from the ground.')).toBeTruthy();
    expect(screen.getByText('0 added')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    expect(screen.getByText('Add a front beds photo (at least 2 photos recommended).')).toBeTruthy();
    expect(screen.getByText('Add a back or side landscape photo (at least 2 photos recommended).')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    await addPhoto('Front beds', 'front.jpg');
    expect(screen.queryByText(/Add a front beds photo/)).toBeNull();
    expect(screen.getByText('Add a back or side landscape photo (at least 2 photos recommended).')).toBeTruthy();
    // A palm photo is optional and does not clear the back landscape warning, while Complete stays enabled.
    await addPhoto('Whole palm', 'palm.jpg');
    expect(screen.getByText('Add a back or side landscape photo (at least 2 photos recommended).')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
    await addPhoto('Back or side landscape', 'back.jpg');
    expect(screen.queryByText(/photos recommended/)).toBeNull();
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.completionPhotos).toHaveLength(3);
  });

  test('Away Watch visit requires 3 distinct photos, credits staged photos, and suppresses the 2-photo recommendation', async () => {
    const request = makeRequest({ context: { ...CONTEXT, awayWatch: { requiredPhotos: 3, stagedPhotoCount: 1 } } });
    await openSheet(request);
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    expect(screen.queryByText(/at least 2 photos recommended/)).toBeNull();
    expect(screen.getByText('Away Watch visit: add at least 3 distinct photos of the outside of the home (1 of 3 added).')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    await addPhoto('Front beds', 'same.jpg');
    // Same image chosen in a second slot still counts as 1 distinct sheet photo.
    await addPhoto('Back or side landscape', 'same.jpg');
    expect(screen.getByText('Away Watch visit: add at least 3 distinct photos of the outside of the home (2 of 3 added).')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    await addPhoto('Back or side landscape', 'back.jpg');
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.completionPhotos).toHaveLength(2);
  });

  test('photos go in the body as completionPhotos in slot order, not through the staged photo manager', async () => {
    const request = makeRequest();
    await openSheet(request);
    await addPhoto('Leaf close-up', 'leaf.jpg');
    await addPhoto('Back or side landscape', 'back.jpg');
    await addPhoto('Front beds', 'front.jpg');
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    const body = await completeBody(request);
    expect(body.completionPhotos).toEqual([
      { data: 'data:image/jpeg;base64,front.jpg', name: 'front.jpg', photoType: 'after', sortOrder: 0, capturedAt: '2026-10-04T14:00:00.000Z', slot: 'front_beds' },
      { data: 'data:image/jpeg;base64,back.jpg', name: 'back.jpg', photoType: 'after', sortOrder: 1, capturedAt: '2026-10-04T14:00:00.000Z', slot: 'back_landscape' },
      { data: 'data:image/jpeg;base64,leaf.jpg', name: 'leaf.jpg', photoType: 'after', sortOrder: 2, capturedAt: '2026-10-04T14:00:00.000Z', slot: 'leaf_close_up' },
    ]);
    expect(request.calls.some((c) => c.path.includes('/tech/services/'))).toBe(false);
  });

  test('each photo carries the slot it was taken for, only the five known keys', async () => {
    const request = makeRequest();
    await openSheet(request);
    await addPhoto('Whole palm', 'palm.jpg');
    await addPhoto('Oldest fronds', 'fronds.jpg');
    await addPhoto('Back or side landscape', 'back.jpg');
    await addPhoto('Front beds', 'front.jpg');
    await addPhoto('Leaf close-up', 'leaf.jpg');
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    const body = await completeBody(request);
    expect(body.completionPhotos.map((photo) => photo.slot)).toEqual(['front_beds', 'back_landscape', 'whole_palm', 'oldest_fronds', 'leaf_close_up']);
  });

  test('the sheet slot list matches the server slot list', () => {
    expect(serverSlots.TREE_SHRUB_PHOTO_SLOT_KEYS).toEqual(['front_beds', 'back_landscape', 'whole_palm', 'oldest_fronds', 'leaf_close_up']);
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
    expect(screen.getByAltText('Whole palm, last visit').getAttribute('src')).toBe('https://photos.example.test/palm.jpg?sig=2');
    expect(screen.getAllByText('Last time')).toHaveLength(1);
    expect(screen.queryByAltText('Leaf close-up, last visit')).toBeNull();
    expect(screen.queryByAltText('Back or side landscape, last visit')).toBeNull();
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

  test('Analyze reads the current photos in slot order and a rejected finding goes in the body as hidden', async () => {
    const request = makeRequest();
    await openSheet(request);
    await addPhoto('Back or side landscape', 'back.jpg');
    await addPhoto('Front beds', 'front.jpg');
    fireEvent.click(screen.getByRole('button', { name: 'Analyze photos' }));
    expect(await screen.findByText('Pest-pressure signals')).toBeTruthy();
    const preview = request.calls.find((c) => c.path.endsWith('/assess-preview'));
    expect(JSON.parse(preview.options.body)).toEqual({ photos: [{ data: 'data:image/jpeg;base64,front.jpg' }, { data: 'data:image/jpeg;base64,back.jpg' }] });

    fireEvent.click(screen.getByRole('button', { name: 'Reject Pest-pressure signals' }));
    expect(screen.getByRole('button', { name: 'Reject Pest-pressure signals' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    const body = await completeBody(request);
    expect(body.treeShrubReview).toEqual({
      scores: PREVIEW.scores,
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
    fireEvent.click(screen.getByRole('button', { name: 'Analyze photos' }));
    expect(await screen.findByText('Pest-pressure signals')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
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
    // 0.5 fl oz reads as 3 tsp, the liquid units stay on offer.
    expect(within(units).getByRole('button', { name: 'tsp' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(editor).getByLabelText('How much?').value).toBe('3');
  });

  test('a read that did not score every photo is not reviewable and sends no review', async () => {
    const request = makeRequest({ preview: { ...PREVIEW, scoredCount: 1 } });
    await openSheet(request);
    await addBothPhotos();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze photos' }));
    expect(await screen.findByText(/could not score these photos/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reject Pest-pressure signals' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    const body = await completeBody(request);
    expect(body).not.toHaveProperty('treeShrubReview');
  });

  test('a photo change after Analyze drops the read, its tiles and the review from the body', async () => {
    const request = makeRequest();
    await openSheet(request);
    await addBothPhotos();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze photos' }));
    await screen.findByText('Pest-pressure signals');
    expect(screen.getByRole('button', { name: 'Fair (photo read)' })).toBeTruthy();

    await addPhoto('Whole palm', 'palm.jpg');
    expect(screen.queryByText('Pest-pressure signals')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Fair (photo read)' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Analyze photos' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    const body = await completeBody(request);
    expect(body).not.toHaveProperty('treeShrubReview');
    expect(body.completionPhotos).toHaveLength(3);
  });

  test('a read that comes back after the photos changed is discarded', async () => {
    let release;
    const request = makeRequest();
    const base = request.getMockImplementation();
    request.mockImplementation(async (path, options) => {
      if (path.endsWith('/assess-preview')) {
        await new Promise((resolve) => { release = resolve; });
      }
      return base(path, options);
    });
    await openSheet(request);
    await addBothPhotos();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze photos' }));
    await waitFor(() => expect(release).toBeTruthy());
    await addPhoto('Leaf close-up', 'leaf.jpg');
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Analyze photos' }).disabled).toBe(false));
    expect(screen.queryByText('Pest-pressure signals')).toBeNull();
  });

  test('a failed Analyze never blocks Complete and sends no review', async () => {
    const request = makeRequest({ previewError: Object.assign(new Error('Tree & shrub assessment preview failed'), { status: 500 }) });
    await openSheet(request);
    await addBothPhotos();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze photos' }));
    expect(await screen.findByText(/The photo read is unavailable right now/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body).not.toHaveProperty('treeShrubReview');
  });
});

describe('findings and the body', () => {
  test('condition is required; the photo read\'s suggestion is marked but never preselected', async () => {
    const request = makeRequest();
    await openSheet(request);
    await addBothPhotos();
    expect(screen.getByText('Select the overall landscape condition.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Analyze photos' }));
    const suggested = await screen.findByRole('button', { name: 'Fair (photo read)' });
    expect(suggested.getAttribute('aria-pressed')).toBe('false');
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Poor' }));
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.structuredFindings.values.landscape_condition).toBe('Poor');
  });

  test('plant groups start from last visit and are required; areas are optional', async () => {
    const request = makeRequest();
    await readyVisit(request);
    expect(screen.getByRole('button', { name: 'Palms' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Front landscape' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Palms' }));
    fireEvent.click(screen.getByRole('button', { name: 'Shrubs' }));
    expect(screen.getByText('Select the plant groups serviced.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Hedges' }));
    fireEvent.click(screen.getByRole('button', { name: 'Front landscape' }));
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.structuredFindings.values.plant_groups).toBe('Hedges');
    expect(body.structuredFindings.values).not.toHaveProperty('areas_treated');
  });

  test('the body carries the full-form comms flags and never treatments_completed', async () => {
    const request = makeRequest();
    await readyVisit(request);
    fireEvent.click(tile('Merit 2F'));
    fireEvent.click(screen.getByRole('button', { name: 'No blooms or no bees' }));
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
      { productId: 'merit', applicationMethod: 'foliar_spray', totalAmount: 2, amountUnit: 'fl_oz', applicationArea: 'Front landscape', targets: [] },
    ]);
    expect(body.structuredFindings).toEqual({
      type: 'tree_shrub',
      values: {
        plant_groups: 'Palms, Shrubs',
        areas_treated: 'Front landscape',
        landscape_condition: 'Good',
        pollinator_status: 'No blooms or no bees',
        irac_frac_logged: 'Yes',
      },
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain('treatments_completed');
    for (const key of ['observed_conditions', 'palms_serviced', 'palm_condition', 'injection_recommended']) expect(text).not.toContain(key);
    expect(await screen.findByText('Tree & shrub complete')).toBeTruthy();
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
    expect(screen.queryByRole('button', { name: 'Complete tree & shrub' })).toBeNull();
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
    expect(screen.getByRole('button', { name: 'Home — spoke with them' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Not home — full access' }));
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
    for (const hint of ['Optional', 'Tap what you applied', 'Areas treated (optional)', 'No suggested products this month. Add what you applied.']) {
      expect(screen.queryByText(hint)).toBeNull();
    }
    expect(screen.getByText('Areas treated')).toBeTruthy();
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
    fireEvent.click(screen.getByRole('button', { name: 'Fair' }));
    fireEvent.click(tile('Merit 2F'));
    fireEvent.click(screen.getByRole('button', { name: 'No blooms or no bees' }));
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
    fireEvent.change(screen.getByPlaceholderText('What you treated, where, and what you saw'), { target: { value: NOTE } });
    fireEvent.click(tile('Merit 2F'));
    const pressedBefore = tile('Merit 2F').getAttribute('aria-pressed');

    rerender(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} onViewDetails={() => {}} suspended />);
    const overlay = document.querySelector('.tech-visit-overlay');
    expect(overlay.style.display).toBe('none');
    expect(overlay.getAttribute('aria-hidden')).toBe('true');
    expect(overlay.hasAttribute('inert')).toBe(true);

    rerender(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} onViewDetails={() => {}} />);
    expect(document.querySelector('.tech-visit-overlay').style.display).toBe('');
    expect(screen.getByPlaceholderText('What you treated, where, and what you saw').value).toBe(NOTE);
    expect(tile('Merit 2F').getAttribute('aria-pressed')).toBe(pressedBefore);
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

  test('no recorded bed area: the field is blank and Complete is held until the tech enters one', async () => {
    const request = await ready(withOrn(null));
    enterAmount('LESCO 13-0-13 60% PolyPlus Landscape', 9);
    expect(areaField().value).toBe('');
    expect(screen.getByText('Enter the treated square feet for LESCO 13-0-13 60% PolyPlus Landscape.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.change(areaField(), { target: { value: '0' } });
    expect(completeButton().disabled).toBe(true);
    fireEvent.change(areaField(), { target: { value: '1000' } });
    expect(completeButton().disabled).toBe(false);
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'orn')).toMatchObject({ areaValue: 1000, areaUnit: 'sqft' });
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
    // A smaller treated area raises the rate; a larger one clears it.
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

  test('another held product (the palm feed) shows the reason alone, with no office promise', async () => {
    const palm = 'LESCO 8-0-12 Palm & Tropical';
    const context = { ...CONTEXT, monthProductHolds: [{ name: palm, reason: 'The last palm feeding was less than three months ago.' }] };
    await openSheet(makeRequest({ context }));
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: '8-0-12' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /LESCO 8-0-12/ }));
    const line = within(editorFor(palm)).getByText(/^Held:/);
    expect(line.textContent).toBe('Held: The last palm feeding was less than three months ago.');
    expect(line.textContent).not.toMatch(/office/);
  });

  test('a held 13-0-13 still completes: the hold line never blocks the send', async () => {
    const orn = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const request = await ready({ ...withOrn(1200), monthProductHolds: [{ name: orn, reason: 'Two 13-0-13 applications are already recorded in the past year.' }] });
    enterAmount(orn, 9);
    expect(within(editorFor(orn)).getByText(/^Held: Two 13-0-13 applications are already recorded in the past year\. It will be recorded/)).toBeTruthy();
    const body = await completeBody(request);
    expect(body.products.find((p) => p.productId === 'orn')).toMatchObject({ totalAmount: 9, areaValue: 1200 });
  });

  test('the saved view lists the server\'s completion advisories', async () => {
    const orn = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const advisory = `${orn} rate 10 lb/1k is over the county limit of 7.5 lb/1k (0.75 lb per 100 sq ft). It will be recorded and the office will review it.`;
    const request = makeRequest({ context: withOrn(1200), completeResponse: { success: true, completionAdvisories: [advisory] } });
    await readyVisit(request);
    fireEvent.click(tile('LESCO 13-0-13'));
    enterAmount(orn, 12);
    fireEvent.click(completeButton());
    expect(await screen.findByText(advisory)).toBeTruthy();
  });

  test('the 13-0-13 amount starts blank even when last time recorded one', async () => {
    const context = { ...withOrn(1200), lastVisit: { ...CONTEXT.lastVisit, products: [{ productId: 'orn', productName: 'LESCO 13-0-13 60% PolyPlus Landscape', totalAmount: 9, amountUnit: 'lb' }] } };
    await ready(context);
    const field = within(editorFor('LESCO 13-0-13 60% PolyPlus Landscape')).getByLabelText('How much?');
    expect(field.value).toBe('');
    expect(within(editorFor('LESCO 13-0-13 60% PolyPlus Landscape')).queryByText('last time')).toBeNull();
  });

  test('a 13-0-13 the tech adds by hand gets the same area field, prefilled', async () => {
    const request = makeRequest({ context: { ...CONTEXT, bedSqft: 900 } });
    await openSheet(request);
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: '13-0-13' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /LESCO 13-0-13/ }));
    expect(areaField().value).toBe('900');
  });
});

describe('optional Palms block (owner 2026-10-23)', () => {
  const PALM_KEYS = ['palm_count_total', 'palm_count_large', 'palm_types_seen', 'palm_symptoms'];
  const openPalms = () => fireEvent.click(screen.getByRole('button', { name: /^Palms \(optional\)/ }));

  test('collapsed by default, shown only with the Palms plant group, and Complete is never blocked by it', async () => {
    const request = makeRequest();
    await readyVisit(request);
    // Palms is on from last time: the block is there but closed.
    const toggle = screen.getByRole('button', { name: /^Palms \(optional\)/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('Palms on property (all sizes)')).toBeNull();
    // Untouched: complete is enabled and the body carries no palm key.
    const body = await completeBody(request);
    for (const key of PALM_KEYS) expect(body.structuredFindings.values).not.toHaveProperty(key);
  });

  test('no block without the Palms group, and typed palm facts are dropped from the body when it is switched off', async () => {
    const request = makeRequest();
    await readyVisit(request);
    openPalms();
    fireEvent.change(screen.getByLabelText('Palms on property (all sizes)'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Palms' }));
    expect(screen.queryByRole('button', { name: /^Palms \(optional\)/ })).toBeNull();
    const body = await completeBody(request);
    expect(body.structuredFindings.values.plant_groups).toBe('Shrubs');
    for (const key of PALM_KEYS) expect(body.structuredFindings.values).not.toHaveProperty(key);
  });

  test('counts and chips ride under the typed form keys, in option order', async () => {
    const request = makeRequest();
    await readyVisit(request);
    openPalms();
    expect(screen.getByRole('button', { name: /^Palms \(optional\)/ }).getAttribute('aria-expanded')).toBe('true');
    fireEvent.change(screen.getByLabelText('Palms on property (all sizes)'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('Large palms (canopy wider than about 15 ft)'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queen palm' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sabal / cabbage palm' }));
    fireEvent.click(screen.getByRole('button', { name: 'Browning / bronzing fronds' }));
    fireEvent.click(screen.getByRole('button', { name: /^Frizzle-top/ }));
    const body = await completeBody(request);
    expect(body.structuredFindings.values).toMatchObject({
      palm_count_total: '12',
      palm_count_large: '3',
      palm_types_seen: 'Sabal / cabbage palm, Queen palm',
      palm_symptoms: 'Frizzle-top (new fronds yellow / small / withered), Browning / bronzing fronds',
    });
  });

  test('counts take digits only; a blank count stays absent; a zero is a real answer', async () => {
    const request = makeRequest();
    await readyVisit(request);
    openPalms();
    const total = screen.getByLabelText('Palms on property (all sizes)');
    // The counting rule is the field's description: a clump is one palm.
    expect(document.getElementById(total.getAttribute('aria-describedby')).textContent).toBe('Count a clump or a multi-trunk palm as one palm.');
    fireEvent.change(total, { target: { value: '4a.5' } });
    expect(total.value).toBe('45');
    fireEvent.change(total, { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Large palms (canopy wider than about 15 ft)'), { target: { value: '0' } });
    const body = await completeBody(request);
    expect(body.structuredFindings.values).not.toHaveProperty('palm_count_total');
    expect(body.structuredFindings.values.palm_count_large).toBe('0');
  });

  test('"None seen" clears the other symptoms and any symptom clears "None seen"', async () => {
    await readyVisit(makeRequest());
    openPalms();
    const none = () => screen.getByRole('button', { name: 'None seen' });
    const spear = () => screen.getByRole('button', { name: 'Spear leaf collapse' });
    const unsure = () => screen.getByRole('button', { name: 'Unsure (something looks wrong)' });
    fireEvent.click(spear());
    fireEvent.click(none());
    expect(none().getAttribute('aria-pressed')).toBe('true');
    expect(spear().getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(spear());
    expect(none().getAttribute('aria-pressed')).toBe('false');
    expect(spear().getAttribute('aria-pressed')).toBe('true');
    // "Unsure" is an observation like any symptom: it sits beside a named one
    // and clears "None seen" (Codex memo review 2026-10-24).
    fireEvent.click(none());
    fireEvent.click(unsure());
    fireEvent.click(spear());
    expect(none().getAttribute('aria-pressed')).toBe('false');
    expect(unsure().getAttribute('aria-pressed')).toBe('true');
    expect(spear().getAttribute('aria-pressed')).toBe('true');
  });

  // Palm follow-up C (owner 2026-10-24): the next visit shows the last count, and the tech keeps it or types a new one.
  test('the last count shows on the toggle and in the block; "Same as last visit" fills counts and types, never symptoms', async () => {
    const lastPalms = { serviceDate: '2026-10-25', count: 8, large: 3, types: ['Queen palm', 'Royal palm', 'Banana palm'] };
    const request = makeRequest({ context: { ...CONTEXT, lastPalms } });
    await readyVisit(request);
    expect(screen.getByRole('button', { name: /^Palms \(optional\) · last count 8/ })).toBeTruthy();
    openPalms();
    // A type no longer on the chip list drops out.
    expect(screen.getByText('Last count (Oct 25): 8 palms, 3 large · Queen palm, Royal palm')).toBeTruthy();
    // Nothing is filled until the tech taps it.
    expect(screen.getByLabelText('Palms on property (all sizes)').value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Spear leaf collapse' }));
    fireEvent.click(screen.getByRole('button', { name: 'Same as last visit' }));
    expect(screen.getByLabelText('Palms on property (all sizes)').value).toBe('8');
    expect(screen.getByLabelText('Large palms (canopy wider than about 15 ft)').value).toBe('3');
    // The tech can still change a value.
    fireEvent.change(screen.getByLabelText('Palms on property (all sizes)'), { target: { value: '9' } });
    const body = await completeBody(request);
    expect(body.structuredFindings.values).toMatchObject({
      palm_count_total: '9', palm_count_large: '3', palm_types_seen: 'Queen palm, Royal palm', palm_symptoms: 'Spear leaf collapse',
    });
  });

  test('no last count: the toggle keeps its plain name and the block has no keep button', async () => {
    await readyVisit(makeRequest({ context: { ...CONTEXT, lastPalms: null } }));
    expect(screen.getByRole('button', { name: /^Palms \(optional\) \+$/ })).toBeTruthy();
    openPalms();
    expect(screen.queryByRole('button', { name: 'Same as last visit' })).toBeNull();
    expect(screen.queryByText(/^Last count/)).toBeNull();
  });

  test('the option lists equal the typed form fields the server validates against', async () => {
    const { PROJECT_TYPES } = await import('../../../../server/services/project-types.js');
    const byKey = Object.fromEntries(PROJECT_TYPES.tree_shrub.findingsFields.map((f) => [f.key, f]));
    await readyVisit(makeRequest());
    openPalms();
    const shown = (title) => within(screen.getByText(title).closest('section')).getAllByRole('button').map((b) => b.textContent);
    expect(shown('Palm types seen')).toEqual(byKey.palm_types_seen.options);
    expect(shown('Palm symptoms seen')).toEqual(byKey.palm_symptoms.options);
  });

  test('GATE_FAST_COMPLETE_PHASE1 off (default): hides Apply this month\'s mix and Spray mix gallon presets', async () => {
    const request = makeRequest();
    await readyVisit(request);
    expect(screen.queryByRole('button', { name: /Apply this month’s mix:/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Chelated Iron Plus/ }));
    expect(screen.queryByRole('group', { name: 'Spray mix gallons presets' })).toBeNull();
  });

  test('Phase 1A (fastCompletePhase1: true): explicit Apply this month\'s mix button prints eligible names and activates them in 1 tap', async () => {
    const request = makeRequest({ context: { ...CONTEXT, fastCompletePhase1: true } });
    await readyVisit(request);
    const applyBtn = screen.getByRole('button', { name: /Apply this month’s mix:/ });
    expect(applyBtn.textContent).toContain('Chelated Iron Plus');
    fireEvent.click(applyBtn);
    expect(screen.queryByRole('button', { name: /Apply this month’s mix:/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^Chelated Iron Plus/ }).getAttribute('aria-pressed')).toBe('true');
  });

  test('Phase 1A (fastCompletePhase1: true): Spray mix gallons presets fill the sprayGallons input in 1 tap', async () => {
    await readyVisit(makeRequest({ context: { ...CONTEXT, fastCompletePhase1: true } }));
    fireEvent.click(screen.getByRole('button', { name: /^Chelated Iron Plus/ }));
    fireEvent.click(screen.getByRole('button', { name: '15 gal' }));
    expect(screen.getByLabelText('Spray mix used (gallons, office only)').value).toBe('15');
  });

  test('Snapshot 3.45 lb/1k, 13-0-13 live 0.75 lb/100 sf cap, and Palm 1.5/3 lb chips fill only on tap', async () => {
    await readyVisit(makeRequest({
      context: {
        ...CONTEXT,
        bedSqft: 2000,
        monthProducts: [
          ...CONTEXT.monthProducts,
          { productId: 'snapshot', method: 'granular_broadcast' },
          { productId: 'orn', method: 'granular_broadcast' },
          { productId: 'palm812', method: 'granular_broadcast' },
        ],
      },
    }));

    fireEvent.click(tile('Snapshot 2.5 TG'));
    const snapGroup = screen.getByRole('group', { name: 'Snapshot 2.5 TG' });
    expect(within(snapGroup).getByLabelText('How much?').value).toBe('');
    fireEvent.click(within(snapGroup).getByRole('button', { name: 'Use 6.9 lb · 3.45 lb/1k · 2,000 sq ft bed' }));
    expect(within(snapGroup).getByLabelText('How much?').value).toBe('6.9');

    fireEvent.click(tile('LESCO 13-0-13 60% PolyPlus Landscape'));
    const ornGroup = screen.getByRole('group', { name: 'LESCO 13-0-13 60% PolyPlus Landscape' });
    expect(within(ornGroup).getByLabelText('How much?').value).toBe('');
    expect(within(ornGroup).getByRole('button', { name: 'Use 15 lb · 0.75 lb/100 sq ft max · 2,000 sq ft' })).toBeTruthy();
    fireEvent.change(within(ornGroup).getByLabelText('Treated square feet'), { target: { value: '800' } });
    fireEvent.click(within(ornGroup).getByRole('button', { name: 'Use 6 lb · 0.75 lb/100 sq ft max · 800 sq ft' }));
    expect(within(ornGroup).getByLabelText('How much?').value).toBe('6');

    fireEvent.click(tile('LESCO 8-0-12 Palm & Tropical'));
    const palmGroup = screen.getByRole('group', { name: 'LESCO 8-0-12 Palm & Tropical' });
    fireEvent.change(within(palmGroup).getByLabelText('Palm dose total count'), { target: { value: '5' } });
    fireEvent.change(within(palmGroup).getByLabelText('Palm dose large count'), { target: { value: '2' } });
    fireEvent.click(within(palmGroup).getByRole('button', { name: 'Use 10.5 lb · 5 palms (1.5 lb std / 3 lb lg)' }));
    expect(within(palmGroup).getByLabelText('How much?').value).toBe('10.5');

    // Non-granular liquid palm products (Palm-Jet) never get granular lb chips or PalmDoseHelper.
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Palm-Jet' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Matching products' })).getByRole('button', { name: /Arborjet Palm-Jet Palm Nutrition/ }));
    const palmJetGroup = screen.getByRole('group', { name: 'Arborjet Palm-Jet Palm Nutrition' });
    expect(within(palmJetGroup).queryByLabelText('Palm dose total count')).toBeNull();
    expect(within(palmJetGroup).queryByRole('button', { name: /10\.5 lb/ })).toBeNull();
  });
});
