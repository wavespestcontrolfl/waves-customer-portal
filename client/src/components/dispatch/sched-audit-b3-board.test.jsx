// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';

import TechOutSection from './TechOutSection';
import AdminDispatchPage from '../../pages/admin/AdminDispatchPage';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Schedule & Dispatch audit Batch 3 — TechOut & AdminDispatchPage', () => {
  it('P2: TechOutSection renders error banner with Retry on transient 500 failure and recovers', async () => {
    fetch
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ enabled: true, absence: null }) });

    render(<TechOutSection techId="tech-1" techName="Tech One" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load tech-out status: HTTP 500');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Mark out today' })).toBeInTheDocument();
  });

  it('P2: AdminDispatchPage trusts verified outlet.user role over tampered localStorage role', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 't1', role: 'admin' }));
    fetch.mockResolvedValue({ ok: true, json: async () => ({ enabled: false }) });

    function LayoutShell() {
      return <Outlet context={{ user: { id: 't1', role: 'technician' } }} />;
    }

    render(
      <MemoryRouter initialEntries={['/admin/dispatch?tab=board']}>
        <Routes>
          <Route element={<LayoutShell />}>
            <Route path="/admin/dispatch" element={<AdminDispatchPage />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      // Board and Scores tabs are adminOnly and must NOT render for verified technician
      expect(screen.queryByRole('tab', { name: /Board/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('tab', { name: /Scores/i })).not.toBeInTheDocument();
    });
  });
});
