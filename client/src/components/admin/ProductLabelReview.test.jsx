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
    id: 'rate-candidate-1', promptVersion: 'epa_rates_v2',
    source: { productName: 'Synthetic product', registration: 'TEST-100', url: 'https://example.test/label.pdf' },
    facts: { directions: [
      { basis: 'table', context: [
        { kind: 'heading', quote: 'Synthetic header', page: 3 },
        { kind: 'instructions', quote: 'Synthetic final volume', page: 4 },
        { kind: 'restriction', quote: 'Synthetic perimeter limit', page: 1 },
      ], useSite: 'Outdoor perimeter', targets: 'Ants, spiders', method: 'Coarse spray', quote: 'Synthetic label: 1/3 to 2/3 fl oz per 1,000 board feet.', page: 4 },
      { basis: 'incomplete', context: [], useSite: 'Turf', targets: 'Listed pests', method: '', quote: 'Synthetic label: see rate table.', page: 7 },
    ] },
  };
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (url, options) => ({ ok: true, json: async () => (options.method === 'POST' ? {} : { review: { draft: rateDraft } }) })));
  });
  const mountRates = () => render(<UiSurface density="comfortable"><ProductLabelReview product={product} kind="rates" /></UiSurface>);

  const preparedDraft = {
    ...rateDraft,
    id: 'rate-prepared-1',
    facts: { directions: [
      { ...rateDraft.facts.directions[0], useSite: 'Prepared perimeter', quote: 'Synthetic prepared passage: 1/3 fl oz per 1,000 board feet.' },
    ] },
  };

  it('defaults to prepared passages, resets confirmation on toggle without posting, and approves by prepared id', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url, options) => ({
      ok: true,
      json: async () => (options.method === 'POST' ? {} : { review: { draft: rateDraft, preparedDraft } }),
    })));
    const { container } = mountRates();
    const toOriginal = await screen.findByRole('button', { name: 'Show original draft' });
    expect(screen.queryByRole('button', { name: 'Reject candidate' })).toBeNull();
    fireEvent.click(container.querySelector('details summary'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include passage 1' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /I verified/ }));
    expect(screen.getByRole('button', { name: 'Approve selected' })).toBeEnabled();

    fireEvent.click(toOriginal);
    expect(posts()).toHaveLength(0);
    const toPrepared = screen.getByRole('button', { name: 'Show prepared passages' });
    expect(screen.getByRole('button', { name: 'Reject candidate' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Include passage 1' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /I verified/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /I verified/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Approve selected' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include passage 1' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /I verified/ }));

    fireEvent.click(toPrepared);
    expect(posts()).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Show original draft' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Reject candidate' })).toBeNull();
    fireEvent.click(container.querySelector('details summary'));
    const include = screen.getByRole('checkbox', { name: 'Include passage 1' });
    const confirm = screen.getByRole('checkbox', { name: /I verified/ });
    const approve = screen.getByRole('button', { name: 'Approve selected' });
    expect(include).not.toBeChecked();
    expect(confirm).not.toBeChecked();
    expect(confirm).toBeDisabled();
    expect(approve).toBeDisabled();

    fireEvent.click(include);
    fireEvent.click(confirm);
    fireEvent.click(approve);
    await screen.findByText('Review saved.');
    expect(posts()).toHaveLength(1);
    expect(posts()[0][0]).toBe('/api/admin/inventory/fixture-product/label-rate-review/decision');
    expect(JSON.parse(posts()[0][1].body)).toEqual({
      candidateId: 'rate-prepared-1',
      decision: 'approve',
      identityConfirmed: true,
      selectedDirections: [0],
    });
  });

  it('keeps legacy original drafts unapprovable when toggled and still rejects them by original id', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url, options) => ({
      ok: true,
      json: async () => (options.method === 'POST' ? {} : {
        review: { draft: { ...rateDraft, promptVersion: 'epa_rates_v1' }, preparedDraft },
      }),
    })));
    mountRates();
    fireEvent.click(await screen.findByRole('button', { name: 'Show original draft' }));
    expect(posts()).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Show prepared passages' })).toBeVisible();
    expect(screen.getByText(/earlier draft/)).toBeVisible();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Reject candidate' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0][0]).toBe('/api/admin/inventory/fixture-product/label-rate-review/decision');
    expect(JSON.parse(posts()[0][1].body)).toEqual({
      candidateId: 'rate-candidate-1',
      decision: 'reject',
    });
  });

  it('shows each label passage as quoted, with its site, pests and source page', async () => {
    mountRates();
    expect(await screen.findByText('Synthetic label: 1/3 to 2/3 fl oz per 1,000 board feet.')).toBeInTheDocument();
    expect(screen.getByText('Ants, spiders · Coarse spray')).toBeInTheDocument();
    expect(screen.getAllByText('Label passage')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Source page 4' })).toHaveAttribute('href', 'https://example.test/label.pdf#page=4');
    expect(fetch.mock.calls[0][0]).toBe('/api/admin/inventory/fixture-product/label-rate-review');
  });

  it('opens the heading, continuation and restriction at their own pages and holds partial rows', async () => {
    mountRates();
    expect(await screen.findByRole('link', { name: 'Table heading · Page 3' })).toHaveAttribute('href', 'https://example.test/label.pdf#page=3');
    expect(screen.getByText('Synthetic final volume')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Restriction · Page 1' })).toHaveAttribute('href', 'https://example.test/label.pdf#page=1');
    expect(screen.getByText(/On hold/)).toBeVisible();
    expect(screen.queryByLabelText('Include passage 2')).toBeNull();
  });

  it('leaves older drafts readable without an approval action', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ review: {
      draft: { ...rateDraft, promptVersion: 'epa_rates_v1', source: {
        ...rateDraft.source, sha256: 'd2a4e91c81cc4964bade3326cfe90717a205fb53f54038f0c3c194414b3e2de1',
      } },
    } }) })));
    mountRates();
    expect(await screen.findByText(/earlier draft/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Surface restrictions · Page 5' })).toHaveAttribute('href', 'https://example.test/label.pdf#page=5');
    expect(screen.getByText('Outdoor perimeter')).toBeVisible();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reject candidate' })).toBeEnabled();
  });

  it('requires confirmation after the last selection and sends only checked indexes', async () => {
    mountRates();
    const approve = await screen.findByRole('button', { name: 'Approve selected' });
    const include = screen.getByRole('checkbox', { name: 'Include passage 1' });
    const confirm = screen.getByRole('checkbox', { name: /I verified/ });
    expect(approve).toBeDisabled();
    expect(confirm).toBeDisabled();
    fireEvent.click(include);
    fireEvent.click(confirm);
    expect(approve).toBeEnabled();
    fireEvent.click(include);
    fireEvent.click(include);
    expect(confirm).not.toBeChecked();
    expect(approve).toBeDisabled();
    fireEvent.click(confirm);
    fireEvent.click(approve);
    await screen.findByText('Review saved.');
    expect(posts()).toHaveLength(1);
    expect(posts()[0][0]).toBe('/api/admin/inventory/fixture-product/label-rate-review/decision');
    expect(JSON.parse(posts()[0][1].body)).toEqual({ candidateId: 'rate-candidate-1', decision: 'approve', identityConfirmed: true, selectedDirections: [0] });
  });
});
