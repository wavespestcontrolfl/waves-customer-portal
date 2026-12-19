// @vitest-environment jsdom
import { useEffect, useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useSearchParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminWorkspaceNavigation from './AdminWorkspaceNavigation';
import { AdminNavigationProvider } from '../../hooks/useAdminNavigation';
import useRenderedTabBeacon from '../../hooks/useRenderedTabBeacon';
import { markUsageSource } from '../../lib/adminUsage';
import { preloadAdminRouteOnIntent } from '../../lib/adminRoutePreload';

vi.mock('../NotificationBell', () => ({ default: () => null }));
vi.mock('../../lib/adminUsage', () => ({ markUsageSource: vi.fn(), trackAdminPageView: vi.fn() }));
vi.mock('../../lib/adminRoutePreload', () => ({ preloadAdminRouteOnIntent: vi.fn() }));

function RenderedPage() {
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState(params.get('tab') || 'leads');
  useEffect(() => {
    if (location.pathname !== '/admin/pipeline' || !params.has('tab')) return;
    setTab(params.get('tab'));
    setParams({}, { replace: true });
  }, [location.pathname, params, setParams]);
  useRenderedTabBeacon('/admin/pipeline', location.pathname === '/admin/pipeline' ? tab : null, [params]);
  return <output data-testid="route">{location.pathname}{location.search}</output>;
}

const account = { id: 'fixture-admin', name: 'Fixture admin', role: 'admin' };
function Fixture({ user = account, enabled = true, route = '/admin/dashboard', onClose = vi.fn() }) {
  return <MemoryRouter initialEntries={[route]}>
    <AdminNavigationProvider key={user.id} user={user} enabled={enabled}>
      <AdminWorkspaceNavigation user={user} onClose={onClose} onAsk={vi.fn()} onLogout={vi.fn()} unreadCount={5} />
      <RenderedPage />
    </AdminNavigationProvider>
  </MemoryRouter>;
}

beforeEach(() => {
  const values = new Map();
  vi.stubGlobal('localStorage', { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('workspace navigation (5 flat groups)', () => {
  it('renders Daily as flat one-click rows and closes a same-page tap', () => {
    const onClose = vi.fn();
    render(<Fixture onClose={onClose} />);
    for (const label of ['Today', 'Schedule', 'Quotes', 'Customers', 'Dashboard']) {
      expect(screen.getByRole('link', { name: label })).toBeVisible();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Money' }));
    expect(screen.getByRole('link', { name: 'Invoices' })).toBeVisible();
    expect(screen.getByTestId('route')).toHaveTextContent('/admin/dashboard');
    fireEvent.click(screen.getByRole('link', { name: 'Dashboard' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(markUsageSource).not.toHaveBeenCalled();
  });

  it('keeps Quotes current on pipeline and estimate tabs', async () => {
    render(<Fixture route="/admin/pipeline?tab=estimates" />);
    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent(/^\/admin\/pipeline$/));
    expect(screen.getByRole('link', { name: 'Quotes' })).toHaveAttribute('aria-current', 'page');
  });

  it('closes an auto-opened group when navigation leaves it, and keeps groups opened by hand', async () => {
    render(<Fixture route="/admin/invoices" />);
    expect(screen.getByRole('link', { name: 'Recovery' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Field Ops' }));
    expect(screen.getByRole('link', { name: 'Inventory' })).toBeVisible();
    fireEvent.click(screen.getByRole('link', { name: 'Dashboard' }));
    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent('/admin/dashboard'));
    expect(screen.queryByRole('link', { name: 'Recovery' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Inventory' })).toBeVisible();
    const saved = JSON.parse(localStorage.getItem('waves_admin_navigation:fixture-admin'));
    expect(saved).toMatchObject({ version: 2, groups: { fieldOps: true } });
    expect(saved.groups).not.toHaveProperty('money');
  });

  it('drops groups saved before version 2 once and keeps the pins', () => {
    localStorage.setItem('waves_admin_navigation:fixture-admin', JSON.stringify({ groups: { fieldOps: true, growth: true }, pins: ['customers'] }));
    render(<Fixture />);
    expect(screen.queryByRole('link', { name: 'Inventory' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Newsletter' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Pinned pages' })).getByRole('link', { name: 'Customers' })).toHaveAttribute('href', '/admin/customers');
  });

  it('preserves modified links without closing this drawer or attributing a new page here', () => {
    const onClose = vi.fn();
    render(<Fixture onClose={onClose} />);
    const quotes = screen.getByRole('link', { name: 'Quotes' });
    expect(quotes).toHaveAttribute('href', '/admin/pipeline?tab=leads');
    document.addEventListener('click', (event) => {
      expect(event.defaultPrevented).toBe(false);
      event.preventDefault();
    }, { once: true });
    fireEvent.click(quotes, { ctrlKey: true });
    expect(onClose).not.toHaveBeenCalled();
    expect(markUsageSource).not.toHaveBeenCalled();
  });

  it('persists expansion per account, drops retired group keys, and scopes technician access', () => {
    localStorage.setItem('waves_admin_navigation:fixture-admin', '{broken');
    const view = render(<Fixture />);
    fireEvent.click(screen.getByRole('button', { name: 'Field Ops' }));
    expect(screen.getByRole('link', { name: 'Inventory' })).toBeVisible();
    view.unmount();
    const reload = render(<Fixture />);
    expect(screen.getByRole('link', { name: 'Inventory' })).toBeVisible();
    reload.rerender(<Fixture user={{ id: 'fixture-tech', name: 'Fixture tech', role: 'technician' }} />);
    expect(screen.queryByRole('link', { name: 'Inventory' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Money' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Growth' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Quotes' })).not.toBeInTheDocument();
  });

  it('allows collapsing the active group until navigation changes', async () => {
    render(<Fixture route="/admin/invoices" />);
    await screen.findByRole('link', { name: 'Recovery' });
    fireEvent.click(screen.getByRole('button', { name: 'Money' }));
    expect(screen.queryByRole('link', { name: 'Recovery' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Money' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('announces conversations needing a reply on Messages and renders no workspace menu when disabled', () => {
    const view = render(<Fixture />);
    const messages = screen.getByRole('link', { name: 'Messages , 5 conversations needing a reply' });
    expect(messages).toHaveAttribute('href', '/admin/communications');
    expect(within(messages).getByText('5')).toHaveAttribute('aria-hidden');
    view.rerender(<Fixture enabled={false} />);
    expect(screen.queryByRole('navigation', { name: 'Admin workspaces' })).not.toBeInTheDocument();
  });

  it('toggles dark mode from the sidebar footer for both admin and technician', () => {
    try {
      render(<Fixture />);
      const toggle = screen.getByRole('switch', { name: 'Dark mode' });
      expect(toggle).toHaveAttribute('aria-checked', 'false');
      expect(document.documentElement.dataset.adminTheme).toBeUndefined();
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-checked', 'true');
      expect(document.documentElement.dataset.adminTheme).toBe('dark');
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-checked', 'false');
      expect(document.documentElement.dataset.adminTheme).toBeUndefined();
    } finally {
      delete document.documentElement.dataset.adminTheme;
    }
  });

  it('renders tree list items with decorative child icons and open/active parent states', async () => {
    render(<Fixture route="/admin/reviews" />);
    const growthBtn = screen.getByRole('button', { name: 'Growth' });
    const growthHeader = growthBtn.closest('.admin-nav-group-header');
    expect(growthBtn).toHaveAttribute('aria-expanded', 'true');
    expect(growthHeader).toHaveClass('admin-nav-group-open', 'admin-nav-group-active');

    const reviewsLink = await screen.findByRole('link', { name: 'Reviews' });
    expect(reviewsLink).toHaveAttribute('aria-current', 'page');
    expect(reviewsLink.closest('li')).toHaveClass('admin-nav-child-item');
    expect(reviewsLink.closest('ul')).toHaveClass('admin-nav-children');
    const childIcon = reviewsLink.querySelector('svg.admin-nav-child-icon');
    expect(childIcon).toBeInTheDocument();
    expect(childIcon).toHaveAttribute('aria-hidden', 'true');

    // Collapsing an active group drops the open fill class while keeping active state on the header.
    fireEvent.click(growthBtn);
    expect(growthBtn).toHaveAttribute('aria-expanded', 'false');
    expect(growthHeader).not.toHaveClass('admin-nav-group-open');
    expect(growthHeader).toHaveClass('admin-nav-group-active');
  });

  it('prefetches route chunks on pointer enter and keyboard focus', () => {
    render(<Fixture />);
    const customers = screen.getByRole('link', { name: 'Customers' });
    fireEvent.pointerEnter(customers);
    expect(preloadAdminRouteOnIntent).toHaveBeenCalledWith('/admin/customers');
    const quotes = screen.getByRole('link', { name: 'Quotes' });
    fireEvent.focus(quotes);
    expect(preloadAdminRouteOnIntent).toHaveBeenCalledWith('/admin/pipeline?tab=leads');
  });
});
