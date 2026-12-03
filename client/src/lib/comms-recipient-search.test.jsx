// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  describeMatchedRecipient,
  isPhoneLikeRecipient,
  recipientSearchQuery,
  resolveRecipientOnPick,
} from './comms-recipient-search';
import CallLogTabV2 from '../pages/admin/CallLogTabV2';
import { SmsTab } from '../pages/admin/CommunicationsPageV2';

vi.mock('../hooks/useStaffRole', () => ({
  useStaffRole: () => 'admin',
}));

const CUSTOMER_WITH_SECONDARY = {
  id: 'cust-sec-1',
  firstName: 'Robert',
  lastName: 'Example',
  first_name: 'Robert',
  last_name: 'Example',
  phone: '+19415550100',
  secondaryPhone: '+19415550199',
  secondaryContactName: 'Linda',
  matchedContact: {
    kind: 'secondary',
    label: 'Secondary phone (Linda)',
    phone: '+19415550199',
    name: 'Linda',
  },
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-admin-token');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('comms-recipient-search helpers', () => {
  it('recognizes phone-like inputs and searches at 3+ digits', () => {
    expect(isPhoneLikeRecipient('(941) 555-0199')).toBe(true);
    expect(isPhoneLikeRecipient('941')).toBe(true);
    expect(isPhoneLikeRecipient('Robert')).toBe(false);
    expect(recipientSearchQuery('94')).toBe('');
    expect(recipientSearchQuery('941')).toBe('941');
    expect(recipientSearchQuery('(941) 555-0199')).toBe('(941) 555-0199');
  });

  it('never substitutes primary phone when a full phone number was typed or secondary matched', () => {
    expect(resolveRecipientOnPick(CUSTOMER_WITH_SECONDARY, '(941) 555-0199')).toBe('(941) 555-0199');
    expect(resolveRecipientOnPick(CUSTOMER_WITH_SECONDARY, '+1 941-555-0199')).toBe('+1 941-555-0199');
    expect(resolveRecipientOnPick(CUSTOMER_WITH_SECONDARY, '555-0199')).toBe('+19415550199');
    // Name search still selects primary phone
    expect(resolveRecipientOnPick(
      { id: 'c1', phone: '+19415550100', secondaryPhone: '+19415550199' },
      'Robert',
    )).toBe('+19415550100');
    expect(describeMatchedRecipient(CUSTOMER_WITH_SECONDARY, '555-0199')).toEqual({
      phone: '+19415550199',
      label: 'Secondary phone (Linda)',
      isAlternate: true,
    });
    // A matched alternate contact without a phone never falls back to the account holder's primary phone
    const phonelessContact = {
      id: 'c2',
      phone: '+19415550100',
      matchedContact: { kind: 'service_contact', label: 'Service contact (Alex)', phone: null, name: 'Alex' },
    };
    expect(describeMatchedRecipient(phonelessContact, 'Alex')).toEqual({
      phone: '',
      label: 'Service contact (Alex)',
      isAlternate: true,
    });
    expect(resolveRecipientOnPick(phonelessContact, 'Alex')).toBe('');
  });
});

describe('Call "To" phone lookup and exact-typed-number guard', () => {
  it('searches customers when a phone number is typed, labels Secondary phone, and calls the exact typed number', async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/admin/customers?search=')) {
        return { ok: true, json: async () => ({ customers: [CUSTOMER_WITH_SECONDARY] }) };
      }
      if (u.includes('/admin/communications/call')) {
        return { ok: true, json: async () => ({ ok: true, callSid: 'CA-TEST' }) };
      }
      return { ok: true, json: async () => ({ calls: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    const toInput = await screen.findByPlaceholderText(/Search by name or enter phone number/i);

    fireEvent.change(toInput, { target: { value: '(941) 555-0199' } });
    expect(await screen.findByText('Robert Example')).toBeInTheDocument();
    expect(screen.getByText('Secondary phone (Linda)')).toBeInTheDocument();

    // Selecting the matched row must preserve the exact typed number (NEVER primary +19415550100)
    // and use customerIdHint (NOT customerId, which the call handler rejects for alternate numbers).
    fireEvent.click(screen.getByText('Robert Example'));
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));

    await waitFor(() => {
      const callReq = fetchMock.mock.calls.find(([url]) => String(url).includes('/admin/communications/call'));
      expect(callReq).toBeTruthy();
      const body = JSON.parse(callReq[1].body);
      expect(body.to).toBe('(941) 555-0199');
      expect(body.to).not.toBe('+19415550100');
      expect(body.customerId).toBeUndefined();
      expect(body.customerIdHint).toBe('cust-sec-1');
    });
  });
});

