// @vitest-environment jsdom
// The visit job card opens from the Today visit (owner 2026-11-04, C16).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TechFieldVisit from './TechFieldVisit';

afterEach(cleanup);

const SERVICE = { id: 'svc-1', status: 'confirmed', customerName: 'Pat Sample', address: '123 Example Lane, Bradenton, FL 34205', serviceType: 'Quarterly Pest Control' };
const stop = { key: 'row:1', isVisit: false, services: [SERVICE], primary: SERVICE, liveCount: 1 };
const idle = {};

function Where() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

function renderVisit(props = {}) {
  render(<MemoryRouter initialEntries={['/admin/today?visit=row%3A1']}><Where /><TechFieldVisit stop={stop} loading={false} error={null} onBack={() => {}} onRetry={() => {}} busy={false}
    enRouteState={idle} onSiteState={idle} onEnRoute={() => {}} onSite={() => {}} onSync={() => {}} onMove={() => {}} {...props} /></MemoryRouter>);
}

describe('Job card action on the Today visit', () => {
  it('opens the job card for the visit service', () => {
    const onJobCard = vi.fn();
    renderVisit({ onJobCard });
    fireEvent.click(screen.getByRole('button', { name: 'Job card' }));
    expect(onJobCard).toHaveBeenCalledWith(SERVICE);
  });

  it('shows no Job card button when the page gives no handler', () => {
    renderVisit();
    expect(screen.queryByRole('button', { name: 'Job card' })).not.toBeInTheDocument();
  });

  it('gives a grouped stop one Job card button per service, each opening its own card', () => {
    const lawn = { id: 'svc-2', status: 'confirmed', customerName: 'Pat Sample', address: SERVICE.address, serviceType: 'Lawn Care' };
    const grouped = { ...stop, services: [SERVICE, lawn], primary: SERVICE, liveCount: 2 };
    const onJobCard = vi.fn();
    renderVisit({ stop: grouped, onJobCard });
    expect(screen.queryByRole('button', { name: 'Job card' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Job card: Lawn Care' }));
    expect(onJobCard).toHaveBeenCalledWith(lawn);
    fireEvent.click(screen.getByRole('button', { name: 'Job card: Quarterly Pest Control' }));
    expect(onJobCard).toHaveBeenLastCalledWith(SERVICE);
  });

  it('links a stop with a lawn service to the lawn guides, and no other stop', () => {
    renderVisit({ onProtocols: () => {} });
    expect(screen.queryByRole('button', { name: 'Guides' })).not.toBeInTheDocument();
    cleanup();
    renderVisit({ stop: { ...stop, services: [{ ...SERVICE, serviceType: 'Lawn Care' }] }, onProtocols: () => {} });
    fireEvent.click(screen.getByRole('button', { name: 'Guides' }));
    expect(screen.getByRole('status')).toHaveTextContent('/admin/today/reference?section=articles&visit=row%3A1');
  });
});
