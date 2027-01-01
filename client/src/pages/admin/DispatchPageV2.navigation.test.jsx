// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import VisitDetailsButton from '../../components/schedule/VisitDetailsButton';
import ScheduleSaveNotice, { clearScheduleSaveNotices } from '../../components/schedule/ScheduleSaveNotice';
import { adminFetch } from '../../utils/admin-fetch';
import { forgetLastLists } from '../../lib/adminReadCache';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
const enabledVisit = { id: 'service-one', visitId: 'visit-one', visitCloseoutEnabled: true, visitCloseoutPacket: null };
// A feed row carries customerAskedTime (the office fields), so the editor opens at once instead of reading them first.
const enabledStandalone = { id: 'service-standalone', visitId: null, visitCloseoutEnabled: true, visitCloseoutPacket: null, customerAskedTime: null };
vi.mock('./SchedulePage', () => ({
  CompletionPanel: () => null,
  RescheduleModal: ({ service }) => <div>Move visit {service.id}</div>,
  EditServiceModal: ({ service }) => <div>Editing service {service.id}</div>,
  ProtocolPanel: ({ service, initialSection }) => <div>Protocol panel {service.id} on {String(initialSection)}</div>,
  completionResumeOwed: () => false,
}));
vi.mock('../../components/schedule/TimeGridDay', async (importOriginal) => ({ ...(await importOriginal()), default: ({ onEdit, onViewCustomer, services = [] }) => <div>Schedule visits {services.map((service) => service.customerName).join(', ')}
  <button onClick={() => onViewCustomer(services[0])}>Open customer</button>
  {services[0] && <VisitDetailsButton service={services[0]} />}
  <button onClick={() => onEdit(enabledVisit)}>Open day visit</button>
  <button onClick={() => onEdit(enabledStandalone)}>Open standalone day</button>
</div> }));
vi.mock('../../components/schedule/ScheduleCustomerSidebar', () => ({
  default: ({ service }) => <div>Technician sidebar for {service.customerId}</div>,
}));
const appointmentModalState = vi.hoisted(() => ({ props: null }));
vi.mock('../../components/schedule/CreateAppointmentModal', () => ({
  default: (props) => {
    appointmentModalState.props = props;
    return <div role="dialog">New booking for {props.defaultDate}</div>;
  },
}));
vi.mock('../../components/schedule/MobileDispatchList', () => ({ default: ({ held, services = [], onEdit }) => <div data-testid="mobile-day">
  {services.map((service) => <button key={service.id} data-list-held={held} aria-label={`Open mobile ${service.customerName}`} onClick={() => onEdit(service)}>Mobile visit</button>)}
</div> }));
const projectModalState = vi.hoisted(() => ({ props: null }));
vi.mock('../../components/tech/CreateProjectModal', () => ({
  default: (props) => { projectModalState.props = props; return <div role="dialog" aria-label="Project report fixture" />; },
  wdoFeeSeedFromVisit: () => 175,
}));
vi.mock('./ProjectsPage', () => ({ ProjectDetail: ({ projectId }) => <div>Existing report {projectId}</div> }));
vi.mock('../../components/schedule/MobileAppointmentDetailSheet', () => ({ default: ({ service, onCompleteService }) => <button
  onClick={() => onCompleteService(service)}
>Complete details {service.linkedProject?.id || 'unlinked'}</button> }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false, useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }) }));
vi.mock('../../components/admin/VisitCloseoutSheet', () => ({ default: ({ visitId, openedFrom }) => <div data-minutes={openedFrom?.onSiteMinutes}>Visit closeout {visitId}</div> }));
beforeEach(() => {
  projectModalState.props = null;
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.removeItem('waves_admin_user'); });

it.each([
  ['admin', 'confirmed', 'service-one', true],
  ['admin', 'completed', 'service-one', false],
  ['admin', 'confirmed', 'different', false],
  ['technician', 'confirmed', 'service-one', false],
])('opens only eligible move links for %s and %s (%s)', async (role, status, moveId, eligible) => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role }));
  const visit = { ...enabledVisit, customerAskedTime: null, status, customerName: 'Fixture' };
  vi.mocked(adminFetch).mockImplementation(async (url) => url.includes('/schedule?')
    ? { ...schedulePayload('2026-09-30'), services: [visit] } : {});
  render(<MemoryRouter initialEntries={[`/admin/dispatch?date=2026-09-30&appointment=service-one&moveVisit=${moveId}`]}>
    <DispatchPageV2 />
  </MemoryRouter>);
  if (eligible) expect(await screen.findByText('Move visit service-one')).toBeInTheDocument();
  else expect(await screen.findByText('Complete details unlinked')).toBeInTheDocument();
  expect(adminFetch.mock.calls.some(([url]) => url.includes('products/catalog'))).toBe(false);
  expect(adminFetch.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function schedulePayload(date, customerName) {
  return {
    date,
    services: customerName ? [{ id: customerName, customerName }] : [],
    technicians: [],
    products: [],
    types: [],
  };
}

it('retries a day that did not load', async () => {
  let scheduleLoads = 0;
  let finishRetry;
  vi.mocked(adminFetch).mockImplementation((url) => {
    if (url === '/admin/dispatch/products/catalog?fields=form') return Promise.resolve({ products: [] });
    if (url === '/admin/schedule?date=2026-09-30') {
      scheduleLoads += 1;
      if (scheduleLoads === 1) return Promise.reject(new Error('Network unavailable'));
      return new Promise((resolve) => { finishRetry = resolve; });
    }
    return Promise.resolve({});
  });
  render(
    <MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}>
      <DispatchPageV2 />
    </MemoryRouter>,
  );

  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load schedule: Network unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Loading schedule…')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

  await act(async () => finishRetry(schedulePayload('2026-09-30', 'Recovered visit')));
  expect(await screen.findByText(/Recovered visit/)).toBeInTheDocument();
});

