// @vitest-environment jsdom
// The late line's Text on the phone day list: what the text says, and that nothing is sent by opening it.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('../../hooks/useIsMobile', () => ({ default: () => true }));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }),
}));
vi.mock('../../components/admin/AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: () => null }));
vi.mock('../../components/schedule/RecurringAlertsBannerV2', () => ({ default: () => null }));
vi.mock('../../components/schedule/CalendarRemindersStrip', () => ({ default: () => null, ReminderModal: () => null, patchCalendarReminder: vi.fn() }));
vi.mock('./HeldVisitsStrip', () => ({ default: () => null, heldVisitFormDefaults: () => ({}) }));
vi.mock('./useDayStrips', () => ({
  default: () => ({ callers: [], unassigned: [], alerts: { alerts: [] }, reminders: {}, answered: true }), useSettledDay: (date, { reading }) => !reading, warmStrips: vi.fn(),
}));
vi.mock('../../components/schedule/BatchRainOutSheet', () => ({ default: () => null }));

const TODAY = etDateString();
const LATE = {
  id: 'svc-late', customerId: '11111111-1111-4111-8111-111111111111', customerName: 'Avery Sample', customerFirstName: 'Avery',
  customerPhone: '+19415550101', address: '123 Palm Ave', serviceType: 'General Pest Control', status: 'confirmed',
  scheduledDate: TODAY, windowStart: '15:00', windowEnd: '16:00', driveInShown: true, drivePrevName: 'Pat Sample', driveFromPrevMin: 16,
  driveLateMin: 248, driveLateWindowStart: '15:00', driveLateWindowEnd: '17:00',
};
let day;
let failDay;
let others;
let holdDay;

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  day = LATE;
  failDay = false;
  others = [];
  holdDay = null;
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
  adminFetch.mockImplementation(async (url) => {
    if (url.startsWith('/admin/schedule?date=')) {
      if (failDay) throw new Error('Server error');
      if (holdDay) await holdDay;
      return { date: TODAY, services: [day, ...others], technicians: [], products: [], types: [] };
    }
    return { comms: [], messages: [], types: [] };
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function tapLate(beforeTap = () => {}) {
  const user = { id: 'staff-admin', role: 'admin' };
  localStorage.setItem('waves_admin_user', JSON.stringify(user));
  render(
    <MemoryRouter initialEntries={[`/admin/dispatch?date=${TODAY}`]}>
      <Routes>
        <Route element={<Outlet context={{ user }} />}>
          <Route path="/admin/dispatch" element={<DispatchPageV2 />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  const button = await screen.findByRole('button', { name: 'Text customer about running late' });
  beforeTap();
  fireEvent.click(button);
}
async function openLateText(beforeTap) {
  await tapLate(beforeTap);
  return screen.findByRole('textbox', { name: 'Message to Avery Sample' });
}
const CHECK = /Over 2 hours late/;

it('says how late the stop is at the tap, not at page load, and sends nothing', async () => {
  const box = await openLateText(() => { day = { ...LATE, driveLateMin: 62 }; });
  expect(box).toHaveValue("Hi Avery, it's Waves. We're running about 1 hour behind your 3:00\u20135:00 PM window. Sorry for the wait!");
  expect(screen.queryByText(CHECK)).toBeNull();
  expect(adminFetch.mock.calls.filter(([url]) => url === '/admin/communications/sms')).toEqual([]);
});

it('falls back to the figure on the line when the day cannot be read, and asks for a check past 2 hours', async () => {
  const box = await openLateText(() => { failDay = true; });
  expect(box.value).toContain('about 4 hours 10 minutes behind');
  expect(screen.getByText(CHECK)).toBeInTheDocument();
});

it('opens an empty box when the stop is no longer late', async () => {
  const box = await openLateText(() => { day = { ...LATE, driveLateMin: 0 }; });
  expect(box).toHaveValue('');
});

it('never replaces another customer opened while the late text was still loading', async () => {
  others = [{
    ...LATE, id: 'svc-b', customerId: '22222222-2222-4222-8222-222222222222', customerName: 'Blake Sample', customerFirstName: 'Blake',
    customerPhone: '+19415550102', windowStart: '08:00', windowEnd: '09:00', driveInShown: false, driveLateMin: 0,
  }];
  let finish;
  await tapLate(() => { holdDay = new Promise((resolve) => { finish = resolve; }); });
  fireEvent.click(screen.getByRole('button', { name: 'Text Blake Sample' }));
  expect(await screen.findByRole('textbox', { name: 'Message to Blake Sample' })).toHaveValue('');
  await act(async () => { finish(); await holdDay; });
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 50); }); });
  expect(screen.getByRole('textbox', { name: 'Message to Blake Sample' })).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'Message to Avery Sample' })).toBeNull();
});

it('works the same on an assigned stop, whose row then has no second Text button', async () => {
  day = { ...LATE, technicianId: 'tech-1' };
  await tapLate();
  const card = document.querySelector('[data-place-id]').closest('section');
  expect(within(card).getAllByRole('button', { name: /^Text/ })).toHaveLength(1);
  expect(within(card).getByRole('button', { name: 'Text customer about running late' })).toBeInTheDocument();
  expect((await screen.findByRole('textbox', { name: 'Message to Avery Sample' })).value).toContain('about 4 hours 10 minutes behind');
});
