// @vitest-environment jsdom
// Termite treatment short form: what it asks, what holds Complete, what only
// reminds, and the /complete body checked against the server's own rules.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../lib/service-photo-recovery', async (original) => ({
  ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }),
}));
vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: async (file) => ({ data: `data:image/jpeg;base64,${file.name}`, name: file.name, capturedAt: null }),
}));
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FastCompleteTermiteTreatmentSheet from './FastCompleteTermiteTreatmentSheet';
import { amountIn, productLine, tapGallons, tapProduct } from './productLinesTestKit';
import { validateTypedFindings } from '../../../../server/services/service-report/activity-indicators.js';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const VISIT = {
  id: 'svc-t', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-t', serviceKey: 'termite_trenching',
  serviceType: 'Termite Trenching Service', scheduledDate: '2026-12-23', address: { line1: '100 Sample Street' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-t', customerName: 'Pat Sample', serviceType: 'Termite Trenching Service', address: '100 Sample Street' };
const CONTEXT = {
  enabled: true, eligible: true, reason: null, service: VISIT, bookedWork: 'trench', tracedFeet: null, wrapUp: false,
  products: [
    { id: 'sc', name: 'Navigator SC', category: 'termiticide / insecticide', service_lines: ['termite', 'pest'], epa_reg_number: '93182-23', formulation: 'SC' },
    { id: 'foam', name: 'Termidor Foam', category: 'termiticide', epa_reg_number: '499-563', active_ingredient: 'Fipronil 0.005%', formulation: 'liquid' },
    { id: 'bora', name: 'Bora-Care', category: 'termiticide', epa_reg_number: '64405-1', formulation: 'liquid' },
    { id: 'new', name: 'Newguard Termiticide', category: 'termiticide', service_lines: ['termite'], formulation: 'SC' },
  ],
};

async function open(context = {}, props = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/termite-treatment/fast-context')) {
      if (context instanceof Error) throw context;
      return { ...CONTEXT, ...context };
    }
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  render(<FastCompleteTermiteTreatmentSheet service={SERVICE} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} {...props} />);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  await waitFor(() => expect(screen.queryByText(/Checking for an unfinished/)).toBeNull());
  return { body: () => JSON.parse(calls.find((call) => call.path.endsWith('/complete')).options.body) };
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const note = (value) => fireEvent.change(screen.getByPlaceholderText('What did you do?'), { target: { value } });
const line = () => productLine('Navigator SC').textContent;
const footer = () => document.querySelector('.tech-visit-complete');
async function addPhoto(label) {
  fireEvent.change(screen.getByLabelText(`${label} photo file`), { target: { files: [new File(['x'], `${label}.jpg`, { type: 'image/jpeg' })] } });
  await screen.findByRole('button', { name: `Retake ${label} photo` });
}
const accepted = (values) => validateTypedFindings({ type: 'termite_treatment', values, expectedType: 'termite_treatment', enforceRequired: true });

describe('termite treatment short form', () => {
  test('a trench job completes with a record the server accepts', async () => {
    const { body } = await open();
    for (const gone of ['Trench', 'Slab-on-grade', /take the photos/]) expect(screen.queryByRole('button', { name: gone })).toBeNull();
    for (const gone of [/activity score/i, /foundation/i, /warranty/i, /Evidence observed/i]) expect(screen.queryByText(gone)).toBeNull();
    note('Trenched around the whole house for subterranean termites.');
    // The usual product for a trench is on from the start; the others are one tap away.
    expect(['Navigator SC', 'Termidor Foam', 'Bora-Care'].map((name) => productLine(name).textContent.includes('Not used'))).toEqual([false, true, true]);
    // The protocol's own numbers are already in (owner 2026-12-24); the feet are asked only when none are on file.
    expect(['Treatment depth (ft)', 'Trench width (in)', 'Trench depth (in)'].map((label) => screen.getByLabelText(label).value)).toEqual(['1', '6', '6']);
    expect(line()).toContain('How much?');
    type('Feet treated', '160');
    expect(line()).toContain('64 gal · 51.2 fl oz');
    expect(line()).toContain('0.8 fl oz per gallon');
    expect(screen.queryByLabelText('Gallons sprayed')).toBeNull();
    // A hard job may go stronger.
    expect(screen.getByRole('button', { name: '0.06%' }).getAttribute('aria-pressed')).toBe('true');
    tap('0.125%');
    expect(line()).toContain('64 gal · 102 fl oz');
    expect(line()).toContain('1.6 fl oz per gallon');
    tap('0.09%');
    tap('Yes');
    await addPhoto('Before');
    await addPhoto('After');
    await addPhoto('Posted notice');
    expect(screen.queryByText(/doesn’t say which termites/)).toBeNull();
    fireEvent.click(footer());
    await screen.findByText('Service complete');

    const sent = body();
    expect(sent.structuredFindings.type).toBe('termite_treatment');
    expect(accepted(sent.structuredFindings.values)).toEqual({ ok: true, errors: [], missing: [] });
    expect(sent.structuredFindings.values).toMatchObject({ target_termite: 'Subterranean termites', areas_treated: 'Foundation perimeter', posted_notice: 'Yes', percent_solution: '0.09%', treatment_depth_ft: '1', trench_size: '6 in wide × 6 in deep' });
    expect(sent.structuredFindings.values).not.toHaveProperty('foundation_type');
    expect(sent.products).toEqual([expect.objectContaining({ productId: 'sc', totalAmount: 76.8, rate: 1.2, targets: ['Subterranean termites'], areaValue: 160 })]);
    expect(sent.completionPhotos.map((photo) => [photo.photoType, photo.caption])).toEqual([['before', undefined], ['after', undefined], ['after', 'Posted notice']]);
    expect(sent).not.toHaveProperty('activityScore');
    expect(sent.expectedVisit).toBeTruthy();
  });

  test('no termite type in the note asks nothing; a foam job asks no feet', async () => {
    const { body } = await open({ bookedWork: 'foam' });
    note('Foamed the wall void.');
    expect(screen.queryByLabelText('Feet treated')).toBeNull();
    fireEvent.change(amountIn(productLine('Termidor Foam')), { target: { value: '20' } });
    expect(screen.queryByText(/which termites/)).toBeNull();
    expect(footer().disabled).toBe(false);
    fireEvent.click(footer());
    await screen.findByText('Service complete');
    const { values } = body().structuredFindings;
    expect(values).not.toHaveProperty('target_termite');
    expect(accepted(values)).toEqual({ ok: true, errors: [], missing: [] });
  });

  test('the notice opens on Yes; a trench job marked No waits, and the note never answers it', async () => {
    await open({ tracedFeet: 160 });
    note('Notice not posted. Trenched the house.');
    expect(screen.getByRole('button', { name: 'Yes' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByLabelText('Feet treated').value).toBe('160');
    // Tapped off and back on, it keeps the gallons.
    tapProduct('Navigator SC');
    expect(screen.getByText('Pick the product you applied.')).toBeTruthy();
    tapProduct('Navigator SC');
    // A tap on the amount opens the gallons; typed ones stay when the depth changes.
    tap('Change amount');
    type('Gallons sprayed', '');
    expect(screen.getByText('Enter the gallons of mix for Navigator SC.')).toBeTruthy();
    type('Gallons sprayed', '60');
    type('Treatment depth (ft)', '2');
    expect(line()).toContain('60 gal · 48 fl oz');
    expect(footer().disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Not needed' })).toBeNull();
    tap('No');
    expect(screen.getByText('Post the notice, then tap Yes.')).toBeTruthy();
    expect(footer().disabled).toBe(true);
    tap('Yes');
    expect(footer().disabled).toBe(false);
  });

  test('the feet on file and the quoted depth fill in; the note says how it went in when it differs from the booking', async () => {
    await open({ homeFeet: 182, quotedDepthFt: 1.5 });
    expect(['Feet treated', 'Treatment depth (ft)'].map((label) => screen.getByLabelText(label).value)).toEqual(['182', '1.5']);
    expect(line()).toContain('109.2 gal');
    note('Foamed the wall void for drywood termites.');
    expect(screen.queryByLabelText('Feet treated')).toBeNull();
    expect(line()).toContain('Not used');
    expect(productLine('Termidor Foam').textContent).toContain('How much?');
    note('Spot treated the garage.');
    expect(screen.queryByLabelText('Feet treated')).toBeNull();
    note('Treated the garage.');
    expect(screen.getByLabelText('Feet treated')).toBeTruthy();
  });

  test('an unknown product asks its strength and EPA number', async () => {
    const { body } = await open({ bookedWork: 'spot' });
    note('Treated the garage for drywood termites.');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search products' }), { target: { value: 'Newguard' } });
    fireEvent.click(await screen.findByRole('button', { name: /Newguard/ }));
    fireEvent.change(amountIn(productLine('Newguard Termiticide')), { target: { value: '3' } });
    expect(screen.getByText('Enter the strength for Newguard Termiticide.')).toBeTruthy();
    type('Strength', '0.05%');
    expect(screen.getByText('Enter the EPA number for Newguard Termiticide.')).toBeTruthy();
    type('EPA number', '1-23');
    fireEvent.click(footer());
    await screen.findByText('Service complete');
    const { values } = body().structuredFindings;
    expect(values).toMatchObject({ target_termite: 'Drywood termites', percent_solution: '0.05%', epa_registration: '1-23' });
  });

  test('the feet the estimate priced come before the home’s, and the tech’s own trace before both', async () => {
    const feet = () => screen.getByLabelText('Feet treated').value;
    await open({ quotedFeet: 150, homeFeet: 182 });
    expect(feet()).toBe('150');
    cleanup();
    await open({ tracedFeet: 160, quotedFeet: 150, homeFeet: 182 });
    expect(feet()).toBe('160');
  });

  test('a spot job starts with nothing on and takes its gallons in one tap', async () => {
    const { body } = await open({ bookedWork: 'spot' });
    expect(screen.getByText('Pick the product you applied.')).toBeTruthy();
    tapProduct('Navigator SC');
    tapGallons('Navigator SC', '2');
    expect(line()).toContain('2 gal · 1.6 fl oz');
    fireEvent.click(footer());
    await screen.findByText('Service complete');
    expect(body().products).toEqual([expect.objectContaining({ productId: 'sc', totalAmount: 1.6, rate: 0.8 })]);
  });

  test('Termidor SC tapped on a trench job takes the place of Navigator SC, at the same gallons', async () => {
    const termidor = { id: 'termidor', name: 'Termidor SC', category: 'termiticide', epa_reg_number: '7969-210', formulation: 'SC' };
    await open({ tracedFeet: 160, products: [...CONTEXT.products, termidor] });
    expect(line()).toContain('64 gal · 51.2 fl oz');
    expect(productLine('Termidor SC').textContent).toContain('Not used');
    tapProduct('Termidor SC');
    expect(line()).toContain('Not used');
    expect(productLine('Termidor SC').textContent).toContain('64 gal · 51.2 fl oz');
  });

  test('the search offers termite products first; a station, and any other product, waits behind More', async () => {
    const more = [
      { id: 'timbor', name: 'Tim-bor Professional', category: 'insecticide', service_lines: ['termite'] },
      { id: 'station', name: 'Trelona ATBS Bait Station', category: 'termiticide', service_lines: ['termite'] },
      { id: 'weed', name: 'Termite-free Weed Killer', category: 'herbicide', service_lines: ['lawn'] },
    ];
    await open({ products: [...CONTEXT.products, ...more] });
    const search = (value) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search products' }), { target: { value } });
    search('tim');
    expect(screen.getByRole('button', { name: /Tim-bor/ })).toBeTruthy();
    search('bait station');
    expect(screen.getByText('No products match.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'More products' }));
    expect(screen.getByRole('button', { name: /Trelona/ })).toBeTruthy();
    search('weed killer');
    expect(screen.queryByRole('button', { name: /Weed Killer/ })).toBeNull();
  });

  test('a visit the server refuses points to the full form; a failed read offers Try again', async () => {
    await open({ eligible: false, reason: 'grouped_visit' });
    expect(screen.getByText('This visit needs the full form.')).toBeTruthy();
    cleanup();
    await open(Object.assign(new Error('not_termite_treatment'), { status: 409 }));
    expect(screen.getByText('This visit needs the full form.')).toBeTruthy();
    cleanup();
    await open({ eligible: false, reason: 'catalog_unavailable' });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