it('keeps the date controls over a day that did not load', async () => {
  vi.mocked(adminFetch).mockImplementation((url) => (
    url === '/admin/schedule?date=2026-09-30' ? Promise.reject(new Error('Network unavailable')) : Promise.resolve(schedulePayload('2026-10-01', 'Next day visit'))
  ));
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}><DispatchPageV2 /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load schedule: Network unavailable');
  expect(screen.queryByRole('button', { name: 'Block Time' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(await screen.findByText(/Next day visit/)).toBeInTheDocument();
});


vi.mock('../../components/schedule/TimeGridDays', () => ({ default: ({ date, dayCount, onEdit, onChange }) => <div>Grid date: {date}<button onClick={() => onEdit(enabledVisit)}>Open {dayCount}-day visit</button><button onClick={() => onChange()}>Grid changed {dayCount}</button></div> }));
vi.mock('../../components/schedule/CalendarViewsV2', async importOriginal => ({
  ...await importOriginal(), MonthViewV2: ({date}) => <div>Month date: {date}</div>,
}));

it.each([
  ['2026-09-09', 'Sep 7 – Sep 11, 2026', '2026-09-16', 'Sep 14 – Sep 18, 2026'],
  ['2026-09-30', 'Sep 28 – Oct 2, 2026', '2026-10-07', 'Oct 5 – Oct 9, 2026'],
  ['2026-12-30', 'Dec 28 – Jan 1, 2027', '2027-01-06', 'Jan 4 – Jan 8, 2027'],
])('navigates adjacent workweeks from %s with matching date headings', async (date, heading, nextDate, nextHeading) => {
  vi.mocked(adminFetch).mockResolvedValue({ services: [], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date='+date]}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', {name:'5-Day'}));
  expect(screen.getByText(heading)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name:'Next', exact:true}));
  await screen.findByText('Grid date: '+nextDate);
  expect(screen.getByText(nextHeading)).toBeInTheDocument();
  expect(adminFetch).toHaveBeenCalledWith('/admin/schedule?date='+nextDate, { dedup: true });
  fireEvent.click(screen.getByRole('button', {name:'Prev', exact:true}));
  await screen.findByText('Grid date: '+date);
  expect(screen.getByText(heading)).toBeInTheDocument();
});

it.each([
  ['Day', '2026-10-01'], ['Week', '2026-10-07'], ['Month', '2026-10-30'],
])('preserves %s navigation across a month boundary', async (mode, nextDate) => {
  vi.mocked(adminFetch).mockResolvedValue({ services: [], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-30']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click((await screen.findAllByRole('button', {name:mode, exact:true}))[0]);
  fireEvent.click(screen.getByRole('button', {name:'Next', exact:true}));
  (await screen.findAllByRole('button', {name:mode, exact:true}))[0];
  expect(adminFetch).toHaveBeenCalledWith('/admin/schedule?date='+nextDate, { dedup: true });
});

it.each([
  ['Day', 'Open day visit'],
  ['5-Day', 'Open 5-day visit'],
  ['Week', 'Open 7-day visit'],
])('opens an enabled unsubmitted combined visit from the desktop %s calendar', async (mode, entryName) => {
  vi.mocked(adminFetch).mockResolvedValue({ services: [enabledVisit], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click((await screen.findAllByRole('button', { name: mode, exact: true }))[0]);
  fireEvent.click(await screen.findByRole('button', { name: entryName }));
  expect(await screen.findByText('Visit closeout visit-one')).toBeInTheDocument();
});

it("carries the truck's minutes from the closeout link into a combined visit", async () => {
  vi.mocked(adminFetch).mockResolvedValue({ services: [enabledVisit], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={[`/admin/dispatch?tab=schedule&date=2026-09-12&completeService=${enabledVisit.id}&completeSheet=1&onSiteMinutes=34`]}><DispatchPageV2 /></MemoryRouter>);
  expect(await screen.findByText('Visit closeout visit-one')).toHaveAttribute('data-minutes', '34');
});

it('keeps a standalone row in the normal editor when the legacy gate marks every row enabled', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.mocked(adminFetch).mockResolvedValue({ services: [enabledStandalone], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open standalone day' }));
  expect(await screen.findByText('Editing service service-standalone')).toBeInTheDocument();
  expect(screen.queryByText(/Visit closeout/)).not.toBeInTheDocument();
});

it('keeps a reopened draft open when a cancelled booking finishes in the background', async () => {
  const refresh = deferred();
  let nextDateLoads = 0;
  vi.mocked(adminFetch).mockImplementation((url) => {
    if (url === '/admin/dispatch/products/catalog?fields=form') return Promise.resolve({ products: [] });
    if (url === '/admin/schedule?date=2026-09-30') {
      return Promise.resolve(schedulePayload('2026-09-30', 'First day'));
    }
    if (url === '/admin/schedule?date=2026-10-01') {
      nextDateLoads += 1;
      return nextDateLoads === 1
        ? Promise.resolve(schedulePayload('2026-10-01', 'Next day'))
        : refresh.promise;
    }
    return Promise.resolve(schedulePayload('', null));
  });
  const setOpenCreateHandler = vi.fn();
  render(
    <MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}>
      <DispatchPageV2 setOpenCreateHandler={setOpenCreateHandler} />
    </MemoryRouter>,
  );
  await screen.findByText(/First day/);
  await waitFor(() => expect(setOpenCreateHandler).toHaveBeenCalled());

  act(() => setOpenCreateHandler.mock.calls.at(-1)[0]());
  await waitFor(() => expect(appointmentModalState.props).not.toBeNull());
  const firstOnCreated = appointmentModalState.props.onCreated;
  act(() => appointmentModalState.props.onClose());
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true }));
  await screen.findByText(/Next day/);
  act(() => setOpenCreateHandler.mock.calls.at(-1)[0]());
  expect(await screen.findByRole('dialog')).toHaveTextContent('2026-10-01');

  act(() => firstOnCreated({ id: 'created' }, { background: true }));
  expect(screen.getByRole('dialog')).toHaveTextContent('2026-10-01');
  expect(screen.queryByText('Loading schedule…')).not.toBeInTheDocument();
  await act(async () => {
    refresh.resolve(schedulePayload('2026-10-01', 'Background refresh'));
  });
  expect(await screen.findByText(/Background refresh/)).toBeInTheDocument();
  expect(screen.getByRole('dialog')).toHaveTextContent('2026-10-01');
});

it('discards a refresh response after its date is no longer displayed', async () => {
  const staleRefresh = deferred();
  let firstDateLoads = 0;
  vi.mocked(adminFetch).mockImplementation((url) => {
    if (url === '/admin/dispatch/products/catalog?fields=form') return Promise.resolve({ products: [] });
    if (url === '/admin/schedule?date=2026-09-30') {
      firstDateLoads += 1;
      return firstDateLoads === 1
        ? Promise.resolve(schedulePayload('2026-09-30', 'First day'))
        : staleRefresh.promise;
    }
    if (url === '/admin/schedule?date=2026-10-01') {
      return Promise.resolve(schedulePayload('2026-10-01', 'Current day'));
    }
    return Promise.resolve(schedulePayload('', null));
  });
  const setOpenCreateHandler = vi.fn();
  render(
    <MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}>
      <DispatchPageV2 setOpenCreateHandler={setOpenCreateHandler} />
    </MemoryRouter>,
  );
  await screen.findByText(/First day/);
  await waitFor(() => expect(setOpenCreateHandler).toHaveBeenCalled());
  act(() => setOpenCreateHandler.mock.calls.at(-1)[0]());
  act(() => appointmentModalState.props.onCreated({}, { background: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true }));
  expect(await screen.findByText(/Current day/)).toBeInTheDocument();

  await act(async () => {
    staleRefresh.resolve(schedulePayload('2026-09-30', 'Stale first day'));
  });
  expect(screen.getByText(/Current day/)).toBeInTheDocument();
  expect(screen.queryByText(/Stale first day/)).not.toBeInTheDocument();
});

vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: () => <div>Day strip</div> }));

