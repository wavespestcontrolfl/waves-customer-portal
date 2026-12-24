// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VisitBriefPanel from './VisitBriefPanel';
import TechFieldVisit from './TechFieldVisit';
// Reads its own facts (CustomerInfoCard.test.jsx); here it would only add to the request counts.
const infoCard = vi.hoisted(() => ({ props: null }));
vi.mock('../../components/visit/CustomerInfoCard', () => ({ default: (props) => { infoCard.props = props; return null; } }));

// The call-notes box makes its own read; these tests count and order the panel's other requests (BeforeYouGoBox.test.jsx covers it).
vi.mock('../../components/schedule/BeforeYouGoBox', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const BASE_SERVICE = {
  id: 'svc-1',
  status: 'confirmed',
  customerName: 'Pat Sample',
  customerPhone: '(941) 555-0100',
  address: '123 Palm Ave, Bradenton, FL 34205',
  serviceType: 'Quarterly Pest Control',
  billingLane: { prediction: { kind: 'invoice', amount: 95 } },
};

const stopOf = (...services) => ({
  key: `row:${services[0].id}`,
  isVisit: services.length > 1,
  services,
  primary: services[0],
  liveCount: services.length,
});

const detailFor = (byService, status = 'ready') => ({ status, byService });

function SelectedVisit({ error = '', request }) {
  const [busy, setBusy] = React.useState(false);
  const stop = stopOf(BASE_SERVICE);
  return <TechFieldVisit stop={stop} error={error} busy={busy} enRouteState={{}} onSiteState={{}}>
    <VisitBriefPanel stop={stop} detail={detailFor({})} request={request} onBusyChange={setBusy}
      techLine={{ line: { formatted: '(941) 555-0100' }, canCall: true }} />
  </TechFieldVisit>;
}

const LINKED_ESTIMATE = {
  linked: true,
  estimateId: 'est-1',
  estimateSlug: 'EST-2026-0254',
  quotedTotal: 450,
  lines: [
    { name: 'Quarterly Pest Control', cadence: 'quarterly', perApplicationPrice: 115 },
    { name: 'Mosquito — WaveGuard Silver', cadence: 'monthly', monthlyPrice: 89 },
  ],
  deposit: { required: false, paid: 100, creditRemaining: 40, payerBilled: false },
  payment: { billingTerm: 'per_service', annualPrepay: false },
};

describe('VisitBriefPanel', () => {
  it.each(['WaveGuard Lawn Care', 'Tree & Shrub Care'])('opens the shared map from a %s visit', async serviceType => {
    const request = vi.fn().mockResolvedValue({ version: 'map-v1', map: null });
    const scheduled = { ...BASE_SERVICE, serviceType, propertyId: 'p1' };
    const sibling = { ...scheduled, id: 'svc-2', serviceType: 'Tree & Shrub Care' };
    render(<VisitBriefPanel stop={stopOf(scheduled, sibling)} detail={detailFor({})} request={request} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open fertilizer map' }));
    expect(await screen.findByRole('button', { name: 'Row 1, column 1, Unmapped' })).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith('/admin/schedule/svc-1/property-areas/fertilizer-map');
  });
  it.each(['sms', 'call'])('keeps pending %s state through route failure and retry', async (action) => {
    vi.useFakeTimers();
    let finish;
    const request = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { rerender } = render(<SelectedVisit request={request} />);
    const panel = screen.getByTestId('visit-brief-panel');
    if (action === 'sms') {
      fireEvent.click(screen.getByRole('button', { name: /Text/ }));
      fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Pending fixture message' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });
    } else {
      fireEvent.click(screen.getByRole('button', { name: /Call/ }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Call now' })); });
    }

    rerender(<SelectedVisit request={request} error="Route connection unavailable" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Route connection unavailable');
    expect(panel).toBeInTheDocument();
    expect(panel).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'En route' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Photos/ })).not.toBeInTheDocument();

    rerender(<SelectedVisit request={request} />);
    expect(screen.getByTestId('visit-brief-panel')).toBe(panel);
    if (action === 'sms') expect(screen.getByLabelText('Message')).toHaveValue('Pending fixture message');
    const pendingButton = screen.getByRole('button', { name: action === 'sms' ? 'Sending…' : /Calling…/ });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    expect(request).toHaveBeenCalledTimes(1);

    rerender(<SelectedVisit request={request} error="Route connection unavailable" />);
    await act(async () => { finish({ success: true }); });
    if (action === 'call') {
      expect(panel).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled();
      await act(async () => { vi.advanceTimersByTime(45000); });
    }
    expect(panel).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Today' })).toBeEnabled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('renders the three distinct money labels from the linked estimate + prediction', () => {
    render(
      <VisitBriefPanel
        stop={stopOf({ ...BASE_SERVICE, prepaidAmount: 50, prepaidMethod: 'card' })}
        detail={detailFor({ 'svc-1': { estimate: LINKED_ESTIMATE, brief: { brief: null } } })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText('Quoted:')).toBeInTheDocument();
    // Unit-aware terms, never the blended monthly+one-time number.
    expect(screen.getByText('$115/application + $89/mo')).toBeInTheDocument();
    expect(screen.getByText('Paid · prepaid:')).toBeInTheDocument();
    expect(screen.getByText('Prepaid $50 (card)')).toBeInTheDocument();
    expect(screen.getByText('Amount due today:')).toBeInTheDocument();
    expect(screen.getByText('Collect $95 today')).toBeInTheDocument();
    expect(screen.getByText(/\$115 \/application/)).toBeInTheDocument();
    expect(screen.getByText(/\$89 \/mo/)).toBeInTheDocument();
    expect(screen.getByText(/Deposit paid \$100 · \$40 credit remaining/)).toBeInTheDocument();
  });

  it('reads the brief again when the Customer info card changes what is on file', () => {
    const onRetry = vi.fn();
    render(
      <VisitBriefPanel
        stop={stopOf({ ...BASE_SERVICE, customer_id: 'cust-1' })} detail={detailFor({})} request={vi.fn(async () => ({}))}
        onRetry={onRetry} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(infoCard.props).toMatchObject({ serviceId: 'svc-1', customerId: 'cust-1' });
    infoCard.props.onChanged();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('unlinked estimate shows NO Quoted row — never a catalog price', () => {
    render(
      <VisitBriefPanel
        stop={stopOf(BASE_SERVICE)}
        detail={detailFor({ 'svc-1': { estimate: { linked: false }, brief: { brief: null } } })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Quoted/)).not.toBeInTheDocument();
    expect(screen.getByText('Collect $95 today')).toBeInTheDocument();
  });

  it('tap-to-call and tap-to-text anchors carry sanitized hrefs; hidden without a phone', () => {
    const { unmount } = render(
      <VisitBriefPanel
        stop={stopOf(BASE_SERVICE)} detail={detailFor({})}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText('Call').closest('a')).toHaveAttribute('href', 'tel:9415550100');
    expect(screen.getByText('Text').closest('a')).toHaveAttribute('href', 'sms:9415550100');
    unmount();
    render(
      <VisitBriefPanel
        stop={stopOf({ ...BASE_SERVICE, customerPhone: null })}
        detail={detailFor({})}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.queryByText('Call')).not.toBeInTheDocument();
    expect(screen.queryByText('Text')).not.toBeInTheDocument();
    expect(screen.queryByText('Navigate')).not.toBeInTheDocument();
  });

  it('gate codes render only when the brief response carries facts (or a served brief)', () => {
    const facts = {
      access: {
        codes: { neighborhoodGate: '9911', propertyGate: null, garage: null, lockbox: null },
        pets: 'Two dogs in the back yard',
        alerts: [],
      },
      last_visit: { date: '2026-07-14', type: 'Quarterly Pest Control', products: [{ name: 'Talstar P' }, { name: 'Taurus SC' }] },
    };
    const { unmount } = render(
      <VisitBriefPanel
        stop={stopOf(BASE_SERVICE)}
        detail={detailFor({ 'svc-1': { brief: { brief: null, facts } } })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText('Neighborhood gate:')).toBeInTheDocument();
    expect(screen.getByText('9911')).toBeInTheDocument();
    expect(screen.getByText(/Two dogs in the back yard/)).toBeInTheDocument();
    expect(screen.getByText(/Talstar P, Taurus SC/)).toBeInTheDocument();
    unmount();
    // Degraded: no facts, no day-row alerts → the Access section vanishes
    // silently (no placeholder).
    render(
      <VisitBriefPanel
        stop={stopOf(BASE_SERVICE)}
        detail={detailFor({ 'svc-1': { brief: { brief: null } } })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.queryByText('Access')).not.toBeInTheDocument();
    expect(screen.queryByText('Neighborhood gate:')).not.toBeInTheDocument();
  });

  it('shows an exact access duplicate once and preserves distinct notes and chemical alerts', () => {
    const stop = stopOf({ ...BASE_SERVICE, propertyAlerts: [
      { type: 'access', text: 'Use the side entrance' },
      { type: 'chemical', text: 'Separate chemical warning' },
    ] });
    const panel = (accessNotes) => <VisitBriefPanel stop={stop} detail={detailFor({
      'svc-1': { brief: { facts: { access: { accessNotes, parkingNotes: 'Park by the shed' } } } },
    })} />;
    const { rerender } = render(panel('Use the side entrance'));
    expect(screen.getAllByText('Use the side entrance')).toHaveLength(1);
    expect(screen.getByText('Separate chemical warning')).toBeInTheDocument();
    expect(screen.getByText('Park by the shed')).toBeInTheDocument();
    rerender(panel('Use the side entrance after noon'));
    expect(screen.getByText('Use the side entrance')).toBeInTheDocument();
    expect(screen.getByText('Use the side entrance after noon')).toBeInTheDocument();
  });

  it('day-row property alerts render even with no brief data at all', () => {
    render(
      <VisitBriefPanel
        stop={stopOf({ ...BASE_SERVICE, propertyAlerts: [{ type: 'chemical', text: 'Chemical sensitivity — no interior spray' }] })}
        detail={undefined}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText('Chemical sensitivity — no interior spray')).toBeInTheDocument();
  });

  describe('neighborhood gate codes from the visit', () => {
    const gateStop = (alert = {}) => stopOf({
      ...BASE_SERVICE,
      neighborhoodGateActions: true,
      propertyAlerts: [{ type: 'gate', text: 'Gate: 4242 (neighborhood)', neighborhoodEntryId: 'entry-1', neighborhoodEntryCode: '4242', reportedWrong: false, ...alert }],
    });
    const panel = (stop, props = {}) => render(
      <VisitBriefPanel stop={stop} detail={undefined} onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()} {...props} />,
    );

    it('keeps reportable codes next to their controls when the visit already shows the alerts', () => {
      const stop = gateStop();
      stop.primary.propertyAlerts.push('Use side entrance');
      panel(stop, { leadAlertsShown: true, request: vi.fn() });
      expect(screen.queryByText('Use side entrance')).not.toBeInTheDocument();
      expect(screen.getByText('Gate: 4242 (neighborhood)')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Wrong code' })).toBeEnabled();
    });

    it('Wrong code asks first, reports the entry through the visit and refreshes the route', async () => {
      const request = vi.fn().mockResolvedValue({ id: 'entry-1', status: 'needs_confirm' });
      const onGateChanged = vi.fn();
      panel(gateStop(), { request, onGateChanged });
      fireEvent.click(screen.getByRole('button', { name: 'Wrong code' }));
      expect(await screen.findByText(/Report "Gate: 4242 \(neighborhood\)" as not working/)).toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
      expect(request).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Wrong code' }));
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Report wrong' })); });
      expect(request).toHaveBeenCalledWith(
        '/admin/neighborhood-access/visits/svc-1/entries/entry-1/wrong',
        { method: 'POST', body: '{"code":"4242"}' },
      );
      expect(onGateChanged).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent('Reported. The office will check that code.');
    });

    it('a code the office changed meanwhile is refused and the route refreshes', async () => {
      const request = vi.fn().mockRejectedValue(Object.assign(new Error('That code was changed. Check your route for the new one.'), { status: 409, code: 'entry_changed' }));
      const onGateChanged = vi.fn();
      panel(gateStop(), { request, onGateChanged });
      fireEvent.click(screen.getByRole('button', { name: 'Wrong code' }));
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Report wrong' })); });
      expect(screen.getByRole('alert')).toHaveTextContent('That code was changed');
      expect(onGateChanged).toHaveBeenCalledTimes(1);
    });

    it('a code reported from another stop can still be reported from this one', () => {
      panel(gateStop({ reportedWrong: true }), { request: vi.fn() });
      expect(screen.getByRole('button', { name: 'Wrong code' })).toBeInTheDocument();
    });

    it('a code already reported from this stop shows that instead of the button', () => {
      panel(gateStop({ reportedWrong: true, failedHere: true }), { request: vi.fn() });
      expect(screen.getByText('Reported wrong')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Wrong code' })).not.toBeInTheDocument();
    });

    it('Add gate code posts the typed code and shows the server\'s refusal inline', async () => {
      const request = vi.fn()
        .mockRejectedValueOnce(new Error('A keypad code is 3 to 8 digits, with an optional leading or trailing # or *'))
        .mockResolvedValue({ id: 'entry-2', status: 'active' });
      const onGateChanged = vi.fn();
      panel(gateStop(), { request, onGateChanged });
      fireEvent.click(screen.getByRole('button', { name: 'Add gate code' }));
      fireEvent.change(screen.getByLabelText('Neighborhood gate code'), { target: { value: ' 12 ' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      expect(request).toHaveBeenCalledWith('/admin/neighborhood-access/visits/svc-1/entries', { method: 'POST', body: '{"code":"12"}' });
      expect(screen.getByRole('alert')).toHaveTextContent('A keypad code is 3 to 8 digits');
      expect(onGateChanged).not.toHaveBeenCalled();
      fireEvent.change(screen.getByLabelText('Neighborhood gate code'), { target: { value: '5150' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      expect(onGateChanged).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent("Saved to this neighborhood's gate codes.");
      expect(screen.queryByLabelText('Neighborhood gate code')).not.toBeInTheDocument();
    });

    it('a stop with no neighborhood and no alerts still offers nothing; a marked stop offers Add with no alerts', () => {
      const { unmount } = panel(stopOf(BASE_SERVICE), { request: vi.fn() });
      expect(screen.queryByText('Access')).not.toBeInTheDocument();
      unmount();
      panel(stopOf({ ...BASE_SERVICE, neighborhoodGateActions: true }), { request: vi.fn() });
      expect(screen.getByRole('button', { name: 'Add gate code' })).toBeInTheDocument();
    });

    it('without the stop mark (gate off) a neighborhood code line has no controls', () => {
      panel(stopOf({ ...BASE_SERVICE, propertyAlerts: [{ type: 'gate', text: 'Gate: 4242 (neighborhood)' }] }), { request: vi.fn() });
      expect(screen.getByText('Gate: 4242 (neighborhood)')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Wrong code' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Add gate code' })).not.toBeInTheDocument();
    });
  });

  it('shows the retry row only when every detail fetch failed', () => {
    const onRetry = vi.fn();
    render(
      <VisitBriefPanel
        stop={stopOf(BASE_SERVICE)} detail={detailFor({}, 'error')}
        onRetry={onRetry} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText(/retry/i));
    expect(onRetry).toHaveBeenCalled();
  });

  it('last-visit fallback uses ONLY the line-scoped day-row fields', () => {
    render(
      <VisitBriefPanel
        stop={stopOf({
          ...BASE_SERVICE,
          lastServiceDate: '2026-08-20',
          lastServiceType: 'Quarterly Pest Control',
          lastServiceNotes: 'Pest visit notes',
          lastLineServiceDate: '2026-06-02',
          lastLineServiceType: 'Lawn Care Service',
          lastLineServiceNotes: 'Fertilized front turf',
        })}
        detail={detailFor({})}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText(/2026-06-02 · Lawn Care Service/)).toBeInTheDocument();
    expect(screen.getByText('Fertilized front turf')).toBeInTheDocument();
    expect(screen.queryByText(/2026-08-20/)).not.toBeInTheDocument();
    expect(screen.queryByText('Pest visit notes')).not.toBeInTheDocument();
  });

  it('renders the WDO pre-inspection schema instead of dropping it', () => {
    render(
      <VisitBriefPanel
        stop={stopOf(BASE_SERVICE)}
        detail={detailFor({
          'svc-1': {
            brief: {
              brief: {
                risk_score: 'High',
                risk_reason: '1968 slab home near mapped activity',
                top_3_priorities: ['Probe garage sill plate'],
                top_3_unknowns: ['Crawlspace access'],
                homeowner_questions: ['Any past termite treatment?'],
              },
              type: 'wdo_inspection',
              facts: {
                access: { codes: { neighborhoodGate: null, propertyGate: '4482', garage: null, lockbox: null }, alerts: [] },
                last_visit: null,
              },
            },
          },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText(/Risk: High/)).toBeInTheDocument();
    expect(screen.getByText('• Probe garage sill plate')).toBeInTheDocument();
    expect(screen.getByText('• Crawlspace access')).toBeInTheDocument();
    expect(screen.getByText('• Any past termite treatment?')).toBeInTheDocument();
    expect(screen.getByText('4482')).toBeInTheDocument();
  });

  it('grouped stop renders money per member — a prepaid primary does not hide a sibling due', () => {
    const primary = {
      ...BASE_SERVICE, id: 'svc-1', serviceType: 'Quarterly Pest Control',
      billingLane: { prediction: { kind: 'prepaid', amount: 0 } },
    };
    const sibling = {
      ...BASE_SERVICE, id: 'svc-2', serviceType: 'Lawn Care Service',
      billingLane: { prediction: { kind: 'invoice', amount: 60 } },
    };
    render(
      <VisitBriefPanel
        stop={{ key: 'visit:v1', isVisit: true, services: [primary, sibling], primary, liveCount: 2 }}
        detail={detailFor({})}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText('Prepaid — nothing to collect')).toBeInTheDocument();
    expect(screen.getByText('Collect $60 today')).toBeInTheDocument();
  });

  it('falls back to the cached brief\'s access when facts carry access: null (prefs outage)', () => {
    render(
      <VisitBriefPanel
        stop={stopOf(BASE_SERVICE)}
        detail={detailFor({
          'svc-1': {
            brief: {
              brief: {
                access: { codes: { neighborhoodGate: '9911', propertyGate: null, garage: null, lockbox: null }, alerts: [] },
                last_visit: null,
              },
              type: 'visit_brief_v1',
              facts: { access: null, last_visit: null },
            },
          },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText('9911')).toBeInTheDocument();
  });

  it('service-scoped deposit posture renders per member, never deduped with a shared estimate', () => {
    const primary = { ...BASE_SERVICE, id: 'svc-1', serviceType: 'Quarterly Pest Control', billingLane: null };
    const sibling = { ...BASE_SERVICE, id: 'svc-2', serviceType: 'Lawn Care Service', billingLane: null };
    const stop = { key: 'visit:v1', isVisit: true, services: [primary, sibling], primary, liveCount: 2 };
    render(
      <VisitBriefPanel
        stop={stop}
        detail={detailFor({
          'svc-1': { estimate: { ...LINKED_ESTIMATE, deposit: { payerBilled: false, paid: 100, creditRemaining: 0 } } },
          // Same estimate id, but THIS member bills to a payer.
          'svc-2': { estimate: { ...LINKED_ESTIMATE, deposit: { payerBilled: true } } },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    // Shared quote lines render once…
    expect(screen.getAllByText('Quoted · EST-2026-0254')).toHaveLength(1);
    // …but each member keeps its own billing posture.
    expect(screen.getByText(/Deposit paid \$100/)).toBeInTheDocument();
    expect(screen.getByText('Bills to a payer — do not collect from the homeowner.')).toBeInTheDocument();
  });

  it('grouped stop renders each member\'s own estimate and history; one shared estimate renders once', () => {
    const primary = { ...BASE_SERVICE, id: 'svc-1', serviceType: 'Quarterly Pest Control', billingLane: null };
    const sibling = { ...BASE_SERVICE, id: 'svc-2', serviceType: 'Lawn Care Service', billingLane: null };
    const stop = { key: 'visit:v1', isVisit: true, services: [primary, sibling], primary, liveCount: 2 };
    const siblingEstimate = {
      linked: true, estimateId: 'est-2', estimateSlug: 'EST-2026-0301', quotedTotal: 720,
      lines: [{ name: 'Lawn Care Program', monthlyPrice: 60 }], deposit: null, payment: null,
    };
    const { unmount } = render(
      <VisitBriefPanel
        stop={stop}
        detail={detailFor({
          'svc-1': {
            estimate: LINKED_ESTIMATE,
            brief: { brief: null, facts: { access: null, last_visit: { date: '2026-06-02', type: 'Quarterly Pest Control', products: [{ name: 'Talstar P' }] } } },
          },
          'svc-2': {
            estimate: siblingEstimate,
            brief: { brief: null, facts: { access: null, last_visit: { date: '2026-05-19', type: 'Lawn Care Service', products: [{ name: 'Prodiamine' }] } } },
          },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    // Both estimates render their own Quoted sections…
    expect(screen.getByText('Quoted · EST-2026-0254')).toBeInTheDocument();
    expect(screen.getByText('Quoted · EST-2026-0301')).toBeInTheDocument();
    // …and no single headline Quoted total (two distinct estimates).
    expect(screen.queryByText('Quoted:')).not.toBeInTheDocument();
    // Each member's line-scoped history renders.
    expect(screen.getByText(/Talstar P/)).toBeInTheDocument();
    expect(screen.getByText(/Prodiamine/)).toBeInTheDocument();
    unmount();
    // Same estimate on both members → rendered once.
    render(
      <VisitBriefPanel
        stop={stop}
        detail={detailFor({
          'svc-1': { estimate: LINKED_ESTIMATE, brief: { brief: null } },
          'svc-2': { estimate: LINKED_ESTIMATE, brief: { brief: null } },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getAllByText('Quoted · EST-2026-0254')).toHaveLength(1);
    expect(screen.getByText('Quoted:')).toBeInTheDocument();
  });

  it('renders the served brief\'s guidance: scope, context, and lawn fixed-vs-conditional products', () => {
    render(
      <VisitBriefPanel
        stop={stopOf({ ...BASE_SERVICE, serviceType: 'Lawn Care Service' })}
        detail={detailFor({
          'svc-1': {
            brief: {
              brief: {
                open_scope: 'Booked from accepted estimate (Silver tier).',
                customer_context: 'Customer asked about brown patches near the driveway.',
                priorities: ['Walk the west fence line first'],
                watch_items: ['Sprinkler head cracked near bed 2'],
                last_visit: null,
                access: null,
                product_guidance: {
                  source: 'lawn_protocol_window',
                  available: true,
                  window: { title: 'August — Summer stress window', goal: 'Fungus prevention and stress recovery' },
                  protocol_gates: [{ title: 'Blackout ordinance', ruleText: 'No fertilizer before Sep 30 in Sarasota County' }],
                  products: [{ name: 'Headway G', ratePer1000: 3, rateUnit: 'lb', role: 'fungicide' }],
                  conditional_products: [
                    { name: 'Dylox 420', trigger: 'visible grub damage', conditional: true },
                    { name: 'Hydretain Liquid', conditional: true, gates: { premiumTier: true, maxTempF: 90 } },
                  ],
                },
              },
              type: 'visit_brief_v1',
            },
          },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText('Visit guidance')).toBeInTheDocument();
    expect(screen.getByText('Booked from accepted estimate (Silver tier).')).toBeInTheDocument();
    expect(screen.getByText('Customer asked about brown patches near the driveway.')).toBeInTheDocument();
    expect(screen.getByText(/August — Summer stress window/)).toBeInTheDocument();
    expect(screen.getByText(/Blackout ordinance — No fertilizer before Sep 30/)).toBeInTheDocument();
    expect(screen.getByText('• Headway G · 3 lb/1000 sq ft · fungicide')).toBeInTheDocument();
    expect(screen.getByText('• Dylox 420 — conditional: visible grub damage')).toBeInTheDocument();
    // Structured gates without a trigger still explain the condition.
    expect(screen.getByText('• Hydretain Liquid — conditional: premium plan only; skip above 90°F')).toBeInTheDocument();
    // priorities/watch_items are THIS visit's guidance — they live here,
    // not under a Last visit heading (the section is absent entirely).
    expect(screen.getByText('• Walk the west fence line first')).toBeInTheDocument();
    expect(screen.getByText('• Sprinkler head cracked near bed 2')).toBeInTheDocument();
    expect(screen.queryByText('Last visit')).not.toBeInTheDocument();
  });

  it('shows a product the city holds back as a warning with the hold text, never as a dosed product', () => {
    const message = 'LESCO Nutra-TECH T&O Micronutrient Package: North Port holds this product from June to September until the city confirms. The plan holds it back; do not apply it at this visit.';
    render(
      <VisitBriefPanel
        stop={stopOf({ ...BASE_SERVICE, serviceType: 'Lawn Care Service' })}
        detail={detailFor({
          'svc-1': {
            brief: {
              brief: {
                open_scope: null, customer_context: null, priorities: [], watch_items: [], last_visit: null, access: null,
                product_guidance: {
                  source: 'lawn_protocol_window',
                  available: true,
                  window: { title: 'June Nutra-TECH + Pre-Emergent', goal: 'Micronutrients and pre-emergent' },
                  protocol_gates: [],
                  products: [{ name: 'Dimension 2EW', ratePer1000: 0.5, rateUnit: 'fl oz', role: 'pre_emergent' }],
                  conditional_products: [],
                  held_products: [{ name: 'LESCO Nutra-TECH T&O Micronutrient Package', hold: true, message }],
                },
              },
              type: 'visit_brief_v1',
            },
          },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText(`⚠ ${message}`)).toBeInTheDocument();
    expect(screen.queryByText(/Nutra-TECH T&O Micronutrient Package · /)).not.toBeInTheDocument();
    expect(screen.getByText('• Dimension 2EW · 0.5 fl oz/1000 sq ft · pre_emergent')).toBeInTheDocument();
  });

  it('shared-estimate deposit ledger renders ONCE; a dead annual prepay reads as standard billing', () => {
    const primary = { ...BASE_SERVICE, id: 'svc-1', serviceType: 'Quarterly Pest Control', billingLane: null };
    const sibling = { ...BASE_SERVICE, id: 'svc-2', serviceType: 'Lawn Care Service', billingLane: { prediction: { kind: 'invoice', amount: 150 } } };
    const stop = { key: 'visit:v1', isVisit: true, services: [primary, sibling], primary, liveCount: 2 };
    const shared = {
      ...LINKED_ESTIMATE,
      deposit: { payerBilled: false, paid: 100, creditRemaining: 49 },
      // Refunded term: annualPrepay kept as historical context, billingTerm standard.
      payment: { billingTerm: 'standard', annualPrepay: { paid: false, refunded: true, coversThisVisit: false } },
    };
    render(
      <VisitBriefPanel
        stop={stop}
        detail={detailFor({ 'svc-1': { estimate: shared }, 'svc-2': { estimate: shared } })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    // One deposit ledger for one estimate — never repeated per member.
    expect(screen.getAllByText(/Deposit paid \$100 · \$49 credit remaining/)).toHaveLength(1);
    // Dead term: no active-plan claim next to the Collect headline.
    expect(screen.queryByText('Annual prepay plan')).not.toBeInTheDocument();
    expect(screen.getAllByText('Annual prepay refunded — bill normally').length).toBeGreaterThan(0);
    expect(screen.getByText('Collect $150 today')).toBeInTheDocument();
  });

  it('a live annual prepay that does not cover THIS visit says so', () => {
    render(
      <VisitBriefPanel
        stop={stopOf({ ...BASE_SERVICE, billingLane: { prediction: { kind: 'invoice', amount: 95 } } })}
        detail={detailFor({
          'svc-1': {
            estimate: {
              ...LINKED_ESTIMATE,
              payment: { billingTerm: 'prepay_annual', annualPrepay: { paid: true, coversThisVisit: false, refunded: false } },
            },
          },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText(/does not cover this visit/)).toBeInTheDocument();
  });

  it('live facts win over the cached brief\'s last visit; the stale summary is not paired with newer history', () => {
    render(
      <VisitBriefPanel
        stop={stopOf(BASE_SERVICE)}
        detail={detailFor({
          'svc-1': {
            brief: {
              brief: {
                last_visit: { date: '2026-07-14', summary: 'Old cached summary of July visit', products: [{ name: 'Old Product' }] },
              },
              type: 'visit_brief_v1',
              facts: {
                access: null,
                last_visit: { date: '2026-08-20', type: 'Quarterly Pest Control', products: [{ name: 'Talstar P' }] },
              },
            },
          },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText(/2026-08-20 · Quarterly Pest Control/)).toBeInTheDocument();
    expect(screen.queryByText('Old cached summary of July visit')).not.toBeInTheDocument();
    expect(screen.getByText(/Talstar P/)).toBeInTheDocument();
    expect(screen.queryByText(/Old Product/)).not.toBeInTheDocument();
  });

  it('fail-closed lawn guidance renders an explicit warning, never silence', () => {
    render(
      <VisitBriefPanel
        stop={stopOf({ ...BASE_SERVICE, serviceType: 'Lawn Care Service' })}
        detail={detailFor({
          'svc-1': {
            brief: {
              brief: {
                product_guidance: {
                  source: 'lawn_protocol_window',
                  available: false,
                  reason: 'unknown_grass_track',
                  products: [],
                  conditional_products: [],
                },
              },
              type: 'visit_brief_v1',
            },
          },
        })}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText(/No protocol product guidance available \(unknown grass track\)/)).toBeInTheDocument();
  });

  it('grouped Actions rows show each member\'s own status', () => {
    const enRoute = { ...BASE_SERVICE, id: 'svc-1', serviceType: 'Quarterly Pest Control', status: 'en_route', billingLane: null };
    const pending = { ...BASE_SERVICE, id: 'svc-2', serviceType: 'Lawn Care Service', status: 'pending', billingLane: null };
    render(
      <VisitBriefPanel
        stop={{ key: 'visit:v1', isVisit: true, services: [enRoute, pending], primary: enRoute, liveCount: 2 }}
        detail={detailFor({})}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={vi.fn()} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    const pWithText = (re) => (content, el) => el?.tagName === 'P' && re.test(el.textContent || '');
    expect(screen.getByText(pWithText(/Quarterly Pest Control · en route/))).toBeInTheDocument();
    expect(screen.getByText(pWithText(/Lawn Care Service · pending/))).toBeInTheDocument();
  });

  it('keeps a saved combined closeout reachable after the service is completed', () => {
    const service = { ...BASE_SERVICE, status: 'completed', visitId: 'visit',
      visitCloseoutPacket: { id: 'packet', status: 'processing' } };
    const onProject = vi.fn();
    render(<VisitBriefPanel stop={stopOf(service)} detail={detailFor({})} onProject={onProject} />);
    const open = screen.getByRole('button', { name: 'Closeout' });
    expect(open).toBeEnabled();
    fireEvent.click(open);
    expect(onProject).toHaveBeenCalledWith(service);
  });

  it('keeps a recordless completed combined visit actionable without a packet', () => {
    const service = { ...BASE_SERVICE, status: 'completed', visitId: 'visit', visitCloseoutEnabled: true,
      has_service_record: false, visitCloseoutPacket: null };
    const onProject = vi.fn();
    render(<VisitBriefPanel stop={stopOf(service)} detail={detailFor({})} onProject={onProject} />);
    const open = screen.getByRole('button', { name: 'Closeout' });
    expect(open).toBeEnabled();
    fireEvent.click(open);
    expect(onProject).toHaveBeenCalledWith(service);
  });

  it.each(['completed', 'cancelled', 'skipped', 'no_show'])('disables report controls for a %s visit while retaining photos', (status) => {
    const onProject = vi.fn();
    render(<VisitBriefPanel stop={stopOf({ ...BASE_SERVICE, status })} detail={detailFor({})}
      onRetry={vi.fn()} onPhotos={vi.fn()} onProject={onProject} onZone={vi.fn()} onLead={vi.fn()} />);
    const report = screen.getByRole('button', { name: /Report|Completed|Sent|Continue|Closeout/ });
    expect(report).toBeDisabled();
    fireEvent.click(report);
    expect(onProject).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Photos/ })).toBeEnabled();
  });

  // A leftover legacy project on a service-report visit (its profile says it
  // is not project-backed) does not end the visit: Report opens it, as the
  // page routes it (projectReportClosed).
  it.each(['sent', 'closed'])('keeps Report open on a service-report visit with a %s legacy project', (status) => {
    const onProject = vi.fn();
    const service = {
      ...BASE_SERVICE, id: 'svc-legacy', linkedProject: { id: 'p-legacy', status },
      completionProfile: { category: 'lawn_care', serviceKey: 'lawn_care_6week', findingsType: null, projectBacked: false, requiresProject: false },
    };
    render(
      <VisitBriefPanel
        stop={stopOf(service)}
        detail={detailFor({})}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={onProject} onZone={vi.fn()} onLead={vi.fn()}
      />,
    );
    const report = screen.getByRole('button', { name: /^Report$/ });
    expect(report).toBeEnabled();
    fireEvent.click(report);
    expect(onProject).toHaveBeenCalledWith(service);
  });

  it('keeps terminal linked reports disabled and live member reports actionable', () => {
    const onProject = vi.fn();
    const onZone = vi.fn();
    const sent = { ...BASE_SERVICE, id: 'svc-1', linkedProject: { id: 'p1', status: 'sent' } };
    const traceless = { ...BASE_SERVICE, id: 'svc-2', serviceType: 'Rodent Station Check', traceEligible: false };
    render(
      <VisitBriefPanel
        stop={{ key: 'visit:v1', isVisit: true, services: [sent, traceless], primary: sent, liveCount: 2 }}
        detail={detailFor({})}
        onRetry={vi.fn()} onPhotos={vi.fn()} onProject={onProject} onZone={onZone} onLead={vi.fn()}
      />,
    );
    expect(screen.getByText('Sent')).toBeInTheDocument();
    expect(screen.getAllByText('Rodent Station Check').length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText('Trace treatment zone')).toHaveLength(1);
    fireEvent.click(screen.getByText('Sent'));
    expect(screen.getByText('Sent')).toBeDisabled();
    expect(onProject).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Report'));
    expect(onProject).toHaveBeenCalledWith(traceless);
  });
});

describe('VisitBriefPanel consultation outcome action', () => {
  const assessment = { ...BASE_SERVICE, id: 'svc-a', serviceType: 'Waves Assessment', status: 'on_site', billingLane: null };

  it('shows Outcome only on a Waves Assessment and hands it the service', () => {
    const onOutcome = vi.fn();
    render(<VisitBriefPanel stop={stopOf(assessment)} detail={detailFor({})} onProject={vi.fn()} onOutcome={onOutcome} />);
    fireEvent.click(screen.getByRole('button', { name: 'Outcome' }));
    expect(onOutcome).toHaveBeenCalledWith(assessment);
  });

  it('recognizes the catalog key when the display name differs', () => {
    const keyed = { ...assessment, serviceType: 'Free Consultation', completionProfile: { serviceKey: 'lawn_inspection' } };
    render(<VisitBriefPanel stop={stopOf(keyed)} detail={detailFor({})} onProject={vi.fn()} onOutcome={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Outcome' })).toBeInTheDocument();
  });

  it('hides Outcome on other services and on visits that never happened', () => {
    const { unmount } = render(<VisitBriefPanel stop={stopOf(BASE_SERVICE)} detail={detailFor({})} onProject={vi.fn()} onOutcome={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Outcome' })).toBeNull();
    unmount();
    render(<VisitBriefPanel stop={stopOf({ ...assessment, status: 'no_show' })} detail={detailFor({})} onProject={vi.fn()} onOutcome={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Outcome' })).toBeNull();
  });

  it('keeps Outcome on a completed assessment (editable until won)', () => {
    render(<VisitBriefPanel stop={stopOf({ ...assessment, status: 'completed' })} detail={detailFor({})} onProject={vi.fn()} onOutcome={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Outcome' })).toBeInTheDocument();
  });
});

describe('VisitBriefPanel balance due, door payment, and completed access-code scoping', () => {
  it('shows the customer open balance once on the visit card even when today has no separate charge', () => {
    const svc = {
      ...BASE_SERVICE,
      billingLane: { mode: 'monthly_membership', openBalance: 143.75, openInvoiceCount: 1, hasOverdue: true },
    };
    render(<VisitBriefPanel stop={stopOf(svc)} detail={detailFor({})} onProject={vi.fn()} />);
    expect(screen.getByTestId('visit-brief-open-balance')).toHaveTextContent(
      /Open balance:\s*\$143\.75 across 1 unpaid invoice — includes overdue/i,
    );
  });

  it('offers Take payment on an attached open invoice and hands the service + invoice to onTakePayment', () => {
    const onTakePayment = vi.fn();
    const svc = {
      ...BASE_SERVICE,
      status: 'completed',
      checkoutInvoiceId: 'inv-42',
      checkoutInvoiceStatus: 'sent',
      checkoutInvoiceTotal: 129,
      checkoutInvoiceAmountPaid: 29,
      billingLane: null,
    };
    render(<VisitBriefPanel stop={stopOf(svc)} detail={detailFor({})} onProject={vi.fn()} onTakePayment={onTakePayment} />);
    fireEvent.click(screen.getByRole('button', { name: 'Take payment ($100)' }));
    expect(onTakePayment).toHaveBeenCalledWith(svc, expect.objectContaining({ id: 'inv-42', amountDue: 100 }));
  });

  it('does not fetch live access codes for a technician reopening a completed visit', () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'tech-1', role: 'technician' }));
    const request = vi.fn(async () => ({ accessCodes: [] }));
    const completed = { ...BASE_SERVICE, id: 'svc-done', customer_id: 'cust-1', status: 'completed', billingLane: null };
    try {
      render(<VisitBriefPanel stop={stopOf(completed)} detail={detailFor({})} request={request} onProject={vi.fn()} />);
      expect(request).not.toHaveBeenCalledWith('/admin/access-codes/visits/svc-done');
    } finally {
      localStorage.removeItem('waves_admin_user');
    }
  });
});

describe('VisitBriefPanel on-site Waves Assessment Treat-Today toggle', () => {
  it('shows the default-OFF toggle only on an active on_site assessment with an eligible quote and toggles via POST', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ active: true }),
    });
    try {
      const enRouteSvc = {
        ...BASE_SERVICE,
        status: 'en_route',
        onsiteTreatTodayOffer: { estimateId: 'est-tt-1', active: false },
      };
      const { rerender } = render(
        <VisitBriefPanel stop={stopOf(enRouteSvc)} detail={detailFor({})} onProject={vi.fn()} />,
      );
      expect(screen.queryByRole('button', { name: /treat today/i })).toBeNull();

      const onSiteSvc = {
        ...enRouteSvc,
        status: 'on_site',
      };
      rerender(<VisitBriefPanel stop={stopOf(onSiteSvc)} detail={detailFor({})} onProject={vi.fn()} />);
      const btn = screen.getByRole('button', { name: 'Offer treat today' });
      expect(btn).toHaveAttribute('aria-pressed', 'false');

      await act(async () => { fireEvent.click(btn); });
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/admin/schedule/svc-1/onsite-treat-today'),
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ estimateId: 'est-tt-1', enabled: true }) }),
      );
      expect(screen.getByRole('button', { name: 'Treat today: ON' })).toHaveAttribute('aria-pressed', 'true');
    } finally {
      fetchMock.mockRestore();
    }
  });
});
