// @vitest-environment jsdom
// Scores loads one day at a time: a slow response for the previous day must
// not replace the scores of the day now selected (schedule audit S5).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RevenuePanelV2 from './RevenuePanelV2';

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const job = (name) => ({ id: name, customer_name: name, service_type: 'general_pest', waveguard_tier: 'none', job_category: 'recurring', job_score: 80 });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps the selected day when the previous day answers last', async () => {
  let finishMonday;
  const mondayResponse = new Promise((resolve) => { finishMonday = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).includes('date=2026-11-02') ? mondayResponse : json([job('Tuesday visit')]))));
  const view = render(<RevenuePanelV2 date="2026-11-02" />);
  view.rerender(<RevenuePanelV2 date="2026-11-03" />);
  await screen.findByText('Tuesday visit');
  await act(async () => { finishMonday(json([job('Monday visit')])); });
  expect(screen.getByText('Tuesday visit')).toBeInTheDocument();
  expect(screen.queryByText('Monday visit')).not.toBeInTheDocument();
});

it('hides the last summary while the selected day loads and reports invalid results', async () => {
  let finish;
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json([job('Earlier')]))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })));
  const view = render(<RevenuePanelV2 date="2026-11-02" />);
  await screen.findByText('Earlier');
  view.rerender(<RevenuePanelV2 date="2026-11-03" />);
  expect(screen.queryByText('Avg job score')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('2026-11-03');
  await act(async () => finish(json({ error: 'No scores' })));
  expect(screen.getByRole('alert')).toBeInTheDocument();
});

it('labels the selected date without showing an incomplete callback sum', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json([{ ...job('Return'), job_category: 'callback',
    job_score: 60, score_breakdown: { revenue_pts: 18, renewal_pts: 9, upsell_pts: 8, efficiency_pts: 10 } }])));
  render(<RevenuePanelV2 date="2026-11-03" />);
  await screen.findByText('Return');
  expect(screen.getByRole('heading', { name: /2026-11-03/ })).toBeInTheDocument();
  expect(screen.getAllByText('60')).toHaveLength(2);
  expect(document.body.textContent).not.toMatch(/today|18\+9\+8\+10/i);
});