it('a technician gets no revenue chip on the Schedule tab (owner D2 A, 2026-11-04)', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
  vi.mocked(adminFetch).mockResolvedValue({ services: [{ id: 's1', status: 'confirmed', estimatedPrice: 1234, customerName: 'Pat Example', windowStart: '09:00', windowEnd: '10:00', scheduledDate: '2026-09-12' }], technicians: [], products: [], types: [] });
  const { container } = render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  await screen.findByText(/services/);
  expect(container.textContent).not.toMatch(/\$1,234/);
  expect(container.textContent).not.toMatch(/revenue/);
});

// On a computer both stay above the day (owner 2026-12-24); on a phone Block is on each stop.
it.each([['admin', true], ['technician', false]])('shows Block Time and Rain-Out Route on a wide screen to %s: %s', async (role, shown) => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role }));
  vi.mocked(adminFetch).mockResolvedValue({ services: [], technicians: [], products: [], types: [], rainoutBatchMover: true });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  await screen.findByText(/services/);
  for (const name of ['Block Time', 'Rain-Out Route']) expect(Boolean(screen.queryByRole('button', { name }))).toBe(shown);
});

it('an admin still sees the revenue chip on the Schedule tab', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.mocked(adminFetch).mockResolvedValue({ services: [{ id: 's1', status: 'confirmed', estimatedPrice: 1234, customerName: 'Pat Example', windowStart: '09:00', windowEnd: '10:00', scheduledDate: '2026-09-12' }], technicians: [], products: [], types: [] });
  const { container } = render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  await screen.findByText(/services/);
  expect(container.textContent).toMatch(/\$1,234\.00\s*revenue/);
});

it.each(['Week', 'Month', 'List', '5-Day'])('a phone shows the day alone, and %s left open on a wide screen is still there on it', async (name) => {
  const width = (px) => { vi.stubGlobal('innerWidth', px); act(() => { window.dispatchEvent(new Event('resize')); }); };
  width(1440);
  vi.mocked(adminFetch).mockResolvedValue({ services: [], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name, exact: true }));
  width(390);
  expect(await screen.findByTestId('mobile-day')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^(Day|5-Day|Week|Month|List)$/ })).toBeNull();
  width(1440);
  expect(await screen.findByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByTestId('mobile-day')).toBeNull();
});

// The List row has no note; the sheet must get the day feed's row, or saving a note there replaces the stored one.
it('List opens the full visit for a technician, never the partial row', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role: 'technician' }));
  vi.stubGlobal('innerWidth', 1440);
  const row = { id: 'service-one', customerName: 'Fixture', scheduledDate: '2026-09-30', status: 'confirmed' };
  let fullVisits = [];
  fetch.mockImplementation(async (url) => ({ ok: true, json: async () => String(url).includes('/schedule/list') ? { services: [row], total: 1 } : { alerts: [] } }));
  vi.mocked(adminFetch).mockImplementation(async (url) => url === '/admin/schedule?date=2026-09-30'
    ? { services: fullVisits, technicians: [] } : { services: [], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /><ScheduleSaveNotice /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'List', exact: true }));
  const open = await screen.findByRole('button', { name: /Open appointment: Fixture/ });
  fireEvent.click(open);
  expect(await screen.findByText("Couldn't open that visit. Try again.")).toBeInTheDocument();
  expect(screen.queryByText(/Complete details/)).not.toBeInTheDocument();
  fullVisits = [{ ...row, notes: 'Stored note', linkedProject: { id: 'full-visit' } }];
  fireEvent.click(open);
  expect(await screen.findByText('Complete details full-visit')).toBeInTheDocument();
  act(() => clearScheduleSaveNotices());
});

it('List opens the editor in place for the office on desktop', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role: 'admin' }));
  vi.stubGlobal('innerWidth', 1440);
  const row = { ...enabledStandalone, customerName: 'Fixture', scheduledDate: '2026-09-30', status: 'confirmed' };
  fetch.mockImplementation(async (url) => ({ ok: true, json: async () => String(url).includes('/schedule/list') ? { services: [row], total: 1 } : { alerts: [] } }));
  vi.mocked(adminFetch).mockResolvedValue({ services: [], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'List', exact: true }));
  fireEvent.click(await screen.findByRole('button', { name: /Open appointment: Fixture/ }));
  expect(await screen.findByText('Editing service service-standalone')).toBeInTheDocument();
});

