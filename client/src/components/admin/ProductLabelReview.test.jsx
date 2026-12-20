// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import ProductLabelReview from './ProductLabelReview';
import { UiSurface } from '../ui';
const product = { id: 'fixture-product', name: 'Synthetic product', formulation: 'Liquid', epaRegNumber: 'TEST-100' };
const draft = { id: 'candidate-1', source: { productName: 'Synthetic product', registration: 'TEST-100', url: 'https://example.test/label.pdf' }, facts: Object.fromEntries(['minTempF','maxTempF','maxWindMph','rainFreeHours'].map(key => [key, { status: 'not_stated' }])) };
let failWrite;
let answer;
beforeEach(() => {
  failWrite = false;
  answer = { review: { draft } };
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    if (options.method === 'POST' && failWrite) return { ok: false, json: async () => ({ error: 'Synthetic review failed' }) };
    return { ok: true, json: async () => options.method === 'POST' ? {} : answer };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const mount = () => render(<UiSurface density="comfortable"><ProductLabelReview product={product} /></UiSurface>);
const posts = () => fetch.mock.calls.filter(([,options]) => options.method === 'POST');
describe('ProductLabelReview decisions', () => {
  it('requires source confirmation and sends the same explicit approval payload', async () => {
    mount();
    const approve = await screen.findByRole('button', { name: 'Approve weather facts' });
    expect(approve).toBeDisabled();
    fireEvent.click(approve); expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(approve);
    await screen.findByText(/Review saved/);
    expect(posts()).toHaveLength(1);
    expect(posts()[0][0]).toBe('/api/admin/inventory/fixture-product/label-review/decision');
    expect(JSON.parse(posts()[0][1].body)).toEqual({ candidateId: 'candidate-1', decision: 'approve', identityConfirmed: true });
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });
  it('retains confirmation and candidate after a failed approval so retry remains deliberate', async () => {
    failWrite = true; mount();
    const approve = await screen.findByRole('button', { name: 'Approve weather facts' });
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(approve);
    await screen.findByRole('alert');
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByText('CANDIDATE · NOT YET ACTIVE')).toBeInTheDocument();
    failWrite = false; fireEvent.click(approve);
    await screen.findByText(/Review saved/); expect(posts()).toHaveLength(2);
  });
  it('rejects the candidate without incorrectly asserting identity confirmation', async () => {
    mount(); fireEvent.click(await screen.findByRole('button', { name: 'Reject candidate' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body)).toEqual({ candidateId: 'candidate-1', decision: 'reject' });
  });
  it('revoking an approved review asks first, and Cancel sends nothing', async () => {
    answer = { review: { active: { ...draft, id: 'review-1', status: 'approved', reviewedAt: '2026-12-01T15:00:00.000Z' } }, activeCurrent: true };
    mount();
    const revoke = await screen.findByRole('button', { name: 'Revoke weather review', hidden: true });
    fireEvent.click(revoke);
    const first = await screen.findByRole('dialog');
    expect(first).toHaveTextContent('The Job Card stops using these weather facts until a new review is approved.');
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(posts()).toHaveLength(0);
    fireEvent.click(revoke);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke weather review' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0][0]).toBe('/api/admin/inventory/fixture-product/label-review/revoke');
    expect(JSON.parse(posts()[0][1].body)).toEqual({ reviewId: 'review-1' });
  });
});

// The rate review is the same component on its own route, with rate lines
// shown as the label states them.
describe('ProductLabelReview rates', () => {
  const rateDraft = {
    id: 'rate-candidate-1',
    source: { productName: 'Synthetic product', registration: 'TEST-100', url: 'https://example.test/label.pdf' },
    facts: { directions: [
      { useSite: 'Outdoor perimeter', targets: 'Ants, spiders', method: 'Coarse spray', quote: 'Synthetic label: 1/3 to 2/3 fl oz per 1,000 board feet.', page: 4 },
      { useSite: 'Turf', targets: 'Listed pests', method: '', quote: 'Synthetic label: see rate table.', page: 7 },
    ] },
  };
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (url, options) => ({ ok: true, json: async () => (options.method === 'POST' ? {} : { review: { draft: rateDraft } }) })));
  });
  const mountRates = () => render(<UiSurface density="comfortable"><ProductLabelReview product={product} kind="rates" /></UiSurface>);

  it('shows each label passage as quoted, with its site, pests and source page', async () => {
    mountRates();
    expect(await screen.findByText('Synthetic label: 1/3 to 2/3 fl oz per 1,000 board feet.')).toBeInTheDocument();
    expect(screen.getByText('Ants, spiders · Coarse spray')).toBeInTheDocument();
    expect(screen.getAllByText('Label passage')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Source page 4' })).toHaveAttribute('href', 'https://example.test/label.pdf#page=4');
    expect(fetch.mock.calls[0][0]).toBe('/api/admin/inventory/fixture-product/label-rate-review');
  });

  it('approves on the rate route only after source confirmation', async () => {
    mountRates();
    const approve = await screen.findByRole('button', { name: 'Approve rate lines' });
    expect(approve).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(approve);
    await screen.findByText('Review saved.');
    const sent = fetch.mock.calls.filter(([, options]) => options.method === 'POST');
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe('/api/admin/inventory/fixture-product/label-rate-review/decision');
    expect(JSON.parse(sent[0][1].body)).toEqual({ candidateId: 'rate-candidate-1', decision: 'approve', identityConfirmed: true });
  });
});

