// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdminIndexRedirect from './AdminIndexRedirect';
import { AdminNavigationProvider } from '../hooks/useAdminNavigation';
import { saveLastAdminRoute } from '../lib/lastAdminRoute';

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('../hooks/useIsMobile', () => ({ default: () => viewport.mobile }));

function DispatchPage() {
  const marked = useLocation().state?.fieldViewLanding === true;
  return <div>{`Dispatch page${marked ? ' (Field view landing)' : ''}`}</div>;
}

function renderIndex(role, fieldView, { mobile = false } = {}) {
  viewport.mobile = mobile;
  const user = { id: 'acct-1', role, fieldView };
  return render(<MemoryRouter initialEntries={['/admin']}><Routes>
    <Route path="/admin" element={<AdminNavigationProvider user={user} enabled><Outlet context={{ user }} /></AdminNavigationProvider>}>
      <Route index element={<AdminIndexRedirect />} />
      <Route path="dispatch" element={<DispatchPage />} />
      <Route path="schedule" element={<div>Schedule page</div>} />
      <Route path="pipeline" element={<div>Quotes page</div>} />
      <Route path="dashboard" element={<div>Dashboard page</div>} />
    </Route>
  </Routes></MemoryRouter>);
}

afterEach(() => { cleanup(); localStorage.clear(); viewport.mobile = false; });

describe('AdminIndexRedirect', () => {
  it('opens Dashboard on desktop for an admin with Field view off', () => {
    renderIndex('admin', false, { mobile: false });
    expect(screen.getByText('Dashboard page')).toBeInTheDocument();
  });

  it('opens Schedule on mobile for an admin when no recent route is saved', () => {
    renderIndex('admin', false, { mobile: true });
    expect(screen.getByText('Schedule page')).toBeInTheDocument();
  });

  it('restores the last active route on mobile for an admin within 4 hours', () => {
    saveLastAdminRoute('acct-1', { pathname: '/admin/pipeline', search: '?tab=new', hash: '' }, 'admin');
    renderIndex('admin', false, { mobile: true });
    expect(screen.getByText('Quotes page')).toBeInTheDocument();
  });

  it('opens Schedule for an admin in Field view, marked as a Field view landing', () => {
    renderIndex('technician', true, { mobile: true });
    expect(screen.getByText('Dispatch page (Field view landing)')).toBeInTheDocument();
  });

  it('opens Schedule for a technician', () => {
    renderIndex('technician', false, { mobile: true });
    expect(screen.getByText('Dispatch page')).toBeInTheDocument();
  });

  it('ignores a saved switch for a non-admin login other than the technician rule', () => {
    renderIndex('owner', true, { mobile: false });
    expect(screen.getByText('Dashboard page')).toBeInTheDocument();
  });
});