async function openSavedReport(loadTypes = () => ({ types: {} })) {
  vi.stubGlobal('innerWidth', 390);
  const service = { id: 'wdo-service', customerName: 'WDO customer', status: 'confirmed', scheduledDate: '2026-09-12', completionProfile: { projectBacked: true, projectType: 'wdo_inspection' } };
  vi.mocked(adminFetch).mockImplementation(async (url) => url === '/admin/projects/types'
    ? loadTypes() : { services: [service], technicians: [], products: [], types: [] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);

  fireEvent.click(await screen.findByRole('button', { name: 'Open mobile WDO customer' }));
  await screen.findByRole('dialog', { name: 'Project report fixture' });
  const created = { id: 'created-project', status: 'draft' };
  act(() => { projectModalState.props.onCreated(created); projectModalState.props.onViewDetails(created); });

  fireEvent.click(await screen.findByRole('button', { name: 'Complete details created-project' }));
  return screen.findByText('Existing report created-project');
}

it('opens a WDO saved for later on its own form again, and in the report editor once it was sent', async () => {
  vi.stubGlobal('innerWidth', 390);
  const service = { id: 'wdo-service', customerName: 'WDO customer', status: 'confirmed', scheduledDate: '2026-09-12', completionProfile: { projectBacked: true, projectType: 'wdo_inspection' }, linkedProject: { id: 'saved-wdo', status: 'draft' } };
  vi.mocked(adminFetch).mockResolvedValue({ services: [service], technicians: [], products: [], types: {} });
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  const openVisit = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Open mobile WDO customer' }));
    await screen.findByRole('dialog', { name: 'Project report fixture' });
  };
  await openVisit();
  expect(projectModalState.props.resumeProjectId).toBe('saved-wdo');
  act(() => { projectModalState.props.onCreated(service.linkedProject, { savedForLater: true }); projectModalState.props.onClose(); });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Project report fixture' })).not.toBeInTheDocument());
  expect(screen.queryByText('Existing report saved-wdo')).not.toBeInTheDocument();

  await openVisit();
  act(() => { projectModalState.props.onCreated({ id: 'saved-wdo', status: 'sent' }); projectModalState.props.onClose(); });
  expect(await screen.findByText('Existing report saved-wdo')).toBeInTheDocument();
});

it('carries a newly saved project through Details before completion is reopened', async () => {
  expect(await openSavedReport()).toBeInTheDocument();
});

it('shows missing report fields and retries in place without closing the editor', async () => {
  const loadTypes = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ types: {} })
    .mockResolvedValueOnce({ types: { wdo_inspection: { name: 'Inspection' } } });
  const editor = await openSavedReport(loadTypes);
  const retry = async () => fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Could not load report fields.')).toBeInTheDocument();
  await retry();
  await waitFor(() => expect(loadTypes).toHaveBeenCalledTimes(2));
  await retry();
  await waitFor(() => expect(loadTypes).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(screen.queryByText('Could not load report fields.')).not.toBeInTheDocument());
  expect(editor).toBeInTheDocument();
});


it('recovers a failed day load when a late booking refresh succeeds', async () => {
  let nextDayLoads = 0;
  vi.mocked(adminFetch).mockImplementation((url) => {
    if (url === '/admin/dispatch/products/catalog?fields=form') return Promise.resolve({ products: [] });
    if (url === '/admin/schedule?date=2026-10-01' && ++nextDayLoads === 1) {
      return Promise.reject(new Error('Day unavailable'));
    }
    return Promise.resolve(schedulePayload('2026-10-01', 'Recovered schedule'));
  });
  const setOpenCreateHandler = vi.fn();
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}>
    <DispatchPageV2 setOpenCreateHandler={setOpenCreateHandler} />
  </MemoryRouter>);
  await screen.findByText(/Recovered schedule/);
  await waitFor(() => expect(setOpenCreateHandler).toHaveBeenCalled());
  act(() => setOpenCreateHandler.mock.calls.at(-1)[0]());
  const lateRefresh = appointmentModalState.props.onCreated;
  act(() => appointmentModalState.props.onClose());
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true }));
  await screen.findByText(/Failed to load schedule: Day unavailable/);
  act(() => lateRefresh({}, { background: true }));
  expect(await screen.findByText(/Recovered schedule/)).toBeInTheDocument();
  expect(screen.queryByText(/Failed to load schedule/)).not.toBeInTheDocument();
});


it.each(['success', 'failure', 'new-failure'])('keeps the latest same-day outcome when an older load settles (%s)', async (outcome) => {
  const older = deferred();
  let nextDayLoads = 0;
  vi.mocked(adminFetch).mockImplementation((url) => {
    if (url === '/admin/dispatch/products/catalog?fields=form') return Promise.resolve({ products: [] });
    if (url === '/admin/schedule?date=2026-10-01') {
      nextDayLoads += 1;
      if (nextDayLoads === 1) return older.promise;
      if (outcome === 'new-failure') return Promise.reject(new Error('Latest error'));
    }
    return Promise.resolve(schedulePayload(url === '/admin/schedule?date=2026-09-30' ? '2026-09-30' : '2026-10-01', 'Current schedule'));
  });
  const setOpenCreateHandler = vi.fn();
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}>
    <DispatchPageV2 setOpenCreateHandler={setOpenCreateHandler} />
  </MemoryRouter>);
  await screen.findByText(/Current schedule/);
  await waitFor(() => expect(setOpenCreateHandler).toHaveBeenCalled());
  act(() => setOpenCreateHandler.mock.calls.at(-1)[0]());
  const lateRefresh = appointmentModalState.props.onCreated;
  act(() => appointmentModalState.props.onClose());
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true }));
  await screen.findByText('Loading schedule…');
  act(() => lateRefresh({}, { background: true }));
  const expected = outcome === 'new-failure' ? /Latest error/ : /Current schedule/;
  expect(await screen.findByText(expected)).toBeInTheDocument();
  expect(screen.queryByText('Loading schedule…')).not.toBeInTheDocument();
  await act(async () => older.resolve(outcome === 'failure'
    ? Promise.reject(new Error('Stale error'))
    : schedulePayload('2026-10-01', 'Stale schedule')));
  expect(screen.getByText(expected)).toBeInTheDocument();
  expect(screen.queryByText(/Stale schedule|Stale error/)).not.toBeInTheDocument();
});

it('opens the selected visit from the target day instead of editing the partial search row', async () => {
  const visit = { id: 'target', customerName: 'Test House', scheduledDate: '2026-10-01', serviceType: 'Quarterly service', address: '22 Sample Way' };
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    if (url.startsWith('/admin/schedule/list?')) return { services: [visit] };
    if (url === '/admin/schedule?date=2026-10-01') return {
      ...schedulePayload('2026-10-01'), services: [{ ...visit, customerAskedTime: null, linkedProject: { id: 'fresh' } }],
    };
    return schedulePayload('2026-09-30', 'Earlier day');
  });
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}><DispatchPageV2 /></MemoryRouter>);
  await screen.findByText(/Earlier day/);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'House' } });
  fireEvent.click(await screen.findByRole('button', { name: /Quarterly service.*22 Sample Way/ }));
  expect(await screen.findByText('Complete details fresh')).toBeInTheDocument();
  expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveValue('');
});

