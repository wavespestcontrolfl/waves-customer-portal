// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VisitBriefPanel from './VisitBriefPanel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const LINE = {
  line: { number: '+19413529161', formatted: '(941) 352-9161', label: 'Tech line 1' },
  canCall: true,
  setTexts: [
    { kind: 'gate_locked', label: 'Back gate locked' },
    { kind: 'dog_outside', label: 'Dog outside' },
  ],
};

const SERVICE = {
  id: '11111111-1111-4111-8111-111111111111',
  status: 'confirmed',
  customerName: 'Pat Buyer',
  customerPhone: '(941) 555-0100',
  address: '123 Palm Ave, Bradenton, FL 34205',
  serviceType: 'Rodent Inspection',
  onSiteContact: {
    name: 'Chris Carter',
    role: 'listing_agent',
    roleLabel: 'Listing agent',
    phone: '+19415558391',
    formattedPhone: '(941) 555-8391',
  },
};

const stopOf = (services) => ({
  key: `row:${services[0].id}`,
  isVisit: false,
  services,
  primary: services[0],
  liveCount: services.length,
});

describe('VisitBriefPanel — Tech-line on-site Call, Text, and Set Texts (PR 1c)', () => {
  it('routes Call, Text, Set Texts, and Replies through /tech/line/* with target="onsite" and leaks zero phone digits', async () => {
    const request = vi.fn(async (path) => {
      if (path.includes('target=onsite')) {
        return {
          setText: { kind: 'gate_locked', label: 'Back gate locked', sentAt: '2026-12-15T15:00:00Z' },
          reply: { body: 'Gate is open now', receivedAt: '2026-12-15T15:02:00Z', mediaCount: 0 },
          ambiguous: false,
        };
      }
      if (path.startsWith('/tech/line/replies')) return { setText: null, reply: null, ambiguous: false };
      if (path === '/tech/line/set-text') return { success: true, kind: 'gate_locked', body: 'Hi Chris, your back gate is locked.' };
      return { success: true };
    });

    await act(async () => {
      render(
        <VisitBriefPanel
          stop={stopOf([SERVICE])}
          detail={{ status: 'ready', byService: {} }}
          techLine={LINE}
          request={request}
        />,
      );
    });

    const card = screen.getByTestId('visit-brief-onsite-contact');
    expect(card).toHaveTextContent('Chris Carter');
    expect(card).toHaveTextContent('Listing agent');
    expect(card.textContent).not.toContain('8391');
    expect(card.querySelector('a[href^="tel:"], a[href^="sms:"]')).toBeNull();

    // Call on-site
    fireEvent.click(screen.getByRole('button', { name: /Call on-site/i }));
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Call now' }));
    });
    expect(request).toHaveBeenCalledWith('/tech/line/call', {
      method: 'POST',
      body: JSON.stringify({ scheduledServiceId: SERVICE.id, target: 'onsite' }),
    });

    // Text on-site
    fireEvent.click(screen.getByRole('button', { name: /Text on-site/i }));
    fireEvent.change(screen.getByLabelText('Message to on-site contact'), { target: { value: 'At the driveway now.' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('onsite-line-text-compose').querySelector('button'));
    });
    expect(request).toHaveBeenCalledWith('/tech/line/sms', {
      method: 'POST',
      body: JSON.stringify({ scheduledServiceId: SERVICE.id, body: 'At the driveway now.', target: 'onsite' }),
    });

    // Set text to on-site + reply display
    fireEvent.click(screen.getByTestId('onsite-set-text-row').querySelector('button'));
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Send text' }));
    });
    expect(request).toHaveBeenCalledWith('/tech/line/set-text', {
      method: 'POST',
      body: JSON.stringify({ scheduledServiceId: SERVICE.id, kind: 'gate_locked', target: 'onsite' }),
    });
    expect(screen.getByTestId('onsite-set-text-reply')).toHaveTextContent('Reply from Chris Carter');
    expect(screen.getByTestId('onsite-set-text-reply')).toHaveTextContent('Gate is open now');
  });

  it('without a tech line: shows name+role and office fallback with zero tel:/sms: links or raw phone digits', () => {
    render(
      <VisitBriefPanel
        stop={stopOf([SERVICE])}
        detail={{ status: 'ready', byService: {} }}
        techLine={null}
        request={vi.fn()}
      />,
    );
    const card = screen.getByTestId('visit-brief-onsite-contact');
    expect(card).toHaveTextContent('Chris Carter');
    expect(card).toHaveTextContent('Contact through the office');
    expect(card.textContent).not.toContain('8391');
    expect(card.querySelector('a[href^="tel:"], a[href^="sms:"]')).toBeNull();
  });

  it('prefers an active grouped-stop member for on-site actions when an earlier shared member is already completed', async () => {
    const completedMember = { ...SERVICE, id: 'svc-completed', status: 'completed', serviceTypeDisplay: 'Lawn Care' };
    const activeMember = { ...SERVICE, id: 'svc-active', status: 'confirmed', serviceTypeDisplay: 'General Pest' };
    const request = vi.fn(async (url) => {
      if (url.startsWith('/tech/line/replies')) return { setText: null, reply: null, ambiguous: false };
      return { success: true };
    });
    render(
      <VisitBriefPanel
        stop={stopOf([completedMember, activeMember])}
        detail={{ status: 'ready', byService: {} }}
        techLine={LINE}
        request={request}
      />,
    );
    fireEvent.click(screen.getByTestId('onsite-set-text-row').querySelector('button'));
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Send text' }));
    });
    expect(request).toHaveBeenCalledWith('/tech/line/set-text', {
      method: 'POST',
      body: JSON.stringify({ scheduledServiceId: 'svc-active', kind: 'gate_locked', target: 'onsite' }),
    });
    expect(request).toHaveBeenCalledWith('/tech/line/replies?scheduledServiceIds=svc-completed%2Csvc-active&target=onsite');
  });
});