describe('SMS "To" phone lookup and exact-typed-number guard', () => {
  it('searches customers when a phone number is typed, labels Secondary phone, and texts the exact typed number', async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/admin/customers?search=')) {
        return { ok: true, json: async () => ({ customers: [CUSTOMER_WITH_SECONDARY] }) };
      }
      if (u.includes('/admin/communications/sms')) {
        return { ok: true, json: async () => ({ sent: true, providerMessageId: 'SM0123456789abcdef0123456789abcdef' }) };
      }
      if (u.includes('/admin/communications/blocked-numbers')) {
        return { ok: true, json: async () => ({ numbers: [] }) };
      }
      if (u.includes('/admin/communications/log')) {
        return { ok: true, json: async () => ({ messages: [], hasMore: false, page: 1 }) };
      }
      if (u.includes('/admin/communications/stats')) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><SmsTab active /></MemoryRouter>);
    const toInput = await screen.findByPlaceholderText(/Search by name or enter phone number/i);

    fireEvent.change(toInput, { target: { value: '(941) 555-0199' } });
    expect(await screen.findByText('Robert Example')).toBeInTheDocument();
    expect(screen.getByText('Secondary phone (Linda)')).toBeInTheDocument();

    // Selecting the matched row must preserve the exact typed number (NEVER primary +19415550100)
    // and omit customerId (phone-only flow, since POST /sms rejects customerId when `to` != primary phone).
    fireEvent.click(screen.getByText('Robert Example'));
    const fromSelect = screen.getByLabelText(/From/i);
    fireEvent.change(fromSelect, { target: { value: '+19413187612' } });
    const msgInput = screen.getByRole('textbox', { name: 'Text message' });
    fireEvent.change(msgInput, { target: { value: 'Checking in on your visit.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));

    await waitFor(() => {
      const smsReq = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/communications/sms'));
      expect(smsReq).toBeTruthy();
      const body = JSON.parse(smsReq[1].body);
      expect(body.to).toBe('(941) 555-0199');
      expect(body.to).not.toBe('+19415550100');
      expect(body.customerId).toBeUndefined();
    });
  });

  it('routes directly typed phone number to exact typed number even without clicking a dropdown match', async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/admin/customers?search=')) {
        return { ok: true, json: async () => ({ customers: [CUSTOMER_WITH_SECONDARY] }) };
      }
      if (u.includes('/admin/communications/sms')) {
        return { ok: true, json: async () => ({ sent: true, providerMessageId: 'SM0123456789abcdef0123456789abcdef' }) };
      }
      if (u.includes('/admin/communications/blocked-numbers')) {
        return { ok: true, json: async () => ({ numbers: [] }) };
      }
      if (u.includes('/admin/communications/log')) {
        return { ok: true, json: async () => ({ messages: [], hasMore: false, page: 1 }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><SmsTab active /></MemoryRouter>);
    const toInput = await screen.findByPlaceholderText(/Search by name or enter phone number/i);
    fireEvent.change(toInput, { target: { value: '941-555-0199' } });
    expect(await screen.findByText('Robert Example')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/From/i), { target: { value: '+19413187612' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Text message' }), { target: { value: 'Direct text.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));

    await waitFor(() => {
      const smsReq = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/communications/sms'));
      expect(smsReq).toBeTruthy();
      const body = JSON.parse(smsReq[1].body);
      expect(body.to).toBe('941-555-0199');
      expect(body.to).not.toBe('+19415550100');
    });
    // Clearing after send must also clear visible recipient suggestions.
    await waitFor(() => {
      expect(screen.queryByText('Robert Example')).not.toBeInTheDocument();
    });
  });

  it('normalizes pasted full-width and invisible bidi digits on direct SMS and Call submits and clears Call results', async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/admin/customers?search=')) {
        return { ok: true, json: async () => ({ customers: [CUSTOMER_WITH_SECONDARY] }) };
      }
      if (u.includes('/admin/communications/call')) {
        return { ok: true, json: async () => ({ ok: true, callSid: 'CA-DIRECT' }) };
      }
      if (u.includes('/admin/communications/sms')) {
        return { ok: true, json: async () => ({ sent: true, providerMessageId: 'SM0123456789abcdef0123456789abcdef' }) };
      }
      if (u.includes('/admin/communications/blocked-numbers')) {
        return { ok: true, json: async () => ({ numbers: [] }) };
      }
      if (u.includes('/admin/communications/log')) {
        return { ok: true, json: async () => ({ messages: [], hasMore: false, page: 1 }) };
      }
      return { ok: true, json: async () => ({ calls: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    const callToInput = await screen.findByPlaceholderText(/Search by name or enter phone number/i);
    fireEvent.change(callToInput, { target: { value: '\u200e(９４１) ５５５-０１９９ ' } });
    expect(await screen.findByText('Robert Example')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));

    await waitFor(() => {
      const callReq = fetchMock.mock.calls.find(([url]) => String(url).includes('/admin/communications/call'));
      expect(callReq).toBeTruthy();
      expect(JSON.parse(callReq[1].body).to).toBe('(941) 555-0199');
    });
    await waitFor(() => {
      expect(screen.queryByText('Robert Example')).not.toBeInTheDocument();
    });

    cleanup();
    render(<MemoryRouter><SmsTab active /></MemoryRouter>);
    const smsToInput = await screen.findByPlaceholderText(/Search by name or enter phone number/i);
    fireEvent.change(smsToInput, { target: { value: '\u200e(９４１) ５５５-０１９９ ' } });
    fireEvent.change(screen.getByLabelText(/From/i), { target: { value: '+19413187612' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Text message' }), { target: { value: 'Cleaned paste.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));

    await waitFor(() => {
      const smsReq = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/communications/sms'));
      expect(smsReq).toBeTruthy();
      expect(JSON.parse(smsReq[1].body).to).toBe('(941) 555-0199');
    });
  });

  it('invalidates previous phone-lookup rows immediately when the phone query changes in Call and SMS To', async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/admin/customers?search=555-0199')) {
        return { ok: true, json: async () => ({ customers: [CUSTOMER_WITH_SECONDARY] }) };
      }
      if (u.includes('/admin/customers?search=555-0188')) {
        return new Promise(() => {});
      }
      if (u.includes('/admin/communications/blocked-numbers')) {
        return { ok: true, json: async () => ({ numbers: [] }) };
      }
      if (u.includes('/admin/communications/log')) {
        return { ok: true, json: async () => ({ messages: [], hasMore: false, page: 1 }) };
      }
      return { ok: true, json: async () => ({ calls: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    const callToInput = await screen.findByPlaceholderText(/Search by name or enter phone number/i);
    fireEvent.change(callToInput, { target: { value: '555-0199' } });
    expect(await screen.findByText('Robert Example')).toBeInTheDocument();
    fireEvent.change(callToInput, { target: { value: '555-0188' } });
    expect(screen.queryByText('Robert Example')).not.toBeInTheDocument();

    cleanup();
    render(<MemoryRouter><SmsTab active /></MemoryRouter>);
    const smsToInput = await screen.findByPlaceholderText(/Search by name or enter phone number/i);
    fireEvent.change(smsToInput, { target: { value: '555-0199' } });
    expect(await screen.findByText('Robert Example')).toBeInTheDocument();
    fireEvent.change(smsToInput, { target: { value: '555-0188' } });
    expect(screen.queryByText('Robert Example')).not.toBeInTheDocument();
  });
});