function MissingAppointmentLink() {
  const navigate = useNavigate();
  return <button onClick={() => navigate('/admin/dispatch?date=2026-09-30&appointment=missing')}>Missing appointment link</button>;
}

it('says over the day that a linked visit is gone, also after a background refresh', async () => {
  vi.mocked(adminFetch).mockResolvedValue(schedulePayload('2026-09-30', 'Current schedule'));
  const setOpenCreateHandler = vi.fn();
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}>
    <MissingAppointmentLink />
    <DispatchPageV2 setOpenCreateHandler={setOpenCreateHandler} />
  </MemoryRouter>);
  await screen.findByText(/Current schedule/);
  await waitFor(() => expect(setOpenCreateHandler).toHaveBeenCalled());
  act(() => setOpenCreateHandler.mock.calls.at(-1)[0]());
  const lateRefresh = appointmentModalState.props.onCreated;
  act(() => appointmentModalState.props.onClose());
  fireEvent.click(screen.getByRole('button', { name: 'Missing appointment link' }));
  await screen.findByRole('dialog', { name: 'Visit not on this day' });
  await act(async () => lateRefresh({}, { background: true }));
  expect(screen.getByRole('dialog', { name: 'Visit not on this day' })).toBeInTheDocument();
  expect(screen.getByText(/Current schedule/)).toBeInTheDocument();
});

it('shows a held visit above the stops and Book it opens the new-appointment modal on its day, time and customer', async () => {
  // The held-visits strip is office-only (a technician's request answers 403).
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  const held = {
    call_log_id: 'call-held', kind: 'confirmed', date_et: '2026-10-14', minutes: 660, time_label: '11:00 AM',
    caller_name: 'Pat Sample', phone: '+19415550100', address: { line1: '12 Test Lane', city: 'Bradenton', zip: '34205' },
    service: 'General Pest Control', call_at: '2026-10-12T14:30:00.000Z', customer_id: 'cust-1', notes: null,
  };
  const offHour = { ...held, call_log_id: 'call-off-hour', minutes: 870, time_label: '2:30 PM', customer_id: null };
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    if (url.startsWith('/admin/schedule/held-visits')) return { heldVisits: [held, offHour] };
    if (url === '/admin/customers/cust-1?view=booking') return { customer: { id: 'cust-1', firstName: 'Pat', lastName: 'Sample', phone: '+19415550100', address: { line1: '12 Test Lane', city: 'Bradenton', zip: '34205' } } };
    return { services: [], technicians: [], products: [], types: [] };
  });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-10-14']}><DispatchPageV2 /></MemoryRouter>);
  expect(await screen.findByRole('region', { name: 'Needs someone' })).toBeInTheDocument();
  expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/held-visits?date=2026-10-14');
  // An off-hour slot is not prefilled: the form must make the person pick a time, and the agreed time rides in the notes.
  fireEvent.click(screen.getAllByRole('button', { name: 'Book' })[1]);
  await screen.findByRole('dialog');
  expect(appointmentModalState.props).toMatchObject({
    defaultDate: '2026-10-14', requireTimeChoice: true,
    defaultInternalNotes: 'Booked from a phone call. Call ID: call-off-hour. Time agreed on the call: 2:30 PM. Visits start on the hour: agree a whole-hour time with the caller. Address stated on the call: 12 Test Lane, Bradenton, 34205.',
  });
  expect(appointmentModalState.props.defaultWindowStart).toBeUndefined();
  act(() => appointmentModalState.props.onClose());
  fireEvent.click(screen.getAllByRole('button', { name: 'Book' })[0]);
  await screen.findByRole('dialog');
  expect(appointmentModalState.props).toMatchObject({
    defaultDate: '2026-10-14', defaultWindowStart: '11:00', defaultCustomer: expect.objectContaining({ id: 'cust-1', firstName: 'Pat', lastName: 'Sample' }),
    // The call marker rides into the visit's internal notes, so the booked visit carries the call.
    defaultInternalNotes: 'Booked from a phone call. Call ID: call-held. Address stated on the call: 12 Test Lane, Bradenton, 34205.', requireTimeChoice: false,
  });
});

it('asks for the visits nobody has only on a phone and only for the office', async () => {
  const asked = () => vi.mocked(adminFetch).mock.calls.some(([url]) => url === '/admin/schedule/unassigned');
  const open = async (role, phone) => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role }));
    vi.stubGlobal('matchMedia', (query) => ({ matches: phone && /max-width/.test(query), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    vi.stubGlobal('innerWidth', phone ? 390 : 1440);
    vi.mocked(adminFetch).mockClear();
    vi.mocked(adminFetch).mockImplementation(async (url) => (url === '/admin/schedule/unassigned'
      ? { visits: [{ id: 'visit-1', date: '2026-10-20', windowStart: '14:00', customerName: 'Vera Venice', service: 'Pest Control', city: null, technicians: [], suggestedId: null, longDriveMinutes: null }] }
      : { services: [], technicians: [], products: [], types: [] }));
    const view = render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-10-14']}><DispatchPageV2 /></MemoryRouter>);
    await act(async () => {});
    return view;
  };
  try {
    const office = await open('admin', true);
    expect(await screen.findByText('Vera Venice')).toBeInTheDocument();
    office.unmount();
    (await open('technician', true)).unmount();
    expect(asked()).toBe(false);
    (await open('admin', false)).unmount();
    expect(asked()).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});

it('reads the held visits again by itself when they got no answer', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  let signal = false;
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    if (!url.startsWith('/admin/schedule/held-visits')) return { services: [], technicians: [], products: [], types: [] };
    if (!signal) throw new TypeError('No answer from Waves.');
    return { heldVisits: [{ call_log_id: 'call-held', kind: 'confirmed', date_et: '2026-10-14', minutes: 660, time_label: '11:00 AM', caller_name: 'Pat Sample', address: {}, call_at: '2026-10-12T14:30:00.000Z' }] };
  });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-10-14']}><DispatchPageV2 /></MemoryRouter>);
  await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/held-visits?date=2026-10-14'));
  await act(async () => {});
  expect(screen.queryByRole('region', { name: 'Needs someone' })).toBeNull();
  signal = true;
  act(() => { window.dispatchEvent(new Event('focus')); });
  expect(await screen.findByRole('region', { name: 'Needs someone' })).toBeInTheDocument();
});

