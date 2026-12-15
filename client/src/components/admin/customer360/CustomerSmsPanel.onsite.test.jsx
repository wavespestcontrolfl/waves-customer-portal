// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CustomerSmsPanel from './CustomerSmsPanel';
import { adminFetch } from '../../../utils/admin-fetch';

vi.mock('../../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
vi.mock('../../../hooks/useIsMobile', () => ({ default: () => false }));
vi.mock('../AuthenticatedCallAudio', () => ({ default: () => null }));

const render = (ui, options = {}) => rtlRender(ui, { wrapper: MemoryRouter, ...options });

describe('CustomerSmsPanel — standalone on-site contact mode', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
    adminFetch.mockReset();
  });
  afterEach(cleanup);

  it('filters out customer-attributed messages from the thread, does not mark them read, and sends with onSiteVisitId and no customerId', async () => {
    adminFetch.mockImplementation(async (path, opts) => {
      if (path.startsWith('/admin/communications/log')) {
        return {
          messages: [
            {
              id: 'msg-customer',
              direction: 'inbound',
              body: 'Private realtor personal home billing question',
              isRead: false,
              customerId: 'cust-realtor-own',
              linkedCustomerId: 'cust-realtor-own',
              createdAt: '2026-12-15T14:00:00Z',
            },
            {
              id: 'msg-standalone',
              direction: 'inbound',
              body: 'Buyer house side gate is unlocked',
              isRead: false,
              customerId: null,
              linkedCustomerId: null,
              createdAt: '2026-12-15T15:00:00Z',
            },
          ],
        };
      }
      if (path === '/admin/communications/messages/read') return { success: true, updated: 1 };
      if (path === '/admin/communications/sms' && opts?.method === 'POST') {
        return { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM999' };
      }
      throw new Error(`unexpected ${path}`);
    });

    render(
      <CustomerSmsPanel
        customer={{ id: null, firstName: 'Chris Carter', lastName: '', phone: '+19415558391' }}
        subtitle="Listing agent · Rodent Inspection"
        onSiteVisitId="visit-123"
        quickReplies={null}
        isAdmin
        markReadOnOpen
        open
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText('Buyer house side gate is unlocked')).toBeInTheDocument();
    expect(screen.queryByText('Private realtor personal home billing question')).not.toBeInTheDocument();

    await waitFor(() => {
      const readCall = adminFetch.mock.calls.find(([p]) => p === '/admin/communications/messages/read');
      expect(readCall).toBeTruthy();
      expect(JSON.parse(readCall[1].body)).toEqual({ messageIds: ['msg-standalone'] });
    });

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Tech is 10 minutes away.' } });
    fireEvent.click(screen.getByRole('button', { name: /Send/i }));

    await waitFor(() => {
      const sendCall = adminFetch.mock.calls.find(([p, o]) => p === '/admin/communications/sms' && o?.method === 'POST');
      expect(sendCall).toBeTruthy();
      const payload = JSON.parse(sendCall[1].body);
      expect(payload).toEqual({
        to: '+19415558391',
        body: 'Tech is 10 minutes away.',
        onSiteVisitId: 'visit-123',
        messageType: 'manual',
      });
      expect(payload.customerId).toBeUndefined();
    });
  });
});
