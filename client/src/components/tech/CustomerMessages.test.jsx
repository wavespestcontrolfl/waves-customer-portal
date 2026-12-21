// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import CustomerMessages, { customerMessagesFromContext, useCustomerMessages } from './CustomerMessages';
import { keepsClassicCompleteSheet } from '../../lib/classic-complete-sheet';

afterEach(cleanup);

const LONG = 'I need a permit for my extension. The county is asking for a termite letter, is that something you can do for me?';
const message = (n) => ({ source: 'Text', day: `2026-12-${20 - n}`, text: `Message ${n}` });
const FOUND = {
  reported: [
    { pest: 'German cockroaches', place: 'Kitchen', source: 'Call', day: '2026-12-08' },
    { pest: 'Ants', place: '', source: 'Text', day: '2026-12-01' },
  ],
  messages: [{ source: 'Text', day: '2026-12-08', text: LONG }],
};

describe('CustomerMessages', () => {
  test('one line per pest with its place, then where it came from; a message opens in full on a tap', () => {
    render(<CustomerMessages found={FOUND} />);
    const lines = within(screen.getByRole('region', { name: 'Customer reported' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(lines).toEqual(['German cockroachesKitchen', 'Ants', 'Call, Dec 8 · Text, Dec 1']);
    const row = screen.getByRole('button', { name: /permit for my extension/ });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(row.textContent).toContain(LONG);
  });

  test('three messages show; the rest are one tap away, never dropped', () => {
    render(<CustomerMessages found={{ reported: [], messages: [1, 2, 3, 4, 5].map(message) }} />);
    expect(screen.queryByText('Message 4')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }));
    expect(screen.getByText('Message 5')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Show/ })).toBeNull();
  });

  test('nothing found, or the sheet has it off: nothing is drawn', () => {
    expect(customerMessagesFromContext({})).toBeNull();
    expect(customerMessagesFromContext({ customerMessages: { reported: 'x', messages: null } })).toBeNull();
    const { container } = render(<><CustomerMessages found={null} /><CustomerMessages found={FOUND} enabled={false} /></>);
    expect(container.textContent).toBe('');
  });

  test('the hook reads the visit once, drops a late answer for an earlier visit, and a failed read shows nothing', async () => {
    const waiting = {};
    const request = vi.fn((path) => new Promise((resolve, reject) => { waiting[path.split('/')[3]] = { resolve, reject }; }));
    const Sheet = ({ id, enabled }) => <CustomerMessages found={useCustomerMessages({ serviceId: id, request, enabled })} />;
    const { rerender } = render(<Sheet id="v0" enabled={false} />);
    expect(request).not.toHaveBeenCalled();
    rerender(<Sheet id="v1" />);
    rerender(<Sheet id="v2" />);
    await waitFor(() => expect(request.mock.calls.map(([path]) => path)).toEqual(['/admin/dispatch/v1/customer-messages', '/admin/dispatch/v2/customer-messages']));
    waiting.v2.resolve({ customerMessages: { reported: [], messages: [message(2)] } });
    await screen.findByText('Message 2');
    waiting.v1.resolve({ customerMessages: { reported: [], messages: [message(1)] } });
    await Promise.resolve();
    expect(screen.queryByText('Message 1')).toBeNull();
    rerender(<Sheet id="v3" />);
    waiting.v3.reject(new Error('down'));
    await waitFor(() => expect(screen.queryByText('Message 2')).toBeNull());
  });
});

describe('keepsClassicCompleteSheet', () => {
  test.each([
    [{ serviceType: 'WDO Inspection' }, true],
    [{ serviceType: 'Termite Pretreatment' }, true],
    [{ serviceType: 'Slab Pre-Treat Termite' }, true],
    [{ serviceType: 'Termite', routedServiceKey: 'termite_pretreatment' }, true],
    [{ serviceType: 'Bora-Care Pre-Treatment' }, false],
    [{ serviceType: 'Pest Control Re-Service' }, false],
    [{ serviceType: 'Lawn Pre-Emergent Treatment' }, false],
    [{ serviceType: 'Termite Trenching' }, false],
    [null, false],
  ])('%j: %s', (service, kept) => expect(keepsClassicCompleteSheet(service)).toBe(kept));
});