it('only the newest Book it click opens the form when an earlier customer lookup is slow', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  const row = (id, customerId) => ({
    call_log_id: id, kind: 'confirmed', date_et: '2026-10-14', minutes: 660, time_label: '11:00 AM', caller_name: `Caller ${id}`,
    phone: '+19415550100', address: { line1: '12 Test Lane', city: 'Bradenton', zip: '34205' }, service: 'General Pest Control',
    call_at: '2026-10-12T14:30:00.000Z', customer_id: customerId, notes: null,
  });
  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    if (url.startsWith('/admin/schedule/held-visits')) return { heldVisits: [row('first', 'cust-slow'), row('second', 'cust-fast')] };
    if (url === '/admin/customers/cust-slow?view=booking') { await slow; return { customer: { id: 'cust-slow', firstName: 'Slow', lastName: 'Sample' } }; }
    if (url === '/admin/customers/cust-fast?view=booking') return { customer: { id: 'cust-fast', firstName: 'Fast', lastName: 'Sample' } };
    return { services: [], technicians: [], products: [], types: [] };
  });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-10-14']}><DispatchPageV2 /></MemoryRouter>);
  const buttons = await screen.findAllByRole('button', { name: 'Book' });
  fireEvent.click(buttons[0]);
  fireEvent.click(buttons[1]);
  await screen.findByRole('dialog');
  expect(appointmentModalState.props.defaultCustomer).toMatchObject({ id: 'cust-fast' });
  await act(async () => { releaseSlow(); await slow; });
  expect(appointmentModalState.props.defaultCustomer).toMatchObject({ id: 'cust-fast' });
  expect(appointmentModalState.props.defaultInternalNotes).toContain('Call ID: second.');
});

it('a Book it lookup still pending when the day changes does not open the form', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  const held = {
    call_log_id: 'call-late', kind: 'confirmed', date_et: '2026-10-14', minutes: 660, time_label: '11:00 AM', caller_name: 'Pat Sample',
    phone: '+19415550100', address: { line1: '12 Test Lane', city: 'Bradenton', zip: '34205' }, service: 'General Pest Control',
    call_at: '2026-10-12T14:30:00.000Z', customer_id: 'cust-slow', notes: null,
  };
  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    if (url === '/admin/schedule/held-visits?date=2026-10-14') return { heldVisits: [held] };
    if (url.startsWith('/admin/schedule/held-visits')) return { heldVisits: [] };
    if (url === '/admin/customers/cust-slow?view=booking') { await slow; return { customer: { id: 'cust-slow', firstName: 'Slow', lastName: 'Sample' } }; }
    return { services: [], technicians: [], products: [], types: [] };
  });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-10-14']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Book' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/held-visits?date=2026-10-15'));
  await act(async () => { releaseSlow(); await slow; });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

// Owner 2026-11-01: Dismiss means the office will not book the row.
it('Dismiss on a held row tells the server and the row leaves the strip', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  const held = {
    call_log_id: 'call-dismiss', kind: 'confirmed', date_et: '2026-10-14', minutes: 660, time_label: '11:00 AM', caller_name: 'Pat Sample',
    phone: '+19415550100', address: { line1: '12 Test Lane', city: 'Bradenton', zip: '34205' }, service: 'General Pest Control',
    call_at: '2026-10-12T14:30:00.000Z', customer_id: 'cust-1', notes: null,
  };
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    if (url.startsWith('/admin/schedule/held-visits?')) return { heldVisits: [held] };
    if (url === '/admin/schedule/held-visits/call-dismiss/dismiss') return { success: true, closedBells: 1 };
    return { services: [], technicians: [], products: [], types: [] };
  });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-10-14']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Needs someone' })).not.toBeInTheDocument());
  expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/held-visits/call-dismiss/dismiss', { method: 'POST' });
});

// Dispatch audit 2026-10-29 (Codex pre-push P1): a week grid's onChange after a
// committed move reloads the page QUIETLY, so a failed reload never swaps the
// grid (its committed move and its Refresh notice) for the page error screen.
it.each([['5-Day', 5], ['Week', 7]])('a %s grid change reloads quietly: a failed reload keeps the grid mounted', async (mode, dayCount) => {
  let failSchedule = false;
  vi.mocked(adminFetch).mockImplementation((url) => {
    if (url === '/admin/dispatch/products/catalog?fields=form') return Promise.resolve({ products: [] });
    if (url === '/admin/schedule?date=2026-09-30') {
      return failSchedule ? Promise.reject(new Error('Service unavailable')) : Promise.resolve(schedulePayload('2026-09-30', 'First day'));
    }
    return Promise.resolve({});
  });
  const scheduleCalls = () => vi.mocked(adminFetch).mock.calls.filter(([url]) => url === '/admin/schedule?date=2026-09-30').length;
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-30']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click((await screen.findAllByRole('button', { name: mode, exact: true }))[0]);
  await screen.findByText('Grid date: 2026-09-30');
  const before = scheduleCalls();
  failSchedule = true;
  fireEvent.click(screen.getByRole('button', { name: `Grid changed ${dayCount}` }));
  await waitFor(() => expect(scheduleCalls()).toBe(before + 1));
  await act(async () => {});
  expect(screen.getByText('Grid date: 2026-09-30')).toBeInTheDocument();
  expect(screen.queryByText('Loading schedule…')).not.toBeInTheDocument();
  expect(screen.queryByText(/Failed to load schedule/)).not.toBeInTheDocument();
});

