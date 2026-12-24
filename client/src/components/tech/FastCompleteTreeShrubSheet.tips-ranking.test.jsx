// @vitest-environment jsdom
// Tree & Shrub Fast Complete: the tip picker lists no tip until the tech
// takes off the one picked for the service (owner 2026-12-24) and searches. A
// search reads every tip. Synthetic data only.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import FastCompleteTreeShrubSheet from './FastCompleteTreeShrubSheet';
import { keepExtrasOpen } from './openExtrasInTests';

keepExtrasOpen();

vi.setConfig({ testTimeout: 30000 });

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const CATALOG = [{ id: 'iron', name: 'Chelated Iron Plus', category: 'micronutrient', tsFlags: {} }];
const VISIT = {
  id: 'svc-ts', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-ts',
  serviceType: 'Tree & Shrub Program', scheduledDate: '2026-10-04', address: { line1: '123 Main St' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-ts', customerName: 'Pat Jones', serviceType: 'Tree & Shrub', address: '123 Main St', timeLabel: '2:00 PM' };
const BASE_CONTEXT = {
  eligible: true, reason: null, service: VISIT, products: CATALOG,
  monthProducts: [{ productId: 'iron', method: 'foliar_spray' }],
  lastVisit: { plantGroups: ['Palms'], areasTreated: [], products: [] },
  warnings: [],
};

// Library order: general first, then the two watch-matched tips, then more.
const tip = (id, label, extra = {}) => ({ id, label, keywords: [], copy: `${label} advice.`, ...extra });
const TIPS = {
  available: true,
  groups: [{
    id: 'tree_shrub',
    label: 'Trees and shrubs',
    tips: [
      tip('t_mulch', 'Mulch tip'),
      tip('t_water', 'Water tip'),
      tip('t_film', 'Black film tip', { watchKeys: ['scale', 'sooty_mold'], keywords: ['sooty'] }),
      tip('t_bloom', 'Bloom tip'),
      tip('t_weeds', 'Fresh mulch weeds tip', { watchKeys: ['bed_weeds'] }),
      tip('t_cold', 'Cold tip', { watchKeys: ['cold_freeze_damage'] }),
    ],
  }],
  lastSent: {},
  conditions: {},
};

function makeRequest(context) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/tree-shrub/fast-context')) return context;
    if (path.endsWith('/tech-tips')) return TIPS;
    if (path.includes('/blog-posts')) return { available: true, posts: [] };
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  request.calls = calls;
  return request;
}

async function openSheet(context) {
  const request = makeRequest(context);
  render(<FastCompleteTreeShrubSheet service={SERVICE} request={request} onClose={() => {}} />);
  await screen.findByRole('button', { name: /^Chelated Iron Plus/ });
  const editTip = screen.queryByRole('button', { name: 'Edit Tip for the customer' });
  if (editTip) fireEvent.click(editTip);
  // The sheet opens with a tip for the service; taking it off brings the search.
  fireEvent.click(await screen.findByRole('button', { name: 'Remove tip' }));
  return request;
}

const tipButtons = () => Array.from(document.querySelectorAll('.tech-visit-tip')).map((el) => el.querySelector('span').firstChild.textContent);
describe('the tip picker lists tips only for a search', () => {
  test('heading is Tips, no tip chips, no Write your own, and no "Show all" until the tech searches', async () => {
    await openSheet(BASE_CONTEXT);
    expect(screen.getByRole('heading', { name: 'Tips' })).toBeTruthy();
    expect(tipButtons()).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Write your own' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Quick-pick tips' })).toBeNull();
    expect(screen.queryByText('For what you saw today')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Search tips'), { target: { value: 'tip' } });
    expect(tipButtons()).toEqual(['Black film tip', 'Bloom tip', 'Cold tip', 'Fresh mulch weeds tip', 'Mulch tip', 'Water tip']);
  });

  test('the blog post bar sits under the tips', async () => {
    await openSheet(BASE_CONTEXT);
    expect(await screen.findByLabelText('Search the Waves blog')).toBeTruthy();
  });

  test('a search finds a tip by its label or keyword', async () => {
    await openSheet(BASE_CONTEXT);
    fireEvent.change(screen.getByLabelText('Search tips'), { target: { value: 'cold' } });
    expect(tipButtons()).toEqual(['Cold tip']);
    fireEvent.change(screen.getByLabelText('Search tips'), { target: { value: 'sooty' } });
    expect(tipButtons()).toEqual(['Black film tip']);
  });

  test('the tech picks a found tip: it shows alone', async () => {
    const request = await openSheet(BASE_CONTEXT);
    fireEvent.change(screen.getByLabelText('Search tips'), { target: { value: 'film' } });
    fireEvent.click(within(document.body).getByRole('button', { name: /^Black film tip/ }));
    expect(tipButtons()).toEqual(['Black film tip']);
    expect(document.querySelector('.tech-visit-tip[aria-pressed="true"]').textContent).toMatch(/^Black film tip/);
    expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(false);
  });
});
