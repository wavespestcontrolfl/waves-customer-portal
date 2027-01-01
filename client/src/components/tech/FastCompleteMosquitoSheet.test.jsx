// @vitest-environment jsdom
// Mosquito short form: amounts from the yard, the one question that holds Complete,
// what is not shown, and /complete bodies checked against the server's own rules.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../lib/service-photo-recovery', async (original) => ({
  ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }),
}));
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { amountIn, dropProduct, productLine, tapGallons, tapProduct } from './productLinesTestKit';
import FastCompleteMosquitoSheet from './FastCompleteMosquitoSheet';
import { ProductWarningsProvider } from '../ProductWarnings';
import { forgetProductPhotos } from '../../lib/productPhotos';
import activityIndicators from '../../../../server/services/service-report/activity-indicators.js';
import closeouts from '../../../../shared/specialty-service-closeouts.js';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const VISIT = {
  id: 'svc-m', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-m', serviceKey: 'mosquito_monthly',
  serviceType: 'Mosquito Control', scheduledDate: '2026-12-23', address: { line1: '100 Sample Street' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-m', customerName: 'Pat Sample', serviceType: 'Mosquito Control', address: '100 Sample Street' };
const PRODUCTS = [
  { id: 'poly', name: 'Suspend Polyzone', category: 'insecticide' }, { id: 'tekko', name: 'Tekko Pro IGR', category: 'IGR' },
  { id: 'dunk', name: 'Summit Mosquito Dunk Tablets', category: 'mosquito' },
];

async function open(context = {}, warnings = true, capture = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/mosquito/fast-context')) return { enabled: true, eligible: true, reason: null, service: VISIT, wrapUp: false, products: PRODUCTS, typed: false, yardSqft: 6500, ...context };
    if (path.endsWith('/complete')) return { success: true };
    if (path.includes('/visit-captures/')) return capture;
    return {};
  });
  render(<ProductWarningsProvider value={warnings}><FastCompleteMosquitoSheet service={SERVICE} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} /></ProductWarningsProvider>);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  await waitFor(() => expect(screen.queryByText(/Checking for an unfinished/)).toBeNull());
  return { body: () => JSON.parse(calls.findLast((call) => call.path.endsWith('/complete')).options.body) };
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const note = (value) => fireEvent.change(screen.getByPlaceholderText('What did you do?'), { target: { value } });
const footer = () => document.querySelector('.tech-visit-complete');
const page = () => document.querySelector('.tech-visit-form-area').textContent;
const finish = async () => { expect(footer().disabled).toBe(false); fireEvent.click(footer()); await screen.findByText('Service complete'); };

test('a plan visit asks nothing; amounts come from the yard and nothing read is shown', async () => {
  const { body } = await open();
  expect(page()).toContain('4.73 fl oz');
  expect(page()).not.toMatch(/standing water\?|None found/i);
  expect(footer().disabled).toBe(false);
  note('Sprayed the shrubs. Dumped a bucket. Recommend cleaning the gutters.');
  expect(page()).not.toMatch(/From your note|The report will say|How many mosquitoes|Can’t take the photos/);
  await finish();
  const sent = body();
  expect(sent.products.map((row) => [row.productId, row.totalAmount, row.areaValue])).toEqual([['poly', 4.73, 6500], ['tekko', 4.3, 6500]]);
  expect(sent).toMatchObject({ structuredObservations: ['Removable standing water found'], areasServiced: ['Shrubs / landscape beds'], recommendations: ['Recommend cleaning the gutters.'], completionPhotos: [] });
  expect(closeouts.validateSpecialtyClosureCombination('mosquito_monthly', { observations: sent.structuredObservations, actions: sent.protocolActionsCompleted, productCount: 2, visitOutcome: 'completed' })).toBeNull();
  expect(closeouts.validateSpecialtyAreas('mosquito_monthly', [...sent.areasServiced, ...sent.products.map((row) => row.applicationArea)])).toBeNull();
});

test('the bifenthrin visit of a plan: one product, sized from an estimate until the tech taps the gallons', async () => {
  const { body } = await open({ products: [...PRODUCTS, { id: 'cross', name: 'LESCO Crosscheck Plus', category: 'insecticide' }], mix: 'bifenthrin', yardSqft: 1600, yardEstimated: true });
  expect(page()).toContain('1.6 gal · 1.6 fl oz');
  expect(page()).toContain('Square feet to spray (estimate)');
  expect(screen.queryByRole('group', { name: 'Tekko Pro IGR' })).toBeNull();
  tapGallons('LESCO Crosscheck Plus', '2');
  expect(page()).toContain('2 gal · 2 fl oz');
  note('Sprayed the shrubs.');
  await finish();
  expect(body().products.map((row) => [row.productId, row.totalAmount, row.rate, row.sprayedGallons])).toEqual([['cross', 2, 1, 2]]);
});