it('switches the desktop Day board between Grid and Route, remembers it, and opens a route line like a grid block', async () => {
  const visit = { ...enabledVisit, customerName: 'Rae Route', status: 'confirmed', windowStart: '09:00', windowEnd: '10:00' };
  vi.mocked(adminFetch).mockResolvedValue({ services: [visit], technicians: [], products: [], types: [] });
  try {
    render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Day', exact: true }))[0]);
    // Grid is the default.
    expect(await screen.findByRole('button', { name: 'Open day visit' })).toBeInTheDocument();
    expect(screen.queryByTestId('route-list')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Route', exact: true }));
    expect(localStorage.getItem('waves_dispatch_day_layout')).toBe('route');
    expect(screen.queryByRole('button', { name: 'Open day visit' })).toBeNull();
    // The line opens what the grid block opens: a closeout-enabled visit goes to its closeout.
    fireEvent.click(within(await screen.findByTestId('route-list')).getByRole('button', { name: /Rae Route/ }));
    expect(await screen.findByText('Visit closeout visit-one')).toBeInTheDocument();
  } finally {
    localStorage.removeItem('waves_dispatch_day_layout');
  }
});

it.each([
  ['&chooseTime=1', true, undefined],
  ['&chooseTime=1&windowStart=13%3A00', false, '13:00'],
  ['', false, undefined],
])('only requires a time for an unslotted message booking (%s)', async (params, required, slot) => {
  const path = '/admin/customers/acct-2?view=booking';
  vi.mocked(adminFetch).mockImplementation(async (url) => url === path
    ? { customer: { id: 'acct-2', firstName: 'Test', lastName: 'Account' } }
    : { services: [], technicians: [], products: [], types: [] });
  render(
    <MemoryRouter initialEntries={[`/admin/dispatch?tab=schedule&customer=acct-2${params}`]}>
      <DispatchPageV2 />
    </MemoryRouter>,
  );
  await screen.findByRole('dialog');
  expect(appointmentModalState.props.defaultCustomer).toMatchObject({ id: 'acct-2', firstName: 'Test' });
  expect(appointmentModalState.props.defaultWindowStart).toBe(slot);
  expect(appointmentModalState.props.requireTimeChoice).toBe(required);
});

it('leaves the schedule usable and clears the message link when the account does not match', async () => {
  function CurrentQuery() { return <output>{useLocation().search}</output>; }
  vi.mocked(adminFetch).mockImplementation(async (url) => url === '/admin/customers/acct-2?view=booking'
    ? { customer: { id: 'other' } }
    : { services: [], technicians: [], products: [], types: [] });
  render(
    <MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&customer=acct-2&chooseTime=1']}>
      <CurrentQuery />
      <DispatchPageV2 />
    </MemoryRouter>,
  );
  await screen.findByText('?tab=schedule');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not load this customer/i);
});

it('opens the New appointment modal prefilled from live-call ?book=1&date=&windowStart=&customer= URL params', async () => {
  appointmentModalState.props = null;
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    if (url === '/admin/customers/cust-live-1?view=booking') {
      return { customer: { id: 'cust-live-1', firstName: 'Casey', lastName: 'Sample', phone: '+19415550101' } };
    }
    return { services: [], technicians: [], products: [], types: [] };
  });
  render(
    <MemoryRouter initialEntries={['/admin/dispatch?book=1&date=2026-12-02&windowStart=09:00&customer=cust-live-1']}>
      <DispatchPageV2 />
    </MemoryRouter>,
  );
  expect(await screen.findByRole('dialog')).toHaveTextContent('New booking for 2026-12-02');
  expect(appointmentModalState.props.defaultDate).toBe('2026-12-02');
  expect(appointmentModalState.props.defaultWindowStart).toBe('09:00');
  expect(appointmentModalState.props.defaultCustomer).toMatchObject({ id: 'cust-live-1' });
});

it('still opens the New appointment modal on ?book=1 when no customer is passed or customer preload fails', async () => {
  appointmentModalState.props = null;
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    if (url === '/admin/customers/cust-missing?view=booking') throw new Error('404 not found');
    return { services: [], technicians: [], products: [], types: [] };
  });
  render(
    <MemoryRouter initialEntries={['/admin/dispatch?book=1&date=2026-12-03&windowStart=11:00&customer=cust-missing']}>
      <DispatchPageV2 />
    </MemoryRouter>,
  );
  expect(await screen.findByRole('dialog')).toHaveTextContent('New booking for 2026-12-03');
  expect(appointmentModalState.props.defaultWindowStart).toBe('11:00');
  expect(appointmentModalState.props.defaultCustomer).toBeNull();
});

it('keeps the selected week when another workspace unmounts the calendar', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.mocked(adminFetch).mockResolvedValue({ services: [], technicians: [], products: [], types: [] });
  const calendarRef = React.createRef();
  const page = (shown) => (
    <MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}>
      {shown && <DispatchPageV2 calendarRef={calendarRef} />}
    </MemoryRouter>
  );
  const { rerender } = render(page(true));
  fireEvent.click(await screen.findByRole('button', { name: 'Week' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByText('Grid date: 2026-10-07');
  rerender(page(false));
  rerender(page(true));
  await screen.findByText('Grid date: 2026-10-07');
});

it('discards a pending booking lookup when another workspace unmounts the calendar', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  const booking = deferred();
  vi.mocked(adminFetch).mockImplementation((url) => url.includes('/customers/')
    ? booking.promise : Promise.resolve(schedulePayload('2026-09-30', 'Sample visit')));
  function Where() { return <output>{useLocation().search}</output>; }
  const page = (shown) => <MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30&customer=a&book=1']}>
    <Where />{shown && <DispatchPageV2 />}
  </MemoryRouter>;
  const { rerender } = render(page(true));
  await waitFor(() => expect(adminFetch.mock.calls.some(([url]) => url.includes('/customers/'))).toBe(true));
  rerender(page(false));
  await act(async () => { booking.resolve({ customer: { id: 'a' } }); });
  expect(screen.getByRole('status')).toHaveTextContent('?date=2026-09-30&customer=a&book=1');
});

it.each(['customerId', 'customer_id'])('opens Customer 360 from a %s name and keeps appointment actions separate', async (key) => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role: 'admin' }));
  const visit = { ...enabledStandalone, [key]: 'fixture/one', customerName: 'Fixture' };
  vi.mocked(adminFetch).mockResolvedValue({ ...schedulePayload('2026-09-12'), services: [visit] });
  function CurrentPath() {
    const location = useLocation();
    return <output>{location.pathname}{location.search}</output>;
  }
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}>
    <CurrentPath /><DispatchPageV2 />
  </MemoryRouter>);
  await screen.findByRole('button', { name: 'Appointment details for Fixture' });
  fireEvent.click(screen.getByRole('button', { name: 'Open customer' }));
  expect(screen.getByText('/admin/customers?customerId=fixture%2Fone')).toBeInTheDocument();
  expect(screen.queryByText('Complete details unlinked')).not.toBeInTheDocument();
});

it('opens appointment details separately without navigating to the customer', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role: 'admin' }));
  const visit = { ...enabledStandalone, customerId: 'fixture', customerName: 'Fixture' };
  vi.mocked(adminFetch).mockResolvedValue({ ...schedulePayload('2026-09-12'), services: [visit] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Appointment details for Fixture' }));
  expect(await screen.findByText('Complete details unlinked')).toBeInTheDocument();
});

