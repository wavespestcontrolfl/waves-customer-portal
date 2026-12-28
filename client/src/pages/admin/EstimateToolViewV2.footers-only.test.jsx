// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';
import { openQuestion, serviceByKey } from '../../lib/estimateServiceCatalog';

vi.mock('../../components/admin/EstimateSendDialog', () => ({ useEstimateSend: () => vi.fn() }));

const RESULT = { recurring: { services: [] }, oneTime: { total: 437, items: [] }, results: {}, totals: {}, preSlabLargeRules: true };
const SOURCE = {
  id: 'qa', status: 'draft', editable: true, editVersion: 'v1', customerName: 'QA Contact', address: '300 Example Court, Venice, FL 34285',
  inputs: { svcPreslab: true, homeSqFt: '2400', lotSqFt: '9000', stories: '1', preslabSqft: '2400' },
  engineProfile: { homeSqFt: 2400, lotSqFt: 9000, stories: 1 }, result: RESULT,
};
const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), clone() { return this; } });

let fetchMock;
beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'qa-token');
  fetchMock = vi.fn(async (url) => {
    if (String(url).endsWith('/calculate-estimate')) return json(structuredClone(RESULT));
    if (String(url).endsWith('/edit-source')) return json(structuredClone(SOURCE));
    return json(String(url).includes('/discounts') ? [] : {});
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

it('a footers-only job asks for the footer instead of the slab and sends the footer to be priced', async () => {
  render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa" /></MemoryRouter>);
  expect(await screen.findByLabelText('Slab Sq Ft')).toHaveValue(2400);
  fireEvent.change(screen.getByLabelText('Job'), { target: { value: 'footers' } });
  expect(screen.queryByLabelText('Slab Sq Ft')).toBeNull();
  expect(screen.getByText(/Footers need their length and depth in feet/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Footer length (ft)'), { target: { value: '180' } });
  fireEvent.change(screen.getByLabelText('Sides sprayed'), { target: { value: '2' } });
  expect(screen.queryByText(/Footers need their length/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/calculate-estimate'))).toBe(true));
  const { options } = JSON.parse(fetchMock.mock.calls.find(([url]) => String(url).endsWith('/calculate-estimate'))[1].body);
  expect(options.preslabFooters).toMatchObject({ linearFt: 180, depthFt: 1, sides: 2, gallons: 144 });
});

it('the extended warranty shows the price of the footers, not of the slab size left on the form', async () => {
  render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa" /></MemoryRouter>);
  await screen.findByLabelText('Slab Sq Ft');
  fireEvent.click(screen.getByRole('button', { name: /^(Generate Estimate|Regenerate)$/ }));
  fireEvent.change(screen.getByLabelText('Job'), { target: { value: 'footers' } });
  expect(await screen.findByRole('option', { name: 'Extended 5-yr (+$170, scales >2,500 sf)' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Footer length (ft)'), { target: { value: '500' } });
  fireEvent.change(screen.getByLabelText('Sides sprayed'), { target: { value: '2' } });
  expect(screen.getByRole('option', { name: 'Extended 5-yr (+$270)' })).toBeInTheDocument();
});

it('the quick estimate asks for the footer or the slab, never both', () => {
  const asks = (form) => openQuestion(serviceByKey('svcPreslab'), form, new Set())?.field;
  expect(asks({})).toBe('preslabSqft');
  expect(asks({ preslabJobType: 'footers' })).toBe('preslabFooterFt');
  expect(asks({ preslabJobType: 'footers', preslabFooterFt: '60' })).toBeUndefined();
});
