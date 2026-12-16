// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/adminAuth';
import { saveOfflineScheduleSnapshot } from '../../lib/adminOfflineCore';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('../../components/schedule/TimeGridDay', () => ({
  default: ({ services = [] }) => (
    <div data-testid="day-grid">{services.map((s) => s.customerName).join(', ')}</div>
  ),
}));
vi.mock('../../components/schedule/TimeGridDays', () => ({
  default: () => <div data-testid="week-grid">Failed to load this week</div>,
}));
vi.mock('../../components/schedule/MobileDispatchList', async (original) => ({
  ...await original(),
  default: ({ mode, services = [] }) => (
    <div data-testid={`mobile-${mode}`}>
      {mode === 'day' ? services.map((s) => s.customerName).join(', ') : 'Mobile week'}
    </div>
  ),
}));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }),
}));

function seedStaffSession() {
  localStorage.setItem('waves_admin_token', 'test-staff-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 7, role: 'admin', name: 'Adam' }));
}

const ORIGINAL_INNER_WIDTH = window.innerWidth;

function stubViewport(isMobile) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: isMobile ? 390 : 1280,
  });
  vi.stubGlobal('matchMedia', () => ({
    matches: isMobile,
    addEventListener() {},
    removeEventListener() {},
  }));
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: ORIGINAL_INNER_WIDTH,
  });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('DispatchPageV2 offline day-view fallback', () => {
  it('switches desktop default week view to day view when reopened offline with a cached snapshot', async () => {
    const today = etDateString();
    seedStaffSession();
    saveOfflineScheduleSnapshot({
      staffId: '7',
      role: 'admin',
      date: today,
      scheduleData: {
        date: today,
        services: [{ id: 101, customerName: 'Oak Lane Test', address: '123 Oak Ln', status: 'scheduled' }],
        technicians: [],
        techSummary: [],
      },
    });
    stubViewport(false);
    vi.mocked(adminFetch).mockRejectedValue(new TypeError('Failed to fetch'));

    render(
      <MemoryRouter initialEntries={['/admin/dispatch']}>
        <DispatchPageV2 activeTab="board" />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('dispatch-offline-banner')).toBeInTheDocument();
    expect(screen.getByTestId('day-grid')).toHaveTextContent('Oak Lane Test');
    expect(screen.queryByTestId('week-grid')).not.toBeInTheDocument();
  });

  it('switches mobile week view back to day view when offline fallback activates', async () => {
    const today = etDateString();
    seedStaffSession();
    stubViewport(true);
    let offline = false;
    vi.mocked(adminFetch).mockImplementation(async (path) => {
      if (offline) throw new TypeError('Failed to fetch');
      if (path.startsWith('/admin/schedule?')) {
        return {
          date: today,
          services: [{ id: 101, customerName: 'Today Live', address: '100 Main St', status: 'scheduled' }],
          technicians: [],
          techSummary: [],
        };
      }
      return { products: [], types: [] };
    });

    render(
      <MemoryRouter initialEntries={['/admin/dispatch']}>
        <DispatchPageV2 activeTab="board" />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('mobile-day')).toHaveTextContent('Today Live');

    fireEvent.click(screen.getByRole('button', { name: 'Week' }));
    expect(await screen.findByTestId('mobile-week')).toBeInTheDocument();

    offline = true;
    window.dispatchEvent(new Event('online'));

    expect(await screen.findByTestId('dispatch-offline-banner')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-day')).toHaveTextContent('Today Live');
    expect(screen.queryByTestId('mobile-week')).not.toBeInTheDocument();
  });
});