it('keeps technicians in the schedule sidebar without office visit buttons', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role: 'technician' }));
  const visit = { ...enabledStandalone, customer_id: 'tech-customer', customerName: 'Tech fixture' };
  vi.mocked(adminFetch).mockResolvedValue({ ...schedulePayload('2026-09-12'), services: [visit] });
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}><DispatchPageV2 /></MemoryRouter>);
  await screen.findByText('Schedule visits Tech fixture');
  expect(screen.queryByRole('button', { name: /Appointment details for/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Open customer' }));
  expect(await screen.findByText('Technician sidebar for tech-customer')).toBeInTheDocument();
});

it.each([
  ['admin', 'customer/one', true],
  ['admin', null, false],
  ['technician', 'customer/one', false],
])('List separates Customer 360 and appointment actions for %s with customer %s', async (role, customerId, linked) => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role }));
  const visit = { ...enabledStandalone, customerId, customerName: 'List fixture', scheduledDate: '2026-09-12', status: 'confirmed' };
  vi.mocked(adminFetch).mockResolvedValue(schedulePayload(visit.scheduledDate));
  vi.mocked(fetch).mockImplementation(async (url) => ({
    ok: true, json: async () => String(url).includes('/schedule/list?') ? { services: [visit], total: 1 } : { alerts: [] },
  }));
  function CurrentPath() {
    const location = useLocation();
    return <output>{location.pathname}{location.search}</output>;
  }
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}>
    <CurrentPath /><DispatchPageV2 />
  </MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'List' }));
  const name = await screen.findByText('List fixture');
  const appointment = screen.getByRole('button', { name: /^Open appointment: List fixture/ });
  if (!linked) {
    expect(screen.queryByRole('button', { name: /Customer 360/ })).toBeNull();
    expect(appointment).toContainElement(name);
    return;
  }
  const profile = screen.getByRole('button', { name: 'Open Customer 360 for List fixture' });
  expect(profile).toContainElement(name);
  fireEvent.click(profile);
  expect(screen.getByText('/admin/customers?customerId=customer%2Fone')).toBeInTheDocument();
  expect(screen.queryByText('Editing service service-standalone')).toBeNull();
  fireEvent.click(appointment);
  expect(await screen.findByText('Editing service service-standalone')).toBeInTheDocument();
});

it('shows the last copy of today with its visits, says it is held, and reports an error in place of it', async () => {
  localStorage.setItem('waves_admin_token', 'sample');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role: 'admin' }));
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const show = () => render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-30']}><DispatchPageV2 /></MemoryRouter>);
  const isDay = (url) => url.includes('/schedule?');
  vi.mocked(adminFetch).mockImplementation(async (url) => isDay(url) ? schedulePayload('2026-09-30', 'Old Fixture') : {});
  const first = show();
  await screen.findByRole('button', { name: 'Open mobile Old Fixture' });
  first.unmount();
  let fail;
  vi.mocked(adminFetch).mockImplementation((url) => isDay(url) ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve({}));
  show();
  expect(screen.getByRole('button', { name: 'Open mobile Old Fixture' })).toHaveAttribute('data-list-held', 'true');
  await act(async () => fail(new Error('Sample failure')));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Open mobile Old Fixture' })).toBeNull());
  forgetLastLists();
  localStorage.removeItem('waves_admin_token');
});

it('swipes to the next day on a phone, whose list loaded ahead, and asks the server for it again', async () => {
  forgetLastLists();
  localStorage.setItem('waves_admin_token', 'fixture');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'staff-one', role: 'admin' }));
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const asked = [];
  vi.mocked(adminFetch).mockImplementation(async (url) => {
    const date = url.match(/^\/admin\/schedule\?date=(.+)/)?.[1];
    if (!date) return {};
    asked.push(date);
    return { date, services: [{ id: date, customerName: `Fixture ${date}`, status: 'confirmed' }], technicians: [] };
  });
  render(<MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&date=2026-10-14']}><DispatchPageV2 /></MemoryRouter>);
  const visit = await screen.findByRole('button', { name: 'Open mobile Fixture 2026-10-14' });
  await waitFor(() => expect(asked).toEqual(['2026-10-14', '2026-10-15', '2026-10-13']), { timeout: 3000 });
  fireEvent.touchStart(visit, { touches: [{ clientX: 300, clientY: 300 }] });
  fireEvent.touchMove(visit, { touches: [{ clientX: 100, clientY: 300 }] });
  expect(screen.getByTestId('day-beside')).toHaveTextContent('Mobile visit');
  fireEvent.touchEnd(visit, { touches: [] });
  expect(await screen.findByRole('button', { name: 'Open mobile Fixture 2026-10-15' })).toBeVisible();
  expect(asked.at(3)).toBe('2026-10-15');
  forgetLastLists();
  localStorage.removeItem('waves_admin_token');
});

it.each([
  ['&line1=100%20Example%20Ct&city=Parrish&zip=34219&lat=27.58&lng=-82.42', {
    fields: { address: '100 Example Ct', city: 'Parrish', state: 'FL', zip: '34219' },
    target: { address: '100 Example Ct, Parrish, FL, 34219', lat: 27.58, lng: -82.42 },
  }],
  ['&line1=100%20Example%20Ct&city=Parrish', undefined],
])('opens New appointment on the address the call card sent, only with its point (%s)', async (params, address) => {
  function CurrentQuery() { return <output>{useLocation().search}</output>; }
  appointmentModalState.props = null;
  vi.mocked(adminFetch).mockResolvedValue({ services: [], technicians: [], products: [], types: [] });
  render(
    <MemoryRouter initialEntries={[`/admin/dispatch?tab=schedule&book=1&date=2026-09-30&windowStart=09%3A00&service=Rodent%20Exclusion%20Service&servicePicked=1${params}`]}>
      <CurrentQuery />
      <DispatchPageV2 />
    </MemoryRouter>,
  );
  await screen.findByRole('dialog');
  expect(appointmentModalState.props.defaultAddress).toEqual(address);
  expect(appointmentModalState.props.defaultWindowStart).toBe('09:00');
  expect(appointmentModalState.props.defaultService).toEqual({ name: 'Rodent Exclusion Service', picked: true });
  expect(screen.queryByText(/line1|lat=|service=|servicePicked=/)).toBeNull();
});
