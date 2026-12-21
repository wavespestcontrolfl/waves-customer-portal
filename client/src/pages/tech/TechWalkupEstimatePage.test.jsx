// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../admin/EstimateToolViewV2', () => ({
  default: ({ initialCustomerName, initialAddress, editEstimateId, walkupScope, onBack }) => (
    <div data-testid="mock-estimator">
      <div>{initialCustomerName}</div>
      <div>{initialAddress}</div>
      <div>scope:{walkupScope?.intakeId}</div>
      <div>edit:{editEstimateId || 'none'}</div>
      <button type="button" onClick={() => walkupScope?.onOpenWalkupSend?.()}>
        Open Walkup Send
      </button>
      <button
        type="button"
        onClick={() => walkupScope?.onOpenWalkupSend?.({ warning: 'Property data is provisional. Pricing may change.' })}
      >
        Open Walkup Send With Warning
      </button>
      <button type="button" onClick={() => onBack?.()}>
        Back
      </button>
    </div>
  ),
}));

import TechWalkupEstimatePage from './TechWalkupEstimatePage';

beforeEach(() => {
  window.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderAt(intakeId = 'intake-1') {
  return render(
    <MemoryRouter initialEntries={[`/admin/today/walkup-estimate/${intakeId}`]}>
      <Routes>
        <Route path="/admin/today/walkup-estimate/:intakeId" element={<TechWalkupEstimatePage />} />
        <Route path="/admin/today" element={<div>Today Home</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('TechWalkupEstimatePage', () => {
  it('loads the scoped intake and shows email-only send when typedByTech is true', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        intakeId: 'intake-1',
        customerName: 'Jordan Smith',
        phone: '(941) 555-0101',
        email: 'jordan@example.com',
        address: '456 Oak St, Bradenton, FL 34209',
        typedByTech: true,
        smsAllowed: false,
        emailAllowed: true,
        sendCount: 0,
        maxSends: 3,
      }),
    }));

    renderAt('intake-1');
    await waitFor(() => expect(screen.getByTestId('mock-estimator')).toBeInTheDocument());
    expect(screen.getByText('scope:intake-1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open Walkup Send' }));
    expect(screen.getByText(/Entered by technician — email delivery only/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send by text' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send by email' })).toBeInTheDocument();
  });

  it('surfaces STOP email fallback notice after sending by text', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          intakeId: 'intake-2',
          customerName: 'Casey Doe',
          phone: '(941) 555-0102',
          email: 'casey@example.com',
          address: '789 Pine St, Sarasota, FL 34236',
          typedByTech: false,
          smsAllowed: true,
          emailAllowed: true,
          sendCount: 0,
          maxSends: 3,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          sendCount: 1,
          maxSends: 3,
          fallbackEmailed: true,
          smsBlockedByStop: true,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    renderAt('intake-2');
    await waitFor(() => expect(screen.getByTestId('mock-estimator')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Open Walkup Send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send by text' }));

    await waitFor(() => {
      expect(screen.getByText(/previously opted out of SMS \(STOP\), so Waves emailed the estimate/i)).toBeInTheDocument();
    });
  });

  it('resets editEstimateId when navigating from an existing intake to a fresh intake', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          intakeId: 'intake-a',
          estimateId: 'est-a',
          customerName: 'First Customer',
          phone: '(941) 555-0101',
          email: 'a@example.com',
          address: '100 First St, Bradenton, FL 34209',
          typedByTech: false,
          smsAllowed: true,
          emailAllowed: true,
          sendCount: 0,
          maxSends: 3,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          intakeId: 'intake-b',
          estimateId: null,
          customerName: 'Second Customer',
          phone: '(941) 555-0102',
          email: 'b@example.com',
          address: '200 Second St, Bradenton, FL 34209',
          typedByTech: false,
          smsAllowed: true,
          emailAllowed: true,
          sendCount: 0,
          maxSends: 3,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    function Switcher() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate('/admin/today/walkup-estimate/intake-b')}>
          Switch intake
        </button>
      );
    }

    render(
      <MemoryRouter initialEntries={['/admin/today/walkup-estimate/intake-a']}>
        <Switcher />
        <Routes>
          <Route path="/admin/today/walkup-estimate/:intakeId" element={<TechWalkupEstimatePage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('edit:est-a')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Switch intake' }));
    await waitFor(() => expect(screen.getByText('scope:intake-b')).toBeInTheDocument());
    expect(screen.getByText('edit:none')).toBeInTheDocument();
  });

  it('requires acknowledging pricing warning before enabling send buttons', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        intakeId: 'intake-warn',
        customerName: 'Warned Customer',
        phone: '(941) 555-0103',
        email: 'warn@example.com',
        address: '300 Warning Ln, Bradenton, FL 34209',
        typedByTech: false,
        smsAllowed: true,
        emailAllowed: true,
        sendCount: 0,
        maxSends: 3,
      }),
    }));

    renderAt('intake-warn');
    await waitFor(() => expect(screen.getByTestId('mock-estimator')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Open Walkup Send With Warning' }));
    expect(screen.getByText(/Property data is provisional/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send text and email' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send by text' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send by email' })).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/I reviewed this pricing warning/i));
    expect(screen.getByRole('button', { name: 'Send text and email' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send by text' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send by email' })).not.toBeDisabled();
  });
});
