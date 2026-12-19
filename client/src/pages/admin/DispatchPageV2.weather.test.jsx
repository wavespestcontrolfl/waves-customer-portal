// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';

const mobileListProps = vi.fn();
vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('../../components/schedule/TimeGridDay', () => ({ default: () => <div>Schedule visits</div> }));
vi.mock('../../components/schedule/MobileDispatchList', () => ({ default: (props) => { mobileListProps(props); return <div data-testid="mobile-dispatch-mock" />; } }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false, useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }) }));
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each([
  [{}, 'Weather unavailable', 'Unknown'],
  [{ temp: 0, rainProbability: 0, windSpeed: 0 }, '0°F', 'Go'],
  [{ temp: 77, rainProbability: 0, windSpeed: 0 }, '77°F', 'Go'],
  [{ temp: 77, rainProbability: 10 }, '77°F', 'Unknown'],
  [{ temp: 77, windSpeed: 5 }, '77°F', 'Unknown'],
  [{ rainProbability: 51 }, 'Weather unavailable', 'Hold'],
  [{ windSpeed: 16 }, 'Weather unavailable', 'Check wind'],
  [{ temp: 77, rainProbability: 10, windSpeed: 16 }, '77°F', 'Check wind'],
  [{ temp: 77, rainProbability: 51, windSpeed: 16 }, '77°F', 'Hold'],
  [{ temp: 77, rainProbability: 50, windSpeed: 15 }, '77°F', 'Go'],
])('renders measured versus unavailable weather: %j', async (weather, temperature, assessment) => {
  vi.mocked(adminFetch).mockImplementation(async path => path.startsWith('/admin/schedule?')
    ? { services: [], technicians: [], weather }
    : { products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-05']}><DispatchPageV2 activeTab="board" /></MemoryRouter>);
  const spray = await screen.findByText(`Spray: ${assessment}`);
  expect(spray).not.toHaveClass('uppercase');
  expect(spray).not.toHaveClass('tracking-label');
  expect(spray.closest('.schedule-status-item')?.querySelector('svg')).not.toBeNull();
  expect(screen.getByText(temperature)).toBeInTheDocument();
  expect(screen.queryByText('82°F')).not.toBeInTheDocument();
  expect(screen.getByText('Schedule visits')).toBeInTheDocument();
});

it('hands dayWeather into MobileDispatchList on mobile and omits the separate desktop weather bar', async () => {
  vi.stubGlobal('innerWidth', 390);
  vi.mocked(adminFetch).mockImplementation(async (path) => (path.startsWith('/admin/schedule?')
    ? { services: [], technicians: [], weather: { temp: 57, windSpeed: 5, rainProbability: 0 } }
    : { products: [], types: [] }));
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-05']}><DispatchPageV2 activeTab="board" /></MemoryRouter>);
  await screen.findByTestId('mobile-dispatch-mock');
  expect(screen.queryByTestId('schedule-weather-bar')).toBeNull();
  const latest = mobileListProps.mock.calls.at(-1)?.[0];
  expect(latest?.dayWeather).toMatchObject({
    weatherTemp: 57,
    windSpeed: 5,
    rainProbability: 0,
    sprayStatus: 'GO',
  });
});
