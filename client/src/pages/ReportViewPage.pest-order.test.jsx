// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ReportViewPage from './ReportViewPage';
import pestReportV2 from './__fixtures__/pest-report-v2.json';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderPestReport(overrides = {}) {
  const payload = {
    ...structuredClone(pestReportV2),
    customerName: 'Adam M.',
    customerFirstName: 'Adam',
    technicianName: 'Adam Benetti',
    reviewRequestEligible: true,
    applications: [
      {
        id: 'app-1',
        productName: 'Taurus SC',
        activeIngredient: 'Fipronil 9.1%',
        epaRegNumber: '53883-279',
        amount: '1.6',
        unit: 'fl oz',
        method: 'Exterior perimeter spray',
      },
    ],
    pestReportV2: {
      ...structuredClone(pestReportV2.pestReportV2),
      primaryMove: {
        title: 'Swap bright white porch bulbs for warm LED',
        why: 'Bright white porch bulbs pull flying insects at night.',
        impact: 'Cuts night bugs around the eaves.',
        dueLabel: 'Before next service',
      },
    },
    blogPost: {
      id: 'post-spiders',
      title: 'How to Keep Spiders Off Florida Porch Lights',
      url: 'https://wavespestcontrol.com/blog/keep-spiders-off-florida-porch-lights/',
      summary: 'Warm yellow bulbs attract fewer night insects around eaves.',
    },
    techNote: {
      technicianFirstName: 'Adam',
      tips: [{ id: 'porch_led', copy: 'Swap bright white porch bulbs for warm yellow LED.' }],
    },
    upcomingVisitsCard: {
      title: 'Your upcoming visits',
      visits: [{ id: 'u1', date: '2027-03-19', serviceType: 'Quarterly Pest Control' }],
    },
    ...overrides,
  };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => payload })));
  return render(
    <MemoryRouter initialEntries={['/report/test-pest-order-token']}>
      <Routes><Route path="/report/:token" element={<ReportViewPage />} /></Routes>
    </MemoryRouter>,
  );
}

describe('ReportViewPage General Pest V2 story order (owner 2026-12-18)', () => {
  it('places Protected + visit summary first, Rate second, Products third, Note + Blog fourth, Upcoming fifth, and dedupes primaryMove when techNote is present', async () => {
    renderPestReport();
    const visitSummary = await screen.findByText(/How did Adam do today, Adam\?/);
    const summaryEl = document.getElementById('visit-summary');
    const reviewEl = visitSummary.closest('section');
    const productsHeading = screen.getByRole('heading', { name: /Products Applied/i });
    const techNoteEl = document.getElementById('tech-note');
    const blogEl = screen.getByText('How to Keep Spiders Off Florida Porch Lights').closest('section');
    const upcomingEl = screen.getByText('Your upcoming visits').closest('section');

    expect(summaryEl).toBeTruthy();
    expect(reviewEl).toBeTruthy();
    expect(techNoteEl).toBeTruthy();
    expect(blogEl).toBeTruthy();
    expect(upcomingEl).toBeTruthy();

    const follows = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(summaryEl, reviewEl)).toBe(true);
    expect(follows(reviewEl, productsHeading)).toBe(true);
    expect(follows(productsHeading, techNoteEl)).toBe(true);
    expect(follows(techNoteEl, blogEl)).toBe(true);
    expect(follows(blogEl, upcomingEl)).toBe(true);

    // primaryMove ("Your Next Step") is suppressed when A note from Adam already delivers the tip
    expect(screen.queryByText(/Your Next Step/i)).toBeNull();
  });

  it('keeps primaryMove visible when techNote covers an unrelated topic, and preserves nextAppointment fallback when plan/upcoming cards are absent', async () => {
    renderPestReport({
      planSummary: null,
      upcomingVisitsCard: null,
      nextAppointment: { scheduledDate: '2027-03-19', windowStart: '09:00:00', windowEnd: '10:00:00' },
      techNote: {
        technicianFirstName: 'Adam',
        tips: [{ id: 'porch_led', copy: 'Swap bright white porch bulbs for warm yellow LED.' }],
      },
      pestReportV2: {
        ...structuredClone(pestReportV2.pestReportV2),
        primaryMove: {
          title: 'Trim shrubs off the siding',
          why: 'Touching branches give ants a bridge across the barrier.',
          impact: 'Keeps perimeter protection stronger between visits.',
          dueLabel: 'Before next service',
        },
      },
    });
    expect(await screen.findByText('Trim shrubs off the siding')).toBeTruthy();
    expect(document.getElementById('tech-note')).toBeTruthy();
    expect(document.getElementById('service-status').textContent).toContain('Next service:');
  });
});