test('a visit with no spray says why and completes with nothing applied', async () => {
  const { body } = await open({ mix: 'none', mixNote: 'Bifenthrin went down here on Mar 4, so none before Apr 1.' });
  expect(page()).toContain('Bifenthrin went down here on Mar 4, so none before Apr 1.');
  expect(screen.queryByRole('group', { name: 'Suspend Polyzone' })).toBeNull();
  await finish();
  expect(body().products).toEqual([]);
});

test('with product warnings off the reason for no spray is not said, and the visit completes the same', async () => {
  const { body } = await open({ mix: 'none', mixNote: 'Bifenthrin went down here on Mar 4, so none before Apr 1.' }, false);
  expect(page()).not.toMatch(/Bifenthrin/);
  await finish();
  expect(body().products).toEqual([]);
});

test('with product warnings off, past sprays that did not load are still said', async () => {
  await open({ mix: 'none', mixUnread: true, mixNote: 'Past sprays didn’t load. Check what went down here last before you spray.' }, false);
  expect(page()).toContain('Past sprays didn’t load.');
});

test('a one-time spray with a changed amount and a dunk sends a typed record the server accepts', async () => {
  const { body } = await open({ typed: true });
  note('Standing water by the shed.');
  // Off until it is tapped, and one more tap takes it off again.
  const DUNKS = 'Summit Mosquito Dunk Tablets';
  expect(productLine(DUNKS).textContent).toContain('Not used');
  tapProduct(DUNKS);
  tapProduct(DUNKS);
  expect(within(productLine(DUNKS)).queryByLabelText('How much?')).toBeNull();
  tapProduct(DUNKS);
  tapGallons('Suspend Polyzone', 'Other');
  expect(page()).toContain('How many gallons did you spray?');
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Gallons sprayed' }), { target: { value: '2' } });
  fireEvent.change(amountIn(productLine(DUNKS)), { target: { value: '0' } });
  expect(page()).toContain('How many dunks did you use?');
  fireEvent.change(amountIn(productLine(DUNKS)), { target: { value: '2' } });
  await finish();
  const { products, structuredFindings } = body();
  expect(products.map((row) => [row.productId, row.totalAmount, row.amountUnit, row.areaValue])).toEqual([['poly', 2.2, 'fl_oz', undefined], ['tekko', 2, 'fl_oz', undefined], ['dunk', 2, 'each', undefined]]);
  expect(structuredFindings.values).toEqual({ standing_water: 'Yes', treatment_completed: 'Barrier treatment, Larvicide applied' });
  expect(activityIndicators.validateTypedFindings({ ...structuredFindings, expectedType: 'mosquito_event', enforceRequired: true })).toEqual({ ok: true, errors: [], missing: [] });
});

test('a one-time spray whose note says nothing about water is a record the server accepts', async () => {
  const { body } = await open({ typed: true });
  note('Sprayed the shrubs.');
  await finish();
  const { structuredFindings } = body();
  expect(structuredFindings.values).toEqual({ treatment_completed: 'Barrier treatment', treatment_zones: 'Shrubs & ornamentals' });
  expect(activityIndicators.validateTypedFindings({ ...structuredFindings, expectedType: 'mosquito_event', enforceRequired: true })).toEqual({ ok: true, errors: [], missing: [] });
});

test('a plan visit whose note says nothing about water is one the server accepts', async () => {
  const { body } = await open();
  note('Sprayed the shrubs.');
  await finish();
  const sent = body();
  expect(sent.structuredObservations).toEqual([]);
  expect(closeouts.validateSpecialtyClosureCombination('mosquito_monthly', { observations: [], actions: sent.protocolActionsCompleted, productCount: 2, visitOutcome: 'completed' })).toBeNull();
});

test('one tap on the gallons fills the whole tank: 3.7 is the Invatech full', async () => {
  const { body } = await open();
  // A full tank is the last button: 4 gallons does not fit.
  const buttons = within(within(productLine('Suspend Polyzone')).getByRole('group', { name: 'Gallons sprayed' })).getAllByRole('button').map((button) => button.textContent.trim());
  expect(buttons.slice(-3)).toEqual(['3', '3.7', 'Other']);
  tapGallons('Suspend Polyzone', '3.7');
  expect(productLine('Suspend Polyzone').textContent).toContain('3.7 gal · 4.07 fl oz');
  expect(productLine('Tekko Pro IGR').textContent).toContain('3.7 gal · 3.7 fl oz');
  // Another size moves the plan, not the gallons tapped.
  type('Square feet to spray', '3000');
  expect(productLine('Suspend Polyzone').textContent).toContain('3.7 gal · 4.07 fl oz');
  await finish();
  expect(body().products.map((row) => [row.totalAmount, row.rate, row.sprayedGallons, row.areaValue])).toEqual([[4.07, 1.1, 3.7, undefined], [3.7, 1, 3.7, undefined]]);
});

