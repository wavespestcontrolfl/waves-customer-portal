// @vitest-environment jsdom
// The re-service lead report: drawn only when the payload carries `reserviceAsksReport.items`.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ReportViewPage, { reportAskPrompts } from './ReportViewPage';
import pestReportV2 from './__fixtures__/pest-report-v2.json';

const ASKS = {
  version: 1,
  headline: 'we came back for the spiders',
  told: [{ label: 'Request form · Dec 13', words: '“Spiders inside.”', quoted: true }],
  did: [],
  products: [],
  expectation: 'It can take several days.',
  expectationSteps: [{ when: 'After January 6', text: 'If you’re still seeing spiders, tell us.' }],
  stillSeeing: 'spiders',
};
const ITEM = {
  label: 'You told us · Dec 13', words: '“Spiders inside.”', line: 'We treated for spiders with Test Product.',
  why: { title: 'Why Test Product', text: 'Spiders are listed on its EPA label.\nIt keeps working.' },
};
const product = (name, category) => ({ id: name, product: { name, category, active_ingredient: 'Test', epa_reg: 'N/A' } });

async function renderReport(asks, { products = [], ...extra } = {}) {
  const payload = {
    ...pestReportV2, isCallback: true, reserviceEligible: true, reserviceAsksReport: asks,
    ...extra,
    applications: [product('Test Surfactant', 'adjuvant'), product('Test Product', 'insecticide'), ...products],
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
    expect(screen.getByText('It keeps working.')).toBeInTheDocument();
    expect(screen.getByText('After January 6').tagName).toBe('DT');
    // The answer comes first: the report tools print after the products card.
    const tools = container.querySelector('.report-action-bar');
    expect(container.querySelector('#products-applied').compareDocumentPosition(tools) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelectorAll('.report-action-bar')).toHaveLength(1);
    const details = container.querySelector('#products-applied details');
    expect(details).not.toHaveAttribute('open');
    expect([...details.querySelectorAll('.reservice-did-subject')].map((el) => el.textContent)).toEqual(['Test Product', 'Test Surfactant']);
    expect(details).toHaveTextContent('1-800-222-1222');
    expect(container.querySelector('#visit-summary')).toBeNull();
    expect(container.querySelector('#service-timeline')).toBeNull();
  });

  it('says "Ready once dry", never a clock time, and asks about the product rather than the spreader', async () => {
    const readyAt = new Date(Date.now() + 3600e3).toISOString();
    const reentry = {
      displayTimezone: 'America/New_York', generatedAt: new Date().toISOString(),
      targets: [{ key: 'exterior', label: 'Exterior', readyAt }],
      petAdvisory: 'Keep people and pets off treated areas until sprays have dried.',
    };
    const container = await renderReport({ ...ASKS, items: [ITEM] }, { dynamicContext: { ...pestReportV2.dynamicContext, reentry } });
    const ready = container.querySelector('#re-entry');
    expect(ready).toHaveTextContent('Ready once dry');
    expect(ready).not.toHaveTextContent(/after|\d:\d\d/i);
    expect(reportAskPrompts({ applications: [product('Test Surfactant', 'adjuvant'), product('Test Product', 'insecticide')] })).toContain('Why was Test Product used?');
  });

  it('keeps the next visits when the server does not merge them, and each product\'s own precaution', async () => {
    const container = await renderReport({ ...ASKS, items: [ITEM] }, {
      upcomingVisitsCard: { visits: [{ serviceType: 'Quarterly Pest Control', scheduledDate: '2027-01-29' }] },
      products: [{ ...product('Test Bait', 'insecticide'), product: { name: 'Test Bait', category: 'insecticide', report_copy: { how_it_works: 'x', pets_kids: 'Leave the placements undisturbed.' } } }],
    });
    expect(container.querySelector('[data-section="upcoming-visits"]')).toHaveTextContent('Quarterly Pest Control');
    expect(container.querySelector('#products-applied details')).toHaveTextContent('Leave the placements undisturbed.');
  });

  it('keeps the report tools when a companion report keeps the standard layout', async () => {
    const container = await renderReport({ ...ASKS, items: [ITEM] }, { companionReports: [{ serviceLine: 'mosquito', findings: [] }] });
    expect(container.querySelector('.reservice-lead-card')).toBeNull();
    expect(container.querySelectorAll('.report-action-bar')).toHaveLength(1);
  });

  it('keeps the standard pest layout when the payload has no items', async () => {
    const container = await renderReport(ASKS);
    expect(container.querySelector('.reservice-lead-card')).toBeNull();
    expect(container.querySelector('#visit-summary')).not.toBeNull();
    const tools = container.querySelector('.report-action-bar');
    expect(tools.compareDocumentPosition(container.querySelector('#service-status')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
