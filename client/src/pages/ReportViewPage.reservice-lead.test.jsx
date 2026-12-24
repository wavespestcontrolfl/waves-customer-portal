// @vitest-environment jsdom
// The re-service lead report: drawn only when the payload carries `reserviceAsksReport.items`.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ReportViewPage from './ReportViewPage';
import pestReportV2 from './__fixtures__/pest-report-v2.json';

const ASKS = {
  version: 1,
  headline: 'we came back for the spiders',
  told: [{ label: 'Request form · Dec 13', words: '“Spiders inside.”', quoted: true }],
  did: [],
  products: [],
  expectation: 'It can take several days.',
  stillSeeing: 'spiders',
};
const ITEM = {
  label: 'You told us · Dec 13', words: '“Spiders inside.”', chip: 'Treated', line: 'We treated for spiders with Test Product.',
  why: { title: 'Why Test Product', text: 'Spiders are listed on its EPA label.' },
};
const product = (name, category) => ({ id: name, product: { name, category, active_ingredient: 'Test', epa_reg: 'N/A' } });

async function renderReport(asks) {
  const payload = {
    ...pestReportV2, isCallback: true, reserviceEligible: true, reserviceAsksReport: asks,
    applications: [product('Test Surfactant', 'adjuvant'), product('Test Product', 'insecticide')],
  };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => payload })));
  const view = render(
    <MemoryRouter initialEntries={['/report/test-reservice-lead']}>
      <Routes><Route path="/report/:token" element={<ReportViewPage />} /></Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(view.container.querySelector('#service-status')).not.toBeNull());
  return view.container;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('re-service lead report', () => {
  it('answers the ask with the reason, folds products with the pesticide first, and drops the pest dashboard', async () => {
    const container = await renderReport({ ...ASKS, items: [ITEM] });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('we came back for the spiders');
    expect(screen.getByText(ITEM.line)).toBeInTheDocument();
    expect(screen.getByText(ITEM.why.text)).toBeInTheDocument();
    const details = container.querySelector('#products-applied details');
    expect(details).not.toHaveAttribute('open');
    expect([...details.querySelectorAll('.reservice-did-subject')].map((el) => el.textContent)).toEqual(['Test Product', 'Test Surfactant']);
    expect(details).toHaveTextContent('1-800-222-1222');
    expect(container.querySelector('#visit-summary')).toBeNull();
    expect(container.querySelector('#service-timeline')).toBeNull();
  });

  it('keeps the standard pest layout when the payload has no items', async () => {
    const container = await renderReport(ASKS);
    expect(container.querySelector('.reservice-lead-card')).toBeNull();
    expect(container.querySelector('#visit-summary')).not.toBeNull();
  });
});
