// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VisitBriefPanel from './VisitBriefPanel';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const stopOf = (service) => ({
  key: `row:${service.id}`,
  isVisit: false,
  services: [service],
  primary: service,
  liveCount: 1,
});

describe('VisitBriefPanel — On-site contact display', () => {
  it('asks for the call notes of each visit still open at the stop, and shows them', async () => {
    const open = { id: 'svc-open', status: 'confirmed', serviceType: 'Pest Control' };
    const done = { id: 'svc-done', status: 'completed', serviceType: 'Lawn Care' };
    const request = vi.fn(async (path) => (path.endsWith('/visit-notes')
      ? { lines: [{ callId: 'c1', key: 'access', label: 'Getting in', text: 'Key is under the blue pot.', saidBy: 'Dana', saidOn: '2026-12-12', state: 'on_visit' }], contact: null, offers: [] }
      : {}));
    render(<VisitBriefPanel stop={{ ...stopOf(open), services: [open, done], liveCount: 2 }} detail={{ status: 'ready', byService: {} }} request={request} />);
    expect(await screen.findByText('Key is under the blue pot.')).toBeInTheDocument();
    await waitFor(() => expect(request.mock.calls.map(([path]) => path).filter((path) => path.endsWith('/visit-notes'))).toEqual(['/admin/schedule/svc-open/visit-notes']));
  });

  it('shows the contact the office just added, and reads the notes again when the route refreshes', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const visit = { id: 'svc-open', status: 'confirmed', serviceType: 'Pest Control' };
    const offer = { callId: 'c1', key: 'contact:ab', label: 'Call to get in', text: '', saidBy: 'Dana', saidOn: '2026-12-12', person: { name: 'Terry Sample', roleLabel: 'Tenant', phone: '(941) 555-0142' } };
    const added = { lines: [], offers: [], contact: null, onSiteContact: { name: 'Terry Sample', role: 'tenant', roleLabel: 'Tenant', phone: '+19415550142', formattedPhone: '(941) 555-0142' } };
    let tapped = false;
    const request = vi.fn(async (path, options) => {
      if (!path.endsWith('/visit-notes')) return {};
      if (options?.method === 'POST') tapped = true;
      return tapped ? added : { lines: [], contact: null, offers: [offer] };
    });
    const panel = (service) => <VisitBriefPanel stop={stopOf(service)} detail={{ status: 'ready', byService: {} }} request={request} />;
    const { rerender } = render(panel(visit));
    fireEvent.click(await screen.findByRole('button', { name: 'Add to visit: Terry Sample' }));
    expect(await screen.findByTestId('onsite-contact-row')).toHaveTextContent('Terry Sample(941) 555-0142');
    expect(screen.getByRole('button', { name: 'Text Terry' })).toBeInTheDocument();
    const reads = () => request.mock.calls.filter(([path, options]) => path.endsWith('/visit-notes') && !options).length;
    expect(reads()).toBe(1);
    rerender(panel(visit));
    expect(reads()).toBe(1);
    rerender(panel({ ...visit }));
    await waitFor(() => expect(reads()).toBe(2));
  });

  it('only an admin gets the office contact card with the number; a technician never does', async () => {
    const visit = { id: 'svc-open', status: 'confirmed', serviceType: 'Pest Control', onSiteContact: { name: 'Terry Sample', role: 'tenant', roleLabel: 'Tenant', phone: '+19415550142', formattedPhone: '(941) 555-0142' } };
    for (const role of ['technician', 'admin']) {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role }));
      const { container } = render(<VisitBriefPanel stop={stopOf(visit)} detail={{ status: 'ready', byService: {} }} request={vi.fn(async () => ({}))} />);
      expect(container).toHaveTextContent('Terry Sample');
      expect(container.textContent.includes('0142')).toBe(role === 'admin');
      expect(screen.queryAllByTestId('onsite-contact-row')).toHaveLength(role === 'admin' ? 1 : 0);
      cleanup();
    }
  });

  it('shows on-site contact name and role FIRST and NEVER renders raw phone digits even if present on payload', () => {
    const service = {
      id: 'svc-onsite-1',
      status: 'confirmed',
      customerName: 'Pat Buyer',
      customerPhone: '(941) 555-0100',
      address: '123 Palm Ave, Bradenton, FL 34205',
      serviceType: 'Rodent Inspection',
      onSiteContact: {
        name: 'Chris Carter',
        role: 'listing_agent',
        roleLabel: 'Listing agent',
        // Canary: even if accidentally present, VisitBriefPanel must NEVER render raw phone digits.
        phone: '+19415558391',
        formattedPhone: '(941) 555-8391',
      },
    };
    const detail = {
      status: 'ready',
      byService: {
        'svc-onsite-1': { estimate: null, brief: { brief: null, facts: { access: null, last_visit: null } } },
      },
    };

    render(
      <VisitBriefPanel
        stop={stopOf(service)}
        detail={detail}
        request={vi.fn(async () => ({}))}
        onRetry={vi.fn()}
        onPhotos={vi.fn()}
        onProject={vi.fn()}
        onZone={vi.fn()}
        onLead={vi.fn()}
      />,
    );

    const card = screen.getByTestId('visit-brief-onsite-contact');
    expect(card).toHaveTextContent('On-site contact');
    expect(card).toHaveTextContent('Chris Carter');
    expect(card).toHaveTextContent('Listing agent');
    expect(card.textContent).not.toContain('8391');
    expect(card.textContent).not.toContain('555');
    expect(card.textContent).not.toContain('941');
  });

  it('omits the on-site contact block when no on-site contact is set', () => {
    const service = {
      id: 'svc-onsite-2',
      status: 'confirmed',
      customerName: 'Pat Buyer',
      address: '123 Palm Ave, Bradenton, FL 34205',
      serviceType: 'Quarterly Pest Control',
      onSiteContact: null,
    };
    const detail = {
      status: 'ready',
      byService: {
        'svc-onsite-2': { estimate: null, brief: { brief: null, facts: { access: null, last_visit: null } } },
      },
    };

    render(
      <VisitBriefPanel
        stop={stopOf(service)}
        detail={detail}
        request={vi.fn(async () => ({}))}
        onRetry={vi.fn()}
        onPhotos={vi.fn()}
        onProject={vi.fn()}
        onZone={vi.fn()}
        onLead={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('visit-brief-onsite-contact')).not.toBeInTheDocument();
  });

  it('shows on-site contacts from non-primary grouped stop members with their service labels', () => {
    const primary = {
      id: 'svc-primary',
      status: 'confirmed',
      customerName: 'Pat Buyer',
      address: '123 Palm Ave, Bradenton, FL 34205',
      serviceType: 'Quarterly Pest Control',
      onSiteContact: null,
    };
    const sibling = {
      id: 'svc-sibling',
      status: 'confirmed',
      customerName: 'Pat Buyer',
      address: '123 Palm Ave, Bradenton, FL 34205',
      serviceType: 'Rodent Inspection',
      onSiteContact: {
        name: 'Morgan Agent',
        role: 'listing_agent',
        roleLabel: 'Listing agent',
        phone: '+19415559988',
      },
    };
    const stop = { key: 'grp:1', isVisit: false, services: [primary, sibling], primary, liveCount: 2 };
    const detail = { status: 'ready', byService: {} };

    render(
      <VisitBriefPanel
        stop={stop}
        detail={detail}
        request={vi.fn(async () => ({}))}
        onRetry={vi.fn()}
        onPhotos={vi.fn()}
        onProject={vi.fn()}
        onZone={vi.fn()}
        onLead={vi.fn()}
      />,
    );

    const card = screen.getByTestId('visit-brief-onsite-contact');
    expect(card).toHaveTextContent('Morgan Agent');
    expect(card).toHaveTextContent('Listing agent');
    expect(card).toHaveTextContent('Rodent Inspection');
    expect(card.textContent).not.toContain('9988');
  });
});
