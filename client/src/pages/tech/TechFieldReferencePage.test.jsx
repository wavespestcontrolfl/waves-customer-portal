// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechFieldReferencePage from './TechFieldReferencePage';

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="loc">{location.pathname}{location.search}</output>;
}

function renderPage(entry = '/admin/today/reference?visit=stop-1') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/admin/today/reference" element={<TechFieldReferencePage />} />
        <Route path="/admin/today/tools" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const SAMPLE_PAYLOAD = {
  articles: [
    {
      id: 'kb-1',
      title: 'Rodent Callback SOP',
      category: 'operations',
      summary: 'Inspect attic first.',
      content: 'Seal all exterior gaps over 1/4 inch.',
      tags: ['rodent'],
    },
  ],
  protocols: [
    {
      id: 'pest',
      title: 'Quarterly Pest Protocol',
      category: 'pest',
      notes: ['Perimeter barrier plus de-webbing'],
      safetyRules: ['Keep away from blooms'],
      visits: [{ visit: 1, month: 'Q1', primary: 'Perimeter spray' }],
    },
  ],
  products: [
    {
      id: 'p-1',
      name: 'Demand CS',
      activeIngredient: 'Lambda-cyhalothrin',
      moaGroup: '3A',
      signalWord: 'Caution',
      defaultRate: '0.2-0.8',
      defaultUnit: 'fl_oz/gal',
      rateNote: null,
      reentry: 'Until sprays have dried',
      restrictedUse: false,
    },
    {
      id: 'p-2',
      name: 'Unverified Product',
      activeIngredient: 'Sample AI',
      defaultRate: null,
      defaultUnit: null,
      rateNote: 'Check product label for current application rate.',
      restrictedUse: true,
    },
  ],
  species: [
    {
      id: 'german-cockroach',
      title: 'German Cockroach (Blattella germanica)',
      category: 'pests',
      verdict: 'Treat',
      safetyLine: 'Sanitation plus gel bait.',
      whatItMeans: 'Indoor kitchen pest.',
      traits: ['Two dark stripes behind head'],
      techNotes: 'Use IGR plus rotation gel bait.',
    },
  ],
};

describe('TechFieldReferencePage', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'tech-token');
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => SAMPLE_PAYLOAD,
    })));
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('loads all 4 reference sections, filters by section and search, and expands label details', async () => {
    renderPage();

    expect(await screen.findByText('Rodent Callback SOP')).toBeInTheDocument();
    expect(screen.getByText('Quarterly Pest Protocol')).toBeInTheDocument();
    expect(screen.getByText('Demand CS')).toBeInTheDocument();
    expect(screen.getByText(/German Cockroach/)).toBeInTheDocument();

    // Filter to Products and check verified vs withheld label rate
    fireEvent.click(screen.getByRole('button', { name: 'Products (2)' }));
    expect(screen.queryByText('Rodent Callback SOP')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Demand CS/ }));
    expect(screen.getByText(/0\.2-0\.8 fl_oz\/gal/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Unverified Product/ }));
    expect(screen.getByText(/Check product label for current application rate/i)).toBeInTheDocument();
    expect(screen.getByText(/Restricted Use Pesticide/i)).toBeInTheDocument();

    // Search filters live
    fireEvent.click(screen.getByRole('button', { name: 'All (5)' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search field reference' }), {
      target: { value: 'german' },
    });
    expect(screen.getByText(/German Cockroach/)).toBeInTheDocument();
    expect(screen.queryByText('Demand CS')).not.toBeInTheDocument();
  });

  it('shows a retryable error on load failure and recovers on retry', async () => {
    fetch
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, json: async () => SAMPLE_PAYLOAD });

    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 503');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Demand CS')).toBeInTheDocument();
  });

  it('navigates back to Tools while preserving ?visit= context', async () => {
    renderPage('/admin/today/reference?visit=stop-99');
    await screen.findByText('Demand CS');
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }));
    expect(screen.getByTestId('loc')).toHaveTextContent('/admin/today/tools?visit=stop-99');
  });
});
