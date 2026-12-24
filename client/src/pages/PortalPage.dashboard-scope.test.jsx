// @vitest-environment jsdom
// Home under the saved-property scope: the protection score and the local
// alerts describe the PRIMARY address (customer-keyed reads, the primary's
// ZIP). Under a NON-primary selection they are withheld behind a notice
// (uncapped codex #4207 r1t P1); under the primary they render as today.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nativeState = vi.hoisted(() => ({ enabled: false }));
vi.mock('../native/platform', () => ({
  isNativeApp: () => nativeState.enabled,
  nativePlatform: () => (nativeState.enabled ? 'ios' : 'web'),
}));

vi.mock('../utils/api', () => {
  const target = {};
  const proxy = new Proxy(target, {
    get: (obj, prop) => {
      if (typeof prop !== 'string') return obj[prop];
      if (!(prop in obj)) obj[prop] = vi.fn(() => new Promise(() => {}));
      return obj[prop];
    },
    set: (obj, prop, value) => { obj[prop] = value; return true; },
  });
  return { default: proxy };
});

import api from '../utils/api';
import { DashboardTab } from './PortalPage';

const customer = { id: 'cust-1', firstName: 'Pat', lastName: 'Customer', phone: '9415551234', email: 'pat@example.com', tier: 'Silver', monthlyRate: 89, property: {} };
const primary = { id: 'cust-1:pa', key: 'cust-1:pa', customerId: 'cust-1', propertyId: 'pa', isPrimaryProperty: true, isPrimaryProfile: true, address: { line1: '1200 Palm Row Ct', city: 'Parrish', state: 'FL', zip: '34219' } };
const secondary = { id: 'cust-1:pb', key: 'cust-1:pb', customerId: 'cust-1', propertyId: 'pb', isPrimaryProperty: false, isPrimaryProfile: false, address: { line1: '418 Oak Ave', city: 'Bradenton', state: 'FL', zip: '34205' } };
const BrowserURL = globalThis.URL;

