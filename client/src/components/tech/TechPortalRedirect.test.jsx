// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ native: false }));
vi.mock('../../native/platform', () => ({ isNativeApp: () => platform.native }));
import TechPortalRedirect from './TechPortalRedirect';

function Where() { const { pathname, search, hash } = useLocation(); return <output>{pathname}{search}{hash}</output>; }
function renderAt(path) {
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/tech/*" element={<TechPortalRedirect />} />
    <Route path="*" element={<Where />} />
  </Routes></MemoryRouter>);
}
beforeEach(() => { localStorage.setItem('waves_admin_token', 'fixture-only'); });
afterEach(() => { cleanup(); platform.native = false; localStorage.clear(); });

describe('retired /tech portal redirect', () => {
  it.each([
    // The old icon: /admin decides (Schedule, or Today with no signal).
    ['/tech', '/admin'],
    ['/tech/', '/admin'],
    ['/tech?visit=row%3Atwo', '/admin/today?visit=row%3Atwo'],
    ['/tech/tools?visit=row%3Atwo', '/admin/today/tools?visit=row%3Atwo'],
    ['/tech/protocols#x', '/admin/today/protocols#x'],
    ['/tech/pay-growth?month=2026-09#score', '/admin/today/pay-growth?month=2026-09#score'],
    ['/TECH/Documents', '/admin/today/Documents'],
  ])('maps %s to %s', (from, to) => {
    renderAt(from);
    expect(screen.getByRole('status')).toHaveTextContent(to);
    expect(screen.getByRole('status').textContent).toBe(to);
  });

  it('sends the native app to the customer root instead', () => {
    platform.native = true;
    renderAt('/tech/tools');
    expect(screen.getByRole('status').textContent).toBe('/');
  });

  it('signed out: shows the Waves Admin sign-in landing without the retired Safari install banner (owner 2026-12-19)', () => {
    localStorage.clear();
    renderAt('/tech/tools?visit=row%3Atwo');
    expect(screen.queryByText(/Install Field Tools/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Add to Home Screen/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', `/admin/login?next=${encodeURIComponent('/admin/today/tools?visit=row%3Atwo')}`);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Waves Admin' }).parentElement.style.paddingTop).toContain('safe-area-inset-top');
  });

  it('the signed-out landing carries the Waves Admin field install identity while mounted (Codex #5573 r16)', () => {
    localStorage.clear();
    document.head.innerHTML = '<link rel="manifest" href="/manifest.json"><meta name="apple-mobile-web-app-title" content="Waves"><meta name="theme-color" content="#111111">';
    document.title = 'Waves Customer Portal';
    const view = renderAt('/tech');
    expect(document.querySelector('link[rel="manifest"]').getAttribute('href')).toBe('/manifest.tech.json');
    expect(document.querySelector('meta[name="apple-mobile-web-app-title"]').getAttribute('content')).toBe('Waves Admin');
    expect(document.title).toBe('Waves Admin');
    view.unmount();
    expect(document.querySelector('link[rel="manifest"]').getAttribute('href')).toBe('/manifest.json');
    expect(document.title).toBe('Waves Customer Portal');
  });

  it('a sign-in in another tab moves the signed-out landing on to /admin/today (Codex #5573 r18)', async () => {
    localStorage.clear();
    renderAt('/tech/tools');
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
    localStorage.setItem('waves_admin_token', 'fixture-only');
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'waves_admin_token' })); });
    expect(screen.getByRole('status').textContent).toBe('/admin/today/tools');
  });
});