test('another size changes the planned tank, and an amount entered for one product works out the other and the gallons', async () => {
  const { body } = await open();
  type('Square feet to spray', '3000');
  expect(productLine('Suspend Polyzone').textContent).toContain('2 gal · 2.2 fl oz');
  fireEvent.change(amountIn(productLine('Tekko Pro IGR')), { target: { value: '1.5' } });
  expect(productLine('Suspend Polyzone').textContent).toContain('1½ gal · 1.65 fl oz');
  await finish();
  // Nobody measured the gallons or the feet: neither is recorded as if they had been.
  expect(body().products.map((row) => [row.totalAmount, row.areaValue, row.sprayedGallons, row.sprayEntry])).toEqual([
    [1.65, undefined, undefined, { entered: 'amount', typed: [], gallons: 1.5 }],
    [1.5, undefined, undefined, { entered: 'amount', typed: ['amount'], gallons: 1.5 }],
  ]);
});

test('with no size the tech taps the gallons; a visit with no spray needs none', async () => {
  const { body } = await open({ yardSqft: null });
  expect(page()).toContain('How many gallons did you spray?');
  tapGallons('Suspend Polyzone', '1');
  expect(page()).not.toContain('How many gallons did you spray?');
  dropProduct('Suspend Polyzone');
  dropProduct('Tekko Pro IGR');
  await finish();
  expect(body()).toMatchObject({ products: [], protocolActionsCompleted: ['Inspection and source assessment only'] });
});

test('a product the tech adds shows its picture beside its name', async () => {
  forgetProductPhotos();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => ({ photos: { extra: 'https://signed.example/extra' } }) });
  await open({ products: [...PRODUCTS, { id: 'extra', name: 'Synthetic extra', category: 'insecticide', service_lines: ['mosquito'] }] });
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'Synthetic' } });
  tap(/Synthetic extra/);
  const editor = screen.getByRole('group', { name: 'Synthetic extra' });
  await waitFor(() => expect(editor.querySelector('img')?.getAttribute('src')).toBe('https://signed.example/extra'));
  forgetProductPhotos();
});

// The tip, trapping and termite sheets share this section (VisitTipAndPost).
describe('the tip and the blog post', () => {
  const POST = { id: 'post-1', title: 'Where mosquitoes breed', url: 'https://www.wavespestcontrol.com/mosquito/where-they-breed/' };
  const tipsLibrary = {
    available: true, lastSent: {}, conditions: {}, blogPosts: { m_water: POST },
    groups: [{ id: 'water', label: 'Water', tips: [{ id: 'm_water', label: 'Tip out water', keywords: [], copy: 'Tip out standing water.' }] }],
  };
  const openWith = async (blog) => {
    const calls = [];
    const request = vi.fn(async (path, options) => {
      calls.push({ path, options });
      if (path.endsWith('/mosquito/fast-context')) return { enabled: true, eligible: true, reason: null, service: VISIT, wrapUp: false, products: PRODUCTS, typed: false, yardSqft: 6500 };
      if (path.endsWith('/tech-tips')) return tipsLibrary;
      if (path.includes('/blog-posts')) return blog;
      return { success: true };
    });
    render(<FastCompleteMosquitoSheet service={SERVICE} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} />);
    await screen.findByRole('button', { name: 'Remove tip' });
    await waitFor(() => expect(screen.queryByText(/Checking for an unfinished/)).toBeNull());
    return { body: () => JSON.parse(calls.findLast((call) => call.path.endsWith('/complete')).options.body) };
  };

  test('the sheet opens with both, and both are sent', async () => {
    const { body } = await openWith({ available: true, posts: [POST] });
    await waitFor(() => expect(page()).toContain('Where mosquitoes breed'));
    await finish();
    expect(body()).toMatchObject({ techTips: { ids: ['m_water'] }, blogPostId: 'post-1' });
  });

  test('taking the tip off takes its post off too', async () => {
    const { body } = await openWith({ available: true, posts: [POST] });
    await waitFor(() => expect(page()).toContain('Where mosquitoes breed'));
    tap('Remove tip');
    expect(page()).not.toContain('Where mosquitoes breed');
    await finish();
    expect(body()).not.toHaveProperty('blogPostId');
  });

  test('a visit that carries no post shows no blog bar and sends none', async () => {
    const { body } = await openWith({ available: false });
    expect(screen.queryByLabelText('Search the Waves blog')).toBeNull();
    await finish();
    expect(body()).not.toHaveProperty('blogPostId');
  });
});

test('Video and Photos take the place of the empty named photos; without them the named photos stay', async () => {
  await open({}, true, { enabled: true, video: false, pictures: {} });
  await screen.findByRole('button', { name: 'Photos' });
  expect(screen.queryByRole('button', { name: /^Add .* photo$/ })).toBeNull();
  cleanup();
  await open();
  expect(screen.getAllByRole('button', { name: /^Add .* photo$/ })).toHaveLength(3);
});
