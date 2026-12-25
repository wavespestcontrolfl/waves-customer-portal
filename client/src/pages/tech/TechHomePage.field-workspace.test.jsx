// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ navigationBusy: vi.fn(), socketEvent: null }));
vi.mock('socket.io-client', () => ({ io: () => ({ on: (_event, callback) => { mocks.socketEvent = callback; }, off: vi.fn(), disconnect: vi.fn() }) }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: (key) => key === 'pest-recap-v1', useFeatureFlagReady: () => ({ enabled: false, ready: true }) }));
vi.mock('../../components/tech/TechNoticeFeed', () => ({ default: ({ inlineScheduleChanges, placement, onReplySending }) => <div data-testid="floating-notices" data-inline={String(Boolean(inlineScheduleChanges))} data-placement={placement}>
  <button onClick={() => onReplySending(true)}>Card reply sending</button>
  <button onClick={() => onReplySending(false)}>Card reply settled</button>
</div> }));
vi.mock('../../components/tech/CreateProjectModal', () => ({
  default: ({ onPendingPhotosChange, onCreated, resumeProjectId }) => <div role="dialog" aria-label="Create project fixture" data-resume={resumeProjectId || ''}>
    <button onClick={() => onPendingPhotosChange(true)}>Queue report photo</button>
    <button onClick={() => onPendingPhotosChange(false)}>Clear report photos</button>
    <button onClick={() => onCreated({ id: 'created-report', status: 'draft' })}>Finish partial report</button>
    <button onClick={() => onCreated({ id: 'created-report', status: 'draft' }, { savedForLater: true })}>Save form for later</button>
    <button onClick={() => onCreated({ id: resumeProjectId, status: 'sent' })}>Already sent</button>
  </div>,
  wdoFeeSeedFromVisit: () => null,
}));
vi.mock('../../components/tech/TechTimeTrackingCard', () => ({ default: () => <div>Shift time</div> }));
vi.mock('../../components/tech/TechServicePhotosModal', () => ({ default: ({ serviceId }) => <div>Photos for {serviceId}</div> }));
vi.mock('../../components/tech/TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('../../components/tech/FieldLeadModal', () => ({ default: () => null }));
vi.mock('../../components/ServiceRecapModal', () => ({ default: () => <div>Existing recap form</div> }));
vi.mock('../admin/ProjectsPage', () => ({ ProjectDetail: ({ projectId, typesRegistry, onDirtyChange, onClose }) => <div data-testid="project-detail" data-project-id={projectId} data-fields={Object.keys(typesRegistry || {}).join(',')}>
  <button onClick={() => onDirtyChange(true)}>Edit report</button>
  <button onClick={() => onDirtyChange(false)}>Save report</button>
  <button onClick={onClose}>Close report</button>
</div> }));
vi.mock('./VisitBriefPanel', () => ({ default: ({ stop, detail, onRetry, onPhotos, onBusyChange }) => <div>
  <p>Property brief for {stop.primary.id}</p>
  <p>{detail?.byService?.[stop.primary.id]?.brief?.facts?.access?.accessNotes}</p>
  {detail?.status === 'error' && <button onClick={onRetry}>Retry details</button>}
  <button onClick={() => onPhotos(stop.primary)}>Service photos</button>
  <button onClick={() => onBusyChange(true)}>Start contact action</button>
</div> }));
vi.mock('../admin/SchedulePage', () => ({ ProtocolPanel: ({ service, onClose }) => <div data-testid="job-card-panel" data-service-id={service.id}><button onClick={onClose}>Close job card</button></div> }));
vi.mock('../../components/admin/PushSettingsV2', () => ({ default: () => <div>Push settings fixture</div> }));
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import TechHomePage from './TechHomePage';

const row = (id, overrides = {}) => ({ id, technicianId: 'tech-fixture', customerName: `Fixture ${id}`, address: '100 Example Lane', serviceType: 'Lawn care', scheduledDate: '2099-01-01', status: 'confirmed', windowStart: '09:00:00', windowEnd: '10:00:00', ...overrides });
// A visit that completes through a project: the Report button opens the project editor for it.
const PROJECT_VISIT = { serviceType: 'WDO Inspection', completionProfile: { category: 'inspection', serviceKey: 'wdo_inspection', projectBacked: true, requiresProject: true } };
let rows;
let scheduleFails;
let briefStatus;
let reportFieldsStatus;
let fetchMock;
let followThrough;

function InventoryDestination() { return <div data-testid="inventory-location">{useLocation().search}</div>; }
function ScheduleDestination() { return <div data-testid="schedule-location">{useLocation().search}</div>; }
function ReferenceDestination() {
  const { search } = useLocation();
  return <h1>Reference for {new URLSearchParams(search).get('visit')}</h1>;
}

function mount(path = '/admin/today', { role = 'technician', techRole = null } = {}) {
  localStorage.setItem('waves_admin_token', 'fixture-only');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'tech-fixture', name: 'Fixture Technician', role }));
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/admin/today" element={<Outlet context={{ setNavigationBusy: mocks.navigationBusy, techRole }} />}>
      <Route index element={<TechHomePage />} />
      <Route path="reference" element={<ReferenceDestination />} />
      <Route path="tools" element={<TechHomePage section="tools" />} />
      <Route path="more" element={<TechHomePage section="more" />} />
    </Route>
    <Route path="/admin/inventory" element={<InventoryDestination />} />
    <Route path="/admin/dispatch" element={<ScheduleDestination />} />
  </Routes></MemoryRouter>);
}