beforeEach(() => {
  nativeState.enabled = false;
  vi.clearAllMocks();
  vi.stubGlobal('URL', class extends BrowserURL {
    static createObjectURL = vi.fn(() => 'blob:dashboard-report');
    static revokeObjectURL = vi.fn();
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  api.getNextService.mockResolvedValue({ next: null });
  api.getServices.mockResolvedValue({ services: [] });
  api.getGoogleReviewCard.mockResolvedValue({ card: null });
  api.getTodayTracker.mockResolvedValue({ tracker: null });
  api.getActiveTracker.mockResolvedValue({ tracker: null });
  api.getPropertyPreferences.mockResolvedValue({ preferences: {} });
  api.getWeather.mockResolvedValue(null);
  // The hooks adopt a payload only when the server says it is available.
  api.getPropertyAlerts.mockResolvedValue({ available: true, alerts: [{ ruleKey: 'rain', title: 'Heavy rain expected', body: 'Skip watering this week.' }] });
  api.getPropertyScore.mockResolvedValue({ available: false });
  api.getPropertyRecommendations.mockResolvedValue({ available: false });
});
afterEach(() => cleanup());

describe('Home under a saved-property selection', () => {
  // The Google review card is a per-house read: a card served under
  // another house than Home shows (the echo disagrees) is dropped and the
  // selection re-read (GitHub codex #4207 r11 P2).
  it('drops a review card echoed under another house and re-reads the selection', async () => {
    const refresh = vi.fn();
    api.getGoogleReviewCard.mockResolvedValue({ card: { serviceRecordId: 'rec-1', serviceType: 'Quarterly Pest Control', technicianName: null, reviewLink: 'https://g.page/r/test/review', officeName: 'Bradenton' }, propertyScope: { enabled: true, propertyId: 'pa', closed: false } });
    render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pb" onSwitchTab={() => {}} onOpenPlanService={() => {}} onSavedScopeUnavailable={refresh} />);
    await waitFor(() => expect(api.getGoogleReviewCard).toHaveBeenCalled());
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(screen.queryByText('Visit Feedback')).not.toBeInTheDocument();
  });
  it('shows the review card when the echo matches the shown house', async () => {
    api.getGoogleReviewCard.mockResolvedValue({ card: { serviceRecordId: 'rec-1', serviceType: 'Quarterly Pest Control', technicianName: null, reviewLink: 'https://g.page/r/test/review', officeName: 'Bradenton' }, propertyScope: { enabled: true, propertyId: 'pb', closed: false } });
    render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pb" onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(await screen.findByText('Visit Feedback')).toBeInTheDocument();
  });
  it('PRIMARY house: the local alerts card renders and Home asks for the selected house\'s last visit', async () => {
    render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pa" onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(await screen.findByText('Property Alerts')).toBeInTheDocument();
    expect(screen.queryByTestId('home-primary-facts-notice')).not.toBeInTheDocument();
    await waitFor(() => expect(api.getServices).toHaveBeenCalledWith({ limit: 1, propertyScoped: 1 }));
  });
  it('SECONDARY house: the score and the alerts are withheld behind the primary-address notice', async () => {
    render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pb" onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(await screen.findByTestId('home-primary-facts-notice')).toBeInTheDocument();
    await waitFor(() => expect(api.getPropertyAlerts).toHaveBeenCalled());
    expect(screen.queryByText('Property Alerts')).not.toBeInTheDocument();
    expect(screen.queryByText('What to watch this week')).not.toBeInTheDocument();
  });

  it('Last Visit follows the echo: a read the server scoped to ANOTHER house is withheld and the list is re-read; a matching echo renders the card', async () => {
    const visit = {
      id: 'svc-9', type: 'Quarterly Pest Control', date: '2026-09-01', status: 'completed',
      homeSummary: 'Reviewed closeout for this home.', notes: 'Unabridged project recommendations.', technician_notes: 'raw internal note',
      reportUrl: '/report/report-9', reportAvailable: true,
    };
    const refresh = vi.fn();
    // The selected secondary was retired: the server fell back to the primary.
    api.getServices.mockResolvedValue({ services: [visit], propertyScope: { enabled: true, propertyId: 'pa', closed: false } });
    const view = render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pb" onSwitchTab={() => {}} onOpenPlanService={() => {}} onSavedScopeUnavailable={refresh} />);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(screen.queryByText('Last Visit')).not.toBeInTheDocument();
    view.unmount();
    api.getServices.mockResolvedValue({ services: [visit], propertyScope: { enabled: true, propertyId: 'pb', closed: false } });
    render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pb" onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(await screen.findByText('Last Visit')).toBeInTheDocument();
    expect(screen.getByText('Reviewed closeout for this home.')).toBeInTheDocument();
    expect(screen.queryByText('raw internal note')).not.toBeInTheDocument();
    expect(screen.queryByText('Unabridged project recommendations.')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View service report' })).toHaveAttribute('href', '/report/report-9?source=portal_home');
    expect(screen.queryByText(/Open Visits/i)).not.toBeInTheDocument();
  });

  it('renders its authenticated PDF fallback in a native preview', async () => {
    nativeState.enabled = true;
    api.getServices.mockResolvedValue({
      services: [{ id: 'svc-pdf', type: 'Quarterly Pest Control', date: '2026-09-01', status: 'completed', reportAvailable: true }],
      propertyScope: { enabled: true, propertyId: 'pb', closed: false },
    });
    api.getServiceReportUrl.mockReturnValue('/api/documents/service-report/svc-pdf');
    api.fetchRaw.mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/pdf' },
      blob: async () => new Blob(['report'], { type: 'application/pdf' }),
    });
    render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pb" onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'View service report' }));
    expect(await screen.findByRole('dialog', { name: 'Service report' })).toBeInTheDocument();
    expect(api.fetchRaw).toHaveBeenCalledWith(expect.stringContaining('/api/documents/service-report/svc-pdf'));
  });

  it('a selection with NO listed entry (the list read failed while /auth/me resolved a house) withholds the primary\'s facts until confirmed (uncapped codex r1x P1); profile mode shows them', async () => {
    render(<DashboardTab customer={customer} properties={[]} activePropertyId="cust-1:pb" selectedProperty={{ key: 'cust-1:pb', customerId: 'cust-1', propertyId: 'pb' }} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(await screen.findByTestId('home-primary-facts-notice')).toBeInTheDocument();
    expect(screen.queryByText('Property Alerts')).not.toBeInTheDocument();
    cleanup();
    render(<DashboardTab customer={customer} properties={[]} activePropertyId="cust-1" onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(await screen.findByText('Property Alerts')).toBeInTheDocument();
    expect(screen.queryByTestId('home-primary-facts-notice')).not.toBeInTheDocument();
  });
  // App property scope (PR 4): the lawn teaser shows under a SECONDARY house
  // only when the server resolved the lawn read to that house (echo).
  it('shows the lawn teaser under a secondary house when the lawn read echoes it', async () => {
    api.getLawnHealth.mockResolvedValue({ hasLawnCare: true, scores: null, initialScores: null, latestVisit: { assessmentDate: '2026-12-10' }, photos: [], propertyScope: { enabled: true, propertyId: 'pb', closed: false } });
    render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pb" onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    // The notice renders with the "lawn health" wording until the lawn read
    // resolves, so wait for the echoed scope to drop it rather than asserting
    // the moment the element exists.
    await waitFor(() => expect(api.getLawnHealth).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('home-primary-facts-notice')).toHaveTextContent('Your protection score and local alerts'));
    expect(screen.getByTestId('home-primary-facts-notice')).not.toHaveTextContent('lawn health');
    expect(screen.getByText('Last checked Dec 10, 2026')).toBeInTheDocument();
  });
  it('withholds the lawn teaser and re-reads the list when the lawn echo names ANOTHER house', async () => {
    const refresh = vi.fn();
    api.getLawnHealth.mockResolvedValue({ hasLawnCare: true, scores: null, initialScores: null, latestVisit: { assessmentDate: '2026-12-10' }, photos: [], propertyScope: { enabled: true, propertyId: 'pa', closed: false } });
    render(<DashboardTab customer={customer} properties={[primary, secondary]} activePropertyId="cust-1:pb" onSwitchTab={() => {}} onOpenPlanService={() => {}} onSavedScopeUnavailable={refresh} />);
    await waitFor(() => expect(api.getLawnHealth).toHaveBeenCalled());
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(screen.getByTestId('home-primary-facts-notice')).toHaveTextContent('lawn health');
  });
});
