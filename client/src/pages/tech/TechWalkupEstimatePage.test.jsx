// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../admin/EstimateToolViewV2', () => ({
  default: ({ initialCustomerName, initialAddress, walkupScope, onBack }) => (
    <div data-testid="mock-estimator">
      <div>{initialCustomerName}</div>
      <div>{initialAddress}</div>
      <div>scope:{walkupScope?.intakeId}</div>
      <button type="button" onClick={() => walkupScope?.onOpenWalkupSend?.()}>
        Open Walkup Send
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
});