beforeEach(() => {
  rows = [row('one'), row('two', { status: 'en_route' }), row('other', { technicianId: 'other-tech' })];
  scheduleFails = false;
  briefStatus = 200;
  reportFieldsStatus = 200;
  _resetAdminReadCacheForTests();
  followThrough = {};
  mocks.navigationBusy.mockClear();
  fetchMock = vi.fn(async (path, options = {}) => {
    let data = {};
    let status = 200;
    if (path.includes('/call-recordings/commitments/open')) data = followThrough;
    if (path.includes('/admin/schedule?')) {
      status = scheduleFails ? 503 : 200;
      data = scheduleFails ? { error: 'Route connection unavailable' } : { services: rows };
    }
    if (path.endsWith('/on-site')) {
      const id = path.split('/').at(-2);
      rows = rows.map((service) => service.id === id ? { ...service, status: 'on_site' } : service);
    }
    if (path.endsWith('/visit-brief')) {
      status = briefStatus;
      data = status === 200 ? { facts: { access: { accessNotes: 'Use the side gate' } } } : { error: status === 404 ? 'Not found' : 'Brief unavailable' };
    }
    if (path.endsWith('/admin/projects/types')) {
      status = reportFieldsStatus;
      data = status === 200 ? { types: { wdo_inspection: { label: 'WDO Inspection' } } } : { error: 'Report fields unavailable' };
    }
    if (path.includes('/tech/line')) data = { line: null };
    if (path.includes('/admin/schedule/held-visits')) data = { heldVisits: [{ call_log_id: 'call-held', kind: 'confirmed', time_label: '11:00 AM', minutes: 660, caller_name: 'Riley Example', address: { line1: '12 Test Lane', city: 'Bradenton' }, service: 'General Pest Control' }] };
    return { ok: status === 200, status, json: async () => data };
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

describe('Tech field workspace uses the existing route workflow', () => {
  // Held visits (GATE_CALL_HELD_VISIT) belong to no technician: an admin login sees them on
  // Today, a technician login never asks for them.
  it('shows visits from calls that are not on the calendar to an admin login only', async () => {
    const heldReads = () => fetchMock.mock.calls.filter(([path]) => String(path).includes('/held-visits'));
    mount('/admin/today', { role: 'admin', techRole: 'admin' });
    expect(await screen.findByText('Riley Example')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Dispatch' })).toBeInTheDocument();
    expect(screen.queryByText('Shift time')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'My hours' })).not.toBeInTheDocument();
    cleanup();
    fetchMock.mockClear();
    mount('/admin/today', { role: 'technician', techRole: 'technician' });
    expect(await screen.findByText('Fixture one')).toBeInTheDocument();
    expect(heldReads()).toHaveLength(0);
    expect(screen.queryByText('Riley Example')).not.toBeInTheDocument();
    expect(screen.getByText('Shift time')).toBeInTheDocument();
  });

  it('keeps the time clock rendered when the staff role is unresolved so a technician never loses it', async () => {
    mount('/admin/today', { role: null, techRole: null });
    expect(await screen.findByText('Fixture one')).toBeInTheDocument();
    expect(screen.getByText('Shift time')).toBeInTheDocument();
  });

  it('shows shared callback actions in the field workspace even when its route fails', async () => {
    scheduleFails = true;
    followThrough = { callbacks_enabled: true, commitments: [{ id: 'callback-fixture', kind: 'callback', party: 'waves', customer_first_name: 'Fixture',
      description: 'Call about service access', effective_due_at: '2099-01-01T17:00:00Z', overdue: false, updated_at: '2099-01-01T15:00:00Z' }] };
    mount();
    expect(await screen.findByText('Call about service access')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Done', exact: true })).toBeInTheDocument();
    expect(await screen.findByText('Route connection unavailable')).toBeInTheDocument();
  });

  it('places property and chemical alerts before the first visit action', async () => {
    rows = [row('one', { propertyAlerts: ['Use side entrance', { type: 'chemical', text: 'Chemical warning' }] })];
    mount('/admin/today?visit=row%3Aone');
    const directions = await screen.findByRole('link', { name: 'Directions' });
    for (const text of ['Use side entrance', 'Chemical warning']) {
      expect(screen.getByText(text).compareDocumentPosition(directions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it.each(['row:two', 'visit:group'])('opens Protocols directly for %s without changing the target', async (key) => {
    rows = [row('one', { visit: { id: 'group' } }), row('two', { visit: { id: 'group' } })];
    mount(`/admin/today?visit=${encodeURIComponent(key)}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Protocols' }));
    expect(await screen.findByRole('heading', { name: `Reference for ${key}` })).toBeInTheDocument();
  });

  it('opens the job card for the selected visit from the Today visit, and closes it', async () => {
    mount('/admin/today?visit=row%3Atwo');
    expect(await screen.findByText('Property brief for two')).toBeInTheDocument();
    expect(screen.queryByTestId('job-card-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Job card' }));
    expect(await screen.findByTestId('job-card-panel')).toHaveAttribute('data-service-id', 'two');
    fireEvent.click(screen.getByRole('button', { name: 'Close job card' }));
    expect(screen.queryByTestId('job-card-panel')).not.toBeInTheDocument();
  });

  it('shows the alert settings on More without a tap, and no line explaining the page', async () => {
    mount('/admin/today/more');
    expect(await screen.findByText('Push settings fixture')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /alert settings/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/shift and field resources/i)).not.toBeInTheDocument();
  });

  it('opens a selected stop and sends arrival and photos to that service, even when it is not first', async () => {
    mount('/admin/today?visit=row%3Atwo');
    expect(await screen.findByText('Property brief for two')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'On site' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/tech/services/two/on-site', expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'On site' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Service photos' }));
    expect(screen.getByText('Photos for two')).toBeInTheDocument();
  });

  it('restores a recap upload that fails after the real visit panel unmounts and remounts', async () => {
    rows = [row('one', { status: 'on_site', serviceType: 'Quarterly Pest Control', completionProfile: { category: 'pest_control' } })];
    const respond = fetchMock.getMockImplementation();
    let rejectFirstPut;
    let putCount = 0;
    fetchMock.mockImplementation(async (path, options) => {
      if (path === 'https://upload.test/recap-one') {
        putCount += 1;
        if (putCount === 1) return new Promise((_resolve, reject) => { rejectFirstPut = reject; });
        return { ok: true, status: 200 };
      }
      if (path.endsWith('/tech/services/one/recap-media/presign')) {
        return { ok: true, status: 200, json: async () => ({ mediaId: 'recap-one', uploadUrl: 'https://upload.test/recap-one' }) };
      }
      if (path.endsWith('/tech/services/one/recap-media/recap-one/confirm')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, id: 'recap-one', status: 'ready' }) };
      }
      if (path.endsWith('/tech/services/one/recap-media')) {
        return { ok: true, status: 200, json: async () => ({ items: [] }) };
      }
      return respond(path, options);
    });

    mount('/admin/today?visit=row%3Aone');
    await screen.findByText('Recap clips');
    const file = new File(['fixture'], 'field-recovery.jpg', { type: 'image/jpeg' });
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Spray — perimeter' }));
    await waitFor(() => expect(rejectFirstPut).toBeTypeOf('function'));

    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(screen.queryByText('Recap clips')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    await screen.findByText('Recap clips');
    expect(screen.getByRole('button', { name: 'Uploading… (1)' })).toBeDisabled();
    expect(document.querySelector('input[type="file"]')).toBeDisabled();
    await act(async () => rejectFirstPut(new Error('Field upload interrupted')));

    expect(await screen.findByRole('alert')).toHaveTextContent('field-recovery.jpg');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(putCount).toBe(2));
    expect(fetchMock.mock.calls.filter(([path]) => path.endsWith?.('/recap-media/presign'))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([path]) => path.endsWith?.('/recap-one/confirm'))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([path]) => path === 'https://upload.test/recap-one')[1][1].body).toBe(file);
  });

  it('refreshes a remounted visit when the original recap instance confirms successfully', async () => {
    rows = [row('one', { status: 'on_site', serviceType: 'Quarterly Pest Control', completionProfile: { category: 'pest_control' } })];
    const respond = fetchMock.getMockImplementation();
    let finishPut;
    let presigned = false;
    let confirmed = false;
    fetchMock.mockImplementation(async (path, options) => {
      if (path === 'https://upload.test/recap-success') {
        return new Promise((resolve) => { finishPut = () => resolve({ ok: true, status: 200 }); });
      }
      if (path.endsWith('/tech/services/one/recap-media/presign')) {
        presigned = true;
        return { ok: true, status: 200, json: async () => ({ mediaId: 'recap-success', uploadUrl: 'https://upload.test/recap-success' }) };
      }
      if (path.endsWith('/tech/services/one/recap-media/recap-success/confirm')) {
        confirmed = true;
        return { ok: true, status: 200, json: async () => ({ ok: true, id: 'recap-success', status: 'ready' }) };
      }
      if (path.endsWith('/tech/services/one/recap-media')) {
        const items = presigned ? [{ id: 'recap-success', role: 'perimeter', caption: 'Sealing your perimeter barrier', status: confirmed ? 'ready' : 'uploading' }] : [];
        return { ok: true, status: 200, json: async () => ({ items }) };
      }
      return respond(path, options);
    });

    mount('/admin/today?visit=row%3Aone');
    await screen.findByText('Recap clips');
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(['fixture'], 'success.jpg', { type: 'image/jpeg' })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Spray — perimeter' }));
    await waitFor(() => expect(finishPut).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    expect(await screen.findByText('uploading')).toBeInTheDocument();

    await act(async () => finishPut());
    expect(await screen.findByText('Uploaded')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([path]) => path.endsWith?.('/recap-success/confirm'))).toHaveLength(1);
  });

  it('brings the active visit ahead of an earlier pending stop', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    expect(await screen.findByText('Property brief for two')).toBeInTheDocument();
  });

  it.each([
    ['confirmed', 'en_route', null, null, 'en-route'],
    ['en_route', 'confirmed', null, null, 'en-route'],
    ['en_route', 'on_site', null, null, 'on-site'],
    ['on_site', 'en_route', null, null, 'on-site'],
    ['en_route', 'en_route', 'en_route', 'pending', 'en-route'],
    ['en_route', 'en_route', 'pending', 'en_route', 'en-route'],
  ])('reconciles mixed stop %s/%s with tracks %s/%s through %s', async (first, second, firstTrack, secondTrack, endpoint) => {
    rows = [row('one', { visit: { id: 'group' }, status: first, trackState: firstTrack }), row('two', { visit: { id: 'group' }, status: second, trackState: secondTrack })];
    mount('/admin/today?visit=visit%3Agroup');
    await screen.findByText('Property brief for one');
    expect(screen.queryByRole('button', { name: 'En route', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'On site', exact: true })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/tech/services/one/${endpoint}`, expect.objectContaining({ method: 'POST' })));
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
  });

  it('does not offer arrival or moving actions for a terminal visit', async () => {
    rows = [row('one', { status: 'completed' })];
    mount('/admin/today?visit=row%3Aone');
    await screen.findByText('Property brief for one');
    expect(screen.queryByRole('button', { name: 'En route' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Move' })).not.toBeInTheDocument();
  });

  it('does not resolve a pasted URL for another technician or fetch its property detail', async () => {
    mount('/admin/today?visit=row%3Aother');
    expect(await screen.findByRole('heading', { name: 'Visit unavailable' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([path]) => path.includes('/other/'))).toBe(false);
    expect(screen.queryByText('Fixture other')).not.toBeInTheDocument();
  });

  it('removes the selected brief when a live update reassigns the visit', async () => {
    mount('/admin/today?visit=row%3Atwo');
    await screen.findByText('Property brief for two');
    rows = rows.map((service) => ({ ...service, technicianId: 'other-tech' }));
    await act(async () => { mocks.socketEvent(); });
    expect(await screen.findByRole('heading', { name: 'Visit unavailable' })).toBeInTheDocument();
    expect(screen.queryByText('Property brief for two')).not.toBeInTheDocument();
  });

  it('keeps the group URL selected when its first member becomes terminal', async () => {
    rows = [row('one', { visit: { id: 'group' } }), row('two', { visit: { id: 'group' } })];
    mount('/admin/today?visit=visit%3Agroup');
    await screen.findByText('Property brief for one');
    rows = rows.map((service) => service.id === 'one' ? { ...service, status: 'completed' } : service);
    await act(async () => { mocks.socketEvent(); });
    expect(await screen.findByText('Property brief for two')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Visit unavailable' })).not.toBeInTheDocument();
    expect(screen.getByText('mixed')).toBeInTheDocument();
  });

  it('blocks stale actions during route failure and restores them after retry', async () => {
    mount('/admin/today?visit=row%3Atwo');
    await screen.findByText('Property brief for two');
    scheduleFails = true;
    await act(async () => { mocks.socketEvent(); });
    expect(await screen.findByText('Route connection unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'On site' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Protocols' })).not.toBeInTheDocument();
    scheduleFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'On site' })).toBeEnabled();
  });

  it('preserves the contact-action navigation lock', async () => {
    mount('/admin/today?visit=row%3Atwo');
    await screen.findByText('Property brief for two');
    fireEvent.click(screen.getByRole('button', { name: 'Start contact action' }));
    expect(mocks.navigationBusy).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('button', { name: 'Protocols' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled();
  });

  // Codex #7611 r1: a Reply sending from a Today text card holds navigation like the visit's own text.
  it('holds navigation while a text card Reply is sending', async () => {
    mount();
    expect(await screen.findByText('Fixture one')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Card reply sending' }));
    await waitFor(() => expect(mocks.navigationBusy).toHaveBeenLastCalledWith(true));
    fireEvent.click(screen.getByRole('button', { name: 'Card reply settled' }));
    await waitFor(() => expect(mocks.navigationBusy).toHaveBeenLastCalledWith(false));
  });

  it('uses the navigation lock while the create report has unpersisted photos', async () => {
    rows = [row('one', PROJECT_VISIT)];
    mount('/admin/today/tools');
    fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Queue report photo' }));
    await waitFor(() => expect(mocks.navigationBusy).toHaveBeenLastCalledWith(true));

    fireEvent.click(screen.getByRole('button', { name: 'Clear report photos' }));
    await waitFor(() => expect(mocks.navigationBusy).toHaveBeenLastCalledWith(false));
  });

  it('retains a partially created report and refreshes the route before it can be reopened', async () => {
    rows = [row('one', PROJECT_VISIT)];
    mount('/admin/today/tools');
    const report = await screen.findByRole('button', { name: /Project Report/ });
    const scheduleReads = () => fetchMock.mock.calls.filter(([path]) => path.includes('/admin/schedule?')).length;
    const initialReads = scheduleReads();
    fireEvent.click(report);
    rows = [row('one', { ...PROJECT_VISIT, linkedProject: { id: 'created-report', status: 'draft' } })];
    fireEvent.click(await screen.findByRole('button', { name: 'Finish partial report' }));

    expect(await screen.findByTestId('project-detail')).toHaveAttribute('data-project-id', 'created-report');
    await waitFor(() => expect(scheduleReads()).toBeGreaterThan(initialReads));
    fireEvent.click(screen.getByRole('button', { name: 'Close report' }));
    await waitFor(() => expect(screen.queryByTestId('project-detail')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Project Report/ }));
    expect(await screen.findByTestId('project-detail')).toHaveAttribute('data-project-id', 'created-report');
    expect(screen.queryByRole('dialog', { name: 'Create project fixture' })).not.toBeInTheDocument();
  });

  it('opens a WDO saved for later on its own form again, and in the report editor once it was sent', async () => {
    const wdoVisit = { ...PROJECT_VISIT, completionProfile: { ...PROJECT_VISIT.completionProfile, projectType: 'wdo_inspection' } };
    rows = [row('one', wdoVisit)];
    mount('/admin/today/tools');
    fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
    rows = [row('one', { ...wdoVisit, linkedProject: { id: 'created-report', status: 'draft' } })];
    fireEvent.click(await screen.findByRole('button', { name: 'Save form for later' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create project fixture' })).not.toBeInTheDocument());
    expect(screen.queryByTestId('project-detail')).not.toBeInTheDocument();

    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: /Project Report/ }));
      expect(screen.getByRole('dialog', { name: 'Create project fixture' })).toHaveAttribute('data-resume', 'created-report');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Already sent' }));
    expect(await screen.findByTestId('project-detail')).toHaveAttribute('data-project-id', 'created-report');
  });

  it('keeps Project Report disabled when the selected visit is missing despite another live service', async () => {
    rows = [row('one')];
    await act(async () => { mount('/admin/today/tools?visit=row%3Amissing'); });
    await screen.findByRole('heading', { name: 'Tools' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /Project Report/ })).toBeDisabled();
    expect(screen.queryByText('Existing recap form')).not.toBeInTheDocument();
  });

  it.each([
    [false, false],
    [true, true],
  ])('Tools exposes completed combined closeout only when has_service_record is %s (disabled=%s)', async (hasRecord, disabled) => {
    rows = [row('one', { status: 'completed', visit: { id: 'group' }, visitId: 'group',
      visitCloseoutEnabled: true, has_service_record: hasRecord })];
    await act(async () => { mount('/admin/today/tools?visit=visit%3Agroup'); });
    const report = await screen.findByRole('button', { name: /Project Report/ });
    if (disabled) expect(report).toBeDisabled();
    else expect(report).toBeEnabled();
  });

  it.each([undefined, 'sent', 'closed'])('Tools keeps a saved processing packet available with linked report status %s', async (status) => {
    rows = [row('one', { status: 'completed', visit: { id: 'group' }, visitId: 'group',
      visitCloseoutEnabled: true, has_service_record: true,
      visitCloseoutPacket: { id: 'packet-one', status: 'processing' },
      linkedProject: status ? { id: 'existing-report', status } : null })];
    await act(async () => { mount('/admin/today/tools?visit=visit%3Agroup'); });
    expect(await screen.findByRole('button', { name: /Project Report/ })).toBeEnabled();
  });

  it.each(['sent', 'closed'])('Tools keeps recordless combined closeout available with a %s linked report', async (status) => {
    rows = [row('one', { status: 'completed', visit: { id: 'group' }, visitId: 'group',
      visitCloseoutEnabled: true, has_service_record: false,
      linkedProject: { id: 'existing-report', status } })];
    await act(async () => { mount('/admin/today/tools?visit=visit%3Agroup'); });
    expect(await screen.findByRole('button', { name: /Project Report/ })).toBeEnabled();
  });

  it.each(['sent', 'closed', 'draft'])('Tools only offers editable linked reports (%s)', async status => {
    rows = [row('one', { linkedProject: { id: 'existing-report', status } })];
    await act(async () => { mount('/admin/today/tools'); });
    const report = await screen.findByRole('button', { name: /Project Report/ });
    if (status === 'draft') expect(report).toBeEnabled();
    else expect(report).toBeDisabled();
  });

  it('guards dirty report close and backdrop exits, then closes without a prompt after save', async () => {
    rows = [row('one', { linkedProject: { id: 'existing-report', status: 'draft' } })];
    const nativeConfirm = vi.fn(() => false);
    vi.stubGlobal('confirm', nativeConfirm);
    mount('/admin/today/tools');
    fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
    const editor = await screen.findByTestId('project-detail');

    fireEvent.click(screen.getByRole('button', { name: 'Edit report' }));
    await waitFor(() => expect(mocks.navigationBusy).toHaveBeenLastCalledWith(true));

    // Backdrop tap opens Waves ConfirmDialog; Keep editing preserves editor.
    fireEvent.click(editor.parentElement.parentElement);
    expect(await screen.findByText('Discard unsaved report edits?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByText('Discard unsaved report edits?')).not.toBeInTheDocument());
    expect(screen.getByTestId('project-detail')).toBeInTheDocument();

    // Close button opens Waves ConfirmDialog; Keep editing preserves editor.
    fireEvent.click(screen.getByRole('button', { name: 'Close report' }));
    expect(await screen.findByText('Discard unsaved report edits?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByText('Discard unsaved report edits?')).not.toBeInTheDocument());
    expect(screen.getByTestId('project-detail')).toBeInTheDocument();

    // Confirming Discard closes the editor cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Close report' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByTestId('project-detail')).not.toBeInTheDocument());

    // Reopening a clean report closes immediately with no dialog.
    fireEvent.click(screen.getByRole('button', { name: /Project Report/ }));
    await screen.findByTestId('project-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Close report' }));
    expect(screen.queryByText('Discard unsaved report edits?')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('project-detail')).not.toBeInTheDocument());

    // Saving clears dirty state so closing afterwards shows no dialog.
    fireEvent.click(screen.getByRole('button', { name: /Project Report/ }));
    await screen.findByTestId('project-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Edit report' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save report' }));
    await waitFor(() => expect(mocks.navigationBusy).toHaveBeenLastCalledWith(false));
    fireEvent.click(screen.getByRole('button', { name: 'Close report' }));
    expect(screen.queryByText('Discard unsaved report edits?')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('project-detail')).not.toBeInTheDocument());
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  // Without its fields a report shows no findings and looks finished. The overlay says why, and the
  // same open report gets its fields once they load.
  it("says a report's fields did not load, and loads them into the open report on Try again", async () => {
    rows = [row('one', { linkedProject: { id: 'existing-report', status: 'draft' } })];
    reportFieldsStatus = 503;
    mount('/admin/today/tools');
    fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
    expect(await screen.findByText('Could not load the report fields.')).toBeInTheDocument();
    expect(await screen.findByTestId('project-detail')).toHaveAttribute('data-fields', '');

    reportFieldsStatus = 200;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('project-detail')).toHaveAttribute('data-fields', 'wdo_inspection'));
    expect(screen.queryByText('Could not load the report fields.')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-detail')).toHaveAttribute('data-project-id', 'existing-report');
  });

  it('preserves owner-only estimating and the social feature gate in Tools', async () => {
    mount('/admin/today/tools');
    expect(await screen.findByRole('heading', { name: 'Tools' })).toBeInTheDocument();
    const reference = screen.getByRole('region', { name: 'Reference' });
    expect(reference).toContainElement(screen.getByRole('button', { name: /Protocols/ }));
    expect(reference).toContainElement(screen.getByRole('button', { name: /ID guide and scripts/ }));
    expect(screen.getByRole('region', { name: 'Field work' })).toContainElement(screen.getByRole('button', { name: /Lawn Diagnostic/ }));
    expect(screen.queryByRole('button', { name: /Field Estimator/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Social Post/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Messages')).not.toBeInTheDocument();
  });

  it.each([
    [/Lawn Diagnostic/, '?tab=protocols&view=lawn&tool=Diagnose'],
    [/ID guide and scripts/, '?tab=protocols'],
  ])('%s in Tools opens on SOPs (owner 2026-12-24)', async (row, search) => {
    mount('/admin/today/tools?visit=one');
    fireEvent.click(await screen.findByRole('button', { name: row }));
    expect((await screen.findByTestId('schedule-location')).textContent).toBe(search);
  });

  it('Order list in Tools opens the shared list, where a technician asks for a product (owner 2026-12-21)', async () => {
    mount('/admin/today/tools');
    fireEvent.click(await screen.findByRole('button', { name: /Order list/ }));
    expect(await screen.findByTestId('inventory-location')).toHaveTextContent('?tab=restock');
  });

  it.each([
    ['the Today overview (shown in the page)', '/admin/today', 'true', 'page'],
    ['Tools', '/admin/today/tools', 'false', 'elsewhere'],
    ['More', '/admin/today/more', 'false', 'elsewhere'],
    ['an open visit', '/admin/today?visit=row%3Atwo', 'false', 'elsewhere'],
  ])('schedule changes stop floating only on %s; notices sit in the page only on Today (owner 2026-10-05)', async (_label, path, inline, placement) => {
    mount(path);
    await waitFor(() => expect(screen.getByTestId('floating-notices')).toHaveAttribute('data-inline', inline));
    expect(screen.getByTestId('floating-notices')).toHaveAttribute('data-placement', placement);
  });

});
